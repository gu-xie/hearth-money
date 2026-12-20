//! Closed-loop migrations through the production router and an isolated,
//! encrypted demo household. No remote credentials or live providers.
use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
    Router,
};
use hearth_server::{build_router, state::AppState};
use serde_json::{json, Value};
use tower::ServiceExt;

fn fixture() -> (AppState, Router) {
    let state = AppState::new_in_memory_demo().unwrap();
    state.lock_db().unwrap().conn().execute_batch(
        "DELETE FROM transactions; DELETE FROM rules; DELETE FROM account_balances; DELETE FROM network_log;
         UPDATE accounts SET external_id = 'sfin-acct-checking' WHERE id = 'acct-checking';
         UPDATE accounts SET external_id = 'sfin-acct-sapphire' WHERE id = 'acct-sapphire';
         INSERT INTO account_balances VALUES ('bank-bal', 'acct-checking', '2025-03-01', 900, 'sync');
         INSERT INTO transactions (id, account_id, external_id, fingerprint, posted_date, amount_cents, raw_name,
            merchant_name, category_id, notes, is_reviewed, user_locked_category, created_at, updated_at)
         VALUES ('original', 'acct-checking', 'bank-id', 'fp', '2025-03-01', -225, 'SQ *BEANS', 'Beans', 'cat-coffee',
            'Kept note', 1, 1, '2025-03-01', '2025-03-01');
         INSERT INTO transaction_tags VALUES ('original', 'tag-tax');"
    ).unwrap();
    let router = build_router(state.clone());
    (state, router)
}

async fn call(app: &Router, path: &str, input: Option<Value>, status: StatusCode) -> Value {
    let req = Request::builder()
        .method(if input.is_some() { "POST" } else { "GET" })
        .uri(format!("/api/v1/{path}"))
        .header("content-type", "application/json")
        .body(input.map_or_else(Body::empty, |v| Body::from(v.to_string())))
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    let code = resp.status();
    let bytes = to_bytes(resp.into_body(), 128 * 1024 * 1024).await.unwrap();
    assert_eq!(
        code,
        status,
        "{path}: {}",
        String::from_utf8_lossy(&bytes[..bytes.len().min(800)])
    );
    serde_json::from_slice(&bytes).unwrap()
}

async fn preview(app: &Router, input: &Value) -> Value {
    call(
        app,
        "import/monarch/preview",
        Some(input.clone()),
        StatusCode::OK,
    )
    .await
}

async fn commit(app: &Router, input: &Value, plan: &Value, status: StatusCode) -> Value {
    call(
        app,
        "import/monarch/commit",
        Some(json!({"input":input, "revision":plan["revision"]})),
        status,
    )
    .await
}

fn count(state: &AppState, sql: &str) -> i64 {
    state
        .lock_db()
        .unwrap()
        .conn()
        .query_row(sql, [], |r| r.get(0))
        .unwrap()
}

fn csv(content: &str) -> Value {
    json!({"name":"export.csv","content":content})
}

#[tokio::test]
async fn one_plan_for_mixed_history_and_replay_keeps_the_live_ledger() {
    let (state, app) = fixture();
    let transactions = csv(
        "Id,Date,Merchant,Category,Account,Amount,Original Statement,Notes,Tags\n\
        a,2025-03-01,Beans,Shopping,Spending,-2.25,SQ *BEANS,New note,\"Vacation,New tag\"\n\
        b,2025-03-01,Beans,Shopping,Spending,-2.25,SQ *BEANS,Separate purchase,New tag\n\
        b,2025-03-01,Beans,Shopping,Spending,-2.25,SQ *BEANS,Separate purchase,New tag\n\
        c,2024-01-01,Vendor,My custom category,Old Card,-8.00,POS DEBIT VENDOR,Note,A;B\n\
        d,2025-03-10,Skip me,Spurious,Skip,6.00,Skip,,Spurious\n\
        e,not-a-date,Invalid,Spurious,Wrong,1.00,Ignored,,",
    );
    let balances = csv("Account Name,Date,Balance\n\
        Spending,2025-03-01,10.75\nSpending,2025-02-01,50\nSpending,2025-02-01,50\n\
        Old Card,2024-02-01,15\nOld Card,2024-01-01,10\nOld Card,2024-02-01,500\n\
        Skip,2025-03-10,6\nSpending,2999-01-01,100000");
    let input = json!({
        "files":[transactions,balances], "recategorize_matches":true,
        "category_mappings":{"Shopping":"cat-groceries"},
        "mappings":{"Spending":{"target":"acct-checking"}, "Skip":{"target":"skip"},
            "Old Card":{"target":"new","visibility":"private","invert_balances":true}}
    });
    let p = preview(&app, &input).await;
    assert_eq!(count(&state, "SELECT count(*) FROM transactions"), 1);
    assert_eq!(
        count(&state, "SELECT count(*) FROM monarch_account_links"),
        0
    );
    assert_eq!(p["blockers"], json!([]));
    let sum = &p["summary"];
    for (key, expected) in [
        ("new_rows", 2),
        ("matched_rows", 1),
        ("repeated_rows", 1),
        ("balance_new", 3),
        ("balance_duplicates", 1),
        ("balance_conflicts", 2),
        ("balance_excluded", 1),
        ("excluded_rows", 1),
        ("accounts_created", 1),
        ("invalid_rows", 2),
        ("needs_review", 0),
    ] {
        assert_eq!(sum[key], expected, "{key} {p}");
    }
    assert_eq!(p["rows"][0]["category_reason"], "protected");
    assert_eq!(p["rows"][1]["category_name"], "Groceries");
    assert_eq!(p["created_categories"], json!(["My custom category"]));
    let receipt = commit(&app, &input, &p, StatusCode::OK).await;
    assert_eq!(receipt["summary"], *sum);
    commit(&app, &input, &p, StatusCode::CONFLICT).await;
    assert_eq!(count(&state, "SELECT count(*) FROM transactions"), 3);
    assert_eq!(count(&state, "SELECT count(*) FROM accounts WHERE name='Old Card' AND visibility='private' AND account_type='credit' AND current_balance_cents=-1500"),1);
    assert_eq!(count(&state, "SELECT count(*) FROM transactions WHERE id='original' AND notes='Kept note' AND category_id='cat-coffee' AND user_locked_category=1 AND external_id='bank-id'"), 1);
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM transaction_tags WHERE transaction_id='original'"
        ),
        3
    );
    assert_eq!(count(&state, "SELECT count(*) FROM transactions WHERE notes='Note' AND raw_name='POS DEBIT VENDOR' AND external_id IS NULL AND provider_category='My custom category'"), 1);
    assert_eq!(
        count(&state, "SELECT count(*) FROM tags WHERE name='Spurious'"),
        0
    );
    assert_eq!(
        count(
            &state,
            "SELECT current_balance_cents FROM accounts WHERE id='acct-checking'"
        ),
        1425000
    );
    assert_eq!(
        count(
            &state,
            "SELECT balance_cents FROM account_balances WHERE id='bank-bal' AND source='sync'"
        ),
        900
    );
    let rows = call(&app, "transactions?q=is%3Amonarch", None, StatusCode::OK).await;
    assert_eq!(rows.as_array().unwrap().len(), 3);
    let replay = preview(&app, &input).await;
    assert_eq!(replay["summary"]["new_rows"], 0);
    assert_eq!(replay["summary"]["updated_rows"], 0);
    assert_eq!(replay["summary"]["balance_new"], 0);
    commit(&app, &input, &replay, StatusCode::OK).await;
    assert_eq!(count(&state, "SELECT count(*) FROM transactions"), 3);
    assert_eq!(count(&state, "SELECT count(*) FROM account_balances"), 4);
    // Reviewed mapping survives the provider changing its display label.
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute(
            "UPDATE accounts SET name='Renamed' WHERE id='acct-checking'",
            [],
        )
        .unwrap();
    let remembered = preview(
        &app,
        &json!({"files":[csv("Date,Balance,Account\n2025-01-01,4,SPENDING")]}),
    )
    .await;
    assert_eq!(remembered["accounts"][0]["target"], "acct-checking");
    assert_eq!(remembered["accounts"][0]["reason"], "remembered");
}

#[tokio::test]
async fn ambiguous_masks_single_account_exports_and_visibility_require_resolution() {
    let (state, app) = fixture();
    let mut input = json!({"files":[csv("Date,Amount\n2024-05-12,500.25"),csv("Date,Merchant,Account,Amount\n2024-05-12,Mart,Card 9012,-6")]});
    let p = preview(&app, &input).await;
    assert_eq!(p["files"][0]["needs_account"], true);
    assert_eq!(p["accounts"][0]["suggested_id"], "acct-sapphire");
    assert!(p["accounts"][0]["target"].is_null());
    commit(&app, &input, &p, StatusCode::BAD_REQUEST).await;
    input["files"][0]["account"] = json!("Card 9012");
    input["mappings"] = json!({"Card 9012":{"target":"acct-sapphire"}});
    let valid = preview(&app, &input).await;
    assert_eq!(valid["accounts"].as_array().unwrap().len(), 1);
    assert_eq!(valid["summary"]["balance_new"], 1);
    commit(&app, &input, &valid, StatusCode::OK).await;
    state.lock_db().unwrap().conn().execute("UPDATE accounts SET visibility='private', owner_user_id='user-sam' WHERE id='acct-sapphire'",[]).unwrap();
    let opts = call(&app, "import/monarch", None, StatusCode::OK).await;
    assert!(!opts.to_string().contains("acct-sapphire"));
    call(
        &app,
        "import/monarch/preview",
        Some(input.clone()),
        StatusCode::BAD_REQUEST,
    )
    .await;
    commit(&app, &input, &valid, StatusCode::BAD_REQUEST).await;
    input["mappings"] = json!({});
    let p = preview(&app, &input).await;
    assert_eq!(p["accounts"][0]["target"], "new");
    assert!(!p.to_string().contains("acct-sapphire"));
}

#[tokio::test]
async fn close_matches_and_idless_repeats_are_reviewable_and_idempotent() {
    let (state, app) = fixture();
    let file = csv("Date,Merchant,Account,Amount\n2025-03-02,Beans,Joint Checking,-2.25\n2024-04-02,Bus,Joint Checking,-4\n2024-04-02,Bus,Joint Checking,-4\n2024-04-02,Bus,Joint Checking,-4");
    let mut input = json!({"files":[file,file]});
    let p = preview(&app, &input).await;
    assert_eq!(p["summary"]["needs_review"], 3);
    assert_eq!(p["summary"]["repeated_rows"], 4);
    assert_eq!(p["rows"][0]["matched"]["date"], "2025-03-01");
    commit(&app, &input, &p, StatusCode::BAD_REQUEST).await;
    input["resolutions"] = json!({
        "0":{"match_id":"original","action":"match"},
        "2":{"match_id":"row-1","action":"separate"},
        "3":{"match_id":"row-1","action":"match"}
    });
    let p = preview(&app, &input).await;
    assert_eq!(p["summary"]["new_rows"], 2);
    assert_eq!(p["summary"]["matched_rows"], 1);
    assert_eq!(p["summary"]["repeated_rows"], 5);
    assert_eq!(p["summary"]["needs_review"], 0);
    commit(&app, &input, &p, StatusCode::OK).await;
    let replay = preview(&app, &json!({"files":[file]})).await;
    assert_eq!(replay["summary"]["new_rows"], 0);
    assert_eq!(replay["summary"]["needs_review"], 0);
    assert_eq!(
        count(
            &state,
            "SELECT COUNT(*) FROM transactions WHERE merchant_name='Bus'"
        ),
        2
    );
}

