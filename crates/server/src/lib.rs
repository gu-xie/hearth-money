//! Hearth Money Axum HTTP/SSE Server (`hearth-server`).

pub mod auth;
pub mod categorize;
pub mod db_helpers;
pub mod error;
pub mod routes;
pub mod state;

use axum::extract::{Request, State};
use axum::http::header::{HeaderMap, HOST, ORIGIN};
use axum::http::{HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use error::ApiError;
use state::AppState;
use tower_http::limit::RequestBodyLimitLayer;
use tower_http::services::{ServeDir, ServeFile};
use tower_http::trace::TraceLayer;
use url::Url;

const STRICT_CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'";
const PLAID_ENABLED_CSP: &str = "default-src 'self'; script-src 'self' https://cdn.plaid.com; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self' https://cdn.plaid.com https://sandbox.plaid.com https://development.plaid.com https://production.plaid.com; frame-src 'self' https://cdn.plaid.com; object-src 'none'; frame-ancestors 'none'; base-uri 'self'";

#[derive(Debug, Clone, PartialEq, Eq)]
struct OriginTriple {
    scheme: String,
    host: String,
    port: u16,
}

fn url_to_origin_triple(url: &Url, allow_non_root_path: bool) -> Option<OriginTriple> {
    let scheme = url.scheme();
    if scheme != "http" && scheme != "https" {
        return None;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    if !allow_non_root_path
        && (url.path() != "/" || url.query().is_some() || url.fragment().is_some())
    {
        return None;
    }
    let host = url.host_str()?.to_string();
    let port = url.port_or_known_default()?;
    Some(OriginTriple {
        scheme: scheme.to_string(),
        host,
        port,
    })
}

fn parse_origin_header(origin: &str) -> Option<OriginTriple> {
    let trimmed = origin.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("null") {
        return None;
    }
    let url = Url::parse(trimmed).ok()?;
    url_to_origin_triple(&url, false)
}

fn infer_request_scheme(req: &Request) -> &str {
    if let Some(scheme) = req.uri().scheme_str() {
        if scheme.eq_ignore_ascii_case("https") {
            return "https";
        }
        if scheme.eq_ignore_ascii_case("http") {
            return "http";
        }
    }
    if let Some(proto) = req
        .headers()
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
    {
        if let Some(first) = proto.split(',').next().map(str::trim) {
            if first.eq_ignore_ascii_case("https") {
                return "https";
            }
            if first.eq_ignore_ascii_case("http") {
                return "http";
            }
        }
    }
    "http"
}

fn parse_host_header(headers: &HeaderMap, scheme: &str) -> Option<OriginTriple> {
    let mut all = headers.get_all(HOST).iter();
    let first = all.next()?;
    if all.next().is_some() {
        return None;
    }
    let host_raw = first.to_str().ok()?.trim();
    if host_raw.is_empty()
        || host_raw.contains('@')
        || host_raw.contains('/')
        || host_raw.contains('\\')
        || host_raw.contains('?')
        || host_raw.contains('#')
        || host_raw.chars().any(char::is_whitespace)
    {
        return None;
    }
    let synthetic = format!("{scheme}://{host_raw}");
    let url = Url::parse(&synthetic).ok()?;
    url_to_origin_triple(&url, false)
}

fn is_mutating_method(method: &Method) -> bool {
    matches!(
        *method,
        Method::POST | Method::PATCH | Method::PUT | Method::DELETE
    )
}

async fn csrf_origin_middleware(
    State(state): State<AppState>,
    req: Request,
    next: Next,
) -> Response {
    if !is_mutating_method(req.method()) {
        return next.run(req).await;
    }

    let mut origin_headers = req.headers().get_all(ORIGIN).iter();
    let Some(first_origin) = origin_headers.next() else {
        // Requests without an Origin header (e.g. curl/CLI/integration tests) continue normally.
        return next.run(req).await;
    };
    if origin_headers.next().is_some() {
        return ApiError::forbidden("cross-origin request rejected: multiple Origin headers")
            .into_response();
    }

    let Ok(origin_str) = first_origin.to_str() else {
        return ApiError::forbidden("cross-origin request rejected: invalid Origin header")
            .into_response();
    };
    let Some(origin) = parse_origin_header(origin_str) else {
        return ApiError::forbidden("cross-origin request rejected: disallowed Origin")
            .into_response();
    };

    let req_scheme = infer_request_scheme(&req);
    let host_match = parse_host_header(req.headers(), req_scheme)
        .map(|host_origin| host_origin == origin)
        .unwrap_or(false);

    let public_url_match = state
        .config
        .read()
        .ok()
        .and_then(|cfg| cfg.server.public_url.clone())
        .and_then(|u| Url::parse(u.trim()).ok())
        .and_then(|u| url_to_origin_triple(&u, true))
        .map(|pub_origin| pub_origin == origin)
        .unwrap_or(false);

    if host_match || public_url_match {
        next.run(req).await
    } else {
        tracing::warn!(
            origin = %origin_str,
            method = %req.method(),
            path = %req.uri().path(),
            "rejected cross-origin mutating API request"
        );
        ApiError::forbidden("cross-origin request rejected by CSRF protection").into_response()
    }
}

async fn security_headers_middleware(
    State(state): State<AppState>,
    req: Request,
    next: Next,
) -> Response {
    let path = req.uri().path().to_string();
    let mut resp = next.run(req).await;
    let is_ok = resp.status().is_success();
    let headers = resp.headers_mut();
    let csp = if !state.local_only_mode() && state.is_plaid_byo_configured() {
        PLAID_ENABLED_CSP
    } else {
        STRICT_CSP
    };
    headers.insert(
        axum::http::header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(csp),
    );
    headers.insert(
        axum::http::header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        axum::http::header::X_FRAME_OPTIONS,
        HeaderValue::from_static("DENY"),
    );
    headers.insert(
        axum::http::header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    if is_ok && !headers.contains_key(axum::http::header::CACHE_CONTROL) {
        if path.starts_with("/assets/") {
            headers.insert(
                axum::http::header::CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=31536000, immutable"),
            );
        } else if !path.starts_with("/api/") && path != "/healthz" {
            let is_html = headers
                .get(axum::http::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|ct| ct.starts_with("text/html"));
            if is_html {
                headers.insert(
                    axum::http::header::CACHE_CONTROL,
                    HeaderValue::from_static("no-cache"),
                );
            }
        }
    }
    resp
}

async fn healthz(State(state): State<AppState>) -> impl IntoResponse {
    let probe = match state.lock_db() {
        Ok(db) => db
            .conn()
            .query_row("SELECT 1", [], |row| row.get::<_, i64>(0))
            .map(|_| ())
            .map_err(|e| format!("database query failed: {e}")),
        Err(ApiError::Internal(msg)) => Err(msg),
        Err(_) => Err("database lock unavailable".to_string()),
    };

    match probe {
        Ok(()) => (
            StatusCode::OK,
            Json(serde_json::json!({
                "status": "ok",
                "demo_mode": state.demo_mode,
                "version": env!("CARGO_PKG_VERSION"),
            })),
        ),
        Err(err) => {
            tracing::error!(error = %err, "healthz SQLCipher readiness check failed");
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(serde_json::json!({
                    "status": "error",
                    "demo_mode": state.demo_mode,
                    "version": env!("CARGO_PKG_VERSION"),
                    "error": err,
                })),
            )
        }
    }
}

/// Builds the full Axum router including `/api/v1`, `/healthz`, SPA static serving,
/// same-origin CSRF protection, and strict security headers.
pub fn build_router(state: AppState) -> Router {
    let index_html = state.static_dir.join("index.html");
    let spa_service = ServeDir::new(&state.static_dir).fallback(ServeFile::new(index_html));
    let api_router = routes::api_v1_router().layer(middleware::from_fn_with_state(
        state.clone(),
        csrf_origin_middleware,
    ));

    Router::new()
        .route("/healthz", get(healthz))
        .nest("/api/v1", api_router)
        .fallback_service(spa_service)
        .layer(middleware::from_fn_with_state(
            state.clone(),
            security_headers_middleware,
        ))
        .layer(RequestBodyLimitLayer::new(16 * 1024 * 1024))
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}
