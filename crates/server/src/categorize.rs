//! Unified multi-stage transaction categorization & transfer-pairing pipeline.
//!
//! Pipeline order (strictly respecting `user_locked_category == true`):
//! 1. Ensure system transfer categories (`Transfer`, `Credit Card Payment`, `Investments`) exist.
//! 2. Cross-account internal transfer pair detection (`detect_transfer_pairs`, ±5 days).
//! 3. User-defined deterministic rules (`apply_rules`).
//! 4. Prior user-locked / reviewed merchant history lookup (exact normalized merchant + direction).
//! 5. High-precision deterministic structural classification (options/stock trades, CC payments,
//!    bank/ATM transfers, payroll, bank interest/dividends, fee reimbursements, Plaid/Teller hints).
//! 6. Merchant-deduplicated, bounded-concurrency AI classification (`categorize_transaction_with_context`)
//!    with no arbitrary 100-row cutoff and logged error handling.

use crate::db_helpers::{
    ensure_system_transfer_categories, load_all_categories, load_all_rules, row_to_account,
    row_to_transaction,
};
use crate::error::ApiResult;
use crate::state::AppState;
use chrono::Utc;
use futures_util::stream::{self, StreamExt};
use hearth_classify::{
    categorize_transaction_with_context, classify_deterministic, CategorizationOutcome,
    ClassifyError, TransactionAccountContext,
};
use hearth_connectors::reconcile::normalize_merchant;
use hearth_connectors::simplefin::infer_account_type;
use hearth_core::types::{Account, AccountType, Category, Transaction};
use hearth_rules::{detect_transfer_pairs, engine::PreparedRules};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

const AI_CONCURRENCY: usize = 8;

/// Options controlling a categorization pipeline run.
#[derive(Debug, Clone)]
pub struct CategorizeOptions {
    /// Restrict classification to specific account IDs (`None` = all accounts in scope).
    pub account_ids: Option<Vec<String>>,
    /// Scope accounts to those visible to `user_id` (`None` = system-level sync scope).
    pub user_id: Option<String>,
    /// Re-evaluate rows that have `category_id IS NULL` even if they already have an unconfirmed
    /// `ai_suggested_category_id` (never modifies `user_locked_category = 1`).
    pub recategorize_suggested: bool,
    /// Run cross-account transfer pair detection before per-transaction classification.
    pub detect_transfers: bool,
    /// Optional cap on how many unique AI groups to evaluate inline before returning (for sync).
    pub max_inline_ai_groups: Option<usize>,
}

impl Default for CategorizeOptions {
    fn default() -> Self {
        Self {
            account_ids: None,
            user_id: None,
            recategorize_suggested: false,
            detect_transfers: true,
            max_inline_ai_groups: None,
        }
    }
}

/// Summary counters returned by `POST /api/v1/transactions/categorize` and SSE events.
#[derive(Debug, Default, Clone, Serialize)]
pub struct CategorizeSummary {
    pub total_examined: usize,
    pub transfer_pairs_linked: usize,
    pub rule_matched: usize,
    pub history_matched: usize,
    pub deterministic_categorized: usize,
    pub ai_auto_applied: usize,
    pub ai_suggested: usize,
    pub ai_deduplicated: usize,
    pub queued_background: usize,
    pub failed: usize,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub cancelled: bool,
}

pub fn serialize_top_ai_scores(scores: &BTreeMap<String, f64>) -> Option<String> {
    if scores.is_empty() {
        return None;
    }
    let mut pairs: Vec<(&String, &f64)> = scores.iter().collect();
    pairs.sort_by(|a, b| b.1.total_cmp(a.1));
    let top: BTreeMap<String, f64> = pairs
        .into_iter()
        .take(3)
        .map(|(k, &v)| (k.clone(), (v * 1000.0).round() / 1000.0))
        .collect();
    serde_json::to_string(&top).ok()
}

fn is_generic_merchant_key(norm: &str) -> bool {
    norm.is_empty()
        || matches!(
            norm,
            "apple"
                | "google"
                | "amazon"
                | "paypal"
                | "zelle"
                | "venmo"
                | "payment"
                | "credit"
                | "debit"
                | "transfer"
                | "online services"
                | "chase"
                | "capital one"
                | "wells fargo"
                | "citi"
                | "american express"
                | "robinhood"
                | "betterment"
                | "charles schwab"
                | "doordash"
                | "uber"
                | "surcharge"
                | "external"
        )
}

