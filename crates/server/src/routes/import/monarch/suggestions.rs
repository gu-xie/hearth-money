//! Evidence for the account picker. Financial history is indexed once per
//! batch. A recommendation is not a destination until the client selects it.
use super::*;
use hearth_connectors::monarch::{monarch_asset_kind, monarch_type_hint};

#[derive(Default)]
pub(super) struct Evidence {
    linked: bool,
    purchases: HashSet<(String, i64)>,
    balances: HashSet<(String, i64)>,
}

type History = HashMap<String, HashMap<String, Evidence>>;

pub(super) fn eligible(a: &Account) -> bool {
    !a.is_hidden && a.currency.eq_ignore_ascii_case("USD")
}

struct AccountHints<'a> {
    kind: Option<AccountType>,
    asset: Option<AssetKind>,
    issuer: Option<BTreeSet<String>>,
    mask: Option<&'a str>,
}

fn account_hints<'a>(
    label: &'a str,
    details: Option<&'a BTreeSet<AccountDetails>>,
) -> AccountHints<'a> {
    let items = || details.into_iter().flatten();
    let kind_text = single(items().filter_map(|d| d.subtype.as_deref()))
        .filter(|s| monarch_type_hint(s).is_some())
        .or_else(|| single(items().filter_map(|d| d.kind.as_deref())))
        .filter(|s| monarch_type_hint(s).is_some())
        .unwrap_or(label);
    let asset = monarch_asset_kind(kind_text);
    let kind = monarch_type_hint(kind_text);
    let institution = single(items().filter_map(|d| d.institution.as_deref()));
    let issuer = institution.map(words);
    let mask = single(items().filter_map(|d| d.mask.as_deref())).or_else(|| {
        if asset.is_some() {
            return None;
        }
        label
            .split(|c: char| !c.is_ascii_digit())
            .rfind(|s| s.len() == 4)
    });
    AccountHints {
        kind,
        asset,
        issuer,
        mask,
    }
}

fn has_conflict(hints: &AccountHints<'_>, acct: &Account) -> bool {
    let bank = words(&acct.institution_name);
    hints.kind.is_some_and(|k| k != acct.account_type)
        || hints
            .issuer
            .as_ref()
            .is_some_and(|i| !i.is_empty() && !bank.is_empty() && bank.is_disjoint(i))
        || hints
            .asset
            .zip(AssetKind::from_subtype(acct.account_subtype.as_deref()))
            .is_some_and(|(a, b)| a != b)
        || hints
            .mask
            .zip(acct.mask.as_deref())
            .is_some_and(|(a, b)| a != b)
}

pub(super) fn destination_conflict(
    label: &str,
    details: Option<&BTreeSet<AccountDetails>>,
    acct: &Account,
) -> bool {
    let hints = account_hints(label, details);
    has_conflict(&hints, acct)
}

