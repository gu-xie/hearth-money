//! Spend Pulse analytics, Cash Flow & Sankey aggregation, Recurring bills,
//! and Saved Reports CRUD.

use crate::auth::AuthUser;
use crate::db_helpers::{
    load_all_categories, load_visible_transactions, row_to_recurring, row_to_saved_report,
};
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use axum::extract::{Path, Query, State};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use chrono::{Datelike, Utc};
use hearth_core::types::{BaselineWindow, RecurringSeries, SavedReport, SpendPulseReport};
use hearth_rules::{
    compute_spend_pulse_from_db, detect_recurring_series, SpendPulseOptions,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use uuid::Uuid;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/spend-pulse", get(get_spend_pulse))
        .route("/analytics/cash-flow", get(get_cash_flow))
        .route("/recurring", get(list_recurring))
        .route("/recurring/detect", post(detect_recurring))
        .route("/reports", get(list_reports).post(create_report))
        .route("/reports/{id}", delete(delete_report))
}

#[derive(Debug, Deserialize)]
struct SpendPulseQuery {
    month: Option<String>,
    baseline: Option<String>,
    pace_adjusted: Option<bool>,
}

fn parse_baseline_window(raw: &str) -> Result<BaselineWindow, ApiError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "last_month" => Ok(BaselineWindow::LastMonth),
        "avg_3m" | "avg3m" => Ok(BaselineWindow::Avg3m),
        "avg_6m" | "avg6m" => Ok(BaselineWindow::Avg6m),
        "same_month_last_year" => Ok(BaselineWindow::SameMonthLastYear),
        other => Err(ApiError::bad_request(format!(
            "invalid baseline window '{other}' (expected last_month, avg_3m, avg_6m, or same_month_last_year)"
        ))),
    }
}

async fn get_spend_pulse(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Query(q): Query<SpendPulseQuery>,
) -> ApiResult<Json<SpendPulseReport>> {
    let today = Utc::now().date_naive();
    let month = q
        .month
        .filter(|m| !m.trim().is_empty())
        .unwrap_or_else(|| format!("{:04}-{:02}", today.year(), today.month()));

    let baseline_window = match q.baseline.as_deref() {
        Some(raw) if !raw.trim().is_empty() => parse_baseline_window(raw)?,
        _ => BaselineWindow::Avg6m,
    };

    let opts = SpendPulseOptions {
        month,
        as_of_date: Some(today),
        baseline_window,
        pace_adjusted: q.pace_adjusted.unwrap_or(true),
        max_drivers: 10,
    };

    let db = state.lock_db()?;
    let report = compute_spend_pulse_from_db(db.conn(), &user.id, &opts)?;
    Ok(Json(report))
}

