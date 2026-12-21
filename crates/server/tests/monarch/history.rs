use super::*;

const HISTORY: &str = "import/monarch/history";

async fn list(app: &Router) -> Value {
    call(app, HISTORY, None, StatusCode::OK).await
}

async fn purge(
    app: &Router,
    batch: &Value,
    revision: Option<&Value>,
    expected: StatusCode,
) -> Value {
    let path = format!("{HISTORY}/{}/purge", batch["id"].as_str().unwrap());
    call(
        app,
        &path,
        Some(json!({"version":batch["version"],"revision":revision,"keep_files":true})),
        expected,
    )
    .await
}

fn mixed() -> Value {
    json!({
        "files":[
            csv("Date,Account,Merchant,Category,Amount,Tags,Notes,ID\n2025-03-01,Spending,Beans,Coffee,-2.25,Imported label,Existing,one\n2024-07-07,Closed card,Printer,Printing,-15,Imported label,Test note,two"),
            csv("Date,Account,Balance\n2024-08-01,Closed card,-15\n2024-07-01,Spending,50\n2025-03-01,Spending,111")
        ],
        "mappings":{"Spending":{"target":"acct-checking"},"Closed card":{"target":"new","closed_on":"2024-09-01","visibility":"private"}},
        "category_mode":"monarch"
    })
}

#[tokio::test]
async fn checkpoints_survive_sessions_and_only_their_owner_can_advance_or_discard_them() {
    let (state, app) = fixture();
    let input = mixed();
    let mut request = json!({"input":input,"progress":{"step":"transactions","reviewed":{"Closed card":"confirm-key"},"remaining":1,
        "queue":{"filter":"review","account":"Spending","row":0,"search":"beans"}}});
    let first = call(&app, HISTORY, Some(request.clone()), StatusCode::OK).await;
    let path = format!("{HISTORY}/{}", first["id"].as_str().unwrap());
    assert_eq!(count(&state, "SELECT count(*) FROM transactions"), 1);
    assert!(!list(&app).await.to_string().contains("beans"));
    request["draft"] = first.clone();
    request["input"]["files"] = json!([]);
    request["input"]["omitted_rows"] = json!([1]);
    let second = call(&app, HISTORY, Some(request.clone()), StatusCode::OK).await;
    call(&app, HISTORY, Some(request.clone()), StatusCode::CONFLICT).await;
    assert_eq!(second["version"], 2);
    let resumed = call(&build_router(state.clone()), &path, None, StatusCode::OK).await;
    assert_eq!(
        resumed["input"]["files"][0]["content"],
        input["files"][0]["content"]
    );
    assert_eq!(resumed["input"]["omitted_rows"], json!([1]));
    assert_eq!(resumed["progress"]["queue"], request["progress"]["queue"]);
    assert_eq!(
        resumed["progress"]["reviewed"],
        request["progress"]["reviewed"]
    );
    let plan = preview(&app, &input).await;
    // Both the version and choices must match the saved checkpoint.
    for draft in [&first, &second] {
        call(
            &app,
            "import/monarch/commit",
            Some(json!({"input":input,"revision":plan["revision"],"draft":draft})),
            StatusCode::CONFLICT,
        )
        .await;
    }
    assert_eq!(count(&state, "SELECT count(*) FROM transactions"), 1);
    let forget = format!("{path}/forget");
    *state.demo_active_user_id.write().unwrap() = "user-sam".into();
    assert_eq!(list(&app).await, json!([]));
    call(&app, &path, None, StatusCode::NOT_FOUND).await;
    request["draft"] = second.clone();
    call(&app, HISTORY, Some(request), StatusCode::CONFLICT).await;
    call(&app, &forget, Some(second.clone()), StatusCode::CONFLICT).await;
    *state.demo_active_user_id.write().unwrap() = "user-alex".into();
    call(&app, &forget, Some(second), StatusCode::OK).await;
    assert_eq!(list(&app).await, json!([]));
    assert_eq!(count(&state, "SELECT count(*) FROM transactions"), 1);
}

#[tokio::test]
async fn purge_restores_existing_fields_and_removes_only_this_import_then_reopens_the_files() {
    let (state, app) = fixture();
    state.lock_db().unwrap().conn().execute_batch(
        "UPDATE transactions SET notes='',category_id=NULL,is_reviewed=0,user_locked_category=0;
         INSERT INTO account_balances VALUES('correct','acct-checking','2024-07-01',900,'monarch_import');"
    ).unwrap();
    let mut input = mixed();
    input["mappings"]["Spending"]["replace_imported_balances"] = json!(true);
    let plan = preview(&app, &input).await;
    let stamp = call(
        &app,
        HISTORY,
        Some(json!({"input":input,"progress":{"step":"review"}})),
        StatusCode::OK,
    )
    .await;
    let body = json!({"input":input,"revision":plan["revision"],"draft":stamp});
    call(&app, "import/monarch/commit", Some(body), StatusCode::OK).await;
    let batch = list(&app).await[0].clone();
    assert_eq!(batch["version"], 2);
    assert_eq!(batch["summary"]["new_rows"], 1);
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM transactions WHERE notes='Existing'"
        ),
        1
    );
    assert_eq!(
        count(
            &state,
            "SELECT balance_cents FROM account_balances WHERE id='correct'"
        ),
        5000
    );
    let p = purge(&app, &batch, None, StatusCode::OK).await;
    assert_eq!(p["blockers"], json!([]), "{p}");
    assert_eq!(p["effects"]["transactions"], json!([1, 1]));
    assert_eq!(p["effects"]["account_balances"], json!([2, 1]));
    assert_eq!(p["effects"]["accounts"], json!([1, 0]));
    assert_eq!(count(&state, "SELECT count(*) FROM transactions"), 2);
    purge(&app, &batch, Some(&json!("wrong")), StatusCode::CONFLICT).await;
    *state.demo_active_user_id.write().unwrap() = "user-sam".into();
    purge(&app, &batch, Some(&p["revision"]), StatusCode::NOT_FOUND).await;
    *state.demo_active_user_id.write().unwrap() = "user-alex".into();
    let done = purge(&app, &batch, Some(&p["revision"]), StatusCode::OK).await;
    assert_eq!(done["redo"], true);
    assert_eq!(count(&state,"SELECT count(*) FROM transactions WHERE id='original' AND notes='' AND category_id IS NULL AND external_id='bank-id'"),1);
    assert_eq!(count(&state, "SELECT count(*) FROM transactions"), 1);
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM accounts WHERE name='Closed card'"
        ),
        0
    );
    assert_eq!(count(&state, "SELECT count(*) FROM account_balances"), 2);
    assert_eq!(
        count(
            &state,
            "SELECT balance_cents FROM account_balances WHERE id='correct'"
        ),
        900
    );
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM tags WHERE name='Imported label'"
        ),
        0
    );
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM categories WHERE name='Printing'"
        ),
        0
    );
    assert_eq!(count(&state, "SELECT count(*) FROM transaction_tags"), 1);
    assert_eq!(
        count(&state, "SELECT count(*) FROM monarch_account_links"),
        0
    );
    assert_eq!(
        count(&state, "SELECT count(*) FROM monarch_transaction_links"),
        0
    );
    assert_eq!(
        count(&state, "SELECT count(*) FROM monarch_import_changes"),
        0
    );
    assert_eq!(
        count(&state, "SELECT count(*) FROM pragma_foreign_key_check"),
        0
    );
    purge(&app, &batch, Some(&p["revision"]), StatusCode::CONFLICT).await;
    let path = format!("{HISTORY}/{}", batch["id"].as_str().unwrap());
    let redo = call(&app, &path, None, StatusCode::OK).await;
    assert_eq!(redo["completed"], false);
    assert_eq!(redo["progress"]["step"], "accounts");
    assert_eq!(
        preview(&app, &redo["input"]).await["summary"],
        plan["summary"]
    );
}

#[tokio::test]
async fn later_edits_bank_sync_access_changes_and_new_dependents_block_even_a_confirmed_purge() {
    for change in [
        "UPDATE transactions SET notes='Later edit' WHERE merchant_name='Printer'",
        "UPDATE transactions SET external_id='settled-id' WHERE merchant_name='Printer'",
        "UPDATE accounts SET visibility='private',owner_user_id='user-sam' WHERE id='acct-checking'",
        "INSERT INTO transaction_tags SELECT id,'tag-tax' FROM transactions WHERE merchant_name='Printer'",
        "INSERT INTO account_balances SELECT 'later',id,'2025-03-01',500,'manual' FROM accounts WHERE name='Closed card'",
        "INSERT INTO category_baselines(category_id) SELECT id FROM categories WHERE name='Printing'",
        "INSERT INTO saved_reports SELECT 'new-report','user-alex','Test','list',json_object('account_id',id),'a','b' FROM accounts WHERE name='Closed card'",
        "INSERT INTO asset_links(account_id) SELECT id FROM accounts WHERE name='Closed card'",
    ] {
        let (state,app) = fixture();
        let input = mixed();
        let p = preview(&app,&input).await;
        commit(&app,&input,&p,StatusCode::OK).await;
        let batch = list(&app).await[0].clone();
        assert_eq!(batch["saved"],false);
        let clean = purge(&app,&batch,None,StatusCode::OK).await;
        assert_eq!(clean["blockers"],json!([]),"{clean}");
        state.lock_db().unwrap().conn().execute_batch(change).unwrap();
        let checked = purge(&app,&batch,None,StatusCode::OK).await;
        assert_ne!(checked["blockers"],json!([]),"{change}");
        purge(&app,&batch,Some(&clean["revision"]),StatusCode::CONFLICT).await;
        assert_eq!(count(&state,"SELECT count(*) FROM transactions"),2);
    }
}

#[tokio::test]
async fn account_evidence_is_explicit_and_decision_assistance_is_scoped_read_only_and_optional() {
    let (state, app) = fixture();
    let input = json!({"files":[csv(
        "Date,Account,Balance,Account Type,Account Subtype,Account Status,Closed On,Is Closed,Institution\n2022-01-02,Past pension,4500,Retirement,Brokerage,Closed,2022-03-01,Yes,Retirement services\n2025-01-01,Daily,0,Bank,Checking,Open,,No,River Bank\n2023-07-01,Conflicting,100,Card,,Open,2023-01-01,Yes,Card Services"
    )]});
    let p = preview(&app, &input).await;
    let rows = p["accounts"].as_array().unwrap();
    let past = rows.iter().find(|a| a["name"] == "Past pension").unwrap();
    assert_eq!(past["metadata"]["closed_on"], "2022-03-01");
    assert_eq!(past["metadata"]["ended_early"], true);
    assert_eq!(past["metadata"]["status"], "closed");
    assert_eq!(past["closed_on"], Value::Null);
    assert_eq!(past["current_after"], 450000);
    assert_eq!(past["account_type"], "investment");
    let conflict = rows.iter().find(|a| a["name"] == "Conflicting").unwrap();
    assert_eq!(conflict["metadata"]["status"], "conflict");
    assert_eq!(conflict["metadata"]["closed_on"], Value::Null);
    assert_eq!(
        rows.iter().find(|a| a["name"] == "Daily").unwrap()["metadata"]["status"],
        "open"
    );
    let options = call(&app, "import/monarch", None, StatusCode::OK).await;
    let endpoint = "import/monarch/decisions";
    let mut req = json!({"consent":"stale","questions":[
        {"kind":"account","name":"Past pension","declared_type":"Retirement","subtype":"Brokerage","institution":"Retirement services","balance":"positive"},
        {"kind":"closure","name":"Closed","closed_label":true,"ended_early":false,"zero":false},
        {"kind":"pair","monarch":"Baker Street","hearth":"Baker Street Shop","days_apart":1},
        {"kind":"pair","monarch":"Baker Street","hearth":"Baker Street Shop","days_apart":8},
        {"kind":"closure","name":"Daily","closed_label":false,"ended_early":false,"zero":true}
    ]});
    call(&app, endpoint, Some(req.clone()), StatusCode::CONFLICT).await;
    req["consent"] = options["decision_review"]["revision"].clone();
    let res = call(&app, endpoint, Some(req.clone()), StatusCode::OK).await;
    assert_eq!(res[0]["label"], "investment");
    assert_eq!(res[1]["label"], "closed");
    assert_eq!(res[2]["label"], "same");
    assert!(res[3].is_null() && res[4].is_null());
    assert_eq!(count(&state, "SELECT count(*) FROM network_log"), 0);
    assert_eq!(count(&state, "SELECT count(*) FROM transactions"), 1);
    assert_eq!(list(&app).await, json!([]));
    let mut oversized = req.clone();
    oversized["questions"] = json!(vec![req["questions"][0].clone(); 25]);
    call(&app, endpoint, Some(oversized), StatusCode::BAD_REQUEST).await;
    {
        use hearth_core::config::{DecisionEndpointConfig, DecisionRouterMode};
        let mut cfg = state.config.write().unwrap();
        cfg.privacy.local_only_mode = true;
        cfg.ai.decision.mode = DecisionRouterMode::Compare;
        cfg.ai.decision.primary = Some(DecisionEndpointConfig {
            provider_id: "local".into(),
            kind: DecisionRouterMode::JevCompatible,
            endpoint: "http://127.0.0.1:7/decide".into(),
            model: "test".into(),
            secret_key_name: None,
        });
        cfg.ai.decision.shadow = Some(DecisionEndpointConfig {
            provider_id: "external".into(),
            kind: DecisionRouterMode::JevCompatible,
            endpoint: "https://example.test/decide".into(),
            model: "test".into(),
            secret_key_name: None,
        });
    }
    assert!(call(&app, "import/monarch", None, StatusCode::OK).await["decision_review"].is_null());
    call(&app, endpoint, Some(req), StatusCode::FORBIDDEN).await;
    assert_eq!(count(&state, "SELECT count(*) FROM network_log"), 0);
}

#[tokio::test]
async fn a_saved_resolution_cannot_silently_move_to_a_changed_bank_comparison() {
    let (state, app) = fixture();
    let mut input = json!({"files":[csv("Date,Merchant,Account,Amount\n2025-03-02,Beans,Spending,-2.25")],
        "mappings":{"Spending":{"target":"acct-checking"}}});
    let p = preview(&app, &input).await;
    let matched = &p["rows"][0]["matched"];
    assert_eq!(p["summary"]["needs_review"], 1);
    assert_ne!(p["rows"][0]["bulk_eligible"], true, "locked bank row");
    assert_eq!(
        p["rows"][0]["decision_eligible"], true,
        "reviewed/locked 1-to-1 settled visible non-split bank row is safe for Decision API review"
    );
    input["resolutions"] = json!({"0":{"action":"match","match_id":matched["id"],"match_revision":matched["revision"]}});
    assert_eq!(preview(&app, &input).await["summary"]["needs_review"], 0);
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute(
            "UPDATE transactions SET posted_date='2025-03-03' WHERE id='original'",
            [],
        )
        .unwrap();
    let later = preview(&app, &input).await;
    assert_eq!(later["rows"][0]["reason"], "unavailable");
    assert_eq!(later["summary"]["needs_review"], 1);
    commit(&app, &input, &later, StatusCode::BAD_REQUEST).await;
}

#[tokio::test]
async fn real_decision_client_redacts_deduplicates_and_abstains_on_untrusted_labels() {
    use axum::{routing::post, Json};
    use hearth_core::config::{DecisionEndpointConfig, DecisionRouterMode};
    use std::sync::{Arc, Mutex};
    let (state, app) = fixture();
    let wire = Arc::new(Mutex::new(Vec::new()));
    let requests = wire.clone();
    let service = Router::new().route(
        "/decide",
        post(move |Json(body): Json<Value>| {
            let requests = requests.clone();
            async move {
                let label = match body["task"].as_str() {
                    Some("monarch_duplicate")
                        if body["context"]["source_merchant"] == "ambiguous" =>
                    {
                        "outside-label-set"
                    }
                    Some("monarch_duplicate") => "same",
                    Some("monarch_account_type") => "investment",
                    Some("monarch_account_status") => "closed",
                    _ => "unsure",
                };
                requests.lock().unwrap().push(body);
                Json(json!({"label":label,"confidence":0.96}))
            }
        }),
    );
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/decide", socket.local_addr().unwrap());
    let server = tokio::spawn(async move {
        axum::serve(socket, service).await.unwrap();
    });
    {
        let mut cfg = state.config.write().unwrap();
        cfg.privacy.local_only_mode = true;
        cfg.ai.decision.mode = DecisionRouterMode::JevCompatible;
        cfg.ai.decision.primary = Some(DecisionEndpointConfig {
            provider_id: "local".into(),
            kind: DecisionRouterMode::JevCompatible,
            endpoint,
            model: "fixture".into(),
            secret_key_name: None,
        });
    }
    let disclosure =
        call(&app, "import/monarch", None, StatusCode::OK).await["decision_review"].clone();
    assert_eq!(
        disclosure["providers"],
        json!(["127.0.0.1 (on this device)"])
    );
    preview(&app, &mixed()).await;
    assert!(wire.lock().unwrap().is_empty());
    let result = call(&app,"import/monarch/decisions",Some(json!({
        "consent":disclosure["revision"],"questions":[
            {"kind":"pair","monarch":"Store 935670","hearth":"Store","days_apart":1},
            {"kind":"closure","name":"Closed XX935670","zero":true,"ended_early":true,"closed_label":true},
            {"kind":"account","name":"Pension #935670","institution":"Fixture","declared_type":"","subtype":"","balance":"unknown"},
            {"kind":"pair","monarch":"Store 935671","hearth":"Store","days_apart":1},
            {"kind":"pair","monarch":"Ambiguous","hearth":"Store","days_apart":1}
        ]
    })),StatusCode::OK).await;
    assert_eq!(result[0]["label"], "same", "{result}");
    assert_eq!(result[1]["label"], "closed");
    assert_eq!(result[2]["label"], "investment");
    assert_eq!(result[3], result[0]);
    assert_eq!(result[4], Value::Null);
    server.abort();
    let bodies = wire.lock().unwrap();
    assert_eq!(bodies.len(), 4);
    for req in bodies.iter() {
        let payload = req.to_string();
        for field in [
            "93567",
            "amount_cents",
            "posted_date",
            "notes",
            "account_id",
            "raw_name",
            "files",
        ] {
            assert!(!payload.contains(field), "unexpected {field}");
        }
    }
    assert_eq!(count(&state, "SELECT count(*) FROM network_log"), 4);
    assert_eq!(count(&state, "SELECT count(*) FROM transactions"), 1);
}

#[tokio::test]
async fn only_one_to_one_pairs_can_be_bulk_reviewed_and_a_pick_binds_the_displayed_values() {
    let (state, app) = fixture();
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute_batch(
            "UPDATE transactions SET is_reviewed=0, user_locked_category=0;
         UPDATE accounts SET name='Everyday Card' WHERE id='acct-checking';",
        )
        .unwrap();
    let closure = json!({"files":[csv("Date,Account,Balance,Account Status\n2022-03-01,Everyday Card,0,Closed")]});
    let account = &preview(&app, &closure).await["accounts"][0];
    assert_eq!(account["reason"], "ambiguous");
    assert!(account["suggested_id"].is_null() && account["target"].is_null());

    let mut input = json!({"files":[csv("Date,Merchant,Account,Amount\n2025-03-02,Beans,Spending,-2.25")],
        "mappings":{"Spending":{"target":"acct-checking"}}});
    let p = preview(&app, &input).await;
    assert_eq!(p["rows"][0]["bulk_eligible"], true);
    input["files"][0] = csv("Date,Merchant,Account,Amount\n2025-03-02,Beans,Spending,-2.25\n2025-03-03,Beans,Spending,-2.25");
    let multiple = preview(&app, &input).await;
    assert_eq!(multiple["summary"]["needs_review"], 1);
    assert!(multiple["rows"]
        .as_array()
        .unwrap()
        .iter()
        .all(|row| row["bulk_eligible"] != true));

    input["files"][0] = csv("Date,Merchant,Account,Amount\n2025-03-02,Book shop,Spending,-2.25");
    let p = preview(&app, &input).await;
    let option = &p["rows"][0]["nearby"][0];
    assert!(option["revision"].is_string());
    input["resolutions"] =
        json!({"0":{"action":"pick","match_id":option["id"],"match_revision":option["revision"]}});
    assert_eq!(preview(&app, &input).await["summary"]["matched_rows"], 1);
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute_batch("UPDATE transactions SET merchant_name='Different card charge'")
        .unwrap();
    let changed = preview(&app, &input).await;
    assert_eq!(changed["rows"][0]["reason"], "unavailable");
    assert_eq!(changed["summary"]["needs_review"], 1);
}

