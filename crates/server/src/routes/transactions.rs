//! Transactions listing (FTS5 + structured query parser), triage updates,
//! sum-validated splits, bulk edits, and `POST /api/v1/undo` via `op_log`.

use crate::auth::AuthUser;
use crate::categorize::{run_categorization_pipeline, CategorizeOptions, CategorizeSummary};
use crate::db_helpers::{
    attach_tags_to_transactions, is_account_visible, load_visible_transaction_by_id,
    load_visible_transactions_by_ids, record_op_log, row_to_transaction,
};
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use chrono::Utc;
use hearth_connectors::reconcile::compute_fingerprint;
use hearth_core::types::{Transaction, TransactionSplitInput};
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::io::Write;
use uuid::Uuid;

const GZIP_MIN_BYTES: usize = 32 * 1024;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/transactions", get(list_transactions).post(create_transaction))
        .route("/transactions/bulk", post(bulk_update_transactions))
        .route("/transactions/categorize", post(categorize_transactions_batch))
        .route(
            "/transactions/{id}",
            patch(update_transaction).delete(delete_transaction),
        )
        .route("/transactions/{id}/split", post(split_transaction))
        .route("/undo", post(undo_last_operation))
}

#[derive(Debug, Default, Deserialize)]
struct ListTransactionsQuery {
    q: Option<String>,
    unreviewed_only: Option<bool>,
    account_id: Option<String>,
    category_id: Option<String>,
    tag_id: Option<String>,
    limit: Option<usize>,
    offset: Option<usize>,
}

#[derive(Debug, Default)]
struct ParsedSearch {
    fts_terms: Vec<String>,
    amount_min_abs_cents: Option<i64>,
    amount_max_abs_cents: Option<i64>,
    category_filters: Vec<String>,
    include_uncategorized_category: bool,
    exclude_categories: Vec<String>,
    exclude_uncategorized_category: bool,
    account_filters: Vec<String>,
    exclude_accounts: Vec<String>,
    tag_filters: Vec<String>,
    exclude_tags: Vec<String>,
    tag_id_filters: Vec<String>,
    exclude_tag_ids: Vec<String>,
    month_filter: Option<String>,
    after_date: Option<String>,
    before_date: Option<String>,
    is_unreviewed: Option<bool>,
    is_pending: Option<bool>,
    is_hidden: Option<bool>,
    is_transfer: Option<bool>,
    is_uncategorized: Option<bool>,
    is_monarch: bool,
    has_notes: Option<bool>,
    is_split: Option<bool>,
    direction: Option<i8>, // 1 = inflow, -1 = outflow
}

fn parse_dollars_to_cents(s: &str) -> Option<i64> {
    let cleaned: String = s
        .trim()
        .trim_start_matches('$')
        .chars()
        .filter(|&c| c != ',' && !c.is_whitespace())
        .collect();
    let f: f64 = cleaned.parse().ok()?;
    if !f.is_finite() {
        return None;
    }
    Some((f.abs() * 100.0).round() as i64)
}

fn tokenize_query(input: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut chars = input.chars();
    while let Some(ch) = chars.next() {
        match ch {
            '\\' if in_quotes => {
                if let Some(next) = chars.next() {
                    if next == '"' || next == '\\' {
                        cur.push(next);
                    } else {
                        cur.push('\\');
                        cur.push(next);
                    }
                } else {
                    cur.push('\\');
                }
            }
            '"' => in_quotes = !in_quotes,
            c if c.is_whitespace() && !in_quotes => {
                if !cur.is_empty() {
                    tokens.push(std::mem::take(&mut cur));
                }
            }
            c => cur.push(c),
        }
    }
    if !cur.is_empty() {
        tokens.push(cur);
    }
    tokens
}

fn parse_search_query(raw: &str) -> ParsedSearch {
    let mut parsed = ParsedSearch::default();
    for token in tokenize_query(raw) {
        let lower = token.to_ascii_lowercase();
        if let Some(rest) = lower.strip_prefix("amount:") {
            if let Some(v) = rest.strip_prefix(">=") {
                if let Some(c) = parse_dollars_to_cents(v) {
                    parsed.amount_min_abs_cents = Some(c);
                }
            } else if let Some(v) = rest.strip_prefix('>') {
                if let Some(c) = parse_dollars_to_cents(v) {
                    parsed.amount_min_abs_cents = Some(c + 1);
                }
            } else if let Some(v) = rest.strip_prefix("<=") {
                if let Some(c) = parse_dollars_to_cents(v) {
                    parsed.amount_max_abs_cents = Some(c);
                }
            } else if let Some(v) = rest.strip_prefix('<') {
                if let Some(c) = parse_dollars_to_cents(v) {
                    parsed.amount_max_abs_cents = Some(c - 1);
                }
            } else if let Some(c) = parse_dollars_to_cents(rest) {
                parsed.amount_min_abs_cents = Some(c);
                parsed.amount_max_abs_cents = Some(c);
            }
        } else if let Some(rest) = lower.strip_prefix("category:") {
            let trimmed = rest.trim();
            if trimmed == "uncategorized" || trimmed == "other income" {
                parsed.include_uncategorized_category = true;
            } else if !trimmed.is_empty() {
                parsed.category_filters.push(trimmed.to_string());
            }
        } else if let Some(rest) = lower.strip_prefix("-category:") {
            let trimmed = rest.trim();
            if trimmed == "uncategorized" || trimmed == "other income" {
                parsed.exclude_uncategorized_category = true;
            } else if !trimmed.is_empty() {
                parsed.exclude_categories.push(trimmed.to_string());
            }
        } else if let Some(rest) = lower.strip_prefix("month:") {
            let trimmed = rest.trim();
            if trimmed.len() == 7
                && trimmed.as_bytes()[4] == b'-'
                && trimmed
                    .bytes()
                    .enumerate()
                    .all(|(i, b)| i == 4 || b.is_ascii_digit())
            {
                parsed.month_filter = Some(trimmed.to_string());
            }
        } else if let Some(rest) = lower.strip_prefix("after:") {
            let trimmed = rest.trim();
            if !trimmed.is_empty() {
                parsed.after_date = Some(trimmed.to_string());
            }
        } else if let Some(rest) = lower.strip_prefix("before:") {
            let trimmed = rest.trim();
            if !trimmed.is_empty() {
                parsed.before_date = Some(trimmed.to_string());
            }
        } else if let Some(rest) = lower.strip_prefix("account:") {
            let trimmed = rest.trim();
            if !trimmed.is_empty() {
                parsed.account_filters.push(trimmed.to_string());
            }
        } else if let Some(rest) = lower.strip_prefix("-account:") {
            let trimmed = rest.trim();
            if !trimmed.is_empty() {
                parsed.exclude_accounts.push(trimmed.to_string());
            }
        } else if lower.starts_with("tag_id:") {
            let trimmed = token["tag_id:".len()..].trim();
            if !trimmed.is_empty() {
                parsed.tag_id_filters.push(trimmed.to_string());
            }
        } else if lower.starts_with("-tag_id:") {
            let trimmed = token["-tag_id:".len()..].trim();
            if !trimmed.is_empty() {
                parsed.exclude_tag_ids.push(trimmed.to_string());
            }
        } else if let Some(rest) = lower.strip_prefix("tag:") {
            let trimmed = rest.trim();
            if !trimmed.is_empty() {
                parsed.tag_filters.push(trimmed.to_string());
            }
        } else if let Some(rest) = lower.strip_prefix("-tag:") {
            let trimmed = rest.trim();
            if !trimmed.is_empty() {
                parsed.exclude_tags.push(trimmed.to_string());
            }
        } else if lower == "has:notes" || lower == "has:note" {
            parsed.has_notes = Some(true);
        } else if lower == "-has:notes" || lower == "-has:note" || lower == "is:no-notes" {
            parsed.has_notes = Some(false);
        } else if lower == "-is:transfer" {
            parsed.is_transfer = Some(false);
        } else if lower == "-is:pending" {
            parsed.is_pending = Some(false);
        } else if lower == "-is:split" {
            parsed.is_split = Some(false);
        } else if let Some(rest) = lower.strip_prefix("is:") {
            match rest {
                "unreviewed" => parsed.is_unreviewed = Some(true),
                "reviewed" => parsed.is_unreviewed = Some(false),
                "pending" => parsed.is_pending = Some(true),
                "posted" => parsed.is_pending = Some(false),
                "hidden" => parsed.is_hidden = Some(true),
                "transfer" => parsed.is_transfer = Some(true),
                "not-transfer" | "non-transfer" => parsed.is_transfer = Some(false),
                "monarch" => parsed.is_monarch = true,
                "uncategorized" => parsed.is_uncategorized = Some(true),
                "categorized" => parsed.is_uncategorized = Some(false),
                "split" => parsed.is_split = Some(true),
                "inflow" | "income" => parsed.direction = Some(1),
                "outflow" | "expense" => parsed.direction = Some(-1),
                _ => {}
            }
        } else {
            // Split on non-alphanumeric punctuation (apostrophes, ampersands, hyphens, slashes,
            // dots) so FTS5 unicode61 matches "Trader Joe's", "AT&T", "PG&E", "7-Eleven", etc.,
            // and never emits punctuation-only tokens that return zero rows.
            for piece in token.split(|c: char| !c.is_alphanumeric()) {
                let trimmed = piece.trim();
                if !trimmed.is_empty() {
                    parsed.fts_terms.push(trimmed.to_string());
                }
            }
        }
    }
    parsed
}

