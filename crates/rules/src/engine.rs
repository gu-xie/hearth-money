//! Ordered deterministic rules engine with dry-run diff previews.
//!
//! Hard invariants enforced:
//! - Rules are evaluated in deterministic order: `(priority ASC, created_at ASC, id ASC)`.
//! - `user_locked_category == true` is strictly respected (rules never override a user-locked category).
//! - `stop_processing == true` halts subsequent rule evaluation after a match.
//! - `split_percentages` distributes exact integer cents with zero rounding drift.

use hearth_core::types::{
    Rule, RuleConditions, RuleDirection, RuleDryRunResult, RuleMatchPreview, SplitRuleSpec,
    Transaction, TransactionSplitInput,
};
use regex::Regex;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum RuleError {
    #[error("invalid merchant regex '{pattern}': {source}")]
    InvalidRegex {
        pattern: String,
        #[source]
        source: regex::Error,
    },
    #[error("invalid split percentages: {0}")]
    InvalidSplitPercentages(String),
}

/// Outcome of applying an ordered rule set to a single transaction.
#[derive(Debug, Clone, PartialEq)]
pub struct RuleApplication {
    pub matched_rule_ids: Vec<String>,
    pub transaction: Transaction,
    pub splits: Option<Vec<TransactionSplitInput>>,
    pub changed: bool,
}

/// Returns true if a `RuleConditions` struct has no active constraints.
pub fn conditions_are_empty(cond: &RuleConditions) -> bool {
    let has_merchant_contains = cond
        .merchant_contains
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty());
    let has_merchant_regex = cond
        .merchant_regex
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty());
    let has_raw_contains = cond
        .raw_name_contains
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty());
    let has_accounts = cond.account_ids.as_ref().is_some_and(|ids| !ids.is_empty());
    let has_direction = matches!(
        cond.direction,
        Some(RuleDirection::Outflow) | Some(RuleDirection::Inflow)
    );

    !(has_merchant_contains
        || has_merchant_regex
        || has_raw_contains
        || cond.amount_min_cents.is_some()
        || cond.amount_max_cents.is_some()
        || has_accounts
        || has_direction)
}

/// Evaluates whether `tx` satisfies all configured conditions in `cond`.
///
/// An empty condition set matches nothing so unconfigured rules cannot
/// accidentally mutate the entire ledger.
pub fn matches_conditions(cond: &RuleConditions, tx: &Transaction) -> Result<bool, RuleError> {
    matches_prepared(cond, tx, None)
}

fn matches_prepared(
    cond: &RuleConditions,
    tx: &Transaction,
    compiled: Option<&Regex>,
) -> Result<bool, RuleError> {
    if conditions_are_empty(cond) {
        return Ok(false);
    }

    if let Some(needle) = cond
        .merchant_contains
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !tx
            .merchant_name
            .to_ascii_lowercase()
            .contains(&needle.to_ascii_lowercase())
        {
            return Ok(false);
        }
    }

    if let Some(pattern) = cond
        .merchant_regex
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let temporary;
        let re = if let Some(re) = compiled {
            re
        } else {
            temporary = compile_pattern(pattern)?;
            &temporary
        };
        if !re.is_match(&tx.merchant_name) {
            return Ok(false);
        }
    }

    if let Some(needle) = cond
        .raw_name_contains
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !tx
            .raw_name
            .to_ascii_lowercase()
            .contains(&needle.to_ascii_lowercase())
        {
            return Ok(false);
        }
    }

    if let Some(account_ids) = cond.account_ids.as_ref().filter(|ids| !ids.is_empty()) {
        if !account_ids.iter().any(|id| id == &tx.account_id) {
            return Ok(false);
        }
    }

    if let Some(direction) = cond.direction {
        match direction {
            RuleDirection::Outflow if tx.amount_cents >= 0 => return Ok(false),
            RuleDirection::Inflow if tx.amount_cents <= 0 => return Ok(false),
            RuleDirection::Outflow | RuleDirection::Inflow | RuleDirection::Any => {}
        }
    }

    // Amount comparison: if both specified bounds are non-negative, compare against
    // the transaction's absolute magnitude (e.g., min = 5000 matches -$60.00 outflows).
    // If either bound is negative, compare against the signed `amount_cents`.
    let use_signed = cond.amount_min_cents.is_some_and(|v| v < 0)
        || cond.amount_max_cents.is_some_and(|v| v < 0);
    let tx_val = if use_signed {
        tx.amount_cents
    } else {
        tx.amount_cents.saturating_abs()
    };

    if let Some(min_cents) = cond.amount_min_cents {
        if tx_val < min_cents {
            return Ok(false);
        }
    }
    if let Some(max_cents) = cond.amount_max_cents {
        if tx_val > max_cents {
            return Ok(false);
        }
    }

    Ok(true)
}