#[tokio::test]
async fn file_tokens_expire_on_replacement_and_are_never_valid_across_owners_or_after_forget() {
    let (state, app) = fixture();
    let input = mixed();
    let mut request = json!({"input":input,"progress":{"step":"accounts"}});
    let first = call(&app, HISTORY, Some(request.clone()), StatusCode::OK).await;
    let mut by_token = input.clone();
    by_token["files"] = json!([]);
    by_token["saved_source"] = first["source_token"].clone();
    let fresh = preview(&app, &input).await;
    assert_eq!(
        preview(&app, &by_token).await["revision"],
        fresh["revision"]
    );
    *state.demo_active_user_id.write().unwrap() = "user-sam".into();
    call(
        &app,
        "import/monarch/preview",
        Some(by_token.clone()),
        StatusCode::CONFLICT,
    )
    .await;
    *state.demo_active_user_id.write().unwrap() = "user-alex".into();
    request["input"]["files"][0] =
        csv("Date,Account,Merchant,Amount\n2025-02-02,Spending,Updated,-1");
    request["draft"] = first.clone();
    let next = call(&app, HISTORY, Some(request.clone()), StatusCode::OK).await;
    assert_ne!(first["source_token"], next["source_token"]);
    call(
        &app,
        "import/monarch/preview",
        Some(by_token.clone()),
        StatusCode::CONFLICT,
    )
    .await;
    by_token["saved_source"] = next["source_token"].clone();
    let fresh = preview(&app, &request["input"]).await;
    assert_eq!(
        preview(&app, &by_token).await["revision"],
        fresh["revision"]
    );
    let path = format!("{HISTORY}/{}/forget", first["id"].as_str().unwrap());
    call(&app, &path, Some(next), StatusCode::OK).await;
    call(
        &app,
        "import/monarch/preview",
        Some(by_token),
        StatusCode::CONFLICT,
    )
    .await;
    assert_eq!(
        count(&state, "SELECT count(*) FROM monarch_import_files"),
        0
    );
}

#[tokio::test]
async fn removing_saved_files_keeps_the_journal_and_any_mid_purge_failure_rolls_back() {
    let (state, app) = fixture();
    let input = mixed();
    let plan = preview(&app, &input).await;
    let stamp = call(
        &app,
        HISTORY,
        Some(json!({"input":input,"progress":{"step":"review"}})),
        StatusCode::OK,
    )
    .await;
    call(
        &app,
        "import/monarch/commit",
        Some(json!({"input":input,"revision":plan["revision"],"draft":stamp})),
        StatusCode::OK,
    )
    .await;
    let batch = list(&app).await[0].clone();
    let path = format!("{HISTORY}/{}", batch["id"].as_str().unwrap());
    call(
        &app,
        &format!("{path}/forget"),
        Some(batch.clone()),
        StatusCode::OK,
    )
    .await;
    call(&app, &path, None, StatusCode::NOT_FOUND).await;
    assert_eq!(
        count(&state, "SELECT count(*) FROM monarch_import_files"),
        0
    );
    let item = list(&app).await[0].clone();
    assert_eq!(item["saved"], false);
    let before = purge(&app, &item, None, StatusCode::OK).await;
    assert_eq!(before["blockers"], json!([]));
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute_batch(
            "CREATE TEMP TRIGGER simulate_interruption BEFORE DELETE ON accounts
         BEGIN SELECT RAISE(ABORT,'test interruption'); END;",
        )
        .unwrap();
    purge(
        &app,
        &item,
        Some(&before["revision"]),
        StatusCode::INTERNAL_SERVER_ERROR,
    )
    .await;
    assert_eq!(count(&state, "SELECT count(*) FROM transactions"), 2);
    assert_eq!(
        count(&state, "SELECT count(*) FROM monarch_transaction_links"),
        2
    );
    assert_eq!(purge(&app, &item, None, StatusCode::OK).await, before);
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute_batch("DROP TRIGGER temp.simulate_interruption")
        .unwrap();
    let result = purge(&app, &item, Some(&before["revision"]), StatusCode::OK).await;
    assert_eq!(result["redo"], false);
    assert_eq!(count(&state, "SELECT count(*) FROM transactions"), 1);
    assert_eq!(
        count(&state, "SELECT count(*) FROM pragma_foreign_key_check"),
        0
    );
    assert_eq!(list(&app).await, json!([]));
}

#[tokio::test]
async fn replay_without_writes_never_adds_an_empty_import_to_purge() {
    let (_, app) = fixture();
    let input = json!({"files":[csv("Date,Merchant,Account,Amount,ID\n2025-02-25,Harbor,Spending,-20,known")],
        "mappings":{"Spending":{"target":"acct-checking"}}});
    for _ in 0..3 {
        let p = preview(&app, &input).await;
        commit(&app, &input, &p, StatusCode::OK).await;
        assert_eq!(list(&app).await.as_array().unwrap().len(), 1);
    }
}

#[tokio::test]
async fn overlapping_batches_can_be_reversed_in_dependency_order_then_reimported() {
    let (state, app) = fixture();
    let original = mixed();
    let initial = preview(&app, &original).await;
    commit(&app, &original, &initial, StatusCode::OK).await;
    let first = list(&app).await[0].clone();
    let clean = purge(&app, &first, None, StatusCode::OK).await;
    let extra = json!({"files":[csv("Date,Account,Merchant,Amount,ID\n2024-07-18,Closed card,Harbor,-13.75,third")]});
    let plan = preview(&app, &extra).await;
    assert_eq!(plan["summary"]["new_rows"], 1);
    assert_eq!(plan["summary"]["accounts_created"], 0);
    commit(&app, &extra, &plan, StatusCode::OK).await;
    let all = list(&app).await;
    let newest = all
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["id"] != first["id"])
        .unwrap();
    let blocked = purge(&app, &first, None, StatusCode::OK).await;
    assert_ne!(blocked["blockers"], json!([]));
    purge(&app, &first, Some(&clean["revision"]), StatusCode::CONFLICT).await;
    assert_eq!(count(&state, "SELECT count(*) FROM transactions"), 3);
    for (batch, expected) in [(newest, 2), (&first, 1)] {
        let plan = purge(&app, batch, None, StatusCode::OK).await;
        assert_eq!(plan["blockers"], json!([]), "{plan}");
        purge(&app, batch, Some(&plan["revision"]), StatusCode::OK).await;
        assert_eq!(count(&state, "SELECT count(*) FROM transactions"), expected);
        assert_eq!(
            count(&state, "SELECT count(*) FROM pragma_foreign_key_check"),
            0
        );
    }
    assert_eq!(list(&app).await, json!([]));
    let redo = preview(&app, &original).await;
    assert_eq!(initial["summary"], redo["summary"]);
    commit(&app, &original, &redo, StatusCode::OK).await;
    assert_eq!(preview(&app, &original).await["summary"]["new_rows"], 0);
}

#[tokio::test]
async fn h1_purge_blocked_when_later_backfill_or_manual_edit_invalidates_restored_balance() {
    // (a) Jan 1 (50) -> Import A Jan 31 (100) -> Import B Jan 15 (70) -> Purge A blocked.
    let (state, app) = fixture();
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute_batch(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, is_manual, created_at, updated_at)
             VALUES ('manual-acct', 'user-alex', 'shared', 'Manual Cash', 'Manual', 'cash', 'USD', 5000, 1, '2025-01-01', '2025-01-01');
             INSERT INTO account_balances VALUES ('init-bal', 'manual-acct', '2025-01-01', 5000, 'manual');",
        )
        .unwrap();
    let import_a = json!({
        "files":[csv("Date,Account,Balance\n2025-01-31,Manual Cash,100.00")],
        "mappings":{"Manual Cash":{"target":"manual-acct"}}
    });
    let plan_a = preview(&app, &import_a).await;
    commit(&app, &import_a, &plan_a, StatusCode::OK).await;
    assert_eq!(
        count(
            &state,
            "SELECT current_balance_cents FROM accounts WHERE id='manual-acct'"
        ),
        10000
    );
    let batch_a = list(&app).await[0].clone();
    let clean = purge(&app, &batch_a, None, StatusCode::OK).await;
    assert_eq!(clean["blockers"], json!([]), "{clean}");

    let import_b = json!({
        "files":[csv("Date,Account,Balance\n2025-01-15,Manual Cash,70.00")],
        "mappings":{"Manual Cash":{"target":"manual-acct"}}
    });
    let plan_b = preview(&app, &import_b).await;
    commit(&app, &import_b, &plan_b, StatusCode::OK).await;
    assert_eq!(
        count(
            &state,
            "SELECT current_balance_cents FROM accounts WHERE id='manual-acct'"
        ),
        10000
    );
    let blocked = purge(&app, &batch_a, None, StatusCode::OK).await;
    assert_ne!(blocked["blockers"], json!([]), "expected H1 blocker");
    purge(&app, &batch_a, Some(&clean["revision"]), StatusCode::CONFLICT).await;
    assert_eq!(
        count(
            &state,
            "SELECT current_balance_cents FROM accounts WHERE id='manual-acct'"
        ),
        10000
    );

    // (b) Independently edited manual current balance -> Purge A blocked.
    let (state2, app2) = fixture();
    state2
        .lock_db()
        .unwrap()
        .conn()
        .execute_batch(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, is_manual, created_at, updated_at)
             VALUES ('manual-acct', 'user-alex', 'shared', 'Manual Cash', 'Manual', 'cash', 'USD', 5000, 1, '2025-01-01', '2025-01-01');
             INSERT INTO account_balances VALUES ('init-bal', 'manual-acct', '2025-01-01', 5000, 'manual');",
        )
        .unwrap();
    let p2 = preview(&app2, &import_a).await;
    commit(&app2, &import_a, &p2, StatusCode::OK).await;
    let batch2 = list(&app2).await[0].clone();
    state2
        .lock_db()
        .unwrap()
        .conn()
        .execute(
            "UPDATE accounts SET current_balance_cents = 12345 WHERE id='manual-acct'",
            [],
        )
        .unwrap();
    let blocked2 = purge(&app2, &batch2, None, StatusCode::OK).await;
    assert_ne!(blocked2["blockers"], json!([]), "manual balance edit must block purge");
}

#[tokio::test]
async fn h4_logprob_provider_abstains_on_text_only_incomplete_and_out_of_range_confidence() {
    use axum::{routing::post, Json};
    use hearth_core::config::{DecisionEndpointConfig, DecisionRouterMode};
    use std::sync::{Arc, Mutex};

    let (state, app) = fixture();
    let calls = Arc::new(Mutex::new(0usize));
    let calls_srv = calls.clone();
    let service = Router::new().route(
        "/chat/completions",
        post(move |Json(_body): Json<Value>| {
            let calls_srv = calls_srv.clone();
            async move {
                let mut n = calls_srv.lock().unwrap();
                *n += 1;
                match *n {
                    // (a) Text-only without logprobs -> must NOT normalize to 1.0; Monarch abstains.
                    1 => Json(json!({
                        "choices": [{"message": {"content": "A"}, "logprobs": null}]
                    })),
                    // (b) Incomplete probability data -> low mass, uncalibrated -> Monarch abstains.
                    2 => Json(json!({
                        "choices": [{
                            "message": {"content": "A"},
                            "logprobs": {"content": [{"token": "A", "logprob": -2.0, "top_logprobs": [{"token": "A", "logprob": -2.0}]}]}
                        }]
                    })),
                    // (c) Out-of-range positive logprob -> invalid -> Monarch abstains.
                    3 => Json(json!({
                        "choices": [{
                            "message": {"content": "A"},
                            "logprobs": {"content": [{"token": "A", "logprob": 1.5, "top_logprobs": [{"token": "A", "logprob": 1.5}]}]}
                        }]
                    })),
                    // (d) Legitimate >=90% calibrated logprob prediction -> accepted.
                    _ => Json(json!({
                        "choices": [{
                            "message": {"content": "A"},
                            "logprobs": {"content": [{
                                "token": "A",
                                "logprob": -0.04,
                                "top_logprobs": [
                                    {"token": "A", "logprob": -0.04},
                                    {"token": "B", "logprob": -3.4},
                                    {"token": "C", "logprob": -4.6}
                                ]
                            }]}
                        }]
                    })),
                }
            }
        }),
    );
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", socket.local_addr().unwrap());
    let server = tokio::spawn(async move {
        axum::serve(socket, service).await.unwrap();
    });
    {
        let mut cfg = state.config.write().unwrap();
        cfg.privacy.local_only_mode = true;
        cfg.ai.decision.mode = DecisionRouterMode::Logprob;
        cfg.ai.decision.primary = Some(DecisionEndpointConfig {
            provider_id: "local-lp".into(),
            kind: DecisionRouterMode::Logprob,
            endpoint,
            model: "test-lp".into(),
            secret_key_name: None,
        });
    }
    let disclosure =
        call(&app, "import/monarch", None, StatusCode::OK).await["decision_review"].clone();
    assert_eq!(disclosure["mode"], "single");
    let req = json!({
        "consent": disclosure["revision"],
        "questions": [{"kind":"pair","monarch":"Alpha","hearth":"Alpha Shop","days_apart":1}]
    });
    for i in 0..3 {
        let res = call(&app, "import/monarch/decisions", Some(req.clone()), StatusCode::OK).await;
        assert!(res[0].is_null(), "expected abstention on case {i}, got {res}");
    }
    let ok = call(&app, "import/monarch/decisions", Some(req), StatusCode::OK).await;
    assert_eq!(ok[0]["label"], "same", "{ok}");
    assert!(ok[0]["confidence"].as_f64().unwrap() >= 0.90, "{ok}");
    server.abort();
}

#[tokio::test]
async fn h5_late_fallback_blocked_when_local_only_enabled_mid_flight() {
    use axum::{routing::post, response::IntoResponse};
    use hearth_core::config::{DecisionEndpointConfig, DecisionRouterMode};
    use std::sync::Arc;
    use tokio::sync::Notify;

    let (state, app) = fixture();
    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let entered_srv = entered.clone();
    let release_srv = release.clone();
    let service = Router::new().route(
        "/decide",
        post(move || {
            let entered_srv = entered_srv.clone();
            let release_srv = release_srv.clone();
            async move {
                entered_srv.notify_one();
                release_srv.notified().await;
                (StatusCode::INTERNAL_SERVER_ERROR, "primary failed").into_response()
            }
        }),
    );
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let primary_endpoint = format!("http://{}/decide", socket.local_addr().unwrap());
    let server = tokio::spawn(async move {
        axum::serve(socket, service).await.unwrap();
    });
    {
        let mut cfg = state.config.write().unwrap();
        cfg.privacy.local_only_mode = false;
        cfg.ai.decision.mode = DecisionRouterMode::Fallback;
        cfg.ai.decision.primary = Some(DecisionEndpointConfig {
            provider_id: "local-primary".into(),
            kind: DecisionRouterMode::JevCompatible,
            endpoint: primary_endpoint,
            model: "p".into(),
            secret_key_name: None,
        });
        cfg.ai.decision.fallback = Some(DecisionEndpointConfig {
            provider_id: "ext-fallback".into(),
            kind: DecisionRouterMode::JevCompatible,
            endpoint: "https://fallback.example.invalid/v1/decide".into(),
            model: "f".into(),
            secret_key_name: None,
        });
    }
    let disclosure =
        call(&app, "import/monarch", None, StatusCode::OK).await["decision_review"].clone();
    assert_eq!(disclosure["mode"], "fallback");

    let app_req = app.clone();
    let consent = disclosure["revision"].clone();
    let task = tokio::spawn(async move {
        call(
            &app_req,
            "import/monarch/decisions",
            Some(json!({
                "consent": consent,
                "questions": [{"kind":"pair","monarch":"Cafe","hearth":"Cafe Shop","days_apart":1}]
            })),
            StatusCode::OK,
        )
        .await
    });

    entered.notified().await;
    state.config.write().unwrap().privacy.local_only_mode = true;
    release.notify_one();

    let res = task.await.unwrap();
    assert!(res[0].is_null(), "fallback should have been blocked: {res}");
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM network_log WHERE privacy_scope='blocked' AND host='fallback.example.invalid'"
        ),
        1
    );
    server.abort();
}

#[tokio::test]
async fn m1_durable_link_conflicts_with_saved_separate_decision() {
    let (state, app) = fixture();
    let first = json!({
        "files":[csv("Date,Merchant,Account,Amount,ID\n2025-03-02,Beans,Spending,-2.25,shared-id")],
        "mappings":{"Spending":{"target":"acct-checking"}}
    });
    let p1 = preview(&app, &first).await;
    assert_eq!(p1["summary"]["needs_review"], 1);
    let matched = &p1["rows"][0]["matched"];
    let mut second = first.clone();
    second["resolutions"] = json!({"0":{"action":"separate","match_id":matched["id"],"match_revision":matched["revision"]}});
    assert_eq!(preview(&app, &second).await["summary"]["needs_review"], 0);

    // Import 1 commits a durable link for shared-id -> original.
    let mut accept_first = first.clone();
    accept_first["resolutions"] = json!({"0":{"action":"match","match_id":matched["id"],"match_revision":matched["revision"]}});
    let p_accept = preview(&app, &accept_first).await;
    commit(&app, &accept_first, &p_accept, StatusCode::OK).await;
    assert_eq!(count(&state, "SELECT count(*) FROM transactions"), 1);

    // Draft 2's saved Separate choice must NOT silently disappear.
    let later = preview(&app, &second).await;
    assert_eq!(later["rows"][0]["status"], "review", "{later}");
    assert_eq!(later["rows"][0]["reason"], "saved_changed", "{later}");
    assert_eq!(later["rows"][0]["matched"]["id"], "original");
    assert_eq!(later["summary"]["needs_review"], 1);
    commit(&app, &second, &later, StatusCode::BAD_REQUEST).await;
}

#[tokio::test]
async fn m2_manual_merge_consent_binds_source_transaction_fields() {
    let (state, app) = fixture();
    let seed = json!({
        "files":[csv("Id,Date,Merchant,Account,Amount,Category\nm1,2025-03-01,Beans,Old Checking,-2.25,Groceries")],
        "category_mode":"monarch"
    });
    let p_seed = preview(&app, &seed).await;
    commit(&app, &seed, &p_seed, StatusCode::OK).await;
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute_batch(
            "UPDATE transactions SET is_reviewed=0, user_locked_category=0 WHERE id='original';
             UPDATE transactions SET is_reviewed=1, user_locked_category=1 WHERE id<>'original';",
        )
        .unwrap();
    let opts = call(&app, "import/monarch", None, StatusCode::OK).await;
    let mut attach = json!({"attach":{"manual_id":opts["manual_ids"][0],"bank_id":"acct-checking"}});
    let p = preview(&app, &attach).await;
    assert_eq!(p["rows"][0]["reason"], "reviewed_source");
    let matched = &p["rows"][0]["matched"];
    attach["resolutions"] = json!({"0":{"action":"match","match_id":matched["id"],"match_revision":matched["revision"]}});
    assert_eq!(preview(&app, &attach).await["summary"]["needs_review"], 0);

    // Mutate the manual source transaction's category.
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute(
            "UPDATE transactions SET category_id='cat-dining' WHERE id<>'original'",
            [],
        )
        .unwrap();
    let refreshed = preview(&app, &attach).await;
    assert_eq!(refreshed["rows"][0]["reason"], "unavailable", "{refreshed}");
    assert_eq!(refreshed["summary"]["needs_review"], 1);
    commit(&app, &attach, &refreshed, StatusCode::BAD_REQUEST).await;
}

#[tokio::test]
async fn m3_merchant_from_statement_and_disclosure_mode_are_exposed() {
    let (_state, app) = fixture();
    let input = json!({
        "files":[csv("Date,Account,Original Statement,Amount,Merchant\n2025-02-10,Spending,POS COFFEE #12,-4.50,\n2025-02-11,Spending,SQ *TEA,-3.00,Tea Shop")],
        "mappings":{"Spending":{"target":"acct-checking"}}
    });
    let p = preview(&app, &input).await;
    assert_eq!(p["rows"][0]["merchant_from_statement"], true);
    assert_eq!(p["rows"][0]["merchant_name"], "POS COFFEE #12");
    assert!(p["rows"][1]["merchant_from_statement"].is_null());

    let opts = call(&app, "import/monarch", None, StatusCode::OK).await;
    assert_eq!(opts["decision_review"]["mode"], "demo");
}