#[tokio::test]
async fn stale_preview_and_late_database_failure_leave_no_partial_import() {
    let (state, app) = fixture();
    let input = json!({"files":[csv("Date,Merchant,Category,Account,Amount,Tags\n2024-01-01,Ferry,Fares,New wallet,-6.50,Trip\n2024-01-02,Market,Food,New wallet,-8,Trip"),csv("Date,Balance,Account\n2024-01-01,40,New wallet")]});
    let p = preview(&app, &input).await;
    let mut tampered = input.clone();
    tampered["mappings"] = json!({"New wallet":{"target":"acct-checking"}});
    commit(&app, &tampered, &p, StatusCode::CONFLICT).await;
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute_batch(
            "CREATE TRIGGER fail_last BEFORE INSERT ON transactions WHEN new.merchant_name='Market'
         BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END;",
        )
        .unwrap();
    commit(&app, &input, &p, StatusCode::INTERNAL_SERVER_ERROR).await;
    for sql in [
        "SELECT count(*) FROM accounts WHERE name='New wallet'",
        "SELECT count(*) FROM transactions WHERE merchant_name='Ferry'",
        "SELECT count(*) FROM categories WHERE name='Fares'",
        "SELECT count(*) FROM tags WHERE name='Trip'",
        "SELECT count(*) FROM monarch_transaction_links",
        "SELECT count(*) FROM account_balances WHERE source='monarch_import'",
    ] {
        assert_eq!(count(&state, sql), 0, "{sql}");
    }
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute_batch("DROP TRIGGER fail_last;")
        .unwrap();
    // Two tabs submit the same reviewed plan concurrently. Only one wins.
    let send = || {
        app.clone().oneshot(
            Request::post("/api/v1/import/monarch/commit")
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({"input":input,"revision":p["revision"]}).to_string(),
                ))
                .unwrap(),
        )
    };
    let (first, second) = tokio::join!(send(), send());
    let mut codes = [first.unwrap().status(), second.unwrap().status()];
    codes.sort();
    assert_eq!(codes, [StatusCode::OK, StatusCode::CONFLICT]);
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM accounts WHERE name='New wallet'"
        ),
        1
    );
}

#[tokio::test]
async fn bank_connected_after_import_moves_history_and_next_sync_claims_ids() {
    let (state, app) = fixture();
    let input = json!({"files":[
        csv("Id,Date,Merchant,Category,Account,Amount,Notes,Tags\nid-1,2025-03-01,Beans,Groceries,Old Checking,-2.25,Saved note,Vacation\nid-2,2024-02-20,Station,Transport,Old Checking,-30,Keep,Trip"),
        csv("Date,Account,Balance\n2025-03-01,Old Checking,8000\n2024-02-20,Old Checking,1000")
    ]});
    let p = preview(&app, &input).await;
    commit(&app, &input, &p, StatusCode::OK).await;
    let opts = call(&app, "import/monarch", None, StatusCode::OK).await;
    let manual = &opts["manual_ids"][0];
    let link = json!({"attach":{"manual_id":manual, "bank_id":"acct-checking"}});
    let p = preview(&app, &link).await;
    assert_eq!(p["summary"]["new_rows"], 1);
    assert_eq!(p["summary"]["matched_rows"], 1);
    assert_eq!(p["summary"]["balance_new"], 1);
    assert_eq!(p["summary"]["balance_conflicts"], 1);
    commit(&app, &link, &p, StatusCode::OK).await;
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM accounts WHERE name='Old Checking'"
        ),
        0
    );
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM transactions WHERE account_id='acct-checking'"
        ),
        2
    );
    assert_eq!(count(&state,"SELECT count(*) FROM transactions WHERE notes='Kept note'||char(10)||'Saved note' AND category_id='cat-coffee' AND external_id='bank-id'"),1);
    assert_eq!(
        count(
            &state,
            "SELECT current_balance_cents FROM accounts WHERE id='acct-checking'"
        ),
        1425000
    );
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM monarch_transaction_links WHERE account_id='acct-checking'"
        ),
        2
    );
    let replay = preview(&app, &input).await;
    assert_eq!(replay["accounts"][0]["target"], "acct-checking");
    assert_eq!(replay["summary"]["new_rows"], 0);

    let txn = json!({"files":[csv("Id,Date,Merchant,Account,Amount,Notes,Category\nm01,2026-12-15,Blue Bottle Coffee,Joint Sapphire Card,-6.75,My receipt,Groceries")]});
    let p = preview(&app, &txn).await;
    commit(&app, &txn, &p, StatusCode::OK).await;
    let sync = call(
        &app,
        "connections/conn-simplefin/sync",
        Some(json!({})),
        StatusCode::OK,
    )
    .await;
    assert_eq!(
        sync["added"], 1,
        "only the new pending transaction is added"
    );
    assert_eq!(count(&state,"SELECT count(*) FROM transactions WHERE external_id='sfin-tx-posted-1' AND notes='My receipt' AND category_id='cat-groceries'"),1);
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM transactions WHERE merchant_name='Blue Bottle Coffee'"
        ),
        1
    );
    let pending = json!({"files":[csv("Id,Date,Merchant,Account,Amount,Notes,Category\nm02,2026-12-17,Osteria Mozza,Joint Sapphire Card,-96.00,With tip,Dining & Restaurants")]});
    let p = preview(&app, &pending).await;
    assert_eq!(p["summary"]["needs_review"], 1);
    let mut confirmed = pending.clone();
    confirmed["resolutions"] =
        json!({"0":{"match_id":p["rows"][0]["matched"]["id"],"action":"match"}});
    let p = preview(&app, &confirmed).await;
    assert_eq!(p["summary"]["pending_rows"], 1);
    commit(&app, &confirmed, &p, StatusCode::OK).await;
    let sync = call(
        &app,
        "connections/conn-simplefin/sync",
        Some(json!({})),
        StatusCode::OK,
    )
    .await;
    assert_eq!(sync["promoted_pending"], 1);
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM transactions WHERE merchant_name='Osteria Mozza'"
        ),
        1
    );
    assert_eq!(count(&state,"SELECT count(*) FROM transactions WHERE external_id='sfin-tx-settled-1' AND is_pending=0 AND notes='With tip' AND amount_cents=-9600"),1);
    assert_eq!(preview(&app, &pending).await["summary"]["new_rows"], 0);
}

#[tokio::test]
async fn local_recategorization_respects_rules_history_reviews_transfers_and_cutoffs() {
    let (state, app) = fixture();
    state.lock_db().unwrap().conn().execute_batch(
        r#"INSERT INTO rules (id,name,conditions_json,actions_json,created_at,updated_at)
            VALUES ('r1','Museum','{"merchant_contains":"Museum"}','{"set_category_id":"cat-travel"}','2025-01-01','2025-01-01');"#
    ).unwrap();
    let input = json!({"files":[csv("Id,Date,Account,Merchant,Amount,Category\n1,2024-01-01,Joint Checking,Beans,-6,Meals\n2,2024-01-02,Joint Checking,City Museum,-8,Events\n3,2024-01-03,Joint Checking,Unknown,-20,Custom\n4,2024-01-04,Joint Checking,Online Transfer to savings,-100,Money\n5,2024-01-04,High-Yield Savings,Online Transfer from checking,100,Money\n6,2025-03-01,Joint Checking,New,-5,Other")],
        "mappings":{"Joint Checking":{"target":"acct-checking","before":"2025-03-01"}},
        "category_mode":"rebuild"});
    let p = preview(&app, &input).await;
    assert_eq!(p["summary"]["new_rows"], 5);
    assert_eq!(p["summary"]["excluded_rows"], 1);
    assert_eq!(p["rows"][0]["category_reason"], "history");
    assert_eq!(p["rows"][0]["category_name"], "Coffee & Cafes");
    assert_eq!(p["rows"][1]["category_reason"], "rule");
    assert_eq!(p["rows"][1]["category_name"], "Travel");
    assert_eq!(p["summary"]["uncategorized"], 1);
    assert_eq!(p["summary"]["transfer_pairs"], 1);
    assert_eq!(p["created_categories"], json!([]));
    commit(&app, &input, &p, StatusCode::OK).await;
    assert_eq!(count(&state,"SELECT count(*) FROM transactions t JOIN transactions peer ON peer.id=t.transfer_pair_id WHERE peer.transfer_pair_id=t.id AND t.is_transfer=1"),2);
    assert_eq!(
        call(
            &app,
            "transactions?q=is%3Amonarch%20is%3Auncategorized",
            None,
            StatusCode::OK
        )
        .await
        .as_array()
        .unwrap()
        .len(),
        1
    );
    let mut remap = input.clone();
    remap["recategorize_matches"] = json!(true);
    remap["category_mappings"] = json!({"Custom":"cat-groceries","Events":"cat-shopping"});
    let p = preview(&app, &remap).await;
    assert_eq!(p["summary"]["new_rows"], 0);
    assert_eq!(p["summary"]["recategorized"], 2);
    commit(&app, &remap, &p, StatusCode::OK).await;
    assert_eq!(count(&state,"SELECT count(*) FROM transactions WHERE category_id='cat-shopping' AND merchant_name='City Museum'"),1);
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM network_log WHERE purpose='ai_decision'"
        ),
        0
    );
}

#[tokio::test]
async fn balance_only_does_not_regress_or_replace_newer_history() {
    let (state, app) = fixture();
    let newer = json!({"files":[csv("Date,Account,Amount\n2025-06-01,Cash,42")]});
    let older =
        json!({"files":[csv("Date,Account,Balance\n2025-02-01,Cash,20\n2025-06-01,Cash,2")]});
    let p = preview(&app, &newer).await;
    commit(&app, &newer, &p, StatusCode::OK).await;
    let p = preview(&app, &older).await;
    assert_eq!(p["summary"]["new_rows"], 0);
    assert_eq!(p["summary"]["balance_new"], 1);
    assert_eq!(p["summary"]["balance_conflicts"], 1);
    assert_eq!(p["accounts"][0]["current_after"], 4200);
    commit(&app, &older, &p, StatusCode::OK).await;
    assert_eq!(
        count(
            &state,
            "SELECT current_balance_cents FROM accounts WHERE name='Cash'"
        ),
        4200
    );
    let nw = call(&app, "accounts/net-worth?months=60", None, StatusCode::OK).await;
    assert_eq!(nw[0]["net_worth_cents"], 2000);
    assert_eq!(nw[2]["net_worth_cents"], 5100);
}