fn ai_dedup_key(tx: &Transaction, acct: Option<&TransactionAccountContext>) -> String {
    let norm_m = normalize_merchant(&tx.merchant_name);
    let acct_type = acct
        .and_then(|a| a.account_type)
        .map(|t| t.as_str())
        .unwrap_or("unknown");
    let dir = if tx.amount_cents < 0 { "out" } else { "in" };
    let pcat = tx.provider_category.as_deref().unwrap_or("");
    if is_generic_merchant_key(&norm_m) {
        let norm_r = normalize_merchant(&tx.raw_name);
        format!("{norm_m}|{norm_r}|{dir}|{acct_type}|{pcat}")
    } else {
        format!("{norm_m}|{dir}|{acct_type}|{pcat}")
    }
}

fn has_cc_payment_hint(tx: &Transaction) -> bool {
    let combined = format!(
        "{} {}",
        tx.merchant_name.to_ascii_lowercase(),
        tx.raw_name.to_ascii_lowercase()
    );
    [
        "credit card",
        "crcardpmt",
        "autopay",
        "card ending in",
        "card online payment",
        "automatic payment",
        "mobile pymt",
        "amz_storecrd",
        "applecard",
        "ccb payment",
    ]
    .iter()
    .any(|kw| combined.contains(kw))
}

pub(crate) fn load_accounts_in_scope(
    conn: &rusqlite::Connection,
    user_id: Option<&str>,
) -> ApiResult<Vec<Account>> {
    let mut accounts = Vec::new();
    if let Some(uid) = user_id {
        let mut stmt = conn.prepare(
            "SELECT id, connection_id, owner_user_id, visibility, external_id, name, mask,
                    institution_name, account_type, account_subtype, currency,
                    current_balance_cents, available_balance_cents, is_manual, is_hidden,
                    created_at, updated_at, is_name_custom, provider_name
             FROM accounts
             WHERE visibility = 'shared' OR owner_user_id = ?1",
        )?;
        for row in stmt.query_map([uid], row_to_account)? {
            accounts.push(row?);
        }
    } else {
        let mut stmt = conn.prepare(
            "SELECT id, connection_id, owner_user_id, visibility, external_id, name, mask,
                    institution_name, account_type, account_subtype, currency,
                    current_balance_cents, available_balance_cents, is_manual, is_hidden,
                    created_at, updated_at, is_name_custom, provider_name
             FROM accounts",
        )?;
        for row in stmt.query_map([], row_to_account)? {
            accounts.push(row?);
        }
    }
    Ok(accounts)
}

fn load_all_non_hidden_transactions(
    conn: &rusqlite::Connection,
    allowed_account_ids: &HashSet<String>,
) -> ApiResult<Vec<Transaction>> {
    let mut stmt = conn.prepare(
        "SELECT id, account_id, external_id, fingerprint, posted_date,
                authorized_date, amount_cents, currency, raw_name, merchant_name,
                category_id, notes, is_pending, is_reviewed, is_hidden,
                is_transfer, transfer_pair_id, parent_transaction_id,
                ai_confidence, ai_provider_id, ai_suggested_category_id,
                user_locked_category, created_at, updated_at,
                ai_scores_json, ai_privacy_scope, ai_latency_ms,
                provider_category, payment_channel
         FROM transactions
         WHERE is_hidden = 0
         ORDER BY posted_date DESC, id DESC",
    )?;
    let rows = stmt
        .query_map([], row_to_transaction)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows
        .into_iter()
        .filter(|tx| allowed_account_ids.contains(&tx.account_id))
        .collect())
}