#[tokio::test]
async fn m4_m5_external_http_refused_and_oversized_response_audited() {
    use axum::{routing::post, body::Body as AxumBody};
    use hearth_core::config::{DecisionEndpointConfig, DecisionRouterMode};

    let (state, app) = fixture();
    // External http:// primary refused before disclosure / network.
    {
        let mut cfg = state.config.write().unwrap();
        cfg.privacy.local_only_mode = false;
        cfg.ai.decision.mode = DecisionRouterMode::JevCompatible;
        cfg.ai.decision.primary = Some(DecisionEndpointConfig {
            provider_id: "ext-http".into(),
            kind: DecisionRouterMode::JevCompatible,
            endpoint: "http://example.invalid/v1/decide".into(),
            model: "test".into(),
            secret_key_name: None,
        });
    }
    assert!(call(&app, "import/monarch", None, StatusCode::OK).await["decision_review"].is_null());
    assert_eq!(count(&state, "SELECT count(*) FROM network_log"), 0);

    // Oversized response (> 256 KiB) rejected cleanly and audit entry completed.
    let service = Router::new().route(
        "/decide",
        post(|| async {
            let big = "x".repeat(300 * 1024);
            axum::http::Response::builder()
                .status(200)
                .header("content-type", "application/json")
                .body(AxumBody::from(format!("{{\"label\":\"same\",\"pad\":\"{big}\"}}")))
                .unwrap()
        }),
    );
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/decide", socket.local_addr().unwrap());
    let server = tokio::spawn(async move {
        axum::serve(socket, service).await.unwrap();
    });
    {
        let mut cfg = state.config.write().unwrap();
        cfg.privacy.local_only_mode = true;
        cfg.ai.decision.mode = DecisionRouterMode::JevCompatible;
        cfg.ai.decision.primary = Some(DecisionEndpointConfig {
            provider_id: "oversized".into(),
            kind: DecisionRouterMode::JevCompatible,
            endpoint,
            model: "test".into(),
            secret_key_name: None,
        });
    }
    let disclosure =
        call(&app, "import/monarch", None, StatusCode::OK).await["decision_review"].clone();
    let questions: Vec<_> = (0..8)
        .map(|i| json!({"kind":"pair","monarch":format!("Merchant {i}"),"hearth":"Store","days_apart":1}))
        .collect();
    let res = call(
        &app,
        "import/monarch/decisions",
        Some(json!({"consent": disclosure["revision"], "questions": questions})),
        StatusCode::OK,
    )
    .await;
    assert!(res.as_array().unwrap().iter().all(Value::is_null));
    assert!(count(&state, "SELECT count(*) FROM network_log WHERE error LIKE '%too large%' OR error LIKE '%exceeded limit%'") >= 1);
    server.abort();
}

#[tokio::test]
async fn m6_csv_export_neutralizes_formulas_while_keeping_negative_amounts_numeric() {
    let (state, app) = fixture();
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute_batch(
            "DELETE FROM transactions;
             INSERT INTO transactions (id, account_id, fingerprint, posted_date, amount_cents, raw_name, merchant_name, notes, created_at, updated_at)
             VALUES
               ('f1', 'acct-checking', 'fp1', '2025-03-01', -4250, '=CMD()', '=CMD()', '  =2+2', '2025-03-01', '2025-03-01'),
               ('f2', 'acct-checking', 'fp2', '2025-03-02', -1000, '+1+1', '@SUM(A1)', 'normal', '2025-03-02', '2025-03-02');",
        )
        .unwrap();
    let req = Request::builder()
        .method("GET")
        .uri("/api/v1/export/csv")
        .body(Body::empty())
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let bytes = to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
    let body = String::from_utf8(bytes.to_vec()).unwrap();
    assert!(body.contains("'=CMD()"), "{body}");
    assert!(body.contains("'  =2+2"), "{body}");
    assert!(body.contains("'+1+1"), "{body}");
    assert!(body.contains("'@SUM(A1)"), "{body}");
    assert!(body.contains(",-42.50,"), "{body}");
    assert!(body.contains(",-10.00,"), "{body}");
    // Stored DB text remains untouched.
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM transactions WHERE merchant_name='=CMD()'"
        ),
        1
    );
}

#[tokio::test]
async fn m7_commit_hydrates_saved_source_and_open_supports_gzip_and_op_log_blocker_message() {
    let (state, app) = fixture();
    let input = mixed();
    let stamp = call(
        &app,
        HISTORY,
        Some(json!({"input":input,"progress":{"step":"review"}})),
        StatusCode::OK,
    )
    .await;
    let mut by_token = input.clone();
    by_token["files"] = json!([]);
    by_token["saved_source"] = stamp["source_token"].clone();
    let p = preview(&app, &by_token).await;
    call(
        &app,
        "import/monarch/commit",
        Some(json!({"input":by_token,"revision":p["revision"],"draft":stamp})),
        StatusCode::OK,
    )
    .await;
    assert_eq!(count(&state, "SELECT count(*) FROM transactions"), 2);

    // Confirm op_log-only dependency reports a clear message mentioning undo history.
    let batch = list(&app).await[0].clone();
    let cat_id: String = state
        .lock_db()
        .unwrap()
        .conn()
        .query_row(
            "SELECT id FROM categories WHERE name='Printing'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute(
            "INSERT INTO op_log (id, user_id, entity_type, entity_id, op_kind, before_json, after_json, created_at)
             VALUES ('op-1', 'user-alex', 'category', ?1, 'update', NULL, ?2, '2025-03-01')",
            rusqlite::params![cat_id, format!("{{\"id\":\"{cat_id}\"}}")],
        )
        .unwrap();
    let blocked = purge(&app, &batch, None, StatusCode::OK).await;
    let msg = blocked["blockers"][0].as_str().unwrap_or_default();
    assert!(msg.to_lowercase().contains("undo history"), "{blocked}");

    // Verify open supports Accept: application/gzip without errors.
    let open_req = Request::builder()
        .method("GET")
        .uri(format!("/api/v1/{HISTORY}/{}", batch["id"].as_str().unwrap()))
        .header("accept", "application/gzip")
        .body(Body::empty())
        .unwrap();
    let open_resp = app.clone().oneshot(open_req).await.unwrap();
    assert_eq!(open_resp.status(), StatusCode::OK);
}

#[tokio::test]
async fn scale_benchmark_10k_rows_and_500_pending() {
    let (state, app) = fixture();
    // Seed 500 pending transactions spread across a year on acct-checking.
    {
        let mut db = state.lock_db().unwrap();
        let tx = db.conn_mut().transaction().unwrap();
        let mut stmt = tx.prepare(
            "INSERT INTO transactions (id, account_id, fingerprint, posted_date, amount_cents, raw_name, merchant_name, is_pending, created_at, updated_at)
             VALUES (?1, 'acct-checking', ?1, ?2, ?3, ?4, ?4, 1, '2025-01-01', '2025-01-01')",
        ).unwrap();
        for i in 0..500usize {
            let day = chrono::NaiveDate::from_ymd_opt(2024, 1, 1)
                .unwrap()
                .checked_add_signed(chrono::Duration::days((i % 365) as i64))
                .unwrap()
                .to_string();
            let amt = -(1000 + (i as i64 * 17) % 5000);
            stmt.execute(rusqlite::params![
                format!("pend-{i}"),
                day,
                amt,
                format!("Pending Store {}", i % 40)
            ])
            .unwrap();
        }
        drop(stmt);
        tx.commit().unwrap();
    }

    let mut csv_data = String::from("Date,Account,Merchant,Category,Amount,ID\n");
    for i in 0..10_000usize {
        let day = chrono::NaiveDate::from_ymd_opt(2024, 1, 1)
            .unwrap()
            .checked_add_signed(chrono::Duration::days((i % 365) as i64))
            .unwrap()
            .to_string();
        let amt = -(1000 + (i as i64 * 13) % 5000) as f64 / 100.0;
        csv_data.push_str(&format!(
            "{day},Spending,Merchant {},Groceries,{amt:.2},tx-{i}\n",
            i % 200
        ));
    }
    let input = json!({
        "files":[csv(&csv_data)],
        "mappings":{"Spending":{"target":"acct-checking"}}
    });

    // Cold preview (parse + match 10k x 500 pending)
    let t0 = std::time::Instant::now();
    let p = preview(&app, &input).await;
    let cold_ms = t0.elapsed().as_millis();
    assert_eq!(p["summary"]["new_rows"].as_u64().unwrap() + p["summary"]["matched_rows"].as_u64().unwrap() + p["summary"]["needs_review"].as_u64().unwrap(), 10_000);

    // Save draft and measure cached token preview
    let stamp = call(
        &app,
        HISTORY,
        Some(json!({"input":input,"progress":{"step":"transactions"}})),
        StatusCode::OK,
    )
    .await;
    let mut by_token = input.clone();
    by_token["files"] = json!([]);
    by_token["saved_source"] = stamp["source_token"].clone();
    // Warm cache once
    let _ = preview(&app, &by_token).await;
    let t1 = std::time::Instant::now();
    let p2 = preview(&app, &by_token).await;
    let cached_ms = t1.elapsed().as_millis();
    assert_eq!(p2["revision"], p["revision"]);
    println!("BENCHMARK: 10k rows + 500 pending -> cold_preview={cold_ms}ms, cached_token_preview={cached_ms}ms");
    assert!(cold_ms < 5_000, "cold preview too slow: {cold_ms}ms");
}

#[tokio::test]
async fn m1_two_session_identical_idless_merge_surfaces_saved_separate_conflict() {
    let (state, app) = fixture();
    let two_rows = json!({
        "files":[csv("Date,Account,Merchant,Amount\n2025-03-10,Spending,Corner Cafe,-7.50\n2025-03-10,Spending,Corner Cafe,-7.50")],
        "mappings":{"Spending":{"target":"acct-checking"}}
    });
    let initial = preview(&app, &two_rows).await;
    assert_eq!(initial["rows"][1]["reason"], "identical");
    let first_match = &initial["rows"][1]["matched"];

    // Session B saves Separate for the second identical ID-less row.
    let mut session_b = two_rows.clone();
    session_b["resolutions"] = json!({
        "1": {"action": "separate", "match_id": first_match["id"]}
    });
    let p_b = preview(&app, &session_b).await;
    assert_eq!(p_b["summary"]["needs_review"], 0, "{p_b}");

    // Session A merges both identical rows into a single transaction.
    let mut session_a = two_rows.clone();
    session_a["resolutions"] = json!({
        "1": {"action": "match", "match_id": first_match["id"]}
    });
    let p_a = preview(&app, &session_a).await;
    assert_eq!(p_a["summary"]["needs_review"], 0, "{p_a}");
    commit(&app, &session_a, &p_a, StatusCode::OK).await;
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM monarch_transaction_links WHERE account_id='acct-checking'"
        ),
        2
    );

    // Reopening Session B must surface saved_changed instead of silently returning repeated.
    let reopened = preview(&app, &session_b).await;
    assert_eq!(reopened["rows"][1]["status"], "review", "{reopened}");
    assert_eq!(reopened["rows"][1]["reason"], "saved_changed", "{reopened}");
    assert!(reopened["summary"]["needs_review"].as_u64().unwrap() >= 1);
    commit(&app, &session_b, &reopened, StatusCode::BAD_REQUEST).await;

    // Acknowledging (clearing the superseded resolution) succeeds cleanly.
    let mut ack = session_b.clone();
    ack["resolutions"] = json!({});
    let p_ack = preview(&app, &ack).await;
    assert_eq!(p_ack["summary"]["needs_review"], 0, "{p_ack}");
    commit(&app, &ack, &p_ack, StatusCode::OK).await;
}

#[tokio::test]
async fn m3_hearth_side_merchant_from_statement_persists_across_imports_and_purges_cleanly() {
    let (state, app) = fixture();
    // Import 1: sparse Original-Statement-only transaction.
    let import1 = json!({
        "files":[csv("Date,Account,Original Statement,Amount,Merchant\n2025-02-10,Spending,RAW POS COFFEE #12,-4.50,")],
        "mappings":{"Spending":{"target":"acct-checking"}}
    });
    let p1 = preview(&app, &import1).await;
    assert_eq!(p1["rows"][0]["merchant_from_statement"], true);
    commit(&app, &import1, &p1, StatusCode::OK).await;
    assert_eq!(count(&state, "SELECT count(*) FROM monarch_statement_merchants"), 1);

    // Import 2: a second file with a real Merchant matching Import 1 on a close date.
    let import2 = json!({
        "files":[csv("Date,Account,Merchant,Amount,ID\n2025-02-11,Spending,Raw Pos Coffee,-4.50,real-2")],
        "mappings":{"Spending":{"target":"acct-checking"}}
    });
    let p2 = preview(&app, &import2).await;
    assert_eq!(p2["rows"][0]["status"], "review", "{p2}");
    assert_eq!(p2["rows"][0]["reason"], "possible", "{p2}");
    assert_eq!(
        p2["rows"][0]["matched"]["merchant_from_statement"], true,
        "{p2}"
    );

    // Purging Import 1 cleanly removes the provenance row without FK violations.
    let batch = list(&app).await[0].clone();
    let pp = purge(&app, &batch, None, StatusCode::OK).await;
    assert_eq!(pp["blockers"], json!([]), "{pp}");
    purge(&app, &batch, Some(&pp["revision"]), StatusCode::OK).await;
    assert_eq!(count(&state, "SELECT count(*) FROM monarch_statement_merchants"), 0);
    assert_eq!(
        count(&state, "SELECT count(*) FROM pragma_foreign_key_check"),
        0
    );
}

#[tokio::test]
async fn m7_m8_dense_same_day_bucket_and_pending_scan_stay_bounded() {
    let (state, app) = fixture();
    {
        let mut db = state.lock_db().unwrap();
        let tx = db.conn_mut().transaction().unwrap();
        let mut stmt = tx
            .prepare(
                "INSERT INTO transactions (id, account_id, fingerprint, posted_date, amount_cents, raw_name, merchant_name, is_pending, created_at, updated_at)
                 VALUES (?1, 'acct-checking', ?1, '2025-04-01', ?2, ?3, ?3, ?4, '2025-04-01', '2025-04-01')",
            )
            .unwrap();
        for i in 0..500usize {
            stmt.execute(rusqlite::params![
                format!("same-{i}"),
                -1500_i64,
                format!("Merchant {i}"),
                0_i64
            ])
            .unwrap();
        }
        // 200 pending rows ALL on the same date, mostly non-matching amounts.
        for i in 0..200usize {
            stmt.execute(rusqlite::params![
                format!("dpend-{i}"),
                -(2000 + i as i64 * 10),
                format!("Pending {i}"),
                1_i64
            ])
            .unwrap();
        }
        drop(stmt);
        tx.commit().unwrap();
    }

    let mut csv_data = String::from("Date,Account,Merchant,Amount,ID\n");
    for i in 0..100usize {
        csv_data.push_str(&format!(
            "2025-04-01,Spending,Incoming {i},-15.00,inc-{i}\n"
        ));
    }
    let mut input = json!({
        "files":[csv(&csv_data)],
        "mappings":{"Spending":{"target":"acct-checking"}}
    });

    let t0 = std::time::Instant::now();
    let p = preview(&app, &input).await;
    let cold_ms = t0.elapsed().as_millis();
    assert_eq!(p["rows"][0]["reason"], "ambiguous", "{p}");

    // Repeated single-row edits must remain fast.
    let t1 = std::time::Instant::now();
    for i in 0..5usize {
        input["resolutions"] = json!({
            i.to_string(): {"action": "separate", "match_id": "ambiguous"}
        });
        let _ = preview(&app, &input).await;
    }
    let edits_ms = t1.elapsed().as_millis();
    println!("DENSE BENCHMARK: 500 same-day + 200 same-day pending -> cold={cold_ms}ms, 5_edits={edits_ms}ms");
    assert!(cold_ms < 2_000, "dense cold preview too slow: {cold_ms}ms");
    assert!(edits_ms < 2_000, "dense edits too slow: {edits_ms}ms");
}

#[tokio::test]
async fn m6_posted_date_validated_on_create_and_neutralized_on_csv_export() {
    let (state, app) = fixture();
    // POST /api/v1/transactions must reject invalid/noncanonical/formula-prefixed posted_date.
    for bad_date in ["=1+1", "2025- 1-02"] {
        let bad_req = Request::builder()
            .method("POST")
            .uri("/api/v1/transactions")
            .header("content-type", "application/json")
            .body(Body::from(
                json!({
                    "account_id": "acct-checking",
                    "posted_date": bad_date,
                    "amount_cents": -100,
                    "merchant_name": "Evil"
                })
                .to_string(),
            ))
            .unwrap();
        let bad_resp = app.clone().oneshot(bad_req).await.unwrap();
        assert_eq!(
            bad_resp.status(),
            StatusCode::BAD_REQUEST,
            "expected 400 for posted_date={bad_date:?}"
        );
    }
    let ok_req = Request::builder()
        .method("POST")
        .uri("/api/v1/transactions")
        .header("content-type", "application/json")
        .body(Body::from(
            json!({
                "account_id": "acct-checking",
                "posted_date": "2025-01-02",
                "amount_cents": -100,
                "merchant_name": "Valid Date Store"
            })
            .to_string(),
        ))
        .unwrap();
    let ok_resp = app.clone().oneshot(ok_req).await.unwrap();
    assert_eq!(ok_resp.status(), StatusCode::OK);

    // Direct SQLite insert with formula-prefixed posted_date must be neutralized on export.
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute_batch(
            "DELETE FROM transactions;
             INSERT INTO transactions (id, account_id, fingerprint, posted_date, amount_cents, raw_name, merchant_name, notes, created_at, updated_at)
             VALUES ('pd1', 'acct-checking', 'fppd1', '=1+1', -4250, 'Store', 'Store', 'ok', '2025-03-01', '2025-03-01');",
        )
        .unwrap();
    let req = Request::builder()
        .method("GET")
        .uri("/api/v1/export/csv")
        .body(Body::empty())
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let body = String::from_utf8(to_bytes(resp.into_body(), 1024 * 1024).await.unwrap().to_vec())
        .unwrap();
    assert!(body.contains("'=1+1,"), "{body}");
    assert!(body.contains(",-42.50,"), "{body}");
}

#[tokio::test]
async fn preview_reports_uncapped_invalid_rows_while_capping_warnings() {
    let (_state, app) = fixture();
    let mut content = String::from("Date,Account,Merchant,Amount\n");
    for i in 0..1_000usize {
        content.push_str(&format!("bad-date-{i},Spending,Store,-10.00\n"));
    }
    content.push_str("2025-03-01,Spending,Valid Coffee,-5.00\n");
    let input = json!({
        "files":[csv(&content)],
        "mappings":{"Spending":{"target":"acct-checking"}}
    });
    let p = preview(&app, &input).await;
    assert_eq!(p["summary"]["invalid_rows"], 1_000, "{p}");
    assert_eq!(p["summary"]["new_rows"], 1, "{p}");
    assert!(
        p["warnings"].as_array().unwrap().len() <= 101,
        "warnings not bounded: {}",
        p["warnings"].as_array().unwrap().len()
    );
}

#[tokio::test]
async fn legacy_digest_without_manual_balance_snapshots_allows_clean_purge_and_blocks_conflict() {
    let setup = |backfill: bool| async move {
        let (state, app) = fixture();
        state
            .lock_db()
            .unwrap()
            .conn()
            .execute_batch(
                "INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, is_manual, created_at, updated_at)
                 VALUES ('manual-leg', 'user-alex', 'shared', 'Legacy Cash', 'Manual', 'cash', 'USD', 5000, 1, '2025-01-01', '2025-01-01');
                 INSERT INTO account_balances VALUES ('leg-init', 'manual-leg', '2025-01-01', 5000, 'manual');",
            )
            .unwrap();
        let import_a = json!({
            "files":[csv("Date,Account,Balance\n2025-01-31,Legacy Cash,100.00")],
            "mappings":{"Legacy Cash":{"target":"manual-leg"}}
        });
        let p_a = preview(&app, &import_a).await;
        commit(&app, &import_a, &p_a, StatusCode::OK).await;
        let batch_a = list(&app).await[0].clone();

        // Strip manual_balance_snapshots from stored digest to simulate a legacy journal.
        let id = batch_a["id"].as_str().unwrap();
        let stored: String = state
            .lock_db()
            .unwrap()
            .conn()
            .query_row("SELECT digest FROM monarch_imports WHERE id=?1", [id], |r| r.get(0))
            .unwrap();
        let mut parsed: serde_json::Map<String, Value> = serde_json::from_str(&stored).unwrap();
        assert!(parsed.remove("manual_balance_snapshots").is_some());
        state
            .lock_db()
            .unwrap()
            .conn()
            .execute(
                "UPDATE monarch_imports SET digest=?1 WHERE id=?2",
                rusqlite::params![serde_json::to_string(&parsed).unwrap(), id],
            )
            .unwrap();

        if backfill {
            state
                .lock_db()
                .unwrap()
                .conn()
                .execute(
                    "INSERT INTO account_balances VALUES ('leg-mid', 'manual-leg', '2025-01-15', 7000, 'manual')",
                    [],
                )
                .unwrap();
        }
        (state, app, batch_a)
    };

    // (a) Clean legacy journal -> purge SUCCEEDS.
    let (state_ok, app_ok, batch_ok) = setup(false).await;
    let clean = purge(&app_ok, &batch_ok, None, StatusCode::OK).await;
    assert_eq!(clean["blockers"], json!([]), "{clean}");
    purge(&app_ok, &batch_ok, Some(&clean["revision"]), StatusCode::OK).await;
    assert_eq!(
        count(
            &state_ok,
            "SELECT current_balance_cents FROM accounts WHERE id='manual-leg'"
        ),
        5000
    );

    // (b) Legacy journal with backfilled manual snapshot -> purge BLOCKED.
    let (_state_blk, app_blk, batch_blk) = setup(true).await;
    let blocked = purge(&app_blk, &batch_blk, None, StatusCode::OK).await;
    assert_ne!(blocked["blockers"], json!([]), "{blocked}");
    let msg = blocked["blockers"][0].as_str().unwrap_or_default();
    assert!(msg.to_lowercase().contains("balance snapshot"), "{blocked}");
}