#[tokio::test]
async fn remembered_sign_corrections_and_account_moves_are_explicit() {
    let (state, app) = fixture();
    let initial = json!({
        "files":[csv("Date,Balance,Account\n2024-05-01,20.00,Travel card\n2024-06-01,31.00,Travel card")],
        "mappings":{"Travel card":{"target":"new","invert_balances":true}}
    });
    let p = preview(&app, &initial).await;
    commit(&app, &initial, &p, StatusCode::OK).await;
    let corrected =
        csv("Date,Balance,Account\n2024-05-01,20.00,Travel card\n2024-06-01,35.50,Travel card");
    let mut input = json!({"files":[corrected]});
    let p = preview(&app, &input).await;
    let manual = &p["accounts"][0]["target"];
    assert_eq!(p["accounts"][0]["invert_balances"], true);
    assert_eq!(p["summary"]["balance_duplicates"], 1);
    assert_eq!(p["summary"]["balance_conflicts"], 1);
    assert_eq!(p["summary"]["balance_replaced"], 0);
    assert_eq!(p["accounts"][0]["current_after"], -3100);
    input["mappings"] = json!({"Travel card":{"target":manual,"replace_imported_balances":true}});
    let update = preview(&app, &input).await;
    assert_eq!(update["summary"]["balance_replaced"], 1);
    assert_eq!(update["accounts"][0]["current_after"], -3550);
    commit(&app, &input, &update, StatusCode::OK).await;
    assert_eq!(
        count(
            &state,
            "SELECT current_balance_cents FROM accounts WHERE name='Travel card'"
        ),
        -3550
    );
    input["mappings"] = json!({"Travel card":{"target":"acct-sapphire"}});
    let blocked = preview(&app, &input).await;
    assert!(!blocked["blockers"].as_array().unwrap().is_empty());
    commit(&app, &input, &blocked, StatusCode::BAD_REQUEST).await;
    let link = json!({"attach":{"manual_id":manual, "bank_id":"acct-sapphire"}});
    let p = preview(&app, &link).await;
    assert_eq!(
        p["accounts"][0]["invert_balances"], false,
        "already signed when stored"
    );
    commit(&app, &link, &p, StatusCode::OK).await;
    input["mappings"] = json!({});
    let replay = preview(&app, &input).await;
    assert_eq!(replay["summary"]["balance_duplicates"], 2);
    assert_eq!(replay["summary"]["balance_conflicts"], 0);
    assert_eq!(replay["accounts"][0]["target"], "acct-sapphire");
    state.lock_db().unwrap().conn().execute_batch(
      "INSERT INTO account_balances VALUES ('entered-bal', 'acct-checking', '2025-03-02', 800, 'manual')"
    ).unwrap();
    let blocked = json!({
        "files":[csv("Account,Date,Balance\nJoint Checking,2025-03-01,250\nJoint Checking,2025-03-02,112")],
        "mappings":{"Joint Checking":{"target":"acct-checking","replace_imported_balances":true}}
    });
    let p = preview(&app, &blocked).await;
    assert_eq!(p["summary"]["balance_conflicts"], 2);
    assert_eq!(p["summary"]["balance_replaced"], 0);
    commit(&app, &blocked, &p, StatusCode::OK).await;
    assert_eq!(
        count(
            &state,
            "SELECT sum(balance_cents) FROM account_balances WHERE account_id='acct-checking'"
        ),
        1700
    );
}

#[tokio::test]
async fn unfamiliar_names_with_shared_activity_are_suggested_without_silent_linking() {
    let (state, app) = fixture();
    let original = json!({"files":[csv("Date,Id,Merchant,Account,Amount\n2024-05-04,42,Museum,Joint Checking,-3.00")]});
    let p = preview(&app, &original).await;
    commit(&app, &original, &p, StatusCode::OK).await;
    for csv_data in [
        "Date,Id,Merchant,Account,Amount\n2024-05-04,42,Museum,My expenses,-3.00",
        "Date,Merchant,Account,Amount\n2024-05-04,Museum,My expenses,-3.00\n2025-03-01,Beans,My expenses,-2.25"
    ] {
        let mut input = json!({"files":[csv(csv_data)]});
        let p = preview(&app,&input).await;
        assert_eq!(p["accounts"][0]["reason"], "overlap");
        assert_eq!(p["accounts"][0]["suggested_id"], "acct-checking");
        assert!(p["accounts"][0]["target"].is_null());
        commit(&app,&input,&p, StatusCode::BAD_REQUEST).await;
        input["mappings"] = json!({"My expenses":{"target":"acct-checking"}});
        let p = preview(&app,&input).await;
        assert_eq!(p["summary"]["new_rows"], 0);
        assert_eq!(p["summary"]["needs_review"], 0);
    }
    assert_eq!(count(&state, "SELECT count(*) FROM transactions"), 2);
}

#[tokio::test]
async fn multi_year_history_above_the_default_body_limit_replays_without_growth() {
    use std::fmt::Write;
    const N: i64 = 12_000;
    let (state, app) = fixture();
    state.lock_db().unwrap().conn().execute_batch(
        r#"INSERT INTO rules (id,name,conditions_json,actions_json,created_at,updated_at)
            VALUES ('bulk','Daily','{"merchant_regex":"(?i)^daily shop [0-9]+$"}','{"set_category_id":"cat-travel"}','2025-01-01','2025-01-01');"#
    ).unwrap();
    let mut transactions = "Id,Date,Account,Merchant,Amount,Notes,Category,Tags\n".to_string();
    let mut balances = "Date,Account,Balance\n".to_string();
    let start = chrono::NaiveDate::from_ymd_opt(2010, 1, 1).unwrap();
    let note = "Synthetic migration test. ".repeat(5);
    for i in 0..N {
        let date = start + chrono::Duration::days(i / 4);
        writeln!(
            transactions,
            "{i},{date},Joint Checking,Daily shop {},-{}.{:02},{note},Groceries,Daily",
            i % 17,
            i % 137 + 1,
            i % 100
        )
        .unwrap();
        if i % 4 == 0 {
            writeln!(balances, "{date},Joint Checking,{}", 1000 + i).unwrap();
        }
    }
    assert!(transactions.len() > 2 * 1024 * 1024);
    let input = json!({"files":[csv(&transactions),csv(&balances)]});
    let start = std::time::Instant::now();
    let p = preview(&app, &input).await;
    assert_eq!(p["summary"]["new_rows"], N);
    assert_eq!(p["summary"]["recategorized"], N);
    assert_eq!(p["summary"]["balance_new"], N / 4);
    let first = start.elapsed();
    commit(&app, &input, &p, StatusCode::OK).await;
    let saved = start.elapsed();
    let replay = preview(&app, &input).await;
    assert_eq!(replay["summary"]["new_rows"], 0);
    assert_eq!(replay["summary"]["updated_rows"], 0);
    assert_eq!(replay["summary"]["matched_rows"], N);
    assert_eq!(replay["summary"]["balance_duplicates"], N / 4);
    assert_eq!(count(&state, "SELECT count(*) FROM transactions"), N + 1);
    assert_eq!(
        count(&state, "SELECT count(*) FROM transaction_tags"),
        N + 1
    );
    let all = call(&app, "accounts/net-worth?all=true", None, StatusCode::OK).await;
    assert!(all.as_array().unwrap().len() > 96);
    assert_eq!(all[0]["date"], "2010-01-31");
    eprintln!(
        "Synthetic history, {N} transactions, {} balances: preview {:?}, commit {:?}, replay {:?}",
        N / 4,
        first,
        saved - first,
        start.elapsed() - saved
    );
}