async fn list_transactions(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    headers: HeaderMap,
    Query(q): Query<ListTransactionsQuery>,
) -> ApiResult<Response> {
    let parsed = q
        .q
        .as_deref()
        .map(parse_search_query)
        .unwrap_or_default();

    let needs_category_join = parsed.is_transfer.is_some()
        || !parsed.category_filters.is_empty()
        || !parsed.exclude_categories.is_empty();

    let mut sql = String::from(
        "SELECT t.id, t.account_id, t.external_id, t.fingerprint, t.posted_date,
                t.authorized_date, t.amount_cents, t.currency, t.raw_name, t.merchant_name,
                t.category_id, t.notes, t.is_pending, t.is_reviewed, t.is_hidden,
                t.is_transfer, t.transfer_pair_id, t.parent_transaction_id,
                t.ai_confidence, t.ai_provider_id, t.ai_suggested_category_id,
                t.user_locked_category, t.created_at, t.updated_at,
                t.ai_scores_json, t.ai_privacy_scope, t.ai_latency_ms,
                t.provider_category, t.payment_channel
         FROM transactions t
         JOIN accounts a ON a.id = t.account_id",
    );

    if needs_category_join {
        sql.push_str(" LEFT JOIN categories c ON c.id = t.category_id");
    }

    if !parsed.fts_terms.is_empty() {
        sql.push_str(" JOIN transactions_fts f ON t.rowid = f.rowid");
    }

    sql.push_str(" WHERE (a.visibility = 'shared' OR a.owner_user_id = ?)");
    let mut params: Vec<rusqlite::types::Value> = vec![user.id.clone().into()];

    if !parsed.fts_terms.is_empty() {
        // Quote each token with prefix wildcard for safe FTS5 matching.
        let fts_query = parsed
            .fts_terms
            .iter()
            .map(|term| format!("\"{}\"*", term.replace('"', "")))
            .collect::<Vec<_>>()
            .join(" ");
        sql.push_str(" AND transactions_fts MATCH ?");
        params.push(fts_query.into());
    }

    if q.unreviewed_only == Some(true) {
        sql.push_str(" AND t.is_reviewed = 0");
    }
    if let Some(unrev) = parsed.is_unreviewed {
        sql.push_str(if unrev {
            " AND t.is_reviewed = 0"
        } else {
            " AND t.is_reviewed = 1"
        });
    }

    if let Some(pending) = parsed.is_pending {
        sql.push_str(" AND t.is_pending = ?");
        params.push(i64::from(pending).into());
    }

    let explicit_account_scope = q.account_id.as_deref().is_some_and(|s| !s.is_empty())
        || !parsed.account_filters.is_empty();
    if let Some(hidden) = parsed.is_hidden {
        sql.push_str(" AND t.is_hidden = ?");
        params.push(i64::from(hidden).into());
    } else {
        // By default, exclude split-parent hidden rows and transactions from hidden accounts
        // unless explicitly searching `is:hidden` or scoping to a specific account.
        sql.push_str(" AND t.is_hidden = 0");
        if !explicit_account_scope {
            sql.push_str(" AND a.is_hidden = 0");
        }
    }

    if let Some(xfer) = parsed.is_transfer {
        if xfer {
            sql.push_str(" AND (t.is_transfer = 1 OR COALESCE(c.is_transfer, 0) = 1)");
        } else {
            sql.push_str(" AND t.is_transfer = 0 AND COALESCE(c.is_transfer, 0) = 0");
        }
    }

    if parsed.is_monarch {
        sql.push_str(" AND EXISTS (SELECT 1 FROM monarch_transaction_links m
                      WHERE m.transaction_id = COALESCE(t.parent_transaction_id, t.id))");
    }
    if let Some(uncat) = parsed.is_uncategorized {
        if uncat {
            sql.push_str(" AND t.category_id IS NULL");
        } else {
            sql.push_str(" AND t.category_id IS NOT NULL");
        }
    }

    if let Some(dir) = parsed.direction {
        if dir > 0 {
            sql.push_str(" AND t.amount_cents > 0");
        } else if dir < 0 {
            sql.push_str(" AND t.amount_cents < 0");
        }
    }

    if let Some(month) = parsed.month_filter {
        // Use range bounds instead of LIKE so SQLite uses idx_transactions_posted_date.
        sql.push_str(" AND t.posted_date >= ? AND t.posted_date <= ?");
        params.push(format!("{month}-01").into());
        params.push(format!("{month}-31").into());
    }
    if let Some(after) = parsed.after_date {
        sql.push_str(" AND t.posted_date >= ?");
        params.push(after.into());
    }
    if let Some(before) = parsed.before_date {
        sql.push_str(" AND t.posted_date <= ?");
        params.push(before.into());
    }

    if let Some(acct_id) = q.account_id.as_deref().filter(|s| !s.is_empty()) {
        sql.push_str(" AND t.account_id = ?");
        params.push(acct_id.to_string().into());
    }

    if let Some(cat_id) = q.category_id.as_deref().filter(|s| !s.is_empty()) {
        sql.push_str(" AND t.category_id = ?");
        params.push(cat_id.to_string().into());
    }

    if let Some(tag_id) = q.tag_id.as_deref().filter(|s| !s.is_empty()) {
        sql.push_str(
            " AND EXISTS (SELECT 1 FROM transaction_tags tt WHERE tt.transaction_id = t.id AND tt.tag_id = ?)",
        );
        params.push(tag_id.to_string().into());
    }

    if let Some(min_c) = parsed.amount_min_abs_cents {
        sql.push_str(" AND ABS(t.amount_cents) >= ?");
        params.push(min_c.into());
    }
    if let Some(max_c) = parsed.amount_max_abs_cents {
        sql.push_str(" AND ABS(t.amount_cents) <= ?");
        params.push(max_c.into());
    }

    if let Some(has_notes) = parsed.has_notes {
        if has_notes {
            sql.push_str(" AND TRIM(t.notes, ' ' || char(9) || char(10) || char(13)) != ''");
        } else {
            sql.push_str(" AND TRIM(t.notes, ' ' || char(9) || char(10) || char(13)) = ''");
        }
    }

    if let Some(is_split) = parsed.is_split {
        if is_split {
            sql.push_str(" AND t.parent_transaction_id IS NOT NULL");
        } else {
            sql.push_str(" AND t.parent_transaction_id IS NULL");
        }
    }

    if !parsed.category_filters.is_empty() || parsed.include_uncategorized_category {
        let mut clauses: Vec<&str> = Vec::new();
        if parsed.include_uncategorized_category {
            clauses.push("t.category_id IS NULL");
        }
        for cat_f in &parsed.category_filters {
            clauses.push(
                "(lower(COALESCE(c.name, '')) LIKE ? OR lower(COALESCE(c.group_name, '')) LIKE ? OR lower(COALESCE(t.category_id, '')) = ?)",
            );
            params.push(format!("%{cat_f}%").into());
            params.push(format!("%{cat_f}%").into());
            params.push(cat_f.clone().into());
        }
        sql.push_str(" AND (");
        sql.push_str(&clauses.join(" OR "));
        sql.push(')');
    }

    if parsed.exclude_uncategorized_category {
        sql.push_str(" AND t.category_id IS NOT NULL");
    }
    for cat_f in &parsed.exclude_categories {
        sql.push_str(
            " AND NOT (lower(COALESCE(c.name, '')) LIKE ? OR lower(COALESCE(c.group_name, '')) LIKE ? OR lower(COALESCE(t.category_id, '')) = ?)",
        );
        params.push(format!("%{cat_f}%").into());
        params.push(format!("%{cat_f}%").into());
        params.push(cat_f.clone().into());
    }

    if !parsed.account_filters.is_empty() {
        let mut clauses: Vec<&str> = Vec::new();
        for acct_f in &parsed.account_filters {
            clauses.push("(lower(a.name) LIKE ? OR lower(a.institution_name) LIKE ? OR lower(a.id) = ?)");
            params.push(format!("%{acct_f}%").into());
            params.push(format!("%{acct_f}%").into());
            params.push(acct_f.clone().into());
        }
        sql.push_str(" AND (");
        sql.push_str(&clauses.join(" OR "));
        sql.push(')');
    }

    for acct_f in &parsed.exclude_accounts {
        sql.push_str(
            " AND NOT (lower(a.name) LIKE ? OR lower(a.institution_name) LIKE ? OR lower(a.id) = ?)",
        );
        params.push(format!("%{acct_f}%").into());
        params.push(format!("%{acct_f}%").into());
        params.push(acct_f.clone().into());
    }

    if !parsed.tag_id_filters.is_empty() {
        let mut clauses: Vec<&str> = Vec::new();
        for tag_id in &parsed.tag_id_filters {
            clauses.push(
                "EXISTS (SELECT 1 FROM transaction_tags tt WHERE tt.transaction_id = t.id AND tt.tag_id = ?)",
            );
            params.push(tag_id.clone().into());
        }
        sql.push_str(" AND (");
        sql.push_str(&clauses.join(" OR "));
        sql.push(')');
    }

    for tag_id in &parsed.exclude_tag_ids {
        sql.push_str(
            " AND NOT EXISTS (SELECT 1 FROM transaction_tags tt WHERE tt.transaction_id = t.id AND tt.tag_id = ?)",
        );
        params.push(tag_id.clone().into());
    }

    if !parsed.tag_filters.is_empty() {
        let mut clauses: Vec<&str> = Vec::new();
        for tag_f in &parsed.tag_filters {
            clauses.push(
                "EXISTS (SELECT 1 FROM transaction_tags tt JOIN tags tg ON tg.id = tt.tag_id WHERE tt.transaction_id = t.id AND lower(tg.name) = lower(?))",
            );
            params.push(tag_f.clone().into());
        }
        sql.push_str(" AND (");
        sql.push_str(&clauses.join(" OR "));
        sql.push(')');
    }

    for tag_f in &parsed.exclude_tags {
        sql.push_str(
            " AND NOT EXISTS (SELECT 1 FROM transaction_tags tt JOIN tags tg ON tg.id = tt.tag_id WHERE tt.transaction_id = t.id AND lower(tg.name) = lower(?))",
        );
        params.push(tag_f.clone().into());
    }

    sql.push_str(" ORDER BY t.posted_date DESC, t.created_at DESC");

    if let Some(limit) = q.limit {
        sql.push_str(" LIMIT ?");
        params.push((limit.min(2000) as i64).into());
        if let Some(offset) = q.offset {
            sql.push_str(" OFFSET ?");
            params.push((offset as i64).into());
        }
    }

    let txs = {
        let db = state.lock_db()?;
        let mut stmt = db.conn().prepare_cached(&sql)?;
        let mut txs = stmt
            .query_map(rusqlite::params_from_iter(params.iter()), row_to_transaction)?
            .collect::<Result<Vec<_>, _>>()?;
        attach_tags_to_transactions(db.conn(), &mut txs)?;
        txs
    };

    let accepts_gzip = headers
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.split(',').any(|mime| mime.trim() == "application/gzip"));
    let mut body = serde_json::to_vec(&txs)?;
    let mime = if accepts_gzip && body.len() > GZIP_MIN_BYTES {
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        body = encoder
            .write_all(&body)
            .and_then(|_| encoder.finish())
            .map_err(|_| ApiError::internal("Could not compress transactions response"))?;
        "application/gzip"
    } else {
        "application/json"
    };

    Ok((
        [(header::CONTENT_TYPE, mime), (header::VARY, "Accept")],
        body,
    )
        .into_response())
}