pub(super) fn history(conn: &Connection, ledger: &Ledger, sources: &Sources) -> ApiResult<History> {
    let mut result = History::new();
    let accounts: HashSet<_> = ledger
        .options
        .accounts
        .iter()
        .filter(|a| eligible(a))
        .map(|a| &a.id)
        .collect();
    if !sources.transactions.is_empty() {
        let mut days: HashMap<_, Vec<_>> = HashMap::new();
        let mut ids: HashMap<_, Vec<_>> = HashMap::new();
        let mut visible = HashSet::new();
        for t in &ledger.existing {
            if !t.is_hidden
                && t.parent_transaction_id.is_none()
                && accounts.contains(&t.account_id)
                && t.currency == "USD"
            {
                visible.insert(&t.id);
                if !t.is_pending && t.amount_cents != 0 {
                    days.entry((t.posted_date.as_str(), t.amount_cents))
                        .or_default()
                        .push(t);
                }
            }
        }
        for ((id, source), tx) in &ledger.links {
            if let Some(reference) = source.strip_prefix("id:") {
                if accounts.contains(id) && visible.contains(tx) {
                    ids.entry(reference).or_default().push(id);
                }
            }
        }
        for incoming in &sources.transactions {
            let tx = &incoming.tx;
            let label = key(&tx.account_external_id);
            if let Some(linked) = tx.external_id.as_deref().and_then(|id| ids.get(id)) {
                for &id in linked {
                    result
                        .entry(label.clone())
                        .or_default()
                        .entry(id.clone())
                        .or_default()
                        .linked = true;
                }
            }
            let slot = (tx.posted_date.as_str(), tx.amount_cents);
            if let Some(candidates) = days.get(&slot) {
                if candidates.len() <= matching::MAX_BUCKET_CANDIDATES {
                    for &t in candidates {
                        if matching::same_name(t, tx) {
                            result
                                .entry(label.clone())
                                .or_default()
                                .entry(t.account_id.clone())
                                .or_default()
                                .purchases
                                .insert((tx.posted_date.clone(), tx.amount_cents));
                        }
                    }
                }
            }
        }
    }

    // Never use a current balance as proof of identity. Compare dated,
    // nonzero observations in the user's visible accounts only.
    if !sources.balances.is_empty() {
        let mut requested: HashMap<_, HashSet<_>> = HashMap::new();
        for row in &sources.balances {
            if row.balance_cents != 0 {
                requested
                    .entry((row.as_of_date.as_str(), row.balance_cents))
                    .or_default()
                    .insert(key(&row.account_name));
            }
        }
        let account_ids: Vec<&str> = accounts.iter().map(|id| id.as_str()).collect();
        for chunk in account_ids.chunks(499) {
            let placeholders = std::iter::repeat_n("?", chunk.len())
                .collect::<Vec<_>>()
                .join(",");
            let sql = format!(
                "SELECT account_id, as_of_date, balance_cents
                 FROM account_balances
                 WHERE account_id IN ({placeholders})"
            );
            let mut stmt = conn.prepare(&sql)?;
            let mut rows = stmt.query(rusqlite::params_from_iter(chunk.iter().copied()))?;
            while let Some(r) = rows.next()? {
                let (id, date, cents): (String, String, i64) = (r.get(0)?, r.get(1)?, r.get(2)?);
                if let Some(names) = requested.get(&(date.as_str(), cents)) {
                    for name in names {
                        result
                            .entry(name.clone())
                            .or_default()
                            .entry(id.clone())
                            .or_default()
                            .balances
                            .insert((date.clone(), cents));
                    }
                }
            }
        }
    }
    Ok(result)
}

#[derive(Debug, Serialize)]
pub(super) struct Candidate {
    id: String,
    signals: Vec<&'static str>,
    transactions: usize,
    balances: usize,
    #[serde(skip)]
    rank: Rank,
    #[serde(skip)]
    conflict: bool,
}

// Ordered by corroboration, then by specificity. Equal ranks always
// require a decision, even if one account sorts earlier by name or ID.
#[derive(Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Rank {
    saved: bool,
    strong_signals: u8,
    corroborated: bool,
    linked: bool,
    exact: bool,
    suffix: bool,
    institution_and_type: bool,
    similar: bool,
    same_type: bool,
    activity: bool,
}

impl Rank {
    fn recommendable(&self) -> bool {
        self.strong_signals > 0 || self.institution_and_type || self.similar
    }
}

pub(super) struct Suggestion {
    pub target: Option<String>,
    pub reason: &'static str,
    pub suggested_id: Option<String>,
    pub candidates: Vec<Candidate>,
    pub kind: Option<AccountType>,
    pub asset: Option<AssetKind>,
}

