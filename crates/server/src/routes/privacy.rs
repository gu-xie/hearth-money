//! Privacy ("What Left My Server" `network_log`, `local_only_mode` toggle),
//! JSON/CSV data export, and `/api/v1/events` SSE stream.

use crate::auth::AuthUser;
use crate::db_helpers::{
    load_all_categories, load_all_rules,
    load_visible_transactions_including_hidden_accounts,
    load_visible_transactions_including_hidden_accounts_without_tags, require_admin,
    row_to_account, row_to_recurring, row_to_tag, seed_default_categories_if_empty,
};
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use axum::extract::{Query, State};
use axum::http::header::{CONTENT_DISPOSITION, CONTENT_TYPE};
use axum::http::HeaderMap;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::IntoResponse;
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use futures_util::stream::{self, Stream};
use hearth_core::privacy::{NetworkLogFilter, NetworkLogger};
use hearth_core::types::{NetworkLogEntry, NetworkPurpose, PrivacyScope};
use hearth_core::vault::SecretStore;
use serde::{Deserialize, Serialize};
use std::convert::Infallible;
use std::time::Duration;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/privacy/network-log", get(list_network_log))
        .route("/privacy/local-only", patch(set_local_only_mode))
        .route("/privacy/vault-summary", get(get_vault_summary))
        .route("/privacy/reset-vault", post(reset_vault))
        .route("/export/json", get(export_json))
        .route("/export/csv", get(export_csv))
        .route("/events", get(sse_events))
}

#[derive(Debug, Deserialize)]
struct NetworkLogQuery {
    scope: Option<PrivacyScope>,
    purpose: Option<NetworkPurpose>,
    limit: Option<usize>,
}

async fn list_network_log(
    State(state): State<AppState>,
    AuthUser(_user): AuthUser,
    Query(q): Query<NetworkLogQuery>,
) -> ApiResult<Json<Vec<NetworkLogEntry>>> {
    let db = state.lock_db()?;
    let filter = NetworkLogFilter {
        scope: q.scope,
        purpose: q.purpose,
        limit: q.limit,
    };
    let logs = NetworkLogger::list(db.conn(), &filter)?;
    Ok(Json(logs))
}

#[derive(Debug, Deserialize)]
struct SetLocalOnlyRequest {
    local_only_mode: bool,
}

#[derive(Debug, Serialize)]
struct SetLocalOnlyResponse {
    local_only_mode: bool,
}

async fn set_local_only_mode(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(req): Json<SetLocalOnlyRequest>,
) -> ApiResult<Json<SetLocalOnlyResponse>> {
    require_admin(&user)?;
    {
        let mut cfg = state
            .config
            .write()
            .map_err(|_| ApiError::internal("config lock poisoned"))?;
        cfg.privacy.local_only_mode = req.local_only_mode;
        if let Ok(serialized) = serde_json::to_string(&cfg.privacy) {
            state.vault.set("privacy.settings", &serialized)?;
        }
    }
    state.rebuild_ai_providers()?;
    state.emit_event(
        "privacy_updated",
        serde_json::json!({ "local_only_mode": req.local_only_mode }),
    );
    Ok(Json(SetLocalOnlyResponse {
        local_only_mode: req.local_only_mode,
    }))
}

#[derive(Debug, Serialize)]
struct VaultSummaryResponse {
    vault_instance_id: String,
    vault_generation: u64,
    accounts: i64,
    transactions: i64,
    connections: i64,
    rules: i64,
    monarch_imports: i64,
    saved_reports: i64,
}