#[derive(Debug, Deserialize)]
struct CreateTransactionRequest {
    account_id: String,
    posted_date: String,
    amount_cents: i64,
    merchant_name: String,
    raw_name: Option<String>,
    category_id: Option<String>,
    #[serde(default)]
    notes: String,
    #[serde(default)]
    is_pending: bool,
    #[serde(default)]
    is_reviewed: bool,
    #[serde(default)]
    tag_ids: Vec<String>,
}

async fn create_transaction(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(req): Json<CreateTransactionRequest>,
) -> ApiResult<Json<Transaction>> {
    let merchant_name = req.merchant_name.trim().to_string();
    if merchant_name.is_empty() {
        return Err(ApiError::bad_request("merchant_name is required"));
    }
    let parsed_date = (req.posted_date.len() == 10 && req.posted_date.is_ascii())
        .then(|| chrono::NaiveDate::parse_from_str(&req.posted_date, "%Y-%m-%d").ok())
        .flatten();
    if parsed_date.is_none_or(|d| d.format("%Y-%m-%d").to_string() != req.posted_date) {
        return Err(ApiError::bad_request(
            "posted_date must be a valid YYYY-MM-DD date",
        ));
    }

    let db = state.lock_db()?;
    if !is_account_visible(db.conn(), &req.account_id, &user.id)? {
        return Err(ApiError::not_found(format!(
            "account '{}' not found",
            req.account_id
        )));
    }

    let now = Utc::now().to_rfc3339();
    let raw_name = req.raw_name.unwrap_or_else(|| merchant_name.clone());
    let fingerprint = compute_fingerprint(
        &req.account_id,
        &req.posted_date,
        req.amount_cents,
        &merchant_name,
    );
    let tx = Transaction {
        id: format!("tx-{}", Uuid::new_v4()),
        account_id: req.account_id,
        external_id: None,
        fingerprint,
        posted_date: req.posted_date,
        authorized_date: None,
        amount_cents: req.amount_cents,
        currency: "USD".to_string(),
        raw_name,
        merchant_name,
        category_id: req.category_id.clone(),
        notes: req.notes,
        is_pending: req.is_pending,
        is_reviewed: req.is_reviewed,
        is_hidden: false,
        is_transfer: false,
        transfer_pair_id: None,
        parent_transaction_id: None,
        ai_confidence: None,
        ai_provider_id: None,
        ai_suggested_category_id: None,
        ai_scores: None,
        ai_privacy_scope: None,
        ai_latency_ms: None,
        provider_category: None,
        payment_channel: None,
        user_locked_category: req.category_id.is_some(),
        tag_ids: req.tag_ids.clone(),
        created_at: now.clone(),
        updated_at: now,
    };

    insert_transaction_row(db.conn(), &tx)?;
    record_op_log(
        db.conn(),
        &user.id,
        "transaction",
        &tx.id,
        "create",
        None,
        Some(serde_json::to_string(&tx)?),
    )?;

    Ok(Json(tx))
}

