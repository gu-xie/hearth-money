//! Comprehensive Axum integration tests for Hearth Money (`hearth-server`).

use axum::body::Body;
use axum::http::{header, Method, Request, StatusCode};
use hearth_connectors::monarch::SAMPLE_MONARCH_TRANSACTIONS_CSV;
use hearth_core::config::HearthConfig;
use hearth_core::db::{Database, MasterKey};
use hearth_core::demo::{DEMO_ALEX_ID, DEMO_SAM_ID};
use hearth_core::vault::SecretStore;
use hearth_server::build_router;
use hearth_server::state::AppState;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::process::Command;
use std::sync::Arc;
use tempfile::TempDir;
use tower::ServiceExt;

async fn send_with_headers(
    app: &axum::Router,
    method: Method,
    uri: &str,
    cookie: Option<&str>,
    extra_headers: &[(&str, &str)],
    body: Option<Value>,
) -> (StatusCode, axum::http::HeaderMap, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(c) = cookie {
        builder = builder.header(header::COOKIE, c);
    }
    for &(name, val) in extra_headers {
        builder = builder.header(name, val);
    }
    let req = if let Some(b) = body {
        builder
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(b.to_string()))
            .unwrap()
    } else {
        builder.body(Body::empty()).unwrap()
    };

    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let headers = resp.headers().clone();
    let bytes = axum::body::to_bytes(resp.into_body(), 10 * 1024 * 1024)
        .await
        .unwrap();
    let json_val = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or_else(|_| {
            Value::String(String::from_utf8_lossy(&bytes).to_string())
        })
    };
    (status, headers, json_val)
}

async fn send_json(
    app: &axum::Router,
    method: Method,
    uri: &str,
    cookie: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, axum::http::HeaderMap, Value) {
    send_with_headers(app, method, uri, cookie, &[], body).await
}

fn extract_session_cookie(headers: &axum::http::HeaderMap) -> String {
    let set_cookie = headers
        .get(header::SET_COOKIE)
        .expect("expected Set-Cookie header")
        .to_str()
        .unwrap();
    assert!(set_cookie.contains("HttpOnly"), "cookie must be HttpOnly");
    assert!(
        set_cookie.contains("SameSite=Strict"),
        "cookie must be SameSite=Strict"
    );
    set_cookie.split(';').next().unwrap().to_string()
}