#[tokio::test]
async fn draft_quota_counts_utf8_bytes_not_characters() {
    let (state, app) = fixture();
    // Seed a draft whose choices_json has ~16.8M chars of 4-byte emoji (~67.2 MiB UTF-8 > 64 MiB),
    // which would pass if SQLite length() counted characters instead of bytes.
    let emojis = "\u{1F980}".repeat(16_800_000);
    assert!(emojis.chars().count() < 64 * 1024 * 1024);
    assert!(emojis.len() > 64 * 1024 * 1024);
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute(
            "INSERT INTO monarch_imports (id, user_id, version, updated_at, name, file_count, choices_json, progress_json)
             VALUES ('big-utf8', 'user-alex', 1, '2025-03-01T00:00:00Z', 'utf8', 1, ?1, '{}')",
            [&emojis],
        )
        .unwrap();
    let input = json!({
        "files":[csv("Date,Account,Balance\n2025-03-01,Spending,100")]
    });
    let err = call(
        &app,
        HISTORY,
        Some(json!({"input": input, "progress": {"step": "accounts"}})),
        StatusCode::BAD_REQUEST,
    )
    .await;
    let msg = err.to_string();
    assert!(msg.contains("64 MB"), "{err}");
}

#[tokio::test]
async fn compare_mode_respects_eight_request_concurrency_budget() {
    use axum::routing::post;
    use hearth_core::config::{DecisionEndpointConfig, DecisionRouterMode};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    let (state, app) = fixture();
    let in_flight = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));
    let in_flight_srv = Arc::clone(&in_flight);
    let peak_srv = Arc::clone(&peak);
    let service = Router::new().route(
        "/decide",
        post(move || {
            let in_flight_srv = Arc::clone(&in_flight_srv);
            let peak_srv = Arc::clone(&peak_srv);
            async move {
                let now = in_flight_srv.fetch_add(1, Ordering::SeqCst) + 1;
                peak_srv.fetch_max(now, Ordering::SeqCst);
                tokio::time::sleep(std::time::Duration::from_millis(60)).await;
                in_flight_srv.fetch_sub(1, Ordering::SeqCst);
                axum::Json(json!({"label": "same", "confidence": 0.95}))
            }
        }),
    );
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/decide", socket.local_addr().unwrap());
    let server = tokio::spawn(async move {
        axum::serve(socket, service).await.unwrap();
    });
    {
        let mut cfg = state.config.write().unwrap();
        cfg.privacy.local_only_mode = true;
        cfg.ai.decision.mode = DecisionRouterMode::Compare;
        cfg.ai.decision.primary = Some(DecisionEndpointConfig {
            provider_id: "cmp-primary".into(),
            kind: DecisionRouterMode::JevCompatible,
            endpoint: endpoint.clone(),
            model: "p".into(),
            secret_key_name: None,
        });
        cfg.ai.decision.shadow = Some(DecisionEndpointConfig {
            provider_id: "cmp-shadow".into(),
            kind: DecisionRouterMode::JevCompatible,
            endpoint,
            model: "s".into(),
            secret_key_name: None,
        });
    }
    let disclosure =
        call(&app, "import/monarch", None, StatusCode::OK).await["decision_review"].clone();
    assert_eq!(disclosure["mode"], "compare");
    let questions: Vec<_> = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot", "Golf", "Hotel"]
        .iter()
        .map(|name| json!({"kind": "pair", "monarch": name, "hearth": "Store", "days_apart": 1}))
        .collect();
    let res = call(
        &app,
        "import/monarch/decisions",
        Some(json!({"consent": disclosure["revision"], "questions": questions})),
        StatusCode::OK,
    )
    .await;
    assert_eq!(res.as_array().unwrap().len(), 8);
    let observed_peak = peak.load(Ordering::SeqCst);
    assert!(
        observed_peak <= 8,
        "compare mode exceeded 8 concurrent HTTP calls: peak={observed_peak}"
    );
    assert!(
        observed_peak >= 2,
        "expected concurrent compare requests, got peak={observed_peak}"
    );
    server.abort();
}

async fn assert_provenance_upgrade_from(through_version: i64) {
    use hearth_core::config::HearthConfig;
    use hearth_core::db::{Database, MasterKey};
    use rusqlite::Connection;

    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join(format!("legacy_v{through_version}.db"));
    let key = MasterKey::from_bytes([0x33; 32]);

    {
        let conn = Connection::open(&db_path).unwrap();
        let key_pragma = format!("PRAGMA key = \"x'{}'\";", hex::encode(key.as_bytes()));
        conn.execute_batch(&key_pragma).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS schema_migrations (
                version INTEGER PRIMARY KEY,
                applied_at TEXT NOT NULL
            );",
        )
        .unwrap();
        let migrations: &[(i64, &str)] = &[
            (1, include_str!("../../../core/migrations/0001_initial.sql")),
            (2, include_str!("../../../core/migrations/0002_ai_scores.sql")),
            (3, include_str!("../../../core/migrations/0003_tx_enrichment.sql")),
            (4, include_str!("../../../core/migrations/0004_monarch.sql")),
            (5, include_str!("../../../core/migrations/0005_asset_links.sql")),
            (6, include_str!("../../../core/migrations/0006_monarch_imports.sql")),
        ];
        for &(ver, sql) in migrations {
            if ver <= through_version {
                conn.execute_batch(sql).unwrap();
                conn.execute(
                    "INSERT INTO schema_migrations (version, applied_at) VALUES (?1, '2025-02-01T00:00:00Z')",
                    [ver],
                )
                .unwrap();
            }
        }
        let table_exists: i64 = conn
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='monarch_statement_merchants'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(table_exists, 0, "v{through_version} must not yet have monarch_statement_merchants");

        conn.execute_batch(
            "INSERT INTO users (id, email, display_name, role, password_hash, created_at, updated_at)
             VALUES ('user-alex', 'alex@hearth.local', 'Alex', 'admin', 'hash', '2025-02-01T00:00:00Z', '2025-02-01T00:00:00Z');
             INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, external_id, created_at, updated_at)
             VALUES ('acct-checking', 'user-alex', 'shared', 'Checking', 'Chase', 'checking', 'USD', 100000, 'sfin-acct-checking', '2025-02-01T00:00:00Z', '2025-02-01T00:00:00Z');
             INSERT INTO transactions (id, account_id, fingerprint, posted_date, amount_cents, raw_name, merchant_name, created_at, updated_at)
             VALUES
               ('tx-stmt', 'acct-checking', 'fp-stmt', '2025-02-10', -450, 'RAW POS COFFEE #12', 'RAW POS COFFEE #12', '2025-02-10T00:00:00Z', '2025-02-10T00:00:00Z'),
               ('tx-clean', 'acct-checking', 'fp-clean', '2025-02-15', -700, 'SQ *BAKERY', 'Bakery', '2025-02-15T00:00:00Z', '2025-02-15T00:00:00Z'),
               ('tx-unlinked', 'acct-checking', 'fp-unlinked', '2025-02-20', -900, 'UNLINKED STORE', 'UNLINKED STORE', '2025-02-20T00:00:00Z', '2025-02-20T00:00:00Z');
             INSERT INTO monarch_transaction_links (account_id, source_key, transaction_id)
             VALUES
               ('acct-checking', 'row:2025-02-10:-450:legacy-stmt:1', 'tx-stmt'),
               ('acct-checking', 'row:2025-02-15:-700:legacy-clean:1', 'tx-clean');"
        )
        .unwrap();
    }

    let db = Database::open_file(&db_path, &key).unwrap();
    let version: i64 = db
        .conn()
        .query_row("SELECT MAX(version) FROM schema_migrations", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, 8);

    let backfilled: Vec<String> = db
        .conn()
        .prepare("SELECT transaction_id FROM monarch_statement_merchants ORDER BY transaction_id")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(backfilled, vec!["tx-stmt".to_string()]);

    let mut cfg = HearthConfig::default();
    cfg.server.demo_mode = true;
    let state = AppState::new(db, &key, cfg, std::path::PathBuf::from("./dist")).unwrap();
    let app = build_router(state);

    let input = json!({
        "files":[csv("Date,Account,Merchant,Amount,ID\n2025-02-11,Spending,Raw Pos Coffee,-4.50,new-stmt\n2025-02-16,Spending,Bakery,-7.00,new-clean")],
        "mappings":{"Spending":{"target":"acct-checking"}}
    });
    let plan = preview(&app, &input).await;
    assert_eq!(plan["rows"][0]["matched"]["id"], "tx-stmt", "{plan}");
    assert_eq!(
        plan["rows"][0]["matched"]["merchant_from_statement"], true,
        "{plan}"
    );
    assert_eq!(plan["rows"][1]["matched"]["id"], "tx-clean", "{plan}");
    assert!(
        !plan["rows"][1]["matched"]["merchant_from_statement"]
            .as_bool()
            .unwrap_or(false),
        "{plan}"
    );
}

#[tokio::test]
async fn v5_upgrade_creates_provenance_and_backfills_statement_merchants() {
    assert_provenance_upgrade_from(5).await;
}

#[tokio::test]
async fn v6_upgrade_creates_provenance_and_backfills_statement_merchants() {
    assert_provenance_upgrade_from(6).await;
}

