//! Reserve durable IDs across the entire batch, then exact matches, then
//! weaker candidates. An existing charge can be consumed at most once.
use super::categories::Classifier;
use super::*;
use chrono::NaiveDate;
use hearth_connectors::reconcile::{
    amount_matches_pending, compute_fingerprint, merchant_similarity, normalize_merchant,
    ReconcileConfig,
};
use uuid::Uuid;

pub(super) const MAX_BUCKET_CANDIDATES: usize = 32;
const MAX_PENDING_SCAN: usize = 64;
const MAX_NEARBY_SCAN: usize = 64;

fn pending_amount_bounds(posted_cents: i64, cfg: &ReconcileConfig) -> (i64, i64) {
    if posted_cents < 0 {
        let posted_abs = posted_cents.saturating_abs();
        let pct_floor = if cfg.tip_tolerance_pct > 0.0 {
            ((posted_abs as f64) / (1.0 + cfg.tip_tolerance_pct))
                .floor()
                .max(1.0) as i64
        } else {
            posted_abs
        };
        let mut min_abs = posted_abs
            .saturating_sub(cfg.tip_tolerance_max_cents)
            .max(pct_floor.saturating_sub(1))
            .max(1);
        while min_abs < posted_abs && !amount_matches_pending(-min_abs, posted_cents, cfg) {
            min_abs += 1;
        }
        (posted_cents, -min_abs)
    } else {
        (posted_cents, posted_cents)
    }
}

struct NormNames {
    raw_norm: String,
    merchant_norm: String,
    raw_key: String,
    merchant_key: String,
}

impl NormNames {
    fn new(raw: &str, merchant: &str) -> Self {
        Self {
            raw_norm: normalize_merchant(raw),
            merchant_norm: normalize_merchant(merchant),
            raw_key: key(raw),
            merchant_key: key(merchant),
        }
    }

    fn matches(&self, other: &NormNames) -> bool {
        let pairs = [
            (&self.raw_norm, &self.raw_key),
            (&self.merchant_norm, &self.merchant_key),
        ];
        let other_pairs = [
            (&other.raw_norm, &other.raw_key),
            (&other.merchant_norm, &other.merchant_key),
        ];
        for (a_norm, a_key) in pairs {
            for (b_norm, b_key) in other_pairs {
                if (!a_norm.is_empty() && a_norm == b_norm)
                    || (!a_key.is_empty() && a_key == b_key)
                {
                    return true;
                }
            }
        }
        false
    }
    fn exact_keys(&self) -> Vec<String> {
        let mut keys = Vec::with_capacity(4);
        for (prefix, val) in [
            ("n:", &self.raw_norm),
            ("n:", &self.merchant_norm),
            ("k:", &self.raw_key),
            ("k:", &self.merchant_key),
        ] {
            if !val.is_empty() {
                let candidate = format!("{prefix}{val}");
                if !keys.contains(&candidate) {
                    keys.push(candidate);
                }
            }
        }
        keys
    }
}

struct Candidate<'a> {
    index: usize,
    account: String,
    account_idx: usize,
    key: String,
    day: NaiveDate,
    names: NormNames,
    previous: Option<usize>,
    found: Option<(&'a Transaction, &'static str)>,
}

struct LedgerEntry<'a> {
    tx: &'a Transaction,
    names: NormNames,
}

enum Possible<'a> {
    None,
    Found(&'a Transaction, bool),
    Dense,
}

struct Index<'a> {
    account_ids: HashMap<&'a str, usize>,
    by_id: HashMap<&'a str, &'a Transaction>,
    by_day: HashMap<(usize, NaiveDate, i64), Vec<LedgerEntry<'a>>>,
    nearby_by_day: HashMap<(usize, NaiveDate, i64), Vec<&'a Transaction>>,
    by_exact: HashMap<(usize, NaiveDate, i64, String), Vec<usize>>,
    pending: HashMap<(usize, NaiveDate), Vec<LedgerEntry<'a>>>,
    identified: HashSet<&'a str>,
    used: HashSet<&'a str>,
}

impl<'a> Index<'a> {
    fn intern_account(map: &mut HashMap<&'a str, usize>, id: &'a str) -> usize {
        let next = map.len();
        *map.entry(id).or_insert(next)
    }

    fn new(ledger: &'a Ledger) -> Self {
        let mut index = Self {
            account_ids: HashMap::new(),
            by_id: HashMap::new(),
            by_day: HashMap::new(),
            nearby_by_day: HashMap::new(),
            by_exact: HashMap::new(),
            pending: HashMap::new(),
            used: HashSet::new(),
            identified: ledger
                .links
                .iter()
                .filter(|((_, k), _)| k.starts_with("id:"))
                .map(|(_, v)| v.as_str())
                .collect(),
        };
        for t in &ledger.existing {
            if t.parent_transaction_id.is_some() || t.currency != "USD" {
                continue;
            }
            index.by_id.insert(t.id.as_str(), t);
            let acct_idx = Self::intern_account(&mut index.account_ids, t.account_id.as_str());
            let parsed_day = NaiveDate::parse_from_str(&t.posted_date, "%Y-%m-%d").ok();
            if let Some(day) = parsed_day {
                let entries = index
                    .by_day
                    .entry((acct_idx, day, t.amount_cents))
                    .or_default();
                let entry_idx = entries.len();
                let names = NormNames::new(&t.raw_name, &t.merchant_name);
                for k in names.exact_keys() {
                    index
                        .by_exact
                        .entry((acct_idx, day, t.amount_cents, k))
                        .or_default()
                        .push(entry_idx);
                }
                entries.push(LedgerEntry { tx: t, names });
                if !t.is_hidden {
                    index
                        .nearby_by_day
                        .entry((acct_idx, day, t.amount_cents))
                        .or_default()
                        .push(t);
                }
                if t.is_pending {
                    index.pending.entry((acct_idx, day)).or_default().push(
                        LedgerEntry {
                            tx: t,
                            names: NormNames::new(&t.raw_name, &t.merchant_name),
                        },
                    );
                }
            }
        }
        for rows in index.pending.values_mut() {
            rows.sort_by_key(|e| e.tx.amount_cents);
        }
        index
    }

