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

/// Plans multi-stage reconciliation for a batch of incoming transactions against existing
/// transactions on `account_id` without mutating any database state.
pub fn plan_reconciliation(
    account_id: &str,
    existing: &[Transaction],
    incoming: &[ConnectorTransaction],
    config: &ReconcileConfig,
) -> ReconcilePlan {
    plan_with_imports(
        account_id,
        existing,
        incoming,
        config,
        &HashSet::new(),
        &HashSet::new(),
    )
}

fn plan_with_imports(
    account_id: &str,
    existing: &[Transaction],
    incoming: &[ConnectorTransaction],
    config: &ReconcileConfig,
    imported: &HashSet<String>,
    removed_external_ids: &HashSet<&str>,
) -> ReconcilePlan {
    // Index once. A bank refresh after importing years of history must not
    // fingerprint the whole ledger again for every new charge.
    let mut by_date_amount: HashMap<_, Vec<&Transaction>> = HashMap::new();
    let mut pending = Vec::new();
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
        if t.is_pending {
            pending.push(t);
        }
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
                let changed = ex.is_pending != inc.is_pending
                    || ex.amount_cents != inc.amount_cents
                    || ex.posted_date != inc.posted_date
                    || ex.raw_name != inc.raw_name;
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

    // Exact O(V + E) forced-edge detector (Dulmage-Mendelsohn / Tarjan SCC + alternating
    // reachability) with NO edge-count cutoff (H84):
    // Given a maximum-cardinality matching `matched_pairs` of bipartite graph `(ln, rn, edges)`,
    // returns a boolean mask aligned with `matched_pairs` indicating which matched edges `(l, r)`
    // belong to EVERY maximum-cardinality matching of the graph.
    let find_forced_matching_edges = |ln: usize,
                                      rn: usize,
                                      edges: &[(usize, usize, i128)],
                                      matched_pairs: &[(usize, usize)]|
     -> Vec<bool> {
        let n = ln + rn;
        let mut match_l: Vec<Option<usize>> = vec![None; ln];
        let mut match_r: Vec<Option<usize>> = vec![None; rn];
        for &(l, r) in matched_pairs {
            match_l[l] = Some(r);
            match_r[r] = Some(l);
        }
        // Build residual directed graph D:
        //   - matched edge (l, r): directed (ln + r) -> l
        //   - unmatched edge (l, r): directed l -> (ln + r)
        let mut dir_adj: Vec<Vec<usize>> = vec![Vec::new(); n];
        let mut rev_adj: Vec<Vec<usize>> = vec![Vec::new(); n];
        for &(l, r, _) in edges {
            let rn_node = ln + r;
            if match_l[l] == Some(r) {
                dir_adj[rn_node].push(l);
                rev_adj[l].push(rn_node);
            } else {
                dir_adj[l].push(rn_node);
                rev_adj[rn_node].push(l);
            }
        }
        // 1. BFS forward from all unmatched left vertices in D
        let mut reach_from_unmatched_l = vec![false; n];
        let mut q = std::collections::VecDeque::new();
        for (l, m) in match_l.iter().enumerate() {
            if m.is_none() {
                reach_from_unmatched_l[l] = true;
                q.push_back(l);
            }
        }
        while let Some(u) = q.pop_front() {
            for &v in &dir_adj[u] {
                if !reach_from_unmatched_l[v] {
                    reach_from_unmatched_l[v] = true;
                    q.push_back(v);
                }
            }
        }
        // 2. BFS backward from all unmatched right vertices in D
        let mut can_reach_unmatched_r = vec![false; n];
        for (r, m) in match_r.iter().enumerate() {
            if m.is_none() {
                let node = ln + r;
                can_reach_unmatched_r[node] = true;
                q.push_back(node);
            }
        }
        while let Some(u) = q.pop_front() {
            for &v in &rev_adj[u] {
                if !can_reach_unmatched_r[v] {
                    can_reach_unmatched_r[v] = true;
                    q.push_back(v);
                }
            }
        }
        // 3. Iterative Tarjan SCC on D (safe for arbitrarily large graphs, no stack overflow)
        let mut index_counter = 0usize;
        let mut indices = vec![usize::MAX; n];
        let mut lowlink = vec![0usize; n];
        let mut on_stack = vec![false; n];
        let mut tarjan_stack: Vec<usize> = Vec::new();
        let mut scc_id = vec![usize::MAX; n];
        let mut scc_count = 0usize;
        let mut call_stack: Vec<(usize, usize)> = Vec::new();
        for start in 0..n {
            if indices[start] != usize::MAX {
                continue;
            }
            indices[start] = index_counter;
            lowlink[start] = index_counter;
            index_counter += 1;
            tarjan_stack.push(start);
            on_stack[start] = true;
            call_stack.push((start, 0));

            while let Some((u, edge_idx)) = call_stack.last_mut() {
                let u_val = *u;
                if *edge_idx < dir_adj[u_val].len() {
                    let v = dir_adj[u_val][*edge_idx];
                    *edge_idx += 1;
                    if indices[v] == usize::MAX {
                        indices[v] = index_counter;
                        lowlink[v] = index_counter;
                        index_counter += 1;
                        tarjan_stack.push(v);
                        on_stack[v] = true;
                        call_stack.push((v, 0));
                    } else if on_stack[v] && indices[v] < lowlink[u_val] {
                        lowlink[u_val] = indices[v];
                    }
                } else {
                    if lowlink[u_val] == indices[u_val] {
                        while let Some(w) = tarjan_stack.pop() {
                            on_stack[w] = false;
                            scc_id[w] = scc_count;
                            if w == u_val {
                                break;
                            }
                        }
                        scc_count += 1;
                    }
                    call_stack.pop();
                    if let Some(&(parent, _)) = call_stack.last() {
                        if lowlink[u_val] < lowlink[parent] {
                            lowlink[parent] = lowlink[u_val];
                        }
                    }
                }
            }
        }

        matched_pairs
            .iter()
            .map(|&(l, r)| {
                let r_node = ln + r;
                scc_id[l] != scc_id[r_node]
                    && !reach_from_unmatched_l[r_node]
                    && !can_reach_unmatched_r[l]
            })
            .collect()
    };

    // Pass 1b (H57 + H63 + H67 + H70 + H73 + H78 + H83): Unified global maximum-cardinality,
    // maximum-weight bipartite matching across ALL unresolved incoming rows (BOTH posted
    // settlements AND active incoming pending claims) and ALL unmatched existing pending rows:
    //   - Incoming pending rows compete 1-to-1 for non-removed existing pending rows (H83)
    //     so a single reported pending `Q` can never block multiple settlement candidates.
    //   - Posted promotions selected by this optimal matching are applied immediately, while
    //     selected pending-to-pending claims are left unresolved for Pass 1c (which handles
    //     durable provider-ID rebinding with exact forced-edge detection).
    {
        let mut left_rows: Vec<(usize, String)> = incoming
            .iter()
            .enumerate()
            .filter(|(row, _)| !pass1_resolved[*row])
            .map(|(row, inc)| {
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
                (row, fp)
            })
            .collect();
        left_rows.sort_by(|(r1, _), (r2, _)| {
            let a = &incoming[*r1];
            let b = &incoming[*r2];
            a.is_pending
                .cmp(&b.is_pending)
                .then_with(|| a.external_id.cmp(&b.external_id))
                .then_with(|| a.posted_date.cmp(&b.posted_date))
                .then_with(|| a.amount_cents.cmp(&b.amount_cents))
                .then_with(|| a.raw_name.cmp(&b.raw_name))
                .then_with(|| r1.cmp(r2))
        });

        let mut right_pending: Vec<&Transaction> = pending
            .iter()
            .copied()
            .filter(|ex| !matched_existing_ids.contains(&ex.id))
            .collect();
        right_pending.sort_by(|a, b| a.id.cmp(&b.id));

        if !left_rows.is_empty() && !right_pending.is_empty() {
            let mut edges: Vec<(usize, usize, i128)> = Vec::new();
            for (i, (row, fp)) in left_rows.iter().enumerate() {
                let inc = &incoming[*row];
                let raw_fp = compute_fingerprint(
                    account_id,
                    &inc.posted_date,
                    inc.amount_cents,
                    &inc.raw_name,
                );
                let has_merchant = !normalize_merchant(if inc.merchant_name.is_empty() {
                    &inc.raw_name
                } else {
                    &inc.merchant_name
                })
                .is_empty();
                let has_statement = !normalize_merchant(&inc.raw_name).is_empty();

                if inc.is_pending {
                    // Incoming pending row claims a non-removed existing pending row 1-to-1 (H48/H83).
                    for (j, &ex) in right_pending.iter().enumerate() {
                        let is_removed = ex
                            .external_id
                            .as_deref()
                            .is_some_and(|id| removed_external_ids.contains(id));
                        if is_removed {
                            continue;
                        }
                        if inc.posted_date != ex.posted_date
                            || inc.amount_cents != ex.amount_cents
                            || inc.currency != ex.currency
                        {
                            continue;
                        }
                        let fp_hit = (has_merchant
                            && (ex.fingerprint == *fp
                                || compute_fingerprint(
                                    account_id,
                                    &ex.posted_date,
                                    ex.amount_cents,
                                    &ex.merchant_name,
                                ) == *fp))
                            || (has_statement
                                && (ex.fingerprint == raw_fp
                                    || compute_fingerprint(
                                        account_id,
                                        &ex.posted_date,
                                        ex.amount_cents,
                                        &ex.raw_name,
                                    ) == raw_fp));
                        let sim = merchant_similarity(&ex.merchant_name, &inc.merchant_name)
                            .max(merchant_similarity(&ex.raw_name, &inc.raw_name))
                            .max(merchant_similarity(&ex.merchant_name, &inc.raw_name))
                            .max(merchant_similarity(&ex.raw_name, &inc.merchant_name));
                        if fp_hit || sim >= config.min_cross_connector_similarity {
                            // Prefer preserving an actively reported pending row over prematurely
                            // promoting it when both give equal cardinality.
                            let weight: i128 = 200_000_000_000
                                + (if fp_hit { 1_000_000_000 } else { 0 })
                                + ((sim * 1_000_000.0).round() as i128) * 10;
                            edges.push((i, j, weight));
                        }
                    }
                    continue;
                }

                let has_unbound_exact_match = by_date_amount
                    .get(&(
                        inc.posted_date.as_str(),
                        inc.amount_cents,
                        inc.currency.as_str(),
                    ))
                    .into_iter()
                    .flatten()
                    .copied()
                    .any(|t| {
                        !t.is_pending
                            && t.external_id.is_none()
                            && !matched_existing_ids.contains(&t.id)
                            && ((has_merchant
                                && (t.fingerprint == *fp
                                    || compute_fingerprint(
                                        account_id,
                                        &t.posted_date,
                                        t.amount_cents,
                                        &t.merchant_name,
                                    ) == *fp))
                                || (has_statement
                                    && (t.fingerprint == raw_fp
                                        || compute_fingerprint(
                                            account_id,
                                            &t.posted_date,
                                            t.amount_cents,
                                            &t.raw_name,
                                        ) == raw_fp))
                                || merchant_similarity(&t.merchant_name, &inc.merchant_name)
                                    .max(merchant_similarity(&t.raw_name, &inc.raw_name))
                                    .max(merchant_similarity(&t.merchant_name, &inc.raw_name))
                                    .max(merchant_similarity(&t.raw_name, &inc.merchant_name))
                                    >= config.min_cross_connector_similarity)
                    });

                for (j, &ex) in right_pending.iter().enumerate() {
                    let is_removed = ex
                        .external_id
                        .as_deref()
                        .is_some_and(|id| removed_external_ids.contains(id));
                    if !is_removed && has_unbound_exact_match {
                        continue;
                    }
                    if inc.currency != ex.currency {
                        continue;
                    }
                    let Some(day_diff) = days_between(&ex.posted_date, &inc.posted_date) else {
                        continue;
                    };
                    if day_diff > config.pending_date_window_days {
                        continue;
                    }
                    if !amount_matches_pending(ex.amount_cents, inc.amount_cents, config) {
                        continue;
                    }
                    let sim = merchant_similarity(&ex.merchant_name, &inc.merchant_name)
                        .max(merchant_similarity(&ex.raw_name, &inc.raw_name))
                        .max(merchant_similarity(&ex.merchant_name, &inc.raw_name))
                        .max(merchant_similarity(&ex.raw_name, &inc.merchant_name));
                    if sim < config.min_merchant_similarity {
                        continue;
                    }
                    let exact_amount_match = ex.amount_cents == inc.amount_cents;
                    let auth_date_matches = inc.authorized_date.as_deref().is_some_and(|a| {
                        a == ex.posted_date.as_str()
                            || ex.authorized_date.as_deref().is_some_and(|ea| a == ea)
                    });
                    let posted_on_or_after = inc.posted_date.as_str() >= ex.posted_date.as_str();
                    let weight: i128 = (if !has_unbound_exact_match {
                        100_000_000_000
                    } else {
                        0
                    }) + (if is_removed { 10_000_000_000 } else { 0 })
                        + (if exact_amount_match { 1_000_000_000 } else { 0 })
                        + (if auth_date_matches { 100_000_000 } else { 0 })
                        + (if posted_on_or_after { 10_000_000 } else { 0 })
                        + ((sim * 1_000_000.0).round() as i128) * 10
                        + (config.pending_date_window_days - day_diff).max(0) as i128;
                    edges.push((i, j, weight));
                }
            }

            for (i, j) in
                solve_max_card_max_weight_matching(left_rows.len(), right_pending.len(), &edges)
            {
                let (row, ref fp) = left_rows[i];
                if incoming[row].is_pending {
                    // Pending-to-pending claim stays reserved for Pass 1c so Pass 1c applies
                    // exact forced-edge provider-ID rebinding.
                    continue;
                }
                let ex = right_pending[j];
                matched_existing_ids.insert(ex.id.clone());
                summary.promoted_pending += 1;
                decisions_by_row[row] = Some(ReconcileDecision {
                    incoming: incoming[row].clone(),
                    action: ReconcileAction::PromotePending {
                        existing_id: ex.id.clone(),
                        fingerprint: fp.clone(),
                    },
                });
                pass1_resolved[row] = true;
            }
        }
    }

    // Pass 1c (H48 + H52 + H74): Same-state Stage 3a/3b reservation strictly for unbound
    // historical rows (`external_id IS NULL`), solved per `(is_pending, date, amount, currency)`
    // bucket with exact maximum-cardinality, maximum-weight matching (exact fingerprint/merchant
    // matches strictly prioritized over fuzzy-only matches) so backfill is 100% order-independent.
    {
        let mut buckets: HashMap<(bool, &str, i64, &str), Vec<usize>> = HashMap::new();
        for (row, inc) in incoming.iter().enumerate() {
            if pass1_resolved[row] {
                continue;
            }
            buckets
                .entry((
                    inc.is_pending,
                    inc.posted_date.as_str(),
                    inc.amount_cents,
                    inc.currency.as_str(),
                ))
                .or_default()
                .push(row);
        }
        let mut bucket_keys: Vec<(bool, &str, i64, &str)> = buckets.keys().copied().collect();
        bucket_keys.sort();

        for key in bucket_keys {
            let (is_pend, date, amt, curr) = key;
            let mut left_rows = buckets.remove(&key).unwrap_or_default();
            let mut right_unbound: Vec<&Transaction> = by_date_amount
                .get(&(date, amt, curr))
                .into_iter()
                .flatten()
                .copied()
                .filter(|t| {
                    t.is_pending == is_pend
                        && t.external_id.is_none()
                        && !matched_existing_ids.contains(&t.id)
                })
                .collect();
            if left_rows.is_empty() || right_unbound.is_empty() {
                continue;
            }
            left_rows.sort_by(|r1, r2| {
                let a = &incoming[*r1];
                let b = &incoming[*r2];
                a.external_id
                    .cmp(&b.external_id)
                    .then_with(|| a.raw_name.cmp(&b.raw_name))
                    .then_with(|| a.merchant_name.cmp(&b.merchant_name))
                    .then_with(|| r1.cmp(r2))
            });
            right_unbound.sort_by(|a, b| a.id.cmp(&b.id));

            let mut edges: Vec<(usize, usize, i128)> = Vec::new();
            let mut edge_is_fp: HashMap<(usize, usize), bool> = HashMap::new();
            for (i, &row) in left_rows.iter().enumerate() {
                let inc = &incoming[row];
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
                let raw_fp = compute_fingerprint(
                    account_id,
                    &inc.posted_date,
                    inc.amount_cents,
                    &inc.raw_name,
                );
                let has_merchant = !normalize_merchant(if inc.merchant_name.is_empty() {
                    &inc.raw_name
                } else {
                    &inc.merchant_name
                })
                .is_empty();
                let has_statement = !normalize_merchant(&inc.raw_name).is_empty();

                for (j, &ex) in right_unbound.iter().enumerate() {
                    let fp_hit = (has_merchant
                        && (ex.fingerprint == fp
                            || compute_fingerprint(
                                account_id,
                                &ex.posted_date,
                                ex.amount_cents,
                                &ex.merchant_name,
                            ) == fp))
                        || (has_statement
                            && (ex.fingerprint == raw_fp
                                || compute_fingerprint(
                                    account_id,
                                    &ex.posted_date,
                                    ex.amount_cents,
                                    &ex.raw_name,
                                ) == raw_fp));
                    let sim = merchant_similarity(&ex.merchant_name, &inc.merchant_name)
                        .max(merchant_similarity(&ex.raw_name, &inc.raw_name))
                        .max(merchant_similarity(&ex.merchant_name, &inc.raw_name))
                        .max(merchant_similarity(&ex.raw_name, &inc.merchant_name));
                    if fp_hit || sim >= config.min_cross_connector_similarity {
                        let weight = (if fp_hit { 10_000_000_000i128 } else { 0 })
                            + (sim * 1_000_000.0).round() as i128;
                        edges.push((i, j, weight));
                        edge_is_fp.insert((i, j), fp_hit);
                    }
                }
            }

            let matched_pairs =
                solve_max_card_max_weight_matching(left_rows.len(), right_unbound.len(), &edges);
            let forced_mask = find_forced_matching_edges(
                left_rows.len(),
                right_unbound.len(),
                &edges,
                &matched_pairs,
            );
            for ((i, j), uniquely_assigned) in matched_pairs.into_iter().zip(forced_mask) {
                let row = left_rows[i];
                let inc = &incoming[row];
                let ex = right_unbound[j];
                let fp_hit = edge_is_fp.get(&(i, j)).copied().unwrap_or(false);
                matched_existing_ids.insert(ex.id.clone());
                summary.skipped_duplicates += 1;
                let rebind_external_id = !imported.contains(&ex.id)
                    && uniquely_assigned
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
                pass1_resolved[row] = true;
            }
        }
    }

    // Pass 2a (H73): Global maximum-cardinality, maximum-weight pending-to-posted promotion
    // for all remaining unresolved posted incoming rows and remaining unmatched pending rows
    // (covering unbound pending rows after feed promotion and providers like SimpleFIN/Teller
    // that do not emit explicit `removed` lists).
    {
        let mut left_rows: Vec<(usize, String)> = incoming
            .iter()
            .enumerate()
            .filter(|(row, inc)| !pass1_resolved[*row] && !inc.is_pending)
            .map(|(row, inc)| {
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
                (row, fp)
            })
            .collect();
        left_rows.sort_by(|(r1, _), (r2, _)| {
            let a = &incoming[*r1];
            let b = &incoming[*r2];
            a.external_id
                .cmp(&b.external_id)
                .then_with(|| a.posted_date.cmp(&b.posted_date))
                .then_with(|| a.amount_cents.cmp(&b.amount_cents))
                .then_with(|| a.raw_name.cmp(&b.raw_name))
                .then_with(|| r1.cmp(r2))
        });

        let mut right_pending: Vec<&Transaction> = pending
            .iter()
            .copied()
            .filter(|ex| !matched_existing_ids.contains(&ex.id))
            .collect();
        right_pending.sort_by(|a, b| a.id.cmp(&b.id));

        if !left_rows.is_empty() && !right_pending.is_empty() {
            let mut edges: Vec<(usize, usize, i128)> = Vec::new();
            for (i, (row, _)) in left_rows.iter().enumerate() {
                let inc = &incoming[*row];
                for (j, &ex) in right_pending.iter().enumerate() {
                    if inc.currency != ex.currency {
                        continue;
                    }
                    let Some(day_diff) = days_between(&ex.posted_date, &inc.posted_date) else {
                        continue;
                    };
                    if day_diff > config.pending_date_window_days {
                        continue;
                    }
                    if !amount_matches_pending(ex.amount_cents, inc.amount_cents, config) {
                        continue;
                    }
                    let sim = merchant_similarity(&ex.merchant_name, &inc.merchant_name)
                        .max(merchant_similarity(&ex.raw_name, &inc.raw_name))
                        .max(merchant_similarity(&ex.merchant_name, &inc.raw_name))
                        .max(merchant_similarity(&ex.raw_name, &inc.merchant_name));
                    if sim < config.min_merchant_similarity {
                        continue;
                    }
                    let exact_amount_match = ex.amount_cents == inc.amount_cents;
                    let auth_date_matches = inc.authorized_date.as_deref().is_some_and(|a| {
                        a == ex.posted_date.as_str()
                            || ex.authorized_date.as_deref().is_some_and(|ea| a == ea)
                    });
                    let posted_on_or_after = inc.posted_date.as_str() >= ex.posted_date.as_str();
                    let weight: i128 = (if exact_amount_match { 1_000_000_000 } else { 0 })
                        + (if auth_date_matches { 100_000_000 } else { 0 })
                        + (if posted_on_or_after { 10_000_000 } else { 0 })
                        + ((sim * 1_000_000.0).round() as i128) * 10
                        + (config.pending_date_window_days - day_diff).max(0) as i128;
                    edges.push((i, j, weight));
                }
            }

            for (i, j) in
                solve_max_card_max_weight_matching(left_rows.len(), right_pending.len(), &edges)
            {
                let (row, ref fp) = left_rows[i];
                let ex = right_pending[j];
                matched_existing_ids.insert(ex.id.clone());
                summary.promoted_pending += 1;
                decisions_by_row[row] = Some(ReconcileDecision {
                    incoming: incoming[row].clone(),
                    action: ReconcileAction::PromotePending {
                        existing_id: ex.id.clone(),
                        fingerprint: fp.clone(),
                    },
                });
                pass1_resolved[row] = true;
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
                // Once a Monarch charge is claimed by a posted bank ID, a
                // different bank ID is a different purchase, even at the same shop.
                // Also exclude explicitly removed pending rows (H66): if Pass 1b did not
                // promote them to a posted settlement, the removal loop will delete them,
                // so a distinct incoming pending replacement must NOT skip itself as a duplicate.
                !(matched_existing_ids.contains(&t.id)
                    || (t.is_pending
                        && t.external_id
                            .as_deref()
                            .is_some_and(|id| removed_external_ids.contains(id)))
                    || (imported.contains(&t.id)
                        && t.external_id.is_some()
                        && inc.external_id.is_some()))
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
    let removed_set: HashSet<&str> = removed_external_ids
        .iter()
        .map(String::as_str)
        .filter(|s| !s.is_empty())
        .collect();
    let plan = plan_with_imports(
        account_id,
        &existing,
        incoming,
        config,
        &imported,
        &removed_set,
    );
    let now = Utc::now().to_rfc3339();

    for decision in &plan.decisions {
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
            }
            ReconcileAction::UpdateInPlace {
                existing_id,
                fingerprint,
            } => {
                // A provider can report a settled ID as pending again. Keep
                // its last settled values in case it later withdraws that ID.
                if decision.incoming.is_pending && imported.contains(existing_id) {
                    conn.prepare_cached(
                        "INSERT OR IGNORE INTO monarch_pending_history (transaction_id, posted_date, amount_cents)
                         SELECT id, posted_date, amount_cents FROM transactions WHERE id = ?1 AND account_id = ?2 AND is_pending = 0",
                    )?.execute(rusqlite::params![existing_id, account_id])?;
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
            }
            ReconcileAction::PromotePending {
                existing_id,
                fingerprint,
            } => {
                // Promote pending -> posted while strictly preserving user category_id,
                // notes, tag_ids, splits (parent_transaction_id children), is_reviewed,
                // and user_locked_category!
                conn.execute(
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
                    rusqlite::params![
                        decision.incoming.external_id,
                        decision.incoming.posted_date,
                        decision.incoming.authorized_date,
                        decision.incoming.amount_cents,
                        decision.incoming.raw_name,
                        fingerprint,
                        decision.incoming.category_hint,
                        now,
                        existing_id,
                    ],
                )?;
            }
            ReconcileAction::SkipDuplicate {
                existing_id,
                rebind_external_id,
                ..
            } => {
                if imported.contains(existing_id) {
                    if let Some(bank_id) = decision
                        .incoming
                        .external_id
                        .as_deref()
                        .filter(|s| !s.is_empty())
                    {
                        if decision.incoming.is_pending {
                            conn.prepare_cached(
                                "INSERT OR IGNORE INTO monarch_pending_history (transaction_id, posted_date, amount_cents)
                                 SELECT id, posted_date, amount_cents FROM transactions WHERE id = ?1 AND account_id = ?2 AND external_id IS NULL",
                            )?.execute(rusqlite::params![existing_id, account_id])?;
                        }
                        let bound_rows = conn.prepare_cached(
                            "UPDATE transactions SET external_id = ?1, updated_at = ?2, is_pending = ?5,
                                authorized_date = COALESCE(?6, authorized_date)
                             WHERE id = ?3 AND account_id = ?4 AND external_id IS NULL",
                        )?.execute(rusqlite::params![bank_id, now, existing_id, account_id, decision.incoming.is_pending, decision.incoming.authorized_date])?;
                        if bound_rows > 0 {
                            conn.prepare_cached(
                                "UPDATE op_log SET undone_at = ?1
                                 WHERE undone_at IS NULL AND entity_type = 'transaction'
                                   AND entity_id = ?2 AND op_kind = 'create'",
                            )?
                            .execute(rusqlite::params![now, existing_id])?;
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
                            conn.prepare_cached(
                                "UPDATE op_log SET undone_at = ?1
                                 WHERE undone_at IS NULL AND entity_type = 'transaction'
                                   AND entity_id = ?2 AND op_kind = 'create'",
                            )?
                            .execute(rusqlite::params![now, existing_id])?;
                        }
                    }
                }
            }
        }
    }

    let mut summary = plan.summary;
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

        // User switches to SimpleFIN -> different external_id, slightly different raw_name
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
