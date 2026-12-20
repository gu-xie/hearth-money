//! CSV, OFX/QFX, QIF, and Monarch Money import preview & commit endpoints,
//! plus 1-click Monarch sample fixture endpoint.

mod monarch;

use crate::auth::AuthUser;
use crate::db_helpers::load_all_categories;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use axum::extract::State;
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::Utc;
use hearth_connectors::import::{parse_csv, parse_ofx, parse_qif, CsvPreset};
use hearth_connectors::monarch::{SAMPLE_MONARCH_BALANCES_CSV, SAMPLE_MONARCH_TRANSACTIONS_CSV};
use hearth_connectors::reconcile::{
    apply_reconciliation_to_db, load_account_transactions, plan_reconciliation, ReconcileAction,
    ReconcileConfig,
};
use hearth_connectors::ConnectorTransaction;
use hearth_core::types::{AccountType, AccountVisibility};
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap};
use uuid::Uuid;

pub fn router() -> Router<AppState> {
    Router::new()
        .merge(monarch::router())
        .route("/import/preview", post(preview_import))
        .route("/import/commit", post(commit_import))
        .route(
            "/import/monarch-sample",
            get(get_monarch_sample).post(commit_monarch_sample),
        )
        .layer(axum::extract::DefaultBodyLimit::max(16 * 1024 * 1024))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WireImportFormat {
    MonarchCsv,
    Csv,
    Ofx,
    Qfx,
    Qif,
}

#[derive(Debug, Deserialize)]
struct ImportPreviewRequest {
    content: String,
    #[serde(default = "default_monarch")]
    format: WireImportFormat,
}

fn default_monarch() -> WireImportFormat {
    WireImportFormat::MonarchCsv
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportPreviewRow {
    pub row_index: usize,
    pub posted_date: String,
    pub merchant_name: String,
    pub category_name: String,
    pub account_name: String,
    pub amount_cents: i64,
    pub tags: Vec<String>,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportPreviewResponse {
    pub format: WireImportFormat,
    pub total_rows: usize,
    pub new_rows: usize,
    pub duplicate_rows: usize,
    pub missing_categories: Vec<String>,
    pub rows: Vec<ImportPreviewRow>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    monarch: Option<monarch::CommitRequest>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    blockers: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportCommitResponse {
    pub imported_count: usize,
    pub skipped_duplicates: usize,
    pub created_categories: Vec<String>,
}

async fn preview_import(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(req): Json<ImportPreviewRequest>,
) -> ApiResult<Json<ImportPreviewResponse>> {
    if req.content.trim().is_empty() {
        return Err(ApiError::bad_request("import content must not be empty"));
    }

    let parsed_txs: Vec<ConnectorTransaction> = match req.format {
        WireImportFormat::MonarchCsv => {
            let input = monarch::MigrationInput::from_files(vec![monarch::SourceFile {
                name: "Monarch CSV".into(),
                content: req.content,
                account: None,
            }]);
            let plan = monarch::prepare(&state, &user.id, &input)?;
            let mut blockers = plan.blockers;
            if plan.summary.needs_review != 0 {
                blockers
                    .push("Open the guided Monarch importer to review possible duplicates.".into());
            }
            let rows = plan
                .rows
                .into_iter()
                .map(|row| ImportPreviewRow {
                    row_index: row.row_index,
                    posted_date: row.posted_date,
                    merchant_name: row.merchant_name,
                    category_name: row.category_name,
                    account_name: row.account_name,
                    amount_cents: row.amount_cents,
                    tags: row.tags,
                    status: match row.status {
                        "new" | "review" | "excluded" => row.status,
                        _ => "duplicate",
                    }
                    .into(),
                    reason: Some(row.reason.into()),
                })
                .collect::<Vec<_>>();
            return Ok(Json(ImportPreviewResponse {
                format: req.format,
                total_rows: rows.len(),
                new_rows: plan.summary.new_rows,
                duplicate_rows: plan.summary.matched_rows + plan.summary.repeated_rows,
                missing_categories: plan.created_categories,
                rows,
                blockers,
                warnings: plan.warnings,
                monarch: Some(monarch::CommitRequest {
                    input,
                    revision: plan.revision,
                    draft: None,
                }),
            }));
        }
        WireImportFormat::Csv => {
            parse_csv(req.content.as_bytes(), &CsvPreset::Auto, "Imported CSV")?.transactions
        }
        WireImportFormat::Ofx | WireImportFormat::Qfx => {
            parse_ofx(req.content.as_bytes(), "Imported OFX")?.transactions
        }
        WireImportFormat::Qif => parse_qif(req.content.as_bytes(), "Imported QIF")?.transactions,
    };

    let db = state.lock_db()?;
    let conn = db.conn();

    // Load existing categories (case-insensitive set).
    let existing_cats: BTreeSet<String> = load_all_categories(conn)?
        .into_iter()
        .map(|c| c.name.to_ascii_lowercase())
        .collect();

    // Map account name (lowercased) -> account_id for visible accounts.
    let mut acct_stmt = conn.prepare(
        "SELECT id, lower(name) FROM accounts
         WHERE visibility = 'shared' OR owner_user_id = ?1",
    )?;
    let acct_map: HashMap<String, String> = acct_stmt
        .query_map([&user.id], |r| {
            Ok((r.get::<_, String>(1)?, r.get::<_, String>(0)?))
        })?
        .collect::<Result<HashMap<_, _>, _>>()?;

    // H100: Group incoming transactions by resolved account_id and plan reconciliation ONCE per
    // account with 1-to-1 assignments so duplicate multiplicity in preview matches commit_import.
    let rec_cfg = ReconcileConfig::default();

    let mut missing_cats_set: BTreeSet<String> = BTreeSet::new();
    let mut row_meta: Vec<(String, String)> = Vec::with_capacity(parsed_txs.len());
    let mut grouped_by_acct: HashMap<String, Vec<(usize, ConnectorTransaction)>> = HashMap::new();

    for (idx, tx) in parsed_txs.iter().enumerate() {
        let acct_name = if tx.account_external_id.trim().is_empty() {
            "Imported Account".to_string()
        } else {
            tx.account_external_id.clone()
        };
        let cat_name = tx
            .category_hint
            .clone()
            .unwrap_or_else(|| "Uncategorized".to_string());
        if !cat_name.is_empty()
            && cat_name != "Uncategorized"
            && !existing_cats.contains(&cat_name.to_ascii_lowercase())
        {
            missing_cats_set.insert(cat_name.clone());
        }
        if let Some(acct_id) = acct_map.get(&acct_name.to_ascii_lowercase()) {
            let mut preview_tx = tx.clone();
            preview_tx.external_id = None;
            grouped_by_acct
                .entry(acct_id.clone())
                .or_default()
                .push((idx, preview_tx));
        }
        row_meta.push((acct_name, cat_name));
    }

    let mut row_status: Vec<(String, Option<String>)> =
        vec![("new".to_string(), None); parsed_txs.len()];
    for (acct_id, items) in grouped_by_acct {
        let existing = load_account_transactions(conn, &acct_id).unwrap_or_default();
        let batch: Vec<ConnectorTransaction> = items.iter().map(|(_, t)| t.clone()).collect();
        let plan = plan_reconciliation(&acct_id, &existing, &batch, &rec_cfg);
        for ((row_idx, _), decision) in items.into_iter().zip(plan.decisions) {
            row_status[row_idx] = match decision.action {
                ReconcileAction::SkipDuplicate { stage, .. } => (
                    "duplicate".to_string(),
                    Some(format!("Matched existing transaction ({stage:?})")),
                ),
                ReconcileAction::PromotePending { .. } => (
                    "pending_match".to_string(),
                    Some("Will promote pending charge to posted".to_string()),
                ),
                ReconcileAction::UpdateInPlace { .. } => (
                    "duplicate".to_string(),
                    Some("Exact external ID already imported".to_string()),
                ),
                ReconcileAction::Insert { .. } => ("new".to_string(), None),
            };
        }
    }

    let mut rows = Vec::with_capacity(parsed_txs.len());
    let mut new_rows = 0usize;
    let mut duplicate_rows = 0usize;

    for (idx, ((tx, (acct_name, cat_name)), (status, reason))) in parsed_txs
        .iter()
        .zip(row_meta)
        .zip(row_status)
        .enumerate()
    {
        if status == "duplicate" {
            duplicate_rows += 1;
        } else {
            new_rows += 1;
        }

        rows.push(ImportPreviewRow {
            row_index: idx,
            posted_date: tx.posted_date.clone(),
            merchant_name: tx.merchant_name.clone(),
            category_name: cat_name,
            account_name: acct_name,
            amount_cents: tx.amount_cents,
            tags: tx.tags.clone(),
            status,
            reason,
        });
    }

    Ok(Json(ImportPreviewResponse {
        format: req.format,
        total_rows: rows.len(),
        new_rows,
        duplicate_rows,
        missing_categories: missing_cats_set.into_iter().collect(),
        monarch: None,
        blockers: vec![],
        warnings: vec![],
        rows,
    }))
}

async fn commit_import(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(preview): Json<ImportPreviewResponse>,
) -> ApiResult<Json<ImportCommitResponse>> {
    if preview.format == WireImportFormat::MonarchCsv {
        let req = preview.monarch.ok_or_else(|| {
            ApiError::bad_request("Preview the Monarch export again before importing.")
        })?;
        return Ok(Json(legacy_summary(monarch::save(&state, &user.id, &req)?)));
    }
    let db = state.lock_db()?;
    let conn = db.conn();
    let now = Utc::now().to_rfc3339();

    // 1. Create missing categories.
    let mut created_categories = Vec::new();
    let mut cat_id_by_lower: HashMap<String, String> = load_all_categories(conn)?
        .into_iter()
        .map(|c| (c.name.to_ascii_lowercase(), c.id))
        .collect();

    for cat_name in &preview.missing_categories {
        let trimmed = cat_name.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("uncategorized") {
            continue;
        }
        let lower = trimmed.to_ascii_lowercase();
        if let std::collections::hash_map::Entry::Vacant(e) = cat_id_by_lower.entry(lower) {
            let id = format!("cat-{}", Uuid::new_v4());
            conn.execute(
                "INSERT INTO categories (id, group_name, name, icon, color, is_income, is_transfer, is_system, sort_order)
                 VALUES (?1, 'Imported', ?2, 'tag', '#7b889e', 0, 0, 0, 200)",
                rusqlite::params![id, trimmed],
            )?;
            e.insert(id);
            created_categories.push(trimmed.to_string());
        }
    }

    // 2. Group rows by account_name and resolve/create local accounts.
    // H100: Keep duplicate rows belonging to existing accounts in the per-account reconciliation
    // batch so 1-to-1 duplicate multiplicity matches preview (e.g., 2 identical OFX rows against
    // 1 existing purchase consume the 1 existing row and still insert the 2nd purchase).
    let mut by_acct_id: HashMap<String, Vec<(ConnectorTransaction, Option<String>, bool)>> =
        HashMap::new();
    let mut skipped_duplicates = 0usize;

    for row in &preview.rows {
        let is_preview_dup = row.status == "duplicate";
        let acct_name = if row.account_name.trim().is_empty() {
            "Imported Account".to_string()
        } else {
            row.account_name.trim().to_string()
        };

        let existing_acct_id: Option<String> = conn
            .query_row(
                "SELECT id FROM accounts
                 WHERE lower(name) = lower(?1) AND (visibility = 'shared' OR owner_user_id = ?2)
                 LIMIT 1",
                rusqlite::params![&acct_name, &user.id],
                |r| r.get(0),
            )
            .optional()?;

        let acct_id = if let Some(id) = existing_acct_id {
            id
        } else if is_preview_dup {
            skipped_duplicates += 1;
            continue;
        } else {
            let id = format!("acct-{}", Uuid::new_v4());
            conn.execute(
                "INSERT INTO accounts (
                    id, connection_id, owner_user_id, visibility, external_id, name, mask,
                    institution_name, account_type, account_subtype, currency,
                    current_balance_cents, available_balance_cents, is_manual, is_hidden,
                    created_at, updated_at
                 ) VALUES (?1, NULL, ?2, ?3, NULL, ?4, NULL, 'Imported', ?5, NULL, 'USD', 0, NULL, 1, 0, ?6, ?6)",
                rusqlite::params![
                    id,
                    user.id,
                    AccountVisibility::Shared.as_str(),
                    acct_name,
                    AccountType::Checking.as_str(),
                    now,
                ],
            )?;
            id
        };

        let cat_id = cat_id_by_lower
            .get(&row.category_name.to_ascii_lowercase())
            .cloned();

        let conn_tx = ConnectorTransaction {
            external_id: None,
            account_external_id: acct_name,
            posted_date: row.posted_date.clone(),
            authorized_date: None,
            amount_cents: row.amount_cents,
            currency: "USD".to_string(),
            raw_name: row.merchant_name.clone(),
            merchant_name: row.merchant_name.clone(),
            is_pending: false,
            category_hint: Some(row.category_name.clone()),
            notes: None,
            tags: row.tags.clone(),
        };
        by_acct_id
            .entry(acct_id)
            .or_default()
            .push((conn_tx, cat_id, is_preview_dup));
    }

    let rec_cfg = ReconcileConfig::default();
    let mut imported_count = 0usize;

    for (acct_id, items) in by_acct_id {
        let incoming: Vec<ConnectorTransaction> =
            items.iter().map(|(t, _, _)| t.clone()).collect();
        let summary = apply_reconciliation_to_db(conn, &acct_id, &incoming, &[], &rec_cfg)?;
        imported_count += summary.inserted + summary.promoted_pending;
        skipped_duplicates += summary.skipped_duplicates;

        // Apply category hints to newly inserted rows.
        for (tx, cat_opt, is_preview_dup) in &items {
            if *is_preview_dup {
                continue;
            }
            if let Some(cid) = cat_opt {
                let _ = conn.execute(
                    "UPDATE transactions
                     SET category_id = COALESCE(category_id, ?1)
                     WHERE account_id = ?2 AND posted_date = ?3 AND amount_cents = ?4 AND merchant_name = ?5",
                    rusqlite::params![cid, acct_id, tx.posted_date, tx.amount_cents, tx.merchant_name],
                );
            }
        }
    }

    state.emit_event(
        "import_completed",
        serde_json::json!({
            "imported_count": imported_count,
            "skipped_duplicates": skipped_duplicates,
        }),
    );

    Ok(Json(ImportCommitResponse {
        imported_count,
        skipped_duplicates,
        created_categories,
    }))
}

async fn get_monarch_sample(AuthUser(_user): AuthUser) -> ApiResult<Json<serde_json::Value>> {
    Ok(Json(serde_json::json!({
        "transactions_csv": SAMPLE_MONARCH_TRANSACTIONS_CSV,
        "balances_csv": SAMPLE_MONARCH_BALANCES_CSV,
    })))
}

async fn commit_monarch_sample(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> ApiResult<Json<ImportCommitResponse>> {
    if !state.demo_mode {
        return Err(ApiError::forbidden(
            "Sample imports can only be saved in demo mode.",
        ));
    }
    let input = monarch::MigrationInput::from_files(vec![
        monarch::SourceFile {
            name: "transactions.csv".into(),
            content: SAMPLE_MONARCH_TRANSACTIONS_CSV.into(),
            account: None,
        },
        monarch::SourceFile {
            name: "balances.csv".into(),
            content: SAMPLE_MONARCH_BALANCES_CSV.into(),
            account: None,
        },
    ]);
    let revision = monarch::prepare(&state, &user.id, &input)?.revision;
    let receipt = monarch::save(
        &state,
        &user.id,
        &monarch::CommitRequest { input, revision, draft: None },
    )?;
    Ok(Json(legacy_summary(receipt)))
}

fn legacy_summary(receipt: monarch::Receipt) -> ImportCommitResponse {
    ImportCommitResponse {
        imported_count: receipt.summary.new_rows,
        skipped_duplicates: receipt.summary.matched_rows + receipt.summary.repeated_rows,
        created_categories: receipt.created_categories,
    }
}