/// Reproducible state-machine test across preview, edit, replay, cancel,
/// interrupted commit and retry. Compare every transition with an independent
/// ledger keyed by (destination, Monarch ID) and (destination, day).
#[tokio::test]
async fn seeded_migration_simulation() {
    use rand::{rngs::StdRng, Rng, SeedableRng};
    use std::{collections::BTreeMap, fmt::Write};
    type Model = BTreeMap<(String, String), i64>;
    fn snapshot(state: &AppState) -> (Model, Model) {
        let db = state.lock_db().unwrap();
        let conn = db.conn();
        let read = |sql: &str| -> Model {
            conn.prepare(sql)
                .unwrap()
                .query_map([], |r| Ok(((r.get(0)?, r.get(1)?), r.get(2)?)))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap()
        };
        let actual = read(
            "SELECT m.account_id, m.source_key, t.amount_cents FROM monarch_transaction_links m
          JOIN transactions t ON m.transaction_id=t.id AND m.account_id=t.account_id",
        );
        let balances = read("SELECT account_id, as_of_date, balance_cents FROM account_balances WHERE source='monarch_import'");
        let scalar = |sql: &str| conn.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
        assert_eq!(
            scalar("SELECT count(*) FROM transactions"),
            actual.len() as i64 + 1
        );
        assert_eq!(
            scalar("SELECT count(*) FROM account_balances"),
            balances.len() as i64 + 1
        );
        assert_eq!(scalar("SELECT count(*) FROM transactions WHERE id='original' AND user_locked_category=1 AND notes='Kept note'"), 1);
        assert_eq!(
            scalar("SELECT current_balance_cents FROM accounts WHERE id='acct-checking'"),
            1425000
        );
        assert_eq!(
            scalar("SELECT balance_cents FROM account_balances WHERE source='sync'"),
            900
        );
        assert_eq!(scalar("SELECT count(*) FROM pragma_foreign_key_check"), 0);
        (actual, balances)
    }

    let steps = std::env::var("HEARTH_MONARCH_DST_STEPS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(60usize);
    let (state, app) = fixture();
    let mut rng = StdRng::seed_from_u64(0x4845_4152_5448);
    let mut model = (Model::new(), Model::new());
    let banks = [
        ("Joint Checking", "acct-checking"),
        ("Joint Sapphire Card", "acct-sapphire"),
    ];
    for step in 0..steps {
        let mut expected = model.clone();
        let mut txs = "Id,Account,Date,Merchant,Amount,Category\n".to_string();
        let mut balances = "Date,Account,Balance\n".to_string();
        let mut mappings = json!({});
        let mut active = [true; 2];
        active[rng.gen_range(0..2)] = rng.gen_bool(0.64);
        for (index, (name, id)) in banks.iter().enumerate() {
            mappings[*name] = json!({"target": if active[index] { *id } else { "skip" }});
            for _ in 0..rng.gen_range(1..8) {
                let n = rng.gen_range(1..=64);
                let date = format!("2023-0{}-{:02}", n / 24 + 1, n % 24 + 1);
                let dollars = rng.gen_range(1..=500);
                writeln!(txs, "{id}-{n},{name},{date},Shop {n},-{n}.01,Groceries").unwrap();
                writeln!(balances, "{date},{name},{dollars}").unwrap();
                if active[index] {
                    expected
                        .0
                        .insert((id.to_string(), format!("id:{id}-{n}")), -n * 100 - 1);
                    expected
                        .1
                        .entry((id.to_string(), date))
                        .or_insert(dollars * 100);
                }
            }
        }
        let mut files = vec![csv(&txs), csv(&balances)];
        if rng.gen_bool(0.5) {
            files.push(csv(&txs));
        }
        if rng.gen_bool(0.5) {
            files.reverse();
        }
        let input = json!({"files":files,"mappings":mappings});
        let p = preview(&app, &input).await;
        assert_eq!(
            p["summary"]["new_rows"],
            expected.0.len() - model.0.len(),
            "step {step}"
        );
        assert_eq!(
            p["summary"]["balance_new"],
            expected.1.len() - model.1.len(),
            "step {step}"
        );
        assert_eq!(p["summary"]["needs_review"], 0);
        assert_eq!(snapshot(&state), model, "preview {step}");
        let fault = rng.gen_range(0..6);
        match fault {
            0 => continue, // cancel
            1 => {
                let mut tampered = input.clone();
                tampered["category_mode"] = json!("rebuild");
                commit(&app, &tampered, &p, StatusCode::CONFLICT).await;
                assert_eq!(snapshot(&state), model, "stale {step}");
            }
            2 => {
                state.lock_db().unwrap().conn().execute_batch(
                    "CREATE TRIGGER fault BEFORE INSERT ON monarch_transaction_links BEGIN SELECT RAISE(ABORT,'injected'); END;"
                ).unwrap();
                commit(&app, &input, &p, StatusCode::INTERNAL_SERVER_ERROR).await;
                state
                    .lock_db()
                    .unwrap()
                    .conn()
                    .execute_batch("DROP TRIGGER fault")
                    .unwrap();
                assert_eq!(snapshot(&state), model, "rollback {step}");
            }
            _ => {}
        }
        commit(&app, &input, &p, StatusCode::OK).await;
        assert_eq!(snapshot(&state), expected, "commit {step}");
        if fault == 3 {
            let retry = preview(&app, &input).await;
            assert_eq!(retry["summary"]["new_rows"], 0);
            assert_eq!(retry["summary"]["balance_new"], 0);
            commit(&app, &input, &retry, StatusCode::OK).await;
            assert_eq!(snapshot(&state), expected, "replay {step}");
        }
        model = expected;
    }
}

#[tokio::test]
async fn first_bank_sync_claims_imports_without_losing_withdrawn_authorizations() {
    use hearth_connectors::{
        reconcile::{apply_reconciliation_to_db, ReconcileConfig},
        ConnectorTransaction,
    };
    let (state, app) = fixture();
    let input = json!({"files":[csv("Id,Date,Account,Merchant,Amount,Category,Notes\n\
        1,2025-04-01,Joint Checking,Boat Tour,-120.00,Travel,My note\n\
        2,2025-04-05,Joint Checking,Bistro,-50.00,Dining,Receipt")]});
    let p = preview(&app, &input).await;
    commit(&app, &input, &p, StatusCode::OK).await;
    let tour = ConnectorTransaction {
        external_id: Some("bank-tour".into()),
        account_external_id: "sfin-acct-checking".into(),
        posted_date: "2025-04-03".into(),
        authorized_date: Some("2025-04-01".into()),
        amount_cents: -12000,
        currency: "USD".into(),
        raw_name: "SQ *BOAT TOUR".into(),
        merchant_name: "Boat Tour".into(),
        is_pending: false,
        category_hint: None,
        notes: None,
        tags: vec![],
    };
    let dinner = ConnectorTransaction {
        external_id: Some("bank-dinner".into()),
        posted_date: "2025-04-05".into(),
        authorized_date: None,
        amount_cents: -5000,
        merchant_name: "Bistro".into(),
        raw_name: "TST* BISTRO".into(),
        is_pending: true,
        ..tour.clone()
    };
    let sync = |txs: &[ConnectorTransaction], removed: &[String]| {
        apply_reconciliation_to_db(
            state.lock_db().unwrap().conn(),
            "acct-checking",
            txs,
            removed,
            &ReconcileConfig::default(),
        )
        .unwrap()
    };
    assert_eq!(
        sync(&[tour.clone(), tour.clone(), dinner.clone()], &[]).inserted,
        0
    );
    assert_eq!(count(&state,"SELECT count(*) FROM transactions WHERE notes='My note' AND external_id='bank-tour' AND posted_date='2025-04-03'"),1);
    assert_eq!(
        count(&state, "SELECT count(*) FROM monarch_pending_history"),
        1
    );
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM transactions WHERE is_pending=1 AND external_id='bank-dinner'"
        ),
        1
    );
    sync(&[], &["bank-dinner".into()]);
    assert_eq!(count(&state,"SELECT count(*) FROM transactions WHERE is_pending=0 AND external_id IS NULL AND notes='Receipt' AND amount_cents=-5000"),1);
    assert_eq!(
        count(&state, "SELECT count(*) FROM monarch_pending_history"),
        0
    );
    sync(&[dinner.clone(), tour.clone()], &[]);
    let posted = ConnectorTransaction {
        external_id: Some("dinner-final".into()),
        posted_date: "2025-04-06".into(),
        amount_cents: -6000,
        is_pending: false,
        ..dinner
    };
    assert_eq!(
        sync(std::slice::from_ref(&posted), &["bank-dinner".into()]).promoted_pending,
        1
    );
    assert_eq!(
        count(&state, "SELECT count(*) FROM monarch_pending_history"),
        0
    );
    assert_eq!(count(&state,"SELECT count(*) FROM transactions WHERE notes='Receipt' AND external_id='dinner-final' AND amount_cents=-6000"),1);
    // A distinct posted provider ID at the same place is still another purchase.
    let another = ConnectorTransaction {
        external_id: Some("different-purchase".into()),
        ..posted.clone()
    };
    assert_eq!(sync(&[another.clone(), posted.clone()], &[]).inserted, 1);
    assert_eq!(sync(&[posted, another, tour.clone()], &[]).inserted, 0);
    let stale_authorization = ConnectorTransaction {
        is_pending: true,
        amount_cents: -11000,
        posted_date: "2025-04-01".into(),
        ..tour.clone()
    };
    sync(&[stale_authorization], &[]);
    sync(&[], &["bank-tour".into()]);
    assert_eq!(count(&state,"SELECT count(*) FROM transactions WHERE notes='My note' AND is_pending=0 AND amount_cents=-12000 AND posted_date='2025-04-03'"), 1);
    assert_eq!(sync(&[tour], &[]).inserted, 0);
    let replay = preview(&app, &input).await;
    assert_eq!(replay["summary"]["new_rows"], 0);
    assert_eq!(replay["summary"]["matched_rows"], 2);
    assert_eq!(count(&state, "SELECT count(*) FROM transactions"), 4);
}

#[tokio::test]
async fn later_sync_leaves_deliberately_uncategorized_history_and_unrelated_refunds_alone() {
    let (state, app) = fixture();
    let input = json!({"files":[csv("Id,Date,Account,Merchant,Amount,Category\n\
        1,2025-04-02,Joint Checking,Museum,-450,Review\n\
        2,2025-04-02,Joint Sapphire Card,Refund,450,Travel")],
        "category_mappings":{"Review":"review","Travel":"cat-travel"}});
    let p = preview(&app, &input).await;
    assert_eq!(p["summary"]["uncategorized"], 1);
    commit(&app, &input, &p, StatusCode::OK).await;
    state.lock_db().unwrap().conn().execute_batch(
        r#"INSERT INTO rules (id,name,conditions_json,actions_json,created_at,updated_at)
           VALUES ('new','Museum','{"merchant_contains":"Museum"}','{"set_category_id":"cat-travel","set_hidden":true}','2025-05-01','2025-05-01');"#
    ).unwrap();
    call(
        &app,
        "connections/conn-simplefin/sync",
        Some(json!({})),
        StatusCode::OK,
    )
    .await;
    assert_eq!(count(&state,"SELECT count(*) FROM transactions WHERE merchant_name='Museum' AND category_id IS NULL AND ai_suggested_category_id IS NULL AND is_hidden=0 AND is_transfer=0"),1);
    assert_eq!(count(&state,"SELECT count(*) FROM transactions WHERE merchant_name='Refund' AND category_id='cat-travel' AND is_transfer=0"),1);
    let mut replay = json!({"files":input["files"]});
    let plan = preview(&app, &replay).await;
    assert_eq!(plan["summary"]["updated_rows"], 0);
    assert_eq!(plan["summary"]["uncategorized"], 1);
    assert_eq!(plan["rows"][0]["category_reason"], "existing");
    replay["recategorize_matches"] = json!(true);
    let plan = preview(&app, &replay).await;
    assert_eq!(plan["rows"][0]["category_reason"], "rule");
    assert_eq!(plan["rows"][0]["category_name"], "Travel");
    commit(&app, &replay, &plan, StatusCode::OK).await;
    assert_eq!(count(&state,"SELECT count(*) FROM transactions WHERE merchant_name='Museum' AND category_id='cat-travel' AND is_hidden=0"),1);
}

#[tokio::test]
async fn distinct_monarch_names_can_share_a_single_new_private_account() {
    let (state, app) = fixture();
    let mut input = json!({
        "files":[csv("Date,Account,Merchant,Amount\n2023-01-05,Primary account,Books,-20\n2023-01-05,Old name,Books,-20"),
                 csv("Account,Date,Balance\nOld name,2023-01-31,500\nPrimary account,2023-01-31,500\nPrimary account,2023-02-28,400")],
        "mappings":{"Primary account":{"target":"new","visibility":"private","account_type":"savings"},"Old name":{"target":"source:Primary account"}}
    });
    let p = preview(&app, &input).await;
    assert_eq!(p["summary"]["accounts_created"], 1);
    assert_eq!(p["summary"]["new_rows"], 1);
    assert_eq!(p["summary"]["repeated_rows"], 1);
    assert_eq!(p["summary"]["balance_new"], 2);
    assert_eq!(p["summary"]["balance_duplicates"], 1);
    for a in p["accounts"].as_array().unwrap() {
        assert_eq!(a["visibility"], "private");
        assert_eq!(a["current_after"], 40000);
    }
    let mut cycle = input.clone();
    cycle["mappings"]["Primary account"]["target"] = json!("source:Old name");
    let blocked = preview(&app, &cycle).await;
    commit(&app, &cycle, &blocked, StatusCode::BAD_REQUEST).await;
    commit(&app, &input, &p, StatusCode::OK).await;
    assert_eq!(count(&state,"SELECT count(*) FROM accounts WHERE name='Primary account' AND account_type='savings' AND visibility='private'"),1);
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM accounts WHERE name='Old name'"
        ),
        0
    );
    assert_eq!(
        count(
            &state,
            "SELECT count(DISTINCT account_id) FROM monarch_account_links"
        ),
        1
    );
    input["mappings"] = json!({});
    assert_eq!(preview(&app, &input).await["summary"]["new_rows"], 0);
}