#[derive(Debug, Deserialize)]
struct CashFlowQuery {
    month: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct CashFlowNode {
    pub id: String,
    pub label: String,
    pub amount_cents: i64,
    pub kind: &'static str,
}

#[derive(Debug, Serialize)]
pub struct CashFlowReport {
    pub month: String,
    pub income_cents: i64,
    pub expenses_cents: i64,
    pub net_savings_cents: i64,
    pub savings_rate_pct: f64,
    pub income_sources: Vec<CashFlowNode>,
    pub expense_groups: Vec<CashFlowNode>,
}

async fn get_cash_flow(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Query(q): Query<CashFlowQuery>,
) -> ApiResult<Json<CashFlowReport>> {
    let today = Utc::now().date_naive();
    let month = q
        .month
        .filter(|m| !m.trim().is_empty())
        .unwrap_or_else(|| format!("{:04}-{:02}", today.year(), today.month()));

    let db = state.lock_db()?;
    let categories = load_all_categories(db.conn())?;
    let cat_map: BTreeMap<String, _> = categories.into_iter().map(|c| (c.id.clone(), c)).collect();
    let txs = load_visible_transactions(db.conn(), &user.id)?;

    let mut income_cents = 0i64;
    let mut expenses_cents = 0i64;
    let mut income_by_label: BTreeMap<String, i64> = BTreeMap::new();
    let mut expense_by_group: BTreeMap<String, i64> = BTreeMap::new();

    for tx in txs {
        if tx.is_hidden || tx.is_transfer || !tx.posted_date.starts_with(&month) {
            continue;
        }
        let cat = tx
            .category_id
            .as_deref()
            .and_then(|cid| cat_map.get(cid));

        if let Some(c) = cat {
            if c.is_transfer {
                continue;
            }
        }

        if tx.amount_cents > 0 {
            income_cents += tx.amount_cents;
            let label = cat
                .map(|c| c.name.clone())
                .unwrap_or_else(|| "Other Income".to_string());
            *income_by_label.entry(label).or_insert(0) += tx.amount_cents;
        } else if tx.amount_cents < 0 {
            let abs = tx.amount_cents.abs();
            expenses_cents += abs;
            let group = cat
                .map(|c| c.group_name.clone())
                .unwrap_or_else(|| "Uncategorized".to_string());
            *expense_by_group.entry(group).or_insert(0) += abs;
        }
    }

    let net_savings_cents = income_cents - expenses_cents;
    let savings_rate_pct = if income_cents > 0 {
        ((net_savings_cents as f64 / income_cents as f64) * 1000.0).round() / 10.0
    } else {
        0.0
    };

    let mut income_sources: Vec<CashFlowNode> = income_by_label
        .into_iter()
        .enumerate()
        .map(|(i, (label, amount_cents))| CashFlowNode {
            id: format!("inc-{i}"),
            label,
            amount_cents,
            kind: "income",
        })
        .collect();
    income_sources.sort_by_key(|a| std::cmp::Reverse(a.amount_cents));

    let mut expense_groups: Vec<CashFlowNode> = expense_by_group
        .into_iter()
        .enumerate()
        .map(|(i, (label, amount_cents))| CashFlowNode {
            id: format!("exp-{i}"),
            label,
            amount_cents,
            kind: "expense",
        })
        .collect();
    expense_groups.sort_by_key(|a| std::cmp::Reverse(a.amount_cents));

    Ok(Json(CashFlowReport {
        month,
        income_cents,
        expenses_cents,
        net_savings_cents,
        savings_rate_pct,
        income_sources,
        expense_groups,
    }))
}

async fn list_recurring(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> ApiResult<Json<Vec<RecurringSeries>>> {
    let db = state.lock_db()?;
    let mut stmt = db.conn().prepare(
        "SELECT r.id, r.merchant_name, r.category_id, r.account_id, r.cadence,
                r.expected_amount_cents, r.last_amount_cents, r.next_expected_date,
                r.status, r.price_change_pct, r.created_at, r.updated_at
         FROM recurring_series r
         LEFT JOIN accounts a ON a.id = r.account_id
         WHERE r.account_id IS NULL
            OR (a.is_hidden = 0 AND (a.visibility = 'shared' OR a.owner_user_id = ?1))
         ORDER BY r.next_expected_date ASC",
    )?;
    let rows = stmt
        .query_map([&user.id], row_to_recurring)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Json(rows))
}

async fn detect_recurring(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> ApiResult<Json<Vec<RecurringSeries>>> {
    let db = state.lock_db()?;
    let txs = load_visible_transactions(db.conn(), &user.id)?;
    let detected = detect_recurring_series(&txs, Utc::now().date_naive());

    let tx_guard = db.conn().unchecked_transaction()?;
    {
        let mut stmt = tx_guard.prepare_cached(
            "INSERT INTO recurring_series (
                id, merchant_name, category_id, account_id, cadence,
                expected_amount_cents, last_amount_cents, next_expected_date,
                status, price_change_pct, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
             ON CONFLICT(id) DO UPDATE SET
                expected_amount_cents = excluded.expected_amount_cents,
                last_amount_cents = excluded.last_amount_cents,
                next_expected_date = excluded.next_expected_date,
                status = excluded.status,
                price_change_pct = excluded.price_change_pct,
                updated_at = excluded.updated_at",
        )?;
        for s in &detected {
            stmt.execute(rusqlite::params![
                s.id,
                s.merchant_name,
                s.category_id,
                s.account_id,
                s.cadence.as_str(),
                s.expected_amount_cents,
                s.last_amount_cents,
                s.next_expected_date,
                s.status.as_str(),
                s.price_change_pct,
                s.created_at,
                s.updated_at,
            ])?;
        }
    }
    tx_guard.commit()?;

    Ok(Json(detected))
}

async fn list_reports(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> ApiResult<Json<Vec<SavedReport>>> {
    let db = state.lock_db()?;
    let mut stmt = db.conn().prepare(
        "SELECT id, owner_user_id, name, report_type, query_json, created_at, updated_at
         FROM saved_reports
         WHERE owner_user_id = ?1
         ORDER BY created_at DESC",
    )?;
    let rows = stmt
        .query_map([&user.id], row_to_saved_report)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Json(rows))
}

#[derive(Debug, Deserialize)]
struct CreateReportRequest {
    name: String,
    report_type: String,
    query_json: String,
}

async fn create_report(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(req): Json<CreateReportRequest>,
) -> ApiResult<Json<SavedReport>> {
    let name = req.name.trim().to_string();
    if name.is_empty() {
        return Err(ApiError::bad_request("report name is required"));
    }
    let now = Utc::now().to_rfc3339();
    let report = SavedReport {
        id: format!("rep-{}", Uuid::new_v4()),
        owner_user_id: user.id.clone(),
        name,
        report_type: req.report_type,
        query_json: req.query_json,
        created_at: now.clone(),
        updated_at: now,
    };

    let db = state.lock_db()?;
    db.conn().execute(
        "INSERT INTO saved_reports (id, owner_user_id, name, report_type, query_json, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        rusqlite::params![
            report.id,
            report.owner_user_id,
            report.name,
            report.report_type,
            report.query_json,
            report.created_at,
            report.updated_at,
        ],
    )?;

    Ok(Json(report))
}

async fn delete_report(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
) -> ApiResult<Json<serde_json::Value>> {
    let db = state.lock_db()?;
    let affected = db.conn().execute(
        "DELETE FROM saved_reports WHERE id = ?1 AND owner_user_id = ?2",
        rusqlite::params![&id, &user.id],
    )?;
    if affected == 0 {
        return Err(ApiError::not_found(format!("report '{id}' not found")));
    }
    Ok(Json(serde_json::json!({ "deleted": true, "id": id })))
}