/// Computes exact integer-cent split amounts for `amount_cents` from percentage specs.
///
/// The sum of the returned split amounts always equals `amount_cents` exactly.
pub fn compute_splits(
    amount_cents: i64,
    specs: &[SplitRuleSpec],
) -> Result<Vec<TransactionSplitInput>, RuleError> {
    if specs.len() < 2 {
        return Err(RuleError::InvalidSplitPercentages(
            "split_percentages must contain at least 2 entries".to_string(),
        ));
    }

    let mut total_pct = 0.0_f64;
    for spec in specs {
        if !spec.percentage.is_finite() || spec.percentage <= 0.0 {
            return Err(RuleError::InvalidSplitPercentages(format!(
                "percentage must be finite and > 0, got {}",
                spec.percentage
            )));
        }
        total_pct += spec.percentage;
    }

    if (total_pct - 100.0).abs() > 0.05 {
        return Err(RuleError::InvalidSplitPercentages(format!(
            "split percentages must sum to 100.0 (got {total_pct:.2})"
        )));
    }

    let mut splits: Vec<TransactionSplitInput> = Vec::with_capacity(specs.len());
    let mut allocated: i64 = 0;

    for (idx, spec) in specs.iter().enumerate() {
        let share = if idx + 1 == specs.len() {
            amount_cents - allocated
        } else {
            let exact = (amount_cents as f64) * (spec.percentage / 100.0);
            let rounded = exact.round() as i64;
            allocated += rounded;
            rounded
        };

        splits.push(TransactionSplitInput {
            amount_cents: share,
            category_id: Some(spec.category_id.clone()),
            merchant_name: None,
            notes: None,
            tag_ids: Vec::new(),
        });
    }

    Ok(splits)
}

/// Applies all enabled rules in priority order to a single transaction.
pub fn apply_rules(rules: &[Rule], tx: &Transaction) -> Result<RuleApplication, RuleError> {
    PreparedRules::new(rules.to_vec())?.apply(tx)
}

fn compile_pattern(pattern: &str) -> Result<Regex, RuleError> {
    Regex::new(pattern).map_err(|source| RuleError::InvalidRegex {
        pattern: pattern.to_owned(),
        source,
    })
}

struct PreparedRule {
    rule: Rule,
    compiled_regex: Option<Regex>,
    merchant_contains_lower: Option<String>,
    raw_name_contains_lower: Option<String>,
    is_empty: bool,
}

impl PreparedRule {
    fn matches(
        &self,
        tx: &Transaction,
        merchant_lower: &mut Option<String>,
        raw_lower: &mut Option<String>,
    ) -> bool {
        if self.is_empty {
            return false;
        }
        let cond = &self.rule.conditions;

        if let Some(needle) = self.merchant_contains_lower.as_deref() {
            let ml = merchant_lower.get_or_insert_with(|| tx.merchant_name.to_ascii_lowercase());
            if !ml.contains(needle) {
                return false;
            }
        }

        if let Some(re) = self.compiled_regex.as_ref() {
            if !re.is_match(&tx.merchant_name) {
                return false;
            }
        }

        if let Some(needle) = self.raw_name_contains_lower.as_deref() {
            let rl = raw_lower.get_or_insert_with(|| tx.raw_name.to_ascii_lowercase());
            if !rl.contains(needle) {
                return false;
            }
        }

        if let Some(account_ids) = cond.account_ids.as_ref().filter(|ids| !ids.is_empty()) {
            if !account_ids.iter().any(|id| id == &tx.account_id) {
                return false;
            }
        }

        if let Some(direction) = cond.direction {
            match direction {
                RuleDirection::Outflow if tx.amount_cents >= 0 => return false,
                RuleDirection::Inflow if tx.amount_cents <= 0 => return false,
                RuleDirection::Outflow | RuleDirection::Inflow | RuleDirection::Any => {}
            }
        }

        let use_signed = cond.amount_min_cents.is_some_and(|v| v < 0)
            || cond.amount_max_cents.is_some_and(|v| v < 0);
        let tx_val = if use_signed {
            tx.amount_cents
        } else {
            tx.amount_cents.saturating_abs()
        };

        if let Some(min_cents) = cond.amount_min_cents {
            if tx_val < min_cents {
                return false;
            }
        }
        if let Some(max_cents) = cond.amount_max_cents {
            if tx_val > max_cents {
                return false;
            }
        }

        true
    }
}

