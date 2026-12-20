//! Dated asset values and linked debts through the real, isolated SQLCipher router.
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
    let app = build_router(state.clone());
    (state, app)
}

async fn request(
    app: &Router,
    method: &str,
    path: &str,
    body: Value,
    expected: StatusCode,
) -> Value {
    let req = Request::builder()
        .method(method)
        .uri(format!("/api/v1/{path}"))
        .header("content-type", "application/json")
        .body(if body.is_null() {
            Body::empty()
        } else {
            Body::from(body.to_string())
        })
        .unwrap();
    let response = app.clone().oneshot(req).await.unwrap();
    let code = response.status();
    let bytes = to_bytes(response.into_body(), 1_048_576).await.unwrap();
    assert_eq!(
        code,
        expected,
        "{path}: {}",
        String::from_utf8_lossy(&bytes[..bytes.len().min(256)])
    );
    if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    }
}

async fn get(app: &Router, path: &str) -> Value {
    request(app, "GET", path, Value::Null, StatusCode::OK).await
}
async fn save(app: &Router, data: &Value, expected: StatusCode) -> Value {
    request(app, "POST", "accounts/assets", data.clone(), expected).await
}
fn home() -> Value {
    json!({"name":"Maple house","kind":"real_estate","reference":"5678","visibility":"shared",
           "loan_id":"acct-mortgage","valuation":{"as_of_date":"2024-05-03","value_cents":51000000}})
}
fn update(input: &mut Value, asset: &Value) {
    input["id"] = asset["id"].clone();
    input["expected_updated_at"] = asset["updated_at"].clone();
}

#[tokio::test]
async fn dated_values_are_atomic_and_an_existing_loan_is_never_counted_twice() {
    let (_state, app) = fixture();
    let net = |data: Value| {
        data.as_array().unwrap().last().unwrap()["net_worth_cents"]
            .as_i64()
            .unwrap()
    };
    let before = net(get(&app, "accounts/net-worth").await);
    let mut input = home();
    let asset = save(&app, &input, StatusCode::OK).await;
    let path = format!("accounts/assets/{}", asset["id"].as_str().unwrap());
    assert_eq!(asset["account_subtype"], "real_estate");
    assert!(!asset.to_string().contains("5678"));
    assert_eq!(
        net(get(&app, "accounts/net-worth").await) - before,
        51000000
    );
    let summary = get(&app, "accounts/assets").await;
    assert_eq!(summary["assets"][0]["loan_id"], "acct-mortgage");
    assert_eq!(summary["assets"][0]["source"], "manual");
    assert!(!summary.to_string().contains("5678"));
    let details = get(&app, &path).await;
    assert_eq!(details["reference"], "5678");

    update(&mut input, &asset);
    input["valuation"] = json!({"as_of_date":"2023-01-01","value_cents":39000000});
    let backfill = save(&app, &input, StatusCode::OK).await;
    assert_eq!(backfill["current_balance_cents"], 51000000);
    save(&app, &input, StatusCode::CONFLICT).await; // stale tab
    update(&mut input, &backfill);
    input["name"] = json!("Should roll back");
    input["valuation"] = json!({"as_of_date":"2024-05-03","value_cents":52345678});
    save(&app, &input, StatusCode::CONFLICT).await;
    assert_eq!(get(&app, &path).await["account"]["name"], "Maple house");
    input["valuation"]["replace_cents"] = json!(1);
    save(&app, &input, StatusCode::CONFLICT).await;
    input["valuation"]["replace_cents"] = json!(51000000);
    input["name"] = json!("Maple house");
    let corrected = save(&app, &input, StatusCode::OK).await;
    assert_eq!(corrected["current_balance_cents"], 52345678);
    update(&mut input, &corrected);
    input["valuation"] = Value::Null;
    input["reference"] = Value::Null;
    save(&app, &input, StatusCode::OK).await;
    let result = get(&app, &path).await;
    assert_eq!(result["reference"], Value::Null);
    assert_eq!(result["history"].as_array().unwrap().len(), 2);
    assert_eq!(result["history"][1]["value_cents"], 39000000);
    assert_eq!(
        net(get(&app, "accounts/net-worth").await) - before,
        52345678
    );
    request(
        &app,
        "PATCH",
        "accounts/acct-mortgage",
        json!({"visibility":"private"}),
        StatusCode::OK,
    )
    .await;
    assert!(get(&app, &path).await["loan_id"].is_null());
}