async fn get_vault_summary(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> ApiResult<Json<VaultSummaryResponse>> {
    require_admin(&user)?;
    let db = state.lock_db()?;
    let conn = db.conn();
    let (accounts, transactions, connections, rules, monarch_imports, saved_reports): (
        i64,
        i64,
        i64,
        i64,
        i64,
        i64,
    ) = conn.prepare_cached(
        "SELECT
            (SELECT COUNT(*) FROM accounts),
            (SELECT COUNT(*) FROM transactions),
            (SELECT COUNT(*) FROM connections),
            (SELECT COUNT(*) FROM rules),
            (SELECT COUNT(*) FROM monarch_imports),
            (SELECT COUNT(*) FROM saved_reports)",
    )?
    .query_row([], |r| {
        Ok((
            r.get(0)?,
            r.get(1)?,
            r.get(2)?,
            r.get(3)?,
            r.get(4)?,
            r.get(5)?,
        ))
    })?;
    Ok(Json(VaultSummaryResponse {
        vault_instance_id: state.vault_instance_id().to_string(),
        vault_generation: state.vault_generation(),
        accounts,
        transactions,
        connections,
        rules,
        monarch_imports,
        saved_reports,
    }))
}

#[derive(Debug, Deserialize)]
struct ResetVaultRequest {
    confirm_phrase: String,
    acknowledge_permanent: bool,
    #[serde(default)]
    clear_ai_keys: bool,
    #[serde(default)]
    expected_vault_instance_id: Option<String>,
    #[serde(default)]
    expected_vault_generation: Option<u64>,
}

#[derive(Debug, Serialize)]
struct ResetVaultResponse {
    reset: bool,
    wiped_accounts: i64,
    wiped_transactions: i64,
    wiped_connections: i64,
    wiped_imports: i64,
    cleared_ai_keys: bool,
}

async fn reset_vault(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(req): Json<ResetVaultRequest>,
) -> ApiResult<Json<ResetVaultResponse>> {
    require_admin(&user)?;
    if !req.acknowledge_permanent || req.confirm_phrase != "RESET VAULT" {
        return Err(ApiError::bad_request(
            "Explicit confirmation required: set acknowledge_permanent=true and exact confirm_phrase=\"RESET VAULT\".",
        ));
    }
    let expected_instance_id = req
        .expected_vault_instance_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            ApiError::bad_request(
                "Reset confirmation must include expected_vault_instance_id and expected_vault_generation from vault-summary.",
            )
        })?;
    let expected_generation = req.expected_vault_generation.ok_or_else(|| {
        ApiError::bad_request(
            "Reset confirmation must include expected_vault_instance_id and expected_vault_generation from vault-summary.",
        )
    })?;

    let (wiped_accounts, wiped_transactions, wiped_connections, wiped_imports) = {
        let mut db = state.lock_db()?;
        let tx = db.conn_mut().transaction()?;
        use rusqlite::OptionalExtension;
        let live_instance_id: String = tx.query_row(
            "SELECT value FROM vault_state WHERE key = 'vault_instance_id'",
            [],
            |r| r.get(0),
        )?;
        let live_generation: u64 = tx
            .query_row(
                "SELECT value FROM vault_state WHERE key = 'vault_generation'",
                [],
                |r| r.get::<_, String>(0),
            )
            .optional()?
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        if live_instance_id != expected_instance_id || live_generation != expected_generation {
            return Err(ApiError::conflict(
                "The target vault changed or was already reset since confirmation opened. Reload vault summary and confirm again.",
            ));
        }
        let count_in = |table: &str| -> ApiResult<i64> {
            let sql = format!("SELECT COUNT(*) FROM {table}");
            Ok(tx.query_row(&sql, [], |r| r.get(0))?)
        };
        let accts = count_in("accounts")?;
        let txs = count_in("transactions")?;
        let conns = count_in("connections")?;
        let imports = count_in("monarch_imports")?;

        tx.execute_batch(
            "DELETE FROM monarch_statement_merchants;
             DELETE FROM monarch_import_changes;
             DELETE FROM monarch_import_files;
             DELETE FROM monarch_imports;
             DELETE FROM monarch_pending_history;
             DELETE FROM monarch_manual_accounts;
             DELETE FROM monarch_transaction_links;
             DELETE FROM monarch_account_links;
             DELETE FROM asset_links;
             DELETE FROM privacy_marker_aliases;
             DELETE FROM connection_account_links;
             DELETE FROM account_provider_aliases;
             DELETE FROM statement_promoted_pending;
             DELETE FROM transaction_tags;
             UPDATE transactions SET transfer_pair_id = NULL, parent_transaction_id = NULL;
             DELETE FROM transactions;
             DELETE FROM account_balances;
             DELETE FROM accounts;
             DELETE FROM connections;
             DELETE FROM recurring_series;
             DELETE FROM rules;
             DELETE FROM category_baselines;
             DELETE FROM saved_reports;
             DELETE FROM tags;
             DELETE FROM op_log;
             DELETE FROM network_log;
             DELETE FROM categories;
             DELETE FROM secrets WHERE key LIKE 'connector.%' OR key LIKE 'plaid.byo.%' OR key LIKE 'assets.%';
             INSERT INTO transactions_fts(transactions_fts) VALUES('rebuild');",
        )?;
        if req.clear_ai_keys {
            tx.execute("DELETE FROM secrets WHERE key LIKE 'ai.%'", [])?;
        }
        seed_default_categories_if_empty(&tx)?;
        // Persist the incremented vault generation inside the reset transaction so stale
        // pre-reset Managed Plaid exchanges stay rejected even across a vault restart.
        tx.execute(
            "INSERT INTO vault_state (key, value) VALUES ('vault_generation', '1')
             ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)",
            [],
        )?;
        let next_gen: u64 = tx
            .query_row(
                "SELECT value FROM vault_state WHERE key = 'vault_generation'",
                [],
                |r| r.get::<_, String>(0),
            )?
            .parse::<u64>()
            .unwrap_or_else(|_| state.vault_generation() + 1);
        tx.commit()?;
        // Clear cached Plaid BYO flag and update in-memory vault generation while still holding
        // the DB lock so concurrent update_plaid_config / claim_simplefin / exchange_plaid_token /
        // categorization workflows stay strictly ordered with this reset.
        state.set_plaid_byo_configured(false);
        if let Ok(mut cache) = state.monarch_source_cache.lock() {
            cache.clear();
        }
        state.set_vault_generation(next_gen);
        (accts, txs, conns, imports)
    };

    if req.clear_ai_keys {
        if let Ok(mut cfg) = state.config.write() {
            cfg.ai = hearth_core::config::AiConfig::default();
        }
        state.rebuild_ai_providers()?;
    }

    // Emit a minimal household refresh event without private totals; detailed counts
    // stay strictly in the admin-only HTTP response below.
    state.emit_event("vault_reset", serde_json::json!({ "reset": true }));

    Ok(Json(ResetVaultResponse {
        reset: true,
        wiped_accounts,
        wiped_transactions,
        wiped_connections,
        wiped_imports,
        cleared_ai_keys: req.clear_ai_keys,
    }))
}

