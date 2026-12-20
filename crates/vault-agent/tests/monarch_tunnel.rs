//! Drive the actual authenticated tunnel dispatch against an ephemeral household.
use axum::Router;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use hearth_core::{
    config::HearthConfig,
    db::{Database, MasterKey},
};
use hearth_server::{build_router, state::AppState};
use hearth_vault::{
    dispatch::dispatch_tunnel_request,
    protocol::{TunnelHttpRequestFrame, TunnelVerifiedUser},
};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::Read;
use std::time::Duration;

const FIXTURE: &str = "in-memory-fixture";

#[tokio::test]
async fn large_import_and_compressed_replay_cross_the_real_websocket_client() {
    use futures_util::{SinkExt, StreamExt};
    use hearth_vault::{protocol::TunnelHttpResponseFrame, tunnel::run_tunnel_with_shutdown};
    use tokio::{net::TcpListener, sync::watch, time::timeout};
    use tokio_tungstenite::{accept_async, tungstenite::Message};

    let key = MasterKey::from_bytes([0x34; 32]);
    let state = AppState::new_for_vault_tunnel(
        Database::open_in_memory(&key).unwrap(),
        &key,
        HearthConfig::default(),
        FIXTURE.into(),
    )
    .unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (shutdown, rx) = watch::channel(false);
    let client = tokio::spawn(run_tunnel_with_shutdown(
        format!("ws://{}/relay", listener.local_addr().unwrap()),
        "fixture".into(),
        FIXTURE.into(),
        build_router(state.clone()),
        state.events_tx.clone(),
        None,
        rx,
        None,
    ));
    let (stream, _) = timeout(Duration::from_secs(10), listener.accept())
        .await
        .unwrap()
        .unwrap();
    let mut relay = accept_async(stream).await.unwrap();
    // A valid request below the HTTP limit that exceeds the old 16 MiB
    // frame limit once wrapped in base64. The extra column is ignored.
    let mut csv = String::from("Id,Date,Merchant,Account,Amount,Category,Extra\n");
    let extra = "x".repeat(8200);
    for i in 0..1600 {
        use std::fmt::Write;
        writeln!(
            &mut csv,
            "tx-{i},2022-06-11,Store {i},Main checking,-{i}.01,Shopping,{extra}"
        )
        .unwrap();
    }
    let input = json!({"files":[{"name":"history.csv","content":csv}]});
    let mut revision = Value::Null;
    for step in 0..3 {
        let commit = step == 1;
        let request = if commit {
            serde_json::to_vec(&json!({"input":input,"revision":revision})).unwrap()
        } else {
            serde_json::to_vec(&input).unwrap()
        };
        assert!(request.len() < 16 << 20);
        let message = serde_json::to_string(&TunnelHttpRequestFrame {
            kind: "http_request".into(),
            request_id: step.to_string(),
            method: "POST".into(),
            path: format!(
                "/api/v1/import/monarch/{}",
                if commit { "commit" } else { "preview" }
            ),
            query: String::new(),
            body_base64: BASE64.encode(request),
            headers: BTreeMap::from([
                ("content-type".into(), "application/json".into()),
                ("accept".into(), "application/gzip, application/json".into()),
            ]),
            verified_user: TunnelVerifiedUser {
                id: "member".into(),
                email: "member@example.invalid".into(),
                display_name: "Member".into(),
                role: "admin".into(),
            },
        })
        .unwrap();
        assert!(message.len() > 16 << 20);
        relay.send(Message::Text(message.into())).await.unwrap();
        let response = timeout(Duration::from_secs(45), async {
            loop {
                let text = relay.next().await.unwrap().unwrap().into_text().unwrap();
                if let Ok(response) = serde_json::from_str::<TunnelHttpResponseFrame>(&text) {
                    break response;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(response.request_id, step.to_string());
        assert_eq!(response.status, 200);
        let body = BASE64.decode(response.body_base64).unwrap();
        let decoded = if commit {
            body
        } else {
            assert_eq!(response.headers["content-type"], "application/gzip");
            let mut decoded = Vec::new();
            flate2::read::GzDecoder::new(body.as_slice())
                .read_to_end(&mut decoded)
                .unwrap();
            assert!(decoded.len() > 256 * 1024 && body.len() < decoded.len());
            decoded
        };
        let result: Value = serde_json::from_slice(&decoded).unwrap();
        if step == 0 {
            revision = result["revision"].clone();
        }
        assert_eq!(
            result["summary"]["new_rows"],
            if step == 2 { 0 } else { 1600 }
        );
        if step == 2 {
            assert_eq!(result["summary"]["matched_rows"], 1600);
        }
    }
    shutdown.send(true).unwrap();
    timeout(Duration::from_secs(5), client)
        .await
        .unwrap()
        .unwrap();
}

async fn dispatch(
    router: &Router,
    user: &str,
    path: &str,
    data: Option<Value>,
    expected: u16,
) -> Value {
    let (path, query) = path.split_once('?').unwrap_or((path, ""));
    let frame = TunnelHttpRequestFrame {
        kind: "http_request".into(),
        request_id: "test-migration".into(),
        method: if data.is_some() { "POST" } else { "GET" }.into(),
        path: format!("/api/v1/{path}"),
        query: query.into(),
        headers: BTreeMap::from([("content-type".into(), "application/json".into())]),
        body_base64: data.map_or_else(String::new, |v| BASE64.encode(v.to_string())),
        verified_user: TunnelVerifiedUser {
            id: user.into(),
            email: format!("{user}@example.invalid"),
            display_name: user.into(),
            role: if user == "first" { "admin" } else { "member" }.into(),
        },
    };
    let result = dispatch_tunnel_request(router.clone(), FIXTURE, frame).await;
    let body: Value = serde_json::from_slice(&BASE64.decode(result.body_base64).unwrap()).unwrap();
    assert_eq!(result.status, expected, "{path}: {body}");
    body
}

#[tokio::test]
async fn private_monarch_import_stays_scoped_to_the_verified_household_member() {
    let key = MasterKey::from_bytes([0x27; 32]);
    let db = Database::open_in_memory(&key).unwrap();
    let router = build_router(
        AppState::new_for_vault_tunnel(db, &key, HearthConfig::default(), FIXTURE.into()).unwrap(),
    );
    dispatch(
        &router,
        "first",
        "import/monarch-sample",
        Some(json!({})),
        403,
    )
    .await;
    let input = json!({
        "files":[
            {"name":"purchases.csv", "content":"Date,Account,Merchant,Amount,Category\n2025-01-01,Former card,Bicycle Shop,-87.50,Shopping"},
            {"name":"balances.csv", "content":"Account,Date,Balance\nFormer card,2025-01-31,-87.50"}
        ],
        "mappings":{"Former card":{"target":"new","visibility":"private","account_type":"credit"}}
    });
    let plan = dispatch(
        &router,
        "first",
        "import/monarch/preview",
        Some(input.clone()),
        200,
    )
    .await;
    assert_eq!(plan["summary"]["new_rows"], 1);
    assert_eq!(plan["summary"]["balance_new"], 1);
    let stamp = dispatch(
        &router,
        "first",
        "import/monarch/history",
        Some(json!({"input":input,"progress":{"step":"review"}})),
        200,
    )
    .await;
    let mut patch = input.clone();
    patch["files"] = json!([]);
    patch["saved_source"] = stamp["source_token"].clone();
    let rechecked = dispatch(
        &router,
        "first",
        "import/monarch/preview",
        Some(patch.clone()),
        200,
    )
    .await;
    assert_eq!(rechecked, plan);
    assert_eq!(
        dispatch(&router, "second", "import/monarch/history", None, 200).await,
        json!([])
    );
    let path = format!("import/monarch/history/{}", stamp["id"].as_str().unwrap());
    let missing = dispatch(&router, "second", &path, None, 404).await;
    assert!(!missing.to_string().contains("Bicycle Shop"));
    dispatch(
        &router,
        "second",
        "import/monarch/preview",
        Some(patch),
        409,
    )
    .await;
    let commit = json!({"input":input, "revision":plan["revision"],"draft":stamp});
    dispatch(
        &router,
        "second",
        "import/monarch/commit",
        Some(commit.clone()),
        409,
    )
    .await;
    dispatch(&router, "first", "import/monarch/commit", Some(commit), 200).await;
    let options = dispatch(&router, "first", "import/monarch", None, 200).await;
    assert_eq!(options["manual_ids"].as_array().unwrap().len(), 1);
    assert_eq!(options["accounts"][0]["current_balance_cents"], -8750);
    let rows = dispatch(&router, "first", "transactions?q=is%3Amonarch", None, 200).await;
    assert_eq!(rows.as_array().unwrap().len(), 1);
    assert_eq!(rows[0]["account_id"], options["manual_ids"][0]);

    let other = dispatch(&router, "second", "import/monarch", None, 200).await;
    assert_eq!(other["accounts"], json!([]));
    assert_eq!(other["manual_ids"], json!([]));
    assert_eq!(
        dispatch(&router, "second", "transactions?q=is%3Amonarch", None, 200).await,
        json!([])
    );
    let mut inaccessible = input.clone();
    inaccessible["mappings"]["Former card"]["target"] = options["manual_ids"][0].clone();
    let denied = dispatch(
        &router,
        "second",
        "import/monarch/preview",
        Some(inaccessible),
        400,
    )
    .await;
    assert!(!denied.to_string().contains("Bicycle Shop"));
    let replay = dispatch(&router, "first", "import/monarch/preview", Some(input), 200).await;
    assert_eq!(replay["summary"]["new_rows"], 0);
    assert_eq!(replay["summary"]["balance_new"], 0);
    assert_eq!(replay["summary"]["matched_rows"], 1);
    let purger = format!("{path}/purge");
    let check = dispatch(&router, "first", &purger, Some(json!({"version":2})), 200).await;
    assert_eq!(check["blockers"], json!([]));
    let action = json!({"version":2,"revision":check["revision"]});
    dispatch(&router, "second", &purger, Some(action.clone()), 409).await;
    dispatch(&router, "first", &purger, Some(action), 200).await;
    assert_eq!(
        dispatch(&router, "first", "import/monarch/history", None, 200).await,
        json!([])
    );
}