    fn eligible(&self, item: &Candidate, t: &Transaction) -> bool {
        !self.used.contains(t.id.as_str())
            && !(item.key.starts_with("id:") && self.identified.contains(t.id.as_str()))
    }

    fn exact(&self, item: &Candidate, inc: &ConnectorTransaction) -> Option<&'a Transaction> {
        let same_day = self
            .by_day
            .get(&(item.account_idx, item.day, inc.amount_cents))?;
        let mut best: Option<(usize, &'a Transaction, bool, bool)> = None;
        for k in item.names.exact_keys() {
            let Some(bucket) = self
                .by_exact
                .get(&(item.account_idx, item.day, inc.amount_cents, k))
            else {
                continue;
            };
            if bucket.len() > MAX_BUCKET_CANDIDATES {
                return None;
            }
            for &entry_idx in bucket {
                let e = &same_day[entry_idx];
                if !self.eligible(item, e.tx) {
                    continue;
                }
                let rank = (
                    e.tx.is_pending,
                    e.names.raw_key != item.names.raw_key,
                    entry_idx,
                );
                if best.is_none_or(|(b_idx, _, b_pend, b_raw)| rank < (b_pend, b_raw, b_idx)) {
                    best = Some((entry_idx, e.tx, rank.0, rank.1));
                }
            }
        }
        best.map(|(_, tx, _, _)| tx)
    }

    fn possible(&self, item: &Candidate, inc: &ConnectorTransaction) -> Possible<'a> {
        let mut candidates = Vec::new();
        let mut scanned = 0usize;
        for diff in -3..=3 {
            let Some(day) = item.day.checked_add_signed(chrono::Duration::days(diff)) else {
                continue;
            };
            if let Some(rows) = self
                .by_day
                .get(&(item.account_idx, day, inc.amount_cents))
            {
                if rows.len() > MAX_BUCKET_CANDIDATES {
                    return Possible::Dense;
                }
                for e in rows {
                    if !self.eligible(item, e.tx) {
                        continue;
                    }
                    scanned += 1;
                    if scanned > MAX_BUCKET_CANDIDATES * 2 {
                        return Possible::Dense;
                    }
                    let score = similarity_fast(e, &item.names, inc);
                    if score >= if diff == 0 { 0.70 } else { 0.85 } {
                        candidates.push((e.tx, score, diff.abs()));
                    }
                }
            }
        }
        let cfg = ReconcileConfig::default();
        let window = cfg.pending_date_window_days;
        let (min_cents, max_cents) = pending_amount_bounds(inc.amount_cents, &cfg);
        let mut pending_scanned = 0usize;
        let mut pending_eligible = 0usize;
        for diff in -window..=window {
            let Some(day) = item.day.checked_add_signed(chrono::Duration::days(diff)) else {
                continue;
            };
            let Some(rows) = self.pending.get(&(item.account_idx, day)) else {
                continue;
            };
            let start = rows.partition_point(|e| e.tx.amount_cents < min_cents);
            for e in &rows[start..] {
                if e.tx.amount_cents > max_cents {
                    break;
                }
                pending_scanned += 1;
                if pending_scanned > MAX_PENDING_SCAN {
                    return Possible::Dense;
                }
                if !self.eligible(item, e.tx)
                    || !amount_matches_pending(e.tx.amount_cents, inc.amount_cents, &cfg)
                {
                    continue;
                }
                pending_eligible += 1;
                if pending_eligible > MAX_BUCKET_CANDIDATES {
                    return Possible::Dense;
                }
                let score = similarity_fast(e, &item.names, inc);
                if score >= cfg.min_merchant_similarity {
                    candidates.push((e.tx, score, diff.abs()));
                }
            }
        }
        let unique = candidates
            .first()
            .is_some_and(|first| candidates.iter().all(|c| c.0.id == first.0.id));
        match candidates
            .into_iter()
            .max_by(|a, b| a.1.total_cmp(&b.1).then(b.2.cmp(&a.2)))
            .map(|(t, _, _)| (t, unique))
        {
            Some((t, u)) => Possible::Found(t, u),
            None => Possible::None,
        }
    }

    // Renamed merchants sometimes share no text with a bank statement. An
    // amount and date alone are never enough to automatically link the rows.
    fn nearby(&self, item: &Candidate, cents: i64) -> Vec<&'a Transaction> {
        if self.nearby_by_day.is_empty() {
            return Vec::new();
        }
        let mut options = Vec::new();
        let mut examined = 0usize;
        for offset in [0, -1, 1, -2, 2, -3, 3, -4, 4, -5, 5, -6, 6, -7, 7] {
            let Some(day) = item.day.checked_add_signed(chrono::Duration::days(offset)) else {
                continue;
            };
            if let Some(entries) = self.nearby_by_day.get(&(item.account_idx, day, cents)) {
                for &tx in entries {
                    examined += 1;
                    if self.eligible(item, tx) {
                        options.push(tx);
                        if options.len() == 6 {
                            return options;
                        }
                    }
                    if examined >= MAX_NEARBY_SCAN {
                        return options;
                    }
                }
            }
        }
        options
    }

    fn nearby_pending(
        &self,
        item: &Candidate,
        cents: i64,
        limit: usize,
        exclude: &HashSet<&str>,
    ) -> Vec<&'a Transaction> {
        if limit == 0 || self.pending.is_empty() {
            return Vec::new();
        }
        let cfg = ReconcileConfig::default();
        let window = cfg.pending_date_window_days;
        let (min_cents, max_cents) = pending_amount_bounds(cents, &cfg);
        let mut options = Vec::new();
        let mut examined = 0usize;
        for abs_offset in 0..=window {
            let offsets: [Option<i64>; 2] = if abs_offset == 0 {
                [Some(0), None]
            } else {
                [Some(-abs_offset), Some(abs_offset)]
            };
            for offset in offsets.into_iter().flatten() {
                let Some(day) = item.day.checked_add_signed(chrono::Duration::days(offset)) else {
                    continue;
                };
                let Some(rows) = self.pending.get(&(item.account_idx, day)) else {
                    continue;
                };
                let start = rows.partition_point(|e| e.tx.amount_cents < min_cents);
                for e in &rows[start..] {
                    if e.tx.amount_cents > max_cents {
                        break;
                    }
                    examined += 1;
                    if !e.tx.is_hidden
                        && !exclude.contains(e.tx.id.as_str())
                        && self.eligible(item, e.tx)
                        && amount_matches_pending(e.tx.amount_cents, cents, &cfg)
                    {
                        options.push(e.tx);
                        if options.len() >= limit {
                            return options;
                        }
                    }
                    if examined >= MAX_PENDING_SCAN {
                        return options;
                    }
                }
            }
        }
        options
    }
}