fn words(text: &str) -> BTreeSet<String> {
    text.to_lowercase()
        .replace("american express", "amex")
        .replace("bank of america", "bofa")
        .replace("high yield savings", "hysa")
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| s.len() >= 3 && s.chars().any(char::is_alphabetic))
        .filter(|s| {
            !matches!(
                *s,
                "bank"
                    | "credit"
                    | "union"
                    | "and"
                    | "the"
                    | "account"
                    | "acct"
                    | "card"
                    | "visa"
                    | "mastercard"
                    | "debit"
                    | "checking"
                    | "savings"
                    | "saving"
                    | "cash"
                    | "investment"
                    | "brokerage"
                    | "loan"
                    | "mortgage"
                    | "joint"
                    | "personal"
                    | "household"
                    | "private"
                    | "old"
                    | "new"
                    | "former"
                    | "previous"
                    | "manual"
                    | "imported"
                    | "monarch"
                    | "import"
                    | "other"
                    | "home"
                    | "property"
                    | "vehicle"
                    | "car"
                    | "xxxx"
                    | "ending"
            )
        })
        .map(str::to_owned)
        .collect()
}

fn single<'a>(mut items: impl Iterator<Item = &'a str>) -> Option<&'a str> {
    let first = items.next()?;
    items
        .all(|item| item.eq_ignore_ascii_case(first))
        .then_some(first)
}

pub(super) fn suggest(
    ledger: &Ledger,
    label: &str,
    history: Option<&HashMap<String, Evidence>>,
    remembered: Option<&AccountAlias>,
    details: Option<&BTreeSet<AccountDetails>>,
) -> Suggestion {
    let items = || details.into_iter().flatten();
    let hints = account_hints(label, details);
    let asset = hints.asset;
    let kind = hints.kind;
    let issuer = &hints.issuer;
    let mask = hints.mask;
    let tokens = words(label);
    // A closed card can share the product name with its replacement. Require
    // identity or historical evidence before suggesting a destination.
    let closed = ["closed", "canceled", "cancelled", "retired"]
        .iter()
        .any(|s| tokens.contains(*s))
        || items().any(|d| d.closed == Some(true) || d.closed_on.is_some());
    let mut candidates = vec![];
    let mut exact_names = 0;
    for acct in &ledger.options.accounts {
        let exact = key(&acct.name) == label;
        exact_names += usize::from(exact);
        if !eligible(acct) {
            continue;
        }
        let saved = remembered.is_some_and(|r| r.target == acct.id);
        let activity = history.and_then(|h| h.get(&acct.id));
        let transactions = activity.map_or(0, |e| e.purchases.len());
        let balances = activity.map_or(0, |e| e.balances.len());
        // Repeated snapshots of an unchanged amount are only one clue.
        let varied = activity.is_some_and(|h| {
            h.balances
                .iter()
                .map(|(_, c)| c)
                .collect::<HashSet<_>>()
                .len()
                >= 2
        });
        let linked = activity.is_some_and(|h| h.linked);
        let suffix = mask.is_some() && acct.mask.as_deref() == mask;
        let bank = words(&acct.institution_name);
        let bank_match = !bank.is_empty() && bank.is_subset(issuer.as_ref().unwrap_or(&tokens));
        let name = words(&acct.name);
        let similar = !exact
            && !name.is_empty()
            && !tokens.is_empty()
            && (name.is_subset(&tokens)
                || tokens.is_subset(&name)
                || name.intersection(&tokens).count() >= 2);
        let same_type = kind == Some(acct.account_type);
        let conflict = has_conflict(&hints, acct);
        if !saved
            && !exact
            && !linked
            && !suffix
            && !similar
            && !(bank_match && same_type)
            && transactions + balances == 0
        {
            continue;
        }
        let mut signals = vec![];
        for (flag, signal) in [
            (saved, "remembered"),
            (exact, "name"),
            (linked, "linked"),
            (suffix, "mask"),
            (bank_match, "institution"),
            (similar, "similar"),
            (same_type, "type"),
            (conflict, "conflict"),
        ] {
            if flag {
                signals.push(signal);
            }
        }
        // Independent corroboration can distinguish two similarly named
        // accounts. Never use display order or the size of the ledger as a tie breaker.
        let overlap = transactions >= 2 || varied || (transactions > 0 && balances > 0);
        let rank = Rank {
            saved,
            corroborated: linked || suffix || overlap,
            strong_signals: [linked, exact, suffix, overlap]
                .into_iter()
                .map(u8::from)
                .sum(),
            linked,
            exact,
            suffix,
            institution_and_type: bank_match && same_type,
            similar,
            same_type,
            activity: transactions + balances > 0,
        };
        candidates.push(Candidate {
            id: acct.id.clone(),
            signals,
            transactions,
            balances,
            rank,
            conflict,
        });
    }
    candidates.sort_by(|a, b| b.rank.cmp(&a.rank).then_with(|| a.id.cmp(&b.id)));
    let first = candidates.first();
    let mut target = None;
    let mut suggested_id = None;
    let reason = if let Some(prior) = remembered {
        if first.is_some_and(|c| c.id == prior.target) {
            target = Some(prior.target.clone());
            "remembered"
        } else {
            "ambiguous"
        }
    } else if let Some(top) =
        first.filter(|c| c.rank.recommendable() && (!closed || c.rank.corroborated))
    {
        let ambiguous = candidates.iter().skip(1).any(|other| {
            // A duplicated name or suffix can be separated by more evidence.
            // Independent strong evidence pointing elsewhere is a conflict.
            let same_clue =
                (top.rank.suffix && other.rank.suffix) || (top.rank.exact && other.rank.exact);
            other.rank == top.rank || (other.rank.strong_signals > 0 && !same_clue)
        });
        if top.conflict || ambiguous {
            "ambiguous"
        } else if exact_names == 1 && top.signals.contains(&"name") {
            target = Some(top.id.clone());
            "name"
        } else {
            suggested_id = Some(top.id.clone());
            if top.signals.contains(&"mask") {
                "mask"
            } else if top.signals.contains(&"linked") || top.transactions >= 2 {
                "overlap"
            } else if top.balances >= 2 {
                "balance"
            } else {
                "details"
            }
        }
    } else if exact_names > 0 {
        "ambiguous"
    } else {
        target = Some("new".into());
        "new"
    };
    candidates.truncate(3);
    Suggestion {
        target,
        reason,
        suggested_id,
        candidates,
        kind,
        asset,
    }
}

