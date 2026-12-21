//! Per-file-import undo. A batch records only actual writes. Check every
//! post-image and every dependent row again inside the purge transaction.
//! Never infer ownership from dates, account names, or an "imported" flag.
use super::*;
use rusqlite::{params, types::ValueRef, OptionalExtension};

struct Table {
    name: &'static str,
    first: &'static str,
    second: Option<&'static str>,
    // Only fields Plan::apply mutates on pre-existing rows can be restored.
    updates: &'static [&'static str],
}

impl Table {
    const fn new(
        name: &'static str,
        first: &'static str,
        second: Option<&'static str>,
        updates: &'static [&'static str],
    ) -> Self {
        Self {
            name,
            first,
            second,
            updates,
        }
    }
    fn keys(&self, alias: &str) -> (String, String) {
        (
            format!("{alias}.{}", self.first),
            self.second
                .map_or_else(|| "''".into(), |s| format!("{alias}.{s}")),
        )
    }
    fn join(&self, alias: &str) -> String {
        let (first, second) = self.keys(alias);
        format!("c.key1={first} AND c.key2={second}")
    }
}

// Children first. Linking previously imported accounts is a separate, explicit
// merge operation, never part of a file import's reversible mutations.
const TABLES: &[Table] = &[
    Table::new(
        "monarch_transaction_links",
        "account_id",
        Some("source_key"),
        &[],
    ),
    Table::new("monarch_pending_history", "transaction_id", None, &[]),
    Table::new("monarch_statement_merchants", "transaction_id", None, &[]),
    Table::new("transaction_tags", "transaction_id", Some("tag_id"), &[]),
    Table::new(
        "monarch_account_links",
        "user_id",
        Some("source_name"),
        &["account_id", "invert_balances", "source_id_hash"],
    ),
    Table::new("monarch_manual_accounts", "account_id", None, &[]),
    Table::new("account_balances", "id", None, &["balance_cents"]),
    Table::new(
        "transactions",
        "id",
        None,
        &[
            "notes",
            "category_id",
            "is_transfer",
            "updated_at",
            "ai_confidence",
            "ai_provider_id",
            "ai_suggested_category_id",
            "ai_scores_json",
            "ai_privacy_scope",
            "ai_latency_ms",
            "is_reviewed",
            "user_locked_category",
            "is_hidden",
            "transfer_pair_id",
        ],
    ),
    Table::new(
        "accounts",
        "id",
        None,
        &["current_balance_cents", "updated_at"],
    ),
    Table::new("tags", "id", None, &[]),
    Table::new("categories", "id", None, &[]),
];

pub(super) fn begin(conn: &Connection, id: &str) -> ApiResult<()> {
    // TEMP triggers exist only during this one locked transaction. Rollback
    // also rolls back their creation. Only fixed schema identifiers and a
    // validated, server-issued UUID are interpolated into the DDL.
    let batch =
        uuid::Uuid::parse_str(id).map_err(|_| ApiError::bad_request("Invalid import ID."))?;
    for t in TABLES {
        let name = t.name;
        let (a, b) = t.keys("NEW");
        for op in ["INSERT", "UPDATE"] {
            if op == "UPDATE" && t.updates.is_empty() {
                continue;
            }
            let before = if op == "INSERT" {
                "NULL".to_string()
            } else {
                format!(
                    "json_object({})",
                    t.updates
                        .iter()
                        .map(|s| format!("'{s}',OLD.{s}"))
                        .collect::<Vec<_>>()
                        .join(",")
                )
            };
            conn.execute_batch(&format!(
                "CREATE TEMP TRIGGER log_{name}_{op} AFTER {op} ON main.{name}
                 BEGIN INSERT INTO monarch_import_changes(import_id,entity,key1,key2,before_json)
                 VALUES ('{batch}','{name}',{a},{b},{before})
                 ON CONFLICT(import_id,entity,key1,key2) DO NOTHING; END;"
            ))?;
        }
    }
    Ok(())
}

pub(super) fn finish(conn: &Connection, id: &str) -> ApiResult<()> {
    for t in TABLES {
        let name = t.name;
        conn.execute_batch(&format!(
            "DROP TRIGGER temp.log_{name}_INSERT; DROP TRIGGER IF EXISTS temp.log_{name}_UPDATE;"
        ))?;
    }
    let fingerprints = digests(conn, id)?;
    // Legacy clients can replay an already imported file. There is nothing
    // to purge in that case and no reason to accumulate empty history rows.
    if fingerprints.is_empty() {
        conn.execute(
            "DELETE FROM monarch_imports WHERE id=?1 AND choices_json IS NULL",
            [id],
        )?;
        conn.execute(
            "UPDATE monarch_imports SET summary_json=NULL WHERE id=?1",
            [id],
        )?;
        return Ok(());
    }
    let digest = serde_json::to_string(&fingerprints)?;
    conn.execute(
        "UPDATE monarch_imports SET digest=?2 WHERE id=?1",
        params![id, digest],
    )?;
    Ok(())
}

