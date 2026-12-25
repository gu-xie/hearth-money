//! Spend Pulse analytics, Cash Flow & Sankey aggregation, Recurring bills,
//! and Saved Reports CRUD.

use crate::auth::AuthUser;
use crate::db_helpers::{
    load_visible_transactions_without_tags, row_to_recurring, row_to_saved_report,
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
    include_income_history: Option<u32>,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub income_history_cents: Option<Vec<i64>>,
}

fn is_valid_year_month(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 7
        && b[4] == b'-'
        && b[0..4].iter().all(u8::is_ascii_digit)
        && b[5..7].iter().all(u8::is_ascii_digit)
}

fn shift_year_month(ym: &str, delta_months: i32) -> Option<String> {
    let year: i32 = ym.get(0..4)?.parse().ok()?;
    let month: i32 = ym.get(5..7)?.parse().ok()?;
    if !(1..=12).contains(&month) {
        return None;
    }
    let total = year * 12 + (month - 1) + delta_months;
    let next_year = total.div_euclid(12);
    let next_month = total.rem_euclid(12) + 1;
    Some(format!("{next_year:04}-{next_month:02}"))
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
    let conn = db.conn();

    let mut income_cents = 0i64;
    let mut expenses_cents = 0i64;
    let mut income_by_label: BTreeMap<String, i64> = BTreeMap::new();
    let mut expense_by_group: BTreeMap<String, i64> = BTreeMap::new();

    let rows: Vec<(bool, String, i64)> = if is_valid_year_month(&month) {
        let start_date = format!("{month}-01");
        let end_date = format!("{month}-31");
        let mut stmt = conn.prepare_cached(
            "SELECT
                CASE WHEN t.amount_cents > 0 THEN 1 ELSE 0 END AS is_income,
                CASE
                    WHEN t.amount_cents > 0 THEN COALESCE(c.name, 'Other Income')
                    ELSE COALESCE(c.group_name, 'Uncategorized')
                END AS label,
                SUM(ABS(t.amount_cents)) AS total_cents
             FROM transactions t
             JOIN accounts a ON a.id = t.account_id
             LEFT JOIN categories c ON c.id = t.category_id
             WHERE a.is_hidden = 0
               AND (a.visibility = 'shared' OR a.owner_user_id = ?1)
               AND t.is_hidden = 0
               AND t.is_transfer = 0
               AND COALESCE(c.is_transfer, 0) = 0
               AND t.amount_cents != 0
               AND t.posted_date >= ?2
               AND t.posted_date <= ?3
             GROUP BY is_income, label",
        )?;
        let out = stmt
            .query_map(rusqlite::params![&user.id, &start_date, &end_date], |r| {
                Ok((r.get::<_, i64>(0)? != 0, r.get::<_, String>(1)?, r.get::<_, i64>(2)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        out
    } else {
        let mut stmt = conn.prepare_cached(
            "SELECT
                CASE WHEN t.amount_cents > 0 THEN 1 ELSE 0 END AS is_income,
                CASE
                    WHEN t.amount_cents > 0 THEN COALESCE(c.name, 'Other Income')
                    ELSE COALESCE(c.group_name, 'Uncategorized')
                END AS label,
                SUM(ABS(t.amount_cents)) AS total_cents
             FROM transactions t
             JOIN accounts a ON a.id = t.account_id
             LEFT JOIN categories c ON c.id = t.category_id
             WHERE a.is_hidden = 0
               AND (a.visibility = 'shared' OR a.owner_user_id = ?1)
               AND t.is_hidden = 0
               AND t.is_transfer = 0
               AND COALESCE(c.is_transfer, 0) = 0
               AND t.amount_cents != 0
               AND substr(t.posted_date, 1, length(?2)) = ?2
             GROUP BY is_income, label",
        )?;
        let out = stmt
            .query_map(rusqlite::params![&user.id, &month], |r| {
                Ok((r.get::<_, i64>(0)? != 0, r.get::<_, String>(1)?, r.get::<_, i64>(2)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        out
    };

    for (is_income, label, total_cents) in rows {
        if is_income {
            income_cents += total_cents;
            *income_by_label.entry(label).or_insert(0) += total_cents;
        } else {
            expenses_cents += total_cents;
            *expense_by_group.entry(label).or_insert(0) += total_cents;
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

    let income_history_cents = if let Some(raw_n) = q.include_income_history {
        let count = raw_n.clamp(1, 24) as usize;
        if is_valid_year_month(&month) {
            let mut months_vec = Vec::with_capacity(count);
            for offset in (0..count).rev() {
                if let Some(m) = shift_year_month(&month, -(offset as i32)) {
                    months_vec.push(m);
                }
            }
            if let (Some(first_m), Some(last_m)) = (months_vec.first(), months_vec.last()) {
                let start_date = format!("{first_m}-01");
                let end_date = format!("{last_m}-31");
                let mut hist_stmt = conn.prepare_cached(
                    "SELECT substr(t.posted_date, 1, 7) AS ym, SUM(t.amount_cents)
                     FROM transactions t
                     JOIN accounts a ON a.id = t.account_id
                     LEFT JOIN categories c ON c.id = t.category_id
                     WHERE a.is_hidden = 0
                       AND (a.visibility = 'shared' OR a.owner_user_id = ?1)
                       AND t.is_hidden = 0
                       AND t.is_transfer = 0
                       AND COALESCE(c.is_transfer, 0) = 0
                       AND t.amount_cents > 0
                       AND t.posted_date >= ?2
                       AND t.posted_date <= ?3
                     GROUP BY ym",
                )?;
                let by_ym: BTreeMap<String, i64> = hist_stmt
                    .query_map(rusqlite::params![&user.id, &start_date, &end_date], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
                    })?
                    .collect::<Result<BTreeMap<_, _>, _>>()?;
                Some(
                    months_vec
                        .iter()
                        .map(|m| by_ym.get(m).copied().unwrap_or(0))
                        .collect(),
                )
            } else {
                None
            }
        } else {
            None
        }
    } else {
        None
    };

    Ok(Json(CashFlowReport {
        month,
        income_cents,
        expenses_cents,
        net_savings_cents,
        savings_rate_pct,
        income_sources,
        expense_groups,
        income_history_cents,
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
    let txs = load_visible_transactions_without_tags(db.conn(), &user.id)?;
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