#[tokio::test]
async fn v6_upgraded_unchanged_import_reverses_cleanly_after_migration_0007() {
    use hearth_core::config::HearthConfig;
    use hearth_core::db::{Database, MasterKey};
    use rusqlite::Connection;

    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("vault_v6_purge.db");
    let key = MasterKey::from_bytes([0x44; 32]);

    {
        let conn = Connection::open(&db_path).unwrap();
        let key_pragma = format!("PRAGMA key = \"x'{}'\";", hex::encode(key.as_bytes()));
        conn.execute_batch(&key_pragma).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS schema_migrations (
                version INTEGER PRIMARY KEY,
                applied_at TEXT NOT NULL
            );",
        )
        .unwrap();
        let migrations: &[(i64, &str)] = &[
            (1, include_str!("../../../core/migrations/0001_initial.sql")),
            (2, include_str!("../../../core/migrations/0002_ai_scores.sql")),
            (3, include_str!("../../../core/migrations/0003_tx_enrichment.sql")),
            (4, include_str!("../../../core/migrations/0004_monarch.sql")),
            (5, include_str!("../../../core/migrations/0005_asset_links.sql")),
            (6, include_str!("../../../core/migrations/0006_monarch_imports.sql")),
        ];
        for &(ver, sql) in migrations {
            conn.execute_batch(sql).unwrap();
            conn.execute(
                "INSERT INTO schema_migrations (version, applied_at) VALUES (?1, '2025-02-01T00:00:00Z')",
                [ver],
            )
            .unwrap();
        }
        conn.execute_batch(
            "INSERT INTO users (id, email, display_name, role, password_hash, created_at, updated_at)
             VALUES ('user-alex', 'alex@hearth.local', 'Alex', 'admin', 'hash', '2025-02-01T00:00:00Z', '2025-02-01T00:00:00Z');
             INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, external_id, created_at, updated_at)
             VALUES ('acct-checking', 'user-alex', 'shared', 'Checking', 'Chase', 'checking', 'USD', 100000, 'sfin-acct-checking', '2025-02-01T00:00:00Z', '2025-02-01T00:00:00Z');",
        )
        .unwrap();
    }

    let db = Database::open_file(&db_path, &key).unwrap();
    let mut cfg = HearthConfig::default();
    cfg.server.demo_mode = true;
    let state = AppState::new(db, &key, cfg, std::path::PathBuf::from("./dist")).unwrap();
    let app = build_router(state.clone());

    let input = json!({
        "files":[csv("Date,Account,Original Statement,Amount,ID\n2025-02-10,Spending,RAW POS COFFEE #12,-4.50,v6-stmt-1")],
        "mappings":{"Spending":{"target":"acct-checking"}}
    });
    let plan = preview(&app, &input).await;
    commit(&app, &input, &plan, StatusCode::OK).await;
    let items = list(&app).await;
    let batch = &items[0];
    let id = batch["id"].as_str().unwrap().to_string();

    // Simulate a v6 journal upgraded by migration 0007: remove the
    // monarch_statement_merchants entry from monarch_import_changes and the
    // stored digest while leaving the backfilled row in monarch_statement_merchants.
    {
        let db = state.lock_db().unwrap();
        db.conn()
            .execute(
                "DELETE FROM monarch_import_changes WHERE import_id = ?1 AND entity = 'monarch_statement_merchants'",
                [&id],
            )
            .unwrap();
        let digest_raw: String = db
            .conn()
            .query_row(
                "SELECT digest FROM monarch_imports WHERE id = ?1",
                [&id],
                |r| r.get(0),
            )
            .unwrap();
        let mut digest: Value = serde_json::from_str(&digest_raw).unwrap();
        digest
            .as_object_mut()
            .unwrap()
            .remove("monarch_statement_merchants");
        db.conn()
            .execute(
                "UPDATE monarch_imports SET digest = ?1 WHERE id = ?2",
                rusqlite::params![serde_json::to_string(&digest).unwrap(), &id],
            )
            .unwrap();
        let prov_count: i64 = db
            .conn()
            .query_row("SELECT count(*) FROM monarch_statement_merchants", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(prov_count, 1, "backfilled provenance row must exist");
    }

    // Preview and execute purge: must NOT be blocked by the backfilled provenance row!
    let preview_purge = purge(&app, batch, None, StatusCode::OK).await;
    assert_eq!(
        preview_purge["blockers"].as_array().unwrap().len(),
        0,
        "v6 upgraded batch must have zero blockers: {preview_purge}"
    );
    let _purged = purge(&app, batch, Some(&preview_purge["revision"]), StatusCode::OK).await;

    let db = state.lock_db().unwrap();
    let tx_left: i64 = db
        .conn()
        .query_row("SELECT count(*) FROM transactions", [], |r| r.get(0))
        .unwrap();
    let prov_left: i64 = db
        .conn()
        .query_row("SELECT count(*) FROM monarch_statement_merchants", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(tx_left, 0);
    assert_eq!(prov_left, 0);
}

#[tokio::test]
async fn pending_density_does_not_hide_valid_tipped_match() {
    let (state, app) = fixture();
    {
        let mut db = state.lock_db().unwrap();
        let tx = db.conn_mut().transaction().unwrap();
        let mut stmt = tx
            .prepare(
                "INSERT INTO transactions (id, account_id, fingerprint, posted_date, amount_cents, raw_name, merchant_name, is_pending, created_at, updated_at)
                 VALUES (?1, 'acct-checking', ?1, ?2, ?3, ?4, ?4, 1, ?2, ?2)",
            )
            .unwrap();
        // 64 unrelated -$9.59 authorizations on the posting date (1 cent below
        // the exact 25% tip boundary -$9.60 for a -$12.00 posting) and 64
        // unrelated -$1.00 authorizations must consume zero scan budget.
        for i in 0..64usize {
            stmt.execute(rusqlite::params![
                format!("unrelated-boundary-{i}"),
                "2025-04-02",
                -959_i64,
                format!("Boundary Store {i}"),
            ])
            .unwrap();
        }
        for i in 0..64usize {
            stmt.execute(rusqlite::params![
                format!("unrelated-dollar-{i}"),
                "2025-04-02",
                -100_i64,
                format!("Dollar Store {i}"),
            ])
            .unwrap();
        }
        // Plus 64 larger unrelated authorizations.
        for i in 0..64usize {
            stmt.execute(rusqlite::params![
                format!("unrelated-pend-{i}"),
                "2025-04-01",
                -(5000 + i as i64 * 100),
                format!("Unrelated Merchant {i}"),
            ])
            .unwrap();
        }
        stmt.execute(rusqlite::params![
            "auth-tip",
            "2025-04-01",
            -1000_i64,
            "Bistro Cafe",
        ])
        .unwrap();
        drop(stmt);
        tx.commit().unwrap();
    }

    let input = json!({
        "files":[csv("Date,Account,Merchant,Amount,ID\n2025-04-02,Spending,Bistro Cafe,-12.00,posted-tip")],
        "mappings":{"Spending":{"target":"acct-checking"}}
    });
    let plan = preview(&app, &input).await;
    let row = &plan["rows"][0];
    assert_eq!(row["status"], "review", "{row}");
    assert_eq!(row["reason"], "possible", "{row}");
    assert_eq!(row["matched"]["id"], "auth-tip", "{row}");
    assert!(!row["bulk_eligible"].as_bool().unwrap_or(false), "{row}");
}

#[tokio::test]
async fn dense_pending_only_bucket_surfaces_pickable_pending_options() {
    let (state, app) = fixture();
    {
        let mut db = state.lock_db().unwrap();
        let tx = db.conn_mut().transaction().unwrap();
        let mut stmt = tx
            .prepare(
                "INSERT INTO transactions (id, account_id, fingerprint, posted_date, amount_cents, raw_name, merchant_name, is_pending, created_at, updated_at)
                 VALUES (?1, 'acct-checking', ?1, '2025-04-01', -1000, ?2, ?2, 1, '2025-04-01', '2025-04-01')",
            )
            .unwrap();
        for i in 0..70usize {
            stmt.execute(rusqlite::params![
                format!("pend-tip-{i}"),
                format!("Bistro Cafe {i}"),
            ])
            .unwrap();
        }
        drop(stmt);
        tx.commit().unwrap();
    }

    let mut input = json!({
        "files":[csv("Date,Account,Merchant,Amount,ID\n2025-04-02,Spending,Bistro Cafe,-12.00,posted-dense-tip")],
        "mappings":{"Spending":{"target":"acct-checking"}}
    });
    let plan = preview(&app, &input).await;
    let row = &plan["rows"][0];
    assert_eq!(row["status"], "review", "{row}");
    assert_eq!(row["reason"], "ambiguous", "{row}");
    assert!(!row["bulk_eligible"].as_bool().unwrap_or(false), "{row}");
    let nearby = row["nearby"].as_array().expect("expected pickable pending nearby options");
    assert!(!nearby.is_empty(), "{row}");
    assert!(nearby.iter().all(|o| o["amount_cents"] == -1000), "{row}");

    let chosen_id = nearby[0]["id"].as_str().unwrap().to_string();
    let chosen_rev = nearby[0]["revision"].as_str().unwrap().to_string();
    input["resolutions"] = json!({
        "0": {"action": "pick", "match_id": chosen_id, "match_revision": chosen_rev}
    });
    let picked = preview(&app, &input).await;
    assert_eq!(picked["rows"][0]["status"], "pending", "{picked}");
    assert_eq!(picked["rows"][0]["reason"], "picked", "{picked}");
    assert_eq!(picked["rows"][0]["matched"]["id"], chosen_id, "{picked}");
}

#[tokio::test]
async fn dense_all_ineligible_nearby_scan_stays_bounded() {
    let (state, app) = fixture();
    {
        let mut db = state.lock_db().unwrap();
        let tx = db.conn_mut().transaction().unwrap();
        let mut stmt = tx
            .prepare(
                "INSERT INTO transactions (id, account_id, fingerprint, posted_date, amount_cents, raw_name, merchant_name, is_hidden, created_at, updated_at)
                 VALUES (?1, 'acct-checking', ?1, '2025-04-01', -1500, ?2, ?2, ?3, '2025-04-01', '2025-04-01')",
            )
            .unwrap();
        for i in 0..500usize {
            stmt.execute(rusqlite::params![
                format!("hidden-{i}"),
                format!("Hidden Merchant {i}"),
                1_i64,
            ])
            .unwrap();
        }
        for i in 0..200usize {
            stmt.execute(rusqlite::params![
                format!("used-{i}"),
                format!("UsedExactStore{i}"),
                0_i64,
            ])
            .unwrap();
        }
        drop(stmt);
        tx.commit().unwrap();
    }

    let mut csv_data = String::from("Date,Account,Merchant,Amount,ID\n");
    for i in 0..200usize {
        csv_data.push_str(&format!(
            "2025-04-01,Spending,UsedExactStore{i},-15.00,match-used-{i}\n"
        ));
    }
    for j in 0..500usize {
        csv_data.push_str(&format!(
            "2025-04-01,Spending,UnmatchedRow{j},-15.00,unmatched-{j}\n"
        ));
    }
    let input = json!({
        "files":[csv(&csv_data)],
        "mappings":{"Spending":{"target":"acct-checking"}}
    });

    let t0 = std::time::Instant::now();
    let plan = preview(&app, &input).await;
    let elapsed_ms = t0.elapsed().as_millis();
    assert_eq!(plan["rows"][0]["status"], "matched", "{elapsed_ms}ms");
    assert_eq!(plan["rows"][199]["status"], "matched", "{elapsed_ms}ms");
    assert_eq!(plan["rows"][200]["status"], "review", "{elapsed_ms}ms");
    assert_eq!(plan["rows"][200]["reason"], "ambiguous", "{elapsed_ms}ms");
    assert!(
        plan["rows"][200]["nearby"].is_null(),
        "expected no eligible nearby rows: {}",
        plan["rows"][200]
    );
    assert!(
        elapsed_ms < 5_000,
        "dense all-ineligible nearby preview too slow: {elapsed_ms}ms"
    );
}

#[tokio::test]
async fn decision_account_structural_clues_send_booleans_without_digits_or_pii() {
    use axum::{routing::post, Json};
    use hearth_core::config::{DecisionEndpointConfig, DecisionRouterMode};
    use std::sync::{Arc, Mutex};

    let (state, app) = fixture();
    let wire = Arc::new(Mutex::new(Vec::new()));
    let requests = wire.clone();
    let service = Router::new().route(
        "/decide",
        post(move |Json(body): Json<Value>| {
            let requests = requests.clone();
            async move {
                let label = if body["context"]["starts_with_year"] == true {
                    "vehicle"
                } else if body["context"]["starts_with_street_number"] == true
                    && body["context"]["has_balances"] == true
                    && body["context"]["has_transactions"] == false
                {
                    "real_estate"
                } else {
                    "unsure"
                };
                requests.lock().unwrap().push(body);
                Json(json!({"label":label,"confidence":0.95}))
            }
        }),
    );
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/decide", socket.local_addr().unwrap());
    let server = tokio::spawn(async move {
        axum::serve(socket, service).await.unwrap();
    });
    {
        let mut cfg = state.config.write().unwrap();
        cfg.privacy.local_only_mode = true;
        cfg.ai.decision.mode = DecisionRouterMode::JevCompatible;
        cfg.ai.decision.primary = Some(DecisionEndpointConfig {
            provider_id: "local".into(),
            kind: DecisionRouterMode::JevCompatible,
            endpoint,
            model: "fixture".into(),
            secret_key_name: None,
        });
    }
    let disclosure =
        call(&app, "import/monarch", None, StatusCode::OK).await["decision_review"].clone();
    let result = call(
        &app,
        "import/monarch/decisions",
        Some(json!({
            "consent": disclosure["revision"],
            "questions": [
                {
                    "kind": "account",
                    "name": "2024 Lexus GX Luxury",
                    "institution": "",
                    "declared_type": "",
                    "subtype": "",
                    "balance": "positive",
                    "has_transactions": false,
                    "has_balances": true,
                    "starts_with_year": true,
                    "starts_with_number": true
                },
                {
                    "kind": "account",
                    "name": "10206 Hunters Run Dr",
                    "institution": "Private #8811",
                    "declared_type": "",
                    "subtype": "",
                    "balance": "positive",
                    "has_transactions": false,
                    "has_balances": true,
                    "starts_with_year": false,
                    "starts_with_number": true
                }
            ]
        })),
        StatusCode::OK,
    )
    .await;
    server.abort();
    assert_eq!(result[0]["label"], "vehicle", "{result}");
    assert_eq!(result[1]["label"], "real_estate", "{result}");

    let bodies = wire.lock().unwrap();
    assert_eq!(bodies.len(), 2);
    for body in bodies.iter() {
        let ctx = &body["context"];
        assert!(ctx["has_transactions"].is_boolean(), "{ctx}");
        assert!(ctx["has_balances"].is_boolean(), "{ctx}");
        assert!(ctx["starts_with_year"].is_boolean(), "{ctx}");
        assert!(ctx["starts_with_street_number"].is_boolean(), "{ctx}");
        let prompt = body["prompt"].as_str().unwrap();
        assert!(!prompt.chars().any(char::is_numeric), "digit leaked: {prompt}");
        let serialized = ctx.to_string();
        for forbidden in ["2024", "10206", "8811"] {
            assert!(!serialized.contains(forbidden), "PII leaked: {serialized}");
        }
    }
    assert_eq!(bodies[0]["context"]["has_transactions"], false);
    assert_eq!(bodies[0]["context"]["has_balances"], true);
    assert_eq!(bodies[0]["context"]["starts_with_year"], true);
    assert_eq!(bodies[0]["context"]["starts_with_street_number"], true);
    assert_eq!(bodies[1]["context"]["starts_with_year"], false);
    assert_eq!(bodies[1]["context"]["starts_with_street_number"], true);
}

#[tokio::test]
async fn session_tag_applies_to_new_and_linked_rows_survives_skip_tags_and_reverses_on_purge() {
    let (_, app) = fixture();

    // Validation: reject >64 chars, control chars, commas, semicolons.
    let base_csv = csv("Date,Account,Merchant,Category,Amount,Tags,ID\n2025-03-01,Spending,Beans,Coffee,-2.25,CsvTag,one");
    for bad in [
        "a".repeat(65),
        "bad\ntag".to_string(),
        "bad,tag".to_string(),
        "bad;tag".to_string(),
    ] {
        call(
            &app,
            "import/monarch/preview",
            Some(json!({
                "files": [base_csv],
                "mappings": {"Spending": {"target": "acct-checking"}},
                "session_tag": bad
            })),
            StatusCode::BAD_REQUEST,
        )
        .await;
    }

    // Whitespace-only session_tag normalizes to None.
    let blank_input = json!({
        "files": [base_csv],
        "mappings": {"Spending": {"target": "acct-checking"}},
        "skip_tags": true,
        "session_tag": "   "
    });
    let blank_plan = preview(&app, &blank_input).await;
    assert_eq!(blank_plan["created_tags"], json!([]));
    let blank_receipt = commit(&app, &blank_input, &blank_plan, StatusCode::OK).await;
    assert!(blank_receipt.get("session_tag").is_none(), "{blank_receipt}");

    // Fresh fixture for full new + linked + private warning + search + replay + purge flow.
    let (state, app) = fixture();
    let input = json!({
        "files": [
            csv("Date,Account,Merchant,Category,Amount,Tags,ID\n\
                2025-03-01,Spending,Beans,Coffee,-2.25,CsvIgnored,link-1\n\
                2025-03-05,Private Card,Roaster,Coffee,-12.50,CsvIgnored,new-1\n\
                2025-03-06,Excluded Acct,Nope,Coffee,-5.00,CsvIgnored,excl-1")
        ],
        "mappings": {
            "Spending": {"target": "acct-checking"},
            "Private Card": {"target": "new", "visibility": "private"},
            "Excluded Acct": {"target": "skip"}
        },
        "skip_tags": true,
        "session_tag": "  monarch-2026-12  "
    });
    let plan = preview(&app, &input).await;
    assert_eq!(plan["created_tags"], json!(["monarch-2026-12"]), "{plan}");
    assert_eq!(plan["summary"]["tags_added"], 2, "{plan}");
    assert_eq!(plan["rows"][0]["tags"], json!(["CsvIgnored", "monarch-2026-12"]));
    assert_eq!(plan["rows"][1]["tags"], json!(["CsvIgnored", "monarch-2026-12"]));
    assert_eq!(plan["rows"][2]["tags"], json!(["CsvIgnored"]));
    assert!(
        plan["warnings"]
            .as_array()
            .unwrap()
            .iter()
            .any(|w| w.as_str().is_some_and(|s| s.contains("visible to your household"))),
        "expected private-account household visibility warning: {}",
        plan["warnings"]
    );

    let receipt = commit(&app, &input, &plan, StatusCode::OK).await;
    assert_eq!(receipt["session_tag"], "monarch-2026-12", "{receipt}");
    assert_eq!(
        count(&state, "SELECT count(*) FROM tags WHERE name='monarch-2026-12'"),
        1
    );
    assert_eq!(
        count(&state, "SELECT count(*) FROM tags WHERE name='CsvIgnored'"),
        0
    );
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM transaction_tags tt JOIN tags t ON t.id=tt.tag_id WHERE t.name='monarch-2026-12'"
        ),
        2
    );

    // Searchable via transactions?q=tag:monarch-2026-12
    let searched = call(
        &app,
        "transactions?q=tag:monarch-2026-12",
        None,
        StatusCode::OK,
    )
    .await;
    let items = searched["transactions"]
        .as_array()
        .or_else(|| searched["items"].as_array())
        .or_else(|| searched.as_array())
        .expect("transactions list");
    assert_eq!(items.len(), 2, "{searched}");

    // Replay with same session_tag adds 0 duplicate tags.
    let replay_same = preview(&app, &input).await;
    assert_eq!(replay_same["created_tags"], json!([]));
    assert_eq!(replay_same["summary"]["tags_added"], 0);
    commit(&app, &input, &replay_same, StatusCode::OK).await;
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM transaction_tags tt JOIN tags t ON t.id=tt.tag_id WHERE t.name='monarch-2026-12'"
        ),
        2
    );

    // Replay with no session_tag adds 0 duplicate tags.
    let mut input_no_tag = input.clone();
    input_no_tag.as_object_mut().unwrap().remove("session_tag");
    let replay_none = preview(&app, &input_no_tag).await;
    assert_eq!(replay_none["summary"]["tags_added"], 0);
    let replay_receipt = commit(&app, &input_no_tag, &replay_none, StatusCode::OK).await;
    assert!(replay_receipt.get("session_tag").is_none());

    // Purge removes both transaction_tags rows AND the newly created tag row cleanly.
    let batch = list(&app).await[0].clone();
    let p = purge(&app, &batch, None, StatusCode::OK).await;
    assert_eq!(p["blockers"], json!([]), "{p}");
    purge(&app, &batch, Some(&p["revision"]), StatusCode::OK).await;
    assert_eq!(
        count(&state, "SELECT count(*) FROM tags WHERE name='monarch-2026-12'"),
        0
    );
    assert_eq!(
        count(
            &state,
            "SELECT count(*) FROM transaction_tags tt JOIN tags t ON t.id=tt.tag_id WHERE t.name='monarch-2026-12'"
        ),
        0
    );
    assert_eq!(count(&state, "SELECT count(*) FROM transaction_tags"), 1);
    assert_eq!(count(&state, "SELECT count(*) FROM transactions"), 1);
    assert_eq!(
        count(&state, "SELECT count(*) FROM pragma_foreign_key_check"),
        0
    );
}

#[tokio::test]
async fn import_history_item_round_trips_accounts_progress() {
    let (_, app) = fixture();
    let input = mixed();

    // Draft without accounts_reviewed / accounts_total omits both fields.
    let without = call(
        &app,
        HISTORY,
        Some(json!({"input": input, "progress": {"step": "accounts"}})),
        StatusCode::OK,
    )
    .await;
    let items = list(&app).await;
    assert!(items[0].get("accounts_reviewed").is_none(), "{}", items[0]);
    assert!(items[0].get("accounts_total").is_none(), "{}", items[0]);

    // Update draft with accounts_reviewed and accounts_total and verify round-trip.
    call(
        &app,
        HISTORY,
        Some(json!({
            "draft": without,
            "input": {"mappings": input["mappings"]},
            "progress": {
                "step": "accounts",
                "remaining": 1,
                "accounts_reviewed": 2,
                "accounts_total": 5
            }
        })),
        StatusCode::OK,
    )
    .await;
    let updated = list(&app).await;
    assert_eq!(updated[0]["accounts_reviewed"], 2, "{}", updated[0]);
    assert_eq!(updated[0]["accounts_total"], 5, "{}", updated[0]);
    assert_eq!(updated[0]["remaining"], 1, "{}", updated[0]);
}

#[tokio::test]
async fn astra_m1_suggested_closed_on_uses_combined_history_and_abstains_when_invalid() {
    let (_state, app) = fixture();
    let today = chrono::Utc::now().date_naive();
    let today_s = today.to_string();
    let future_s = today.checked_add_signed(chrono::Duration::days(5)).unwrap().to_string();

    let bal_csv = format!(
        "Date,Account,Balance,Account Status,Closed On\n\
         2024-06-01,Closed Zero Card,0.00,Closed,\n\
         2024-06-10,Closed Nonzero Card,-42.50,Closed,\n\
         {today_s},Closed Today Nonzero,-10.00,Closed,\n\
         2024-05-01,Closed Future Tx Card,0.00,Closed,\n\
         2024-06-01,Closed Combined Primary,0.00,Closed,\n\
         2024-08-10,Closed Combined Extra,25.00,,\n\
         2024-05-01,Open Old Card,0.00,Open,\n\
         2024-05-01,Conflict Status Card,0.00,Open,2024-05-01\n\
         2024-05-01,Closed Early Valid,0.00,Closed,2024-07-01"
    );
    let tx_csv = format!(
        "Date,Account,Merchant,Amount,ID\n\
         {future_s},Closed Future Tx Card,Pending Co,-5.00,fut-1\n\
         2024-08-12,Closed Combined Extra,Late Fee,-1.00,comb-1\n\
         2025-03-01,Open Old Card,Recent,-2.00,open-1"
    );
    let input = json!({
        "files": [csv(&bal_csv), csv(&tx_csv)],
        "mappings": {
            "Closed Combined Primary": {"target": "new"},
            "Closed Combined Extra": {"target": "source:Closed Combined Primary"}
        }
    });
    let plan = preview(&app, &input).await;
    let find = |name: &str| {
        plan["accounts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["name"] == name)
            .unwrap_or_else(|| panic!("missing account {name}"))
            .clone()
    };

    assert_eq!(find("Closed Zero Card")["metadata"]["suggested_closed_on"], "2024-06-01");
    assert_eq!(find("Closed Nonzero Card")["metadata"]["suggested_closed_on"], "2024-06-11");
    assert!(find("Closed Today Nonzero")["metadata"].get("suggested_closed_on").is_none());
    assert!(find("Closed Future Tx Card")["metadata"].get("suggested_closed_on").is_none());
    assert_eq!(find("Closed Combined Primary")["metadata"]["suggested_closed_on"], "2024-08-13");
    assert!(find("Open Old Card")["metadata"].get("suggested_closed_on").is_none());
    assert!(find("Conflict Status Card")["metadata"].get("suggested_closed_on").is_none());
    assert_eq!(find("Closed Early Valid")["metadata"]["suggested_closed_on"], "2024-07-01");
}

#[tokio::test]
async fn astra_m2_m6_street_addresses_are_stripped_and_capability_flags_exposed() {
    use axum::{routing::post, Json};
    use hearth_core::config::{DecisionEndpointConfig, DecisionRouterMode};
    use std::sync::{Arc, Mutex};

    let (state, app) = fixture();
    let wire = Arc::new(Mutex::new(Vec::new()));
    let requests = wire.clone();
    let service = Router::new().route(
        "/decide",
        post(move |Json(body): Json<Value>| {
            let requests = requests.clone();
            async move {
                requests.lock().unwrap().push(body);
                Json(json!({"label": "real_estate", "confidence": 0.96}))
            }
        }),
    );
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/decide", socket.local_addr().unwrap());
    let server = tokio::spawn(async move {
        axum::serve(socket, service).await.unwrap();
    });
    {
        let mut cfg = state.config.write().unwrap();
        cfg.privacy.local_only_mode = true;
        cfg.ai.decision.mode = DecisionRouterMode::JevCompatible;
        cfg.ai.decision.primary = Some(DecisionEndpointConfig {
            provider_id: "local".into(),
            kind: DecisionRouterMode::JevCompatible,
            endpoint,
            model: "fixture".into(),
            secret_key_name: None,
        });
    }
    let options = call(&app, "import/monarch", None, StatusCode::OK).await;
    assert_eq!(options["session_tags"], true, "{options}");
    let disclosure = options["decision_review"].clone();
    assert_eq!(disclosure["structural_clues"], true, "{disclosure}");

    call(
        &app,
        "import/monarch/decisions",
        Some(json!({
            "consent": disclosure["revision"],
            "questions": [
                {
                    "kind": "account",
                    "name": "123 Maple Street",
                    "institution": "",
                    "declared_type": "",
                    "subtype": "",
                    "balance": "positive",
                    "has_transactions": false,
                    "has_balances": true,
                    "starts_with_year": false,
                    "starts_with_number": false
                },
                {
                    "kind": "account",
                    "name": "307 Ringtail Stream",
                    "institution": "",
                    "declared_type": "",
                    "subtype": "",
                    "balance": "positive",
                    "has_transactions": false,
                    "has_balances": true,
                    "starts_with_year": false,
                    "starts_with_number": true
                },
                {
                    "kind": "closure",
                    "name": "123 Maple Street",
                    "closed_label": true,
                    "ended_early": false,
                    "zero": true
                }
            ]
        })),
        StatusCode::OK,
    )
    .await;
    server.abort();

    let bodies = wire.lock().unwrap();
    // Both address-like account questions redact to the exact same payload and deduplicate to 1 request (+ 1 closure request).
    assert_eq!(bodies.len(), 2, "{bodies:?}");
    for body in bodies.iter() {
        let prompt_lc = body["prompt"].as_str().unwrap().to_lowercase();
        let ctx_lc = body["context"].to_string().to_lowercase();
        for forbidden in ["maple", "ringtail", "123", "307"] {
            assert!(!prompt_lc.contains(forbidden), "leaked {forbidden} in prompt: {prompt_lc}");
            assert!(!ctx_lc.contains(forbidden), "leaked {forbidden} in ctx: {ctx_lc}");
        }
        assert_eq!(body["context"]["product"], "", "{body}");
        assert_eq!(body["context"]["starts_with_street_number"], true, "{body}");
        assert_eq!(body["context"]["has_street_suffix"], true, "{body}");
    }
}

#[tokio::test]
async fn astra_m3_bulk_ready_catches_4th_ranked_conflict_ambiguous_metadata_and_link_first() {
    let (state, app) = fixture();
    // Create 3 matching checking accounts so a 4th conflicting credit card falls outside top-3 candidates.
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute_batch(
            "UPDATE accounts SET name='Checking A', mask='1111', account_type='checking' WHERE id='acct-checking';
             INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, mask, created_at, updated_at)
             VALUES
               ('acct-chk-2', 'user-alex', 'shared', 'Checking B', 'Chase', 'checking', 'USD', 0, '1111', '2025-01-01', '2025-01-01'),
               ('acct-chk-3', 'user-alex', 'shared', 'Checking C', 'Chase', 'checking', 'USD', 0, '1111', '2025-01-01', '2025-01-01'),
               ('acct-card-4', 'user-alex', 'shared', 'Everyday Card', 'Chase', 'credit', 'USD', 0, '9999', '2025-01-01', '2025-01-01');
             INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, is_manual, created_at, updated_at)
             VALUES ('acct-manual-prev', 'user-alex', 'shared', 'Old Manual', 'Monarch Import', 'checking', 'USD', 0, 1, '2025-01-01', '2025-01-01');
             INSERT INTO monarch_manual_accounts (account_id) VALUES ('acct-manual-prev');
             INSERT INTO monarch_account_links (user_id, source_name, account_id, invert_balances)
             VALUES ('user-alex', 'link first card', 'acct-manual-prev', 0);"
        )
        .unwrap();

    let input = json!({
        "files": [csv(
            "Date,Account,Balance,Account Type,Account Status,Closed On\n\
             2025-01-01,Chase 1111,100,Checking,,\n\
             2025-01-01,Ambiguous Unmapped,100,,,\n\
             2025-01-01,Checking A,100,Checking,,\n\
             2025-01-01,Conflict Meta,100,Checking,Open,2024-01-01\n\
             2025-01-01,Link First Card,100,Checking,,\n\
             2025-01-01,Clean New Checking,100,Checking,,"
        )],
        "mappings": {
            "Chase 1111": {"target": "acct-card-4"},
            "Link First Card": {"target": "acct-chk-2"}
        }
    });
    let plan = preview(&app, &input).await;
    let find = |name: &str| {
        plan["accounts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["name"] == name)
            .unwrap_or_else(|| panic!("missing account {name}"))
            .clone()
    };

    // 4th-ranked conflicting destination must NOT be bulk_ready.
    let fourth = find("Chase 1111");
    assert_eq!(fourth["target"], "acct-card-4", "{fourth}");
    assert_eq!(fourth["bulk_ready"], false, "{fourth}");

    // Conflicting metadata status must NOT be bulk_ready.
    assert_eq!(find("Conflict Meta")["metadata"]["status"], "conflict");
    assert_eq!(find("Conflict Meta")["bulk_ready"], false);

    // link_first (remembered manual account != selected connected account) must NOT be bulk_ready.
    assert_eq!(find("Link First Card")["bulk_ready"], false);

    // Clean new account MUST be bulk_ready.
    assert_eq!(find("Clean New Checking")["bulk_ready"], true);

    // Ambiguous unmapped account must NOT be bulk_ready.
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, created_at, updated_at)
             VALUES ('acct-amb-2', 'user-alex', 'shared', 'Checking A', 'Other Bank', 'checking', 'USD', 0, '2025-01-01', '2025-01-01')",
            [],
        )
        .unwrap();
    let amb_input = json!({
        "files": [csv("Date,Account,Balance\n2025-01-01,Checking A,100")]
    });
    let amb_plan = preview(&app, &amb_input).await;
    assert_eq!(amb_plan["accounts"][0]["reason"], "ambiguous");
    assert!(amb_plan["accounts"][0]["target"].is_null());
    assert_eq!(amb_plan["accounts"][0]["bulk_ready"], false);
}