fn hash_row_columns(hash: &mut Sha256, row: &rusqlite::Row<'_>, columns: usize) -> ApiResult<()> {
    for i in 0..columns {
        match row.get_ref(i)? {
            ValueRef::Null => hash.update([0]),
            ValueRef::Integer(n) => {
                hash.update([1]);
                hash.update(n.to_le_bytes());
            }
            ValueRef::Real(n) => {
                hash.update([2]);
                hash.update(n.to_le_bytes());
            }
            ValueRef::Text(s) | ValueRef::Blob(s) => {
                hash.update([3]);
                hash.update((s.len() as u64).to_le_bytes());
                hash.update(s);
            }
        }
    }
    Ok(())
}

/// Computes the legacy v7 17-column accounts digest for pre-migration-0008 imports
/// when every tracked account row still carries untouched default v8 columns
/// (`is_name_custom = 0` and `provider_name IS NULL`).
fn legacy_v7_accounts_digest(conn: &Connection, id: &str) -> ApiResult<Option<String>> {
    let mut stmt = conn.prepare(
        "SELECT c.key1, c.key2,
                t.id, t.connection_id, t.owner_user_id, t.visibility, t.external_id, t.name,
                t.mask, t.institution_name, t.account_type, t.account_subtype, t.currency,
                t.current_balance_cents, t.available_balance_cents, t.is_manual, t.is_hidden,
                t.created_at, t.updated_at,
                t.is_name_custom, t.provider_name
         FROM monarch_import_changes c
         LEFT JOIN accounts t ON t.id = c.key1
         WHERE c.import_id = ?1 AND c.entity = 'accounts'
         ORDER BY c.key1, c.key2",
    )?;
    let mut rows = stmt.query([id])?;
    let mut hash = Sha256::new();
    let mut any = false;
    while let Some(row) = rows.next()? {
        any = true;
        // If an account row exists and has been customized or synced under v8,
        // it no longer matches an untouched pre-v8 snapshot.
        let exists = !matches!(row.get_ref(2)?, ValueRef::Null);
        if exists {
            let is_custom = row.get::<_, i64>(19)?;
            let has_provider = !matches!(row.get_ref(20)?, ValueRef::Null);
            if is_custom != 0 || has_provider {
                return Ok(None);
            }
        }
        hash_row_columns(&mut hash, row, 19)?;
    }
    if any {
        Ok(Some(hex::encode(hash.finalize())))
    } else {
        Ok(None)
    }
}

// The encrypted journal only needs a fingerprint of the final state. No
// second copy of each inserted transaction or balance is needed.
fn digests(conn: &Connection, id: &str) -> ApiResult<BTreeMap<String, String>> {
    let mut result = BTreeMap::new();
    for t in TABLES {
        let mut stmt = conn.prepare(&format!(
            "SELECT c.key1,c.key2,t.* FROM monarch_import_changes c LEFT JOIN {} t ON {}
             WHERE c.import_id=?1 AND c.entity=?2 ORDER BY c.key1,c.key2",
            t.name,
            t.join("t")
        ))?;
        let columns = stmt.column_count();
        let mut rows = stmt.query(params![id, t.name])?;
        let mut hash = Sha256::new();
        let mut any = false;
        while let Some(row) = rows.next()? {
            any = true;
            hash_row_columns(&mut hash, row, columns)?;
        }
        if any {
            result.insert(t.name.to_string(), hex::encode(hash.finalize()));
        }
    }
    if let Some(snapshot_digest) = surviving_manual_snapshots_digest(conn, id)? {
        result.insert("manual_balance_snapshots".to_string(), snapshot_digest);
    }
    Ok(result)
}