/// Distinguishes an omitted JSON field (`None`) from an explicit `null` (`Some(None)`)
/// and a present value (`Some(Some(v))`).
fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Deserialize)]
struct UpdateTransactionRequest {
    #[serde(default, deserialize_with = "deserialize_double_option")]
    category_id: Option<Option<String>>,
    merchant_name: Option<String>,
    notes: Option<String>,
    is_reviewed: Option<bool>,
    is_hidden: Option<bool>,
    tag_ids: Option<Vec<String>>,
    user_locked_category: Option<bool>,
}

async fn update_transaction(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
    Json(req): Json<UpdateTransactionRequest>,
) -> ApiResult<Json<Transaction>> {
    let updated = {
        let db = state.lock_db()?;
        let before = load_visible_transaction_by_id(db.conn(), &id, &user.id)?
            .ok_or_else(|| ApiError::not_found(format!("transaction '{id}' not found")))?;

        let mut after = before.clone();
        if let Some(cat_opt) = req.category_id {
            after.category_id = cat_opt;
            if req.user_locked_category.is_none() {
                after.user_locked_category = after.category_id.is_some();
            }
            if let Some(ref cid) = after.category_id {
                let cat_is_transfer: Option<i64> = db
                    .conn()
                    .query_row(
                        "SELECT is_transfer FROM categories WHERE id = ?1",
                        [cid],
                        |r| r.get(0),
                    )
                    .optional()?;
                if cat_is_transfer == Some(1) {
                    after.is_transfer = true;
                } else if cat_is_transfer == Some(0) && after.transfer_pair_id.is_none() {
                    after.is_transfer = false;
                }
            } else if after.transfer_pair_id.is_none() {
                after.is_transfer = false;
            }
        }
        if let Some(locked) = req.user_locked_category {
            after.user_locked_category = locked;
        }
        if let Some(merchant) = req.merchant_name {
            let trimmed = merchant.trim().to_string();
            if !trimmed.is_empty() {
                after.merchant_name = trimmed;
            }
        }
        if let Some(notes) = req.notes {
            after.notes = notes;
        }
        if let Some(reviewed) = req.is_reviewed {
            after.is_reviewed = reviewed;
        }
        if let Some(hidden) = req.is_hidden {
            after.is_hidden = hidden;
        }
        let tags_updated = req.tag_ids.is_some();
        if let Some(tags) = req.tag_ids {
            after.tag_ids = tags;
        }
        after.updated_at = Utc::now().to_rfc3339();

        let tx_guard = db.conn().unchecked_transaction()?;
        tx_guard
            .prepare_cached(
                "UPDATE transactions
                 SET category_id = ?1, merchant_name = ?2, notes = ?3,
                     is_reviewed = ?4, is_hidden = ?5, is_transfer = ?6,
                     user_locked_category = ?7, updated_at = ?8
                 WHERE id = ?9",
            )?
            .execute(rusqlite::params![
                after.category_id,
                after.merchant_name,
                after.notes,
                i32::from(after.is_reviewed),
                i32::from(after.is_hidden),
                i32::from(after.is_transfer),
                i32::from(after.user_locked_category),
                after.updated_at,
                after.id,
            ])?;

        if tags_updated {
            replace_transaction_tags(&tx_guard, &after.id, &after.tag_ids)?;
        }

        record_op_log(
            &tx_guard,
            &user.id,
            "transaction",
            &after.id,
            "update",
            Some(serde_json::to_string(&before)?),
            Some(serde_json::to_string(&after)?),
        )?;
        tx_guard.commit()?;

        after
    };

    state.emit_event(
        "transaction_updated",
        serde_json::json!({ "id": updated.id, "is_reviewed": updated.is_reviewed }),
    );
    Ok(Json(updated))
}

async fn delete_transaction(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
) -> ApiResult<Json<serde_json::Value>> {
    let db = state.lock_db()?;
    let before = load_visible_transaction_by_id(db.conn(), &id, &user.id)?
        .ok_or_else(|| ApiError::not_found(format!("transaction '{id}' not found")))?;

    let acct_conn_id: Option<String> = db
        .conn()
        .query_row(
            "SELECT connection_id FROM accounts WHERE id = ?1",
            [&before.account_id],
            |r| r.get(0),
        )
        .optional()?
        .flatten();
    let now = Utc::now().to_rfc3339();
    // H81: Record `deleted_at` and any transaction IDs on this account with `created_at >= deleted_at`
    // (O(1) same-timestamp tie-break) so post-delete Undo fallback establishes true insertion
    // provenance independent of mutable date/amount fields and immune to SQLite rowid reuse.
    let same_ts_ids_at_delete: Vec<String> = {
        let mut stmt = db.conn().prepare(
            "SELECT id FROM transactions
             WHERE account_id = ?1
               AND parent_transaction_id IS NULL
               AND created_at >= ?2
               AND id != ?3",
        )?;
        let rows = stmt
            .query_map(
                rusqlite::params![&before.account_id, &now, &id],
                |r| r.get::<_, String>(0),
            )?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };

    // M58: Snapshot any statement-promotion provenance before `ON DELETE CASCADE` removes it
    // so Undo restores settlement handoff eligibility alongside the transaction.
    let promoted_pending_retired: Option<i64> = db
        .conn()
        .query_row(
            "SELECT retired FROM statement_promoted_pending WHERE transaction_id = ?1",
            [&id],
            |r| r.get(0),
        )
        .optional()?;

    db.conn()
        .execute("DELETE FROM transactions WHERE id = ?1", [&id])?;
    record_op_log(
        db.conn(),
        &user.id,
        "transaction",
        &id,
        "delete",
        Some(serde_json::to_string(&before)?),
        Some(
            serde_json::json!({
                "connection_id": acct_conn_id,
                "deleted_at": now,
                "same_ts_ids_at_delete": same_ts_ids_at_delete,
                "statement_promoted_pending_retired": promoted_pending_retired
            })
            .to_string(),
        ),
    )?;

    Ok(Json(serde_json::json!({ "deleted": true, "id": id })))
}

#[derive(Debug, Deserialize)]
struct SplitTransactionRequest {
    splits: Vec<TransactionSplitInput>,
}