// An earlier manual import may predate the bank connection. Compare only
// eligible accounts from the same owner and visibility scope. Never apply a
// merge here. The user still reviews the full reconciliation separately.
pub(super) async fn bank_match(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> ApiResult<Json<Option<Candidate>>> {
    let db = state.lock_db()?;
    let mut ledger = Ledger::load(db.conn(), &user.id)?;
    let source = ledger.account(&id)?.clone();
    if !ledger.options.manual_ids.contains(&id) {
        return Err(ApiError::bad_request(
            "Choose one of your imported accounts.",
        ));
    }
    let mut sources = Plan::manual_data(db.conn(), &ledger, &source)?;
    let hidden: HashSet<_> = ledger
        .existing
        .iter()
        .filter(|t| t.is_hidden)
        .map(|t| &t.id)
        .collect();
    sources.transactions.retain(|t| {
        !t.tx.is_pending
            && t.tx.amount_cents != 0
            && !t.original_id.as_ref().is_some_and(|id| hidden.contains(id))
    });
    ledger
        .options
        .accounts
        .retain(|bank| accounts::can_link(&source, bank));
    let history = history(db.conn(), &ledger, &sources)?;
    let label = key(&source.name);
    let metadata = BTreeSet::from([AccountDetails {
        kind: Some(source.account_type.as_str().to_string()),
        mask: source.mask,
        ..Default::default()
    }]);
    let matches = suggest(&ledger, &label, history.get(&label), None, Some(&metadata));
    let selection = matches.suggested_id.or(matches.target);
    Ok(Json(
        matches
            .candidates
            .into_iter()
            .find(|c| Some(&c.id) == selection.as_ref()),
    ))
}
