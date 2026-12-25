//! Plain-English rule drafter with validation and dry-run match preview.
//!
//! Hard invariant: drafted rules are NEVER auto-saved to the database.
//! The caller receives a validated `Rule` + `RuleDryRunResult` for explicit user confirmation.

use crate::provider::InsightsError;
use chrono::Utc;
use hearth_core::types::{
    Category, PrivacyScope, Rule, RuleActions, RuleConditions, RuleDirection, RuleDryRunResult,
    Transaction,
};
use hearth_rules::engine::{conditions_are_empty, dry_run_single_rule};
use regex::Regex;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DraftedRulePreview {
    pub rule: Rule,
    pub dry_run: RuleDryRunResult,
    pub explanation: String,
    pub provider_id: String,
    pub privacy_scope: PrivacyScope,
    pub latency_ms: u64,
}

/// Validates that a drafted `Rule` has a non-empty name, at least one valid condition,
/// a valid regex (if configured), at least one action, and valid split percentages (if any).
pub fn validate_draft_rule(rule: &Rule) -> Result<(), InsightsError> {
    if rule.name.trim().is_empty() {
        return Err(InsightsError::Validation(
            "rule name must not be empty".to_string(),
        ));
    }
    if conditions_are_empty(&rule.conditions) {
        return Err(InsightsError::Validation(
            "rule must specify at least one condition".to_string(),
        ));
    }
    if let Some(pattern) = rule
        .conditions
        .merchant_regex
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Regex::new(pattern)
            .map_err(|e| InsightsError::Validation(format!("invalid merchant_regex: {e}")))?;
    }

    let has_action = rule.actions.set_category_id.is_some()
        || rule.actions.rename_merchant.is_some()
        || rule
            .actions
            .add_tag_ids
            .as_ref()
            .is_some_and(|t| !t.is_empty())
        || rule.actions.set_hidden.is_some()
        || rule.actions.mark_reviewed.is_some()
        || rule
            .actions
            .split_percentages
            .as_ref()
            .is_some_and(|s| !s.is_empty());

    if !has_action {
        return Err(InsightsError::Validation(
            "rule must specify at least one action".to_string(),
        ));
    }

    if let Some(splits) = rule.actions.split_percentages.as_ref() {
        if !splits.is_empty() {
            hearth_rules::engine::compute_splits(-10_000, splits)?;
        }
    }

    Ok(())
}

fn parse_dollar_amount_cents(text: &str) -> Option<i64> {
    static AMOUNT_RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let re = AMOUNT_RE.get_or_init(|| {
        Regex::new(r"\$?(\d+(?:\.\d{1,2})?)").expect("valid dollar amount regex")
    });
    let caps = re.captures(text)?;
    let val: f64 = caps.get(1)?.as_str().parse().ok()?;
    Some((val * 100.0).round() as i64)
}

fn extract_phrase_after(input: &str, markers: &[&str], stop_markers: &[&str]) -> Option<String> {
    let lower = input.to_ascii_lowercase();
    for marker in markers {
        if let Some(idx) = lower.find(marker) {
            let tail = &input[idx + marker.len()..];
            let tail_lc = tail.to_ascii_lowercase();
            let mut end = tail.len();
            for stop in stop_markers {
                if let Some(pos) = tail_lc.find(stop) {
                    end = end.min(pos);
                }
            }
            let cleaned = tail[..end]
                .trim()
                .trim_matches(|c: char| c == '"' || c == '\'' || c == ',' || c == '.');
            if !cleaned.is_empty() {
                return Some(cleaned.to_string());
            }
        }
    }
    None
}

