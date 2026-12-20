//! Internal transfer pair detector across household accounts.
//!
//! Matches opposite-sign transactions (`outflow.amount_cents == -inflow.amount_cents`)
//! across different accounts within ±N days (default ±3 days) and links
//! `transfer_pair_id` so internal transfers never inflate income/expense charts.

use chrono::NaiveDate;
use hearth_core::types::{Account, AccountType, Transaction};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TransferCandidate {
    pub outflow_tx_id: String,
    pub inflow_tx_id: String,
    pub amount_cents: i64,
    pub date_diff_days: i64,
    pub confidence: f64,
}

fn has_transfer_keyword(tx: &Transaction) -> bool {
    let combined = format!(
        "{} {}",
        tx.merchant_name.to_ascii_lowercase(),
        tx.raw_name.to_ascii_lowercase()
    );
    [
        "transfer",
        "xfer",
        "payment",
        "autopay",
        "credit card",
        "ach",
        "online pmt",
        "zelle",
        "venmo",
    ]
    .iter()
    .any(|kw| combined.contains(kw))
}

fn is_likely_transfer_account_pair(a: Option<AccountType>, b: Option<AccountType>) -> bool {
    matches!(
        (a, b),
        (Some(AccountType::Checking), Some(AccountType::Credit))
            | (Some(AccountType::Credit), Some(AccountType::Checking))
            | (Some(AccountType::Checking), Some(AccountType::Savings))
            | (Some(AccountType::Savings), Some(AccountType::Checking))
            | (Some(AccountType::Checking), Some(AccountType::Investment))
            | (Some(AccountType::Investment), Some(AccountType::Checking))
            | (
                Some(AccountType::Checking),
                Some(AccountType::Loan | AccountType::Mortgage)
            )
            | (
                Some(AccountType::Loan | AccountType::Mortgage),
                Some(AccountType::Checking)
            )
    )
}

/// Detects unpaired internal transfer candidates across different accounts.
///
/// `max_days_apart` defaults to 3 days in standard usage.
pub fn detect_transfer_pairs<'a>(
    transactions: impl IntoIterator<Item = &'a Transaction>,
    accounts: &[Account],
    max_days_apart: i64,
) -> Vec<TransferCandidate> {
    let account_types: HashMap<&str, AccountType> = accounts
        .iter()
        .map(|a| (a.id.as_str(), a.account_type))
        .collect();

    let mut outflows: Vec<(&Transaction, NaiveDate)> = Vec::new();
    if max_days_apart < 0 {
        return Vec::new();
    }
    // Limit a multi-year search to the same currency, amount and date window.
    let mut inflows: HashMap<_, Vec<(&Transaction, NaiveDate)>> = HashMap::new();

    for tx in transactions {
        if tx.is_hidden || tx.transfer_pair_id.is_some() || tx.amount_cents == 0 {
            continue;
        }
        let Ok(date) = NaiveDate::parse_from_str(&tx.posted_date, "%Y-%m-%d") else {
            continue;
        };
        if tx.amount_cents < 0 {
            outflows.push((tx, date));
        } else {
            inflows
                .entry((tx.currency.as_str(), tx.amount_cents.unsigned_abs()))
                .or_default()
                .push((tx, date));
        }
    }

    for bucket in inflows.values_mut() {
        bucket.sort_unstable_by_key(|(_, date)| *date);
    }
    let mut scored: Vec<TransferCandidate> = Vec::new();
    for (out_tx, out_date) in &outflows {
        let Some(bucket) =
            inflows.get(&(out_tx.currency.as_str(), out_tx.amount_cents.unsigned_abs()))
        else {
            continue;
        };
        let from =
            bucket.partition_point(|(_, date)| (*out_date - *date).num_days() > max_days_apart);
        let to =
            bucket.partition_point(|(_, date)| (*date - *out_date).num_days() <= max_days_apart);
        for (in_tx, in_date) in &bucket[from..to] {
            if out_tx.account_id == in_tx.account_id {
                continue;
            }
            let diff_days = (*in_date - *out_date).num_days().abs();

            let mut confidence = 0.72_f64;
            if diff_days == 0 {
                confidence += 0.12;
            } else if diff_days == 1 {
                confidence += 0.08;
            } else if diff_days == 2 {
                confidence += 0.04;
            }

            if has_transfer_keyword(out_tx) || has_transfer_keyword(in_tx) {
                confidence += 0.08;
            }

            let out_type = account_types.get(out_tx.account_id.as_str()).copied();
            let in_type = account_types.get(in_tx.account_id.as_str()).copied();
            if is_likely_transfer_account_pair(out_type, in_type) {
                confidence += 0.06;
            }

            scored.push(TransferCandidate {
                outflow_tx_id: out_tx.id.clone(),
                inflow_tx_id: in_tx.id.clone(),
                amount_cents: in_tx.amount_cents,
                date_diff_days: diff_days,
                confidence: confidence.min(0.99),
            });
        }
    }

    // Greedily pick highest-confidence disjoint pairs (tie-break by smallest date diff).
    scored.sort_by(|a, b| {
        b.confidence
            .partial_cmp(&a.confidence)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.date_diff_days.cmp(&b.date_diff_days))
            .then_with(|| a.outflow_tx_id.cmp(&b.outflow_tx_id))
            .then_with(|| a.inflow_tx_id.cmp(&b.inflow_tx_id))
    });

    let mut used: HashSet<String> = HashSet::new();
    let mut selected = Vec::new();
    for cand in scored {
        if used.contains(&cand.outflow_tx_id) || used.contains(&cand.inflow_tx_id) {
            continue;
        }
        used.insert(cand.outflow_tx_id.clone());
        used.insert(cand.inflow_tx_id.clone());
        selected.push(cand);
    }

    selected
}