#[tokio::test]
async fn multi_user_auth_and_shared_vs_private_isolation() {
    let state = AppState::new_in_memory_fresh().unwrap();
    let app = build_router(state.clone());

    // 1. Fresh instance requires setup and blocks unauthenticated requests.
    let (status, headers, body) = send_json(&app, Method::GET, "/api/v1/auth/status", None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["setup_required"], true);
    assert_eq!(body["demo_mode"], false);
    // Verify strict security headers on every response.
    assert!(headers.get(header::CONTENT_SECURITY_POLICY).is_some());
    assert_eq!(
        headers.get(header::X_CONTENT_TYPE_OPTIONS).unwrap(),
        "nosniff"
    );
    assert_eq!(headers.get(header::X_FRAME_OPTIONS).unwrap(), "DENY");

    let (status, _, _) = send_json(&app, Method::GET, "/api/v1/accounts", None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // 2. Setup first admin user.
    let (status, headers, admin_user) = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/setup",
        None,
        Some(json!({
            "email": "alex@hearth.local",
            "display_name": "Alex",
            "password": "correct-horse-battery"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(admin_user["role"], "admin");
    let alex_cookie = extract_session_cookie(&headers);

    // Duplicate setup is rejected with 409 Conflict.
    let (status, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/setup",
        None,
        Some(json!({
            "email": "hacker@evil.com",
            "display_name": "Hacker",
            "password": "password123"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // 3. Admin adds a second household member (Sam).
    let (status, _, sam_user) = send_json(
        &app,
        Method::POST,
        "/api/v1/household/users",
        Some(&alex_cookie),
        Some(json!({
            "email": "sam@hearth.local",
            "display_name": "Sam",
            "role": "member",
            "password": "sam-secret-password"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(sam_user["role"], "member");

    // 4. Alex creates one shared account and one private account, plus transactions on each.
    let (status, _, shared_acct) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts",
        Some(&alex_cookie),
        Some(json!({
            "name": "Joint Checking",
            "institution_name": "Chase",
            "account_type": "checking",
            "visibility": "shared",
            "current_balance_cents": 500000
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let shared_acct_id = shared_acct["id"].as_str().unwrap().to_string();

    let (status, _, private_acct) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts",
        Some(&alex_cookie),
        Some(json!({
            "name": "Alex Secret Card",
            "institution_name": "Amex",
            "account_type": "credit",
            "visibility": "private",
            "current_balance_cents": -12500
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let private_acct_id = private_acct["id"].as_str().unwrap().to_string();

    let (status, _, shared_tx) = send_json(
        &app,
        Method::POST,
        "/api/v1/transactions",
        Some(&alex_cookie),
        Some(json!({
            "account_id": shared_acct_id,
            "posted_date": "2026-12-10",
            "amount_cents": -4500,
            "merchant_name": "Trader Joe's"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _, private_tx) = send_json(
        &app,
        Method::POST,
        "/api/v1/transactions",
        Some(&alex_cookie),
        Some(json!({
            "account_id": private_acct_id,
            "posted_date": "2026-12-11",
            "amount_cents": -9900,
            "merchant_name": "Surprise Gift Shop"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let private_tx_id = private_tx["id"].as_str().unwrap().to_string();

    // 5. Sam logs in (wrong password fails, right password succeeds).
    let (status, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/login",
        None,
        Some(json!({ "email": "sam@hearth.local", "password": "wrong-password" })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let (status, headers, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/login",
        None,
        Some(json!({ "email": "sam@hearth.local", "password": "sam-secret-password" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let sam_cookie = extract_session_cookie(&headers);

    // 6. Sam sees ONLY shared account & transaction, NOT Alex's private account/tx.
    let (status, _, sam_accts) =
        send_json(&app, Method::GET, "/api/v1/accounts", Some(&sam_cookie), None).await;
    assert_eq!(status, StatusCode::OK);
    let sam_accts_arr = sam_accts.as_array().unwrap();
    assert_eq!(sam_accts_arr.len(), 1);
    assert_eq!(sam_accts_arr[0]["id"], shared_acct_id);

    let (status, _, sam_txs) =
        send_json(&app, Method::GET, "/api/v1/transactions", Some(&sam_cookie), None).await;
    assert_eq!(status, StatusCode::OK);
    let sam_txs_arr = sam_txs.as_array().unwrap();
    assert_eq!(sam_txs_arr.len(), 1);
    assert_eq!(sam_txs_arr[0]["id"], shared_tx["id"]);

    // Sam cannot access Alex's private transaction directly.
    let (status, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/transactions/{private_tx_id}"),
        Some(&sam_cookie),
        Some(json!({ "notes": "snooping" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Sam (non-admin) cannot add household users.
    let (status, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/household/users",
        Some(&sam_cookie),
        Some(json!({
            "email": "third@hearth.local",
            "display_name": "Third",
            "role": "member"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Logout invalidates session cookie.
    let (status, _, _) =
        send_json(&app, Method::POST, "/api/v1/auth/logout", Some(&sam_cookie), None).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, _) =
        send_json(&app, Method::GET, "/api/v1/auth/me", Some(&sam_cookie), None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn demo_mode_triage_splits_undo_search_and_user_switching() {
    let state = AppState::new_in_memory_demo().unwrap();
    let app = build_router(state.clone());

    // Seamless auto-session as Alex in demo mode (no cookie required).
    let (status, _, auth) = send_json(&app, Method::GET, "/api/v1/auth/status", None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(auth["demo_mode"], true);
    assert_eq!(auth["setup_required"], false);
    assert_eq!(auth["current_user"]["id"], DEMO_ALEX_ID);

    let (status, _, alex_accts) = send_json(&app, Method::GET, "/api/v1/accounts", None, None).await;
    assert_eq!(status, StatusCode::OK);
    let alex_acct_count = alex_accts.as_array().unwrap().len();
    assert!(alex_acct_count >= 5);

    // Switch demo user to Sam -> Alex's private account disappears.
    let (status, headers, sam) = send_json(
        &app,
        Method::POST,
        "/api/v1/demo/switch-user",
        None,
        Some(json!({ "user_id": DEMO_SAM_ID })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(sam["id"], DEMO_SAM_ID);
    let sam_cookie = extract_session_cookie(&headers);

    let (status, _, sam_accts) =
        send_json(&app, Method::GET, "/api/v1/accounts", Some(&sam_cookie), None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(sam_accts.as_array().unwrap().len() < alex_acct_count);

    // Switch back to Alex.
    let (status, headers, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/demo/switch-user",
        None,
        Some(json!({ "user_id": DEMO_ALEX_ID })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let alex_cookie = extract_session_cookie(&headers);

    // Structured search: `is:unreviewed`
    let (status, _, unreviewed) = send_json(
        &app,
        Method::GET,
        "/api/v1/transactions?q=is:unreviewed",
        Some(&alex_cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let unreviewed_arr = unreviewed.as_array().unwrap();
    assert!(!unreviewed_arr.is_empty());

    let target_tx = &unreviewed_arr[0];
    let tx_id = target_tx["id"].as_str().unwrap().to_string();
    let orig_merchant = target_tx["merchant_name"].as_str().unwrap().to_string();
    let orig_amount = target_tx["amount_cents"].as_i64().unwrap();

    // Triage update -> locks category, marks reviewed.
    let (status, _, updated) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/transactions/{tx_id}"),
        Some(&alex_cookie),
        Some(json!({
            "merchant_name": "Edited Merchant Name",
            "is_reviewed": true,
            "notes": "Triaged in test"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(updated["merchant_name"], "Edited Merchant Name");
    assert_eq!(updated["is_reviewed"], true);

    // Undo reverts the triage edit.
    let (status, _, undo_res) =
        send_json(&app, Method::POST, "/api/v1/undo", Some(&alex_cookie), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(undo_res["undone"], true);

    // Split validation rejects mismatched sum.
    let (status, _, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/transactions/{tx_id}/split"),
        Some(&alex_cookie),
        Some(json!({
            "splits": [
                { "amount_cents": orig_amount + 100, "category_id": null, "tag_ids": [] },
                { "amount_cents": -50, "category_id": null, "tag_ids": [] }
            ]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Split with exact sum succeeds and undo restores parent.
    let part1 = orig_amount / 2;
    let part2 = orig_amount - part1;
    let (status, _, split_children) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/transactions/{tx_id}/split"),
        Some(&alex_cookie),
        Some(json!({
            "splits": [
                { "amount_cents": part1, "category_id": null, "merchant_name": "Split A", "tag_ids": [] },
                { "amount_cents": part2, "category_id": null, "merchant_name": "Split B", "tag_ids": [] }
            ]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(split_children.as_array().unwrap().len(), 2);

    let (status, _, undo_split) =
        send_json(&app, Method::POST, "/api/v1/undo", Some(&alex_cookie), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(undo_split["undone"], true);

    // Verify original merchant name was preserved across edits + undo.
    let (status, _, txs_after) = send_json(
        &app,
        Method::GET,
        &format!("/api/v1/transactions?q={}", url::form_urlencoded::byte_serialize(orig_merchant.as_bytes()).collect::<String>()),
        Some(&alex_cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(txs_after.as_array().unwrap().iter().any(|t| t["id"] == tx_id));
}

#[tokio::test]
async fn spend_pulse_rules_dry_run_import_ai_and_privacy_endpoints() {
    let state = AppState::new_in_memory_demo().unwrap();
    let vault = state.vault.clone();
    let app = build_router(state.clone());

    // 1. Spend Pulse & Cash Flow & Recurring & Net Worth.
    let (status, _, sp) = send_json(
        &app,
        Method::GET,
        "/api/v1/spend-pulse?baseline=avg_6m&pace_adjusted=true",
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(sp["rows"].is_array());
    assert!(sp["drivers"].is_array());

    let (status, _, cf) =
        send_json(&app, Method::GET, "/api/v1/analytics/cash-flow", None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(cf["income_cents"].is_i64());

    let (status, _, nw) =
        send_json(&app, Method::GET, "/api/v1/accounts/net-worth?months=12", None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(!nw.as_array().unwrap().is_empty());

    let (status, _, rec) =
        send_json(&app, Method::POST, "/api/v1/recurring/detect", None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(rec.is_array());

    // 2. Rules dry-run.
    let (status, _, dry) = send_json(
        &app,
        Method::POST,
        "/api/v1/rules/dry-run",
        None,
        Some(json!({
            "conditions": { "merchant_contains": "Blue Bottle" },
            "actions": { "rename_merchant": "Blue Bottle Coffee Co." }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(dry["matched_count"].is_u64());

    // 3. Connections store credentials strictly in EncryptedSqlVault (never in response).
    let (status, _, conn_resp) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        None,
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "My SimpleFIN",
            "credentials": {
                "access_url": "https://user:topsecret@bridge.simplefin.org/simplefin"
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let conn_str = conn_resp.to_string();
    assert!(
        !conn_str.contains("topsecret"),
        "raw credentials must never appear in connection response"
    );
    let conn_id = conn_resp["id"].as_str().unwrap();
    let stored = vault
        .get(&format!("connector.{conn_id}.access_url"))
        .unwrap()
        .expect("secret must be stored in vault");
    assert_eq!(
        stored.as_str(),
        "https://user:topsecret@bridge.simplefin.org/simplefin"
    );

    // Sync all in demo mode runs mock connectors and logs to network_log.
    let (status, _, sync_res) =
        send_json(&app, Method::POST, "/api/v1/connections/sync-all", None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(sync_res["updated_accounts"].as_u64().unwrap() > 0);

    // Simulate flaky connection in demo mode.
    let (status, _, flaky) = send_json(
        &app,
        Method::POST,
        "/api/v1/demo/simulate-flaky",
        None,
        Some(json!({ "connection_id": conn_id, "mode": "needs_reauth" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(flaky["status"], "needs_reauth");

    // 4. Monarch import preview & commit (idempotent).
    let (status, _, preview) = send_json(
        &app,
        Method::POST,
        "/api/v1/import/preview",
        None,
        Some(json!({
            "content": SAMPLE_MONARCH_TRANSACTIONS_CSV,
            "format": "monarch_csv"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(preview["total_rows"].as_u64().unwrap() > 0);

    // Two SimpleFIN connections just returned the same checking/card labels.
    // The compatibility endpoint must not write to an arbitrary account.
    assert!(!preview["blockers"].as_array().unwrap().is_empty());
    let (status, _, _) = send_json(
        &app, Method::POST, "/api/v1/import/commit", None, Some(preview),
    ).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let closed = SAMPLE_MONARCH_TRANSACTIONS_CSV.replace("Joint ", "Closed ");
    let (status, _, preview) = send_json(
        &app, Method::POST, "/api/v1/import/preview", None,
        Some(json!({ "content": closed, "format": "monarch_csv" })),
    ).await;
    assert_eq!(status, StatusCode::OK);
    // A closed card sharing only a product name with its replacement is
    // still eligible for a separate history through the legacy importer.
    assert!(preview["blockers"].as_array().is_none_or(Vec::is_empty));
    let (status, _, commit) = send_json(
        &app,
        Method::POST,
        "/api/v1/import/commit",
        None,
        Some(preview),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(commit["imported_count"].as_u64().unwrap() > 0);

    // Re-previewing the same Monarch CSV flags duplicates.
    let (status, _, preview2) = send_json(
        &app,
        Method::POST,
        "/api/v1/import/preview",
        None,
        Some(json!({
            "content": closed,
            "format": "monarch_csv"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(preview2["duplicate_rows"].as_u64().unwrap() > 0);

    // 5. AI Status, Test Decision, Grounded Q&A, Rule Drafter.
    let (status, _, ai_status) = send_json(&app, Method::GET, "/api/v1/ai/status", None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(ai_status["decision_profile"]["privacy_scope"], "on_this_host");

    let (status, _, dec) = send_json(
        &app,
        Method::POST,
        "/api/v1/ai/test-decision",
        None,
        Some(json!({
            "task": "categorize_transaction",
            "kind": "choice",
            "prompt": "Merchant: BLUE BOTTLE COFFEE | Amount: -$6.75",
            "labels": ["Coffee & Cafes", "Dining", "Groceries"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(dec["confidence"].as_f64().unwrap() > 0.0);

    let (status, _, qa) = send_json(
        &app,
        Method::POST,
        "/api/v1/ai/ask",
        None,
        Some(json!({ "question": "How much did we spend on Dining this month?" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(!qa["answer"].as_str().unwrap().is_empty());
    assert!(qa["query_spec"].is_object());

    let (status, _, drafted) = send_json(
        &app,
        Method::POST,
        "/api/v1/ai/draft-rule",
        None,
        Some(json!({ "prompt": "Categorize Blue Bottle as Coffee & Cafes" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(drafted["rule"]["name"].is_string());
    assert!(drafted["dry_run"]["matched_count"].is_u64());

    // 6. Privacy network_log, local_only_mode toggle, and JSON/CSV export.
    let (status, _, logs) = send_json(
        &app,
        Method::GET,
        "/api/v1/privacy/network-log",
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(!logs.as_array().unwrap().is_empty());

    let (status, _, local_only) = send_json(
        &app,
        Method::PATCH,
        "/api/v1/privacy/local-only",
        None,
        Some(json!({ "local_only_mode": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(local_only["local_only_mode"], true);

    let (status, headers, _) =
        send_json(&app, Method::GET, "/api/v1/export/csv", None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(headers
        .get(header::CONTENT_TYPE)
        .unwrap()
        .to_str()
        .unwrap()
        .contains("text/csv"));

    // 7. Demo reset succeeds cleanly.
    let (status, _, reset) =
        send_json(&app, Method::POST, "/api/v1/demo/reset", None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(reset["ok"], true);
}

#[tokio::test]
async fn healthz_probes_sqlcipher_readiness_and_reports_demo_mode() {
    let demo_app = build_router(AppState::new_in_memory_demo().unwrap());
    let (status, _, body) = send_json(&demo_app, Method::GET, "/healthz", None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["status"], "ok");
    assert_eq!(body["demo_mode"], true);
    assert_eq!(body["version"], env!("CARGO_PKG_VERSION"));

    let prod_state = AppState::new_in_memory_fresh().unwrap();
    let db_arc = Arc::clone(&prod_state.db);
    let prod_app = build_router(prod_state);
    let (status, _, body) = send_json(&prod_app, Method::GET, "/healthz", None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["status"], "ok");
    assert_eq!(body["demo_mode"], false);
    assert_eq!(body["version"], env!("CARGO_PKG_VERSION"));

    // Simulate an unavailable/poisoned database lock -> 503 Service Unavailable.
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _guard = db_arc.lock().unwrap();
        panic!("simulate poisoned db lock");
    }));
    let (status, _, body) = send_json(&prod_app, Method::GET, "/healthz", None, None).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(body["status"], "error");
    assert_eq!(body["demo_mode"], false);
    assert_eq!(body["version"], env!("CARGO_PKG_VERSION"));
}

#[tokio::test]
async fn csrf_same_origin_protection_on_mutating_api_routes() {
    let key = MasterKey::from_bytes([0x33; 32]);
    let db = Database::open_in_memory(&key).unwrap();
    let mut cfg = HearthConfig::default();
    cfg.server.demo_mode = true;
    cfg.server.cookie_secure = true;
    cfg.server.public_url = Some("https://finance.tailnet.ts.net".to_string());
    let state = AppState::new(db, &key, cfg, PathBuf::from("./dist")).unwrap();
    let app = build_router(state.clone());

    let account_payload = || {
        json!({
            "name": "CSRF Test Checking",
            "institution_name": "Test Bank",
            "account_type": "checking",
            "visibility": "shared",
            "current_balance_cents": 10000
        })
    };

    // 1. Missing Origin header (CLI/curl) works normally.
    let (status, _, created) = send_with_headers(
        &app,
        Method::POST,
        "/api/v1/accounts",
        None,
        &[("host", "127.0.0.1:8080")],
        Some(account_payload()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let acct_id = created["id"].as_str().unwrap().to_string();

    // 2. Matching Origin + Host allowed on POST and PATCH.
    let (status, _, created2) = send_with_headers(
        &app,
        Method::POST,
        "/api/v1/accounts",
        None,
        &[
            ("host", "127.0.0.1:8080"),
            ("origin", "http://127.0.0.1:8080"),
        ],
        Some(account_payload()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let acct_id2 = created2["id"].as_str().unwrap().to_string();

    // Default port equivalence (Host: hearth.local, Origin: http://hearth.local:80).
    let (status, _, _) = send_with_headers(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{acct_id}"),
        None,
        &[("host", "hearth.local"), ("origin", "http://hearth.local:80")],
        Some(json!({ "name": "Renamed Account" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // 3. Matching configured server.public_url allowed even behind proxy Host.
    let (status, _, _) = send_with_headers(
        &app,
        Method::DELETE,
        &format!("/api/v1/accounts/{acct_id2}"),
        None,
        &[
            ("host", "127.0.0.1:8080"),
            ("origin", "https://finance.tailnet.ts.net"),
        ],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // 4. Mismatched Origin rejected with 403 Forbidden JSON on POST, PATCH, PUT, DELETE.
    let bad_cases = [
        (
            Method::POST,
            "/api/v1/accounts".to_string(),
            vec![("host", "127.0.0.1:8080"), ("origin", "https://evil.example")],
            Some(account_payload()),
        ),
        (
            Method::PATCH,
            format!("/api/v1/accounts/{acct_id}"),
            vec![("host", "127.0.0.1:8080"), ("origin", "http://127.0.0.1:3000")],
            Some(json!({ "name": "Hijacked" })),
        ),
        (
            Method::PUT,
            format!("/api/v1/accounts/{acct_id}"),
            vec![("host", "127.0.0.1:8080"), ("origin", "null")],
            Some(json!({ "name": "Null Origin" })),
        ),
        (
            Method::DELETE,
            format!("/api/v1/accounts/{acct_id}"),
            vec![("host", "127.0.0.1:8080"), ("origin", "https://127.0.0.1:8080")],
            None,
        ),
        (
            Method::POST,
            "/api/v1/accounts".to_string(),
            vec![("origin", "http://127.0.0.1:8080")],
            Some(account_payload()),
        ),
    ];

    for (method, path, headers, body) in bad_cases {
        let (status, _, err_body) =
            send_with_headers(&app, method.clone(), &path, None, &headers, body).await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "expected 403 for {method} {path} with headers {headers:?}, got {status} ({err_body})"
        );
        assert!(
            err_body["error"].is_string(),
            "expected JSON error body for 403, got {err_body}"
        );
    }

    // 5. Safe GET requests remain unaffected even with an Origin header.
    let (status, _, _) = send_with_headers(
        &app,
        Method::GET,
        "/api/v1/accounts",
        None,
        &[("host", "127.0.0.1:8080"), ("origin", "https://evil.example")],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // 6. cookie_secure = true adds `; Secure` to session cookies.
    let (status, headers, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/demo/switch-user",
        None,
        Some(json!({ "user_id": DEMO_SAM_ID })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let set_cookie = headers
        .get(header::SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap();
    assert!(
        set_cookie.contains("; Secure"),
        "expected Secure flag on session cookie, got {set_cookie}"
    );
}

#[test]
fn server_binary_fails_fast_on_missing_key_file_and_existing_db_without_key() {
    let dir = TempDir::new().unwrap();
    let bin = env!("CARGO_BIN_EXE_hearth-server");

    // 1. Missing HEARTH_MASTER_KEY_FILE fails fast.
    let out = Command::new(bin)
        .current_dir(dir.path())
        .env_remove("HEARTH_MASTER_KEY")
        .env_remove("HEARTH_DEMO_MODE")
        .env_remove("HEARTH_CONFIG")
        .env(
            "HEARTH_MASTER_KEY_FILE",
            dir.path().join("missing.key"),
        )
        .output()
        .unwrap();
    assert!(
        !out.status.success(),
        "expected non-zero exit when HEARTH_MASTER_KEY_FILE is missing"
    );
    let combined = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(
        combined.contains("HEARTH_MASTER_KEY_FILE"),
        "expected clear error mentioning HEARTH_MASTER_KEY_FILE, got: {combined}"
    );

    // 2. Existing DB without HEARTH_MASTER_KEY or HEARTH_MASTER_KEY_FILE fails fast.
    let existing_db = dir.path().join("nested/hearth.db");
    std::fs::create_dir_all(existing_db.parent().unwrap()).unwrap();
    std::fs::write(&existing_db, b"existing-sqlcipher-file").unwrap();

    let out = Command::new(bin)
        .current_dir(dir.path())
        .env_remove("HEARTH_MASTER_KEY")
        .env_remove("HEARTH_MASTER_KEY_FILE")
        .env_remove("HEARTH_DEMO_MODE")
        .env_remove("HEARTH_CONFIG")
        .env("HEARTH_DB_PATH", &existing_db)
        .output()
        .unwrap();
    assert!(
        !out.status.success(),
        "expected non-zero exit when existing DB has no master key"
    );
    let combined = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(
        combined.contains("HEARTH_MASTER_KEY"),
        "expected clear error requiring HEARTH_MASTER_KEY, got: {combined}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn server_binary_boots_with_key_file_creates_db_dir_and_shuts_down_on_sigterm() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    struct ChildGuard(Option<std::process::Child>);
    impl Drop for ChildGuard {
        fn drop(&mut self) {
            if let Some(mut c) = self.0.take() {
                let _ = c.kill();
                let _ = c.wait();
            }
        }
    }

    let dir = TempDir::new().unwrap();
    let key_file = dir.path().join("master.key");
    std::fs::write(
        &key_file,
        "  0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef \r\n",
    )
    .unwrap();
    let db_path = dir.path().join("nested/sub/hearth.db");

    let probe = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = probe.local_addr().unwrap().port();
    drop(probe);

    let child = Command::new(env!("CARGO_BIN_EXE_hearth-server"))
        .current_dir(dir.path())
        .env_remove("HEARTH_MASTER_KEY")
        .env_remove("HEARTH_DEMO_MODE")
        .env_remove("HEARTH_CONFIG")
        .env("HEARTH_HOST", "127.0.0.1")
        .env("HEARTH_PORT", port.to_string())
        .env("HEARTH_DB_PATH", &db_path)
        .env("HEARTH_MASTER_KEY_FILE", &key_file)
        .env("HEARTH_COOKIE_SECURE", "true")
        .env("HEARTH_PUBLIC_URL", "https://hearth.tailnet.ts.net")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let mut guard = ChildGuard(Some(child));

    let addr = format!("127.0.0.1:{port}");
    let mut stream = None;
    for _ in 0..100 {
        if let Ok(s) = tokio::net::TcpStream::connect(&addr).await {
            stream = Some(s);
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let mut stream = stream.expect("server failed to bind and accept connections");

    let health_req = format!("GET /healthz HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n");
    stream.write_all(health_req.as_bytes()).await.unwrap();
    let mut health_resp = String::new();
    stream.read_to_string(&mut health_resp).await.unwrap();
    assert!(
        health_resp.starts_with("HTTP/1.1 200 OK"),
        "expected 200 OK from /healthz, got: {health_resp}"
    );
    assert!(health_resp.contains(r#""status":"ok""#));
    assert!(health_resp.contains(r#""demo_mode":false"#));
    assert!(health_resp.contains(&format!(r#""version":"{}""#, env!("CARGO_PKG_VERSION"))));
    assert!(db_path.exists(), "nested DB file should have been created");

    // Verify HEARTH_PUBLIC_URL + HEARTH_COOKIE_SECURE take effect in live binary.
    let setup_body = r#"{"email":"admin@hearth.local","display_name":"Admin","password":"correct-horse-battery"}"#;
    let setup_req = format!(
        "POST /api/v1/auth/setup HTTP/1.1\r\nHost: {addr}\r\nOrigin: https://hearth.tailnet.ts.net\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{setup_body}",
        setup_body.len()
    );
    let mut stream2 = tokio::net::TcpStream::connect(&addr).await.unwrap();
    stream2.write_all(setup_req.as_bytes()).await.unwrap();
    let mut setup_resp = String::new();
    stream2.read_to_string(&mut setup_resp).await.unwrap();
    assert!(
        setup_resp.starts_with("HTTP/1.1 200 OK"),
        "expected 200 OK from /api/v1/auth/setup with matching public_url Origin, got: {setup_resp}"
    );
    assert!(
        setup_resp.contains("; Secure"),
        "expected Secure flag on Set-Cookie via HEARTH_COOKIE_SECURE=true, got: {setup_resp}"
    );

    // Send SIGTERM and verify graceful exit.
    let mut child = guard.0.take().unwrap();
    let kill_status = Command::new("kill")
        .arg("-TERM")
        .arg(child.id().to_string())
        .status()
        .unwrap();
    assert!(kill_status.success(), "failed to send SIGTERM");

    let mut exited = None;
    for _ in 0..100 {
        if let Some(status) = child.try_wait().unwrap() {
            exited = Some(status);
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let exit_status = exited.unwrap_or_else(|| {
        let _ = child.kill();
        let _ = child.wait();
        panic!("server did not shut down gracefully on SIGTERM within 5s");
    });
    assert!(
        exit_status.success(),
        "expected graceful zero exit status on SIGTERM, got: {exit_status}"
    );
}

#[tokio::test]
async fn sandbox_seed_status_clear_ai_scores_and_rbac_preserve_real_user_data() {
    let state = AppState::new_in_memory_fresh().unwrap();
    let app = build_router(state.clone());

    // 1. Setup admin user and add a non-admin member user.
    let (status, headers, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/setup",
        None,
        Some(json!({
            "email": "admin@hearth.local",
            "display_name": "Admin",
            "password": "correct-horse-battery"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let admin_cookie = extract_session_cookie(&headers);

    let (status, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/household/users",
        Some(&admin_cookie),
        Some(json!({
            "email": "member@hearth.local",
            "display_name": "Member",
            "role": "member",
            "password": "member-secret-password"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, member_headers, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/login",
        None,
        Some(json!({
            "email": "member@hearth.local",
            "password": "member-secret-password"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let member_cookie = extract_session_cookie(&member_headers);

    // 2. Admin creates a real user-owned account and real transaction.
    let (status, _, real_acct) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts",
        Some(&admin_cookie),
        Some(json!({
            "name": "Real Credit Union Checking",
            "institution_name": "Local Credit Union",
            "account_type": "checking",
            "visibility": "shared",
            "current_balance_cents": 250000
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let real_acct_id = real_acct["id"].as_str().unwrap().to_string();

    let (status, _, real_tx) = send_json(
        &app,
        Method::POST,
        "/api/v1/transactions",
        Some(&admin_cookie),
        Some(json!({
            "account_id": real_acct_id,
            "posted_date": "2026-12-10",
            "amount_cents": -1850,
            "merchant_name": "Neighborhood Roasters"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let real_tx_id = real_tx["id"].as_str().unwrap().to_string();

    // 3. Initial sandbox status is empty; member can view status but gets 403 on seed/clear.
    let (status, _, init_status) = send_json(
        &app,
        Method::GET,
        "/api/v1/sandbox/status",
        Some(&member_cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(init_status["has_sample_data"], false);
    assert_eq!(init_status["sample_accounts"], 0);

    let (status, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/sandbox/seed",
        Some(&member_cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/sandbox/clear",
        Some(&member_cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 4. Admin seeds 12-month sample dataset twice -> idempotent!
    let (status, _, seed1) = send_json(
        &app,
        Method::POST,
        "/api/v1/sandbox/seed",
        Some(&admin_cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(seed1["accounts"], 7);
    assert_eq!(seed1["connections"], 3);
    assert_eq!(seed1["unreviewed_transactions"], 14);
    assert_eq!(seed1["pending_transactions"], 4);
    assert_eq!(seed1["rules"], 6);
    assert_eq!(seed1["recurring_series"], 7);
    assert_eq!(seed1["saved_reports"], 3);
    assert_eq!(seed1["balance_snapshots"], 84);
    assert_eq!(seed1["network_logs"], 8);

    let (status, _, seed2) = send_json(
        &app,
        Method::POST,
        "/api/v1/sandbox/seed",
        Some(&admin_cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(seed1, seed2, "POST /api/v1/sandbox/seed must be idempotent");

    // Admin sees all 7 sample accounts in status; member sees only the 6 shared ones.
    let (status, _, admin_status) = send_json(
        &app,
        Method::GET,
        "/api/v1/sandbox/status",
        Some(&admin_cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(admin_status["has_sample_data"], true);
    assert_eq!(admin_status["sample_accounts"], 7);
    assert_eq!(admin_status["sample_connections"], 3);

    let (status, _, member_status) = send_json(
        &app,
        Method::GET,
        "/api/v1/sandbox/status",
        Some(&member_cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(member_status["has_sample_data"], true);
    assert_eq!(member_status["sample_accounts"], 6);

    // 5. Verify unreviewed transactions include live `ai_scores`, `ai_privacy_scope`, `ai_latency_ms`.
    let (status, _, unreviewed) = send_json(
        &app,
        Method::GET,
        "/api/v1/transactions?q=is:unreviewed",
        Some(&admin_cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let sample_unreviewed: Vec<&Value> = unreviewed
        .as_array()
        .unwrap()
        .iter()
        .filter(|t| t["id"].as_str().unwrap_or("").starts_with("tx-sample-"))
        .collect();
    assert_eq!(sample_unreviewed.len(), 14);
    for tx in &sample_unreviewed {
        let scores = tx["ai_scores"]
            .as_object()
            .expect("unreviewed sample tx must include ai_scores map");
        assert_eq!(scores.len(), 3, "expected top-3 AI score breakdown");
        assert_eq!(tx["ai_privacy_scope"], "on_this_host");
        let lat = tx["ai_latency_ms"].as_u64().expect("ai_latency_ms");
        assert!((11..=19).contains(&lat));
    }

    // Verify positive, growing Net Worth across 12 months.
    let (status, _, nw) = send_json(
        &app,
        Method::GET,
        "/api/v1/accounts/net-worth?months=12",
        Some(&admin_cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let nw_arr = nw.as_array().unwrap();
    assert_eq!(nw_arr.len(), 12);
    let first_nw = nw_arr.first().unwrap()["net_worth_cents"].as_i64().unwrap();
    let last_nw = nw_arr.last().unwrap()["net_worth_cents"].as_i64().unwrap();
    assert!(first_nw > 0 && last_nw > first_nw);

    // Verify saved reports, recurring bills, rules, and network logs are populated.
    let (status, _, reports) =
        send_json(&app, Method::GET, "/api/v1/reports", Some(&admin_cookie), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(reports.as_array().unwrap().len(), 3);

    let (status, _, logs) = send_json(
        &app,
        Method::GET,
        "/api/v1/privacy/network-log",
        Some(&admin_cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(logs.as_array().unwrap().len() >= 8);

    // 6. Admin clears sample data -> only sample records removed; real user data 100% preserved!
    let (status, _, cleared) = send_json(
        &app,
        Method::POST,
        "/api/v1/sandbox/clear",
        Some(&admin_cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cleared["deleted_accounts"], 7);
    assert_eq!(cleared["deleted_connections"], 3);
    assert_eq!(cleared["deleted_transactions"], seed1["transactions"]);

    let (status, _, after_status) = send_json(
        &app,
        Method::GET,
        "/api/v1/sandbox/status",
        Some(&admin_cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(after_status["has_sample_data"], false);
    assert_eq!(after_status["sample_accounts"], 0);
    assert_eq!(after_status["sample_transactions"], 0);

    // Real account, real transaction, and both user sessions remain intact.
    let (status, _, accts_after) =
        send_json(&app, Method::GET, "/api/v1/accounts", Some(&admin_cookie), None).await;
    assert_eq!(status, StatusCode::OK);
    let accts_arr = accts_after.as_array().unwrap();
    assert_eq!(accts_arr.len(), 1);
    assert_eq!(accts_arr[0]["id"], real_acct_id);

    let (status, _, txs_after) = send_json(
        &app,
        Method::GET,
        "/api/v1/transactions",
        Some(&admin_cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let txs_arr = txs_after.as_array().unwrap();
    assert_eq!(txs_arr.len(), 1);
    assert_eq!(txs_arr[0]["id"], real_tx_id);

    let (status, _, me_member) =
        send_json(&app, Method::GET, "/api/v1/auth/me", Some(&member_cookie), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(me_member["email"], "member@hearth.local");
}

#[test]
fn cli_seed_and_clear_sample_data_on_encrypted_file_db() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("hearth.db");
    let key_hex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    let key_file = dir.path().join("master.key");
    std::fs::write(&key_file, format!("{key_hex}\n")).unwrap();
    let key = MasterKey::from_hex(key_hex).unwrap();

    // Initialize an encrypted DB with an admin user and one real account.
    {
        let db = Database::open_file(&db_path, &key).unwrap();
        let conn = db.conn();
        conn.execute(
            "INSERT INTO users (id, email, display_name, role, password_hash, created_at, updated_at)
             VALUES ('u-cli-admin', 'admin@hearth.local', 'Admin', 'admin', 'hash', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, created_at, updated_at)
             VALUES ('acct-cli-real', 'u-cli-admin', 'shared', 'Real Vault Checking', 'Local Bank', 'checking', 'USD', 123456, 1, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        )
        .unwrap();
    }

    let bin = env!("CARGO_BIN_EXE_hearth-server");

    // 1. Run --seed-sample-data twice (idempotent) and verify zero secret leakage.
    for run in 1..=2 {
        let out = Command::new(bin)
            .arg("--seed-sample-data")
            .current_dir(dir.path())
            .env_remove("HEARTH_MASTER_KEY")
            .env_remove("HEARTH_DEMO_MODE")
            .env_remove("HEARTH_CONFIG")
            .env("HEARTH_DB_PATH", &db_path)
            .env("HEARTH_MASTER_KEY_FILE", &key_file)
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(
            out.status.success(),
            "CLI --seed-sample-data run {run} failed: stdout={stdout} stderr={stderr}"
        );
        assert!(stdout.contains("Seeded 12-month sample dataset"));
        assert!(
            !stdout.contains(key_hex) && !stderr.contains(key_hex),
            "CLI output must never contain master key"
        );
    }

    // Verify encrypted DB has 7 sample accounts + 1 real account and AI score breakdowns.
    {
        let db = Database::open_file(&db_path, &key).unwrap();
        let total_accts: i64 = db
            .conn()
            .query_row("SELECT COUNT(*) FROM accounts", [], |r| r.get(0))
            .unwrap();
        assert_eq!(total_accts, 8);
        let scored_triage: i64 = db
            .conn()
            .query_row(
                "SELECT COUNT(*) FROM transactions
                 WHERE id LIKE 'tx-sample-%' AND is_reviewed = 0 AND ai_scores_json IS NOT NULL",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(scored_triage, 14);
    }

    // 2. Run --clear-sample-data and verify only sample records are removed.
    let out = Command::new(bin)
        .arg("--clear-sample-data")
        .current_dir(dir.path())
        .env_remove("HEARTH_MASTER_KEY")
        .env_remove("HEARTH_DEMO_MODE")
        .env_remove("HEARTH_CONFIG")
        .env("HEARTH_DB_PATH", &db_path)
        .env("HEARTH_MASTER_KEY_FILE", &key_file)
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        out.status.success(),
        "CLI --clear-sample-data failed: stdout={stdout} stderr={stderr}"
    );
    assert!(stdout.contains("Cleared sample dataset"));
    assert!(!stdout.contains(key_hex) && !stderr.contains(key_hex));

    {
        let db = Database::open_file(&db_path, &key).unwrap();
        let remaining_accts: Vec<String> = db
            .conn()
            .prepare("SELECT id FROM accounts")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(remaining_accts, vec!["acct-cli-real".to_string()]);
        let remaining_users: i64 = db
            .conn()
            .query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0))
            .unwrap();
        assert_eq!(remaining_users, 1);
    }
}

#[tokio::test]
async fn transactions_category_filter_matches_category_group_name() {
    let app = build_router(AppState::new_in_memory_demo().unwrap());

    // Sankey group drilldown: "Food & Drink" matches Groceries / Dining / Coffee categories
    let (status, _, food_txs) = send_json(
        &app,
        Method::GET,
        "/api/v1/transactions?q=category%3A%22Food%20%26%20Drink%22",
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let food_arr = food_txs.as_array().unwrap();
    assert!(
        !food_arr.is_empty(),
        "category:\"Food & Drink\" should match transactions in Food & Drink group"
    );

    // Sankey group drilldown: "Housing" matches Mortgage & Utilities categories
    let (status, _, housing_txs) = send_json(
        &app,
        Method::GET,
        "/api/v1/transactions?q=category%3AHousing",
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let housing_arr = housing_txs.as_array().unwrap();
    assert!(
        !housing_arr.is_empty(),
        "category:Housing should match transactions in Housing group"
    );
}

fn encode_base64_std(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = u32::from(*chunk.get(1).unwrap_or(&0));
        let b2 = u32::from(*chunk.get(2).unwrap_or(&0));
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[((triple >> 6) & 0x3f) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(triple & 0x3f) as usize] as char } else { '=' });
    }
    out
}

#[tokio::test]
async fn streamlined_account_sync_simplefin_claim_managed_plaid_relay_and_byo_config() {
    use axum::body::to_bytes;
    use axum::routing::{get as ax_get, post as ax_post};
    use axum::{http::HeaderMap, Json as AxJson, Router};
    use hearth_server::state::CloudRelayConfig;
    use std::sync::{Arc, Mutex};
    use zeroize::Zeroizing;

    let seen_auth: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_bodies: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://{addr}");
    let sfin_access_url = format!("http://sfinuser:sfinpass@{addr}/simplefin");

    let auth_clone = Arc::clone(&seen_auth);
    let body_clone = Arc::clone(&seen_bodies);
    let auth_clone2 = Arc::clone(&seen_auth);
    let body_clone2 = Arc::clone(&seen_bodies);
    let mock_router = Router::new()
        .route(
            "/simplefin/claim/token123",
            ax_post(move || {
                let url = sfin_access_url.clone();
                async move { url }
            }),
        )
        .route(
            "/simplefin/accounts",
            ax_get(|| async {
                AxJson(json!({
                    "errors": [],
                    "accounts": [{
                        "id": "sfin-acct-1",
                        "name": "Wells Fargo Checking (...4411)",
                        "currency": "USD",
                        "balance": "1500.25",
                        "org": { "name": "Wells Fargo" },
                        "transactions": [{
                            "id": "sfin-tx-1",
                            "posted": 1765843200,
                            "amount": "-12.50",
                            "description": "COFFEE SHOP",
                            "pending": false
                        }]
                    }]
                }))
            }),
        )
        .route(
            "/api/v1/plaid-vault/transactions/sync",
            ax_post(move |headers: HeaderMap, AxJson(body): AxJson<Value>| {
                let auth_log = Arc::clone(&auth_clone);
                let body_log = Arc::clone(&body_clone);
                async move {
                    if let Some(a) = headers.get("authorization").and_then(|v| v.to_str().ok()) {
                        auth_log.lock().unwrap().push(a.to_string());
                    }
                    body_log.lock().unwrap().push(body);
                    AxJson(json!({
                        "accounts": [{
                            "account_id": "plaid-a1",
                            "name": "Total Checking",
                            "mask": "9901",
                            "type": "depository",
                            "subtype": "checking",
                            "balances": { "current": 4200.00, "available": 4100.00, "iso_currency_code": "USD" }
                        }],
                        "added": [{
                            "transaction_id": "plaid-tx-1",
                            "account_id": "plaid-a1",
                            "amount": 19.99,
                            "date": "2026-12-16",
                            "name": "TRADER JOES",
                            "merchant_name": "Trader Joe's",
                            "pending": false
                        }],
                        "modified": [],
                        "removed": [],
                        "next_cursor": "cursor-1",
                        "has_more": false
                    }))
                }
            }),
        )
        .route(
            "/api/v1/plaid-vault/link/token/create",
            ax_post(move |headers: HeaderMap, AxJson(body): AxJson<Value>| {
                let auth_log = Arc::clone(&auth_clone2);
                let body_log = Arc::clone(&body_clone2);
                async move {
                    if let Some(a) = headers.get("authorization").and_then(|v| v.to_str().ok()) {
                        auth_log.lock().unwrap().push(a.to_string());
                    }
                    body_log.lock().unwrap().push(body);
                    AxJson(json!({ "link_token": "link-managed-update-1" }))
                }
            }),
        );

    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, mock_router).await;
    });

    let key = MasterKey::from_bytes([0x77; 32]);
    let db = Database::open_in_memory(&key).unwrap();
    let cfg = HearthConfig::default();
    let state = AppState::new_for_vault_tunnel_with_relay(
        db,
        &key,
        cfg,
        "tunnel-secret-xyz".to_string(),
        Some(CloudRelayConfig {
            base_url: base_url.clone(),
            vault_token: Zeroizing::new("vt-relay-secret".to_string()),
        }),
    )
    .unwrap();
    let app = build_router(state.clone());

    let tunnel_req = |method: Method, path: &str, body: Option<Value>| {
        let mut builder = Request::builder()
            .method(method)
            .uri(path)
            .header("x-hearth-tunnel-secret", "tunnel-secret-xyz")
            .header("x-hearth-user-id", "u-admin")
            .header("x-hearth-user-email", "admin@hearthmoney.app")
            .header("x-hearth-user-name", "Admin")
            .header("x-hearth-user-role", "admin");
        let bytes = if let Some(b) = body {
            builder = builder.header("content-type", "application/json");
            serde_json::to_vec(&b).unwrap()
        } else {
            Vec::new()
        };
        builder.body(Body::from(bytes)).unwrap()
    };

    // 1. Sync settings read/update
    let resp = app
        .clone()
        .oneshot(tunnel_req(
            Method::PATCH,
            "/api/v1/connections/sync-settings",
            Some(json!({ "enabled": true, "interval_minutes": 120 })),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let body: Value = serde_json::from_slice(&to_bytes(resp.into_body(), 1_000_000).await.unwrap()).unwrap();
    assert_eq!(body["interval_minutes"], 120);

    // 2. SimpleFIN setup token claim + immediate sync
    let setup_token = encode_base64_std(format!("{base_url}/simplefin/claim/token123").as_bytes());
    let resp = app
        .clone()
        .oneshot(tunnel_req(
            Method::POST,
            "/api/v1/connections/simplefin/claim",
            Some(json!({ "setup_token": setup_token, "sync_now": true })),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let claim_body: Value = serde_json::from_slice(&to_bytes(resp.into_body(), 1_000_000).await.unwrap()).unwrap();
    assert!(!claim_body.to_string().contains("sfinpass"));
    assert_eq!(claim_body["sync"]["updated_accounts"], 1);
    assert_eq!(claim_body["sync"]["added"], 1);

    // 3. Managed Plaid connection syncs via CloudRelayConfig with Bearer token (no client_id/secret)
    let resp = app
        .clone()
        .oneshot(tunnel_req(
            Method::POST,
            "/api/v1/connections",
            Some(json!({
                "connector_kind": "plaid",
                "display_name": "Chase",
                "credentials": { "access_token": "access-sandbox-chase" },
                "config": { "managed": true, "environment": "sandbox", "institution_name": "Chase" },
                "expected_vault_generation": 0,
                "expected_vault_instance_id": state.vault_instance_id()
            })),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let created: Value = serde_json::from_slice(&to_bytes(resp.into_body(), 1_000_000).await.unwrap()).unwrap();
    let plaid_conn_id = created["id"].as_str().unwrap().to_string();

    let resp = app
        .clone()
        .oneshot(tunnel_req(
            Method::POST,
            &format!("/api/v1/connections/{plaid_conn_id}/sync"),
            None,
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let sync_body: Value = serde_json::from_slice(&to_bytes(resp.into_body(), 1_000_000).await.unwrap()).unwrap();
    assert_eq!(sync_body["updated_accounts"], 1);
    assert_eq!(sync_body["added"], 1);

    // Verify account carries human-readable institution_name ("Chase"), not "Plaid Institution"
    let resp = app
        .clone()
        .oneshot(tunnel_req(Method::GET, "/api/v1/accounts", None))
        .await
        .unwrap();
    let accts: Value = serde_json::from_slice(&to_bytes(resp.into_body(), 1_000_000).await.unwrap()).unwrap();
    assert!(accts.to_string().contains("\"Chase\""));
    assert!(!accts.to_string().contains("Plaid Institution"));

    // 4. Update-mode link token for Managed Plaid passes access_token via relay
    let resp = app
        .clone()
        .oneshot(tunnel_req(
            Method::POST,
            "/api/v1/connections/plaid/link-token",
            Some(json!({ "connection_id": plaid_conn_id })),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let upd: Value = serde_json::from_slice(&to_bytes(resp.into_body(), 1_000_000).await.unwrap()).unwrap();
    assert_eq!(upd["link_token"], "link-managed-update-1");
    assert_eq!(upd["mode"], "managed");

    let auths = seen_auth.lock().unwrap().clone();
    assert_eq!(auths, vec!["Bearer vt-relay-secret", "Bearer vt-relay-secret"]);
    let bodies = seen_bodies.lock().unwrap().clone();
    assert_eq!(bodies[0]["access_token"], "access-sandbox-chase");
    assert!(bodies[0].get("client_id").is_none());
    assert!(bodies[0].get("secret").is_none());
    assert_eq!(bodies[1]["access_token"], "access-sandbox-chase");
    assert!(bodies[1].get("products").is_none());

    // 5. BYO Plaid config saves keys encrypted and expands CSP only when configured
    let before_csp = app
        .clone()
        .oneshot(Request::builder().uri("/healthz").body(Body::empty()).unwrap())
        .await
        .unwrap()
        .headers()
        .get("content-security-policy")
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert!(!before_csp.contains("cdn.plaid.com"));

    let resp = app
        .clone()
        .oneshot(tunnel_req(
            Method::PUT,
            "/api/v1/connections/plaid/config",
            Some(json!({ "client_id": "byo-cid", "secret": "byo-sec", "environment": "sandbox" })),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let cfg_body: Value = serde_json::from_slice(&to_bytes(resp.into_body(), 1_000_000).await.unwrap()).unwrap();
    assert_eq!(cfg_body["byo_configured"], true);
    assert!(!cfg_body.to_string().contains("byo-sec"));

    let after_csp = app
        .clone()
        .oneshot(Request::builder().uri("/healthz").body(Body::empty()).unwrap())
        .await
        .unwrap()
        .headers()
        .get("content-security-policy")
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert!(after_csp.contains("https://cdn.plaid.com"));

    // 6. Security: create_connection strips caller-supplied vault_keys and base_url_override,
    //    and non-admin members cannot mutate household sync-settings.
    let member_req = |method: Method, path: &str, body: Option<Value>| {
        let mut builder = Request::builder()
            .method(method)
            .uri(path)
            .header("x-hearth-tunnel-secret", "tunnel-secret-xyz")
            .header("x-hearth-user-id", "u-member")
            .header("x-hearth-user-email", "member@hearthmoney.app")
            .header("x-hearth-user-name", "Member")
            .header("x-hearth-user-role", "member");
        let bytes = if let Some(b) = body {
            builder = builder.header("content-type", "application/json");
            serde_json::to_vec(&b).unwrap()
        } else {
            Vec::new()
        };
        builder.body(Body::from(bytes)).unwrap()
    };

    let denied_sync = app
        .clone()
        .oneshot(member_req(
            Method::PATCH,
            "/api/v1/connections/sync-settings",
            Some(json!({ "interval_minutes": 15 })),
        ))
        .await
        .unwrap();
    assert_eq!(denied_sync.status(), StatusCode::FORBIDDEN);

    let injected = app
        .clone()
        .oneshot(member_req(
            Method::POST,
            "/api/v1/connections",
            Some(json!({
                "connector_kind": "plaid",
                "display_name": "Injected",
                "config": {
                    "managed": true,
                    "base_url_override": format!("{base_url}/evil"),
                    "vault_keys": {
                        "client_id_key": "plaid.byo.client_id",
                        "secret_key": "plaid.byo.secret",
                        "access_token_key": format!("connector.{plaid_conn_id}.access_token")
                    }
                },
                "expected_vault_generation": 0,
                "expected_vault_instance_id": state.vault_instance_id()
            })),
        ))
        .await
        .unwrap();
    assert_eq!(injected.status(), StatusCode::OK);
    let injected_body: Value =
        serde_json::from_slice(&to_bytes(injected.into_body(), 1_000_000).await.unwrap()).unwrap();
    let injected_cfg = injected_body["config_json"].as_str().unwrap();
    assert!(!injected_cfg.contains("vault_keys"));
    assert!(!injected_cfg.contains("base_url_override"));

    // Attempting to sync the injected connection must NOT reach the mock server or use victim token.
    let injected_id = injected_body["id"].as_str().unwrap();
    let before_calls = seen_auth.lock().unwrap().len();
    let hijack_sync = app
        .clone()
        .oneshot(member_req(
            Method::POST,
            &format!("/api/v1/connections/{injected_id}/sync"),
            None,
        ))
        .await
        .unwrap();
    assert_ne!(hijack_sync.status(), StatusCode::OK);
    assert_eq!(seen_auth.lock().unwrap().len(), before_calls);

    server_task.abort();
}

#[tokio::test]
async fn bulk_merchant_rename_and_undo_reverts_cleanly() {
    let state = AppState::new_in_memory_fresh().unwrap();
    let app = build_router(state.clone());

    let (status, headers, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/setup",
        None,
        Some(json!({
            "email": "admin@hearth.local",
            "display_name": "Admin",
            "password": "correct-horse-battery"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let cookie = extract_session_cookie(&headers);

    let (status, _, acct) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts",
        Some(&cookie),
        Some(json!({
            "name": "Checking",
            "institution_name": "Local Bank",
            "account_type": "checking",
            "visibility": "shared",
            "current_balance_cents": 100000,
            "is_manual": true
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let acct_id = acct["id"].as_str().unwrap().to_string();

    let mut ids = Vec::new();
    for day in ["2026-12-10", "2026-12-11"] {
        let (st, _, tx) = send_json(
            &app,
            Method::POST,
            "/api/v1/transactions",
            Some(&cookie),
            Some(json!({
                "account_id": acct_id,
                "posted_date": day,
                "amount_cents": -750,
                "merchant_name": "SQ *CORNER CAFE"
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        ids.push(tx["id"].as_str().unwrap().to_string());
    }

    // Bulk rename merchant + set category
    let (status, _, count) = send_json(
        &app,
        Method::POST,
        "/api/v1/transactions/bulk",
        Some(&cookie),
        Some(json!({
            "ids": ids,
            "merchant_name": "Corner Cafe",
            "category_id": "cat-dining"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(count, json!(2));

    let (status, _, list) = send_json(
        &app,
        Method::GET,
        "/api/v1/transactions",
        Some(&cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let rows = list.as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().all(|r| r["merchant_name"] == "Corner Cafe"));
    assert!(rows.iter().all(|r| r["category_id"] == "cat-dining"));

    // Undo reverts both merchant_name and category_id
    let (status, _, undo) = send_json(&app, Method::POST, "/api/v1/undo", Some(&cookie), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(undo["undone"], json!(true));

    let (status, _, list_after) = send_json(
        &app,
        Method::GET,
        "/api/v1/transactions",
        Some(&cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let rows_after = list_after.as_array().unwrap();
    assert!(rows_after.iter().all(|r| r["merchant_name"] == "SQ *CORNER CAFE"));
    assert!(rows_after.iter().all(|r| r["category_id"].is_null()));
}

#[tokio::test]
async fn categorize_pipeline_and_cash_flow_ledger_filter_parity() {
    let state = AppState::new_in_memory_fresh().expect("fresh state");
    let app = build_router(state.clone());

    let (status, headers, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/setup",
        None,
        Some(json!({
            "email": "cat@hearth.local",
            "display_name": "Cat",
            "password": "cat-password-123"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let cookie = extract_session_cookie(&headers);

    // Create checking, credit, and brokerage accounts.
    let (_, _, checking) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts",
        Some(&cookie),
        Some(json!({
            "name": "Main Checking",
            "institution_name": "Chase Bank",
            "account_type": "checking",
            "current_balance_cents": 500_000
        })),
    )
    .await;
    let checking_id = checking["id"].as_str().unwrap().to_string();

    let (_, _, credit) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts",
        Some(&cookie),
        Some(json!({
            "name": "Sapphire Card",
            "institution_name": "Chase Bank",
            "account_type": "credit",
            "current_balance_cents": -120_000
        })),
    )
    .await;
    let credit_id = credit["id"].as_str().unwrap().to_string();

    let (_, _, brokerage) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts",
        Some(&cookie),
        Some(json!({
            "name": "Individual",
            "institution_name": "Robinhood",
            "account_type": "investment",
            "current_balance_cents": 2_000_000
        })),
    )
    .await;
    let brokerage_id = brokerage["id"].as_str().unwrap().to_string();

    // Seed diverse transactions:
    // 1) Paired CC payment across checking <-> credit
    // 2) Single-sided CC autopay
    // 3) Options buy & sell trades (must be Investments + is_transfer, excluded from Cash Flow)
    // 4) Confirmed December interest (+$1.50) and November interest (+$2.00)
    // 5) Uncategorized inflow (+$50.00) with a low-confidence ai_suggested_category_id = cat-interest
    //    (must NOT inflate Interest & Dividends in Cash Flow!)
    // 6) Uncategorized outflow (-$25.00)
    struct TxFixture<'a> {
        acct_id: &'a str,
        date: &'a str,
        amt: i64,
        merch: &'a str,
        raw: &'a str,
    }
    let fixtures = [
        TxFixture { acct_id: &checking_id, date: "2026-12-10", amt: -100_000, merch: "Chase Credit Card", raw: "Payment to Chase card ending in 4493" },
        TxFixture { acct_id: &credit_id, date: "2026-12-11", amt: 100_000, merch: "Automatic Payment", raw: "AUTOMATIC PAYMENT - THANK YOU" },
        TxFixture { acct_id: &credit_id, date: "2026-12-12", amt: 45_000, merch: "Capital One Credit Card", raw: "CAPITAL ONE AUTOPAY PYMT" },
        TxFixture { acct_id: &brokerage_id, date: "2026-12-12", amt: -500_000, merch: "Buy Spy Call With Strike of for Each", raw: "buy 5.000 SPY call with strike of $600" },
        TxFixture { acct_id: &brokerage_id, date: "2026-12-12", amt: 520_000, merch: "Sell Spy Call With Strike of for Each", raw: "sell 5.000 SPY call with strike of $600" },
        TxFixture { acct_id: &checking_id, date: "2026-12-05", amt: 150, merch: "Monthly Interest Paid", raw: "Monthly Interest Paid" },
        TxFixture { acct_id: &checking_id, date: "2026-11-30", amt: 200, merch: "Monthly Interest Paid", raw: "Monthly Interest Paid" },
        TxFixture { acct_id: &checking_id, date: "2026-12-14", amt: 5_000, merch: "Mystery Refund", raw: "MYSTERY CREDIT 999" },
        TxFixture { acct_id: &credit_id, date: "2026-12-14", amt: -2_500, merch: "Mystery Corner Shop", raw: "MYSTERY CORNER 123" },
    ];

    for f in fixtures {
        let (st, _, _) = send_json(
            &app,
            Method::POST,
            "/api/v1/transactions",
            Some(&cookie),
            Some(json!({
                "account_id": f.acct_id,
                "posted_date": f.date,
                "amount_cents": f.amt,
                "merchant_name": f.merch,
                "raw_name": f.raw,
                "category_id": null
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }

    // Attach an unconfirmed ai_suggested_category_id = 'cat-interest' to Mystery Refund to verify
    // Cash Flow does NOT count unconfirmed AI suggestions in Interest & Dividends.
    {
        let db = state.lock_db().unwrap();
        db.conn()
            .execute(
                "UPDATE transactions SET ai_suggested_category_id = 'cat-interest', ai_confidence = 0.60
                 WHERE merchant_name = 'Mystery Refund'",
                [],
            )
            .unwrap();
    }

    // Run backfill categorization endpoint.
    let (status, _, summary) = send_json(
        &app,
        Method::POST,
        "/api/v1/transactions/categorize",
        Some(&cookie),
        Some(json!({ "recategorize_suggested": true, "detect_transfers": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(summary["transfer_pairs_linked"].as_u64().unwrap() >= 1);
    assert!(summary["deterministic_categorized"].as_u64().unwrap() >= 4);

    // Check December 2026 Cash Flow:
    // - Options trades & CC payments must be excluded as transfers!
    // - Interest & Dividends must be ONLY $1.50 (150 cents), NOT $50.00 or $5,200!
    // - Other Income must be $50.00 (5000 cents).
    // - Uncategorized spending must be $25.00 (2500 cents).
    let (status, _, cf) = send_json(
        &app,
        Method::GET,
        "/api/v1/analytics/cash-flow?month=2026-12",
        Some(&cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cf["income_cents"], json!(5_150));
    assert_eq!(cf["expenses_cents"], json!(2_500));

    let inc_sources = cf["income_sources"].as_array().unwrap();
    let int_node = inc_sources
        .iter()
        .find(|n| n["label"] == "Interest & Dividends")
        .expect("Interest & Dividends node");
    assert_eq!(int_node["amount_cents"], json!(150));

    let other_node = inc_sources
        .iter()
        .find(|n| n["label"] == "Other Income")
        .expect("Other Income node");
    assert_eq!(other_node["amount_cents"], json!(5_000));

    // Drill-down filter parity:
    // 1. Clicking "Interest & Dividends" in Dec 2026 matches EXACTLY the 150-cent Dec row (excludes Nov 30!).
    let (status, _, dec_int) = send_json(
        &app,
        Method::GET,
        "/api/v1/transactions?q=month%3A2026-12%20-is%3Atransfer%20is%3Ainflow%20category%3A%22Interest%20%26%20Dividends%22",
        Some(&cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let dec_int_rows = dec_int.as_array().unwrap();
    assert_eq!(dec_int_rows.len(), 1);
    assert_eq!(dec_int_rows[0]["posted_date"], json!("2026-12-05"));
    assert_eq!(dec_int_rows[0]["amount_cents"], json!(150));

    // 2. Clicking "Other Income" in Dec 2026 matches the 5000-cent uncategorized inflow.
    let (status, _, dec_other) = send_json(
        &app,
        Method::GET,
        "/api/v1/transactions?q=month%3A2026-12%20-is%3Atransfer%20is%3Ainflow%20is%3Auncategorized",
        Some(&cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let dec_other_rows = dec_other.as_array().unwrap();
    assert_eq!(dec_other_rows.len(), 1);
    assert_eq!(dec_other_rows[0]["merchant_name"], json!("Mystery Refund"));

    // 3. `category:"Other Income"` alias also matches uncategorized rows.
    let (status, _, other_alias) = send_json(
        &app,
        Method::GET,
        "/api/v1/transactions?q=month%3A2026-12%20-is%3Atransfer%20is%3Ainflow%20category%3A%22Other%20Income%22",
        Some(&cookie),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(other_alias.as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn estimate_credentials_are_member_scoped_and_local_only_blocks_quotes() {
    let state = AppState::new_in_memory_fresh().unwrap();
    let app = build_router(state.clone());
    let (_, headers, _) = send_json(
        &app, Method::POST, "/api/v1/auth/setup", None,
        Some(json!({"email":"owner@sample.invalid","display_name":"Owner","password":"fixture-setup"})),
    ).await;
    let owner = extract_session_cookie(&headers);
    let member_input = json!({"email":"member@sample.invalid","display_name":"Member","role":"member","password":"fixture-member"});
    let (code, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/household/users",
        Some(&owner),
        Some(member_input.clone()),
    )
    .await;
    assert_eq!(code, StatusCode::OK);
    let (_, headers, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/login",
        None,
        Some(member_input),
    )
    .await;
    let other = extract_session_cookie(&headers);

    let endpoint = "/api/v1/accounts/assets/access";
    let (code, _, _) = send_json(&app, Method::GET, "/api/v1/accounts/assets", None, None).await;
    assert_eq!(code, StatusCode::UNAUTHORIZED);
    let (code, _, result) = send_json(
        &app,
        Method::POST,
        endpoint,
        Some(&owner),
        Some(json!({"provider":"zillow","action":"save","api_key":"synthetic-credential"})),
    )
    .await;
    assert_eq!(code, StatusCode::OK);
    assert_eq!(result["zillow"], true);
    assert!(!result.to_string().contains("synthetic-credential"));
    let (_, _, index) = send_json(
        &app,
        Method::GET,
        "/api/v1/accounts/assets",
        Some(&other),
        None,
    )
    .await;
    assert_eq!(index["access"]["zillow"], false);
    let (code, _, _) = send_json(
        &app,
        Method::PATCH,
        "/api/v1/privacy/local-only",
        Some(&owner),
        Some(json!({"local_only_mode":true})),
    )
    .await;
    assert_eq!(code, StatusCode::OK);
    let (code, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts/assets/estimate",
        Some(&owner),
        Some(json!({"provider":"zillow","reference":"5678"})),
    )
    .await;
    assert_eq!(code, StatusCode::FORBIDDEN);
    let count: i64 = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM network_log WHERE provider_id IN ('zillow','vinaudit')",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(count, 0);
    let (code, _, result) = send_json(
        &app,
        Method::POST,
        endpoint,
        Some(&owner),
        Some(json!({"provider":"zillow","action":"remove"})),
    )
    .await;
    assert_eq!(code, StatusCode::OK);
    assert_eq!(result["zillow"], false);
    assert!(state
        .vault
        .list_keys()
        .unwrap()
        .iter()
        .all(|k| !k.starts_with("assets.")));
}

#[tokio::test]
async fn simplefin_claim_verifies_connectivity_and_syncs_in_background() {
    use axum::{routing::get, routing::post, Json, Router};
    use tokio::net::TcpListener;

    let state = AppState::new_in_memory_fresh().unwrap();
    let app = build_router(state.clone());
    let (st, headers, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/setup",
        None,
        Some(json!({
            "email": "admin@hearthmoney.app",
            "display_name": "Admin",
            "password": "password123!"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let cookie = extract_session_cookie(&headers);
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        "/api/v1/privacy/local-only",
        Some(&cookie),
        Some(json!({ "local_only_mode": false })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Spin up a local stub SimpleFIN bridge server with a slow full-sync endpoint
    // and fast balances-only health check.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://{addr}");
    let access_url = format!("http://sfinuser:sfinpass@{addr}/simplefin");
    let access_url_claim = access_url.clone();

    let mock_sfin = Router::new()
        .route(
            "/simplefin/claim/token-bg",
            post(move || {
                let url = access_url_claim.clone();
                async move { url }
            }),
        )
        .route(
            "/simplefin/accounts",
            get(|axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>| async move {
                let balances_only = params.get("balances-only").map(|v| v == "1").unwrap_or(false);
                if balances_only {
                    Json(json!({
                        "errors": [],
                        "accounts": [
                            {
                                "org": { "name": "Chase Bank", "domain": "chase.com" },
                                "id": "ACT-bg-1",
                                "name": "Chase Checking (...1234)",
                                "currency": "USD",
                                "balance": "1500.00",
                                "balance-date": 1765929600,
                                "transactions": []
                            }
                        ]
                    }))
                } else {
                    tokio::time::sleep(std::time::Duration::from_millis(60)).await;
                    Json(json!({
                        "errors": [],
                        "accounts": [
                            {
                                "org": { "name": "Chase Bank", "domain": "chase.com" },
                                "id": "ACT-bg-1",
                                "name": "Chase Checking (...1234)",
                                "currency": "USD",
                                "balance": "1500.00",
                                "balance-date": 1765929600,
                                "transactions": [
                                    {
                                        "id": "TRN-bg-1",
                                        "posted": 1765843200,
                                        "amount": "-12.50",
                                        "description": "SQ *BLUE BOTTLE COFFEE",
                                        "payee": "Blue Bottle Coffee",
                                        "pending": false
                                    }
                                ]
                            }
                        ]
                    }))
                }
            }),
        );
    let server = tokio::spawn(async move {
        axum::serve(listener, mock_sfin).await.unwrap();
    });

    // Subscribe to SSE events BEFORE claiming so we observe sync_completed asynchronously.
    let mut events_rx = state.events_tx.subscribe();

    let setup_token = encode_base64_std(format!("{base_url}/simplefin/claim/token-bg").as_bytes());
    let (status, _, claim_body) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections/simplefin/claim",
        Some(&cookie),
        Some(json!({
            "setup_token": setup_token,
            "display_name": "Async SimpleFIN",
            "sync_now": false,
            "sync_in_background": true
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{claim_body}");
    assert_eq!(claim_body["sync_queued"], true, "{claim_body}");
    assert!(claim_body.get("sync").is_none(), "must return without blocking for sync: {claim_body}");
    assert!(
        claim_body["verified_message"].as_str().is_some_and(|s| !s.is_empty()),
        "must confirm connectivity verification: {claim_body}"
    );
    assert!(!claim_body.to_string().contains("sfinpass"));

    // Wait for background sync + categorization to complete and emit sync_completed.
    let completed = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            if let Ok(evt) = events_rx.recv().await {
                if evt.event == "sync_completed" {
                    return evt;
                }
            }
        }
    })
    .await
    .expect("background SimpleFIN sync must emit sync_completed");
    assert_eq!(completed.data["added"], 1);
    assert_eq!(completed.data["updated_accounts"], 1);

    // Verify account & transaction landed in the DB asynchronously.
    let (_, _, accounts) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie), None).await;
    assert_eq!(accounts.as_array().unwrap().len(), 1);
    let (_, _, txs) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie), None).await;
    assert_eq!(txs.as_array().unwrap().len(), 1);

    server.abort();
}

#[tokio::test]
async fn list_transactions_uses_date_indexes_and_negotiates_gzip_for_large_ledgers() {
    use std::io::Read;

    let state = AppState::new_in_memory_demo().unwrap();
    {
        let db = state.lock_db().unwrap();
        let conn = db.conn();

        // Seed 1,500 additional transactions across 150 dates so response exceeds gzip threshold.
        let acct_id: String = conn
            .query_row("SELECT id FROM accounts LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let tx = conn.unchecked_transaction().unwrap();
        {
            let mut stmt = tx
                .prepare_cached(
                    "INSERT INTO transactions (
                        id, account_id, fingerprint, posted_date, amount_cents, currency,
                        raw_name, merchant_name, notes, is_pending, is_reviewed, is_hidden,
                        is_transfer, user_locked_category, created_at, updated_at
                    ) VALUES (?1, ?2, ?3, ?4, ?5, 'USD', ?6, ?7, '', 0, ?8, 0, 0, 0, ?9, ?9)",
                )
                .unwrap();
            for i in 0..1500_i64 {
                let day = 1 + (i % 28);
                let month = 1 + ((i / 28) % 12);
                let date = format!("2025-{month:02}-{day:02}");
                let reviewed = if i < 750 { 0 } else { 1 };
                let ts = format!("{date}T12:{:02}:00Z", i % 60);
                stmt.execute(rusqlite::params![
                    format!("tx-perf-test-{i}"),
                    acct_id,
                    format!("fp-perf-test-{i}"),
                    date,
                    -(500 + (i % 5000)),
                    format!("RAW MERCHANT #{i} SAN FRANCISCO CA"),
                    format!("Perf Merchant {}", i % 40),
                    reviewed,
                    ts,
                ])
                .unwrap();
            }
        }
        tx.commit().unwrap();

        // Verify EXPLAIN QUERY PLAN avoids temp B-tree sorting on both All and Triage queries.
        let explain = |sql: &str| -> Vec<String> {
            let mut s = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
            s.query_map([DEMO_ALEX_ID], |r| r.get::<_, String>(3))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
        };

        let all_plan = explain(
            "SELECT t.id FROM transactions t
             JOIN accounts a ON a.id = t.account_id
             WHERE (a.visibility = 'shared' OR a.owner_user_id = ?)
               AND t.is_hidden = 0 AND a.is_hidden = 0
             ORDER BY t.posted_date DESC, t.created_at DESC",
        );
        let all_plan_joined = all_plan.join(" | ");
        assert!(
            all_plan_joined.contains("idx_transactions_visible_date"),
            "expected idx_transactions_visible_date in plan: {all_plan_joined}"
        );
        assert!(
            !all_plan_joined.contains("USE TEMP B-TREE FOR ORDER BY"),
            "unexpected temp B-tree sort in all-transactions plan: {all_plan_joined}"
        );

        let triage_plan = explain(
            "SELECT t.id FROM transactions t
             JOIN accounts a ON a.id = t.account_id
             WHERE (a.visibility = 'shared' OR a.owner_user_id = ?)
               AND t.is_reviewed = 0 AND t.is_hidden = 0 AND a.is_hidden = 0
             ORDER BY t.posted_date DESC, t.created_at DESC",
        );
        let triage_plan_joined = triage_plan.join(" | ");
        assert!(
            triage_plan_joined.contains("idx_transactions_triage_date"),
            "expected idx_transactions_triage_date in plan: {triage_plan_joined}"
        );
        assert!(
            !triage_plan_joined.contains("USE TEMP B-TREE FOR ORDER BY"),
            "unexpected temp B-tree sort in triage plan: {triage_plan_joined}"
        );
    }

    let app = build_router(state);

    // 1. Plain JSON request (no Accept: application/gzip) returns application/json
    let req_plain = Request::builder()
        .method(Method::GET)
        .uri("/api/v1/transactions")
        .body(Body::empty())
        .unwrap();
    let resp_plain = app.clone().oneshot(req_plain).await.unwrap();
    assert_eq!(resp_plain.status(), StatusCode::OK);
    assert_eq!(
        resp_plain.headers().get(header::CONTENT_TYPE).unwrap(),
        "application/json"
    );
    let plain_bytes = axum::body::to_bytes(resp_plain.into_body(), 10 * 1024 * 1024)
        .await
        .unwrap();
    let plain_json: Vec<Value> = serde_json::from_slice(&plain_bytes).unwrap();
    assert!(plain_json.len() >= 1500);

    // 2. Gzip-negotiated request returns application/gzip, drastically smaller, identical payload
    let req_gz = Request::builder()
        .method(Method::GET)
        .uri("/api/v1/transactions")
        .header(header::ACCEPT, "application/gzip, application/json")
        .body(Body::empty())
        .unwrap();
    let resp_gz = app.clone().oneshot(req_gz).await.unwrap();
    assert_eq!(resp_gz.status(), StatusCode::OK);
    assert_eq!(
        resp_gz.headers().get(header::CONTENT_TYPE).unwrap(),
        "application/gzip"
    );
    assert_eq!(resp_gz.headers().get(header::VARY).unwrap(), "Accept");
    let gz_bytes = axum::body::to_bytes(resp_gz.into_body(), 10 * 1024 * 1024)
        .await
        .unwrap();
    assert!(
        gz_bytes.len() * 4 < plain_bytes.len(),
        "expected >=4x gzip reduction (raw={}B, gz={}B)",
        plain_bytes.len(),
        gz_bytes.len()
    );

    let mut decoder = flate2::read::GzDecoder::new(gz_bytes.as_ref());
    let mut decompressed = Vec::new();
    decoder.read_to_end(&mut decompressed).unwrap();
    assert_eq!(decompressed, plain_bytes.as_ref());
}
