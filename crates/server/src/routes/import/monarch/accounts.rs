use super::*;
use chrono::NaiveDate;
use hearth_connectors::monarch::infer_monarch_account_type;
use uuid::Uuid;

impl AccountPlan {
    pub(super) fn has_history(&self) -> bool {
        self.transactions > self.excluded_rows || (self.balances > 0 && !self.skip_balances)
    }
}

struct SourceSummary {
    name: String,
    first: String,
    last: String,
    last_tx: Option<String>,
    transactions: usize,
    balances: usize,
    latest: Option<(String, i64)>,
    has_positive_balance: bool,
    has_negative_balance: bool,
}

#[derive(Debug, Serialize)]
pub(super) struct Metadata {
    institution: Option<String>,
    kind: Option<String>,
    subtype: Option<String>,
    status: &'static str,
    closed_on: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    suggested_closed_on: Option<String>,
    closed_label: bool,
    ended_early: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    transactions_ended_early: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    inactivity_window: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_transaction_date: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    has_positive_balance: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    has_negative_balance: bool,
}

fn classify_inactivity_window(days: i64) -> Option<&'static str> {
    if days >= 365 {
        Some("over_year")
    } else if days >= 180 {
        Some("extended")
    } else if days >= 90 {
        Some("quarter")
    } else {
        None
    }
}

fn metadata(
    group: &SourceSummary,
    details: Option<&BTreeSet<AccountDetails>>,
    horizon: &str,
    tx_horizon: &str,
) -> Metadata {
    let rows = || details.into_iter().flatten();
    let one = |field: fn(&AccountDetails) -> Option<&str>| {
        let mut values = rows().filter_map(field);
        let first = values.next()?;
        values
            .all(|v| v.eq_ignore_ascii_case(first))
            .then(|| first.chars().take(120).collect())
    };
    let closed_label = key(&group.name)
        .split(|c: char| !c.is_alphanumeric())
        .any(|word| matches!(word, "closed" | "cancelled" | "canceled" | "retired"));
    let open = rows().any(|r| r.closed == Some(false));
    let closed = rows().any(|r| r.closed == Some(true) || r.closed_on.is_some());
    let date = one(|d| d.closed_on.as_deref());
    let invalid_date = rows().any(|d| d.invalid_closed_on)
        || (rows().any(|d| d.closed_on.is_some())
            && date.as_ref().is_none_or(|d: &String| {
                d < &group.last
                    || d > &Utc::now().date_naive().to_string()
                    || group
                        .latest
                        .as_ref()
                        .is_some_and(|(day, value)| day == d && *value != 0)
            }));
    let status = if invalid_date || (open && (closed || closed_label)) {
        "conflict"
    } else if open {
        "open"
    } else if closed {
        "closed"
    } else {
        "unknown"
    };
    // Compare against the export coverage, not the wall clock. An old
    // download by itself says nothing about whether the account is closed.
    let ended_days = horizon
        .parse::<NaiveDate>()
        .ok()
        .zip(group.last.parse::<NaiveDate>().ok())
        .map(|(end, last)| (end - last).num_days().max(0))
        .unwrap_or(0);
    let ended_early = ended_days >= 90;
    let tx_inactive_days = group
        .last_tx
        .as_deref()
        .and_then(|d| d.parse::<NaiveDate>().ok())
        .zip(tx_horizon.parse::<NaiveDate>().ok())
        .map(|(last_tx, end)| (end - last_tx).num_days().max(0))
        .unwrap_or(0);
    let transactions_ended_early = group.last_tx.is_some() && tx_inactive_days >= 180;
    let effective_gap_days = ended_days.max(if group.last_tx.is_some() {
        tx_inactive_days
    } else {
        0
    });
    Metadata {
        institution: one(|d| d.institution.as_deref()),
        kind: one(|d| d.kind.as_deref()),
        subtype: one(|d| d.subtype.as_deref()),
        closed_on: date.filter(|_| status == "closed"),
        suggested_closed_on: None,
        status,
        closed_label,
        ended_early,
        transactions_ended_early,
        inactivity_window: classify_inactivity_window(effective_gap_days),
        last_transaction_date: group.last_tx.clone(),
        has_positive_balance: group.has_positive_balance,
        has_negative_balance: group.has_negative_balance,
    }
}

