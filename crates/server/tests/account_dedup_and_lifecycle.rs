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

    // 3. Disconnect & Purge Sam's feed -> deletes Ally account + tx, keeps Alex's joint account!
    let (st, _, del_b) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/v1/connections/{conn_b_id}?purge=true"),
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
    let (st, _, res) = send_json(
        &app,
        Method::POST,
        "/api/v1/privacy/reset-vault",
        Some(&cookie_a),
        Some(json!({
            "confirm_phrase": "RESET VAULT",
            "acknowledge_permanent": true,
            "clear_ai_keys": false
        })),
    )
    .await;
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
    let (st, _, res2) = send_json(
        &app,
        Method::POST,
        "/api/v1/privacy/reset-vault",
        Some(&cookie_a),
        Some(json!({
            "confirm_phrase": "RESET VAULT",
            "acknowledge_permanent": true,
            "clear_ai_keys": true
        })),
    )
    .await;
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
    let (st, _, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/v1/connections/{conn_b_id}?purge=true"),
        Some(&cookie_a),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // H3 + M13: Sam purges Sam's own feed -> private recurring_series is deleted (not exposed to Alex),
    // and calling POST /api/v1/undo does NOT claim to undo the purge.
    let (st, _, del_b) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/v1/connections/{conn_b_id}?purge=true"),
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

    // H7 + L1: Reset vault rejects whitespace-padded phrase and wipes plaid.byo.* secrets + cached state!
    state.vault.set("plaid.byo.client_id", "cid-123").unwrap();
    state.vault.set("plaid.byo.secret", "sec-456").unwrap();
    state.vault.set("plaid.byo.environment", "sandbox").unwrap();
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

    let (st, _, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/privacy/reset-vault",
        Some(&cookie_a),
        Some(json!({ "confirm_phrase": "RESET VAULT", "acknowledge_permanent": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(!state.is_plaid_byo_configured());
    assert!(state.vault.get("plaid.byo.client_id").unwrap().is_none());
    assert!(state.vault.get("plaid.byo.secret").unwrap().is_none());
    assert!(state.vault.get("plaid.byo.environment").unwrap().is_none());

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