#[tokio::test]
async fn ownership_visibility_and_provider_identifiers_are_independent() {
    let (state, app) = fixture();
    let mut first = home();
    let asset = save(&app, &first, StatusCode::OK).await;
    let path = format!("accounts/assets/{}", asset["id"].as_str().unwrap());
    first["name"] = json!("Other name");
    first["loan_id"] = Value::Null;
    save(&app, &first, StatusCode::CONFLICT).await; // same property ID, different name
    first["loan_id"] = json!("acct-mortgage");
    first["reference"] = Value::Null;
    save(&app, &first, StatusCode::CONFLICT).await; // loan already in use
    first["visibility"] = json!("private");
    save(&app, &first, StatusCode::CONFLICT).await;
    first["loan_id"] = Value::Null;
    first["kind"] = json!("vehicle");
    first["name"] = json!("Weekend car");
    first["reference"] = json!("testcar0000000000");
    let car = save(&app, &first, StatusCode::OK).await;
    let car_path = format!("accounts/assets/{}", car["id"].as_str().unwrap());
    assert_eq!(get(&app, &car_path).await["reference"], "TESTCAR0000000000");

    *state.demo_active_user_id.write().unwrap() = "user-sam".to_string();
    let index = get(&app, "accounts/assets").await;
    assert_eq!(index["assets"].as_array().unwrap().len(), 1);
    let shared = get(&app, &path).await;
    assert_eq!(shared["history"][0]["value_cents"], 51000000);
    assert!(shared["reference"].is_null());
    request(&app, "GET", &car_path, Value::Null, StatusCode::NOT_FOUND).await;
    update(&mut first, &car);
    save(&app, &first, StatusCode::NOT_FOUND).await;
    update(&mut first, &asset);
    save(&app, &first, StatusCode::FORBIDDEN).await;
    request(
        &app,
        "PATCH",
        &format!("accounts/{}", asset["id"].as_str().unwrap()),
        json!({"current_balance_cents":-5}),
        StatusCode::FORBIDDEN,
    )
    .await;
}

#[tokio::test]
async fn invalid_assets_and_offline_lookups_never_change_the_ledger_or_contact_a_provider() {
    let (state, app) = fixture();
    state
        .lock_db()
        .unwrap()
        .conn()
        .execute("DELETE FROM network_log", [])
        .unwrap();
    for invalid in [
        json!({"value_cents":-50,"as_of_date":"2025-02-01"}),
        json!({"value_cents":100,"as_of_date":"2025-02-30"}),
        json!({"value_cents":100,"as_of_date":"2999-01-01"}),
        json!({"value_cents":100,"as_of_date":"2025-02-01","provider":"vinaudit"}),
        Value::Null,
    ] {
        let mut input = home();
        input["valuation"] = invalid;
        save(&app, &input, StatusCode::BAD_REQUEST).await;
    }
    for bad in ["0", "01", "12x", "https://unrelated.invalid/123"] {
        let mut input = home();
        input["reference"] = json!(bad);
        save(&app, &input, StatusCode::BAD_REQUEST).await;
    }
    let mut input = home();
    input["id"] = json!("acct-checking");
    save(&app, &input, StatusCode::NOT_FOUND).await;
    assert_eq!(get(&app, "accounts/assets").await["assets"], json!([]));
    request(
        &app,
        "POST",
        "accounts/assets/access",
        json!({"action":"save","provider":"zillow","api_key":"fixture"}),
        StatusCode::FORBIDDEN,
    )
    .await;
    request(
        &app,
        "POST",
        "accounts/assets/estimate",
        json!({"provider":"zillow","reference":"5678"}),
        StatusCode::FORBIDDEN,
    )
    .await;
    assert_eq!(
        state
            .lock_db()
            .unwrap()
            .conn()
            .query_row("SELECT count(*) FROM network_log", [], |r| r
                .get::<_, i64>(0))
            .unwrap(),
        0
    );
}

#[tokio::test]
async fn a_monarch_replay_never_replaces_a_manually_reviewed_valuation() {
    let (_, app) = fixture();
    let asset = save(&app, &home(), StatusCode::OK).await;
    let path = format!("accounts/assets/{}", asset["id"].as_str().unwrap());
    let input = json!({"files":[{"name":"history.csv","content":
        "Account,Date,Balance\nMaple house,2023-03-04,400000\nMaple house,2024-05-03,525000"}],
        "mappings":{"Maple house":{"target":asset["id"],"replace_imported_balances":true}}});
    for added in [1, 0] {
        let plan = request(
            &app,
            "POST",
            "import/monarch/preview",
            input.clone(),
            StatusCode::OK,
        )
        .await;
        assert_eq!(plan["summary"]["balance_new"], added);
        assert_eq!(plan["summary"]["balance_replaced"], 0);
        assert_eq!(plan["balance_conflicts"][0]["source"], "manual");
        if added > 0 {
            request(
                &app,
                "POST",
                "import/monarch/commit",
                json!({"input":input,"revision":plan["revision"]}),
                StatusCode::OK,
            )
            .await;
        }
    }
    let details = get(&app, &path).await;
    assert_eq!(details["history"][0]["value_cents"], 51000000);
    assert_eq!(details["history"][1]["source"], "monarch_import");
    assert_eq!(details["account"]["current_balance_cents"], 51000000);
}

