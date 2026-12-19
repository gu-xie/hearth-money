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
    transactions: usize,
    balances: usize,
    latest: Option<(String, i64)>,
}

fn summarize(sources: &Sources) -> BTreeMap<String, SourceSummary> {
    let mut groups = BTreeMap::new();
    let mut add = |name: &str, date: &str, balance: Option<i64>| {
        let group = groups.entry(key(name)).or_insert_with(|| SourceSummary {
            name: name.into(),
            first: date.into(),
            last: date.into(),
            transactions: 0,
            balances: 0,
            latest: None,
        });
        if date < group.first.as_str() {
            group.first = date.into();
        }
        if date > group.last.as_str() {
            group.last = date.into();
        }
        if let Some(value) = balance {
            group.balances += 1;
            if group.latest.as_ref().is_none_or(|(d, _)| date > d.as_str()) {
                group.latest = Some((date.to_string(), value));
            }
        } else {
            group.transactions += 1;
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

/// Different names across providers are common. Only suggest a destination
/// when at least two distinct charges agree or a stable Monarch ID is known.
/// The user must confirm any match inferred from financial activity.
fn overlap_hints(ledger: &Ledger, sources: &Sources) -> HashMap<String, HashSet<String>> {
    let mut days: HashMap<_, Vec<_>> = HashMap::new();
    let mut ids: HashMap<_, Vec<_>> = HashMap::new();
    let eligible: HashSet<_> = ledger
        .options
        .accounts
        .iter()
        .filter(|a| !a.is_hidden && a.currency == "USD")
        .map(|a| a.id.as_str())
        .collect();
    for (id, source) in ledger.links.keys() {
        if let Some(reference) = source.strip_prefix("id:") {
            if eligible.contains(id.as_str()) {
                ids.entry(reference).or_default().push(id);
            }
        }
    }
    for t in &ledger.existing {
        if t.parent_transaction_id.is_none()
            && !t.is_hidden
            && !t.is_pending
            && eligible.contains(t.account_id.as_str())
        {
            days.entry((t.posted_date.as_str(), t.amount_cents))
                .or_default()
                .push(t);
        }
    }
    let mut hints: HashMap<String, HashSet<String>> = HashMap::new();
    let mut first = HashMap::new();
    for incoming in &sources.transactions {
        let tx = &incoming.tx;
        let label = key(&tx.account_external_id);
        if let Some(accounts) = tx
            .external_id
            .as_deref()
            .and_then(|reference| ids.get(reference))
        {
            hints
                .entry(label.clone())
                .or_default()
                .extend(accounts.iter().copied().cloned());
        }
        let slot = (tx.posted_date.as_str(), tx.amount_cents);
        if let Some(candidates) = days.get(&slot) {
            for existing in candidates {
                if super::matching::same_name(existing, tx)
                    && *first
                        .entry((label.clone(), &existing.account_id))
                        .or_insert(slot)
                        != slot
                {
                    hints
                        .entry(label.clone())
                        .or_default()
                        .insert(existing.account_id.clone());
                }
            }
        }
    }
    hints
}

fn suggest(
    ledger: &Ledger,
    label: &str,
    hints: Option<&HashSet<String>>,
    remembered: Option<&AccountAlias>,
) -> (Option<String>, &'static str, Option<String>) {
    if let Some(alias) = remembered {
        let id = &alias.target;
        if !ledger
            .options
            .accounts
            .iter()
            .any(|a| a.id == *id && !a.is_hidden && a.currency == "USD")
        {
            return (None, "ambiguous", None);
        }
        return (Some(id.clone()), "remembered", None);
    }
    let available = &ledger.options.accounts;
    let by_name: Vec<_> = available.iter().filter(|a| key(&a.name) == label).collect();
    if let [account] = by_name.as_slice() {
        if !account.is_hidden
            && account.currency.eq_ignore_ascii_case("USD")
            && hints.is_none_or(|other| other.iter().all(|id| *id == account.id))
        {
            return (Some(account.id.clone()), "name", None);
        }
    }
    if !by_name.is_empty() {
        return (None, "ambiguous", None);
    }
    // A mask is a clue, never an identity. In particular two cards may have
    // the same last four and belong to different household members.
    let digits = label
        .split(|c: char| !c.is_ascii_digit())
        .rfind(|s| s.len() == 4);
    if let Some(mask) = digits {
        let candidates: Vec<_> = available
            .iter()
            .filter(|a| a.mask.as_deref() == Some(mask) && !a.is_hidden && a.currency == "USD")
            .collect();
        if let [a] = candidates.as_slice() {
            if hints.is_some_and(|other| other.iter().any(|id| *id != a.id)) {
                return (None, "ambiguous", None);
            }
            return (None, "mask", Some(a.id.clone()));
        }
        if !candidates.is_empty() {
            return (None, "ambiguous", None);
        }
    }
    if let Some(hints) = hints {
        if hints.len() == 1 {
            return (None, "overlap", hints.iter().next().cloned());
        }
        return (None, "ambiguous", None);
    }
    (Some("new".into()), "new", None)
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
        if !ledger.options.manual_ids.contains(&source.id)
            || bank.connection_id.is_none()
            || bank.is_manual
            || bank.is_hidden
            || source.visibility != bank.visibility
            || source.owner_user_id != bank.owner_user_id
        {
            return Err(ApiError::bad_request("Choose your imported account and a connected bank account with the same owner and sharing setting."));
        }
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
        ledger: &Ledger,
        user_id: &str,
        input: &MigrationInput,
        sources: &Sources,
    ) -> ApiResult<()> {
        let mut first_posted: HashMap<&str, &str> = HashMap::new();
        for t in &ledger.existing {
            if !t.is_pending && t.external_id.is_some() && t.parent_transaction_id.is_none() {
                let date = first_posted.entry(&t.account_id).or_insert(&t.posted_date);
                if t.posted_date.as_str() < *date {
                    *date = &t.posted_date;
                }
            }
        }
        let hints = if input.attach.is_some() {
            HashMap::new()
        } else {
            overlap_hints(ledger, sources)
        };
        let mut grouped = Vec::new();
        for (label, group) in summarize(sources) {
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
            let (suggestion, reason, suggested_id) =
                suggest(ledger, &label, hints.get(&label), remembered);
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
                .unwrap_or_else(|| infer_monarch_account_type(&group.name));
            let visibility = mapping
                .and_then(|m| m.visibility)
                .unwrap_or(AccountVisibility::Shared);
            let mut info = AccountPlan {
                name: group.name.clone(),
                target: selected.clone(),
                reason,
                suggested_id,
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
                grouped.push((self.preview.accounts.len(), label, key(other)));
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
                        mask: None,
                        institution_name: "Monarch Import".into(),
                        account_type,
                        account_subtype: None,
                        currency: "USD".into(),
                        current_balance_cents: 0,
                        available_balance_cents: None,
                        is_manual: true,
                        is_hidden: false,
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
                info.account_type = account.account_type;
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
        // Resolve aliases only after every direct destination is known. The
        // combined history shares one tag, transaction and balance namespace.
        for (i, label, other) in grouped {
            let destination = self
                .destinations
                .get(&other)
                .and_then(|(_, id)| self.targets.get(id))
                .filter(|target| target.create);
            let info = &mut self.preview.accounts[i];
            if let Some(target) = destination {
                info.account_type = target.account.account_type;
                info.visibility = target.account.visibility;
                info.current_after = Some(target.account.current_balance_cents);
                self.destinations
                    .insert(label, (i, target.account.id.clone()));
            } else {
                self.preview.blockers.push(format!(
                    "Choose a new manual account to combine with {}, or select a bank directly.",
                    info.name
                ));
                info.target = None;
                info.excluded_rows = info.transactions;
                self.preview.summary.balance_excluded += info.balances;
            }
        }
        // Some exports contain the same Monarch account under two names.
        // Do not count it twice just because the user renamed it mid-export.
        let mut identities = HashMap::new();
        for (label, identity) in &sources.account_ids {
            if let Some((index, account)) = self.destinations.get(label) {
                if let Some((prior, id)) = identities.insert(identity, (*index, account)) {
                    if id != account {
                        self.preview.blockers.push(format!(
                            "{} and {} have the same Monarch account ID. Pick the same destination or skip one.",
                            self.preview.accounts[prior].name, self.preview.accounts[*index].name
                        ));
                    }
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
        let mut stmt = conn.prepare("SELECT as_of_date, balance_cents, source FROM account_balances WHERE account_id = ?1 ORDER BY as_of_date")?;
        for (id, target) in &self.targets {
            if target.create {
                continue;
            }
            let mut history = stmt.query([id])?;
            while let Some(row) = history.next()? {
                let date: String = row.get(0)?;
                latest.insert(id.clone(), date.clone());
                seen.insert(
                    (id.clone(), date),
                    (row.get::<_, i64>(1)?, row.get::<_, String>(2)?),
                );
            }
        }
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
        for (i, id) in self.destinations.values() {
            let date = &self.preview.accounts[*i].to;
            let last = last_activity.entry(id).or_default();
            if date > last {
                last.clone_from(date);
            }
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
                self.preview.blockers.push(format!(
                    "Choose a closing date for {} after the last nonzero balance and all activity, no later than today.",
                    info.name
                ));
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
        Ok(())
    }
}