#[tokio::test]
async fn private_history_discloses_new_household_labels_and_can_omit_tags() {
    let (state, app) = fixture();
    let mut input = json!({
        "files":[csv("Date,Account,Merchant,Amount,Category,Tags,Notes\n2023-02-10,Personal,Vendor,-12.50,Custom label,Zephyr;Alpine,Receipt\n2025-03-01,Joint Checking,Beans,-2.25,Coffee,Zephyr,")],
        "category_mode":"monarch",
        "mappings":{"Personal":{"target":"new","visibility":"private"}}
    });
    let p = preview(&app, &input).await;
    assert_eq!(p["revision"], preview(&app, &input).await["revision"]);
    assert_eq!(p["created_tags"], json!(["Alpine", "Zephyr"]));
    assert_eq!(p["created_categories"], json!(["Custom label"]));
    assert!(p["warnings"][0].as_str().unwrap().contains("household"));
    assert_eq!(p["summary"]["notes_added"], 1);
    assert_eq!(p["summary"]["tags_added"], 3);
    input["skip_tags"] = json!(true);
    input["category_mappings"] = json!({"Custom label":"cat-groceries"});
    commit(&app, &input, &p, StatusCode::CONFLICT).await;
    let safe = preview(&app, &input).await;
    assert_eq!(safe["warnings"], json!([]));
    assert_eq!(safe["created_categories"], json!([]));
    assert_eq!(safe["created_tags"], json!([]));
    assert_eq!(safe["summary"]["tags_added"], 0);
    commit(&app, &input, &safe, StatusCode::OK).await;
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM tags WHERE name IN ('Alpine','Zephyr')"
        ),
        0
    );
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM categories WHERE name='Custom label'"
        ),
        0
    );
    assert_eq!(count(&state,"SELECT count(*) FROM transaction_tags WHERE transaction_id='original' AND tag_id='tag-tax'"),1);
    assert_eq!(count(&state,"SELECT count(*) FROM transactions t JOIN accounts a ON t.account_id=a.id WHERE a.visibility='private' AND t.notes='Receipt' AND t.category_id='cat-groceries'"),1);
}

#[tokio::test]
async fn omitted_rows_never_supply_a_durable_id_to_an_older_export() {
    for modern_first in [true, false] {
        let (state, app) = fixture();
        let legacy = csv("Date,Account,Merchant,Amount\n2024-01-05,Joint Checking,Lunch,-14");
        let modern =
            csv("Id,Date,Account,Merchant,Amount\nid-1,2024-01-05,Joint Checking,Lunch,-14");
        let files = if modern_first {
            vec![modern, legacy]
        } else {
            vec![legacy, modern]
        };
        let input = json!({"files":files,"omitted_rows":[usize::from(!modern_first)]});
        let p = preview(&app, &input).await;
        assert_eq!(p["summary"]["new_rows"], 1);
        assert_eq!(p["summary"]["excluded_rows"], 1);
        commit(&app, &input, &p, StatusCode::OK).await;
        assert_eq!(
            count(
                &state,
                "SELECT count(*) FROM monarch_transaction_links WHERE source_key LIKE 'id:%'"
            ),
            0
        );
        assert_eq!(
            count(&state, "SELECT count(*) FROM monarch_transaction_links"),
            1
        );
    }
}

#[tokio::test]
async fn mixed_generations_of_exports_do_not_duplicate_or_override_distinct_purchases() {
    for modern_first in [true, false] {
        let (state, app) = fixture();
        let legacy = csv("Date,Account,Merchant,Amount\n2024-01-05,Joint Checking,Lunch,-14.00\n2024-01-05,Joint Checking,Lunch,-14.00");
        let modern = csv("Id,Date,Account,Merchant,Amount\nid-1,2024-01-05,Joint Checking,Lunch,-14.00\nid-2,2024-01-05,Joint Checking,Lunch,-14.00");
        let files = if modern_first {
            vec![modern.clone(), legacy.clone()]
        } else {
            vec![legacy.clone(), modern.clone()]
        };
        let input = json!({"files":files});
        let p = preview(&app, &input).await;
        assert_eq!(p["summary"]["new_rows"], 2);
        assert_eq!(p["summary"]["repeated_rows"], 2);
        assert_eq!(p["summary"]["needs_review"], 0);
        commit(&app, &input, &p, StatusCode::OK).await;
        assert_eq!(
            count(
                &state,
                "SELECT count(*) FROM transactions WHERE merchant_name='Lunch'"
            ),
            2
        );
        for file in [legacy, modern] {
            let p = preview(&app, &json!({"files":[file]})).await;
            assert_eq!(p["summary"]["matched_rows"], 2);
            assert_eq!(p["summary"]["linked_rows"], 0);
        }
    }
}

#[tokio::test]
async fn override_an_exact_overlap_and_rebuild_without_using_the_csv_category_as_a_hint() {
    let (state, app) = fixture();
    let mut input = json!({"files":[csv("Date,Account,Merchant,Amount,Category\n2025-03-01,Joint Checking,Beans,-2.25,Groceries\n2024-01-01,Joint Checking,Unfamiliar,-4.00,Groceries")],
        "category_mode":"rebuild"});
    let p = preview(&app, &input).await;
    assert_eq!(p["rows"][0]["reason"], "exact");
    assert_eq!(p["rows"][1]["category_name"], "");
    input["resolutions"] = json!({"0":{"match_id":"original","action":"separate"}});
    let p = preview(&app, &input).await;
    assert_eq!(p["summary"]["new_rows"], 2);
    commit(&app, &input, &p, StatusCode::OK).await;
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM transactions WHERE merchant_name='Beans'"
        ),
        2
    );
    assert_eq!(preview(&app, &input).await["summary"]["new_rows"], 0);
}

#[tokio::test]
async fn review_opt_in_only_marks_categorized_new_history_and_never_existing_entries() {
    let (state, app) = fixture();
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute(
            "UPDATE transactions SET is_reviewed = 0, user_locked_category = 0",
            [],
        )
        .unwrap();
    let mut input = json!({
        "files":[csv("Id,Date,Merchant,Category,Account,Amount\na,2025-03-01,Beans,Groceries,Statement,-2.25\nb,2023-05-10,Station,Groceries,Statement,-2.30\nc,2023-05-11,Unclassified,,Statement,2")],
        "mappings":{"Statement":{"target":"acct-checking"}}, "category_mode":"monarch"
    });
    let initial = preview(&app, &input).await;
    assert_eq!(initial["summary"]["marked_reviewed"], 0);
    input["mark_categorized_reviewed"] = json!(true);
    let plan = preview(&app, &input).await;
    assert_eq!(plan["summary"]["marked_reviewed"], 1);
    assert_eq!(plan["summary"]["uncategorized"], 1);
    assert_eq!(plan["summary"]["matched_rows"], 1);
    commit(&app, &input, &initial, StatusCode::CONFLICT).await;
    let result = commit(&app, &input, &plan, StatusCode::OK).await;
    assert_eq!(result["summary"]["marked_reviewed"], 1);
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM transactions WHERE is_reviewed = 1"
        ),
        1
    );
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM transactions WHERE is_reviewed = 1 AND merchant_name='Station'"
        ),
        1
    );
    let again = preview(&app, &input).await;
    assert_eq!(again["summary"]["marked_reviewed"], 0);
    assert_eq!(again["summary"]["updated_rows"], 0);
}

#[tokio::test]
async fn linking_reviewed_history_explicitly_preserves_a_manual_or_locked_bank_category() {
    for (locked_bank, separate) in [(false, false), (true, false), (true, true)] {
        let (state, app) = fixture();
        if !locked_bank {
            state.lock_db().unwrap().conn().execute("UPDATE transactions SET is_reviewed = 0, user_locked_category = 0, ai_confidence = 0.9, ai_suggested_category_id = 'cat-coffee'", []).unwrap();
        }
        let input = json!({
            "files":[csv("Id,Date,Merchant,Category,Account,Amount,Notes\na,2025-03-01,Beans,Groceries,Old Checking,-2.25,Historical")],
            "category_mode":"monarch","mark_categorized_reviewed":true
        });
        let plan = preview(&app, &input).await;
        commit(&app, &input, &plan, StatusCode::OK).await;
        let opts = call(&app, "import/monarch", None, StatusCode::OK).await;
        let mut link =
            json!({"attach":{"manual_id":opts["manual_ids"][0], "bank_id":"acct-checking"}});
        let plan = preview(&app, &link).await;
        assert_eq!(plan["summary"]["needs_review"], 1);
        assert_eq!(
            plan["rows"][0]["reason"],
            if locked_bank {
                "bank_category"
            } else {
                "reviewed_source"
            }
        );
        commit(&app, &link, &plan, StatusCode::BAD_REQUEST).await;
        link["resolutions"] =
            json!({"0":{"action":if separate {"separate"} else {"match"},"match_id":"original"}});
        let plan = preview(&app, &link).await;
        assert_eq!(plan["summary"]["needs_review"], 0);
        commit(&app, &link, &plan, StatusCode::OK).await;
        assert_eq!(
            count(&state, "SELECT count(*) FROM transactions"),
            if separate { 2 } else { 1 }
        );
        assert_eq!(count(&state, "SELECT count(*) FROM transactions WHERE id='original' AND is_reviewed=1 AND ai_confidence IS NULL AND ai_suggested_category_id IS NULL"),1);
        assert_eq!(count(&state, "SELECT count(*) FROM transactions WHERE id='original' AND category_id='cat-coffee' AND user_locked_category=1"),i64::from(locked_bank));
        assert_eq!(count(&state, "SELECT count(*) FROM transactions WHERE category_id='cat-groceries' AND notes LIKE '%Historical%'"),i64::from(!locked_bank || separate));
        let replay = preview(&app, &input).await;
        assert_eq!(replay["summary"]["new_rows"], 0);
        assert_eq!(replay["summary"]["needs_review"], 0);
    }
}