// Track the newest surviving balance snapshot for every existing manual
// account whose current_balance_cents this import updated. If another import
// or manual edit later backfills a snapshot between the prior balance and this
// import's newest date, restoring the old current balance would be stale.
fn surviving_manual_snapshots_digest(conn: &Connection, id: &str) -> ApiResult<Option<String>> {
    let mut stmt = conn.prepare(
        "SELECT key1 FROM monarch_import_changes
         WHERE import_id=?1 AND entity='accounts' AND before_json IS NOT NULL
         ORDER BY key1",
    )?;
    let accounts: Vec<String> = stmt
        .query_map([id], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    if accounts.is_empty() {
        return Ok(None);
    }
    let mut hash = Sha256::new();
    let mut snap_stmt = conn.prepare(
        "SELECT b.as_of_date, COALESCE(json_extract(c.before_json, '$.balance_cents'), b.balance_cents)
         FROM account_balances b
         LEFT JOIN monarch_import_changes c
           ON c.import_id=?1 AND c.entity='account_balances' AND c.key1=b.id
         WHERE b.account_id=?2 AND (c.key1 IS NULL OR c.before_json IS NOT NULL)
         ORDER BY b.as_of_date DESC, b.id DESC
         LIMIT 1",
    )?;
    for account_id in &accounts {
        hash.update((account_id.len() as u64).to_le_bytes());
        hash.update(account_id.as_bytes());
        let latest: Option<(String, i64)> = snap_stmt
            .query_row(params![id, account_id], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?;
        match latest {
            Some((date, balance)) => {
                hash.update([1]);
                hash.update((date.len() as u64).to_le_bytes());
                hash.update(date.as_bytes());
                hash.update(balance.to_le_bytes());
            }
            None => hash.update([0]),
        }
    }
    Ok(Some(hex::encode(hash.finalize())))
}

// Legacy fallback for imports committed before manual_balance_snapshots was
// recorded in the digest. Block if the newest surviving snapshot disagrees
// with the balance that purge would restore.
fn has_legacy_manual_balance_conflict(conn: &Connection, id: &str) -> ApiResult<bool> {
    let mut stmt = conn.prepare(
        "SELECT key1, json_extract(before_json, '$.current_balance_cents')
         FROM monarch_import_changes
         WHERE import_id=?1 AND entity='accounts' AND before_json IS NOT NULL",
    )?;
    let accounts: Vec<(String, Option<i64>)> = stmt
        .query_map([id], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<_, _>>()?;
    let mut snap_stmt = conn.prepare(
        "SELECT COALESCE(json_extract(c.before_json, '$.balance_cents'), b.balance_cents)
         FROM account_balances b
         LEFT JOIN monarch_import_changes c
           ON c.import_id=?1 AND c.entity='account_balances' AND c.key1=b.id
         WHERE b.account_id=?2 AND (c.key1 IS NULL OR c.before_json IS NOT NULL)
         ORDER BY b.as_of_date DESC, b.id DESC
         LIMIT 1",
    )?;
    for (account_id, restored) in accounts {
        let Some(restored_cents) = restored else {
            continue;
        };
        let latest: Option<i64> = snap_stmt
            .query_row(params![id, account_id], |r| r.get(0))
            .optional()?;
        if latest.is_some_and(|b| b != restored_cents) {
            return Ok(true);
        }
    }
    Ok(false)
}

#[derive(Serialize)]
pub(super) struct PurgePreview {
    pub revision: String,
    pub blockers: Vec<String>,
    // Each pair counts rows to remove, then rows to restore.
    effects: BTreeMap<String, [i64; 2]>,
}

// A new reference to an imported row would be silently cascaded away or
// nulled by SQLite. Check *all* foreign keys to inserted parent rows, including
// assets, recurring payments, split children, tags and later bank links.
fn dependent_blocker(
    conn: &Connection,
    id: &str,
    effects: &BTreeMap<String, [i64; 2]>,
) -> ApiResult<Option<String>> {
    let mut stmt = conn.prepare(
        "SELECT m.name, f.\"from\", f.\"table\" FROM sqlite_master m JOIN pragma_foreign_key_list(m.name) f
         WHERE m.type='table' AND f.\"table\" IN ('accounts','transactions','tags','categories')"
    )?;
    let mut refs = stmt.query([])?;
    while let Some(row) = refs.next()? {
        let child: String = row.get(0)?;
        let column: String = row.get(1)?;
        let parent: String = row.get(2)?;
        if !effects.get(&parent).is_some_and(|e| e[0] > 0) {
            continue;
        }
        if child == "monarch_statement_merchants" && parent == "transactions" {
            // Derived provenance metadata for transactions inserted by this batch
            // (including rows backfilled by migration 0007 on upgraded v6 vaults)
            // cascades automatically when the transaction is deleted.
            continue;
        }
        let own = TABLES.iter().find(|t|t.name == child).map_or_else(String::new,|t|{
            let join = t.join("x");
            format!("AND NOT EXISTS (SELECT 1 FROM monarch_import_changes c WHERE c.import_id=?1 AND c.entity=?3 AND {join})")
        });
        let child = child.replace('"', "\"\"");
        let column = column.replace('"', "\"\"");
        let sql = format!(
            "SELECT EXISTS(SELECT 1 FROM \"{child}\" x WHERE x.\"{column}\" IN
             (SELECT key1 FROM monarch_import_changes WHERE import_id=?1 AND entity=?2 AND before_json IS NULL) {own})"
        );
        let mut query = conn.prepare(&sql)?;
        let args = [id, parent.as_str(), child.as_str()];
        if query.query_row(
            rusqlite::params_from_iter(&args[..query.parameter_count()]),
            |r| r.get::<_, bool>(0),
        )? {
            return Ok(Some(
                "Other records now depend on this history. Remove those links or undo the newer import first.".into(),
            ));
        }
    }
    // Stored rule and report filters refer to IDs inside JSON, not foreign keys.
    let has_rule_or_report: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM monarch_import_changes c
         WHERE import_id=?1 AND entity IN ('accounts','tags','categories') AND before_json IS NULL
         AND (EXISTS (SELECT 1 FROM rules WHERE instr(conditions_json,c.key1) OR instr(actions_json,c.key1))
           OR EXISTS (SELECT 1 FROM saved_reports WHERE instr(query_json,c.key1))))",
        [id],
        |row| row.get(0),
    )?;
    if has_rule_or_report {
        return Ok(Some(
            "Other records now depend on this history. Remove those links or undo the newer import first.".into(),
        ));
    }
    let has_op_log: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM monarch_import_changes c
         WHERE import_id=?1 AND entity IN ('accounts','tags','categories') AND before_json IS NULL
         AND EXISTS (SELECT 1 FROM op_log WHERE undone_at IS NULL AND (instr(before_json,c.key1) OR instr(after_json,c.key1))))",
        [id],
        |row| row.get(0),
    )?;
    if has_op_log {
        return Ok(Some(
            "Undo history still references records created by this import. Undo or clear those actions before reversing this batch.".into(),
        ));
    }
    Ok(None)
}