async fn split_transaction(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
    Json(req): Json<SplitTransactionRequest>,
) -> ApiResult<Json<Vec<Transaction>>> {
    if req.splits.len() < 2 {
        return Err(ApiError::bad_request(
            "at least 2 split rows are required",
        ));
    }

    let db = state.lock_db()?;
    let parent = load_visible_transaction_by_id(db.conn(), &id, &user.id)?
        .ok_or_else(|| ApiError::not_found(format!("transaction '{id}' not found")))?;

    let split_sum: i64 = req.splits.iter().map(|s| s.amount_cents).sum();
    if split_sum != parent.amount_cents {
        return Err(ApiError::bad_request(format!(
            "split amounts ({split_sum}) must sum exactly to parent amount ({})",
            parent.amount_cents
        )));
    }

    let now = Utc::now().to_rfc3339();
    let mut children = Vec::with_capacity(req.splits.len());
    let tx_guard = db.conn().unchecked_transaction()?;

    // Hide & mark parent reviewed; insert child splits.
    tx_guard.execute(
        "UPDATE transactions SET is_hidden = 1, is_reviewed = 1, updated_at = ?1 WHERE id = ?2",
        rusqlite::params![now, parent.id],
    )?;

    for (idx, sp) in req.splits.iter().enumerate() {
        let merchant = sp
            .merchant_name
            .clone()
            .filter(|m| !m.trim().is_empty())
            .unwrap_or_else(|| parent.merchant_name.clone());
        let child = Transaction {
            id: format!("tx-{}", Uuid::new_v4()),
            account_id: parent.account_id.clone(),
            external_id: None,
            fingerprint: format!("{}-split-{idx}", parent.fingerprint),
            posted_date: parent.posted_date.clone(),
            authorized_date: parent.authorized_date.clone(),
            amount_cents: sp.amount_cents,
            currency: parent.currency.clone(),
            raw_name: parent.raw_name.clone(),
            merchant_name: merchant,
            category_id: sp.category_id.clone(),
            notes: sp.notes.clone().unwrap_or_else(|| parent.notes.clone()),
            is_pending: parent.is_pending,
            is_reviewed: true,
            is_hidden: false,
            is_transfer: parent.is_transfer,
            transfer_pair_id: None,
            parent_transaction_id: Some(parent.id.clone()),
            ai_confidence: None,
            ai_provider_id: None,
            ai_suggested_category_id: None,
            ai_scores: None,
            ai_privacy_scope: None,
            ai_latency_ms: None,
            provider_category: None,
            payment_channel: None,
            user_locked_category: sp.category_id.is_some(),
            tag_ids: sp.tag_ids.clone(),
            created_at: now.clone(),
            updated_at: now.clone(),
        };
        insert_transaction_row(&tx_guard, &child)?;
        children.push(child);
    }

    let child_ids: Vec<String> = children.iter().map(|c| c.id.clone()).collect();
    record_op_log(
        &tx_guard,
        &user.id,
        "transaction",
        &parent.id,
        "split",
        Some(serde_json::to_string(&parent)?),
        Some(serde_json::to_string(&child_ids)?),
    )?;
    tx_guard.commit()?;

    Ok(Json(children))
}

#[derive(Debug, Deserialize)]
struct BulkUpdateRequest {
    ids: Vec<String>,
    is_reviewed: Option<bool>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    category_id: Option<Option<String>>,
    merchant_name: Option<String>,
    tag_ids: Option<Vec<String>>,
}