#[tokio::test]
async fn closed_history_ends_at_an_explicit_zero_without_replacing_bank_or_file_balances() {
    let (state, app) = fixture();
    let mut input = json!({"files":[
    csv("Date,Account,Balance\n2021-01-31,Old Savings,700\n2021-02-28,Rename,500\n2021-01-31,Bank,800\n"),
    csv("Date,Merchant,Account,Amount\n2021-03-20,Last purchase,Rename,-100")],
    "mappings":{
        "Old Savings":{"target":"new","closed_on":"2021-01-31"},
        "Rename":{"target":"source:Old Savings"},
        "Bank":{"target":"acct-checking","closed_on":"2021-04-01"}
    }});
    for date in ["2021-01-31", "2021-03-01", "2099-03-31", "2021-02-30"] {
        input["mappings"]["Old Savings"]["closed_on"] = json!(date);
        let plan = preview(&app, &input).await;
        assert_eq!(plan["blockers"].as_array().unwrap().len(), 1);
        commit(&app, &input, &plan, StatusCode::BAD_REQUEST).await;
    }
    input["mappings"]["Old Savings"]["closed_on"] = json!("2021-03-31");
    let plan = preview(&app, &input).await;
    assert_eq!(plan["summary"]["balance_new"], 4);
    assert_eq!(plan["summary"]["accounts_created"], 1);
    assert_eq!(plan["accounts"][1]["current_after"], 0);
    assert_eq!(plan["accounts"][2]["current_after"], 0);
    commit(&app, &input, &plan, StatusCode::OK).await;
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM accounts WHERE name='Old Savings' AND current_balance_cents=0"
        ),
        1
    );
    assert_eq!(count(&state, "SELECT count(*) FROM account_balances WHERE source='manual' AND balance_cents=0 AND as_of_date='2021-03-31'"),1);
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM account_balances WHERE as_of_date='2021-04-01'"
        ),
        0
    );
    let worth = call(&app, "accounts/net-worth?all=true", None, StatusCode::OK).await;
    assert_eq!(worth[0]["net_worth_cents"], 150000);
    assert_eq!(worth[1]["net_worth_cents"], 130000);
    assert_eq!(worth[2]["net_worth_cents"], 80000);
    let replay = preview(&app, &input).await;
    assert_eq!(replay["summary"]["balance_new"], 0);
    let overwrite = json!({"files":[csv("Date,Account,Balance\n2021-03-31,Old Savings,500")],
        "mappings":{"Old Savings":{"target":"new","replace_imported_balances":true}}});
    let plan = preview(&app, &overwrite).await;
    assert_eq!(plan["summary"]["balance_replaced"], 0);
    assert_eq!(plan["summary"]["balance_conflicts"], 1);
}

#[tokio::test]
async fn disambiguates_source_account_ids_without_exposing_them() {
    let (state, app) = fixture();
    let tx =
        csv("Date,Merchant,Account,Account ID,Amount\n2021-03-20,Station,Old Card,opaque-a,-100");
    let conflict = json!({"files":[tx, csv("Date,Account,Account ID,Balance\n2021-03-31,old CARD,opaque-b,-550.00")]});
    let error = call(
        &app,
        "import/monarch/preview",
        Some(conflict),
        StatusCode::BAD_REQUEST,
    )
    .await;
    assert!(error["error"].as_str().unwrap().contains("distinct names"));
    assert!(!error.to_string().contains("opaque"));
    let mut input = json!({"files":[tx, csv("Date,Account,Account ID,Balance\n2021-03-31,New Card,opaque-a,-550.00")]});
    let plan = preview(&app, &input).await;
    assert_eq!(plan["blockers"].as_array().unwrap().len(), 1);
    assert!(!plan.to_string().contains("opaque"));
    commit(&app, &input, &plan, StatusCode::BAD_REQUEST).await;
    input["mappings"] = json!({"Old Card":{"target":"source:New Card"}});
    let plan = preview(&app, &input).await;
    assert_eq!(plan["summary"]["accounts_created"], 1);
    commit(&app, &input, &plan, StatusCode::OK).await;
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM accounts WHERE name='New Card' AND current_balance_cents=-55000"
        ),
        1
    );
    // The next upload is balance-only, with a new name and no overlapping dates.
    let renamed = json!({"files":[csv("Date,Account,Account ID,Balance\n2021-04-30,Renamed Card,opaque-a,-350")]});
    let p = preview(&app, &renamed).await;
    assert_eq!(p["summary"]["accounts_created"], 0);
    assert_eq!(p["summary"]["account_links_changed"], 1);
    assert_eq!(p["accounts"][0]["reason"], "remembered");
    assert_eq!(p["accounts"][0]["current_after"], -35000);
    assert!(!p.to_string().contains("opaque"));
    commit(&app, &renamed, &p, StatusCode::OK).await;
    assert_eq!(
        count(
            &state,
            "SELECT COUNT(DISTINCT account_id) FROM monarch_account_links"
        ),
        1
    );
    assert_eq!(
        count(
            &state,
            "SELECT COUNT(*) FROM monarch_account_links WHERE length(source_id_hash)=64"
        ),
        3
    );
    assert_eq!(
        preview(&app, &renamed).await["summary"]["account_links_changed"],
        0
    );
    let without_id = json!({"files":[csv("Date,Account,Balance\n2021-04-30,Renamed Card,-350")]});
    let p = preview(&app, &without_id).await;
    commit(&app, &without_id, &p, StatusCode::OK).await;
    let reused = json!({"files":[csv("Date,Account,Account ID,Balance\n2021-05-31,Renamed Card,opaque-b,-5")]});
    let p = preview(&app, &reused).await;
    assert!(p["blockers"][0]
        .as_str()
        .unwrap()
        .contains("different Monarch account ID"));
    assert!(!p.to_string().contains("opaque"));
    commit(&app, &reused, &p, StatusCode::BAD_REQUEST).await;
    assert_eq!(
        count(
            &state,
            "SELECT current_balance_cents FROM accounts WHERE name='New Card'"
        ),
        -35000
    );
}

#[tokio::test]
async fn upgrades_only_identifiable_old_imports_and_remembers_the_bank_after_a_merge() {
    let (state, app) = fixture();
    {
        let db = state.lock_db().unwrap();
        // Recreate the two historical importer formats and an ordinary
        // manual account with a superficially similar institution label.
        db.conn().execute_batch(
            "DELETE FROM schema_migrations WHERE version>=4;
             DROP TRIGGER asset_scope_changed;
             DROP TABLE asset_links;
             DROP TRIGGER monarch_pending_settled;
             DROP TABLE monarch_pending_history;
             DROP TABLE monarch_transaction_links;
             DROP TABLE monarch_account_links;
             DROP TABLE monarch_manual_accounts;
             INSERT INTO accounts (id,owner_user_id,name,institution_name,account_type,is_manual,created_at,updated_at)
               SELECT 'old-bal', owner_user_id, 'Former bank', 'Monarch Import', 'checking', 1, created_at, updated_at FROM accounts WHERE id='acct-checking'
               UNION ALL SELECT 'old-tx', owner_user_id, 'Old checking', 'Imported', 'checking', 1, created_at, updated_at FROM accounts WHERE id='acct-checking'
               UNION ALL SELECT 'ordinary', owner_user_id, 'My cash', 'Monarch Import', 'cash', 1, created_at, updated_at FROM accounts WHERE id='acct-checking';
             INSERT INTO account_balances VALUES ('old-snapshot','old-bal','2021-01-01',1500,'monarch_import'),('ordinary-snapshot','ordinary','2021-01-01',6000,'manual');
             INSERT INTO transactions (id,account_id,fingerprint,posted_date,amount_cents,raw_name,merchant_name,created_at,updated_at)
               VALUES ('old-entry','old-tx','fp','2021-02-01',-500,'Books','Books','2021-02-01','2021-02-01');"
        ).unwrap();
        db.migrate().unwrap();
        db.migrate().unwrap();
    }
    let opts = call(&app, "import/monarch", None, StatusCode::OK).await;
    assert_eq!(opts["manual_ids"], json!(["old-bal"]));
    let balances = json!({"files":[csv("Date,Account,Balance\n2021-01-01,Former bank,15")]});
    let mut remap = balances.clone();
    remap["mappings"] = json!({"Former bank":{"target":"acct-checking"}});
    let plan = preview(&app, &remap).await;
    assert_eq!(plan["accounts"][0]["remembered_id"], "old-bal");
    assert_eq!(plan["blockers"].as_array().unwrap().len(), 1);
    let link = json!({"attach":{"manual_id":"old-bal","bank_id":"acct-checking"}});
    let plan = preview(&app, &link).await;
    commit(&app, &link, &plan, StatusCode::OK).await;
    let replay = preview(&app, &balances).await;
    assert_eq!(replay["accounts"][0]["target"], "acct-checking");
    assert_eq!(replay["summary"]["balance_new"], 0);
    let txs = json!({"files":[csv("Id,Date,Account,Merchant,Amount\nbook-1,2021-02-01,Old checking,Books,-5")]});
    let p = preview(&app, &txs).await;
    assert_eq!(p["summary"]["matched_rows"], 1);
    assert_eq!(p["summary"]["new_rows"], 0);
    assert_eq!(
        count(&state, "SELECT count(*) FROM monarch_manual_accounts"),
        0
    );
    commit(&app, &txs, &p, StatusCode::OK).await;
    let opts = call(&app, "import/monarch", None, StatusCode::OK).await;
    assert_eq!(opts["manual_ids"], json!(["old-tx"]));
    let link = json!({"attach":{"manual_id":"old-tx","bank_id":"acct-checking"}});
    let p = preview(&app, &link).await;
    commit(&app, &link, &p, StatusCode::OK).await;
    let replay = preview(&app, &txs).await;
    assert_eq!(replay["summary"]["new_rows"], 0);
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM transactions WHERE id='old-entry' AND account_id='acct-checking'"
        ),
        1
    );
    assert_eq!(count(&state,"SELECT count(*) FROM account_balances WHERE account_id='ordinary' AND balance_cents=6000"),1);
}

#[tokio::test]
async fn old_undo_entries_cannot_revive_retired_rows_or_break_surviving_edits() {
    let (state, app) = fixture();
    let input = json!({"files":[csv("Id,Date,Account,Merchant,Amount,Tags\na,2025-03-01,Old Checking,Beans,-2.25,Original label\nb,2024-02-02,Old Checking,Transit,-9,Original label\nc,2024-02-03,Old Checking,Remove,-8,")]});
    let p = preview(&app, &input).await;
    commit(&app, &input, &p, StatusCode::OK).await;
    let history = call(&app, "transactions?q=is%3Amonarch", None, StatusCode::OK).await;
    let row = |name: &str| {
        history
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["merchant_name"] == name)
            .unwrap()
    };
    let ids = json!([row("Beans")["id"], row("Transit")["id"]]);
    let bulk = json!({"ids":ids,"tag_ids":["tag-tax"]});
    assert_eq!(
        call(&app, "transactions/bulk", Some(bulk), StatusCode::OK).await,
        2
    );
    let deleted = app
        .clone()
        .oneshot(
            Request::delete(format!(
                "/api/v1/transactions/{}",
                row("Remove")["id"].as_str().unwrap()
            ))
            .body(Body::empty())
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(deleted.status(), StatusCode::OK);
    let link =
        json!({"attach":{"manual_id":row("Beans")["account_id"], "bank_id":"acct-checking"}});
    let p = preview(&app, &link).await;
    commit(&app, &link, &p, StatusCode::OK).await;
    let undo = call(&app, "undo", Some(json!({})), StatusCode::OK).await;
    assert_eq!(undo["undone"], true);
    assert_eq!(count(&state, "SELECT count(*) FROM transactions"), 2);
    assert_eq!(count(&state,"SELECT count(*) FROM transactions t JOIN transaction_tags tt ON t.id=tt.transaction_id JOIN tags tg ON tg.id=tt.tag_id WHERE t.merchant_name='Transit' AND tg.name='Original label'"),1);
    assert_eq!(count(&state,"SELECT count(*) FROM transaction_tags WHERE transaction_id='original' AND tag_id='tag-tax'"),1);
    assert_eq!(
        call(&app, "undo", Some(json!({})), StatusCode::OK).await["undone"],
        false
    );
}

