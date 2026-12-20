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
    purge(&app, &batch, Some(&p["revision"]), StatusCode::CONFLICT).await;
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
    oversized["questions"] = json!(vec![req["questions"][0].clone(); 9]);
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