async fn export_json(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> ApiResult<impl IntoResponse> {
    let (accounts, categories, tags, transactions, rules, recurring) = {
        let db = state.lock_db()?;
        let conn = db.conn();

        let mut acct_stmt = conn.prepare(
            "SELECT id, connection_id, owner_user_id, visibility, external_id, name, mask,
                    institution_name, account_type, account_subtype, currency,
                    current_balance_cents, available_balance_cents, is_manual, is_hidden,
                    created_at, updated_at, is_name_custom, provider_name
             FROM accounts
             WHERE visibility = 'shared' OR owner_user_id = ?1",
        )?;
        let accounts = acct_stmt
            .query_map([&user.id], row_to_account)?
            .collect::<Result<Vec<_>, _>>()?;

        let categories = load_all_categories(conn)?;
        let mut tag_stmt = conn.prepare("SELECT id, name, color FROM tags ORDER BY name ASC")?;
        let tags = tag_stmt
            .query_map([], row_to_tag)?
            .collect::<Result<Vec<_>, _>>()?;
        let transactions = load_visible_transactions_including_hidden_accounts(conn, &user.id)?;
        let rules = load_all_rules(conn)?;
        let mut rec_stmt = conn.prepare(
            "SELECT r.id, r.merchant_name, r.category_id, r.account_id, r.cadence,
                    r.expected_amount_cents, r.last_amount_cents, r.next_expected_date,
                    r.status, r.price_change_pct, r.created_at, r.updated_at
             FROM recurring_series r
             LEFT JOIN accounts a ON a.id = r.account_id
             WHERE r.account_id IS NULL OR a.visibility = 'shared' OR a.owner_user_id = ?1",
        )?;
        let recurring = rec_stmt
            .query_map([&user.id], row_to_recurring)?
            .collect::<Result<Vec<_>, _>>()?;

        (accounts, categories, tags, transactions, rules, recurring)
    };
    let payload = serde_json::to_string_pretty(&serde_json::json!({
        "exported_at": chrono::Utc::now().to_rfc3339(),
        "user": user,
        "accounts": accounts,
        "categories": categories,
        "tags": tags,
        "transactions": transactions,
        "rules": rules,
        "recurring": recurring,
    }))?;

    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, "application/json; charset=utf-8".parse().unwrap());
    headers.insert(
        CONTENT_DISPOSITION,
        "attachment; filename=\"hearth-export.json\"".parse().unwrap(),
    );
    Ok((headers, payload))
}