fn summarize(sources: &Sources) -> BTreeMap<String, SourceSummary> {
    let mut groups = BTreeMap::new();
    let mut add = |name: &str, date: &str, balance: Option<i64>| {
        let group = groups.entry(key(name)).or_insert_with(|| SourceSummary {
            name: name.into(),
            first: date.into(),
            last: date.into(),
            last_tx: None,
            transactions: 0,
            balances: 0,
            latest: None,
            has_positive_balance: false,
            has_negative_balance: false,
        });
        if date < group.first.as_str() {
            group.first = date.into();
        }
        if date > group.last.as_str() {
            group.last = date.into();
        }
        if let Some(value) = balance {
            group.balances += 1;
            if value > 0 {
                group.has_positive_balance = true;
            } else if value < 0 {
                group.has_negative_balance = true;
            }
            if group.latest.as_ref().is_none_or(|(d, _)| date > d.as_str()) {
                group.latest = Some((date.to_string(), value));
            }
        } else {
            group.transactions += 1;
            if group.last_tx.as_deref().is_none_or(|d| date > d) {
                group.last_tx = Some(date.into());
            }
        }
    };
    for row in &sources.transactions {
        add(&row.tx.account_external_id, &row.tx.posted_date, None);
    }
    for row in &sources.balances {
        add(&row.account_name, &row.as_of_date, Some(row.balance_cents));
    }
    groups
}

pub(super) fn can_link(source: &Account, bank: &Account) -> bool {
    bank.connection_id.is_some()
        && !bank.is_manual
        && !bank.is_hidden
        && bank.currency == "USD"
        && source.visibility == bank.visibility
        && source.owner_user_id == bank.owner_user_id
}

impl Plan {
    pub(super) fn read_manual(
        &self,
        conn: &Connection,
        ledger: &Ledger,
        attach: &Attach,
    ) -> ApiResult<Sources> {
        let source = ledger.account(&attach.manual_id)?;
        let bank = ledger.account(&attach.bank_id)?;
        if !ledger.options.manual_ids.contains(&source.id) || !can_link(source, bank) {
            return Err(ApiError::bad_request("Choose your imported account and a connected bank account with the same owner and sharing setting."));
        }
        Self::manual_data(conn, ledger, source)
    }

    pub(super) fn manual_data(
        conn: &Connection,
        ledger: &Ledger,
        source: &Account,
    ) -> ApiResult<Sources> {
        let mut data = Sources::default();
        for tx in &ledger.existing {
            if tx.account_id != source.id || tx.parent_transaction_id.is_some() {
                continue;
            }
            let category_hint = ledger
                .options
                .categories
                .iter()
                .find(|c| Some(&c.id) == tx.category_id.as_ref())
                .map(|c| c.name.clone());
            data.transactions.push(Incoming {
                tx: ConnectorTransaction {
                    external_id: None,
                    account_external_id: source.name.clone(),
                    posted_date: tx.posted_date.clone(),
                    authorized_date: tx.authorized_date.clone(),
                    amount_cents: tx.amount_cents,
                    currency: tx.currency.clone(),
                    raw_name: tx.raw_name.clone(),
                    merchant_name: tx.merchant_name.clone(),
                    is_pending: tx.is_pending,
                    category_hint,
                    notes: Some(tx.notes.clone()),
                    tags: tx
                        .tag_ids
                        .iter()
                        .filter_map(|id| ledger.tag_names.get(id).cloned())
                        .collect(),
                },
                file: 0,
                original_id: Some(tx.id.clone()),
                merchant_from_statement: ledger.statement_merchants.contains(&tx.id),
            });
        }
        let mut stmt = conn.prepare("SELECT as_of_date, balance_cents FROM account_balances WHERE account_id = ?1 ORDER BY as_of_date")?;
        data.balances = stmt
            .query_map([&source.id], |r| {
                Ok(MonarchBalanceRow {
                    as_of_date: r.get(0)?,
                    account_name: source.name.clone(),
                    balance_cents: r.get(1)?,
                })
            })?
            .collect::<Result<_, _>>()?;
        Ok(data)
    }