/// Sort enabled rules and compile merchant patterns once per batch. A large
/// migration can evaluate the same conditions tens of thousands of times.
pub struct PreparedRules(Vec<PreparedRule>);

impl PreparedRules {
    pub fn new(mut rules: Vec<Rule>) -> Result<Self, RuleError> {
        rules.retain(|r| r.is_enabled);
        rules.sort_by(|a, b| {
            a.priority
                .cmp(&b.priority)
                .then_with(|| a.created_at.cmp(&b.created_at))
                .then_with(|| a.id.cmp(&b.id))
        });
        let mut prepared = Vec::with_capacity(rules.len());
        for rule in rules {
            let compiled_regex = rule
                .conditions
                .merchant_regex
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(compile_pattern)
                .transpose()?;
            let merchant_contains_lower = rule
                .conditions
                .merchant_contains
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_ascii_lowercase);
            let raw_name_contains_lower = rule
                .conditions
                .raw_name_contains
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_ascii_lowercase);
            let is_empty = conditions_are_empty(&rule.conditions);
            prepared.push(PreparedRule {
                rule,
                compiled_regex,
                merchant_contains_lower,
                raw_name_contains_lower,
                is_empty,
            });
        }
        Ok(Self(prepared))
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Evaluates rules against `tx`, returning `None` without cloning `tx` when zero rules match.
    pub fn apply_if_matched(&self, tx: &Transaction) -> Result<Option<RuleApplication>, RuleError> {
        let mut current: Option<Transaction> = None;
        let mut matched_rule_ids = Vec::new();
        let mut splits: Option<Vec<TransactionSplitInput>> = None;
        let mut merchant_lower: Option<String> = None;
        let mut raw_lower: Option<String> = None;

        for prep in &self.0 {
            let candidate = current.as_ref().unwrap_or(tx);
            if !prep.matches(candidate, &mut merchant_lower, &mut raw_lower) {
                continue;
            }

            let rule = &prep.rule;
            matched_rule_ids.push(rule.id.clone());
            let cur = current.get_or_insert_with(|| tx.clone());

            if let Some(cat_id) = rule.actions.set_category_id.as_ref() {
                if !cur.user_locked_category {
                    cur.category_id = Some(cat_id.clone());
                }
            }

            if let Some(new_merchant) = rule.actions.rename_merchant.as_ref() {
                if cur.merchant_name != *new_merchant {
                    cur.merchant_name = new_merchant.clone();
                    merchant_lower = None;
                }
            }

            if let Some(tag_ids) = rule.actions.add_tag_ids.as_ref() {
                for tag_id in tag_ids {
                    if !cur.tag_ids.iter().any(|existing| existing == tag_id) {
                        cur.tag_ids.push(tag_id.clone());
                    }
                }
            }

            if let Some(hidden) = rule.actions.set_hidden {
                cur.is_hidden = hidden;
            }

            if let Some(reviewed) = rule.actions.mark_reviewed {
                cur.is_reviewed = reviewed;
            }

            if let Some(split_specs) = rule.actions.split_percentages.as_ref() {
                if !split_specs.is_empty() {
                    splits = Some(compute_splits(cur.amount_cents, split_specs)?);
                }
            }

            if rule.stop_processing {
                break;
            }
        }

        match current {
            None => Ok(None),
            Some(cur) => {
                let changed = cur != *tx || splits.is_some();
                Ok(Some(RuleApplication {
                    matched_rule_ids,
                    transaction: cur,
                    splits,
                    changed,
                }))
            }
        }
    }

    pub fn apply(&self, tx: &Transaction) -> Result<RuleApplication, RuleError> {
        match self.apply_if_matched(tx)? {
            Some(app) => Ok(app),
            None => Ok(RuleApplication {
                matched_rule_ids: Vec::new(),
                transaction: tx.clone(),
                splits: None,
                changed: false,
            }),
        }
    }
}