// Nearby options and accepted comparisons use the same revision. A saved
// explicit pick or manual merge must be rechecked after settlement or any edit
// to either the target or the manual source transaction.
fn bind_comparison(
    matched: &mut MatchedRow,
    tx: Option<&Transaction>,
    original: Option<&Transaction>,
    ledger: &Ledger,
    reason: &str,
) -> ApiResult<()> {
    let source_state = original.map(|old| {
        let mut children: Vec<_> = ledger
            .existing
            .iter()
            .filter(|c| c.parent_transaction_id.as_deref() == Some(old.id.as_str()))
            .map(|c| {
                (
                    c.id.as_str(),
                    c.posted_date.as_str(),
                    c.amount_cents,
                    c.category_id.as_deref(),
                    c.notes.as_str(),
                    &c.tag_ids,
                )
            })
            .collect();
        children.sort_by_key(|c| c.0);
        let peer = old.transfer_pair_id.as_deref().and_then(|pid| {
            ledger.existing.iter().find(|p| p.id == pid).map(|p| {
                (
                    p.id.as_str(),
                    p.account_id.as_str(),
                    p.amount_cents,
                    p.is_transfer,
                    p.transfer_pair_id.as_deref(),
                )
            })
        });
        (
            old.id.as_str(),
            old.category_id.as_deref(),
            old.is_reviewed,
            old.user_locked_category,
            old.is_hidden,
            old.is_pending,
            old.notes.as_str(),
            &old.tag_ids,
            old.amount_cents,
            old.posted_date.as_str(),
            old.merchant_name.as_str(),
            old.is_transfer,
            old.transfer_pair_id.as_deref(),
            children,
            peer,
        )
    });
    matched.revision = Some(hex::encode(Sha256::digest(serde_json::to_vec(&(
        &*matched,
        tx.map(|t| (t.is_pending, protected(t, ledger))),
        source_state,
        reason,
    ))?)));
    Ok(())
}

fn comparison(tx: &Transaction, classifier: &Classifier<'_>, ledger: &Ledger) -> MatchedRow {
    MatchedRow {
        id: tx.id.clone(),
        revision: None,
        date: tx.posted_date.clone(),
        merchant: tx.merchant_name.clone(),
        amount_cents: tx.amount_cents,
        category: classifier.name(tx),
        merchant_from_statement: ledger.statement_merchants.contains(&tx.id),
    }
}

pub(super) fn same_name(t: &Transaction, inc: &ConnectorTransaction) -> bool {
    [&t.raw_name, &t.merchant_name].iter().any(|a| {
        [&inc.raw_name, &inc.merchant_name].iter().any(|b| {
            let norm = normalize_merchant(a);
            (!norm.is_empty() && norm == normalize_merchant(b))
                || (!a.is_empty() && key(a) == key(b))
        })
    })
}

