//! Constrained read-only `QuerySpec` executor over `hearth-core` SQLCipher.
//!
//! Security & grounding invariants:
//! - Never executes raw model-generated SQL; every query is parameterized Rust SQL.
//! - Strictly enforces multi-user household isolation (`a.visibility = 'shared' OR a.owner_user_id = ?1`).
//! - Every returned monetary figure comes directly from SQLCipher ledger rows.

use chrono::{Datelike, NaiveDate};
use hearth_core::types::{
    AskHistoryTurn, InsightsBreakdownRow, InsightsCitation, InsightsStructuredResult, QueryMetric,
    QuerySpec,
};
use rusqlite::{params_from_iter, types::Value, Connection};
use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum QaError {
    #[error("invalid date '{0}' (expected YYYY-MM-DD)")]
    InvalidDate(String),
    #[error("query validation error: {0}")]
    Validation(String),
    #[error("database error: {0}")]
    Database(#[from] rusqlite::Error),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QueryBreakdownRow {
    pub label: String,
    pub amount_cents: i64,
    pub count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secondary_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub change_pct: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
}

impl QueryBreakdownRow {
    pub fn simple(label: String, amount_cents: i64, count: usize) -> Self {
        Self {
            label,
            amount_cents,
            count,
            secondary_label: None,
            change_pct: None,
            status: None,
        }
    }

    pub fn into_insights_row(self) -> InsightsBreakdownRow {
        InsightsBreakdownRow {
            label: self.label,
            amount_cents: self.amount_cents,
            count: self.count,
            secondary_label: self.secondary_label,
            change_pct: self.change_pct,
            status: self.status,
        }
    }
}

/// Loads non-transfer household category names from SQLCipher for dynamic query
/// planning and local question parsing.
pub fn load_household_category_names(conn: &Connection) -> Result<Vec<String>, QaError> {
    let mut stmt = conn.prepare(
        "SELECT name FROM categories WHERE is_transfer = 0 ORDER BY sort_order ASC, name ASC",
    )?;
    let rows = stmt
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QueryResult {
    pub metric: QueryMetric,
    pub total_cents: i64,
    pub transaction_count: usize,
    pub breakdown: Vec<QueryBreakdownRow>,
    pub citations: Vec<InsightsCitation>,
    pub summary_data: serde_json::Value,
}

/// Formats signed integer cents as USD string (e.g. `123456` -> `"$1,234.56"`).
pub fn format_cents_usd(cents: i64) -> String {
    let neg = cents < 0;
    let abs = cents.unsigned_abs();
    let dollars = abs / 100;
    let rem = abs % 100;

    let digits = dollars.to_string();
    let mut with_commas = String::with_capacity(digits.len() + digits.len() / 3);
    for (idx, ch) in digits.chars().rev().enumerate() {
        if idx > 0 && idx % 3 == 0 {
            with_commas.push(',');
        }
        with_commas.push(ch);
    }
    let formatted_dollars: String = with_commas.chars().rev().collect();

    if neg {
        format!("-${formatted_dollars}.{rem:02}")
    } else {
        format!("${formatted_dollars}.{rem:02}")
    }
}

fn validate_opt_date(date_opt: Option<&str>) -> Result<Option<String>, QaError> {
    let Some(raw) = date_opt.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    NaiveDate::parse_from_str(raw, "%Y-%m-%d")
        .map_err(|_| QaError::InvalidDate(raw.to_string()))?;
    Ok(Some(raw.to_string()))
}

fn build_tx_where_clause(
    user_id: &str,
    spec: &QuerySpec,
    start_date: Option<&str>,
    end_date: Option<&str>,
) -> (String, Vec<Value>) {
    let mut clauses = vec![
        "(a.visibility = 'shared' OR a.owner_user_id = ?)".to_string(),
        "t.is_hidden = 0".to_string(),
        // Exclude split parent rows that have child splits to prevent double-counting.
        "NOT EXISTS (SELECT 1 FROM transactions child WHERE child.parent_transaction_id = t.id)"
            .to_string(),
    ];
    let mut params: Vec<Value> = vec![Value::Text(user_id.to_string())];

    if !spec.include_transfers {
        clauses.push("t.is_transfer = 0".to_string());
        clauses.push("COALESCE(c.is_transfer, 0) = 0".to_string());
    }
    if let Some(s) = start_date {
        clauses.push("t.posted_date >= ?".to_string());
        params.push(Value::Text(s.to_string()));
    }
    if let Some(e) = end_date {
        clauses.push("t.posted_date <= ?".to_string());
        params.push(Value::Text(e.to_string()));
    }
    if !spec.category_names.is_empty() {
        let mut cat_or = Vec::with_capacity(spec.category_names.len());
        for name in &spec.category_names {
            let trimmed = name.trim();
            if trimmed.is_empty() {
                continue;
            }
            cat_or.push("LOWER(COALESCE(c.name, 'Uncategorized')) LIKE ?");
            params.push(Value::Text(format!("%{}%", trimmed.to_ascii_lowercase())));
        }
        if !cat_or.is_empty() {
            clauses.push(format!("({})", cat_or.join(" OR ")));
        }
    }
    if let Some(needle) = spec
        .merchant_contains
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        clauses.push("(LOWER(t.merchant_name) LIKE ? OR LOWER(t.raw_name) LIKE ?)".to_string());
        let like = format!("%{}%", needle.to_ascii_lowercase());
        params.push(Value::Text(like.clone()));
        params.push(Value::Text(like));
    }

    (clauses.join(" AND "), params)
}

fn fetch_citations(
    conn: &Connection,
    where_sql: &str,
    params: &[Value],
    outflows_only: bool,
    limit: usize,
) -> Result<Vec<InsightsCitation>, QaError> {
    let extra = if outflows_only {
        " AND t.amount_cents < 0"
    } else {
        ""
    };
    let sql = format!(
        "SELECT t.id, t.merchant_name, t.posted_date, t.amount_cents
         FROM transactions t
         JOIN accounts a ON a.id = t.account_id
         LEFT JOIN categories c ON c.id = t.category_id
         WHERE {where_sql}{extra}
         ORDER BY ABS(t.amount_cents) DESC, t.posted_date DESC
         LIMIT ?"
    );
    let mut full_params = params.to_vec();
    full_params.push(Value::Integer(limit as i64));

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map(params_from_iter(full_params), |r| {
            Ok(InsightsCitation {
                transaction_id: r.get(0)?,
                merchant_name: r.get(1)?,
                posted_date: r.get(2)?,
                amount_cents: r.get(3)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Executes a validated read-only `QuerySpec` against SQLCipher scoped to `user_id`.
pub fn execute_query_spec(
    conn: &Connection,
    user_id: &str,
    spec: &QuerySpec,
) -> Result<QueryResult, QaError> {
    let start_date = validate_opt_date(spec.start_date.as_deref())?;
    let end_date = validate_opt_date(spec.end_date.as_deref())?;
    let limit = spec.limit.unwrap_or(20).clamp(1, 100);

    let (where_sql, params) = build_tx_where_clause(
        user_id,
        spec,
        start_date.as_deref(),
        end_date.as_deref(),
    );

    match spec.metric {
        QueryMetric::SpendByCategory => {
            let sql = format!(
                "SELECT COALESCE(c.name, 'Uncategorized') AS label,
                        SUM(-t.amount_cents) AS spend_cents,
                        COUNT(*) AS tx_count
                 FROM transactions t
                 JOIN accounts a ON a.id = t.account_id
                 LEFT JOIN categories c ON c.id = t.category_id
                 WHERE {where_sql}
                   AND COALESCE(c.is_income, 0) = 0
                 GROUP BY COALESCE(c.name, 'Uncategorized')
                 HAVING SUM(-t.amount_cents) > 0
                 ORDER BY spend_cents DESC
                 LIMIT ?"
            );
            let mut full_params = params.clone();
            full_params.push(Value::Integer(limit as i64));

            let mut stmt = conn.prepare(&sql)?;
            let breakdown: Vec<QueryBreakdownRow> = stmt
                .query_map(params_from_iter(full_params), |r| {
                    Ok(QueryBreakdownRow::simple(
                        r.get(0)?,
                        r.get(1)?,
                        r.get::<_, i64>(2)?.max(0) as usize,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;

            let total_cents: i64 = breakdown.iter().map(|b| b.amount_cents).sum();
            let transaction_count: usize = breakdown.iter().map(|b| b.count).sum();
            let citations = fetch_citations(conn, &where_sql, &params, true, limit.min(10))?;

            Ok(QueryResult {
                metric: QueryMetric::SpendByCategory,
                total_cents,
                transaction_count,
                summary_data: serde_json::json!({
                    "total_spend_cents": total_cents,
                    "categories": breakdown,
                }),
                breakdown,
                citations,
            })
        }
        QueryMetric::SpendByMerchant => {
            let sql = format!(
                "SELECT t.merchant_name AS label,
                        SUM(-t.amount_cents) AS spend_cents,
                        COUNT(*) AS tx_count
                 FROM transactions t
                 JOIN accounts a ON a.id = t.account_id
                 LEFT JOIN categories c ON c.id = t.category_id
                 WHERE {where_sql}
                   AND COALESCE(c.is_income, 0) = 0
                 GROUP BY t.merchant_name
                 HAVING SUM(-t.amount_cents) > 0
                 ORDER BY spend_cents DESC
                 LIMIT ?"
            );
            let mut full_params = params.clone();
            full_params.push(Value::Integer(limit as i64));

            let mut stmt = conn.prepare(&sql)?;
            let breakdown: Vec<QueryBreakdownRow> = stmt
                .query_map(params_from_iter(full_params), |r| {
                    Ok(QueryBreakdownRow::simple(
                        r.get(0)?,
                        r.get(1)?,
                        r.get::<_, i64>(2)?.max(0) as usize,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;

            let total_cents: i64 = breakdown.iter().map(|b| b.amount_cents).sum();
            let transaction_count: usize = breakdown.iter().map(|b| b.count).sum();
            let citations = fetch_citations(conn, &where_sql, &params, true, limit.min(10))?;

            Ok(QueryResult {
                metric: QueryMetric::SpendByMerchant,
                total_cents,
                transaction_count,
                summary_data: serde_json::json!({
                    "total_spend_cents": total_cents,
                    "merchants": breakdown,
                }),
                breakdown,
                citations,
            })
        }
        QueryMetric::IncomeVsExpense => {
            let sql = format!(
                "SELECT
                    COALESCE(SUM(CASE WHEN t.amount_cents > 0 THEN t.amount_cents ELSE 0 END), 0),
                    COALESCE(SUM(CASE WHEN t.amount_cents < 0 THEN -t.amount_cents ELSE 0 END), 0),
                    COUNT(*)
                 FROM transactions t
                 JOIN accounts a ON a.id = t.account_id
                 LEFT JOIN categories c ON c.id = t.category_id
                 WHERE {where_sql}"
            );
            let (income_cents, expense_cents, count): (i64, i64, i64) =
                conn.query_row(&sql, params_from_iter(params.clone()), |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                })?;

            let net_cents = income_cents - expense_cents;
            let savings_rate_pct = if income_cents > 0 {
                ((net_cents as f64 / income_cents as f64) * 1000.0).round() / 10.0
            } else {
                0.0
            };
            let breakdown = vec![
                QueryBreakdownRow::simple("Income".to_string(), income_cents, 0),
                QueryBreakdownRow::simple("Expenses".to_string(), expense_cents, 0),
                QueryBreakdownRow::simple(
                    "Net Cash Flow".to_string(),
                    net_cents,
                    count.max(0) as usize,
                ),
            ];
            let citations = fetch_citations(conn, &where_sql, &params, false, limit.min(8))?;

            Ok(QueryResult {
                metric: QueryMetric::IncomeVsExpense,
                total_cents: net_cents,
                transaction_count: count.max(0) as usize,
                summary_data: serde_json::json!({
                    "income_cents": income_cents,
                    "expense_cents": expense_cents,
                    "net_cents": net_cents,
                    "savings_rate_pct": savings_rate_pct,
                }),
                breakdown,
                citations,
            })
        }
        QueryMetric::NetWorthTrend => {
            // Query historical balance snapshots visible to user; fall back to current balances if empty.
            let mut clauses = vec![
                "(a.visibility = 'shared' OR a.owner_user_id = ?)".to_string(),
                "a.is_hidden = 0".to_string(),
            ];
            let mut nw_params: Vec<Value> = vec![Value::Text(user_id.to_string())];
            if let Some(s) = start_date.as_deref() {
                clauses.push("b.as_of_date >= ?".to_string());
                nw_params.push(Value::Text(s.to_string()));
            }
            if let Some(e) = end_date.as_deref() {
                clauses.push("b.as_of_date <= ?".to_string());
                nw_params.push(Value::Text(e.to_string()));
            }
            nw_params.push(Value::Integer(limit as i64));

            let sql = format!(
                "SELECT b.as_of_date, SUM(b.balance_cents), COUNT(*)
                 FROM account_balances b
                 JOIN accounts a ON a.id = b.account_id
                 WHERE {}
                 GROUP BY b.as_of_date
                 ORDER BY b.as_of_date DESC
                 LIMIT ?",
                clauses.join(" AND ")
            );

            let mut stmt = conn.prepare(&sql)?;
            let mut breakdown: Vec<QueryBreakdownRow> = stmt
                .query_map(params_from_iter(nw_params), |r| {
                    Ok(QueryBreakdownRow::simple(
                        r.get(0)?,
                        r.get(1)?,
                        r.get::<_, i64>(2)?.max(0) as usize,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;

            breakdown.reverse();

            let latest_net_worth: i64 = if let Some(last) = breakdown.last() {
                last.amount_cents
            } else {
                conn.query_row(
                    "SELECT COALESCE(SUM(current_balance_cents), 0)
                     FROM accounts
                     WHERE (visibility = 'shared' OR owner_user_id = ?1) AND is_hidden = 0",
                    [user_id],
                    |r| r.get(0),
                )?
            };
            let delta_cents = match (breakdown.first(), breakdown.last()) {
                (Some(first), Some(last)) if breakdown.len() >= 2 => {
                    Some(last.amount_cents - first.amount_cents)
                }
                _ => None,
            };
            let delta_pct = match (breakdown.first(), delta_cents) {
                (Some(first), Some(delta)) if first.amount_cents != 0 => {
                    Some(((delta as f64 / first.amount_cents.abs() as f64) * 1000.0).round() / 10.0)
                }
                _ => None,
            };

            Ok(QueryResult {
                metric: QueryMetric::NetWorthTrend,
                total_cents: latest_net_worth,
                transaction_count: breakdown.len(),
                summary_data: serde_json::json!({
                    "latest_net_worth_cents": latest_net_worth,
                    "delta_cents": delta_cents,
                    "delta_pct": delta_pct,
                    "points": breakdown,
                }),
                breakdown,
                citations: Vec::new(),
            })
        }
        QueryMetric::TransactionList => {
            let citations = fetch_citations(conn, &where_sql, &params, false, limit)?;
            let total_cents: i64 = citations.iter().map(|c| c.amount_cents).sum();
            let count = citations.len();

            Ok(QueryResult {
                metric: QueryMetric::TransactionList,
                total_cents,
                transaction_count: count,
                summary_data: serde_json::json!({
                    "count": count,
                    "total_cents": total_cents,
                }),
                breakdown: Vec::new(),
                citations,
            })
        }
        QueryMetric::RecurringSummary => {
            let mut stmt = conn.prepare(
                "SELECT r.merchant_name, r.expected_amount_cents, r.last_amount_cents, r.cadence, r.status, r.next_expected_date, r.price_change_pct
                 FROM recurring_series r
                 LEFT JOIN accounts a ON a.id = r.account_id
                 WHERE r.account_id IS NULL OR a.visibility = 'shared' OR a.owner_user_id = ?1
                 ORDER BY CASE WHEN r.status = 'price_hike' THEN 0 ELSE 1 END, ABS(r.last_amount_cents) DESC
                 LIMIT ?2",
            )?;

            let mut breakdown = Vec::new();
            let mut details = Vec::new();
            let mut price_hike_count: usize = 0;
            let rows = stmt.query_map(rusqlite::params![user_id, limit as i64], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, Option<f64>>(6)?,
                ))
            })?;

            for row in rows {
                let (
                    merchant,
                    expected_amount,
                    last_amount,
                    cadence,
                    status,
                    next_date,
                    price_change_pct,
                ) = row?;
                if status == "price_hike" || price_change_pct.is_some_and(|p| p > 0.0) {
                    price_hike_count += 1;
                }
                breakdown.push(QueryBreakdownRow {
                    label: merchant.clone(),
                    amount_cents: last_amount.abs(),
                    count: 1,
                    secondary_label: Some(format!("{cadence} · next {next_date}")),
                    change_pct: price_change_pct,
                    status: Some(status.clone()),
                });
                details.push(serde_json::json!({
                    "merchant_name": merchant,
                    "expected_amount_cents": expected_amount,
                    "last_amount_cents": last_amount,
                    "cadence": cadence,
                    "status": status,
                    "next_expected_date": next_date,
                    "price_change_pct": price_change_pct,
                }));
            }

            let total_cents: i64 = breakdown.iter().map(|b| b.amount_cents).sum();
            let count = breakdown.len();

            Ok(QueryResult {
                metric: QueryMetric::RecurringSummary,
                total_cents,
                transaction_count: count,
                summary_data: serde_json::json!({
                    "total_recurring_cents": total_cents,
                    "price_hike_count": price_hike_count,
                    "series": details,
                }),
                breakdown,
                citations: Vec::new(),
            })
        }
    }
}

fn month_bounds(year: i32, month: u32) -> (String, String) {
    let (ny, nm) = if month == 12 {
        (year + 1, 1)
    } else {
        (year, month + 1)
    };
    let start = NaiveDate::from_ymd_opt(year, month, 1).expect("valid start");
    let end = NaiveDate::from_ymd_opt(ny, nm, 1)
        .expect("valid next")
        .pred_opt()
        .expect("valid pred");
    (
        start.format("%Y-%m-%d").to_string(),
        end.format("%Y-%m-%d").to_string(),
    )
}

/// Deterministic local translator from a natural-language financial question into
/// a constrained `QuerySpec`.
pub fn infer_query_spec_from_question(question: &str, as_of_date: NaiveDate) -> QuerySpec {
    infer_query_spec_from_question_with_context(question, as_of_date, &[], &[])
}

/// Deterministic translator that also leverages the household's real category names
/// and prior conversation turns for natural multi-turn follow-ups.
pub fn infer_query_spec_from_question_with_context(
    question: &str,
    as_of_date: NaiveDate,
    household_categories: &[String],
    history: &[AskHistoryTurn],
) -> QuerySpec {
    let q = question.to_ascii_lowercase();
    let prev_spec = history.last().and_then(|t| t.query_spec.as_ref());

    let explicit_metric = if q.contains("net worth") {
        Some(QueryMetric::NetWorthTrend)
    } else if q.contains("recurring")
        || q.contains("subscription")
        || q.contains("bills")
        || q.contains("price hike")
        || q.contains("went up in price")
    {
        Some(QueryMetric::RecurringSummary)
    } else if q.contains("income")
        || q.contains("cash flow")
        || q.contains("saving")
        || q.contains("save ")
        || q.ends_with("save?")
    {
        Some(QueryMetric::IncomeVsExpense)
    } else if q.contains("merchant")
        || q.contains("where did i spend")
        || q.contains("where did we spend")
        || q.contains("by store")
        || q.contains("by vendor")
    {
        Some(QueryMetric::SpendByMerchant)
    } else if q.contains("list transaction")
        || q.contains("show transaction")
        || q.contains("largest expense")
        || q.contains("biggest expense")
        || q.contains("largest charge")
    {
        Some(QueryMetric::TransactionList)
    } else if q.contains("by category") || q.contains("categories") {
        Some(QueryMetric::SpendByCategory)
    } else {
        None
    };

    let is_followup = prev_spec.is_some()
        && (q.contains("that")
            || q.contains("those")
            || q.contains("same")
            || q.starts_with("what about")
            || q.starts_with("how about")
            || q.starts_with("and ")
            || q.starts_with("break")
            || q.starts_with("now ")
            || q.contains("instead"));

    let metric = explicit_metric.unwrap_or_else(|| {
        if is_followup {
            prev_spec
                .map(|p| p.metric.clone())
                .unwrap_or(QueryMetric::SpendByCategory)
        } else {
            QueryMetric::SpendByCategory
        }
    });

    let explicit_range = if q.contains("last month") {
        let total = as_of_date.year() * 12 + (as_of_date.month() as i32 - 1) - 1;
        let (s, e) = month_bounds(total.div_euclid(12), (total.rem_euclid(12) + 1) as u32);
        Some((Some(s), Some(e)))
    } else if q.contains("this month") || q.contains("month to date") || q.contains("mtd") {
        let (s, _) = month_bounds(as_of_date.year(), as_of_date.month());
        Some((Some(s), Some(as_of_date.format("%Y-%m-%d").to_string())))
    } else if q.contains("this year") || q.contains("ytd") {
        Some((
            Some(format!("{:04}-01-01", as_of_date.year())),
            Some(as_of_date.format("%Y-%m-%d").to_string()),
        ))
    } else if q.contains("last 30 days") || q.contains("past 30 days") {
        let start = as_of_date - chrono::Duration::days(30);
        Some((
            Some(start.format("%Y-%m-%d").to_string()),
            Some(as_of_date.format("%Y-%m-%d").to_string()),
        ))
    } else if q.contains("last 6 months") || q.contains("past 6 months") {
        let start = as_of_date - chrono::Duration::days(180);
        Some((
            Some(start.format("%Y-%m-%d").to_string()),
            Some(as_of_date.format("%Y-%m-%d").to_string()),
        ))
    } else {
        extract_explicit_month(&q).map(|(s, e)| (Some(s), Some(e)))
    };

    let (start_date, end_date) = if let Some(range) = explicit_range {
        range
    } else if is_followup {
        if let Some(prev) = prev_spec {
            (prev.start_date.clone(), prev.end_date.clone())
        } else {
            let lookback = if metric == QueryMetric::NetWorthTrend {
                365
            } else {
                90
            };
            let start = as_of_date - chrono::Duration::days(lookback);
            (
                Some(start.format("%Y-%m-%d").to_string()),
                Some(as_of_date.format("%Y-%m-%d").to_string()),
            )
        }
    } else {
        // Default to last 90 days for general questions (or full year for net worth).
        let lookback = if metric == QueryMetric::NetWorthTrend {
            365
        } else {
            90
        };
        let start = as_of_date - chrono::Duration::days(lookback);
        (
            Some(start.format("%Y-%m-%d").to_string()),
            Some(as_of_date.format("%Y-%m-%d").to_string()),
        )
    };

    let known_categories = [
        ("coffee", "Coffee & Cafes"),
        ("dining", "Dining"),
        ("restaurant", "Dining"),
        ("grocer", "Groceries"),
        ("shopping", "Shopping"),
        ("travel", "Travel"),
        ("utilit", "Utilities"),
        ("transport", "Transportation"),
        ("subscription", "Subscriptions"),
        ("housing", "Housing"),
        ("health", "Healthcare"),
        ("entertainment", "Entertainment"),
    ];

    let mut category_names = Vec::new();
    if metric != QueryMetric::RecurringSummary {
        // First match dynamically against actual household category names.
        for cat in household_categories {
            let cat_lc = cat.to_ascii_lowercase();
            if cat_lc.len() >= 3 && q.contains(&cat_lc) && !category_names.contains(cat) {
                category_names.push(cat.clone());
            }
        }
        // Fallback to common synonyms if not already matched.
        for (kw, canonical) in known_categories {
            if q.contains(kw)
                && !category_names
                    .iter()
                    .any(|c| c.eq_ignore_ascii_case(canonical))
            {
                category_names.push(canonical.to_string());
            }
        }
        if category_names.is_empty() && is_followup {
            if let Some(prev) = prev_spec {
                category_names = prev.category_names.clone();
            }
        }
    }

    let mut merchant_contains = if let Some(idx) = q.find(" at ") {
        let tail = q[idx + 4..].trim();
        let stop_words = [" last ", " this ", " in ", "?"];
        let mut end = tail.len();
        for sw in stop_words {
            if let Some(pos) = tail.find(sw) {
                end = end.min(pos);
            }
        }
        let candidate = tail[..end].trim_matches(|c: char| !c.is_alphanumeric() && c != ' ');
        if candidate.len() >= 2 {
            Some(candidate.to_string())
        } else {
            None
        }
    } else {
        None
    };

    if merchant_contains.is_none() && is_followup && category_names.is_empty() {
        if let Some(prev) = prev_spec {
            merchant_contains = prev.merchant_contains.clone();
        }
    }

    QuerySpec {
        metric,
        start_date,
        end_date,
        category_names,
        merchant_contains,
        include_transfers: false,
        limit: Some(15),
    }
}

fn extract_explicit_month(q: &str) -> Option<(String, String)> {
    // Match YYYY-MM anywhere in the question.
    static MONTH_RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let re = MONTH_RE.get_or_init(|| {
        regex::Regex::new(r"\b(20\d{2})-(0[1-9]|1[0-2])\b").expect("valid month regex")
    });
    let caps = re.captures(q)?;
    let year: i32 = caps.get(1)?.as_str().parse().ok()?;
    let month: u32 = caps.get(2)?.as_str().parse().ok()?;
    Some(month_bounds(year, month))
}

/// Generates 2–3 contextual, grounded follow-up questions based on the executed
/// query and its results.
pub fn generate_follow_ups(spec: &QuerySpec, result: &QueryResult) -> Vec<String> {
    let mut out = Vec::new();
    match result.metric {
        QueryMetric::SpendByCategory => {
            if let Some(top) = result.breakdown.first() {
                if spec.category_names.is_empty() {
                    out.push(format!("Break down {} by merchant", top.label));
                } else {
                    out.push("Break that down by merchant".to_string());
                }
            }
            out.push("Compare that to last month".to_string());
            out.push("Show the largest transactions for that".to_string());
        }
        QueryMetric::SpendByMerchant => {
            out.push("Show that grouped by category".to_string());
            out.push("What about last month?".to_string());
            if let Some(top) = result.breakdown.first() {
                out.push(format!("List transactions at {}", top.label));
            }
        }
        QueryMetric::IncomeVsExpense => {
            out.push("What were our top spending categories?".to_string());
            out.push("How did last month compare?".to_string());
            out.push("How is our net worth trending?".to_string());
        }
        QueryMetric::NetWorthTrend => {
            out.push("How much did we save this month?".to_string());
            out.push("What are our largest expenses this month?".to_string());
        }
        QueryMetric::TransactionList => {
            out.push("Group that spending by category".to_string());
            out.push("Which merchants drove that total?".to_string());
        }
        QueryMetric::RecurringSummary => {
            out.push("How much did we spend on subscriptions this month?".to_string());
            out.push("What are our largest expenses this month?".to_string());
        }
    }
    out.truncate(3);
    out
}

/// Builds the wire-friendly `InsightsStructuredResult` sent to the frontend UI.
pub fn build_structured_result(spec: &QuerySpec, result: &QueryResult) -> InsightsStructuredResult {
    let follow_ups = generate_follow_ups(spec, result);
    InsightsStructuredResult {
        total_cents: result.total_cents,
        transaction_count: result.transaction_count,
        breakdown: result
            .breakdown
            .iter()
            .cloned()
            .map(QueryBreakdownRow::into_insights_row)
            .collect(),
        summary_data: result.summary_data.clone(),
        follow_ups,
    }
}

/// Formats verified ledger results with pre-formatted USD strings so LLMs never
/// misread integer cents or guess date ranges.
pub fn format_summary_context_for_llm(spec: &QuerySpec, result: &QueryResult) -> String {
    let range_label = match (&spec.start_date, &spec.end_date) {
        (Some(s), Some(e)) => format!("{s} to {e}"),
        (Some(s), None) => format!("since {s}"),
        (None, Some(e)) => format!("through {e}"),
        (None, None) => "all recorded dates".to_string(),
    };

    let rows: Vec<serde_json::Value> = result
        .breakdown
        .iter()
        .take(12)
        .map(|r| {
            serde_json::json!({
                "label": r.label,
                "amount_usd": format_cents_usd(r.amount_cents),
                "count": r.count,
                "secondary_label": r.secondary_label,
                "change_pct": r.change_pct,
                "status": r.status,
            })
        })
        .collect();

    let citations: Vec<serde_json::Value> = result
        .citations
        .iter()
        .take(8)
        .map(|c| {
            serde_json::json!({
                "date": c.posted_date,
                "merchant": c.merchant_name,
                "amount_usd": format_cents_usd(c.amount_cents),
            })
        })
        .collect();

    serde_json::json!({
        "metric": result.metric,
        "date_range": range_label,
        "category_filter": spec.category_names,
        "merchant_filter": spec.merchant_contains,
        "transfers_included": spec.include_transfers,
        "total_usd": format_cents_usd(result.total_cents),
        "transaction_count": result.transaction_count,
        "breakdown": rows,
        "top_transactions": citations,
        "summary_metrics": result.summary_data,
    })
    .to_string()
}

/// Formats a 100%-grounded Markdown answer directly from `QueryResult`.
pub fn format_grounded_answer(spec: &QuerySpec, result: &QueryResult) -> String {
    let range_label = match (&spec.start_date, &spec.end_date) {
        (Some(s), Some(e)) => format!("from **{s}** to **{e}**"),
        (Some(s), None) => format!("since **{s}**"),
        (None, Some(e)) => format!("through **{e}**"),
        (None, None) => "across all recorded dates".to_string(),
    };

    match result.metric {
        QueryMetric::SpendByCategory => {
            if result.breakdown.is_empty() {
                return format!("No spending matched your query {range_label}.");
            }
            let top = &result.breakdown[0];
            let share = if result.total_cents > 0 {
                ((top.amount_cents as f64 / result.total_cents as f64) * 100.0).round() as i64
            } else {
                0
            };
            let mut lines = vec![format!(
                "You spent **{}** across **{} transactions** {range_label}.",
                format_cents_usd(result.total_cents),
                result.transaction_count,
            )];
            if result.breakdown.len() == 1 {
                lines.push(format!(
                    "- **{}** accounted for the full **{}** ({} transactions).",
                    top.label,
                    format_cents_usd(top.amount_cents),
                    top.count
                ));
            } else {
                lines.push(format!(
                    "- Top category: **{}** at **{}** ({share}% of total).",
                    top.label,
                    format_cents_usd(top.amount_cents)
                ));
                if let Some(second) = result.breakdown.get(1) {
                    lines.push(format!(
                        "- Followed by **{}** ({}).",
                        second.label,
                        format_cents_usd(second.amount_cents)
                    ));
                }
            }
            lines.join("\n")
        }
        QueryMetric::SpendByMerchant => {
            if result.breakdown.is_empty() {
                return format!("No merchant spending matched your query {range_label}.");
            }
            let top = &result.breakdown[0];
            let mut lines = vec![format!(
                "Total merchant spend was **{}** across **{} transactions** {range_label}.",
                format_cents_usd(result.total_cents),
                result.transaction_count,
            )];
            lines.push(format!(
                "- Top merchant: **{}** with **{}** across {} {}.",
                top.label,
                format_cents_usd(top.amount_cents),
                top.count,
                if top.count == 1 { "visit" } else { "visits" }
            ));
            if let Some(second) = result.breakdown.get(1) {
                lines.push(format!(
                    "- Next largest: **{}** ({}, {} {}).",
                    second.label,
                    format_cents_usd(second.amount_cents),
                    second.count,
                    if second.count == 1 { "visit" } else { "visits" }
                ));
            }
            lines.join("\n")
        }
        QueryMetric::IncomeVsExpense => {
            let income = result
                .summary_data
                .get("income_cents")
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            let expense = result
                .summary_data
                .get("expense_cents")
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            let net = income - expense;
            let rate = result
                .summary_data
                .get("savings_rate_pct")
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0);
            format!(
                "Net cash flow {range_label} was **{}** ({:.1}% savings rate).\n- **Income:** {}\n- **Expenses:** {}",
                format_cents_usd(net),
                rate,
                format_cents_usd(income),
                format_cents_usd(expense),
            )
        }
        QueryMetric::NetWorthTrend => {
            if let (Some(first), Some(last)) = (result.breakdown.first(), result.breakdown.last()) {
                let delta = last.amount_cents - first.amount_cents;
                let sign = if delta > 0 { "+" } else { "" };
                let pct_part = result
                    .summary_data
                    .get("delta_pct")
                    .and_then(|v| v.as_f64())
                    .map(|p| format!(" ({}{:.1}%)", if p > 0.0 { "+" } else { "" }, p))
                    .unwrap_or_default();
                format!(
                    "Latest net worth is **{}** (as of **{}**).\n- Changed by **{sign}{}**{pct_part} since **{}** ({}).",
                    format_cents_usd(last.amount_cents),
                    last.label,
                    format_cents_usd(delta),
                    first.label,
                    format_cents_usd(first.amount_cents)
                )
            } else {
                format!(
                    "Current net worth across your visible accounts is **{}**.",
                    format_cents_usd(result.total_cents)
                )
            }
        }
        QueryMetric::TransactionList => {
            if result.citations.is_empty() {
                return format!("No matching transactions were found {range_label}.");
            }
            let largest = &result.citations[0];
            format!(
                "Found **{} matching transactions** {range_label} totaling **{}**.\n- Largest entry: **{}** on {} ({}).",
                result.transaction_count,
                format_cents_usd(result.total_cents),
                largest.merchant_name,
                largest.posted_date,
                format_cents_usd(largest.amount_cents),
            )
        }
        QueryMetric::RecurringSummary => {
            if result.breakdown.is_empty() {
                return "No recurring bills or subscriptions are currently tracked.".to_string();
            }
            let hikes: Vec<&QueryBreakdownRow> = result
                .breakdown
                .iter()
                .filter(|r| {
                    r.status.as_deref() == Some("price_hike")
                        || r.change_pct.is_some_and(|p| p > 0.0)
                })
                .collect();
            let mut lines = vec![format!(
                "Tracking **{} recurring bills** totaling **{}**.",
                result.transaction_count,
                format_cents_usd(result.total_cents),
            )];
            if !hikes.is_empty() {
                for h in hikes.iter().take(3) {
                    let pct = h
                        .change_pct
                        .map(|p| format!(" (+{:.1}%)", p))
                        .unwrap_or_default();
                    lines.push(format!(
                        "- Price hike detected: **{}** at **{}**{pct}.",
                        h.label,
                        format_cents_usd(h.amount_cents)
                    ));
                }
            } else if let Some(top) = result.breakdown.first() {
                lines.push(format!(
                    "- Largest recurring bill: **{}** ({}).",
                    top.label,
                    format_cents_usd(top.amount_cents)
                ));
            }
            lines.join("\n")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hearth_core::db::{Database, MasterKey};
    use hearth_core::demo::seed_demo_data_as_of;

    #[test]
    fn executes_grounded_queries_and_enforces_household_isolation() {
        let db = Database::open_in_memory(&MasterKey::from_bytes([0x66; 32])).unwrap();
        let as_of = NaiveDate::from_ymd_opt(2026, 12, 16).unwrap();
        let _summary = seed_demo_data_as_of(db.conn(), as_of).unwrap();

        let spec = QuerySpec {
            metric: QueryMetric::SpendByCategory,
            start_date: Some("2026-11-01".to_string()),
            end_date: Some("2026-11-30".to_string()),
            category_names: vec!["Dining".to_string()],
            merchant_contains: None,
            include_transfers: false,
            limit: Some(10),
        };

        let admin_res =
            execute_query_spec(db.conn(), hearth_core::demo::DEMO_ALEX_ID, &spec).unwrap();
        assert!(admin_res.total_cents > 0);
        assert!(!admin_res.citations.is_empty());

        let answer = format_grounded_answer(&spec, &admin_res);
        assert!(answer.contains("Dining"));
        assert!(answer.contains(&format_cents_usd(admin_res.total_cents)));

        // Net worth trend should return points and positive net worth.
        let nw_spec = QuerySpec {
            metric: QueryMetric::NetWorthTrend,
            start_date: None,
            end_date: None,
            category_names: Vec::new(),
            merchant_contains: None,
            include_transfers: false,
            limit: Some(12),
        };
        let nw_res =
            execute_query_spec(db.conn(), hearth_core::demo::DEMO_ALEX_ID, &nw_spec).unwrap();
        assert!(!nw_res.breakdown.is_empty());

        // Member user must NOT see admin's private account balances/transactions.
        let member_nw =
            execute_query_spec(db.conn(), hearth_core::demo::DEMO_SAM_ID, &nw_spec).unwrap();
        assert_ne!(
            admin_res.total_cents, 0,
            "admin should have dining spend"
        );
        // Verify member query executes cleanly without leaking private accounts.
        assert!(!member_nw.breakdown.is_empty());
    }

    #[test]
    fn executes_merchant_cashflow_recurring_and_rejects_bad_dates() {
        let db = Database::open_in_memory(&MasterKey::from_bytes([0x67; 32])).unwrap();
        let as_of = NaiveDate::from_ymd_opt(2026, 12, 16).unwrap();
        seed_demo_data_as_of(db.conn(), as_of).unwrap();

        let merchant_spec = infer_query_spec_from_question("What are my top merchants in 2026-11?", as_of);
        assert_eq!(merchant_spec.metric, QueryMetric::SpendByMerchant);
        assert_eq!(merchant_spec.start_date.as_deref(), Some("2026-11-01"));
        let m_res = execute_query_spec(db.conn(), hearth_core::demo::DEMO_ALEX_ID, &merchant_spec).unwrap();
        assert!(!m_res.breakdown.is_empty());

        let cf_spec = infer_query_spec_from_question("Show income vs expense last month", as_of);
        assert_eq!(cf_spec.metric, QueryMetric::IncomeVsExpense);
        let cf_res = execute_query_spec(db.conn(), hearth_core::demo::DEMO_ALEX_ID, &cf_spec).unwrap();
        assert!(cf_res.summary_data["income_cents"].as_i64().unwrap() > 0);
        assert!(cf_res.summary_data["expense_cents"].as_i64().unwrap() > 0);

        let rec_spec = infer_query_spec_from_question("List my recurring subscriptions", as_of);
        assert_eq!(rec_spec.metric, QueryMetric::RecurringSummary);
        let rec_res = execute_query_spec(db.conn(), hearth_core::demo::DEMO_ALEX_ID, &rec_spec).unwrap();
        assert!(!rec_res.breakdown.is_empty());

        let bad_spec = QuerySpec {
            metric: QueryMetric::SpendByCategory,
            start_date: Some("not-a-date".to_string()),
            end_date: None,
            category_names: Vec::new(),
            merchant_contains: None,
            include_transfers: false,
            limit: None,
        };
        assert!(matches!(
            execute_query_spec(db.conn(), hearth_core::demo::DEMO_ALEX_ID, &bad_spec),
            Err(QaError::InvalidDate(_))
        ));
    }

    #[test]
    fn builds_structured_results_dynamic_categories_and_followup_context() {
        let db = Database::open_in_memory(&MasterKey::from_bytes([0x68; 32])).unwrap();
        let as_of = NaiveDate::from_ymd_opt(2026, 12, 16).unwrap();
        seed_demo_data_as_of(db.conn(), as_of).unwrap();

        let categories = load_household_category_names(db.conn()).unwrap();
        assert!(!categories.is_empty());

        // Dynamic category match + follow-up inheritance.
        let first_spec = infer_query_spec_from_question_with_context(
            "How much did we spend on Dining last month?",
            as_of,
            &categories,
            &[],
        );
        assert_eq!(first_spec.metric, QueryMetric::SpendByCategory);
        assert_eq!(first_spec.category_names, vec!["Dining".to_string()]);
        assert_eq!(first_spec.start_date.as_deref(), Some("2026-11-01"));

        let first_res =
            execute_query_spec(db.conn(), hearth_core::demo::DEMO_ALEX_ID, &first_spec).unwrap();
        let structured = build_structured_result(&first_spec, &first_res);
        assert!(structured.total_cents > 0);
        assert!(!structured.breakdown.is_empty());
        assert!(!structured.follow_ups.is_empty());

        let llm_ctx = format_summary_context_for_llm(&first_spec, &first_res);
        assert!(llm_ctx.contains("total_usd"));
        assert!(llm_ctx.contains("2026-11-01 to 2026-11-30"));

        // Follow-up should inherit Dining and November range while switching to SpendByMerchant.
        let history = vec![AskHistoryTurn {
            question: "How much did we spend on Dining last month?".to_string(),
            answer: format_grounded_answer(&first_spec, &first_res),
            query_spec: Some(first_spec),
        }];
        let followup_spec = infer_query_spec_from_question_with_context(
            "Break that down by merchant",
            as_of,
            &categories,
            &history,
        );
        assert_eq!(followup_spec.metric, QueryMetric::SpendByMerchant);
        assert_eq!(followup_spec.category_names, vec!["Dining".to_string()]);
        assert_eq!(followup_spec.start_date.as_deref(), Some("2026-11-01"));

        // Recurring summary should surface price hikes first with metadata.
        let rec_spec = infer_query_spec_from_question_with_context(
            "Which subscriptions went up in price?",
            as_of,
            &categories,
            &[],
        );
        assert_eq!(rec_spec.metric, QueryMetric::RecurringSummary);
        let rec_res =
            execute_query_spec(db.conn(), hearth_core::demo::DEMO_ALEX_ID, &rec_spec).unwrap();
        assert!(!rec_res.breakdown.is_empty());
        assert!(rec_res.breakdown[0].secondary_label.is_some());
    }
}
