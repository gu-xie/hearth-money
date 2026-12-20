//! Data-centric Spend Pulse consumption & variance analytics.
//!
//! Replaces traditional planned budgets with rolling actuals baselines
//! (`last_month`, `avg_3m`, `avg_6m`, `same_month_last_year`), 6-month
//! sparklines, day-of-month Pace Adjustment, projected month-end totals,
//! and merchant-level Variance Drivers.

use chrono::{Datelike, NaiveDate, Utc};
use hearth_core::types::{
    BaselineWindow, Category, CategoryBaseline, SpendPulseReport, SpendPulseRow, Transaction,
    VarianceDriver,
};
use rusqlite::Connection;
use std::collections::{BTreeMap, HashMap, HashSet};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum SpendPulseError {
    #[error("invalid month '{0}' (expected YYYY-MM)")]
    InvalidMonth(String),
    #[error("database error: {0}")]
    Database(#[from] rusqlite::Error),
}

#[derive(Debug, Clone)]
pub struct SpendPulseOptions {
    /// Target month in `YYYY-MM` format (e.g. `"2026-12"`).
    pub month: String,
    /// Optional reference date for MTD pace adjustment. When `None`, uses
    /// today's date if `month` is the current month, or the last day of `month`.
    pub as_of_date: Option<NaiveDate>,
    pub baseline_window: BaselineWindow,
    pub pace_adjusted: bool,
    pub max_drivers: usize,
}

impl Default for SpendPulseOptions {
    fn default() -> Self {
        let today = Utc::now().date_naive();
        Self {
            month: format!("{:04}-{:02}", today.year(), today.month()),
            as_of_date: Some(today),
            baseline_window: BaselineWindow::Avg6m,
            pace_adjusted: true,
            max_drivers: 10,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
struct YearMonth {
    year: i32,
    month: u32,
}

impl YearMonth {
    fn parse(s: &str) -> Result<Self, SpendPulseError> {
        let parts: Vec<&str> = s.trim().split('-').collect();
        if parts.len() != 2 {
            return Err(SpendPulseError::InvalidMonth(s.to_string()));
        }
        let year: i32 = parts[0]
            .parse()
            .map_err(|_| SpendPulseError::InvalidMonth(s.to_string()))?;
        let month: u32 = parts[1]
            .parse()
            .map_err(|_| SpendPulseError::InvalidMonth(s.to_string()))?;
        if !(1..=12).contains(&month) {
            return Err(SpendPulseError::InvalidMonth(s.to_string()));
        }
        Ok(Self { year, month })
    }

    fn from_date(date: NaiveDate) -> Self {
        Self {
            year: date.year(),
            month: date.month(),
        }
    }

    fn sub_months(self, n: u32) -> Self {
        let total_months = self.year * 12 + (self.month as i32 - 1) - (n as i32);
        let year = total_months.div_euclid(12);
        let month = (total_months.rem_euclid(12) + 1) as u32;
        Self { year, month }
    }

    fn days_in_month(self) -> u32 {
        let (next_year, next_month) = if self.month == 12 {
            (self.year + 1, 1)
        } else {
            (self.year, self.month + 1)
        };
        let first = NaiveDate::from_ymd_opt(self.year, self.month, 1).expect("valid ym");
        let next_first = NaiveDate::from_ymd_opt(next_year, next_month, 1).expect("valid next ym");
        (next_first - first).num_days() as u32
    }
}

fn baseline_months_for(target: YearMonth, window: BaselineWindow) -> Vec<YearMonth> {
    match window {
        BaselineWindow::LastMonth => vec![target.sub_months(1)],
        BaselineWindow::Avg3m => (1..=3).rev().map(|m| target.sub_months(m)).collect(),
        BaselineWindow::Avg6m => (1..=6).rev().map(|m| target.sub_months(m)).collect(),
        BaselineWindow::SameMonthLastYear => vec![target.sub_months(12)],
    }
}

fn round1(val: f64) -> f64 {
    (val * 10.0).round() / 10.0
}

fn format_dollars(cents: i64) -> String {
    let abs = cents.unsigned_abs();
    let dollars = abs / 100;
    let rem = abs % 100;
    if cents < 0 {
        format!("-${dollars}.{rem:02}")
    } else {
        format!("+${dollars}.{rem:02}")
    }
}

fn variance_pct(current: i64, baseline: i64) -> f64 {
    if baseline > 0 {
        round1(((current - baseline) as f64 / baseline as f64) * 100.0)
    } else if current > 0 {
        100.0
    } else {
        0.0
    }
}

/// Computes the Spend Pulse report from in-memory transactions, categories, and optional baseline preferences.
pub fn compute_spend_pulse(
    transactions: &[Transaction],
    categories: &[Category],
    baselines: &[CategoryBaseline],
    opts: &SpendPulseOptions,
) -> Result<SpendPulseReport, SpendPulseError> {
    let target_ym = YearMonth::parse(&opts.month)?;
    let days_in_month = target_ym.days_in_month();

    let as_of_day = match opts.as_of_date {
        Some(d) if YearMonth::from_date(d) == target_ym => d.day().clamp(1, days_in_month),
        Some(d) if YearMonth::from_date(d) < target_ym => 1,
        _ => days_in_month,
    };

    let baseline_months = baseline_months_for(target_ym, opts.baseline_window);
    let baseline_month_set: HashSet<YearMonth> = baseline_months.iter().copied().collect();
    let sparkline_months: Vec<YearMonth> = (0..6).rev().map(|m| target_ym.sub_months(m)).collect();
    let sparkline_month_set: HashSet<YearMonth> = sparkline_months.iter().copied().collect();

    let excluded_cats: HashSet<&str> = baselines
        .iter()
        .filter(|b| b.excluded_from_pulse)
        .map(|b| b.category_id.as_str())
        .collect();

    let cat_map: HashMap<&str, &Category> = categories
        .iter()
        .filter(|c| !c.is_income && !c.is_transfer && !excluded_cats.contains(c.id.as_str()))
        .map(|c| (c.id.as_str(), c))
        .collect();

    // Exclude split parent rows that have child rows to prevent double-counting.
    let split_parents: HashSet<&str> = transactions
        .iter()
        .filter_map(|t| t.parent_transaction_id.as_deref())
        .collect();

    // Category aggregations:
    // - current_cat_net[cat_id] = net outflow cents in target month (up to as_of_day)
    // - current_cat_tx_count[cat_id] = transaction count in target month
    // - baseline_cat_by_month[(cat_id, ym)] = net outflow cents in that baseline month (pace-filtered if pace_adjusted)
    // - sparkline_cat_by_month[(cat_id, ym)] = full-month net outflow cents (or MTD for target_ym)
    let mut current_cat_net: HashMap<String, i64> = HashMap::new();
    let mut current_cat_count: HashMap<String, u32> = HashMap::new();
    let mut baseline_cat_by_month: HashMap<(String, YearMonth), i64> = HashMap::new();
    let mut sparkline_cat_by_month: HashMap<(String, YearMonth), i64> = HashMap::new();

    // Merchant driver aggregations keyed by (category_id, merchant_name):
    let mut cur_merchant_net: HashMap<(String, String), i64> = HashMap::new();
    let mut cur_merchant_visits: HashMap<(String, String), u32> = HashMap::new();
    let mut base_merchant_net_by_month: HashMap<(String, String, YearMonth), i64> = HashMap::new();
    let mut base_merchant_visits_by_month: HashMap<(String, String, YearMonth), u32> =
        HashMap::new();
    let mut seen_merchants: HashSet<(String, String)> = HashSet::new();

    let effective_pace = opts.pace_adjusted && as_of_day < days_in_month;

    for tx in transactions {
        if tx.is_hidden || tx.is_transfer || split_parents.contains(tx.id.as_str()) {
            continue;
        }
        let Some(cat_id) = tx.category_id.as_deref() else {
            continue;
        };
        if !cat_map.contains_key(cat_id) {
            continue;
        }
        let Ok(date) = NaiveDate::parse_from_str(&tx.posted_date, "%Y-%m-%d") else {
            continue;
        };

        let ym = YearMonth::from_date(date);
        // Convert signed amount to consumption outflow (negative amount = positive spend;
        // positive refund in an expense category reduces net spend).
        let spend_delta = -tx.amount_cents;
        let is_outflow_visit = tx.amount_cents < 0;

        if ym == target_ym && date.day() <= as_of_day {
            *current_cat_net.entry(cat_id.to_string()).or_insert(0) += spend_delta;
            if is_outflow_visit {
                *current_cat_count.entry(cat_id.to_string()).or_insert(0) += 1;
            }
            let key = (cat_id.to_string(), tx.merchant_name.clone());
            *cur_merchant_net.entry(key.clone()).or_insert(0) += spend_delta;
            if is_outflow_visit {
                *cur_merchant_visits.entry(key.clone()).or_insert(0) += 1;
            }
            seen_merchants.insert(key);
        }

        if baseline_month_set.contains(&ym) {
            let day_limit = if effective_pace {
                as_of_day.min(ym.days_in_month())
            } else {
                ym.days_in_month()
            };
            if date.day() <= day_limit {
                *baseline_cat_by_month
                    .entry((cat_id.to_string(), ym))
                    .or_insert(0) += spend_delta;
                let key = (cat_id.to_string(), tx.merchant_name.clone());
                *base_merchant_net_by_month
                    .entry((cat_id.to_string(), tx.merchant_name.clone(), ym))
                    .or_insert(0) += spend_delta;
                if is_outflow_visit {
                    *base_merchant_visits_by_month
                        .entry((cat_id.to_string(), tx.merchant_name.clone(), ym))
                        .or_insert(0) += 1;
                }
                seen_merchants.insert(key);
            }
        }

        if sparkline_month_set.contains(&ym) && (ym != target_ym || date.day() <= as_of_day) {
            *sparkline_cat_by_month
                .entry((cat_id.to_string(), ym))
                .or_insert(0) += spend_delta;
        }
    }

    let baseline_divisor = baseline_months.len().max(1) as f64;
    let pace_ratio = (days_in_month as f64) / (as_of_day.max(1) as f64);

    let mut rows: Vec<SpendPulseRow> = Vec::new();
    let mut total_current_cents: i64 = 0;
    let mut total_baseline_cents: i64 = 0;
    let mut total_projected_cents: i64 = 0;

    for (cat_id, cat) in &cat_map {
        let current_cents = current_cat_net.get(*cat_id).copied().unwrap_or(0).max(0);
        let baseline_sum: i64 = baseline_months
            .iter()
            .map(|ym| {
                baseline_cat_by_month
                    .get(&((*cat_id).to_string(), *ym))
                    .copied()
                    .unwrap_or(0)
                    .max(0)
            })
            .sum();
        let baseline_cents = ((baseline_sum as f64) / baseline_divisor).round() as i64;

        let sparkline_6m_cents: Vec<i64> = sparkline_months
            .iter()
            .map(|ym| {
                sparkline_cat_by_month
                    .get(&((*cat_id).to_string(), *ym))
                    .copied()
                    .unwrap_or(0)
                    .max(0)
            })
            .collect();

        // Omit completely inactive categories across current, baseline, and 6-month sparkline.
        if current_cents == 0
            && baseline_cents == 0
            && sparkline_6m_cents.iter().all(|&v| v == 0)
        {
            continue;
        }

        let delta_cents = current_cents - baseline_cents;
        let var_pct = variance_pct(current_cents, baseline_cents);
        let projected_month_end_cents = if as_of_day >= days_in_month {
            current_cents
        } else {
            ((current_cents as f64) * pace_ratio).round() as i64
        };

        total_current_cents += current_cents;
        total_baseline_cents += baseline_cents;
        total_projected_cents += projected_month_end_cents;

        rows.push(SpendPulseRow {
            category_id: (*cat_id).to_string(),
            category_name: cat.name.clone(),
            group_name: cat.group_name.clone(),
            current_cents,
            baseline_cents,
            delta_cents,
            variance_pct: var_pct,
            projected_month_end_cents,
            sparkline_6m_cents,
            transaction_count: current_cat_count.get(*cat_id).copied().unwrap_or(0),
        });
    }

    rows.sort_by(|a, b| {
        b.current_cents
            .cmp(&a.current_cents)
            .then_with(|| b.baseline_cents.cmp(&a.baseline_cents))
            .then_with(|| a.category_name.cmp(&b.category_name))
    });

    // Compute merchant-level Variance Drivers.
    let mut drivers: Vec<VarianceDriver> = Vec::new();
    for (cat_id, merchant_name) in seen_merchants {
        let Some(cat) = cat_map.get(cat_id.as_str()) else {
            continue;
        };
        let key = (cat_id.clone(), merchant_name.clone());
        let current_cents = cur_merchant_net.get(&key).copied().unwrap_or(0).max(0);
        let current_visits = cur_merchant_visits.get(&key).copied().unwrap_or(0);

        let base_spend_sum: i64 = baseline_months
            .iter()
            .map(|ym| {
                base_merchant_net_by_month
                    .get(&(cat_id.clone(), merchant_name.clone(), *ym))
                    .copied()
                    .unwrap_or(0)
                    .max(0)
            })
            .sum();
        let base_visits_sum: u32 = baseline_months
            .iter()
            .map(|ym| {
                base_merchant_visits_by_month
                    .get(&(cat_id.clone(), merchant_name.clone(), *ym))
                    .copied()
                    .unwrap_or(0)
            })
            .sum();

        let baseline_cents = ((base_spend_sum as f64) / baseline_divisor).round() as i64;
        let baseline_avg_visits = round1((base_visits_sum as f64) / baseline_divisor);
        let delta_cents = current_cents - baseline_cents;

        if delta_cents == 0 {
            continue;
        }

        let summary = if (current_visits as f64 - baseline_avg_visits).abs() >= 0.5 {
            format!(
                "{current_visits} visits vs {baseline_avg_visits:.1} avg ({})",
                format_dollars(delta_cents)
            )
        } else if delta_cents > 0 {
            format!("Higher spend per visit ({})", format_dollars(delta_cents))
        } else {
            format!("Lower spend per visit ({})", format_dollars(delta_cents))
        };

        drivers.push(VarianceDriver {
            merchant_name,
            category_id: cat_id,
            category_name: cat.name.clone(),
            current_cents,
            baseline_cents,
            delta_cents,
            current_visits,
            baseline_avg_visits,
            summary,
        });
    }

    drivers.sort_by(|a, b| {
        b.delta_cents
            .abs()
            .cmp(&a.delta_cents.abs())
            .then_with(|| b.delta_cents.cmp(&a.delta_cents))
            .then_with(|| a.merchant_name.cmp(&b.merchant_name))
    });
    drivers.truncate(opts.max_drivers);

    let total_delta_cents = total_current_cents - total_baseline_cents;
    let total_variance_pct = variance_pct(total_current_cents, total_baseline_cents);

    Ok(SpendPulseReport {
        month: opts.month.clone(),
        as_of_day,
        days_in_month,
        baseline_window: opts.baseline_window,
        pace_adjusted: opts.pace_adjusted,
        total_current_cents,
        total_baseline_cents,
        total_delta_cents,
        total_variance_pct,
        total_projected_cents,
        rows,
        drivers,
    })
}

/// Loads user-visible transactions, categories, and baseline preferences from SQLCipher
/// (enforcing multi-user household isolation) and computes the Spend Pulse report.
pub fn compute_spend_pulse_from_db(
    conn: &Connection,
    user_id: &str,
    opts: &SpendPulseOptions,
) -> Result<SpendPulseReport, SpendPulseError> {
    let target_ym = YearMonth::parse(&opts.month)?;
    // Earliest month needed is 12 months back (for SameMonthLastYear) or 6 months back.
    let earliest_ym = target_ym.sub_months(12);
    let earliest_date = format!("{:04}-{:02}-01", earliest_ym.year, earliest_ym.month);
    let latest_date = format!(
        "{:04}-{:02}-{:02}",
        target_ym.year,
        target_ym.month,
        target_ym.days_in_month()
    );

    let mut cat_stmt = conn.prepare(
        "SELECT id, group_name, name, icon, color, is_income, is_transfer, is_system, sort_order
         FROM categories ORDER BY sort_order ASC",
    )?;
    let categories: Vec<Category> = cat_stmt
        .query_map([], |r| {
            Ok(Category {
                id: r.get(0)?,
                group_name: r.get(1)?,
                name: r.get(2)?,
                icon: r.get(3)?,
                color: r.get(4)?,
                is_income: r.get::<_, i64>(5)? != 0,
                is_transfer: r.get::<_, i64>(6)? != 0,
                is_system: r.get::<_, i64>(7)? != 0,
                sort_order: r.get(8)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut base_stmt = conn.prepare(
        "SELECT category_id, default_baseline_window, optional_soft_cap_cents, excluded_from_pulse
         FROM category_baselines",
    )?;
    let baselines: Vec<CategoryBaseline> = base_stmt
        .query_map([], |r| {
            let win_str: String = r.get(1)?;
            let win = match win_str.as_str() {
                "last_month" => BaselineWindow::LastMonth,
                "avg_3m" => BaselineWindow::Avg3m,
                "same_month_last_year" => BaselineWindow::SameMonthLastYear,
                _ => BaselineWindow::Avg6m,
            };
            Ok(CategoryBaseline {
                category_id: r.get(0)?,
                default_baseline_window: win,
                optional_soft_cap_cents: r.get(2)?,
                excluded_from_pulse: r.get::<_, i64>(3)? != 0,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut tx_stmt = conn.prepare(
        "SELECT t.id, t.account_id, t.external_id, t.fingerprint, t.posted_date, t.authorized_date,
                t.amount_cents, t.currency, t.raw_name, t.merchant_name, t.category_id, t.notes,
                t.is_pending, t.is_reviewed, t.is_hidden, t.is_transfer, t.transfer_pair_id,
                t.parent_transaction_id, t.ai_confidence, t.ai_provider_id, t.ai_suggested_category_id,
                t.user_locked_category, t.created_at, t.updated_at,
                t.ai_scores_json, t.ai_privacy_scope, t.ai_latency_ms,
                t.provider_category, t.payment_channel
         FROM transactions t
         JOIN accounts a ON a.id = t.account_id
         WHERE a.is_hidden = 0
           AND (a.visibility = 'shared' OR a.owner_user_id = ?1)
           AND t.posted_date >= ?2
           AND t.posted_date <= ?3",
    )?;

    let transactions: Vec<Transaction> = tx_stmt
        .query_map(rusqlite::params![user_id, earliest_date, latest_date], |r| {
            let ai_scores_raw: Option<String> = r.get(24)?;
            let ai_scores = ai_scores_raw
                .as_deref()
                .and_then(|s| serde_json::from_str(s).ok());
            let ai_scope_raw: Option<String> = r.get(25)?;
            let ai_privacy_scope = ai_scope_raw
                .as_deref()
                .and_then(hearth_core::types::PrivacyScope::from_db_str);
            let ai_latency_raw: Option<i64> = r.get(26)?;
            let ai_latency_ms = ai_latency_raw.and_then(|v| u64::try_from(v).ok());
            Ok(Transaction {
                id: r.get(0)?,
                account_id: r.get(1)?,
                external_id: r.get(2)?,
                fingerprint: r.get(3)?,
                posted_date: r.get(4)?,
                authorized_date: r.get(5)?,
                amount_cents: r.get(6)?,
                currency: r.get(7)?,
                raw_name: r.get(8)?,
                merchant_name: r.get(9)?,
                category_id: r.get(10)?,
                notes: r.get(11)?,
                is_pending: r.get::<_, i64>(12)? != 0,
                is_reviewed: r.get::<_, i64>(13)? != 0,
                is_hidden: r.get::<_, i64>(14)? != 0,
                is_transfer: r.get::<_, i64>(15)? != 0,
                transfer_pair_id: r.get(16)?,
                parent_transaction_id: r.get(17)?,
                ai_confidence: r.get(18)?,
                ai_provider_id: r.get(19)?,
                ai_suggested_category_id: r.get(20)?,
                ai_scores,
                ai_privacy_scope,
                ai_latency_ms,
                provider_category: r.get(27)?,
                payment_channel: r.get(28)?,
                user_locked_category: r.get::<_, i64>(21)? != 0,
                tag_ids: Vec::new(),
                created_at: r.get(22)?,
                updated_at: r.get(23)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let _unused: BTreeMap<String, i64> = BTreeMap::new();
    compute_spend_pulse(&transactions, &categories, &baselines, opts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use hearth_core::db::{Database, MasterKey};
    use hearth_core::demo::seed_demo_data_as_of;

    fn make_cat(id: &str, name: &str, is_income: bool, is_transfer: bool) -> Category {
        Category {
            id: id.to_string(),
            group_name: "Living".to_string(),
            name: name.to_string(),
            icon: "tag".to_string(),
            color: "#7b889e".to_string(),
            is_income,
            is_transfer,
            is_system: false,
            sort_order: 1,
        }
    }

    fn make_tx(id: &str, date: &str, merchant: &str, cat_id: &str, amount_cents: i64) -> Transaction {
        Transaction {
            id: id.to_string(),
            account_id: "a1".to_string(),
            external_id: None,
            fingerprint: format!("fp-{id}"),
            posted_date: date.to_string(),
            authorized_date: None,
            amount_cents,
            currency: "USD".to_string(),
            raw_name: merchant.to_string(),
            merchant_name: merchant.to_string(),
            category_id: Some(cat_id.to_string()),
            notes: String::new(),
            is_pending: false,
            is_reviewed: true,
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
            user_locked_category: false,
            tag_ids: Vec::new(),
            created_at: "2026-01-01T00:00:00Z".to_string(),
            updated_at: "2026-01-01T00:00:00Z".to_string(),
        }
    }

    #[test]
    fn pace_adjusted_baseline_and_variance_drivers() {
        let cats = vec![
            make_cat("cat-dining", "Dining", false, false),
            make_cat("cat-income", "Salary", true, false),
        ];

        // Target month: 2026-12 as of day 15 (halfway through 31-day month).
        // Baseline window: avg_3m (Sep, Oct, Nov 2026).
        // In each prior month:
        //   - Day 5: Osteria -$50.00 (within pace <= 15)
        //   - Day 25: Osteria -$100.00 (after pace day 15!)
        // In Dec 2026 (up to day 15):
        //   - Day 3: Osteria -$60.00
        //   - Day 10: Osteria -$90.00 (total $150 across 2 visits vs $50 across 1 visit MTD)
        let txs = vec![
            make_tx("s1", "2026-09-05", "Osteria", "cat-dining", -5000),
            make_tx("s2", "2026-09-25", "Osteria", "cat-dining", -10000),
            make_tx("o1", "2026-10-05", "Osteria", "cat-dining", -5000),
            make_tx("o2", "2026-10-25", "Osteria", "cat-dining", -10000),
            make_tx("n1", "2026-11-05", "Osteria", "cat-dining", -5000),
            make_tx("n2", "2026-11-25", "Osteria", "cat-dining", -10000),
            make_tx("d1", "2026-12-03", "Osteria", "cat-dining", -6000),
            make_tx("d2", "2026-12-10", "Osteria", "cat-dining", -9000),
            // Income should be excluded from Spend Pulse.
            make_tx("inc", "2026-12-01", "Acme Payroll", "cat-income", 500000),
        ];

        let paced = compute_spend_pulse(
            &txs,
            &cats,
            &[],
            &SpendPulseOptions {
                month: "2026-12".to_string(),
                as_of_date: Some(NaiveDate::from_ymd_opt(2026, 12, 15).unwrap()),
                baseline_window: BaselineWindow::Avg3m,
                pace_adjusted: true,
                max_drivers: 5,
            },
        )
        .expect("compute paced");

        assert_eq!(paced.as_of_day, 15);
        assert_eq!(paced.days_in_month, 31);
        assert_eq!(paced.rows.len(), 1);
        let row = &paced.rows[0];
        assert_eq!(row.current_cents, 15000);
        assert_eq!(row.baseline_cents, 5000, "pace-adjusted baseline should only count days <= 15");
        assert_eq!(row.delta_cents, 10000);
        assert_eq!(row.variance_pct, 200.0);
        assert_eq!(row.projected_month_end_cents, 31000);
        assert_eq!(row.sparkline_6m_cents, vec![0, 0, 15000, 15000, 15000, 15000]);

        assert_eq!(paced.drivers.len(), 1);
        assert_eq!(paced.drivers[0].merchant_name, "Osteria");
        assert_eq!(paced.drivers[0].current_visits, 2);
        assert_eq!(paced.drivers[0].baseline_avg_visits, 1.0);
        assert!(paced.drivers[0].summary.contains("2 visits vs 1.0 avg"));

        // Non-pace-adjusted compares against full-month baseline ($150.00).
        let unpaced = compute_spend_pulse(
            &txs,
            &cats,
            &[],
            &SpendPulseOptions {
                month: "2026-12".to_string(),
                as_of_date: Some(NaiveDate::from_ymd_opt(2026, 12, 15).unwrap()),
                baseline_window: BaselineWindow::Avg3m,
                pace_adjusted: false,
                max_drivers: 5,
            },
        )
        .expect("compute unpaced");
        assert_eq!(unpaced.rows[0].baseline_cents, 15000);
        assert_eq!(unpaced.rows[0].delta_cents, 0);
    }

    #[test]
    fn computes_spend_pulse_from_seeded_demo_db() {
        let db = Database::open_in_memory(&MasterKey::from_bytes([0x33; 32])).unwrap();
        let as_of = NaiveDate::from_ymd_opt(2026, 12, 16).unwrap();
        let _summary = seed_demo_data_as_of(db.conn(), as_of).unwrap();

        let report = compute_spend_pulse_from_db(
            db.conn(),
            hearth_core::demo::DEMO_ALEX_ID,
            &SpendPulseOptions {
                month: "2026-12".to_string(),
                as_of_date: Some(as_of),
                baseline_window: BaselineWindow::Avg6m,
                pace_adjusted: true,
                max_drivers: 8,
            },
        )
        .expect("spend pulse from demo db");

        assert!(!report.rows.is_empty());
        assert!(report.total_current_cents > 0);
        assert!(report.total_baseline_cents > 0);
        assert!(report.total_projected_cents >= report.total_current_cents);
        assert!(!report.drivers.is_empty());
        assert!(report.rows.iter().all(|r| r.sparkline_6m_cents.len() == 6));
    }

    #[test]
    fn supports_same_month_last_year_and_excludes_flagged_categories() {
        let cats = vec![
            make_cat("cat-travel", "Travel", false, false),
            make_cat("cat-housing", "Housing", false, false),
        ];
        let baselines = vec![CategoryBaseline {
            category_id: "cat-housing".to_string(),
            default_baseline_window: BaselineWindow::Avg6m,
            optional_soft_cap_cents: None,
            excluded_from_pulse: true,
        }];
        let txs = vec![
            make_tx("ly", "2025-12-10", "Delta", "cat-travel", -40000),
            make_tx("cy", "2026-12-10", "Delta", "cat-travel", -50000),
            make_tx("h1", "2026-12-01", "Mortgage", "cat-housing", -250000),
        ];

        let report = compute_spend_pulse(
            &txs,
            &cats,
            &baselines,
            &SpendPulseOptions {
                month: "2026-12".to_string(),
                as_of_date: Some(NaiveDate::from_ymd_opt(2026, 12, 31).unwrap()),
                baseline_window: BaselineWindow::SameMonthLastYear,
                pace_adjusted: false,
                max_drivers: 5,
            },
        )
        .unwrap();

        assert_eq!(report.rows.len(), 1);
        assert_eq!(report.rows[0].category_id, "cat-travel");
        assert_eq!(report.rows[0].baseline_cents, 40000);
        assert_eq!(report.rows[0].delta_cents, 10000);
        assert_eq!(report.rows[0].variance_pct, 25.0);
    }
}