fn similarity_fast(entry: &LedgerEntry<'_>, inc_names: &NormNames, inc: &ConnectorTransaction) -> f64 {
    if entry.names.matches(inc_names) {
        return 1.0;
    }
    let mut best = 0.0_f64;
    let firsts = [
        (&entry.tx.merchant_name, &entry.names.merchant_norm),
        (&entry.tx.raw_name, &entry.names.raw_norm),
    ];
    let seconds = [
        (&inc.merchant_name, &inc_names.merchant_norm),
        (&inc.raw_name, &inc_names.raw_norm),
    ];
    for (first, first_norm) in firsts {
        if first_norm.is_empty() {
            continue;
        }
        for (second, second_norm) in seconds {
            if second_norm.is_empty() || first.len().max(second.len()) > 256 {
                continue;
            }
            best = best.max(merchant_similarity(first, second));
        }
    }
    best
}

fn new_transaction(account: &str, inc: &ConnectorTransaction) -> Transaction {
    let now = Utc::now().to_rfc3339();
    Transaction {
        id: format!("tx-{}", Uuid::new_v4()),
        account_id: account.into(),
        external_id: None,
        fingerprint: compute_fingerprint(
            account,
            &inc.posted_date,
            inc.amount_cents,
            &inc.merchant_name,
        ),
        posted_date: inc.posted_date.clone(),
        authorized_date: None,
        amount_cents: inc.amount_cents,
        currency: inc.currency.clone(),
        raw_name: inc.raw_name.clone(),
        merchant_name: inc.merchant_name.clone(),
        category_id: None,
        notes: inc.notes.clone().unwrap_or_default(),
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
        provider_category: inc.category_hint.clone(),
        payment_channel: None,
        user_locked_category: false,
        tag_ids: vec![],
        created_at: now.clone(),
        updated_at: now,
    }
}

fn protected(tx: &Transaction, ledger: &Ledger) -> bool {
    tx.user_locked_category
        || tx.is_reviewed
        || tx.is_hidden
        || tx.transfer_pair_id.is_some()
        || ledger.split_totals.contains_key(&tx.id)
}

// Structural edits may move only onto an editable, settled bank entry with
// the same signed total. The existing bank ID and posting date always survive.
fn history_decision(
    old: &Transaction,
    bank: &Transaction,
    ledger: &Ledger,
    index: &Index<'_>,
) -> Option<&'static str> {
    if old.external_id.is_some() || bank.is_hidden {
        return Some("protected_source");
    }
    let editable = !protected(bank, ledger)
        && !bank.is_pending
        && !old.is_pending
        && bank.amount_cents == old.amount_cents
        && bank.currency == old.currency;
    if let Some(total) = ledger.split_totals.get(&old.id) {
        return Some(
            if editable
                && old.is_hidden
                && old.transfer_pair_id.is_none()
                && *total == i128::from(old.amount_cents)
            {
                "split_source"
            } else {
                "protected_source"
            },
        );
    }
    if old.is_hidden {
        return Some("protected_source");
    }
    if let Some(peer_id) = old.transfer_pair_id.as_deref() {
        return Some(
            if editable
                && old.is_transfer
                && index.by_id.get(peer_id).is_some_and(|peer| {
                    peer.transfer_pair_id.as_deref() == Some(&old.id)
                        && peer.is_transfer
                        && peer.account_id != bank.account_id
                        && peer.account_id != old.account_id
                        && peer.currency == old.currency
                        && peer.amount_cents.checked_neg() == Some(old.amount_cents)
                })
            {
                "transfer_source"
            } else {
                "protected_source"
            },
        );
    }
    if old.is_reviewed || old.user_locked_category {
        return Some(if protected(bank, ledger) || old.category_id.is_none() {
            "bank_category"
        } else {
            "reviewed_source"
        });
    }
    None
}

fn legacy_base(tx: &ConnectorTransaction) -> String {
    format!(
        "row:{}:{}:{}",
        tx.posted_date,
        tx.amount_cents,
        hex::encode(Sha256::digest(key(&tx.raw_name).as_bytes()))
    )
}

