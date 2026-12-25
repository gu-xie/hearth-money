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

fn default_usd() -> String {
    "USD".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportPreviewRow {
    pub row_index: usize,
    pub posted_date: String,
    /// Optional bank authorization date (e.g. OFX `DTUSER`) preserved from preview to commit (H124).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub authorized_date: Option<String>,
    pub merchant_name: String,
    pub category_name: String,
    pub account_name: String,
    /// Resolved target account ID captured at preview time so commit rejects renamed/swapped
    /// accounts instead of redirecting rows across Private/Shared boundaries (H102).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    /// Target account visibility captured at preview time so commit rejects visibility changes
    /// (e.g. Private -> Shared) before mutating or reinserting transactions (H109).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_visibility: Option<String>,
    /// Exact matched transaction ID captured at preview time for `duplicate` / `pending_match`
    /// rows so commit rejects stale reconciliation swaps (H117).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub matched_transaction_id: Option<String>,
    pub amount_cents: i64,
    /// Transaction currency preserved from the parsed statement (H103).
    #[serde(default = "default_usd")]
    pub currency: String,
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
                    authorized_date: None,
                    merchant_name: row.merchant_name,
                    category_name: row.category_name,
                    account_name: row.account_name,
                    account_id: None,
                    account_visibility: None,
                    matched_transaction_id: None,
                    amount_cents: row.amount_cents,
                    currency: "USD".to_string(),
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

    // Map ALL visible account names, current `provider_name`, and historical
    // `account_provider_aliases` into ONE unified lookup (H102/H109/H116/H123) so preview
    // and commit enforce identical ambiguity and renamed-Private resolution semantics.
    let mut acct_stmt = conn.prepare(
        "SELECT id, lower(trim(name)), lower(trim(COALESCE(provider_name, ''))), visibility
         FROM accounts
         WHERE visibility = 'shared' OR owner_user_id = ?1",
    )?;
    let mut acct_vis_by_id: HashMap<String, String> = HashMap::new();
    let mut name_to_ids: HashMap<String, std::collections::HashSet<String>> = HashMap::new();
    for pair in acct_stmt.query_map([&user.id], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
        ))
    })? {
        let (id, lname, prov_lname, vis) = pair?;
        acct_vis_by_id.insert(id.clone(), vis);
        if !lname.is_empty() {
            name_to_ids.entry(lname).or_default().insert(id.clone());
        }
        if !prov_lname.is_empty() {
            name_to_ids.entry(prov_lname).or_default().insert(id);
        }
    }
    let mut alias_stmt = conn.prepare(
        "SELECT apa.account_id, lower(trim(apa.alias_name))
         FROM account_provider_aliases apa
         JOIN accounts a ON a.id = apa.account_id
         WHERE a.visibility = 'shared' OR a.owner_user_id = ?1",
    )?;
    for pair in alias_stmt.query_map([&user.id], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
    })? {
        let (id, alias_lower) = pair?;
        if !alias_lower.is_empty() {
            name_to_ids.entry(alias_lower).or_default().insert(id);
        }
    }

    // H100/H102/H103/H109/H116/H117/H123/H124: Group incoming transactions by resolved account_id
    // and plan reconciliation ONCE per account with 1-to-1 assignments, binding `account_id`,
    // `account_visibility`, `matched_transaction_id`, `authorized_date`, and `currency`.
    let rec_cfg = ReconcileConfig::default();

    let mut missing_cats_set: BTreeSet<String> = BTreeSet::new();
    let mut row_meta: Vec<(String, String, Option<String>, Option<String>)> =
        Vec::with_capacity(parsed_txs.len());
    let mut grouped_by_acct: HashMap<String, Vec<(usize, ConnectorTransaction)>> = HashMap::new();

    for (idx, tx) in parsed_txs.iter().enumerate() {
        let acct_name = if tx.account_external_id.trim().is_empty() {
            "Imported Account".to_string()
        } else {
            tx.account_external_id.clone()
        };
        let acct_lower = acct_name.trim().to_ascii_lowercase();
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
        let (resolved_acct_id, resolved_acct_vis) = match name_to_ids.get(&acct_lower) {
            Some(ids) if ids.len() > 1 => {
                return Err(ApiError::conflict(format!(
                    "Multiple visible accounts match '{acct_name}'. Rename one before importing."
                )));
            }
            Some(ids) => {
                let id = ids.iter().next().cloned();
                let vis = id.as_ref().and_then(|i| acct_vis_by_id.get(i).cloned());
                (id, vis)
            }
            None => (None, None),
        };
        if let Some(ref acct_id) = resolved_acct_id {
            let mut preview_tx = tx.clone();
            preview_tx.external_id = None;
            grouped_by_acct
                .entry(acct_id.clone())
                .or_default()
                .push((idx, preview_tx));
        }
        row_meta.push((acct_name, cat_name, resolved_acct_id, resolved_acct_vis));
    }

    let mut row_status: Vec<(String, Option<String>, Option<String>)> =
        vec![("new".to_string(), None, None); parsed_txs.len()];
    for (acct_id, items) in grouped_by_acct {
        let existing = load_account_transactions(conn, &acct_id).unwrap_or_default();
        let batch: Vec<ConnectorTransaction> = items.iter().map(|(_, t)| t.clone()).collect();
        let plan = plan_reconciliation(&acct_id, &existing, &batch, &rec_cfg);
        for ((row_idx, _), decision) in items.into_iter().zip(plan.decisions) {
            row_status[row_idx] = match decision.action {
                ReconcileAction::SkipDuplicate {
                    existing_id, stage, ..
                } => (
                    "duplicate".to_string(),
                    Some(format!("Matched existing transaction ({stage:?})")),
                    Some(existing_id),
                ),
                ReconcileAction::PromotePending { existing_id, .. } => (
                    "pending_match".to_string(),
                    Some("Will promote pending charge to posted".to_string()),
                    Some(existing_id),
                ),
                ReconcileAction::UpdateInPlace { existing_id, .. } => (
                    "duplicate".to_string(),
                    Some("Exact external ID already imported".to_string()),
                    Some(existing_id),
                ),
                ReconcileAction::Insert { .. } => ("new".to_string(), None, None),
            };
        }
    }

    let mut rows = Vec::with_capacity(parsed_txs.len());
    let mut new_rows = 0usize;
    let mut duplicate_rows = 0usize;

    for (
        idx,
        (
            (tx, (acct_name, cat_name, resolved_acct_id, resolved_acct_vis)),
            (status, reason, matched_tx_id),
        ),
    ) in parsed_txs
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

        let currency = if tx.currency.trim().is_empty() {
            "USD".to_string()
        } else {
            tx.currency.trim().to_ascii_uppercase()
        };

        rows.push(ImportPreviewRow {
            row_index: idx,
            posted_date: tx.posted_date.clone(),
            authorized_date: tx.authorized_date.clone(),
            merchant_name: tx.merchant_name.clone(),
            category_name: cat_name,
            account_name: acct_name,
            account_id: resolved_acct_id,
            account_visibility: resolved_acct_vis,
            matched_transaction_id: matched_tx_id,
            amount_cents: tx.amount_cents,
            currency,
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

    // 0. H102: Validate every row's resolved account binding BEFORE writing any categories,
    // accounts, or transactions so renamed/swapped Private->Shared accounts fail closed (409).
    // Cache validated bindings per unique (acct_lower, account_id, account_visibility) tuple
    // so multi-thousand-row imports avoid 3x N+1 SQL lookups for the same few accounts.
    let mut validated_targets: Vec<Option<String>> = Vec::with_capacity(preview.rows.len());
    let mut validated_binding_cache: HashMap<(String, Option<String>, Option<String>), Option<String>> =
        HashMap::new();
    for row in &preview.rows {
        // M55: Strictly validate row status and required account/transaction bindings upfront
        // before grouping so unbound `duplicate` / `pending_match` rows can never silently skip
        // or create a Shared account, and resolved rows always carry a visibility binding.
        if !matches!(row.status.as_str(), "new" | "duplicate" | "pending_match") {
            return Err(ApiError::bad_request(format!(
                "Invalid import preview row status '{}'.",
                row.status
            )));
        }
        if (row.status == "duplicate" || row.status == "pending_match")
            && (row.account_id.is_none() || row.matched_transaction_id.is_none())
        {
            return Err(ApiError::conflict(
                "Import preview is missing required account or matched transaction bindings. Preview again before committing.",
            ));
        }
        let acct_name = if row.account_name.trim().is_empty() {
            "Imported Account".to_string()
        } else {
            row.account_name.trim().to_string()
        };
        let acct_lower = acct_name.to_ascii_lowercase();
        let cache_key = (
            acct_lower.clone(),
            row.account_id.clone(),
            row.account_visibility.clone(),
        );
        if let Some(cached_target) = validated_binding_cache.get(&cache_key) {
            validated_targets.push(cached_target.clone());
            continue;
        }
        let matching_ids: Vec<String> = {
            let mut stmt = conn.prepare_cached(
                "SELECT DISTINCT a.id FROM accounts a
                 LEFT JOIN account_provider_aliases apa ON apa.account_id = a.id
                 WHERE (
                     lower(trim(a.name)) = ?1
                     OR lower(trim(COALESCE(a.provider_name, ''))) = ?1
                     OR lower(trim(COALESCE(apa.alias_name, ''))) = ?1
                 )
                   AND (a.visibility = 'shared' OR a.owner_user_id = ?2)",
            )?;
            let ids = stmt
                .query_map(rusqlite::params![&acct_lower, &user.id], |r| r.get(0))?
                .collect::<Result<Vec<String>, _>>()?;
            ids
        };
        if matching_ids.len() > 1 {
            return Err(ApiError::conflict(format!(
                "Multiple visible accounts match '{acct_name}'. Rename one and preview again."
            )));
        }
        let resolved_target = if let Some(ref expected_id) = row.account_id {
            let live_acct: Option<(String, String, String, String)> = conn
                .prepare_cached(
                    "SELECT lower(trim(name)), lower(trim(COALESCE(provider_name, ''))), visibility, owner_user_id
                     FROM accounts WHERE id = ?1",
                )?
                .query_row([expected_id], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
                })
                .optional()?;
            let Some((live_lower, live_prov_lower, vis, owner)) = live_acct else {
                return Err(ApiError::conflict(
                    "Import preview is stale because a target account was removed. Preview again before committing.",
                ));
            };
            if vis == "private" && owner != user.id {
                return Err(ApiError::forbidden(
                    "Import preview targets an account that is no longer accessible.",
                ));
            }
            // H109/M55: Require the visibility binding for resolved target accounts and reject
            // if the target account's visibility changed since preview (e.g. Private -> Shared).
            let Some(ref expected_vis) = row.account_visibility else {
                return Err(ApiError::conflict(
                    "Import preview is missing target account visibility binding. Preview again before committing.",
                ));
            };
            if vis != *expected_vis {
                return Err(ApiError::conflict(
                    "Import preview is stale because a target account's visibility changed. Preview again before committing.",
                ));
            }
            let has_historical_alias: bool = conn
                .prepare_cached(
                    "SELECT EXISTS(
                        SELECT 1 FROM account_provider_aliases
                        WHERE account_id = ?1 AND lower(trim(alias_name)) = ?2
                     )",
                )?
                .query_row(rusqlite::params![expected_id, &acct_lower], |r| r.get(0))?;
            let name_still_matches =
                live_lower == acct_lower || live_prov_lower == acct_lower || has_historical_alias;
            if !name_still_matches || matching_ids.first() != Some(expected_id) {
                return Err(ApiError::conflict(
                    "Import preview is stale because a target account was renamed or reassigned. Preview again before committing.",
                ));
            }
            Some(expected_id.clone())
        } else if !matching_ids.is_empty() {
            return Err(ApiError::conflict(
                "Import preview is stale because an account with this name now exists. Preview again before committing.",
            ));
        } else {
            None
        };
        validated_binding_cache.insert(cache_key, resolved_target.clone());
        validated_targets.push(resolved_target);
    }

    // H109/H117: Compare EVERY individual row's preview decision and matched transaction ID
    // against live reconciliation BEFORE any writes so neither deleted duplicates nor swapped
    // duplicate identities (same aggregate count, different transactions) can resurrect rows.
    let rec_cfg = ReconcileConfig::default();
    {
        struct PreviewRowExpectation {
            tx: ConnectorTransaction,
            expected_status: String,
            expected_matched_id: Option<String>,
        }
        let mut preview_check_by_acct: HashMap<String, Vec<PreviewRowExpectation>> = HashMap::new();
        for (row, target_id_opt) in preview.rows.iter().zip(validated_targets.iter()) {
            let Some(ref acct_id) = target_id_opt else {
                continue;
            };
            let acct_name = if row.account_name.trim().is_empty() {
                "Imported Account".to_string()
            } else {
                row.account_name.trim().to_string()
            };
            let currency = if row.currency.trim().is_empty() {
                "USD".to_string()
            } else {
                row.currency.trim().to_ascii_uppercase()
            };
            preview_check_by_acct
                .entry(acct_id.clone())
                .or_default()
                .push(PreviewRowExpectation {
                    tx: ConnectorTransaction {
                        external_id: None,
                        account_external_id: acct_name,
                        posted_date: row.posted_date.clone(),
                        authorized_date: row.authorized_date.clone(),
                        amount_cents: row.amount_cents,
                        currency,
                        raw_name: row.merchant_name.clone(),
                        merchant_name: row.merchant_name.clone(),
                        is_pending: false,
                        category_hint: Some(row.category_name.clone()),
                        notes: None,
                        tags: row.tags.clone(),
                    },
                    expected_status: row.status.clone(),
                    expected_matched_id: row.matched_transaction_id.clone(),
                });
        }
        for (acct_id, expectations) in preview_check_by_acct {
            let existing = load_account_transactions(conn, &acct_id).unwrap_or_default();
            let existing_ids: std::collections::HashSet<&str> =
                existing.iter().map(|t| t.id.as_str()).collect();
            let batch: Vec<ConnectorTransaction> =
                expectations.iter().map(|e| e.tx.clone()).collect();
            let live_plan = plan_reconciliation(&acct_id, &existing, &batch, &rec_cfg);
            if live_plan.decisions.len() != expectations.len() {
                return Err(ApiError::conflict(
                    "Import preview is stale because existing transactions changed since preview. Preview again before committing.",
                ));
            }
            for (exp, decision) in expectations.iter().zip(live_plan.decisions.iter()) {
                let (live_status, live_matched_id) = match &decision.action {
                    ReconcileAction::SkipDuplicate { existing_id, .. }
                    | ReconcileAction::UpdateInPlace { existing_id, .. } => {
                        ("duplicate", Some(existing_id.as_str()))
                    }
                    ReconcileAction::PromotePending { existing_id, .. } => {
                        ("pending_match", Some(existing_id.as_str()))
                    }
                    ReconcileAction::Insert { .. } => ("new", None),
                };
                if live_status != exp.expected_status {
                    return Err(ApiError::conflict(
                        "Import preview is stale because existing transactions changed since preview. Preview again before committing.",
                    ));
                }
                if exp.expected_status == "duplicate" || exp.expected_status == "pending_match" {
                    let Some(ref exp_id) = exp.expected_matched_id else {
                        return Err(ApiError::conflict(
                            "Import preview is missing matched transaction bindings. Preview again before committing.",
                        ));
                    };
                    if !existing_ids.contains(exp_id.as_str())
                        || live_matched_id != Some(exp_id.as_str())
                    {
                        return Err(ApiError::conflict(
                            "Import preview is stale because a matched transaction changed or was deleted. Preview again before committing.",
                        ));
                    }
                }
            }
        }
    }

    // 1. Create missing categories, accounts, and reconcile transactions inside a single transaction.
    let tx_guard = conn.unchecked_transaction()?;
    let mut created_categories = Vec::new();
    let mut cat_id_by_lower: HashMap<String, String> = load_all_categories(&tx_guard)?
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
            tx_guard
                .prepare_cached(
                    "INSERT INTO categories (id, group_name, name, icon, color, is_income, is_transfer, is_system, sort_order)
                     VALUES (?1, 'Imported', ?2, 'tag', '#7b889e', 0, 0, 0, 200)",
                )?
                .execute(rusqlite::params![id, trimmed])?;
            e.insert(id);
            created_categories.push(trimmed.to_string());
        }
    }

    // 2. Group rows by validated account_id (creating new accounts once per lowercased name).
    // H100: Keep duplicate rows belonging to existing accounts in the per-account reconciliation
    // batch so 1-to-1 duplicate multiplicity matches preview.
    let mut by_acct_id: HashMap<String, Vec<(ConnectorTransaction, Option<String>, bool)>> =
        HashMap::new();
    let mut created_acct_by_lower: HashMap<String, String> = HashMap::new();
    let mut skipped_duplicates = 0usize;

    for (row, target_id_opt) in preview.rows.iter().zip(validated_targets) {
        let is_preview_dup = row.status == "duplicate";
        let acct_name = if row.account_name.trim().is_empty() {
            "Imported Account".to_string()
        } else {
            row.account_name.trim().to_string()
        };
        let currency = if row.currency.trim().is_empty() {
            "USD".to_string()
        } else {
            row.currency.trim().to_ascii_uppercase()
        };

        let acct_id = if let Some(id) = target_id_opt {
            id
        } else {
            if row.status != "new" {
                return Err(ApiError::conflict(
                    "Import preview row cannot create a new account without status 'new'. Preview again before committing.",
                ));
            }
            let acct_lower = acct_name.to_ascii_lowercase();
            if let Some(id) = created_acct_by_lower.get(&acct_lower) {
                id.clone()
            } else {
                let id = format!("acct-{}", Uuid::new_v4());
                tx_guard
                    .prepare_cached(
                        "INSERT INTO accounts (
                            id, connection_id, owner_user_id, visibility, external_id, name, mask,
                            institution_name, account_type, account_subtype, currency,
                            current_balance_cents, available_balance_cents, is_manual, is_hidden,
                            created_at, updated_at
                         ) VALUES (?1, NULL, ?2, ?3, NULL, ?4, NULL, 'Imported', ?5, NULL, ?6, 0, NULL, 1, 0, ?7, ?7)",
                    )?
                    .execute(rusqlite::params![
                        id,
                        user.id,
                        AccountVisibility::Shared.as_str(),
                        acct_name,
                        AccountType::Checking.as_str(),
                        currency,
                        now,
                    ])?;
                created_acct_by_lower.insert(acct_lower, id.clone());
                id
            }
        };

        let cat_id = cat_id_by_lower
            .get(&row.category_name.to_ascii_lowercase())
            .cloned();

        let conn_tx = ConnectorTransaction {
            external_id: None,
            account_external_id: acct_name,
            posted_date: row.posted_date.clone(),
            authorized_date: row.authorized_date.clone(),
            amount_cents: row.amount_cents,
            currency,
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

    let mut imported_count = 0usize;

    for (acct_id, items) in by_acct_id {
        let incoming: Vec<ConnectorTransaction> =
            items.iter().map(|(t, _, _)| t.clone()).collect();
        let summary = apply_reconciliation_to_db(&tx_guard, &acct_id, &incoming, &[], &rec_cfg)?;
        imported_count += summary.inserted + summary.promoted_pending;
        skipped_duplicates += summary.skipped_duplicates;

        // M54: Apply category hints strictly to the exact newly inserted transaction IDs
        // so existing uncategorized duplicate rows are never modified.
        if let Ok(mut cat_stmt) = tx_guard.prepare_cached(
            "UPDATE transactions
             SET category_id = COALESCE(category_id, ?1)
             WHERE id = ?2",
        ) {
            for (incoming_idx, inserted_tx_id) in &summary.inserted_ids {
                if let Some((_, Some(cid), false)) = items.get(*incoming_idx) {
                    let _ = cat_stmt.execute(rusqlite::params![cid, inserted_tx_id]);
                }
            }
        }
    }

    tx_guard.commit()?;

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