/// Deterministically parses a plain-English rule description into a validated `Rule`
/// and runs a dry-run preview against `transactions` (never saves to DB).
pub fn draft_rule_locally(
    description: &str,
    categories: &[Category],
    transactions: &[Transaction],
) -> Result<DraftedRulePreview, InsightsError> {
    let desc = description.trim();
    if desc.is_empty() {
        return Err(InsightsError::Validation(
            "rule description must not be empty".to_string(),
        ));
    }

    let lower = desc.to_ascii_lowercase();
    let mut conditions = RuleConditions::default();
    let mut actions = RuleActions::default();

    // 1. Extract merchant condition.
    let merchant = extract_phrase_after(
        desc,
        &[
            "merchant contains ",
            "merchant is ",
            "categorize ",
            "rename ",
            "when ",
            "whenever ",
            "for ",
        ],
        &[
            " as ",
            " to ",
            " and ",
            " over ",
            " above ",
            " under ",
            " below ",
            " set ",
            " mark ",
            " hide",
        ],
    );
    if let Some(m) = merchant {
        conditions.merchant_contains = Some(m);
    }

    // 2. Extract amount thresholds ("over $50", "under $20").
    if let Some(idx) = lower.find("over ").or_else(|| lower.find("above ")) {
        let slice = &lower[idx..];
        if let Some(cents) = parse_dollar_amount_cents(slice) {
            conditions.amount_min_cents = Some(cents);
        }
    }
    if let Some(idx) = lower.find("under ").or_else(|| lower.find("below ")) {
        let slice = &lower[idx..];
        if let Some(cents) = parse_dollar_amount_cents(slice) {
            conditions.amount_max_cents = Some(cents);
        }
    }

    // 3. Extract direction.
    if lower.contains("income") || lower.contains("inflow") || lower.contains("deposit") {
        conditions.direction = Some(RuleDirection::Inflow);
    } else if lower.contains("expense") || lower.contains("outflow") || lower.contains("charge") {
        conditions.direction = Some(RuleDirection::Outflow);
    }

    // 4. Match target category against existing categories.
    for cat in categories {
        let cat_lc = cat.name.to_ascii_lowercase();
        if lower.contains(&cat_lc) {
            actions.set_category_id = Some(cat.id.clone());
            break;
        }
    }

    // 5. Extract rename target ("rename X to Y").
    if lower.contains("rename ") {
        if let Some(new_name) = extract_phrase_after(
            desc,
            &[" to "],
            &[" and ", " as ", " set ", " mark ", " categorize"],
        ) {
            // Avoid treating category name as rename target if "set category to X" was used.
            if !lower.contains(&format!("category to {}", new_name.to_ascii_lowercase())) {
                actions.rename_merchant = Some(new_name);
            }
        }
    }

    if lower.contains("mark reviewed") || lower.contains("auto-review") || lower.contains("reviewed")
    {
        actions.mark_reviewed = Some(true);
    }
    if lower.contains("hide") || lower.contains("set hidden") {
        actions.set_hidden = Some(true);
    }

    let now = Utc::now().to_rfc3339();
    let rule_name = match (&conditions.merchant_contains, &actions.set_category_id) {
        (Some(m), Some(cid)) => {
            let cat_name = categories
                .iter()
                .find(|c| &c.id == cid)
                .map(|c| c.name.as_str())
                .unwrap_or("Category");
            format!("{m} -> {cat_name}")
        }
        (Some(m), None) => format!("Rule for {m}"),
        _ => "Drafted Rule".to_string(),
    };

    let rule = Rule {
        id: Uuid::new_v4().to_string(),
        name: rule_name,
        priority: 100,
        is_enabled: true,
        conditions,
        actions,
        stop_processing: true,
        created_at: now.clone(),
        updated_at: now,
    };

    validate_draft_rule(&rule)?;
    let dry_run = dry_run_single_rule(&rule, transactions, 20)?;
    let explanation = format!(
        "Drafted rule '{}' matching {} existing transaction(s). Review the preview and click Save to apply.",
        rule.name, dry_run.matched_count
    );

    Ok(DraftedRulePreview {
        rule,
        dry_run,
        explanation,
        provider_id: "mock-insights".to_string(),
        privacy_scope: PrivacyScope::OnThisHost,
        latency_ms: 8,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_cats() -> Vec<Category> {
        vec![
            Category {
                id: "cat-coffee".to_string(),
                group_name: "Food".to_string(),
                name: "Coffee & Cafes".to_string(),
                icon: "coffee".to_string(),
                color: "#d9a066".to_string(),
                is_income: false,
                is_transfer: false,
                is_system: false,
                sort_order: 1,
            },
            Category {
                id: "cat-groceries".to_string(),
                group_name: "Food".to_string(),
                name: "Groceries".to_string(),
                icon: "cart".to_string(),
                color: "#98c379".to_string(),
                is_income: false,
                is_transfer: false,
                is_system: false,
                sort_order: 2,
            },
        ]
    }

    fn sample_tx(id: &str, merchant: &str, amount_cents: i64) -> Transaction {
        Transaction {
            id: id.to_string(),
            account_id: "a1".to_string(),
            external_id: None,
            fingerprint: format!("fp-{id}"),
            posted_date: "2026-12-10".to_string(),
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
            created_at: "2026-12-10T00:00:00Z".to_string(),
            updated_at: "2026-12-10T00:00:00Z".to_string(),
        }
    }

    #[test]
    fn drafts_validated_rule_with_dry_run_preview() {
        let cats = sample_cats();
        let txs = vec![
            sample_tx("t1", "Whole Foods Market", -9500),
            sample_tx("t2", "Whole Foods Market", -3200),
            sample_tx("t3", "Blue Bottle Coffee", -650),
        ];

        let preview = draft_rule_locally(
            "Whenever merchant contains Whole Foods and over $50, set category to Groceries and mark reviewed",
            &cats,
            &txs,
        )
        .expect("draft rule");

        assert_eq!(
            preview.rule.conditions.merchant_contains.as_deref(),
            Some("Whole Foods")
        );
        assert_eq!(preview.rule.conditions.amount_min_cents, Some(5000));
        assert_eq!(
            preview.rule.actions.set_category_id.as_deref(),
            Some("cat-groceries")
        );
        assert_eq!(preview.rule.actions.mark_reviewed, Some(true));
        assert_eq!(preview.dry_run.matched_count, 1);
        assert_eq!(preview.dry_run.previews[0].transaction_id, "t1");
    }
}
