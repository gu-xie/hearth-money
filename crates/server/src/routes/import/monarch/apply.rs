//! Apply only server-planned mutations inside the caller's SQLite transaction.
use super::*;
use crate::db_helpers::load_all_rules;
use crate::routes::transactions::insert_transaction_row;
use rusqlite::params;
use uuid::Uuid;

impl Plan {
    pub(super) fn apply(
        self,
        conn: &Connection,
        user_id: &str,
        attach: Option<&Attach>,
    ) -> ApiResult<Receipt> {
        let now = Utc::now().to_rfc3339();
        for target in self.targets.values() {
            let a = &target.account;
            if target.create {
                conn.execute(
                    "INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, account_subtype,
                        currency, current_balance_cents, is_manual, created_at, updated_at, mask)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?9, 'USD', ?7, 1, ?8, ?8, ?10)",
                    params![a.id, user_id, a.visibility.as_str(), a.name, a.institution_name,
                        a.account_type.as_str(), target.current.unwrap_or_default(), now, a.account_subtype, a.mask],
                )?;
                conn.execute(
                    "INSERT INTO monarch_manual_accounts (account_id) VALUES (?1)",
                    [&a.id],
                )?;
            } else if let Some(current) = target.current {
                conn.execute(
                    "UPDATE accounts SET current_balance_cents = ?1, updated_at = ?2
                     WHERE id = ?3 AND is_manual = 1 AND connection_id IS NULL",
                    params![current, now, a.id],
                )?;
            }
        }
        if attach.is_none() {
            // The old transaction-only importer used the same institution
            // label as other formats. Require a confirmed Monarch overlap
            // before offering an old imported account for consolidation.
            for (id, target) in &self.targets {
                let a = &target.account;
                if !target.create
                    && a.is_manual
                    && a.connection_id.is_none()
                    && a.external_id.is_none()
                    && a.owner_user_id == user_id
                    && matches!(a.institution_name.as_str(), "Imported" | "Monarch Import")
                    && self
                        .writes
                        .iter()
                        .any(|w| !w.insert && w.tx.account_id == *id)
                {
                    conn.execute(
                        "INSERT OR IGNORE INTO monarch_manual_accounts (account_id) VALUES (?1)",
                        [id],
                    )?;
                }
            }
            for (label, (index, id)) in &self.destinations {
                if !self.preview.accounts[*index].has_history() {
                    continue;
                }
                conn.execute(
                    "INSERT INTO monarch_account_links (user_id, source_name, account_id, invert_balances, source_id_hash) VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(user_id, source_name) DO UPDATE SET account_id = excluded.account_id, invert_balances = excluded.invert_balances,
                     source_id_hash = coalesce(excluded.source_id_hash, source_id_hash)
                     WHERE account_id <> excluded.account_id OR invert_balances <> excluded.invert_balances
                        OR (excluded.source_id_hash IS NOT NULL AND source_id_hash IS NOT excluded.source_id_hash)",
                    params![user_id, label, id, self.preview.accounts[*index].invert_balances, self.source_id_hashes.get(label)],
                )?;
            }
        }
        for c in self.create_categories.values() {
            conn.execute(
                "INSERT INTO categories (id, group_name, name, is_income, is_transfer, sort_order)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    c.id,
                    c.group_name,
                    c.name,
                    c.is_income,
                    c.is_transfer,
                    c.sort_order
                ],
            )?;
        }
        for (id, name) in &self.create_tags {
            conn.execute(
                "INSERT INTO tags (id, name) VALUES (?1, ?2)",
                params![id, name],
            )?;
        }
        let mut snapshot = conn.prepare_cached(
            "INSERT INTO account_balances (id, account_id, as_of_date, balance_cents, source)
             VALUES (?1, ?2, ?3, ?4, 'monarch_import')",
        )?;
        for row in &self.balances {
            let (_, target) = &self.destinations[&key(&row.account_name)];
            snapshot.execute(params![
                format!("bal-{}", Uuid::new_v4()),
                target,
                row.as_of_date,
                row.balance_cents
            ])?;
        }
        for (account, date) in &self.closing_balances {
            conn.execute(
                "INSERT INTO account_balances (id, account_id, as_of_date, balance_cents, source)
                 VALUES (?1, ?2, ?3, 0, 'manual')",
                params![format!("bal-{}", Uuid::new_v4()), account, date],
            )?;
        }
        let mut replace = conn.prepare_cached(
            "UPDATE account_balances SET balance_cents = ?3
             WHERE account_id = ?1 AND as_of_date = ?2 AND source = 'monarch_import'",
        )?;
        for row in &self.balance_updates {
            let (_, target) = &self.destinations[&key(&row.account_name)];
            if replace.execute(params![target, row.as_of_date, row.balance_cents])? != 1 {
                return Err(ApiError::conflict(
                    "A balance changed. Review the new preview.",
                ));
            }
        }
        let mut link = conn.prepare_cached(
            "INSERT INTO monarch_transaction_links (account_id, source_key, transaction_id)
             VALUES (?1, ?2, ?3) ON CONFLICT(account_id, source_key) DO NOTHING",
        )?;
        let mut add_tag = conn.prepare_cached(
            "INSERT OR IGNORE INTO transaction_tags (transaction_id, tag_id) VALUES (?1, ?2)",
        )?;
        for write in &self.writes {
            let t = &write.tx;
            if write.insert {
                insert_transaction_row(conn, t)?;
                if write.merchant_from_statement {
                    conn.prepare_cached(
                        "INSERT OR IGNORE INTO monarch_statement_merchants (transaction_id) VALUES (?1)",
                    )?.execute([&t.id])?;
                }
            } else if write.changed {
                // Keep settlement fields, bank ID, merchant and existing tags.
                // Only a confirmed history merge can move a split or pair.
                conn.prepare_cached(
                    "UPDATE transactions SET notes = ?1, category_id = ?2, is_transfer = ?3, updated_at = ?4,
                        ai_confidence = ?5, ai_provider_id = ?6, ai_suggested_category_id = ?7,
                        ai_scores_json = ?8, ai_privacy_scope = ?9, ai_latency_ms = ?10,
                        is_reviewed = ?13, user_locked_category = ?14,
                        is_hidden = ?15, transfer_pair_id = ?16
                     WHERE id = ?11 AND account_id = ?12"
                )?.execute(params![t.notes, t.category_id, t.is_transfer, now, t.ai_confidence, t.ai_provider_id,
                    t.ai_suggested_category_id, t.ai_scores.as_ref().map(serde_json::to_string).transpose()?,
                    t.ai_privacy_scope.map(|s| s.as_str()), t.ai_latency_ms, t.id, t.account_id,
                    t.is_reviewed, t.user_locked_category, t.is_hidden, t.transfer_pair_id])?;
                for tag in &write.new_tags {
                    add_tag.execute(params![t.id, tag])?;
                }
            }
            if let Some(original_id) = &write.original_id {
                move_history(conn, original_id, t, write.confirmed_merge, &now)?;
            }
            if let Some((date, amount)) = &write.pending_history {
                conn.prepare_cached(
                    "INSERT OR IGNORE INTO monarch_pending_history (transaction_id, posted_date, amount_cents) VALUES (?1, ?2, ?3)"
                )?.execute(params![t.id, date, amount])?;
            }
            for k in std::iter::once(&write.source_key).chain(&write.extra_keys) {
                link.execute(params![t.account_id, k, t.id])?;
            }
        }
        for (first, second) in &self.pairs {
            for (tx, peer) in [(first, second), (second, first)] {
                conn.execute(
                    "UPDATE transactions SET transfer_pair_id = ?1, updated_at = ?2 WHERE id = ?3",
                    params![peer, now, tx],
                )?;
            }
        }
        if let Some(attach) = attach {
            // Older Monarch balance imports predate the alias table. Remember
            // the source name when the owner first confirms a bank destination.
            if let Some(source) = self.preview.accounts.first() {
                conn.execute(
                    "INSERT OR IGNORE INTO monarch_account_links (user_id, source_name, account_id)
                     SELECT ?1, ?2, ?3 WHERE NOT EXISTS (
                         SELECT 1 FROM monarch_account_links WHERE user_id=?1 AND account_id=?4
                     )",
                    params![user_id, key(&source.name), attach.bank_id, attach.manual_id],
                )?;
            }
            retire_manual(conn, attach)?;
        }
        let receipt_session_tag = self
            .session_tag
            .filter(|_| self.preview.summary.new_rows > 0 || self.preview.summary.matched_rows > 0);
        let receipt_session_tag_id = if let Some(ref tag_name) = receipt_session_tag {
            let target_key = key(tag_name);
            let used_tag_ids: HashSet<&str> = self
                .writes
                .iter()
                .flat_map(|w| w.tx.tag_ids.iter().map(String::as_str))
                .collect();
            let mut stmt = conn.prepare("SELECT id, name FROM tags ORDER BY id")?;
            let mut rows = stmt.query([])?;
            let mut fallback = None;
            let mut exact = None;
            while let Some(row) = rows.next()? {
                let id: String = row.get(0)?;
                let name: String = row.get(1)?;
                if key(&name) == target_key {
                    if used_tag_ids.contains(id.as_str()) {
                        exact = Some(id);
                        break;
                    }
                    if fallback.is_none() {
                        fallback = Some(id);
                    }
                }
            }
            exact.or(fallback)
        } else {
            None
        };
        Ok(Receipt {
            summary: self.preview.summary,
            created_categories: self.preview.created_categories,
            session_tag: receipt_session_tag,
            session_tag_id: receipt_session_tag_id,
        })
    }
}