/// Only unanimous reviewed or locked choices are safe to reuse for the same merchant and direction.
pub(crate) fn merchant_history(all_txs: &[Transaction]) -> HashMap<(String, bool), String> {
    let mut history_votes: HashMap<(String, bool), HashSet<String>> = HashMap::new();
    for tx in all_txs {
        if tx.is_hidden {
            continue;
        }
        if !(tx.user_locked_category || tx.is_reviewed) {
            continue;
        }
        let Some(ref cid) = tx.category_id else {
            continue;
        };
        let norm = normalize_merchant(&tx.merchant_name);
        if norm.is_empty() || is_generic_merchant_key(&norm) {
            continue;
        }
        history_votes
            .entry((norm, tx.amount_cents < 0))
            .or_default()
            .insert(cid.clone());
    }
    history_votes
        .into_iter()
        .filter_map(|(k, mut set)| {
            if set.len() == 1 {
                set.drain().next().map(|cid| (k, cid))
            } else {
                None
            }
        })
        .collect()
}

/// Runs the full categorization pipeline and persists results to SQLCipher.
pub async fn run_categorization_pipeline(
    state: &AppState,
    opts: CategorizeOptions,
) -> ApiResult<CategorizeSummary> {
    let mut summary = CategorizeSummary::default();

    struct PendingAiGroup {
        representative: Transaction,
        account_ctx: Option<TransactionAccountContext>,
        tx_ids: Vec<String>,
    }

    let (start_gen, categories, threshold, pending_ai_groups, deferred_ai_groups) = {
        let db = state.lock_db()?;
        let start_gen = state.vault_generation();
        let conn = db.conn();

        ensure_system_transfer_categories(conn)?;

        let mut accounts = load_accounts_in_scope(conn, opts.user_id.as_deref())?;
        // Self-heal non-manual brokerage accounts that were previously mis-inferred as checking.
        // Strictly use provider metadata (`provider_name`) rather than custom display nicknames.
        let heal_now = Utc::now().to_rfc3339();
        for acct in &mut accounts {
            if !acct.is_manual && acct.account_type == AccountType::Checking {
                let Some(provider_label) = (if acct.is_name_custom {
                    acct.provider_name.as_deref()
                } else {
                    acct.provider_name.as_deref().or(Some(acct.name.as_str()))
                }) else {
                    continue;
                };
                let inferred = infer_account_type(
                    provider_label,
                    &acct.institution_name,
                    acct.current_balance_cents,
                );
                if inferred == AccountType::Investment {
                    let updated = conn
                        .execute(
                            "UPDATE accounts
                             SET account_type = 'investment', updated_at = ?1
                             WHERE id = ?2
                               AND NOT EXISTS (
                                   SELECT 1 FROM account_type_locks WHERE account_id = accounts.id
                               )",
                            rusqlite::params![heal_now, acct.id],
                        )
                        .unwrap_or(0);
                    if updated > 0 {
                        acct.account_type = AccountType::Investment;
                    }
                }
            }
        }
        let visible_acct_ids: HashSet<String> = accounts.iter().map(|a| a.id.clone()).collect();
        let target_acct_ids: HashSet<String> = match &opts.account_ids {
            Some(ids) => ids
                .iter()
                .filter(|id| visible_acct_ids.contains(*id))
                .cloned()
                .collect(),
            None => visible_acct_ids.clone(),
        };

        let acct_by_id: HashMap<String, Account> = accounts
            .iter()
            .cloned()
            .map(|a| (a.id.clone(), a))
            .collect();
        let acct_ctx_by_id: HashMap<String, TransactionAccountContext> = accounts
            .iter()
            .map(|a| {
                (
                    a.id.clone(),
                    TransactionAccountContext {
                        account_type: Some(a.account_type),
                        institution_name: Some(a.institution_name.clone()),
                        account_name: Some(a.name.clone()),
                    },
                )
            })
            .collect();

        let rules = PreparedRules::new(load_all_rules(conn)?)?;
        let categories = load_all_categories(conn)?;
        let cat_by_id: HashMap<String, Category> = categories
            .iter()
            .cloned()
            .map(|c| (c.id.clone(), c))
            .collect();

        let mut all_txs = load_all_non_hidden_transactions(conn, &visible_acct_ids)?;
        // Import review already decided whether each historical row was a
        // transfer or should be left uncategorized. A future bank sync must
        // not send those rows to a classifier or pair an unrelated refund.
        let imported = conn
            .prepare_cached("SELECT DISTINCT transaction_id FROM monarch_transaction_links")?
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<HashSet<_>, _>>()?;
        let from_import = |tx: &Transaction| {
            imported.contains(tx.parent_transaction_id.as_ref().unwrap_or(&tx.id))
        };
        let now = Utc::now().to_rfc3339();
        let tx_guard = conn.unchecked_transaction()?;

        // Stage 1: Cross-account internal transfer pairing (±5 days).
        if opts.detect_transfers && all_txs.len() >= 2 {
            let pairs =
                detect_transfer_pairs(all_txs.iter().filter(|t| !from_import(t)), &accounts, 5);
            let tx_by_id: HashMap<String, usize> = all_txs
                .iter()
                .enumerate()
                .map(|(i, t)| (t.id.clone(), i))
                .collect();

            let cc_cat_id = categories
                .iter()
                .find(|c| c.id == "cat-cc-payment")
                .or_else(|| categories.iter().find(|c| c.is_transfer))
                .map(|c| c.id.clone());
            let xfer_cat_id = categories
                .iter()
                .find(|c| c.id == "cat-transfer")
                .or_else(|| categories.iter().find(|c| c.is_transfer))
                .map(|c| c.id.clone());

            for pair in pairs {
                let (Some(&out_idx), Some(&in_idx)) = (
                    tx_by_id.get(&pair.outflow_tx_id),
                    tx_by_id.get(&pair.inflow_tx_id),
                ) else {
                    continue;
                };
                if out_idx == in_idx {
                    continue;
                }

                let out_acct_type = acct_by_id
                    .get(&all_txs[out_idx].account_id)
                    .map(|a| a.account_type);
                let in_acct_type = acct_by_id
                    .get(&all_txs[in_idx].account_id)
                    .map(|a| a.account_type);
                let is_cc_pair = out_acct_type == Some(AccountType::Credit)
                    || in_acct_type == Some(AccountType::Credit)
                    || has_cc_payment_hint(&all_txs[out_idx])
                    || has_cc_payment_hint(&all_txs[in_idx]);
                let pair_cat_id = if is_cc_pair {
                    cc_cat_id.as_deref().or(xfer_cat_id.as_deref())
                } else {
                    xfer_cat_id.as_deref()
                };

                for (tx_idx, peer_id) in [
                    (out_idx, pair.inflow_tx_id.as_str()),
                    (in_idx, pair.outflow_tx_id.as_str()),
                ] {
                    let tx = &mut all_txs[tx_idx];
                    tx.is_transfer = true;
                    tx.transfer_pair_id = Some(peer_id.to_string());
                    if !tx.user_locked_category && tx.category_id.is_none() {
                        if let Some(cid) = pair_cat_id {
                            tx.category_id = Some(cid.to_string());
                            tx.ai_suggested_category_id = None;
                            tx.ai_confidence = Some(pair.confidence);
                            tx.ai_provider_id = Some("deterministic:transfer-pair".to_string());
                        }
                    }

                    tx_guard
                        .prepare_cached(
                            "UPDATE transactions
                             SET is_transfer = 1,
                                 transfer_pair_id = ?1,
                                 category_id = CASE
                                     WHEN user_locked_category = 0 AND category_id IS NULL THEN COALESCE(?2, category_id)
                                     ELSE category_id
                                 END,
                                 ai_suggested_category_id = CASE
                                     WHEN user_locked_category = 0 AND category_id IS NULL AND ?2 IS NOT NULL THEN NULL
                                     ELSE ai_suggested_category_id
                                 END,
                                 ai_confidence = CASE
                                     WHEN user_locked_category = 0 AND category_id IS NULL AND ?2 IS NOT NULL THEN ?3
                                     ELSE ai_confidence
                                 END,
                                 ai_provider_id = CASE
                                     WHEN user_locked_category = 0 AND category_id IS NULL AND ?2 IS NOT NULL THEN 'deterministic:transfer-pair'
                                     ELSE ai_provider_id
                                 END,
                                 updated_at = ?4
                             WHERE id = ?5",
                        )?
                        .execute(rusqlite::params![
                            peer_id,
                            pair_cat_id,
                            pair.confidence,
                            now,
                            tx.id
                        ])?;
                }
                summary.transfer_pairs_linked += 1;
            }
        }

        let history_map = merchant_history(&all_txs);

        // Collect all uncategorized target transactions in scope (no 100-row cap!).
        let targets: Vec<Transaction> = all_txs
            .into_iter()
            .filter(|tx| {
                target_acct_ids.contains(&tx.account_id)
                    && (opts.user_id.is_some() || !from_import(tx))
                    && !tx.user_locked_category
                    && tx.category_id.is_none()
                    && (opts.recategorize_suggested || tx.ai_suggested_category_id.is_none())
            })
            .collect();

        summary.total_examined = targets.len();

        let mut ai_groups_order: Vec<String> = Vec::new();
        let mut ai_groups_map: HashMap<String, PendingAiGroup> = HashMap::new();

        for tx in targets {
            // Stage 2: User-defined deterministic rules (skip cloning tx when no rules match).
            if let Some(app) = rules.apply_if_matched(&tx)? {
                let mark_xfer = app
                    .transaction
                    .category_id
                    .as_deref()
                    .and_then(|cid| cat_by_id.get(cid))
                    .is_some_and(|c| c.is_transfer);
                tx_guard
                    .prepare_cached(
                        "UPDATE transactions
                         SET category_id = ?1,
                             merchant_name = ?2,
                             is_hidden = ?3,
                             is_reviewed = ?4,
                             is_transfer = CASE WHEN ?5 = 1 THEN 1 ELSE is_transfer END,
                             ai_suggested_category_id = CASE WHEN ?1 IS NOT NULL THEN NULL ELSE ai_suggested_category_id END,
                             updated_at = ?6
                         WHERE id = ?7",
                    )?
                    .execute(rusqlite::params![
                        app.transaction.category_id,
                        app.transaction.merchant_name,
                        i32::from(app.transaction.is_hidden),
                        i32::from(app.transaction.is_reviewed),
                        i32::from(mark_xfer),
                        now,
                        tx.id,
                    ])?;
                summary.rule_matched += 1;
                continue;
            }

            // Stage 3: Unanimous user-locked / reviewed merchant history.
            let norm = normalize_merchant(&tx.merchant_name);
            if !norm.is_empty() && !is_generic_merchant_key(&norm) {
                if let Some(cid) = history_map.get(&(norm, tx.amount_cents < 0)) {
                    let mark_xfer = cat_by_id.get(cid).is_some_and(|c| c.is_transfer);
                    tx_guard
                        .prepare_cached(
                            "UPDATE transactions
                             SET category_id = ?1,
                                 is_transfer = CASE WHEN ?2 = 1 THEN 1 ELSE is_transfer END,
                                 ai_suggested_category_id = NULL,
                                 ai_confidence = 0.96,
                                 ai_provider_id = 'merchant-history',
                                 updated_at = ?3
                             WHERE id = ?4 AND user_locked_category = 0",
                        )?
                        .execute(rusqlite::params![cid, i32::from(mark_xfer), now, tx.id])?;
                    summary.history_matched += 1;
                    continue;
                }
            }

            // Stage 4: High-precision deterministic structural classifier.
            let acct_ctx = acct_ctx_by_id.get(&tx.account_id);
            if let Some(det) = classify_deterministic(&tx, acct_ctx, &categories) {
                tx_guard
                    .prepare_cached(
                        "UPDATE transactions
                         SET category_id = ?1,
                             is_transfer = CASE WHEN ?2 = 1 THEN 1 ELSE is_transfer END,
                             ai_suggested_category_id = NULL,
                             ai_confidence = ?3,
                             ai_provider_id = ?4,
                             ai_scores_json = NULL,
                             updated_at = ?5
                         WHERE id = ?6 AND user_locked_category = 0",
                    )?
                    .execute(rusqlite::params![
                        det.category_id,
                        i32::from(det.mark_transfer),
                        det.confidence,
                        det.provider_id,
                        now,
                        tx.id,
                    ])?;
                summary.deterministic_categorized += 1;
                continue;
            }

            // Stage 5: Queue for merchant-deduplicated AI classification.
            let key = ai_dedup_key(&tx, acct_ctx);
            if let Some(group) = ai_groups_map.get_mut(&key) {
                group.tx_ids.push(tx.id);
                summary.ai_deduplicated += 1;
            } else {
                ai_groups_order.push(key.clone());
                ai_groups_map.insert(
                    key,
                    PendingAiGroup {
                        tx_ids: vec![tx.id.clone()],
                        representative: tx,
                        account_ctx: acct_ctx.cloned(),
                    },
                );
            }
        }

        tx_guard.commit()?;

        let mut all_groups: Vec<PendingAiGroup> = ai_groups_order
            .into_iter()
            .filter_map(|k| ai_groups_map.remove(&k))
            .collect();

        let deferred = if let Some(max_inline) = opts.max_inline_ai_groups {
            if all_groups.len() > max_inline {
                all_groups.split_off(max_inline)
            } else {
                Vec::new()
            }
        } else {
            Vec::new()
        };

        let threshold = state
            .config
            .read()
            .map(|c| c.ai.decision.auto_apply_threshold)
            .unwrap_or(0.85);

        (start_gen, categories, threshold, all_groups, deferred)
    };

    if !deferred_ai_groups.is_empty() {
        let deferred_tx_count: usize = deferred_ai_groups.iter().map(|g| g.tx_ids.len()).sum();
        summary.queued_background = deferred_tx_count;

        let bg_state = state.clone();
        let bg_categories = Arc::new(categories.clone());
        let bg_groups: Vec<(Transaction, Option<TransactionAccountContext>, Vec<String>)> =
            deferred_ai_groups
                .into_iter()
                .map(|g| (g.representative, g.account_ctx, g.tx_ids))
                .collect();
        tokio::spawn(async move {
            let mut bg_summary = CategorizeSummary::default();
            run_ai_groups(
                &bg_state,
                start_gen,
                bg_categories,
                threshold,
                bg_groups,
                &mut bg_summary,
            )
            .await;
            if !bg_summary.cancelled && bg_state.vault_generation() == start_gen {
                bg_state.emit_event(
                    "categorization_completed",
                    serde_json::json!(bg_summary),
                );
            }
        });
    }

    if !pending_ai_groups.is_empty() {
        let inline_groups: Vec<(Transaction, Option<TransactionAccountContext>, Vec<String>)> =
            pending_ai_groups
                .into_iter()
                .map(|g| (g.representative, g.account_ctx, g.tx_ids))
                .collect();
        run_ai_groups(
            state,
            start_gen,
            Arc::new(categories),
            threshold,
            inline_groups,
            &mut summary,
        )
        .await;
    }

    if state.vault_generation() != start_gen {
        summary.cancelled = true;
    }

    Ok(summary)
}