/// Applies detected transfer pairs in-place, setting `is_transfer = true` and
/// reciprocally linking `transfer_pair_id` on both transactions.
///
/// Returns the number of pairs linked.
pub fn link_transfer_pairs(transactions: &mut [Transaction], pairs: &[TransferCandidate]) -> usize {
    let mut idx_by_id: HashMap<String, usize> = HashMap::with_capacity(transactions.len());
    for (idx, tx) in transactions.iter().enumerate() {
        idx_by_id.insert(tx.id.clone(), idx);
    }

    let mut linked = 0usize;
    for pair in pairs {
        if let (Some(&out_idx), Some(&in_idx)) = (
            idx_by_id.get(&pair.outflow_tx_id),
            idx_by_id.get(&pair.inflow_tx_id),
        ) {
            if out_idx == in_idx {
                continue;
            }
            transactions[out_idx].is_transfer = true;
            transactions[out_idx].transfer_pair_id = Some(pair.inflow_tx_id.clone());
            transactions[in_idx].is_transfer = true;
            transactions[in_idx].transfer_pair_id = Some(pair.outflow_tx_id.clone());
            linked += 1;
        }
    }

    linked
}

#[cfg(test)]
mod tests {
    use super::*;
    use hearth_core::types::AccountVisibility;

    fn make_acct(id: &str, account_type: AccountType) -> Account {
        Account {
            id: id.to_string(),
            connection_id: None,
            owner_user_id: "u1".to_string(),
            visibility: AccountVisibility::Shared,
            external_id: None,
            name: id.to_string(),
            mask: None,
            institution_name: "Bank".to_string(),
            account_type,
            account_subtype: None,
            currency: "USD".to_string(),
            current_balance_cents: 0,
            available_balance_cents: None,
            is_manual: false,
            is_hidden: false,
            is_name_custom: false,
            provider_name: None,
            created_at: "2026-01-01T00:00:00Z".to_string(),
            updated_at: "2026-01-01T00:00:00Z".to_string(),
        }
    }

    fn make_tx(id: &str, acct: &str, date: &str, merchant: &str, amount_cents: i64) -> Transaction {
        Transaction {
            id: id.to_string(),
            account_id: acct.to_string(),
            external_id: None,
            fingerprint: format!("fp-{id}"),
            posted_date: date.to_string(),
            authorized_date: None,
            amount_cents,
            currency: "USD".to_string(),
            raw_name: merchant.to_string(),
            merchant_name: merchant.to_string(),
            category_id: None,
            notes: String::new(),
            is_pending: false,
            is_reviewed: false,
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
    fn detects_and_links_cross_account_transfers_within_three_days() {
        let accounts = vec![
            make_acct("checking", AccountType::Checking),
            make_acct("credit", AccountType::Credit),
        ];

        let mut txs = vec![
            make_tx(
                "tx-out",
                "checking",
                "2026-12-10",
                "Chase Credit Card Autopay",
                -125000,
            ),
            make_tx("tx-in", "credit", "2026-12-12", "Payment Thank You", 125000),
            // Same account opposite amounts must NOT pair as cross-account transfer.
            make_tx("tx-same-a", "checking", "2026-12-05", "Refundable", -5000),
            make_tx("tx-same-b", "checking", "2026-12-06", "Refund", 5000),
            // Too far apart (5 days > 3 days).
            make_tx("tx-far-a", "checking", "2026-12-01", "Transfer", -40000),
            make_tx("tx-far-b", "credit", "2026-12-06", "Transfer", 40000),
        ];

        let pairs = detect_transfer_pairs(&txs, &accounts, 3);
        assert_eq!(pairs.len(), 1);
        assert_eq!(pairs[0].outflow_tx_id, "tx-out");
        assert_eq!(pairs[0].inflow_tx_id, "tx-in");
        assert_eq!(pairs[0].date_diff_days, 2);
        assert!(pairs[0].confidence >= 0.85);

        let linked = link_transfer_pairs(&mut txs, &pairs);
        assert_eq!(linked, 1);
        assert!(txs[0].is_transfer);
        assert_eq!(txs[0].transfer_pair_id.as_deref(), Some("tx-in"));
        assert!(txs[1].is_transfer);
        assert_eq!(txs[1].transfer_pair_id.as_deref(), Some("tx-out"));
    }
}
