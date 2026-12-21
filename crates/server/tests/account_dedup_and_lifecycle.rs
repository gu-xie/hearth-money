//! Integration tests for:
//! 1. Automatic cross-connection joint-account deduplication (SimpleFIN multi-member feeds)
//! 2. Persistent account renaming (custom name survives sync + reset to bank name)
//! 3. Hidden account filtering across ledger & analytics (while preserved in JSON backup)
//! 4. Connection delete: Disconnect (with secondary-feed promotion) vs Disconnect & Purge
//! 5. Admin Reset Vault with extra confirmation guard

use axum::body::Body;
use axum::extract::State as AxumState;
use axum::http::{header, Method, Request, StatusCode};
use axum::routing::get;
use axum::{Json, Router};
use hearth_core::vault::SecretStore;
use hearth_server::build_router;
use hearth_server::state::AppState;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::net::TcpListener;
use tower::ServiceExt;

async fn send_json(
    app: &Router,
    method: Method,
    uri: &str,
    cookie: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, axum::http::HeaderMap, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(c) = cookie {
        builder = builder.header(header::COOKIE, c);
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
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).to_string()))
    };
    (status, headers, json_val)
}

fn extract_cookie(headers: &axum::http::HeaderMap) -> String {
    headers
        .get(header::SET_COOKIE)
        .expect("Set-Cookie header")
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string()
}

async fn reset_vault_live(app: &Router, cookie: &str, clear_ai_keys: bool) -> (StatusCode, Value) {
    let (st, _, summary) = send_json(
        app,
        Method::GET,
        "/api/v1/privacy/vault-summary",
        Some(cookie),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "vault-summary failed: {summary}");
    let (st, _, res) = send_json(
        app,
        Method::POST,
        "/api/v1/privacy/reset-vault",
        Some(cookie),
        Some(json!({
            "confirm_phrase": "RESET VAULT",
            "acknowledge_permanent": true,
            "clear_ai_keys": clear_ai_keys,
            "expected_vault_instance_id": summary["vault_instance_id"],
            "expected_vault_generation": summary["vault_generation"]
        })),
    )
    .await;
    (st, res)
}

/// Starts a local mock SimpleFIN server serving `/feed/{name}/accounts` from shared mutable payloads.
async fn start_fake_simplefin(
    feeds: Arc<Mutex<HashMap<String, Value>>>,
) -> (String, tokio::task::JoinHandle<()>) {
    let app = Router::new()
        .route(
            "/feed/{name}/accounts",
            get(
                |AxumState(map): AxumState<Arc<Mutex<HashMap<String, Value>>>>,
                 axum::extract::Path(name): axum::extract::Path<String>| async move {
                    let payload = map
                        .lock()
                        .unwrap()
                        .get(&name)
                        .cloned()
                        .unwrap_or_else(|| json!({"errors": [], "accounts": []}));
                    Json(payload)
                },
            ),
        )
        .with_state(feeds);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://user:pass@127.0.0.1:{}", addr.port()), handle)
}

async fn setup_household_with_two_users() -> (AppState, Router, String, String) {
    let state = AppState::new_in_memory_fresh().unwrap();
    let app = build_router(state.clone());

    // Admin (Person A)
    let (st, hdrs, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/setup",
        None,
        Some(json!({
            "email": "alex@household.test",
            "display_name": "Alex",
            "password": "CorrectHorseBattery1!"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let cookie_a = extract_cookie(&hdrs);

    // Member (Person B)
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/household/users",
        Some(&cookie_a),
        Some(json!({
            "email": "sam@household.test",
            "display_name": "Sam",
            "password": "AnotherStrongPassword2!",
            "role": "member"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, hdrs_b, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/login",
        None,
        Some(json!({
            "email": "sam@household.test",
            "password": "AnotherStrongPassword2!"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let cookie_b = extract_cookie(&hdrs_b);

    (state, app, cookie_a, cookie_b)
}

#[tokio::test]
async fn simplefin_joint_account_auto_dedup_persistent_rename_and_privacy_isolation() {
    let (_state, app, cookie_a, cookie_b) = setup_household_with_two_users().await;

    let feeds = Arc::new(Mutex::new(HashMap::new()));
    feeds.lock().unwrap().insert(
        "alex".to_string(),
        json!({
            "errors": [],
            "accounts": [
                {
                    "org": { "name": "JPMorgan Chase Bank, N.A." },
                    "id": "alex-chk-1",
                    "name": "TOTAL CHECKING XXXXXX4321",
                    "currency": "USD",
                    "balance": "4200.00",
                    "balance-date": 1765929600,
                    "transactions": [
                        {
                            "id": "alex-tx-1",
                            "posted": 1765843200,
                            "amount": "-55.20",
                            "description": "WHOLE FOODS MARKET #102",
                            "payee": "Whole Foods Market",
                            "pending": false
                        }
                    ]
                },
                {
                    "org": { "name": "American Express" },
                    "id": "alex-card-nomask",
                    "name": "Platinum Card",
                    "currency": "USD",
                    "balance": "-1450.00",
                    "balance-date": 1765929600,
                    "transactions": [
                        {
                            "id": "alex-amex-1",
                            "posted": 1765843200,
                            "amount": "-12.50",
                            "description": "SQ *BLUE BOTTLE COFFEE",
                            "payee": "Blue Bottle Coffee",
                            "pending": false
                        },
                        {
                            "id": "alex-amex-2",
                            "posted": 1765756800,
                            "amount": "-84.00",
                            "description": "DELTA AIR LINES",
                            "payee": "Delta Air Lines",
                            "pending": false
                        }
                    ]
                },
                {
                    "org": { "name": "Chase Bank" },
                    "id": "alex-priv-sav",
                    "name": "Personal Savings (...9999)",
                    "currency": "USD",
                    "balance": "10000.00",
                    "balance-date": 1765929600,
                    "transactions": []
                }
            ]
        }),
    );

    // Sam's SimpleFIN exposes:
    // 1. Same joint Chase checking (different external ID, slightly different org string, same mask 4321)
    // 2. Same maskless Amex card (different external ID & slightly different balance, matched via 2 overlapping txs)
    // 3. A savings account with mask 9999 at Chase (must NOT match Alex's private savings!)
    // 4. Sam's own Ally Savings (1111)
    feeds.lock().unwrap().insert(
        "sam".to_string(),
        json!({
            "errors": [],
            "accounts": [
                {
                    "org": { "name": "Chase" },
                    "id": "sam-chk-joint",
                    "name": "Chase Total Checking (...4321)",
                    "currency": "USD",
                    "balance": "4200.00",
                    "balance-date": 1765929600,
                    "transactions": [
                        {
                            "id": "sam-tx-dup-1",
                            "posted": 1765843200,
                            "amount": "-55.20",
                            "description": "WHOLE FOODS MARKET #102",
                            "payee": "Whole Foods Market",
                            "pending": false
                        }
                    ]
                },
                {
                    "org": { "name": "Amex" },
                    "id": "sam-amex-joint",
                    "name": "Joint Platinum",
                    "currency": "USD",
                    "balance": "-1465.00",
                    "balance-date": 1765929600,
                    "transactions": [
                        {
                            "id": "sam-amex-dup-1",
                            "posted": 1765843200,
                            "amount": "-12.50",
                            "description": "BLUE BOTTLE COFFEE",
                            "payee": "Blue Bottle Coffee",
                            "pending": false
                        },
                        {
                            "id": "sam-amex-dup-2",
                            "posted": 1765756800,
                            "amount": "-84.00",
                            "description": "DELTA AIR LINES",
                            "payee": "Delta Air Lines",
                            "pending": false
                        }
                    ]
                },
                {
                    "org": { "name": "Chase Bank" },
                    "id": "sam-own-sav",
                    "name": "Personal Savings (...9999)",
                    "currency": "USD",
                    "balance": "10000.00",
                    "balance-date": 1765929600,
                    "transactions": []
                },
                {
                    "org": { "name": "Ally Bank" },
                    "id": "sam-ally-1",
                    "name": "Ally High Yield Savings (...1111)",
                    "currency": "USD",
                    "balance": "5000.00",
                    "balance-date": 1765929600,
                    "transactions": [
                        {
                            "id": "sam-ally-tx-1",
                            "posted": 1765843200,
                            "amount": "25.00",
                            "description": "INTEREST PAID",
                            "payee": "Ally Bank",
                            "pending": false
                        }
                    ]
                }
            ]
        }),
    );

    let (base_url, server_handle) = start_fake_simplefin(Arc::clone(&feeds)).await;

    // 1. Alex connects SimpleFIN & syncs
    let (st, _, claim_a) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections/simplefin/claim",
        Some(&cookie_a),
        Some(json!({
            "setup_token": format!("{base_url}/feed/alex"),
            "display_name": "Alex SimpleFIN",
            "sync_now": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{claim_a}");
    let conn_a_id = claim_a["connection"]["id"].as_str().unwrap().to_string();
    assert_eq!(claim_a["sync"]["updated_accounts"], 3);
    assert_eq!(claim_a["sync"]["deduplicated_accounts"], 0);

    // Find Alex's accounts: mark Personal Savings private, and rename TOTAL CHECKING -> "Joint Checking"
    let (st, _, accts_a) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_a), None).await;
    assert_eq!(st, StatusCode::OK);
    let accts_arr = accts_a.as_array().unwrap();
    let chk = accts_arr
        .iter()
        .find(|a| a["external_id"] == "alex-chk-1")
        .unwrap();
    let chk_id = chk["id"].as_str().unwrap().to_string();
    let priv_sav_id = accts_arr
        .iter()
        .find(|a| a["external_id"] == "alex-priv-sav")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();

    // Mark Alex's Personal Savings as private
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{priv_sav_id}"),
        Some(&cookie_a),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Rename Chase Checking to "Joint Checking"
    let (st, _, renamed) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{chk_id}"),
        Some(&cookie_a),
        Some(json!({ "name": "Joint Checking" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{renamed}");
    assert_eq!(renamed["name"], "Joint Checking");
    assert_eq!(renamed["is_name_custom"], true);
    assert_eq!(renamed["provider_name"], "TOTAL CHECKING XXXXXX4321");

    // Re-sync Alex's SimpleFIN: custom name MUST survive bank sync!
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{conn_a_id}/sync"),
        Some(&cookie_a),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, accts_after_resync) =
        send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_a), None).await;
    let chk_after = accts_after_resync
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["id"] == chk_id)
        .unwrap();
    assert_eq!(chk_after["name"], "Joint Checking");
    assert_eq!(chk_after["is_name_custom"], true);
    assert_eq!(chk_after["provider_name"], "TOTAL CHECKING XXXXXX4321");

    // 2. Sam connects SimpleFIN & syncs -> should automatically deduplicate 2 joint accounts,
    // NEVER match Alex's private savings, and create Sam's 2 non-duplicate accounts!
    let (st, _, claim_b) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections/simplefin/claim",
        Some(&cookie_b),
        Some(json!({
            "setup_token": format!("{base_url}/feed/sam"),
            "display_name": "Sam SimpleFIN",
            "sync_now": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{claim_b}");
    let conn_b_id = claim_b["connection"]["id"].as_str().unwrap().to_string();
    assert_eq!(claim_b["sync"]["deduplicated_accounts"], 2, "{claim_b}");
    assert_eq!(claim_b["sync"]["updated_accounts"], 2, "{claim_b}");
    assert_eq!(claim_b["sync"]["added"], 1, "only Ally tx should be added, zero joint duplicates");

    // Inspect Sam's connection links
    let (st, _, links) = send_json(
        &app,
        Method::GET,
        &format!("/api/v1/connections/{conn_b_id}/links"),
        Some(&cookie_b),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let links_arr = links.as_array().unwrap();
    assert_eq!(links_arr.len(), 2);
    assert!(links_arr
        .iter()
        .any(|l| l["external_id"] == "sam-chk-joint" && l["linked_account_name"] == "Joint Checking"));
    assert!(links_arr
        .iter()
        .any(|l| l["external_id"] == "sam-amex-joint" && l["match_reason"] == "transactions"));

    // Verify Sam can separate a deduplicated account if desired
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{conn_b_id}/links/separate"),
        Some(&cookie_b),
        Some(json!({ "external_id": "sam-amex-joint" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _, resync_b) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{conn_b_id}/sync"),
        Some(&cookie_b),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(resync_b["deduplicated_accounts"], 1);
    assert_eq!(resync_b["updated_accounts"], 3);

    // Verify reset_name restores provider_name on Joint Checking
    let (st, _, restored) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{chk_id}"),
        Some(&cookie_a),
        Some(json!({ "reset_name": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(restored["name"], "TOTAL CHECKING XXXXXX4321");
    assert_eq!(restored["is_name_custom"], false);

    server_handle.abort();
}

#[tokio::test]
async fn connection_purge_vs_disconnect_promotion_and_hidden_account_filtering() {
    let (state, app, cookie_a, cookie_b) = setup_household_with_two_users().await;

    let feeds = Arc::new(Mutex::new(HashMap::new()));
    feeds.lock().unwrap().insert(
        "alex".to_string(),
        json!({
            "errors": [],
            "accounts": [
                {
                    "org": { "name": "Chase Bank" },
                    "id": "a-joint-1",
                    "name": "Joint Checking (...4321)",
                    "currency": "USD",
                    "balance": "3000.00",
                    "balance-date": 1765929600,
                    "transactions": [
                        {
                            "id": "tx-a-1",
                            "posted": 1765843200,
                            "amount": "-40.00",
                            "description": "TRADER JOES",
                            "payee": "Trader Joe's",
                            "pending": false
                        }
                    ]
                }
            ]
        }),
    );
    feeds.lock().unwrap().insert(
        "sam".to_string(),
        json!({
            "errors": [],
            "accounts": [
                {
                    "org": { "name": "Chase" },
                    "id": "s-joint-1",
                    "name": "Joint Checking (...4321)",
                    "currency": "USD",
                    "balance": "3000.00",
                    "balance-date": 1765929600,
                    "transactions": []
                },
                {
                    "org": { "name": "Ally Bank" },
                    "id": "s-ally-1",
                    "name": "Sam Checking (...7777)",
                    "currency": "USD",
                    "balance": "1200.00",
                    "balance-date": 1765929600,
                    "transactions": [
                        {
                            "id": "tx-s-1",
                            "posted": 1765843200,
                            "amount": "-15.00",
                            "description": "COFFEE SHOP",
                            "payee": "Coffee Shop",
                            "pending": false
                        }
                    ]
                }
            ]
        }),
    );

    let (base_url, server_handle) = start_fake_simplefin(Arc::clone(&feeds)).await;

    let (_, _, claim_a) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections/simplefin/claim",
        Some(&cookie_a),
        Some(json!({ "setup_token": format!("{base_url}/feed/alex"), "display_name": "Alex Feed", "sync_now": true })),
    )
    .await;
    let conn_a_id = claim_a["connection"]["id"].as_str().unwrap().to_string();

    let (_, _, claim_b) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections/simplefin/claim",
        Some(&cookie_b),
        Some(json!({ "setup_token": format!("{base_url}/feed/sam"), "display_name": "Sam Feed", "sync_now": true })),
    )
    .await;
    let conn_b_id = claim_b["connection"]["id"].as_str().unwrap().to_string();
    assert_eq!(claim_b["sync"]["deduplicated_accounts"], 1);

    // 1. Check Sam's purge preview: 1 primary account, 1 tx, 1 linked joint account untouched
    let (st, _, preview_b) = send_json(
        &app,
        Method::GET,
        &format!("/api/v1/connections/{conn_b_id}/purge-preview"),
        Some(&cookie_b),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{preview_b}");
    assert_eq!(preview_b["account_count"], 1);
    assert_eq!(preview_b["transaction_count"], 1);
    assert_eq!(preview_b["linked_joint_account_count"], 1);

    // 2. Test hidden account filtering on Sam's Ally account before purging
    let ally_id = preview_b["accounts"][0]["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{ally_id}"),
        Some(&cookie_b),
        Some(json!({ "is_hidden": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Default transactions listing must exclude hidden account's transactions
    let (st, _, txs) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_a), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(txs.as_array().unwrap().len(), 1);
    assert_eq!(txs[0]["merchant_name"], "Trader Joe's");

    // JSON backup export still includes all accounts & transactions (including hidden)
    let (st, _, exported) =
        send_json(&app, Method::GET, "/api/v1/export/json", Some(&cookie_a), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(exported["transactions"].as_array().unwrap().len(), 2);

    // 3. Refresh purge preview (since hiding Ally updated its row) and Disconnect & Purge Sam's feed!
    let (_, _, preview_b_fresh) = send_json(
        &app,
        Method::GET,
        &format!("/api/v1/connections/{conn_b_id}/purge-preview"),
        Some(&cookie_b),
        None,
    )
    .await;
    let rev_b = preview_b_fresh["preview_revision"].as_str().unwrap().to_string();
    let (st, _, del_b) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/v1/connections/{conn_b_id}?purge=true&preview_revision={rev_b}"),
        Some(&cookie_b),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{del_b}");
    assert_eq!(del_b["purged"], true);
    assert_eq!(del_b["purged_accounts"], 1);
    assert_eq!(del_b["purged_transactions"], 1);

    // Vault secret for conn_b must be gone
    let secret_key_b = format!("connector.{conn_b_id}.access_url");
    assert!(state.vault.get(&secret_key_b).unwrap().is_none());

    // Re-connect Sam so joint link is re-established, then disconnect Alex (purge=false) ->
    // Sam's feed must be promoted onto the joint account automatically!
    let (_, _, claim_b2) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections/simplefin/claim",
        Some(&cookie_b),
        Some(json!({ "setup_token": format!("{base_url}/feed/sam"), "display_name": "Sam Feed 2", "sync_now": true })),
    )
    .await;
    let conn_b2_id = claim_b2["connection"]["id"].as_str().unwrap().to_string();
    assert_eq!(claim_b2["sync"]["deduplicated_accounts"], 1);

    let (st, _, del_a) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/v1/connections/{conn_a_id}?purge=false"),
        Some(&cookie_a),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{del_a}");
    assert_eq!(del_a["purged"], false);

    let (_, _, accts_after) =
        send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_a), None).await;
    let joint = accts_after
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["mask"] == "4321")
        .expect("joint account must survive disconnect");
    assert_eq!(
        joint["connection_id"].as_str(),
        Some(conn_b2_id.as_str()),
        "secondary linked feed must be promoted when primary is disconnected"
    );
    assert_eq!(joint["external_id"], "s-joint-1");

    server_handle.abort();
}

#[tokio::test]
async fn reset_vault_requires_admin_and_exact_confirmation_then_wipes_cleanly() {
    let (state, app, cookie_a, cookie_b) = setup_household_with_two_users().await;

    // Seed an account, transaction, connector secret, and AI key
    let (st, _, acct) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts",
        Some(&cookie_a),
        Some(json!({
            "name": "Checking",
            "institution_name": "Chase",
            "account_type": "checking",
            "current_balance_cents": 250000
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let acct_id = acct["id"].as_str().unwrap().to_string();

    let (st, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/transactions",
        Some(&cookie_a),
        Some(json!({
            "account_id": acct_id,
            "posted_date": "2026-05-01",
            "amount_cents": -1999,
            "merchant_name": "Coffee"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    state.vault.set("connector.test.access_url", "secret-bank-url").unwrap();
    state.vault.set("ai.insights.api_key", "secret-ai-key").unwrap();

    // Non-admin member cannot view summary or reset vault
    let (st, _, _) = send_json(&app, Method::GET, "/api/v1/privacy/vault-summary", Some(&cookie_b), None).await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/privacy/reset-vault",
        Some(&cookie_b),
        Some(json!({ "confirm_phrase": "RESET VAULT", "acknowledge_permanent": true })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Admin summary returns live counts
    let (st, _, summary) =
        send_json(&app, Method::GET, "/api/v1/privacy/vault-summary", Some(&cookie_a), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(summary["accounts"], 1);
    assert_eq!(summary["transactions"], 1);

    // Wrong phrase or missing ack is rejected with 400 and preserves data
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/privacy/reset-vault",
        Some(&cookie_a),
        Some(json!({ "confirm_phrase": "reset vault", "acknowledge_permanent": true })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    let (st, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/privacy/reset-vault",
        Some(&cookie_a),
        Some(json!({ "confirm_phrase": "RESET VAULT", "acknowledge_permanent": false })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Valid reset without clear_ai_keys wipes financial data & connector secrets, preserves AI key & sessions
    let (st, res) = reset_vault_live(&app, &cookie_a, false).await;
    assert_eq!(st, StatusCode::OK, "{res}");
    assert_eq!(res["reset"], true);
    assert_eq!(res["wiped_accounts"], 1);
    assert_eq!(res["wiped_transactions"], 1);
    assert_eq!(res["cleared_ai_keys"], false);

    assert!(state.vault.get("connector.test.access_url").unwrap().is_none());
    assert!(state.vault.get("ai.insights.api_key").unwrap().is_some());

    // Session still works, accounts & transactions are empty, default categories are re-seeded
    let (st, _, accts) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_a), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(accts.as_array().unwrap().len(), 0);

    let (st, _, cats) = send_json(&app, Method::GET, "/api/v1/categories", Some(&cookie_a), None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(!cats.as_array().unwrap().is_empty(), "default categories must be re-seeded");

    // Reset with clear_ai_keys: true also purges AI secrets
    let (st, res2) = reset_vault_live(&app, &cookie_a, true).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(res2["cleared_ai_keys"], true);
    assert!(state.vault.get("ai.insights.api_key").unwrap().is_none());
}

#[tokio::test]
async fn astra_h1_h2_h3_h4_h5_h7_m8_m13_security_privacy_dedup_and_reset_guards() {
    let (state, app, cookie_a, cookie_b) = setup_household_with_two_users().await;

    let feeds = Arc::new(Mutex::new(HashMap::new()));
    feeds.lock().unwrap().insert(
        "alex".to_string(),
        json!({
            "errors": [],
            "accounts": [
                {
                    "org": { "name": "Chase Bank" },
                    "id": "a-chk-1",
                    "name": "Chase Checking (...4321)",
                    "currency": "USD",
                    "balance": "2000.00",
                    "balance-date": 1765929600,
                    "transactions": []
                },
                {
                    "org": { "name": "Chase Bank" },
                    "id": "a-sav-1111",
                    "name": "Savings (...1111)",
                    "currency": "USD",
                    "balance": "1000.00",
                    "balance-date": 1765929600,
                    "transactions": [
                        {
                            "id": "a-sav-tx-1",
                            "posted": 1765843200,
                            "amount": "50.00",
                            "description": "MONTHLY TRANSFER",
                            "payee": "Monthly Transfer",
                            "pending": false
                        },
                        {
                            "id": "a-sav-tx-2",
                            "posted": 1765756800,
                            "amount": "25.00",
                            "description": "INTEREST PAID",
                            "payee": "Interest Paid",
                            "pending": false
                        }
                    ]
                }
            ]
        }),
    );
    feeds.lock().unwrap().insert(
        "sam".to_string(),
        json!({
            "errors": [],
            "accounts": [
                {
                    "org": { "name": "Chase" },
                    "id": "s-chk-1",
                    "name": "Chase Checking (...4321)",
                    "currency": "USD",
                    "balance": "2000.00",
                    "balance-date": 1765929600,
                    "transactions": []
                },
                // Astra H4: contradictory mask 2222 with identical name, balance, and 2 matching txs
                // MUST NOT auto-merge into Savings (...1111).
                {
                    "org": { "name": "Chase" },
                    "id": "s-sav-2222",
                    "name": "Savings (...2222)",
                    "currency": "USD",
                    "balance": "1000.00",
                    "balance-date": 1765929600,
                    "transactions": [
                        {
                            "id": "s-sav-tx-1",
                            "posted": 1765843200,
                            "amount": "50.00",
                            "description": "MONTHLY TRANSFER",
                            "payee": "Monthly Transfer",
                            "pending": false
                        },
                        {
                            "id": "s-sav-tx-2",
                            "posted": 1765756800,
                            "amount": "25.00",
                            "description": "INTEREST PAID",
                            "payee": "Interest Paid",
                            "pending": false
                        }
                    ]
                }
            ]
        }),
    );

    let (base_url, server_handle) = start_fake_simplefin(Arc::clone(&feeds)).await;

    let (_, _, claim_a) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections/simplefin/claim",
        Some(&cookie_a),
        Some(json!({ "setup_token": format!("{base_url}/feed/alex"), "display_name": "Alex Feed", "sync_now": true })),
    )
    .await;
    let conn_a_id = claim_a["connection"]["id"].as_str().unwrap().to_string();

    let (_, _, claim_b) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections/simplefin/claim",
        Some(&cookie_b),
        Some(json!({ "setup_token": format!("{base_url}/feed/sam"), "display_name": "Sam Feed", "sync_now": true })),
    )
    .await;
    let conn_b_id = claim_b["connection"]["id"].as_str().unwrap().to_string();

    // H4: only Checking (...4321) deduplicates; Savings (...2222) stays separate despite matching name+balance+txs.
    assert_eq!(claim_b["sync"]["deduplicated_accounts"], 1, "{claim_b}");
    assert_eq!(claim_b["sync"]["updated_accounts"], 1, "{claim_b}");

    // H1 + H2: Alex flips the previously linked shared Checking to private and renames it.
    let (_, _, accts_a) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_a), None).await;
    let alex_chk_id = accts_a
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["external_id"] == "a-chk-1")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();

    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{alex_chk_id}"),
        Some(&cookie_a),
        Some(json!({ "visibility": "private", "name": "Secret Alex Checking" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Sam syncs again: must NOT receive Alex's private account name/ID in deduplicated_details.
    let (st, _, sync_b) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{conn_b_id}/sync"),
        Some(&cookie_b),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{sync_b}");
    assert_eq!(sync_b["deduplicated_accounts"], 0, "{sync_b}");
    assert!(!sync_b.to_string().contains("Secret Alex Checking"));

    // H2: Sam makes Sam's Savings (...2222) private; admin (Alex) must NOT see its name in
    // purge-preview and must receive 403 Forbidden if attempting ?purge=true on Sam's connection.
    let (_, _, accts_b) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_b), None).await;
    let sam_sav_id = accts_b
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["external_id"] == "s-sav-2222")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{sam_sav_id}"),
        Some(&cookie_b),
        Some(json!({ "visibility": "private", "name": "Sam Private Vault" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Seed a private recurring series tied to Sam's private savings account (for H3)
    {
        let db = state.lock_db().unwrap();
        db.conn()
            .execute(
                "INSERT INTO recurring_series (id, merchant_name, account_id, cadence, expected_amount_cents, last_amount_cents, next_expected_date, status, created_at, updated_at)
                 VALUES ('rec-sam-priv', 'Private Therapy Co', ?1, 'monthly', -20000, -20000, '2026-07-01', 'active', '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z')",
                [&sam_sav_id],
            )
            .unwrap();
    }

    // Admin purge-preview on Sam's connection must NOT leak "Sam Private Vault" and must report purge_blocked_reason
    let (st, _, admin_preview) = send_json(
        &app,
        Method::GET,
        &format!("/api/v1/connections/{conn_b_id}/purge-preview"),
        Some(&cookie_a),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{admin_preview}");
    assert!(!admin_preview.to_string().contains("Sam Private Vault"));
    assert!(admin_preview["purge_blocked_reason"].as_str().is_some());

    // Admin attempting ?purge=true on Sam's connection with private account gets 403
    let admin_rev_b = admin_preview["preview_revision"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/v1/connections/{conn_b_id}?purge=true&preview_revision={admin_rev_b}"),
        Some(&cookie_a),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // H3 + M13: Sam purges Sam's own feed -> private recurring_series is deleted (not exposed to Alex),
    // and calling POST /api/v1/undo does NOT claim to undo the purge.
    let (_, _, sam_preview_b) = send_json(
        &app,
        Method::GET,
        &format!("/api/v1/connections/{conn_b_id}/purge-preview"),
        Some(&cookie_b),
        None,
    )
    .await;
    let sam_rev_b = sam_preview_b["preview_revision"].as_str().unwrap().to_string();
    let (st, _, del_b) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/v1/connections/{conn_b_id}?purge=true&preview_revision={sam_rev_b}"),
        Some(&cookie_b),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{del_b}");

    let (st, _, alex_recurring) =
        send_json(&app, Method::GET, "/api/v1/recurring", Some(&cookie_a), None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(!alex_recurring.to_string().contains("Private Therapy Co"));

    let (st, _, undo_res) =
        send_json(&app, Method::POST, "/api/v1/undo", Some(&cookie_b), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(undo_res["undone"], false, "purge must not produce an undoable op_log entry");

    // H7 + L1: Reset vault rejects whitespace-padded phrase and wipes plaid.byo.* + assets.* secrets + cached state!
    state.vault.set("plaid.byo.client_id", "cid-123").unwrap();
    state.vault.set("plaid.byo.secret", "sec-456").unwrap();
    state.vault.set("plaid.byo.environment", "sandbox").unwrap();
    state.vault.set("assets.zillow.user-a", "zillow-key").unwrap();
    state.vault.set("assets.vinaudit.user-a", "vinaudit-key").unwrap();
    state.set_plaid_byo_configured(true);
    assert!(state.is_plaid_byo_configured());

    let (st, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/privacy/reset-vault",
        Some(&cookie_a),
        Some(json!({ "confirm_phrase": " RESET VAULT ", "acknowledge_permanent": true })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    let (st, _) = reset_vault_live(&app, &cookie_a, false).await;
    assert_eq!(st, StatusCode::OK);
    assert!(!state.is_plaid_byo_configured());
    assert!(state.vault.get("plaid.byo.client_id").unwrap().is_none());
    assert!(state.vault.get("plaid.byo.secret").unwrap().is_none());
    assert!(state.vault.get("plaid.byo.environment").unwrap().is_none());
    assert!(state.vault.get("assets.zillow.user-a").unwrap().is_none());
    assert!(state.vault.get("assets.vinaudit.user-a").unwrap().is_none());

    // Replacing the now-deleted connection must return 404 and leave zero connector secrets behind.
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections/simplefin/claim",
        Some(&cookie_a),
        Some(json!({
            "setup_token": format!("{base_url}/feed/alex"),
            "display_name": "Alex Feed",
            "replace_connection_id": conn_a_id,
            "sync_now": false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    assert!(state
        .vault
        .get(&format!("connector.{conn_a_id}.access_url"))
        .unwrap()
        .is_none());

    server_handle.abort();
}

#[tokio::test]
async fn astra_r2_private_links_promoted_purge_revision_cursor_race_competing_claims_year_masks_and_merge() {
    use tokio::sync::{Mutex as TokioMutex, Notify};

    // Start a dynamic fake SimpleFIN server that supports:
    // - normal feeds (`/feed/a`, `/feed/b`, `/feed/sam1`, `/feed/sam2`, `/feed/compete`, `/feed/year1`, `/feed/year2`)
    // - a race-triggering feed (`/feed/race`) that notifies on first incremental sync so we can
    //   call `separate` mid-flight and verify cursor reset is NOT overwritten!
    let race_started = Arc::new(Notify::new());
    let race_continue = Arc::new(Notify::new());
    let race_hits = Arc::new(TokioMutex::new(0usize));

    let rs = Arc::clone(&race_started);
    let rc = Arc::clone(&race_continue);
    let rh = Arc::clone(&race_hits);

    let fake_app = Router::new().route(
        "/data/{who}/accounts",
        get({
            move |axum::extract::Path(who): axum::extract::Path<String>,
                  axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>| {
                    let rs = Arc::clone(&rs);
                    let rc = Arc::clone(&rc);
                    let rh = Arc::clone(&rh);
                    async move {
                        let ts_old = 1765000000i64;
                        let ts_new = 1766000000i64;
                        match who.as_str() {
                            // Sam's two feeds exposing the same private checking account
                            "sam1" => Json(json!({
                                "errors": [],
                                "accounts": [{
                                    "org": { "name": "Chase Bank", "domain": "chase.com" },
                                    "id": "s1-priv-1",
                                    "name": "Sam Secret Checking (...7777)",
                                    "currency": "USD",
                                    "balance": "1500.00",
                                    "available-balance": "1500.00",
                                    "balance-date": ts_new,
                                    "transactions": []
                                }]
                            })),
                            "sam2" => Json(json!({
                                "errors": [],
                                "accounts": [{
                                    "org": { "name": "Chase Bank", "domain": "chase.com" },
                                    "id": "s2-priv-1",
                                    "name": "Sam Secret Checking (...7777)",
                                    "currency": "USD",
                                    "balance": "1500.00",
                                    "available-balance": "1500.00",
                                    "balance-date": ts_new,
                                    "transactions": []
                                }]
                            })),
                            // Alex + Sam joint account for promoted-purge (H2), revision conflict (H8), and direct delete (H5b)
                            "alex_joint" => Json(json!({
                                "errors": [],
                                "accounts": [{
                                    "org": { "name": "Capital One", "domain": "capitalone.com" },
                                    "id": "aj-1",
                                    "name": "Joint Checking (...8888)",
                                    "currency": "USD",
                                    "balance": "2500.00",
                                    "available-balance": "2500.00",
                                    "balance-date": ts_new,
                                    "transactions": [{
                                        "id": "tx-aj-1", "posted": ts_new, "amount": "-40.00",
                                        "description": "GROCERY", "payee": "Grocery"
                                    }]
                                }]
                            })),
                            "sam_joint" => Json(json!({
                                "errors": [],
                                "accounts": [{
                                    "org": { "name": "Capital One", "domain": "capitalone.com" },
                                    "id": "sj-1",
                                    "name": "Joint Checking (...8888)",
                                    "currency": "USD",
                                    "balance": "2500.00",
                                    "available-balance": "2500.00",
                                    "balance-date": ts_new,
                                    "transactions": [{
                                        "id": "tx-sj-1", "posted": ts_new, "amount": "-40.00",
                                        "description": "GROCERY", "payee": "Grocery"
                                    }]
                                }]
                            })),
                            // M14: Two distinct Fidelity Target Retirement 2050 accounts
                            "year1" => Json(json!({
                                "errors": [],
                                "accounts": [{
                                    "org": { "name": "Fidelity", "domain": "fidelity.com" },
                                    "id": "fid-y1",
                                    "name": "Target Retirement 2050",
                                    "currency": "USD",
                                    "balance": "50000.00",
                                    "available-balance": "50000.00",
                                    "balance-date": ts_new,
                                    "transactions": []
                                }]
                            })),
                            "year2" => Json(json!({
                                "errors": [],
                                "accounts": [{
                                    "org": { "name": "Fidelity", "domain": "fidelity.com" },
                                    "id": "fid-y2",
                                    "name": "Target Retirement 2050",
                                    "currency": "USD",
                                    "balance": "82000.00",
                                    "available-balance": "82000.00",
                                    "balance-date": ts_new,
                                    "transactions": []
                                }]
                            })),
                            // M10: Two competing new incoming accounts in one batch matching the same target
                            "compete_base" => Json(json!({
                                "errors": [],
                                "accounts": [{
                                    "org": { "name": "Wells Fargo", "domain": "wellsfargo.com" },
                                    "id": "wf-base",
                                    "name": "Checking (...5555)",
                                    "currency": "USD",
                                    "balance": "1000.00",
                                    "available-balance": "1000.00",
                                    "balance-date": ts_new,
                                    "transactions": []
                                }]
                            })),
                            "compete_two" => Json(json!({
                                "errors": [],
                                "accounts": [
                                    {
                                        "org": { "name": "Wells Fargo", "domain": "wellsfargo.com" },
                                        "id": "wf-c1",
                                        "name": "Checking (...5555)",
                                        "currency": "USD",
                                        "balance": "1000.00",
                                        "available-balance": "1000.00",
                                        "balance-date": ts_new,
                                        "transactions": []
                                    },
                                    {
                                        "org": { "name": "Wells Fargo", "domain": "wellsfargo.com" },
                                        "id": "wf-c2",
                                        "name": "Checking (...5555)",
                                        "currency": "USD",
                                        "balance": "1000.00",
                                        "available-balance": "1000.00",
                                        "balance-date": ts_new,
                                        "transactions": []
                                    }
                                ]
                            })),
                            // H5: Concurrent cursor reset during incremental sync
                            "race" => {
                                let start_date: i64 = params
                                    .get("start-date")
                                    .and_then(|s| s.parse().ok())
                                    .unwrap_or(0);
                                let now_unix = chrono::Utc::now().timestamp();
                                // Full lookback window (> 20 days ago) returns historical tx; 7-day incremental does not!
                                let is_full_backfill = start_date == 0 || (now_unix - start_date) > (20 * 86_400);
                                let is_balances_only = params.contains_key("balances-only");
                                // Pause ONLY on the first incremental sync request so the test can invoke
                                // `separate` mid-flight and verify cursor reset triggers full backfill!
                                if !is_balances_only && !is_full_backfill {
                                    let should_pause = {
                                        let mut hits = rh.lock().await;
                                        if *hits == 0 {
                                            *hits = 1;
                                            true
                                        } else {
                                            false
                                        }
                                    };
                                    if should_pause {
                                        rs.notify_one();
                                        rc.notified().await;
                                    }
                                }
                                let txs = if is_full_backfill {
                                    json!([
                                        { "id": "race-old-tx", "posted": ts_old, "amount": "-99.00", "description": "OLD HISTORY", "payee": "Old History" },
                                        { "id": "race-new-tx", "posted": ts_new, "amount": "-40.00", "description": "GROCERY", "payee": "Grocery" }
                                    ])
                                } else {
                                    json!([
                                        { "id": "race-new-tx", "posted": ts_new, "amount": "-40.00", "description": "GROCERY", "payee": "Grocery" }
                                    ])
                                };
                                Json(json!({
                                    "errors": [],
                                    "accounts": [{
                                        "org": { "name": "Capital One", "domain": "capitalone.com" },
                                        "id": "race-1",
                                        "name": "Joint Checking (...8888)",
                                        "currency": "USD",
                                        "balance": "2500.00",
                                        "available-balance": "2500.00",
                                        "balance-date": ts_new,
                                        "transactions": txs
                                    }]
                                }))
                            }
                            _ => Json(json!({ "errors": [], "accounts": [] })),
                        }
                    }
                }
            }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, fake_app).await;
    });
    let base_url = format!("http://u:p@{addr}");

    let (state, app, cookie_admin, cookie_sam) = setup_household_with_two_users().await;

    // --- H1: Same-owner private secondary link hidden from Admin, cannot be separated by Admin,
    //         and preserves private visibility when separated by owner ---
    let (_, _, c_s1) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections/simplefin/claim",
        Some(&cookie_sam),
        Some(json!({ "setup_token": format!("{base_url}/data/sam1"), "display_name": "Sam 1", "sync_now": true })),
    )
    .await;
    let _ = c_s1;
    let (_, _, sam_accts) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_sam), None).await;
    let sam_priv_id = sam_accts[0]["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{sam_priv_id}"),
        Some(&cookie_sam),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (_, _, c_s2) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections/simplefin/claim",
        Some(&cookie_sam),
        Some(json!({ "setup_token": format!("{base_url}/data/sam2"), "display_name": "Sam 2", "sync_now": true })),
    )
    .await;
    let conn_s2 = c_s2["connection"]["id"].as_str().unwrap().to_string();
    assert_eq!(c_s2["sync"]["deduplicated_accounts"], 1, "{c_s2}");

    // Admin inspecting Sam 2's links must see 0 rows (no private source_name/mask leak!)
    let (st, _, admin_links) = send_json(
        &app,
        Method::GET,
        &format!("/api/v1/connections/{conn_s2}/links"),
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(admin_links.as_array().unwrap().len(), 0, "{admin_links}");

    // Admin attempting to Separate Sam's private link gets 403 Forbidden
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{conn_s2}/links/separate"),
        Some(&cookie_admin),
        Some(json!({ "external_id": "s2-priv-1" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Owner (Sam) separates their own private link -> next sync materializes a PRIVATE account!
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{conn_s2}/links/separate"),
        Some(&cookie_sam),
        Some(json!({ "external_id": "s2-priv-1" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{conn_s2}/sync"),
        Some(&cookie_sam),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, admin_accts) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_admin), None).await;
    assert!(
        !admin_accts.to_string().contains("Sam Secret Checking"),
        "separated private link must NOT materialize as shared: {admin_accts}"
    );

    // --- H2 + H8: Promoted shared account cannot be purged by non-owner member, and stale revision -> 409 ---
    let (_, _, c_aj) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections/simplefin/claim",
        Some(&cookie_admin),
        Some(json!({ "setup_token": format!("{base_url}/data/alex_joint"), "display_name": "Alex Joint", "sync_now": true })),
    )
    .await;
    let conn_aj = c_aj["connection"]["id"].as_str().unwrap().to_string();
    let (_, _, c_sj) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections/simplefin/claim",
        Some(&cookie_sam),
        Some(json!({ "setup_token": format!("{base_url}/data/sam_joint"), "display_name": "Sam Joint", "sync_now": true })),
    )
    .await;
    let conn_sj = c_sj["connection"]["id"].as_str().unwrap().to_string();
    assert_eq!(c_sj["sync"]["deduplicated_accounts"], 1);

    // Sam fetches purge preview BEFORE Alex disconnects (0 primary accounts on Sam's feed)
    let (_, _, prev_sj_before) = send_json(
        &app,
        Method::GET,
        &format!("/api/v1/connections/{conn_sj}/purge-preview"),
        Some(&cookie_sam),
        None,
    )
    .await;
    let stale_rev = prev_sj_before["preview_revision"].as_str().unwrap().to_string();

    // Missing preview_revision -> 400 Bad Request
    let (st, _, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/v1/connections/{conn_sj}?purge=true"),
        Some(&cookie_sam),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Alex disconnects without purging -> promotes Alex's owned shared account onto Sam's connection!
    let (st, _, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/v1/connections/{conn_aj}?purge=false"),
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // H8: Admin trying to purge Sam's feed with the STALE preview_revision gets 409 Conflict!
    let (st, _, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/v1/connections/{conn_sj}?purge=true&preview_revision={stale_rev}"),
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    // H2: Sam (non-admin) fetches fresh preview -> blocked because Alex owns the promoted account!
    let (_, _, prev_sj_after) = send_json(
        &app,
        Method::GET,
        &format!("/api/v1/connections/{conn_sj}/purge-preview"),
        Some(&cookie_sam),
        None,
    )
    .await;
    assert!(prev_sj_after["purge_blocked_reason"].as_str().is_some(), "{prev_sj_after}");
    let fresh_rev = prev_sj_after["preview_revision"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/v1/connections/{conn_sj}?purge=true&preview_revision={fresh_rev}"),
        Some(&cookie_sam),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // --- H5: Concurrent sync vs Separate cursor reset ---
    let (_, _, c_race) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections/simplefin/claim",
        Some(&cookie_admin),
        Some(json!({ "setup_token": format!("{base_url}/data/race"), "display_name": "Race Feed", "sync_now": true })),
    )
    .await;
    let conn_race = c_race["connection"]["id"].as_str().unwrap().to_string();
    assert_eq!(c_race["sync"]["deduplicated_accounts"], 1);

    // Start an incremental sync on conn_race in the background; it pauses mid-flight on hit 2.
    let app_bg = app.clone();
    let cookie_bg = cookie_admin.clone();
    let conn_race_bg = conn_race.clone();
    let sync_task = tokio::spawn(async move {
        send_json(
            &app_bg,
            Method::POST,
            &format!("/api/v1/connections/{conn_race_bg}/sync"),
            Some(&cookie_bg),
            None,
        )
        .await
    });
    race_started.notified().await;

    // While incremental sync is in flight, call Separate -> resets cursor_json = NULL!
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{conn_race}/links/separate"),
        Some(&cookie_admin),
        Some(json!({ "external_id": "race-1" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    race_continue.notify_one();

    let (st, _, race_sync_res) = sync_task.await.unwrap();
    assert_eq!(st, StatusCode::OK, "{race_sync_res}");
    // Because the stale incremental batch saw cursor reset to NULL, it automatically retried with
    // full backfill (hit 3) and recovered the older historical transaction "Old History"!
    let (_, _, all_txs) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_admin), None).await;
    assert!(
        all_txs.to_string().contains("Old History"),
        "concurrent cursor reset must trigger full backfill and recover older history: {all_txs}"
    );

    // --- H5b: Direct account deletion atomically resets secondary connection cursor ---
    // Link a fresh connection to the remaining joint account, set its cursor, then delete the primary account directly.
    let joint_acct_id: String = {
        let db = state.lock_db().unwrap();
        let aid: String = db
            .conn()
            .query_row(
                "SELECT id FROM accounts WHERE connection_id = ?1 LIMIT 1",
                [&conn_sj],
                |r| r.get(0),
            )
            .unwrap();
        db.conn()
            .execute(
                "INSERT INTO connection_account_links (connection_id, external_id, account_id, action, match_reason, created_at, updated_at)
                 VALUES (?1, 'sec-ext-h5b', ?2, 'linked', 'mask+name', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                rusqlite::params![&conn_race, &aid],
            )
            .unwrap();
        db.conn()
            .execute(
                "UPDATE connections SET cursor_json = '{\"last_sync_unix\":1766000000}' WHERE id = ?1",
                [&conn_race],
            )
            .unwrap();
        aid
    };
    let (st, _, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/v1/accounts/{joint_acct_id}"),
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let race_cursor_after: Option<String> = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row(
            "SELECT cursor_json FROM connections WHERE id = ?1",
            [&conn_race],
            |r| r.get(0),
        )
        .unwrap();
    assert!(
        race_cursor_after.is_none(),
        "direct DELETE /accounts must reset secondary linked connection cursor_json to NULL"
    );

    // --- M14: Target Retirement 2050 year suffix must NOT cause false dedup merge ---
    let (_, _, c_y1) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections/simplefin/claim",
        Some(&cookie_admin),
        Some(json!({ "setup_token": format!("{base_url}/data/year1"), "display_name": "Fidelity 1", "sync_now": true })),
    )
    .await;
    assert_eq!(c_y1["sync"]["updated_accounts"], 1);
    let (_, _, c_y2) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections/simplefin/claim",
        Some(&cookie_sam),
        Some(json!({ "setup_token": format!("{base_url}/data/year2"), "display_name": "Fidelity 2", "sync_now": true })),
    )
    .await;
    assert_eq!(
        c_y2["sync"]["deduplicated_accounts"], 0,
        "Target Retirement 2050 accounts with different balances must not merge on year suffix: {c_y2}"
    );
    assert_eq!(c_y2["sync"]["updated_accounts"], 1);

    // --- M10: Two competing new incoming accounts in one batch must NOT arbitrarily link first-wins ---
    let (_, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections/simplefin/claim",
        Some(&cookie_admin),
        Some(json!({ "setup_token": format!("{base_url}/data/compete_base"), "display_name": "WF Base", "sync_now": true })),
    )
    .await;
    let (_, _, c_comp) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections/simplefin/claim",
        Some(&cookie_sam),
        Some(json!({ "setup_token": format!("{base_url}/data/compete_two"), "display_name": "WF Two", "sync_now": true })),
    )
    .await;
    assert_eq!(
        c_comp["sync"]["deduplicated_accounts"], 0,
        "competing claims for the same target in one batch must be rejected as ambiguous: {c_comp}"
    );
    assert_eq!(c_comp["sync"]["updated_accounts"], 2);

    // --- M15: Existing pre-upgrade duplicate accounts are detected and safely merged ---
    let (dup_prim_id, dup_sec_id) = {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let uid: String = conn
            .query_row("SELECT id FROM users WHERE email = 'alex@household.test'", [], |r| r.get(0))
            .unwrap();
        conn.execute_batch(&format!(
            "INSERT INTO connections (id, owner_user_id, connector_kind, display_name, status, config_json, created_at, updated_at)
             VALUES ('conn-pre-1', '{uid}', 'simplefin', 'Pre 1', 'healthy', '{{}}', '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z'),
                    ('conn-pre-2', '{uid}', 'simplefin', 'Pre 2', 'healthy', '{{}}', '2025-01-02T00:00:00Z', '2025-01-02T00:00:00Z');
             INSERT INTO accounts (id, connection_id, owner_user_id, visibility, external_id, name, mask, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, provider_name, created_at, updated_at)
             VALUES ('acct-pre-1', 'conn-pre-1', '{uid}', 'shared', 'ext-pre-1', 'Joint Checking', '3333', 'Ally Bank', 'checking', 'USD', 50000, 0, 0, 0, 'Joint Checking', '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z'),
                    ('acct-pre-2', 'conn-pre-2', '{uid}', 'shared', 'ext-pre-2', 'Joint Checking', '3333', 'Ally Bank', 'checking', 'USD', 50000, 0, 0, 0, 'Joint Checking', '2025-01-02T00:00:00Z', '2025-01-02T00:00:00Z');
             INSERT INTO transactions (id, account_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, created_at, updated_at)
             VALUES ('tx-pre-p1', 'acct-pre-1', 'fp-p1', '2025-01-10', -1500, 'USD', 'BLUE BOTTLE', 'Blue Bottle', '', '2025-01-10T00:00:00Z', '2025-01-10T00:00:00Z'),
                    ('tx-pre-d1', 'acct-pre-2', 'fp-d1', '2025-01-10', -1500, 'USD', 'BLUE BOTTLE', 'Blue Bottle', 'Preserved note', '2025-01-10T00:00:00Z', '2025-01-10T00:00:00Z'),
                    ('tx-pre-d2', 'acct-pre-2', 'fp-d2', '2025-01-12', -3200, 'USD', 'UNIQUE SHOP', 'Unique Shop', 'Unique edit', '2025-01-12T00:00:00Z', '2025-01-12T00:00:00Z');"
        )).unwrap();
        ("acct-pre-1".to_string(), "acct-pre-2".to_string())
    };
    let (st, _, dupes) = send_json(&app, Method::GET, "/api/v1/accounts/duplicates", Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK, "{dupes}");
    let matched_sug = dupes
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["primary_account_id"] == dup_prim_id && d["duplicate_account_id"] == dup_sec_id)
        .expect("existing pre-upgrade duplicates must be detected");
    let merge_rev = matched_sug["merge_revision"].as_str().unwrap().to_string();
    assert!(matched_sug["blockers"].as_array().unwrap().is_empty());

    // Subscribe to SSE to confirm M18 (no private/entity IDs broadcast on merge)
    let mut sse_rx = state.events_tx.subscribe();
    let (st, _, merge_res) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts/merge-duplicate",
        Some(&cookie_admin),
        Some(json!({
            "primary_account_id": dup_prim_id,
            "duplicate_account_id": dup_sec_id,
            "merge_revision": merge_rev
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{merge_res}");
    assert_eq!(merge_res["merged"], true);
    assert_eq!(merge_res["moved_transactions"], 1);
    assert_eq!(merge_res["deduplicated_transactions"], 1);
    let ev = sse_rx.try_recv().expect("expected accounts_updated SSE event");
    assert_eq!(ev.event, "accounts_updated");
    assert!(!ev.data.to_string().contains(&dup_prim_id));
    assert!(!ev.data.to_string().contains(&dup_sec_id));
    {
        let db = state.lock_db().unwrap();
        let preserved_note: String = db
            .conn()
            .query_row("SELECT notes FROM transactions WHERE id = 'tx-pre-p1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(preserved_note, "Preserved note");
        let moved_acct: String = db
            .conn()
            .query_row("SELECT account_id FROM transactions WHERE id = 'tx-pre-d2'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(moved_acct, dup_prim_id);
        let link_action: String = db
            .conn()
            .query_row(
                "SELECT action FROM connection_account_links WHERE connection_id = 'conn-pre-2' AND external_id = 'ext-pre-2'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(link_action, "linked");
    }

    server_handle.abort();
}

#[tokio::test]
async fn astra_r3_hidden_private_links_detached_privacy_merge_conflicts_provenance_vault_gen_and_m16() {
    use tokio::sync::Notify;

    let claim_started = Arc::new(Notify::new());
    let claim_continue = Arc::new(Notify::new());
    let cs = Arc::clone(&claim_started);
    let cc = Arc::clone(&claim_continue);

    let fake_app = Router::new().route(
        "/data/{who}/accounts",
        get({
            move |axum::extract::Path(who): axum::extract::Path<String>| {
                let cs = Arc::clone(&cs);
                let cc = Arc::clone(&cc);
                async move {
                    let ts = 1766000000i64;
                    match who.as_str() {
                        "priv1" => Json(json!({
                            "errors": [],
                            "accounts": [{
                                "org": { "name": "Chase Bank", "domain": "chase.com" },
                                "id": "p1-chk",
                                "name": "Hidden Priv Checking (...4040)",
                                "currency": "USD",
                                "balance": "900.00",
                                "available-balance": "900.00",
                                "balance-date": ts,
                                "transactions": [{
                                    "id": "p1-tx", "posted": ts, "amount": "-25.00",
                                    "description": "SECRET SHOP", "payee": "Secret Shop"
                                }]
                            }]
                        })),
                        "priv2" => Json(json!({
                            "errors": [],
                            "accounts": [{
                                "org": { "name": "Chase Bank", "domain": "chase.com" },
                                "id": "p2-chk",
                                "name": "Hidden Priv Checking (...4040)",
                                "currency": "USD",
                                "balance": "900.00",
                                "available-balance": "900.00",
                                "balance-date": ts,
                                "transactions": [{
                                    "id": "p2-tx", "posted": ts, "amount": "-25.00",
                                    "description": "SECRET SHOP", "payee": "Secret Shop"
                                }]
                            }]
                        })),
                        "idx1" => Json(json!({
                            "errors": [],
                            "accounts": [{
                                "org": { "name": "Fidelity", "domain": "fidelity.com" },
                                "id": "idx-1",
                                "name": "Freedom Index 2050",
                                "currency": "USD",
                                "balance": "40000.00",
                                "available-balance": "40000.00",
                                "balance-date": ts,
                                "transactions": []
                            }]
                        })),
                        "idx2" => Json(json!({
                            "errors": [],
                            "accounts": [{
                                "org": { "name": "Fidelity", "domain": "fidelity.com" },
                                "id": "idx-2",
                                "name": "Freedom Index 2050",
                                "currency": "USD",
                                "balance": "95000.00",
                                "available-balance": "95000.00",
                                "balance-date": ts,
                                "transactions": []
                            }]
                        })),
                        "h19_1" => Json(json!({
                            "errors": [],
                            "accounts": [{
                                "org": { "name": "US Bank", "domain": "usbank.com" },
                                "id": "h19-ext-1",
                                "name": "H19 Private Savings (...7171)",
                                "currency": "USD",
                                "balance": "1200.00",
                                "available-balance": "1200.00",
                                "balance-date": ts,
                                "transactions": []
                            }]
                        })),
                        "h19_2" => Json(json!({
                            "errors": [],
                            "accounts": [{
                                "org": { "name": "US Bank", "domain": "usbank.com" },
                                "id": "h19-ext-2",
                                "name": "H19 Private Savings (...7171)",
                                "currency": "USD",
                                "balance": "1200.00",
                                "available-balance": "1200.00",
                                "balance-date": ts,
                                "transactions": []
                            }]
                        })),
                        "reset_race" => {
                            cs.notify_one();
                            cc.notified().await;
                            Json(json!({ "errors": [], "accounts": [] }))
                        }
                        _ => Json(json!({ "errors": [], "accounts": [] })),
                    }
                }
            }
        }),
    );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, fake_app).await;
    });
    let base_url = format!("http://u:p@{addr}");
    let (state, app, cookie_admin, cookie_sam) = setup_household_with_two_users().await;

    // --- H1a: Hiding a private account with a same-owner secondary link must NOT resurrect it as Shared ---
    let (_, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections/simplefin/claim",
        Some(&cookie_sam),
        Some(json!({ "setup_token": format!("{base_url}/data/priv1"), "display_name": "Sam Priv 1", "sync_now": true })),
    )
    .await;
    let (_, _, sam_accts) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_sam), None).await;
    let priv_id = sam_accts[0]["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{priv_id}"),
        Some(&cookie_sam),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (_, _, c_p2) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections/simplefin/claim",
        Some(&cookie_sam),
        Some(json!({ "setup_token": format!("{base_url}/data/priv2"), "display_name": "Sam Priv 2", "sync_now": true })),
    )
    .await;
    let conn_p2 = c_p2["connection"]["id"].as_str().unwrap().to_string();
    assert_eq!(c_p2["sync"]["deduplicated_accounts"], 1);

    // Owner hides the private account -> next sync on Sam Priv 2 must keep link & NOT create a shared account!
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{priv_id}"),
        Some(&cookie_sam),
        Some(json!({ "is_hidden": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, sync_p2) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{conn_p2}/sync"),
        Some(&cookie_sam),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{sync_p2}");
    assert_eq!(sync_p2["deduplicated_accounts"], 1, "{sync_p2}");
    let (_, _, admin_accts) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_admin), None).await;
    assert!(!admin_accts.to_string().contains("Hidden Priv Checking"), "{admin_accts}");
    let (_, _, admin_txs) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_admin), None).await;
    assert!(!admin_txs.to_string().contains("Secret Shop"), "{admin_txs}");

    // --- H1b: Separating a shared link, materializing it, then making it Private must hide its detached link from Admin ---
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{priv_id}"),
        Some(&cookie_sam),
        Some(json!({ "is_hidden": false, "visibility": "shared" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{conn_p2}/links/separate"),
        Some(&cookie_sam),
        Some(json!({ "external_id": "p2-chk" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{conn_p2}/sync"),
        Some(&cookie_sam),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, sam_accts2) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_sam), None).await;
    let mat_id = sam_accts2
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["connection_id"] == conn_p2)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{mat_id}"),
        Some(&cookie_sam),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, admin_links_after) = send_json(
        &app,
        Method::GET,
        &format!("/api/v1/connections/{conn_p2}/links"),
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        admin_links_after.as_array().unwrap().len(),
        0,
        "detached link for materialized private account must NOT leak to admin: {admin_links_after}"
    );

    // --- M14: Freedom Index 2050 must NOT auto-merge on 'x' in "Index" ---
    let (_, _, c_i1) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections/simplefin/claim",
        Some(&cookie_admin),
        Some(json!({ "setup_token": format!("{base_url}/data/idx1"), "display_name": "Idx 1", "sync_now": true })),
    )
    .await;
    assert_eq!(c_i1["sync"]["updated_accounts"], 1);
    let (_, _, c_i2) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections/simplefin/claim",
        Some(&cookie_sam),
        Some(json!({ "setup_token": format!("{base_url}/data/idx2"), "display_name": "Idx 2", "sync_now": true })),
    )
    .await;
    assert_eq!(c_i2["sync"]["deduplicated_accounts"], 0, "{c_i2}");

    // --- M16: Same-count balance mutation changes purge preview_revision -> 409 Conflict ---
    let conn_i1 = c_i1["connection"]["id"].as_str().unwrap().to_string();
    let (_, _, prev_i1) = send_json(
        &app,
        Method::GET,
        &format!("/api/v1/connections/{conn_i1}/purge-preview"),
        Some(&cookie_admin),
        None,
    )
    .await;
    let rev_before = prev_i1["preview_revision"].as_str().unwrap().to_string();
    {
        let db = state.lock_db().unwrap();
        db.conn()
            .execute(
                "UPDATE account_balances SET balance_cents = balance_cents + 100
                 WHERE account_id IN (SELECT id FROM accounts WHERE connection_id = ?1)",
                [&conn_i1],
            )
            .unwrap();
    }
    let (st, _, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/v1/connections/{conn_i1}?purge=true&preview_revision={rev_before}"),
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "same-count balance value change must invalidate purge revision");

    // --- H3 + H4 + H5c + H5d: Merge conflict guards (splits, notes, balances, link collision) & clean provenance/rule migration ---
    let (uid_admin, uid_sam): (String, String) = {
        let db = state.lock_db().unwrap();
        let a: String = db
            .conn()
            .query_row("SELECT id FROM users WHERE email = 'alex@household.test'", [], |r| r.get(0))
            .unwrap();
        let s: String = db
            .conn()
            .query_row("SELECT id FROM users WHERE email = 'sam@household.test'", [], |r| r.get(0))
            .unwrap();
        db.conn()
            .execute_batch(&format!(
                "INSERT INTO connections (id, owner_user_id, connector_kind, display_name, status, config_json, created_at, updated_at)
                 VALUES ('c-m1', '{a}', 'simplefin', 'M1', 'healthy', '{{}}', '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z'),
                        ('c-m2', '{a}', 'simplefin', 'M2', 'healthy', '{{}}', '2025-01-02T00:00:00Z', '2025-01-02T00:00:00Z'),
                        ('c-m3', '{a}', 'simplefin', 'M3', 'healthy', '{{}}', '2025-01-03T00:00:00Z', '2025-01-03T00:00:00Z');
                 INSERT INTO accounts (id, connection_id, owner_user_id, visibility, external_id, name, mask, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, provider_name, created_at, updated_at)
                 VALUES ('a-m1', 'c-m1', '{a}', 'shared', 'e-m1', 'Shared Checking', '9191', 'Ally Bank', 'checking', 'USD', 50000, 0, 0, 0, 'Shared Checking', '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z'),
                        ('a-m2', 'c-m2', '{a}', 'shared', 'e-m2', 'Shared Checking', '9191', 'Ally Bank', 'checking', 'USD', 50000, 0, 0, 0, 'Shared Checking', '2025-01-02T00:00:00Z', '2025-01-02T00:00:00Z');
                 INSERT INTO transactions (id, account_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, created_at, updated_at)
                 VALUES ('t-p-ov', 'a-m1', 'fp-ov', '2025-01-10', -2000, 'USD', 'TARGET', 'Target', 'Note A', '2025-01-10T00:00:00Z', '2025-01-10T00:00:00Z'),
                        ('t-d-ov', 'a-m2', 'fp-ov2', '2025-01-10', -2000, 'USD', 'TARGET', 'Target', 'Note B', '2025-01-10T00:00:00Z', '2025-01-10T00:00:00Z');
                 INSERT INTO transactions (id, account_id, parent_transaction_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, created_at, updated_at)
                 VALUES ('t-d-sp-parent', 'a-m2', NULL, 'fp-sp-p', '2025-01-15', -10000, 'USD', 'COSTCO', 'Costco', '', '2025-01-15T00:00:00Z', '2025-01-15T00:00:00Z'),
                        ('t-d-sp-c1', 'a-m2', 't-d-sp-parent', 'fp-sp-1', '2025-01-15', -6000, 'USD', 'COSTCO', 'Costco', '', '2025-01-15T00:00:00Z', '2025-01-15T00:00:00Z'),
                        ('t-d-sp-c2', 'a-m2', 't-d-sp-parent', 'fp-sp-2', '2025-01-15', -4000, 'USD', 'COSTCO', 'Costco', '', '2025-01-15T00:00:00Z', '2025-01-15T00:00:00Z'),
                        ('t-d-sp-gc1', 'a-m2', 't-d-sp-c1', 'fp-sp-gc1', '2025-01-15', -3000, 'USD', 'COSTCO', 'Costco', '', '2025-01-15T00:00:00Z', '2025-01-15T00:00:00Z'),
                        ('t-d-sp-gc2', 'a-m2', 't-d-sp-c1', 'fp-sp-gc2', '2025-01-15', -3000, 'USD', 'COSTCO', 'Costco', '', '2025-01-15T00:00:00Z', '2025-01-15T00:00:00Z');
                 INSERT INTO account_balances (id, account_id, as_of_date, balance_cents, source)
                 VALUES ('b-p-1', 'a-m1', '2025-01-10', 50000, 'manual'),
                        ('b-d-1', 'a-m2', '2025-01-10', 51000, 'manual');
                 INSERT INTO connection_account_links (connection_id, external_id, account_id, action, match_reason, created_at, updated_at)
                 VALUES ('c-m3', 'e-m3-a', 'a-m1', 'linked', 'mask+name', '2025-01-03T00:00:00Z', '2025-01-03T00:00:00Z'),
                        ('c-m3', 'e-m3-b', 'a-m2', 'linked', 'mask+name', '2025-01-03T00:00:00Z', '2025-01-03T00:00:00Z');
                 INSERT INTO monarch_account_links (user_id, source_name, account_id, invert_balances)
                 VALUES ('{a}', 'Monarch Shared Checking', 'a-m2', 0);
                 INSERT INTO monarch_transaction_links (account_id, source_key, transaction_id)
                 VALUES ('a-m2', 'src-key-costco', 't-d-sp-parent');
                 INSERT INTO rules (id, name, priority, conditions_json, actions_json, is_enabled, created_at, updated_at)
                 VALUES ('rule-single', 'Single Account Rule', 1, '{{\"account_ids\":[\"a-m2\"]}}', '{{}}', 1, '2025-01-02T00:00:00Z', '2025-01-02T00:00:00Z'),
                        ('rule-multi', 'Multi Account Rule', 2, '{{\"account_ids\":[\"a-m2\",\"other-acct\"]}}', '{{}}', 1, '2025-01-02T00:00:00Z', '2025-01-02T00:00:00Z'),
                        ('rule-both', 'Both Accounts Rule', 3, '{{\"account_ids\":[\"a-m1\",\"a-m2\"]}}', '{{}}', 1, '2025-01-02T00:00:00Z', '2025-01-02T00:00:00Z');"
            ))
            .unwrap();
        (a, s)
    };
    let _ = (uid_admin, uid_sam);

    // 1. Suggestion reports blockers (conflicting notes, conflicting balances, link collision) & merge returns 409!
    let (_, _, dup_list) = send_json(&app, Method::GET, "/api/v1/accounts/duplicates", Some(&cookie_admin), None).await;
    let sug = dup_list
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["primary_account_id"] == "a-m1" && d["duplicate_account_id"] == "a-m2")
        .unwrap();
    let blockers_str = sug["blockers"].to_string();
    assert!(blockers_str.contains("Conflicting user edits"), "{sug}");
    assert!(blockers_str.contains("Conflicting balance snapshots"), "{sug}");
    assert!(blockers_str.contains("Another bank connection already links"), "{sug}");
    let rev_blocked = sug["merge_revision"].as_str().unwrap().to_string();

    // H4: Non-admin member cannot merge Admin's shared accounts (403)
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts/merge-duplicate",
        Some(&cookie_sam),
        Some(json!({ "primary_account_id": "a-m1", "duplicate_account_id": "a-m2", "merge_revision": rev_blocked })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // H3 + H5d: Admin attempting merge while conflicts exist gets 409 Conflict!
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts/merge-duplicate",
        Some(&cookie_admin),
        Some(json!({ "primary_account_id": "a-m1", "duplicate_account_id": "a-m2", "merge_revision": rev_blocked })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    // Resolve the 3 conflicts -> stale rev_blocked returns 409, fresh revision succeeds and preserves
    // split children, Monarch provenance, and account-scoped rule!
    {
        let db = state.lock_db().unwrap();
        db.conn()
            .execute_batch(
                "UPDATE transactions SET notes = 'Note A' WHERE id = 't-d-ov';
                 UPDATE account_balances SET balance_cents = 50000 WHERE id = 'b-d-1';
                 DELETE FROM connection_account_links WHERE connection_id = 'c-m3' AND external_id = 'e-m3-b';",
            )
            .unwrap();
    }
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts/merge-duplicate",
        Some(&cookie_admin),
        Some(json!({ "primary_account_id": "a-m1", "duplicate_account_id": "a-m2", "merge_revision": rev_blocked })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "stale merge_revision must be rejected");

    let (_, _, dup_list2) = send_json(&app, Method::GET, "/api/v1/accounts/duplicates", Some(&cookie_admin), None).await;
    let sug2 = dup_list2
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["primary_account_id"] == "a-m1" && d["duplicate_account_id"] == "a-m2")
        .unwrap();
    assert!(sug2["blockers"].as_array().unwrap().is_empty(), "{sug2}");
    let rev_clean = sug2["merge_revision"].as_str().unwrap().to_string();

    let (st, _, merged_ok) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts/merge-duplicate",
        Some(&cookie_admin),
        Some(json!({ "primary_account_id": "a-m1", "duplicate_account_id": "a-m2", "merge_revision": rev_clean })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{merged_ok}");
    {
        let db = state.lock_db().unwrap();
        // H21: Split parent + children + NESTED grandchildren ALL moved intact to a-m1!
        let split_cnt: i64 = db
            .conn()
            .query_row(
                "SELECT COUNT(*) FROM transactions WHERE account_id = 'a-m1' AND id IN ('t-d-sp-parent','t-d-sp-c1','t-d-sp-c2','t-d-sp-gc1','t-d-sp-gc2')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(split_cnt, 5, "root, children, and nested split grandchildren must all move intact");
        // Monarch provenance migrated!
        let m_acct: String = db
            .conn()
            .query_row("SELECT account_id FROM monarch_account_links WHERE source_name = 'Monarch Shared Checking'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(m_acct, "a-m1");
        let m_tx: String = db
            .conn()
            .query_row("SELECT account_id FROM monarch_transaction_links WHERE source_key = 'src-key-costco'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(m_tx, "a-m1");
        // H22: Typed `account_ids` rules migrated cleanly (single, multi, and deduplicated-both)!
        let r_single: Value = serde_json::from_str(
            &db.conn()
                .query_row::<String, _, _>("SELECT conditions_json FROM rules WHERE id = 'rule-single'", [], |r| r.get(0))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(r_single["account_ids"], json!(["a-m1"]));
        let r_multi: Value = serde_json::from_str(
            &db.conn()
                .query_row::<String, _, _>("SELECT conditions_json FROM rules WHERE id = 'rule-multi'", [], |r| r.get(0))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(r_multi["account_ids"], json!(["other-acct", "a-m1"]));
        let r_both: Value = serde_json::from_str(
            &db.conn()
                .query_row::<String, _, _>("SELECT conditions_json FROM rules WHERE id = 'rule-both'", [], |r| r.get(0))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(r_both["account_ids"], json!(["a-m1"]));
    }

    // --- H19 + H20 + H23 + M19 + M20 + M21 ---
    // M21: CSV export includes hidden-account transactions (subject to visibility)
    {
        let db = state.lock_db().unwrap();
        db.conn()
            .execute("UPDATE accounts SET is_hidden = 1 WHERE id = 'a-m1'", [])
            .unwrap();
    }
    let req_csv = Request::builder()
        .method(Method::GET)
        .uri("/api/v1/export/csv")
        .header(header::COOKIE, &cookie_admin)
        .body(Body::empty())
        .unwrap();
    let resp_csv = app.clone().oneshot(req_csv).await.unwrap();
    assert_eq!(resp_csv.status(), StatusCode::OK);
    let csv_bytes = axum::body::to_bytes(resp_csv.into_body(), 10 * 1024 * 1024).await.unwrap();
    let csv_str = String::from_utf8_lossy(&csv_bytes);
    assert!(csv_str.contains("Target"), "CSV export must still include hidden-account history: {csv_str}");

    // H20 + M19 + M20: Pending mismatch, hidden mismatch, edited merchant, pending-history conflict,
    // and duplicate-connection link collision all surface blockers & reject merge with 409!
    {
        let db = state.lock_db().unwrap();
        let a: String = db
            .conn()
            .query_row("SELECT id FROM users WHERE email = 'alex@household.test'", [], |r| r.get(0))
            .unwrap();
        db.conn()
            .execute_batch(&format!(
                "INSERT INTO connections (id, owner_user_id, connector_kind, display_name, status, config_json, created_at, updated_at)
                 VALUES ('c-r4-1', '{a}', 'simplefin', 'R4-1', 'healthy', '{{}}', '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z'),
                        ('c-r4-2', '{a}', 'simplefin', 'R4-2', 'healthy', '{{}}', '2025-01-02T00:00:00Z', '2025-01-02T00:00:00Z');
                 INSERT INTO accounts (id, connection_id, owner_user_id, visibility, external_id, name, mask, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, provider_name, created_at, updated_at)
                 VALUES ('a-r4-1', 'c-r4-1', '{a}', 'shared', 'e-r4-1', 'R4 Checking', '6161', 'Ally Bank', 'checking', 'USD', 40000, 0, 0, 0, 'R4 Checking', '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z'),
                        ('a-r4-2', 'c-r4-2', '{a}', 'shared', 'e-r4-2', 'R4 Checking', '6161', 'Ally Bank', 'checking', 'USD', 40000, 0, 0, 0, 'R4 Checking', '2025-01-02T00:00:00Z', '2025-01-02T00:00:00Z');
                 INSERT INTO transactions (id, account_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, is_pending, is_hidden, is_reviewed, created_at, updated_at)
                 VALUES ('t-r4-p1', 'a-r4-1', 'fp-r4-1', '2025-01-10', -1000, 'USD', 'CAFE', 'Cafe', 1, 0, 0, '2025-01-10T00:00:00Z', '2025-01-10T00:00:00Z'),
                        ('t-r4-d1', 'a-r4-2', 'fp-r4-1', '2025-01-10', -1000, 'USD', 'CAFE', 'Cafe', 0, 0, 0, '2025-01-10T00:00:00Z', '2025-01-10T00:00:00Z'),
                        ('t-r4-p2', 'a-r4-1', 'fp-r4-2', '2025-01-11', -2000, 'USD', 'SHOP', 'Shop', 0, 0, 0, '2025-01-11T00:00:00Z', '2025-01-11T00:00:00Z'),
                        ('t-r4-d2', 'a-r4-2', 'fp-r4-2', '2025-01-11', -2000, 'USD', 'SHOP', 'Custom Shop', 0, 0, 1, '2025-01-11T00:00:00Z', '2025-01-11T00:00:00Z'),
                        ('t-r4-p3', 'a-r4-1', 'fp-r4-3', '2025-01-12', -3000, 'USD', 'GYM', 'Gym', 0, 0, 0, '2025-01-12T00:00:00Z', '2025-01-12T00:00:00Z'),
                        ('t-r4-d3', 'a-r4-2', 'fp-r4-3', '2025-01-12', -3000, 'USD', 'GYM', 'Gym', 0, 0, 0, '2025-01-12T00:00:00Z', '2025-01-12T00:00:00Z');
                 INSERT INTO monarch_pending_history (transaction_id, posted_date, amount_cents)
                 VALUES ('t-r4-p3', '2025-01-11', -3000),
                        ('t-r4-d3', '2025-01-10', -2900);
                 INSERT INTO connection_account_links (connection_id, external_id, account_id, action, match_reason, created_at, updated_at)
                 VALUES ('c-r4-2', 'e-r4-other', 'a-r4-1', 'linked', 'mask+name', '2025-01-02T00:00:00Z', '2025-01-02T00:00:00Z');"
            ))
            .unwrap();
    }
    let (_, _, r4_dupes) = send_json(&app, Method::GET, "/api/v1/accounts/duplicates", Some(&cookie_admin), None).await;
    let r4_sug = r4_dupes
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["primary_account_id"] == "a-r4-1" && d["duplicate_account_id"] == "a-r4-2")
        .unwrap();
    let r4_blockers = r4_sug["blockers"].to_string();
    assert!(r4_blockers.contains("settlement state"), "{r4_sug}");
    assert!(r4_blockers.contains("Conflicting user edits"), "{r4_sug}");
    assert!(r4_blockers.contains("Monarch pending-history"), "{r4_sug}");
    assert!(r4_blockers.contains("already links to both accounts"), "{r4_sug}");

    // H19: Purging a private account preserves private scope on surviving same-owner secondary feed!
    let (_, _, h19_c1) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections/simplefin/claim",
        Some(&cookie_sam),
        Some(json!({ "setup_token": format!("{base_url}/data/h19_1"), "display_name": "H19 Priv 1", "sync_now": true })),
    )
    .await;
    let h19_conn1 = h19_c1["connection"]["id"].as_str().unwrap().to_string();
    let (_, _, sam_list_h19) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_sam), None).await;
    let h19_acct1 = sam_list_h19
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["connection_id"] == h19_conn1)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h19_acct1}"),
        Some(&cookie_sam),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, h19_c2) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections/simplefin/claim",
        Some(&cookie_sam),
        Some(json!({ "setup_token": format!("{base_url}/data/h19_2"), "display_name": "H19 Priv 2", "sync_now": true })),
    )
    .await;
    assert_eq!(h19_c2["sync"]["deduplicated_accounts"], 1, "{h19_c2}");
    let h19_conn2 = h19_c2["connection"]["id"].as_str().unwrap().to_string();
    // Sam purges H19 Priv 1 -> surviving H19 Priv 2 syncs -> backfilled account MUST stay private!
    let (_, _, h19_prev) = send_json(
        &app,
        Method::GET,
        &format!("/api/v1/connections/{h19_conn1}/purge-preview"),
        Some(&cookie_sam),
        None,
    )
    .await;
    let h19_rev = h19_prev["preview_revision"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/v1/connections/{h19_conn1}?purge=true&preview_revision={h19_rev}"),
        Some(&cookie_sam),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{h19_conn2}/sync"),
        Some(&cookie_sam),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, admin_check_h19) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_admin), None).await;
    assert!(
        !admin_check_h19.as_array().unwrap().iter().any(|a| a["connection_id"] == h19_conn2),
        "purging primary private feed must NEVER resurrect secondary feed as Shared: {admin_check_h19}"
    );
    // Direct DELETE /accounts on a private account with a same-owner secondary link also preserves privacy!
    let (_, _, sam_list_h19b) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_sam), None).await;
    let h19_acct2 = sam_list_h19b
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["connection_id"] == h19_conn2)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let (_, _, h19_c3) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections/simplefin/claim",
        Some(&cookie_sam),
        Some(json!({ "setup_token": format!("{base_url}/data/h19_1"), "display_name": "H19 Priv 3", "sync_now": true })),
    )
    .await;
    assert_eq!(h19_c3["sync"]["deduplicated_accounts"], 1, "{h19_c3}");
    let h19_conn3 = h19_c3["connection"]["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/v1/accounts/{h19_acct2}"),
        Some(&cookie_sam),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{h19_conn3}/sync"),
        Some(&cookie_sam),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, admin_check_h19b) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_admin), None).await;
    assert!(
        !admin_check_h19b.as_array().unwrap().iter().any(|a| a["connection_id"] == h19_conn3),
        "direct DELETE /accounts on a private account must NEVER resurrect secondary feed as Shared: {admin_check_h19b}"
    );

    // H23: Capture vault_generation before reset -> POST /connections with stale expected_vault_generation -> 409!
    let (_, _, cfg_before_reset) =
        send_json(&app, Method::GET, "/api/v1/connections/plaid/config", Some(&cookie_admin), None).await;
    let stale_gen = cfg_before_reset["vault_generation"].as_u64().unwrap();

    // --- H7c: In-flight SimpleFIN claim during Reset Vault returns 409 and commits ZERO connections/secrets ---
    let app_bg = app.clone();
    let cookie_bg = cookie_admin.clone();
    let url_bg = format!("{base_url}/data/reset_race");
    let claim_task = tokio::spawn(async move {
        send_json(
            &app_bg,
            Method::POST,
            "/api/v1/connections/simplefin/claim",
            Some(&cookie_bg),
            Some(json!({ "setup_token": url_bg, "display_name": "Race Conn", "sync_now": false })),
        )
        .await
    });
    claim_started.notified().await;

    let (st, _) = reset_vault_live(&app, &cookie_admin, false).await;
    assert_eq!(st, StatusCode::OK);
    claim_continue.notify_one();

    let (st, _, claim_race_res) = claim_task.await.unwrap();
    assert_eq!(st, StatusCode::CONFLICT, "in-flight claim across reset must be rejected: {claim_race_res}");

    // H23: Managed Plaid save arriving after Reset Vault with pre-reset generation is rejected with 409!
    let (st, _, managed_race_res) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "plaid",
            "display_name": "Stale Managed Plaid",
            "credentials": { "access_token": "access-stale-123" },
            "config": { "managed": true },
            "expected_vault_generation": stale_gen,
            "expected_vault_instance_id": state.vault_instance_id()
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "stale managed Plaid save must be rejected: {managed_race_res}");

    let conn_count: i64 = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT COUNT(*) FROM connections", [], |r| r.get(0))
        .unwrap();
    assert_eq!(conn_count, 0, "rejected in-flight claims must leave 0 connections");
    let sec_count: i64 = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT COUNT(*) FROM secrets WHERE key LIKE 'connector.%'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(sec_count, 0, "rejected in-flight claims must leave 0 connector secrets");

    server_handle.abort();
}

/// Regression suite covering Astra Round-5 findings:
/// - H24: Direct DELETE /accounts on an ordinary private account (with or without secondary links)
///        preserves private visibility when syncing the original feed first.
/// - H25: Hiding a private account BEFORE connecting a second feed links/suppresses it and never
///        exposes a Shared copy.
/// - H26: Cross-owner promotion followed by the owner switching the account to private detaches
///        the foreign primary connection so the other member's sync cannot write to or view it.
/// - H27: Managed Plaid POST /connections rejects missing expected_vault_generation (400).
/// - H28: Merge planner blocks ambiguous/weak fuzzy matches (Amazon vs Amazon Pharmacy, repeated
///        same-day purchases, differing currencies, differing unreviewed merchant names).
/// - H29: Queued categorization (> AI_CONCURRENCY) is cancelled across reset-vault without
///        dispatching remaining groups, persisting post-reset updates, or emitting stale SSE.
/// - M23: Merge planner detects & blocks external_id collisions and asset_links collisions (409).
/// - M24: Custom nicknames neither synthesize bank masks for dedup nor trigger brokerage type rewrites.
/// - M25: vault_reset SSE event emits minimal `{ "reset": true }` without household counts.
#[tokio::test]
async fn test_astra_round5_privacy_dedup_merge_and_reset_hardening() {
    use hearth_classify::{ClassifyError, DecisionProvider};
    use hearth_core::types::{DecisionRequest, DecisionResponse, PrivacyScope};
    use std::collections::BTreeMap;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::Notify;

    let (state, app, cookie_admin, cookie_sam) = setup_household_with_two_users().await;

    let feeds: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let (base_url, server_handle) = start_fake_simplefin(Arc::clone(&feeds)).await;

    let (alex_id, sam_id): (String, String) = {
        let db = state.lock_db().unwrap();
        let a: String = db
            .conn()
            .query_row("SELECT id FROM users WHERE email = 'alex@household.test'", [], |r| r.get(0))
            .unwrap();
        let s: String = db
            .conn()
            .query_row("SELECT id FROM users WHERE email = 'sam@household.test'", [], |r| r.get(0))
            .unwrap();
        (a, s)
    };

    // --- H24: Direct DELETE /accounts on an ordinary private account (no secondary link) ---
    feeds.lock().unwrap().insert(
        "h24_orig".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h24-solo",
                "name": "Sam Private Vault 9911",
                "currency": "USD",
                "balance": "1234.56",
                "balance-date": 1735689600,
                "org": { "name": "Mercury Bank", "domain": "mercury.com" },
                "transactions": [{
                    "id": "tx-h24-1",
                    "posted": 1735603200,
                    "amount": "-42.00",
                    "description": "PRIVATE CLINIC"
                }]
            }]
        }),
    );
    let (_, _, h24_conn_res) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_sam),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "Sam H24 Solo",
            "credentials": { "access_url": format!("{base_url}/feed/h24_orig") },
            "sync_now": true
        })),
    )
    .await;
    let h24_conn_id = h24_conn_res["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{h24_conn_id}/sync"),
        Some(&cookie_sam),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, sam_accts) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_sam), None).await;
    let h24_acct_id = sam_accts
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["connection_id"] == h24_conn_id)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h24_acct_id}"),
        Some(&cookie_sam),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    // Delete the private account directly and immediately sync its ORIGINAL connection first.
    let (st, _, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/v1/accounts/{h24_acct_id}"),
        Some(&cookie_sam),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{h24_conn_id}/sync"),
        Some(&cookie_sam),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, admin_accts_h24) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_admin), None).await;
    assert!(
        !admin_accts_h24.as_array().unwrap().iter().any(|a| a["connection_id"] == h24_conn_id),
        "H24: direct delete + resync of original feed MUST NOT recreate private account as Shared: {admin_accts_h24}"
    );
    let (_, _, sam_accts_h24) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_sam), None).await;
    let recreated_h24 = sam_accts_h24
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["connection_id"] == h24_conn_id)
        .expect("Sam's rematerialized account should exist for Sam");
    assert_eq!(recreated_h24["visibility"], "private");

    // --- H25: Private account hidden BEFORE connecting a second feed ---
    feeds.lock().unwrap().insert(
        "h25_a".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h25-a",
                "name": "Hidden Private Checking 7744",
                "currency": "USD",
                "balance": "500.00",
                "balance-date": 1735689600,
                "org": { "name": "SoFi Bank", "domain": "sofi.com" },
                "transactions": []
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "h25_b".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h25-b",
                "name": "Hidden Private Checking 7744",
                "currency": "USD",
                "balance": "500.00",
                "balance-date": 1735689600,
                "org": { "name": "SoFi Bank", "domain": "sofi.com" },
                "transactions": [{
                    "id": "tx-h25-secret",
                    "posted": 1735603200,
                    "amount": "-99.00",
                    "description": "SECRET THERAPIST"
                }]
            }]
        }),
    );
    let (_, _, h25_c1) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_sam),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "Sam H25 Feed A",
            "credentials": { "access_url": format!("{base_url}/feed/h25_a") },
            "sync_now": true
        })),
    )
    .await;
    let h25_conn1 = h25_c1["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{h25_conn1}/sync"),
        Some(&cookie_sam),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, sam_accts_h25) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_sam), None).await;
    let h25_acct = sam_accts_h25
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["connection_id"] == h25_conn1)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    // Mark private AND hidden BEFORE connecting Feed B.
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h25_acct}"),
        Some(&cookie_sam),
        Some(json!({ "visibility": "private", "is_hidden": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, h25_c2) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_sam),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "Sam H25 Feed B",
            "credentials": { "access_url": format!("{base_url}/feed/h25_b") }
        })),
    )
    .await;
    let h25_conn2 = h25_c2["id"].as_str().unwrap().to_string();
    let (st, _, h25_sync2) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{h25_conn2}/sync"),
        Some(&cookie_sam),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(h25_sync2["deduplicated_accounts"], 1, "H25: should link/suppress hidden private match: {h25_sync2}");
    let (_, _, admin_accts_h25) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_admin), None).await;
    assert!(
        !admin_accts_h25.as_array().unwrap().iter().any(|a| a["name"].as_str().unwrap_or("").contains("7744")),
        "H25: second feed must NEVER create a Shared copy of an already-hidden private account: {admin_accts_h25}"
    );
    let (_, _, admin_txs_h25) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_admin), None).await;
    assert!(
        !admin_txs_h25.to_string().contains("SECRET THERAPIST"),
        "H25: transactions from second feed must not leak to household: {admin_txs_h25}"
    );

    // --- H26: Cross-owner promotion followed by owner marking account private detaches foreign feed ---
    feeds.lock().unwrap().insert(
        "h26_alex".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h26-alex",
                "name": "Joint Checking 5522",
                "currency": "USD",
                "balance": "2000.00",
                "balance-date": 1735689600,
                "org": { "name": "Capital One", "domain": "capitalone.com" },
                "transactions": []
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "h26_sam".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h26-sam",
                "name": "Joint Checking 5522",
                "currency": "USD",
                "balance": "2000.00",
                "balance-date": 1735689600,
                "org": { "name": "Capital One", "domain": "capitalone.com" },
                "transactions": []
            }]
        }),
    );
    let (_, _, h26_c1) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "Alex H26",
            "credentials": { "access_url": format!("{base_url}/feed/h26_alex") },
            "sync_now": true
        })),
    )
    .await;
    let h26_alex_conn = h26_c1["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{h26_alex_conn}/sync"),
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, h26_c2) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_sam),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "Sam H26",
            "credentials": { "access_url": format!("{base_url}/feed/h26_sam") }
        })),
    )
    .await;
    let h26_sam_conn = h26_c2["id"].as_str().unwrap().to_string();
    let (st, _, h26_sync2) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{h26_sam_conn}/sync"),
        Some(&cookie_sam),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(h26_sync2["deduplicated_accounts"], 1);
    let (_, _, alex_accts_h26) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_admin), None).await;
    let h26_acct_id = alex_accts_h26
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["connection_id"] == h26_alex_conn)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    // Alex disconnects without purge -> promotes Sam's feed onto Alex's shared account.
    let (st, _, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/v1/connections/{h26_alex_conn}"),
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    // Alex switches the account to private -> MUST detach Sam's foreign primary connection!
    let (st, _, patched_h26) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h26_acct_id}"),
        Some(&cookie_admin),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        patched_h26["connection_id"].is_null(),
        "H26: making a promoted account private must detach foreign primary connection: {patched_h26}"
    );
    // Sam updates feed with a new balance/tx and syncs -> Alex's private account MUST NOT be mutated!
    feeds.lock().unwrap().insert(
        "h26_sam".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h26-sam",
                "name": "Joint Checking 5522",
                "currency": "USD",
                "balance": "9999.00",
                "balance-date": 1735776000,
                "org": { "name": "Capital One", "domain": "capitalone.com" },
                "transactions": [{
                    "id": "tx-h26-sam-new",
                    "posted": 1735776000,
                    "amount": "-12.34",
                    "description": "SAM INJECTED TX"
                }]
            }]
        }),
    );
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{h26_sam_conn}/sync"),
        Some(&cookie_sam),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (alex_bal, alex_tx_cnt): (i64, i64) = {
        let db = state.lock_db().unwrap();
        let bal: i64 = db
            .conn()
            .query_row("SELECT current_balance_cents FROM accounts WHERE id = ?1", [&h26_acct_id], |r| r.get(0))
            .unwrap();
        let cnt: i64 = db
            .conn()
            .query_row("SELECT COUNT(*) FROM transactions WHERE account_id = ?1", [&h26_acct_id], |r| r.get(0))
            .unwrap();
        (bal, cnt)
    };
    assert_eq!(alex_bal, 200_000, "H26: Sam's sync must not alter Alex's private balance");
    assert_eq!(alex_tx_cnt, 0, "H26: Sam's sync must not write transactions into Alex's private account");

    // --- H27: Managed Plaid POST /connections requires expected_vault_generation ---
    let (st, _, err_h27) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "plaid",
            "display_name": "Unguarded Managed Plaid",
            "credentials": { "access_token": "access-unguarded" },
            "config": { "managed": true }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "H27: managed Plaid without expected_vault_generation must fail 400: {err_h27}");

    // --- M24: Custom nicknames neither synthesize bank masks for dedup nor trigger brokerage type rewrites ---
    feeds.lock().unwrap().insert(
        "m24_1".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-m24-1",
                "name": "Everyday Checking",
                "currency": "USD",
                "balance": "1000.00",
                "balance-date": 1735689600,
                "org": { "name": "Ally Bank", "domain": "ally.com" },
                "transactions": []
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "m24_2".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-m24-2",
                "name": "Everyday Checking 4321",
                "currency": "USD",
                "balance": "2500.00",
                "balance-date": 1735689600,
                "org": { "name": "Ally Bank", "domain": "ally.com" },
                "transactions": []
            }]
        }),
    );
    let (_, _, m24_c1) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "M24 Feed 1",
            "credentials": { "access_url": format!("{base_url}/feed/m24_1") },
            "sync_now": true
        })),
    )
    .await;
    let m24_conn1 = m24_c1["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{m24_conn1}/sync"),
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, accts_m24) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_admin), None).await;
    let m24_acct1 = accts_m24
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["connection_id"] == m24_conn1)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    // Rename checking account to include synthetic digits "4321" AND brokerage keyword "Investment Fund"
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{m24_acct1}"),
        Some(&cookie_admin),
        Some(json!({ "name": "Investment Fund 4321" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    // Connecting a second feed with real mask 4321 MUST NOT falsely deduplicate via custom nickname digits!
    let (_, _, m24_c2) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "M24 Feed 2",
            "credentials": { "access_url": format!("{base_url}/feed/m24_2") }
        })),
    )
    .await;
    let m24_conn2 = m24_c2["id"].as_str().unwrap().to_string();
    let (st, _, m24_sync2) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{m24_conn2}/sync"),
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        m24_sync2["deduplicated_accounts"], 0,
        "M24: custom nickname digits must not synthesize bank mask for dedup: {m24_sync2}"
    );
    // Running categorization self-heal MUST NOT rewrite checking -> investment based on custom nickname!
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/transactions/categorize",
        Some(&cookie_admin),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let m24_type: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT account_type FROM accounts WHERE id = ?1", [&m24_acct1], |r| r.get(0))
        .unwrap();
    assert_eq!(m24_type, "checking", "M24: custom nickname must not trigger brokerage type rewrite");

    // --- H28 + M23: Ambiguous fuzzy matches, differing currencies, unreviewed merchant edits,
    //                external_id collision, and asset_links collision all block merge (409)! ---
    {
        let db = state.lock_db().unwrap();
        db.conn()
            .execute_batch(&format!(
                "INSERT INTO connections (id, owner_user_id, connector_kind, display_name, status, config_json, created_at, updated_at)
                 VALUES ('c-r5-1', '{alex_id}', 'simplefin', 'R5-1', 'healthy', '{{}}', '2025-02-01T00:00:00Z', '2025-02-01T00:00:00Z'),
                        ('c-r5-2', '{alex_id}', 'simplefin', 'R5-2', 'healthy', '{{}}', '2025-02-02T00:00:00Z', '2025-02-02T00:00:00Z');
                 INSERT INTO accounts (id, connection_id, owner_user_id, visibility, external_id, name, mask, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, provider_name, created_at, updated_at)
                 VALUES ('a-r5-1', 'c-r5-1', '{alex_id}', 'shared', 'e-r5-1', 'R5 Card', '8181', 'Chase', 'credit', 'USD', -10000, 0, 0, 0, 'R5 Card', '2025-02-01T00:00:00Z', '2025-02-01T00:00:00Z'),
                        ('a-r5-2', 'c-r5-2', '{alex_id}', 'shared', 'e-r5-2', 'R5 Card', '8181', 'Chase', 'credit', 'USD', -10000, 0, 0, 0, 'R5 Card', '2025-02-02T00:00:00Z', '2025-02-02T00:00:00Z');
                 -- Pair 1: Amazon vs Amazon Pharmacy (same day, same amount, different merchants -> blocked)
                 INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, is_pending, is_hidden, is_reviewed, created_at, updated_at)
                 VALUES ('t-r5-p-amz', 'a-r5-1', 'ext-p-amz', 'fp-r5-p-amz', '2025-02-10', -2500, 'USD', 'AMAZON', 'Amazon', 0, 0, 0, '2025-02-10T00:00:00Z', '2025-02-10T00:00:00Z'),
                        ('t-r5-d-phm', 'a-r5-2', 'ext-d-phm', 'fp-r5-d-phm', '2025-02-10', -2500, 'USD', 'AMAZON PHARMACY', 'Amazon Pharmacy', 0, 0, 0, '2025-02-10T00:00:00Z', '2025-02-10T00:00:00Z'),
                 -- Pair 2: Repeated same-day purchases (ambiguous 2-to-1 match -> blocked)
                        ('t-r5-p-cof1', 'a-r5-1', 'ext-p-c1', 'fp-r5-p-c1', '2025-02-11', -500, 'USD', 'COFFEE', 'Coffee Shop', 0, 0, 0, '2025-02-11T00:00:00Z', '2025-02-11T00:00:00Z'),
                        ('t-r5-p-cof2', 'a-r5-1', 'ext-p-c2', 'fp-r5-p-c2', '2025-02-11', -500, 'USD', 'COFFEE', 'Coffee Shop', 0, 0, 0, '2025-02-11T00:00:00Z', '2025-02-11T00:00:00Z'),
                        ('t-r5-d-cof1', 'a-r5-2', 'ext-d-c1', 'fp-r5-d-c1', '2025-02-11', -500, 'USD', 'COFFEE', 'Coffee Shop', 0, 0, 0, '2025-02-11T00:00:00Z', '2025-02-11T00:00:00Z'),
                 -- Pair 3: Unmatched external_id collision against primary (M23a -> blocked)
                        ('t-r5-p-ext', 'a-r5-1', 'shared-ext-99', 'fp-r5-p-ext', '2025-02-12', -1000, 'USD', 'ALPHA', 'Alpha', 0, 0, 0, '2025-02-12T00:00:00Z', '2025-02-12T00:00:00Z'),
                        ('t-r5-d-ext', 'a-r5-2', 'shared-ext-99', 'fp-r5-d-ext', '2025-02-14', -9999, 'CAD', 'BETA', 'Beta', 0, 0, 0, '2025-02-14T00:00:00Z', '2025-02-14T00:00:00Z'),
                 -- Pair 4: Unreviewed differing merchant on same fingerprint (H20/H28 -> blocked)
                        ('t-r5-p-mer', 'a-r5-1', 'ext-p-mer', 'fp-r5-same-mer', '2025-02-15', -3100, 'USD', 'DINER', 'Diner', 0, 0, 0, '2025-02-15T00:00:00Z', '2025-02-15T00:00:00Z'),
                        ('t-r5-d-mer', 'a-r5-2', 'ext-d-mer', 'fp-r5-same-mer', '2025-02-15', -3100, 'USD', 'DINER', 'Renamed Diner', 0, 0, 0, '2025-02-15T00:00:00Z', '2025-02-15T00:00:00Z');
                 -- M23b: asset_links collision on loan_id for both accounts
                 INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, created_at, updated_at)
                 VALUES ('a-r5-asset-1', '{alex_id}', 'shared', 'House 1', 'Manual', 'other', 'USD', 50000000, 1, 0, 0, '2025-02-01T00:00:00Z', '2025-02-01T00:00:00Z'),
                        ('a-r5-asset-2', '{alex_id}', 'shared', 'House 2', 'Manual', 'other', 'USD', 40000000, 1, 0, 0, '2025-02-02T00:00:00Z', '2025-02-02T00:00:00Z');
                 INSERT INTO asset_links (account_id, loan_id)
                 VALUES ('a-r5-asset-1', 'a-r5-1'),
                        ('a-r5-asset-2', 'a-r5-2');"
            ))
            .unwrap();
    }
    let (_, _, r5_dupes) = send_json(&app, Method::GET, "/api/v1/accounts/duplicates", Some(&cookie_admin), None).await;
    let r5_sug = r5_dupes
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["primary_account_id"] == "a-r5-1" && d["duplicate_account_id"] == "a-r5-2")
        .expect("R5 duplicate suggestion should exist");
    let r5_blockers = r5_sug["blockers"].to_string();
    assert!(r5_blockers.contains("Ambiguous"), "H28 ambiguous matches should block: {r5_sug}");
    assert!(r5_blockers.contains("provider external ID"), "M23a external_id collision should block: {r5_sug}");
    assert!(r5_blockers.contains("tracked assets"), "M23b asset_links collision should block: {r5_sug}");
    assert!(r5_blockers.contains("Conflicting user edits"), "H20/H28 unreviewed merchant diff should block: {r5_sug}");
    let r5_rev = r5_sug["merge_revision"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts/merge-duplicate",
        Some(&cookie_admin),
        Some(json!({
            "primary_account_id": "a-r5-1",
            "duplicate_account_id": "a-r5-2",
            "merge_revision": r5_rev
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "blocked R5 merge must return 409");

    // --- H29 + M25: Queued categorization (> AI_CONCURRENCY) cancelled by reset-vault + minimal SSE ---
    struct BlockingDecisionProvider {
        calls: Arc<AtomicUsize>,
        first_entered: Arc<Notify>,
        release: Arc<Notify>,
    }
    impl DecisionProvider for BlockingDecisionProvider {
        fn provider_id(&self) -> &str {
            "blocking-test-provider"
        }
        fn privacy_scope(&self) -> PrivacyScope {
            PrivacyScope::OnThisHost
        }
        fn decide<'life0, 'life1, 'async_trait>(
            &'life0 self,
            _req: &'life1 DecisionRequest,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<DecisionResponse, ClassifyError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            'life1: 'async_trait,
            Self: 'async_trait,
        {
            let calls = Arc::clone(&self.calls);
            let first_entered = Arc::clone(&self.first_entered);
            let release = Arc::clone(&self.release);
            Box::pin(async move {
                let n = calls.fetch_add(1, Ordering::SeqCst) + 1;
                if n == 1 {
                    first_entered.notify_waiters();
                }
                release.notified().await;
                Ok(DecisionResponse {
                    label: "cat-groceries".to_string(),
                    confidence: 0.99,
                    scores: BTreeMap::from([("cat-groceries".to_string(), 0.99)]),
                    latency_ms: 5,
                    provider_id: "blocking-test-provider".to_string(),
                    privacy_scope: PrivacyScope::OnThisHost,
                    leaves_device: false,
                    uncalibrated: false,
                })
            })
        }
        fn health_check<'life0, 'async_trait>(
            &'life0 self,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), ClassifyError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async { Ok(()) })
        }
    }

    let ai_calls = Arc::new(AtomicUsize::new(0));
    let first_entered = Arc::new(Notify::new());
    let release_ai = Arc::new(Notify::new());
    *state.decision_provider.write().unwrap() = Arc::new(BlockingDecisionProvider {
        calls: Arc::clone(&ai_calls),
        first_entered: Arc::clone(&first_entered),
        release: Arc::clone(&release_ai),
    });

    // Seed 14 distinct uncategorized merchant groups (> AI_CONCURRENCY = 8)
    {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, created_at, updated_at)
             VALUES ('a-h29', ?1, 'shared', 'H29 Card', 'Chase', 'credit', 'USD', -50000, 1, 0, 0, '2025-03-01T00:00:00Z', '2025-03-01T00:00:00Z')",
            [&sam_id],
        )
        .unwrap();
        for i in 0..14 {
            conn.execute(
                "INSERT INTO transactions (id, account_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, is_pending, is_hidden, is_reviewed, created_at, updated_at)
                 VALUES (?1, 'a-h29', ?2, '2025-03-05', -1500, 'USD', ?3, ?4, 0, 0, 0, '2025-03-05T00:00:00Z', '2025-03-05T00:00:00Z')",
                rusqlite::params![
                    format!("tx-h29-{i}"),
                    format!("fp-h29-{i}"),
                    format!("OBSCURE VENDOR {i} LLC"),
                    format!("Obscure Vendor {i}"),
                ],
            )
            .unwrap();
        }
    }

    // Subscribe to SSE broadcast channel to verify M25 (minimal vault_reset) and H29 (no stale categorization_completed)
    let mut sse_rx = state.events_tx.subscribe();

    // Trigger background-deferred categorization via pipeline with max_inline_ai_groups = Some(0)
    // so all 14 groups run in the spawned background task!
    let bg_opts = hearth_server::categorize::CategorizeOptions {
        account_ids: Some(vec!["a-h29".to_string()]),
        user_id: None,
        recategorize_suggested: true,
        detect_transfers: false,
        max_inline_ai_groups: Some(0),
    };
    let cat_summary = hearth_server::categorize::run_categorization_pipeline(&state, bg_opts)
        .await
        .unwrap();
    assert_eq!(cat_summary.queued_background, 14);

    // Wait until the first batch enters BlockingDecisionProvider::decide()
    first_entered.notified().await;
    tokio::time::sleep(std::time::Duration::from_millis(25)).await;

    // Reset Vault while categorization is actively blocked in-flight!
    let (st, reset_resp) = reset_vault_live(&app, &cookie_admin, false).await;
    assert_eq!(st, StatusCode::OK);
    assert!(reset_resp["wiped_accounts"].as_i64().unwrap() > 0);
    assert!(reset_resp["wiped_transactions"].as_i64().unwrap() >= 14);

    // Release any parked futures (they should already be dropped by select! on vault_generation_tx)
    release_ai.notify_waiters();
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;

    // H29: Total dispatched AI calls must NOT exceed AI_CONCURRENCY (8); queued groups 9..14 were never called!
    let dispatched = ai_calls.load(Ordering::SeqCst);
    assert!(
        dispatched <= 8,
        "H29: queued AI groups beyond AI_CONCURRENCY=8 must be cancelled on reset-vault, got {dispatched}"
    );

    // M25 + H29: Check emitted SSE events — vault_reset must have minimal payload (no counts)
    // and NO categorization_completed event may fire for the pre-reset job!
    let mut saw_vault_reset = false;
    while let Ok(ev) = sse_rx.try_recv() {
        if ev.event == "vault_reset" {
            saw_vault_reset = true;
            assert_eq!(
                ev.data,
                json!({ "reset": true }),
                "M25: vault_reset SSE event must not leak household totals: {:?}",
                ev.data
            );
        }
        assert_ne!(
            ev.event, "categorization_completed",
            "H29: pre-reset background categorization must not emit categorization_completed after reset"
        );
    }
    assert!(saw_vault_reset, "M25: expected minimal vault_reset SSE event");

    server_handle.abort();
}

/// Regression suite covering Astra Round-6 findings (H30–H35, M26):
/// - H30: Ambiguous cross-connection dedup (both competing proposals in a batch AND multiple
///        matching private candidates) preserves Private visibility instead of defaulting to Shared.
/// - M26: Deleting a linked private account preserves privacy on BOTH feeds AND re-links them into
///        a single private account (not two duplicate accounts) when both feeds resync.
/// - H31: Same-currency cross-provider external_id collision with differing date/amount blocks
///        merge with 409 instead of silently deleting the second purchase.
/// - H32: Mirrored 1-to-2 AND 2-to-1 repeated same-day purchases both block merge with 409.
/// - H33: Idle reset (and multiple consecutive resets) keeps subsequent inline AND background AI
///        categorization working (`watch::Sender::send_replace`).
/// - H34: Manual `POST /api/v1/transactions/categorize` interrupted by concurrent `reset-vault`
///        returns 409 Conflict and emits ZERO `categorization_completed` SSE events.
/// - H35: Persisted `vault_generation` survives a full vault restart (`Database::open` + new `AppState`)
///        so stale pre-reset Managed Plaid exchanges are still rejected with 409.
#[tokio::test]
async fn test_astra_round6_h30_to_h35_and_m26() {
    use hearth_classify::{ClassifyError, DecisionProvider};
    use hearth_core::config::HearthConfig;
    use hearth_core::db::{Database, MasterKey};
    use hearth_core::types::{DecisionRequest, DecisionResponse, PrivacyScope};
    use std::collections::BTreeMap;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::Notify;

    let (state, app, cookie_admin, cookie_sam) = setup_household_with_two_users().await;
    let feeds: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let (base_url, server_handle) = start_fake_simplefin(Arc::clone(&feeds)).await;

    let alex_id: String = {
        let db = state.lock_db().unwrap();
        db.conn()
            .query_row("SELECT id FROM users WHERE email = 'alex@household.test'", [], |r| r.get(0))
            .unwrap()
    };

    // --- H30a: Competing proposals on a hidden private account stay Private (never Shared) ---
    feeds.lock().unwrap().insert(
        "h30_base".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h30-base",
                "name": "Private Checking 7744",
                "currency": "USD",
                "balance": "500.00",
                "balance-date": 1735689600,
                "org": { "name": "SoFi Bank", "domain": "sofi.com" },
                "transactions": []
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "h30_competing".to_string(),
        json!({
            "errors": [],
            "accounts": [
                {
                    "id": "sf-h30-c1",
                    "name": "Private Checking 7744",
                    "currency": "USD",
                    "balance": "500.00",
                    "balance-date": 1735689600,
                    "org": { "name": "SoFi Bank", "domain": "sofi.com" },
                    "transactions": [{
                        "id": "tx-h30-secret-1",
                        "posted": 1735603200,
                        "amount": "-77.00",
                        "description": "COMPETING PRIVATE 1"
                    }]
                },
                {
                    "id": "sf-h30-c2",
                    "name": "Private Checking 7744",
                    "currency": "USD",
                    "balance": "500.00",
                    "balance-date": 1735689600,
                    "org": { "name": "SoFi Bank", "domain": "sofi.com" },
                    "transactions": [{
                        "id": "tx-h30-secret-2",
                        "posted": 1735603200,
                        "amount": "-88.00",
                        "description": "COMPETING PRIVATE 2"
                    }]
                }
            ]
        }),
    );
    let (_, _, c_h30_1) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_sam),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "Sam H30 Base",
            "credentials": { "access_url": format!("{base_url}/feed/h30_base") }
        })),
    )
    .await;
    let h30_conn1 = c_h30_1["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h30_conn1}/sync"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, sam_accts) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_sam), None).await;
    let h30_acct1 = sam_accts
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["connection_id"] == h30_conn1)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h30_acct1}"),
        Some(&cookie_sam),
        Some(json!({ "visibility": "private", "is_hidden": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (_, _, c_h30_2) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_sam),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "Sam H30 Competing",
            "credentials": { "access_url": format!("{base_url}/feed/h30_competing") }
        })),
    )
    .await;
    let h30_conn2 = c_h30_2["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h30_conn2}/sync"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    // Neither competing account nor its transactions may be visible to Alex!
    let (_, _, admin_accts_h30) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_admin), None).await;
    assert!(
        !admin_accts_h30.as_array().unwrap().iter().any(|a| a["connection_id"] == h30_conn2),
        "H30a: competing proposals on hidden private account must NEVER become Shared: {admin_accts_h30}"
    );
    let (_, _, admin_txs_h30) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_admin), None).await;
    assert!(!admin_txs_h30.to_string().contains("COMPETING PRIVATE"));

    // --- H30b: Multiple matching private candidates also keep incoming account Private ---
    // Now Sam has multiple private accounts matching "Private Checking 7744" on h30_conn1/h30_conn2.
    // A 3rd feed with 1 matching account triggers `matched.len() > 1` -> MUST stay Private!
    feeds.lock().unwrap().insert(
        "h30_multi_cand".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h30-third",
                "name": "Private Checking 7744",
                "currency": "USD",
                "balance": "500.00",
                "balance-date": 1735689600,
                "org": { "name": "SoFi Bank", "domain": "sofi.com" },
                "transactions": []
            }]
        }),
    );
    let (_, _, c_h30_3) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_sam),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "Sam H30 MultiCand",
            "credentials": { "access_url": format!("{base_url}/feed/h30_multi_cand") }
        })),
    )
    .await;
    let h30_conn3 = c_h30_3["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h30_conn3}/sync"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, admin_accts_h30b) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_admin), None).await;
    assert!(
        !admin_accts_h30b.as_array().unwrap().iter().any(|a| a["connection_id"] == h30_conn3),
        "H30b: multiple matching private candidates must NEVER become Shared: {admin_accts_h30b}"
    );

    // --- M26: Deleting a linked private account preserves privacy AND re-links both feeds into ONE account ---
    feeds.lock().unwrap().insert(
        "m26_a".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-m26-a",
                "name": "M26 Private Savings 3344",
                "currency": "USD",
                "balance": "100.00",
                "balance-date": 1735689600,
                "org": { "name": "Ally Bank", "domain": "ally.com" },
                "transactions": []
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "m26_b".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-m26-b",
                "name": "M26 Private Savings 3344",
                "currency": "USD",
                "balance": "100.00",
                "balance-date": 1735689600,
                "org": { "name": "Ally Bank", "domain": "ally.com" },
                "transactions": []
            }]
        }),
    );
    let (_, _, m26_c1) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_sam),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "Sam M26 A",
            "credentials": { "access_url": format!("{base_url}/feed/m26_a") }
        })),
    )
    .await;
    let m26_conn1 = m26_c1["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{m26_conn1}/sync"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, sam_m26_list) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_sam), None).await;
    let m26_acct = sam_m26_list
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["connection_id"] == m26_conn1)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{m26_acct}"),
        Some(&cookie_sam),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (_, _, m26_c2) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_sam),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "Sam M26 B",
            "credentials": { "access_url": format!("{base_url}/feed/m26_b") }
        })),
    )
    .await;
    let m26_conn2 = m26_c2["id"].as_str().unwrap().to_string();
    let (st, _, m26_s2) = send_json(&app, Method::POST, &format!("/api/v1/connections/{m26_conn2}/sync"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(m26_s2["deduplicated_accounts"], 1);

    // Delete the private account, then resync BOTH feeds -> must yield ONE private $100 account, NOT two!
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/accounts/{m26_acct}"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{m26_conn1}/sync"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, m26_resync2) = send_json(&app, Method::POST, &format!("/api/v1/connections/{m26_conn2}/sync"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(m26_resync2["deduplicated_accounts"], 1, "M26: second feed must re-link instead of creating a duplicate: {m26_resync2}");
    let (_, _, sam_m26_after) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_sam), None).await;
    let m26_rows: Vec<&Value> = sam_m26_after
        .as_array()
        .unwrap()
        .iter()
        .filter(|a| a["name"].as_str().unwrap_or("").contains("3344"))
        .collect();
    assert_eq!(m26_rows.len(), 1, "M26: must materialize exactly 1 private $100 account, got: {m26_rows:?}");
    assert_eq!(m26_rows[0]["visibility"], "private");
    let (_, _, admin_m26_after) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_admin), None).await;
    assert!(!admin_m26_after.to_string().contains("3344"));

    // --- H31 (same-currency external_id collision) + H32 (mirrored 1-to-2 and 2-to-1 repeated purchases) ---
    {
        let db = state.lock_db().unwrap();
        db.conn()
            .execute_batch(&format!(
                "INSERT INTO connections (id, owner_user_id, connector_kind, display_name, status, config_json, created_at, updated_at)
                 VALUES ('c-r6-1', '{alex_id}', 'simplefin', 'R6-1', 'healthy', '{{}}', '2025-02-01T00:00:00Z', '2025-02-01T00:00:00Z'),
                        ('c-r6-2', '{alex_id}', 'simplefin', 'R6-2', 'healthy', '{{}}', '2025-02-02T00:00:00Z', '2025-02-02T00:00:00Z'),
                        ('c-r6-3', '{alex_id}', 'simplefin', 'R6-3', 'healthy', '{{}}', '2025-02-01T00:00:00Z', '2025-02-01T00:00:00Z'),
                        ('c-r6-4', '{alex_id}', 'simplefin', 'R6-4', 'healthy', '{{}}', '2025-02-02T00:00:00Z', '2025-02-02T00:00:00Z'),
                        ('c-r6-5', '{alex_id}', 'simplefin', 'R6-5', 'healthy', '{{}}', '2025-02-01T00:00:00Z', '2025-02-01T00:00:00Z'),
                        ('c-r6-6', '{alex_id}', 'simplefin', 'R6-6', 'healthy', '{{}}', '2025-02-02T00:00:00Z', '2025-02-02T00:00:00Z');
                 -- H31 pair: same currency USD, same external_id '123', different date & amount
                 INSERT INTO accounts (id, connection_id, owner_user_id, visibility, external_id, name, mask, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, provider_name, created_at, updated_at)
                 VALUES ('a-h31-p', 'c-r6-1', '{alex_id}', 'shared', 'e-h31-p', 'H31 Card', '1234', 'Chase', 'credit', 'USD', -10999, 0, 0, 0, 'H31 Card', '2025-02-01T00:00:00Z', '2025-02-01T00:00:00Z'),
                        ('a-h31-d', 'c-r6-2', '{alex_id}', 'shared', 'e-h31-d', 'H31 Card', '1234', 'Chase', 'credit', 'USD', -10999, 0, 0, 0, 'H31 Card', '2025-02-02T00:00:00Z', '2025-02-02T00:00:00Z');
                 INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, is_pending, is_hidden, is_reviewed, created_at, updated_at)
                 VALUES ('t-h31-p', 'a-h31-p', '123', 'fp-h31-p', '2025-02-10', -1000, 'USD', 'AMAZON', 'Amazon', 0, 0, 0, '2025-02-10T00:00:00Z', '2025-02-10T00:00:00Z'),
                        ('t-h31-d', 'a-h31-d', '123', 'fp-h31-d', '2025-02-14', -9999, 'USD', 'AMAZON', 'Amazon', 0, 0, 0, '2025-02-14T00:00:00Z', '2025-02-14T00:00:00Z');
                 -- H32a pair: 1 primary coffee vs 2 identical same-day duplicate coffees
                 INSERT INTO accounts (id, connection_id, owner_user_id, visibility, external_id, name, mask, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, provider_name, created_at, updated_at)
                 VALUES ('a-h32a-p', 'c-r6-3', '{alex_id}', 'shared', 'e-h32a-p', 'H32A Card', '2345', 'Citi', 'credit', 'USD', -1000, 0, 0, 0, 'H32A Card', '2025-02-01T00:00:00Z', '2025-02-01T00:00:00Z'),
                        ('a-h32a-d', 'c-r6-4', '{alex_id}', 'shared', 'e-h32a-d', 'H32A Card', '2345', 'Citi', 'credit', 'USD', -1000, 0, 0, 0, 'H32A Card', '2025-02-02T00:00:00Z', '2025-02-02T00:00:00Z');
                 INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, is_pending, is_hidden, is_reviewed, created_at, updated_at)
                 VALUES ('t-h32a-p1', 'a-h32a-p', 'ext-a-p1', 'fp-a-p1', '2025-02-11', -500, 'USD', 'COFFEE', 'Coffee', 0, 0, 0, '2025-02-11T00:00:00Z', '2025-02-11T00:00:00Z'),
                        ('t-h32a-d1', 'a-h32a-d', 'ext-a-d1', 'fp-a-d1', '2025-02-11', -500, 'USD', 'COFFEE', 'Coffee', 0, 0, 0, '2025-02-11T00:00:00Z', '2025-02-11T00:00:00Z'),
                        ('t-h32a-d2', 'a-h32a-d', 'ext-a-d2', 'fp-a-d2', '2025-02-11', -500, 'USD', 'COFFEE', 'Coffee', 0, 0, 0, '2025-02-11T00:00:00Z', '2025-02-11T00:00:00Z');
                 -- H32b pair: 2 identical same-day primary coffees vs 1 duplicate coffee
                 INSERT INTO accounts (id, connection_id, owner_user_id, visibility, external_id, name, mask, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, provider_name, created_at, updated_at)
                 VALUES ('a-h32b-p', 'c-r6-5', '{alex_id}', 'shared', 'e-h32b-p', 'H32B Card', '3456', 'Amex', 'credit', 'USD', -1000, 0, 0, 0, 'H32B Card', '2025-02-01T00:00:00Z', '2025-02-01T00:00:00Z'),
                        ('a-h32b-d', 'c-r6-6', '{alex_id}', 'shared', 'e-h32b-d', 'H32B Card', '3456', 'Amex', 'credit', 'USD', -1000, 0, 0, 0, 'H32B Card', '2025-02-02T00:00:00Z', '2025-02-02T00:00:00Z');
                 INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, is_pending, is_hidden, is_reviewed, created_at, updated_at)
                 VALUES ('t-h32b-p1', 'a-h32b-p', 'ext-b-p1', 'fp-b-p1', '2025-02-11', -500, 'USD', 'COFFEE', 'Coffee', 0, 0, 0, '2025-02-11T00:00:00Z', '2025-02-11T00:00:00Z'),
                        ('t-h32b-p2', 'a-h32b-p', 'ext-b-p2', 'fp-b-p2', '2025-02-11', -500, 'USD', 'COFFEE', 'Coffee', 0, 0, 0, '2025-02-11T00:00:00Z', '2025-02-11T00:00:00Z'),
                        ('t-h32b-d1', 'a-h32b-d', 'ext-b-d1', 'fp-b-d1', '2025-02-11', -500, 'USD', 'COFFEE', 'Coffee', 0, 0, 0, '2025-02-11T00:00:00Z', '2025-02-11T00:00:00Z');"
            ))
            .unwrap();
    }
    let (_, _, r6_dupes) = send_json(&app, Method::GET, "/api/v1/accounts/duplicates", Some(&cookie_admin), None).await;
    for (p_id, d_id, expected_substr) in [
        ("a-h31-p", "a-h31-d", "provider external ID"),
        ("a-h32a-p", "a-h32a-d", "Ambiguous"),
        ("a-h32b-p", "a-h32b-d", "Ambiguous"),
    ] {
        let sug = r6_dupes
            .as_array()
            .unwrap()
            .iter()
            .find(|d| d["primary_account_id"] == p_id && d["duplicate_account_id"] == d_id)
            .unwrap_or_else(|| panic!("expected duplicate suggestion for ({p_id}, {d_id})"));
        assert!(
            sug["blockers"].to_string().contains(expected_substr),
            "expected '{expected_substr}' blocker for ({p_id}, {d_id}), got: {sug}"
        );
        let rev = sug["merge_revision"].as_str().unwrap().to_string();
        let (st, _, _) = send_json(
            &app,
            Method::POST,
            "/api/v1/accounts/merge-duplicate",
            Some(&cookie_admin),
            Some(json!({
                "primary_account_id": p_id,
                "duplicate_account_id": d_id,
                "merge_revision": rev
            })),
        )
        .await;
        assert_eq!(st, StatusCode::CONFLICT, "merge for ({p_id}, {d_id}) must fail 409");
    }

    // --- H33: Idle reset + multiple consecutive resets keep subsequent inline & background AI categorization working ---
    struct CountingProvider {
        calls: Arc<AtomicUsize>,
    }
    impl DecisionProvider for CountingProvider {
        fn provider_id(&self) -> &str {
            "counting-test-provider"
        }
        fn privacy_scope(&self) -> PrivacyScope {
            PrivacyScope::OnThisHost
        }
        fn decide<'life0, 'life1, 'async_trait>(
            &'life0 self,
            req: &'life1 DecisionRequest,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<DecisionResponse, ClassifyError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            'life1: 'async_trait,
            Self: 'async_trait,
        {
            let calls = Arc::clone(&self.calls);
            let chosen = req
                .labels
                .first()
                .cloned()
                .unwrap_or_else(|| "Groceries".to_string());
            Box::pin(async move {
                calls.fetch_add(1, Ordering::SeqCst);
                Ok(DecisionResponse {
                    label: chosen.clone(),
                    confidence: 0.99,
                    scores: BTreeMap::from([(chosen, 0.99)]),
                    latency_ms: 1,
                    provider_id: "counting-test-provider".to_string(),
                    privacy_scope: PrivacyScope::OnThisHost,
                    leaves_device: false,
                    uncalibrated: false,
                })
            })
        }
        fn health_check<'life0, 'async_trait>(
            &'life0 self,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), ClassifyError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async { Ok(()) })
        }
    }

    let post_reset_calls = Arc::new(AtomicUsize::new(0));
    *state.decision_provider.write().unwrap() = Arc::new(CountingProvider {
        calls: Arc::clone(&post_reset_calls),
    });

    // Perform TWO consecutive idle resets (zero active watch subscribers) retaining AI settings!
    for _ in 0..2 {
        let (st, _) = reset_vault_live(&app, &cookie_admin, false).await;
        assert_eq!(st, StatusCode::OK);
    }

    // Seed two uncategorized transactions (one for inline manual categorize, one for background)
    {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, created_at, updated_at)
             VALUES ('a-h33-in', ?1, 'shared', 'H33 Inline', 'Chase', 'credit', 'USD', -5000, 1, 0, 0, '2025-03-01T00:00:00Z', '2025-03-01T00:00:00Z'),
                    ('a-h33-bg', ?1, 'shared', 'H33 Bg', 'Chase', 'credit', 'USD', -5000, 1, 0, 0, '2025-03-01T00:00:00Z', '2025-03-01T00:00:00Z')",
            [&alex_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO transactions (id, account_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, is_pending, is_hidden, is_reviewed, created_at, updated_at)
             VALUES ('tx-h33-in', 'a-h33-in', 'fp-h33-in', '2025-03-05', -1900, 'USD', 'POST RESET SHOP 1', 'Post Reset Shop 1', 0, 0, 0, '2025-03-05T00:00:00Z', '2025-03-05T00:00:00Z')",
            [],
        )
        .unwrap();
    }
    let (st, _, inline_res) = send_json(
        &app,
        Method::POST,
        "/api/v1/transactions/categorize",
        Some(&cookie_admin),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "H33: inline categorize after idle resets must succeed: {inline_res}");
    assert_eq!(inline_res["ai_auto_applied"], 1, "H33: inline AI categorization must still run after idle resets: {inline_res}");

    // Now test background categorization after the idle resets too!
    {
        let db = state.lock_db().unwrap();
        db.conn()
            .execute(
                "INSERT INTO transactions (id, account_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, is_pending, is_hidden, is_reviewed, created_at, updated_at)
                 VALUES ('tx-h33-bg', 'a-h33-bg', 'fp-h33-bg', '2025-03-06', -2100, 'USD', 'POST RESET SHOP 2', 'Post Reset Shop 2', 0, 0, 0, '2025-03-06T00:00:00Z', '2025-03-06T00:00:00Z')",
                [],
            )
            .unwrap();
    }
    let mut sse_h33 = state.events_tx.subscribe();
    let bg_res = hearth_server::categorize::run_categorization_pipeline(
        &state,
        hearth_server::categorize::CategorizeOptions {
            account_ids: Some(vec!["a-h33-bg".to_string()]),
            user_id: None,
            recategorize_suggested: true,
            detect_transfers: false,
            max_inline_ai_groups: Some(0),
        },
    )
    .await
    .unwrap();
    assert_eq!(bg_res.queued_background, 1);
    let ev = tokio::time::timeout(std::time::Duration::from_secs(2), sse_h33.recv())
        .await
        .expect("H33: background categorization after idle resets should emit completion")
        .unwrap();
    assert_eq!(ev.event, "categorization_completed");
    assert_eq!(ev.data["ai_auto_applied"], 1);
    assert!(post_reset_calls.load(Ordering::SeqCst) >= 2);

    // --- H34: Manual POST /transactions/categorize interrupted by concurrent reset returns 409 & emits NO categorization_completed ---
    struct BlockingManualProvider {
        entered: Arc<Notify>,
        release: Arc<Notify>,
    }
    impl DecisionProvider for BlockingManualProvider {
        fn provider_id(&self) -> &str {
            "blocking-manual"
        }
        fn privacy_scope(&self) -> PrivacyScope {
            PrivacyScope::OnThisHost
        }
        fn decide<'life0, 'life1, 'async_trait>(
            &'life0 self,
            _req: &'life1 DecisionRequest,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<DecisionResponse, ClassifyError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            'life1: 'async_trait,
            Self: 'async_trait,
        {
            let entered = Arc::clone(&self.entered);
            let release = Arc::clone(&self.release);
            Box::pin(async move {
                entered.notify_waiters();
                release.notified().await;
                Ok(DecisionResponse {
                    label: "cat-groceries".to_string(),
                    confidence: 0.99,
                    scores: BTreeMap::from([("cat-groceries".to_string(), 0.99)]),
                    latency_ms: 5,
                    provider_id: "blocking-manual".to_string(),
                    privacy_scope: PrivacyScope::OnThisHost,
                    leaves_device: false,
                    uncalibrated: false,
                })
            })
        }
        fn health_check<'life0, 'async_trait>(
            &'life0 self,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), ClassifyError>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async { Ok(()) })
        }
    }

    let h34_entered = Arc::new(Notify::new());
    let h34_release = Arc::new(Notify::new());
    *state.decision_provider.write().unwrap() = Arc::new(BlockingManualProvider {
        entered: Arc::clone(&h34_entered),
        release: Arc::clone(&h34_release),
    });
    {
        let db = state.lock_db().unwrap();
        db.conn()
            .execute(
                "INSERT INTO transactions (id, account_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, is_pending, is_hidden, is_reviewed, created_at, updated_at)
                 VALUES ('tx-h34', 'a-h33-in', 'fp-h34', '2025-03-07', -3300, 'USD', 'MANUAL BLOCKED SHOP', 'Manual Blocked Shop', 0, 0, 0, '2025-03-07T00:00:00Z', '2025-03-07T00:00:00Z')",
                [],
            )
            .unwrap();
    }
    let mut sse_h34 = state.events_tx.subscribe();
    let app_h34 = app.clone();
    let cookie_h34 = cookie_admin.clone();
    let manual_task = tokio::spawn(async move {
        send_json(
            &app_h34,
            Method::POST,
            "/api/v1/transactions/categorize",
            Some(&cookie_h34),
            Some(json!({})),
        )
        .await
    });
    h34_entered.notified().await;
    let (st, _) = reset_vault_live(&app, &cookie_admin, false).await;
    assert_eq!(st, StatusCode::OK);
    h34_release.notify_waiters();
    let (manual_st, _, manual_body) = manual_task.await.unwrap();
    assert_eq!(
        manual_st,
        StatusCode::CONFLICT,
        "H34: manual categorize interrupted by reset-vault must return 409: {manual_body}"
    );
    while let Ok(ev) = sse_h34.try_recv() {
        assert_ne!(
            ev.event, "categorization_completed",
            "H34: interrupted manual categorize must NEVER emit categorization_completed"
        );
    }

    // --- H35: Persisted vault_generation survives a full vault restart ---
    let tmp = tempfile::tempdir().unwrap();
    let db_path = tmp.path().join("hearth_h35.db");
    let master_key = MasterKey::from_bytes([0x55; 32]);

    let (stale_gen, restart_cookie) = {
        let db1 = Database::open_file(&db_path, &master_key).unwrap();
        let st1 = AppState::new(db1, &master_key, HearthConfig::default(), PathBuf::from("./dist")).unwrap();
        let app1 = build_router(st1);
        let (st, hdrs, _) = send_json(
            &app1,
            Method::POST,
            "/api/v1/auth/setup",
            None,
            Some(json!({
                "email": "restart@household.test",
                "display_name": "Restart Admin",
                "password": "CorrectHorseBattery1!"
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let ck = extract_cookie(&hdrs);
        let (_, _, cfg1) = send_json(&app1, Method::GET, "/api/v1/connections/plaid/config", Some(&ck), None).await;
        let gen0 = cfg1["vault_generation"].as_u64().unwrap();
        assert_eq!(gen0, 0);
        let (st, _) = reset_vault_live(&app1, &ck, false).await;
        assert_eq!(st, StatusCode::OK);
        (gen0, ck)
    };

    // Reopen SQLCipher DB and construct a brand-new AppState (simulating full vault restart).
    {
        let db2 = Database::open_file(&db_path, &master_key).unwrap();
        let st2 = AppState::new(db2, &master_key, HearthConfig::default(), PathBuf::from("./dist")).unwrap();
        let app2 = build_router(st2);
        let (_, _, cfg2) = send_json(
            &app2,
            Method::GET,
            "/api/v1/connections/plaid/config",
            Some(&restart_cookie),
            None,
        )
        .await;
        assert_eq!(
            cfg2["vault_generation"].as_u64(),
            Some(1),
            "H35: persisted vault_generation must survive vault restart: {cfg2}"
        );
        let (st, _, stale_res) = send_json(
            &app2,
            Method::POST,
            "/api/v1/connections",
            Some(&restart_cookie),
            Some(json!({
                "connector_kind": "plaid",
                "display_name": "Stale Post-Restart Managed Plaid",
                "credentials": { "access_token": "access-stale-restart" },
                "config": { "managed": true },
                "expected_vault_generation": stale_gen,
                "expected_vault_instance_id": cfg2["vault_instance_id"]
            })),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::CONFLICT,
            "H35: stale pre-reset exchange arriving after restart must be rejected with 409: {stale_res}"
        );
    }

    server_handle.abort();
}

/// Regression suite covering Astra Round-7 findings (H36–H40, M30–M32):
/// - H36: Previously claimed private targets (both replaced external_id and additional matching
///        external_id) still constrain fallback visibility to Private (never Shared).
/// - H37: Separate rejects unauthorized modification of detached `retained_private` markers and
///        preserves `user_separated_private` when separated by the owner.
/// - H38: Feed promotion & reattachment clear stale provider-scoped `transactions.external_id`
///        so a promoted feed emitting a colliding ID for a different date/amount never overwrites
///        an unrelated historical purchase.
/// - H39: Mixed exact-ID + fuzzy repeated same-day purchases block symmetrically in BOTH orientations.
/// - H40: Split children ($10 + $20 from one $30 purchase) cannot falsely establish 2-transaction
///        automatic account overlap for an unrelated bank account.
/// - M30: Existing v8 DB without `vault_state` upgrades idempotently on `Database::open_file` and
///        supports `reset-vault` cleanly.
/// - M31: Deleting an explicitly separated private account preserves `user_separated_private`
///        instead of downgrading it to `retained_private`.
/// - M32: Deleting a linked/private account resets BOTH secondary AND original primary cursors.
#[tokio::test]
async fn test_astra_round7_h36_to_h40_and_m30_to_m32() {
    use hearth_core::config::HearthConfig;
    use hearth_core::db::{Database, MasterKey};
    use std::path::PathBuf;

    let (state, app, cookie_admin, cookie_sam) = setup_household_with_two_users().await;
    let feeds: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let (base_url, server_handle) = start_fake_simplefin(Arc::clone(&feeds)).await;

    let alex_id: String = {
        let db = state.lock_db().unwrap();
        db.conn()
            .query_row("SELECT id FROM users WHERE email = 'alex@household.test'", [], |r| r.get(0))
            .unwrap()
    };

    // --- H36: Previously claimed private target constrains fallback visibility on replaced/extra external_id ---
    feeds.lock().unwrap().insert(
        "h36_a".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h36-a",
                "name": "Sam Private Card 6060",
                "currency": "USD",
                "balance": "-400.00",
                "balance-date": 1735689600,
                "org": { "name": "Discover", "domain": "discover.com" },
                "transactions": []
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "h36_b".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h36-b-v1",
                "name": "Sam Private Card 6060",
                "currency": "USD",
                "balance": "-400.00",
                "balance-date": 1735689600,
                "org": { "name": "Discover", "domain": "discover.com" },
                "transactions": []
            }]
        }),
    );
    let (_, _, h36_c1) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_sam),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "Sam H36 A",
            "credentials": { "access_url": format!("{base_url}/feed/h36_a") }
        })),
    )
    .await;
    let h36_conn1 = h36_c1["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h36_conn1}/sync"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, sam_h36) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_sam), None).await;
    let h36_acct = sam_h36
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["connection_id"] == h36_conn1)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h36_acct}"),
        Some(&cookie_sam),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (_, _, h36_c2) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_sam),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "Sam H36 B",
            "credentials": { "access_url": format!("{base_url}/feed/h36_b") }
        })),
    )
    .await;
    let h36_conn2 = h36_c2["id"].as_str().unwrap().to_string();
    let (st, _, h36_s2) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h36_conn2}/sync"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(h36_s2["deduplicated_accounts"], 1);

    // Case 1: Provider replaces external_id (v1 -> v2) while v1 link still claims h36_acct.
    // Case 2: Provider emits an additional matching external_id (v3) alongside v1.
    feeds.lock().unwrap().insert(
        "h36_b".to_string(),
        json!({
            "errors": [],
            "accounts": [
                {
                    "id": "sf-h36-b-v2",
                    "name": "Sam Private Card 6060",
                    "currency": "USD",
                    "balance": "-400.00",
                    "balance-date": 1735689600,
                    "org": { "name": "Discover", "domain": "discover.com" },
                    "transactions": [{
                        "id": "tx-h36-replaced",
                        "posted": 1735603200,
                        "amount": "-55.00",
                        "description": "PRIVATE REPLACED ID"
                    }]
                },
                {
                    "id": "sf-h36-b-v3",
                    "name": "Sam Private Card 6060",
                    "currency": "USD",
                    "balance": "-400.00",
                    "balance-date": 1735689600,
                    "org": { "name": "Discover", "domain": "discover.com" },
                    "transactions": [{
                        "id": "tx-h36-extra",
                        "posted": 1735603200,
                        "amount": "-66.00",
                        "description": "PRIVATE EXTRA ID"
                    }]
                }
            ]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h36_conn2}/sync"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, admin_h36) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_admin), None).await;
    assert!(
        !admin_h36.as_array().unwrap().iter().any(|a| a["connection_id"] == h36_conn2),
        "H36: previously claimed private target MUST constrain fallback visibility to Private: {admin_h36}"
    );
    let (_, _, admin_txs_h36) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_admin), None).await;
    assert!(!admin_txs_h36.to_string().contains("PRIVATE REPLACED ID"));
    assert!(!admin_txs_h36.to_string().contains("PRIVATE EXTRA ID"));

    // --- H37 + M31 + M32: Separate on detached `retained_private`, explicit separation retention on delete, and primary cursor reset ---
    // Put a non-null cursor on h36_conn1 before deleting h36_acct to verify M32 resets it!
    {
        let db = state.lock_db().unwrap();
        db.conn()
            .execute(
                "UPDATE connections SET cursor_json = '{\"last_sync\":1735689600}' WHERE id = ?1",
                [&h36_conn1],
            )
            .unwrap();
    }
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/accounts/{h36_acct}"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    // M32: Original primary connection's cursor MUST be reset to NULL!
    let orig_cursor: Option<String> = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT cursor_json FROM connections WHERE id = ?1", [&h36_conn1], |r| r.get(0))
        .unwrap();
    assert!(orig_cursor.is_none(), "M32: deleting private/linked account must reset original primary cursor");

    // H37a: Admin CANNOT separate Sam's detached `retained_private` marker!
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{h36_conn1}/links/separate"),
        Some(&cookie_admin),
        Some(json!({ "external_id": "sf-h36-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN, "H37: admin must not modify another member's detached retained_private marker");

    // H37b: Sam separating their own detached `retained_private` marker MUST preserve `user_separated_private`!
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{h36_conn1}/links/separate"),
        Some(&cookie_sam),
        Some(json!({ "external_id": "sf-h36-a" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let reason_after_sep: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row(
            "SELECT match_reason FROM connection_account_links WHERE connection_id = ?1 AND external_id = 'sf-h36-a'",
            [&h36_conn1],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(reason_after_sep, "user_separated_private", "H37: Separate must not strip private marker");

    // M31: Sync to materialize explicitly separated private account, delete it, and verify `user_separated_private` is preserved!
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h36_conn1}/sync"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, admin_h37) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_admin), None).await;
    assert!(!admin_h37.as_array().unwrap().iter().any(|a| a["connection_id"] == h36_conn1));
    let (_, _, sam_m31) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_sam), None).await;
    let m31_acct = sam_m31
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["connection_id"] == h36_conn1)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/accounts/{m31_acct}"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    let reason_after_del: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row(
            "SELECT match_reason FROM connection_account_links WHERE connection_id = ?1 AND external_id = 'sf-h36-a'",
            [&h36_conn1],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        reason_after_del, "user_separated_private",
        "M31: deleting an explicitly separated private account must preserve user_separated_private"
    );

    // --- H38: Feed promotion clears stale provider external_ids so colliding IDs never overwrite distinct purchases ---
    feeds.lock().unwrap().insert(
        "h38_a".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h38-a",
                "name": "H38 Joint Checking 4455",
                "currency": "USD",
                "balance": "1000.00",
                "balance-date": 1739577600,
                "org": { "name": "Chase", "domain": "chase.com" },
                "transactions": [{
                    "id": "123",
                    "posted": 1739145600,
                    "amount": "-10.00",
                    "description": "CORNER BAKERY"
                }]
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "h38_b".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h38-b",
                "name": "H38 Joint Checking 4455",
                "currency": "USD",
                "balance": "1000.00",
                "balance-date": 1739577600,
                "org": { "name": "Chase", "domain": "chase.com" },
                "transactions": [
                    {
                        "id": "999",
                        "posted": 1739145600,
                        "amount": "-10.00",
                        "description": "CORNER BAKERY"
                    },
                    {
                        "id": "123",
                        "posted": 1739491200,
                        "amount": "-99.00",
                        "description": "HARDWARE STORE"
                    }
                ]
            }]
        }),
    );
    let (_, _, h38_c1) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H38 Feed A",
            "credentials": { "access_url": format!("{base_url}/feed/h38_a") }
        })),
    )
    .await;
    let h38_conn1 = h38_c1["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h38_conn1}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, h38_c2) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_sam),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H38 Feed B",
            "credentials": { "access_url": format!("{base_url}/feed/h38_b") }
        })),
    )
    .await;
    let h38_conn2 = h38_c2["id"].as_str().unwrap().to_string();
    let (st, _, h38_s2) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h38_conn2}/sync"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(h38_s2["deduplicated_accounts"], 1);
    // Disconnect Feed A without purging -> promotes Feed B!
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/connections/{h38_conn1}"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    // Sync promoted Feed B -> MUST keep BOTH the -$10 Corner Bakery purchase AND the -$99 Hardware Store purchase!
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h38_conn2}/sync"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    let h38_txs: Vec<(i64, String)> = {
        let db = state.lock_db().unwrap();
        let mut stmt = db
            .conn()
            .prepare(
                "SELECT t.amount_cents, t.raw_name
                 FROM transactions t
                 JOIN accounts a ON a.id = t.account_id
                 WHERE a.connection_id = ?1
                 ORDER BY t.amount_cents ASC",
            )
            .unwrap();
        stmt.query_map([&h38_conn2], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    };
    assert_eq!(
        h38_txs,
        vec![
            (-9900, "HARDWARE STORE".to_string()),
            (-1000, "CORNER BAKERY".to_string()),
        ],
        "H38: promoted feed colliding external_id '123' MUST NOT overwrite original -$10 purchase: {h38_txs:?}"
    );

    // --- H39: Mixed exact-ID + fuzzy repeated purchases block symmetrically in BOTH orientations ---
    {
        let db = state.lock_db().unwrap();
        db.conn()
            .execute_batch(&format!(
                "INSERT INTO connections (id, owner_user_id, connector_kind, display_name, status, config_json, created_at, updated_at)
                 VALUES ('c-h39-1', '{alex_id}', 'simplefin', 'H39-1', 'healthy', '{{}}', '2025-02-01T00:00:00Z', '2025-02-01T00:00:00Z'),
                        ('c-h39-2', '{alex_id}', 'simplefin', 'H39-2', 'healthy', '{{}}', '2025-02-02T00:00:00Z', '2025-02-02T00:00:00Z'),
                        ('c-h39-3', '{alex_id}', 'simplefin', 'H39-3', 'healthy', '{{}}', '2025-02-01T00:00:00Z', '2025-02-01T00:00:00Z'),
                        ('c-h39-4', '{alex_id}', 'simplefin', 'H39-4', 'healthy', '{{}}', '2025-02-02T00:00:00Z', '2025-02-02T00:00:00Z');
                 -- Orientation 1: Primary has [id=123, id=456], Duplicate has [id=123]
                 INSERT INTO accounts (id, connection_id, owner_user_id, visibility, external_id, name, mask, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, provider_name, created_at, updated_at)
                 VALUES ('a-h39a-p', 'c-h39-1', '{alex_id}', 'shared', 'e-h39a-p', 'H39A Card', '5151', 'Chase', 'credit', 'USD', -1000, 0, 0, 0, 'H39A Card', '2025-02-01T00:00:00Z', '2025-02-01T00:00:00Z'),
                        ('a-h39a-d', 'c-h39-2', '{alex_id}', 'shared', 'e-h39a-d', 'H39A Card', '5151', 'Chase', 'credit', 'USD', -1000, 0, 0, 0, 'H39A Card', '2025-02-02T00:00:00Z', '2025-02-02T00:00:00Z');
                 INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, is_pending, is_hidden, is_reviewed, created_at, updated_at)
                 VALUES ('t-h39a-p1', 'a-h39a-p', '123', 'fp-39a-p1', '2025-02-11', -500, 'USD', 'COFFEE', 'Coffee', 0, 0, 0, '2025-02-11T00:00:00Z', '2025-02-11T00:00:00Z'),
                        ('t-h39a-p2', 'a-h39a-p', '456', 'fp-39a-p2', '2025-02-11', -500, 'USD', 'COFFEE', 'Coffee', 0, 0, 0, '2025-02-11T00:00:00Z', '2025-02-11T00:00:00Z'),
                        ('t-h39a-d1', 'a-h39a-d', '123', 'fp-39a-d1', '2025-02-11', -500, 'USD', 'COFFEE', 'Coffee', 0, 0, 0, '2025-02-11T00:00:00Z', '2025-02-11T00:00:00Z');
                 -- Orientation 2: Primary has [id=123], Duplicate has [id=123, id=456]
                 INSERT INTO accounts (id, connection_id, owner_user_id, visibility, external_id, name, mask, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, provider_name, created_at, updated_at)
                 VALUES ('a-h39b-p', 'c-h39-3', '{alex_id}', 'shared', 'e-h39b-p', 'H39B Card', '5252', 'Citi', 'credit', 'USD', -1000, 0, 0, 0, 'H39B Card', '2025-02-01T00:00:00Z', '2025-02-01T00:00:00Z'),
                        ('a-h39b-d', 'c-h39-4', '{alex_id}', 'shared', 'e-h39b-d', 'H39B Card', '5252', 'Citi', 'credit', 'USD', -1000, 0, 0, 0, 'H39B Card', '2025-02-02T00:00:00Z', '2025-02-02T00:00:00Z');
                 INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, is_pending, is_hidden, is_reviewed, created_at, updated_at)
                 VALUES ('t-h39b-p1', 'a-h39b-p', '123', 'fp-39b-p1', '2025-02-11', -500, 'USD', 'COFFEE', 'Coffee', 0, 0, 0, '2025-02-11T00:00:00Z', '2025-02-11T00:00:00Z'),
                        ('t-h39b-d1', 'a-h39b-d', '123', 'fp-39b-d1', '2025-02-11', -500, 'USD', 'COFFEE', 'Coffee', 0, 0, 0, '2025-02-11T00:00:00Z', '2025-02-11T00:00:00Z'),
                        ('t-h39b-d2', 'a-h39b-d', '456', 'fp-39b-d2', '2025-02-11', -500, 'USD', 'COFFEE', 'Coffee', 0, 0, 0, '2025-02-11T00:00:00Z', '2025-02-11T00:00:00Z');"
            ))
            .unwrap();
    }
    let (_, _, h39_dupes) = send_json(&app, Method::GET, "/api/v1/accounts/duplicates", Some(&cookie_admin), None).await;
    for (p_id, d_id) in [("a-h39a-p", "a-h39a-d"), ("a-h39b-p", "a-h39b-d")] {
        let sug = h39_dupes
            .as_array()
            .unwrap()
            .iter()
            .find(|d| d["primary_account_id"] == p_id && d["duplicate_account_id"] == d_id)
            .expect("H39 duplicate suggestion should exist");
        assert!(
            sug["blockers"].to_string().contains("Ambiguous"),
            "H39: mixed exact+fuzzy repeated purchases must block symmetrically for ({p_id}, {d_id}): {sug}"
        );
    }

    // --- H40: Split children ($10 + $20 from one $30 purchase) cannot falsely establish 2-tx auto-dedup ---
    feeds.lock().unwrap().insert(
        "h40_a".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h40-a",
                "name": "Primary Checking",
                "currency": "USD",
                "balance": "500.00",
                "balance-date": 1739577600,
                "org": { "name": "Wells Fargo", "domain": "wellsfargo.com" },
                "transactions": [{
                    "id": "tx-h40-parent",
                    "posted": 1739145600,
                    "amount": "-30.00",
                    "description": "SUPERMARKET"
                }]
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "h40_b".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h40-b",
                "name": "Secondary Checking",
                "currency": "USD",
                "balance": "1200.00",
                "balance-date": 1739577600,
                "org": { "name": "Wells Fargo", "domain": "wellsfargo.com" },
                "transactions": [
                    {
                        "id": "tx-h40-b1",
                        "posted": 1739145600,
                        "amount": "-10.00",
                        "description": "SUPERMARKET"
                    },
                    {
                        "id": "tx-h40-b2",
                        "posted": 1739145600,
                        "amount": "-20.00",
                        "description": "SUPERMARKET"
                    }
                ]
            }]
        }),
    );
    let (_, _, h40_c1) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H40 Feed A",
            "credentials": { "access_url": format!("{base_url}/feed/h40_a") }
        })),
    )
    .await;
    let h40_conn1 = h40_c1["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h40_conn1}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    // Split the -$30 Supermarket transaction into -$10 and -$20 children
    let parent_tx_id: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row(
            "SELECT t.id FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE a.connection_id = ?1",
            [&h40_conn1],
            |r| r.get(0),
        )
        .unwrap();
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/transactions/{parent_tx_id}/split"),
        Some(&cookie_admin),
        Some(json!({
            "splits": [
                { "amount_cents": -1000, "merchant_name": "Supermarket", "tag_ids": [] },
                { "amount_cents": -2000, "merchant_name": "Supermarket", "tag_ids": [] }
            ]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    // Sync distinct unmasked account B with two genuine -$10 and -$20 purchases -> MUST NOT auto-link!
    let (_, _, h40_c2) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H40 Feed B",
            "credentials": { "access_url": format!("{base_url}/feed/h40_b") }
        })),
    )
    .await;
    let h40_conn2 = h40_c2["id"].as_str().unwrap().to_string();
    let (st, _, h40_s2) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h40_conn2}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        h40_s2["deduplicated_accounts"], 0,
        "H40: split children must NOT establish automatic account overlap: {h40_s2}"
    );

    // --- M30: Pre-existing v8 database without `vault_state` upgrades idempotently and supports reset-vault ---
    let tmp = tempfile::tempdir().unwrap();
    let db_path = tmp.path().join("hearth_m30.db");
    let mk = MasterKey::from_bytes([0x66; 32]);
    {
        let db = Database::open_file(&db_path, &mk).unwrap();
        // Simulate an earlier PR build that reached schema_migrations version 8 before vault_state existed
        db.conn().execute("DROP TABLE vault_state", []).unwrap();
    }
    {
        let db2 = Database::open_file(&db_path, &mk).unwrap();
        let st2 = AppState::new(db2, &mk, HearthConfig::default(), PathBuf::from("./dist")).unwrap();
        let app2 = build_router(st2);
        let (st, hdrs, _) = send_json(
            &app2,
            Method::POST,
            "/api/v1/auth/setup",
            None,
            Some(json!({
                "email": "m30@household.test",
                "display_name": "M30 Admin",
                "password": "CorrectHorseBattery1!"
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let ck = extract_cookie(&hdrs);
        let (st, res) = reset_vault_live(&app2, &ck, false).await;
        assert_eq!(st, StatusCode::OK, "M30: upgraded v8 DB must reset cleanly: {res}");
    }

    server_handle.abort();
}

/// Regression suite covering Astra Round-8 findings (H41–H44, M36):
/// - H41: Primary-feed external ID replacement (and extra matching ID on the SAME connection)
///        preserves Private visibility so transactions never leak to household members.
/// - H42: Three-feed privacy detachment followed by saved-link promotion clears stale external
///        IDs so colliding IDs on the promoted feed never overwrite distinct historical purchases.
/// - H43: Duplicate incoming provider transaction IDs (added + modified) canonicalize to one
///        transaction and cannot falsely establish 2-transaction automatic account overlap.
/// - H44: Uniquely matched historical rows rebind to the promoted feed's external ID so later
///        modifications update in place (no duplicate) and pending removals delete cleanly.
/// - M36: Manual duplicate suggestions compare transaction currency and never treat numeric
///        matches across different currencies as transaction overlap.
#[tokio::test]
async fn test_astra_round8_h41_to_h44_and_m36() {
    use hearth_connectors::reconcile::{apply_reconciliation_to_db, ReconcileConfig};
    use hearth_connectors::ConnectorTransaction;

    let (state, app, cookie_admin, cookie_sam) = setup_household_with_two_users().await;
    let feeds: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let (base_url, server_handle) = start_fake_simplefin(Arc::clone(&feeds)).await;

    let alex_id: String = {
        let db = state.lock_db().unwrap();
        db.conn()
            .query_row("SELECT id FROM users WHERE email = 'alex@household.test'", [], |r| r.get(0))
            .unwrap()
    };

    // --- H41: Primary-feed external ID replacement + extra ID on SAME connection stays Private ---
    feeds.lock().unwrap().insert(
        "h41_primary".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h41-orig",
                "name": "Sam Private Checking 8899",
                "currency": "USD",
                "balance": "1500.00",
                "balance-date": 1739577600,
                "org": { "name": "Chase", "domain": "chase.com" },
                "transactions": []
            }]
        }),
    );
    let (_, _, h41_c) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_sam),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "Sam H41 Primary",
            "credentials": { "access_url": format!("{base_url}/feed/h41_primary") }
        })),
    )
    .await;
    let h41_conn = h41_c["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h41_conn}/sync"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, sam_h41) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_sam), None).await;
    let h41_acct = sam_h41
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["connection_id"] == h41_conn)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h41_acct}"),
        Some(&cookie_sam),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Same connection now reports a replacement external ID AND an additional matching ID.
    feeds.lock().unwrap().insert(
        "h41_primary".to_string(),
        json!({
            "errors": [],
            "accounts": [
                {
                    "id": "sf-h41-replaced",
                    "name": "Sam Private Checking 8899",
                    "currency": "USD",
                    "balance": "1500.00",
                    "balance-date": 1739577600,
                    "org": { "name": "Chase", "domain": "chase.com" },
                    "transactions": [{
                        "id": "tx-h41-secret-1",
                        "posted": 1739491200,
                        "amount": "-45.00",
                        "description": "PRIVATE CLINIC RECONNECT"
                    }]
                },
                {
                    "id": "sf-h41-extra",
                    "name": "Sam Private Checking 8899",
                    "currency": "USD",
                    "balance": "1500.00",
                    "balance-date": 1739577600,
                    "org": { "name": "Chase", "domain": "chase.com" },
                    "transactions": [{
                        "id": "tx-h41-secret-2",
                        "posted": 1739491200,
                        "amount": "-55.00",
                        "description": "PRIVATE PHARMACY EXTRA"
                    }]
                }
            ]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h41_conn}/sync"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, admin_h41_accts) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_admin), None).await;
    assert!(
        !admin_h41_accts.as_array().unwrap().iter().any(|a| a["connection_id"] == h41_conn),
        "H41: replacement/extra external ID on primary feed must stay Private: {admin_h41_accts}"
    );
    let (_, _, admin_h41_txs) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_admin), None).await;
    assert!(!admin_h41_txs.to_string().contains("PRIVATE CLINIC RECONNECT"));
    assert!(!admin_h41_txs.to_string().contains("PRIVATE PHARMACY EXTRA"));

    // --- H42: Three-feed privacy detachment followed by saved-link promotion preserves history ---
    feeds.lock().unwrap().insert(
        "h42_alex_1".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h42-a1",
                "name": "H42 Joint 2233",
                "currency": "USD",
                "balance": "1000.00",
                "balance-date": 1739577600,
                "org": { "name": "Ally Bank", "domain": "ally.com" },
                "transactions": []
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "h42_sam".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h42-sam",
                "name": "H42 Joint 2233",
                "currency": "USD",
                "balance": "1000.00",
                "balance-date": 1739577600,
                "org": { "name": "Ally Bank", "domain": "ally.com" },
                "transactions": [{
                    "id": "123",
                    "posted": 1739145600,
                    "amount": "-10.00",
                    "description": "H42 BAKERY"
                }]
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "h42_alex_2".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h42-a2",
                "name": "H42 Joint 2233",
                "currency": "USD",
                "balance": "1000.00",
                "balance-date": 1739577600,
                "org": { "name": "Ally Bank", "domain": "ally.com" },
                "transactions": [{
                    "id": "123",
                    "posted": 1739491200,
                    "amount": "-99.00",
                    "description": "H42 HARDWARE"
                }]
            }]
        }),
    );
    // 1. Alex creates account via Feed 1, Sam links Feed 2, Alex links Feed 3.
    let (_, _, c_h42_a1) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H42 Alex 1",
            "credentials": { "access_url": format!("{base_url}/feed/h42_alex_1") }
        })),
    )
    .await;
    let h42_a1 = c_h42_a1["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h42_a1}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, alex_h42) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_admin), None).await;
    let h42_acct = alex_h42
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["connection_id"] == h42_a1)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();

    let (_, _, c_h42_sam) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_sam),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H42 Sam",
            "credentials": { "access_url": format!("{base_url}/feed/h42_sam") }
        })),
    )
    .await;
    let h42_sam = c_h42_sam["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h42_sam}/sync"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);

    let (_, _, c_h42_a2) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H42 Alex 2",
            "credentials": { "access_url": format!("{base_url}/feed/h42_alex_2") }
        })),
    )
    .await;
    let h42_a2 = c_h42_a2["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h42_a2}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);

    // 2. Alex disconnects Feed 1 -> promotes Sam's feed (oldest healthy link), then Sam syncs -$10 Bakery with id='123'.
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/connections/{h42_a1}"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h42_sam}/sync"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);

    // 3. Alex marks the account private -> detaches Sam's foreign primary feed while Alex's saved link (h42_a2) survives.
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h42_acct}"),
        Some(&cookie_admin),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // 4. Alex syncs h42_a2 -> saved-link promotes itself and imports -$99 Hardware with colliding id='123'.
    //    Original -$10 Bakery purchase MUST NOT be overwritten!
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h42_a2}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h42_txs: Vec<(i64, String)> = {
        let db = state.lock_db().unwrap();
        let mut stmt = db
            .conn()
            .prepare("SELECT amount_cents, raw_name FROM transactions WHERE account_id = ?1 ORDER BY amount_cents ASC")
            .unwrap();
        stmt.query_map([&h42_acct], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    };
    assert_eq!(
        h42_txs,
        vec![
            (-9900, "H42 HARDWARE".to_string()),
            (-1000, "H42 BAKERY".to_string()),
        ],
        "H42: saved-link promotion after privacy detachment must preserve original -$10 Bakery purchase: {h42_txs:?}"
    );

    // --- H43: Duplicate incoming transaction IDs cannot falsely satisfy 2-tx automatic overlap ---
    feeds.lock().unwrap().insert(
        "h43_a".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h43-a",
                "name": "H43 Account A",
                "currency": "USD",
                "balance": "100.00",
                "balance-date": 1739577600,
                "org": { "name": "Citi", "domain": "citi.com" },
                "transactions": [
                    { "id": "tx-a1", "posted": 1739145600, "amount": "-5.00", "description": "BLUE BOTTLE" },
                    { "id": "tx-a2", "posted": 1739145600, "amount": "-5.00", "description": "BLUE BOTTLE" }
                ]
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "h43_b".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h43-b",
                "name": "H43 Account B",
                "currency": "USD",
                "balance": "900.00",
                "balance-date": 1739577600,
                "org": { "name": "Citi", "domain": "citi.com" },
                "transactions": [
                    { "id": "same-tx-id", "posted": 1739145600, "amount": "-5.00", "description": "BLUE BOTTLE" },
                    { "id": "same-tx-id", "posted": 1739145600, "amount": "-5.00", "description": "BLUE BOTTLE" }
                ]
            }]
        }),
    );
    let (_, _, c_h43_a) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H43 Feed A",
            "credentials": { "access_url": format!("{base_url}/feed/h43_a") }
        })),
    )
    .await;
    let h43_a = c_h43_a["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h43_a}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);

    let (_, _, c_h43_b) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H43 Feed B",
            "credentials": { "access_url": format!("{base_url}/feed/h43_b") }
        })),
    )
    .await;
    let h43_b = c_h43_b["id"].as_str().unwrap().to_string();
    let (st, _, h43_sb) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h43_b}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        h43_sb["deduplicated_accounts"], 0,
        "H43: repeated incoming provider transaction ID must count once, not satisfy 2-tx overlap: {h43_sb}"
    );

    // --- H44: Uniquely matched historical rows rebind to promoted provider's external_id ---
    // Subsequent modification updates IN PLACE (no duplicate), and pending removal deletes cleanly.
    {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, created_at, updated_at)
             VALUES ('a-h44', ?1, 'shared', 'H44 Checking', 'Chase', 'checking', 'USD', 100000, 0, 0, 0, '2025-02-01T00:00:00Z', '2025-02-01T00:00:00Z')",
            [&alex_id],
        )
        .unwrap();
        // Seed two historical rows whose previous-provider external_id was cleared to NULL on handoff:
        // 1 posted -$10 Cafe and 1 pending -$25 Hotel Hold.
        conn.execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, is_pending, is_hidden, is_reviewed, created_at, updated_at)
             VALUES ('t-h44-posted', 'a-h44', NULL, 'fp-h44-p', '2025-02-10', -1000, 'USD', 'CORNER CAFE', 'Corner Cafe', 0, 0, 0, '2025-02-10T00:00:00Z', '2025-02-10T00:00:00Z'),
                    ('t-h44-pending', 'a-h44', NULL, 'fp-h44-pend', '2025-02-12', -2500, 'USD', 'HOTEL HOLD', 'Hotel Hold', 1, 0, 0, '2025-02-12T00:00:00Z', '2025-02-12T00:00:00Z')",
            [],
        )
        .unwrap();

        // Sync 1 (promoted feed B backfill): uniquely matches both rows and rebinds B123 & B999!
        let backfill = vec![
            ConnectorTransaction {
                external_id: Some("B123".to_string()),
                account_external_id: "ext-b".to_string(),
                posted_date: "2025-02-10".to_string(),
                authorized_date: None,
                amount_cents: -1000,
                currency: "USD".to_string(),
                raw_name: "CORNER CAFE".to_string(),
                merchant_name: "Corner Cafe".to_string(),
                is_pending: false,
                category_hint: None,
                notes: None,
                tags: Vec::new(),
            },
            ConnectorTransaction {
                external_id: Some("B999".to_string()),
                account_external_id: "ext-b".to_string(),
                posted_date: "2025-02-12".to_string(),
                authorized_date: None,
                amount_cents: -2500,
                currency: "USD".to_string(),
                raw_name: "HOTEL HOLD".to_string(),
                merchant_name: "Hotel Hold".to_string(),
                is_pending: true,
                category_hint: None,
                notes: None,
                tags: Vec::new(),
            },
        ];
        let s1 = apply_reconciliation_to_db(conn, "a-h44", &backfill, &[], &ReconcileConfig::default()).unwrap();
        assert_eq!(s1.inserted, 0);
        assert_eq!(s1.skipped_duplicates, 2);

        // Sync 2: Feed B modifies B123 to -$12 and removes pending B999!
        let followup = vec![ConnectorTransaction {
            external_id: Some("B123".to_string()),
            account_external_id: "ext-b".to_string(),
            posted_date: "2025-02-10".to_string(),
            authorized_date: None,
            amount_cents: -1200,
            currency: "USD".to_string(),
            raw_name: "CORNER CAFE".to_string(),
            merchant_name: "Corner Cafe".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: Vec::new(),
        }];
        let removed = vec!["B999".to_string()];
        let s2 = apply_reconciliation_to_db(conn, "a-h44", &followup, &removed, &ReconcileConfig::default()).unwrap();
        assert_eq!(s2.inserted, 0, "H44: modified B123 must update in place, not insert a duplicate");
        assert_eq!(s2.updated_in_place, 1);
        assert_eq!(s2.removed, 1, "H44: removed pending B999 must be deleted cleanly");

        let rows: Vec<(String, i64, Option<String>)> = conn
            .prepare("SELECT id, amount_cents, external_id FROM transactions WHERE account_id = 'a-h44'")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            rows,
            vec![("t-h44-posted".to_string(), -1200, Some("B123".to_string()))],
            "H44: expected exactly 1 updated row and 0 remaining pending rows: {rows:?}"
        );
    }

    // --- M36: Manual duplicate suggestions compare transaction currency ---
    {
        let db = state.lock_db().unwrap();
        db.conn()
            .execute_batch(&format!(
                "INSERT INTO connections (id, owner_user_id, connector_kind, display_name, status, config_json, created_at, updated_at)
                 VALUES ('c-m36-1', '{alex_id}', 'simplefin', 'M36-1', 'healthy', '{{}}', '2025-02-01T00:00:00Z', '2025-02-01T00:00:00Z'),
                        ('c-m36-2', '{alex_id}', 'simplefin', 'M36-2', 'healthy', '{{}}', '2025-02-02T00:00:00Z', '2025-02-02T00:00:00Z');
                 INSERT INTO accounts (id, connection_id, owner_user_id, visibility, external_id, name, mask, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, provider_name, created_at, updated_at)
                 VALUES ('a-m36-1', 'c-m36-1', '{alex_id}', 'shared', 'e-m36-1', 'Travel Wallet A', NULL, 'Wise', 'checking', 'USD', 10000, 0, 0, 0, 'Travel Wallet A', '2025-02-01T00:00:00Z', '2025-02-01T00:00:00Z'),
                        ('a-m36-2', 'c-m36-2', '{alex_id}', 'shared', 'e-m36-2', 'Travel Wallet B', NULL, 'Wise', 'checking', 'USD', 90000, 0, 0, 0, 'Travel Wallet B', '2025-02-02T00:00:00Z', '2025-02-02T00:00:00Z');
                 INSERT INTO transactions (id, account_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, is_pending, is_hidden, is_reviewed, created_at, updated_at)
                 VALUES ('t-m36-a1', 'a-m36-1', 'fp-m36-a1', '2025-02-10', -1500, 'USD', 'TRAIN TICKET', 'Train Ticket', 0, 0, 0, '2025-02-10T00:00:00Z', '2025-02-10T00:00:00Z'),
                        ('t-m36-a2', 'a-m36-1', 'fp-m36-a2', '2025-02-11', -2000, 'USD', 'CAFE PARIS', 'Cafe Paris', 0, 0, 0, '2025-02-11T00:00:00Z', '2025-02-11T00:00:00Z'),
                        ('t-m36-b1', 'a-m36-2', 'fp-m36-b1', '2025-02-10', -1500, 'EUR', 'TRAIN TICKET', 'Train Ticket', 0, 0, 0, '2025-02-10T00:00:00Z', '2025-02-10T00:00:00Z'),
                        ('t-m36-b2', 'a-m36-2', 'fp-m36-b2', '2025-02-11', -2000, 'EUR', 'CAFE PARIS', 'Cafe Paris', 0, 0, 0, '2025-02-11T00:00:00Z', '2025-02-11T00:00:00Z');"
            ))
            .unwrap();
    }
    let (_, _, m36_dupes) = send_json(&app, Method::GET, "/api/v1/accounts/duplicates", Some(&cookie_admin), None).await;
    assert!(
        !m36_dupes
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["primary_account_id"] == "a-m36-1" && d["duplicate_account_id"] == "a-m36-2"),
        "M36: USD vs EUR transactions must not satisfy manual duplicate suggestion overlap: {m36_dupes}"
    );

    server_handle.abort();
}

/// Regression suite covering Astra Round-9 findings (H45–H49):
/// - H45: Deleting a private account and syncing a replacement external ID (and simultaneous
///        original + extra ID) preserves Private visibility via detached retained_private markers.
/// - H46: SimpleFIN balance-sign change flipping inferred account_type (checking -> credit) on a
///        replacement external ID still preserves Private visibility.
/// - H47: Undo after feed promotion clears stale external_id so colliding provider IDs never
///        overwrite restored purchases, and Undo rechecks account visibility (403 if now private).
/// - H48: Same-state historical matches reserve before fuzzy pending promotion in BOTH input
///        orders so posted + pending rows at the same merchant never duplicate into 3 rows.
/// - H49: Reset Vault requires `expected_vault_instance_id` and `expected_vault_generation` from
///        `vault-summary`, rejecting missing preconditions (400) and mismatched vault/generation (409).
#[tokio::test]
async fn test_astra_round9_h45_to_h49() {
    use hearth_connectors::reconcile::{apply_reconciliation_to_db, ReconcileConfig};
    use hearth_connectors::ConnectorTransaction;

    let (state, app, cookie_admin, cookie_sam) = setup_household_with_two_users().await;
    let feeds: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let (base_url, server_handle) = start_fake_simplefin(Arc::clone(&feeds)).await;

    let alex_id: String = {
        let db = state.lock_db().unwrap();
        db.conn()
            .query_row("SELECT id FROM users WHERE email = 'alex@household.test'", [], |r| r.get(0))
            .unwrap()
    };

    // --- H45: Deleted private account reappearing under replacement + extra external IDs stays Private ---
    feeds.lock().unwrap().insert(
        "h45_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h45-old",
                "name": "Chase Checking 8899",
                "currency": "USD",
                "balance": "1000.00",
                "balance-date": 1739577600,
                "org": { "name": "Chase", "domain": "chase.com" },
                "transactions": []
            }]
        }),
    );
    let (_, _, c_h45) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_sam),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "Sam H45",
            "credentials": { "access_url": format!("{base_url}/feed/h45_feed") }
        })),
    )
    .await;
    let h45_conn = c_h45["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h45_conn}/sync"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, sam_h45) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_sam), None).await;
    let h45_acct = sam_h45
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["connection_id"] == h45_conn)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h45_acct}"),
        Some(&cookie_sam),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    // Delete private account, then sync replacement + original simultaneously!
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/accounts/{h45_acct}"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    feeds.lock().unwrap().insert(
        "h45_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [
                {
                    "id": "sf-h45-replacement",
                    "name": "Chase Checking 8899",
                    "currency": "USD",
                    "balance": "1000.00",
                    "balance-date": 1739577600,
                    "org": { "name": "Chase", "domain": "chase.com" },
                    "transactions": [{
                        "id": "tx-h45-rep",
                        "posted": 1739491200,
                        "amount": "-77.00",
                        "description": "H45 PRIVATE REPLACEMENT"
                    }]
                },
                {
                    "id": "sf-h45-old",
                    "name": "Chase Checking 8899",
                    "currency": "USD",
                    "balance": "1000.00",
                    "balance-date": 1739577600,
                    "org": { "name": "Chase", "domain": "chase.com" },
                    "transactions": []
                }
            ]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h45_conn}/sync"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, admin_h45_accts) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_admin), None).await;
    assert!(
        !admin_h45_accts.as_array().unwrap().iter().any(|a| a["connection_id"] == h45_conn),
        "H45: deleted private account reappearing under replacement ID must stay Private: {admin_h45_accts}"
    );
    let (_, _, admin_h45_txs) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_admin), None).await;
    assert!(!admin_h45_txs.to_string().contains("H45 PRIVATE REPLACEMENT"));

    // --- H46: SimpleFIN balance sign flipping inferred account_type (checking -> credit) stays Private ---
    feeds.lock().unwrap().insert(
        "h46_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h46-pos",
                "name": "Everyday 7171",
                "currency": "USD",
                "balance": "250.00",
                "balance-date": 1739577600,
                "org": { "name": "Ally Bank", "domain": "ally.com" },
                "transactions": []
            }]
        }),
    );
    let (_, _, c_h46) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_sam),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "Sam H46",
            "credentials": { "access_url": format!("{base_url}/feed/h46_feed") }
        })),
    )
    .await;
    let h46_conn = c_h46["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h46_conn}/sync"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, sam_h46) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_sam), None).await;
    let h46_acct = sam_h46
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["connection_id"] == h46_conn)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h46_acct}"),
        Some(&cookie_sam),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    // Replacement ID arrives with negative balance (SimpleFIN infers `credit` instead of `checking`).
    feeds.lock().unwrap().insert(
        "h46_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h46-neg",
                "name": "Everyday 7171",
                "currency": "USD",
                "balance": "-120.00",
                "balance-date": 1739577600,
                "org": { "name": "Ally Bank", "domain": "ally.com" },
                "transactions": [{
                    "id": "tx-h46-neg",
                    "posted": 1739491200,
                    "amount": "-88.00",
                    "description": "H46 NEGATIVE SIGN SECRET"
                }]
            }]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h46_conn}/sync"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, admin_h46_accts) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_admin), None).await;
    assert!(
        !admin_h46_accts.as_array().unwrap().iter().any(|a| a["connection_id"] == h46_conn),
        "H46: balance-sign inferred type change on replacement ID must stay Private: {admin_h46_accts}"
    );
    let (_, _, admin_h46_txs) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_admin), None).await;
    assert!(!admin_h46_txs.to_string().contains("H46 NEGATIVE SIGN SECRET"));

    // --- H47: Undo after feed promotion clears stale external_id & rechecks visibility ---
    feeds.lock().unwrap().insert(
        "h47_a".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h47-a",
                "name": "H47 Joint 3131",
                "currency": "USD",
                "balance": "500.00",
                "balance-date": 1739577600,
                "org": { "name": "Chase", "domain": "chase.com" },
                "transactions": [{
                    "id": "123",
                    "posted": 1739145600,
                    "amount": "-10.00",
                    "description": "H47 BAKERY"
                }]
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "h47_b".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h47-b",
                "name": "H47 Joint 3131",
                "currency": "USD",
                "balance": "500.00",
                "balance-date": 1739577600,
                "org": { "name": "Chase", "domain": "chase.com" },
                "transactions": [{
                    "id": "123",
                    "posted": 1739491200,
                    "amount": "-99.00",
                    "description": "H47 HARDWARE"
                }]
            }]
        }),
    );
    let (_, _, h47_ca) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H47 A",
            "credentials": { "access_url": format!("{base_url}/feed/h47_a") }
        })),
    )
    .await;
    let h47_conn_a = h47_ca["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h47_conn_a}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, h47_cb) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_sam),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H47 B",
            "credentials": { "access_url": format!("{base_url}/feed/h47_b") }
        })),
    )
    .await;
    let h47_conn_b = h47_cb["id"].as_str().unwrap().to_string();
    let (st, _, h47_sb) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h47_conn_b}/sync"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(h47_sb["deduplicated_accounts"], 1);

    // Delete Bakery (creating an undo snapshot), then disconnect A (promoting B), then Undo!
    let (h47_acct_id, h47_tx_id): (String, String) = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row(
            "SELECT t.account_id, t.id FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE a.connection_id = ?1",
            [&h47_conn_a],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/transactions/{h47_tx_id}"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/connections/{h47_conn_a}"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(&app, Method::POST, "/api/v1/undo", Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    // Sync promoted Feed B with colliding external_id '123' (-$99 Hardware) -> Bakery MUST NOT be overwritten!
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h47_conn_b}/sync"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    let h47_rows: Vec<(i64, String)> = {
        let db = state.lock_db().unwrap();
        let mut stmt = db
            .conn()
            .prepare("SELECT amount_cents, raw_name FROM transactions WHERE account_id = ?1 ORDER BY amount_cents ASC")
            .unwrap();
        stmt.query_map([&h47_acct_id], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    };
    assert_eq!(
        h47_rows,
        vec![
            (-9900, "H47 HARDWARE".to_string()),
            (-1000, "H47 BAKERY".to_string()),
        ],
        "H47: Undo after promotion must clear stale external_id so Hardware never overwrites Bakery: {h47_rows:?}"
    );

    // H47b: Sam deletes a transaction on Alex's shared account -> Alex makes account private -> Sam's Undo is 403!
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/transactions/{h47_tx_id}"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h47_acct_id}"),
        Some(&cookie_admin),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(&app, Method::POST, "/api/v1/undo", Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::FORBIDDEN, "H47: Undo must recheck visibility and reject private account restore");

    // --- H48: Same-state historical matches reserve before fuzzy pending promotion in BOTH orders ---
    for (suffix, reverse_order) in [("fwd", false), ("rev", true)] {
        let acct = format!("a-h48-{suffix}");
        let posted_id = format!("t-h48-posted-{suffix}");
        let pending_id = format!("t-h48-pending-{suffix}");
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, created_at, updated_at)
             VALUES (?1, ?2, 'shared', 'H48 Card', 'Chase', 'credit', 'USD', -2000, 0, 0, 0, '2025-12-01T00:00:00Z', '2025-12-01T00:00:00Z')",
            rusqlite::params![&acct, &alex_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, is_pending, is_hidden, is_reviewed, created_at, updated_at)
             VALUES (?1, ?2, NULL, ?3, '2025-12-10', -1000, 'USD', 'CAFE', 'Cafe', 'dec10-note', 0, 0, 0, '2025-12-10T00:00:00Z', '2025-12-10T00:00:00Z'),
                    (?4, ?2, NULL, ?5, '2025-12-11', -1000, 'USD', 'CAFE', 'Cafe', 'dec11-note', 1, 0, 0, '2025-12-11T00:00:00Z', '2025-12-11T00:00:00Z')",
            rusqlite::params![&posted_id, &acct, format!("fp-p-{suffix}"), &pending_id, format!("fp-pend-{suffix}")],
        )
        .unwrap();
        let mut batch = vec![
            ConnectorTransaction {
                external_id: Some(format!("B10-{suffix}")),
                account_external_id: "ext".to_string(),
                posted_date: "2025-12-10".to_string(),
                authorized_date: None,
                amount_cents: -1000,
                currency: "USD".to_string(),
                raw_name: "CAFE".to_string(),
                merchant_name: "Cafe".to_string(),
                is_pending: false,
                category_hint: None,
                notes: None,
                tags: Vec::new(),
            },
            ConnectorTransaction {
                external_id: Some(format!("B11-{suffix}")),
                account_external_id: "ext".to_string(),
                posted_date: "2025-12-11".to_string(),
                authorized_date: None,
                amount_cents: -1000,
                currency: "USD".to_string(),
                raw_name: "CAFE".to_string(),
                merchant_name: "Cafe".to_string(),
                is_pending: true,
                category_hint: None,
                notes: None,
                tags: Vec::new(),
            },
        ];
        if reverse_order {
            batch.reverse();
        }
        let sum = apply_reconciliation_to_db(conn, &acct, &batch, &[], &ReconcileConfig::default()).unwrap();
        assert_eq!(sum.inserted, 0, "H48 ({suffix}): must NOT duplicate into a 3rd row: {sum:?}");
        assert_eq!(sum.promoted_pending, 0, "H48 ({suffix}): must NOT hijack Dec 11 pending row for Dec 10 posted: {sum:?}");
        // Verify annotations and rebound external_ids stay on the right rows + pending removal works!
        let sum_rem = apply_reconciliation_to_db(
            conn,
            &acct,
            &[],
            &[format!("B11-{suffix}")],
            &ReconcileConfig::default(),
        )
        .unwrap();
        assert_eq!(sum_rem.removed, 1, "H48 ({suffix}): pending B11 must remove cleanly");
        let remaining: Vec<(String, String, Option<String>)> = conn
            .prepare("SELECT id, notes, external_id FROM transactions WHERE account_id = ?1")
            .unwrap()
            .query_map([&acct], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            remaining,
            vec![(posted_id, "dec10-note".to_string(), Some(format!("B10-{suffix}")))],
            "H48 ({suffix}): posted Dec 10 row must keep its note and rebound ID: {remaining:?}"
        );
    }

    // --- H49: Reset Vault requires valid vault_instance_id & vault_generation precondition ---
    let (_, _, sum_a) = send_json(&app, Method::GET, "/api/v1/privacy/vault-summary", Some(&cookie_admin), None).await;
    let inst_a = sum_a["vault_instance_id"].as_str().unwrap().to_string();
    let gen_a = sum_a["vault_generation"].as_u64().unwrap();

    // Missing precondition -> 400 Bad Request
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/privacy/reset-vault",
        Some(&cookie_admin),
        Some(json!({ "confirm_phrase": "RESET VAULT", "acknowledge_permanent": true })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "H49: missing reset precondition must return 400");

    // Different newly paired vault instance (Vault B) rejects Vault A's precondition with 409!
    let (state_b, app_b, cookie_b_admin, _) = setup_household_with_two_users().await;
    {
        let db_b = state_b.lock_db().unwrap();
        let u_b: String = db_b
            .conn()
            .query_row("SELECT id FROM users WHERE email = 'alex@household.test'", [], |r| r.get(0))
            .unwrap();
        db_b.conn()
            .execute(
                "INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, created_at, updated_at)
                 VALUES ('a-vault-b', ?1, 'shared', 'Vault B Checking', 'Chase', 'checking', 'USD', 50000, 1, 0, 0, '2025-12-01T00:00:00Z', '2025-12-01T00:00:00Z')",
                [&u_b],
            )
            .unwrap();
    }
    let (st, _, _) = send_json(
        &app_b,
        Method::POST,
        "/api/v1/privacy/reset-vault",
        Some(&cookie_b_admin),
        Some(json!({
            "confirm_phrase": "RESET VAULT",
            "acknowledge_permanent": true,
            "expected_vault_instance_id": inst_a,
            "expected_vault_generation": gen_a
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "H49: Vault B must reject Vault A's reset precondition with 409");
    let b_accts: i64 = state_b
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT COUNT(*) FROM accounts", [], |r| r.get(0))
        .unwrap();
    assert_eq!(b_accts, 1, "H49: Vault B's data must remain untouched");

    // Stale generation on the same vault after a reset also returns 409!
    let (st, _) = reset_vault_live(&app, &cookie_admin, false).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/privacy/reset-vault",
        Some(&cookie_admin),
        Some(json!({
            "confirm_phrase": "RESET VAULT",
            "acknowledge_permanent": true,
            "expected_vault_instance_id": inst_a,
            "expected_vault_generation": gen_a
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "H49: replaying pre-reset generation must return 409");

    server_handle.abort();
}

/// Regression suite covering Astra Round-10 findings (H50–H54, M40):
/// - H50: Retained private marker vetoes shared auto-linking AND shared reattachment (both active
///        and disconnected shared candidates), materializing the replacement ID as Private.
/// - H51: Maskless materialized private account whose SimpleFIN inferred type flips on balance-sign
///        change preserves Private visibility on a replacement external ID even with 0 tx overlaps.
/// - H52: Incremental Plaid settlement (`added: B, removed: P`) promotes pending `P` to `B` without
///        Pass 1 stealing an already-bound posted `A` on the same day/amount.
/// - M40: Two distinct unbound historical transactions on the same day with identical amount/currency
///        at different merchants BOTH cleanly rebind their provider IDs on backfill.
/// - H53: Deleting a synced transaction, re-syncing the SAME feed (reimporting it with its original
///        external_id), then calling Undo reconciles edits onto the existing row without duplicating it.
/// - H54: Managed Plaid credentials captured from Vault A (gen 0) are rejected with 409 by a
///        replacement Vault B also at gen 0 via `expected_vault_instance_id`.
#[tokio::test]
async fn test_astra_round10_h50_to_h54_and_m40() {
    use hearth_connectors::reconcile::{apply_reconciliation_to_db, ReconcileConfig};
    use hearth_connectors::ConnectorTransaction;

    let (state, app, cookie_admin, cookie_sam) = setup_household_with_two_users().await;
    let feeds: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let (base_url, server_handle) = start_fake_simplefin(Arc::clone(&feeds)).await;

    let alex_id: String = {
        let db = state.lock_db().unwrap();
        db.conn()
            .query_row("SELECT id FROM users WHERE email = 'alex@household.test'", [], |r| r.get(0))
            .unwrap()
    };

    // --- H50: Detached private marker vetoes both disconnected AND active shared candidates ---
    feeds.lock().unwrap().insert(
        "h50_sam".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h50-old",
                "name": "Chase Checking 8899",
                "currency": "USD",
                "balance": "1000.00",
                "balance-date": 1739577600,
                "org": { "name": "Chase", "domain": "chase.com" },
                "transactions": []
            }]
        }),
    );
    let (_, _, c_h50) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_sam),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "Sam H50",
            "credentials": { "access_url": format!("{base_url}/feed/h50_sam") }
        })),
    )
    .await;
    let h50_conn = c_h50["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h50_conn}/sync"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, sam_h50) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_sam), None).await;
    let h50_acct = sam_h50
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["connection_id"] == h50_conn)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h50_acct}"),
        Some(&cookie_sam),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    // Delete Sam's private account -> leaves detached `retained_private` marker for Chase 8899
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/accounts/{h50_acct}"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);

    // Seed a DISCONNECTED Shared Chase Checking 8899 belonging to Alex!
    {
        let db = state.lock_db().unwrap();
        db.conn()
            .execute(
                "INSERT INTO accounts (id, connection_id, owner_user_id, visibility, external_id, name, mask, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, provider_name, created_at, updated_at)
                 VALUES ('a-h50-shared-disc', NULL, ?1, 'shared', NULL, 'Chase Checking 8899', '8899', 'Chase', 'checking', 'USD', 100000, 0, 0, 0, 'Chase Checking 8899', '2025-02-01T00:00:00Z', '2025-02-01T00:00:00Z')",
                [&alex_id],
            )
            .unwrap();
    }
    // Sam's feed now returns a replacement external ID with private transactions -> MUST NOT reattach to Shared!
    feeds.lock().unwrap().insert(
        "h50_sam".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h50-replacement",
                "name": "Chase Checking 8899",
                "currency": "USD",
                "balance": "1000.00",
                "balance-date": 1739577600,
                "org": { "name": "Chase", "domain": "chase.com" },
                "transactions": [{
                    "id": "tx-h50-priv",
                    "posted": 1739491200,
                    "amount": "-62.00",
                    "description": "H50 PRIVATE EXPENSE"
                }]
            }]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h50_conn}/sync"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    // Disconnected Shared account MUST remain detached (connection_id IS NULL) and Alex sees ZERO private txs!
    let shared_conn_id: Option<String> = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT connection_id FROM accounts WHERE id = 'a-h50-shared-disc'", [], |r| r.get(0))
        .unwrap();
    assert!(shared_conn_id.is_none(), "H50: detached private marker must veto reattachment to disconnected shared account");
    let (_, _, admin_txs_h50) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_admin), None).await;
    assert!(!admin_txs_h50.to_string().contains("H50 PRIVATE EXPENSE"));

    // --- H51: Maskless SimpleFIN account whose balance sign flips (checking -> credit) with 0 tx overlaps stays Private ---
    feeds.lock().unwrap().insert(
        "h51_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h51-pos",
                "name": "Everyday",
                "currency": "USD",
                "balance": "300.00",
                "balance-date": 1739577600,
                "org": { "name": "Mercury Bank", "domain": "mercury.com" },
                "transactions": []
            }]
        }),
    );
    let (_, _, c_h51) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_sam),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "Sam H51",
            "credentials": { "access_url": format!("{base_url}/feed/h51_feed") }
        })),
    )
    .await;
    let h51_conn = c_h51["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h51_conn}/sync"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, sam_h51) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_sam), None).await;
    let h51_acct = sam_h51
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["connection_id"] == h51_conn)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h51_acct}"),
        Some(&cookie_sam),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Replace ID, flip balance negative (`credit`), no mask, 0 historical overlaps -> MUST stay Private!
    feeds.lock().unwrap().insert(
        "h51_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h51-neg",
                "name": "Everyday",
                "currency": "USD",
                "balance": "-150.00",
                "balance-date": 1739577600,
                "org": { "name": "Mercury Bank", "domain": "mercury.com" },
                "transactions": [{
                    "id": "tx-h51-secret",
                    "posted": 1739491200,
                    "amount": "-44.00",
                    "description": "H51 MASKLESS SECRET"
                }]
            }]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h51_conn}/sync"), Some(&cookie_sam), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, admin_accts_h51) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_admin), None).await;
    assert!(
        !admin_accts_h51.as_array().unwrap().iter().any(|a| a["connection_id"] == h51_conn),
        "H51: maskless private account with flipped balance sign must stay Private: {admin_accts_h51}"
    );
    let (_, _, admin_txs_h51) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_admin), None).await;
    assert!(!admin_txs_h51.to_string().contains("H51 MASKLESS SECRET"));

    // --- H52: Incremental Plaid settlement (`added: B, removed: P`) preserves BOTH A and B ---
    // --- M40: Same-day same-amount distinct-merchant unbound rows BOTH rebind provider IDs ---
    {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, created_at, updated_at)
             VALUES ('a-h52', ?1, 'shared', 'H52 Card', 'Chase', 'credit', 'USD', -2000, 0, 0, 0, '2025-12-01T00:00:00Z', '2025-12-01T00:00:00Z'),
                    ('a-m40', ?1, 'shared', 'M40 Card', 'Chase', 'credit', 'USD', -2000, 0, 0, 0, '2025-12-01T00:00:00Z', '2025-12-01T00:00:00Z')",
            [&alex_id],
        )
        .unwrap();
        // H52: Existing posted A (Dec 10, -$10 Cafe, external_id='A') + pending P (Dec 9, -$10 Cafe, external_id='P')
        conn.execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, is_pending, is_hidden, is_reviewed, created_at, updated_at)
             VALUES ('t-h52-a', 'a-h52', 'A', 'fp-h52-a', '2025-12-10', -1000, 'USD', 'CAFE', 'Cafe', 0, 0, 0, '2025-12-10T00:00:00Z', '2025-12-10T00:00:00Z'),
                    ('t-h52-p', 'a-h52', 'P', 'fp-h52-p', '2025-12-09', -1000, 'USD', 'CAFE', 'Cafe', 1, 0, 0, '2025-12-09T00:00:00Z', '2025-12-09T00:00:00Z')",
            [],
        )
        .unwrap();
        let added_b = vec![ConnectorTransaction {
            external_id: Some("B".to_string()),
            account_external_id: "ext".to_string(),
            posted_date: "2025-12-10".to_string(),
            authorized_date: None,
            amount_cents: -1000,
            currency: "USD".to_string(),
            raw_name: "CAFE".to_string(),
            merchant_name: "Cafe".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: Vec::new(),
        }];
        let s_h52 = apply_reconciliation_to_db(conn, "a-h52", &added_b, &["P".to_string()], &ReconcileConfig::default()).unwrap();
        assert_eq!(s_h52.promoted_pending, 1, "H52: B must promote pending P rather than colliding with posted A: {s_h52:?}");
        assert_eq!(s_h52.removed, 0);
        let h52_ids: Vec<Option<String>> = conn
            .prepare("SELECT external_id FROM transactions WHERE account_id = 'a-h52' ORDER BY external_id ASC")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(h52_ids, vec![Some("A".to_string()), Some("B".to_string())], "H52: both A and B must survive");

        // M40: Two unbound historical rows on same day/amount/currency at DIFFERENT merchants
        conn.execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, is_pending, is_hidden, is_reviewed, created_at, updated_at)
             VALUES ('t-m40-cafe', 'a-m40', NULL, 'fp-m40-cafe', '2025-12-10', -1000, 'USD', 'BLUE BOTTLE CAFE', 'Blue Bottle Cafe', 0, 0, 0, '2025-12-10T00:00:00Z', '2025-12-10T00:00:00Z'),
                    ('t-m40-hw', 'a-m40', NULL, 'fp-m40-hw', '2025-12-10', -1000, 'USD', 'ACE HARDWARE', 'Ace Hardware', 0, 0, 0, '2025-12-10T00:00:00Z', '2025-12-10T00:00:00Z')",
            [],
        )
        .unwrap();
        let m40_backfill = vec![
            ConnectorTransaction {
                external_id: Some("B-cafe".to_string()),
                account_external_id: "ext".to_string(),
                posted_date: "2025-12-10".to_string(),
                authorized_date: None,
                amount_cents: -1000,
                currency: "USD".to_string(),
                raw_name: "BLUE BOTTLE CAFE".to_string(),
                merchant_name: "Blue Bottle Cafe".to_string(),
                is_pending: false,
                category_hint: None,
                notes: None,
                tags: Vec::new(),
            },
            ConnectorTransaction {
                external_id: Some("B-hw".to_string()),
                account_external_id: "ext".to_string(),
                posted_date: "2025-12-10".to_string(),
                authorized_date: None,
                amount_cents: -1000,
                currency: "USD".to_string(),
                raw_name: "ACE HARDWARE".to_string(),
                merchant_name: "Ace Hardware".to_string(),
                is_pending: false,
                category_hint: None,
                notes: None,
                tags: Vec::new(),
            },
        ];
        apply_reconciliation_to_db(conn, "a-m40", &m40_backfill, &[], &ReconcileConfig::default()).unwrap();
        let m40_bound: Vec<(String, Option<String>)> = conn
            .prepare("SELECT id, external_id FROM transactions WHERE account_id = 'a-m40' ORDER BY id ASC")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            m40_bound,
            vec![
                ("t-m40-cafe".to_string(), Some("B-cafe".to_string())),
                ("t-m40-hw".to_string(), Some("B-hw".to_string())),
            ],
            "M40: distinct same-day merchants must both rebind their provider IDs: {m40_bound:?}"
        );
    }

    // --- H53: Delete -> same-feed resync restores external_id -> Undo reconciles edits without duplicating ---
    feeds.lock().unwrap().insert(
        "h53_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h53",
                "name": "H53 Checking 1919",
                "currency": "USD",
                "balance": "500.00",
                "balance-date": 1739577600,
                "org": { "name": "Capital One", "domain": "capitalone.com" },
                "transactions": [{
                    "id": "h53-tx-1",
                    "posted": 1739491200,
                    "amount": "-18.00",
                    "description": "H53 BOOKSHOP"
                }]
            }]
        }),
    );
    let (_, _, c_h53) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H53 Feed",
            "credentials": { "access_url": format!("{base_url}/feed/h53_feed") }
        })),
    )
    .await;
    let h53_conn = c_h53["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h53_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (h53_acct, h53_tx): (String, String) = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row(
            "SELECT t.account_id, t.id FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE a.connection_id = ?1",
            [&h53_conn],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    // Add a user note before deleting so we verify Undo reconciles it onto the reimported row!
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/transactions/{h53_tx}"),
        Some(&cookie_admin),
        Some(json!({ "notes": "gift for birthday" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/transactions/{h53_tx}"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    // Resync SAME connection -> reimports `h53-tx-1`!
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h53_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    // Now click Undo -> MUST NOT duplicate; MUST reconcile `"gift for birthday"` onto the single row!
    let (st, _, _) = send_json(&app, Method::POST, "/api/v1/undo", Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h53_rows: Vec<(Option<String>, String)> = {
        let db = state.lock_db().unwrap();
        let mut stmt = db
            .conn()
            .prepare("SELECT external_id, notes FROM transactions WHERE account_id = ?1")
            .unwrap();
        stmt.query_map([&h53_acct], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    };
    assert_eq!(
        h53_rows,
        vec![(Some("h53-tx-1".to_string()), "gift for birthday".to_string())],
        "H53: Undo after same-feed reimport must reconcile edits onto the single row without duplicating: {h53_rows:?}"
    );

    // --- H54: Replacement vault at equal generation (0) rejects Managed Plaid exchange from Vault A ---
    let (state_va, app_va, cookie_va, _) = setup_household_with_two_users().await;
    let (state_vb, app_vb, cookie_vb, _) = setup_household_with_two_users().await;
    let (_, _, cfg_va) = send_json(&app_va, Method::GET, "/api/v1/connections/plaid/config", Some(&cookie_va), None).await;
    assert_eq!(cfg_va["vault_generation"].as_u64(), Some(0));
    assert_eq!(state_vb.vault_generation(), 0);
    assert_ne!(state_va.vault_instance_id(), state_vb.vault_instance_id());
    let (st, _, rej_vb) = send_json(
        &app_vb,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_vb),
        Some(json!({
            "connector_kind": "plaid",
            "display_name": "Vault A Managed Plaid",
            "credentials": { "access_token": "access-vault-a" },
            "config": { "managed": true },
            "expected_vault_generation": cfg_va["vault_generation"],
            "expected_vault_instance_id": cfg_va["vault_instance_id"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "H54: replacement Vault B at equal generation 0 must reject Vault A exchange: {rej_vb}");
    let vb_conns: i64 = state_vb
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT COUNT(*) FROM connections", [], |r| r.get(0))
        .unwrap();
    assert_eq!(vb_conns, 0);

    server_handle.abort();
}

#[tokio::test]
async fn test_astra_round11_h55_to_h58_and_m45() {
    let (state, app, cookie_admin, cookie_member) = setup_household_with_two_users().await;
    let feeds: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let (base_url, server_handle) = start_fake_simplefin(Arc::clone(&feeds)).await;

    // --- H55: Short maskless account names (`HSA`) preserve privacy across ID rotation & deletion ---
    feeds.lock().unwrap().insert(
        "h55_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h55-orig",
                "name": "HSA",
                "currency": "USD",
                "balance": "1500.00",
                "balance-date": 1739577600,
                "org": { "name": "HealthEquity", "domain": "healthequity.com" },
                "transactions": [{
                    "id": "h55-tx-old",
                    "posted": 1739491200,
                    "amount": "-40.00",
                    "description": "CLINIC VISIT"
                }]
            }]
        }),
    );
    let (_, _, c_h55) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "Admin HSA",
            "credentials": { "access_url": format!("{base_url}/feed/h55_feed") }
        })),
    )
    .await;
    let h55_conn = c_h55["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h55_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h55_acct_id: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h55_conn], |r| r.get(0))
        .unwrap();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h55_acct_id}"),
        Some(&cookie_admin),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Rotate external ID, flip balance negative, return only new transactions
    feeds.lock().unwrap().insert(
        "h55_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h55-rotated",
                "name": "HSA",
                "currency": "USD",
                "balance": "-125.00",
                "balance-date": 1739664000,
                "org": { "name": "HealthEquity", "domain": "healthequity.com" },
                "transactions": [{
                    "id": "h55-tx-new",
                    "posted": 1739664000,
                    "amount": "-125.00",
                    "description": "PHARMACY RX"
                }]
            }]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h55_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, member_txs) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_member), None).await;
    assert!(
        !member_txs.to_string().contains("PHARMACY RX"),
        "H55: rotated short-named HSA private account must stay invisible to member: {member_txs}"
    );
    // Also delete both HSA accounts so only detached `retained_private` markers remain, then rotate again
    let h55_all_accts: Vec<String> = {
        let db = state.lock_db().unwrap();
        let mut s = db.conn().prepare("SELECT id FROM accounts WHERE connection_id = ?1").unwrap();
        s.query_map([&h55_conn], |r| r.get(0)).unwrap().collect::<Result<Vec<_>, _>>().unwrap()
    };
    for aid in h55_all_accts {
        let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/accounts/{aid}"), Some(&cookie_admin), None).await;
        assert_eq!(st, StatusCode::OK);
    }
    feeds.lock().unwrap().insert(
        "h55_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h55-after-del",
                "name": "HSA",
                "currency": "USD",
                "balance": "800.00",
                "balance-date": 1739750400,
                "org": { "name": "HealthEquity", "domain": "healthequity.com" },
                "transactions": [{
                    "id": "h55-tx-after-del",
                    "posted": 1739750400,
                    "amount": "-60.00",
                    "description": "DENTAL COPAY"
                }]
            }]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h55_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, member_txs2) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_member), None).await;
    assert!(
        !member_txs2.to_string().contains("DENTAL COPAY"),
        "H55: deleted short-named HSA marker must keep rotated replacement private: {member_txs2}"
    );

    // --- H56: Live private secondary link preserves privacy when its external ID rotates ---
    feeds.lock().unwrap().insert(
        "h56_primary".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h56-p1",
                "name": "Everyday Checking",
                "currency": "USD",
                "balance": "2400.00",
                "balance-date": 1739577600,
                "org": { "name": "RegionBank", "domain": "regionbank.example" },
                "transactions": [
                    { "id": "h56-p-t1", "posted": 1739404800, "amount": "-31.50", "description": "LOCAL MARKET" },
                    { "id": "h56-p-t2", "posted": 1739491200, "amount": "-14.25", "description": "BAKERY SHOP" }
                ]
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "h56_secondary".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h56-s1",
                "name": "Personal Spending",
                "currency": "USD",
                "balance": "2400.00",
                "balance-date": 1739577600,
                "org": { "name": "RegionBank", "domain": "regionbank.example" },
                "transactions": [
                    { "id": "h56-s-t1", "posted": 1739404800, "amount": "-31.50", "description": "LOCAL MARKET" },
                    { "id": "h56-s-t2", "posted": 1739491200, "amount": "-14.25", "description": "BAKERY SHOP" }
                ]
            }]
        }),
    );
    let (_, _, c_h56_p) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H56 Primary",
            "credentials": { "access_url": format!("{base_url}/feed/h56_primary") }
        })),
    )
    .await;
    let h56_p_conn = c_h56_p["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h56_p_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h56_p_acct: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h56_p_conn], |r| r.get(0))
        .unwrap();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h56_p_acct}"),
        Some(&cookie_admin),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (_, _, c_h56_s) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H56 Secondary",
            "credentials": { "access_url": format!("{base_url}/feed/h56_secondary") }
        })),
    )
    .await;
    let h56_s_conn = c_h56_s["id"].as_str().unwrap().to_string();
    let (st, _, sync_s1) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h56_s_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(sync_s1["deduplicated_accounts"].as_u64(), Some(1));

    // Now rotate secondary external ID while keeping "Personal Spending" and returning only new transactions
    feeds.lock().unwrap().insert(
        "h56_secondary".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h56-s2-rotated",
                "name": "Personal Spending",
                "currency": "USD",
                "balance": "2300.00",
                "balance-date": 1739750400,
                "org": { "name": "RegionBank", "domain": "regionbank.example" },
                "transactions": [
                    { "id": "h56-s-t3", "posted": 1739750400, "amount": "-99.00", "description": "SECRET PRIVATE PURCHASE" }
                ]
            }]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h56_s_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, member_accts_h56) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_member), None).await;
    assert!(
        !member_accts_h56.to_string().contains("Personal Spending"),
        "H56: rotated live private secondary link must stay private: {member_accts_h56}"
    );
    let (_, _, member_txs_h56) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_member), None).await;
    assert!(
        !member_txs_h56.to_string().contains("SECRET PRIVATE PURCHASE"),
        "H56: transactions on rotated live private secondary link must stay invisible to member: {member_txs_h56}"
    );

    // --- H57: Unbound historical posted purchase must NOT consume a removed-pending settlement ---
    {
        use hearth_connectors::reconcile::{apply_reconciliation_to_db, ReconcileConfig};
        use hearth_connectors::ConnectorTransaction;

        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let admin_id: String = conn
            .query_row("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let now = "2026-04-02T12:00:00Z";
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, account_type, institution_name, currency, current_balance_cents, is_hidden, created_at, updated_at)
             VALUES ('a-h57', ?1, 'shared', 'H57 Card', 'credit', 'Chase', 'USD', -2000, 0, ?2, ?2)",
            rusqlite::params![&admin_id, now],
        )
        .unwrap();
        // Existing unbound posted purchase A (external_id = NULL, e.g. handoff or manual entry)
        conn.execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, is_pending, is_reviewed, is_hidden, is_transfer, user_locked_category, created_at, updated_at)
             VALUES ('t-h57-unbound-a', 'a-h57', NULL, 'fp-h57-a', '2026-04-02', -1000, 'USD', 'CORNER CAFE', 'Corner Cafe', 'manual prior coffee', 0, 1, 0, 0, 0, ?1, ?1)",
            [now],
        )
        .unwrap();
        // Existing pending purchase P from previous day with user annotation
        conn.execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, is_pending, is_reviewed, is_hidden, is_transfer, user_locked_category, created_at, updated_at)
             VALUES ('t-h57-pending-p', 'a-h57', 'plaid-h57-p', 'fp-h57-p', '2026-04-01', -1000, 'USD', 'CORNER CAFE', 'Corner Cafe', 'pending client coffee', 1, 1, 0, 0, 0, ?1, ?1)",
            [now],
        )
        .unwrap();

        let inc_b = vec![ConnectorTransaction {
            external_id: Some("plaid-h57-b".to_string()),
            account_external_id: "plaid-acct-h57".to_string(),
            posted_date: "2026-04-02".to_string(),
            authorized_date: Some("2026-04-01".to_string()),
            amount_cents: -1000,
            currency: "USD".to_string(),
            raw_name: "CORNER CAFE".to_string(),
            merchant_name: "Corner Cafe".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        }];
        let removed = vec!["plaid-h57-p".to_string()];
        let summary = apply_reconciliation_to_db(
            conn,
            "a-h57",
            &inc_b,
            &removed,
            &ReconcileConfig::default(),
        )
        .unwrap();
        assert_eq!(summary.promoted_pending, 1, "H57: B must promote removed pending P: {summary:?}");
        assert_eq!(summary.removed, 0, "H57: promoted pending P must not be deleted by removal loop");

        let rows: Vec<(String, Option<String>, i64, String)> = conn
            .prepare("SELECT id, external_id, is_pending, notes FROM transactions WHERE account_id = 'a-h57' ORDER BY id ASC")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            rows,
            vec![
                ("t-h57-pending-p".to_string(), Some("plaid-h57-b".to_string()), 0, "pending client coffee".to_string()),
                ("t-h57-unbound-a".to_string(), None, 0, "manual prior coffee".to_string()),
            ],
            "H57: both purchases must survive with P promoted to B and A untouched: {rows:?}"
        );
    }

    // --- H58: Same-feed Undo must NOT overwrite another member's newer edits on reimported row ---
    feeds.lock().unwrap().insert(
        "h58_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h58",
                "name": "H58 Shared Checking 7788",
                "currency": "USD",
                "balance": "900.00",
                "balance-date": 1739577600,
                "org": { "name": "Chase", "domain": "chase.com" },
                "transactions": [{
                    "id": "h58-tx-1",
                    "posted": 1739491200,
                    "amount": "-42.00",
                    "description": "SHARED GROCER"
                }]
            }]
        }),
    );
    let (_, _, c_h58) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H58 Shared Feed",
            "credentials": { "access_url": format!("{base_url}/feed/h58_feed") }
        })),
    )
    .await;
    let h58_conn = c_h58["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h58_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (h58_acct, h58_tx_orig): (String, String) = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row(
            "SELECT t.account_id, t.id FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE a.connection_id = ?1",
            [&h58_conn],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    // Create a tag for Sam to apply after reimport
    let (st, _, sam_tag) = send_json(
        &app,
        Method::POST,
        "/api/v1/tags",
        Some(&cookie_member),
        Some(json!({ "name": "sam-reimbursed", "color": "#22c55e" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let sam_tag_id = sam_tag["id"].as_str().unwrap().to_string();

    // 1. Alex deletes the transaction from the shared account
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/transactions/{h58_tx_orig}"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    // 2. Same feed reimports it under its original external_id
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h58_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h58_tx_reimported: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row(
            "SELECT id FROM transactions WHERE account_id = ?1 AND external_id = 'h58-tx-1'",
            [&h58_acct],
            |r| r.get(0),
        )
        .unwrap();
    // 3. Sam adds a new note, category, and tag to the reimported transaction
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/transactions/{h58_tx_reimported}"),
        Some(&cookie_member),
        Some(json!({
            "notes": "Sam's newer note",
            "category_id": "cat-groceries",
            "tag_ids": [sam_tag_id]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    // 4. Alex invokes Undo -> MUST return 409 Conflict, keep Sam's edits, and NOT consume Alex's Undo record!
    let (st, _, undo_conflict) = send_json(&app, Method::POST, "/api/v1/undo", Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::CONFLICT, "H58: Undo must return 409 when reimported row has newer edits: {undo_conflict}");
    let (kept_notes, kept_cat, kept_tags, unconsumed_delete_ops): (String, Option<String>, i64, i64) = {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let (n, c): (String, Option<String>) = conn
            .query_row(
                "SELECT notes, category_id FROM transactions WHERE id = ?1",
                [&h58_tx_reimported],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        let tc: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM transaction_tags WHERE transaction_id = ?1 AND tag_id = ?2",
                rusqlite::params![&h58_tx_reimported, &sam_tag_id],
                |r| r.get(0),
            )
            .unwrap();
        let uo: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM op_log WHERE entity_type = 'transaction' AND entity_id = ?1 AND op_kind = 'delete' AND undone_at IS NULL",
                [&h58_tx_orig],
                |r| r.get(0),
            )
            .unwrap();
        (n, c, tc, uo)
    };
    assert_eq!(kept_notes, "Sam's newer note");
    assert_eq!(kept_cat.as_deref(), Some("cat-groceries"));
    assert_eq!(kept_tags, 1);
    assert_eq!(unconsumed_delete_ops, 1, "H58: conflicted Undo must not consume Alex's delete op_log entry");

    // --- M45: Purge preview revision includes affected recurring_series and discloses count ---
    let (st, _, prev1) = send_json(
        &app,
        Method::GET,
        &format!("/api/v1/connections/{h58_conn}/purge-preview"),
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(prev1["recurring_series_count"].as_i64(), Some(0));
    let rev_before = prev1["preview_revision"].as_str().unwrap().to_string();

    // Insert a recurring series tied to h58_acct (as `/api/v1/recurring/detect` does)
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute(
            "INSERT INTO recurring_series (id, merchant_name, account_id, cadence, expected_amount_cents, last_amount_cents, next_expected_date, status, created_at, updated_at)
             VALUES ('rec-m45', 'SHARED GROCER', ?1, 'monthly', -4200, -4200, '2026-05-01', 'active', '2026-04-01T00:00:00Z', '2026-04-01T00:00:00Z')",
            [&h58_acct],
        )
        .unwrap();

    // Submitting stale preview_revision MUST fail with 409 Conflict!
    let (st, _, stale_purge) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/v1/connections/{h58_conn}?purge=true&preview_revision={rev_before}"),
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "M45: newly detected recurring series must invalidate purge preview revision: {stale_purge}");

    // Refreshed preview discloses recurring_series_count = 1 and returns a new revision
    let (st, _, prev2) = send_json(
        &app,
        Method::GET,
        &format!("/api/v1/connections/{h58_conn}/purge-preview"),
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(prev2["recurring_series_count"].as_i64(), Some(1));
    assert_ne!(prev2["preview_revision"].as_str().unwrap(), rev_before);

    server_handle.abort();
}

#[tokio::test]
async fn test_astra_round12_h60_to_h64_and_m47_m48() {
    use hearth_connectors::reconcile::{apply_reconciliation_to_db, ReconcileConfig};
    use hearth_connectors::ConnectorTransaction;

    let (state, app, cookie_admin, cookie_member) = setup_household_with_two_users().await;
    let feeds: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let (base_url, server_handle) = start_fake_simplefin(Arc::clone(&feeds)).await;

    // --- H60: Unicode-only account labels (`普通預金`) preserve privacy across ID rotation ---
    feeds.lock().unwrap().insert(
        "h60_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h60-orig",
                "name": "普通預金",
                "currency": "USD",
                "balance": "3200.00",
                "balance-date": 1739577600,
                "org": { "name": "TokyoBank", "domain": "tokyobank.example" },
                "transactions": [{
                    "id": "h60-tx-1",
                    "posted": 1739491200,
                    "amount": "-25.00",
                    "description": "RAMEN SHOP"
                }]
            }]
        }),
    );
    let (_, _, c_h60) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "Unicode Feed",
            "credentials": { "access_url": format!("{base_url}/feed/h60_feed") }
        })),
    )
    .await;
    let h60_conn = c_h60["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h60_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h60_acct: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h60_conn], |r| r.get(0))
        .unwrap();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h60_acct}"),
        Some(&cookie_admin),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Rotate external ID keeping Unicode label `普通預金` and only new transactions
    feeds.lock().unwrap().insert(
        "h60_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h60-rotated",
                "name": "普通預金",
                "currency": "USD",
                "balance": "3100.00",
                "balance-date": 1739664000,
                "org": { "name": "TokyoBank", "domain": "tokyobank.example" },
                "transactions": [{
                    "id": "h60-tx-2",
                    "posted": 1739664000,
                    "amount": "-100.00",
                    "description": "PRIVATE UNICODE PURCHASE"
                }]
            }]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h60_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, member_txs_h60) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_member), None).await;
    assert!(
        !member_txs_h60.to_string().contains("PRIVATE UNICODE PURCHASE"),
        "H60: Unicode-only private account label must stay invisible to member after ID rotation: {member_txs_h60}"
    );

    // --- H61: Secondary promotion transfers provider identity so ID rotation stays Private ---
    feeds.lock().unwrap().insert(
        "h61_primary".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h61-p1",
                "name": "Everyday Checking",
                "currency": "USD",
                "balance": "1900.00",
                "balance-date": 1739577600,
                "org": { "name": "MetroBank", "domain": "metrobank.example" },
                "transactions": [
                    { "id": "h61-p-t1", "posted": 1739404800, "amount": "-19.00", "description": "METRO CAFE" },
                    { "id": "h61-p-t2", "posted": 1739491200, "amount": "-22.00", "description": "METRO DELI" }
                ]
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "h61_secondary".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h61-s1",
                "name": "Personal Spending",
                "currency": "USD",
                "balance": "1900.00",
                "balance-date": 1739577600,
                "org": { "name": "MetroBank", "domain": "metrobank.example" },
                "transactions": [
                    { "id": "h61-s-t1", "posted": 1739404800, "amount": "-19.00", "description": "METRO CAFE" },
                    { "id": "h61-s-t2", "posted": 1739491200, "amount": "-22.00", "description": "METRO DELI" }
                ]
            }]
        }),
    );
    let (_, _, c_h61_p) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H61 Primary",
            "credentials": { "access_url": format!("{base_url}/feed/h61_primary") }
        })),
    )
    .await;
    let h61_p_conn = c_h61_p["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h61_p_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h61_p_acct: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h61_p_conn], |r| r.get(0))
        .unwrap();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h61_p_acct}"),
        Some(&cookie_admin),
        Some(json!({ "visibility": "private", "name": "My Custom Display" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (_, _, c_h61_s) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H61 Secondary",
            "credentials": { "access_url": format!("{base_url}/feed/h61_secondary") }
        })),
    )
    .await;
    let h61_s_conn = c_h61_s["id"].as_str().unwrap().to_string();
    let (st, _, sync_h61_s) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h61_s_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(sync_h61_s["deduplicated_accounts"].as_u64(), Some(1));

    // Disconnect primary without purging -> promotes secondary and transfers its provider_name
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/connections/{h61_p_conn}"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (promoted_name, promoted_provider_name): (String, Option<String>) = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT name, provider_name FROM accounts WHERE id = ?1", [&h61_p_acct], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap();
    assert_eq!(promoted_name, "My Custom Display", "H61: custom display name must survive promotion");
    assert_eq!(promoted_provider_name.as_deref(), Some("Personal Spending"));

    // Rotate promoted secondary's external ID before its next sync with only new private tx
    feeds.lock().unwrap().insert(
        "h61_secondary".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h61-s2-rotated",
                "name": "Personal Spending",
                "currency": "USD",
                "balance": "1820.00",
                "balance-date": 1739750400,
                "org": { "name": "MetroBank", "domain": "metrobank.example" },
                "transactions": [
                    { "id": "h61-s-t3", "posted": 1739750400, "amount": "-80.00", "description": "PROMOTED SECRET BUY" }
                ]
            }]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h61_s_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, member_txs_h61) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_member), None).await;
    assert!(
        !member_txs_h61.to_string().contains("PROMOTED SECRET BUY"),
        "H61: rotated promoted private account must stay invisible to member: {member_txs_h61}"
    );

    // --- H62: Merging a renamed private duplicate stores provider_name (not nickname) in source_name ---
    feeds.lock().unwrap().insert(
        "h62_feed1".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h62-1",
                "name": "Alpha Checking",
                "currency": "USD",
                "balance": "1100.00",
                "balance-date": 1739577600,
                "org": { "name": "SummitBank", "domain": "summitbank.example" },
                "transactions": [
                    { "id": "h62-f1-t1", "posted": 1739404800, "amount": "-15.00", "description": "SUMMIT COFFEE" },
                    { "id": "h62-f1-t2", "posted": 1739491200, "amount": "-25.00", "description": "SUMMIT MARKET" }
                ]
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "h62_feed2".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h62-2",
                "name": "Beta Reserve",
                "currency": "USD",
                "balance": "1100.00",
                "balance-date": 1739577600,
                "org": { "name": "SummitBank", "domain": "summitbank.example" },
                "transactions": [
                    { "id": "h62-f2-t0", "posted": 1739318400, "amount": "-5.00", "description": "INITIAL FEE" }
                ]
            }]
        }),
    );
    let (_, _, c_h62_1) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H62 Feed 1",
            "credentials": { "access_url": format!("{base_url}/feed/h62_feed1") }
        })),
    )
    .await;
    let h62_c1 = c_h62_1["id"].as_str().unwrap().to_string();
    let (_, _, c_h62_2) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H62 Feed 2",
            "credentials": { "access_url": format!("{base_url}/feed/h62_feed2") }
        })),
    )
    .await;
    let h62_c2 = c_h62_2["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h62_c1}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h62_c2}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h62_a1: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h62_c1], |r| r.get(0))
        .unwrap();
    let h62_a2: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h62_c2], |r| r.get(0))
        .unwrap();
    // Make both private, rename dup to "Vacation Fund", and seed 2 overlapping txs on dup so merge succeeds
    for aid in [&h62_a1, &h62_a2] {
        let (st, _, _) = send_json(
            &app,
            Method::PATCH,
            &format!("/api/v1/accounts/{aid}"),
            Some(&cookie_admin),
            Some(json!({ "visibility": "private" })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h62_a2}"),
        Some(&cookie_admin),
        Some(json!({ "name": "Vacation Fund" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    // Sync two overlapping transactions onto h62_a2 so merge suggestion accepts it
    feeds.lock().unwrap().insert(
        "h62_feed2".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h62-2",
                "name": "Beta Reserve",
                "currency": "USD",
                "balance": "1100.00",
                "balance-date": 1739577600,
                "org": { "name": "SummitBank", "domain": "summitbank.example" },
                "transactions": [
                    { "id": "h62-f2-t1", "posted": 1739404800, "amount": "-15.00", "description": "SUMMIT COFFEE" },
                    { "id": "h62-f2-t2", "posted": 1739491200, "amount": "-25.00", "description": "SUMMIT MARKET" }
                ]
            }]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h62_c2}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);

    // Fetch merge_revision from /api/v1/accounts/duplicates then merge h62_a2 into h62_a1
    let (st, _, dups_list) = send_json(
        &app,
        Method::GET,
        "/api/v1/accounts/duplicates",
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let h62_rev = dups_list
        .as_array()
        .unwrap()
        .iter()
        .find(|d| {
            d["primary_account_id"].as_str() == Some(h62_a1.as_str())
                && d["duplicate_account_id"].as_str() == Some(h62_a2.as_str())
        })
        .and_then(|d| d["merge_revision"].as_str())
        .expect("H62 duplicate suggestion must exist")
        .to_string();
    let (st, _, merge_res) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts/merge-duplicate",
        Some(&cookie_admin),
        Some(json!({
            "primary_account_id": h62_a1,
            "duplicate_account_id": h62_a2,
            "merge_revision": h62_rev
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "H62 merge failed: {merge_res}");
    let stored_src_name: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row(
            "SELECT source_name FROM connection_account_links WHERE connection_id = ?1 AND external_id = 'sf-h62-2'",
            [&h62_c2],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(stored_src_name, "Beta Reserve", "H62: merged link must store provider_name, not custom nickname");

    // Rotate duplicate feed external ID keeping "Beta Reserve" and only new private tx
    feeds.lock().unwrap().insert(
        "h62_feed2".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h62-2-rotated",
                "name": "Beta Reserve",
                "currency": "USD",
                "balance": "1050.00",
                "balance-date": 1739750400,
                "org": { "name": "SummitBank", "domain": "summitbank.example" },
                "transactions": [
                    { "id": "h62-f2-t3", "posted": 1739750400, "amount": "-50.00", "description": "MERGED SECRET TX" }
                ]
            }]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h62_c2}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, member_txs_h62) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_member), None).await;
    assert!(
        !member_txs_h62.to_string().contains("MERGED SECRET TX"),
        "H62: rotated merged private duplicate must stay invisible to member: {member_txs_h62}"
    );

    // --- H63: Competing incoming pending Q must NOT consume removed pending P in EITHER order [Q,B] or [B,Q] ---
    for (suffix, q_first) in [("qb", true), ("bq", false)] {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let admin_id: String = conn
            .query_row("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let acct_id = format!("a-h63-{suffix}");
        let now = "2026-04-02T12:00:00Z";
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, account_type, institution_name, currency, current_balance_cents, is_hidden, created_at, updated_at)
             VALUES (?1, ?2, 'shared', 'H63 Card', 'credit', 'Chase', 'USD', -3000, 0, ?3, ?3)",
            rusqlite::params![&acct_id, &admin_id, now],
        )
        .unwrap();
        // Existing unbound posted purchase A on Apr 2
        conn.execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, is_pending, is_reviewed, is_hidden, is_transfer, user_locked_category, created_at, updated_at)
             VALUES (?1, ?2, NULL, 'fp-h63-a', '2026-04-02', -1000, 'USD', 'CORNER CAFE', 'Corner Cafe', 'prior unbound A', 0, 1, 0, 0, 0, ?3, ?3)",
            rusqlite::params![format!("t-h63-a-{suffix}"), &acct_id, now],
        )
        .unwrap();
        // Existing annotated pending P on Apr 1
        conn.execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, is_pending, is_reviewed, is_hidden, is_transfer, user_locked_category, created_at, updated_at)
             VALUES (?1, ?2, 'plaid-h63-p', 'fp-h63-p', '2026-04-01', -1000, 'USD', 'CORNER CAFE', 'Corner Cafe', 'annotated pending P', 1, 1, 0, 0, 0, ?3, ?3)",
            rusqlite::params![format!("t-h63-p-{suffix}"), &acct_id, now],
        )
        .unwrap();

        let tx_q = ConnectorTransaction {
            external_id: Some("plaid-h63-q".to_string()),
            account_external_id: "plaid-acct-h63".to_string(),
            posted_date: "2026-04-01".to_string(),
            authorized_date: Some("2026-04-01".to_string()),
            amount_cents: -1000,
            currency: "USD".to_string(),
            raw_name: "CORNER CAFE".to_string(),
            merchant_name: "Corner Cafe".to_string(),
            is_pending: true,
            category_hint: None,
            notes: None,
            tags: vec![],
        };
        let tx_b = ConnectorTransaction {
            external_id: Some("plaid-h63-b".to_string()),
            account_external_id: "plaid-acct-h63".to_string(),
            posted_date: "2026-04-02".to_string(),
            authorized_date: Some("2026-04-01".to_string()),
            amount_cents: -1000,
            currency: "USD".to_string(),
            raw_name: "CORNER CAFE".to_string(),
            merchant_name: "Corner Cafe".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        };
        let incoming = if q_first { vec![tx_q, tx_b] } else { vec![tx_b, tx_q] };
        let removed = vec!["plaid-h63-p".to_string()];
        let summary = apply_reconciliation_to_db(conn, &acct_id, &incoming, &removed, &ReconcileConfig::default()).unwrap();
        assert_eq!(summary.promoted_pending, 1, "H63 ({suffix}): P must promote to B: {summary:?}");
        assert_eq!(summary.inserted, 1, "H63 ({suffix}): distinct pending Q must be inserted: {summary:?}");
        assert_eq!(summary.removed, 0, "H63 ({suffix}): promoted P must not be removed");

        let rows: Vec<(Option<String>, i64, String)> = conn
            .prepare("SELECT external_id, is_pending, notes FROM transactions WHERE account_id = ?1 ORDER BY COALESCE(external_id, '') ASC")
            .unwrap()
            .query_map([&acct_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            rows,
            vec![
                (None, 0, "prior unbound A".to_string()),
                (Some("plaid-h63-b".to_string()), 0, "annotated pending P".to_string()),
                (Some("plaid-h63-q".to_string()), 1, "".to_string()),
            ],
            "H63 ({suffix}): all 3 purchases (A, P->B, Q) must survive cleanly: {rows:?}"
        );
    }

    // --- H64: Same-feed Undo must NOT overwrite another member's retroactive `rule_apply` rename ---
    // --- M48: Same-feed Undo restores manually assigned `is_transfer` flag when no conflicts exist ---
    feeds.lock().unwrap().insert(
        "h64_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h64",
                "name": "H64 Shared Checking 6464",
                "currency": "USD",
                "balance": "1500.00",
                "balance-date": 1739577600,
                "org": { "name": "Chase", "domain": "chase.com" },
                "transactions": [
                    { "id": "h64-tx-rule", "posted": 1739491200, "amount": "-33.00", "description": "RAW CORNER STORE" },
                    { "id": "m48-tx-xfer", "posted": 1739491200, "amount": "-200.00", "description": "MANUAL XFER ITEM" }
                ]
            }]
        }),
    );
    let (_, _, c_h64) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H64 Feed",
            "credentials": { "access_url": format!("{base_url}/feed/h64_feed") }
        })),
    )
    .await;
    let h64_conn = c_h64["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h64_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (h64_acct, h64_tx_rule, m48_tx_xfer): (String, String, String) = {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let aid: String = conn.query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h64_conn], |r| r.get(0)).unwrap();
        let t1: String = conn.query_row("SELECT id FROM transactions WHERE account_id = ?1 AND external_id = 'h64-tx-rule'", [&aid], |r| r.get(0)).unwrap();
        let t2: String = conn.query_row("SELECT id FROM transactions WHERE account_id = ?1 AND external_id = 'm48-tx-xfer'", [&aid], |r| r.get(0)).unwrap();
        (aid, t1, t2)
    };

    // M48: Mark m48_tx_xfer as transfer via transfer category (or direct flag), delete, resync, Undo -> is_transfer=1!
    let transfer_cat_id: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM categories WHERE is_transfer = 1 LIMIT 1", [], |r| r.get(0))
        .unwrap();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/transactions/{m48_tx_xfer}"),
        Some(&cookie_admin),
        Some(json!({ "category_id": transfer_cat_id })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/transactions/{m48_tx_xfer}"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h64_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(&app, Method::POST, "/api/v1/undo", Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let restored_is_transfer: i64 = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row(
            "SELECT is_transfer FROM transactions WHERE account_id = ?1 AND external_id = 'm48-tx-xfer'",
            [&h64_acct],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(restored_is_transfer, 1, "M48: same-feed deletion Undo must restore manual is_transfer flag");

    // H64: Alex deletes unreviewed h64_tx_rule -> feed reimports it -> Sam runs retroactive rule rename -> Alex Undo MUST 409!
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/transactions/{h64_tx_rule}"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h64_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    // Sam creates a rule that only renames RAW CORNER STORE -> "Sam's Corner Market" (no review, no tags, no category)
    let (st, _, rule_created) = send_json(
        &app,
        Method::POST,
        "/api/v1/rules",
        Some(&cookie_member),
        Some(json!({
            "name": "Rename Corner Store",
            "priority": 10,
            "is_enabled": true,
            "conditions": { "raw_name_contains": "RAW CORNER STORE" },
            "actions": { "rename_merchant": "Sam's Corner Market" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "H64 create rule failed: {rule_created}");
    let (st, _, apply_res) = send_json(&app, Method::POST, "/api/v1/rules/apply", Some(&cookie_member), None).await;
    assert_eq!(st, StatusCode::OK, "H64 apply rules failed: {apply_res}");
    assert_eq!(apply_res["updated_count"].as_u64(), Some(1));

    // Alex invokes Undo -> MUST return 409 Conflict, keep Sam's renamed merchant, and NOT consume Alex's delete op
    let (st, _, undo_h64) = send_json(&app, Method::POST, "/api/v1/undo", Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::CONFLICT, "H64: Undo must 409 when retroactive rule_apply modified reimported row: {undo_h64}");
    let kept_merchant: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row(
            "SELECT merchant_name FROM transactions WHERE account_id = ?1 AND external_id = 'h64-tx-rule'",
            [&h64_acct],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(kept_merchant, "Sam's Corner Market");

    // --- M47: Purge revision invalidates when another feed adds a new incoming secondary link ---
    let (st, _, m47_prev1) = send_json(
        &app,
        Method::GET,
        &format!("/api/v1/connections/{h64_conn}/purge-preview"),
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(m47_prev1["incoming_linked_feed_count"].as_i64(), Some(0));
    let m47_rev1 = m47_prev1["preview_revision"].as_str().unwrap().to_string();

    // Sync a second feed B that links to h64_acct without altering h64_conn's own ledger rows
    feeds.lock().unwrap().insert(
        "m47_secondary".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-m47-sec",
                "name": "H64 Shared Checking 6464",
                "currency": "USD",
                "balance": "1500.00",
                "balance-date": 1739577600,
                "org": { "name": "Chase", "domain": "chase.com" },
                "transactions": []
            }]
        }),
    );
    let (_, _, c_m47_s) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_member),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "M47 Secondary",
            "credentials": { "access_url": format!("{base_url}/feed/m47_secondary") }
        })),
    )
    .await;
    let m47_s_conn = c_m47_s["id"].as_str().unwrap().to_string();
    let (st, _, sync_m47) = send_json(&app, Method::POST, &format!("/api/v1/connections/{m47_s_conn}/sync"), Some(&cookie_member), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(sync_m47["deduplicated_accounts"].as_u64(), Some(1));

    // Submitting original m47_rev1 MUST fail with 409 Conflict!
    let (st, _, stale_m47) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/v1/connections/{h64_conn}?purge=true&preview_revision={m47_rev1}"),
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "M47: new incoming secondary link must invalidate purge revision: {stale_m47}");

    let (st, _, m47_prev2) = send_json(
        &app,
        Method::GET,
        &format!("/api/v1/connections/{h64_conn}/purge-preview"),
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(m47_prev2["incoming_linked_feed_count"].as_i64(), Some(1));
    assert_ne!(m47_prev2["preview_revision"].as_str().unwrap(), m47_rev1);

    server_handle.abort();
}

#[tokio::test]
async fn test_astra_round13_h65_to_h68_and_m49() {
    use hearth_connectors::reconcile::{apply_reconciliation_to_db, ReconcileConfig};
    use hearth_connectors::ConnectorTransaction;

    let (state, app, cookie_admin, cookie_member) = setup_household_with_two_users().await;
    let feeds: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let (base_url, server_handle) = start_fake_simplefin(Arc::clone(&feeds)).await;

    // --- H65: Hidden private secondary feed refreshes provider metadata before early return ---
    feeds.lock().unwrap().insert(
        "h65_primary".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h65-p1",
                "name": "Everyday Checking",
                "currency": "USD",
                "balance": "1400.00",
                "balance-date": 1739577600,
                "org": { "name": "HarborBank", "domain": "harborbank.example" },
                "transactions": [
                    { "id": "h65-p-t1", "posted": 1739404800, "amount": "-11.00", "description": "HARBOR CAFE" },
                    { "id": "h65-p-t2", "posted": 1739491200, "amount": "-22.00", "description": "HARBOR DELI" }
                ]
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "h65_secondary".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h65-s1",
                "name": "Personal Spending",
                "currency": "USD",
                "balance": "1400.00",
                "balance-date": 1739577600,
                "org": { "name": "HarborBank", "domain": "harborbank.example" },
                "transactions": [
                    { "id": "h65-s-t1", "posted": 1739404800, "amount": "-11.00", "description": "HARBOR CAFE" },
                    { "id": "h65-s-t2", "posted": 1739491200, "amount": "-22.00", "description": "HARBOR DELI" }
                ]
            }]
        }),
    );
    let (_, _, c_h65_p) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H65 Primary",
            "credentials": { "access_url": format!("{base_url}/feed/h65_primary") }
        })),
    )
    .await;
    let h65_p_conn = c_h65_p["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h65_p_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h65_p_acct: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h65_p_conn], |r| r.get(0))
        .unwrap();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h65_p_acct}"),
        Some(&cookie_admin),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (_, _, c_h65_s) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H65 Secondary",
            "credentials": { "access_url": format!("{base_url}/feed/h65_secondary") }
        })),
    )
    .await;
    let h65_s_conn = c_h65_s["id"].as_str().unwrap().to_string();
    let (st, _, s_res) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h65_s_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(s_res["deduplicated_accounts"].as_u64(), Some(1));

    // Hide the primary private account
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h65_p_acct}"),
        Some(&cookie_admin),
        Some(json!({ "is_hidden": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Sync secondary with same external ID but changed provider label "Reserve Account"
    feeds.lock().unwrap().insert(
        "h65_secondary".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h65-s1",
                "name": "Reserve Account",
                "currency": "USD",
                "balance": "1400.00",
                "balance-date": 1739664000,
                "org": { "name": "HarborBank", "domain": "harborbank.example" },
                "transactions": []
            }]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h65_s_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);

    // Now rotate secondary external ID keeping "Reserve Account" with new private tx
    feeds.lock().unwrap().insert(
        "h65_secondary".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h65-s2-rotated",
                "name": "Reserve Account",
                "currency": "USD",
                "balance": "1310.00",
                "balance-date": 1739750400,
                "org": { "name": "HarborBank", "domain": "harborbank.example" },
                "transactions": [
                    { "id": "h65-s-t3", "posted": 1739750400, "amount": "-90.00", "description": "HIDDEN RESERVE SECRET" }
                ]
            }]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h65_s_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, member_txs_h65) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_member), None).await;
    assert!(
        !member_txs_h65.to_string().contains("HIDDEN RESERVE SECRET"),
        "H65: rotated hidden-private secondary feed must keep updated provider label private: {member_txs_h65}"
    );

    // --- H66: Replacement pending purchase Q survives when old pending P is removed ---
    {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let admin_id: String = conn
            .query_row("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let now = "2026-04-01T12:00:00Z";
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, account_type, institution_name, currency, current_balance_cents, is_hidden, created_at, updated_at)
             VALUES ('a-h66', ?1, 'shared', 'H66 Card', 'credit', 'Chase', 'USD', -1000, 0, ?2, ?2)",
            rusqlite::params![&admin_id, now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, is_pending, is_reviewed, is_hidden, is_transfer, user_locked_category, created_at, updated_at)
             VALUES ('t-h66-p', 'a-h66', 'plaid-h66-p', 'fp-h66-p', '2026-04-01', -1000, 'USD', 'CORNER CAFE', 'Corner Cafe', '', 1, 0, 0, 0, 0, ?1, ?1)",
            [now],
        )
        .unwrap();

        let inc_q = vec![ConnectorTransaction {
            external_id: Some("plaid-h66-q".to_string()),
            account_external_id: "plaid-acct-h66".to_string(),
            posted_date: "2026-04-01".to_string(),
            authorized_date: Some("2026-04-01".to_string()),
            amount_cents: -1000,
            currency: "USD".to_string(),
            raw_name: "CORNER CAFE".to_string(),
            merchant_name: "Corner Cafe".to_string(),
            is_pending: true,
            category_hint: None,
            notes: None,
            tags: vec![],
        }];
        let summary = apply_reconciliation_to_db(
            conn,
            "a-h66",
            &inc_q,
            &["plaid-h66-p".to_string()],
            &ReconcileConfig::default(),
        )
        .unwrap();
        assert_eq!(summary.inserted, 1, "H66: replacement pending Q must be inserted: {summary:?}");
        assert_eq!(summary.removed, 1, "H66: removed pending P must be deleted");
        let rows: Vec<(Option<String>, i64)> = conn
            .prepare("SELECT external_id, is_pending FROM transactions WHERE account_id = 'a-h66'")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            rows,
            vec![(Some("plaid-h66-q".to_string()), 1)],
            "H66: replacement pending Q must survive when P is removed: {rows:?}"
        );
    }

    // --- H67: Competing posted [C, B] vs [B, C] is order-independent (A rebound to C, P promoted to B) ---
    for (suffix, c_first) in [("cb", true), ("bc", false)] {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let admin_id: String = conn
            .query_row("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let acct_id = format!("a-h67-{suffix}");
        let now = "2026-04-02T12:00:00Z";
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, account_type, institution_name, currency, current_balance_cents, is_hidden, created_at, updated_at)
             VALUES (?1, ?2, 'shared', 'H67 Card', 'credit', 'Chase', 'USD', -2000, 0, ?3, ?3)",
            rusqlite::params![&acct_id, &admin_id, now],
        )
        .unwrap();
        // Existing unbound posted A on March 30 with historical note
        conn.execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, is_pending, is_reviewed, is_hidden, is_transfer, user_locked_category, created_at, updated_at)
             VALUES (?1, ?2, NULL, 'fp-h67-a', '2026-03-30', -1000, 'USD', 'CORNER CAFE', 'Corner Cafe', 'march 30 historical note', 0, 1, 0, 0, 0, ?3, ?3)",
            rusqlite::params![format!("t-h67-a-{suffix}"), &acct_id, now],
        )
        .unwrap();
        // Existing annotated pending P on April 1
        conn.execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, is_pending, is_reviewed, is_hidden, is_transfer, user_locked_category, created_at, updated_at)
             VALUES (?1, ?2, 'plaid-h67-p', 'fp-h67-p', '2026-04-01', -1000, 'USD', 'CORNER CAFE', 'Corner Cafe', 'april 1 pending note', 1, 1, 0, 0, 0, ?3, ?3)",
            rusqlite::params![format!("t-h67-p-{suffix}"), &acct_id, now],
        )
        .unwrap();

        let tx_c = ConnectorTransaction {
            external_id: Some("plaid-h67-c".to_string()),
            account_external_id: "plaid-acct-h67".to_string(),
            posted_date: "2026-03-30".to_string(),
            authorized_date: Some("2026-03-30".to_string()),
            amount_cents: -1000,
            currency: "USD".to_string(),
            raw_name: "CORNER CAFE".to_string(),
            merchant_name: "Corner Cafe".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        };
        let tx_b = ConnectorTransaction {
            external_id: Some("plaid-h67-b".to_string()),
            account_external_id: "plaid-acct-h67".to_string(),
            posted_date: "2026-04-02".to_string(),
            authorized_date: Some("2026-04-01".to_string()),
            amount_cents: -1000,
            currency: "USD".to_string(),
            raw_name: "CORNER CAFE".to_string(),
            merchant_name: "Corner Cafe".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        };
        let incoming = if c_first { vec![tx_c, tx_b] } else { vec![tx_b, tx_c] };
        let summary = apply_reconciliation_to_db(
            conn,
            &acct_id,
            &incoming,
            &["plaid-h67-p".to_string()],
            &ReconcileConfig::default(),
        )
        .unwrap();
        assert_eq!(summary.promoted_pending, 1, "H67 ({suffix}): P must promote to B: {summary:?}");
        assert_eq!(summary.inserted, 0, "H67 ({suffix}): no duplicate row may be inserted: {summary:?}");

        let rows: Vec<(String, Option<String>, String)> = conn
            .prepare("SELECT posted_date, external_id, notes FROM transactions WHERE account_id = ?1 ORDER BY posted_date ASC")
            .unwrap()
            .query_map([&acct_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            rows,
            vec![
                ("2026-03-30".to_string(), Some("plaid-h67-c".to_string()), "march 30 historical note".to_string()),
                ("2026-04-02".to_string(), Some("plaid-h67-b".to_string()), "april 1 pending note".to_string()),
            ],
            "H67 ({suffix}): A must rebind C and P must promote to B regardless of order: {rows:?}"
        );
    }

    // --- H68: Pre-merge Undo cannot erase annotations preserved from the retired duplicate ---
    feeds.lock().unwrap().insert(
        "h68_feed1".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h68-1",
                "name": "H68 Joint 6868",
                "currency": "USD",
                "balance": "800.00",
                "balance-date": 1739577600,
                "org": { "name": "OakBank", "domain": "oakbank.example" },
                "transactions": [
                    { "id": "h68-f1-t1", "posted": 1739404800, "amount": "-55.00", "description": "OAK BISTRO" }
                ]
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "h68_feed2".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h68-2",
                "name": "Oak Checking",
                "currency": "USD",
                "balance": "800.00",
                "balance-date": 1739577600,
                "org": { "name": "OakBank", "domain": "oakbank.example" },
                "transactions": [
                    { "id": "h68-f2-t0", "posted": 1739318400, "amount": "-3.00", "description": "OAK FEE" }
                ]
            }]
        }),
    );
    let (_, _, c_h68_1) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H68 Feed 1",
            "credentials": { "access_url": format!("{base_url}/feed/h68_feed1") }
        })),
    )
    .await;
    let h68_c1 = c_h68_1["id"].as_str().unwrap().to_string();
    let (_, _, c_h68_2) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_member),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H68 Feed 2",
            "credentials": { "access_url": format!("{base_url}/feed/h68_feed2") }
        })),
    )
    .await;
    let h68_c2 = c_h68_2["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h68_c1}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h68_c2}/sync"), Some(&cookie_member), None).await;
    assert_eq!(st, StatusCode::OK);
    // Sync matching mask + overlapping tx onto h68_c2 so the pair is merge-eligible
    feeds.lock().unwrap().insert(
        "h68_feed2".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h68-2",
                "name": "H68 Joint 6868",
                "currency": "USD",
                "balance": "800.00",
                "balance-date": 1739577600,
                "org": { "name": "OakBank", "domain": "oakbank.example" },
                "transactions": [
                    { "id": "h68-f2-t1", "posted": 1739404800, "amount": "-55.00", "description": "OAK BISTRO" }
                ]
            }]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h68_c2}/sync"), Some(&cookie_member), None).await;
    assert_eq!(st, StatusCode::OK);
    let (h68_a1, h68_tx1, h68_a2, h68_tx2): (String, String, String, String) = {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let a1: String = conn.query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h68_c1], |r| r.get(0)).unwrap();
        let a2: String = conn.query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h68_c2], |r| r.get(0)).unwrap();
        let t1: String = conn.query_row("SELECT id FROM transactions WHERE account_id = ?1 AND raw_name = 'OAK BISTRO'", [&a1], |r| r.get(0)).unwrap();
        let t2: String = conn.query_row("SELECT id FROM transactions WHERE account_id = ?1 AND raw_name = 'OAK BISTRO'", [&a2], |r| r.get(0)).unwrap();
        (a1, t1, a2, t2)
    };
    let (st, _, h68_tag) = send_json(
        &app,
        Method::POST,
        "/api/v1/tags",
        Some(&cookie_member),
        Some(json!({ "name": "h68-dinner", "color": "#f59e0b" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let h68_tag_id = h68_tag["id"].as_str().unwrap().to_string();

    // 1. Alex marks primary tx reviewed while notes & tags are empty (creates active op_log entry on surviving tx!)
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/transactions/{h68_tx1}"),
        Some(&cookie_admin),
        Some(json!({ "is_reviewed": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    // 2. Sam adds note and tag to duplicate tx
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/transactions/{h68_tx2}"),
        Some(&cookie_member),
        Some(json!({ "notes": "Sam's anniversary dinner", "tag_ids": [h68_tag_id] })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    // 3. Merge h68_a2 into h68_a1
    let (st, _, dups_h68) = send_json(&app, Method::GET, "/api/v1/accounts/duplicates", Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h68_rev = dups_h68
        .as_array()
        .unwrap()
        .iter()
        .find(|d| {
            d["primary_account_id"].as_str() == Some(h68_a1.as_str())
                && d["duplicate_account_id"].as_str() == Some(h68_a2.as_str())
        })
        .and_then(|d| d["merge_revision"].as_str())
        .expect("H68 duplicate suggestion must exist")
        .to_string();
    let (st, _, merge_h68) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts/merge-duplicate",
        Some(&cookie_admin),
        Some(json!({
            "primary_account_id": h68_a1,
            "duplicate_account_id": h68_a2,
            "merge_revision": h68_rev
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "H68 merge failed: {merge_h68}");

    // 4. Alex invokes Undo -> pre-merge snapshot for h68_tx1 was invalidated, so Sam's note & tag MUST survive!
    let (st, _, _) = send_json(&app, Method::POST, "/api/v1/undo", Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (surviving_notes, surviving_tag_count): (String, i64) = {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let notes: String = conn
            .query_row("SELECT notes FROM transactions WHERE id = ?1", [&h68_tx1], |r| r.get(0))
            .unwrap();
        let tc: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM transaction_tags WHERE transaction_id = ?1 AND tag_id = ?2",
                rusqlite::params![&h68_tx1, &h68_tag_id],
                |r| r.get(0),
            )
            .unwrap();
        (notes, tc)
    };
    assert_eq!(surviving_notes, "Sam's anniversary dinner", "H68: pre-merge Undo must not erase preserved duplicate note");
    assert_eq!(surviving_tag_count, 1, "H68: pre-merge Undo must not erase preserved duplicate tag");

    // --- M49: Manual duplicate suggestions use char count (>= 4), not UTF-8 byte length ---
    {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let admin_id: String = conn
            .query_row("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let now = "2026-04-02T12:00:00Z";
        conn.execute(
            "INSERT INTO connections (id, owner_user_id, connector_kind, display_name, status, config_json, created_at, updated_at)
             VALUES ('c-m49-1', ?1, 'simplefin', 'M49 C1', 'healthy', '{}', ?2, ?2),
                    ('c-m49-2', ?1, 'simplefin', 'M49 C2', 'healthy', '{}', ?2, ?2)",
            rusqlite::params![&admin_id, now],
        )
        .unwrap();
        // 2-character CJK label `預金` (6 UTF-8 bytes, 2 chars), same institution + mask,
        // substantially different balances, and 0 overlapping transactions -> MUST NOT suggest merge!
        conn.execute(
            "INSERT INTO accounts (id, connection_id, external_id, owner_user_id, visibility, name, provider_name, account_type, institution_name, mask, currency, current_balance_cents, is_hidden, created_at, updated_at)
             VALUES ('a-m49-1', 'c-m49-1', 'e-m49-1', ?1, 'shared', '預金 4949', '預金 4949', 'checking', 'M49Bank', '4949', 'USD', 100000, 0, ?2, ?2),
                    ('a-m49-2', 'c-m49-2', 'e-m49-2', ?1, 'shared', '預金 4949', '預金 4949', 'checking', 'M49Bank', '4949', 'USD', 900000, 0, ?2, ?2)",
            rusqlite::params![&admin_id, now],
        )
        .unwrap();
    }
    let (st, _, m49_dups) = send_json(&app, Method::GET, "/api/v1/accounts/duplicates", Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let m49_suggested = m49_dups
        .as_array()
        .unwrap()
        .iter()
        .any(|d| d["primary_account_id"].as_str() == Some("a-m49-1") || d["duplicate_account_id"].as_str() == Some("a-m49-1"));
    assert!(!m49_suggested, "M49: 2-char Unicode label `預金` must not pass the 4-char suggestion threshold: {m49_dups}");

    server_handle.abort();
}

#[tokio::test]
async fn test_astra_round14_h69_to_h71() {
    use hearth_connectors::reconcile::{apply_reconciliation_to_db, ReconcileConfig};
    use hearth_connectors::ConnectorTransaction;

    let (state, app, cookie_admin, cookie_member) = setup_household_with_two_users().await;
    let feeds: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let (base_url, server_handle) = start_fake_simplefin(Arc::clone(&feeds)).await;

    // --- H69: Deleted, explicitly separated private account retains updated provider label across ID rotation ---
    feeds.lock().unwrap().insert(
        "h69_primary".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h69-p1",
                "name": "Everyday Checking",
                "currency": "USD",
                "balance": "1600.00",
                "balance-date": 1739577600,
                "org": { "name": "CreekBank", "domain": "creekbank.example" },
                "transactions": [
                    { "id": "h69-p-t1", "posted": 1739404800, "amount": "-12.00", "description": "CREEK CAFE" },
                    { "id": "h69-p-t2", "posted": 1739491200, "amount": "-24.00", "description": "CREEK MARKET" }
                ]
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "h69_secondary".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h69-s1",
                "name": "Personal Spending",
                "currency": "USD",
                "balance": "1600.00",
                "balance-date": 1739577600,
                "org": { "name": "CreekBank", "domain": "creekbank.example" },
                "transactions": [
                    { "id": "h69-s-t1", "posted": 1739404800, "amount": "-12.00", "description": "CREEK CAFE" },
                    { "id": "h69-s-t2", "posted": 1739491200, "amount": "-24.00", "description": "CREEK MARKET" }
                ]
            }]
        }),
    );
    let (_, _, c_h69_p) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H69 Primary",
            "credentials": { "access_url": format!("{base_url}/feed/h69_primary") }
        })),
    )
    .await;
    let h69_p_conn = c_h69_p["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h69_p_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h69_p_acct: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h69_p_conn], |r| r.get(0))
        .unwrap();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h69_p_acct}"),
        Some(&cookie_admin),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (_, _, c_h69_s) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H69 Secondary",
            "credentials": { "access_url": format!("{base_url}/feed/h69_secondary") }
        })),
    )
    .await;
    let h69_s_conn = c_h69_s["id"].as_str().unwrap().to_string();
    let (st, _, s_res) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h69_s_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(s_res["deduplicated_accounts"].as_u64(), Some(1));

    // Separate the secondary link and sync to materialize its private account
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{h69_s_conn}/links/separate"),
        Some(&cookie_admin),
        Some(json!({ "external_id": "sf-h69-s1" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h69_s_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h69_s_acct: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h69_s_conn], |r| r.get(0))
        .unwrap();

    // Provider renames it to "Travel Cash" retaining sf-h69-s1, sync again
    feeds.lock().unwrap().insert(
        "h69_secondary".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h69-s1",
                "name": "Travel Cash",
                "currency": "USD",
                "balance": "1600.00",
                "balance-date": 1739664000,
                "org": { "name": "CreekBank", "domain": "creekbank.example" },
                "transactions": []
            }]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h69_s_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);

    // Delete the separated private account, then rotate its external ID keeping "Travel Cash" with only new tx
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/accounts/{h69_s_acct}"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (marker_reason, marker_name): (String, String) = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row(
            "SELECT match_reason, source_name FROM connection_account_links WHERE connection_id = ?1 AND external_id = 'sf-h69-s1'",
            [&h69_s_conn],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(marker_reason, "user_separated_private");
    assert_eq!(marker_name, "Travel Cash", "H69: deletion upsert must refresh source_name on conflict");

    feeds.lock().unwrap().insert(
        "h69_secondary".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h69-s2-rotated",
                "name": "Travel Cash",
                "currency": "USD",
                "balance": "1520.00",
                "balance-date": 1739750400,
                "org": { "name": "CreekBank", "domain": "creekbank.example" },
                "transactions": [
                    { "id": "h69-s-t3", "posted": 1739750400, "amount": "-80.00", "description": "SECRET TRAVEL CASH TX" }
                ]
            }]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h69_s_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, member_txs_h69) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_member), None).await;
    assert!(
        !member_txs_h69.to_string().contains("SECRET TRAVEL CASH TX"),
        "H69: deleted separated private account rotated under updated name must stay invisible to member: {member_txs_h69}"
    );

    // --- H70: Maximum-cardinality settlement assignment preserves BOTH P1->B and P2->C in both orders ---
    for (suffix, b_first) in [("bc", true), ("cb", false)] {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let admin_id: String = conn
            .query_row("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let acct_id = format!("a-h70-{suffix}");
        let now = "2026-04-03T12:00:00Z";
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, account_type, institution_name, currency, current_balance_cents, is_hidden, created_at, updated_at)
             VALUES (?1, ?2, 'shared', 'H70 Card', 'credit', 'Chase', 'USD', -2250, 0, ?3, ?3)",
            rusqlite::params![&acct_id, &admin_id, now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, is_pending, is_reviewed, is_hidden, is_transfer, user_locked_category, created_at, updated_at)
             VALUES (?1, ?2, 'plaid-h70-p1', 'fp-h70-p1', '2026-04-01', -1250, 'USD', 'CORNER CAFE', 'Corner Cafe', 'P1 note 12.50', 1, 1, 0, 0, 0, ?3, ?3),
                    (?4, ?2, 'plaid-h70-p2', 'fp-h70-p2', '2026-04-02', -1000, 'USD', 'CORNER CAFE', 'Corner Cafe', 'P2 note 10.00', 1, 1, 0, 0, 0, ?3, ?3)",
            rusqlite::params![
                format!("t-h70-p1-{suffix}"),
                &acct_id,
                now,
                format!("t-h70-p2-{suffix}"),
            ],
        )
        .unwrap();

        let tx_b = ConnectorTransaction {
            external_id: Some("plaid-h70-b".to_string()),
            account_external_id: "plaid-acct-h70".to_string(),
            posted_date: "2026-04-02".to_string(),
            authorized_date: None,
            amount_cents: -1250,
            currency: "USD".to_string(),
            raw_name: "CORNER CAFE".to_string(),
            merchant_name: "Corner Cafe".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        };
        let tx_c = ConnectorTransaction {
            external_id: Some("plaid-h70-c".to_string()),
            account_external_id: "plaid-acct-h70".to_string(),
            posted_date: "2026-04-03".to_string(),
            authorized_date: None,
            amount_cents: -1000,
            currency: "USD".to_string(),
            raw_name: "CORNER CAFE".to_string(),
            merchant_name: "Corner Cafe".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        };
        let incoming = if b_first { vec![tx_b, tx_c] } else { vec![tx_c, tx_b] };
        let removed = vec!["plaid-h70-p1".to_string(), "plaid-h70-p2".to_string()];
        let summary = apply_reconciliation_to_db(conn, &acct_id, &incoming, &removed, &ReconcileConfig::default()).unwrap();
        assert_eq!(summary.promoted_pending, 2, "H70 ({suffix}): BOTH P1 and P2 must promote: {summary:?}");
        assert_eq!(summary.inserted, 0, "H70 ({suffix}): zero inserts expected");
        assert_eq!(summary.removed, 0, "H70 ({suffix}): zero removals expected");

        let rows: Vec<(Option<String>, i64, String)> = conn
            .prepare("SELECT external_id, amount_cents, notes FROM transactions WHERE account_id = ?1 ORDER BY external_id ASC")
            .unwrap()
            .query_map([&acct_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            rows,
            vec![
                (Some("plaid-h70-b".to_string()), -1250, "P1 note 12.50".to_string()),
                (Some("plaid-h70-c".to_string()), -1000, "P2 note 10.00".to_string()),
            ],
            "H70 ({suffix}): P1->B and P2->C must both preserve annotations regardless of order: {rows:?}"
        );
    }

    // --- H71 (A & B): Pre-merge Undo cannot erase shared identical tag OR delete merged manual tx ---
    feeds.lock().unwrap().insert(
        "h71_feed1".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h71-1",
                "name": "H71 Joint 7171",
                "currency": "USD",
                "balance": "1000.00",
                "balance-date": 1739577600,
                "org": { "name": "PineBank", "domain": "pinebank.example" },
                "transactions": [
                    { "id": "h71-f1-t1", "posted": 1739404800, "amount": "-30.00", "description": "PINE COFFEE" }
                ]
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "h71_feed2".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h71-2",
                "name": "Pine Checking",
                "currency": "USD",
                "balance": "1000.00",
                "balance-date": 1739577600,
                "org": { "name": "PineBank", "domain": "pinebank.example" },
                "transactions": [
                    { "id": "h71-f2-t0", "posted": 1739318400, "amount": "-2.00", "description": "PINE FEE" }
                ]
            }]
        }),
    );
    let (_, _, c_h71_1) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H71 Feed 1",
            "credentials": { "access_url": format!("{base_url}/feed/h71_feed1") }
        })),
    )
    .await;
    let h71_c1 = c_h71_1["id"].as_str().unwrap().to_string();
    let (_, _, c_h71_2) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_member),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H71 Feed 2",
            "credentials": { "access_url": format!("{base_url}/feed/h71_feed2") }
        })),
    )
    .await;
    let h71_c2 = c_h71_2["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h71_c1}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h71_c2}/sync"), Some(&cookie_member), None).await;
    assert_eq!(st, StatusCode::OK);
    let h71_a1: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h71_c1], |r| r.get(0))
        .unwrap();
    let h71_a2: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h71_c2], |r| r.get(0))
        .unwrap();

    // Reproduction B setup: Alex manually creates a transaction on primary h71_a1 matching a synced tx on h71_a2
    let (st, _, created_manual) = send_json(
        &app,
        Method::POST,
        "/api/v1/transactions",
        Some(&cookie_admin),
        Some(json!({
            "account_id": h71_a1,
            "posted_date": "2025-02-14",
            "amount_cents": -4500,
            "merchant_name": "PINE BAKERY"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "H71 manual tx create failed: {created_manual}");
    let h71_manual_tx_id = created_manual["id"].as_str().unwrap().to_string();

    // Sync matching mask + BOTH overlapping transactions onto h71_c2
    feeds.lock().unwrap().insert(
        "h71_feed2".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h71-2",
                "name": "H71 Joint 7171",
                "currency": "USD",
                "balance": "1000.00",
                "balance-date": 1739577600,
                "org": { "name": "PineBank", "domain": "pinebank.example" },
                "transactions": [
                    { "id": "h71-f2-t1", "posted": 1739404800, "amount": "-30.00", "description": "PINE COFFEE" },
                    { "id": "h71-f2-t2", "posted": 1739491200, "amount": "-45.00", "description": "PINE BAKERY" }
                ]
            }]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h71_c2}/sync"), Some(&cookie_member), None).await;
    assert_eq!(st, StatusCode::OK);

    // Reproduction A setup: Alex adds tag to primary PINE COFFEE; Sam independently adds IDENTICAL tag to duplicate PINE COFFEE
    let (st, _, shared_tag) = send_json(
        &app,
        Method::POST,
        "/api/v1/tags",
        Some(&cookie_admin),
        Some(json!({ "name": "h71-shared-tag", "color": "#38bdf8" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let h71_tag_id = shared_tag["id"].as_str().unwrap().to_string();
    let (h71_coffee_prim, h71_coffee_dup): (String, String) = {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let p: String = conn.query_row("SELECT id FROM transactions WHERE account_id = ?1 AND raw_name = 'PINE COFFEE'", [&h71_a1], |r| r.get(0)).unwrap();
        let d: String = conn.query_row("SELECT id FROM transactions WHERE account_id = ?1 AND raw_name = 'PINE COFFEE'", [&h71_a2], |r| r.get(0)).unwrap();
        (p, d)
    };
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/transactions/{h71_coffee_prim}"),
        Some(&cookie_admin),
        Some(json!({ "tag_ids": [h71_tag_id] })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/transactions/{h71_coffee_dup}"),
        Some(&cookie_member),
        Some(json!({ "tag_ids": [h71_tag_id] })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Merge h71_a2 into h71_a1 (neither surviving row needs field changes, yet BOTH absorbed duplicates!)
    let (st, _, dups_h71) = send_json(&app, Method::GET, "/api/v1/accounts/duplicates", Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h71_rev = dups_h71
        .as_array()
        .unwrap()
        .iter()
        .find(|d| {
            d["primary_account_id"].as_str() == Some(h71_a1.as_str())
                && d["duplicate_account_id"].as_str() == Some(h71_a2.as_str())
        })
        .and_then(|d| d["merge_revision"].as_str())
        .expect("H71 duplicate suggestion must exist")
        .to_string();
    let (st, _, merge_h71) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts/merge-duplicate",
        Some(&cookie_admin),
        Some(json!({
            "primary_account_id": h71_a1,
            "duplicate_account_id": h71_a2,
            "merge_revision": h71_rev
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "H71 merge failed: {merge_h71}");

    // Alex calls Undo TWICE -> NEITHER the shared tag on PINE COFFEE NOR the merged manual PINE BAKERY may be undone/deleted!
    for _ in 0..2 {
        let (st, _, _) = send_json(&app, Method::POST, "/api/v1/undo", Some(&cookie_admin), None).await;
        assert_eq!(st, StatusCode::OK);
    }
    let (tag_still_present, manual_still_present): (i64, i64) = {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let tc: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM transaction_tags WHERE transaction_id = ?1 AND tag_id = ?2",
                rusqlite::params![&h71_coffee_prim, &h71_tag_id],
                |r| r.get(0),
            )
            .unwrap();
        let mc: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM transactions WHERE id = ?1",
                [&h71_manual_tx_id],
                |r| r.get(0),
            )
            .unwrap();
        (tc, mc)
    };
    assert_eq!(tag_still_present, 1, "H71-A: pre-merge Undo must not remove identical shared tag");
    assert_eq!(manual_still_present, 1, "H71-B: pre-merge Undo must not delete merged manual surviving transaction");

    server_handle.abort();
}

#[tokio::test]
async fn test_astra_round15_h72_to_h75() {
    use hearth_connectors::reconcile::{apply_reconciliation_to_db, ReconcileConfig};
    use hearth_connectors::ConnectorTransaction;

    let (state, app, cookie_admin, cookie_member) = setup_household_with_two_users().await;
    let feeds: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let (base_url, server_handle) = start_fake_simplefin(Arc::clone(&feeds)).await;

    // --- H72: Maximum-cardinality overlap counting protects private accounts from greedy undercount ---
    feeds.lock().unwrap().insert(
        "h72_primary".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h72-p1",
                "name": "Primary Ledger",
                "currency": "USD",
                "balance": "1200.00",
                "balance-date": 1739577600,
                "org": { "name": "TransitBank", "domain": "transitbank.example" },
                "transactions": [
                    { "id": "h72-p-1", "posted": 1739491200, "amount": "-8.50", "description": "Metro Coffee" },
                    { "id": "h72-p-2", "posted": 1739491200, "amount": "-8.50", "description": "Metro Transit" }
                ]
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "h72_secondary".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h72-s1",
                "name": "Secondary Alias",
                "currency": "USD",
                "balance": "1200.00",
                "balance-date": 1739577600,
                "org": { "name": "TransitBank", "domain": "transitbank.example" },
                "transactions": [
                    { "id": "h72-s-1", "posted": 1739491200, "amount": "-8.50", "description": "Metro" },
                    { "id": "h72-s-2", "posted": 1739491200, "amount": "-8.50", "description": "Metro Coffee" }
                ]
            }]
        }),
    );
    let (_, _, c_h72_p) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H72 Primary",
            "credentials": { "access_url": format!("{base_url}/feed/h72_primary") }
        })),
    )
    .await;
    let h72_p_conn = c_h72_p["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h72_p_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h72_p_acct: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h72_p_conn], |r| r.get(0))
        .unwrap();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h72_p_acct}"),
        Some(&cookie_admin),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (_, _, c_h72_s) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H72 Secondary",
            "credentials": { "access_url": format!("{base_url}/feed/h72_secondary") }
        })),
    )
    .await;
    let h72_s_conn = c_h72_s["id"].as_str().unwrap().to_string();
    let (st, _, sync_h72) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h72_s_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        sync_h72["deduplicated_accounts"].as_u64(),
        Some(1),
        "H72: max-card overlap counting must find 2 overlaps and deduplicate private account: {sync_h72}"
    );
    let (_, _, member_accts_h72) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_member), None).await;
    assert!(
        !member_accts_h72.to_string().contains("Secondary Alias"),
        "H72: secondary feed must not leak private account as Shared: {member_accts_h72}"
    );

    // --- H73: Unbound pending rows (after feed promotion, empty removed list) still get optimal settlement ---
    for (suffix, b_first) in [("bc", true), ("cb", false)] {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let admin_id: String = conn
            .query_row("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let acct_id = format!("a-h73-{suffix}");
        let now = "2026-04-03T12:00:00Z";
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, account_type, institution_name, currency, current_balance_cents, is_hidden, created_at, updated_at)
             VALUES (?1, ?2, 'shared', 'H73 Card', 'credit', 'Chase', 'USD', -2250, 0, ?3, ?3)",
            rusqlite::params![&acct_id, &admin_id, now],
        )
        .unwrap();
        // Both pending rows have external_id = NULL (as occurs after feed promotion)
        conn.execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, is_pending, is_reviewed, is_hidden, is_transfer, user_locked_category, created_at, updated_at)
             VALUES (?1, ?2, NULL, 'fp-h73-p1', '2026-04-01', -1250, 'USD', 'CORNER CAFE', 'Corner Cafe', 'H73 P1 12.50', 1, 1, 0, 0, 0, ?3, ?3),
                    (?4, ?2, NULL, 'fp-h73-p2', '2026-04-02', -1000, 'USD', 'CORNER CAFE', 'Corner Cafe', 'H73 P2 10.00', 1, 1, 0, 0, 0, ?3, ?3)",
            rusqlite::params![
                format!("t-h73-p1-{suffix}"),
                &acct_id,
                now,
                format!("t-h73-p2-{suffix}"),
            ],
        )
        .unwrap();

        let tx_b = ConnectorTransaction {
            external_id: Some("sfin-h73-b".to_string()),
            account_external_id: "sfin-acct-h73".to_string(),
            posted_date: "2026-04-02".to_string(),
            authorized_date: None,
            amount_cents: -1250,
            currency: "USD".to_string(),
            raw_name: "CORNER CAFE".to_string(),
            merchant_name: "Corner Cafe".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        };
        let tx_c = ConnectorTransaction {
            external_id: Some("sfin-h73-c".to_string()),
            account_external_id: "sfin-acct-h73".to_string(),
            posted_date: "2026-04-03".to_string(),
            authorized_date: None,
            amount_cents: -1000,
            currency: "USD".to_string(),
            raw_name: "CORNER CAFE".to_string(),
            merchant_name: "Corner Cafe".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        };
        let incoming = if b_first { vec![tx_b, tx_c] } else { vec![tx_c, tx_b] };
        let summary = apply_reconciliation_to_db(conn, &acct_id, &incoming, &[], &ReconcileConfig::default()).unwrap();
        assert_eq!(summary.promoted_pending, 2, "H73 ({suffix}): BOTH unbound pending rows must promote: {summary:?}");
        assert_eq!(summary.inserted, 0, "H73 ({suffix}): zero duplicate inserts expected");
        let rows: Vec<(Option<String>, i64, String)> = conn
            .prepare("SELECT external_id, amount_cents, notes FROM transactions WHERE account_id = ?1 ORDER BY external_id ASC")
            .unwrap()
            .query_map([&acct_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            rows,
            vec![
                (Some("sfin-h73-b".to_string()), -1250, "H73 P1 12.50".to_string()),
                (Some("sfin-h73-c".to_string()), -1000, "H73 P2 10.00".to_string()),
            ],
            "H73 ({suffix}): P1->B and P2->C must both preserve annotations with empty removed list: {rows:?}"
        );
    }

    // --- H74: Historical backfill [Metro, Metro Coffee] vs [Metro Coffee, Metro] inserts ZERO duplicates ---
    for (suffix, fuzzy_first) in [("fm", true), ("mf", false)] {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let admin_id: String = conn
            .query_row("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let acct_id = format!("a-h74-{suffix}");
        let now = "2026-04-02T12:00:00Z";
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, account_type, institution_name, currency, current_balance_cents, is_hidden, created_at, updated_at)
             VALUES (?1, ?2, 'shared', 'H74 Checking', 'checking', 'Chase', 'USD', 50000, 0, ?3, ?3)",
            rusqlite::params![&acct_id, &admin_id, now],
        )
        .unwrap();
        // Metro Coffee is newer than Metro Transit so greedy query order visits Metro Coffee first
        conn.execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, is_pending, is_reviewed, is_hidden, is_transfer, user_locked_category, created_at, updated_at)
             VALUES (?1, ?2, NULL, 'fp-h74-coffee', '2026-04-02', -850, 'USD', 'Metro Coffee', 'Metro Coffee', 'coffee note', 0, 1, 0, 0, 0, '2026-04-02T12:05:00Z', '2026-04-02T12:05:00Z'),
                    (?3, ?2, NULL, 'fp-h74-transit', '2026-04-02', -850, 'USD', 'Metro Transit', 'Metro Transit', 'transit note', 0, 1, 0, 0, 0, '2026-04-02T12:00:00Z', '2026-04-02T12:00:00Z')",
            rusqlite::params![
                format!("t-h74-coffee-{suffix}"),
                &acct_id,
                format!("t-h74-transit-{suffix}"),
            ],
        )
        .unwrap();

        let tx_metro = ConnectorTransaction {
            external_id: Some("h74-ext-metro".to_string()),
            account_external_id: "h74-acct".to_string(),
            posted_date: "2026-04-02".to_string(),
            authorized_date: None,
            amount_cents: -850,
            currency: "USD".to_string(),
            raw_name: "Metro".to_string(),
            merchant_name: "Metro".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        };
        let tx_coffee = ConnectorTransaction {
            external_id: Some("h74-ext-coffee".to_string()),
            account_external_id: "h74-acct".to_string(),
            posted_date: "2026-04-02".to_string(),
            authorized_date: None,
            amount_cents: -850,
            currency: "USD".to_string(),
            raw_name: "Metro Coffee".to_string(),
            merchant_name: "Metro Coffee".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        };
        let incoming = if fuzzy_first {
            vec![tx_metro, tx_coffee]
        } else {
            vec![tx_coffee, tx_metro]
        };
        let summary = apply_reconciliation_to_db(conn, &acct_id, &incoming, &[], &ReconcileConfig::default()).unwrap();
        assert_eq!(summary.inserted, 0, "H74 ({suffix}): backfill must insert zero duplicates: {summary:?}");
        assert_eq!(summary.skipped_duplicates, 2, "H74 ({suffix}): both historical rows must match");
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM transactions WHERE account_id = ?1", [&acct_id], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 2, "H74 ({suffix}): exactly 2 rows must remain in ledger");
    }

    // --- H75: Undo after promoted-feed backfill reconciles edits without duplicating deleted purchase ---
    feeds.lock().unwrap().insert(
        "h75_feed_a".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h75-a",
                "name": "H75 Joint Checking 7575",
                "currency": "USD",
                "balance": "1000.00",
                "balance-date": 1739577600,
                "org": { "name": "CedarBank", "domain": "cedarbank.example" },
                "transactions": [
                    { "id": "h75-a-t1", "posted": 1739491200, "amount": "-27.50", "description": "CEDAR ROASTERS" }
                ]
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "h75_feed_b".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h75-b",
                "name": "H75 Joint Checking 7575",
                "currency": "USD",
                "balance": "1000.00",
                "balance-date": 1739577600,
                "org": { "name": "CedarBank", "domain": "cedarbank.example" },
                "transactions": [
                    { "id": "h75-b-t1", "posted": 1739491200, "amount": "-27.50", "description": "CEDAR ROASTERS" }
                ]
            }]
        }),
    );
    let (_, _, c_h75_a) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H75 Feed A",
            "credentials": { "access_url": format!("{base_url}/feed/h75_feed_a") }
        })),
    )
    .await;
    let h75_ca = c_h75_a["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h75_ca}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, c_h75_b) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_member),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H75 Feed B",
            "credentials": { "access_url": format!("{base_url}/feed/h75_feed_b") }
        })),
    )
    .await;
    let h75_cb = c_h75_b["id"].as_str().unwrap().to_string();
    let (st, _, sync_b1) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h75_cb}/sync"), Some(&cookie_member), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(sync_b1["deduplicated_accounts"].as_u64(), Some(1));

    let (h75_acct, h75_tx_a): (String, String) = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row(
            "SELECT t.account_id, t.id FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE a.connection_id = ?1",
            [&h75_ca],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    // Annotate and delete on primary feed A
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/transactions/{h75_tx_a}"),
        Some(&cookie_admin),
        Some(json!({ "notes": "beans for espresso" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/transactions/{h75_tx_a}"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    // Disconnect A -> promotes B, then sync B (reimports purchase under B's provider ID `h75-b-t1`)
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/connections/{h75_ca}"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h75_cb}/sync"), Some(&cookie_member), None).await;
    assert_eq!(st, StatusCode::OK);
    // Now Alex invokes Undo -> MUST reconcile edits onto B's single row without duplicating!
    let (st, _, _) = send_json(&app, Method::POST, "/api/v1/undo", Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h75_rows: Vec<(Option<String>, String)> = {
        let db = state.lock_db().unwrap();
        let mut stmt = db
            .conn()
            .prepare("SELECT external_id, notes FROM transactions WHERE account_id = ?1")
            .unwrap();
        stmt.query_map([&h75_acct], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    };
    assert_eq!(
        h75_rows,
        vec![(Some("h75-b-t1".to_string()), "beans for espresso".to_string())],
        "H75: Undo after promoted-feed reimport must reconcile onto single row without duplicating: {h75_rows:?}"
    );

    server_handle.abort();
}

#[tokio::test]
async fn test_astra_round16_h76_to_h80() {
    use hearth_connectors::reconcile::{apply_reconciliation_to_db, ReconcileConfig};
    use hearth_connectors::ConnectorTransaction;

    let (state, app, cookie_admin, cookie_member) = setup_household_with_two_users().await;
    let feeds: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let (base_url, server_handle) = start_fake_simplefin(Arc::clone(&feeds)).await;

    // --- H76 (A & B): Undo must NOT collapse two pre-existing manual OR distinct synced purchases ---
    let (st, _, manual_acct) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts",
        Some(&cookie_admin),
        Some(json!({
            "name": "H76 Manual Checking",
            "account_type": "checking",
            "institution_name": "ManualBank",
            "currency": "USD",
            "current_balance_cents": 50000
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let h76_manual_acct = manual_acct["id"].as_str().unwrap().to_string();
    let (st, _, m_tx1) = send_json(
        &app,
        Method::POST,
        "/api/v1/transactions",
        Some(&cookie_admin),
        Some(json!({
            "account_id": h76_manual_acct,
            "posted_date": "2026-04-01",
            "amount_cents": -1500,
            "merchant_name": "Corner Bakery",
            "notes": "first pastry"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let m_tx1_id = m_tx1["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/transactions",
        Some(&cookie_admin),
        Some(json!({
            "account_id": h76_manual_acct,
            "posted_date": "2026-04-01",
            "amount_cents": -1500,
            "merchant_name": "Corner Bakery"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    // Delete annotated manual tx1 and immediately Undo -> BOTH manual transactions must survive!
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/transactions/{m_tx1_id}"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(&app, Method::POST, "/api/v1/undo", Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let manual_count: i64 = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT COUNT(*) FROM transactions WHERE account_id = ?1", [&h76_manual_acct], |r| r.get(0))
        .unwrap();
    assert_eq!(manual_count, 2, "H76-A: Undo must restore deleted manual tx without collapsing sibling manual tx");

    // H76-B: Two distinct synced bank purchases with same date/amount/merchant, delete one & Undo immediately
    feeds.lock().unwrap().insert(
        "h76_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h76",
                "name": "H76 Synced 7676",
                "currency": "USD",
                "balance": "500.00",
                "balance-date": 1739577600,
                "org": { "name": "H76Bank", "domain": "h76bank.example" },
                "transactions": [
                    { "id": "h76-bank-1", "posted": 1739491200, "amount": "-6.00", "description": "DAILY COFFEE" },
                    { "id": "h76-bank-2", "posted": 1739491200, "amount": "-6.00", "description": "DAILY COFFEE" }
                ]
            }]
        }),
    );
    let (_, _, c_h76) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H76 Feed",
            "credentials": { "access_url": format!("{base_url}/feed/h76_feed") }
        })),
    )
    .await;
    let h76_conn = c_h76["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h76_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (h76_acct, h76_tx1): (String, String) = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row(
            "SELECT t.account_id, t.id FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE a.connection_id = ?1 AND t.external_id = 'h76-bank-1'",
            [&h76_conn],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/transactions/{h76_tx1}"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(&app, Method::POST, "/api/v1/undo", Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let synced_count: i64 = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT COUNT(*) FROM transactions WHERE account_id = ?1", [&h76_acct], |r| r.get(0))
        .unwrap();
    assert_eq!(synced_count, 2, "H76-B: Undo must restore deleted bank purchase without collapsing distinct sibling bank purchase");

    // --- H77: Same-batch provider rename + new external ID preserves Private visibility in BOTH batch orders ---
    for (suffix, new_first) in [("no", true), ("on", false)] {
        let feed_key = format!("h77_feed_{suffix}");
        let orig_ext = format!("sf-h77-orig-{suffix}");
        let new_ext = format!("sf-h77-new-{suffix}");
        let inst_name = format!("H77Bank{suffix}");
        feeds.lock().unwrap().insert(
            feed_key.clone(),
            json!({
                "errors": [],
                "accounts": [{
                    "id": orig_ext,
                    "name": "Everyday Checking",
                    "currency": "USD",
                    "balance": "1500.00",
                    "balance-date": 1739577600,
                    "org": { "name": inst_name, "domain": format!("{inst_name}.example") },
                    "transactions": []
                }]
            }),
        );
        let (_, _, c_h77) = send_json(
            &app,
            Method::POST,
            "/api/v1/connections",
            Some(&cookie_admin),
            Some(json!({
                "connector_kind": "simplefin",
                "display_name": format!("H77 Feed {suffix}"),
                "credentials": { "access_url": format!("{base_url}/feed/{feed_key}") }
            })),
        )
        .await;
        let h77_conn = c_h77["id"].as_str().unwrap().to_string();
        let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h77_conn}/sync"), Some(&cookie_admin), None).await;
        assert_eq!(st, StatusCode::OK);
        let h77_acct: String = state
            .lock_db()
            .unwrap()
            .conn()
            .query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h77_conn], |r| r.get(0))
            .unwrap();
        let (st, _, _) = send_json(
            &app,
            Method::PATCH,
            &format!("/api/v1/accounts/{h77_acct}"),
            Some(&cookie_admin),
            Some(json!({ "visibility": "private" })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);

        let renamed_old = json!({
            "id": orig_ext,
            "name": "Personal Spending",
            "currency": "USD",
            "balance": "1500.00",
            "balance-date": 1739664000,
            "org": { "name": inst_name, "domain": format!("{inst_name}.example") },
            "transactions": []
        });
        let secret_desc = format!("H77 SAME BATCH SECRET {suffix}");
        let rotated_new = json!({
            "id": new_ext,
            "name": "Personal Spending",
            "currency": "USD",
            "balance": "1400.00",
            "balance-date": 1739664000,
            "org": { "name": inst_name, "domain": format!("{inst_name}.example") },
            "transactions": [{
                "id": format!("h77-tx-new-{suffix}"),
                "posted": 1739664000,
                "amount": "-100.00",
                "description": secret_desc
            }]
        });
        let accounts_arr = if new_first {
            vec![rotated_new, renamed_old]
        } else {
            vec![renamed_old, rotated_new]
        };
        feeds.lock().unwrap().insert(feed_key, json!({ "errors": [], "accounts": accounts_arr }));
        let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h77_conn}/sync"), Some(&cookie_admin), None).await;
        assert_eq!(st, StatusCode::OK);
        let (_, _, member_txs_h77) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_member), None).await;
        assert!(
            !member_txs_h77.to_string().contains(&secret_desc),
            "H77 ({suffix}): same-batch rename + new ID must keep new private tx invisible to member: {member_txs_h77}"
        );
    }

    // --- H78: Mixed unbound pending (-$8) + removed pending P (-$10) gets complete settlement in BOTH orders ---
    for (suffix, small_first) in [("sc", true), ("cs", false)] {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let admin_id: String = conn
            .query_row("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let acct_id = format!("a-h78-{suffix}");
        let now = "2026-04-02T12:00:00Z";
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, account_type, institution_name, currency, current_balance_cents, is_hidden, created_at, updated_at)
             VALUES (?1, ?2, 'shared', 'H78 Card', 'credit', 'Chase', 'USD', -2250, 0, ?3, ?3)",
            rusqlite::params![&acct_id, &admin_id, now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, is_pending, is_reviewed, is_hidden, is_transfer, user_locked_category, created_at, updated_at)
             VALUES (?1, ?2, NULL, 'fp-h78-u', '2026-04-01', -800, 'USD', 'CORNER CAFE', 'Corner Cafe', 'unbound -8 note', 1, 1, 0, 0, 0, ?3, ?3),
                    (?4, ?2, 'plaid-h78-p', 'fp-h78-p', '2026-04-01', -1000, 'USD', 'CORNER CAFE', 'Corner Cafe', 'removed P -10 note', 1, 1, 0, 0, 0, ?3, ?3)",
            rusqlite::params![
                format!("t-h78-u-{suffix}"),
                &acct_id,
                now,
                format!("t-h78-p-{suffix}"),
            ],
        )
        .unwrap();

        let tx_10 = ConnectorTransaction {
            external_id: Some("plaid-h78-post-10".to_string()),
            account_external_id: "plaid-acct-h78".to_string(),
            posted_date: "2026-04-02".to_string(),
            authorized_date: None,
            amount_cents: -1000,
            currency: "USD".to_string(),
            raw_name: "CORNER CAFE".to_string(),
            merchant_name: "Corner Cafe".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        };
        let tx_1250 = ConnectorTransaction {
            external_id: Some("plaid-h78-post-1250".to_string()),
            account_external_id: "plaid-acct-h78".to_string(),
            posted_date: "2026-04-02".to_string(),
            authorized_date: None,
            amount_cents: -1250,
            currency: "USD".to_string(),
            raw_name: "CORNER CAFE".to_string(),
            merchant_name: "Corner Cafe".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        };
        let incoming = if small_first { vec![tx_10, tx_1250] } else { vec![tx_1250, tx_10] };
        let summary = apply_reconciliation_to_db(
            conn,
            &acct_id,
            &incoming,
            &["plaid-h78-p".to_string()],
            &ReconcileConfig::default(),
        )
        .unwrap();
        assert_eq!(summary.promoted_pending, 2, "H78 ({suffix}): BOTH mixed pending rows must promote: {summary:?}");
        assert_eq!(summary.inserted, 0, "H78 ({suffix}): zero inserts expected");
        assert_eq!(summary.removed, 0, "H78 ({suffix}): zero removals expected");
        let rows: Vec<(Option<String>, i64, String)> = conn
            .prepare("SELECT external_id, amount_cents, notes FROM transactions WHERE account_id = ?1 ORDER BY amount_cents DESC")
            .unwrap()
            .query_map([&acct_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            rows,
            vec![
                (Some("plaid-h78-post-10".to_string()), -1000, "unbound -8 note".to_string()),
                (Some("plaid-h78-post-1250".to_string()), -1250, "removed P -10 note".to_string()),
            ],
            "H78 ({suffix}): -8->-10 and -10->-12.50 must both preserve annotations: {rows:?}"
        );
    }

    // --- H79: Uniquely forced Pass 1c backfill rebinds provider IDs so subsequent modification updates in place ---
    {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let admin_id: String = conn
            .query_row("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let now = "2026-04-02T12:00:00Z";
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, account_type, institution_name, currency, current_balance_cents, is_hidden, created_at, updated_at)
             VALUES ('a-h79', ?1, 'shared', 'H79 Checking', 'checking', 'Chase', 'USD', 50000, 0, ?2, ?2)",
            rusqlite::params![&admin_id, now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, is_pending, is_reviewed, is_hidden, is_transfer, user_locked_category, created_at, updated_at)
             VALUES ('t-h79-coffee', 'a-h79', NULL, 'fp-h79-coffee', '2026-04-02', -850, 'USD', 'Metro Coffee', 'Metro Coffee', 'coffee note', 0, 1, 0, 0, 0, '2026-04-02T12:05:00Z', '2026-04-02T12:05:00Z'),
                    ('t-h79-transit', 'a-h79', NULL, 'fp-h79-transit', '2026-04-02', -850, 'USD', 'Metro Transit', 'Metro Transit', 'transit note', 0, 1, 0, 0, 0, '2026-04-02T12:00:00Z', '2026-04-02T12:00:00Z')",
            [],
        )
        .unwrap();

        let backfill = vec![
            ConnectorTransaction {
                external_id: Some("h79-ext-metro".to_string()),
                account_external_id: "h79-acct".to_string(),
                posted_date: "2026-04-02".to_string(),
                authorized_date: None,
                amount_cents: -850,
                currency: "USD".to_string(),
                raw_name: "Metro".to_string(),
                merchant_name: "Metro".to_string(),
                is_pending: false,
                category_hint: None,
                notes: None,
                tags: vec![],
            },
            ConnectorTransaction {
                external_id: Some("h79-ext-coffee".to_string()),
                account_external_id: "h79-acct".to_string(),
                posted_date: "2026-04-02".to_string(),
                authorized_date: None,
                amount_cents: -850,
                currency: "USD".to_string(),
                raw_name: "Metro Coffee".to_string(),
                merchant_name: "Metro Coffee".to_string(),
                is_pending: false,
                category_hint: None,
                notes: None,
                tags: vec![],
            },
        ];
        apply_reconciliation_to_db(conn, "a-h79", &backfill, &[], &ReconcileConfig::default()).unwrap();
        let bound: Vec<(String, Option<String>)> = conn
            .prepare("SELECT id, external_id FROM transactions WHERE account_id = 'a-h79' ORDER BY id ASC")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            bound,
            vec![
                ("t-h79-coffee".to_string(), Some("h79-ext-coffee".to_string())),
                ("t-h79-transit".to_string(), Some("h79-ext-metro".to_string())),
            ],
            "H79: uniquely forced assignment must bind both provider IDs: {bound:?}"
        );

        // Subsequent modification for h79-ext-coffee changing amount -850 -> -900 must update in place!
        let mod_batch = vec![ConnectorTransaction {
            external_id: Some("h79-ext-coffee".to_string()),
            account_external_id: "h79-acct".to_string(),
            posted_date: "2026-04-02".to_string(),
            authorized_date: None,
            amount_cents: -900,
            currency: "USD".to_string(),
            raw_name: "Metro Coffee".to_string(),
            merchant_name: "Metro Coffee".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        }];
        let mod_sum = apply_reconciliation_to_db(conn, "a-h79", &mod_batch, &[], &ReconcileConfig::default()).unwrap();
        assert_eq!(mod_sum.updated_in_place, 1, "H79: subsequent modification must update in place: {mod_sum:?}");
        assert_eq!(mod_sum.inserted, 0, "H79: must not insert a 3rd transaction on modification");
    }

    // --- H80: Historical backfill includes existing raw_name <-> incoming merchant_name comparison ---
    {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let admin_id: String = conn
            .query_row("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let now = "2026-04-02T12:00:00Z";
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, account_type, institution_name, currency, current_balance_cents, is_hidden, created_at, updated_at)
             VALUES ('a-h80', ?1, 'shared', 'H80 Checking', 'checking', 'Chase', 'USD', 50000, 0, ?2, ?2)",
            rusqlite::params![&admin_id, now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, is_pending, is_reviewed, is_hidden, is_transfer, user_locked_category, created_at, updated_at)
             VALUES ('t-h80-1', 'a-h80', NULL, 'fp-h80-1', '2026-04-02', -725, 'USD', 'Metro Coffee', 'Square', 'raw matches incoming merchant', 0, 1, 0, 0, 0, ?1, ?1)",
            [now],
        )
        .unwrap();

        let promoted_backfill = vec![ConnectorTransaction {
            external_id: Some("h80-ext-1".to_string()),
            account_external_id: "h80-acct".to_string(),
            posted_date: "2026-04-02".to_string(),
            authorized_date: None,
            amount_cents: -725,
            currency: "USD".to_string(),
            raw_name: "Card Payment".to_string(),
            merchant_name: "Metro Coffee".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        }];
        let sum = apply_reconciliation_to_db(conn, "a-h80", &promoted_backfill, &[], &ReconcileConfig::default()).unwrap();
        assert_eq!(sum.inserted, 0, "H80: existing raw_name <-> incoming merchant_name match must deduplicate: {sum:?}");
        assert_eq!(sum.skipped_duplicates, 1);
        let rebound_ext: Option<String> = conn
            .query_row("SELECT external_id FROM transactions WHERE id = 't-h80-1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(rebound_ext.as_deref(), Some("h80-ext-1"));
    }

    server_handle.abort();
}

#[tokio::test]
async fn test_astra_round17_h81_to_h86() {
    use hearth_connectors::reconcile::{apply_reconciliation_to_db, ReconcileConfig};
    use hearth_connectors::ConnectorTransaction;

    let (state, app, cookie_admin, cookie_member) = setup_household_with_two_users().await;
    let feeds: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let (base_url, server_handle) = start_fake_simplefin(Arc::clone(&feeds)).await;

    // --- H81: Bank modification changing pre-existing B (-$8 -> -$10) must NOT be collapsed by Undo of A (-$10) ---
    feeds.lock().unwrap().insert(
        "h81_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h81",
                "name": "H81 Checking 8181",
                "currency": "USD",
                "balance": "500.00",
                "balance-date": 1739577600,
                "org": { "name": "H81Bank", "domain": "h81bank.example" },
                "transactions": [
                    { "id": "h81-tx-a", "posted": 1739491200, "amount": "-10.00", "description": "CORNER CAFE" },
                    { "id": "h81-tx-b", "posted": 1739491200, "amount": "-8.00", "description": "CORNER CAFE" }
                ]
            }]
        }),
    );
    let (_, _, c_h81) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H81 Feed",
            "credentials": { "access_url": format!("{base_url}/feed/h81_feed") }
        })),
    )
    .await;
    let h81_conn = c_h81["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h81_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (h81_acct, h81_tx_a): (String, String) = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row(
            "SELECT t.account_id, t.id FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE a.connection_id = ?1 AND t.external_id = 'h81-tx-a'",
            [&h81_conn],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    // Annotate A, delete A, then sync provider correction changing B from -$8 to -$10 (A omitted)
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/transactions/{h81_tx_a}"),
        Some(&cookie_admin),
        Some(json!({ "notes": "A latte" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/transactions/{h81_tx_a}"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    feeds.lock().unwrap().insert(
        "h81_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h81",
                "name": "H81 Checking 8181",
                "currency": "USD",
                "balance": "498.00",
                "balance-date": 1739664000,
                "org": { "name": "H81Bank", "domain": "h81bank.example" },
                "transactions": [
                    { "id": "h81-tx-b", "posted": 1739491200, "amount": "-10.00", "description": "CORNER CAFE" }
                ]
            }]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h81_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    // Undo A -> BOTH A and modified B must survive (2 rows, B must NOT receive A's notes)!
    let (st, _, _) = send_json(&app, Method::POST, "/api/v1/undo", Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h81_rows: Vec<(Option<String>, i64, String)> = {
        let db = state.lock_db().unwrap();
        let mut s = db
            .conn()
            .prepare("SELECT external_id, amount_cents, notes FROM transactions WHERE account_id = ?1 ORDER BY external_id ASC")
            .unwrap();
        s.query_map([&h81_acct], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    };
    assert_eq!(
        h81_rows,
        vec![
            (Some("h81-tx-a".to_string()), -1000, "A latte".to_string()),
            (Some("h81-tx-b".to_string()), -1000, "".to_string()),
        ],
        "H81: Undo must restore A without collapsing pre-existing modified B: {h81_rows:?}"
    );

    // --- H82: Blank SimpleFIN org.name falls back to org.domain and preserves same-batch privacy ---
    feeds.lock().unwrap().insert(
        "h82_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h82-orig",
                "name": "Everyday Checking",
                "currency": "USD",
                "balance": "1500.00",
                "balance-date": 1739577600,
                "org": { "name": "", "domain": "blankorg.example" },
                "transactions": []
            }]
        }),
    );
    let (_, _, c_h82) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H82 Blank Org",
            "credentials": { "access_url": format!("{base_url}/feed/h82_feed") }
        })),
    )
    .await;
    let h82_conn = c_h82["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h82_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h82_acct: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h82_conn], |r| r.get(0))
        .unwrap();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h82_acct}"),
        Some(&cookie_admin),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    feeds.lock().unwrap().insert(
        "h82_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [
                {
                    "id": "sf-h82-new",
                    "name": "Personal Spending",
                    "currency": "USD",
                    "balance": "1400.00",
                    "balance-date": 1739664000,
                    "org": { "name": "", "domain": "blankorg.example" },
                    "transactions": [{ "id": "h82-tx-secret", "posted": 1739664000, "amount": "-77.00", "description": "H82 BLANK ORG SECRET" }]
                },
                {
                    "id": "sf-h82-orig",
                    "name": "Personal Spending",
                    "currency": "USD",
                    "balance": "1500.00",
                    "balance-date": 1739664000,
                    "org": { "name": "", "domain": "blankorg.example" },
                    "transactions": []
                }
            ]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h82_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, member_txs_h82) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_member), None).await;
    assert!(
        !member_txs_h82.to_string().contains("H82 BLANK ORG SECRET"),
        "H82: blank org.name with valid org.domain must preserve private visibility: {member_txs_h82}"
    );

    // --- H83: One incoming pending Q (-$8) + two unbound pending (-$8) + removed P (-$10) + posted (-$10, -$12.50) ---
    {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let admin_id: String = conn
            .query_row("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let now = "2026-04-02T12:00:00Z";
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, account_type, institution_name, currency, current_balance_cents, is_hidden, created_at, updated_at)
             VALUES ('a-h83', ?1, 'shared', 'H83 Card', 'credit', 'Chase', 'USD', -3050, 0, ?2, ?2)",
            rusqlite::params![&admin_id, now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, is_pending, is_reviewed, is_hidden, is_transfer, user_locked_category, created_at, updated_at)
             VALUES ('t-h83-u1', 'a-h83', NULL, 'fp-h83-u1', '2026-04-01', -800, 'USD', 'CORNER CAFE', 'Corner Cafe', 'u1 -8', 1, 1, 0, 0, 0, ?1, ?1),
                    ('t-h83-u2', 'a-h83', NULL, 'fp-h83-u2', '2026-04-01', -800, 'USD', 'CORNER CAFE', 'Corner Cafe', 'u2 -8', 1, 1, 0, 0, 0, ?1, ?1),
                    ('t-h83-p',  'a-h83', 'plaid-h83-p', 'fp-h83-p', '2026-04-01', -1000, 'USD', 'CORNER CAFE', 'Corner Cafe', 'rem P -10', 1, 1, 0, 0, 0, ?1, ?1)",
            [now],
        )
        .unwrap();

        let incoming = vec![
            ConnectorTransaction {
                external_id: Some("plaid-h83-q".to_string()),
                account_external_id: "plaid-acct-h83".to_string(),
                posted_date: "2026-04-01".to_string(),
                authorized_date: None,
                amount_cents: -800,
                currency: "USD".to_string(),
                raw_name: "CORNER CAFE".to_string(),
                merchant_name: "Corner Cafe".to_string(),
                is_pending: true,
                category_hint: None,
                notes: None,
                tags: vec![],
            },
            ConnectorTransaction {
                external_id: Some("plaid-h83-post-10".to_string()),
                account_external_id: "plaid-acct-h83".to_string(),
                posted_date: "2026-04-01".to_string(),
                authorized_date: None,
                amount_cents: -1000,
                currency: "USD".to_string(),
                raw_name: "CORNER CAFE".to_string(),
                merchant_name: "Corner Cafe".to_string(),
                is_pending: false,
                category_hint: None,
                notes: None,
                tags: vec![],
            },
            ConnectorTransaction {
                external_id: Some("plaid-h83-post-1250".to_string()),
                account_external_id: "plaid-acct-h83".to_string(),
                posted_date: "2026-04-01".to_string(),
                authorized_date: None,
                amount_cents: -1250,
                currency: "USD".to_string(),
                raw_name: "CORNER CAFE".to_string(),
                merchant_name: "Corner Cafe".to_string(),
                is_pending: false,
                category_hint: None,
                notes: None,
                tags: vec![],
            },
        ];
        let sum = apply_reconciliation_to_db(
            conn,
            "a-h83",
            &incoming,
            &["plaid-h83-p".to_string()],
            &ReconcileConfig::default(),
        )
        .unwrap();
        assert_eq!(sum.promoted_pending, 2, "H83: both -8->-10 and P(-10)->-12.50 must promote: {sum:?}");
        assert_eq!(sum.skipped_duplicates, 1, "H83: Q must match remaining -8 pending row");
        assert_eq!(sum.inserted, 0, "H83: zero inserts expected");
        assert_eq!(sum.removed, 0, "H83: zero removals expected");
        let total_h83: i64 = conn.query_row("SELECT COUNT(*) FROM transactions WHERE account_id = 'a-h83'", [], |r| r.get(0)).unwrap();
        let pend_h83: i64 = conn.query_row("SELECT COUNT(*) FROM transactions WHERE account_id = 'a-h83' AND is_pending = 1", [], |r| r.get(0)).unwrap();
        assert_eq!(total_h83, 3);
        assert_eq!(pend_h83, 1);
    }

    // --- H84: Exact O(V+E) forced-edge binding works above 128 edges (Metro + 12 Bakery = 147 edges) ---
    {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let admin_id: String = conn
            .query_row("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let now = "2026-04-02T12:00:00Z";
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, account_type, institution_name, currency, current_balance_cents, is_hidden, created_at, updated_at)
             VALUES ('a-h84', ?1, 'shared', 'H84 Checking', 'checking', 'Chase', 'USD', 50000, 0, ?2, ?2)",
            rusqlite::params![&admin_id, now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, is_pending, is_reviewed, is_hidden, is_transfer, user_locked_category, created_at, updated_at)
             VALUES ('t-h84-coffee', 'a-h84', NULL, 'fp-h84-coffee', '2026-04-02', -850, 'USD', 'Metro Coffee', 'Metro Coffee', '', 0, 1, 0, 0, 0, ?1, ?1),
                    ('t-h84-transit', 'a-h84', NULL, 'fp-h84-transit', '2026-04-02', -850, 'USD', 'Metro Transit', 'Metro Transit', '', 0, 1, 0, 0, 0, ?1, ?1)",
            [now],
        )
        .unwrap();
        let mut backfill = vec![
            ConnectorTransaction {
                external_id: Some("h84-ext-metro".to_string()),
                account_external_id: "h84-acct".to_string(),
                posted_date: "2026-04-02".to_string(),
                authorized_date: None,
                amount_cents: -850,
                currency: "USD".to_string(),
                raw_name: "Metro".to_string(),
                merchant_name: "Metro".to_string(),
                is_pending: false,
                category_hint: None,
                notes: None,
                tags: vec![],
            },
            ConnectorTransaction {
                external_id: Some("h84-ext-coffee".to_string()),
                account_external_id: "h84-acct".to_string(),
                posted_date: "2026-04-02".to_string(),
                authorized_date: None,
                amount_cents: -850,
                currency: "USD".to_string(),
                raw_name: "Metro Coffee".to_string(),
                merchant_name: "Metro Coffee".to_string(),
                is_pending: false,
                category_hint: None,
                notes: None,
                tags: vec![],
            },
        ];
        // Add 12 identical Bakery purchases on each side (12x12 = 144 edges + 3 Metro edges = 147 > 128)
        for k in 0..12 {
            conn.execute(
                "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, is_pending, is_reviewed, is_hidden, is_transfer, user_locked_category, created_at, updated_at)
                 VALUES (?1, 'a-h84', NULL, ?2, '2026-04-02', -850, 'USD', 'Corner Bakery', 'Corner Bakery', '', 0, 0, 0, 0, 0, ?3, ?3)",
                rusqlite::params![format!("t-h84-bak-{k:02}"), format!("fp-h84-bak-{k:02}"), now],
            )
            .unwrap();
            backfill.push(ConnectorTransaction {
                external_id: Some(format!("h84-ext-bak-{k:02}")),
                account_external_id: "h84-acct".to_string(),
                posted_date: "2026-04-02".to_string(),
                authorized_date: None,
                amount_cents: -850,
                currency: "USD".to_string(),
                raw_name: "Corner Bakery".to_string(),
                merchant_name: "Corner Bakery".to_string(),
                is_pending: false,
                category_hint: None,
                notes: None,
                tags: vec![],
            });
        }
        apply_reconciliation_to_db(conn, "a-h84", &backfill, &[], &ReconcileConfig::default()).unwrap();
        let coffee_ext: Option<String> = conn
            .query_row("SELECT external_id FROM transactions WHERE id = 't-h84-coffee'", [], |r| r.get(0))
            .unwrap();
        let transit_ext: Option<String> = conn
            .query_row("SELECT external_id FROM transactions WHERE id = 't-h84-transit'", [], |r| r.get(0))
            .unwrap();
        let bound_bakeries: i64 = conn
            .query_row("SELECT COUNT(*) FROM transactions WHERE id LIKE 't-h84-bak-%' AND external_id IS NOT NULL", [], |r| r.get(0))
            .unwrap();
        assert_eq!(coffee_ext.as_deref(), Some("h84-ext-coffee"), "H84: Metro Coffee must bind even with 147 bucket edges");
        assert_eq!(transit_ext.as_deref(), Some("h84-ext-metro"), "H84: Metro Transit must bind even with 147 bucket edges");
        assert_eq!(bound_bakeries, 12, "H84/H96: all 12 consumed Bakery purchases must bind 1-to-1 so a 13th purchase inserts cleanly");
    }

    // --- H85: Distinct bound active provider IDs are NOT suppressed by fuzzy Stage 3b ---
    {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let admin_id: String = conn
            .query_row("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let now = "2026-04-02T12:00:00Z";
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, account_type, institution_name, currency, current_balance_cents, is_hidden, created_at, updated_at)
             VALUES ('a-h85', ?1, 'shared', 'H85 Card', 'credit', 'Chase', 'USD', -1450, 0, ?2, ?2)",
            rusqlite::params![&admin_id, now],
        )
        .unwrap();
        let batch1 = vec![ConnectorTransaction {
            external_id: Some("plaid-h85-a".to_string()),
            account_external_id: "plaid-acct-h85".to_string(),
            posted_date: "2026-04-02".to_string(),
            authorized_date: None,
            amount_cents: -725,
            currency: "USD".to_string(),
            raw_name: "Metro Coffee".to_string(),
            merchant_name: "Square".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        }];
        let s1 = apply_reconciliation_to_db(conn, "a-h85", &batch1, &[], &ReconcileConfig::default()).unwrap();
        assert_eq!(s1.inserted, 1);

        let batch2 = vec![ConnectorTransaction {
            external_id: Some("plaid-h85-b".to_string()),
            account_external_id: "plaid-acct-h85".to_string(),
            posted_date: "2026-04-02".to_string(),
            authorized_date: None,
            amount_cents: -725,
            currency: "USD".to_string(),
            raw_name: "Card Payment".to_string(),
            merchant_name: "Metro Coffee".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        }];
        let s2 = apply_reconciliation_to_db(conn, "a-h85", &batch2, &[], &ReconcileConfig::default()).unwrap();
        assert_eq!(s2.inserted, 1, "H85: distinct bound provider ID B must be inserted alongside A: {s2:?}");
        let count_h85: i64 = conn.query_row("SELECT COUNT(*) FROM transactions WHERE account_id = 'a-h85'", [], |r| r.get(0)).unwrap();
        assert_eq!(count_h85, 2);
    }

    // --- H86: Binding a provider external_id onto a manual tx invalidates its manual `create` Undo record ---
    feeds.lock().unwrap().insert(
        "h86_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h86",
                "name": "H86 Checking 8686",
                "currency": "USD",
                "balance": "500.00",
                "balance-date": 1739577600,
                "org": { "name": "H86Bank", "domain": "h86bank.example" },
                "transactions": []
            }]
        }),
    );
    let (_, _, c_h86) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H86 Feed",
            "credentials": { "access_url": format!("{base_url}/feed/h86_feed") }
        })),
    )
    .await;
    let h86_conn = c_h86["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h86_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h86_acct: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h86_conn], |r| r.get(0))
        .unwrap();
    let (st, _, manual_h86) = send_json(
        &app,
        Method::POST,
        "/api/v1/transactions",
        Some(&cookie_admin),
        Some(json!({
            "account_id": h86_acct,
            "posted_date": "2025-02-14",
            "amount_cents": -1999,
            "merchant_name": "H86 HARDWARE"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let h86_manual_id = manual_h86["id"].as_str().unwrap().to_string();

    // Bank sync arrives with matching purchase -> Pass 1c binds bank external_id onto h86_manual_id
    feeds.lock().unwrap().insert(
        "h86_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h86",
                "name": "H86 Checking 8686",
                "currency": "USD",
                "balance": "480.01",
                "balance-date": 1739577600,
                "org": { "name": "H86Bank", "domain": "h86bank.example" },
                "transactions": [
                    { "id": "h86-bank-tx-1", "posted": 1739491200, "amount": "-19.99", "description": "H86 HARDWARE" }
                ]
            }]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h86_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let bound_h86: Option<String> = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT external_id FROM transactions WHERE id = ?1", [&h86_manual_id], |r| r.get(0))
        .unwrap();
    assert_eq!(bound_h86.as_deref(), Some("h86-bank-tx-1"));

    // Undo MUST NOT delete the now-bank-backed transaction!
    let (st, _, _) = send_json(&app, Method::POST, "/api/v1/undo", Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let surviving_h86: i64 = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT COUNT(*) FROM transactions WHERE id = ?1", [&h86_manual_id], |r| r.get(0))
        .unwrap();
    assert_eq!(surviving_h86, 1, "H86: Undo of manual create must not delete a subsequently bank-bound transaction");

    server_handle.abort();
}

#[tokio::test]
async fn test_astra_round18_h87_to_h92() {
    use hearth_connectors::reconcile::{apply_reconciliation_to_db, ReconcileConfig};
    use hearth_connectors::ConnectorTransaction;

    let (state, app, cookie_admin, cookie_member) = setup_household_with_two_users().await;
    let feeds: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let (base_url, server_handle) = start_fake_simplefin(Arc::clone(&feeds)).await;

    // --- H87: Manual pending tx promoted by bank sync cannot be deleted by Undo (both invalidation & guard) ---
    feeds.lock().unwrap().insert(
        "h87_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h87",
                "name": "H87 Checking 8787",
                "currency": "USD",
                "balance": "500.00",
                "balance-date": 1739577600,
                "org": { "name": "H87Bank", "domain": "h87bank.example" },
                "transactions": []
            }]
        }),
    );
    let (_, _, c_h87) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H87 Feed",
            "credentials": { "access_url": format!("{base_url}/feed/h87_feed") }
        })),
    )
    .await;
    let h87_conn = c_h87["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h87_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h87_acct: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h87_conn], |r| r.get(0))
        .unwrap();

    let (st, _, manual_pend) = send_json(
        &app,
        Method::POST,
        "/api/v1/transactions",
        Some(&cookie_admin),
        Some(json!({
            "account_id": h87_acct,
            "posted_date": "2025-02-14",
            "amount_cents": -1500,
            "merchant_name": "H87 COFFEE",
            "is_pending": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let h87_tx_id = manual_pend["id"].as_str().unwrap().to_string();

    // Posted bank transaction promotes manual pending row -> binds provider external_id
    feeds.lock().unwrap().insert(
        "h87_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h87",
                "name": "H87 Checking 8787",
                "currency": "USD",
                "balance": "485.00",
                "balance-date": 1739577600,
                "org": { "name": "H87Bank", "domain": "h87bank.example" },
                "transactions": [
                    { "id": "h87-posted-1", "posted": 1739491200, "amount": "-15.00", "description": "H87 COFFEE" }
                ]
            }]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h87_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (h87_ext, h87_is_pend): (Option<String>, i32) = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT external_id, is_pending FROM transactions WHERE id = ?1", [&h87_tx_id], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap();
    assert_eq!(h87_ext.as_deref(), Some("h87-posted-1"));
    assert_eq!(h87_is_pend, 0);

    // Undo must NOT delete the promoted bank-backed transaction
    let (st, _, _) = send_json(&app, Method::POST, "/api/v1/undo", Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let count_h87: i64 = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT COUNT(*) FROM transactions WHERE id = ?1", [&h87_tx_id], |r| r.get(0))
        .unwrap();
    assert_eq!(count_h87, 1, "H87: Undo must not delete a promoted bank-backed transaction");

    // Defense-in-depth guard: even if an active legacy `create` op points to a bank-backed row, Undo rejects with 409
    {
        let db = state.lock_db().unwrap();
        let admin_id: String = db.conn().query_row("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], |r| r.get(0)).unwrap();
        db.conn().execute(
            "INSERT INTO op_log (id, user_id, entity_type, entity_id, op_kind, before_json, after_json, created_at)
             VALUES ('op-h87-legacy-create', ?1, 'transaction', ?2, 'create', NULL, NULL, '2099-01-01T00:00:00Z')",
            rusqlite::params![&admin_id, &h87_tx_id],
        ).unwrap();
    }
    let (st, _, _) = send_json(&app, Method::POST, "/api/v1/undo", Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::CONFLICT, "H87: Undo guard must reject deleting a bank-backed transaction");
    state.lock_db().unwrap().conn().execute("DELETE FROM op_log WHERE id = 'op-h87-legacy-create'", []).unwrap();

    // --- H88: Exact fingerprint Stage 3a must NOT suppress a distinct active provider ID ---
    {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let admin_id: String = conn.query_row("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], |r| r.get(0)).unwrap();
        let now = "2026-04-01T00:00:00Z";
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, created_at, updated_at)
             VALUES ('a-h88', ?1, 'shared', 'H88 Card', 'Chase', 'credit', 'USD', -1450, 0, 0, 0, ?2, ?2)",
            rusqlite::params![&admin_id, now],
        )
        .unwrap();
        let batch_a = vec![ConnectorTransaction {
            external_id: Some("plaid-h88-a".to_string()),
            account_external_id: "plaid-acct-h88".to_string(),
            posted_date: "2026-04-01".to_string(),
            authorized_date: None,
            amount_cents: -725,
            currency: "USD".to_string(),
            raw_name: "METRO COFFEE".to_string(),
            merchant_name: "Metro Coffee".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        }];
        let s1 = apply_reconciliation_to_db(conn, "a-h88", &batch_a, &[], &ReconcileConfig::default()).unwrap();
        assert_eq!(s1.inserted, 1);

        let batch_b = vec![ConnectorTransaction {
            external_id: Some("plaid-h88-b".to_string()),
            account_external_id: "plaid-acct-h88".to_string(),
            posted_date: "2026-04-01".to_string(),
            authorized_date: None,
            amount_cents: -725,
            currency: "USD".to_string(),
            raw_name: "METRO COFFEE".to_string(),
            merchant_name: "Metro Coffee".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        }];
        let s2 = apply_reconciliation_to_db(conn, "a-h88", &batch_b, &[], &ReconcileConfig::default()).unwrap();
        assert_eq!(s2.inserted, 1, "H88: distinct active provider ID with identical merchant/date/amount must insert: {s2:?}");
        assert_eq!(s2.skipped_duplicates, 0);
        let count_h88: i64 = conn.query_row("SELECT COUNT(*) FROM transactions WHERE account_id = 'a-h88'", [], |r| r.get(0)).unwrap();
        assert_eq!(count_h88, 2);
    }

    // --- H89: Undo of deleted purchase A must NOT collapse genuinely new purchase B from same feed ---
    feeds.lock().unwrap().insert(
        "h89_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h89",
                "name": "H89 Card 8989",
                "currency": "USD",
                "balance": "-100.00",
                "balance-date": 1739577600,
                "org": { "name": "H89Bank", "domain": "h89bank.example" },
                "transactions": [
                    { "id": "h89-tx-a", "posted": 1739491200, "amount": "-7.25", "description": "METRO COFFEE" }
                ]
            }]
        }),
    );
    let (_, _, c_h89) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H89 Feed",
            "credentials": { "access_url": format!("{base_url}/feed/h89_feed") }
        })),
    )
    .await;
    let h89_conn = c_h89["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h89_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (h89_acct, h89_tx_a_id): (String, String) = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row(
            "SELECT account_id, id FROM transactions WHERE external_id = 'h89-tx-a'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    // Annotate A and delete A
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/transactions/{h89_tx_a_id}"),
        Some(&cookie_admin),
        Some(json!({ "notes": "Morning latte A" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/v1/transactions/{h89_tx_a_id}"),
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Same feed delivers genuinely new purchase B (different external_id, identical date/amount/merchant)
    feeds.lock().unwrap().insert(
        "h89_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h89",
                "name": "H89 Card 8989",
                "currency": "USD",
                "balance": "-107.25",
                "balance-date": 1739577600,
                "org": { "name": "H89Bank", "domain": "h89bank.example" },
                "transactions": [
                    { "id": "h89-tx-b", "posted": 1739491200, "amount": "-7.25", "description": "METRO COFFEE" }
                ]
            }]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h89_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);

    // Undo deletion of A -> MUST restore A alongside B, never copying A's note onto B!
    let (st, _, _) = send_json(&app, Method::POST, "/api/v1/undo", Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h89_rows: Vec<(Option<String>, String)> = state
        .lock_db()
        .unwrap()
        .conn()
        .prepare("SELECT external_id, notes FROM transactions WHERE account_id = ?1 ORDER BY external_id ASC")
        .unwrap()
        .query_map([&h89_acct], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(
        h89_rows,
        vec![
            (Some("h89-tx-a".to_string()), "Morning latte A".to_string()),
            (Some("h89-tx-b".to_string()), "".to_string()),
        ],
        "H89: Undo must restore A independently without collapsing distinct purchase B: {h89_rows:?}"
    );

    // --- H90: Legacy blank-institution private account preserves privacy when upgraded feed reports domain ---
    feeds.lock().unwrap().insert(
        "h90_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h90-old",
                "name": "Private Legacy 9090",
                "currency": "USD",
                "balance": "1500.00",
                "balance-date": 1739577600,
                "org": { "name": "", "domain": "legacybank.example" },
                "transactions": []
            }]
        }),
    );
    let (_, _, c_h90) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H90 Feed",
            "credentials": { "access_url": format!("{base_url}/feed/h90_feed") }
        })),
    )
    .await;
    let h90_conn = c_h90["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h90_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    // Simulate pre-upgrade persisted state: institution_name = "" and visibility = 'private'
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute(
            "UPDATE accounts SET institution_name = '', visibility = 'private' WHERE connection_id = ?1",
            [&h90_conn],
        )
        .unwrap();
    // Upgraded feed delivers replacement external ID with org.name = "" and org.domain = "legacybank.example"
    feeds.lock().unwrap().insert(
        "h90_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h90-new",
                "name": "Private Legacy 9090",
                "currency": "USD",
                "balance": "1500.00",
                "balance-date": 1739577600,
                "org": { "name": "", "domain": "legacybank.example" },
                "transactions": [
                    { "id": "h90-secret-tx", "posted": 1739491200, "amount": "-42.00", "description": "H90 PRIVATE CLINIC" }
                ]
            }]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h90_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h90_new_vis: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT visibility FROM accounts WHERE connection_id = ?1 AND external_id = 'sf-h90-new'", [&h90_conn], |r| r.get(0))
        .unwrap();
    assert_eq!(h90_new_vis, "private", "H90: replacement external ID must stay Private across legacy blank->domain institution upgrade");
    let (_, _, member_txs_h90) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_member), None).await;
    assert!(!member_txs_h90.to_string().contains("H90 PRIVATE CLINIC"));

    // --- H91: Two unrelated SimpleFIN feeds with missing org metadata MUST NOT auto-deduplicate ---
    feeds.lock().unwrap().insert(
        "h91_feed_a".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h91-a",
                "name": "Checking 1234",
                "currency": "USD",
                "balance": "1200.00",
                "balance-date": 1739577600,
                "org": { "name": "   ", "domain": "" },
                "transactions": [
                    { "id": "h91-tx-a", "posted": 1739491200, "amount": "-21.00", "description": "H91 ALPHA SHOP" }
                ]
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "h91_feed_b".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h91-b",
                "name": "Checking 1234",
                "currency": "USD",
                "balance": "9800.00",
                "balance-date": 1739577600,
                "org": { "name": "", "domain": "   " },
                "transactions": [
                    { "id": "h91-tx-b", "posted": 1739491200, "amount": "-55.00", "description": "H91 BETA SHOP" }
                ]
            }]
        }),
    );
    let (_, _, c_h91a) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H91 Feed A",
            "credentials": { "access_url": format!("{base_url}/feed/h91_feed_a") }
        })),
    )
    .await;
    let (_, _, c_h91b) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H91 Feed B",
            "credentials": { "access_url": format!("{base_url}/feed/h91_feed_b") }
        })),
    )
    .await;
    let h91a_conn = c_h91a["id"].as_str().unwrap().to_string();
    let h91b_conn = c_h91b["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h91a_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, sync_h91b) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h91b_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        sync_h91b["deduplicated_accounts"].as_u64(),
        Some(0),
        "H91: synthetic SimpleFIN Institution placeholder must never auto-deduplicate unrelated feeds: {sync_h91b}"
    );
    let (_, _, admin_txs_h91) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_admin), None).await;
    let txs_h91_str = admin_txs_h91.to_string();
    assert!(txs_h91_str.contains("H91 ALPHA SHOP"));
    assert!(txs_h91_str.contains("H91 BETA SHOP"));

    // --- H92: Unified global matching resolves pending + historical posted competition optimally in BOTH orders ---
    for (suffix, coffee_first) in [("coffee_first", true), ("transit_first", false)] {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let admin_id: String = conn.query_row("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], |r| r.get(0)).unwrap();
        let acct_id = format!("a-h92-{suffix}");
        let now = "2026-04-01T00:00:00Z";
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, created_at, updated_at)
             VALUES (?1, ?2, 'shared', 'H92 Card', 'Chase', 'credit', 'USD', -2000, 0, 0, 0, ?3, ?3)",
            rusqlite::params![&acct_id, &admin_id, now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, is_pending, is_reviewed, is_hidden, is_transfer, user_locked_category, created_at, updated_at)
             VALUES (?1, ?2, NULL, ?3, '2026-04-01', -1000, 'USD', 'METRO', 'Metro', 'historical metro', 0, 1, 0, 0, 0, ?4, ?4),
                    (?5, ?2, NULL, ?6, '2026-04-01', -800,  'USD', 'METRO COFFEE', 'Metro Coffee', 'pending coffee', 1, 1, 0, 0, 0, ?4, ?4)",
            rusqlite::params![
                format!("t-h92-hist-{suffix}"),
                &acct_id,
                format!("fp-h92-hist-{suffix}"),
                now,
                format!("t-h92-pend-{suffix}"),
                format!("fp-h92-pend-{suffix}"),
            ],
        )
        .unwrap();
        let tx_coffee = ConnectorTransaction {
            external_id: Some(format!("plaid-h92-coffee-{suffix}")),
            account_external_id: "plaid-acct-h92".to_string(),
            posted_date: "2026-04-01".to_string(),
            authorized_date: None,
            amount_cents: -1000,
            currency: "USD".to_string(),
            raw_name: "METRO COFFEE".to_string(),
            merchant_name: "Metro Coffee".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        };
        let tx_transit = ConnectorTransaction {
            external_id: Some(format!("plaid-h92-transit-{suffix}")),
            account_external_id: "plaid-acct-h92".to_string(),
            posted_date: "2026-04-01".to_string(),
            authorized_date: None,
            amount_cents: -1000,
            currency: "USD".to_string(),
            raw_name: "METRO TRANSPORTATION".to_string(),
            merchant_name: "Metro Transportation".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        };
        let incoming = if coffee_first {
            vec![tx_coffee, tx_transit]
        } else {
            vec![tx_transit, tx_coffee]
        };
        let sum = apply_reconciliation_to_db(conn, &acct_id, &incoming, &[], &ReconcileConfig::default()).unwrap();
        assert_eq!(sum.promoted_pending, 1, "H92 ({suffix}): Coffee must promote pending Metro Coffee: {sum:?}");
        assert_eq!(sum.skipped_duplicates, 1, "H92 ({suffix}): Transportation must match historical Metro: {sum:?}");
        assert_eq!(sum.inserted, 0, "H92 ({suffix}): zero inserts expected: {sum:?}");

        let rows: Vec<(Option<String>, i32, String)> = conn
            .prepare("SELECT external_id, is_pending, notes FROM transactions WHERE account_id = ?1 ORDER BY external_id ASC")
            .unwrap()
            .query_map([&acct_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            rows,
            vec![
                (Some(format!("plaid-h92-coffee-{suffix}")), 0, "pending coffee".to_string()),
                (Some(format!("plaid-h92-transit-{suffix}")), 0, "historical metro".to_string()),
            ],
            "H92 ({suffix}): complete 2-to-2 assignment must leave zero stale pending rows: {rows:?}"
        );
    }

    server_handle.abort();
}

#[tokio::test]
async fn test_astra_round19_h94_to_h100() {
    use hearth_connectors::reconcile::{apply_reconciliation_to_db, ReconcileConfig};
    use hearth_connectors::ConnectorTransaction;

    let (state, app, cookie_admin, cookie_member) = setup_household_with_two_users().await;
    let feeds: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let (base_url, server_handle) = start_fake_simplefin(Arc::clone(&feeds)).await;

    // --- H94: Reconnecting a detached private account with missing org metadata stays Private ---
    feeds.lock().unwrap().insert(
        "h94_feed_1".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h94-old",
                "name": "Checking 9494",
                "currency": "USD",
                "balance": "1500.00",
                "balance-date": 1739577600,
                "org": { "name": "", "domain": "" },
                "transactions": [
                    { "id": "h94-tx-1", "posted": 1739491200, "amount": "-30.00", "description": "H94 PRIVATE CLINIC" },
                    { "id": "h94-tx-2", "posted": 1739404800, "amount": "-15.00", "description": "H94 PRIVATE PHARMACY" }
                ]
            }]
        }),
    );
    let (_, _, c_h94_1) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H94 Feed 1",
            "credentials": { "access_url": format!("{base_url}/feed/h94_feed_1") }
        })),
    )
    .await;
    let h94_conn1 = c_h94_1["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h94_conn1}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h94_acct1: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h94_conn1], |r| r.get(0))
        .unwrap();
    // Mark account Private, then disconnect Feed 1 without purging (leaves detached private account)
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h94_acct1}"),
        Some(&cookie_admin),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/v1/connections/{h94_conn1}"),
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Reconnect via a NEW SimpleFIN feed still missing organization metadata
    feeds.lock().unwrap().insert(
        "h94_feed_2".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h94-new",
                "name": "Checking 9494",
                "currency": "USD",
                "balance": "1475.00",
                "balance-date": 1739577600,
                "org": { "name": "", "domain": "" },
                "transactions": [
                    { "id": "h94-tx-1b", "posted": 1739491200, "amount": "-30.00", "description": "H94 PRIVATE CLINIC" },
                    { "id": "h94-tx-2b", "posted": 1739404800, "amount": "-15.00", "description": "H94 PRIVATE PHARMACY" },
                    { "id": "h94-tx-3b", "posted": 1739577600, "amount": "-25.00", "description": "H94 NEW SECRET" }
                ]
            }]
        }),
    );
    let (_, _, c_h94_2) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H94 Feed 2",
            "credentials": { "access_url": format!("{base_url}/feed/h94_feed_2") }
        })),
    )
    .await;
    let h94_conn2 = c_h94_2["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h94_conn2}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h94_new_vis: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT visibility FROM accounts WHERE connection_id = ?1", [&h94_conn2], |r| r.get(0))
        .unwrap();
    assert_eq!(h94_new_vis, "private", "H94: reconnected account matching detached blank-org private account must stay Private");
    let (_, _, member_txs_h94) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_member), None).await;
    assert!(!member_txs_h94.to_string().contains("H94 NEW SECRET"));

    // --- H95: Plaid's fallback institution ("Plaid Bank Connection" / "Plaid Bank") never auto-deduplicates unrelated feeds ---
    feeds.lock().unwrap().insert(
        "h95_feed_a".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h95-a",
                "name": "Checking 1234",
                "currency": "USD",
                "balance": "1100.00",
                "balance-date": 1739577600,
                "org": { "name": "Plaid Bank Connection", "domain": "" },
                "transactions": [
                    { "id": "h95-tx-a", "posted": 1739491200, "amount": "-12.00", "description": "H95 PLAID FALLBACK A" }
                ]
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "h95_feed_b".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h95-b",
                "name": "Checking 1234",
                "currency": "USD",
                "balance": "8900.00",
                "balance-date": 1739577600,
                "org": { "name": "Plaid Bank Connection", "domain": "" },
                "transactions": [
                    { "id": "h95-tx-b", "posted": 1739491200, "amount": "-77.00", "description": "H95 PLAID FALLBACK B" }
                ]
            }]
        }),
    );
    let (_, _, c_h95a) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "Plaid Bank Connection",
            "credentials": { "access_url": format!("{base_url}/feed/h95_feed_a") }
        })),
    )
    .await;
    let (_, _, c_h95b) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "Plaid Bank Connection",
            "credentials": { "access_url": format!("{base_url}/feed/h95_feed_b") }
        })),
    )
    .await;
    let h95a_conn = c_h95a["id"].as_str().unwrap().to_string();
    let h95b_conn = c_h95b["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h95a_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, sync_h95b) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h95b_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        sync_h95b["deduplicated_accounts"].as_u64(),
        Some(0),
        "H95: Plaid Bank Connection fallback must never auto-deduplicate unrelated feeds: {sync_h95b}"
    );
    let (_, _, admin_txs_h95) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_admin), None).await;
    let h95_str = admin_txs_h95.to_string();
    assert!(h95_str.contains("H95 PLAID FALLBACK A"));
    assert!(h95_str.contains("H95 PLAID FALLBACK B"));

    // --- H96: Identical historical backfill binds A & B 1-to-1 so incremental C inserts AND A modification updates in place ---
    {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let admin_id: String = conn.query_row("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], |r| r.get(0)).unwrap();
        let now = "2026-04-01T00:00:00Z";
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, created_at, updated_at)
             VALUES ('a-h96', ?1, 'shared', 'H96 Card', 'Chase', 'credit', 'USD', -1450, 0, 0, 0, ?2, ?2)",
            rusqlite::params![&admin_id, now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, is_pending, is_reviewed, is_hidden, is_transfer, user_locked_category, created_at, updated_at)
             VALUES ('t-h96-1', 'a-h96', NULL, 'fp-h96-1', '2026-04-01', -725, 'USD', 'METRO COFFEE', 'Metro Coffee', '', 0, 0, 0, 0, 0, ?1, ?1),
                    ('t-h96-2', 'a-h96', NULL, 'fp-h96-2', '2026-04-01', -725, 'USD', 'METRO COFFEE', 'Metro Coffee', '', 0, 0, 0, 0, 0, ?1, ?1)",
            [now],
        )
        .unwrap();

        // Backfill delivers A and B matching the two identical historical rows
        let backfill = vec![
            ConnectorTransaction {
                external_id: Some("plaid-h96-a".to_string()),
                account_external_id: "plaid-acct-h96".to_string(),
                posted_date: "2026-04-01".to_string(),
                authorized_date: None,
                amount_cents: -725,
                currency: "USD".to_string(),
                raw_name: "METRO COFFEE".to_string(),
                merchant_name: "Metro Coffee".to_string(),
                is_pending: false,
                category_hint: None,
                notes: None,
                tags: vec![],
            },
            ConnectorTransaction {
                external_id: Some("plaid-h96-b".to_string()),
                account_external_id: "plaid-acct-h96".to_string(),
                posted_date: "2026-04-01".to_string(),
                authorized_date: None,
                amount_cents: -725,
                currency: "USD".to_string(),
                raw_name: "METRO COFFEE".to_string(),
                merchant_name: "Metro Coffee".to_string(),
                is_pending: false,
                category_hint: None,
                notes: None,
                tags: vec![],
            },
        ];
        let s1 = apply_reconciliation_to_db(conn, "a-h96", &backfill, &[], &ReconcileConfig::default()).unwrap();
        assert_eq!(s1.inserted, 0);
        assert_eq!(s1.skipped_duplicates, 2);

        // Incremental sync 1: genuinely new 3rd identical purchase C MUST insert (not disappear!)
        let inc_c = vec![ConnectorTransaction {
            external_id: Some("plaid-h96-c".to_string()),
            account_external_id: "plaid-acct-h96".to_string(),
            posted_date: "2026-04-01".to_string(),
            authorized_date: None,
            amount_cents: -725,
            currency: "USD".to_string(),
            raw_name: "METRO COFFEE".to_string(),
            merchant_name: "Metro Coffee".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        }];
        let s2 = apply_reconciliation_to_db(conn, "a-h96", &inc_c, &[], &ReconcileConfig::default()).unwrap();
        assert_eq!(s2.inserted, 1, "H96: genuinely new identical purchase C must insert: {s2:?}");

        // Incremental sync 2: bank modifies A's amount -725 -> -800 -> MUST update in place, NOT insert 4th row!
        let mod_a = vec![ConnectorTransaction {
            external_id: Some("plaid-h96-a".to_string()),
            account_external_id: "plaid-acct-h96".to_string(),
            posted_date: "2026-04-01".to_string(),
            authorized_date: None,
            amount_cents: -800,
            currency: "USD".to_string(),
            raw_name: "METRO COFFEE".to_string(),
            merchant_name: "Metro Coffee".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        }];
        let s3 = apply_reconciliation_to_db(conn, "a-h96", &mod_a, &[], &ReconcileConfig::default()).unwrap();
        assert_eq!(s3.updated_in_place, 1, "H96: modification to A must update in place: {s3:?}");
        assert_eq!(s3.inserted, 0);
        let total_h96: i64 = conn.query_row("SELECT COUNT(*) FROM transactions WHERE account_id = 'a-h96'", [], |r| r.get(0)).unwrap();
        assert_eq!(total_h96, 3);
    }

    // --- H99: Undo revalidates current account visibility across create, update, bulk_update, and split ---
    let (st, _, h99_acct_json) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts",
        Some(&cookie_admin),
        Some(json!({
            "name": "H99 Shared->Private",
            "institution_name": "H99Bank",
            "account_type": "checking",
            "visibility": "shared",
            "current_balance_cents": 50000
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let h99_acct_id = h99_acct_json["id"].as_str().unwrap().to_string();

    // Member creates a manual tx, edits it, bulk-updates it, and splits another tx while account is Shared
    let (st, _, m_tx1) = send_json(
        &app,
        Method::POST,
        "/api/v1/transactions",
        Some(&cookie_member),
        Some(json!({
            "account_id": h99_acct_id,
            "posted_date": "2026-04-02",
            "amount_cents": -2000,
            "merchant_name": "H99 Member Tx1"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let m_tx1_id = m_tx1["id"].as_str().unwrap().to_string();

    let (st, _, m_tx2) = send_json(
        &app,
        Method::POST,
        "/api/v1/transactions",
        Some(&cookie_member),
        Some(json!({
            "account_id": h99_acct_id,
            "posted_date": "2026-04-02",
            "amount_cents": -4000,
            "merchant_name": "H99 Member Tx2"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let m_tx2_id = m_tx2["id"].as_str().unwrap().to_string();

    // Member edits tx1 (records `update` op)
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/transactions/{m_tx1_id}"),
        Some(&cookie_member),
        Some(json!({ "notes": "member note" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Member splits tx2 (records `split` op)
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/transactions/{m_tx2_id}/split"),
        Some(&cookie_member),
        Some(json!({
            "splits": [
                { "amount_cents": -1500, "notes": "part 1", "tag_ids": [] },
                { "amount_cents": -2500, "notes": "part 2", "tag_ids": [] }
            ]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Admin makes account Private
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h99_acct_id}"),
        Some(&cookie_admin),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Member attempts Undo (split is latest) -> MUST fail 403 and preserve split children!
    let (st, _, _) = send_json(&app, Method::POST, "/api/v1/undo", Some(&cookie_member), None).await;
    assert_eq!(st, StatusCode::FORBIDDEN, "H99: split Undo on newly private account must return 403");
    let split_children_left: i64 = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT COUNT(*) FROM transactions WHERE parent_transaction_id = ?1", [&m_tx2_id], |r| r.get(0))
        .unwrap();
    assert_eq!(split_children_left, 2);

    // Mark split op undone manually in DB to test `update` op next -> MUST fail 403 and preserve notes!
    state.lock_db().unwrap().conn().execute(
        "UPDATE op_log SET undone_at = '2026-04-02T00:00:00Z' WHERE op_kind = 'split' AND entity_id = ?1",
        [&m_tx2_id],
    ).unwrap();
    let (st, _, _) = send_json(&app, Method::POST, "/api/v1/undo", Some(&cookie_member), None).await;
    assert_eq!(st, StatusCode::FORBIDDEN, "H99: update Undo on newly private account must return 403");
    let note_after_update_undo: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT notes FROM transactions WHERE id = ?1", [&m_tx1_id], |r| r.get(0))
        .unwrap();
    assert_eq!(note_after_update_undo, "member note");

    // Mark update op undone to test `create` op -> MUST fail 403 and NOT delete tx2!
    state.lock_db().unwrap().conn().execute(
        "UPDATE op_log SET undone_at = '2026-04-02T00:00:00Z' WHERE op_kind = 'update' AND entity_id = ?1",
        [&m_tx1_id],
    ).unwrap();
    let (st, _, _) = send_json(&app, Method::POST, "/api/v1/undo", Some(&cookie_member), None).await;
    assert_eq!(st, StatusCode::FORBIDDEN, "H99: create Undo on newly private account must return 403");
    let tx2_still_exists: i64 = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT COUNT(*) FROM transactions WHERE id = ?1", [&m_tx2_id], |r| r.get(0))
        .unwrap();
    assert_eq!(tx2_still_exists, 1);

    // --- H100: OFX preview plans once per account so 2 identical purchases against 1 existing keep 1 duplicate + 1 new ---
    let (st, _, h100_acct_json) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts",
        Some(&cookie_admin),
        Some(json!({
            "name": "H100 Checking",
            "institution_name": "H100Bank",
            "account_type": "checking",
            "visibility": "shared",
            "current_balance_cents": 100000
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let h100_acct_id = h100_acct_json["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/transactions",
        Some(&cookie_admin),
        Some(json!({
            "account_id": h100_acct_id,
            "posted_date": "2026-04-03",
            "amount_cents": -725,
            "merchant_name": "METRO COFFEE"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let ofx_body = r#"OFXHEADER:100
DATA:OFXSGML
VERSION:102
<OFX>
<BANKMSGSRSV1>
<STMTTRNRS>
<STMTRS>
<CURDEF>USD
<BANKACCTFROM>
<ACCTID>H100 Checking
</BANKACCTFROM>
<BANKTRANLIST>
<STMTTRN>
<TRNTYPE>DEBIT
<DTPOSTED>20260403
<TRNAMT>-7.25
<FITID>FIT-H100-1
<NAME>METRO COFFEE
</STMTTRN>
<STMTTRN>
<TRNTYPE>DEBIT
<DTPOSTED>20260403
<TRNAMT>-7.25
<FITID>FIT-H100-2
<NAME>METRO COFFEE
</STMTTRN>
</BANKTRANLIST>
</STMTRS>
</STMTTRNRS>
</BANKMSGSRSV1>
</OFX>"#;
    let (st, _, preview_h100) = send_json(
        &app,
        Method::POST,
        "/api/v1/import/preview",
        Some(&cookie_admin),
        Some(json!({
            "format": "ofx",
            "content": ofx_body,
            "default_account_name": "H100 Checking"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "H100 preview failed: {preview_h100}");
    assert_eq!(
        preview_h100["duplicate_rows"].as_u64(),
        Some(1),
        "H100: exactly 1 of the 2 identical OFX rows should be duplicate: {preview_h100}"
    );
    assert_eq!(
        preview_h100["new_rows"].as_u64(),
        Some(1),
        "H100: the 2nd identical OFX purchase must be marked new: {preview_h100}"
    );
    let (st, _, commit_h100) = send_json(
        &app,
        Method::POST,
        "/api/v1/import/commit",
        Some(&cookie_admin),
        Some(preview_h100),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "H100 commit failed: {commit_h100}");
    let total_h100: i64 = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT COUNT(*) FROM transactions WHERE account_id = ?1", [&h100_acct_id], |r| r.get(0))
        .unwrap();
    assert_eq!(total_h100, 2, "H100: committing OFX preview must preserve both purchases");

    server_handle.abort();
}

#[tokio::test]
async fn test_astra_round20_h101_to_h105_and_m54() {
    use hearth_connectors::reconcile::{apply_reconciliation_to_db, ReconcileConfig};
    use hearth_connectors::ConnectorTransaction;

    let (state, app, cookie_admin, cookie_member) = setup_household_with_two_users().await;
    let feeds: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let (base_url, server_handle) = start_fake_simplefin(Arc::clone(&feeds)).await;

    // --- H101: Reconnecting a detached private account when SimpleFIN switches from name ("Bank of America") to domain ("bankofamerica.com") stays Private ---
    feeds.lock().unwrap().insert(
        "h101_feed_1".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h101-old",
                "name": "Checking 9494",
                "currency": "USD",
                "balance": "1500.00",
                "balance-date": 1739577600,
                "org": { "name": "Bank of America", "domain": "bankofamerica.com" },
                "transactions": [
                    { "id": "h101-tx-1", "posted": 1739491200, "amount": "-30.00", "description": "H101 PRIVATE CLINIC" },
                    { "id": "h101-tx-2", "posted": 1739404800, "amount": "-15.00", "description": "H101 PRIVATE PHARMACY" }
                ]
            }]
        }),
    );
    let (_, _, c_h101_1) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H101 Feed 1",
            "credentials": { "access_url": format!("{base_url}/feed/h101_feed_1") }
        })),
    )
    .await;
    let h101_conn1 = c_h101_1["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h101_conn1}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h101_acct1: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h101_conn1], |r| r.get(0))
        .unwrap();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h101_acct1}"),
        Some(&cookie_admin),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/connections/{h101_conn1}"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);

    // Reconnect with blank org.name and org.domain = "bankofamerica.com"
    feeds.lock().unwrap().insert(
        "h101_feed_2".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h101-new",
                "name": "Checking 9494",
                "currency": "USD",
                "balance": "1475.00",
                "balance-date": 1739577600,
                "org": { "name": "", "domain": "bankofamerica.com" },
                "transactions": [
                    { "id": "h101-tx-1b", "posted": 1739491200, "amount": "-30.00", "description": "H101 PRIVATE CLINIC" },
                    { "id": "h101-tx-2b", "posted": 1739404800, "amount": "-15.00", "description": "H101 PRIVATE PHARMACY" },
                    { "id": "h101-tx-3b", "posted": 1739577600, "amount": "-25.00", "description": "H101 DOMAIN SECRET" }
                ]
            }]
        }),
    );
    let (_, _, c_h101_2) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H101 Feed 2",
            "credentials": { "access_url": format!("{base_url}/feed/h101_feed_2") }
        })),
    )
    .await;
    let h101_conn2 = c_h101_2["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h101_conn2}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h101_new_vis: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT visibility FROM accounts WHERE connection_id = ?1", [&h101_conn2], |r| r.get(0))
        .unwrap();
    assert_eq!(h101_new_vis, "private", "H101: domain-fallback reconnect must remain Private");
    let (_, _, member_txs_h101) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_member), None).await;
    assert!(!member_txs_h101.to_string().contains("H101 DOMAIN SECRET"));

    // --- H102: Stale import preview rejects commit (409) when Private account is renamed and a Shared account takes its old name ---
    let (st, _, h102_priv) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts",
        Some(&cookie_admin),
        Some(json!({
            "name": "H102 Target",
            "institution_name": "H102Bank",
            "account_type": "checking",
            "visibility": "private",
            "current_balance_cents": 10000
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let h102_priv_id = h102_priv["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/transactions",
        Some(&cookie_admin),
        Some(json!({
            "account_id": h102_priv_id,
            "posted_date": "2026-04-04",
            "amount_cents": -5000,
            "merchant_name": "H102 SECRET DUP"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let ofx_h102 = r#"OFXHEADER:100
DATA:OFXSGML
VERSION:102
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD
<BANKACCTFROM><ACCTID>H102 Target</BANKACCTFROM>
<BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260404<TRNAMT>-50.00<FITID>H102-1<NAME>H102 SECRET DUP</STMTTRN>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260405<TRNAMT>-12.00<FITID>H102-2<NAME>H102 NEW TX</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>"#;
    let (st, _, preview_h102) = send_json(
        &app,
        Method::POST,
        "/api/v1/import/preview",
        Some(&cookie_admin),
        Some(json!({ "format": "ofx", "content": ofx_h102 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(preview_h102["rows"][0]["account_id"].as_str(), Some(h102_priv_id.as_str()));

    // Rename Private account and create a Shared account with its former name
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h102_priv_id}"),
        Some(&cookie_admin),
        Some(json!({ "name": "H102 Renamed Private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, h102_shared) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts",
        Some(&cookie_admin),
        Some(json!({
            "name": "H102 Target",
            "institution_name": "H102Bank",
            "account_type": "checking",
            "visibility": "shared",
            "current_balance_cents": 10000
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let h102_shared_id = h102_shared["id"].as_str().unwrap().to_string();

    let (st, _, _) = send_json(&app, Method::POST, "/api/v1/import/commit", Some(&cookie_admin), Some(preview_h102)).await;
    assert_eq!(st, StatusCode::CONFLICT, "H102: stale preview must fail 409 instead of redirecting private duplicate to Shared account");
    let shared_leaked: i64 = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT COUNT(*) FROM transactions WHERE account_id = ?1", [&h102_shared_id], |r| r.get(0))
        .unwrap();
    assert_eq!(shared_leaked, 0);

    // --- H103: Non-USD (CAD) OFX preview + commit preserves CAD currency and deduplicates against existing CAD purchase ---
    let (st, _, h103_acct) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts",
        Some(&cookie_admin),
        Some(json!({
            "name": "H103 CAD Checking",
            "institution_name": "RBC",
            "account_type": "checking",
            "visibility": "shared",
            "currency": "CAD",
            "current_balance_cents": 50000
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let h103_acct_id = h103_acct["id"].as_str().unwrap().to_string();
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, is_pending, is_reviewed, is_hidden, is_transfer, user_locked_category, created_at, updated_at)
             VALUES ('t-h103-cad', ?1, NULL, 'fp-h103-cad', '2026-04-06', -1850, 'CAD', 'TIM HORTONS', 'Tim Hortons', '', 0, 0, 0, 0, 0, '2026-04-06T00:00:00Z', '2026-04-06T00:00:00Z')",
            [&h103_acct_id],
        )
        .unwrap();

    let ofx_cad = r#"OFXHEADER:100
DATA:OFXSGML
VERSION:102
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>CAD
<BANKACCTFROM><ACCTID>H103 CAD Checking</BANKACCTFROM>
<BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260406<TRNAMT>-18.50<FITID>CAD-1<NAME>TIM HORTONS</STMTTRN>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260407<TRNAMT>-24.00<FITID>CAD-2<NAME>SHOPPERS DRUG MART</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>"#;
    let (st, _, preview_cad) = send_json(
        &app,
        Method::POST,
        "/api/v1/import/preview",
        Some(&cookie_admin),
        Some(json!({ "format": "ofx", "content": ofx_cad })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(preview_cad["duplicate_rows"].as_u64(), Some(1));
    assert_eq!(preview_cad["new_rows"].as_u64(), Some(1));
    assert_eq!(preview_cad["rows"][1]["currency"].as_str(), Some("CAD"));
    let (st, _, _) = send_json(&app, Method::POST, "/api/v1/import/commit", Some(&cookie_admin), Some(preview_cad)).await;
    assert_eq!(st, StatusCode::OK);
    let cad_rows: Vec<(i64, String)> = state
        .lock_db()
        .unwrap()
        .conn()
        .prepare("SELECT amount_cents, currency FROM transactions WHERE account_id = ?1 ORDER BY posted_date ASC")
        .unwrap()
        .query_map([&h103_acct_id], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(
        cad_rows,
        vec![(-1850, "CAD".to_string()), (-2400, "CAD".to_string())],
        "H103: CAD OFX import must deduplicate CAD purchase and preserve CAD currency: {cad_rows:?}"
    );

    // --- H104: Modifying a split parent's amount during reconciliation keeps split children summing to parent ---
    {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let admin_id: String = conn.query_row("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], |r| r.get(0)).unwrap();
        let now = "2026-04-08T00:00:00Z";
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, created_at, updated_at)
             VALUES ('a-h104', ?1, 'shared', 'H104 Card', 'Chase', 'credit', 'USD', -2000, 0, 0, 0, ?2, ?2)",
            rusqlite::params![&admin_id, now],
        )
        .unwrap();
        // Two identical $10 purchases, each split into -$6 and -$4
        conn.execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, is_pending, is_reviewed, is_hidden, is_transfer, parent_transaction_id, user_locked_category, created_at, updated_at)
             VALUES ('p-h104-1', 'a-h104', NULL, 'fp-h104-1', '2026-04-08', -1000, 'USD', 'SPLIT SHOP', 'Split Shop', '', 0, 1, 1, 0, NULL, 0, ?1, ?1),
                    ('c-h104-1a', 'a-h104', NULL, 'fp-h104-1a', '2026-04-08', -600, 'USD', 'SPLIT SHOP', 'Split Shop', '60pct', 0, 1, 0, 0, 'p-h104-1', 0, ?1, ?1),
                    ('c-h104-1b', 'a-h104', NULL, 'fp-h104-1b', '2026-04-08', -400, 'USD', 'SPLIT SHOP', 'Split Shop', '40pct', 0, 1, 0, 0, 'p-h104-1', 0, ?1, ?1),
                    ('p-h104-2', 'a-h104', NULL, 'fp-h104-2', '2026-04-08', -1000, 'USD', 'SPLIT SHOP', 'Split Shop', '', 0, 1, 1, 0, NULL, 0, ?1, ?1),
                    ('c-h104-2a', 'a-h104', NULL, 'fp-h104-2a', '2026-04-08', -600, 'USD', 'SPLIT SHOP', 'Split Shop', '60pct', 0, 1, 0, 0, 'p-h104-2', 0, ?1, ?1),
                    ('c-h104-2b', 'a-h104', NULL, 'fp-h104-2b', '2026-04-08', -400, 'USD', 'SPLIT SHOP', 'Split Shop', '40pct', 0, 1, 0, 0, 'p-h104-2', 0, ?1, ?1)",
            [now],
        )
        .unwrap();

        let backfill = vec![
            ConnectorTransaction {
                external_id: Some("plaid-h104-a".to_string()),
                account_external_id: "plaid-h104".to_string(),
                posted_date: "2026-04-08".to_string(),
                authorized_date: None,
                amount_cents: -1000,
                currency: "USD".to_string(),
                raw_name: "SPLIT SHOP".to_string(),
                merchant_name: "Split Shop".to_string(),
                is_pending: false,
                category_hint: None,
                notes: None,
                tags: vec![],
            },
            ConnectorTransaction {
                external_id: Some("plaid-h104-b".to_string()),
                account_external_id: "plaid-h104".to_string(),
                posted_date: "2026-04-08".to_string(),
                authorized_date: None,
                amount_cents: -1000,
                currency: "USD".to_string(),
                raw_name: "SPLIT SHOP".to_string(),
                merchant_name: "Split Shop".to_string(),
                is_pending: false,
                category_hint: None,
                notes: None,
                tags: vec![],
            },
        ];
        apply_reconciliation_to_db(conn, "a-h104", &backfill, &[], &ReconcileConfig::default()).unwrap();

        // Provider modifies plaid-h104-a from -$10 to -$12
        let mod_batch = vec![ConnectorTransaction {
            external_id: Some("plaid-h104-a".to_string()),
            account_external_id: "plaid-h104".to_string(),
            posted_date: "2026-04-08".to_string(),
            authorized_date: None,
            amount_cents: -1200,
            currency: "USD".to_string(),
            raw_name: "SPLIT SHOP".to_string(),
            merchant_name: "Split Shop".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        }];
        apply_reconciliation_to_db(conn, "a-h104", &mod_batch, &[], &ReconcileConfig::default()).unwrap();

        let (parent_id, parent_amt): (String, i64) = conn
            .query_row(
                "SELECT id, amount_cents FROM transactions WHERE account_id = 'a-h104' AND external_id = 'plaid-h104-a'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(parent_amt, -1200);
        let child_sum: i64 = conn
            .query_row(
                "SELECT SUM(amount_cents) FROM transactions WHERE parent_transaction_id = ?1",
                [&parent_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(child_sum, -1200, "H104: split children MUST remain balanced with updated parent amount");
    }

    // --- H105: First National Bank vs First Financial Bank MUST NOT falsely auto-deduplicate ---
    feeds.lock().unwrap().insert(
        "h105_feed_a".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h105-a",
                "name": "Checking 4321",
                "currency": "USD",
                "balance": "2000.00",
                "balance-date": 1739577600,
                "org": { "name": "First National Bank", "domain": "firstnational.example" },
                "transactions": [
                    { "id": "h105-tx-a", "posted": 1739491200, "amount": "-19.00", "description": "H105 NATIONAL SHOP" }
                ]
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "h105_feed_b".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h105-b",
                "name": "Checking 4321",
                "currency": "USD",
                "balance": "8500.00",
                "balance-date": 1739577600,
                "org": { "name": "First Financial Bank", "domain": "firstfinancial.example" },
                "transactions": [
                    { "id": "h105-tx-b", "posted": 1739491200, "amount": "-64.00", "description": "H105 FINANCIAL SHOP" }
                ]
            }]
        }),
    );
    let (_, _, c_h105a) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "First National Bank",
            "credentials": { "access_url": format!("{base_url}/feed/h105_feed_a") }
        })),
    )
    .await;
    let (_, _, c_h105b) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "First Financial Bank",
            "credentials": { "access_url": format!("{base_url}/feed/h105_feed_b") }
        })),
    )
    .await;
    let h105a_conn = c_h105a["id"].as_str().unwrap().to_string();
    let h105b_conn = c_h105b["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h105a_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, sync_h105b) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h105b_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        sync_h105b["deduplicated_accounts"].as_u64(),
        Some(0),
        "H105: First National Bank and First Financial Bank must not auto-deduplicate: {sync_h105b}"
    );

    // --- M54: Category hints during import commit apply ONLY to newly inserted rows, never existing uncategorized duplicates ---
    let (st, _, m54_acct) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts",
        Some(&cookie_admin),
        Some(json!({
            "name": "M54 Checking",
            "institution_name": "M54Bank",
            "account_type": "checking",
            "visibility": "shared",
            "current_balance_cents": 50000
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let m54_acct_id = m54_acct["id"].as_str().unwrap().to_string();
    let (st, _, existing_m54) = send_json(
        &app,
        Method::POST,
        "/api/v1/transactions",
        Some(&cookie_admin),
        Some(json!({
            "account_id": m54_acct_id,
            "posted_date": "2026-04-09",
            "amount_cents": -550,
            "merchant_name": "M54 BAKERY"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let existing_m54_id = existing_m54["id"].as_str().unwrap().to_string();

    let csv_m54 = "Transaction Date,Posted Date,Card No.,Description,Category,Debit,Credit\n2026-04-09,2026-04-09,M54 Checking,M54 BAKERY,M54 Pastries,5.50,\n2026-04-09,2026-04-09,M54 Checking,M54 BAKERY,M54 Pastries,5.50,\n";
    let (st, _, preview_m54) = send_json(
        &app,
        Method::POST,
        "/api/v1/import/preview",
        Some(&cookie_admin),
        Some(json!({ "format": "csv", "content": csv_m54 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(&app, Method::POST, "/api/v1/import/commit", Some(&cookie_admin), Some(preview_m54)).await;
    assert_eq!(st, StatusCode::OK);

    let existing_cat: Option<String> = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT category_id FROM transactions WHERE id = ?1", [&existing_m54_id], |r| r.get(0))
        .unwrap();
    let new_cat: Option<String> = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT category_id FROM transactions WHERE account_id = ?1 AND id != ?2", rusqlite::params![&m54_acct_id, &existing_m54_id], |r| r.get(0))
        .unwrap();
    assert!(existing_cat.is_none(), "M54: existing uncategorized duplicate must stay uncategorized: {existing_cat:?}");
    assert!(new_cat.is_some(), "M54: newly inserted purchase must receive its category hint");

    server_handle.abort();
}

#[tokio::test]
async fn test_astra_round21_h108_to_h112_and_h114() {
    use hearth_connectors::reconcile::{apply_reconciliation_to_db, ReconcileConfig};
    use hearth_connectors::ConnectorTransaction;

    let (state, app, cookie_admin, cookie_member) = setup_household_with_two_users().await;
    let feeds: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let (base_url, server_handle) = start_fake_simplefin(Arc::clone(&feeds)).await;

    // --- H108: Detached Private "First National Bank" reconnected via domain "firstnationalbank.com" with 0 tx overlap stays Private ---
    feeds.lock().unwrap().insert(
        "h108_feed_1".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h108-old",
                "name": "Checking 9494",
                "currency": "USD",
                "balance": "1500.00",
                "balance-date": 1739577600,
                "org": { "name": "First National Bank", "domain": "firstnationalbank.com" },
                "transactions": []
            }]
        }),
    );
    let (_, _, c_h108_1) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H108 Feed 1",
            "credentials": { "access_url": format!("{base_url}/feed/h108_feed_1") }
        })),
    )
    .await;
    let h108_conn1 = c_h108_1["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h108_conn1}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h108_acct1: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h108_conn1], |r| r.get(0))
        .unwrap();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h108_acct1}"),
        Some(&cookie_admin),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/connections/{h108_conn1}"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);

    // Reconnect under new external ID with blank org.name, domain "firstnationalbank.com", and 0 overlapping txs
    feeds.lock().unwrap().insert(
        "h108_feed_2".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h108-new",
                "name": "Checking 9494",
                "currency": "USD",
                "balance": "1475.00",
                "balance-date": 1739577600,
                "org": { "name": "", "domain": "firstnationalbank.com" },
                "transactions": [
                    { "id": "h108-tx-new", "posted": 1739577600, "amount": "-25.00", "description": "H108 PRIVATE THERAPY" }
                ]
            }]
        }),
    );
    let (_, _, c_h108_2) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H108 Feed 2",
            "credentials": { "access_url": format!("{base_url}/feed/h108_feed_2") }
        })),
    )
    .await;
    let h108_conn2 = c_h108_2["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h108_conn2}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h108_new_vis: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT visibility FROM accounts WHERE connection_id = ?1", [&h108_conn2], |r| r.get(0))
        .unwrap();
    assert_eq!(h108_new_vis, "private", "H108: domain fallback reconnect with 0 tx overlap must stay Private");
    let (_, _, member_txs_h108) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_member), None).await;
    assert!(!member_txs_h108.to_string().contains("H108 PRIVATE THERAPY"));

    // --- H109: Deleting a preview-duplicate private purchase + flipping account Private->Shared rejects stale commit (409) ---
    let (st, _, h109_acct) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts",
        Some(&cookie_admin),
        Some(json!({
            "name": "H109 Vault Checking",
            "institution_name": "H109Bank",
            "account_type": "checking",
            "visibility": "private",
            "current_balance_cents": 20000
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let h109_acct_id = h109_acct["id"].as_str().unwrap().to_string();
    let (st, _, h109_sens) = send_json(
        &app,
        Method::POST,
        "/api/v1/transactions",
        Some(&cookie_admin),
        Some(json!({
            "account_id": h109_acct_id,
            "posted_date": "2026-04-10",
            "amount_cents": -7500,
            "merchant_name": "H109 SENSITIVE TX"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let h109_sens_id = h109_sens["id"].as_str().unwrap().to_string();

    let ofx_h109 = r#"OFXHEADER:100
DATA:OFXSGML
VERSION:102
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD
<BANKACCTFROM><ACCTID>H109 Vault Checking</BANKACCTFROM>
<BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260410<TRNAMT>-75.00<FITID>H109-1<NAME>H109 SENSITIVE TX</STMTTRN>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260411<TRNAMT>-12.00<FITID>H109-2<NAME>H109 ORDINARY COFFEE</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>"#;
    let (st, _, preview_h109) = send_json(
        &app,
        Method::POST,
        "/api/v1/import/preview",
        Some(&cookie_admin),
        Some(json!({ "format": "ofx", "content": ofx_h109 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(preview_h109["rows"][0]["status"].as_str(), Some("duplicate"));
    assert_eq!(preview_h109["rows"][0]["account_visibility"].as_str(), Some("private"));

    // Delete the sensitive purchase (keeping visibility Private first) -> stale duplicate commit MUST fail 409!
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/transactions/{h109_sens_id}"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(&app, Method::POST, "/api/v1/import/commit", Some(&cookie_admin), Some(preview_h109.clone())).await;
    assert_eq!(st, StatusCode::CONFLICT, "H109: deleting a preview-duplicate tx must reject stale commit (409)");

    // Flip account to Shared without renaming -> commit MUST STILL fail 409 and NOT resurrect!
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h109_acct_id}"),
        Some(&cookie_admin),
        Some(json!({ "visibility": "shared" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(&app, Method::POST, "/api/v1/import/commit", Some(&cookie_admin), Some(preview_h109)).await;
    assert_eq!(st, StatusCode::CONFLICT, "H109: visibility change Private->Shared must reject stale commit (409)");
    let h109_count: i64 = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT COUNT(*) FROM transactions WHERE account_id = ?1", [&h109_acct_id], |r| r.get(0))
        .unwrap();
    assert_eq!(h109_count, 0);

    // --- H110: Nested split tree ($100 -> $60 [$35, $25] + $40) rebalances recursively to $120 ---
    // --- H111: Withdrawn Monarch pending authorization restores BOTH parent and split children ---
    {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let admin_id: String = conn.query_row("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], |r| r.get(0)).unwrap();
        let now = "2026-04-12T00:00:00Z";
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, created_at, updated_at)
             VALUES ('a-h110', ?1, 'shared', 'H110 Card', 'Chase', 'credit', 'USD', -15000, 0, 0, 0, ?2, ?2)",
            rusqlite::params![&admin_id, now],
        )
        .unwrap();
        // H110 nested split: root -$100 -> c1 -$60 (gc1 -$35, gc2 -$25) + c2 -$40
        conn.execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, is_pending, is_reviewed, is_hidden, is_transfer, parent_transaction_id, user_locked_category, created_at, updated_at)
             VALUES ('p-h110',    'a-h110', 'ext-h110', 'fp-h110',    '2026-04-12', -10000, 'USD', 'NESTED SHOP', 'Nested Shop', '', 0, 1, 1, 0, NULL,      0, ?1, ?1),
                    ('c1-h110',   'a-h110', NULL,       'fp-h110-c1', '2026-04-12',  -6000, 'USD', 'NESTED SHOP', 'Nested Shop', '', 0, 1, 1, 0, 'p-h110',  0, ?1, ?1),
                    ('c2-h110',   'a-h110', NULL,       'fp-h110-c2', '2026-04-12',  -4000, 'USD', 'NESTED SHOP', 'Nested Shop', '', 0, 1, 0, 0, 'p-h110',  0, ?1, ?1),
                    ('gc1-h110',  'a-h110', NULL,       'fp-h110-g1', '2026-04-12',  -3500, 'USD', 'NESTED SHOP', 'Nested Shop', '', 0, 1, 0, 0, 'c1-h110', 0, ?1, ?1),
                    ('gc2-h110',  'a-h110', NULL,       'fp-h110-g2', '2026-04-12',  -2500, 'USD', 'NESTED SHOP', 'Nested Shop', '', 0, 1, 0, 0, 'c1-h110', 0, ?1, ?1)",
            [now],
        )
        .unwrap();
        let mod_h110 = vec![ConnectorTransaction {
            external_id: Some("ext-h110".to_string()),
            account_external_id: "plaid-h110".to_string(),
            posted_date: "2026-04-13".to_string(),
            authorized_date: None,
            amount_cents: -12000,
            currency: "USD".to_string(),
            raw_name: "NESTED SHOP".to_string(),
            merchant_name: "Nested Shop".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        }];
        apply_reconciliation_to_db(conn, "a-h110", &mod_h110, &[], &ReconcileConfig::default()).unwrap();
        let leaf_sum: i64 = conn
            .query_row(
                "SELECT SUM(amount_cents) FROM transactions WHERE id IN ('c2-h110', 'gc1-h110', 'gc2-h110')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let c1_amt: i64 = conn.query_row("SELECT amount_cents FROM transactions WHERE id = 'c1-h110'", [], |r| r.get(0)).unwrap();
        let gc_sum: i64 = conn
            .query_row("SELECT SUM(amount_cents) FROM transactions WHERE parent_transaction_id = 'c1-h110'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(c1_amt, -7200);
        assert_eq!(gc_sum, -7200, "H110: grandchildren must sum to rebalanced intermediate child");
        assert_eq!(leaf_sum, -12000, "H110: visible leaves must sum to updated root amount");

        // H111: Monarch-backed -$50 split ($30/$20) -> pending auth -> modified to -$60 -> withdrawn -> restores $50 ($30/$20)
        conn.execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, is_pending, is_reviewed, is_hidden, is_transfer, parent_transaction_id, user_locked_category, created_at, updated_at)
             VALUES ('p-h111',  'a-h110', NULL, 'fp-h111',   '2026-04-14', -5000, 'USD', 'MONARCH BISTRO', 'Monarch Bistro', '', 0, 1, 1, 0, NULL,     0, ?1, ?1),
                    ('c1-h111', 'a-h110', NULL, 'fp-h111-1', '2026-04-14', -3000, 'USD', 'MONARCH BISTRO', 'Monarch Bistro', '', 0, 1, 0, 0, 'p-h111', 0, ?1, ?1),
                    ('c2-h111', 'a-h110', NULL, 'fp-h111-2', '2026-04-14', -2000, 'USD', 'MONARCH BISTRO', 'Monarch Bistro', '', 0, 1, 0, 0, 'p-h111', 0, ?1, ?1)",
            [now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO monarch_transaction_links (account_id, source_key, transaction_id)
             VALUES ('a-h110', 'm-h111', 'p-h111')",
            [],
        )
        .unwrap();
        // Bind pending bank auth
        let pend_bind = vec![ConnectorTransaction {
            external_id: Some("pend-h111".to_string()),
            account_external_id: "plaid-h110".to_string(),
            posted_date: "2026-04-14".to_string(),
            authorized_date: None,
            amount_cents: -5000,
            currency: "USD".to_string(),
            raw_name: "MONARCH BISTRO".to_string(),
            merchant_name: "Monarch Bistro".to_string(),
            is_pending: true,
            category_hint: None,
            notes: None,
            tags: vec![],
        }];
        apply_reconciliation_to_db(conn, "a-h110", &pend_bind, &[], &ReconcileConfig::default()).unwrap();
        // Modify pending auth to -$60 (rebalances children to -$36 / -$24)
        let pend_mod = vec![ConnectorTransaction {
            external_id: Some("pend-h111".to_string()),
            account_external_id: "plaid-h110".to_string(),
            posted_date: "2026-04-14".to_string(),
            authorized_date: None,
            amount_cents: -6000,
            currency: "USD".to_string(),
            raw_name: "MONARCH BISTRO".to_string(),
            merchant_name: "Monarch Bistro".to_string(),
            is_pending: true,
            category_hint: None,
            notes: None,
            tags: vec![],
        }];
        apply_reconciliation_to_db(conn, "a-h110", &pend_mod, &[], &ReconcileConfig::default()).unwrap();
        // Withdraw pending auth -> Monarch historical -$50 restored on BOTH parent AND children!
        apply_reconciliation_to_db(conn, "a-h110", &[], &["pend-h111".to_string()], &ReconcileConfig::default()).unwrap();
        let p_h111_amt: i64 = conn.query_row("SELECT amount_cents FROM transactions WHERE id = 'p-h111'", [], |r| r.get(0)).unwrap();
        let c_h111_sum: i64 = conn.query_row("SELECT SUM(amount_cents) FROM transactions WHERE parent_transaction_id = 'p-h111'", [], |r| r.get(0)).unwrap();
        let c_h111_pend: i64 = conn.query_row("SELECT SUM(is_pending) FROM transactions WHERE parent_transaction_id = 'p-h111'", [], |r| r.get(0)).unwrap();
        assert_eq!(p_h111_amt, -5000);
        assert_eq!(c_h111_sum, -5000, "H111: withdrawn pending restoration must rebalance split children back to -$50");
        assert_eq!(c_h111_pend, 0, "H111: restored split children must have is_pending = 0");
    }

    // --- H112: "First Bank" and unrelated "First CU" MUST NOT auto-deduplicate ---
    feeds.lock().unwrap().insert(
        "h112_feed_a".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h112-a",
                "name": "Checking 4321",
                "currency": "USD",
                "balance": "1200.00",
                "balance-date": 1739577600,
                "org": { "name": "First Bank", "domain": "" },
                "transactions": [
                    { "id": "h112-tx-a", "posted": 1739491200, "amount": "-11.00", "description": "H112 FIRST BANK TX" }
                ]
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "h112_feed_b".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h112-b",
                "name": "Checking 4321",
                "currency": "USD",
                "balance": "9400.00",
                "balance-date": 1739577600,
                "org": { "name": "First CU", "domain": "" },
                "transactions": [
                    { "id": "h112-tx-b", "posted": 1739491200, "amount": "-88.00", "description": "H112 FIRST CU TX" }
                ]
            }]
        }),
    );
    let (_, _, c_h112a) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "First Bank",
            "credentials": { "access_url": format!("{base_url}/feed/h112_feed_a") }
        })),
    )
    .await;
    let (_, _, c_h112b) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "First CU",
            "credentials": { "access_url": format!("{base_url}/feed/h112_feed_b") }
        })),
    )
    .await;
    let h112a_conn = c_h112a["id"].as_str().unwrap().to_string();
    let h112b_conn = c_h112b["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h112a_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, sync_h112b) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h112b_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        sync_h112b["deduplicated_accounts"].as_u64(),
        Some(0),
        "H112: First Bank and First CU must never auto-deduplicate: {sync_h112b}"
    );

    // --- H114: Statement import of already-posted April 1 purchase must NOT settle unrelated April 2 pending authorization ---
    {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let admin_id: String = conn.query_row("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], |r| r.get(0)).unwrap();
        let now = "2026-04-02T00:00:00Z";
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, created_at, updated_at)
             VALUES ('a-h114', ?1, 'shared', 'H114 Card', 'Chase', 'credit', 'USD', -1000, 0, 0, 0, ?2, ?2)",
            rusqlite::params![&admin_id, now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, is_pending, is_reviewed, is_hidden, is_transfer, user_locked_category, created_at, updated_at)
             VALUES ('t-h114-post', 'a-h114', 'bank-h114-post', 'fp-h114-post', '2026-04-01', -1000, 'USD', 'CORNER COFFEE', 'Corner Coffee', '', 0, 0, 0, 0, 0, ?1, ?1),
                    ('t-h114-pend', 'a-h114', 'bank-h114-pend', 'fp-h114-pend', '2026-04-02', -1000, 'USD', 'CORNER COFFEE', 'Corner Coffee', '', 1, 0, 0, 0, 0, ?1, ?1)",
            [now],
        )
        .unwrap();

        // Statement import contains ONLY the already-posted April 1 purchase (external_id = None)
        let stmt_import = vec![ConnectorTransaction {
            external_id: None,
            account_external_id: "H114 Card".to_string(),
            posted_date: "2026-04-01".to_string(),
            authorized_date: None,
            amount_cents: -1000,
            currency: "USD".to_string(),
            raw_name: "CORNER COFFEE".to_string(),
            merchant_name: "Corner Coffee".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        }];
        let s_imp = apply_reconciliation_to_db(conn, "a-h114", &stmt_import, &[], &ReconcileConfig::default()).unwrap();
        assert_eq!(s_imp.skipped_duplicates, 1, "H114: statement row must match bound April 1 posted row: {s_imp:?}");
        assert_eq!(s_imp.promoted_pending, 0, "H114: must NOT promote unrelated April 2 pending auth: {s_imp:?}");

        // Bank withdraws April 2 authorization -> cleanly deleted, leaving ONLY the 1 settled April 1 purchase
        let s_rem = apply_reconciliation_to_db(conn, "a-h114", &[], &["bank-h114-pend".to_string()], &ReconcileConfig::default()).unwrap();
        assert_eq!(s_rem.removed, 1);
        let remaining_h114: i64 = conn.query_row("SELECT COUNT(*) FROM transactions WHERE account_id = 'a-h114'", [], |r| r.get(0)).unwrap();
        assert_eq!(remaining_h114, 1);
    }

    server_handle.abort();
}

#[tokio::test]
async fn test_astra_round22_h115_to_h119_and_h121() {
    use hearth_connectors::reconcile::{apply_reconciliation_to_db, ReconcileConfig};
    use hearth_connectors::ConnectorTransaction;

    let (state, app, cookie_admin, cookie_member) = setup_household_with_two_users().await;
    let feeds: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let (base_url, server_handle) = start_fake_simplefin(Arc::clone(&feeds)).await;

    // --- H115: Maskless Private "Checking" at generic "First Bank" stays Private on second active connection ---
    feeds.lock().unwrap().insert(
        "h115_feed_1".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h115-1",
                "name": "Checking",
                "currency": "USD",
                "balance": "1000.00",
                "balance-date": 1739577600,
                "org": { "name": "First Bank", "domain": "" },
                "transactions": []
            }]
        }),
    );
    let (_, _, c_h115_1) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "First Bank 1",
            "credentials": { "access_url": format!("{base_url}/feed/h115_feed_1") }
        })),
    )
    .await;
    let h115_conn1 = c_h115_1["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h115_conn1}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h115_acct1: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h115_conn1], |r| r.get(0))
        .unwrap();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h115_acct1}"),
        Some(&cookie_admin),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Keep connection 1 active; connect second feed for same owner with identical institution & maskless name
    feeds.lock().unwrap().insert(
        "h115_feed_2".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h115-2",
                "name": "Checking",
                "currency": "USD",
                "balance": "950.00",
                "balance-date": 1739577600,
                "org": { "name": "First Bank", "domain": "" },
                "transactions": [
                    { "id": "h115-secret", "posted": 1739577600, "amount": "-50.00", "description": "H115 PRIVATE MEDICAL" }
                ]
            }]
        }),
    );
    let (_, _, c_h115_2) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "First Bank 2",
            "credentials": { "access_url": format!("{base_url}/feed/h115_feed_2") }
        })),
    )
    .await;
    let h115_conn2 = c_h115_2["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h115_conn2}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h115_vis2: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT visibility FROM accounts WHERE connection_id = ?1", [&h115_conn2], |r| r.get(0))
        .unwrap();
    assert_eq!(h115_vis2, "private", "H115: maskless active cross-connection at generic First Bank must stay Private");
    let (_, _, member_txs_h115) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_member), None).await;
    assert!(!member_txs_h115.to_string().contains("H115 PRIVATE MEDICAL"));

    // --- H116: Renaming synced Private "Checking 9494" to "Personal" keeps OFX statements targeting that Private account ---
    feeds.lock().unwrap().insert(
        "h116_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h116",
                "name": "H116 Checking 9494",
                "currency": "USD",
                "balance": "1200.00",
                "balance-date": 1739577600,
                "org": { "name": "H116Bank", "domain": "h116bank.example" },
                "transactions": []
            }]
        }),
    );
    let (_, _, c_h116) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H116 Feed",
            "credentials": { "access_url": format!("{base_url}/feed/h116_feed") }
        })),
    )
    .await;
    let h116_conn = c_h116["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h116_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h116_acct_id: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h116_conn], |r| r.get(0))
        .unwrap();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h116_acct_id}"),
        Some(&cookie_admin),
        Some(json!({ "visibility": "private", "name": "H116 Personal" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let ofx_h116 = r#"OFXHEADER:100
DATA:OFXSGML
VERSION:102
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD
<BANKACCTFROM><ACCTID>H116 Checking 9494</BANKACCTFROM>
<BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260415<TRNAMT>-42.00<FITID>H116-1<NAME>H116 SECRET COUNSELING</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>"#;
    let (st, _, preview_h116) = send_json(
        &app,
        Method::POST,
        "/api/v1/import/preview",
        Some(&cookie_admin),
        Some(json!({ "format": "ofx", "content": ofx_h116 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        preview_h116["rows"][0]["account_id"].as_str(),
        Some(h116_acct_id.as_str()),
        "H116: statement must resolve renamed Private account via provider_name: {preview_h116}"
    );
    assert_eq!(preview_h116["rows"][0]["account_visibility"].as_str(), Some("private"));
    let (st, _, _) = send_json(&app, Method::POST, "/api/v1/import/commit", Some(&cookie_admin), Some(preview_h116)).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, member_txs_h116) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_member), None).await;
    assert!(!member_txs_h116.to_string().contains("H116 SECRET COUNSELING"));

    // --- H117: Swapping duplicate identities (delete A, add B -> constant dup count 1) rejects stale commit (409) ---
    let (st, _, h117_acct) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts",
        Some(&cookie_admin),
        Some(json!({
            "name": "H117 Checking",
            "institution_name": "H117Bank",
            "account_type": "checking",
            "visibility": "shared",
            "current_balance_cents": 30000
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let h117_acct_id = h117_acct["id"].as_str().unwrap().to_string();
    let (st, _, tx_a_h117) = send_json(
        &app,
        Method::POST,
        "/api/v1/transactions",
        Some(&cookie_admin),
        Some(json!({
            "account_id": h117_acct_id,
            "posted_date": "2026-04-16",
            "amount_cents": -3100,
            "merchant_name": "H117 PURCHASE A"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let tx_a_id = tx_a_h117["id"].as_str().unwrap().to_string();

    let ofx_h117 = r#"OFXHEADER:100
DATA:OFXSGML
VERSION:102
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD
<BANKACCTFROM><ACCTID>H117 Checking</BANKACCTFROM>
<BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260416<TRNAMT>-31.00<FITID>H117-A<NAME>H117 PURCHASE A</STMTTRN>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260417<TRNAMT>-44.00<FITID>H117-B<NAME>H117 PURCHASE B</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>"#;
    let (st, _, preview_h117) = send_json(
        &app,
        Method::POST,
        "/api/v1/import/preview",
        Some(&cookie_admin),
        Some(json!({ "format": "ofx", "content": ofx_h117 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(preview_h117["rows"][0]["matched_transaction_id"].as_str(), Some(tx_a_id.as_str()));

    // Delete A and independently add B so aggregate duplicate count remains 1!
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/transactions/{tx_a_id}"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/transactions",
        Some(&cookie_admin),
        Some(json!({
            "account_id": h117_acct_id,
            "posted_date": "2026-04-17",
            "amount_cents": -4400,
            "merchant_name": "H117 PURCHASE B"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _, _) = send_json(&app, Method::POST, "/api/v1/import/commit", Some(&cookie_admin), Some(preview_h117)).await;
    assert_eq!(st, StatusCode::CONFLICT, "H117: swapped duplicate identities must fail 409 instead of resurrecting A");
    let resurrected_a: i64 = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT COUNT(*) FROM transactions WHERE account_id = ?1 AND merchant_name LIKE '%PURCHASE A%'", [&h117_acct_id], |r| r.get(0))
        .unwrap();
    assert_eq!(resurrected_a, 0);

    // --- H118: Statement promotion of pending P followed by bank settlement S (with removed=[P]) produces 1 row with ext=S ---
    // --- H119: Monarch pending binding propagates is_pending=1 to children & restores exact $30/$20 after $0 update ---
    {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let admin_id: String = conn.query_row("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], |r| r.get(0)).unwrap();
        let now = "2026-04-18T00:00:00Z";
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, created_at, updated_at)
             VALUES ('a-h118', ?1, 'shared', 'H118 Card', 'Chase', 'credit', 'USD', -2500, 0, 0, 0, ?2, ?2),
                    ('a-h119', ?1, 'shared', 'H119 Card', 'Chase', 'credit', 'USD', -5000, 0, 0, 0, ?2, ?2)",
            rusqlite::params![&admin_id, now],
        )
        .unwrap();

        // H118 Step 1: Sync pending $25 with ext=P
        let pend_p = vec![ConnectorTransaction {
            external_id: Some("plaid-h118-P".to_string()),
            account_external_id: "plaid-h118".to_string(),
            posted_date: "2026-04-18".to_string(),
            authorized_date: None,
            amount_cents: -2500,
            currency: "USD".to_string(),
            raw_name: "CORNER BISTRO".to_string(),
            merchant_name: "Corner Bistro".to_string(),
            is_pending: true,
            category_hint: None,
            notes: None,
            tags: vec![],
        }];
        apply_reconciliation_to_db(conn, "a-h118", &pend_p, &[], &ReconcileConfig::default()).unwrap();

        // H118 Step 2: Import matching posted statement row without external_id -> promotes P to posted
        let stmt_row = vec![ConnectorTransaction {
            external_id: None,
            account_external_id: "H118 Card".to_string(),
            posted_date: "2026-04-18".to_string(),
            authorized_date: None,
            amount_cents: -2500,
            currency: "USD".to_string(),
            raw_name: "CORNER BISTRO".to_string(),
            merchant_name: "Corner Bistro".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        }];
        let s_stmt = apply_reconciliation_to_db(conn, "a-h118", &stmt_row, &[], &ReconcileConfig::default()).unwrap();
        assert_eq!(s_stmt.promoted_pending, 1);

        // H118 Step 3: Bank settles under ext=S with removed=[P] -> MUST hand off P->S with ZERO duplicate!
        let settle_s = vec![ConnectorTransaction {
            external_id: Some("plaid-h118-S".to_string()),
            account_external_id: "plaid-h118".to_string(),
            posted_date: "2026-04-19".to_string(),
            authorized_date: Some("2026-04-18".to_string()),
            amount_cents: -2500,
            currency: "USD".to_string(),
            raw_name: "CORNER BISTRO".to_string(),
            merchant_name: "Corner Bistro".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        }];
        let s_bank = apply_reconciliation_to_db(
            conn,
            "a-h118",
            &settle_s,
            &["plaid-h118-P".to_string()],
            &ReconcileConfig::default(),
        )
        .unwrap();
        assert_eq!(s_bank.inserted, 0, "H118: bank settlement after statement promotion must not duplicate: {s_bank:?}");
        let h118_rows: Vec<(Option<String>, i32, i64)> = conn
            .prepare("SELECT external_id, is_pending, amount_cents FROM transactions WHERE account_id = 'a-h118'")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(h118_rows, vec![(Some("plaid-h118-S".to_string()), 0, -2500)]);

        // H119: Monarch $50 split into $30 & $20 -> pending bind propagates is_pending=1 -> $0 mod -> withdrawal restores EXACT $30 & $20!
        conn.execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, is_pending, is_reviewed, is_hidden, is_transfer, parent_transaction_id, user_locked_category, created_at, updated_at)
             VALUES ('p-h119',  'a-h119', NULL, 'fp-h119',   '2026-04-18', -5000, 'USD', 'MONARCH SPLIT', 'Monarch Split', '', 0, 1, 1, 0, NULL,     0, ?1, ?1),
                    ('c1-h119', 'a-h119', NULL, 'fp-h119-1', '2026-04-18', -3000, 'USD', 'MONARCH SPLIT', 'Monarch Split', 'cat-a', 0, 1, 0, 0, 'p-h119', 0, ?1, ?1),
                    ('c2-h119', 'a-h119', NULL, 'fp-h119-2', '2026-04-18', -2000, 'USD', 'MONARCH SPLIT', 'Monarch Split', 'cat-b', 0, 1, 0, 0, 'p-h119', 0, ?1, ?1)",
            [now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO monarch_transaction_links (account_id, source_key, transaction_id)
             VALUES ('a-h119', 'm-h119', 'p-h119')",
            [],
        )
        .unwrap();
        let bind_h119 = vec![ConnectorTransaction {
            external_id: Some("pend-h119".to_string()),
            account_external_id: "plaid-h119".to_string(),
            posted_date: "2026-04-18".to_string(),
            authorized_date: None,
            amount_cents: -5000,
            currency: "USD".to_string(),
            raw_name: "MONARCH SPLIT".to_string(),
            merchant_name: "Monarch Split".to_string(),
            is_pending: true,
            category_hint: None,
            notes: None,
            tags: vec![],
        }];
        apply_reconciliation_to_db(conn, "a-h119", &bind_h119, &[], &ReconcileConfig::default()).unwrap();
        // Immediately verify split children became pending too!
        let pend_children: i64 = conn
            .query_row("SELECT SUM(is_pending) FROM transactions WHERE parent_transaction_id = 'p-h119'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(pend_children, 2, "H119: binding pending auth must mark split children pending immediately");

        // Modify auth to $0, then withdraw it
        let zero_h119 = vec![ConnectorTransaction {
            external_id: Some("pend-h119".to_string()),
            account_external_id: "plaid-h119".to_string(),
            posted_date: "2026-04-18".to_string(),
            authorized_date: None,
            amount_cents: 0,
            currency: "USD".to_string(),
            raw_name: "MONARCH SPLIT".to_string(),
            merchant_name: "Monarch Split".to_string(),
            is_pending: true,
            category_hint: None,
            notes: None,
            tags: vec![],
        }];
        apply_reconciliation_to_db(conn, "a-h119", &zero_h119, &[], &ReconcileConfig::default()).unwrap();
        apply_reconciliation_to_db(conn, "a-h119", &[], &["pend-h119".to_string()], &ReconcileConfig::default()).unwrap();

        let restored_children: Vec<(String, i64, i32)> = conn
            .prepare("SELECT id, amount_cents, is_pending FROM transactions WHERE parent_transaction_id = 'p-h119' ORDER BY id ASC")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            restored_children,
            vec![
                ("c1-h119".to_string(), -3000, 0),
                ("c2-h119".to_string(), -2000, 0),
            ],
            "H119: withdrawal after $0 modification must restore EXACT original $30/$20 split allocations: {restored_children:?}"
        );
    }

    // --- H121: "Springfield Bank" and unrelated "Springfield CU" MUST NOT auto-deduplicate ---
    feeds.lock().unwrap().insert(
        "h121_feed_a".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h121-a",
                "name": "Checking 4321",
                "currency": "USD",
                "balance": "1100.00",
                "balance-date": 1739577600,
                "org": { "name": "Springfield Bank", "domain": "" },
                "transactions": [
                    { "id": "h121-tx-a", "posted": 1739491200, "amount": "-15.00", "description": "H121 BANK TX" }
                ]
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "h121_feed_b".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h121-b",
                "name": "Checking 4321",
                "currency": "USD",
                "balance": "8800.00",
                "balance-date": 1739577600,
                "org": { "name": "Springfield CU", "domain": "" },
                "transactions": [
                    { "id": "h121-tx-b", "posted": 1739491200, "amount": "-77.00", "description": "H121 CU TX" }
                ]
            }]
        }),
    );
    let (_, _, c_h121a) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "Springfield Bank",
            "credentials": { "access_url": format!("{base_url}/feed/h121_feed_a") }
        })),
    )
    .await;
    let (_, _, c_h121b) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "Springfield CU",
            "credentials": { "access_url": format!("{base_url}/feed/h121_feed_b") }
        })),
    )
    .await;
    let h121a_conn = c_h121a["id"].as_str().unwrap().to_string();
    let h121b_conn = c_h121b["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h121a_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, sync_h121b) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h121b_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        sync_h121b["deduplicated_accounts"].as_u64(),
        Some(0),
        "H121: Springfield Bank and Springfield CU must never auto-deduplicate: {sync_h121b}"
    );

    server_handle.abort();
}

#[tokio::test]
async fn test_astra_round23_h122_to_h126_and_h128() {
    use hearth_connectors::reconcile::{apply_reconciliation_to_db, ReconcileConfig};
    use hearth_connectors::ConnectorTransaction;

    let (state, app, cookie_admin, cookie_member) = setup_household_with_two_users().await;
    let feeds: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let (base_url, server_handle) = start_fake_simplefin(Arc::clone(&feeds)).await;

    // --- H122: Deleting a maskless Private "Checking" at generic "First Bank" (keeping its connection)
    // and connecting another feed under the same owner must keep the new account Private ---
    feeds.lock().unwrap().insert(
        "h122_feed_1".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h122-1",
                "name": "Checking",
                "currency": "USD",
                "balance": "1000.00",
                "balance-date": 1739577600,
                "org": { "name": "First Bank", "domain": "" },
                "transactions": []
            }]
        }),
    );
    let (_, _, c_h122_1) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H122 First Bank 1",
            "credentials": { "access_url": format!("{base_url}/feed/h122_feed_1") }
        })),
    )
    .await;
    let h122_conn1 = c_h122_1["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h122_conn1}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h122_acct1: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h122_conn1], |r| r.get(0))
        .unwrap();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h122_acct1}"),
        Some(&cookie_admin),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    // Delete the Private account while retaining its connection (leaving a detached privacy marker)
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/accounts/{h122_acct1}"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);

    // Connect a second feed for the same owner with identical generic institution & maskless name
    feeds.lock().unwrap().insert(
        "h122_feed_2".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h122-2",
                "name": "Checking",
                "currency": "USD",
                "balance": "875.00",
                "balance-date": 1739577600,
                "org": { "name": "First Bank", "domain": "" },
                "transactions": [
                    { "id": "h122-secret", "posted": 1739577600, "amount": "-125.00", "description": "H122 PRIVATE CLINIC" }
                ]
            }]
        }),
    );
    let (_, _, c_h122_2) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H122 First Bank 2",
            "credentials": { "access_url": format!("{base_url}/feed/h122_feed_2") }
        })),
    )
    .await;
    let h122_conn2 = c_h122_2["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h122_conn2}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h122_vis2: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT visibility FROM accounts WHERE connection_id = ?1", [&h122_conn2], |r| r.get(0))
        .unwrap();
    assert_eq!(h122_vis2, "private", "H122: detached privacy marker at generic First Bank must keep new feed Private");
    let (_, _, member_txs_h122) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_member), None).await;
    assert!(!member_txs_h122.to_string().contains("H122 PRIVATE CLINIC"));

    // --- H123: Bank renaming a renamed Private account preserves historical provider alias for OFX statements ---
    feeds.lock().unwrap().insert(
        "h123_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h123",
                "name": "H123 Checking 9494",
                "currency": "USD",
                "balance": "1400.00",
                "balance-date": 1739577600,
                "org": { "name": "H123Bank", "domain": "h123bank.example" },
                "transactions": []
            }]
        }),
    );
    let (_, _, c_h123) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H123 Feed",
            "credentials": { "access_url": format!("{base_url}/feed/h123_feed") }
        })),
    )
    .await;
    let h123_conn = c_h123["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h123_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h123_acct_id: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h123_conn], |r| r.get(0))
        .unwrap();
    // User marks Private and renames to "H123 Personal"
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h123_acct_id}"),
        Some(&cookie_admin),
        Some(json!({ "visibility": "private", "name": "H123 Personal" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    // Bank subsequently renames the SAME external account to "H123 Everyday Checking 9494"
    feeds.lock().unwrap().insert(
        "h123_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h123",
                "name": "H123 Everyday Checking 9494",
                "currency": "USD",
                "balance": "1400.00",
                "balance-date": 1739664000,
                "org": { "name": "H123Bank", "domain": "h123bank.example" },
                "transactions": []
            }]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h123_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);

    // Import an older OFX statement still naming "H123 Checking 9494" -> must resolve to Private account!
    let ofx_h123 = r#"OFXHEADER:100
DATA:OFXSGML
VERSION:102
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD
<BANKACCTFROM><ACCTID>H123 Checking 9494</BANKACCTFROM>
<BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260415<TRNAMT>-63.00<FITID>H123-1<NAME>H123 PRIVATE THERAPY</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>"#;
    let (st, _, preview_h123) = send_json(
        &app,
        Method::POST,
        "/api/v1/import/preview",
        Some(&cookie_admin),
        Some(json!({ "format": "ofx", "content": ofx_h123 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "H123 preview failed: {preview_h123}");
    assert_eq!(
        preview_h123["rows"][0]["account_id"].as_str(),
        Some(h123_acct_id.as_str()),
        "H123: historical provider alias must resolve Private account after bank rename: {preview_h123}"
    );
    assert_eq!(preview_h123["rows"][0]["account_visibility"].as_str(), Some("private"));
    let (st, _, _) = send_json(&app, Method::POST, "/api/v1/import/commit", Some(&cookie_admin), Some(preview_h123)).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, member_txs_h123) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_member), None).await;
    assert!(!member_txs_h123.to_string().contains("H123 PRIVATE THERAPY"));

    // Preview/commit alias ambiguity consistency: creating a second visible account whose display
    // name matches "H123 Checking 9494" makes BOTH preview and commit reject with 409 Conflict!
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts",
        Some(&cookie_admin),
        Some(json!({
            "name": "H123 Checking 9494",
            "institution_name": "OtherBank",
            "account_type": "checking",
            "visibility": "shared",
            "current_balance_cents": 1000
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st_ambig, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/import/preview",
        Some(&cookie_admin),
        Some(json!({ "format": "ofx", "content": ofx_h123 })),
    )
    .await;
    assert_eq!(
        st_ambig,
        StatusCode::CONFLICT,
        "Preview must reject name vs provider_alias ambiguity with 409 Conflict"
    );
    // Also exercise stale commit rejection when an account becomes ambiguous after preview
    let (st_ambig_commit, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/import/commit",
        Some(&cookie_admin),
        Some(json!({
            "format": "ofx",
            "rows": [{
                "row_index": 0,
                "posted_date": "2026-04-15",
                "merchant_name": "H123 STALE AMBIGUOUS",
                "category_name": "Uncategorized",
                "account_name": "H123 Checking 9494",
                "account_id": h123_acct_id,
                "account_visibility": "private",
                "amount_cents": -1200,
                "currency": "USD",
                "status": "new",
                "tags": []
            }],
            "missing_categories": [],
            "total_rows": 1,
            "new_rows": 1,
            "duplicate_rows": 0
        })),
    )
    .await;
    assert_eq!(
        st_ambig_commit,
        StatusCode::CONFLICT,
        "Commit must also reject name vs provider_alias ambiguity with 409 Conflict"
    );

    // --- H124: OFX with <DTUSER> authorized_date commits cleanly without false 409;
    // stripping matched_transaction_id from a duplicate/pending_match row fails with 409 ---
    let (st, _, h124_acct) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts",
        Some(&cookie_admin),
        Some(json!({
            "name": "H124 Card",
            "institution_name": "Chase",
            "account_type": "credit",
            "visibility": "shared",
            "current_balance_cents": -5000
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let h124_acct_id = h124_acct["id"].as_str().unwrap().to_string();
    {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let now = "2026-04-02T00:00:00Z";
        conn.execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, is_pending, is_reviewed, is_hidden, is_transfer, user_locked_category, created_at, updated_at)
             VALUES ('t-h124-apr1', ?1, 'ext-h124-1', 'fp-h124-1', '2026-04-01', -2500, 'USD', 'BLUE BOTTLE', 'Blue Bottle', 'apr1 note', 1, 0, 0, 0, 0, ?2, ?2),
                    ('t-h124-apr2', ?1, 'ext-h124-2', 'fp-h124-2', '2026-04-02', -2500, 'USD', 'BLUE BOTTLE', 'Blue Bottle', 'apr2 note', 1, 0, 0, 0, 0, ?2, ?2)",
            rusqlite::params![&h124_acct_id, now],
        )
        .unwrap();
    }
    let ofx_h124 = r#"OFXHEADER:100
DATA:OFXSGML
VERSION:102
<OFX><CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS><CURDEF>USD
<CCACCTFROM><ACCTID>H124 Card</CCACCTFROM>
<BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260403<DTUSER>20260401<TRNAMT>-25.00<FITID>H124-1<NAME>BLUE BOTTLE</STMTTRN>
</BANKTRANLIST></CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1></OFX>"#;
    let (st, _, preview_h124) = send_json(
        &app,
        Method::POST,
        "/api/v1/import/preview",
        Some(&cookie_admin),
        Some(json!({ "format": "ofx", "content": ofx_h124 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "H124 preview failed: {preview_h124}");
    assert_eq!(preview_h124["rows"][0]["status"].as_str(), Some("pending_match"));
    assert_eq!(preview_h124["rows"][0]["authorized_date"].as_str(), Some("2026-04-01"));
    assert_eq!(
        preview_h124["rows"][0]["matched_transaction_id"].as_str(),
        Some("t-h124-apr1"),
        "H124: DTUSER=2026-04-01 must match the April 1 pending row: {preview_h124}"
    );

    // Stripping matched_transaction_id from a pending_match payload MUST fail with 409 Conflict
    let mut stripped_h124 = preview_h124.clone();
    stripped_h124["rows"][0].as_object_mut().unwrap().remove("matched_transaction_id");
    let (st_stripped, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/import/commit",
        Some(&cookie_admin),
        Some(stripped_h124),
    )
    .await;
    assert_eq!(
        st_stripped,
        StatusCode::CONFLICT,
        "Commit must reject pending_match/duplicate row with omitted matched_transaction_id"
    );

    // Committing the unmodified preview immediately MUST succeed 200 OK and promote t-h124-apr1!
    let (st_commit_h124, _, commit_h124) = send_json(
        &app,
        Method::POST,
        "/api/v1/import/commit",
        Some(&cookie_admin),
        Some(preview_h124),
    )
    .await;
    assert_eq!(
        st_commit_h124,
        StatusCode::OK,
        "H124: unmodified OFX preview with DTUSER must commit without false 409: {commit_h124}"
    );
    let (apr1_pend, apr2_pend): (i32, i32) = {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let p1: i32 = conn.query_row("SELECT is_pending FROM transactions WHERE id = 't-h124-apr1'", [], |r| r.get(0)).unwrap();
        let p2: i32 = conn.query_row("SELECT is_pending FROM transactions WHERE id = 't-h124-apr2'", [], |r| r.get(0)).unwrap();
        (p1, p2)
    };
    assert_eq!((apr1_pend, apr2_pend), (0, 1), "H124: April 1 pending row must be promoted while April 2 stays pending");

    // --- H125 & H126: Multi-sync pending retirement detach & Monarch $50 -> $0 -> $50/$60 split settlement ---
    {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let admin_id: String = conn.query_row("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], |r| r.get(0)).unwrap();
        let now = "2026-04-20T00:00:00Z";
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, created_at, updated_at)
             VALUES ('a-h125',   ?1, 'shared', 'H125 Card', 'Chase', 'credit', 'USD', -2500, 0, 0, 0, ?2, ?2),
                    ('a-h126',   ?1, 'shared', 'H126 Card', 'Chase', 'credit', 'USD', -5000, 0, 0, 0, ?2, ?2),
                    ('a-h126-b', ?1, 'shared', 'H126B Card', 'Chase', 'credit', 'USD', -5000, 0, 0, 0, ?2, ?2)",
            rusqlite::params![&admin_id, now],
        )
        .unwrap();

        // H125 Step 1: Sync pending $25 with ext=P
        let pend_p = vec![ConnectorTransaction {
            external_id: Some("plaid-h125-P".to_string()),
            account_external_id: "plaid-h125".to_string(),
            posted_date: "2026-04-20".to_string(),
            authorized_date: None,
            amount_cents: -2500,
            currency: "USD".to_string(),
            raw_name: "CORNER ROASTERS".to_string(),
            merchant_name: "Corner Roasters".to_string(),
            is_pending: true,
            category_hint: None,
            notes: None,
            tags: vec![],
        }];
        apply_reconciliation_to_db(conn, "a-h125", &pend_p, &[], &ReconcileConfig::default()).unwrap();

        // H125 Step 2: Statement import promotes P to posted (still carrying external_id = P)
        let stmt_p = vec![ConnectorTransaction {
            external_id: None,
            account_external_id: "H125 Card".to_string(),
            posted_date: "2026-04-20".to_string(),
            authorized_date: None,
            amount_cents: -2500,
            currency: "USD".to_string(),
            raw_name: "CORNER ROASTERS".to_string(),
            merchant_name: "Corner Roasters".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        }];
        let s_stmt = apply_reconciliation_to_db(conn, "a-h125", &stmt_p, &[], &ReconcileConfig::default()).unwrap();
        assert_eq!(s_stmt.promoted_pending, 1);

        // H125 Step 3 (Sync 2): Bank removes P ALONE (no settlement yet) -> must detach external_id = NULL
        apply_reconciliation_to_db(conn, "a-h125", &[], &["plaid-h125-P".to_string()], &ReconcileConfig::default()).unwrap();
        let ext_after_s2: Option<String> = conn
            .query_row("SELECT external_id FROM transactions WHERE account_id = 'a-h125'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(ext_after_s2, None, "H125: removing promoted pending ID P must detach external_id");

        // H125 Step 4 (Sync 3): Bank later delivers posted settlement S on a shifted date
        // WITHOUT authorized_date -> rebinds existing row with ZERO duplicate!
        let settle_s = vec![ConnectorTransaction {
            external_id: Some("plaid-h125-S".to_string()),
            account_external_id: "plaid-h125".to_string(),
            posted_date: "2026-04-21".to_string(),
            authorized_date: None,
            amount_cents: -2500,
            currency: "USD".to_string(),
            raw_name: "CORNER ROASTERS".to_string(),
            merchant_name: "Corner Roasters".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        }];
        let s_bank = apply_reconciliation_to_db(conn, "a-h125", &settle_s, &[], &ReconcileConfig::default()).unwrap();
        assert_eq!(s_bank.inserted, 0, "H125: later settlement S must not duplicate promoted row: {s_bank:?}");
        let h125_rows: Vec<(Option<String>, i32, i64)> = conn
            .prepare("SELECT external_id, is_pending, amount_cents FROM transactions WHERE account_id = 'a-h125'")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(h125_rows, vec![(Some("plaid-h125-S".to_string()), 0, -2500)]);
        let remaining_retired: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM statement_promoted_pending spp
                 JOIN transactions t ON t.id = spp.transaction_id
                 WHERE t.account_id = 'a-h125'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(remaining_retired, 0, "H125: statement_promoted_pending marker must clean up once S binds");

        // H126 (case A: exact $50 -> $0 -> $50 same-ID settlement; case B: proportional $50 -> $0 -> $60)
        for (acct, prefix, settle_cents, expected_c1, expected_c2) in [
            ("a-h126", "h126a", -5000_i64, -3000_i64, -2000_i64),
            ("a-h126-b", "h126b", -6000_i64, -3600_i64, -2400_i64),
        ] {
            let p_id = format!("p-{prefix}");
            let c1_id = format!("c1-{prefix}");
            let c2_id = format!("c2-{prefix}");
            let ext_id = format!("pend-{prefix}");
            conn.execute(
                "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, is_pending, is_reviewed, is_hidden, is_transfer, parent_transaction_id, user_locked_category, created_at, updated_at)
                 VALUES (?1, ?4, NULL, ?5, '2026-04-20', -5000, 'USD', 'MONARCH DINER', 'Monarch Diner', '', 0, 1, 1, 0, NULL, 0, ?8, ?8),
                        (?2, ?4, NULL, ?6, '2026-04-20', -3000, 'USD', 'MONARCH DINER', 'Monarch Diner', 'food', 0, 1, 0, 0, ?1, 0, ?8, ?8),
                        (?3, ?4, NULL, ?7, '2026-04-20', -2000, 'USD', 'MONARCH DINER', 'Monarch Diner', 'drink', 0, 1, 0, 0, ?1, 0, ?8, ?8)",
                rusqlite::params![&p_id, &c1_id, &c2_id, acct, format!("fp-{prefix}"), format!("fp-{prefix}-1"), format!("fp-{prefix}-2"), now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO monarch_transaction_links (account_id, source_key, transaction_id) VALUES (?1, ?2, ?3)",
                rusqlite::params![acct, format!("m-{prefix}"), &p_id],
            )
            .unwrap();

            // 1. Bind pending auth at $50
            apply_reconciliation_to_db(
                conn,
                acct,
                &[ConnectorTransaction {
                    external_id: Some(ext_id.clone()),
                    account_external_id: acct.to_string(),
                    posted_date: "2026-04-20".to_string(),
                    authorized_date: None,
                    amount_cents: -5000,
                    currency: "USD".to_string(),
                    raw_name: "MONARCH DINER".to_string(),
                    merchant_name: "Monarch Diner".to_string(),
                    is_pending: true,
                    category_hint: None,
                    notes: None,
                    tags: vec![],
                }],
                &[],
                &ReconcileConfig::default(),
            )
            .unwrap();

            // 2. Pending modification to $0
            apply_reconciliation_to_db(
                conn,
                acct,
                &[ConnectorTransaction {
                    external_id: Some(ext_id.clone()),
                    account_external_id: acct.to_string(),
                    posted_date: "2026-04-20".to_string(),
                    authorized_date: None,
                    amount_cents: 0,
                    currency: "USD".to_string(),
                    raw_name: "MONARCH DINER".to_string(),
                    merchant_name: "Monarch Diner".to_string(),
                    is_pending: true,
                    category_hint: None,
                    notes: None,
                    tags: vec![],
                }],
                &[],
                &ReconcileConfig::default(),
            )
            .unwrap();

            // 3. Settle SAME external_id at settle_cents (is_pending = false)
            apply_reconciliation_to_db(
                conn,
                acct,
                &[ConnectorTransaction {
                    external_id: Some(ext_id.clone()),
                    account_external_id: acct.to_string(),
                    posted_date: "2026-04-21".to_string(),
                    authorized_date: None,
                    amount_cents: settle_cents,
                    currency: "USD".to_string(),
                    raw_name: "MONARCH DINER".to_string(),
                    merchant_name: "Monarch Diner".to_string(),
                    is_pending: false,
                    category_hint: None,
                    notes: None,
                    tags: vec![],
                }],
                &[],
                &ReconcileConfig::default(),
            )
            .unwrap();

            let settled_children: Vec<(String, i64, i32)> = conn
                .prepare("SELECT id, amount_cents, is_pending FROM transactions WHERE parent_transaction_id = ?1 ORDER BY id ASC")
                .unwrap()
                .query_map([&p_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap();
            assert_eq!(
                settled_children,
                vec![
                    (c1_id, expected_c1, 0),
                    (c2_id, expected_c2, 0),
                ],
                "H126 ({prefix}): settling after $0 pending auth must restore split proportions: {settled_children:?}"
            );
        }
    }

    // --- H128: "Springfield Bank" and unrelated "Springfield FCU" / "Springfield FSB" MUST NOT auto-deduplicate ---
    feeds.lock().unwrap().insert(
        "h128_bank".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h128-bank",
                "name": "Checking 4321",
                "currency": "USD",
                "balance": "1100.00",
                "balance-date": 1739577600,
                "org": { "name": "Springfield Bank", "domain": "" },
                "transactions": [
                    { "id": "h128-tx-bank", "posted": 1739491200, "amount": "-15.00", "description": "H128 BANK TX" }
                ]
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "h128_fcu".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h128-fcu",
                "name": "Checking 4321",
                "currency": "USD",
                "balance": "8800.00",
                "balance-date": 1739577600,
                "org": { "name": "Springfield FCU", "domain": "" },
                "transactions": [
                    { "id": "h128-tx-fcu", "posted": 1739491200, "amount": "-77.00", "description": "H128 FCU TX" }
                ]
            }]
        }),
    );
    let (_, _, c_h128_bank) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "Springfield Bank",
            "credentials": { "access_url": format!("{base_url}/feed/h128_bank") }
        })),
    )
    .await;
    let (_, _, c_h128_fcu) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "Springfield FCU",
            "credentials": { "access_url": format!("{base_url}/feed/h128_fcu") }
        })),
    )
    .await;
    let h128_bank_conn = c_h128_bank["id"].as_str().unwrap().to_string();
    let h128_fcu_conn = c_h128_fcu["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h128_bank_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, sync_h128_fcu) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h128_fcu_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        sync_h128_fcu["deduplicated_accounts"].as_u64(),
        Some(0),
        "H128: Springfield Bank and Springfield FCU must never auto-deduplicate: {sync_h128_fcu}"
    );
    // Also verify Springfield FSB never auto-deduplicates with Springfield Bank
    feeds.lock().unwrap().insert(
        "h128_fsb".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h128-fsb",
                "name": "Checking 4321",
                "currency": "USD",
                "balance": "4400.00",
                "balance-date": 1739577600,
                "org": { "name": "Springfield FSB", "domain": "" },
                "transactions": [
                    { "id": "h128-tx-fsb", "posted": 1739491200, "amount": "-33.00", "description": "H128 FSB TX" }
                ]
            }]
        }),
    );
    let (_, _, c_h128_fsb) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "Springfield FSB",
            "credentials": { "access_url": format!("{base_url}/feed/h128_fsb") }
        })),
    )
    .await;
    let h128_fsb_conn = c_h128_fsb["id"].as_str().unwrap().to_string();
    let (st, _, sync_h128_fsb) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h128_fsb_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        sync_h128_fsb["deduplicated_accounts"].as_u64(),
        Some(0),
        "H128: Springfield Bank and Springfield FSB must never auto-deduplicate: {sync_h128_fsb}"
    );

    server_handle.abort();
}

#[tokio::test]
async fn test_astra_round24_h129_to_h134_and_m55() {
    use hearth_connectors::reconcile::{apply_reconciliation_to_db, ReconcileConfig};
    use hearth_connectors::ConnectorTransaction;

    let (state, app, cookie_admin, cookie_member) = setup_household_with_two_users().await;
    let feeds: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let (base_url, server_handle) = start_fake_simplefin(Arc::clone(&feeds)).await;

    // --- H129: Upgrading a legacy v7 Private connected account (provider_name = NULL)
    // preserves its historical bank name even if the first post-upgrade sync renames it ---
    let h129_conn_id: String = {
        let (_, _, c_h129) = send_json(
            &app,
            Method::POST,
            "/api/v1/connections",
            Some(&cookie_admin),
            Some(json!({
                "connector_kind": "simplefin",
                "display_name": "H129 Legacy Bank",
                "credentials": { "access_url": format!("{base_url}/feed/h129_feed") }
            })),
        )
        .await;
        c_h129["id"].as_str().unwrap().to_string()
    };
    {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let admin_id: String = conn.query_row("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], |r| r.get(0)).unwrap();
        let now = "2026-04-01T00:00:00Z";
        // Simulate a legacy v7 account upgraded with provider_name = NULL and no aliases yet
        conn.execute(
            "INSERT INTO accounts (id, connection_id, external_id, owner_user_id, visibility, name, provider_name, is_name_custom, account_type, institution_name, mask, currency, current_balance_cents, is_manual, is_hidden, created_at, updated_at)
             VALUES ('a-h129-legacy', ?1, 'sf-h129-ext', ?2, 'private', 'H129 Legacy Checking 9191', NULL, 0, 'checking', 'H129Bank', '9191', 'USD', 200000, 0, 0, ?3, ?3)",
            rusqlite::params![&h129_conn_id, &admin_id, now],
        )
        .unwrap();
        // Run migrate() to exercise the idempotent post-migration backfill (leaving accounts.provider_name untouched!)
        db.migrate().unwrap();
        let prov_still_null: Option<String> = conn
            .query_row("SELECT provider_name FROM accounts WHERE id = 'a-h129-legacy'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(prov_still_null, None, "H129: backfill must not mutate accounts.provider_name (Monarch digest safety)");
    }
    // First post-upgrade sync changes bank product name to "H129 Modern Checking 9191"
    feeds.lock().unwrap().insert(
        "h129_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h129-ext",
                "name": "H129 Modern Checking 9191",
                "currency": "USD",
                "balance": "2000.00",
                "balance-date": 1739664000,
                "org": { "name": "H129Bank", "domain": "h129bank.example" },
                "transactions": []
            }]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h129_conn_id}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    // Older OFX statement naming "H129 Legacy Checking 9191" MUST still resolve to Private a-h129-legacy!
    let ofx_h129 = r#"OFXHEADER:100
DATA:OFXSGML
VERSION:102
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD
<BANKACCTFROM><ACCTID>H129 Legacy Checking 9191</BANKACCTFROM>
<BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260415<TRNAMT>-88.00<FITID>H129-1<NAME>H129 LEGACY PRIVATE TX</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>"#;
    let (st, _, preview_h129) = send_json(
        &app,
        Method::POST,
        "/api/v1/import/preview",
        Some(&cookie_admin),
        Some(json!({ "format": "ofx", "content": ofx_h129 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "H129 preview failed: {preview_h129}");
    assert_eq!(preview_h129["rows"][0]["account_id"].as_str(), Some("a-h129-legacy"));
    assert_eq!(preview_h129["rows"][0]["account_visibility"].as_str(), Some("private"));
    let (st, _, _) = send_json(&app, Method::POST, "/api/v1/import/commit", Some(&cookie_admin), Some(preview_h129)).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, member_txs_h129) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_member), None).await;
    assert!(!member_txs_h129.to_string().contains("H129 LEGACY PRIVATE TX"));

    // --- H130: Secondary-feed provider names (including before a secondary rename) resolve Private statements ---
    feeds.lock().unwrap().insert(
        "h130_primary".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h130-p",
                "name": "H130 Primary 3030",
                "currency": "USD",
                "balance": "3100.00",
                "balance-date": 1739577600,
                "org": { "name": "H130Bank", "domain": "h130bank.example" },
                "transactions": [
                    { "id": "h130-p1", "posted": 1739404800, "amount": "-14.00", "description": "H130 CAFE" },
                    { "id": "h130-p2", "posted": 1739491200, "amount": "-22.00", "description": "H130 MARKET" }
                ]
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "h130_secondary".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h130-s",
                "name": "H130 Secondary Product 3030",
                "currency": "USD",
                "balance": "3100.00",
                "balance-date": 1739577600,
                "org": { "name": "H130Bank", "domain": "h130bank.example" },
                "transactions": [
                    { "id": "h130-s1", "posted": 1739404800, "amount": "-14.00", "description": "H130 CAFE" },
                    { "id": "h130-s2", "posted": 1739491200, "amount": "-22.00", "description": "H130 MARKET" }
                ]
            }]
        }),
    );
    let (_, _, c_h130_p) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H130 Primary",
            "credentials": { "access_url": format!("{base_url}/feed/h130_primary") }
        })),
    )
    .await;
    let h130_p_conn = c_h130_p["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h130_p_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h130_p_acct: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h130_p_conn], |r| r.get(0))
        .unwrap();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h130_p_acct}"),
        Some(&cookie_admin),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, c_h130_s) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H130 Secondary",
            "credentials": { "access_url": format!("{base_url}/feed/h130_secondary") }
        })),
    )
    .await;
    let h130_s_conn = c_h130_s["id"].as_str().unwrap().to_string();
    let (st, _, res_h130_s) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h130_s_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(res_h130_s["deduplicated_accounts"].as_u64(), Some(1));

    // Secondary feed later renames its label too; BOTH old and new secondary labels must resolve Private primary!
    feeds.lock().unwrap().insert(
        "h130_secondary".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h130-s",
                "name": "H130 Secondary Renamed 3030",
                "currency": "USD",
                "balance": "3100.00",
                "balance-date": 1739664000,
                "org": { "name": "H130Bank", "domain": "h130bank.example" },
                "transactions": []
            }]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h130_s_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);

    for label in ["H130 Secondary Product 3030", "H130 Secondary Renamed 3030"] {
        let ofx = format!(
            "OFXHEADER:100\nDATA:OFXSGML\nVERSION:102\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD\n<BANKACCTFROM><ACCTID>{label}</BANKACCTFROM>\n<BANKTRANLIST>\n<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260416<TRNAMT>-19.00<FITID>H130-{label}<NAME>H130 SECRET {label}</STMTTRN>\n</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>"
        );
        let (st, _, prev) = send_json(
            &app,
            Method::POST,
            "/api/v1/import/preview",
            Some(&cookie_admin),
            Some(json!({ "format": "ofx", "content": ofx })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "H130 preview failed for {label}: {prev}");
        assert_eq!(prev["rows"][0]["account_id"].as_str(), Some(h130_p_acct.as_str()));
        assert_eq!(prev["rows"][0]["account_visibility"].as_str(), Some("private"));
    }

    // --- H131: Historical provider aliases protect maskless Private account across bank rename during sync ---
    feeds.lock().unwrap().insert(
        "h131_feed_1".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h131-1",
                "name": "Checking",
                "currency": "USD",
                "balance": "1000.00",
                "balance-date": 1739577600,
                "org": { "name": "Second Bank", "domain": "" },
                "transactions": []
            }]
        }),
    );
    let (_, _, c_h131_1) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H131 Second Bank 1",
            "credentials": { "access_url": format!("{base_url}/feed/h131_feed_1") }
        })),
    )
    .await;
    let h131_conn1 = c_h131_1["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h131_conn1}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h131_acct1: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h131_conn1], |r| r.get(0))
        .unwrap();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h131_acct1}"),
        Some(&cookie_admin),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Bank renames the maskless Private account from "Checking" to "Everyday Checking"
    feeds.lock().unwrap().insert(
        "h131_feed_1".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h131-1",
                "name": "Everyday Checking",
                "currency": "USD",
                "balance": "1000.00",
                "balance-date": 1739664000,
                "org": { "name": "Second Bank", "domain": "" },
                "transactions": []
            }]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h131_conn1}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);

    // Another same-owner connection later reports old label "Checking" with 0 overlapping txs -> MUST stay Private!
    feeds.lock().unwrap().insert(
        "h131_feed_2".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h131-2",
                "name": "Checking",
                "currency": "USD",
                "balance": "920.00",
                "balance-date": 1739664000,
                "org": { "name": "Second Bank", "domain": "" },
                "transactions": [
                    { "id": "h131-secret", "posted": 1739664000, "amount": "-80.00", "description": "H131 PRIVATE PHARMACY" }
                ]
            }]
        }),
    );
    let (_, _, c_h131_2) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H131 Second Bank 2",
            "credentials": { "access_url": format!("{base_url}/feed/h131_feed_2") }
        })),
    )
    .await;
    let h131_conn2 = c_h131_2["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h131_conn2}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h131_vis2: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT visibility FROM accounts WHERE connection_id = ?1", [&h131_conn2], |r| r.get(0))
        .unwrap();
    assert_eq!(h131_vis2, "private", "H131: historical provider alias must keep renamed maskless account Private");
    let (_, _, member_txs_h131) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_member), None).await;
    assert!(!member_txs_h131.to_string().contains("H131 PRIVATE PHARMACY"));

    // --- H132, H133, H134: Reconciliation provenance, consistent retired scoring, zeroed Monarch diff-ID settlement ---
    {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let admin_id: String = conn.query_row("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], |r| r.get(0)).unwrap();
        let now = "2026-04-20T00:00:00Z";
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, created_at, updated_at)
             VALUES ('a-h132',    ?1, 'shared', 'H132 Card',  'Chase', 'credit', 'USD', -2500, 0, 0, 0, ?2, ?2),
                    ('a-h133-ab', ?1, 'shared', 'H133AB Card','Chase', 'credit', 'USD', -2500, 0, 0, 0, ?2, ?2),
                    ('a-h133-ba', ?1, 'shared', 'H133BA Card','Chase', 'credit', 'USD', -2500, 0, 0, 0, ?2, ?2),
                    ('a-h134',    ?1, 'shared', 'H134 Card',  'Chase', 'credit', 'USD', -5000, 0, 0, 0, ?2, ?2)",
            rusqlite::params![&admin_id, now],
        )
        .unwrap();

        // H132: Ordinary bank-posted transaction reported in `removed_external_ids` MUST NOT become
        // a settlement candidate that gets overwritten by a different purchase within 5 days!
        apply_reconciliation_to_db(
            conn,
            "a-h132",
            &[ConnectorTransaction {
                external_id: Some("bank-h132-posted1".to_string()),
                account_external_id: "a-h132".to_string(),
                posted_date: "2026-04-20".to_string(),
                authorized_date: None,
                amount_cents: -2500,
                currency: "USD".to_string(),
                raw_name: "HARBOR GRILL".to_string(),
                merchant_name: "Harbor Grill".to_string(),
                is_pending: false,
                category_hint: None,
                notes: Some("original posted dinner".to_string()),
                tags: vec![],
            }],
            &[],
            &ReconcileConfig::default(),
        )
        .unwrap();
        // Bank reports removed=[bank-h132-posted1], then a different $30 purchase 2 days later
        apply_reconciliation_to_db(
            conn,
            "a-h132",
            &[],
            &["bank-h132-posted1".to_string()],
            &ReconcileConfig::default(),
        )
        .unwrap();
        let s_h132 = apply_reconciliation_to_db(
            conn,
            "a-h132",
            &[ConnectorTransaction {
                external_id: Some("bank-h132-posted2".to_string()),
                account_external_id: "a-h132".to_string(),
                posted_date: "2026-04-22".to_string(),
                authorized_date: None,
                amount_cents: -3000,
                currency: "USD".to_string(),
                raw_name: "HARBOR GRILL".to_string(),
                merchant_name: "Harbor Grill".to_string(),
                is_pending: false,
                category_hint: None,
                notes: None,
                tags: vec![],
            }],
            &[],
            &ReconcileConfig::default(),
        )
        .unwrap();
        assert_eq!(s_h132.inserted, 1, "H132: different purchase after ordinary posted removal must insert separately: {s_h132:?}");
        assert_eq!(s_h132.promoted_pending, 0, "H132: ordinary removed posted row must not be overwritten");
        let h132_rows: Vec<(Option<String>, i64, String)> = conn
            .prepare("SELECT external_id, amount_cents, notes FROM transactions WHERE account_id = 'a-h132' ORDER BY posted_date ASC")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            h132_rows,
            vec![
                (Some("bank-h132-posted1".to_string()), -2500, "original posted dinner".to_string()),
                (Some("bank-h132-posted2".to_string()), -3000, "".to_string()),
            ]
        );

        // H133: On a retired $25 statement-promoted pending row, an exact same-day $25 settlement
        // MUST beat a weaker shifted-date $30 purchase in BOTH incoming orders!
        for (acct, exact_first) in [("a-h133-ab", true), ("a-h133-ba", false)] {
            // 1. Pending $25 -> 2. Statement promotion -> 3. Bank removes P
            apply_reconciliation_to_db(
                conn,
                acct,
                &[ConnectorTransaction {
                    external_id: Some("plaid-h133-P".to_string()),
                    account_external_id: acct.to_string(),
                    posted_date: "2026-04-20".to_string(),
                    authorized_date: None,
                    amount_cents: -2500,
                    currency: "USD".to_string(),
                    raw_name: "NOODLE HOUSE".to_string(),
                    merchant_name: "Noodle House".to_string(),
                    is_pending: true,
                    category_hint: None,
                    notes: Some("exact dinner note".to_string()),
                    tags: vec![],
                }],
                &[],
                &ReconcileConfig::default(),
            )
            .unwrap();
            apply_reconciliation_to_db(
                conn,
                acct,
                &[ConnectorTransaction {
                    external_id: None,
                    account_external_id: acct.to_string(),
                    posted_date: "2026-04-20".to_string(),
                    authorized_date: None,
                    amount_cents: -2500,
                    currency: "USD".to_string(),
                    raw_name: "NOODLE HOUSE".to_string(),
                    merchant_name: "Noodle House".to_string(),
                    is_pending: false,
                    category_hint: None,
                    notes: None,
                    tags: vec![],
                }],
                &[],
                &ReconcileConfig::default(),
            )
            .unwrap();
            apply_reconciliation_to_db(conn, acct, &[], &["plaid-h133-P".to_string()], &ReconcileConfig::default()).unwrap();

            // 4. Sync delivers BOTH exact same-day $25 settlement AND next-day $30 purchase
            let exact_25 = ConnectorTransaction {
                external_id: Some("plaid-h133-S25".to_string()),
                account_external_id: acct.to_string(),
                posted_date: "2026-04-20".to_string(),
                authorized_date: None,
                amount_cents: -2500,
                currency: "USD".to_string(),
                raw_name: "NOODLE HOUSE".to_string(),
                merchant_name: "Noodle House".to_string(),
                is_pending: false,
                category_hint: None,
                notes: None,
                tags: vec![],
            };
            let shifted_30 = ConnectorTransaction {
                external_id: Some("plaid-h133-S30".to_string()),
                account_external_id: acct.to_string(),
                posted_date: "2026-04-21".to_string(),
                authorized_date: None,
                amount_cents: -3000,
                currency: "USD".to_string(),
                raw_name: "NOODLE HOUSE".to_string(),
                merchant_name: "Noodle House".to_string(),
                is_pending: false,
                category_hint: None,
                notes: None,
                tags: vec![],
            };
            let batch = if exact_first {
                vec![exact_25, shifted_30]
            } else {
                vec![shifted_30, exact_25]
            };
            let s_h133 = apply_reconciliation_to_db(conn, acct, &batch, &[], &ReconcileConfig::default()).unwrap();
            assert_eq!(s_h133.promoted_pending, 1, "H133 ({acct}): exact settlement must claim retired row: {s_h133:?}");
            assert_eq!(s_h133.inserted, 1, "H133 ({acct}): next-day $30 must insert separately: {s_h133:?}");
            let rows: Vec<(Option<String>, i64, String)> = conn
                .prepare("SELECT external_id, amount_cents, notes FROM transactions WHERE account_id = ?1 ORDER BY external_id ASC")
                .unwrap()
                .query_map([acct], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap();
            assert_eq!(
                rows,
                vec![
                    (Some("plaid-h133-S25".to_string()), -2500, "exact dinner note".to_string()),
                    (Some("plaid-h133-S30".to_string()), -3000, "".to_string()),
                ],
                "H133 ({acct}): exact $25 must inherit user note regardless of order: {rows:?}"
            );
        }

        // H134: $50 Monarch split ($30/$20) -> bind pending P -> modify P to $0 ->
        // settle under DIFFERENT external_id S with removed=[P] -> 1 parent (ext=S) + exact $30/$20!
        conn.execute(
            "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, is_pending, is_reviewed, is_hidden, is_transfer, parent_transaction_id, user_locked_category, created_at, updated_at)
             VALUES ('p-h134',  'a-h134', NULL, 'fp-h134',   '2026-04-20', -5000, 'USD', 'MONARCH BISTRO', 'Monarch Bistro', '', 0, 1, 1, 0, NULL,     0, ?1, ?1),
                    ('c1-h134', 'a-h134', NULL, 'fp-h134-1', '2026-04-20', -3000, 'USD', 'MONARCH BISTRO', 'Monarch Bistro', 'entree', 0, 1, 0, 0, 'p-h134', 0, ?1, ?1),
                    ('c2-h134', 'a-h134', NULL, 'fp-h134-2', '2026-04-20', -2000, 'USD', 'MONARCH BISTRO', 'Monarch Bistro', 'dessert', 0, 1, 0, 0, 'p-h134', 0, ?1, ?1)",
            [now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO monarch_transaction_links (account_id, source_key, transaction_id) VALUES ('a-h134', 'm-h134', 'p-h134')",
            [],
        )
        .unwrap();
        apply_reconciliation_to_db(
            conn,
            "a-h134",
            &[ConnectorTransaction {
                external_id: Some("plaid-h134-P".to_string()),
                account_external_id: "a-h134".to_string(),
                posted_date: "2026-04-20".to_string(),
                authorized_date: None,
                amount_cents: -5000,
                currency: "USD".to_string(),
                raw_name: "MONARCH BISTRO".to_string(),
                merchant_name: "Monarch Bistro".to_string(),
                is_pending: true,
                category_hint: None,
                notes: None,
                tags: vec![],
            }],
            &[],
            &ReconcileConfig::default(),
        )
        .unwrap();
        apply_reconciliation_to_db(
            conn,
            "a-h134",
            &[ConnectorTransaction {
                external_id: Some("plaid-h134-P".to_string()),
                account_external_id: "a-h134".to_string(),
                posted_date: "2026-04-20".to_string(),
                authorized_date: None,
                amount_cents: 0,
                currency: "USD".to_string(),
                raw_name: "MONARCH BISTRO".to_string(),
                merchant_name: "Monarch Bistro".to_string(),
                is_pending: true,
                category_hint: None,
                notes: None,
                tags: vec![],
            }],
            &[],
            &ReconcileConfig::default(),
        )
        .unwrap();
        let s_h134 = apply_reconciliation_to_db(
            conn,
            "a-h134",
            &[ConnectorTransaction {
                external_id: Some("plaid-h134-S".to_string()),
                account_external_id: "a-h134".to_string(),
                posted_date: "2026-04-21".to_string(),
                authorized_date: Some("2026-04-20".to_string()),
                amount_cents: -5000,
                currency: "USD".to_string(),
                raw_name: "MONARCH BISTRO".to_string(),
                merchant_name: "Monarch Bistro".to_string(),
                is_pending: false,
                category_hint: None,
                notes: None,
                tags: vec![],
            }],
            &["plaid-h134-P".to_string()],
            &ReconcileConfig::default(),
        )
        .unwrap();
        assert_eq!(s_h134.inserted, 0, "H134: different-ID settlement after $0 auth must not duplicate: {s_h134:?}");
        assert_eq!(s_h134.promoted_pending, 1, "H134: must promote zeroed Monarch pending row to S");
        let root_rows_h134: Vec<(String, Option<String>, i64, i32)> = conn
            .prepare("SELECT id, external_id, amount_cents, is_pending FROM transactions WHERE account_id = 'a-h134' AND parent_transaction_id IS NULL")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(root_rows_h134, vec![("p-h134".to_string(), Some("plaid-h134-S".to_string()), -5000, 0)]);
        let child_rows_h134: Vec<(String, i64, i32)> = conn
            .prepare("SELECT id, amount_cents, is_pending FROM transactions WHERE parent_transaction_id = 'p-h134' ORDER BY id ASC")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            child_rows_h134,
            vec![("c1-h134".to_string(), -3000, 0), ("c2-h134".to_string(), -2000, 0)],
            "H134: split children must restore exact $30/$20 on different-ID settlement"
        );
    }

    // --- M55: Commit strictly rejects unbound duplicate/pending_match rows, duplicate missing matched_transaction_id,
    // and resolved rows missing account_visibility ---
    let (st_dup_unbound, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/import/commit",
        Some(&cookie_admin),
        Some(json!({
            "format": "ofx",
            "rows": [{
                "row_index": 0,
                "posted_date": "2026-04-20",
                "merchant_name": "M55 UNBOUND DUP",
                "category_name": "Uncategorized",
                "account_name": "M55 Ghost Account",
                "amount_cents": -1000,
                "currency": "USD",
                "status": "duplicate",
                "tags": []
            }],
            "missing_categories": [],
            "total_rows": 1,
            "new_rows": 0,
            "duplicate_rows": 1
        })),
    )
    .await;
    assert_eq!(st_dup_unbound, StatusCode::CONFLICT, "M55: unbound duplicate row must return 409");

    let (st_pend_unbound, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/import/commit",
        Some(&cookie_admin),
        Some(json!({
            "format": "ofx",
            "rows": [{
                "row_index": 0,
                "posted_date": "2026-04-20",
                "merchant_name": "M55 UNBOUND PEND",
                "category_name": "Uncategorized",
                "account_name": "M55 Ghost Pending Account",
                "amount_cents": -1500,
                "currency": "USD",
                "status": "pending_match",
                "tags": []
            }],
            "missing_categories": [],
            "total_rows": 1,
            "new_rows": 1,
            "duplicate_rows": 0
        })),
    )
    .await;
    assert_eq!(st_pend_unbound, StatusCode::CONFLICT, "M55: unbound pending_match row must return 409 instead of creating Shared account");
    let ghost_acct_count: i64 = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT COUNT(*) FROM accounts WHERE name = 'M55 Ghost Pending Account'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(ghost_acct_count, 0);

    // Resolved duplicate missing matched_transaction_id AND resolved new row missing account_visibility
    let (st_dup_noid, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/import/commit",
        Some(&cookie_admin),
        Some(json!({
            "format": "ofx",
            "rows": [{
                "row_index": 0,
                "posted_date": "2026-04-20",
                "merchant_name": "M55 NO MATCH ID",
                "category_name": "Uncategorized",
                "account_name": "H132 Card",
                "account_id": "a-h132",
                "account_visibility": "shared",
                "amount_cents": -2500,
                "currency": "USD",
                "status": "duplicate",
                "tags": []
            }],
            "missing_categories": [],
            "total_rows": 1,
            "new_rows": 0,
            "duplicate_rows": 1
        })),
    )
    .await;
    assert_eq!(st_dup_noid, StatusCode::CONFLICT, "M55: duplicate row missing matched_transaction_id must return 409");

    let (st_novis, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/import/commit",
        Some(&cookie_admin),
        Some(json!({
            "format": "ofx",
            "rows": [{
                "row_index": 0,
                "posted_date": "2026-04-20",
                "merchant_name": "M55 NO VIS",
                "category_name": "Uncategorized",
                "account_name": "H132 Card",
                "account_id": "a-h132",
                "amount_cents": -1100,
                "currency": "USD",
                "status": "new",
                "tags": []
            }],
            "missing_categories": [],
            "total_rows": 1,
            "new_rows": 1,
            "duplicate_rows": 0
        })),
    )
    .await;
    assert_eq!(st_novis, StatusCode::CONFLICT, "M55: resolved account row missing account_visibility must return 409");

    server_handle.abort();
}

#[tokio::test]
async fn test_astra_round25_h136_to_h138_and_m57_m58() {
    use hearth_connectors::reconcile::{apply_reconciliation_to_db, ReconcileConfig};
    use hearth_connectors::ConnectorTransaction;

    let (state, app, cookie_admin, cookie_member) = setup_household_with_two_users().await;
    let feeds: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let (base_url, server_handle) = start_fake_simplefin(Arc::clone(&feeds)).await;

    // --- H136: Historical Private aliases survive account deletion on detached privacy markers ---
    feeds.lock().unwrap().insert(
        "h136_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h136-1",
                "name": "Checking",
                "currency": "USD",
                "balance": "1000.00",
                "balance-date": 1739577600,
                "org": { "name": "Third Bank", "domain": "" },
                "transactions": []
            }]
        }),
    );
    let (_, _, c_h136) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "H136 Third Bank",
            "credentials": { "access_url": format!("{base_url}/feed/h136_feed") }
        })),
    )
    .await;
    let h136_conn = c_h136["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h136_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h136_acct: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&h136_conn], |r| r.get(0))
        .unwrap();
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{h136_acct}"),
        Some(&cookie_admin),
        Some(json!({ "visibility": "private" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Bank renames the maskless Private account from "Checking" to "Everyday Checking"
    feeds.lock().unwrap().insert(
        "h136_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h136-1",
                "name": "Everyday Checking",
                "currency": "USD",
                "balance": "1000.00",
                "balance-date": 1739664000,
                "org": { "name": "Third Bank", "domain": "" },
                "transactions": []
            }]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h136_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);

    // Delete the renamed Private account -> detached privacy marker MUST preserve historical "Checking" alias!
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/accounts/{h136_acct}"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);

    // First rematerialize on the SAME external_id ("sf-h136-1") still named "Everyday Checking"
    // (consuming the `retained_private` marker and copying `privacy_marker_aliases` back into
    // `account_provider_aliases` BEFORE the cascade delete!).
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h136_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h136_remat_acct: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM accounts WHERE connection_id = ?1 AND external_id = 'sf-h136-1'", [&h136_conn], |r| r.get(0))
        .unwrap();
    // Verify an older OFX statement naming "Checking" still resolves to the rematerialized Private account!
    let ofx_h136_remat = r#"OFXHEADER:100
DATA:OFXSGML
VERSION:102
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD
<BANKACCTFROM><ACCTID>Checking</BANKACCTFROM>
<BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260417<TRNAMT>-15.00<FITID>H136-REMAT-1<NAME>H136 REMAT PRIVATE TX</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>"#;
    let (st, _, prev_h136) = send_json(
        &app,
        Method::POST,
        "/api/v1/import/preview",
        Some(&cookie_admin),
        Some(json!({ "format": "ofx", "content": ofx_h136_remat })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "H136 rematerialized alias preview failed: {prev_h136}");
    assert_eq!(prev_h136["rows"][0]["account_id"].as_str(), Some(h136_remat_acct.as_str()));
    assert_eq!(prev_h136["rows"][0]["account_visibility"].as_str(), Some("private"));

    // Delete again, then rotate to a replacement external ID reporting old label "Checking" with
    // 0 overlapping txs -> MUST STILL stay Private!
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/accounts/{h136_remat_acct}"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);

    // Replacement external ID on the feed reports old label "Checking" with 0 overlapping txs -> MUST stay Private!
    feeds.lock().unwrap().insert(
        "h136_feed".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-h136-2-replaced",
                "name": "Checking",
                "currency": "USD",
                "balance": "910.00",
                "balance-date": 1739750400,
                "org": { "name": "Third Bank", "domain": "" },
                "transactions": [
                    { "id": "h136-secret", "posted": 1739750400, "amount": "-90.00", "description": "H136 PRIVATE SPECIALIST" }
                ]
            }]
        }),
    );
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{h136_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let h136_vis_new: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT visibility FROM accounts WHERE connection_id = ?1", [&h136_conn], |r| r.get(0))
        .unwrap();
    assert_eq!(h136_vis_new, "private", "H136: deleted renamed Private account must keep historical alias on marker");
    let (_, _, member_txs_h136) = send_json(&app, Method::GET, "/api/v1/transactions", Some(&cookie_member), None).await;
    assert!(!member_txs_h136.to_string().contains("H136 PRIVATE SPECIALIST"));

    // --- M57: Separating a secondary feed detaches its secondary-only alias from the former primary ---
    feeds.lock().unwrap().insert(
        "m57_primary".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-m57-p",
                "name": "M57 Primary 5757",
                "currency": "USD",
                "balance": "2000.00",
                "balance-date": 1739577600,
                "org": { "name": "M57Bank", "domain": "m57bank.example" },
                "transactions": [
                    { "id": "m57-p1", "posted": 1739404800, "amount": "-11.00", "description": "M57 BAKERY" },
                    { "id": "m57-p2", "posted": 1739491200, "amount": "-22.00", "description": "M57 DELI" }
                ]
            }]
        }),
    );
    feeds.lock().unwrap().insert(
        "m57_secondary".to_string(),
        json!({
            "errors": [],
            "accounts": [{
                "id": "sf-m57-s",
                "name": "M57 Secondary Label 5757",
                "currency": "USD",
                "balance": "2000.00",
                "balance-date": 1739577600,
                "org": { "name": "M57Bank", "domain": "m57bank.example" },
                "transactions": [
                    { "id": "m57-s1", "posted": 1739404800, "amount": "-11.00", "description": "M57 BAKERY" },
                    { "id": "m57-s2", "posted": 1739491200, "amount": "-22.00", "description": "M57 DELI" }
                ]
            }]
        }),
    );
    let (_, _, c_m57_p) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "M57 Primary",
            "credentials": { "access_url": format!("{base_url}/feed/m57_primary") }
        })),
    )
    .await;
    let m57_p_conn = c_m57_p["id"].as_str().unwrap().to_string();
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{m57_p_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, c_m57_s) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "M57 Secondary",
            "credentials": { "access_url": format!("{base_url}/feed/m57_secondary") }
        })),
    )
    .await;
    let m57_s_conn = c_m57_s["id"].as_str().unwrap().to_string();
    let (st, _, res_m57_s) = send_json(&app, Method::POST, &format!("/api/v1/connections/{m57_s_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(res_m57_s["deduplicated_accounts"].as_u64(), Some(1));

    // Separate the secondary feed and sync to materialize its own account
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{m57_s_conn}/links/separate"),
        Some(&cookie_admin),
        Some(json!({ "external_id": "sf-m57-s" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(&app, Method::POST, &format!("/api/v1/connections/{m57_s_conn}/sync"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let m57_s_acct: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM accounts WHERE connection_id = ?1", [&m57_s_conn], |r| r.get(0))
        .unwrap();

    // Importing an OFX statement naming "M57 Secondary Label 5757" MUST resolve cleanly to m57_s_acct (NO 409 ambiguity!)
    let ofx_m57 = r#"OFXHEADER:100
DATA:OFXSGML
VERSION:102
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD
<BANKACCTFROM><ACCTID>M57 Secondary Label 5757</BANKACCTFROM>
<BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260419<TRNAMT>-35.00<FITID>M57-1<NAME>M57 CLEAN IMPORT</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>"#;
    let (st_m57_prev, _, prev_m57) = send_json(
        &app,
        Method::POST,
        "/api/v1/import/preview",
        Some(&cookie_admin),
        Some(json!({ "format": "ofx", "content": ofx_m57 })),
    )
    .await;
    assert_eq!(st_m57_prev, StatusCode::OK, "M57: separated secondary alias must not conflict on former primary: {prev_m57}");
    assert_eq!(prev_m57["rows"][0]["account_id"].as_str(), Some(m57_s_acct.as_str()));

    // --- H137 & H138: Same-ID unchanged bank confirmation clears provenance; stale pending replay preserves statement confirmation ---
    {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let admin_id: String = conn.query_row("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], |r| r.get(0)).unwrap();
        let now = "2026-04-20T00:00:00Z";
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, created_at, updated_at)
             VALUES ('a-h137', ?1, 'shared', 'H137 Card', 'Chase', 'credit', 'USD', -2500, 0, 0, 0, ?2, ?2),
                    ('a-h138', ?1, 'shared', 'H138 Card', 'Chase', 'credit', 'USD', -2500, 0, 0, 0, ?2, ?2)",
            rusqlite::params![&admin_id, now],
        )
        .unwrap();

        // H137: Pending P -> Statement promotes P -> Unchanged bank posted confirmation for P -> Later removal of P + new $30 purchase
        apply_reconciliation_to_db(
            conn,
            "a-h137",
            &[ConnectorTransaction {
                external_id: Some("plaid-h137-P".to_string()),
                account_external_id: "a-h137".to_string(),
                posted_date: "2026-04-20".to_string(),
                authorized_date: None,
                amount_cents: -2500,
                currency: "USD".to_string(),
                raw_name: "PIER BISTRO".to_string(),
                merchant_name: "Pier Bistro".to_string(),
                is_pending: true,
                category_hint: None,
                notes: Some("h137 note".to_string()),
                tags: vec![],
            }],
            &[],
            &ReconcileConfig::default(),
        )
        .unwrap();
        apply_reconciliation_to_db(
            conn,
            "a-h137",
            &[ConnectorTransaction {
                external_id: None,
                account_external_id: "a-h137".to_string(),
                posted_date: "2026-04-20".to_string(),
                authorized_date: None,
                amount_cents: -2500,
                currency: "USD".to_string(),
                raw_name: "PIER BISTRO".to_string(),
                merchant_name: "Pier Bistro".to_string(),
                is_pending: false,
                category_hint: None,
                notes: None,
                tags: vec![],
            }],
            &[],
            &ReconcileConfig::default(),
        )
        .unwrap();
        // Bank confirms EXACT same P as posted with identical date/amount/raw_name (ExactExternalId -> SkipDuplicate)
        apply_reconciliation_to_db(
            conn,
            "a-h137",
            &[ConnectorTransaction {
                external_id: Some("plaid-h137-P".to_string()),
                account_external_id: "a-h137".to_string(),
                posted_date: "2026-04-20".to_string(),
                authorized_date: None,
                amount_cents: -2500,
                currency: "USD".to_string(),
                raw_name: "PIER BISTRO".to_string(),
                merchant_name: "Pier Bistro".to_string(),
                is_pending: false,
                category_hint: None,
                notes: None,
                tags: vec![],
            }],
            &[],
            &ReconcileConfig::default(),
        )
        .unwrap();
        // Now bank later removes P, then posts an unrelated $30 purchase 2 days later -> MUST NOT overwrite $25!
        apply_reconciliation_to_db(conn, "a-h137", &[], &["plaid-h137-P".to_string()], &ReconcileConfig::default()).unwrap();
        let s_h137 = apply_reconciliation_to_db(
            conn,
            "a-h137",
            &[ConnectorTransaction {
                external_id: Some("plaid-h137-new".to_string()),
                account_external_id: "a-h137".to_string(),
                posted_date: "2026-04-22".to_string(),
                authorized_date: None,
                amount_cents: -3000,
                currency: "USD".to_string(),
                raw_name: "PIER BISTRO".to_string(),
                merchant_name: "Pier Bistro".to_string(),
                is_pending: false,
                category_hint: None,
                notes: None,
                tags: vec![],
            }],
            &[],
            &ReconcileConfig::default(),
        )
        .unwrap();
        assert_eq!(s_h137.inserted, 1, "H137: confirmed posted P removed later must not be overwritten: {s_h137:?}");
        assert_eq!(s_h137.promoted_pending, 0);

        // H138: Statement promotes pending P -> bank replays pending P -> bank removes P -> purchase SURVIVES and later S binds!
        apply_reconciliation_to_db(
            conn,
            "a-h138",
            &[ConnectorTransaction {
                external_id: Some("plaid-h138-P".to_string()),
                account_external_id: "a-h138".to_string(),
                posted_date: "2026-04-20".to_string(),
                authorized_date: None,
                amount_cents: -2500,
                currency: "USD".to_string(),
                raw_name: "CEDAR KITCHEN".to_string(),
                merchant_name: "Cedar Kitchen".to_string(),
                is_pending: true,
                category_hint: None,
                notes: Some("h138 preserved note".to_string()),
                tags: vec![],
            }],
            &[],
            &ReconcileConfig::default(),
        )
        .unwrap();
        apply_reconciliation_to_db(
            conn,
            "a-h138",
            &[ConnectorTransaction {
                external_id: None,
                account_external_id: "a-h138".to_string(),
                posted_date: "2026-04-20".to_string(),
                authorized_date: None,
                amount_cents: -2500,
                currency: "USD".to_string(),
                raw_name: "CEDAR KITCHEN".to_string(),
                merchant_name: "Cedar Kitchen".to_string(),
                is_pending: false,
                category_hint: None,
                notes: None,
                tags: vec![],
            }],
            &[],
            &ReconcileConfig::default(),
        )
        .unwrap();
        // Stale pending replay for P -> MUST stay posted and keep provenance!
        apply_reconciliation_to_db(
            conn,
            "a-h138",
            &[ConnectorTransaction {
                external_id: Some("plaid-h138-P".to_string()),
                account_external_id: "a-h138".to_string(),
                posted_date: "2026-04-20".to_string(),
                authorized_date: None,
                amount_cents: -2500,
                currency: "USD".to_string(),
                raw_name: "CEDAR KITCHEN".to_string(),
                merchant_name: "Cedar Kitchen".to_string(),
                is_pending: true,
                category_hint: None,
                notes: None,
                tags: vec![],
            }],
            &[],
            &ReconcileConfig::default(),
        )
        .unwrap();
        // Removal-only batch for P -> MUST NOT delete the statement-confirmed purchase!
        apply_reconciliation_to_db(conn, "a-h138", &[], &["plaid-h138-P".to_string()], &ReconcileConfig::default()).unwrap();
        let survived_h138: Vec<(Option<String>, i32, String)> = conn
            .prepare("SELECT external_id, is_pending, notes FROM transactions WHERE account_id = 'a-h138'")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            survived_h138,
            vec![(None, 0, "h138 preserved note".to_string())],
            "H138: statement-confirmed purchase must survive pending replay + removal"
        );
        // Subsequent settlement S binds cleanly with zero duplicate!
        let s_h138 = apply_reconciliation_to_db(
            conn,
            "a-h138",
            &[ConnectorTransaction {
                external_id: Some("plaid-h138-S".to_string()),
                account_external_id: "a-h138".to_string(),
                posted_date: "2026-04-21".to_string(),
                authorized_date: None,
                amount_cents: -2500,
                currency: "USD".to_string(),
                raw_name: "CEDAR KITCHEN".to_string(),
                merchant_name: "Cedar Kitchen".to_string(),
                is_pending: false,
                category_hint: None,
                notes: None,
                tags: vec![],
            }],
            &[],
            &ReconcileConfig::default(),
        )
        .unwrap();
        assert_eq!(s_h138.inserted, 0, "H138: settlement S must rebind surviving row cleanly: {s_h138:?}");
    }

    // --- M58: Delete + Undo preserves statement_promoted_pending provenance ---
    let m58_acct_id: String = {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let admin_id: String = conn.query_row("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], |r| r.get(0)).unwrap();
        let now = "2026-04-20T00:00:00Z";
        conn.execute(
            "INSERT INTO connections (id, owner_user_id, connector_kind, display_name, status, config_json, created_at, updated_at)
             VALUES ('c-m58', ?1, 'plaid', 'M58 Plaid', 'healthy', '{}', ?2, ?2)",
            rusqlite::params![&admin_id, now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO accounts (id, connection_id, external_id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, is_name_custom, created_at, updated_at)
             VALUES ('a-m58', 'c-m58', 'plaid-acct-m58', ?1, 'shared', 'M58 Card', 'Chase', 'credit', 'USD', -2500, 0, 0, 0, ?2, ?2)",
            rusqlite::params![&admin_id, now],
        )
        .unwrap();
        apply_reconciliation_to_db(
            conn,
            "a-m58",
            &[ConnectorTransaction {
                external_id: Some("plaid-m58-P".to_string()),
                account_external_id: "plaid-acct-m58".to_string(),
                posted_date: "2026-04-20".to_string(),
                authorized_date: None,
                amount_cents: -2500,
                currency: "USD".to_string(),
                raw_name: "MAPLE DINER".to_string(),
                merchant_name: "Maple Diner".to_string(),
                is_pending: true,
                category_hint: None,
                notes: None,
                tags: vec![],
            }],
            &[],
            &ReconcileConfig::default(),
        )
        .unwrap();
        apply_reconciliation_to_db(
            conn,
            "a-m58",
            &[ConnectorTransaction {
                external_id: None,
                account_external_id: "M58 Card".to_string(),
                posted_date: "2026-04-20".to_string(),
                authorized_date: None,
                amount_cents: -2500,
                currency: "USD".to_string(),
                raw_name: "MAPLE DINER".to_string(),
                merchant_name: "Maple Diner".to_string(),
                is_pending: false,
                category_hint: None,
                notes: None,
                tags: vec![],
            }],
            &[],
            &ReconcileConfig::default(),
        )
        .unwrap();
        "a-m58".to_string()
    };
    let m58_tx_id: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row("SELECT id FROM transactions WHERE account_id = ?1", [&m58_acct_id], |r| r.get(0))
        .unwrap();
    // Delete then Undo the statement-promoted transaction
    let (st, _, _) = send_json(&app, Method::DELETE, &format!("/api/v1/transactions/{m58_tx_id}"), Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(&app, Method::POST, "/api/v1/undo", Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    // Subsequent bank settlement S with removed=[P] MUST still rebind without duplicating!
    {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let s_m58 = apply_reconciliation_to_db(
            conn,
            &m58_acct_id,
            &[ConnectorTransaction {
                external_id: Some("plaid-m58-S".to_string()),
                account_external_id: "plaid-acct-m58".to_string(),
                posted_date: "2026-04-21".to_string(),
                authorized_date: Some("2026-04-20".to_string()),
                amount_cents: -2500,
                currency: "USD".to_string(),
                raw_name: "MAPLE DINER".to_string(),
                merchant_name: "Maple Diner".to_string(),
                is_pending: false,
                category_hint: None,
                notes: None,
                tags: vec![],
            }],
            &["plaid-m58-P".to_string()],
            &ReconcileConfig::default(),
        )
        .unwrap();
        assert_eq!(s_m58.inserted, 0, "M58: Delete+Undo must preserve settlement provenance: {s_m58:?}");
        let m58_rows: Vec<(String, Option<String>)> = conn
            .prepare("SELECT id, external_id FROM transactions WHERE account_id = ?1")
            .unwrap()
            .query_map([&m58_acct_id], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(m58_rows, vec![(m58_tx_id, Some("plaid-m58-S".to_string()))]);
    }

    server_handle.abort();
}

#[tokio::test]
async fn simplefin_same_connection_in_batch_and_incremental_dedup_and_swap_merge() {
    let state = AppState::new_in_memory_fresh().unwrap();
    let app = build_router(state.clone());
    let (st, headers, admin_body) = send_json(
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
    assert_eq!(st, StatusCode::OK, "{admin_body}");
    let admin_id = admin_body["id"].as_str().unwrap().to_string();
    let cookie_admin = extract_cookie(&headers);
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        "/api/v1/privacy/local-only",
        Some(&cookie_admin),
        Some(json!({ "local_only_mode": false })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let feeds: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let (base_url, server_handle) = start_fake_simplefin(Arc::clone(&feeds)).await;

    // 1. Initial sync on ONE SimpleFIN Bridge with two partners' Betterment logins exposing the
    //    same joint accounts in the same batch ("Betterment (Login with App Password) - Alex" vs "- Sam").
    feeds.lock().unwrap().insert(
        "bridge_joint".to_string(),
        json!({
            "errors": [],
            "accounts": [
                {
                    "id": "ACT-alex-5436",
                    "name": "Joint Automated Investing (5436)",
                    "currency": "USD",
                    "balance": "0.00",
                    "balance-date": 1765929600,
                    "org": { "name": "Betterment (Login with App Password) - Alex", "domain": "betterment.com" },
                    "transactions": []
                },
                {
                    "id": "ACT-sam-5436",
                    "name": "Joint Automated Investing (5436)",
                    "currency": "USD",
                    "balance": "0.00",
                    "balance-date": 1765929600,
                    "org": { "name": "Betterment (Login with App Password) - Sam", "domain": "betterment.com" },
                    "transactions": []
                },
                {
                    "id": "ACT-alex-6890",
                    "name": "Education - Joint Automated Investing (6890)",
                    "currency": "USD",
                    "balance": "20326.65",
                    "balance-date": 1765929600,
                    "org": { "name": "Betterment (Login with App Password) - Alex", "domain": "betterment.com" },
                    "transactions": [{
                        "id": "tx-6890-1",
                        "posted": 1765843200,
                        "amount": "500.00",
                        "description": "MONTHLY CONTRIBUTION"
                    }]
                },
                {
                    "id": "ACT-sam-6890",
                    "name": "Education - Joint Automated Investing (6890)",
                    "currency": "USD",
                    "balance": "20326.65",
                    "balance-date": 1765929600,
                    "org": { "name": "Betterment (Login with App Password) - Sam", "domain": "betterment.com" },
                    "transactions": []
                },
                {
                    "id": "ACT-alex-4493",
                    "name": "Chase Checking (4493)",
                    "currency": "USD",
                    "balance": "1200.00",
                    "balance-date": 1765929600,
                    "org": { "name": "Chase Bank - Alex", "domain": "chase.com" },
                    "transactions": []
                }
            ]
        }),
    );

    let (st, _, conn_res) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "Household SimpleFIN Bridge",
            "credentials": { "access_url": format!("{base_url}/feed/bridge_joint") }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{conn_res}");
    let conn_id = conn_res["id"].as_str().unwrap().to_string();

    let (st, _, sync1) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{conn_id}/sync"),
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{sync1}");
    assert_eq!(sync1["updated_accounts"], 3, "5 incoming -> 3 unique accounts: {sync1}");
    assert_eq!(sync1["deduplicated_accounts"], 2, "2 joint Betterment copies auto-deduped: {sync1}");

    let (_, _, accts) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_admin), None).await;
    let acct_arr = accts.as_array().unwrap();
    assert_eq!(acct_arr.len(), 3, "must create only 3 deduplicated accounts: {accts}");
    // Verify Betterment "Automated Investing" is classified as investment, NOT loan!
    for a in acct_arr {
        if a["name"].as_str().unwrap().contains("Investing") {
            assert_eq!(a["account_type"], "investment", "Automated Investing must be investment: {a}");
        }
    }

    // 2. Later, partner adds their Chase login to the SAME SimpleFIN Bridge exposing Chase Checking (4493).
    //    Re-syncing MUST deduplicate the newly added account against the existing account!
    {
        let mut guard = feeds.lock().unwrap();
        let entry = guard.get_mut("bridge_joint").unwrap();
        entry["accounts"].as_array_mut().unwrap().push(json!({
            "id": "ACT-sam-4493",
            "name": "Chase Checking (4493)",
            "currency": "USD",
            "balance": "1200.00",
            "balance-date": 1765929600,
            "org": { "name": "Chase Bank - Sam", "domain": "chase.com" },
            "transactions": []
        }));
    }
    let (st, _, sync2) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{conn_id}/sync"),
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{sync2}");
    assert_eq!(sync2["updated_accounts"], 3, "re-sync must keep 3 active accounts: {sync2}");
    assert_eq!(sync2["deduplicated_accounts"], 3, "all 3 secondary copies must stay deduplicated: {sync2}");

    // 3. Existing same-connection duplicates already in DB (e.g. from prior syncs before this fix)
    //    are detected by GET /api/v1/accounts/duplicates with swap_merge_revision and merge cleanly!
    {
        let db = state.lock_db().unwrap();
        let now = "2026-12-20T00:00:00Z";
        db.conn()
            .execute(
                "INSERT INTO accounts (id, connection_id, external_id, owner_user_id, visibility, name, provider_name, is_name_custom, institution_name, account_type, currency, mask, current_balance_cents, is_manual, is_hidden, created_at, updated_at)
                 VALUES
                 ('dup-old-1', ?1, 'ACT-alex-9999', ?3, 'shared', 'Joint Savings (9999)', 'Joint Savings (9999)', 0, 'Ally Bank - Alex', 'savings', 'USD', '9999', 500000, 0, 0, ?2, ?2),
                 ('dup-old-2', ?1, 'ACT-sam-9999',  ?3, 'shared', 'Joint Savings (9999)', 'Joint Savings (9999)', 0, 'Ally Bank - Sam',  'savings', 'USD', '9999', 500000, 0, 0, ?2, ?2)",
                rusqlite::params![&conn_id, now, &admin_id],
            )
            .unwrap();
    }
    let (st, _, dups) = send_json(&app, Method::GET, "/api/v1/accounts/duplicates", Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK, "{dups}");
    let dup_arr = dups.as_array().unwrap();
    assert_eq!(dup_arr.len(), 1, "must detect existing same-connection duplicate pair: {dups}");
    let sug = &dup_arr[0];
    assert_eq!(sug["primary_institution_name"], "Ally Bank - Alex");
    assert_eq!(sug["duplicate_institution_name"], "Ally Bank - Sam");
    assert!(sug["swap_merge_revision"].as_str().is_some_and(|s| !s.is_empty()));

    // Merge with swapped direction (keeping Sam as winner!)
    let (st, _, merged) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts/merge-duplicate",
        Some(&cookie_admin),
        Some(json!({
            "primary_account_id": sug["duplicate_account_id"],
            "duplicate_account_id": sug["primary_account_id"],
            "merge_revision": sug["swap_merge_revision"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{merged}");
    assert_eq!(merged["merged"], true);
    assert_eq!(merged["primary_account_id"], "dup-old-2");
    assert_eq!(merged["removed_account_id"], "dup-old-1");

    // 4. Neon R1 regressions:
    //    (a) 3-way in-batch duplicate cluster [A, B, C] must NOT partially collapse (B, C).
    //    (b) Generic/charter institution prefixes ("Credit Union - West" vs "East",
    //        "First National Bank (Omaha)" vs "(Texas)", "Springfield (Bank)" vs "(CU)")
    //        must NEVER falsely collapse.
    feeds.lock().unwrap().insert(
        "bridge_ambig_and_charter".to_string(),
        json!({
            "errors": [],
            "accounts": [
                {
                    "id": "ACT-3way-a",
                    "name": "Joint Brokerage (7777)",
                    "currency": "USD",
                    "balance": "1000.00",
                    "balance-date": 1765929600,
                    "org": { "name": "Betterment - MemberA", "domain": "betterment.com" },
                    "transactions": []
                },
                {
                    "id": "ACT-3way-b",
                    "name": "Joint Brokerage (7777)",
                    "currency": "USD",
                    "balance": "1000.00",
                    "balance-date": 1765929600,
                    "org": { "name": "Betterment - MemberB", "domain": "betterment.com" },
                    "transactions": []
                },
                {
                    "id": "ACT-3way-c",
                    "name": "Joint Brokerage (7777)",
                    "currency": "USD",
                    "balance": "1000.00",
                    "balance-date": 1765929600,
                    "org": { "name": "Betterment - MemberC", "domain": "betterment.com" },
                    "transactions": []
                },
                {
                    "id": "ACT-cu-west",
                    "name": "Checking (1111)",
                    "currency": "USD",
                    "balance": "500.00",
                    "balance-date": 1765929600,
                    "org": { "name": "Credit Union - West", "domain": "" },
                    "transactions": []
                },
                {
                    "id": "ACT-cu-east",
                    "name": "Checking (1111)",
                    "currency": "USD",
                    "balance": "500.00",
                    "balance-date": 1765929600,
                    "org": { "name": "Credit Union - East", "domain": "" },
                    "transactions": []
                },
                {
                    "id": "ACT-fnb-omaha",
                    "name": "Checking (2222)",
                    "currency": "USD",
                    "balance": "500.00",
                    "balance-date": 1765929600,
                    "org": { "name": "First National Bank (Omaha)", "domain": "" },
                    "transactions": []
                },
                {
                    "id": "ACT-fnb-texas",
                    "name": "Checking (2222)",
                    "currency": "USD",
                    "balance": "500.00",
                    "balance-date": 1765929600,
                    "org": { "name": "First National Bank (Texas)", "domain": "" },
                    "transactions": []
                },
                {
                    "id": "ACT-spr-bank",
                    "name": "Checking (3333)",
                    "currency": "USD",
                    "balance": "500.00",
                    "balance-date": 1765929600,
                    "org": { "name": "Springfield (Bank)", "domain": "" },
                    "transactions": []
                },
                {
                    "id": "ACT-spr-cu",
                    "name": "Checking (3333)",
                    "currency": "USD",
                    "balance": "500.00",
                    "balance-date": 1765929600,
                    "org": { "name": "Springfield (CU)", "domain": "" },
                    "transactions": []
                }
            ]
        }),
    );
    let (st, _, conn2_res) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "Neon Edge Bridge",
            "credentials": { "access_url": format!("{base_url}/feed/bridge_ambig_and_charter") }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{conn2_res}");
    let conn2_id = conn2_res["id"].as_str().unwrap().to_string();
    let (st, _, sync3) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{conn2_id}/sync"),
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{sync3}");
    assert_eq!(
        sync3["deduplicated_accounts"], 0,
        "3-way cluster and generic/charter-distinct banks must NEVER falsely auto-dedup: {sync3}"
    );
    assert_eq!(sync3["updated_accounts"], 9, "{sync3}");

    server_handle.abort();
}

#[tokio::test]
async fn keep_primary_duplicate_merge_resolves_conflicts_and_enforces_structural_blockers() {
    let state = AppState::new_in_memory_fresh().unwrap();
    let app = build_router(state.clone());
    let (st, headers, admin_body) = send_json(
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
    assert_eq!(st, StatusCode::OK, "{admin_body}");
    let admin_id = admin_body["id"].as_str().unwrap().to_string();
    let cookie_admin = extract_cookie(&headers);
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        "/api/v1/privacy/local-only",
        Some(&cookie_admin),
        Some(json!({ "local_only_mode": false })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let feeds: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let (base_url, server_handle) = start_fake_simplefin(Arc::clone(&feeds)).await;
    feeds.lock().unwrap().insert(
        "bridge_kp".to_string(),
        json!({
            "errors": [],
            "accounts": [
                {
                    "id": "ACT-kp-a",
                    "name": "Joint Checking (1364)",
                    "currency": "USD",
                    "balance": "2500.00",
                    "balance-date": 1765929600,
                    "org": { "name": "Betterment - MemberA", "domain": "betterment.com" },
                    "transactions": []
                },
                {
                    "id": "ACT-kp-b",
                    "name": "Joint Checking (1364)",
                    "currency": "USD",
                    "balance": "2500.00",
                    "balance-date": 1765929600,
                    "org": { "name": "Betterment - MemberB", "domain": "betterment.com" },
                    "transactions": []
                }
            ]
        }),
    );

    let (st, _, conn_res) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "SimpleFIN Bridge",
            "credentials": { "access_url": format!("{base_url}/feed/bridge_kp") }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{conn_res}");
    let conn_id = conn_res["id"].as_str().unwrap().to_string();

    // Seed two existing duplicate accounts (same connection) with conflicting edits, repeated
    // same-day purchases (ambiguous_tx_conflict), conflicting balance snapshot, a split child,
    // an external transfer_pair_id partner, and pending op_log undo records.
    {
        let db = state.lock_db().unwrap();
        let now = "2026-12-20T00:00:00Z";
        db.conn()
            .execute(
                "INSERT INTO accounts (id, connection_id, external_id, owner_user_id, visibility, name, provider_name, is_name_custom, institution_name, account_type, currency, mask, current_balance_cents, is_manual, is_hidden, created_at, updated_at)
                 VALUES
                 ('kp-acct-a', ?1, 'ACT-kp-a', ?3, 'shared', 'Joint Checking (1364)', 'Joint Checking (1364)', 0, 'Betterment - MemberA', 'checking', 'USD', '1364', 250000, 0, 0, ?2, ?2),
                 ('kp-acct-b', ?1, 'ACT-kp-b', ?3, 'shared', 'Joint Checking (1364)', 'Joint Checking (1364)', 0, 'Betterment - MemberB', 'checking', 'USD', '1364', 250000, 0, 0, ?2, ?2),
                 ('kp-ext-acct', NULL, NULL, ?3, 'shared', 'External Partner', NULL, 0, 'Manual', 'checking', 'USD', NULL, 100000, 1, 0, ?2, ?2)",
                rusqlite::params![&conn_id, now, &admin_id],
            )
            .unwrap();

        // Conflicting notes + repeated same-day purchases on kp-acct-a (3 txs incl. 1 split child)
        // vs kp-acct-b (2 txs).
        db.conn()
            .execute(
                "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, merchant_name, raw_name, is_pending, is_reviewed, is_hidden, is_transfer, notes, created_at, updated_at)
                 VALUES
                 ('kp-a-1', 'kp-acct-a', 'ext-a-1', 'fp-a-1', '2026-12-10', -5000, 'USD', 'Betterment Transfer', 'BETTERMENT TRANSFER', 0, 0, 0, 1, 'dup note', ?1, ?1),
                 ('kp-a-2', 'kp-acct-a', 'ext-a-2', 'fp-a-2', '2026-12-10', -5000, 'USD', 'Betterment Transfer', 'BETTERMENT TRANSFER', 0, 0, 0, 0, '', ?1, ?1),
                 ('kp-b-1', 'kp-acct-b', 'ext-b-1', 'fp-b-1', '2026-12-10', -5000, 'USD', 'Betterment Transfer', 'BETTERMENT TRANSFER', 0, 1, 0, 0, 'winner note', ?1, ?1),
                 ('kp-b-2', 'kp-acct-b', 'ext-b-2', 'fp-b-2', '2026-12-10', -5000, 'USD', 'Betterment Transfer', 'BETTERMENT TRANSFER', 0, 0, 0, 0, '', ?1, ?1),
                 ('kp-ext-1', 'kp-ext-acct', NULL, 'fp-ext-1', '2026-12-10', 5000, 'USD', 'Betterment Transfer', 'BETTERMENT TRANSFER', 0, 0, 0, 1, '', ?1, ?1)",
                rusqlite::params![now],
            )
            .unwrap();
        // Add a split child on kp-a-2 and pair kp-ext-1 <-> kp-a-1.
        db.conn()
            .execute(
                "INSERT INTO transactions (id, account_id, parent_transaction_id, external_id, fingerprint, posted_date, amount_cents, currency, merchant_name, raw_name, is_pending, is_reviewed, is_hidden, is_transfer, notes, created_at, updated_at)
                 VALUES ('kp-a-split', 'kp-acct-a', 'kp-a-2', NULL, 'fp-a-split', '2026-12-10', -2500, 'USD', 'Split Part', 'SPLIT PART', 0, 0, 0, 0, '', ?1, ?1)",
                rusqlite::params![now],
            )
            .unwrap();
        db.conn()
            .execute("UPDATE transactions SET transfer_pair_id = 'kp-ext-1' WHERE id = 'kp-a-1'", [])
            .unwrap();
        db.conn()
            .execute("UPDATE transactions SET transfer_pair_id = 'kp-a-1' WHERE id = 'kp-ext-1'", [])
            .unwrap();
        // Conflicting balance snapshot on the same date
        db.conn()
            .execute(
                "INSERT INTO account_balances (id, account_id, as_of_date, balance_cents, source)
                 VALUES
                 ('bal-kp-a', 'kp-acct-a', '2026-12-10', 250000, 'sync'),
                 ('bal-kp-b', 'kp-acct-b', '2026-12-10', 250500, 'sync')",
                [],
            )
            .unwrap();
        // Pending op_log entries for kp-acct-a and its transactions
        db.conn()
            .execute(
                "INSERT INTO op_log (id, user_id, entity_type, entity_id, op_kind, before_json, after_json, created_at)
                 VALUES
                 ('op-kp-acct', ?1, 'account', 'kp-acct-a', 'update', '{}', '{}', ?2),
                 ('op-kp-tx', ?1, 'transaction', 'kp-a-1', 'update', '{}', '{}', ?2)",
                rusqlite::params![&admin_id, now],
            )
            .unwrap();
    }

    // 1. Duplicate suggestion reports lossless blockers, empty keep_primary_blockers, and exact tx counts.
    let (st, _, dups) = send_json(&app, Method::GET, "/api/v1/accounts/duplicates", Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK, "{dups}");
    let dup_arr = dups.as_array().unwrap();
    assert_eq!(dup_arr.len(), 1, "{dups}");
    let sug = &dup_arr[0];
    assert!(!sug["blockers"].as_array().unwrap().is_empty(), "expected lossless merge blockers: {sug}");
    assert!(sug["keep_primary_blockers"].as_array().unwrap().is_empty(), "keep_primary should be unblocked: {sug}");
    assert!(sug["swap_keep_primary_blockers"].as_array().unwrap().is_empty(), "swapped keep_primary should be unblocked: {sug}");
    assert_eq!(sug["primary_transaction_count"], 3);
    assert_eq!(sug["duplicate_transaction_count"], 2);

    // 2. Default lossless strategy still returns 409 Conflict.
    let (st, _, err_merge) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts/merge-duplicate",
        Some(&cookie_admin),
        Some(json!({
            "primary_account_id": "kp-acct-b",
            "duplicate_account_id": "kp-acct-a",
            "merge_revision": sug["swap_merge_revision"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "{err_merge}");

    // 3. Stale revision with keep_primary also returns 409 Conflict.
    let (st, _, err_stale) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts/merge-duplicate",
        Some(&cookie_admin),
        Some(json!({
            "primary_account_id": "kp-acct-b",
            "duplicate_account_id": "kp-acct-a",
            "merge_revision": "stale-rev",
            "strategy": "keep_primary"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "{err_stale}");

    // 4. Execute keep_primary keeping kp-acct-b (swapped winner) and discarding kp-acct-a.
    let (st, _, res) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts/merge-duplicate",
        Some(&cookie_admin),
        Some(json!({
            "primary_account_id": "kp-acct-b",
            "duplicate_account_id": "kp-acct-a",
            "merge_revision": sug["swap_merge_revision"],
            "strategy": "keep_primary"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{res}");
    assert_eq!(res["merged"], true);
    assert_eq!(res["primary_account_id"], "kp-acct-b");
    assert_eq!(res["removed_account_id"], "kp-acct-a");
    assert_eq!(res["moved_transactions"], 0);
    assert_eq!(res["deduplicated_transactions"], 0);
    assert_eq!(res["discarded_transactions"], 3);
    assert_eq!(res["moved_balances"], 0);
    assert_eq!(res["linked_connection_id"], conn_id);

    // Verify DB invariants: winner untouched, duplicate deleted, partner transfer_pair_id cleared,
    // op_log entries invalidated, permanent connection_account_links row recorded.
    {
        let db = state.lock_db().unwrap();
        let dup_exists: i64 = db
            .conn()
            .query_row("SELECT COUNT(*) FROM accounts WHERE id = 'kp-acct-a'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(dup_exists, 0);

        let winner_note: String = db
            .conn()
            .query_row("SELECT notes FROM transactions WHERE id = 'kp-b-1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(winner_note, "winner note");

        let winner_bal: i64 = db
            .conn()
            .query_row("SELECT balance_cents FROM account_balances WHERE account_id = 'kp-acct-b' AND as_of_date = '2026-12-10'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(winner_bal, 250500);

        let partner_pair: Option<String> = db
            .conn()
            .query_row("SELECT transfer_pair_id FROM transactions WHERE id = 'kp-ext-1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(partner_pair, None, "partner transfer_pair_id must be cleared cleanly");

        let active_ops: i64 = db
            .conn()
            .query_row("SELECT COUNT(*) FROM op_log WHERE id IN ('op-kp-acct', 'op-kp-tx') AND undone_at IS NULL", [], |r| r.get(0))
            .unwrap();
        assert_eq!(active_ops, 0, "op_log entries for discarded account/txs must be invalidated");

        let (link_action, link_acct): (String, Option<String>) = db
            .conn()
            .query_row(
                "SELECT action, account_id FROM connection_account_links WHERE connection_id = ?1 AND external_id = 'ACT-kp-a'",
                [&conn_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(link_action, "linked");
        assert_eq!(link_acct.as_deref(), Some("kp-acct-b"));
    }

    // 5. Re-syncing SimpleFIN keeps ACT-kp-a deduplicated and never recreates it.
    let (st, _, sync_res) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{conn_id}/sync"),
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{sync_res}");
    assert_eq!(sync_res["deduplicated_accounts"], 1, "{sync_res}");
    assert_eq!(sync_res["updated_accounts"], 1, "{sync_res}");

    // 6. Structural blocker check: Monarch import journal on duplicate account still blocks keep_primary
    //    in that direction, while swapping to keep the Monarch-backed account is allowed.
    {
        let db = state.lock_db().unwrap();
        let now = "2026-12-20T00:00:00Z";
        db.conn()
            .execute(
                "INSERT INTO accounts (id, connection_id, external_id, owner_user_id, visibility, name, provider_name, is_name_custom, institution_name, account_type, currency, mask, current_balance_cents, is_manual, is_hidden, created_at, updated_at)
                 VALUES
                 ('kp-m-1', ?1, 'ACT-m-1', ?3, 'shared', 'Joint Savings (8888)', 'Joint Savings (8888)', 0, 'Ally Bank - MemberA', 'savings', 'USD', '8888', 100000, 0, 0, ?2, ?2),
                 ('kp-m-2', ?1, 'ACT-m-2', ?3, 'shared', 'Joint Savings (8888)', 'Joint Savings (8888)', 0, 'Ally Bank - MemberB', 'savings', 'USD', '8888', 100000, 0, 0, ?2, ?2)",
                rusqlite::params![&conn_id, now, &admin_id],
            )
            .unwrap();
        db.conn()
            .execute(
                "INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, currency, merchant_name, raw_name, is_pending, is_reviewed, is_hidden, is_transfer, notes, created_at, updated_at)
                 VALUES
                 ('kp-m-tx-1', 'kp-m-1', 'ext-m-1', 'fp-m-1', '2026-12-10', -1000, 'USD', 'Interest', 'INTEREST', 0, 0, 0, 0, 'a', ?1, ?1),
                 ('kp-m-tx-2', 'kp-m-2', 'ext-m-2', 'fp-m-2', '2026-12-10', -1000, 'USD', 'Interest', 'INTEREST', 0, 0, 0, 0, 'b', ?1, ?1)",
                rusqlite::params![now],
            )
            .unwrap();
        db.conn()
            .execute(
                "INSERT INTO monarch_imports (id, user_id, version, updated_at, name, file_count, summary_json)
                 VALUES ('imp-kp-1', ?1, 1, ?2, 'Monarch Export', 1, '{}')",
                rusqlite::params![&admin_id, now],
            )
            .unwrap();
        db.conn()
            .execute(
                "INSERT INTO monarch_import_changes (import_id, entity, key1, key2, before_json)
                 VALUES ('imp-kp-1', 'transactions', 'kp-m-tx-2', '', NULL)",
                [],
            )
            .unwrap();
    }

    let (st, _, dups2) = send_json(&app, Method::GET, "/api/v1/accounts/duplicates", Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK, "{dups2}");
    let sug2 = dups2
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["primary_account_id"] == "kp-m-1" && s["duplicate_account_id"] == "kp-m-2")
        .expect("must detect kp-m-1/kp-m-2 pair");
    assert!(
        !sug2["keep_primary_blockers"].as_array().unwrap().is_empty(),
        "discarding Monarch-backed duplicate must be blocked: {sug2}"
    );
    assert!(
        sug2["swap_keep_primary_blockers"].as_array().unwrap().is_empty(),
        "swapping winner to keep Monarch-backed account must be allowed: {sug2}"
    );

    let (st, _, err_monarch) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts/merge-duplicate",
        Some(&cookie_admin),
        Some(json!({
            "primary_account_id": "kp-m-1",
            "duplicate_account_id": "kp-m-2",
            "merge_revision": sug2["merge_revision"],
            "strategy": "keep_primary"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "{err_monarch}");

    // Swapped direction succeeds!
    let (st, _, ok_swap) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts/merge-duplicate",
        Some(&cookie_admin),
        Some(json!({
            "primary_account_id": "kp-m-2",
            "duplicate_account_id": "kp-m-1",
            "merge_revision": sug2["swap_merge_revision"],
            "strategy": "keep_primary"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{ok_swap}");
    assert_eq!(ok_swap["primary_account_id"], "kp-m-2");
    assert_eq!(ok_swap["removed_account_id"], "kp-m-1");

    server_handle.abort();
}

#[tokio::test]
async fn account_type_edit_locks_against_sync_and_decision_api_suggests_differences() {
    let state = AppState::new_in_memory_fresh().unwrap();
    let app = build_router(state.clone());
    let (st, headers, admin_body) = send_json(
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
    assert_eq!(st, StatusCode::OK, "{admin_body}");
    let admin_id = admin_body["id"].as_str().unwrap().to_string();
    let cookie_admin = extract_cookie(&headers);
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        "/api/v1/privacy/local-only",
        Some(&cookie_admin),
        Some(json!({ "local_only_mode": false })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // 0. When Decision API is off on a non-demo vault, type-suggestions reports available=false cleanly.
    let (st, _, off_res) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts/type-suggestions",
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{off_res}");
    assert_eq!(off_res["available"], false);
    assert!(off_res["suggestions"].as_array().unwrap().is_empty());

    // Start a local mock JevCompatible Decision server to verify wire redaction
    // (zero digits, zero masks, zero household member suffixes).
    let seen_bodies: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_for_srv = Arc::clone(&seen_bodies);
    let decision_router = axum::Router::new().route(
        "/decide",
        axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
            let seen_for_srv = Arc::clone(&seen_for_srv);
            async move {
                let product = body["context"]["product"]
                    .as_str()
                    .unwrap_or("")
                    .to_lowercase();
                seen_for_srv.lock().unwrap().push(body);
                let label = if product.contains("bonvoy") || product.contains("explorer") {
                    "credit"
                } else if product.contains("checking") {
                    "checking"
                } else {
                    "unsure"
                };
                axum::Json(json!({
                    "label": label,
                    "confidence": 0.96
                }))
            }
        }),
    );
    let d_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let d_addr = d_listener.local_addr().unwrap();
    let decision_handle = tokio::spawn(async move {
        axum::serve(d_listener, decision_router).await.unwrap();
    });

    // Configure the Decision provider pointing at our local mock server.
    {
        let mut cfg = state.config.write().unwrap();
        cfg.ai.decision.mode = hearth_core::config::DecisionRouterMode::JevCompatible;
        cfg.ai.decision.primary = Some(hearth_core::config::DecisionEndpointConfig {
            provider_id: "local-test".to_string(),
            kind: hearth_core::config::DecisionRouterMode::JevCompatible,
            endpoint: format!("http://{d_addr}/decide"),
            model: "mock-model".to_string(),
            secret_key_name: None,
        });
    }

    let feeds: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let (base_url, server_handle) = start_fake_simplefin(Arc::clone(&feeds)).await;
    feeds.lock().unwrap().insert(
        "bridge_types".to_string(),
        json!({
            "errors": [],
            "accounts": [
                {
                    "id": "ACT-bonvoy",
                    "name": "Marriott BonvoyTM Premier (5308)",
                    "currency": "USD",
                    "balance": "0.00",
                    "balance-date": 1765929600,
                    "org": { "name": "Chase Bank - MemberA", "domain": "chase.com" },
                    "transactions": []
                },
                {
                    "id": "ACT-explorer",
                    "name": "United Explorer (4493)",
                    "currency": "USD",
                    "balance": "0.00",
                    "balance-date": 1765929600,
                    "org": { "name": "Chase Bank - MemberB", "domain": "chase.com" },
                    "transactions": []
                },
                {
                    "id": "ACT-checking",
                    "name": "Free Checking (0527)",
                    "currency": "USD",
                    "balance": "988.00",
                    "balance-date": 1765929600,
                    "org": { "name": "First Community Credit Union", "domain": "" },
                    "transactions": []
                }
            ]
        }),
    );

    let (st, _, conn_res) = send_json(
        &app,
        Method::POST,
        "/api/v1/connections",
        Some(&cookie_admin),
        Some(json!({
            "connector_kind": "simplefin",
            "display_name": "SimpleFIN Bridge",
            "credentials": { "access_url": format!("{base_url}/feed/bridge_types") }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{conn_res}");
    let conn_id = conn_res["id"].as_str().unwrap().to_string();

    let (st, _, sync1) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{conn_id}/sync"),
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{sync1}");

    // 1. Decision API suggests ONLY the misclassified accounts (Marriott Bonvoy + United Explorer -> credit),
    //    and leaves Free Checking (already checking) out of suggestions.
    let (st, _, sug_res) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts/type-suggestions",
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{sug_res}");
    assert_eq!(sug_res["available"], true);
    let suggestions = sug_res["suggestions"].as_array().unwrap();
    assert_eq!(suggestions.len(), 2, "expected 2 misclassified credit cards: {sug_res}");
    let bonvoy_sug = suggestions
        .iter()
        .find(|s| s["account_name"].as_str().unwrap_or("").contains("Bonvoy"))
        .expect("Marriott Bonvoy suggestion");
    assert_eq!(bonvoy_sug["current_type"], "checking");
    assert_eq!(bonvoy_sug["suggested_type"], "credit");
    let bonvoy_id = bonvoy_sug["account_id"].as_str().unwrap().to_string();

    // Verify strict privacy redaction on every outbound Decision payload:
    // ZERO digits (no masks/balances) and ZERO household member suffixes ("MemberA"/"MemberB").
    {
        let bodies = seen_bodies.lock().unwrap();
        assert_eq!(bodies.len(), 3, "expected 3 unique Decision calls: {bodies:?}");
        for body in bodies.iter() {
            let ctx_str = body["context"].to_string();
            assert!(
                !ctx_str.chars().any(|c| c.is_ascii_digit()),
                "outbound Decision context must contain zero digits: {ctx_str}"
            );
            assert!(
                !ctx_str.to_lowercase().contains("membera")
                    && !ctx_str.to_lowercase().contains("memberb"),
                "outbound Decision context must strip household member suffixes: {ctx_str}"
            );
        }
    }

    // Verify Decision API review is strictly read-only until user accepts.
    let (st, _, accts_before) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let bonvoy_before = accts_before
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["id"] == bonvoy_id)
        .unwrap();
    assert_eq!(bonvoy_before["account_type"], "checking");

    // 2. Accept the correction via PATCH /api/v1/accounts/{id}.
    let (st, _, patched) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/accounts/{bonvoy_id}"),
        Some(&cookie_admin),
        Some(json!({ "account_type": "credit" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{patched}");
    assert_eq!(patched["account_type"], "credit");

    // 3. Re-syncing SimpleFIN must NEVER overwrite the user-corrected account_type!
    let (st, _, sync2) = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connections/{conn_id}/sync"),
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{sync2}");
    let (st, _, accts_after) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let bonvoy_after = accts_after
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["id"] == bonvoy_id)
        .unwrap();
    assert_eq!(
        bonvoy_after["account_type"], "credit",
        "subsequent SimpleFIN sync must preserve user-corrected account_type"
    );

    // 3b. H1 + M4 regression:
    //     - Locking a brokerage-institution account to `checking` must survive BOTH sync AND
    //       categorization self-heal (`categorize.rs` must respect `account_type_locks`).
    //     - Renaming a synced account to a private/address nickname must NEVER leak that custom
    //       nickname to the Decision API (`provider_name` is strictly preferred).
    {
        let db = state.lock_db().unwrap();
        let now = "2026-12-20T00:00:00Z";
        db.conn()
            .execute(
                "INSERT INTO accounts (id, connection_id, external_id, owner_user_id, visibility, name, provider_name, is_name_custom, institution_name, account_type, currency, mask, current_balance_cents, is_manual, is_hidden, created_at, updated_at)
                 VALUES ('acct-better-lock', ?1, 'ACT-better-lock', ?3, 'shared', 'Joint Cash', 'Joint Cash', 0, 'Betterment - MemberA', 'investment', 'USD', '9911', 50000, 0, 0, ?2, ?2)",
                rusqlite::params![&conn_id, now, &admin_id],
            )
            .unwrap();
    }
    let (st, _, locked_chk) = send_json(
        &app,
        Method::PATCH,
        "/api/v1/accounts/acct-better-lock",
        Some(&cookie_admin),
        Some(json!({
            "account_type": "checking",
            "name": "Secret Therapy 742 Evergreen Terrace"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{locked_chk}");
    assert_eq!(locked_chk["account_type"], "checking");

    // Trigger categorization pipeline directly (which runs the brokerage self-heal loop).
    let (st, _, cat_run) = send_json(
        &app,
        Method::POST,
        "/api/v1/transactions/categorize",
        Some(&cookie_admin),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{cat_run}");
    let (st, _, accts_post_heal) = send_json(&app, Method::GET, "/api/v1/accounts", Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK);
    let better_after = accts_post_heal
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["id"] == "acct-better-lock")
        .unwrap();
    assert_eq!(
        better_after["account_type"], "checking",
        "categorize.rs self-heal must respect account_type_locks"
    );

    seen_bodies.lock().unwrap().clear();
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/accounts/type-suggestions",
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    for body in seen_bodies.lock().unwrap().iter() {
        let s = body["context"].to_string().to_lowercase();
        assert!(
            !s.contains("therapy") && !s.contains("evergreen"),
            "custom nickname / street address must NEVER be sent when provider_name exists: {s}"
        );
    }

    // 4. Retyping a loan linked to a tracked asset unlinks asset_links cleanly,
    //    and retyping a tracked physical asset itself is rejected (400).
    {
        let db = state.lock_db().unwrap();
        let now = "2026-12-20T00:00:00Z";
        db.conn()
            .execute(
                "INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, account_subtype, currency, current_balance_cents, is_manual, is_hidden, created_at, updated_at)
                 VALUES
                 ('asset-home-1', ?1, 'shared', 'Primary Home', 'Manual', 'other', 'real_estate', 'USD', 50000000, 1, 0, ?2, ?2),
                 ('loan-mort-1',  ?1, 'shared', 'Home Loan',    'Manual', 'mortgage', NULL, 'USD', -30000000, 1, 0, ?2, ?2)",
                rusqlite::params![&admin_id, now],
            )
            .unwrap();
        db.conn()
            .execute(
                "INSERT INTO asset_links (account_id, loan_id) VALUES ('asset-home-1', 'loan-mort-1')",
                [],
            )
            .unwrap();
    }
    let (st, _, asset_err) = send_json(
        &app,
        Method::PATCH,
        "/api/v1/accounts/asset-home-1",
        Some(&cookie_admin),
        Some(json!({ "account_type": "investment" })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{asset_err}");

    let (st, _, loan_retyped) = send_json(
        &app,
        Method::PATCH,
        "/api/v1/accounts/loan-mort-1",
        Some(&cookie_admin),
        Some(json!({ "account_type": "checking" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{loan_retyped}");
    {
        let db = state.lock_db().unwrap();
        let linked_loan: Option<String> = db
            .conn()
            .query_row("SELECT loan_id FROM asset_links WHERE account_id = 'asset-home-1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(linked_loan, None, "retyping a linked loan away from loan/mortgage must unlink asset_links");
    }

    decision_handle.abort();
    server_handle.abort();
}

#[tokio::test]
async fn category_crud_reassignment_privacy_and_monarch_category_decisions() {
    let state = AppState::new_in_memory_fresh().unwrap();
    let app = build_router(state.clone());
    let (st, headers, admin_body) = send_json(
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
    assert_eq!(st, StatusCode::OK, "{admin_body}");
    let admin_id = admin_body["id"].as_str().unwrap().to_string();
    let cookie_admin = extract_cookie(&headers);

    // 1. Create a custom category and verify duplicate/invalid rejection.
    let (st, _, created) = send_json(
        &app,
        Method::POST,
        "/api/v1/categories",
        Some(&cookie_admin),
        Some(json!({
            "name": "Pet Boarding",
            "group_name": "Pets",
            "color": "#46c392",
            "is_income": false,
            "is_transfer": false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{created}");
    let pet_cat_id = created["id"].as_str().unwrap().to_string();
    assert_eq!(created["name"], "Pet Boarding");
    assert_eq!(created["group_name"], "Pets");

    // Duplicate name rejected with 409 Conflict.
    let (st, _, dup_err) = send_json(
        &app,
        Method::POST,
        "/api/v1/categories",
        Some(&cookie_admin),
        Some(json!({ "name": "pet boarding", "group_name": "Other" })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "{dup_err}");

    // Both income and transfer rejected with 400.
    let (st, _, flag_err) = send_json(
        &app,
        Method::POST,
        "/api/v1/categories",
        Some(&cookie_admin),
        Some(json!({ "name": "Bad Cat", "group_name": "Other", "is_income": true, "is_transfer": true })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{flag_err}");

    // 2. Update custom category name & group.
    let (st, _, updated) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/categories/{pet_cat_id}"),
        Some(&cookie_admin),
        Some(json!({ "name": "Pet Care & Boarding", "group_name": "Household Pets", "color": "#5ea2ef" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{updated}");
    assert_eq!(updated["name"], "Pet Care & Boarding");
    assert_eq!(updated["group_name"], "Household Pets");
    assert_eq!(updated["color"], "#5ea2ef");

    // Create a replacement category, a transaction, a rule, and an op_log referencing pet_cat_id.
    let (st, _, rep_cat) = send_json(
        &app,
        Method::POST,
        "/api/v1/categories",
        Some(&cookie_admin),
        Some(json!({ "name": "Dining & Drinks", "group_name": "Food" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{rep_cat}");
    let rep_cat_id = rep_cat["id"].as_str().unwrap().to_string();

    {
        let db = state.lock_db().unwrap();
        let now = "2026-12-20T00:00:00Z";
        db.conn()
            .execute(
                "INSERT INTO categories (id, group_name, name, icon, color, is_income, is_transfer, is_system, sort_order)
                 VALUES ('cat-sys-lock', 'System', 'System Test', 'tag', '#7b889e', 0, 0, 1, 1)",
                [],
            )
            .unwrap();
        db.conn()
            .execute(
                "INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, is_manual, is_hidden, created_at, updated_at)
                 VALUES ('acct-cat-1', ?1, 'shared', 'Checking', 'Bank', 'checking', 'USD', 100000, 1, 0, ?2, ?2)",
                rusqlite::params![&admin_id, now],
            )
            .unwrap();
        db.conn()
            .execute(
                "INSERT INTO transactions (id, account_id, fingerprint, posted_date, amount_cents, currency, merchant_name, raw_name, category_id, is_pending, is_reviewed, is_hidden, is_transfer, notes, created_at, updated_at)
                 VALUES ('tx-cat-1', 'acct-cat-1', 'fp-cat-1', '2026-12-10', -4500, 'USD', 'Rover', 'ROVER', ?1, 0, 0, 0, 0, '', ?2, ?2)",
                rusqlite::params![&pet_cat_id, now],
            )
            .unwrap();
        db.conn()
            .execute(
                "INSERT INTO rules (id, name, priority, is_enabled, conditions_json, actions_json, stop_processing, created_at, updated_at)
                 VALUES ('rule-cat-1', 'Rover Rule', 10, 1, '{\"merchant_contains\":\"rover\"}', ?1, 1, ?2, ?2)",
                rusqlite::params![json!({ "set_category_id": pet_cat_id }).to_string(), now],
            )
            .unwrap();
        db.conn()
            .execute(
                "INSERT INTO op_log (id, user_id, entity_type, entity_id, op_kind, before_json, after_json, created_at)
                 VALUES ('op-cat-1', ?1, 'transaction', 'tx-cat-1', 'update', ?2, '{}', ?3)",
                rusqlite::params![&admin_id, json!({ "category_id": pet_cat_id }).to_string(), now],
            )
            .unwrap();
    }

    // System category cannot be deleted (400).
    let (st, _, sys_err) = send_json(
        &app,
        Method::DELETE,
        "/api/v1/categories/cat-sys-lock",
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{sys_err}");

    // 3. Delete custom category with replacement_category_id -> reassigns tx + rule + invalidates op_log.
    let (st, _, del_res) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/v1/categories/{pet_cat_id}?replacement_category_id={rep_cat_id}"),
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{del_res}");
    assert_eq!(del_res["deleted"], true);
    assert_eq!(del_res["reassigned_transactions"], 1);
    assert_eq!(del_res["updated_rules"], 1);

    {
        let db = state.lock_db().unwrap();
        let tx_cat: Option<String> = db
            .conn()
            .query_row("SELECT category_id FROM transactions WHERE id = 'tx-cat-1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(tx_cat.as_deref(), Some(rep_cat_id.as_str()));

        let actions_json: String = db
            .conn()
            .query_row("SELECT actions_json FROM rules WHERE id = 'rule-cat-1'", [], |r| r.get(0))
            .unwrap();
        let actions: Value = serde_json::from_str(&actions_json).unwrap();
        assert_eq!(actions["set_category_id"], rep_cat_id);

        let undone: Option<String> = db
            .conn()
            .query_row("SELECT undone_at FROM op_log WHERE id = 'op-cat-1'", [], |r| r.get(0))
            .unwrap();
        assert!(undone.is_some(), "op_log referencing deleted category must be invalidated");
    }

    // 3b. H3 regression:
    //     - Deleting a transfer category without replacement clears user_locked_category and unpaired is_transfer.
    //     - Deleting a category referenced in monarch_import_changes.before_json returns 409 Conflict.
    let (st, _, xfer_cat) = send_json(
        &app,
        Method::POST,
        "/api/v1/categories",
        Some(&cookie_admin),
        Some(json!({ "name": "Custom Transfer", "group_name": "Transfers", "is_transfer": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{xfer_cat}");
    let xfer_cat_id = xfer_cat["id"].as_str().unwrap().to_string();
    {
        let db = state.lock_db().unwrap();
        let now = "2026-12-20T00:00:00Z";
        db.conn()
            .execute(
                "INSERT INTO transactions (id, account_id, fingerprint, posted_date, amount_cents, currency, merchant_name, raw_name, category_id, user_locked_category, is_pending, is_reviewed, is_hidden, is_transfer, notes, created_at, updated_at)
                 VALUES ('tx-xfer-del', 'acct-cat-1', 'fp-xfer-del', '2026-12-11', -2000, 'USD', 'Internal', 'INTERNAL', ?1, 1, 0, 0, 0, 1, '', ?2, ?2)",
                rusqlite::params![&xfer_cat_id, now],
            )
            .unwrap();
    }
    let (st, _, del_xfer) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/v1/categories/{xfer_cat_id}"),
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{del_xfer}");
    {
        let db = state.lock_db().unwrap();
        let (cat_id, locked, is_xfer): (Option<String>, i64, i64) = db
            .conn()
            .query_row(
                "SELECT category_id, user_locked_category, is_transfer FROM transactions WHERE id = 'tx-xfer-del'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(cat_id, None);
        assert_eq!(locked, 0, "uncategorized tx must clear stale user_locked_category");
        assert_eq!(is_xfer, 0, "unpaired tx from deleted transfer category must clear stale is_transfer");
    }

    // Category referenced in monarch_import_changes.before_json cannot be deleted (409).
    let (st, _, monarch_cat) = send_json(
        &app,
        Method::POST,
        "/api/v1/categories",
        Some(&cookie_admin),
        Some(json!({ "name": "Monarch Snapshot Cat", "group_name": "Misc" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{monarch_cat}");
    let monarch_cat_id = monarch_cat["id"].as_str().unwrap().to_string();
    {
        let db = state.lock_db().unwrap();
        let now = "2026-12-20T00:00:00Z";
        db.conn()
            .execute(
                "INSERT INTO monarch_imports (id, user_id, version, updated_at, name, file_count, summary_json)
                 VALUES ('imp-cat-guard', ?1, 1, ?2, 'Export', 1, '{}')",
                rusqlite::params![&admin_id, now],
            )
            .unwrap();
        db.conn()
            .execute(
                "INSERT INTO monarch_import_changes (import_id, entity, key1, key2, before_json)
                 VALUES ('imp-cat-guard', 'transactions', 'tx-cat-1', '', ?1)",
                [json!({ "category_id": monarch_cat_id }).to_string()],
            )
            .unwrap();
    }
    let (st, _, monarch_del_err) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/v1/categories/{monarch_cat_id}"),
        Some(&cookie_admin),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "{monarch_del_err}");

    // 4. Monarch Decision API category mapping (`kind: "category"`):
    //    maps "Coffee Shops" -> existing "Dining & Drinks" ("cat:<id>") and "Childcare" -> "source" ("create_new").
    let seen_cat_bodies: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_clone = Arc::clone(&seen_cat_bodies);
    let decision_router = axum::Router::new().route(
        "/decide",
        axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
            let seen_clone = Arc::clone(&seen_clone);
            async move {
                let src = body["context"]["source_category"]
                    .as_str()
                    .unwrap_or("")
                    .to_lowercase();
                seen_clone.lock().unwrap().push(body);
                let label = if src.contains("coffee") {
                    "dining drinks"
                } else {
                    "create_new"
                };
                axum::Json(json!({ "label": label, "confidence": 0.95 }))
            }
        }),
    );
    let d_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let d_addr = d_listener.local_addr().unwrap();
    let decision_handle = tokio::spawn(async move {
        axum::serve(d_listener, decision_router).await.unwrap();
    });
    {
        let mut cfg = state.config.write().unwrap();
        cfg.ai.decision.mode = hearth_core::config::DecisionRouterMode::JevCompatible;
        cfg.ai.decision.primary = Some(hearth_core::config::DecisionEndpointConfig {
            provider_id: "local-cat-test".to_string(),
            kind: hearth_core::config::DecisionRouterMode::JevCompatible,
            endpoint: format!("http://{d_addr}/decide"),
            model: "mock-model".to_string(),
            secret_key_name: None,
        });
    }

    let (st, _, opts) = send_json(&app, Method::GET, "/api/v1/import/monarch", Some(&cookie_admin), None).await;
    assert_eq!(st, StatusCode::OK, "{opts}");
    assert_eq!(opts["decision_review"]["category_mapping"], true);
    let consent = opts["decision_review"]["revision"].as_str().unwrap().to_string();

    let (st, _, answers) = send_json(
        &app,
        Method::POST,
        "/api/v1/import/monarch/decisions",
        Some(&cookie_admin),
        Some(json!({
            "consent": consent,
            "questions": [
                { "kind": "category", "source": "Coffee Shops 1234", "direction": "outflow" },
                { "kind": "category", "source": "Childcare", "direction": "outflow" }
            ]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{answers}");
    let arr = answers.as_array().unwrap();
    assert_eq!(arr.len(), 2);
    assert_eq!(arr[0]["label"], format!("cat:{rep_cat_id}"));
    assert_eq!(arr[1]["label"], "source");

    for b in seen_cat_bodies.lock().unwrap().iter() {
        let ctx_str = b["context"].to_string();
        assert!(
            !ctx_str.chars().any(|c| c.is_ascii_digit()),
            "category decision context must contain zero digits: {ctx_str}"
        );
    }

    decision_handle.abort();
}