    pub(super) fn map_accounts(
        &mut self,
        conn: &Connection,
        ledger: &Ledger,
        user_id: &str,
        input: &MigrationInput,
        sources: &Sources,
    ) -> ApiResult<()> {
        let mut first_posted: HashMap<&str, &str> = HashMap::new();
        for t in &ledger.existing {
            if !t.is_pending
                && !t.is_hidden
                && t.external_id.is_some()
                && t.parent_transaction_id.is_none()
            {
                let date = first_posted.entry(&t.account_id).or_insert(&t.posted_date);
                if t.posted_date.as_str() < *date {
                    *date = &t.posted_date;
                }
            }
        }
        let mut grouped = Vec::new();
        let mut source_labels = HashMap::new();
        let groups = summarize(sources);
        let all_mapped = groups.values().all(|g| {
            input
                .mappings
                .get(&g.name)
                .is_some_and(|m| !m.target.trim().is_empty())
        });
        let hints = if input.attach.is_some() || all_mapped {
            HashMap::new()
        } else {
            suggestions::history(conn, ledger, sources)?
        };
        let horizon = groups
            .values()
            .map(|g| g.last.as_str())
            .max()
            .unwrap_or_default()
            .to_string();
        let tx_horizon = groups
            .values()
            .filter_map(|g| g.last_tx.as_deref())
            .max()
            .unwrap_or(horizon.as_str())
            .to_string();
        for (label, group) in groups {
            let saved_name = ledger
                .aliases
                .get(&label)
                .filter(|_| input.attach.is_none());
            let identity = sources.account_ids.get(&label);
            let prior_hash = saved_name.and_then(|saved| saved.source_id_hash.as_ref());
            let renamed = identity.or(prior_hash).and_then(|hash| {
                ledger.aliases.iter().find_map(|(other, saved)| {
                    (other != &label && saved.source_id_hash.as_ref() == Some(hash))
                        .then_some(saved)
                })
            });
            let remembered = saved_name.or(renamed);
            let suggestions::Suggestion {
                target: suggestion,
                reason,
                suggested_id,
                candidates,
                kind,
                asset,
            } = suggestions::suggest(
                ledger,
                &label,
                hints.get(&label),
                remembered,
                sources.details.get(&label),
            );
            let same_source_as = identity.and_then(|id| {
                let first = source_labels
                    .entry(id)
                    .or_insert_with(|| group.name.clone());
                (*first != group.name).then(|| first.clone())
            });
            let blocker_start = self.preview.blockers.len();
            // The older balance importer marked its manual accounts but
            // had no alias table. Offer the same compare-before-moving flow.
            let legacy = suggestion
                .as_ref()
                .filter(|id| {
                    input.attach.is_none()
                        && reason == "name"
                        && ledger.options.manual_ids.contains(id)
                })
                .map(|id| AccountAlias {
                    target: id.clone(),
                    inverted: false,
                    source_id_hash: None,
                });
            let remembered = remembered.or(legacy.as_ref());
            let reason = if legacy.is_some() {
                "remembered"
            } else {
                reason
            };
            let mapping = input.mappings.get(&group.name);
            let selected = if let Some(link) = &input.attach {
                Some(link.bank_id.clone())
            } else if mapping.is_some_and(|m| m.target == "new" || m.target.starts_with("source:"))
                && reason == "remembered"
            {
                // Replaying a manual-account choice must not mint another account.
                suggestion
            } else {
                mapping.map(|m| m.target.clone()).or(suggestion)
            };
            // Keep only a validated, explicit last-four column for a future
            // bank connection. Digits inferred from the label stay a hint.
            let mut masks = sources
                .details
                .get(&label)
                .into_iter()
                .flatten()
                .filter_map(|d| d.mask.as_ref());
            let source_mask = masks.next().cloned();
            if selected.as_deref() != Some("skip") && masks.any(|m| Some(m) != source_mask.as_ref())
            {
                self.preview.blockers.push(format!("{} has different last four digits in these files. Give separate accounts distinct names or skip this account.",group.name));
            }
            let before = mapping
                .and_then(|m| m.before.clone())
                .filter(|d| !d.is_empty());
            if let Some(date) = &before {
                if date.len() != 10 || NaiveDate::parse_from_str(date, "%Y-%m-%d").is_err() {
                    return Err(ApiError::bad_request("Use a valid cutoff date."));
                }
            }
            if selected.as_deref() != Some("skip") {
                if identity
                    .zip(prior_hash)
                    .is_some_and(|(current, previous)| current != previous)
                {
                    self.preview.blockers.push(format!(
                        "{} was used for a different Monarch account ID. Give this account a distinct name in your files or skip it.", group.name));
                } else if let (Some(other), Some(target)) = (renamed, selected.as_deref()) {
                    if target != other.target
                        && (saved_name.is_some_and(|a| a.target != other.target)
                            || !ledger.options.manual_ids.contains(&other.target))
                    {
                        self.preview.blockers.push(format!(
                            "{} shares a Monarch account ID with previously imported history. Keep the same destination or skip this account.", group.name));
                    }
                }
            }
            if let (Some(alias), Some(target)) = (remembered, selected.as_deref()) {
                let previous = &alias.target;
                if previous != target && target != "skip" {
                    if ledger.options.manual_ids.contains(previous) {
                        self.preview.blockers.push(format!(
                            "{} already has imported history. Link it to the bank first or keep the previous account.", group.name));
                    } else {
                        self.preview.warnings.push(format!(
                            "{} was previously imported to a different account. Its old history will stay there. Check for overlap before continuing.", group.name));
                    }
                }
            }
            let invert = mapping
                .and_then(|m| m.invert_balances)
                .unwrap_or_else(|| remembered.is_some_and(|a| a.inverted));
            let skip_balances = mapping.is_some_and(|m| m.skip_balances);
            let closed_on = mapping
                .filter(|_| {
                    selected.as_deref() == Some("new") && group.balances > 0 && !skip_balances
                })
                .and_then(|m| m.closed_on.clone())
                .filter(|d| !d.is_empty());
            if skip_balances && group.transactions == 0 && selected.as_deref() != Some("skip") {
                self.preview.blockers.push(format!(
                    "Include balances for {} or skip the account.",
                    group.name
                ));
            }
            let account_type = mapping
                .and_then(|m| m.account_type)
                .or(kind)
                .unwrap_or_else(|| infer_monarch_account_type(&group.name));
            let asset_kind = if account_type != AccountType::Other {
                None
            } else if let Some(m) = mapping.filter(|m| m.account_type.is_some()) {
                m.asset_kind
            } else {
                asset
            };
            let visibility = mapping
                .and_then(|m| m.visibility)
                .unwrap_or(AccountVisibility::Shared);
            let link_first = remembered.is_some_and(|alias| {
                let previous = &alias.target;
                ledger.options.manual_ids.contains(previous)
                    && selected
                        .as_deref()
                        .is_some_and(|target| target != previous && target != "skip")
            });
            let mut info = AccountPlan {
                metadata: metadata(&group, sources.details.get(&label), &horizon, &tx_horizon),
                name: group.name.clone(),
                source_mask: source_mask.clone(),
                target: selected.clone(),
                reason,
                suggested_id,
                candidates,
                same_source_as,
                issues: self.preview.blockers[blocker_start..].to_vec(),
                bulk_ready: false,
                bulk_blocked: link_first,
                asset_kind,
                remembered_id: remembered.map(|a| a.target.clone()),
                account_type,
                visibility,
                before,
                closed_on,
                invert_balances: invert,
                skip_balances,
                transactions: group.transactions,
                balances: group.balances,
                from: group.first,
                to: group.last,
                bank_from: None,
                new_rows: 0,
                matched_rows: 0,
                excluded_rows: 0,
                balance_new: 0,
                balance_kept: 0,
                latest_balance: group.latest.map(|(_, v)| if invert { -v } else { v }),
                current_after: None,
            };
            if let Some(other) = selected
                .as_deref()
                .and_then(|id| id.strip_prefix("source:"))
            {
                grouped.push((
                    self.preview.accounts.len(),
                    label,
                    key(other),
                    group.has_positive_balance,
                    group.has_negative_balance,
                ));
                self.preview.accounts.push(info);
                continue;
            }
            let account = match selected.as_deref() {
                Some("new") => {
                    let now = Utc::now().to_rfc3339();
                    Some(Account {
                        id: format!("acct-{}", Uuid::new_v4()),
                        connection_id: None,
                        owner_user_id: user_id.into(),
                        visibility,
                        external_id: None,
                        name: group.name,
                        mask: if asset_kind.is_none() {
                            source_mask
                        } else {
                            None
                        },
                        institution_name: "Monarch Import".into(),
                        account_type,
                        account_subtype: asset_kind.map(|k| k.as_str().to_owned()),
                        currency: "USD".into(),
                        current_balance_cents: 0,
                        available_balance_cents: None,
                        is_manual: true,
                        is_hidden: false,
                        is_name_custom: false,
                        provider_name: None,
                        created_at: now.clone(),
                        updated_at: now,
                    })
                }
                Some("skip") => None,
                Some(id) => Some(ledger.account(id)?.clone()),
                None => {
                    self.preview
                        .blockers
                        .push(format!("Choose a destination for {}.", group.name));
                    None
                }
            };
            if let Some(account) = account {
                if selected
                    .as_deref()
                    .is_some_and(|t| t != "new" && t != "skip")
                    && (!suggestions::eligible(&account)
                        || suggestions::destination_conflict(
                            &label,
                            sources.details.get(&label),
                            &account,
                        ))
                {
                    info.bulk_blocked = true;
                }
                info.account_type = account.account_type;
                info.asset_kind = if account.account_type == AccountType::Other
                    && account.is_manual
                    && account.connection_id.is_none()
                {
                    AssetKind::from_subtype(account.account_subtype.as_deref())
                } else {
                    None
                };
                if info.asset_kind.is_some() && account.owner_user_id != user_id {
                    let issue = format!("Only the owner can import values to {}. Select a different destination or skip the account.", account.name);
                    info.issues.push(issue.clone());
                    self.preview.blockers.push(issue);
                }
                info.visibility = account.visibility;
                info.bank_from = first_posted.get(account.id.as_str()).map(|d| d.to_string());
                info.current_after = Some(account.current_balance_cents);
                self.destinations
                    .insert(label, (self.preview.accounts.len(), account.id.clone()));
                self.targets.entry(account.id.clone()).or_insert(Target {
                    account,
                    create: selected.as_deref() == Some("new"),
                    current: None,
                });
            } else {
                info.excluded_rows = group.transactions;
                self.preview.summary.balance_excluded += group.balances;
            }
            self.preview.accounts.push(info);
        }
        // Track the ultimate root account index for each newly created destination
        // so chained aliases (C -> B -> A) inherit sign inversion from A even if
        // an intermediate alias B skips balances.
        let mut root_by_target_id: HashMap<String, usize> = HashMap::new();
        for &(idx, ref target_id) in self.destinations.values() {
            if self.targets.get(target_id).is_some_and(|t| t.create) {
                root_by_target_id.entry(target_id.clone()).or_insert(idx);
            }
        }
        // Resolve aliases iteratively so chained aliases (C -> B -> A) resolve
        // regardless of source ordering.
        let mut pending_grouped = grouped;
        loop {
            let mut unresolved = Vec::new();
            let mut progressed = false;
            for (i, label, other, has_positive_balance, has_negative_balance) in pending_grouped {
                let destination = self.destinations.get(&other).and_then(|(parent_idx, id)| {
                    self.targets
                        .get(id)
                        .filter(|target| target.create)
                        .map(|target| (*parent_idx, target))
                });
                if let Some((parent_idx, target)) = destination {
                    let root_idx = root_by_target_id
                        .get(&target.account.id)
                        .copied()
                        .unwrap_or(parent_idx);
                    let root_invert = self.preview.accounts[root_idx].invert_balances;
                    let account_type = target.account.account_type;
                    let asset_kind =
                        AssetKind::from_subtype(target.account.account_subtype.as_deref());
                    let visibility = target.account.visibility;
                    let current_after = target.account.current_balance_cents;
                    let target_id = target.account.id.clone();
                    let info = &mut self.preview.accounts[i];
                    info.account_type = account_type;
                    info.asset_kind = asset_kind;
                    info.visibility = visibility;
                    // Untouched combined aliases inherit the ultimate destination's
                    // balance-sign inversion only when historical balances have positive
                    // nonzero evidence and no negative balances, avoiding inverting
                    // already-negative paid-off debt histories (e.g. -500, -250, 0).
                    let explicit_invert = input
                        .mappings
                        .get(&info.name)
                        .and_then(|m| m.invert_balances);
                    if explicit_invert.is_none()
                        && info.balances > 0
                        && !info.skip_balances
                        && root_invert
                        && has_positive_balance
                        && !has_negative_balance
                    {
                        info.invert_balances = true;
                        if let Some(bal) = info.latest_balance.as_mut() {
                            *bal = -*bal;
                        }
                    }
                    info.current_after = Some(current_after);
                    self.destinations.insert(label, (i, target_id));
                    progressed = true;
                } else {
                    unresolved.push((i, label, other, has_positive_balance, has_negative_balance));
                }
            }
            if !progressed {
                for (i, _, _, _, _) in unresolved {
                    let info = &mut self.preview.accounts[i];
                    self.preview.blockers.push(format!(
                        "Choose a new manual account to combine with {}, or select a bank directly.",
                        info.name
                    ));
                    info.target = None;
                    info.excluded_rows = info.transactions;
                    self.preview.summary.balance_excluded += info.balances;
                }
                break;
            }
            pending_grouped = unresolved;
        }
        // Some exports contain the same Monarch account under two names.
        // Do not count it twice just because the user renamed it mid-export.
        let mut identities: BTreeMap<&String, Vec<(usize, &String)>> = BTreeMap::new();
        for (label, identity) in &sources.account_ids {
            if let Some((index, account)) = self.destinations.get(label) {
                identities
                    .entry(identity)
                    .or_default()
                    .push((*index, account));
            }
        }
        for members in identities.values() {
            let (prior, first_id) = members[0];
            if let Some(&(other, _)) = members[1..].iter().find(|&&(_, id)| id != first_id) {
                let issue = if members.len() == 2 {
                    format!(
                        "{} and {} have the same Monarch account ID. Pick the same destination or skip one.",
                        self.preview.accounts[prior].name, self.preview.accounts[other].name
                    )
                } else {
                    format!(
                        "{}, {} and {} other account(s) have the same Monarch account ID. Pick the same destination or skip extras.",
                        self.preview.accounts[prior].name,
                        self.preview.accounts[other].name,
                        members.len() - 2
                    )
                };
                self.preview.blockers.push(issue.clone());
                for &(member, _) in members {
                    let info = &mut self.preview.accounts[member];
                    info.issues.push(issue.clone());
                    info.bulk_blocked = true;
                }
            }
        }
        Ok(())
    }