async fn bulk_update_transactions(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(req): Json<BulkUpdateRequest>,
) -> ApiResult<Json<usize>> {
    if req.ids.is_empty() {
        return Ok(Json(0));
    }

    let trimmed_merchant = req
        .merchant_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let db = state.lock_db()?;
    let now = Utc::now().to_rfc3339();
    let mut before_list: Vec<Transaction> = Vec::new();

    let cat_is_transfer: Option<bool> = match req.category_id.as_ref().and_then(|o| o.as_deref()) {
        Some(cid) => db
            .conn()
            .query_row(
                "SELECT is_transfer FROM categories WHERE id = ?1",
                [cid],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
            .map(|v| v != 0),
        None => None,
    };

    // Deduplicate IDs while preserving caller order so duplicate IDs cannot corrupt `before_list`.
    let mut seen_ids = std::collections::HashSet::with_capacity(req.ids.len());
    let unique_ids: Vec<String> = req
        .ids
        .iter()
        .filter(|id| seen_ids.insert((*id).clone()))
        .cloned()
        .collect();

    let tx_guard = db.conn().unchecked_transaction()?;
    let mut visible_by_id = load_visible_transactions_by_ids(&tx_guard, &unique_ids, &user.id)?;
    let mut updated_ids: Vec<String> = Vec::with_capacity(visible_by_id.len());

    {
        let mut update_stmt = tx_guard.prepare_cached(
            "UPDATE transactions
             SET is_reviewed = ?1, category_id = ?2, merchant_name = ?3,
                 is_transfer = ?4, user_locked_category = ?5, updated_at = ?6
             WHERE id = ?7",
        )?;
        for id in &unique_ids {
            let Some(before) = visible_by_id.remove(id) else {
                continue;
            };
            let mut after = before.clone();
            if let Some(reviewed) = req.is_reviewed {
                after.is_reviewed = reviewed;
            }
            if let Some(ref cat_opt) = req.category_id {
                after.category_id = cat_opt.clone();
                after.user_locked_category = after.category_id.is_some();
                match cat_is_transfer {
                    Some(true) => after.is_transfer = true,
                    Some(false) if after.transfer_pair_id.is_none() => after.is_transfer = false,
                    None if after.category_id.is_none() && after.transfer_pair_id.is_none() => {
                        after.is_transfer = false;
                    }
                    _ => {}
                }
            }
            if let Some(ref merchant) = trimmed_merchant {
                after.merchant_name = merchant.clone();
            }
            if let Some(ref tags) = req.tag_ids {
                after.tag_ids = tags.clone();
            }

            update_stmt.execute(rusqlite::params![
                i32::from(after.is_reviewed),
                after.category_id,
                after.merchant_name,
                i32::from(after.is_transfer),
                i32::from(after.user_locked_category),
                now,
                after.id,
            ])?;
            updated_ids.push(after.id);
            before_list.push(before);
        }
    }

    if let Some(ref tags) = req.tag_ids {
        if !updated_ids.is_empty() {
            for chunk in updated_ids.chunks(499) {
                let placeholders = std::iter::repeat_n("?", chunk.len())
                    .collect::<Vec<_>>()
                    .join(",");
                let sql = format!(
                    "DELETE FROM transaction_tags WHERE transaction_id IN ({placeholders})"
                );
                tx_guard.execute(
                    &sql,
                    rusqlite::params_from_iter(chunk.iter().map(String::as_str)),
                )?;
            }
            if !tags.is_empty() {
                let mut ins_stmt = tx_guard.prepare_cached(
                    "INSERT OR IGNORE INTO transaction_tags (transaction_id, tag_id) VALUES (?1, ?2)",
                )?;
                for tx_id in &updated_ids {
                    for tag_id in tags {
                        ins_stmt.execute(rusqlite::params![tx_id, tag_id])?;
                    }
                }
            }
        }
    }

    let count = before_list.len();
    if count > 0 {
        record_op_log(
            &tx_guard,
            &user.id,
            "transaction",
            "bulk",
            "bulk_update",
            Some(serde_json::to_string(&before_list)?),
            None,
        )?;
    }
    tx_guard.commit()?;

    Ok(Json(count))
}

#[derive(Debug, Default, Deserialize)]
struct CategorizeBatchRequest {
    #[serde(default = "default_true")]
    recategorize_suggested: bool,
    #[serde(default = "default_true")]
    detect_transfers: bool,
}

fn default_true() -> bool {
    true
}

async fn categorize_transactions_batch(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    body: Option<Json<CategorizeBatchRequest>>,
) -> ApiResult<Json<CategorizeSummary>> {
    let req = body.map(|Json(b)| b).unwrap_or_else(|| CategorizeBatchRequest {
        recategorize_suggested: true,
        detect_transfers: true,
    });
    let start_gen = state.vault_generation();
    let summary = run_categorization_pipeline(
        &state,
        CategorizeOptions {
            account_ids: None,
            user_id: Some(user.id),
            recategorize_suggested: req.recategorize_suggested,
            detect_transfers: req.detect_transfers,
            max_inline_ai_groups: None,
        },
    )
    .await?;
    if summary.cancelled || state.vault_generation() != start_gen {
        return Err(ApiError::conflict(
            "Vault was reset while categorization was running; please retry if needed.",
        ));
    }
    state.emit_event("categorization_completed", serde_json::json!(&summary));
    Ok(Json(summary))
}

#[derive(Debug, Serialize)]
pub struct UndoResponse {
    pub undone: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

async fn undo_last_operation(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> ApiResult<Json<UndoResponse>> {
    let db = state.lock_db()?;
    let tx_guard = db.conn().unchecked_transaction()?;
    let conn: &Connection = &tx_guard;

    struct OpLogRow {
        id: String,
        entity_type: String,
        entity_id: String,
        op_kind: String,
        before_json: Option<String>,
        after_json: Option<String>,
        created_at: String,
    }

    let row: Option<OpLogRow> = conn
        .query_row(
            "SELECT id, entity_type, entity_id, op_kind, before_json, after_json, created_at
             FROM op_log
             WHERE user_id = ?1 AND undone_at IS NULL
               AND op_kind NOT IN ('purge', 'reset')
             ORDER BY created_at DESC, rowid DESC
             LIMIT 1",
            [&user.id],
            |r| {
                Ok(OpLogRow {
                    id: r.get(0)?,
                    entity_type: r.get(1)?,
                    entity_id: r.get(2)?,
                    op_kind: r.get(3)?,
                    before_json: r.get(4)?,
                    after_json: r.get(5)?,
                    created_at: r.get(6)?,
                })
            },
        )
        .optional()?;

    let Some(OpLogRow {
        id: op_id,
        entity_type,
        entity_id,
        op_kind,
        before_json,
        after_json,
        created_at: op_created_at,
    }) = row
    else {
        return Ok(Json(UndoResponse {
            undone: false,
            description: None,
        }));
    };

    let description = match (entity_type.as_str(), op_kind.as_str()) {
        ("transaction", "update") => {
            if let Some(raw) = before_json {
                let prev: Transaction = serde_json::from_str(&raw)?;
                ensure_transaction_undo_authorized(conn, &prev.id, &user.id)?;
                restore_transaction_fields(conn, &prev, &user.id)?;
                format!("Reverted edit on {}", prev.merchant_name)
            } else {
                "Reverted transaction edit".to_string()
            }
        }
        ("transaction", "bulk_update") | ("transaction", "rule_apply") => {
            if let Some(raw) = before_json {
                let prev_list: Vec<Transaction> = serde_json::from_str(&raw)?;
                // H99: Revalidate current account visibility across all surviving rows BEFORE
                // applying any mutation so a newly private account is never partially mutated.
                let ids: Vec<&str> = prev_list.iter().map(|p| p.id.as_str()).collect();
                ensure_transactions_undo_authorized_batch(conn, &ids, &user.id)?;
                let mut n = 0;
                for prev in &prev_list {
                    n += usize::from(restore_transaction_fields(conn, prev, &user.id)?);
                }
                match n {
                    0 => "No remaining transactions to restore".to_owned(),
                    1 => "Reverted bulk update on 1 transaction".to_owned(),
                    _ => format!("Reverted bulk update on {n} transactions"),
                }
            } else {
                "Reverted bulk update".to_string()
            }
        }
        ("transaction", "split") => {
            let child_ids: Vec<String> = after_json
                .as_deref()
                .and_then(|raw_children| serde_json::from_str::<Vec<String>>(raw_children).ok())
                .unwrap_or_default();
            let parent_opt: Option<Transaction> = before_json
                .as_deref()
                .map(serde_json::from_str)
                .transpose()?;
            // H99: Revalidate current account visibility for parent and all split children
            // before deleting any child rows or restoring the parent.
            let mut auth_ids: Vec<&str> = Vec::with_capacity(child_ids.len() + 2);
            auth_ids.push(entity_id.as_str());
            if let Some(ref parent) = parent_opt {
                auth_ids.push(parent.id.as_str());
            }
            for cid in &child_ids {
                auth_ids.push(cid.as_str());
            }
            ensure_transactions_undo_authorized_batch(conn, &auth_ids, &user.id)?;
            for cid in &child_ids {
                conn.execute(
                    "DELETE FROM transactions
                     WHERE id = ?1
                       AND account_id IN (
                           SELECT id FROM accounts WHERE visibility = 'shared' OR owner_user_id = ?2
                       )",
                    rusqlite::params![cid, &user.id],
                )?;
            }
            if let Some(parent) = parent_opt {
                restore_transaction_fields(conn, &parent, &user.id)?;
                format!("Reverted split on {}", parent.merchant_name)
            } else {
                "Reverted transaction split".to_string()
            }
        }
        ("transaction", "create") => {
            // H99: Revalidate current account visibility before deleting a created transaction.
            ensure_transaction_undo_authorized(conn, &entity_id, &user.id)?;
            // H87: Never delete a transaction via manual-create Undo once a bank feed has
            // bound a provider external_id onto that row (e.g. via pending promotion or rebind).
            let bound_ext_id: Option<Option<String>> = conn
                .query_row(
                    "SELECT external_id FROM transactions WHERE id = ?1",
                    [&entity_id],
                    |r| r.get(0),
                )
                .optional()?;
            if bound_ext_id
                .flatten()
                .as_deref()
                .is_some_and(|s| !s.is_empty())
            {
                return Err(ApiError::conflict(
                    "Cannot undo manual creation because this transaction is now linked to a bank feed.",
                ));
            }
            conn.execute(
                "DELETE FROM transactions
                 WHERE id = ?1
                   AND account_id IN (
                       SELECT id FROM accounts WHERE visibility = 'shared' OR owner_user_id = ?2
                   )",
                rusqlite::params![&entity_id, &user.id],
            )?;
            "Deleted newly created transaction".to_string()
        }
        ("transaction", "delete") => {
            if let Some(raw) = before_json {
                let mut prev: Transaction = serde_json::from_str(&raw)?;
                let acct_meta: Option<(Option<String>, String, String)> = conn
                    .query_row(
                        "SELECT connection_id, visibility, owner_user_id FROM accounts WHERE id = ?1",
                        [&prev.account_id],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .optional()?;
                if let Some((current_conn_id, vis, owner_id)) = acct_meta {
                    // H47: Recheck account visibility on Undo so a member cannot restore
                    // into an account that became private to another household member.
                    if vis == "private" && owner_id != user.id {
                        return Err(ApiError::forbidden(
                            "Cannot undo a deletion on another household member's private account.",
                        ));
                    }
                    // H47: Only preserve `external_id` if the account still belongs to the
                    // exact same provider connection recorded at delete time AND the ID is not
                    // already claimed; otherwise clear it so stale provider IDs from a detached
                    // or replaced feed can never collide on a promoted feed's backfill.
                    let after_val = after_json
                        .as_deref()
                        .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok());
                    let recorded_conn_id = after_val
                        .as_ref()
                        .and_then(|v| v.get("connection_id").and_then(|c| c.as_str()).map(str::to_string));
                    let deleted_at = after_val
                        .as_ref()
                        .and_then(|v| v.get("deleted_at").and_then(|s| s.as_str()).map(str::to_string));
                    let same_ts_ids_at_delete: Option<std::collections::HashSet<String>> = after_val
                        .as_ref()
                        .and_then(|v| v.get("same_ts_ids_at_delete").and_then(|a| a.as_array()))
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|x| x.as_str().map(str::to_string))
                                .collect()
                        });
                    let promoted_pending_retired: Option<i64> = after_val.as_ref().and_then(|v| {
                        v.get("statement_promoted_pending_retired")
                            .and_then(|x| x.as_i64())
                    });
                    let same_feed = recorded_conn_id.is_some() && recorded_conn_id == current_conn_id;
                    let existing_same_ext_id: Option<String> = prev
                        .external_id
                        .as_deref()
                        .and_then(|ext| {
                            conn.query_row(
                                "SELECT id FROM transactions WHERE account_id = ?1 AND external_id = ?2",
                                rusqlite::params![&prev.account_id, ext],
                                |r| r.get::<_, String>(0),
                            )
                            .optional()
                            .ok()
                            .flatten()
                        });
                    let reconcile_target_id: Option<String> = if same_feed {
                        existing_same_ext_id.clone()
                    } else {
                        None
                    };
                    // H75/H76/H81/H89: Only reconcile against a DIFFERENT provider external_id when
                    // the account has switched to a different active connection (`!same_feed &&
                    // current_conn_id.is_some()`), proving a cross-feed provider-ID handoff, AND
                    // the candidate is a synced row provably inserted strictly after deletion.
                    // On the SAME connection (`same_feed == true`), a different provider ID is a
                    // distinct purchase B and must NEVER be collapsed by undoing A (H89).
                    let reconcile_target_id = if let Some(id) = reconcile_target_id {
                        Some(id)
                    } else if !same_feed
                        && current_conn_id.is_some()
                        && prev.external_id.is_some()
                        && recorded_conn_id.is_some()
                    {
                        let cands: Vec<(String, String, String, String, String)> = {
                            let mut cand_stmt = conn.prepare(
                                "SELECT id, fingerprint, merchant_name, raw_name, created_at
                                 FROM transactions
                                 WHERE account_id = ?1
                                   AND parent_transaction_id IS NULL
                                   AND external_id IS NOT NULL
                                   AND posted_date = ?2
                                   AND amount_cents = ?3
                                   AND UPPER(currency) = UPPER(?4)
                                   AND is_pending = ?5",
                            )?;
                            let rows = cand_stmt
                                .query_map(
                                    rusqlite::params![
                                        &prev.account_id,
                                        &prev.posted_date,
                                        prev.amount_cents,
                                        &prev.currency,
                                        i32::from(prev.is_pending),
                                    ],
                                    |r| {
                                        Ok((
                                            r.get(0)?,
                                            r.get(1)?,
                                            r.get(2)?,
                                            r.get(3)?,
                                            r.get(4)?,
                                        ))
                                    },
                                )?
                                .collect::<Result<Vec<_>, _>>()?;
                            rows
                        };
                        let matching: Vec<String> = cands
                            .into_iter()
                            .filter(|(id, fp, merch, raw, created_at)| {
                                let is_post_delete = match (deleted_at.as_deref(), same_ts_ids_at_delete.as_ref()) {
                                    (Some(del_ts), Some(pre_ids)) => {
                                        created_at.as_str() >= del_ts && !pre_ids.contains(id)
                                    }
                                    (Some(del_ts), None) => created_at.as_str() > del_ts,
                                    (None, _) => created_at.as_str() > op_created_at.as_str(),
                                };
                                is_post_delete
                                    && (*fp == prev.fingerprint
                                        || hearth_connectors::reconcile::merchant_similarity(
                                            merch,
                                            &prev.merchant_name,
                                        )
                                        .max(hearth_connectors::reconcile::merchant_similarity(
                                            raw,
                                            &prev.raw_name,
                                        ))
                                        .max(hearth_connectors::reconcile::merchant_similarity(
                                            merch,
                                            &prev.raw_name,
                                        ))
                                        .max(hearth_connectors::reconcile::merchant_similarity(
                                            raw,
                                            &prev.merchant_name,
                                        ))
                                            >= 0.80)
                            })
                            .map(|(id, _, _, _, _)| id)
                            .collect();
                        if matching.len() > 1 {
                            return Err(ApiError::conflict(
                                "Cannot undo deletion because multiple matching reimported transactions already exist on this account.",
                            ));
                        }
                        matching.into_iter().next()
                    } else {
                        None
                    };

                    if let Some(existing_id) = reconcile_target_id {
                            // H53/H58/H64/H75: The provider (same or promoted feed) already
                            // reimported this purchase before Undo. Refuse to overwrite newer
                            // user edits and leave the Undo record unconsumed.
                            let existing_tx =
                                load_visible_transaction_by_id(conn, &existing_id, &user.id)?
                                    .ok_or_else(|| {
                                        ApiError::forbidden(
                                            "Cannot undo deletion because the reimported transaction is not accessible.",
                                        )
                                    })?;
                            let has_splits: bool = conn.query_row(
                                "SELECT EXISTS(SELECT 1 FROM transactions WHERE parent_transaction_id = ?1)",
                                [&existing_id],
                                |r| r.get(0),
                            )?;
                            let bulk_needle = format!("\"id\":\"{existing_id}\"");
                            let has_newer_op_log_edit: bool = conn.query_row(
                                "SELECT EXISTS(
                                    SELECT 1 FROM op_log
                                    WHERE undone_at IS NULL
                                      AND entity_type = 'transaction'
                                      AND (
                                          (entity_id = ?1 AND op_kind IN ('update', 'split'))
                                          OR (op_kind IN ('bulk_update', 'rule_apply') AND before_json LIKE ?2)
                                      )
                                )",
                                rusqlite::params![&existing_id, format!("%{bulk_needle}%")],
                                |r| r.get(0),
                            )?;
                            let mut existing_tags = existing_tx.tag_ids.clone();
                            existing_tags.sort();
                            let mut prev_tags = prev.tag_ids.clone();
                            prev_tags.sort();
                            let has_conflicting_user_fields = (existing_tx.is_reviewed
                                && (!prev.is_reviewed
                                    || existing_tx.category_id != prev.category_id
                                    || existing_tx.merchant_name != prev.merchant_name
                                    || existing_tx.notes != prev.notes
                                    || existing_tags != prev_tags))
                                || (existing_tx.is_hidden && !prev.is_hidden)
                                || existing_tx.transfer_pair_id.is_some()
                                || (existing_tx.is_transfer && !prev.is_transfer)
                                || (existing_tx.user_locked_category
                                    && existing_tx.category_id != prev.category_id)
                                || (!existing_tx.notes.trim().is_empty()
                                    && existing_tx.notes != prev.notes)
                                || (!existing_tags.is_empty() && existing_tags != prev_tags);
                            if has_splits || has_newer_op_log_edit || has_conflicting_user_fields {
                                return Err(ApiError::conflict(
                                    "Cannot undo deletion because the reimported transaction already has newer edits.",
                                ));
                            }

                            let mut target = prev.clone();
                            target.id = existing_id;
                            restore_transaction_fields(conn, &target, &user.id)?;
                            format!("Reconciled restored edits onto {}", prev.merchant_name)
                    } else {
                        if !same_feed || existing_same_ext_id.is_some() {
                            prev.external_id = None;
                        }
                        insert_transaction_row(conn, &prev)?;
                        if let Some(retired_flag) = promoted_pending_retired {
                            if same_feed && existing_same_ext_id.is_none() {
                                conn.execute(
                                    "INSERT OR REPLACE INTO statement_promoted_pending (transaction_id, retired)
                                     VALUES (?1, ?2)",
                                    rusqlite::params![&prev.id, if retired_flag != 0 { 1 } else { 0 }],
                                )?;
                            }
                        }
                        format!("Restored deleted transaction {}", prev.merchant_name)
                    }
                } else {
                    "Skipped restore because the account was removed".to_string()
                }
            } else {
                "Restored deleted transaction".to_string()
            }
        }
        _ => format!("Undid {op_kind} on {entity_type}"),
    };

    let now = Utc::now().to_rfc3339();
    conn.execute(
        "UPDATE op_log SET undone_at = ?1 WHERE id = ?2",
        rusqlite::params![now, op_id],
    )?;
    tx_guard.commit()?;

    Ok(Json(UndoResponse {
        undone: true,
        description: Some(description),
    }))
}