#[tokio::test]
async fn account_merge_moves_existing_split_children_only_after_an_explicit_decision() {
    let (state, app) = fixture();
    let input = json!({"files":[csv("Id,Date,Account,Merchant,Amount,Category,Notes\ns,2025-03-01,Old Checking,Beans,-2.25,Groceries,Manual note")]});
    let initial = preview(&app, &input).await;
    commit(&app, &input, &initial, StatusCode::OK).await;
    let history = call(&app, "transactions?q=is%3Amonarch", None, StatusCode::OK).await;
    let manual = &history[0]["account_id"];
    let id = history[0]["id"].as_str().unwrap();
    let children = call(&app,&format!("transactions/{id}/split"),Some(json!({"splits":[
        {"amount_cents":-150, "category_id":"cat-groceries","tag_ids":["tag-tax"], "notes":"First split"},
        {"amount_cents":-75, "category_id":"cat-coffee","tag_ids":[],"notes":"Second split"}
    ]})), StatusCode::OK).await;
    assert_eq!(children.as_array().unwrap().len(), 2);
    let mut attach = json!({"attach":{"manual_id":manual, "bank_id":"acct-checking"}});
    let locked = preview(&app, &attach).await;
    assert_eq!(locked["rows"][0]["reason"], "protected_source");
    attach["resolutions"] = json!({"0":{"action":"match","match_id":"original"}});
    let denied = preview(&app, &attach).await;
    assert_eq!(denied["summary"]["needs_review"], 1);
    commit(&app, &attach, &denied, StatusCode::BAD_REQUEST).await;
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute(
            "UPDATE transactions SET is_reviewed=0, user_locked_category=0 WHERE id='original'",
            [],
        )
        .unwrap();
    attach["resolutions"] = json!({});
    let plan = preview(&app, &attach).await;
    assert_eq!(plan["rows"][0]["reason"], "split_source");
    assert_eq!(plan["summary"]["needs_review"], 1);
    attach["resolutions"] = json!({"0":{"action":"match","match_id":"original"}});
    let plan = preview(&app, &attach).await;
    commit(&app, &attach, &plan, StatusCode::OK).await;
    let after = call(&app, "transactions?q=is%3Amonarch", None, StatusCode::OK).await;
    assert_eq!(after.as_array().unwrap().len(), 2);
    for child in children.as_array().unwrap() {
        let moved = after
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == child["id"])
            .unwrap();
        for field in ["category_id", "tag_ids", "notes", "amount_cents"] {
            assert_eq!(child[field], moved[field]);
        }
        assert_eq!(moved["account_id"], "acct-checking");
        assert_eq!(moved["parent_transaction_id"], "original");
    }
    assert_eq!(count(&state, "SELECT count(*) FROM transactions WHERE id='original' AND is_hidden=1 AND external_id='bank-id'"),1);
    assert_eq!(
        count(
            &state,
            "SELECT sum(amount_cents) FROM transactions WHERE is_hidden=0"
        ),
        -225
    );
    assert_eq!(
        call(&app, "undo", Some(json!({})), StatusCode::OK).await["undone"],
        false
    );
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM transactions WHERE parent_transaction_id='original'"
        ),
        2
    );
    let replay = preview(&app, &input).await;
    assert_eq!(replay["summary"]["new_rows"], 0);
    assert_eq!(replay["summary"]["updated_rows"], 0);
}

#[tokio::test]
async fn merging_a_paired_account_relinks_both_sides_without_creating_a_second_payment() {
    let (state, app) = fixture();
    state.lock_db().unwrap().conn().execute("UPDATE transactions SET is_reviewed=0,user_locked_category=0,merchant_name='Bill Payment',raw_name='Bill Payment',category_id=NULL WHERE id='original'", []).unwrap();
    let input = json!({"files":[csv("Id,Date,Account,Merchant,Amount,Category\np1,2025-03-01,Old Checking,Bill Payment,-2.25,Transfer\np2,2025-03-02,High-Yield Savings,Bill Payment,2.25,Transfer")],"category_mode":"monarch"});
    let plan = preview(&app, &input).await;
    assert_eq!(plan["summary"]["transfer_pairs"], 1);
    commit(&app, &input, &plan, StatusCode::OK).await;
    let opts = call(&app, "import/monarch", None, StatusCode::OK).await;
    let mut attach =
        json!({"attach":{"manual_id":opts["manual_ids"][0], "bank_id":"acct-checking"}});
    let plan = preview(&app, &attach).await;
    assert_eq!(plan["rows"][0]["reason"], "transfer_source");
    assert_eq!(plan["summary"]["needs_review"], 1);
    attach["resolutions"] = json!({"0":{"action":"match","match_id":"original"}});
    let plan = preview(&app, &attach).await;
    commit(&app, &attach, &plan, StatusCode::OK).await;
    assert_eq!(count(&state, "SELECT count(*) FROM transactions"), 2);
    assert_eq!(count(&state,"SELECT count(*) FROM transactions t JOIN transactions peer ON peer.id=t.transfer_pair_id WHERE peer.transfer_pair_id=t.id AND t.is_transfer=1 AND t.account_id<>peer.account_id"),2);
    assert_eq!(count(&state,"SELECT count(*) FROM transactions WHERE id='original' AND external_id='bank-id' AND is_transfer=1"),1);
    assert_eq!(
        count(&state, "SELECT sum(amount_cents) FROM transactions"),
        0
    );
    let plan = preview(&app, &input).await;
    assert_eq!(plan["summary"]["new_rows"], 0);
    assert_eq!(plan["summary"]["transfer_pairs"], 0);
}

#[tokio::test]
async fn an_existing_balance_can_save_only_an_alias_and_excluded_activity_does_not() {
    let (state, app) = fixture();
    let input = json!({"files":[csv("Date,Account,Balance\n2025-03-01,Other name,9"),
        csv("Date,Account,Merchant,Amount\n2025-03-10,Too recent,Excluded,-10")],
        "mappings":{"Other name":{"target":"acct-checking"},"Too recent":{"target":"acct-checking","before":"2025-03-01"}}});
    let plan = preview(&app, &input).await;
    assert_eq!(plan["summary"]["balance_new"], 0);
    assert_eq!(plan["summary"]["balance_duplicates"], 1);
    assert_eq!(plan["summary"]["account_links_changed"], 1);
    commit(&app, &input, &plan, StatusCode::OK).await;
    assert_eq!(
        count(&state, "SELECT count(*) FROM monarch_account_links"),
        1
    );
    let replay = preview(&app, &json!({"files":[input["files"][0]]})).await;
    assert_eq!(replay["summary"]["account_links_changed"], 0);
    assert_eq!(replay["accounts"][0]["reason"], "remembered");
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute(
            "UPDATE accounts SET is_hidden=1 WHERE id='acct-checking'",
            [],
        )
        .unwrap();
    let hidden = preview(&app, &json!({"files":[input["files"][0]]})).await;
    assert_eq!(hidden["accounts"][0]["target"], Value::Null);
    assert!(!hidden["blockers"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn picking_an_amount_only_match_is_scoped_unique_and_optional() {
    let (state, app) = fixture();
    let mut input = json!({"files":[csv("Id,Date,Account,Merchant,Amount,Category\n\
        a,2025-02-26,Joint Checking,Renamed purchase,-2.25,Coffee\n\
        b,2025-02-26,Joint Checking,Actual second payment,-2.25,Coffee\n\
        c,2025-03-01,Other checking,Same amount elsewhere,-2.25,Coffee\n\
        d,2025-01-11,Joint Checking,Outside the week,-2.25,Coffee\n\
        e,2025-03-01,Joint Checking,Refund,2.25,Coffee")]});
    let plan = preview(&app, &input).await;
    assert_eq!(plan["summary"]["new_rows"], 5);
    assert_eq!(plan["summary"]["needs_review"], 0);
    for i in [0, 1] {
        assert_eq!(plan["rows"][i]["nearby"][0]["id"], "original");
    }
    for i in [2, 3, 4] {
        assert!(plan["rows"][i]["nearby"].is_null());
    }
    for index in [2, 3, 4] {
        input["resolutions"] = json!({index.to_string():{"action":"pick", "match_id":"original"}});
        let invalid = preview(&app, &input).await;
        assert_eq!(invalid["rows"][index]["reason"], "unavailable");
        commit(&app, &input, &invalid, StatusCode::BAD_REQUEST).await;
    }
    input["resolutions"] = json!({"0":{"action":"pick", "match_id":"original"}, "1":{"action":"pick", "match_id":"original"}});
    let claimed = preview(&app, &input).await;
    assert_eq!(claimed["summary"]["matched_rows"], 1);
    assert_eq!(claimed["summary"]["needs_review"], 1);
    commit(&app, &input, &claimed, StatusCode::BAD_REQUEST).await;
    input["resolutions"] = json!({"0":{"action":"pick", "match_id":"original"}});
    input["omitted_rows"] = json!([2, 3, 4]);
    let plan = preview(&app, &input).await;
    assert_eq!(plan["rows"][0]["reason"], "picked");
    assert_eq!(plan["summary"]["new_rows"], 1);
    assert_eq!(plan["summary"]["excluded_rows"], 3);
    assert_eq!(plan["summary"]["accounts_created"], 0);
    commit(&app, &input, &plan, StatusCode::OK).await;
    assert_eq!(count(&state, "SELECT count(*) FROM transactions"), 2);
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM accounts WHERE name='Other checking'"
        ),
        0
    );
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM monarch_account_links WHERE source_name='other checking'"
        ),
        0
    );
    assert_eq!(count(&state,"SELECT count(*) FROM transactions WHERE id='original' AND external_id='bank-id' AND posted_date='2025-03-01' AND category_id='cat-coffee'"),1);
    input["resolutions"] = json!({});
    let replay = preview(&app, &input).await;
    assert_eq!(replay["summary"]["new_rows"], 0);
    assert_eq!(replay["summary"]["matched_rows"], 2);
}

