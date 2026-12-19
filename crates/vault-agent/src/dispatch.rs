//! In-process Axum router dispatch for `TunnelHttpRequestFrame`.

use crate::protocol::{TunnelHttpRequestFrame, TunnelHttpResponseFrame};
use axum::body::Body;
use axum::Router;
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use http::header::{HeaderName, HeaderValue};
use http::{Method, Request};
use http_body_util::BodyExt;
use std::collections::BTreeMap;
use tower::ServiceExt;

pub async fn dispatch_tunnel_request(
    router: Router,
    tunnel_auth_secret: &str,
    frame: TunnelHttpRequestFrame,
) -> TunnelHttpResponseFrame {
    let request_id = frame.request_id.clone();

    let method = match Method::from_bytes(frame.method.as_bytes()) {
        Ok(m) => m,
        Err(_) => {
            return TunnelHttpResponseFrame {
                kind: "http_response".to_string(),
                request_id,
                status: 400,
                headers: BTreeMap::from([(
                    "content-type".to_string(),
                    "application/json".to_string(),
                )]),
                body_base64: BASE64.encode(r#"{"error":"invalid HTTP method"}"#),
            };
        }
    };

    let uri = if frame.query.is_empty() {
        frame.path.clone()
    } else if frame.query.starts_with('?') {
        format!("{}{}", frame.path, frame.query)
    } else {
        format!("{}?{}", frame.path, frame.query)
    };

    let body_bytes = if frame.body_base64.is_empty() {
        Vec::new()
    } else {
        match BASE64.decode(&frame.body_base64) {
            Ok(b) => b,
            Err(_) => {
                return TunnelHttpResponseFrame {
                    kind: "http_response".to_string(),
                    request_id,
                    status: 400,
                    headers: BTreeMap::from([(
                        "content-type".to_string(),
                        "application/json".to_string(),
                    )]),
                    body_base64: BASE64.encode(r#"{"error":"invalid base64 request body"}"#),
                };
            }
        }
    };

    let mut builder = Request::builder().method(method).uri(&uri);
    for (k, v) in &frame.headers {
        let lower = k.to_ascii_lowercase();
        if lower == "origin" || lower == "host" || lower.starts_with("x-hearth-") {
            continue;
        }
        if let (Ok(name), Ok(val)) = (
            HeaderName::from_bytes(lower.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            builder = builder.header(name, val);
        }
    }

    // Attach per-process trusted tunnel auth + verified user identity from Cloudflare Worker.
    builder = builder
        .header("host", "127.0.0.1")
        .header("x-hearth-tunnel-secret", tunnel_auth_secret)
        .header("x-hearth-user-id", &frame.verified_user.id)
        .header("x-hearth-user-email", &frame.verified_user.email)
        .header("x-hearth-user-name", &frame.verified_user.display_name)
        .header("x-hearth-user-role", &frame.verified_user.role);

    let req = match builder.body(Body::from(body_bytes)) {
        Ok(r) => r,
        Err(_) => {
            return TunnelHttpResponseFrame {
                kind: "http_response".to_string(),
                request_id,
                status: 500,
                headers: BTreeMap::from([(
                    "content-type".to_string(),
                    "application/json".to_string(),
                )]),
                body_base64: BASE64.encode(r#"{"error":"failed to build internal request"}"#),
            };
        }
    };

    let resp = match router.oneshot(req).await {
        Ok(r) => r,
        Err(_) => {
            return TunnelHttpResponseFrame {
                kind: "http_response".to_string(),
                request_id,
                status: 500,
                headers: BTreeMap::from([(
                    "content-type".to_string(),
                    "application/json".to_string(),
                )]),
                body_base64: BASE64.encode(r#"{"error":"internal router error"}"#),
            };
        }
    };

    let status = resp.status().as_u16();
    let mut out_headers = BTreeMap::new();
    for (name, val) in resp.headers() {
        if let Ok(s) = val.to_str() {
            out_headers.insert(name.as_str().to_ascii_lowercase(), s.to_string());
        }
    }
    let collected = match resp.into_body().collect().await {
        Ok(c) => c.to_bytes(),
        Err(_) => {
            return TunnelHttpResponseFrame {
                kind: "http_response".to_string(),
                request_id,
                status: 502,
                headers: BTreeMap::from([(
                    "content-type".to_string(),
                    "application/json".to_string(),
                )]),
                body_base64: BASE64.encode(r#"{"error":"failed to read response body"}"#),
            };
        }
    };

    // The relay receives one base64-encoded WebSocket message per response.
    // Avoid disconnecting the whole vault if an older client requests a
    // large uncompressed preview. Leave headroom under the 32 MiB ceiling.
    if collected.len() > 23 * 1024 * 1024
        && matches!(
            frame.path.as_str(),
            "/api/v1/import/monarch/preview" | "/api/v1/import/preview"
        )
    {
        return TunnelHttpResponseFrame {
            kind: "http_response".into(),
            request_id,
            status: 413,
            headers: BTreeMap::from([("content-type".into(), "application/json".into())]),
            body_base64: BASE64.encode(r#"{"error":"The preview is too large. Import smaller date ranges or one account at a time."}"#),
        };
    }
    TunnelHttpResponseFrame {
        kind: "http_response".to_string(),
        request_id,
        status,
        headers: out_headers,
        body_base64: BASE64.encode(&collected),
    }
}