fn move_history(
    conn: &Connection,
    original: &str,
    target: &Transaction,
    confirmed: Option<HistoryMerge>,
    now: &str,
) -> ApiResult<()> {
    if original == target.id {
        conn.execute(
            "UPDATE transactions SET account_id = ?1, fingerprint = ?2, updated_at = ?3 WHERE id = ?4",
            params![target.account_id, target.fingerprint, now, original],
        )?;
        conn.execute(
            "UPDATE transactions SET account_id = ?1 WHERE parent_transaction_id = ?2",
            params![target.account_id, original],
        )?;
    }
    conn.execute(
        "INSERT INTO monarch_transaction_links (account_id, source_key, transaction_id)
         SELECT ?1, source_key, ?2 FROM monarch_transaction_links WHERE transaction_id = ?3
         ON CONFLICT(account_id, source_key) DO NOTHING",
        params![target.account_id, target.id, original],
    )?;
    if original != target.id {
        match confirmed {
            Some(HistoryMerge::Split) => {
                let moved = conn.execute(
                    "UPDATE transactions SET account_id = ?1, parent_transaction_id = ?2,
                     posted_date = ?3, authorized_date = ?4, updated_at = ?5 WHERE parent_transaction_id = ?6",
                    params![target.account_id, target.id, target.posted_date, target.authorized_date, now, original],
                )?;
                if moved < 2 {
                    return Err(ApiError::conflict(
                        "This split changed. Review the account again.",
                    ));
                }
            }
            Some(HistoryMerge::Transfer) => {
                let changed = conn.execute(
                    "UPDATE transactions SET transfer_pair_id = ?1, updated_at = ?2
                     WHERE id = ?3 AND transfer_pair_id = ?4",
                    params![target.id, now, target.transfer_pair_id, original],
                )?;
                if changed != 1 {
                    return Err(ApiError::conflict(
                        "This transfer changed. Review the account again.",
                    ));
                }
            }
            _ => {}
        }
        let deleted = conn.execute(
            "DELETE FROM transactions WHERE id = ?1 AND (?2 OR (user_locked_category = 0 AND is_reviewed = 0))
             AND (?3 OR transfer_pair_id IS NULL) AND (?4 OR is_hidden = 0) AND external_id IS NULL
             AND NOT EXISTS (SELECT 1 FROM transactions WHERE parent_transaction_id = ?1)",
            params![original, confirmed.is_some(), confirmed == Some(HistoryMerge::Transfer),
                confirmed == Some(HistoryMerge::Split)],
        )?;
        if deleted != 1 {
            return Err(ApiError::conflict("This historical row has edits. Keep both rows or review the account before linking."));
        }
        // An old split undo would delete the children now owned by the bank.
        conn.execute(
            "UPDATE op_log SET undone_at = ?1 WHERE entity_type='transaction' AND entity_id=?2 AND undone_at IS NULL",
            params![now, original],
        )?;
    }
    Ok(())
}