/// Runs a non-destructive dry-run of `rules` against `transactions`, returning
/// the exact count of matched transactions and up to `preview_limit` before/after diffs.
pub fn dry_run(
    rules: &[Rule],
    transactions: &[Transaction],
    preview_limit: usize,
) -> Result<RuleDryRunResult, RuleError> {
    let mut matched_count = 0usize;
    let mut previews = Vec::new();

    let prepared = PreparedRules::new(rules.to_vec())?;
    for tx in transactions {
        if let Some(app) = prepared.apply_if_matched(tx)? {
            matched_count += 1;
            if previews.len() < preview_limit {
                previews.push(RuleMatchPreview {
                    transaction_id: tx.id.clone(),
                    posted_date: tx.posted_date.clone(),
                    amount_cents: tx.amount_cents,
                    before_merchant: tx.merchant_name.clone(),
                    after_merchant: app.transaction.merchant_name,
                    before_category_id: tx.category_id.clone(),
                    after_category_id: app.transaction.category_id,
                });
            }
        }
    }

    Ok(RuleDryRunResult {
        matched_count,
        previews,
    })
}

/// Convenience helper for previewing a single rule (even if currently disabled).
pub fn dry_run_single_rule(
    rule: &Rule,
    transactions: &[Transaction],
    preview_limit: usize,
) -> Result<RuleDryRunResult, RuleError> {
    let mut preview_rule = rule.clone();
    preview_rule.is_enabled = true;
    dry_run(&[preview_rule], transactions, preview_limit)
}

#[cfg(test)]
mod tests {
    use super::*;
    use hearth_core::types::RuleActions;

    fn sample_tx(id: &str, merchant: &str, raw: &str, amount_cents: i64) -> Transaction {
        Transaction {
            id: id.to_string(),
            account_id: "acct-checking".to_string(),
            external_id: None,
            fingerprint: format!("fp-{id}"),
            posted_date: "2026-12-10".to_string(),
            authorized_date: None,
            amount_cents,
            currency: "USD".to_string(),
            raw_name: raw.to_string(),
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
            created_at: "2026-12-10T00:00:00Z".to_string(),
            updated_at: "2026-12-10T00:00:00Z".to_string(),
        }
    }

    fn sample_rule(
        id: &str,
        priority: i32,
        conditions: RuleConditions,
        actions: RuleActions,
        stop_processing: bool,
    ) -> Rule {
        Rule {
            id: id.to_string(),
            name: format!("Rule {id}"),
            priority,
            is_enabled: true,
            conditions,
            actions,
            stop_processing,
            created_at: "2026-12-01T00:00:00Z".to_string(),
            updated_at: "2026-12-01T00:00:00Z".to_string(),
        }
    }

    #[test]
    fn ordered_rules_respect_priority_and_stop_processing() {
        let tx = sample_tx("tx1", "SQ *BLUE BOTTLE SF", "SQ *BLUE BOTTLE #42", -675);

        let r1 = sample_rule(
            "r-high",
            10,
            RuleConditions {
                merchant_contains: Some("blue bottle".to_string()),
                direction: Some(RuleDirection::Outflow),
                ..Default::default()
            },
            RuleActions {
                rename_merchant: Some("Blue Bottle Coffee".to_string()),
                set_category_id: Some("cat-coffee".to_string()),
                add_tag_ids: Some(vec!["tag-morning".to_string()]),
                ..Default::default()
            },
            false,
        );

        let r2 = sample_rule(
            "r-mid",
            20,
            RuleConditions {
                merchant_regex: Some("^Blue Bottle".to_string()),
                amount_min_cents: Some(500),
                amount_max_cents: Some(1000),
                ..Default::default()
            },
            RuleActions {
                mark_reviewed: Some(true),
                add_tag_ids: Some(vec!["tag-morning".to_string(), "tag-cafe".to_string()]),
                ..Default::default()
            },
            true,
        );

        let r3 = sample_rule(
            "r-low",
            30,
            RuleConditions {
                raw_name_contains: Some("SQ *".to_string()),
                ..Default::default()
            },
            RuleActions {
                set_hidden: Some(true),
                ..Default::default()
            },
            true,
        );

        // Pass out of order to ensure priority sorting works.
        let app = apply_rules(&[r3, r2, r1], &tx).expect("apply rules");
        assert_eq!(app.matched_rule_ids, vec!["r-high", "r-mid"]);
        assert_eq!(app.transaction.merchant_name, "Blue Bottle Coffee");
        assert_eq!(app.transaction.category_id.as_deref(), Some("cat-coffee"));
        assert!(app.transaction.is_reviewed);
        assert!(
            !app.transaction.is_hidden,
            "r3 should be skipped due to stop_processing"
        );
        assert_eq!(
            app.transaction.tag_ids,
            vec!["tag-morning".to_string(), "tag-cafe".to_string()]
        );
        assert!(app.changed);
    }