#[tokio::test]
async fn an_asset_cannot_be_edited_by_another_member_through_the_importer() {
    let (state, app) = fixture();
    let asset = save(&app, &home(), StatusCode::OK).await;
    *state.demo_active_user_id.write().unwrap() = "user-sam".into();
    let input = json!({"files":[{"name":"property.csv","content":"Date,Account,Balance\n2025-02-02,Maple house,90000"}],
        "mappings":{"Maple house":{"target":asset["id"]}}});
    let plan = request(
        &app,
        "POST",
        "import/monarch/preview",
        input.clone(),
        StatusCode::OK,
    )
    .await;
    assert!(plan["accounts"][0]["issues"][0]
        .as_str()
        .unwrap()
        .contains("Only the owner"));
    request(
        &app,
        "POST",
        "import/monarch/commit",
        json!({"input":input,"revision":plan["revision"]}),
        StatusCode::BAD_REQUEST,
    )
    .await;
    let path = format!("accounts/assets/{}", asset["id"].as_str().unwrap());
    assert_eq!(
        get(&app, &path).await["history"].as_array().unwrap().len(),
        1
    );
}

#[tokio::test]
async fn converting_an_older_property_keeps_its_balance_and_does_not_create_another_account() {
    let (_, app) = fixture();
    let old=request(&app,"POST","accounts",json!({
        "name":"Original","institution_name":"Manual","account_type":"other","current_balance_cents":70000
    }),StatusCode::OK).await;
    let mut input = json!({"kind":"valuable","name":"Original","visibility":"shared"});
    update(&mut input, &old);
    let saved = save(&app, &input, StatusCode::OK).await;
    assert_eq!(saved["id"], old["id"]);
    assert_eq!(saved["current_balance_cents"], 70000);
    let id = old["id"].as_str().unwrap();
    let history = get(&app, &format!("accounts/assets/{id}")).await;
    assert_eq!(history["history"].as_array().unwrap().len(), 1);
    request(
        &app,
        "PATCH",
        &format!("accounts/{id}"),
        json!({"current_balance_cents":-200}),
        StatusCode::BAD_REQUEST,
    )
    .await;
    request(
        &app,
        "DELETE",
        &format!("accounts/{id}"),
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(get(&app, "accounts/assets").await["assets"], json!([]));
}

#[tokio::test]
async fn duplicate_names_require_confirmation_and_references_cannot_be_reused() {
    let (_, app) = fixture();
    let mut data = home();
    save(&app, &data, StatusCode::OK).await;
    data["name"] = json!(" MAPLE HOUSE ");
    data["loan_id"] = Value::Null;
    data["reference"] = Value::Null;
    save(&app, &data, StatusCode::CONFLICT).await;
    data["confirm_separate"] = json!(true);
    data["reference"] = json!("5678");
    save(&app, &data, StatusCode::CONFLICT).await;
    data["reference"] = json!("5070");
    save(&app, &data, StatusCode::OK).await;
    assert_eq!(
        get(&app, "accounts/assets").await["assets"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

#[tokio::test]
async fn seeded_backfills_stale_edits_and_corrections_preserve_each_day_and_current_value() {
    use rand::{rngs::StdRng, Rng, SeedableRng};
    use std::collections::BTreeMap;
    let (_, app) = fixture();
    let mut rng = StdRng::seed_from_u64(0x4153_5345_5453);
    let mut data = home();
    let mut account = save(&app, &data, StatusCode::OK).await;
    let path = format!("accounts/assets/{}", account["id"].as_str().unwrap());
    let mut expected = BTreeMap::from([("2024-05-03".to_string(), 51_000_000_i64)]);
    for _ in 0..96 {
        update(&mut data, &account);
        let date = format!("2024-{:02}-03", rng.gen_range(1..=12));
        let previous = expected.get(&date).copied();
        let value = if rng.gen_bool(0.2) {
            previous.unwrap_or(0)
        } else {
            rng.gen_range(0..=60_000_000)
        };
        data["valuation"] = json!({"value_cents":value,"as_of_date":date,"replace_cents":previous});
        match rng.gen_range(0..5) {
            0 => {
                data["expected_updated_at"] = json!("obsolete");
                save(&app, &data, StatusCode::CONFLICT).await;
            }
            1 if previous != Some(value) => {
                data["valuation"]["replace_cents"] = json!(99_000_000);
                save(&app, &data, StatusCode::CONFLICT).await;
            }
            _ => {
                account = save(&app, &data, StatusCode::OK).await;
                expected.insert(date, value);
            }
        }
        let actual = get(&app, &path).await;
        let history = actual["history"].as_array().unwrap();
        assert_eq!(history.len(), expected.len());
        for (row, (date, cents)) in history.iter().zip(expected.iter().rev()) {
            assert_eq!(row["as_of_date"], *date);
            assert_eq!(row["value_cents"], *cents);
        }
        assert_eq!(
            actual["account"]["current_balance_cents"],
            *expected.last_key_value().unwrap().1
        );
        assert_eq!(actual["account"]["updated_at"], account["updated_at"]);
    }
}