impl Plan {
    /// Old and new exports of the same date range can coexist in one batch.
    /// Supply the modern key to matching, ID-less occurrences in other files.
    /// Never collapse two different IDs or two identical rows in one file.
    fn identified_occurrences<'a>(
        &self,
        sources: &'a [Incoming],
        omitted: &BTreeSet<usize>,
    ) -> HashMap<(String, String), Vec<(usize, &'a str)>> {
        let mut identified: HashMap<_, Vec<_>> = HashMap::new();
        if !sources.iter().any(|r| r.tx.external_id.is_none()) {
            return identified;
        }
        let mut seen = HashSet::new();
        for (i, row) in sources.iter().enumerate() {
            if omitted.contains(&i) {
                continue;
            }
            let tx = &row.tx;
            let Some(reference) = tx.external_id.as_deref() else {
                continue;
            };
            let Some((idx, account)) = self.destinations.get(&key(&tx.account_external_id)) else {
                continue;
            };
            if self.preview.accounts[*idx]
                .before
                .as_ref()
                .is_some_and(|cutoff| tx.posted_date >= *cutoff)
                || !seen.insert((account, reference))
            {
                continue;
            }
            identified
                .entry((account.clone(), legacy_base(tx)))
                .or_default()
                .push((row.file, reference));
        }
        identified
    }

    pub(super) fn plan_transactions(
        &mut self,
        conn: &Connection,
        ledger: &Ledger,
        input: &MigrationInput,
        sources: Vec<Incoming>,
    ) -> ApiResult<()> {
        if sources.is_empty() {
            return Ok(());
        }
        let mut index = Index::new(ledger);
        let classifier = Classifier::new(conn, ledger, input)?;
        let mut occurrences: HashMap<_, usize> = HashMap::new();
        let identified = self.identified_occurrences(&sources, &input.omitted_rows);
        let mut legacy_keys: HashMap<_, Vec<_>> = HashMap::new();
        let mut seen = HashMap::new();
        let mut candidates = Vec::new();
        let mut known_tags: HashMap<_, _> = ledger
            .tag_names
            .iter()
            .map(|(id, name)| (key(name), id.clone()))
            .collect();
        let mut original_keys = HashMap::new();
        if input.attach.is_some() {
            for ((_, k), tx) in &ledger.links {
                let entry = original_keys.entry(tx.as_str()).or_insert(k);
                if k < *entry {
                    *entry = k;
                }
            }
        }
        for (i, incoming) in sources.iter().enumerate() {
            let inc = &incoming.tx;
            let source = inc.category_hint.as_deref().unwrap_or_default();
            let mut row = Row {
                row_index: i,
                posted_date: inc.posted_date.clone(),
                merchant_name: inc.merchant_name.clone(),
                amount_cents: inc.amount_cents,
                tags: inc.tags.clone(),
                account_name: inc.account_external_id.clone(),
                category_name: source.into(),
                source_category: source.into(),
                merchant_from_statement: incoming.merchant_from_statement,
                status: "excluded",
                reason: "account",
                ..Default::default()
            };
            let Some((acct_idx, id)) = self.destinations.get(&key(&inc.account_external_id)) else {
                self.preview.summary.excluded_rows += 1;
                self.preview.rows.push(row);
                continue;
            };
            let account = &mut self.preview.accounts[*acct_idx];
            row.account_name = account.name.clone();
            if account
                .before
                .as_ref()
                .is_some_and(|d| inc.posted_date >= *d)
            {
                row.reason = "cutoff";
                account.excluded_rows += 1;
                self.preview.summary.excluded_rows += 1;
                self.preview.rows.push(row);
                continue;
            }
            if input.omitted_rows.contains(&i) {
                if inc.external_id.is_none() {
                    // Preserve occurrence numbers for later identical rows.
                    *occurrences
                        .entry((
                            id,
                            incoming.file,
                            key(&inc.account_external_id),
                            legacy_base(inc),
                        ))
                        .or_default() += 1;
                }
                row.reason = "omitted";
                account.excluded_rows += 1;
                self.preview.summary.excluded_rows += 1;
                self.preview.rows.push(row);
                continue;
            }
            *self.preview.categories.entry(source.into()).or_default() += 1;
            // In old exports with no ID the occurrence within each file
            // distinguishes two identical purchases from two copies of a file.
            let (source_key, previous) = if let Some(original) = incoming.original_id.as_deref() {
                (
                    original_keys
                        .get(original)
                        .map(|k| (*k).clone())
                        .unwrap_or_else(|| format!("manual:{original}")),
                    None,
                )
            } else if let Some(ext) = &inc.external_id {
                (format!("id:{ext}"), None)
            } else {
                let base = legacy_base(inc);
                let n = occurrences
                    .entry((
                        id,
                        incoming.file,
                        key(&inc.account_external_id),
                        base.clone(),
                    ))
                    .or_default();
                *n += 1;
                let previous = seen.get(&(id, format!("{base}:1"))).copied();
                let legacy = format!("{base}:{n}");
                if let Some((_, reference)) = identified
                    .get(&(id.clone(), base))
                    .and_then(|v| v.get(*n - 1))
                    .filter(|(file, _)| *file != incoming.file)
                {
                    let k = format!("id:{reference}");
                    let index = seen.get(&(id, k.clone())).copied().unwrap_or(i);
                    legacy_keys.entry(index).or_default().push(legacy.clone());
                    seen.insert((id, legacy), index);
                    (k, None)
                } else {
                    (legacy, previous)
                }
            };
            if let Some(&prior) = seen.get(&(id, source_key.clone())) {
                let earlier: &Incoming = &sources[prior];
                row.status = "repeated";
                row.reason = "file";
                if earlier.tx.posted_date != inc.posted_date
                    || earlier.tx.amount_cents != inc.amount_cents
                {
                    self.preview.warnings.push(format!(
                        "Transaction {} repeats an ID with different values. Kept the first row.",
                        i + 1
                    ));
                }
                self.preview.summary.repeated_rows += 1;
                account.matched_rows += 1;
                self.preview.rows.push(row);
                continue;
            }
            seen.insert((id, source_key.clone()), i);
            let durable = ledger
                .links
                .get(&(id.clone(), source_key.clone()))
                .and_then(|tx| index.by_id.get(tx.as_str()))
                .copied()
                .filter(|t| t.account_id == *id);
            if let Some(t) = durable {
                if !index.used.insert(&t.id) {
                    if let Some(decision) = input.resolutions.get(&i) {
                        if decision.action == Resolution::Separate || decision.match_id != t.id {
                            let original = incoming
                                .original_id
                                .as_deref()
                                .and_then(|oid| index.by_id.get(oid).copied());
                            let mut matched = comparison(t, &classifier, ledger);
                            bind_comparison(
                                &mut matched,
                                Some(t),
                                original,
                                ledger,
                                "saved_changed",
                            )?;
                            row.matched = Some(matched);
                            row.reason = "saved_changed";
                            row.resolution = None;
                            row.status = "review";
                            self.preview.summary.needs_review += 1;
                            self.preview.rows.push(row);
                            continue;
                        }
                    }
                    row.status = "repeated";
                    row.reason = "file";
                    self.preview.summary.repeated_rows += 1;
                    account.matched_rows += 1;
                    self.preview.rows.push(row);
                    continue;
                }
            }
            let account_idx = index
                .account_ids
                .get(id.as_str())
                .copied()
                .unwrap_or(usize::MAX);
            candidates.push(Candidate {
                index: i,
                account: id.clone(),
                account_idx,
                key: source_key,
                previous,
                day: NaiveDate::parse_from_str(&inc.posted_date, "%Y-%m-%d")
                    .map_err(|_| ApiError::bad_request("Invalid transaction date."))?,
                names: NormNames::new(&inc.raw_name, &inc.merchant_name),
                found: durable.map(|t| (t, "saved")),
            });
            self.preview.rows.push(row);
        }

        for item in &mut candidates {
            if item.found.is_some() {
                continue;
            }
            if let Some(tx) = index.exact(item, &sources[item.index].tx) {
                index.used.insert(&tx.id);
                item.found = Some((tx, "exact"));
            }
        }
        // Count possible contenders before a choice reserves a bank entry.
        // A one-sided unique match isn't safe for bulk handling if another
        // incoming payment could also claim that entry.
        let mut contenders: HashMap<&str, usize> = HashMap::new();
        if !index.by_day.is_empty() {
            for item in candidates.iter().filter(|item| item.found.is_none()) {
                let cents = sources[item.index].tx.amount_cents;
                for diff in -3..=3 {
                    let Some(day) = item.day.checked_add_signed(chrono::Duration::days(diff))
                    else {
                        continue;
                    };
                    if let Some(rows) = index.by_day.get(&(item.account_idx, day, cents)) {
                        if rows.len() > MAX_BUCKET_CANDIDATES {
                            continue;
                        }
                        for e in rows.iter().filter(|e| index.eligible(item, e.tx)) {
                            *contenders.entry(e.tx.id.as_str()).or_default() += 1;
                        }
                    }
                }
            }
        }
        let mut write_by_row: HashMap<usize, usize> = HashMap::new();
        for item in candidates {
            let i = item.index;
            let incoming = &sources[i];
            let inc = &incoming.tx;
            let original = incoming
                .original_id
                .as_deref()
                .map(|id| {
                    index.by_id.get(id).copied().ok_or_else(|| {
                        ApiError::bad_request("This historical transaction cannot be moved.")
                    })
                })
                .transpose()?;
            let mut row = std::mem::take(&mut self.preview.rows[i]);
            let source_idx = self.destinations[&key(&inc.account_external_id)].0;
            let mut found = item.found.map(|(t, _)| t);
            let mut reason = item.found.map(|(_, why)| why).unwrap_or("new");
            let mut review = false;
            if found.is_none() {
                match index.possible(&item, inc) {
                    Possible::Found(t, unique) => {
                        let base_eligible = unique
                            && contenders.get(t.id.as_str()) == Some(&1)
                            && original.is_none()
                            && !t.is_pending
                            && inc.amount_cents == t.amount_cents;
                        row.bulk_eligible = base_eligible && !protected(t, ledger);
                        // Reviewed, category-locked, or transfer-paired bank entries preserve
                        // existing category, review status, non-empty notes, existing tags, and
                        // transfer links on match (`categories.rs:preserve`, though blank notes
                        // and import/session tags may still attach). Statement-only privacy
                        // exclusion is enforced separately via `merchant_from_statement`.
                        row.decision_eligible = base_eligible
                            && !t.is_hidden
                            && !ledger.split_totals.contains_key(&t.id);
                        found = Some(t);
                        reason = "possible";
                        review = true;
                    }
                    Possible::Dense => {
                        row.bulk_eligible = false;
                        row.decision_eligible = false;
                        reason = "ambiguous";
                        review = true;
                    }
                    Possible::None => {
                        if let Some(previous) = item.previous {
                            let prev = &sources[previous].tx;
                            row.matched = Some(MatchedRow {
                                id: format!("row-{previous}"),
                                revision: None,
                                date: prev.posted_date.clone(),
                                merchant: prev.merchant_name.clone(),
                                amount_cents: prev.amount_cents,
                                category: prev.category_hint.clone(),
                                merchant_from_statement: sources[previous].merchant_from_statement,
                            });
                            reason = "identical";
                            review = true;
                        }
                    }
                }
            }
            let decision = input.resolutions.get(&i);
            if found.is_none() && (!review || reason == "ambiguous") && original.is_none() {
                let mut nearby = index.nearby(&item, inc.amount_cents);
                if reason == "ambiguous" && nearby.len() < 6 {
                    let existing_ids: HashSet<&str> =
                        nearby.iter().map(|t| t.id.as_str()).collect();
                    nearby.extend(index.nearby_pending(
                        &item,
                        inc.amount_cents,
                        6 - nearby.len(),
                        &existing_ids,
                    ));
                }
                for t in &nearby {
                    let mut option = comparison(t, &classifier, ledger);
                    bind_comparison(&mut option, Some(t), original, ledger, "picked")?;
                    row.nearby.push(option);
                }
                if let Some(choice) = decision.filter(|d| d.action == Resolution::Pick) {
                    found = nearby.into_iter().find(|t| t.id == choice.match_id);
                    if found.is_some() {
                        reason = "picked";
                        review = false;
                        row.resolution = Some(Resolution::Pick);
                    }
                }
            }
            if let Some(t) = found {
                row.matched = Some(comparison(t, &classifier, ledger));
                if reason == "saved"
                    && (inc.amount_cents != t.amount_cents || inc.posted_date != t.posted_date)
                {
                    reason = "saved_changed";
                }
                if let Some(choice) =
                    original.and_then(|old| history_decision(old, t, ledger, &index))
                {
                    review = true;
                    reason = choice;
                }
            }
            let is_durable_link = matches!(reason, "saved" | "saved_changed");
            let linked_conflict = is_durable_link
                && decision.is_some_and(|d| {
                    d.action == Resolution::Separate
                        || row.matched.as_ref().is_none_or(|m| m.id != d.match_id)
                });
            if let Some(matched) = &mut row.matched {
                // Bind a long-lived draft decision to the comparison the user
                // saw, including the manual source transaction on a merge.
                if !is_durable_link || linked_conflict {
                    bind_comparison(matched, found, original, ledger, reason)?;
                }
            }
            if linked_conflict {
                row.reason = "saved_changed";
                row.resolution = None;
                row.status = "review";
                self.preview.summary.needs_review += 1;
                self.preview.rows[i] = row;
                continue;
            }
            if !is_durable_link
                && decision.is_some_and(|d| {
                    d.match_revision.as_ref().is_some_and(|expected| {
                        row.matched.as_ref().and_then(|m| m.revision.as_ref()) != Some(expected)
                    }) || (d.action == Resolution::Pick && reason != "picked")
                        || (d.action == Resolution::Match && row.matched.is_none())
                })
            {
                row.reason = "unavailable";
                row.resolution = None;
                row.status = "review";
                self.preview.summary.needs_review += 1;
                self.preview.rows[i] = row;
                continue;
            }
            // Exact statement matches default to one transaction, but allow
            // a user to distinguish two real purchases before the first link.
            if review || (reason == "exact" && input.resolutions.contains_key(&i)) {
                let decision = input.resolutions.get(&i).filter(|d| {
                    row.matched.as_ref().is_some_and(|m| m.id == d.match_id)
                        || (reason == "ambiguous" && d.action == Resolution::Separate)
                });
                row.resolution = decision.map(|d| d.action);
                match row.resolution {
                    Some(Resolution::Separate) => found = None,
                    Some(Resolution::Match) if reason == "identical" => {
                        if let Some(w) = item.previous.and_then(|prev| write_by_row.get(&prev)) {
                            self.writes[*w].extra_keys.push(item.key);
                            row.status = "repeated";
                            row.reason = reason;
                            self.preview.summary.repeated_rows += 1;
                            self.preview.accounts[source_idx].matched_rows += 1;
                            self.preview.rows[i] = row;
                            continue;
                        }
                        row.status = "review";
                        row.reason = reason;
                        row.resolution = None;
                        self.preview.summary.needs_review += 1;
                        self.preview.rows[i] = row;
                        continue;
                    }
                    Some(Resolution::Match) if reason != "protected_source" => {}
                    _ => {
                        if let Some(tx) = found {
                            index.used.insert(&tx.id);
                        }
                        row.status = "review";
                        row.reason = reason;
                        self.preview.summary.needs_review += 1;
                        self.preview.rows[i] = row;
                        continue;
                    }
                }
            }
            row.reason = reason;
            if let Some(t) = found {
                index.used.insert(&t.id);
                row.status = if t.is_pending { "pending" } else { "matched" };
                self.preview.summary.pending_rows += usize::from(t.is_pending);
                self.preview.summary.matched_rows += 1;
                self.preview.accounts[source_idx].matched_rows += 1;
            } else {
                row.status = "new";
                self.preview.summary.new_rows += 1;
                self.preview.accounts[source_idx].new_rows += 1;
            }
            let mut tx = found
                .or(original)
                .cloned()
                .unwrap_or_else(|| new_transaction(&item.account, inc));
            let confirmed_merge = match (row.resolution, reason) {
                (Some(Resolution::Match), "reviewed_source" | "bank_category") => {
                    Some(HistoryMerge::Category)
                }
                (Some(Resolution::Match), "split_source") => Some(HistoryMerge::Split),
                (Some(Resolution::Match), "transfer_source") => Some(HistoryMerge::Transfer),
                _ => None,
            };
            if confirmed_merge.is_some() && reason != "bank_category" {
                if let Some(original) = original {
                    if tx.category_id != original.category_id {
                        self.preview.summary.recategorized += 1;
                        categories::clear_prediction(&mut tx);
                    }
                    tx.category_id.clone_from(&original.category_id);
                    tx.is_transfer = original.is_transfer;
                    tx.transfer_pair_id.clone_from(&original.transfer_pair_id);
                    tx.user_locked_category = original.user_locked_category;
                    tx.is_reviewed = original.is_reviewed;
                }
            }
            if found.is_none() && original.is_some() {
                tx.account_id.clone_from(&item.account);
                tx.fingerprint = compute_fingerprint(
                    &item.account,
                    &tx.posted_date,
                    tx.amount_cents,
                    &tx.merchant_name,
                );
            }
            if found.is_none() && original.is_none() && !tx.notes.trim().is_empty() {
                self.preview.summary.notes_added += 1;
            } else if found.is_some() && !tx.is_hidden {
                if let Some(note) = inc.notes.as_deref().filter(|s| !s.trim().is_empty()) {
                    if tx.notes.trim().is_empty() {
                        tx.notes = note.to_string();
                        self.preview.summary.notes_added += 1;
                    } else if original.is_some() && tx.notes != note {
                        tx.notes.push('\n');
                        tx.notes.push_str(note);
                        self.preview.summary.notes_added += 1;
                    }
                }
            }
            let mut new_tags = Vec::new();
            // A merge moves existing household tags even when the preceding
            // CSV preview was configured to omit new tags.
            if !tx.is_hidden && (!input.skip_tags || original.is_some()) {
                for tag in &inc.tags {
                    let id = known_tags.entry(key(tag)).or_insert_with(|| {
                        let id = format!("tag-{}", Uuid::new_v4());
                        self.create_tags.insert(id.clone(), tag.clone());
                        id
                    });
                    if !tx.tag_ids.contains(id) {
                        new_tags.push(id.clone());
                        tx.tag_ids.push(id.clone());
                        self.preview.summary.tags_added += 1;
                    }
                }
            }
            if !tx.is_hidden && confirmed_merge != Some(HistoryMerge::Split) {
                if let Some(batch_tag) = self.session_tag.as_deref() {
                    let batch_key = key(batch_tag);
                    let id = known_tags.entry(batch_key.clone()).or_insert_with(|| {
                        let id = format!("tag-{}", Uuid::new_v4());
                        self.create_tags.insert(id.clone(), batch_tag.to_string());
                        id
                    });
                    self.session_tag_id = Some(id.clone());
                    if !tx.tag_ids.contains(id) {
                        new_tags.push(id.clone());
                        tx.tag_ids.push(id.clone());
                        self.preview.summary.tags_added += 1;
                    }
                    if !row.tags.iter().any(|t| key(t) == batch_key) {
                        row.tags.push(batch_tag.to_string());
                    }
                }
            }
            if confirmed_merge == Some(HistoryMerge::Split) {
                tx.is_hidden = true;
                tx.is_reviewed = true;
            }
            let preserve = protected(&tx, ledger)
                || confirmed_merge.is_some()
                || (original.is_some() && found.is_none());
            classifier.categorize(self, &mut tx, &mut row, found.is_some(), preserve)?;
            let changed = found.is_some_and(|t| *t != tx);
            self.preview.summary.updated_rows += usize::from(changed);
            self.preview.summary.linked_rows += usize::from(
                found.is_some()
                    && !ledger
                        .links
                        .contains_key(&(item.account.clone(), item.key.clone())),
            );
            self.preview.rows[i] = row;
            write_by_row.insert(i, self.writes.len());
            self.writes.push(Write {
                pending_history: (tx.is_pending && !inc.is_pending)
                    .then(|| (inc.posted_date.clone(), inc.amount_cents)),
                tx,
                insert: found.is_none() && original.is_none(),
                changed,
                merchant_from_statement: incoming.merchant_from_statement,
                source_key: item.key,
                original_id: incoming.original_id.clone(),
                confirmed_merge,
                new_tags,
                extra_keys: legacy_keys.remove(&i).unwrap_or_default(),
            });
        }
        self.preview.created_categories = self
            .create_categories
            .values()
            .map(|c| c.name.clone())
            .collect();
        // The database IDs are random. The preview and its revision must be stable.
        self.preview.created_tags = self.create_tags.values().cloned().collect();
        self.preview.created_tags.sort();
        if !self.create_categories.is_empty() || !self.create_tags.is_empty() {
            let categories: HashSet<_> = self.create_categories.values().map(|c| &c.id).collect();
            let shared_names = self.writes.iter().any(|write| {
                self.targets[&write.tx.account_id].account.visibility == AccountVisibility::Private
                    && (write
                        .tx
                        .category_id
                        .as_ref()
                        .is_some_and(|id| categories.contains(id))
                        || write
                            .new_tags
                            .iter()
                            .any(|id| self.create_tags.contains_key(id)))
            });
            if shared_names {
                self.preview.warnings.insert(0, "New category and tag names are visible to your household, even for private accounts. To keep names private, map categories to existing ones or leave them for review, and turn off Monarch tags.".into());
            }
        }
        self.pair_transfers();
        if input.mark_categorized_reviewed {
            for write in &mut self.writes {
                if write.insert && !write.tx.is_pending && write.tx.category_id.is_some() {
                    write.tx.is_reviewed = true;
                    self.preview.summary.marked_reviewed += 1;
                }
            }
        }
        Ok(())
    }
}