fn neutralize_csv_cell(value: &str) -> std::borrow::Cow<'_, str> {
    let trimmed = value.trim_start_matches([' ', '\t', '\r', '\n']);
    let dangerous = |s: &str| {
        s.chars()
            .next()
            .is_some_and(|c| matches!(c, '=' | '+' | '-' | '@' | '\t' | '\r'))
    };
    if dangerous(value) || dangerous(trimmed) {
        std::borrow::Cow::Owned(format!("'{value}"))
    } else {
        std::borrow::Cow::Borrowed(value)
    }
}

async fn export_csv(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> ApiResult<impl IntoResponse> {
    let (cat_map, acct_map, txs) = {
        let db = state.lock_db()?;
        let conn = db.conn();
        let categories = load_all_categories(conn)?;
        let cat_map: std::collections::HashMap<String, String> = categories
            .into_iter()
            .map(|c| (c.id, c.name))
            .collect();

        let mut acct_stmt = conn.prepare(
            "SELECT id, name FROM accounts WHERE visibility = 'shared' OR owner_user_id = ?1",
        )?;
        let acct_map: std::collections::HashMap<String, String> = acct_stmt
            .query_map([&user.id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?
            .collect::<Result<std::collections::HashMap<_, _>, _>>()?;

        let txs =
            load_visible_transactions_including_hidden_accounts_without_tags(conn, &user.id)?;
        (cat_map, acct_map, txs)
    };
    let csv_body = {
        let mut wtr = csv::Writer::from_writer(Vec::new());
        wtr.write_record([
            "Date",
            "Merchant",
            "Category",
            "Account",
            "Original Statement",
            "Notes",
            "Amount",
            "Pending",
            "Reviewed",
        ])
        .map_err(|e| ApiError::internal(format!("csv header error: {e}")))?;

        for tx in txs {
            if tx.is_hidden {
                continue;
            }
            let cat_name = tx
                .category_id
                .as_deref()
                .and_then(|id| cat_map.get(id))
                .cloned()
                .unwrap_or_default();
            let acct_name = acct_map
                .get(&tx.account_id)
                .cloned()
                .unwrap_or_else(|| tx.account_id.clone());
            let sign = if tx.amount_cents < 0 { "-" } else { "" };
            let abs = tx.amount_cents.unsigned_abs();
            let amount_str = format!("{sign}{}.{:02}", abs / 100, abs % 100);

            let posted_date = neutralize_csv_cell(&tx.posted_date);
            let merchant = neutralize_csv_cell(&tx.merchant_name);
            let category = neutralize_csv_cell(&cat_name);
            let account = neutralize_csv_cell(&acct_name);
            let raw_name = neutralize_csv_cell(&tx.raw_name);
            let notes = neutralize_csv_cell(&tx.notes);

            wtr.write_record([
                posted_date.as_ref(),
                merchant.as_ref(),
                category.as_ref(),
                account.as_ref(),
                raw_name.as_ref(),
                notes.as_ref(),
                amount_str.as_str(),
                if tx.is_pending { "true" } else { "false" },
                if tx.is_reviewed { "true" } else { "false" },
            ])
            .map_err(|e| ApiError::internal(format!("csv write error: {e}")))?;
        }

        let bytes = wtr
            .into_inner()
            .map_err(|e| ApiError::internal(format!("csv flush error: {e}")))?;
        String::from_utf8(bytes)
            .map_err(|e| ApiError::internal(format!("csv utf8 error: {e}")))?
    };

    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, "text/csv; charset=utf-8".parse().unwrap());
    headers.insert(
        CONTENT_DISPOSITION,
        "attachment; filename=\"hearth-transactions.csv\""
            .parse()
            .unwrap(),
    );
    Ok((headers, csv_body))
}

async fn sse_events(
    State(state): State<AppState>,
    AuthUser(_user): AuthUser,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let rx = state.events_tx.subscribe();
    let stream = stream::unfold(rx, |mut rx| async move {
        loop {
            match rx.recv().await {
                Ok(ev) => {
                    let payload =
                        serde_json::to_string(&ev.data).unwrap_or_else(|_| "{}".to_string());
                    return Some((Ok(Event::default().event(ev.event).data(payload)), rx));
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => return None,
            }
        }
    });
    Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("keep-alive"),
    )
}