fn retire_manual(conn: &Connection, attach: &Attach) -> ApiResult<()> {
    let ids = [&attach.bank_id, &attach.manual_id];
    // A deleted row has no current account to move and cannot be restored
    // into the retired account. Preserve the audit record without offering undo.
    conn.execute(
        "UPDATE op_log SET undone_at = ?1
         WHERE entity_type = 'transaction' AND op_kind = 'delete' AND undone_at IS NULL
           AND json_extract(before_json, '$.account_id') = ?2",
        params![Utc::now().to_rfc3339(), attach.manual_id],
    )?;
    conn.execute(
        "UPDATE monarch_account_links SET account_id = ?1 WHERE account_id = ?2",
        ids,
    )?;
    conn.execute(
        "UPDATE recurring_series SET account_id = ?1 WHERE account_id = ?2",
        ids,
    )?;
    for rule in load_all_rules(conn)? {
        let mut conditions = rule.conditions;
        if let Some(accounts) = conditions.account_ids.as_mut() {
            if accounts.contains(&attach.manual_id) {
                accounts.retain(|id| id != &attach.manual_id);
                if !accounts.contains(&attach.bank_id) {
                    accounts.push(attach.bank_id.clone());
                }
                conn.execute(
                    "UPDATE rules SET conditions_json = ?1 WHERE id = ?2",
                    params![serde_json::to_string(&conditions)?, rule.id],
                )?;
            }
        }
    }
    let deleted = conn.execute(
        "DELETE FROM accounts WHERE id = ?1 AND is_manual = 1 AND connection_id IS NULL
         AND id IN (SELECT account_id FROM monarch_manual_accounts)
         AND NOT EXISTS (SELECT 1 FROM transactions WHERE account_id = ?1)",
        [&attach.manual_id],
    )?;
    if deleted != 1 {
        return Err(ApiError::conflict(
            "Some history could not be moved. No accounts were changed.",
        ));
    }
    Ok(())
}