fn replace_transaction_tags(conn: &Connection, tx_id: &str, tag_ids: &[String]) -> ApiResult<()> {
    conn.prepare_cached("DELETE FROM transaction_tags WHERE transaction_id = ?1")?
        .execute([tx_id])?;
    if !tag_ids.is_empty() {
        let mut stmt = conn.prepare_cached(
            "INSERT OR IGNORE INTO transaction_tags (transaction_id, tag_id) VALUES (?1, ?2)",
        )?;
        for tag_id in tag_ids {
            stmt.execute(rusqlite::params![tx_id, tag_id])?;
        }
    }
    Ok(())
}

fn ensure_transactions_undo_authorized_batch(
    conn: &Connection,
    tx_ids: &[&str],
    user_id: &str,
) -> ApiResult<()> {
    if tx_ids.is_empty() {
        return Ok(());
    }
    for chunk in tx_ids.chunks(499) {
        let placeholders = std::iter::repeat_n("?", chunk.len())
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "SELECT EXISTS(
                SELECT 1
                FROM transactions t
                JOIN accounts a ON a.id = t.account_id
                WHERE a.visibility = 'private' AND a.owner_user_id != ?
                  AND t.id IN ({placeholders})
             )"
        );
        let mut stmt = conn.prepare(&sql)?;
        let params = rusqlite::params_from_iter(
            std::iter::once(user_id).chain(chunk.iter().copied()),
        );
        let forbidden: bool = stmt.query_row(params, |r| r.get(0))?;
        if forbidden {
            return Err(ApiError::forbidden(
                "Cannot undo an operation on another household member's private account.",
            ));
        }
    }
    Ok(())
}