async fn run_ai_groups(
    state: &AppState,
    start_gen: u64,
    categories: Arc<Vec<Category>>,
    threshold: f64,
    groups: Vec<(Transaction, Option<TransactionAccountContext>, Vec<String>)>,
    summary: &mut CategorizeSummary,
) {
    if state.vault_generation() != start_gen {
        summary.cancelled = true;
        return;
    }
    let decision_provider = match state.decision_provider.read() {
        Ok(guard) => guard.clone(),
        Err(_) => return,
    };
    if decision_provider.provider_id() == "off" {
        return;
    }

    let cat_transfer_map: HashMap<String, bool> = categories
        .iter()
        .map(|c| (c.id.clone(), c.is_transfer))
        .collect();

    let results = stream::iter(groups)
        .map(|(rep_tx, acct_ctx, tx_ids)| {
            let state_ref = state.clone();
            let provider = Arc::clone(&decision_provider);
            let cats = Arc::clone(&categories);
            async move {
                // Abort queued work before dispatching outbound AI calls if the vault was reset,
                // and cancel any in-flight AI future immediately if a reset occurs mid-call.
                if state_ref.vault_generation() != start_gen {
                    return None;
                }
                let mut gen_rx = state_ref.subscribe_vault_generation();
                if *gen_rx.borrow() != start_gen {
                    return None;
                }
                let res = tokio::select! {
                    biased;
                    _ = gen_rx.wait_for(|&g| g != start_gen) => return None,
                    res = categorize_transaction_with_context(
                        provider.as_ref(),
                        &rep_tx,
                        acct_ctx.as_ref(),
                        &cats,
                        false,
                        threshold,
                    ) => res,
                };
                Some((rep_tx.merchant_name, tx_ids, res))
            }
        })
        .buffer_unordered(AI_CONCURRENCY)
        .collect::<Vec<_>>()
        .await;

    let Ok(db) = state.lock_db() else {
        return;
    };
    // Discard in-flight categorization outputs if the vault was reset while AI calls were running.
    if state.vault_generation() != start_gen {
        summary.cancelled = true;
        return;
    }
    let conn = db.conn();
    let now_u = Utc::now().to_rfc3339();
    let tx_guard = match conn.unchecked_transaction() {
        Ok(t) => t,
        Err(err) => {
            tracing::warn!(error = %err, "failed to open transaction for AI categorization write-back");
            return;
        }
    };

    for (merchant_label, tx_ids, res) in results.into_iter().flatten() {
        match res {
            Ok(CategorizationOutcome::AutoApplied {
                category_id,
                confidence,
                provider_id,
                response,
            }) => {
                let scores_json = serialize_top_ai_scores(&response.scores);
                let scope_str = response.privacy_scope.as_str();
                let latency_ms = i64::try_from(response.latency_ms).unwrap_or(0);
                let mark_xfer = cat_transfer_map.get(&category_id).copied().unwrap_or(false);
                if let Ok(mut stmt) = tx_guard.prepare_cached(
                    "UPDATE transactions
                     SET category_id = ?1,
                         is_transfer = CASE WHEN ?2 = 1 THEN 1 ELSE is_transfer END,
                         ai_suggested_category_id = NULL,
                         ai_confidence = ?3,
                         ai_provider_id = ?4,
                         ai_scores_json = ?5,
                         ai_privacy_scope = ?6,
                         ai_latency_ms = ?7,
                         updated_at = ?8
                     WHERE id = ?9 AND user_locked_category = 0",
                ) {
                    for tx_id in &tx_ids {
                        if let Err(err) = stmt.execute(rusqlite::params![
                            category_id,
                            i32::from(mark_xfer),
                            confidence,
                            provider_id,
                            scores_json,
                            scope_str,
                            latency_ms,
                            now_u,
                            tx_id,
                        ]) {
                            tracing::warn!(tx_id = %tx_id, error = %err, "failed to persist auto-applied category");
                        }
                    }
                }
                summary.ai_auto_applied += tx_ids.len();
            }
            Ok(CategorizationOutcome::NeedsTriage {
                suggested_category_id,
                confidence,
                provider_id,
                response,
            }) => {
                let scores_json = serialize_top_ai_scores(&response.scores);
                let scope_str = response.privacy_scope.as_str();
                let latency_ms = i64::try_from(response.latency_ms).unwrap_or(0);
                if let Ok(mut stmt) = tx_guard.prepare_cached(
                    "UPDATE transactions
                     SET ai_suggested_category_id = ?1,
                         ai_confidence = ?2,
                         ai_provider_id = ?3,
                         ai_scores_json = ?4,
                         ai_privacy_scope = ?5,
                         ai_latency_ms = ?6,
                         updated_at = ?7
                     WHERE id = ?8 AND user_locked_category = 0",
                ) {
                    for tx_id in &tx_ids {
                        if let Err(err) = stmt.execute(rusqlite::params![
                            suggested_category_id,
                            confidence,
                            provider_id,
                            scores_json,
                            scope_str,
                            latency_ms,
                            now_u,
                            tx_id,
                        ]) {
                            tracing::warn!(tx_id = %tx_id, error = %err, "failed to persist AI suggestion");
                        }
                    }
                }
                summary.ai_suggested += tx_ids.len();
            }
            Ok(CategorizationOutcome::SkippedUserLocked | CategorizationOutcome::SkippedRuleMatched) => {}
            Err(ClassifyError::ProviderDisabled) => {}
            Err(err) => {
                tracing::warn!(
                    merchant = %merchant_label,
                    affected_txs = tx_ids.len(),
                    error = %err,
                    "AI categorization failed for merchant group"
                );
                summary.failed += tx_ids.len();
            }
        }
    }
    if let Err(err) = tx_guard.commit() {
        tracing::warn!(error = %err, "failed to commit AI categorization write-back");
    }
}