#[tokio::test]
async fn account_evidence_is_ranked_stable_and_scoped_without_counting_repeat_files() {
    let (state, app) = fixture();
    state.lock_db().unwrap().conn().execute_batch(
        "INSERT INTO account_balances VALUES ('earlier','acct-checking','2025-02-28',1125,'sync');
         UPDATE accounts SET mask='4821', institution_name='Other Bank' WHERE id='acct-savings';"
    ).unwrap();
    let tx = csv("Date,Account,Account Type,Institution,Last Four,Merchant,Amount\n2025-03-01,Spending,Checking,Chase,4821,Beans,-2.25");
    let balances = csv("Date,Account,Balance\n2025-03-01,Spending,9\n2025-02-28,Spending,11.25");
    let mut input = json!({"files":[tx,tx,balances,balances]});
    let p = preview(&app, &input).await;
    assert_eq!(p, preview(&app, &input).await);
    let row = &p["accounts"][0];
    assert!(row["target"].is_null());
    assert_eq!(row["suggested_id"], "acct-checking");
    let top = &row["candidates"][0];
    assert_eq!(top["id"], "acct-checking");
    assert_eq!(top["signals"], json!(["mask", "institution", "type"]));
    assert_eq!(top["transactions"], 1);
    assert_eq!(top["balances"], 2);
    assert_eq!(row["candidates"][1]["id"], "acct-savings");
    assert_eq!(
        count(&state, "SELECT COUNT(*) FROM monarch_account_links"),
        0
    );
    commit(&app, &input, &p, StatusCode::BAD_REQUEST).await;

    input["mappings"] = json!({"Spending":{"target":"acct-checking"}});
    let accepted = preview(&app, &input).await;
    assert_eq!(accepted["summary"]["accounts_created"], 0);
    assert_eq!(accepted["summary"]["balance_new"], 0);
    commit(&app, &input, &accepted, StatusCode::OK).await;
    let remembered = preview(&app, &json!({"files":[tx,balances]})).await;
    assert_eq!(remembered["accounts"][0]["reason"], "remembered");
    assert_eq!(remembered["summary"]["new_rows"], 0);

    let renamed = json!({"files":[csv("Date,Account,Balance\n2025-02-28,Former ledger,11.25\n2025-03-01,Former ledger,9")]});
    let suggestions = preview(&app, &renamed).await;
    assert_eq!(suggestions["accounts"][0]["reason"], "balance");
    assert_eq!(suggestions["accounts"][0]["suggested_id"], "acct-checking");
    assert!(suggestions["accounts"][0]["target"].is_null());
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute(
            "UPDATE accounts SET is_hidden=1 WHERE id='acct-checking'",
            [],
        )
        .unwrap();
    let scoped = preview(&app, &renamed).await;
    assert_eq!(scoped["accounts"][0]["candidates"], json!([]));
    assert!(!scoped.to_string().contains("acct-checking"));
}

#[tokio::test]
async fn names_masks_and_institutions_do_not_silently_override_conflicting_evidence() {
    let (state, app) = fixture();
    for (label, expected) in [
        ("CHASE - Checking", "acct-checking"),
        ("Sapphire Reserve", "acct-sapphire"),
        ("Ally Bank Savings", "acct-savings"),
        ("Vanguard IRA", "acct-brokerage"),
    ] {
        let p = preview(
            &app,
            &json!({"files":[csv(&format!("Date,Account,Balance\n2020-01-10,{label},100"))]}),
        )
        .await;
        assert_eq!(p["accounts"][0]["suggested_id"], expected, "{label}");
        assert!(p["accounts"][0]["target"].is_null());
    }
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute_batch(
            "UPDATE accounts SET mask='4821' WHERE id='acct-savings';
         INSERT INTO account_balances VALUES ('same2','acct-checking','2025-03-02',900,'sync');",
        )
        .unwrap();
    for file in [
        "Date,Account,Balance\n2025-01-01,Spending 4821,10",
        "Date,Account,Last Four,Balance\n2025-01-01,Joint Checking,9012,10",
        "Date,Account,Balance\n2025-01-01,Checking 9012,10",
    ] {
        let input = json!({"files":[csv(file)]});
        let p = preview(&app, &input).await;
        let a = &p["accounts"][0];
        assert_eq!(a["reason"], "ambiguous");
        assert!(a["suggested_id"].is_null() && a["target"].is_null());
        assert!(!a["candidates"].as_array().unwrap().is_empty());
        commit(&app, &input, &p, StatusCode::BAD_REQUEST).await;
    }
    let weak=preview(&app,&json!({"files":[csv("Date,Account,Balance\n2025-03-01,Reserve,9\n2025-03-02,Reserve,9\n2025-03-02,Reserve,9")]})).await;
    assert!(weak["accounts"][0]["suggested_id"].is_null());
    assert_eq!(weak["accounts"][0]["candidates"][0]["balances"], 2);
}

#[tokio::test]
async fn property_and_vehicle_history_stays_separate_from_loans_and_replays_in_place() {
    let (state, app) = fixture();
    let input = json!({"files":[csv("Date,Account,Account Type,Balance\n2023-02-01,Main House,Real Estate,500000\n2023-02-02,2019 Hatchback,Vehicle,18000\n2023-02-01,Car Loan,Loan,-2000\n2023-02-01,Home Mortgage,Mortgage,-150000")]});
    let plan = preview(&app, &input).await;
    assert_eq!(plan["summary"]["accounts_created"], 3);
    assert_eq!(plan["accounts"][0]["asset_kind"], "vehicle");
    assert_eq!(plan["accounts"][1]["account_type"], "loan");
    assert!(plan["accounts"][1]["asset_kind"].is_null());
    assert_eq!(plan["accounts"][2]["target"], "acct-mortgage");
    assert_eq!(plan["accounts"][3]["asset_kind"], "real_estate");
    commit(&app, &input, &plan, StatusCode::OK).await;
    assert_eq!(count(&state,"SELECT count(*) FROM accounts WHERE account_type='other' AND account_subtype IN ('real_estate','vehicle')"),2);
    let opts = call(&app, "import/monarch", None, StatusCode::OK).await;
    assert_eq!(opts["manual_ids"].as_array().unwrap().len(), 1);
    let replay = preview(&app, &input).await;
    assert_eq!(replay["summary"]["accounts_created"], 0);
    assert_eq!(replay["summary"]["balance_new"], 0);
    assert_eq!(replay["accounts"][0]["asset_kind"], "vehicle");
    let link =
        json!({"attach":{"manual_id":replay["accounts"][0]["target"],"bank_id":"acct-checking"}});
    call(
        &app,
        "import/monarch/preview",
        Some(link),
        StatusCode::BAD_REQUEST,
    )
    .await;
}

#[tokio::test]
async fn a_later_bank_connection_can_be_suggested_without_moving_manual_history() {
    let (state, app) = fixture();
    let input = json!({
        "files":[csv("Date,Account,Balance\n2023-01-01,Old checking 4821,55.00")],
        "mappings":{"Old checking 4821":{"target":"new","account_type":"checking"}}
    });
    let plan = preview(&app, &input).await;
    commit(&app, &input, &plan, StatusCode::OK).await;
    let options = call(&app, "import/monarch", None, StatusCode::OK).await;
    assert_eq!(options["link_suggestions"], true);
    let id = options["manual_ids"][0].as_str().unwrap();
    let path = format!("import/monarch/suggestions/{id}");
    let result = call(&app, &path, None, StatusCode::OK).await;
    assert_eq!(result["id"], "acct-checking");
    assert_eq!(result["signals"], json!(["mask", "type"]));
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM accounts WHERE name='Old checking 4821'"
        ),
        1
    );
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM account_balances WHERE account_id='acct-checking'"
        ),
        1
    );
    for mutation in [
        "is_hidden=1",
        "is_hidden=0, visibility='private'",
        "visibility='shared', owner_user_id='user-sam'",
    ] {
        state
            .lock_db()
            .unwrap()
            .conn()
            .execute(
                &format!("UPDATE accounts SET {mutation} WHERE id='acct-checking'"),
                [],
            )
            .unwrap();
        assert_eq!(call(&app, &path, None, StatusCode::OK).await, Value::Null);
    }
    call(
        &app,
        "import/monarch/suggestions/acct-sapphire",
        None,
        StatusCode::BAD_REQUEST,
    )
    .await;
}

#[tokio::test]
async fn conflicting_source_masks_cannot_be_silently_combined_and_negative_assets_need_a_correction(
) {
    let (_, app) = fixture();
    let mut input = json!({"files":[csv("Date,Account,Last Four,Balance\n2023-01-01,Joint Checking,4821,55\n2024-01-01,Joint Checking,7812,75")]});
    input["mappings"] = json!({"Joint Checking":{"target":"acct-checking"}});
    let p = preview(&app, &input).await;
    assert!(p["accounts"][0]["issues"][0]
        .as_str()
        .unwrap()
        .contains("different last four"));
    commit(&app, &input, &p, StatusCode::BAD_REQUEST).await;
    let wrong_issuer = json!({"files":[csv("Date,Account,Institution,Last Four,Balance\n2023-01-01,Joint Checking,Other Institution,4821,55")]});
    let p = preview(&app, &wrong_issuer).await;
    assert!(p["accounts"][0]["target"].is_null());
    assert_eq!(p["accounts"][0]["reason"], "ambiguous");
    let mut input = json!({"files":[csv("Date,Account,Account Type,Balance\n2023-01-01,Cabin,real_estate,-450000")]});
    let p = preview(&app, &input).await;
    assert_eq!(p["accounts"][0]["asset_kind"], "real_estate");
    assert!(p["accounts"][0]["issues"][0]
        .as_str()
        .unwrap()
        .contains("negative asset"));
    commit(&app, &input, &p, StatusCode::BAD_REQUEST).await;
    input["mappings"] = json!({"Cabin":{"target":"new","invert_balances":true}});
    let corrected = preview(&app, &input).await;
    assert_eq!(corrected["accounts"][0]["current_after"], 45_000_000);
    commit(&app, &input, &corrected, StatusCode::OK).await;
}

#[tokio::test]
async fn only_explicit_last_four_survive_a_manual_import_for_later_bank_matching() {
    let (_, app) = fixture();
    let input = json!({
        "files":[csv("Date,Account,Account Type,Last Four,Balance\n2023-01-01,Day to day,Checking,**4821,55.00\n2023-01-01,Weekend 1738,Checking,12345678,4.00\n2023-01-01,Family car,Vehicle,4821,5000")],
        "mappings":{"Day to day":{"target":"new"},"Weekend 1738":{"target":"new"},"Family car":{"target":"new"}}
    });
    let plan = preview(&app, &input).await;
    assert_eq!(plan["accounts"][0]["source_mask"], "4821");
    commit(&app, &input, &plan, StatusCode::OK).await;
    let options = call(&app, "import/monarch", None, StatusCode::OK).await;
    let account = |name: &str| {
        options["accounts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["name"] == name)
            .unwrap()
    };
    assert_eq!(account("Day to day")["mask"], "4821");
    assert!(account("Weekend 1738")["mask"].is_null());
    assert!(account("Family car")["mask"].is_null());
    let id = account("Day to day")["id"].as_str().unwrap();
    let path = format!("import/monarch/suggestions/{id}");
    let result = call(&app, &path, None, StatusCode::OK).await;
    assert_eq!(result["id"], "acct-checking");
    assert_eq!(result["signals"], json!(["mask", "type"]));
}

#[path = "monarch/history.rs"]
mod history;