fn ensure_transaction_undo_authorized(
    conn: &Connection,
    tx_id: &str,
    user_id: &str,
) -> ApiResult<()> {
    let owner_vis: Option<(String, String)> = conn
        .prepare_cached(
            "SELECT a.visibility, a.owner_user_id
             FROM transactions t
             JOIN accounts a ON a.id = t.account_id
             WHERE t.id = ?1",
        )?
        .query_row([tx_id], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?;
    if let Some((vis, owner_id)) = owner_vis {
        if vis == "private" && owner_id != user_id {
            return Err(ApiError::forbidden(
                "Cannot undo an operation on another household member's private account.",
            ));
        }
    }
    Ok(())
}

fn restore_transaction_fields(
    conn: &Connection,
    tx: &Transaction,
    user_id: &str,
) -> ApiResult<bool> {
    // A bulk edit can outlive an account merge. Leave retired duplicates and
    // newly split bank parents alone while still undoing the rest of the edit.
    // Restore manual `is_transfer` when the row is not currently linked via `transfer_pair_id` (M48).
    // H99: Always enforce current account visibility inside the UPDATE itself.
    let changed = conn
        .prepare_cached(
            "UPDATE transactions
             SET category_id = ?1, merchant_name = ?2, notes = ?3,
                 is_reviewed = ?4, is_hidden = ?5, user_locked_category = ?6,
                 is_transfer = CASE WHEN transfer_pair_id IS NULL THEN ?7 ELSE is_transfer END,
                 updated_at = ?8
             WHERE id = ?9
               AND EXISTS (
                   SELECT 1 FROM accounts a
                   WHERE a.id = transactions.account_id
                     AND (a.visibility = 'shared' OR a.owner_user_id = ?10)
               )
               AND (?5 OR NOT EXISTS (
                   SELECT 1 FROM transactions child WHERE child.parent_transaction_id = ?9
               ))",
        )?
        .execute(rusqlite::params![
            tx.category_id,
            tx.merchant_name,
            tx.notes,
            i32::from(tx.is_reviewed),
            i32::from(tx.is_hidden),
            i32::from(tx.user_locked_category),
            i32::from(tx.is_transfer),
            Utc::now().to_rfc3339(),
            tx.id,
            user_id,
        ])?;
    if changed > 0 {
        replace_transaction_tags(conn, &tx.id, &tx.tag_ids)?;
    }
    Ok(changed > 0)
}

pub(super) fn insert_transaction_row(conn: &Connection, tx: &Transaction) -> ApiResult<()> {
    let ai_scores_json = tx
        .ai_scores
        .as_ref()
        .map(serde_json::to_string)
        .transpose()?;
    let ai_privacy_scope = tx.ai_privacy_scope.map(|s| s.as_str());
    let ai_latency_ms = tx.ai_latency_ms.and_then(|v| i64::try_from(v).ok());
    conn.prepare_cached(
        "INSERT INTO transactions (
            id, account_id, external_id, fingerprint, posted_date, authorized_date,
            amount_cents, currency, raw_name, merchant_name, category_id, notes,
            is_pending, is_reviewed, is_hidden, is_transfer, transfer_pair_id,
            parent_transaction_id, ai_confidence, ai_provider_id,
            ai_suggested_category_id, user_locked_category, created_at, updated_at,
            ai_scores_json, ai_privacy_scope, ai_latency_ms,
            provider_category, payment_channel
         ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6,
            ?7, ?8, ?9, ?10, ?11, ?12,
            ?13, ?14, ?15, ?16, ?17,
            ?18, ?19, ?20,
            ?21, ?22, ?23, ?24,
            ?25, ?26, ?27,
            ?28, ?29
         )",
    )?.execute(
        rusqlite::params![
            tx.id,
            tx.account_id,
            tx.external_id,
            tx.fingerprint,
            tx.posted_date,
            tx.authorized_date,
            tx.amount_cents,
            tx.currency,
            tx.raw_name,
            tx.merchant_name,
            tx.category_id,
            tx.notes,
            i32::from(tx.is_pending),
            i32::from(tx.is_reviewed),
            i32::from(tx.is_hidden),
            i32::from(tx.is_transfer),
            tx.transfer_pair_id,
            tx.parent_transaction_id,
            tx.ai_confidence,
            tx.ai_provider_id,
            tx.ai_suggested_category_id,
            i32::from(tx.user_locked_category),
            tx.created_at,
            tx.updated_at,
            ai_scores_json,
            ai_privacy_scope,
            ai_latency_ms,
            tx.provider_category,
            tx.payment_channel,
        ],
    )?;
    if !tx.tag_ids.is_empty() {
        let mut stmt = conn.prepare_cached(
            "INSERT OR IGNORE INTO transaction_tags (transaction_id, tag_id) VALUES (?1, ?2)",
        )?;
        for tag_id in &tx.tag_ids {
            stmt.execute(rusqlite::params![&tx.id, tag_id])?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn double_option_deserializes_omitted_null_and_value() {
        let omitted: BulkUpdateRequest = serde_json::from_str(r#"{"ids":["tx-1"]}"#).unwrap();
        assert_eq!(omitted.category_id, None);

        let explicit_null: BulkUpdateRequest =
            serde_json::from_str(r#"{"ids":["tx-1"],"category_id":null}"#).unwrap();
        assert_eq!(explicit_null.category_id, Some(None));

        let present: BulkUpdateRequest =
            serde_json::from_str(r#"{"ids":["tx-1"],"category_id":"cat-dining"}"#).unwrap();
        assert_eq!(present.category_id, Some(Some("cat-dining".to_string())));

        let patch_null: UpdateTransactionRequest =
            serde_json::from_str(r#"{"category_id":null}"#).unwrap();
        assert_eq!(patch_null.category_id, Some(None));
    }

    #[test]
    fn parse_search_query_splits_punctuation_and_skips_bare_symbols() {
        let parsed = parse_search_query("Trader Joe's AT&T --- _ 7-Eleven");
        assert_eq!(
            parsed.fts_terms,
            vec!["Trader", "Joe", "s", "AT", "T", "7", "Eleven"]
        );

        let bare = parse_search_query("category:dining - --- __");
        assert_eq!(bare.category_filters, vec!["dining"]);
        assert!(bare.fts_terms.is_empty());
    }

    #[test]
    fn parse_search_query_supports_multi_facet_or_exclusions_notes_and_splits() {
        let parsed = parse_search_query(
            r#"category:dining category:groceries -category:housing account:"Sapphire Reserve" -account:Savings tag:Tax -tag:Reimbursed has:notes is:split amount:>=$25.50 amount:<=1,200"#,
        );
        assert_eq!(parsed.category_filters, vec!["dining", "groceries"]);
        assert_eq!(parsed.exclude_categories, vec!["housing"]);
        assert_eq!(parsed.account_filters, vec!["sapphire reserve"]);
        assert_eq!(parsed.exclude_accounts, vec!["savings"]);
        assert_eq!(parsed.tag_filters, vec!["tax"]);
        assert_eq!(parsed.exclude_tags, vec!["reimbursed"]);
        assert_eq!(parsed.has_notes, Some(true));
        assert_eq!(parsed.is_split, Some(true));
        assert_eq!(parsed.amount_min_abs_cents, Some(2550));
        assert_eq!(parsed.amount_max_abs_cents, Some(120000));
    }
}
