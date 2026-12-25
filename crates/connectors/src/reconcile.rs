//! Multi-stage transaction deduplication & reconciliation engine.
//!
//! Guarantees zero duplicate transactions across repeated syncs, pending-to-posted
//! settlement transitions (including restaurant tip adjustments), connector switches
//! (e.g. Plaid -> SimpleFIN), and historical CSV/OFX/Monarch re-imports, while strictly
//! preserving user edits (`category_id`, `notes`, `tag_ids`, splits, `is_reviewed`,
//! and `user_locked_category`).
//!
//! # Reconciliation Stages
//! 1. **Exact `(account_id, external_id)` match**: Updates pending -> posted in place while
//!    preserving user edits.
//! 2. **Pending-to-posted fuzzy match**: Matches an incoming posted transaction against an
//!    existing pending transaction on the same account within ±5 days, exact or tip-tolerant
//!    amount, and normalized merchant similarity -> promotes to posted in place while
//!    preserving user category, notes, tags, splits, and `user_locked_category`.
//! 3. **Cross-connector / CSV-overlap fingerprint match**: Matches on deterministic
//!    `(account_id, posted_date, amount_cents, normalized_merchant)` fingerprint (or
//!    same date + exact amount + high merchant similarity) so switching connectors or
//!    re-importing CSVs creates zero duplicates.

use crate::{ConnectorError, ConnectorTransaction};
use chrono::{NaiveDate, Utc};
use hearth_core::types::Transaction;
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

/// Tunable thresholds for pending-to-posted and cross-connector reconciliation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReconcileConfig {
    /// Maximum calendar-day difference between a pending charge and its posted settlement.
    pub pending_date_window_days: i64,
    /// Maximum relative tip increase (e.g. `0.25` = 25%) when promoting a pending outflow to posted.
    pub tip_tolerance_pct: f64,
    /// Maximum absolute tip increase in cents (e.g. `5000` = $50.00).
    pub tip_tolerance_max_cents: i64,
    /// Minimum normalized merchant similarity in `[0.0, 1.0]` for fuzzy pending promotion.
    pub min_merchant_similarity: f64,
    /// Minimum normalized merchant similarity for cross-connector same-date/same-amount fallback.
    pub min_cross_connector_similarity: f64,
}

impl Default for ReconcileConfig {
    fn default() -> Self {
        Self {
            pending_date_window_days: 5,
            tip_tolerance_pct: 0.25,
            tip_tolerance_max_cents: 5_000,
            min_merchant_similarity: 0.55,
            min_cross_connector_similarity: 0.70,
        }
    }
}

/// Which deduplication stage matched an incoming transaction.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MatchStage {
    ExactExternalId,
    PendingToPostedFuzzy,
    FingerprintOverlap,
    CrossConnectorFuzzy,
}

/// Decision produced by the reconciliation planner for one incoming transaction.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum ReconcileAction {
    /// Brand-new transaction to insert.
    Insert { fingerprint: String },
    /// Existing row matched by `(account_id, external_id)` -> update settlement fields in place.
    UpdateInPlace {
        existing_id: String,
        fingerprint: String,
    },
    /// Existing pending row promoted to posted via fuzzy match -> preserve all user edits.
    PromotePending {
        existing_id: String,
        fingerprint: String,
    },
    /// Duplicate already present via fingerprint or cross-connector overlap -> skip.
    SkipDuplicate {
        existing_id: String,
        stage: MatchStage,
        #[serde(default)]
        rebind_external_id: bool,
    },
}

/// Paired incoming transaction and its planned reconciliation action.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReconcileDecision {
    pub incoming: ConnectorTransaction,
    pub action: ReconcileAction,
}

/// Summary counters for a reconciliation run.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReconcileSummary {
    pub inserted: usize,
    pub updated_in_place: usize,
    pub promoted_pending: usize,
    pub skipped_duplicates: usize,
    pub removed: usize,
    /// Exact `(decision_index, transaction_id)` pairs created by `Insert` actions (M54).
    #[serde(skip)]
    pub inserted_ids: Vec<(usize, String)>,
}

/// Full plan returned by [`plan_reconciliation`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReconcilePlan {
    pub decisions: Vec<ReconcileDecision>,
    pub summary: ReconcileSummary,
}

/// Normalizes a raw bank description or merchant name for fingerprinting and similarity matching.
///
/// Strips common payment-processor prefixes (`SQ *`, `TST*`, `PAYPAL *`, `POS DEBIT`, etc.),
/// punctuation, and trailing store/reference numbers, collapsing whitespace to single spaces.
pub fn normalize_merchant(raw: &str) -> String {
    let mut upper = raw.trim().to_ascii_uppercase();

    let prefixes = [
        "SQ *",
        "SQ*",
        "TST* ",
        "TST*",
        "PAYPAL *",
        "PAYPAL*",
        "SP ",
        "SP*",
        "POS DEBIT ",
        "POS PURCHASE ",
        "DEBIT CARD PURCHASE ",
        "CHECKCARD ",
        "PURCHASE AUTHORIZED ON ",
        "ACH DEBIT ",
        "ACH CREDIT ",
        "RECURRING PAYMENT ",
        "ORIG CO NAME:",
        "PENDING - ",
        "PENDING ",
    ];

    loop {
        let mut stripped = false;
        for prefix in prefixes {
            if let Some(rest) = upper.strip_prefix(prefix) {
                upper = rest.trim_start().to_string();
                stripped = true;
            }
        }
        if !stripped {
            break;
        }
    }

    // Replace non-alphanumeric characters with spaces.
    let alnum: String = upper
        .chars()
        .map(|c| if c.is_alphanumeric() { c } else { ' ' })
        .collect();

    let tokens: Vec<&str> = alnum
        .split_whitespace()
        .filter(|tok| {
            // Drop pure long numeric reference IDs (e.g. store #04821, card auth 993812)
            // and common noise tokens like "USA", "CA", "NY", "INC", "LLC", "COM".
            if tok.len() >= 3 && tok.chars().all(|c| c.is_ascii_digit()) {
                return false;
            }
            !matches!(
                *tok,
                "INC" | "LLC" | "CORP" | "CO" | "LTD" | "USA" | "US" | "COM" | "WWW"
            )
        })
        .collect();

    if tokens.is_empty() {
        // Fallback so we never produce an empty string for numeric-only memos.
        alnum
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase()
    } else {
        tokens.join(" ").to_lowercase()
    }
}

/// Computes a deterministic 24-hex-char SHA-256 transaction fingerprint across
/// `(account_id, posted_date, amount_cents, normalized_merchant)`.
pub fn compute_fingerprint(
    account_id: &str,
    posted_date: &str,
    amount_cents: i64,
    merchant_or_raw: &str,
) -> String {
    let norm = normalize_merchant(merchant_or_raw);
    let mut hasher = Sha256::new();
    hasher.update(format!("{account_id}|{posted_date}|{amount_cents}|{norm}"));
    hex::encode(&hasher.finalize()[..12])
}

/// Computes a similarity score in `[0.0, 1.0]` between two merchant strings.
pub fn merchant_similarity(a: &str, b: &str) -> f64 {
    let na = normalize_merchant(a);
    let nb = normalize_merchant(b);

    if na.is_empty() || nb.is_empty() {
        return 0.0;
    }
    if na == nb {
        return 1.0;
    }

    // Prefix or substring containment (e.g. "blue bottle" vs "blue bottle coffee sf")
    let contains_score = if na.contains(&nb) || nb.contains(&na) {
        let shorter = na.len().min(nb.len()) as f64;
        let longer = na.len().max(nb.len()) as f64;
        0.75 + 0.25 * (shorter / longer)
    } else {
        0.0
    };

    // Token Jaccard similarity
    let set_a: HashSet<&str> = na.split_whitespace().collect();
    let set_b: HashSet<&str> = nb.split_whitespace().collect();
    let intersection = set_a.intersection(&set_b).count() as f64;
    let union = set_a.union(&set_b).count() as f64;
    let jaccard = if union > 0.0 {
        intersection / union
    } else {
        0.0
    };

    // Normalized Levenshtein similarity
    let max_len = na.chars().count().max(nb.chars().count()) as f64;
    let lev = 1.0 - (levenshtein(&na, &nb) as f64 / max_len.max(1.0));

    contains_score.max(jaccard).max(lev)
}