fn lost_access(conn: &Connection, id: &str, user: &str) -> ApiResult<bool> {
    // A household account can have become private since the import.
    Ok(conn.query_row(
        "WITH touched(account_id) AS (
            SELECT key1 FROM monarch_import_changes WHERE import_id=?1 AND entity IN ('accounts','monarch_manual_accounts','monarch_transaction_links')
            UNION SELECT t.account_id FROM monarch_import_changes c JOIN transactions t ON t.id=c.key1
              WHERE c.import_id=?1 AND c.entity IN ('transactions','transaction_tags','monarch_pending_history','monarch_statement_merchants')
            UNION SELECT b.account_id FROM monarch_import_changes c JOIN account_balances b ON b.id=c.key1
              WHERE c.import_id=?1 AND c.entity='account_balances'
            UNION SELECT l.account_id FROM monarch_import_changes c JOIN monarch_account_links l ON l.user_id=c.key1 AND l.source_name=c.key2
              WHERE c.import_id=?1 AND c.entity='monarch_account_links'
            UNION SELECT json_extract(before_json,'$.account_id') FROM monarch_import_changes
              WHERE import_id=?1 AND entity='monarch_account_links' AND before_json IS NOT NULL
         ) SELECT EXISTS(SELECT 1 FROM touched LEFT JOIN accounts a ON a.id=touched.account_id
            WHERE a.id IS NULL OR (a.visibility='private' AND a.owner_user_id<>?2))",
        params![id,user], |r| r.get(0)
    )?)
}