    pub(super) fn count_included_accounts(&mut self) {
        // An account with only excluded rows must not leave an empty account
        // or alias behind when the other files are committed.
        let mut included = HashSet::new();
        for (i, id) in self.destinations.values() {
            if self.preview.accounts[*i].has_history() {
                included.insert(id);
            }
        }
        self.targets.retain(|id, _| included.contains(id));
        for target in self.targets.values() {
            self.preview.summary.accounts_created += usize::from(target.create);
            if target.account.connection_id.is_some() && !target.account.is_manual {
                self.preview.summary.connected_accounts += 1;
            } else {
                self.preview.summary.manual_accounts += 1;
            }
        }
    }

    pub(super) fn plan_balances(
        &mut self,
        conn: &Connection,
        input: &MigrationInput,
        rows: Vec<MonarchBalanceRow>,
    ) -> ApiResult<()> {
        let mut seen = HashMap::new();
        let mut latest: HashMap<String, String> = HashMap::new();
        if !rows.is_empty() {
            let existing_ids: Vec<&str> = self
                .targets
                .iter()
                .filter(|(_, target)| !target.create)
                .map(|(id, _)| id.as_str())
                .collect();
            for chunk in existing_ids.chunks(499) {
                let placeholders = std::iter::repeat_n("?", chunk.len())
                    .collect::<Vec<_>>()
                    .join(",");
                let sql = format!(
                    "SELECT account_id, as_of_date, balance_cents, source
                     FROM account_balances
                     WHERE account_id IN ({placeholders})
                     ORDER BY account_id, as_of_date"
                );
                let mut stmt = conn.prepare(&sql)?;
                let mut history = stmt.query(rusqlite::params_from_iter(chunk.iter().copied()))?;
                while let Some(row) = history.next()? {
                    let id: String = row.get(0)?;
                    let date: String = row.get(1)?;
                    latest.insert(id.clone(), date.clone());
                    seen.insert(
                        (id, date),
                        (row.get::<_, i64>(2)?, row.get::<_, String>(3)?),
                    );
                }
            }
        }
        let mut invalid_assets = HashSet::new();
        let mut visited = HashSet::new();
        for mut row in rows {
            let Some((index, id)) = self.destinations.get(&key(&row.account_name)) else {
                continue;
            };
            let info = &mut self.preview.accounts[*index];
            if info.skip_balances {
                self.preview.summary.balance_excluded += 1;
                continue;
            }
            if info.invert_balances {
                row.balance_cents = -row.balance_cents;
            }
            if info.asset_kind.is_some() && row.balance_cents < 0 {
                if invalid_assets.insert(*index) {
                    let issue = format!("{} has negative asset values. Reverse the balance signs, exclude balances or choose a different type.", info.name);
                    info.issues.push(issue.clone());
                    self.preview.blockers.push(issue);
                }
                continue;
            }
            let slot = (id.clone(), row.as_of_date.clone());
            let first = visited.insert(slot.clone());
            if let Some((kept, source)) = seen.get(&slot) {
                if *kept == row.balance_cents {
                    info.balance_kept += 1;
                    self.preview.summary.balance_duplicates += 1;
                } else {
                    let replaced = first
                        && source == "monarch_import"
                        && input
                            .mappings
                            .get(&info.name)
                            .is_some_and(|m| m.replace_imported_balances);
                    self.preview.summary.balance_conflicts += 1;
                    self.preview.balance_conflicts.push(BalanceConflict {
                        account_name: info.name.clone(),
                        date: row.as_of_date.clone(),
                        kept: *kept,
                        incoming: row.balance_cents,
                        source: source.clone(),
                        replaced,
                    });
                    if replaced {
                        let target = self.targets.get_mut(id).expect("resolved target");
                        if target.account.is_manual
                            && target.account.connection_id.is_none()
                            && latest.get(id) == Some(&row.as_of_date)
                            && target.account.current_balance_cents == *kept
                        {
                            target.current = Some(row.balance_cents);
                        }
                        self.preview.summary.balance_replaced += 1;
                        seen.insert(slot, (row.balance_cents, "earlier file row".into()));
                        self.balance_updates.push(row);
                    } else {
                        info.balance_kept += 1;
                    }
                }
                continue;
            }
            seen.insert(slot, (row.balance_cents, "earlier file row".into()));
            info.balance_new += 1;
            self.preview.summary.balance_new += 1;
            let target = self.targets.get_mut(id).expect("resolved target");
            // Never let a backfill roll back today's bank value or a newer manual entry.
            if target.account.is_manual
                && target.account.connection_id.is_none()
                && latest.get(id).map_or(
                    target.create || target.account.current_balance_cents == 0,
                    |d| d < &row.as_of_date,
                )
            {
                latest.insert(id.clone(), row.as_of_date.clone());
                target.current = Some(row.balance_cents);
            }
            self.balances.push(row);
        }
        // A last non-zero balance otherwise carries forward indefinitely in
        // net worth. Only a user-provided date can establish an ending zero.
        let today = Utc::now().date_naive();
        let mut last_activity: HashMap<&String, String> = HashMap::new();
        let mut last_tx_by_dest: HashMap<&String, String> = HashMap::new();
        for (i, id) in self.destinations.values() {
            let date = &self.preview.accounts[*i].to;
            let last = last_activity.entry(id).or_default();
            if date > last {
                last.clone_from(date);
            }
            if let Some(tx_date) = self.preview.accounts[*i].metadata.last_transaction_date.as_ref() {
                let last_tx = last_tx_by_dest.entry(id).or_default();
                if tx_date > last_tx {
                    last_tx.clone_from(tx_date);
                }
            }
        }
        let export_horizon = self
            .preview
            .accounts
            .iter()
            .map(|a| a.to.as_str())
            .max()
            .and_then(|d| NaiveDate::parse_from_str(d, "%Y-%m-%d").ok());
        let export_tx_horizon = self
            .preview
            .accounts
            .iter()
            .filter_map(|a| a.metadata.last_transaction_date.as_deref())
            .max()
            .and_then(|d| NaiveDate::parse_from_str(d, "%Y-%m-%d").ok())
            .or(export_horizon);
        let mut combined_latest: HashMap<String, (String, i64)> = HashMap::new();
        let mut combined_signs: HashMap<String, (bool, bool)> = HashMap::new();
        for ((acct_id, date), (balance, _)) in &seen {
            let entry = combined_latest
                .entry(acct_id.clone())
                .or_insert_with(|| (date.clone(), *balance));
            if date > &entry.0 {
                *entry = (date.clone(), *balance);
            }
            let signs = combined_signs.entry(acct_id.clone()).or_default();
            if *balance > 0 {
                signs.0 = true;
            } else if *balance < 0 {
                signs.1 = true;
            }
        }
        let mut dest_members: HashMap<String, Vec<usize>> = HashMap::new();
        for (i, id) in self.destinations.values() {
            dest_members.entry(id.clone()).or_default().push(*i);
        }
        let mut dest_has_open: HashSet<String> = HashSet::new();
        let mut dest_status_conflict: HashSet<String> = HashSet::new();
        let mut dest_sign_conflict: HashSet<String> = HashSet::new();
        let mut dest_explicit_closed_on: HashMap<String, String> = HashMap::new();
        let mut dest_raw_signs: HashMap<String, (bool, bool)> = HashMap::new();
        for (id, members) in &dest_members {
            let distinct_closed_dates: HashSet<&str> = members
                .iter()
                .filter_map(|&i| self.preview.accounts[i].metadata.closed_on.as_deref())
                .collect();
            if distinct_closed_dates.len() == 1 {
                if let Some(&date) = distinct_closed_dates.iter().next() {
                    dest_explicit_closed_on.insert(id.clone(), date.to_string());
                }
            }
            let balance_members: Vec<usize> = members
                .iter()
                .copied()
                .filter(|&i| {
                    self.preview.accounts[i].balances > 0
                        && !self.preview.accounts[i].skip_balances
                })
                .collect();
            if !balance_members.is_empty() {
                let raw_pos = balance_members
                    .iter()
                    .any(|&i| self.preview.accounts[i].metadata.has_positive_balance);
                let raw_neg = balance_members
                    .iter()
                    .any(|&i| self.preview.accounts[i].metadata.has_negative_balance);
                dest_raw_signs.insert(id.clone(), (raw_pos, raw_neg));
                let is_debt = matches!(
                    self.preview.accounts[balance_members[0]].account_type,
                    AccountType::Credit | AccountType::Loan | AccountType::Mortgage
                );
                let mixed_debt_signs = is_debt
                    && ((raw_pos && raw_neg)
                        || combined_signs
                            .get(id)
                            .is_some_and(|&(has_pos, has_neg)| has_pos && has_neg));
                let mixed_inversion = balance_members.len() >= 2
                    && balance_members
                        .iter()
                        .any(|&i| self.preview.accounts[i].invert_balances)
                    && balance_members
                        .iter()
                        .any(|&i| !self.preview.accounts[i].invert_balances);
                if mixed_inversion || mixed_debt_signs {
                    dest_sign_conflict.insert(id.clone());
                }
            }
            if members.len() < 2 {
                continue;
            }
            let any_open = members
                .iter()
                .any(|&i| self.preview.accounts[i].metadata.status == "open");
            let any_conflict = members
                .iter()
                .any(|&i| self.preview.accounts[i].metadata.status == "conflict");
            let any_closed_signal = members.iter().any(|&i| {
                let m = &self.preview.accounts[i].metadata;
                m.status == "closed" || m.closed_on.is_some() || m.closed_label
            });
            let explicit_date_invalid = distinct_closed_dates.len() == 1
                && distinct_closed_dates.iter().next().is_some_and(|&d| {
                    let combined_last = last_activity.get(id).map(String::as_str).unwrap_or("");
                    d.len() != 10
                        || !NaiveDate::parse_from_str(d, "%Y-%m-%d").is_ok_and(|day| day <= today)
                        || d < combined_last
                        || seen
                            .get(&(id.clone(), d.to_string()))
                            .is_some_and(|(balance, _)| *balance != 0)
                });
            if any_open {
                dest_has_open.insert(id.clone());
            }
            if any_conflict
                || (any_open && any_closed_signal)
                || distinct_closed_dates.len() > 1
                || explicit_date_invalid
            {
                dest_status_conflict.insert(id.clone());
            }
        }
        for info in &mut self.preview.accounts {
            let Some((_, id)) = self.destinations.get(&key(&info.name)) else {
                info.metadata.suggested_closed_on = None;
                continue;
            };
            if let Some(&(raw_pos, raw_neg)) = dest_raw_signs.get(id) {
                info.metadata.has_positive_balance = raw_pos;
                info.metadata.has_negative_balance = raw_neg;
            }
            if dest_status_conflict.contains(id) || dest_sign_conflict.contains(id) {
                info.bulk_blocked = true;
            }
            let combined_last = last_activity
                .get(id)
                .map(String::as_str)
                .unwrap_or(info.to.as_str());
            let combined_last_tx = last_tx_by_dest
                .get(id)
                .map(String::as_str)
                .or(info.metadata.last_transaction_date.as_deref());
            let combined_ended_days = export_horizon
                .zip(NaiveDate::parse_from_str(combined_last, "%Y-%m-%d").ok())
                .map(|(end, last)| (end - last).num_days().max(0))
                .unwrap_or(0);
            let combined_tx_days = export_tx_horizon
                .zip(combined_last_tx.and_then(|d| NaiveDate::parse_from_str(d, "%Y-%m-%d").ok()))
                .map(|(end, last_tx)| (end - last_tx).num_days().max(0))
                .unwrap_or(0);
            info.metadata.ended_early = combined_ended_days >= 90;
            info.metadata.transactions_ended_early =
                combined_last_tx.is_some() && combined_tx_days >= 180;
            let combined_gap_days = combined_ended_days.max(if combined_last_tx.is_some() {
                combined_tx_days
            } else {
                0
            });
            info.metadata.inactivity_window = classify_inactivity_window(combined_gap_days);
            let eligible_for_suggestion = info.target.as_deref() == Some("new")
                && info.balances > 0
                && !info.skip_balances
                && info.metadata.status != "open"
                && info.metadata.status != "conflict"
                && !dest_has_open.contains(id)
                && !dest_status_conflict.contains(id);
            if !eligible_for_suggestion {
                info.metadata.suggested_closed_on = None;
                continue;
            }
            let latest_balance = combined_latest.get(id).map(|(_, v)| *v);
            let explicit_closed_on = dest_explicit_closed_on
                .get(id)
                .map(String::as_str)
                .or(info.metadata.closed_on.as_deref());
            let explicit_valid = explicit_closed_on.filter(|d| {
                d.len() == 10
                    && NaiveDate::parse_from_str(d, "%Y-%m-%d").is_ok_and(|day| day <= today)
                    && *d >= combined_last
                    && seen
                        .get(&(id.clone(), (*d).to_string()))
                        .is_none_or(|(balance, _)| *balance == 0)
            });
            info.metadata.suggested_closed_on = if let Some(d) = explicit_valid {
                Some(d.to_string())
            } else if explicit_closed_on.is_none()
                && (info.metadata.closed_label
                    || info.metadata.status == "closed"
                    || info.metadata.ended_early
                    || info.metadata.transactions_ended_early)
            {
                NaiveDate::parse_from_str(combined_last, "%Y-%m-%d")
                    .ok()
                    .and_then(|last| {
                        if latest_balance == Some(0) && last <= today {
                            Some(last.to_string())
                        } else if latest_balance.is_some_and(|v| v != 0) && last < today {
                            last.succ_opt()
                                .filter(|d| *d <= today)
                                .map(|d| d.to_string())
                        } else {
                            None
                        }
                    })
            } else {
                None
            };
        }
        for info in &mut self.preview.accounts {
            let Some(date) = info.closed_on.as_ref() else {
                continue;
            };
            let (_, id) = &self.destinations[&key(&info.name)];
            if date.len() != 10
                || !NaiveDate::parse_from_str(date, "%Y-%m-%d").is_ok_and(|day| day <= today)
                || date < &last_activity[id]
                || seen
                    .get(&(id.clone(), date.clone()))
                    .is_some_and(|(balance, _)| *balance != 0)
            {
                let issue = format!(
                    "Choose a closing date for {} after the last nonzero balance and all activity, no later than today.", info.name);
                info.issues.push(issue.clone());
                self.preview.blockers.push(issue);
                continue;
            }
            if !seen.contains_key(&(id.clone(), date.clone())) {
                self.closing_balances.push((id.clone(), date.clone()));
                info.balance_new += 1;
                self.preview.summary.balance_new += 1;
            }
            self.targets
                .get_mut(id)
                .expect("new manual account")
                .current = Some(0);
        }
        for (index, id) in self.destinations.values() {
            if let Some(value) = self.targets[id].current {
                self.preview.accounts[*index].current_after = Some(value);
            }
        }
        for info in &mut self.preview.accounts {
            info.bulk_ready = !info.bulk_blocked
                && info.issues.is_empty()
                && info.metadata.status != "conflict"
                && info.target.as_deref().is_some_and(|t| !t.trim().is_empty());
        }
        Ok(())
    }
}