fn levenshtein(a: &str, b: &str) -> usize {
    let a_chars: Vec<char> = a.chars().collect();
    let b_chars: Vec<char> = b.chars().collect();
    let m = a_chars.len();
    let n = b_chars.len();
    if m == 0 {
        return n;
    }
    if n == 0 {
        return m;
    }

    let mut prev: Vec<usize> = (0..=n).collect();
    let mut curr = vec![0usize; n + 1];

    for i in 1..=m {
        curr[0] = i;
        for j in 1..=n {
            let cost = usize::from(a_chars[i - 1] != b_chars[j - 1]);
            curr[j] = (prev[j] + 1).min(curr[j - 1] + 1).min(prev[j - 1] + cost);
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    prev[n]
}

fn days_between(date_a: &str, date_b: &str) -> Option<i64> {
    let a = NaiveDate::parse_from_str(date_a, "%Y-%m-%d").ok()?;
    let b = NaiveDate::parse_from_str(date_b, "%Y-%m-%d").ok()?;
    Some((a - b).num_days().abs())
}

pub fn amount_matches_pending(
    pending_cents: i64,
    posted_cents: i64,
    config: &ReconcileConfig,
) -> bool {
    if pending_cents == posted_cents {
        return true;
    }
    // Tip tolerance applies when both are outflows (negative) and posted magnitude >= pending magnitude.
    if pending_cents < 0 && posted_cents < 0 {
        let pending_abs = pending_cents.saturating_abs();
        let posted_abs = posted_cents.saturating_abs();
        if posted_abs >= pending_abs {
            let diff = posted_abs - pending_abs;
            let pct = if pending_abs > 0 {
                diff as f64 / pending_abs as f64
            } else {
                0.0
            };
            return diff <= config.tip_tolerance_max_cents && pct <= config.tip_tolerance_pct;
        }
    }
    false
}

struct ReconcileContext<'a> {
    imported: &'a HashSet<String>,
    removed_external_ids: &'a HashSet<&'a str>,
    promoted_pending: &'a HashMap<String, bool>,
    monarch_snapshots: &'a HashMap<String, (String, i64)>,
}

/// Plans multi-stage reconciliation for a batch of incoming transactions against existing
/// transactions on `account_id` without mutating any database state.
pub fn plan_reconciliation(
    account_id: &str,
    existing: &[Transaction],
    incoming: &[ConnectorTransaction],
    config: &ReconcileConfig,
) -> ReconcilePlan {
    let empty_imported = HashSet::new();
    let empty_removed = HashSet::new();
    let empty_promoted = HashMap::new();
    let empty_snapshots = HashMap::new();
    let ctx = ReconcileContext {
        imported: &empty_imported,
        removed_external_ids: &empty_removed,
        promoted_pending: &empty_promoted,
        monarch_snapshots: &empty_snapshots,
    };
    plan_with_imports(account_id, existing, incoming, config, &ctx)
}

fn plan_with_imports(
    account_id: &str,
    existing: &[Transaction],
    incoming: &[ConnectorTransaction],
    config: &ReconcileConfig,
    ctx: &ReconcileContext<'_>,
) -> ReconcilePlan {
    let imported = ctx.imported;
    let removed_external_ids = ctx.removed_external_ids;
    let promoted_pending = ctx.promoted_pending;
    let monarch_snapshots = ctx.monarch_snapshots;
    // Index once. A bank refresh after importing years of history must not
    // fingerprint the whole ledger again for every new charge.
    let mut by_date_amount: HashMap<_, Vec<&Transaction>> = HashMap::new();
    let mut by_external = HashMap::new();
    // Providers may repeat IDs across pages or send both added and modified
    // entries. Only the last version of a provider ID can own a ledger row.
    let reserved: HashMap<_, _> = incoming
        .iter()
        .enumerate()
        .filter_map(|(i, t)| {
            t.external_id
                .as_deref()
                .filter(|s| !s.is_empty())
                .map(|s| (s, i))
        })
        .collect();
    for t in existing.iter().filter(|t| t.account_id == account_id) {
        if let Some(id) = t.external_id.as_deref() {
            by_external.insert(id, t);
            if reserved.contains_key(id) {
                continue;
            }
        }
        by_date_amount
            .entry((t.posted_date.as_str(), t.amount_cents, t.currency.as_str()))
            .or_default()
            .push(t);
    }
    let mut decisions_by_row: Vec<Option<ReconcileDecision>> = vec![None; incoming.len()];
    let mut summary = ReconcileSummary::default();
    let mut matched_existing_ids: HashSet<String> = HashSet::new();
    let mut rebound_external_ids: HashSet<String> = HashSet::new();

    // Pass 1a: Deduplicate repeated incoming external IDs and resolve Stage 1 exact
    // `(account_id, external_id)` matches first.
    let mut pass1_resolved: Vec<bool> = vec![false; incoming.len()];
    for (row, inc) in incoming.iter().enumerate() {
        if inc
            .external_id
            .as_deref()
            .and_then(|id| reserved.get(id))
            .is_some_and(|last| *last != row)
        {
            summary.skipped_duplicates += 1;
            pass1_resolved[row] = true;
            continue;
        }
        let fp = compute_fingerprint(
            account_id,
            &inc.posted_date,
            inc.amount_cents,
            if inc.merchant_name.is_empty() {
                &inc.raw_name
            } else {
                &inc.merchant_name
            },
        );

        // Stage 1: Exact (account_id, external_id) match.
        if let Some(ext_id) = inc.external_id.as_deref().filter(|s| !s.is_empty()) {
            if let Some(ex) = by_external.get(ext_id) {
                matched_existing_ids.insert(ex.id.clone());
                // H138: Never allow a stale bank pending replay (`inc.is_pending == true`)
                // to demote an already statement-confirmed posted purchase back to pending
                // or strip its statement-promotion provenance.
                let stale_pending_replay =
                    !ex.is_pending && inc.is_pending && promoted_pending.contains_key(&ex.id);
                let changed = !stale_pending_replay
                    && (ex.is_pending != inc.is_pending
                        || ex.amount_cents != inc.amount_cents
                        || ex.posted_date != inc.posted_date
                        || ex.raw_name != inc.raw_name);
                if changed {
                    summary.updated_in_place += 1;
                    decisions_by_row[row] = Some(ReconcileDecision {
                        incoming: inc.clone(),
                        action: ReconcileAction::UpdateInPlace {
                            existing_id: ex.id.clone(),
                            fingerprint: fp,
                        },
                    });
                } else {
                    summary.skipped_duplicates += 1;
                    decisions_by_row[row] = Some(ReconcileDecision {
                        incoming: inc.clone(),
                        action: ReconcileAction::SkipDuplicate {
                            existing_id: ex.id.clone(),
                            stage: MatchStage::ExactExternalId,
                            rebind_external_id: false,
                        },
                    });
                }
                pass1_resolved[row] = true;
            }
        }
    }

    // Reusable exact maximum-cardinality, maximum-weight bipartite matching solver
    // (SPFA successive shortest augmenting paths min-cost max-flow).
    // Base edge cost `-10^15` guarantees maximum cardinality strictly dominates, while
    // higher non-negative `weight` breaks ties among equal-cardinality matchings.
    let solve_max_card_max_weight_matching =
        |ln: usize, rn: usize, edges: &[(usize, usize, i128)]| -> Vec<(usize, usize)> {
            if ln == 0 || rn == 0 || edges.is_empty() {
                return Vec::new();
            }
            #[derive(Clone)]
            struct FlowEdge {
                to: usize,
                rev: usize,
                cap: i32,
                cost: i128,
            }
            let src = 0usize;
            let sink = ln + rn + 1;
            let n_nodes = sink + 1;
            let mut adj: Vec<Vec<FlowEdge>> = vec![Vec::new(); n_nodes];
            let add_edge =
                |adj: &mut Vec<Vec<FlowEdge>>, u: usize, v: usize, cap: i32, cost: i128| {
                    let rev_u = adj[v].len();
                    let rev_v = adj[u].len();
                    adj[u].push(FlowEdge {
                        to: v,
                        rev: rev_u,
                        cap,
                        cost,
                    });
                    adj[v].push(FlowEdge {
                        to: u,
                        rev: rev_v,
                        cap: 0,
                        cost: -cost,
                    });
                };

            for i in 0..ln {
                add_edge(&mut adj, src, 1 + i, 1, 0);
            }
            for j in 0..rn {
                add_edge(&mut adj, 1 + ln + j, sink, 1, 0);
            }
            for &(i, j, weight) in edges {
                let cost = -1_000_000_000_000_000i128 - weight;
                add_edge(&mut adj, 1 + i, 1 + ln + j, 1, cost);
            }

            loop {
                let mut dist = vec![i128::MAX; n_nodes];
                let mut in_q = vec![false; n_nodes];
                let mut prev_node = vec![usize::MAX; n_nodes];
                let mut prev_edge = vec![usize::MAX; n_nodes];
                let mut queue = std::collections::VecDeque::new();
                dist[src] = 0;
                in_q[src] = true;
                queue.push_back(src);

                while let Some(u) = queue.pop_front() {
                    in_q[u] = false;
                    for (ei, e) in adj[u].iter().enumerate() {
                        if e.cap > 0 && dist[u] != i128::MAX {
                            let nd = dist[u] + e.cost;
                            if nd < dist[e.to] {
                                dist[e.to] = nd;
                                prev_node[e.to] = u;
                                prev_edge[e.to] = ei;
                                if !in_q[e.to] {
                                    in_q[e.to] = true;
                                    queue.push_back(e.to);
                                }
                            }
                        }
                    }
                }

                if dist[sink] == i128::MAX {
                    break;
                }
                let mut cur = sink;
                while cur != src {
                    let p = prev_node[cur];
                    let ei = prev_edge[cur];
                    let rev = adj[p][ei].rev;
                    adj[p][ei].cap -= 1;
                    adj[cur][rev].cap += 1;
                    cur = p;
                }
            }

            let mut matched_pairs = Vec::new();
            for i in 0..ln {
                let u = 1 + i;
                if let Some(e) = adj[u]
                    .iter()
                    .find(|e| e.to > ln && e.to < sink && e.cap == 0)
                {
                    matched_pairs.push((i, e.to - (1 + ln)));
                }
            }
            matched_pairs
        };

    // Unified Pass 1b (H48 + H52 + H57 + H63 + H67 + H70 + H73 + H74 + H78 + H83 + H84 + H92 + H96):
    // Single global maximum-cardinality, maximum-weight bipartite matching across ALL unresolved
    // incoming rows (both posted and pending) and ALL unmatched eligible existing rows (all
    // existing pending rows plus all unbound existing posted rows), solved independently per
    // connected component in O(V + E) + per-component exact solver + exact forced-edge detection.
    {
        let mut left_rows: Vec<(usize, String, String, bool, bool)> = incoming
            .iter()
            .enumerate()
            .filter(|(row, _)| !pass1_resolved[*row])
            .map(|(row, inc)| {
                let merch_src = if inc.merchant_name.is_empty() {
                    &inc.raw_name
                } else {
                    &inc.merchant_name
                };
                let fp = compute_fingerprint(account_id, &inc.posted_date, inc.amount_cents, merch_src);
                let raw_fp =
                    compute_fingerprint(account_id, &inc.posted_date, inc.amount_cents, &inc.raw_name);
                let has_merchant = !normalize_merchant(merch_src).is_empty();
                let has_statement = !normalize_merchant(&inc.raw_name).is_empty();
                (row, fp, raw_fp, has_merchant, has_statement)
            })
            .collect();
        left_rows.sort_by(|a, b| {
            let ia = &incoming[a.0];
            let ib = &incoming[b.0];
            ia.is_pending
                .cmp(&ib.is_pending)
                .then_with(|| ia.external_id.cmp(&ib.external_id))
                .then_with(|| ia.posted_date.cmp(&ib.posted_date))
                .then_with(|| ia.amount_cents.cmp(&ib.amount_cents))
                .then_with(|| ia.raw_name.cmp(&ib.raw_name))
                .then_with(|| a.0.cmp(&b.0))
        });

        // H114: Include ALL unmatched existing rows for this account (both pending and posted,
        // bound and unbound) so ID-less statement imports (`inc.external_id == None`) evaluate
        // exact posted overlaps alongside pending rows in the same global matching graph (while
        // `both_bound` still protects distinct bound active provider IDs from collapsing).
        let mut right_rows: Vec<&Transaction> = existing
            .iter()
            .filter(|ex| ex.account_id == account_id && !matched_existing_ids.contains(&ex.id))
            .collect();
        right_rows.sort_by(|a, b| a.id.cmp(&b.id));

        if !left_rows.is_empty() && !right_rows.is_empty() {
            // Index right_rows for O(1) bucket lookups (keeps 10k-row imports linear).
            let mut right_same_state_idx: HashMap<(bool, &str, i64, &str), Vec<usize>> =
                HashMap::new();
            let mut right_pending_by_curr_date: HashMap<(&str, &str), Vec<usize>> = HashMap::new();
            let mut right_pending_by_curr: HashMap<&str, Vec<usize>> = HashMap::new();
            let mut right_is_removed: Vec<bool> = Vec::with_capacity(right_rows.len());
            let mut right_ext_in_removed: Vec<bool> = Vec::with_capacity(right_rows.len());

            for (j, &ex) in right_rows.iter().enumerate() {
                let ext_in_removed = ex
                    .external_id
                    .as_deref()
                    .is_some_and(|id| removed_external_ids.contains(id));
                // H132: Only rows with proven ID-less statement-promotion provenance in
                // `statement_promoted_pending` are eligible for posted-row settlement handoff
                // (never ordinary bank-posted transactions reported in `removed`).
                let is_same_batch_promoted_handoff =
                    !ex.is_pending && ext_in_removed && promoted_pending.contains_key(&ex.id);
                let is_prior_batch_retired_handoff = !ex.is_pending
                    && ex.external_id.is_none()
                    && promoted_pending.get(&ex.id) == Some(&true);
                let is_rem = (ex.is_pending && ext_in_removed)
                    || is_same_batch_promoted_handoff
                    || is_prior_batch_retired_handoff;
                right_is_removed.push(is_rem);
                right_ext_in_removed.push(
                    (ex.is_pending && ext_in_removed) || is_same_batch_promoted_handoff,
                );
                right_same_state_idx
                    .entry((
                        ex.is_pending,
                        ex.posted_date.as_str(),
                        ex.amount_cents,
                        ex.currency.as_str(),
                    ))
                    .or_default()
                    .push(j);
                if ex.is_pending || is_rem {
                    right_pending_by_curr_date
                        .entry((ex.currency.as_str(), ex.posted_date.as_str()))
                        .or_default()
                        .push(j);
                    // H134: Also index zeroed Monarch pending rows under their original
                    // snapshotted posted_date so a different-ID settlement within window finds them.
                    if ex.is_pending && ex.amount_cents == 0 {
                        if let Some((snap_date, snap_amt)) = monarch_snapshots.get(&ex.id) {
                            if *snap_amt != 0 && snap_date.as_str() != ex.posted_date.as_str() {
                                right_pending_by_curr_date
                                    .entry((ex.currency.as_str(), snap_date.as_str()))
                                    .or_default()
                                    .push(j);
                            }
                        }
                    }
                    right_pending_by_curr
                        .entry(ex.currency.as_str())
                        .or_default()
                        .push(j);
                }
            }

            #[derive(Clone, Copy)]
            enum UnifiedEdgeKind {
                PromotePending,
                SameStateSkip { fp_hit: bool },
            }

            let mut all_edges: Vec<(usize, usize, i128, UnifiedEdgeKind)> = Vec::new();
            let mut adj_l: Vec<Vec<usize>> = vec![Vec::new(); left_rows.len()];
            let mut adj_r: Vec<Vec<usize>> = vec![Vec::new(); right_rows.len()];
            let mut seen_pair: HashSet<(usize, usize)> = HashSet::new();

            let mut push_edge = |i: usize, j: usize, weight: i128, kind: UnifiedEdgeKind| {
                if seen_pair.insert((i, j)) {
                    let e_idx = all_edges.len();
                    all_edges.push((i, j, weight, kind));
                    adj_l[i].push(e_idx);
                    adj_r[j].push(e_idx);
                }
            };

            let window = config.pending_date_window_days.max(0);
            for (i, (row, fp, raw_fp, has_merchant, has_statement)) in left_rows.iter().enumerate() {
                let inc = &incoming[*row];

                // 1. Same-state edges (pending<->pending non-removed, posted<->unbound posted).
                let inc_has_ext = inc.external_id.as_deref().is_some_and(|s| !s.is_empty());
                if let Some(cands) = right_same_state_idx.get(&(
                    inc.is_pending,
                    inc.posted_date.as_str(),
                    inc.amount_cents,
                    inc.currency.as_str(),
                )) {
                    for &j in cands {
                        let ex = right_rows[j];
                        // H133: For retired/removed settlement handoff rows receiving an
                        // identified bank settlement, score ALL candidates (same-day and
                        // shifted-date) consistently in the PromotePending tier below so an
                        // exact same-day settlement always beats a weaker shifted-date purchase.
                        if right_ext_in_removed[j]
                            || (!inc.is_pending && inc_has_ext && right_is_removed[j])
                        {
                            continue;
                        }
                        // Never collapse two distinct active provider IDs (H85/H88).
                        let both_bound = ex
                            .external_id
                            .as_deref()
                            .is_some_and(|s| !s.is_empty())
                            && inc
                                .external_id
                                .as_deref()
                                .is_some_and(|s| !s.is_empty());
                        if both_bound {
                            continue;
                        }
                        let fp_hit = (*has_merchant
                            && (ex.fingerprint == *fp
                                || compute_fingerprint(
                                    account_id,
                                    &ex.posted_date,
                                    ex.amount_cents,
                                    &ex.merchant_name,
                                ) == *fp))
                            || (*has_statement
                                && (ex.fingerprint == *raw_fp
                                    || compute_fingerprint(
                                        account_id,
                                        &ex.posted_date,
                                        ex.amount_cents,
                                        &ex.raw_name,
                                    ) == *raw_fp));
                        let sim = merchant_similarity(&ex.merchant_name, &inc.merchant_name)
                            .max(merchant_similarity(&ex.raw_name, &inc.raw_name))
                            .max(merchant_similarity(&ex.merchant_name, &inc.raw_name))
                            .max(merchant_similarity(&ex.raw_name, &inc.merchant_name));
                        if fp_hit || sim >= config.min_cross_connector_similarity {
                            // Tier weights (at equal cardinality):
                            //   300B: active pending<->pending claim (preserve pending row)
                            //   250B: explicitly-removed pending promotion
                            //   200B: unbound posted<->posted historical match (beats non-removed pending)
                            //   100B: non-removed pending promotion
                            let base: i128 = if inc.is_pending {
                                300_000_000_000
                            } else {
                                200_000_000_000
                            };
                            let weight = base
                                + (if fp_hit { 10_000_000_000 } else { 0 })
                                + ((sim * 1_000_000.0).round() as i128) * 10;
                            push_edge(i, j, weight, UnifiedEdgeKind::SameStateSkip { fp_hit });
                        }
                    }
                }

                // 2. Cross-state pending-to-posted promotion edges (incoming posted -> existing pending).
                if !inc.is_pending {
                    let mut cand_indices: Vec<usize> = Vec::new();
                    if window <= 60 {
                        if let Ok(inc_date) =
                            chrono::NaiveDate::parse_from_str(&inc.posted_date, "%Y-%m-%d")
                        {
                            for offset in -window..=window {
                                if let Some(d) = inc_date
                                    .checked_add_signed(chrono::Duration::days(offset))
                                {
                                    let ds = d.format("%Y-%m-%d").to_string();
                                    if let Some(js) = right_pending_by_curr_date
                                        .get(&(inc.currency.as_str(), ds.as_str()))
                                    {
                                        cand_indices.extend_from_slice(js);
                                    }
                                }
                            }
                        } else if let Some(js) = right_pending_by_curr.get(inc.currency.as_str()) {
                            cand_indices.extend_from_slice(js);
                        }
                    } else if let Some(js) = right_pending_by_curr.get(inc.currency.as_str()) {
                        cand_indices.extend_from_slice(js);
                    }

                    for j in cand_indices {
                        let ex = right_rows[j];
                        // H125/H132: Only a provider-identified bank settlement may claim an
                        // already-posted retired pending promotion via cross-day promotion; an
                        // ID-less statement import matches same-day via SameStateSkip instead.
                        if !ex.is_pending && !inc_has_ext {
                            continue;
                        }
                        // H134: When a Monarch pending transaction was temporarily modified to $0,
                        // evaluate an identified bank settlement against its snapshotted historical
                        // amount and date from `monarch_pending_history` so settling under a new ID
                        // rebinds cleanly instead of inserting a duplicate alongside restoration.
                        let zero_monarch_snap = if ex.is_pending && ex.amount_cents == 0 && inc_has_ext {
                            monarch_snapshots
                                .get(&ex.id)
                                .filter(|(_, snap_amt)| *snap_amt != 0)
                        } else {
                            None
                        };
                        let eff_date: &str = zero_monarch_snap
                            .map(|(d, _)| d.as_str())
                            .unwrap_or(ex.posted_date.as_str());
                        let eff_amount: i64 = zero_monarch_snap
                            .map(|(_, a)| *a)
                            .unwrap_or(ex.amount_cents);
                        let day_diff = match (
                            days_between(&ex.posted_date, &inc.posted_date),
                            days_between(eff_date, &inc.posted_date),
                        ) {
                            (Some(a), Some(b)) => a.min(b),
                            (Some(a), None) => a,
                            (None, Some(b)) => b,
                            (None, None) => continue,
                        };
                        if day_diff > config.pending_date_window_days {
                            continue;
                        }
                        if !amount_matches_pending(eff_amount, inc.amount_cents, config) {
                            continue;
                        }
                        let sim = merchant_similarity(&ex.merchant_name, &inc.merchant_name)
                            .max(merchant_similarity(&ex.raw_name, &inc.raw_name))
                            .max(merchant_similarity(&ex.merchant_name, &inc.raw_name))
                            .max(merchant_similarity(&ex.raw_name, &inc.merchant_name));
                        if sim < config.min_merchant_similarity {
                            continue;
                        }
                        let is_removed = right_is_removed[j];
                        let exact_amount_match = eff_amount == inc.amount_cents;
                        let auth_date_matches = inc.authorized_date.as_deref().is_some_and(|a| {
                            a == ex.posted_date.as_str()
                                || a == eff_date
                                || ex.authorized_date.as_deref().is_some_and(|ea| a == ea)
                        });
                        let posted_on_or_after = inc.posted_date.as_str() >= ex.posted_date.as_str()
                            || inc.posted_date.as_str() >= eff_date;
                        let base: i128 = if is_removed {
                            250_000_000_000
                        } else {
                            100_000_000_000
                        };
                        let weight = base
                            + (if exact_amount_match { 1_000_000_000 } else { 0 })
                            + (if auth_date_matches { 100_000_000 } else { 0 })
                            + (if posted_on_or_after { 10_000_000 } else { 0 })
                            + ((sim * 1_000_000.0).round() as i128) * 10
                            + (config.pending_date_window_days - day_diff).max(0) as i128;
                        push_edge(i, j, weight, UnifiedEdgeKind::PromotePending);
                    }
                }
            }

            // Decompose into connected components so optimal matching + forced-edge analysis
            // runs in O(V + E) across large imports without sacrificing global optimality.
            let mut visited_l = vec![false; left_rows.len()];
            let mut visited_r = vec![false; right_rows.len()];
            let mut l_to_local = vec![usize::MAX; left_rows.len()];
            let mut r_to_local = vec![usize::MAX; right_rows.len()];

            for start_l in 0..left_rows.len() {
                if visited_l[start_l] || adj_l[start_l].is_empty() {
                    continue;
                }
                let mut comp_l: Vec<usize> = Vec::new();
                let mut comp_r: Vec<usize> = Vec::new();
                let mut comp_edge_indices: Vec<usize> = Vec::new();
                let mut queue: std::collections::VecDeque<(bool, usize)> =
                    std::collections::VecDeque::new();
                visited_l[start_l] = true;
                queue.push_back((true, start_l));

                while let Some((is_left, node)) = queue.pop_front() {
                    if is_left {
                        comp_l.push(node);
                        for &e_idx in &adj_l[node] {
                            comp_edge_indices.push(e_idx);
                            let (_, r_node, _, _) = all_edges[e_idx];
                            if !visited_r[r_node] {
                                visited_r[r_node] = true;
                                queue.push_back((false, r_node));
                            }
                        }
                    } else {
                        comp_r.push(node);
                        for &e_idx in &adj_r[node] {
                            let (l_node, _, _, _) = all_edges[e_idx];
                            if !visited_l[l_node] {
                                visited_l[l_node] = true;
                                queue.push_back((true, l_node));
                            }
                        }
                    }
                }

                comp_l.sort_unstable();
                comp_r.sort_unstable();
                for (li, &g_l) in comp_l.iter().enumerate() {
                    l_to_local[g_l] = li;
                }
                for (ri, &g_r) in comp_r.iter().enumerate() {
                    r_to_local[g_r] = ri;
                }

                let mut comp_edges: Vec<(usize, usize, i128)> =
                    Vec::with_capacity(comp_edge_indices.len());
                let mut comp_kind: HashMap<(usize, usize), UnifiedEdgeKind> =
                    HashMap::with_capacity(comp_edge_indices.len());
                for e_idx in comp_edge_indices {
                    let (g_l, g_r, w, kind) = all_edges[e_idx];
                    let li = l_to_local[g_l];
                    let ri = r_to_local[g_r];
                    comp_edges.push((li, ri, w));
                    comp_kind.insert((li, ri), kind);
                }

                let matched_pairs =
                    solve_max_card_max_weight_matching(comp_l.len(), comp_r.len(), &comp_edges);

                for (li, ri) in matched_pairs {
                    let g_l = comp_l[li];
                    let g_r = comp_r[ri];
                    let (row, ref fp, _, _, _) = left_rows[g_l];
                    let inc = &incoming[row];
                    let ex = right_rows[g_r];
                    matched_existing_ids.insert(ex.id.clone());
                    pass1_resolved[row] = true;

                    match comp_kind
                        .get(&(li, ri))
                        .copied()
                        .unwrap_or(UnifiedEdgeKind::PromotePending)
                    {
                        UnifiedEdgeKind::PromotePending => {
                            summary.promoted_pending += 1;
                            decisions_by_row[row] = Some(ReconcileDecision {
                                incoming: inc.clone(),
                                action: ReconcileAction::PromotePending {
                                    existing_id: ex.id.clone(),
                                    fingerprint: fp.clone(),
                                },
                            });
                        }
                        UnifiedEdgeKind::SameStateSkip { fp_hit } => {
                            summary.skipped_duplicates += 1;
                            // H44/H79/H96: Bind the active provider's external_id onto every
                            // consumed unbound historical row so subsequent distinct identical
                            // purchases insert cleanly and later modifications update in place.
                            let rebind_external_id = ex.external_id.is_none()
                                && !imported.contains(&ex.id)
                                && inc
                                    .external_id
                                    .as_deref()
                                    .filter(|s| !s.is_empty())
                                    .is_some_and(|bank_id| {
                                        !by_external.contains_key(bank_id)
                                            && rebound_external_ids.insert(bank_id.to_string())
                                    });
                            decisions_by_row[row] = Some(ReconcileDecision {
                                incoming: inc.clone(),
                                action: ReconcileAction::SkipDuplicate {
                                    existing_id: ex.id.clone(),
                                    stage: if fp_hit {
                                        MatchStage::FingerprintOverlap
                                    } else {
                                        MatchStage::CrossConnectorFuzzy
                                    },
                                    rebind_external_id,
                                },
                            });
                        }
                    }
                }

                for &g_l in &comp_l {
                    l_to_local[g_l] = usize::MAX;
                }
                for &g_r in &comp_r {
                    r_to_local[g_r] = usize::MAX;
                }
            }
        }
    }

    // Pass 2b: Remaining cross-state Stage 3 overlaps (e.g. incoming bank pending matching
    // imported posted CSV row), auth-date overlap, and Stage 4 Insert.
    for (row, inc) in incoming.iter().enumerate() {
        if pass1_resolved[row] {
            continue;
        }
        let fp = compute_fingerprint(
            account_id,
            &inc.posted_date,
            inc.amount_cents,
            if inc.merchant_name.is_empty() {
                &inc.raw_name
            } else {
                &inc.merchant_name
            },
        );

        // Stage 3a: Remaining cross-state / CSV-overlap fingerprint match.
        let raw_fp = compute_fingerprint(
            account_id,
            &inc.posted_date,
            inc.amount_cents,
            &inc.raw_name,
        );
        let overlaps = by_date_amount
            .get(&(
                inc.posted_date.as_str(),
                inc.amount_cents,
                inc.currency.as_str(),
            ))
            .into_iter()
            .flatten()
            .copied()
            .filter(|t| {
                // H85/H88: Distinct active provider IDs on the same feed are distinct purchases
                // (never suppress via Stage 3a exact fingerprint OR Stage 3b fuzzy overlap).
                // Also exclude explicitly removed pending rows (H66): if Pass 1b did not
                // promote them to a posted settlement, the removal loop will delete them,
                // so a distinct incoming pending replacement must NOT skip itself as a duplicate.
                let both_bound = t.external_id.as_deref().is_some_and(|s| !s.is_empty())
                    && inc.external_id.as_deref().is_some_and(|s| !s.is_empty());
                !(matched_existing_ids.contains(&t.id)
                    || both_bound
                    || (t.is_pending
                        && t.external_id
                            .as_deref()
                            .is_some_and(|id| removed_external_ids.contains(id))))
            });
        let has_merchant = !normalize_merchant(if inc.merchant_name.is_empty() {
            &inc.raw_name
        } else {
            &inc.merchant_name
        })
        .is_empty();
        let has_statement = !normalize_merchant(&inc.raw_name).is_empty();
        let fp_matches: Vec<&Transaction> = overlaps
            .clone()
            .filter(|t| {
                (has_merchant
                    && (t.fingerprint == fp
                        || compute_fingerprint(
                            account_id,
                            &t.posted_date,
                            t.amount_cents,
                            &t.merchant_name,
                        ) == fp))
                    || (has_statement
                        && (t.fingerprint == raw_fp
                            || compute_fingerprint(
                                account_id,
                                &t.posted_date,
                                t.amount_cents,
                                &t.raw_name,
                            ) == raw_fp))
            })
            .collect();
        if let Some(&ex) = fp_matches.first() {
            matched_existing_ids.insert(ex.id.clone());
            summary.skipped_duplicates += 1;
            decisions_by_row[row] = Some(ReconcileDecision {
                incoming: inc.clone(),
                action: ReconcileAction::SkipDuplicate {
                    existing_id: ex.id.clone(),
                    stage: MatchStage::FingerprintOverlap,
                    rebind_external_id: false,
                },
            });
            continue;
        }

        // Stage 3b: Remaining cross-connector fuzzy overlap (H85: restrict fuzzy-only overlap
        // to unbound existing rows or ID-less incoming rows so a distinct active provider ID
        // is never suppressed against a different already-bound active provider ID).
        let fuzzy_matches: Vec<&Transaction> = overlaps
            .into_iter()
            .filter(|t| {
                let both_bound = t.external_id.as_deref().is_some_and(|s| !s.is_empty())
                    && inc.external_id.as_deref().is_some_and(|s| !s.is_empty());
                if both_bound {
                    return false;
                }
                let sim = merchant_similarity(&t.merchant_name, &inc.merchant_name)
                    .max(merchant_similarity(&t.raw_name, &inc.raw_name))
                    .max(merchant_similarity(&t.merchant_name, &inc.raw_name))
                    .max(merchant_similarity(&t.raw_name, &inc.merchant_name));
                sim >= config.min_cross_connector_similarity
            })
            .collect();
        if let Some(&ex) = fuzzy_matches.first() {
            matched_existing_ids.insert(ex.id.clone());
            summary.skipped_duplicates += 1;
            decisions_by_row[row] = Some(ReconcileDecision {
                incoming: inc.clone(),
                action: ReconcileAction::SkipDuplicate {
                    existing_id: ex.id.clone(),
                    stage: MatchStage::CrossConnectorFuzzy,
                    rebind_external_id: false,
                },
            });
            continue;
        }

        // The CSV can use the purchase date while the bank reports the
        // settlement date. Require the bank's explicit authorization date,
        // a unique unclaimed import and identical amount and merchant.
        if let (Some(_), Some(auth)) = (
            inc.external_id.as_deref().filter(|s| !s.is_empty()),
            inc.authorized_date.as_deref(),
        ) {
            if !inc.is_pending
                && auth < inc.posted_date.as_str()
                && days_between(auth, &inc.posted_date)
                    .is_some_and(|d| d <= config.pending_date_window_days)
            {
                let mut eligible = by_date_amount
                    .get(&(auth, inc.amount_cents, inc.currency.as_str()))
                    .into_iter()
                    .flatten()
                    .copied()
                    .filter(|t| {
                        imported.contains(&t.id)
                            && t.external_id.is_none()
                            && !matched_existing_ids.contains(&t.id)
                            && ((normalize_merchant(&t.merchant_name)
                                == normalize_merchant(&inc.merchant_name)
                                && !normalize_merchant(&inc.merchant_name).is_empty())
                                || (!inc.raw_name.is_empty()
                                    && t.raw_name.eq_ignore_ascii_case(&inc.raw_name)))
                    });
                if let (Some(ex), None) = (eligible.next(), eligible.next()) {
                    matched_existing_ids.insert(ex.id.clone());
                    summary.updated_in_place += 1;
                    decisions_by_row[row] = Some(ReconcileDecision {
                        incoming: inc.clone(),
                        action: ReconcileAction::UpdateInPlace {
                            existing_id: ex.id.clone(),
                            fingerprint: fp,
                        },
                    });
                    continue;
                }
            }
        }

        // No match -> Insert new transaction.
        summary.inserted += 1;
        decisions_by_row[row] = Some(ReconcileDecision {
            incoming: inc.clone(),
            action: ReconcileAction::Insert { fingerprint: fp },
        });
    }

    let decisions = decisions_by_row.into_iter().flatten().collect();
    ReconcilePlan { decisions, summary }
}

/// Applies a batch of incoming transactions to SQLCipher for `account_id`, preserving all
/// user edits (`category_id`, `notes`, `tag_ids`, splits, `is_reviewed`, `user_locked_category`)
/// on in-place updates and pending-to-posted promotions.
pub fn apply_reconciliation_to_db(
    conn: &Connection,
    account_id: &str,
    incoming: &[ConnectorTransaction],
    removed_external_ids: &[String],
    config: &ReconcileConfig,
) -> Result<ReconcileSummary, ConnectorError> {
    let existing = load_account_transactions(conn, account_id)?;
    let imported = conn
        .prepare_cached(
            "SELECT transaction_id FROM monarch_transaction_links WHERE account_id = ?1",
        )?
        .query_map([account_id], |r| r.get(0))?
        .collect::<Result<HashSet<String>, _>>()?;
    let mut promoted_pending: HashMap<String, bool> = conn
        .prepare_cached(
            "SELECT spp.transaction_id, spp.retired
             FROM statement_promoted_pending spp
             JOIN transactions t ON t.id = spp.transaction_id
             WHERE t.account_id = ?1",
        )?
        .query_map([account_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i32>(1)? != 0)))?
        .collect::<Result<HashMap<String, bool>, _>>()?;
    let monarch_snapshots: HashMap<String, (String, i64)> = conn
        .prepare_cached(
            "SELECT h.transaction_id, h.posted_date, h.amount_cents
             FROM monarch_pending_history h
             JOIN transactions t ON t.id = h.transaction_id
             WHERE t.account_id = ?1",
        )?
        .query_map([account_id], |r| {
            Ok((r.get::<_, String>(0)?, (r.get::<_, String>(1)?, r.get::<_, i64>(2)?)))
        })?
        .collect::<Result<HashMap<String, (String, i64)>, _>>()?;
    let removed_set: HashSet<&str> = removed_external_ids
        .iter()
        .map(String::as_str)
        .filter(|s| !s.is_empty())
        .collect();
    let plan = {
        let ctx = ReconcileContext {
            imported: &imported,
            removed_external_ids: &removed_set,
            promoted_pending: &promoted_pending,
            monarch_snapshots: &monarch_snapshots,
        };
        plan_with_imports(account_id, &existing, incoming, config, &ctx)
    };
    let mut summary = plan.summary;
    let now = Utc::now().to_rfc3339();
    // Lazily preloaded on first actual reach to avoid per-row SQLite lookups/scans on
    // accounts with no split parents or no pending manual `create` op_log entries.
    let mut split_parents_cache: Option<HashSet<String>> = None;
    let mut pending_create_ops_cache: Option<HashSet<String>> = None;
    let is_split_parent = |conn: &Connection,
                           cache: &mut Option<HashSet<String>>,
                           tx_id: &str|
     -> Result<bool, ConnectorError> {
        if cache.is_none() {
            let mut stmt = conn.prepare_cached(
                "SELECT DISTINCT parent_transaction_id FROM transactions
                 WHERE parent_transaction_id IS NOT NULL",
            )?;
            let set = stmt
                .query_map([], |r| r.get::<_, String>(0))?
                .collect::<Result<HashSet<String>, _>>()?;
            *cache = Some(set);
        }
        Ok(cache.as_ref().is_some_and(|s| s.contains(tx_id)))
    };
    let invalidate_pending_create_op = |conn: &Connection,
                                        cache: &mut Option<HashSet<String>>,
                                        tx_id: &str,
                                        now_ts: &str|
     -> Result<(), ConnectorError> {
        if cache.is_none() {
            let mut stmt = conn.prepare_cached(
                "SELECT DISTINCT entity_id FROM op_log
                 WHERE undone_at IS NULL AND entity_type = 'transaction' AND op_kind = 'create'",
            )?;
            let set = stmt
                .query_map([], |r| r.get::<_, String>(0))?
                .collect::<Result<HashSet<String>, _>>()?;
            *cache = Some(set);
        }
        if cache.as_mut().is_some_and(|s| s.remove(tx_id)) {
            conn.prepare_cached(
                "UPDATE op_log SET undone_at = ?1
                 WHERE undone_at IS NULL AND entity_type = 'transaction'
                   AND entity_id = ?2 AND op_kind = 'create'",
            )?
            .execute(rusqlite::params![now_ts, tx_id])?;
        }
        Ok(())
    };

    // H104/H110/H111: Recursively rebalance the entire split subtree so leaf transactions
    // always sum to the parent's `amount_cents` and stay synced on `posted_date` / `is_pending`
    // across updates, promotions, and withdrawn pending restorations.
    fn rebalance_split_tree(
        conn: &Connection,
        parent_id: &str,
        new_parent_amount: i64,
        new_posted_date: &str,
        new_is_pending: bool,
        updated_at: &str,
        visited: &mut HashSet<String>,
    ) -> Result<(), ConnectorError> {
        if !visited.insert(parent_id.to_string()) {
            return Ok(());
        }
        let children: Vec<(String, i64)> = {
            let mut stmt = conn.prepare_cached(
                "SELECT id, amount_cents FROM transactions
                 WHERE parent_transaction_id = ?1
                 ORDER BY id ASC",
            )?;
            let rows = stmt
                .query_map([parent_id], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        if children.is_empty() {
            return Ok(());
        }
        let old_sum: i128 = children.iter().map(|(_, amt)| *amt as i128).sum();
        let target: i128 = new_parent_amount as i128;
        let pend_flag = i32::from(new_is_pending);
        if old_sum == target {
            for (cid, amt) in &children {
                conn.prepare_cached(
                    "UPDATE transactions
                     SET posted_date = ?1, is_pending = ?2, updated_at = ?3
                     WHERE id = ?4",
                )?
                .execute(rusqlite::params![new_posted_date, pend_flag, updated_at, cid])?;
                rebalance_split_tree(
                    conn,
                    cid,
                    *amt,
                    new_posted_date,
                    new_is_pending,
                    updated_at,
                    visited,
                )?;
            }
            return Ok(());
        }
        // H126: When children were previously scaled to $0 (e.g. a $0 pending authorization
        // modification), recover their original allocation ratios from `monarch_pending_history`
        // so settling back to posted preserves the exact split breakdown (e.g. $30/$20).
        let (basis_weights, basis_sum): (Vec<i64>, i128) = if old_sum == 0 {
            let mut snaps: Vec<i64> = Vec::with_capacity(children.len());
            let mut all_snapped = true;
            for (cid, _) in &children {
                let snap: Option<i64> = conn
                    .prepare_cached(
                        "SELECT amount_cents FROM monarch_pending_history WHERE transaction_id = ?1",
                    )?
                    .query_row([cid], |r| r.get(0))
                    .optional()?;
                if let Some(a) = snap {
                    snaps.push(a);
                } else {
                    all_snapped = false;
                    break;
                }
            }
            let s_sum: i128 = snaps.iter().map(|&a| a as i128).sum();
            if all_snapped && s_sum != 0 {
                (snaps, s_sum)
            } else {
                (children.iter().map(|(_, a)| *a).collect(), old_sum)
            }
        } else {
            (children.iter().map(|(_, a)| *a).collect(), old_sum)
        };
        let n = children.len();
        let mut allocated: i128 = 0;
        for (idx, ((cid, _), basis_amt)) in children.iter().zip(basis_weights.iter()).enumerate() {
            let new_amt = if idx + 1 == n {
                (target - allocated) as i64
            } else if basis_sum != 0 {
                let scaled = ((*basis_amt as i128) * target) / basis_sum;
                allocated += scaled;
                scaled as i64
            } else {
                allocated += *basis_amt as i128;
                *basis_amt
            };
            conn.prepare_cached(
                "UPDATE transactions
                 SET amount_cents = ?1, posted_date = ?2, is_pending = ?3, updated_at = ?4
                 WHERE id = ?5",
            )?
            .execute(rusqlite::params![
                new_amt,
                new_posted_date,
                pend_flag,
                updated_at,
                cid
            ])?;
            rebalance_split_tree(
                conn,
                cid,
                new_amt,
                new_posted_date,
                new_is_pending,
                updated_at,
                visited,
            )?;
        }
        Ok(())
    }

    // H119: Recursively snapshot a Monarch transaction and all of its split descendants into
    // `monarch_pending_history` before binding/modifying a pending authorization so withdrawal
    // restores exact original split allocations even after a $0 intermediate update.
    fn snapshot_monarch_subtree(
        conn: &Connection,
        root_id: &str,
        account_id: &str,
        visited: &mut HashSet<String>,
    ) -> Result<(), ConnectorError> {
        if !visited.insert(root_id.to_string()) {
            return Ok(());
        }
        conn.prepare_cached(
            "INSERT OR IGNORE INTO monarch_pending_history (transaction_id, posted_date, amount_cents)
             SELECT id, posted_date, amount_cents FROM transactions WHERE id = ?1 AND account_id = ?2",
        )?
        .execute(rusqlite::params![root_id, account_id])?;
        let child_ids: Vec<String> = {
            let mut stmt = conn.prepare_cached(
                "SELECT id FROM transactions WHERE parent_transaction_id = ?1 ORDER BY id ASC",
            )?;
            let rows = stmt
                .query_map([root_id], |r| r.get(0))?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        for cid in child_ids {
            snapshot_monarch_subtree(conn, &cid, account_id, visited)?;
        }
        Ok(())
    }

    // H119: Restore exact snapshotted split allocations from `monarch_pending_history` on
    // pending withdrawal, falling back to proportional rebalancing only for descendants added
    // after pending binding.
    fn restore_monarch_subtree(
        conn: &Connection,
        parent_id: &str,
        parent_amount: i64,
        parent_date: &str,
        updated_at: &str,
        visited: &mut HashSet<String>,
    ) -> Result<(), ConnectorError> {
        if !visited.insert(parent_id.to_string()) {
            return Ok(());
        }
        let child_ids: Vec<String> = {
            let mut stmt = conn.prepare_cached(
                "SELECT id FROM transactions WHERE parent_transaction_id = ?1 ORDER BY id ASC",
            )?;
            let rows = stmt
                .query_map([parent_id], |r| r.get(0))?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        if child_ids.is_empty() {
            return Ok(());
        }
        let mut all_snapped = true;
        let mut snaps: Vec<(String, String, i64)> = Vec::with_capacity(child_ids.len());
        for cid in &child_ids {
            let snap: Option<(String, i64)> = conn
                .prepare_cached(
                    "SELECT posted_date, amount_cents FROM monarch_pending_history WHERE transaction_id = ?1",
                )?
                .query_row([cid], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()?;
            if let Some((d, a)) = snap {
                snaps.push((cid.clone(), d, a));
            } else {
                all_snapped = false;
                break;
            }
        }
        let snap_sum: i128 = snaps.iter().map(|(_, _, a)| *a as i128).sum();
        if all_snapped && snap_sum == parent_amount as i128 {
            for (cid, d, a) in snaps {
                conn.prepare_cached(
                    "UPDATE transactions
                     SET is_pending = 0, posted_date = ?2, amount_cents = ?3, updated_at = ?4
                     WHERE id = ?1",
                )?
                .execute(rusqlite::params![&cid, &d, a, updated_at])?;
                conn.prepare_cached(
                    "DELETE FROM monarch_pending_history WHERE transaction_id = ?1",
                )?
                .execute([&cid])?;
                restore_monarch_subtree(conn, &cid, a, &d, updated_at, visited)?;
            }
        } else {
            let mut rebal_visited = HashSet::new();
            rebalance_split_tree(
                conn,
                parent_id,
                parent_amount,
                parent_date,
                false,
                updated_at,
                &mut rebal_visited,
            )?;
        }
        Ok(())
    }

    for (decision_idx, decision) in plan.decisions.iter().enumerate() {
        match &decision.action {
            ReconcileAction::Insert { fingerprint } => {
                let id = format!("tx-{}", Uuid::new_v4());
                let merchant = if decision.incoming.merchant_name.trim().is_empty() {
                    decision.incoming.raw_name.clone()
                } else {
                    decision.incoming.merchant_name.clone()
                };
                let notes = decision.incoming.notes.clone().unwrap_or_default();

                conn.execute(
                    "INSERT INTO transactions (
                        id, account_id, external_id, fingerprint, posted_date, authorized_date,
                        amount_cents, currency, raw_name, merchant_name, category_id, notes,
                        is_pending, is_reviewed, is_hidden, is_transfer, transfer_pair_id,
                        parent_transaction_id, ai_confidence, ai_provider_id,
                        ai_suggested_category_id, provider_category, user_locked_category,
                        created_at, updated_at
                     ) VALUES (
                        ?1, ?2, ?3, ?4, ?5, ?6,
                        ?7, ?8, ?9, ?10, NULL, ?11,
                        ?12, 0, 0, 0, NULL,
                        NULL, NULL, NULL,
                        NULL, ?13, 0, ?14, ?14
                     )",
                    rusqlite::params![
                        id,
                        account_id,
                        decision.incoming.external_id,
                        fingerprint,
                        decision.incoming.posted_date,
                        decision.incoming.authorized_date,
                        decision.incoming.amount_cents,
                        decision.incoming.currency,
                        decision.incoming.raw_name,
                        merchant,
                        notes,
                        i32::from(decision.incoming.is_pending),
                        decision.incoming.category_hint,
                        now,
                    ],
                )?;
                summary.inserted_ids.push((decision_idx, id));
            }
            ReconcileAction::UpdateInPlace {
                existing_id,
                fingerprint,
            } => {
                // A provider can report a settled ID as pending again. Keep
                // its last settled values (including split descendants, H119) in case it later withdraws that ID.
                if decision.incoming.is_pending && imported.contains(existing_id) {
                    let is_currently_posted: bool = conn
                        .query_row(
                            "SELECT is_pending = 0 FROM transactions WHERE id = ?1 AND account_id = ?2",
                            rusqlite::params![existing_id, account_id],
                            |r| r.get(0),
                        )
                        .optional()?
                        .unwrap_or(false);
                    if is_currently_posted {
                        let mut snap_visited = HashSet::new();
                        snapshot_monarch_subtree(conn, existing_id, account_id, &mut snap_visited)?;
                    }
                }
                // Preserve category_id, notes, tags, splits, is_reviewed, is_hidden,
                // user_locked_category, and user-edited merchant_name.
                conn.execute(
                    "UPDATE transactions
                     SET posted_date = ?1,
                         authorized_date = COALESCE(?2, authorized_date),
                         amount_cents = ?3,
                         raw_name = ?4,
                         is_pending = ?5,
                         fingerprint = ?6,
                         provider_category = COALESCE(?7, provider_category),
                         updated_at = ?8, external_id = COALESCE(external_id, ?10)
                     WHERE id = ?9",
                    rusqlite::params![
                        decision.incoming.posted_date,
                        decision.incoming.authorized_date,
                        decision.incoming.amount_cents,
                        decision.incoming.raw_name,
                        i32::from(decision.incoming.is_pending),
                        fingerprint,
                        decision.incoming.category_hint,
                        now,
                        existing_id,
                        decision.incoming.external_id,
                    ],
                )?;
                if is_split_parent(conn, &mut split_parents_cache, existing_id)? {
                    let mut visited = HashSet::new();
                    rebalance_split_tree(
                        conn,
                        existing_id,
                        decision.incoming.amount_cents,
                        &decision.incoming.posted_date,
                        decision.incoming.is_pending,
                        &now,
                        &mut visited,
                    )?;
                }
                if decision
                    .incoming
                    .external_id
                    .as_deref()
                    .is_some_and(|s| !s.is_empty())
                {
                    if promoted_pending.remove(existing_id).is_some() {
                        conn.prepare_cached(
                            "DELETE FROM statement_promoted_pending WHERE transaction_id = ?1",
                        )?
                        .execute([existing_id])?;
                    }
                    invalidate_pending_create_op(
                        conn,
                        &mut pending_create_ops_cache,
                        existing_id,
                        &now,
                    )?;
                }
            }
            ReconcileAction::PromotePending {
                existing_id,
                fingerprint,
            } => {
                // H132: Record explicit provenance when an ID-less statement import promotes
                // a bank-backed pending row (`is_pending = 1` with non-empty `external_id`)
                // so only proven statement promotions qualify for later settlement handoff.
                let is_statement_promotion = decision
                    .incoming
                    .external_id
                    .as_deref()
                    .is_none_or(|s| s.is_empty())
                    && conn
                        .prepare_cached(
                            "SELECT is_pending = 1 AND external_id IS NOT NULL AND TRIM(external_id) != ''
                             FROM transactions WHERE id = ?1",
                        )?
                        .query_row([existing_id], |r| r.get::<_, bool>(0))
                        .optional()?
                        .unwrap_or(false);
                // Promote pending -> posted while strictly preserving user category_id,
                // notes, tag_ids, splits (parent_transaction_id children), is_reviewed,
                // and user_locked_category!
                conn.prepare_cached(
                    "UPDATE transactions
                     SET external_id = COALESCE(?1, external_id),
                         posted_date = ?2,
                         authorized_date = COALESCE(?3, authorized_date),
                         amount_cents = ?4,
                         raw_name = ?5,
                         is_pending = 0,
                         fingerprint = ?6,
                         provider_category = COALESCE(?7, provider_category),
                         updated_at = ?8
                     WHERE id = ?9",
                )?
                .execute(rusqlite::params![
                    decision.incoming.external_id,
                    decision.incoming.posted_date,
                    decision.incoming.authorized_date,
                    decision.incoming.amount_cents,
                    decision.incoming.raw_name,
                    fingerprint,
                    decision.incoming.category_hint,
                    now,
                    existing_id,
                ])?;
                if is_statement_promotion {
                    conn.prepare_cached(
                        "INSERT OR IGNORE INTO statement_promoted_pending (transaction_id, retired)
                         VALUES (?1, 0)",
                    )?
                    .execute([existing_id])?;
                    promoted_pending.entry(existing_id.clone()).or_insert(false);
                }
                if is_split_parent(conn, &mut split_parents_cache, existing_id)? {
                    let mut visited = HashSet::new();
                    rebalance_split_tree(
                        conn,
                        existing_id,
                        decision.incoming.amount_cents,
                        &decision.incoming.posted_date,
                        false,
                        &now,
                        &mut visited,
                    )?;
                }
                // H87/H125/H132: Invalidate any manual `create` op and clear any statement
                // promotion handoff marker once a provider ID is bound via pending promotion.
                if decision
                    .incoming
                    .external_id
                    .as_deref()
                    .is_some_and(|s| !s.is_empty())
                {
                    if promoted_pending.remove(existing_id).is_some() {
                        conn.prepare_cached(
                            "DELETE FROM statement_promoted_pending WHERE transaction_id = ?1",
                        )?
                        .execute([existing_id])?;
                    }
                    invalidate_pending_create_op(
                        conn,
                        &mut pending_create_ops_cache,
                        existing_id,
                        &now,
                    )?;
                }
            }
            ReconcileAction::SkipDuplicate {
                existing_id,
                stage,
                rebind_external_id,
            } => {
                // H137: When the bank confirms the exact same external_id as posted
                // (`is_pending == false`) with unchanged fields, clear statement-promotion
                // provenance so a later removal cannot detach or overwrite this confirmed row.
                if *stage == MatchStage::ExactExternalId
                    && !decision.incoming.is_pending
                    && promoted_pending.remove(existing_id).is_some()
                {
                    conn.prepare_cached(
                        "DELETE FROM statement_promoted_pending WHERE transaction_id = ?1",
                    )?
                    .execute([existing_id])?;
                }
                if imported.contains(existing_id) {
                    if let Some(bank_id) = decision
                        .incoming
                        .external_id
                        .as_deref()
                        .filter(|s| !s.is_empty())
                    {
                        if decision.incoming.is_pending {
                            let is_unbound: bool = conn
                                .prepare_cached(
                                    "SELECT external_id IS NULL FROM transactions WHERE id = ?1 AND account_id = ?2",
                                )?
                                .query_row(rusqlite::params![existing_id, account_id], |r| r.get(0))
                                .optional()?
                                .unwrap_or(false);
                            if is_unbound {
                                let mut snap_visited = HashSet::new();
                                snapshot_monarch_subtree(
                                    conn,
                                    existing_id,
                                    account_id,
                                    &mut snap_visited,
                                )?;
                            }
                        }
                        let bound_rows = conn.prepare_cached(
                            "UPDATE transactions SET external_id = ?1, updated_at = ?2, is_pending = ?5,
                                authorized_date = COALESCE(?6, authorized_date)
                             WHERE id = ?3 AND account_id = ?4 AND external_id IS NULL",
                        )?.execute(rusqlite::params![bank_id, now, existing_id, account_id, decision.incoming.is_pending, decision.incoming.authorized_date])?;
                        if bound_rows > 0 {
                            if promoted_pending.remove(existing_id).is_some() {
                                conn.prepare_cached(
                                    "DELETE FROM statement_promoted_pending WHERE transaction_id = ?1",
                                )?
                                .execute([existing_id])?;
                            }
                            // H119: Propagate `is_pending` immediately to split descendants too.
                            if decision.incoming.is_pending
                                && is_split_parent(conn, &mut split_parents_cache, existing_id)?
                            {
                                let parent_meta: Option<(i64, String)> = conn
                                    .prepare_cached(
                                        "SELECT amount_cents, posted_date FROM transactions WHERE id = ?1",
                                    )?
                                    .query_row([existing_id], |r| Ok((r.get(0)?, r.get(1)?)))
                                    .optional()?;
                                if let Some((p_amt, p_date)) = parent_meta {
                                    let mut visited = HashSet::new();
                                    rebalance_split_tree(
                                        conn,
                                        existing_id,
                                        p_amt,
                                        &p_date,
                                        true,
                                        &now,
                                        &mut visited,
                                    )?;
                                }
                            }
                            invalidate_pending_create_op(
                                conn,
                                &mut pending_create_ops_cache,
                                existing_id,
                                &now,
                            )?;
                        }
                    }
                } else if *rebind_external_id {
                    // H44/H86: Uniquely matched historical/manual row — rebind the active
                    // provider's external_id and invalidate any stale manual `create` Undo
                    // record so Undo can never delete a now-bank-backed transaction.
                    if let Some(bank_id) = decision
                        .incoming
                        .external_id
                        .as_deref()
                        .filter(|s| !s.is_empty())
                    {
                        let bound_rows = conn.prepare_cached(
                            "UPDATE transactions
                             SET external_id = ?1,
                                 authorized_date = COALESCE(?2, authorized_date),
                                 updated_at = ?3
                             WHERE id = ?4 AND account_id = ?5 AND external_id IS NULL",
                        )?
                        .execute(rusqlite::params![
                            bank_id,
                            decision.incoming.authorized_date,
                            now,
                            existing_id,
                            account_id,
                        ])?;
                        if bound_rows > 0 {
                            if promoted_pending.remove(existing_id).is_some() {
                                conn.prepare_cached(
                                    "DELETE FROM statement_promoted_pending WHERE transaction_id = ?1",
                                )?
                                .execute([existing_id])?;
                            }
                            invalidate_pending_create_op(
                                conn,
                                &mut pending_create_ops_cache,
                                existing_id,
                                &now,
                            )?;
                        }
                    }
                }
            }
        }
    }

    let incoming_ext_ids: HashSet<&str> = incoming
        .iter()
        .filter_map(|t| t.external_id.as_deref())
        .filter(|s| !s.is_empty())
        .collect();

    for rem_ext_id in removed_external_ids {
        let historical = conn
            .query_row(
                "SELECT t.id, h.posted_date, h.amount_cents, t.merchant_name
             FROM transactions t JOIN monarch_pending_history h ON h.transaction_id=t.id
             WHERE t.account_id=?1 AND t.external_id=?2 AND t.is_pending=1",
                rusqlite::params![account_id, rem_ext_id],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)?,
                        r.get::<_, String>(3)?,
                    ))
                },
            )
            .optional()?;
        if let Some((id, date, cents, merchant)) = historical {
            let fp = compute_fingerprint(account_id, &date, cents, &merchant);
            conn.execute(
                "UPDATE transactions SET is_pending=0, external_id=NULL, posted_date=?2,
                    amount_cents=?3, fingerprint=?4, updated_at=?5 WHERE id=?1",
                rusqlite::params![id, date, cents, fp, now],
            )?;
            conn.prepare_cached("DELETE FROM monarch_pending_history WHERE transaction_id = ?1")?
                .execute([&id])?;
            // H111/H119: Restore exact snapshotted split subtree allocations (even after a $0
            // intermediate update), falling back to proportional rebalancing if unsnapshotted.
            let mut visited = HashSet::new();
            restore_monarch_subtree(conn, &id, cents, &date, &now, &mut visited)?;
            continue;
        }
        // Only delete pending transactions that upstream explicitly removed (never delete
        // posted historical rows or rows with user edits silently if already posted).
        let deleted = conn.execute(
            "DELETE FROM transactions
             WHERE account_id = ?1 AND external_id = ?2 AND is_pending = 1",
            rusqlite::params![account_id, rem_ext_id],
        )?;
        summary.removed += deleted;
        // H125/H132: ONLY if `rem_ext_id` belonged to a PROVEN statement-promoted pending
        // authorization (`statement_promoted_pending`), detach the retired pending ID and mark
        // `retired = 1` so a subsequent sync batch carrying the posted settlement `S` matches
        // and rebinds cleanly. Ordinary removed posted transactions are never detached or turned
        // into settlement candidates.
        if deleted == 0 && !incoming_ext_ids.contains(rem_ext_id.as_str()) {
            let detached_ids: Vec<String> = {
                let mut stmt = conn.prepare_cached(
                    "SELECT t.id
                     FROM transactions t
                     JOIN statement_promoted_pending spp ON spp.transaction_id = t.id
                     WHERE t.account_id = ?1 AND t.external_id = ?2 AND t.is_pending = 0",
                )?;
                let rows = stmt
                    .query_map(rusqlite::params![account_id, rem_ext_id], |r| r.get(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                rows
            };
            for tx_id in detached_ids {
                conn.prepare_cached(
                    "UPDATE transactions
                     SET external_id = NULL, updated_at = ?2
                     WHERE id = ?1",
                )?
                .execute(rusqlite::params![&tx_id, now])?;
                conn.prepare_cached(
                    "UPDATE statement_promoted_pending SET retired = 1 WHERE transaction_id = ?1",
                )?
                .execute([&tx_id])?;
            }
        }
    }

    Ok(summary)
}

/// Loads all non-split transactions for `account_id` from SQLCipher for reconciliation.
pub fn load_account_transactions(
    conn: &Connection,
    account_id: &str,
) -> Result<Vec<Transaction>, ConnectorError> {
    let mut stmt = conn.prepare(
        "SELECT id, account_id, external_id, fingerprint, posted_date, authorized_date,
                amount_cents, currency, raw_name, merchant_name, category_id, notes,
                is_pending, is_reviewed, is_hidden, is_transfer, transfer_pair_id,
                parent_transaction_id, ai_confidence, ai_provider_id,
                ai_suggested_category_id, user_locked_category, created_at, updated_at,
                ai_scores_json, ai_privacy_scope, ai_latency_ms,
                provider_category, payment_channel
         FROM transactions
         WHERE account_id = ?1 AND parent_transaction_id IS NULL
         ORDER BY posted_date DESC, created_at DESC",
    )?;

    let rows = stmt
        .query_map([account_id], |r| {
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
                is_pending: r.get::<_, i32>(12)? != 0,
                is_reviewed: r.get::<_, i32>(13)? != 0,
                is_hidden: r.get::<_, i32>(14)? != 0,
                is_transfer: r.get::<_, i32>(15)? != 0,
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
                user_locked_category: r.get::<_, i32>(21)? != 0,
                tag_ids: Vec::new(),
                created_at: r.get(22)?,
                updated_at: r.get(23)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use hearth_core::db::{Database, MasterKey};

    fn setup_db_with_account() -> Database {
        let db = Database::open_in_memory(&MasterKey::from_bytes([0x33; 32])).unwrap();
        let conn = db.conn();
        let now = "2026-12-01T00:00:00Z";
        conn.execute(
            "INSERT INTO users (id, email, display_name, role, password_hash, created_at, updated_at)
             VALUES ('u1', 'alex@hearth.local', 'Alex', 'admin', 'hash', ?1, ?1)",
            [now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO accounts (
                id, connection_id, owner_user_id, visibility, external_id, name, mask,
                institution_name, account_type, currency, current_balance_cents, is_manual,
                is_hidden, created_at, updated_at
             ) VALUES (
                'acct-1', NULL, 'u1', 'shared', 'ext-acct-1', 'Sapphire', '9012',
                'Chase', 'credit', 'USD', -100000, 0, 0, ?1, ?1
             )",
            [now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO categories (id, group_name, name) VALUES ('cat-dining', 'Food', 'Dining')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO tags (id, name) VALUES ('tag-date', 'Date Night')",
            [],
        )
        .unwrap();
        db
    }

    #[test]
    fn normalizes_merchants_and_scores_similarity() {
        assert_eq!(
            normalize_merchant("SQ *BLUE BOTTLE COFFEE #402"),
            "blue bottle coffee"
        );
        assert_eq!(
            normalize_merchant("TST* OSTERIA MOZZA 90210"),
            "osteria mozza"
        );
        assert!(merchant_similarity("SQ *BLUE BOTTLE", "Blue Bottle Coffee SF") >= 0.75);
        assert!(merchant_similarity("Osteria Mozza", "TST* OSTERIA MOZZA") >= 0.99);
        assert!(merchant_similarity("Trader Joe's", "Netflix") < 0.3);
        assert_eq!(merchant_similarity("", ""), 0.0);
        assert_eq!(merchant_similarity(".", "***"), 0.0);
        assert_ne!(normalize_merchant("東京"), normalize_merchant("大阪"));
    }

    #[test]
    fn pending_to_posted_with_tip_preserves_user_edits_and_splits() {
        let db = setup_db_with_account();
        let conn = db.conn();
        let cfg = ReconcileConfig::default();

        // 1. Insert pending restaurant charge ($80.00).
        let pending_tx = ConnectorTransaction {
            external_id: Some("pend-100".to_string()),
            account_external_id: "ext-acct-1".to_string(),
            posted_date: "2026-12-10".to_string(),
            authorized_date: Some("2026-12-10".to_string()),
            amount_cents: -8000,
            currency: "USD".to_string(),
            raw_name: "TST* OSTERIA MOZZA PENDING".to_string(),
            merchant_name: "Osteria Mozza".to_string(),
            is_pending: true,
            category_hint: None,
            notes: None,
            tags: vec![],
        };
        let res1 = apply_reconciliation_to_db(conn, "acct-1", &[pending_tx], &[], &cfg).unwrap();
        assert_eq!(res1.inserted, 1);

        // 2. User edits category, notes, tags, locks category, and attaches a split child.
        let tx_id: String = conn
            .query_row(
                "SELECT id FROM transactions WHERE external_id = 'pend-100'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        conn.execute(
            "UPDATE transactions
             SET category_id = 'cat-dining',
                 notes = 'Anniversary dinner',
                 is_reviewed = 1,
                 user_locked_category = 1
             WHERE id = ?1",
            [&tx_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO transaction_tags (transaction_id, tag_id) VALUES (?1, 'tag-date')",
            [&tx_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO transactions (
                id, account_id, external_id, fingerprint, posted_date, amount_cents,
                currency, raw_name, merchant_name, category_id, notes, is_pending,
                is_reviewed, is_hidden, is_transfer, parent_transaction_id,
                user_locked_category, created_at, updated_at
             ) VALUES (
                'split-child-1', 'acct-1', NULL, 'fp-split-1', '2026-12-10', -4000,
                'USD', 'Split 1', 'Osteria Mozza', 'cat-dining', 'Half', 0,
                1, 0, 0, ?1, 1, '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z'
             )",
            [&tx_id],
        )
        .unwrap();

        // 3. Posted settlement arrives 2 days later with a NEW external_id and 20% tip ($96.00).
        let posted_tx = ConnectorTransaction {
            external_id: Some("post-999".to_string()),
            account_external_id: "ext-acct-1".to_string(),
            posted_date: "2026-12-12".to_string(),
            authorized_date: Some("2026-12-10".to_string()),
            amount_cents: -9600,
            currency: "USD".to_string(),
            raw_name: "OSTERIA MOZZA LOS ANGELES CA".to_string(),
            merchant_name: "Osteria Mozza".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        };
        let res2 = apply_reconciliation_to_db(conn, "acct-1", &[posted_tx], &[], &cfg).unwrap();
        assert_eq!(res2.promoted_pending, 1);
        assert_eq!(res2.inserted, 0);

        // Verify single parent row promoted to posted, preserving all user edits & split child.
        let parent_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM transactions WHERE parent_transaction_id IS NULL",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(parent_count, 1);

        let (ext_id, amount, is_pending, cat_id, notes, locked): (
            Option<String>,
            i64,
            i32,
            Option<String>,
            String,
            i32,
        ) = conn
            .query_row(
                "SELECT external_id, amount_cents, is_pending, category_id, notes, user_locked_category
                 FROM transactions WHERE id = ?1",
                [&tx_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
            )
            .unwrap();

        assert_eq!(ext_id.as_deref(), Some("post-999"));
        assert_eq!(amount, -9600);
        assert_eq!(is_pending, 0);
        assert_eq!(cat_id.as_deref(), Some("cat-dining"));
        assert_eq!(notes, "Anniversary dinner");
        assert_eq!(locked, 1);

        let tag_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM transaction_tags WHERE transaction_id = ?1",
                [&tx_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(tag_count, 1);

        let split_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM transactions WHERE parent_transaction_id = ?1",
                [&tx_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(split_count, 1);
    }

    #[test]
    fn cross_connector_and_csv_reimport_produce_zero_duplicates() {
        let db = setup_db_with_account();
        let conn = db.conn();
        let cfg = ReconcileConfig::default();

        // Synced from Plaid first
        let plaid_tx = ConnectorTransaction {
            external_id: Some("plaid-tx-1".to_string()),
            account_external_id: "ext-acct-1".to_string(),
            posted_date: "2026-12-05".to_string(),
            authorized_date: None,
            amount_cents: -6420,
            currency: "USD".to_string(),
            raw_name: "TRADER JOE'S #142 SAN FRANCISCO".to_string(),
            merchant_name: "Trader Joe's".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        };
        let r1 = apply_reconciliation_to_db(conn, "acct-1", &[plaid_tx], &[], &cfg).unwrap();
        assert_eq!(r1.inserted, 1);

        // User switches to SimpleFIN -> disconnect/reattach clears old feed external_ids first
        conn.execute(
            "UPDATE transactions SET external_id = NULL WHERE account_id = 'acct-1'",
            [],
        )
        .unwrap();
        let simplefin_tx = ConnectorTransaction {
            external_id: Some("sfin-98765".to_string()),
            account_external_id: "ext-acct-1".to_string(),
            posted_date: "2026-12-05".to_string(),
            authorized_date: None,
            amount_cents: -6420,
            currency: "USD".to_string(),
            raw_name: "TRADER JOE S #142".to_string(),
            merchant_name: "Trader Joe's".to_string(),
            is_pending: false,
            category_hint: None,
            notes: None,
            tags: vec![],
        };
        let r2 = apply_reconciliation_to_db(conn, "acct-1", &[simplefin_tx], &[], &cfg).unwrap();
        assert_eq!(r2.inserted, 0);
        assert_eq!(r2.skipped_duplicates, 1);

        // User also imports historical CSV -> external_id = None
        let csv_tx = ConnectorTransaction {
            external_id: None,
            account_external_id: "ext-acct-1".to_string(),
            posted_date: "2026-12-05".to_string(),
            authorized_date: None,
            amount_cents: -6420,
            currency: "USD".to_string(),
            raw_name: "TRADER JOES".to_string(),
            merchant_name: "Trader Joe's".to_string(),
            is_pending: false,
            category_hint: Some("Groceries".to_string()),
            notes: None,
            tags: vec![],
        };
        let r3 = apply_reconciliation_to_db(conn, "acct-1", &[csv_tx], &[], &cfg).unwrap();
        assert_eq!(r3.inserted, 0);
        assert_eq!(r3.skipped_duplicates, 1);

        let total: i64 = conn
            .query_row("SELECT COUNT(*) FROM transactions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(total, 1);
    }
}