#[tokio::test]
async fn astra_m5_exact_tag_filtering_wildcards_quotes_and_session_tag_id() {
    let (state, app) = fixture();
    // Seed tags batch-1, batch-10, 100%_done, 100Xdone, and a quoted tag name.
    let input = json!({
        "files": [csv("Date,Account,Merchant,Amount,ID\n2025-03-10,Spending,BatchOne Coffee,-5.00,b1")],
        "mappings": {"Spending": {"target": "acct-checking"}},
        "session_tag": "batch-1"
    });
    let p = preview(&app, &input).await;
    let receipt = commit(&app, &input, &p, StatusCode::OK).await;
    assert_eq!(receipt["session_tag"], "batch-1", "{receipt}");
    let session_tag_id = receipt["session_tag_id"].as_str().expect("session_tag_id").to_string();

    state
        .lock_db()
        .unwrap()
        .conn()
        .execute_batch(
            "INSERT INTO tags (id, name) VALUES
               ('t-b10', 'batch-10'),
               ('t-pct', '100%_done'),
               ('t-x', '100Xdone'),
               ('t-quote', 'alpha \"quoted\" tag');
             INSERT INTO transactions (id, account_id, fingerprint, posted_date, amount_cents, raw_name, merchant_name, created_at, updated_at)
             VALUES
               ('tx-b10', 'acct-checking', 'fp-b10', '2025-03-11', -100, 'Ten', 'Ten', '2025-03-11', '2025-03-11'),
               ('tx-pct', 'acct-checking', 'fp-pct', '2025-03-12', -200, 'Pct', 'Pct', '2025-03-12', '2025-03-12'),
               ('tx-x', 'acct-checking', 'fp-x', '2025-03-13', -300, 'Cross', 'Cross', '2025-03-13', '2025-03-13'),
               ('tx-quote', 'acct-checking', 'fp-q', '2025-03-14', -400, 'Quote', 'Quote', '2025-03-14', '2025-03-14');
             INSERT INTO transaction_tags (transaction_id, tag_id) VALUES
               ('tx-b10', 't-b10'),
               ('tx-pct', 't-pct'),
               ('tx-x', 't-x'),
               ('tx-quote', 't-quote');",
        )
        .unwrap();

    let count_tx = |uri: &str| {
        let app = app.clone();
        let uri = uri.to_string();
        async move {
            let res = call(&app, &uri, None, StatusCode::OK).await;
            res.as_array().expect("tx array").clone()
        }
    };

    // batch-1 must NOT match batch-10.
    let b1 = count_tx("transactions?q=tag:batch-1").await;
    assert_eq!(b1.len(), 1, "{b1:?}");
    assert_eq!(b1[0]["merchant_name"], "BatchOne Coffee");

    // % and _ must match literally, NOT as SQL wildcards.
    let pct = count_tx("transactions?q=tag%3A100%25_done").await;
    assert_eq!(pct.len(), 1, "{pct:?}");
    assert_eq!(pct[0]["id"], "tx-pct");

    // Quoted tag containing escaped \" must match.
    let quoted = count_tx("transactions?q=tag%3A%22alpha+%5C%22quoted%5C%22+tag%22").await;
    assert_eq!(quoted.len(), 1, "{quoted:?}");
    assert_eq!(quoted[0]["id"], "tx-quote");

    // Exact tag_id via q token and via query parameter.
    let by_q = count_tx(&format!("transactions?q=tag_id:{session_tag_id}")).await;
    assert_eq!(by_q.len(), 1, "{by_q:?}");
    assert_eq!(by_q[0]["merchant_name"], "BatchOne Coffee");

    let by_param = count_tx(&format!("transactions?tag_id={session_tag_id}")).await;
    assert_eq!(by_param.len(), 1, "{by_param:?}");
    assert_eq!(by_param[0]["merchant_name"], "BatchOne Coffee");
}