pub(super) fn preview(
    conn: &Connection,
    id: &str,
    user: &str,
    digest: &str,
    version: i64,
) -> ApiResult<PurgePreview> {
    let mut stmt = conn.prepare(
        "SELECT entity,sum(before_json IS NULL),sum(before_json IS NOT NULL) FROM monarch_import_changes WHERE import_id=?1 GROUP BY entity"
    )?;
    let effects = stmt
        .query_map([id], |r| {
            Ok((r.get::<_, String>(0)?, [r.get(1)?, r.get(2)?]))
        })?
        .collect::<Result<BTreeMap<_, _>, _>>()?;
    let mut blockers = vec![];
    let expected: BTreeMap<String, String> = serde_json::from_str(digest)?;
    let current = digests(conn, id)?;
    let legacy_accounts = if expected.get("accounts") != current.get("accounts")
        && expected.contains_key("accounts")
    {
        legacy_v7_accounts_digest(conn, id)?
    } else {
        None
    };
    let legacy_missing_snapshots = !expected.contains_key("manual_balance_snapshots")
        && current.contains_key("manual_balance_snapshots");
    let key_matches = |k: &str, v: &String| -> bool {
        current.get(k) == Some(v)
            || (k == "accounts" && legacy_accounts.as_ref() == Some(v))
    };
    let expected_matches_current = expected.iter().all(|(k, v)| key_matches(k, v))
        && current.keys().all(|k| {
            expected.contains_key(k)
                || (legacy_missing_snapshots && k == "manual_balance_snapshots")
        });
    if effects.is_empty() {
        blockers.push("This import did not change any ledger data.".into());
    } else if !expected_matches_current || lost_access(conn, id, user)? {
        let mut changed_keys: Vec<_> = expected
            .iter()
            .filter(|(k, v)| !key_matches(k, v))
            .map(|(k, _)| k.as_str())
            .collect();
        changed_keys.sort();
        if changed_keys == ["manual_balance_snapshots"] {
            blockers.push(
                "Later balance snapshots affect a manual account whose current balance this import updated. Undo the newer import or remove those snapshots first.".into(),
            );
        } else {
            let changed = changed_keys
                .into_iter()
                .map(|k| match k {
                    "accounts" => "accounts",
                    "transactions" => "transactions",
                    "account_balances" | "manual_balance_snapshots" => "balances",
                    "tags" | "transaction_tags" => "tags",
                    "categories" => "categories",
                    _ => "links",
                })
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect::<Vec<_>>()
                .join(", ");
            blockers.push(if changed.is_empty() {
                "Account access changed since import. Your ledger will stay intact.".into()
            } else {
                format!("Later changes affect {changed}. Hearth can’t undo this batch without risking those changes.")
            });
        }
    } else if legacy_missing_snapshots && has_legacy_manual_balance_conflict(conn, id)? {
        blockers.push(
            "Later balance snapshots affect a manual account whose current balance this import updated. Undo the newer import or remove those snapshots first.".into(),
        );
    } else if let Some(blocker) = dependent_blocker(conn, id, &effects)? {
        blockers.push(blocker);
    } else {
        let missing_restored_cat: bool = conn.query_row(
            "SELECT EXISTS(
                 SELECT 1 FROM monarch_import_changes c
                 WHERE c.import_id = ?1
                   AND c.entity = 'transactions'
                   AND c.before_json IS NOT NULL
                   AND (
                       (json_extract(c.before_json, '$.category_id') IS NOT NULL
                        AND NOT EXISTS (
                            SELECT 1 FROM categories cat
                            WHERE cat.id = json_extract(c.before_json, '$.category_id')
                        ))
                       OR (json_extract(c.before_json, '$.ai_suggested_category_id') IS NOT NULL
                           AND NOT EXISTS (
                               SELECT 1 FROM categories cat
                               WHERE cat.id = json_extract(c.before_json, '$.ai_suggested_category_id')
                           ))
                   )
             )",
            [id],
            |r| r.get(0),
        )?;
        if missing_restored_cat {
            blockers.push(
                "A category referenced by this import's rollback snapshot no longer exists; forget this import instead."
                    .into(),
            );
        }
    }
    let revision = hex::encode(Sha256::digest(serde_json::to_vec(&(
        id, user, version, &current,
    ))?));
    Ok(PurgePreview {
        revision,
        blockers,
        effects,
    })
}

pub(super) fn restore(conn: &Connection, id: &str) -> ApiResult<()> {
    for t in TABLES {
        let name = t.name;
        let join = t.join("t");
        if !t.updates.is_empty() {
            let set = t
                .updates
                .iter()
                .map(|col| format!("{col}=json_extract(c.before_json,'$.{col}')"))
                .collect::<Vec<_>>()
                .join(",");
            conn.execute(
                &format!(
                    "UPDATE {name} AS t SET {set} FROM monarch_import_changes c
                 WHERE c.import_id=?1 AND c.entity=?2 AND {join} AND c.before_json IS NOT NULL"
                ),
                params![id, name],
            )?;
        }
        conn.execute(&format!(
            "DELETE FROM {name} WHERE rowid IN (SELECT t.rowid FROM monarch_import_changes c JOIN {name} t ON {join}
             WHERE c.import_id=?1 AND c.entity=?2 AND c.before_json IS NULL)"
        ),params![id,name])?;
    }
    Ok(())
}