    #[test]
    fn respects_user_locked_category() {
        let mut tx = sample_tx("tx1", "Whole Foods", "WHOLEFDS #102", -8420);
        tx.category_id = Some("cat-household".to_string());
        tx.user_locked_category = true;

        let r = sample_rule(
            "r1",
            1,
            RuleConditions {
                merchant_contains: Some("whole foods".to_string()),
                ..Default::default()
            },
            RuleActions {
                set_category_id: Some("cat-groceries".to_string()),
                rename_merchant: Some("Whole Foods Market".to_string()),
                ..Default::default()
            },
            true,
        );

        let app = apply_rules(&[r], &tx).expect("apply rules");
        assert_eq!(
            app.transaction.category_id.as_deref(),
            Some("cat-household"),
            "user_locked_category must never be overwritten"
        );
        assert_eq!(app.transaction.merchant_name, "Whole Foods Market");
    }

    #[test]
    fn split_percentages_preserves_exact_integer_cents() {
        let splits = compute_splits(
            -10000,
            &[
                SplitRuleSpec {
                    category_id: "cat-a".to_string(),
                    percentage: 33.33,
                },
                SplitRuleSpec {
                    category_id: "cat-b".to_string(),
                    percentage: 33.33,
                },
                SplitRuleSpec {
                    category_id: "cat-c".to_string(),
                    percentage: 33.34,
                },
            ],
        )
        .expect("compute splits");

        let sum: i64 = splits.iter().map(|s| s.amount_cents).sum();
        assert_eq!(sum, -10000);
        assert_eq!(splits.len(), 3);
    }

    #[test]
    fn dry_run_returns_exact_count_and_limited_previews() {
        let txs = vec![
            sample_tx("tx1", "Blue Bottle", "BLUE BOTTLE", -650),
            sample_tx("tx2", "Blue Bottle", "BLUE BOTTLE", -725),
            sample_tx("tx3", "Blue Bottle", "BLUE BOTTLE", -550),
            sample_tx("tx4", "Trader Joes", "TRADER JOES", -5400),
        ];

        let r = sample_rule(
            "r1",
            10,
            RuleConditions {
                merchant_contains: Some("blue bottle".to_string()),
                ..Default::default()
            },
            RuleActions {
                rename_merchant: Some("Blue Bottle Coffee".to_string()),
                set_category_id: Some("cat-coffee".to_string()),
                ..Default::default()
            },
            true,
        );

        let res = dry_run(&[r], &txs, 2).expect("dry run");
        assert_eq!(res.matched_count, 3);
        assert_eq!(res.previews.len(), 2);
        assert_eq!(res.previews[0].before_merchant, "Blue Bottle");
        assert_eq!(res.previews[0].after_merchant, "Blue Bottle Coffee");
        assert_eq!(
            res.previews[0].after_category_id.as_deref(),
            Some("cat-coffee")
        );
    }

    #[test]
    fn empty_conditions_match_nothing_and_invalid_regex_errors() {
        let tx = sample_tx("tx1", "Anything", "ANY", -100);
        assert!(!matches_conditions(&RuleConditions::default(), &tx).unwrap());

        let bad = RuleConditions {
            merchant_regex: Some("[unclosed".to_string()),
            ..Default::default()
        };
        assert!(matches!(
            matches_conditions(&bad, &tx),
            Err(RuleError::InvalidRegex { .. })
        ));
    }
}