#[tokio::test]
async fn astra_m7_decision_failures_header_distinguishes_abstentions_from_errors() {
    use axum::{response::IntoResponse, routing::post, Json};
    use hearth_core::config::{DecisionEndpointConfig, DecisionRouterMode};
    use std::sync::{Arc, Mutex};

    let (state, app) = fixture();
    let mode = Arc::new(Mutex::new("unsure"));
    let mode_srv = mode.clone();
    let service = Router::new().route(
        "/decide",
        post(move |Json(_body): Json<Value>| {
            let mode_srv = mode_srv.clone();
            async move {
                if *mode_srv.lock().unwrap() == "error" {
                    (StatusCode::INTERNAL_SERVER_ERROR, "boom").into_response()
                } else {
                    Json(json!({"label": "unsure", "confidence": 0.4})).into_response()
                }
            }
        }),
    );
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/decide", socket.local_addr().unwrap());
    let server = tokio::spawn(async move {
        axum::serve(socket, service).await.unwrap();
    });
    {
        let mut cfg = state.config.write().unwrap();
        cfg.privacy.local_only_mode = true;
        cfg.ai.decision.mode = DecisionRouterMode::JevCompatible;
        cfg.ai.decision.primary = Some(DecisionEndpointConfig {
            provider_id: "local".into(),
            kind: DecisionRouterMode::JevCompatible,
            endpoint,
            model: "fixture".into(),
            secret_key_name: None,
        });
    }
    let disclosure =
        call(&app, "import/monarch", None, StatusCode::OK).await["decision_review"].clone();
    let payload = json!({
        "consent": disclosure["revision"],
        "questions": [{"kind":"pair","monarch":"Alpha","hearth":"Beta","days_apart":1}]
    });

    // Abstention -> 200 OK with x-decision-failures: 0.
    let resp_ok = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/v1/import/monarch/decisions")
                .header("content-type", "application/json")
                .body(Body::from(payload.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_ok.status(), StatusCode::OK);
    assert_eq!(
        resp_ok
            .headers()
            .get("x-decision-failures")
            .and_then(|v| v.to_str().ok()),
        Some("0")
    );

    // Provider HTTP 500 -> 200 OK with x-decision-failures: 1.
    *mode.lock().unwrap() = "error";
    let resp_err = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/v1/import/monarch/decisions")
                .header("content-type", "application/json")
                .body(Body::from(payload.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_err.status(), StatusCode::OK);
    assert_eq!(
        resp_err
            .headers()
            .get("x-decision-failures")
            .and_then(|v| v.to_str().ok()),
        Some("1")
    );
    server.abort();
}

#[tokio::test]
async fn astra_h3_street_address_redaction_beats_vehicle_and_covers_all_fields() {
    use axum::{routing::post, Json};
    use hearth_core::config::{DecisionEndpointConfig, DecisionRouterMode};
    use std::sync::{Arc, Mutex};

    let (state, app) = fixture();
    let wire = Arc::new(Mutex::new(Vec::new()));
    let requests = wire.clone();
    let service = Router::new().route(
        "/decide",
        post(move |Json(body): Json<Value>| {
            let requests = requests.clone();
            async move {
                let label = if body["task"] == "monarch_account_status" {
                    "closed"
                } else if body["context"]["product"]
                    .as_str()
                    .is_some_and(|p| p.contains("lexus"))
                {
                    "vehicle"
                } else {
                    "real_estate"
                };
                requests.lock().unwrap().push(body);
                Json(json!({"label": label, "confidence": 0.96}))
            }
        }),
    );
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/decide", socket.local_addr().unwrap());
    let server = tokio::spawn(async move {
        axum::serve(socket, service).await.unwrap();
    });
    {
        let mut cfg = state.config.write().unwrap();
        cfg.privacy.local_only_mode = true;
        cfg.ai.decision.mode = DecisionRouterMode::JevCompatible;
        cfg.ai.decision.primary = Some(DecisionEndpointConfig {
            provider_id: "local".into(),
            kind: DecisionRouterMode::JevCompatible,
            endpoint,
            model: "fixture".into(),
            secret_key_name: None,
        });
    }
    let disclosure =
        call(&app, "import/monarch", None, StatusCode::OK).await["decision_review"].clone();

    let address_cases = [
        ("2024 Lincoln Avenue", "", "", true),
        ("2020 Ford Road", "", "", true),
        ("2024 Lincoln Highway", "", "", true),
        ("Home - 123 Main Street", "Main Street Trust", "Maple Street", false),
        ("Home - 123 Hartwell Hwy", "", "", false),
        ("123A Maple Street", "", "", false),
        ("Rental Unit", "2024 Lincoln Avenue", "123A Maple Street", false),
    ];

    for (name, institution, subtype, starts_with_year) in address_cases {
        let answers = call(
            &app,
            "import/monarch/decisions",
            Some(json!({
                "consent": disclosure["revision"],
                "questions": [
                    {
                        "kind": "account",
                        "name": name,
                        "institution": institution,
                        "declared_type": "",
                        "subtype": subtype,
                        "balance": "positive",
                        "has_transactions": false,
                        "has_balances": true,
                        "starts_with_year": starts_with_year,
                        "starts_with_number": false
                    },
                    {
                        "kind": "closure",
                        "name": name,
                        "closed_label": true,
                        "ended_early": false,
                        "zero": true
                    }
                ]
            })),
            StatusCode::OK,
        )
        .await;
        if name != "Rental Unit" {
            assert_eq!(answers[0]["label"], "real_estate", "{name}: {answers}");
            assert_eq!(answers[1]["label"], "closed", "{name}: {answers}");
        }
    }

    // Genuine vehicle without a street suffix keeps its vehicle text and classifies as vehicle.
    let vehicle_res = call(
        &app,
        "import/monarch/decisions",
        Some(json!({
            "consent": disclosure["revision"],
            "questions": [{
                "kind": "account",
                "name": "2024 Lexus GX Luxury",
                "institution": "",
                "declared_type": "",
                "subtype": "",
                "balance": "positive",
                "has_transactions": false,
                "has_balances": true,
                "starts_with_year": true,
                "starts_with_number": true
            }]
        })),
        StatusCode::OK,
    )
    .await;
    assert_eq!(vehicle_res[0]["label"], "vehicle", "{vehicle_res}");
    server.abort();

    let bodies = wire.lock().unwrap();
    let (vehicle_reqs, address_reqs): (Vec<&Value>, Vec<&Value>) = bodies
        .iter()
        .partition(|b| b["context"]["product"].as_str() == Some("lexus gx luxury"));
    assert_eq!(vehicle_reqs.len(), 1, "{bodies:?}");
    assert_eq!(vehicle_reqs[0]["context"]["starts_with_year"], true);
    assert_eq!(vehicle_reqs[0]["context"]["has_street_suffix"], false);
    assert!(!address_reqs.is_empty());

    let forbidden = [
        "lincoln", "avenue", "highway", "hwy", "hartwell", "ford", "road", "main", "maple", "123",
        "123a", "2024", "2020",
    ];
    for body in address_reqs {
        let prompt_lc = body["prompt"].as_str().unwrap().to_lowercase();
        let ctx_lc = body["context"].to_string().to_lowercase();
        for word in forbidden {
            assert!(!prompt_lc.contains(word), "leaked {word} in prompt: {prompt_lc}");
            assert!(!ctx_lc.contains(word), "leaked {word} in ctx: {ctx_lc}");
        }
        // Check all dynamic string values (including for "street" without hitting schema key names).
        for field in ["product", "institution", "type", "subtype"] {
            if let Some(val) = body["context"][field].as_str() {
                assert!(
                    !val.to_lowercase().contains("street"),
                    "leaked street in context.{field}: {val}"
                );
            }
        }
        if body["context"]["product"] != "rental unit" {
            assert_eq!(body["context"]["product"], "", "{body}");
            assert_eq!(body["context"]["starts_with_street_number"], true, "{body}");
            assert_eq!(body["context"]["has_street_suffix"], true, "{body}");
            if body["task"] == "monarch_account_type" {
                assert_eq!(body["context"]["starts_with_year"], false, "{body}");
            }
        } else if body["task"] == "monarch_account_type" {
            assert_eq!(body["context"]["institution"], "", "{body}");
            assert_eq!(body["context"]["subtype"], "", "{body}");
        }
    }
}

#[tokio::test]
async fn astra_m2_mapping_omits_nulls_and_progress_persists_auto_fill_ownership() {
    let (_state, app) = fixture();
    let input = json!({
        "files": [csv("Date,Account,Balance\n2025-01-01,Private Acct,500")],
        "mappings": {
            "Private Acct": {"target": "new", "visibility": "private"}
        }
    });
    let progress = json!({
        "step": "accounts",
        "reviewed": {},
        "automatic": [],
        "remaining": 0,
        "accounts_reviewed": 1,
        "accounts_total": 1,
        "auto_filled": {
            "Private Acct": {
                "badge": {
                    "confidence": 0.96,
                    "typeLabel": "Savings",
                    "inverted": true,
                    "closedOn": "2024-09-01"
                },
                "fields": {
                    "type": { "beforeType": "checking" },
                    "invert_balances": { "before": false },
                    "closed_on": {}
                },
                "created_mapping": true
            }
        },
        "cleared_fields": {
            "Private Acct": ["invert_balances", "closed_on"]
        },
        "revision": "rev-1",
        "account": "Private Acct",
        "queue": null
    });
    let saved = call(
        &app,
        HISTORY,
        Some(json!({"input": input, "progress": progress})),
        StatusCode::OK,
    )
    .await;
    let opened = call(
        &app,
        &format!("{HISTORY}/{}", saved["id"].as_str().unwrap()),
        None,
        StatusCode::OK,
    )
    .await;
    let mapping = opened["input"]["mappings"]["Private Acct"]
        .as_object()
        .expect("mapping object");
    assert_eq!(mapping["target"], "new");
    assert_eq!(mapping["visibility"], "private");
    for omitted in [
        "invert_balances",
        "closed_on",
        "account_type",
        "asset_kind",
        "before",
    ] {
        assert!(!mapping.contains_key(omitted), "expected {omitted} omitted: {mapping:?}");
    }
    assert_eq!(opened["progress"]["auto_filled"], progress["auto_filled"]);
    assert_eq!(
        opened["progress"]["cleared_fields"],
        progress["cleared_fields"]
    );
}

#[tokio::test]
async fn astra_m4_shared_source_identity_conflict_blocks_both_accounts() {
    let (_state, app) = fixture();
    let input = json!({
        "files": [csv(
            "Date,Account,Account ID,Balance\n\
             2025-01-01,Old Name,mon-dup-1,100\n\
             2025-02-01,New Name,mon-dup-1,200"
        )],
        "mappings": {
            "Old Name": {"target": "acct-checking"},
            "New Name": {"target": "new"}
        }
    });
    let plan = preview(&app, &input).await;
    assert!(!plan["blockers"].as_array().unwrap().is_empty(), "{plan}");
    for name in ["Old Name", "New Name"] {
        let acct = plan["accounts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["name"] == name)
            .unwrap_or_else(|| panic!("missing {name}"));
        assert_eq!(acct["bulk_ready"], false, "{acct}");
        assert!(
            !acct["issues"].as_array().unwrap().is_empty(),
            "expected non-empty issues for {name}: {acct}"
        );
    }
}

#[tokio::test]
async fn astra_m6_session_tag_id_tracks_exact_assignment_without_name_fallback() {
    // Case 1: Hidden-only matched replay + new balance date + existing same-name tag on unrelated tx.
    {
        let (state, app) = fixture();
        state
            .lock_db()
            .unwrap()
            .conn()
            .execute_batch(
                "UPDATE transactions SET is_hidden = 1 WHERE id = 'original';
                 INSERT INTO tags (id, name) VALUES ('tag-unrelated', 'monarch-dup');
                 INSERT INTO transactions (id, account_id, fingerprint, posted_date, amount_cents, raw_name, merchant_name, created_at, updated_at)
                 VALUES ('tx-unrelated', 'acct-checking', 'fp-unrel', '2025-03-05', -999, 'Other', 'Other', '2025-03-05', '2025-03-05');
                 INSERT INTO transaction_tags (transaction_id, tag_id) VALUES ('tx-unrelated', 'tag-unrelated');",
            )
            .unwrap();
        let input = json!({
            "files": [
                csv("Date,Account,Merchant,Amount,ID\n2025-03-01,Spending,Beans,-2.25,hid-1"),
                csv("Date,Account,Balance\n2025-03-10,Spending,450")
            ],
            "mappings": {"Spending": {"target": "acct-checking"}},
            "resolutions": {"0": {"action": "match", "match_id": "original"}},
            "session_tag": "monarch-dup"
        });
        let p = preview(&app, &input).await;
        // Force match_revision if required by planner.
        let mut input = input;
        if p["summary"]["needs_review"] == 1 {
            let m = &p["rows"][0]["matched"];
            input["resolutions"]["0"]["match_revision"] = m["revision"].clone();
        }
        let p = preview(&app, &input).await;
        assert_eq!(p["summary"]["needs_review"], 0, "{p}");
        assert_eq!(p["summary"]["matched_rows"], 1, "{p}");
        assert_eq!(p["summary"]["balance_new"], 1, "{p}");
        let receipt = commit(&app, &input, &p, StatusCode::OK).await;
        assert!(receipt.get("session_tag_id").is_none(), "{receipt}");
        assert!(receipt.get("session_tag").is_none(), "{receipt}");
        assert_eq!(
            count(
                &state,
                "SELECT count(*) FROM transaction_tags WHERE transaction_id = 'original' AND tag_id = 'tag-unrelated'"
            ),
            0
        );
    }

    // Case 2: Mixed visible + hidden matched transactions.
    {
        let (state, app) = fixture();
        state
            .lock_db()
            .unwrap()
            .conn()
            .execute_batch(
                "INSERT INTO transactions (id, account_id, fingerprint, posted_date, amount_cents, raw_name, merchant_name, is_hidden, created_at, updated_at)
                 VALUES ('tx-hidden', 'acct-checking', 'fp-hid', '2025-03-02', -300, 'Hidden', 'Hidden', 1, '2025-03-02', '2025-03-02');",
            )
            .unwrap();
        let input = json!({
            "files": [csv(
                "Date,Account,Merchant,Amount,ID\n\
                 2025-03-01,Spending,Beans,-2.25,vis-1\n\
                 2025-03-02,Spending,Hidden,-3.00,hid-2"
            )],
            "mappings": {"Spending": {"target": "acct-checking"}},
            "session_tag": "monarch-mixed"
        });
        let p = preview(&app, &input).await;
        assert_eq!(p["summary"]["matched_rows"], 2, "{p}");
        let receipt = commit(&app, &input, &p, StatusCode::OK).await;
        assert_eq!(receipt["session_tag"], "monarch-mixed", "{receipt}");
        let tag_id = receipt["session_tag_id"]
            .as_str()
            .expect("exact session_tag_id")
            .to_string();
        assert_eq!(
            count(
                &state,
                &format!(
                    "SELECT count(*) FROM transaction_tags WHERE transaction_id = 'original' AND tag_id = '{tag_id}'"
                )
            ),
            1
        );
        assert_eq!(
            count(
                &state,
                &format!(
                    "SELECT count(*) FROM transaction_tags WHERE transaction_id = 'tx-hidden' AND tag_id = '{tag_id}'"
                )
            ),
            0
        );
    }
}

#[tokio::test]
async fn astra_r3_legacy_draft_with_null_mapping_fields_commits_and_rejects_modified_choices() {
    let (state, app) = fixture();
    let input = json!({
        "files": [csv("Date,Account,Balance\n2025-02-01,Legacy Null Acct,500")],
        "mappings": {
            "Legacy Null Acct": {"target": "new", "visibility": "private"}
        }
    });
    let progress = json!({
        "step": "review",
        "reviewed": {},
        "automatic": [],
        "remaining": 0,
        "revision": "rev-legacy",
        "account": null,
        "queue": null
    });
    let saved = call(
        &app,
        HISTORY,
        Some(json!({"input": input, "progress": progress})),
        StatusCode::OK,
    )
    .await;
    let draft_id = saved["id"].as_str().unwrap().to_string();

    // Rewrite stored choices_json into the legacy format with explicit null optional fields.
    let legacy_choices = json!({
        "files": [],
        "mappings": {
            "Legacy Null Acct": {
                "target": "new",
                "account_type": null,
                "asset_kind": null,
                "visibility": "private",
                "before": null,
                "closed_on": null,
                "invert_balances": null,
                "skip_balances": false,
                "replace_imported_balances": false
            }
        },
        "category_mode": "hearth",
        "category_mappings": {},
        "recategorize_matches": false,
        "mark_categorized_reviewed": false,
        "skip_tags": false,
        "resolutions": {},
        "omitted_rows": []
    });
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute(
            "UPDATE monarch_imports SET choices_json = ?1 WHERE id = ?2",
            rusqlite::params![legacy_choices.to_string(), &draft_id],
        )
        .unwrap();

    // Submitting a different semantic choice must still fail with 409 Conflict.
    let modified = json!({
        "files": [csv("Date,Account,Balance\n2025-02-01,Legacy Null Acct,500")],
        "mappings": {
            "Legacy Null Acct": {"target": "new", "visibility": "shared"}
        }
    });
    let mod_plan = preview(&app, &modified).await;
    call(
        &app,
        "import/monarch/commit",
        Some(json!({
            "input": modified,
            "revision": mod_plan["revision"],
            "draft": saved
        })),
        StatusCode::CONFLICT,
    )
    .await;

    // Submitting the semantically unchanged legacy draft must succeed with 200 OK.
    let plan = preview(&app, &input).await;
    let receipt = call(
        &app,
        "import/monarch/commit",
        Some(json!({
            "input": input,
            "revision": plan["revision"],
            "draft": saved
        })),
        StatusCode::OK,
    )
    .await;
    assert_eq!(receipt["summary"]["accounts_created"], 1, "{receipt}");
}

#[tokio::test]
async fn astra_r3_shared_source_conflict_emits_single_issue_per_member() {
    let (_state, app) = fixture();
    let input = json!({
        "files": [csv(
            "Date,Account,Account ID,Balance\n\
             2025-01-01,Alias A,mon-group-1,100\n\
             2025-02-01,Alias B,mon-group-1,200\n\
             2025-03-01,Alias C,mon-group-1,300\n\
             2025-04-01,Alias D,mon-group-1,400"
        )],
        "mappings": {
            "Alias A": {"target": "acct-checking"},
            "Alias B": {"target": "new"},
            "Alias C": {"target": "new"},
            "Alias D": {"target": "new"}
        }
    });
    let plan = preview(&app, &input).await;
    assert_eq!(plan["blockers"].as_array().unwrap().len(), 1, "{plan}");
    for name in ["Alias A", "Alias B", "Alias C", "Alias D"] {
        let acct = plan["accounts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["name"] == name)
            .unwrap_or_else(|| panic!("missing {name}"));
        assert_eq!(acct["bulk_ready"], false, "{acct}");
        assert_eq!(
            acct["issues"].as_array().unwrap().len(),
            1,
            "expected exactly 1 group conflict issue for {name}: {acct}"
        );
    }
}

#[tokio::test]
async fn astra_r4_combined_status_disagreement_suppresses_closure_and_blocks_bulk() {
    let (_state, app) = fixture();
    let input = json!({
        "files": [csv(
            "Date,Account,Account ID,Account Status,Closed Date,Balance\n\
             2024-06-01,Old Checking,mon-comb-status,closed,2024-06-01,500\n\
             2024-09-01,Active Checking,mon-comb-status,open,,500"
        )],
        "mappings": {
            "Old Checking": {"target": "new"},
            "Active Checking": {"target": "source:Old Checking"}
        }
    });
    let plan = preview(&app, &input).await;
    for name in ["Old Checking", "Active Checking"] {
        let acct = plan["accounts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["name"] == name)
            .unwrap();
        assert!(
            acct["metadata"].get("suggested_closed_on").is_none(),
            "combined open+closed destination must not suggest a closing date for {name}: {acct}"
        );
        assert_eq!(acct["bulk_ready"], false, "{acct}");
    }
    let primary = plan["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["name"] == "Old Checking")
        .unwrap();
    assert_eq!(primary["current_after"], 50000, "{primary}");
}

#[tokio::test]
async fn astra_r4_combined_debt_alias_inherits_inversion_and_blocks_explicit_mixed_signs() {
    let (_state, app) = fixture();
    // Case 1: Primary positive-balance loan inverted, untouched alias inherits inversion consistently.
    let consistent = json!({
        "files": [csv(
            "Date,Account,Account ID,Balance\n\
             2024-01-31,Old Auto Loan,mon-loan-comb,20000\n\
             2024-06-30,New Auto Loan,mon-loan-comb,18000"
        )],
        "mappings": {
            "Old Auto Loan": {"target": "new", "account_type": "loan", "invert_balances": true},
            "New Auto Loan": {"target": "source:Old Auto Loan"}
        }
    });
    let plan_ok = preview(&app, &consistent).await;
    let alias_ok = plan_ok["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["name"] == "New Auto Loan")
        .unwrap();
    assert_eq!(alias_ok["invert_balances"], true, "{alias_ok}");
    assert_eq!(alias_ok["latest_balance"], -1_800_000, "{alias_ok}");
    assert_eq!(alias_ok["current_after"], -1_800_000, "{alias_ok}");
    assert_eq!(alias_ok["bulk_ready"], true, "{alias_ok}");

    // Case 2: Explicit mixed inversion on combined debt aliases forces individual review.
    let mixed = json!({
        "files": [csv(
            "Date,Account,Account ID,Balance\n\
             2024-01-31,Old Auto Loan,mon-loan-comb,20000\n\
             2024-06-30,New Auto Loan,mon-loan-comb,18000"
        )],
        "mappings": {
            "Old Auto Loan": {"target": "new", "account_type": "loan", "invert_balances": true},
            "New Auto Loan": {"target": "source:Old Auto Loan", "invert_balances": false}
        }
    });
    let plan_mixed = preview(&app, &mixed).await;
    for name in ["Old Auto Loan", "New Auto Loan"] {
        let acct = plan_mixed["accounts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["name"] == name)
            .unwrap();
        assert_eq!(acct["bulk_ready"], false, "mixed sign must block bulk for {name}: {acct}");
    }
}

#[tokio::test]
async fn astra_r5_combined_alias_explicit_closed_date_wins_over_inferred_date() {
    let (_state, app) = fixture();
    // Primary is labeled closed without an explicit date; alias carries latest nonzero
    // balance on 2024-02-01 and an explicit closing date on 2024-03-01.
    let input = json!({
        "files": [csv(
            "Date,Account,Account ID,Account Status,Closed Date,Balance\n\
             2024-01-15,Closed Checking,mon-comb-close,closed,,500\n\
             2024-02-01,Checking Alias,mon-comb-close,closed,2024-03-01,250"
        )],
        "mappings": {
            "Closed Checking": {"target": "new"},
            "Checking Alias": {"target": "source:Closed Checking"}
        }
    });
    let plan = preview(&app, &input).await;
    let primary = plan["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["name"] == "Closed Checking")
        .unwrap();
    assert_eq!(
        primary["metadata"]["suggested_closed_on"], "2024-03-01",
        "must use alias explicit closing date rather than inferring 2024-02-02: {primary}"
    );
}

#[tokio::test]
async fn astra_r6_malformed_and_predating_combined_closing_dates_suppress_inference_and_block_bulk() {
    let (_state, app) = fixture();

    // Case 1: Malformed explicit closing date ("2024-02-30") on alias must NOT trigger inferred closure.
    let malformed = json!({
        "files": [csv(
            "Date,Account,Account ID,Account Status,Closed Date,Balance\n\
             2024-01-15,Closed Checking,mon-comb-bad-date,closed,,500\n\
             2024-02-01,Checking Alias,mon-comb-bad-date,closed,2024-02-30,250"
        )],
        "mappings": {
            "Closed Checking": {"target": "new"},
            "Checking Alias": {"target": "source:Closed Checking"}
        }
    });
    let plan_bad = preview(&app, &malformed).await;
    for name in ["Closed Checking", "Checking Alias"] {
        let acct = plan_bad["accounts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["name"] == name)
            .unwrap();
        assert!(
            acct["metadata"].get("suggested_closed_on").is_none(),
            "malformed alias closing date must suppress inference for {name}: {acct}"
        );
        assert_eq!(acct["bulk_ready"], false, "{acct}");
    }

    // Case 2: Alias explicitly closed 2024-03-01 combined with primary carrying a 2024-04-01 balance.
    let predating = json!({
        "files": [csv(
            "Date,Account,Account ID,Account Status,Closed Date,Balance\n\
             2024-04-01,Primary Checking,mon-comb-predate,closed,,500\n\
             2024-02-01,Earlier Alias,mon-comb-predate,closed,2024-03-01,250"
        )],
        "mappings": {
            "Primary Checking": {"target": "new"},
            "Earlier Alias": {"target": "source:Primary Checking"}
        }
    });
    let plan_pre = preview(&app, &predating).await;
    for name in ["Primary Checking", "Earlier Alias"] {
        let acct = plan_pre["accounts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["name"] == name)
            .unwrap();
        assert!(
            acct["metadata"].get("suggested_closed_on").is_none(),
            "predating combined closing date must suppress suggestion for {name}: {acct}"
        );
        assert_eq!(acct["bulk_ready"], false, "predating closing date must block bulk for {name}: {acct}");
    }
}

#[tokio::test]
async fn astra_r10_chained_debt_alias_inherits_root_inversion_past_skipped_middle_alias() {
    let (_state, app) = fixture();
    // Chain: Leaf Loan -> Middle Loan (skip_balances: true) -> Root Loan (invert_balances: true).
    // Even though Middle Loan excludes balances and appears alphabetically after Leaf Loan,
    // Leaf Loan must inherit Root Loan's inversion while an explicit override stays respected.
    let input = json!({
        "files": [csv(
            "Date,Account,Account ID,Balance\n\
             2024-01-31,Root Loan,mon-chain-loan,25000\n\
             2024-03-31,Middle Loan,mon-chain-loan,22000\n\
             2024-06-30,Leaf Loan,mon-chain-loan,19000"
        )],
        "mappings": {
            "Root Loan": {"target": "new", "account_type": "loan", "invert_balances": true},
            "Middle Loan": {"target": "source:Root Loan", "skip_balances": true},
            "Leaf Loan": {"target": "source:Middle Loan"}
        }
    });
    let plan = preview(&app, &input).await;
    let leaf = plan["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["name"] == "Leaf Loan")
        .unwrap();
    assert_eq!(leaf["invert_balances"], true, "{leaf}");
    assert_eq!(leaf["latest_balance"], -1_900_000, "{leaf}");
    assert_eq!(leaf["current_after"], -1_900_000, "{leaf}");
    assert_eq!(leaf["bulk_ready"], true, "{leaf}");

    // Explicit override on Leaf Loan (invert_balances: false) must remain respected and block bulk.
    let mut overridden = input;
    overridden["mappings"]["Leaf Loan"]["invert_balances"] = json!(false);
    let plan_override = preview(&app, &overridden).await;
    let leaf_ov = plan_override["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["name"] == "Leaf Loan")
        .unwrap();
    assert_eq!(leaf_ov["invert_balances"], false, "{leaf_ov}");
    assert_eq!(leaf_ov["latest_balance"], 1_900_000, "{leaf_ov}");
    assert_eq!(leaf_ov["bulk_ready"], false, "{leaf_ov}");
}

#[tokio::test]
async fn astra_r13_paid_off_alias_with_negative_history_does_not_inherit_inversion() {
    let (state, app) = fixture();
    // Root loan is inverted and skips balances (retaining transactions);
    // paid-off alias has negative historical balances ending at 0 (-500, -250, 0).
    // Alias must NOT inherit inversion (which would corrupt -500/-250 into +500/+250).
    let input = json!({
        "files": [
            csv("Date,Account,Merchant,Amount,ID\n2024-01-10,Root Loan,Payment,-250.00,loan-tx-1"),
            csv(
                "Date,Account,Account ID,Balance\n\
                 2024-01-31,Root Loan,mon-paidoff-loan,500\n\
                 2024-01-31,Paid Off Alias,mon-paidoff-loan,-500\n\
                 2024-02-29,Paid Off Alias,mon-paidoff-loan,-250\n\
                 2024-03-31,Paid Off Alias,mon-paidoff-loan,0"
            )
        ],
        "mappings": {
            "Root Loan": {"target": "new", "account_type": "loan", "invert_balances": true, "skip_balances": true},
            "Paid Off Alias": {"target": "source:Root Loan"}
        }
    });
    let plan = preview(&app, &input).await;
    let alias = plan["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["name"] == "Paid Off Alias")
        .unwrap();
    assert_eq!(alias["invert_balances"], false, "{alias}");
    assert_eq!(alias["latest_balance"], 0, "{alias}");
    assert_eq!(alias["current_after"], 0, "{alias}");

    commit(&app, &input, &plan, StatusCode::OK).await;
    let balances: Vec<(String, i64)> = state
        .lock_db()
        .unwrap()
        .conn()
        .prepare(
            "SELECT ab.as_of_date, ab.balance_cents
             FROM account_balances ab
             JOIN accounts a ON a.id = ab.account_id
             WHERE a.name = 'Root Loan'
             ORDER BY ab.as_of_date",
        )
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(
        balances,
        vec![
            ("2024-01-31".to_string(), -50_000),
            ("2024-02-29".to_string(), -25_000),
            ("2024-03-31".to_string(), 0),
        ]
    );
}

#[tokio::test]
async fn astra_r14_single_mixed_sign_debt_reports_historical_signs_and_blocks_bulk() {
    let (_state, app) = fixture();
    // Single credit card with overpayment (-500, -250, +25) must expose has_negative_balance: true,
    // has_positive_balance: true, and bulk_ready: false.
    let input = json!({
        "files": [csv(
            "Date,Account,Balance\n\
             2024-01-31,Overpaid Card,-500\n\
             2024-02-29,Overpaid Card,-250\n\
             2024-03-31,Overpaid Card,25\n\
             2024-01-31,Positive Loan,500\n\
             2024-02-29,Positive Loan,250\n\
             2024-03-31,Positive Loan,0"
        )],
        "mappings": {
            "Overpaid Card": {"target": "new", "account_type": "credit"},
            "Positive Loan": {"target": "new", "account_type": "loan"}
        }
    });
    let plan = preview(&app, &input).await;
    let card = plan["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["name"] == "Overpaid Card")
        .unwrap();
    assert_eq!(card["metadata"]["has_negative_balance"], true, "{card}");
    assert_eq!(card["metadata"]["has_positive_balance"], true, "{card}");
    assert_eq!(card["bulk_ready"], false, "{card}");

    let loan = plan["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["name"] == "Positive Loan")
        .unwrap();
    assert_eq!(loan["metadata"]["has_positive_balance"], true, "{loan}");
    assert!(loan["metadata"].get("has_negative_balance").is_none(), "{loan}");
    assert_eq!(loan["bulk_ready"], true, "{loan}");
}

#[tokio::test]
async fn astra_r15_overlapping_debt_exports_with_conflicting_signs_block_bulk() {
    let (_state, app) = fixture();
    // Overlapping credit card exports (+500 on Jan 31, +250 on Feb 29, and -250 on Feb 29 in a
    // second export) must block bulk confirmation even when the first export's +250 row wins.
    let input = json!({
        "files": [
            csv("Date,Account,Balance\n\
                 2024-01-31,Overlap Card,500\n\
                 2024-02-29,Overlap Card,250"),
            csv("Date,Account,Balance\n\
                 2024-02-29,Overlap Card,-250")
        ],
        "mappings": {
            "Overlap Card": {"target": "new", "account_type": "credit"}
        }
    });
    let plan = preview(&app, &input).await;
    let card = plan["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["name"] == "Overlap Card")
        .unwrap();
    assert_eq!(card["metadata"]["has_positive_balance"], true, "{card}");
    assert_eq!(card["metadata"]["has_negative_balance"], true, "{card}");
    assert_eq!(card["bulk_ready"], false, "{card}");
}

#[tokio::test]
async fn astra_h6_v7_completed_monarch_import_remains_reversible_after_v8_upgrade() {
    use hearth_core::db::{Database, MasterKey};
    use sha2::{Digest, Sha256};

    let tmp = tempfile::tempdir().unwrap();
    let db_path = tmp.path().join("legacy-v7.db");
    let key = MasterKey::from_bytes([0x5au8; 32]);

    // Build a genuine v7 database with a completed Monarch import whose digest was hashed
    // over the 17 pre-v8 columns of `accounts`.
    let import_id = "imp-v7-legacy";
    let acct_id = "acct-v7-manual";
    let tx_id = "tx-v7-1";
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        let key_pragma = format!("PRAGMA key = \"x'{}'\";", hex::encode(key.as_bytes()));
        conn.execute_batch(&key_pragma).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);",
        )
        .unwrap();
        let migrations = [
            (1, include_str!("../../../core/migrations/0001_initial.sql")),
            (2, include_str!("../../../core/migrations/0002_ai_scores.sql")),
            (3, include_str!("../../../core/migrations/0003_tx_enrichment.sql")),
            (4, include_str!("../../../core/migrations/0004_monarch.sql")),
            (5, include_str!("../../../core/migrations/0005_asset_links.sql")),
            (6, include_str!("../../../core/migrations/0006_monarch_imports.sql")),
            (7, include_str!("../../../core/migrations/0007_monarch_provenance.sql")),
        ];
        for &(ver, sql) in &migrations {
            conn.execute_batch(sql).unwrap();
            conn.execute(
                "INSERT INTO schema_migrations (version, applied_at) VALUES (?1, '2025-02-01T00:00:00Z')",
                [ver],
            )
            .unwrap();
        }
        conn.execute_batch(&format!(
            "INSERT INTO users (id,email,display_name,role,password_hash,created_at,updated_at)
             VALUES ('user-alex','alex@test','Alex','admin','h','2025-02-01T00:00:00Z','2025-02-01T00:00:00Z');
             INSERT INTO accounts (id,owner_user_id,visibility,name,institution_name,account_type,currency,current_balance_cents,is_manual,is_hidden,created_at,updated_at)
             VALUES ('{acct_id}','user-alex','shared','Legacy Manual','Monarch Import','checking','USD',10000,1,0,'2025-02-01T00:00:00Z','2025-02-01T00:00:00Z');
             INSERT INTO transactions (id,account_id,fingerprint,posted_date,amount_cents,currency,raw_name,merchant_name,created_at,updated_at)
             VALUES ('{tx_id}','{acct_id}','fp-v7','2025-01-15',-2500,'USD','COFFEE','Coffee','2025-02-01T00:00:00Z','2025-02-01T00:00:00Z');
             INSERT INTO monarch_imports (id,user_id,version,updated_at,name,file_count,choices_json,progress_json,summary_json,digest)
             VALUES ('{import_id}','user-alex',1,'2025-02-01T00:00:00Z','Legacy export',1,NULL,NULL,'{{}}','{{}}');
             INSERT INTO monarch_import_changes (import_id,entity,key1,key2,before_json)
             VALUES ('{import_id}','accounts','{acct_id}','',NULL),
                    ('{import_id}','transactions','{tx_id}','',NULL);"
        ))
        .unwrap();

        // Compute exact v7 digests (17-column accounts + transactions) before upgrading to v8.
        let hash_table = |entity: &str| -> String {
            let mut stmt = conn
                .prepare(&format!(
                    "SELECT c.key1,c.key2,t.* FROM monarch_import_changes c LEFT JOIN {entity} t ON t.id=c.key1
                     WHERE c.import_id=?1 AND c.entity=?2 ORDER BY c.key1,c.key2"
                ))
                .unwrap();
            let cols = stmt.column_count();
            let mut rows = stmt.query(rusqlite::params![import_id, entity]).unwrap();
            let mut h = Sha256::new();
            while let Some(row) = rows.next().unwrap() {
                for i in 0..cols {
                    match row.get_ref(i).unwrap() {
                        rusqlite::types::ValueRef::Null => h.update([0]),
                        rusqlite::types::ValueRef::Integer(n) => {
                            h.update([1]);
                            h.update(n.to_le_bytes());
                        }
                        rusqlite::types::ValueRef::Real(n) => {
                            h.update([2]);
                            h.update(n.to_le_bytes());
                        }
                        rusqlite::types::ValueRef::Text(s) | rusqlite::types::ValueRef::Blob(s) => {
                            h.update([3]);
                            h.update((s.len() as u64).to_le_bytes());
                            h.update(s);
                        }
                    }
                }
            }
            hex::encode(h.finalize())
        };
        let digest = json!({
            "accounts": hash_table("accounts"),
            "transactions": hash_table("transactions"),
        })
        .to_string();
        conn.execute(
            "UPDATE monarch_imports SET digest = ?1 WHERE id = ?2",
            rusqlite::params![digest, import_id],
        )
        .unwrap();
    }

    // Upgrade to v8 via Database::open_file and mount the real router
    let db = Database::open_file(&db_path, &key).unwrap();
    let mut cfg = hearth_core::config::HearthConfig::default();
    cfg.server.demo_mode = true;
    let state = AppState::new(db, &key, cfg, std::path::PathBuf::new()).unwrap();
    let app = build_router(state.clone());

    let batch = json!({ "id": import_id, "version": 1 });
    let preview_res = purge(&app, &batch, None, StatusCode::OK).await;
    assert_eq!(
        preview_res["blockers"],
        json!([]),
        "unchanged v7 import must remain reversible after v8 upgrade: {preview_res}"
    );
    let rev = preview_res["revision"].clone();

    // If a v8 customization (is_name_custom = 1) is made later, rollback MUST be blocked.
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute(
            "UPDATE accounts SET is_name_custom = 1 WHERE id = ?1",
            [acct_id],
        )
        .unwrap();
    let blocked_res = purge(&app, &batch, None, StatusCode::OK).await;
    assert!(
        !blocked_res["blockers"].as_array().unwrap().is_empty(),
        "custom-renamed v7 account must block rollback: {blocked_res}"
    );

    // Restore untouched default and confirm actual purge executes cleanly.
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute(
            "UPDATE accounts SET is_name_custom = 0 WHERE id = ?1",
            [acct_id],
        )
        .unwrap();
    let done = purge(&app, &batch, Some(&rev), StatusCode::OK).await;
    assert_eq!(done["redo"], false, "{done}");
    assert_eq!(count(&state, "SELECT COUNT(*) FROM accounts"), 0);
}

#[tokio::test]
async fn astra_m9_monarch_import_detects_duplicates_in_hidden_accounts() {
    let (state, app) = fixture();
    // Hide acct-checking; it already holds 'original' (-2.25 on 2025-03-01 SQ *BEANS).
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute("UPDATE accounts SET is_hidden = 1 WHERE id = 'acct-checking'", [])
        .unwrap();

    let transactions = csv(
        "Id,Date,Merchant,Category,Account,Amount,Original Statement,Notes,Tags\n\
         a,2025-03-01,Beans,Shopping,Spending,-2.25,SQ *BEANS,Note,",
    );
    let input = json!({
        "files": [transactions],
        "mappings": { "Spending": { "target": "acct-checking" } }
    });
    let plan = preview(&app, &input).await;
    assert_eq!(
        plan["summary"]["matched_rows"], 1,
        "hidden account transactions must still participate in Monarch duplicate matching: {plan}"
    );
    assert_eq!(plan["summary"]["new_rows"], 0, "{plan}");
}

#[tokio::test]
async fn closure_decision_evaluates_extended_inactivity_and_residual_balance() {
    let (_state, app) = fixture();
    // Reproduce Citi Double Cash Card: neutral name, last transaction & balance over 1 year
    // before the export horizon, tiny residual balance (-$3.30), alongside an active card,
    // an active savings account, and an explicitly closed neutral-named card.
    let transactions = csv(
        "Id,Date,Merchant,Category,Account,Amount,Original Statement,Notes,Tags\n\
         t-old-1,2024-06-28,Coffee Roaster,Dining,Citi Double Cash Card,-3.30,COFFEE,,\n\
         t-act-1,2026-06-15,Grocery Market,Groceries,Active Checking,-42.10,GROCERY,,\n\
         t-sav-1,2024-05-01,Initial Deposit,Transfer,Active HYSA,25000.00,DEPOSIT,,\n\
         t-comb-old,2024-03-01,Old Charge,Shopping,Old Renamed Card,-10.00,OLD,,\n\
         t-comb-new,2026-06-10,New Charge,Shopping,Successor Card,-15.00,NEW,,",
    );
    let balances = csv(
        "Date,Account,Balance,Account Status,Closed On\n\
         2024-06-28,Citi Double Cash Card,-3.30,,\n\
         2026-06-15,Active Checking,1200.00,,\n\
         2026-06-15,Active HYSA,25000.00,,\n\
         2024-03-01,Old Renamed Card,0.00,,\n\
         2026-06-10,Successor Card,-15.00,,\n\
         2024-08-10,Travel Card,-25.00,Closed,",
    );
    let input = json!({
        "files": [transactions, balances],
        "mappings": {
            "Citi Double Cash Card": { "target": "new" },
            "Active Checking": { "target": "new" },
            "Active HYSA": { "target": "new" },
            "Old Renamed Card": { "target": "source:Successor Card" },
            "Successor Card": { "target": "new" },
            "Travel Card": { "target": "new" }
        }
    });
    let plan = preview(&app, &input).await;
    let find = |name: &str| {
        plan["accounts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["name"] == name)
            .unwrap_or_else(|| panic!("missing account {name}"))
            .clone()
    };

    // 1. Citi Double Cash Card: extended inactivity (>1 yr) + residual -$3.30 balance.
    let citi = find("Citi Double Cash Card");
    assert_eq!(citi["metadata"]["ended_early"], true, "{citi}");
    assert_eq!(citi["metadata"]["transactions_ended_early"], true, "{citi}");
    assert_eq!(citi["metadata"]["inactivity_window"], "over_year", "{citi}");
    assert_eq!(citi["metadata"]["last_transaction_date"], "2024-06-28", "{citi}");
    assert_eq!(citi["metadata"]["suggested_closed_on"], "2024-06-29", "{citi}");

    // 2. Neutral-named account with explicit Account Status=Closed gets suggested_closed_on.
    let travel = find("Travel Card");
    assert_eq!(travel["metadata"]["status"], "closed", "{travel}");
    assert_eq!(travel["metadata"]["suggested_closed_on"], "2024-08-11", "{travel}");

    // 3. Combining an old alias into an active successor clears combined inactivity signals.
    let successor = find("Successor Card");
    assert_eq!(successor["metadata"]["ended_early"], false, "{successor}");
    assert!(successor["metadata"].get("transactions_ended_early").is_none(), "{successor}");
    assert!(successor["metadata"].get("suggested_closed_on").is_none(), "{successor}");

    // 4. Decision API disclosure advertises closure_signals: true and evaluates enriched Closure questions.
    let options = call(&app, "import/monarch", None, StatusCode::OK).await;
    assert_eq!(options["decision_review"]["closure_signals"], true, "{options}");
    let rev = options["decision_review"]["revision"].clone();

    let decisions = call(
        &app,
        "import/monarch/decisions",
        Some(json!({
            "consent": rev,
            "questions": [
                {
                    "kind": "closure",
                    "name": "Citi Double Cash Card",
                    "closed_label": false,
                    "ended_early": true,
                    "zero": false,
                    "account_type": "credit",
                    "transactions_ended_early": true,
                    "inactivity_window": "over_year",
                    "balance": "negative",
                    "balance_magnitude": "nominal",
                    "has_transactions": true,
                    "has_balances": true
                },
                {
                    "kind": "closure",
                    "name": "Active HYSA",
                    "closed_label": false,
                    "ended_early": false,
                    "zero": false,
                    "account_type": "savings",
                    "transactions_ended_early": true,
                    "inactivity_window": "over_year",
                    "balance": "positive",
                    "balance_magnitude": "large",
                    "has_transactions": true,
                    "has_balances": true
                }
            ]
        })),
        StatusCode::OK,
    )
    .await;
    assert_eq!(decisions[0]["label"], "closed", "stale residual credit card must classify closed: {decisions}");
    assert!(decisions[0]["confidence"].as_f64().unwrap() >= 0.9, "{decisions}");
    assert_eq!(decisions[1]["label"], "unsure", "active high-balance savings must not auto-close: {decisions}");

    // 5. Neon R1 #3: real_estate account_type is preserved verbatim (not split to "real estate")
    //    so MockDecisionProvider's passive-asset guard keeps it unsure rather than closed.
    let asset_decisions = call(
        &app,
        "import/monarch/decisions",
        Some(json!({
            "consent": rev,
            "questions": [
                {
                    "kind": "closure",
                    "name": "Rental Condo",
                    "closed_label": false,
                    "ended_early": true,
                    "zero": true,
                    "account_type": "real_estate",
                    "transactions_ended_early": false,
                    "inactivity_window": "quarter",
                    "balance": "zero",
                    "balance_magnitude": "zero",
                    "has_transactions": false,
                    "has_balances": true
                }
            ]
        })),
        StatusCode::OK,
    )
    .await;
    assert_eq!(
        asset_decisions[0]["label"], "unsure",
        "real_estate passive asset with quarter-long zero balance must remain unsure: {asset_decisions}"
    );

    // 6. Neon R1 #4: combining transactions-only old + active accounts (balances == 0 -> !eligible_for_suggestion)
    //    must STILL recompute combined ended_early / transactions_ended_early metadata.
    let tx_only = csv(
        "Id,Date,Merchant,Category,Account,Amount,Original Statement,Notes,Tags\n\
         txo-1,2024-01-10,Old Store,Shopping,TxOnly Old,-10.00,OLD,,\n\
         txo-2,2026-06-15,New Store,Shopping,TxOnly Active,-20.00,NEW,,",
    );
    let tx_only_plan = preview(
        &app,
        &json!({
            "files": [tx_only],
            "mappings": {
                "TxOnly Old": { "target": "new" },
                "TxOnly Active": { "target": "source:TxOnly Old" }
            }
        }),
    )
    .await;
    let combined_tx_only = tx_only_plan["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["name"] == "TxOnly Old")
        .unwrap();
    assert_eq!(
        combined_tx_only["metadata"]["ended_early"], false,
        "combined transactions-only destination must clear stale ended_early: {combined_tx_only}"
    );
    assert!(
        combined_tx_only["metadata"].get("transactions_ended_early").is_none(),
        "combined transactions-only destination must clear stale transactions_ended_early: {combined_tx_only}"
    );
}

#[tokio::test]
async fn decision_eligible_allows_reviewed_locked_pairs_blocks_hidden_split_contended_and_enforces_batch_24() {
    let (state, app) = fixture();
    // Seed a split parent, hidden row, pending row, and transfer-paired row on acct-checking
    // alongside the locked `original` row.
    {
        let db = state.lock_db().unwrap();
        db.conn()
            .execute_batch(
                "INSERT INTO transactions (id, account_id, fingerprint, posted_date, amount_cents, raw_name, merchant_name, category_id, is_pending, is_reviewed, is_hidden, created_at, updated_at)
                 VALUES
                 ('tx-hidden', 'acct-checking', 'fp-hid', '2025-03-10', -500, 'HIDDEN SHOP', 'Hidden Shop', NULL, 0, 0, 1, '2025-03-10', '2025-03-10'),
                 ('tx-split-parent', 'acct-checking', 'fp-sp', '2025-03-12', -2000, 'TARGET', 'Target', NULL, 0, 0, 0, '2025-03-12', '2025-03-12'),
                 ('tx-split-child', 'acct-checking', 'fp-sc', '2025-03-12', -2000, 'TARGET', 'Target', NULL, 0, 0, 0, '2025-03-12', '2025-03-12'),
                 ('tx-pending', 'acct-checking', 'fp-pend', '2025-03-14', -850, 'PENDING CAFE', 'Pending Cafe', NULL, 1, 0, 0, '2025-03-14', '2025-03-14'),
                 ('tx-xfer-out', 'acct-checking', 'fp-xo', '2025-03-18', -15000, 'TRANSFER TO CARD', 'Transfer to Card', 'cat-coffee', 0, 0, 0, '2025-03-18', '2025-03-18'),
                 ('tx-xfer-in', 'acct-sapphire', 'fp-xi', '2025-03-18', 15000, 'TRANSFER FROM CHECKING', 'Transfer from Checking', 'cat-coffee', 0, 0, 0, '2025-03-18', '2025-03-18');
                 UPDATE transactions SET parent_transaction_id = 'tx-split-parent' WHERE id = 'tx-split-child';
                 UPDATE transactions SET transfer_pair_id = 'tx-xfer-in' WHERE id = 'tx-xfer-out';
                 UPDATE transactions SET transfer_pair_id = 'tx-xfer-out' WHERE id = 'tx-xfer-in';",
            )
            .unwrap();
    }

    // 1. Reviewed/locked 1-to-1 settled visible non-split row -> decision_eligible=true, bulk_eligible=false.
    //    Transfer-paired 1-to-1 settled visible non-split row -> decision_eligible=true, bulk_eligible=false.
    //    Split parent, hidden row, pending row -> decision_eligible=false, bulk_eligible=false.
    let input = json!({
        "files": [csv(
            "Date,Merchant,Category,Account,Amount\n\
             2025-03-02,Beans,Dining,Spending,-2.25\n\
             2025-03-11,Hidden Shop,Shopping,Spending,-5.00\n\
             2025-03-13,Target,Shopping,Spending,-20.00\n\
             2025-03-15,Pending Cafe,Dining,Spending,-8.50\n\
             2025-03-19,Transfer to Card,Shopping,Spending,-150.00"
        )],
        "mappings": { "Spending": { "target": "acct-checking" } }
    });
    let plan = preview(&app, &input).await;
    let rows = plan["rows"].as_array().unwrap();
    assert_eq!(rows[0]["decision_eligible"], true, "locked 1-to-1 row: {}", rows[0]);
    assert_ne!(rows[0]["bulk_eligible"], true, "locked row keeps bulk_eligible false: {}", rows[0]);
    assert_ne!(rows[1]["decision_eligible"], true, "hidden row must not be decision_eligible: {}", rows[1]);
    assert_ne!(rows[2]["decision_eligible"], true, "split parent must not be decision_eligible: {}", rows[2]);
    assert_ne!(rows[3]["decision_eligible"], true, "pending row must not be decision_eligible: {}", rows[3]);
    assert_eq!(rows[4]["decision_eligible"], true, "transfer-paired 1-to-1 row: {}", rows[4]);
    assert_ne!(rows[4]["bulk_eligible"], true, "transfer-paired row keeps bulk_eligible false: {}", rows[4]);

    // 1b. Committing a match onto the transfer-paired row preserves transfer_pair_id & category_id
    //     even when recategorize_matches is enabled and the row is neither reviewed nor locked.
    let mut xfer_input = json!({
        "files": [csv(
            "Date,Merchant,Category,Account,Amount\n\
             2025-03-19,Transfer to Card,Shopping,Spending,-150.00"
        )],
        "mappings": { "Spending": { "target": "acct-checking" } },
        "category_mappings": { "Shopping": "cat-groceries" },
        "recategorize_matches": true
    });
    let xfer_plan = preview(&app, &xfer_input).await;
    let xfer_matched = &xfer_plan["rows"][0]["matched"];
    assert_eq!(xfer_matched["id"], "tx-xfer-out");
    xfer_input["resolutions"] = json!({
        "0": {
            "action": "match",
            "match_id": xfer_matched["id"],
            "match_revision": xfer_matched["revision"]
        }
    });
    let xfer_ready = preview(&app, &xfer_input).await;
    assert_eq!(xfer_ready["summary"]["needs_review"], 0, "{xfer_ready}");
    commit(&app, &xfer_input, &xfer_ready, StatusCode::OK).await;
    {
        let db = state.lock_db().unwrap();
        let (pair_id, cat_id, reviewed): (Option<String>, Option<String>, i64) = db
            .conn()
            .query_row(
                "SELECT transfer_pair_id, category_id, is_reviewed FROM transactions WHERE id = 'tx-xfer-out'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(pair_id.as_deref(), Some("tx-xfer-in"));
        assert_eq!(cat_id.as_deref(), Some("cat-coffee"));
        assert_eq!(reviewed, 0);
    }

    // 2. Contended pair (2 incoming rows matching same bank entry) -> decision_eligible=false.
    let contended = preview(
        &app,
        &json!({
            "files": [csv(
                "Date,Merchant,Account,Amount\n\
                 2025-03-02,Beans,Spending,-2.25\n\
                 2025-03-03,Beans,Spending,-2.25"
            )],
            "mappings": { "Spending": { "target": "acct-checking" } }
        }),
    )
    .await;
    assert!(
        contended["rows"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["decision_eligible"] != true),
        "contended rows must never be decision_eligible: {contended}"
    );

    // 2b. Manual-account attach (`input.attach`) rows must never be decision_eligible.
    let seed_manual = json!({
        "files": [csv("Date,Merchant,Account,Amount\n2025-03-02,Beans,Manual Checking,-2.25")],
        "mappings": { "Manual Checking": { "target": "new" } }
    });
    let p_seed = preview(&app, &seed_manual).await;
    commit(&app, &seed_manual, &p_seed, StatusCode::OK).await;
    let opts_attach = call(&app, "import/monarch", None, StatusCode::OK).await;
    let attach_plan = preview(
        &app,
        &json!({ "attach": { "manual_id": opts_attach["manual_ids"][0], "bank_id": "acct-checking" } }),
    )
    .await;
    assert_ne!(
        attach_plan["rows"][0]["decision_eligible"],
        true,
        "attach merge row must not be decision_eligible: {}",
        attach_plan["rows"][0]
    );

    // 2c. Draft checkpoint preserves cleared_auto_tx_rows across save & reload.
    let draft_saved = call(
        &app,
        HISTORY,
        Some(json!({
            "input": input,
            "progress": {
                "step": "transactions",
                "reviewed": {},
                "remaining": 1,
                "cleared_auto_tx_rows": [0, 4]
            }
        })),
        StatusCode::OK,
    )
    .await;
    let draft_path = format!("{HISTORY}/{}", draft_saved["id"].as_str().unwrap());
    let draft_resumed = call(&app, &draft_path, None, StatusCode::OK).await;
    assert_eq!(
        draft_resumed["progress"]["cleared_auto_tx_rows"],
        json!([0, 4]),
        "cleared_auto_tx_rows must round-trip in draft checkpoints: {draft_resumed}"
    );

    // 3. Decision endpoint advertises decision_pairs=true and max_batch_size=24, accepts 24 questions, rejects 25.
    let opts = call(&app, "import/monarch", None, StatusCode::OK).await;
    assert_eq!(opts["decision_pairs"], true);
    assert_eq!(opts["decision_review"]["max_batch_size"], 24);
    let consent = opts["decision_review"]["revision"].as_str().unwrap().to_string();

    // 3b. Decision API mock criteria: 1-day pair with shared merchant word -> "same", unrelated -> "unsure".
    let one_day_crit = call(
        &app,
        "import/monarch/decisions",
        Some(json!({
            "consent": consent,
            "questions": [
                { "kind": "pair", "monarch": "Cinemark Theatres", "hearth": "Cinemark USA", "days_apart": 1 },
                { "kind": "pair", "monarch": "Alpha Bakery", "hearth": "Beta Hardware", "days_apart": 1 }
            ]
        })),
        StatusCode::OK,
    )
    .await;
    assert_eq!(one_day_crit[0]["label"], "same", "{one_day_crit}");
    assert!(one_day_crit[0]["confidence"].as_f64().unwrap() >= 0.9, "{one_day_crit}");
    assert_eq!(one_day_crit[1]["label"], "unsure", "{one_day_crit}");

    let q24: Vec<Value> = (0..24)
        .map(|i| json!({ "kind": "pair", "monarch": format!("Shop {}", (b'a' + (i % 26) as u8) as char), "hearth": format!("Shop {}", (b'a' + (i % 26) as u8) as char), "days_apart": 1 }))
        .collect();
    let ok24 = call(
        &app,
        "import/monarch/decisions",
        Some(json!({ "consent": consent, "questions": q24 })),
        StatusCode::OK,
    )
    .await;
    assert_eq!(ok24.as_array().unwrap().len(), 24);

    let mut q25 = q24;
    q25.push(json!({ "kind": "pair", "monarch": "Extra", "hearth": "Extra", "days_apart": 1 }));
    call(
        &app,
        "import/monarch/decisions",
        Some(json!({ "consent": consent, "questions": q25 })),
        StatusCode::BAD_REQUEST,
    )
    .await;
}
