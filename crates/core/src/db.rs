//! Encrypted SQLCipher database layer and Argon2id key derivation.

use argon2::{Algorithm, Argon2, Params, Version};
use chrono::Utc;
use rusqlite::Connection;
use std::fmt;
use std::path::Path;
use thiserror::Error;
use zeroize::{Zeroize, ZeroizeOnDrop};

const INITIAL_MIGRATION_SQL: &str = include_str!("../migrations/0001_initial.sql");
const MIGRATION_0002_SQL: &str = include_str!("../migrations/0002_ai_scores.sql");
const MIGRATION_0003_SQL: &str = include_str!("../migrations/0003_tx_enrichment.sql");
const MIGRATION_0004_SQL: &str = include_str!("../migrations/0004_monarch.sql");
const MIGRATION_0005_SQL: &str = include_str!("../migrations/0005_asset_links.sql");
const MIGRATION_0006_SQL: &str = include_str!("../migrations/0006_monarch_imports.sql");
const MIGRATION_0007_SQL: &str = include_str!("../migrations/0007_monarch_provenance.sql");
const MIGRATION_0008_SQL: &str = include_str!("../migrations/0008_account_dedup_and_naming.sql");

#[derive(Debug, Error)]
pub enum DbError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("invalid master key format: {0}")]
    InvalidKey(String),
    #[error("key derivation failed: {0}")]
    Kdf(String),
    #[error("database unlock failed (incorrect key or corrupted database): {0}")]
    UnlockFailed(String),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

/// 256-bit master encryption key, zeroized automatically when dropped.
#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct MasterKey([u8; 32]);

impl fmt::Debug for MasterKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("MasterKey([REDACTED])")
    }
}

impl MasterKey {
    pub fn from_bytes(bytes: [u8; 32]) -> Self {
        Self(bytes)
    }

    /// Parses a 64-character hexadecimal string into a 32-byte `MasterKey`.
    pub fn from_hex(hex_str: &str) -> Result<Self, DbError> {
        let trimmed = hex_str.trim();
        let bytes = hex::decode(trimmed)
            .map_err(|e| DbError::InvalidKey(format!("invalid hex encoding: {e}")))?;
        let arr: [u8; 32] = bytes
            .try_into()
            .map_err(|_| DbError::InvalidKey("master key must be exactly 32 bytes (64 hex chars)".to_string()))?;
        Ok(Self(arr))
    }

    pub fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }

    pub(crate) fn to_sqlcipher_hex_pragma(&self) -> zeroize::Zeroizing<String> {
        let hex_key = zeroize::Zeroizing::new(hex::encode(self.0));
        zeroize::Zeroizing::new(format!("PRAGMA key = \"x'{}'\";", hex_key.as_str()))
    }
}

/// Derives a 256-bit `MasterKey` from a passphrase and salt using Argon2id
/// with production-strength parameters (64 MiB memory, 3 iterations, 1 lane).
pub fn derive_master_key(passphrase: &str, salt: &[u8]) -> Result<MasterKey, DbError> {
    let params = Params::new(65_536, 3, 1, Some(32))
        .map_err(|e| DbError::Kdf(format!("argon2 params: {e}")))?;
    derive_master_key_with_params(passphrase, salt, params)
}

/// Derives a 256-bit `MasterKey` with explicit Argon2id parameters
/// (useful for fast unit tests and ephemeral demo databases).
pub fn derive_master_key_with_params(
    passphrase: &str,
    salt: &[u8],
    params: Params,
) -> Result<MasterKey, DbError> {
    if salt.len() < 8 {
        return Err(DbError::Kdf("salt must be at least 8 bytes".to_string()));
    }
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut out = [0u8; 32];
    argon2
        .hash_password_into(passphrase.as_bytes(), salt, &mut out)
        .map_err(|e| DbError::Kdf(format!("argon2 hash: {e}")))?;
    Ok(MasterKey::from_bytes(out))
}

/// Wrapper around an encrypted SQLCipher `rusqlite::Connection`.
pub struct Database {
    conn: Connection,
}

impl Database {
    /// Opens or creates an encrypted SQLCipher database file at `path`,
    /// enables `PRAGMA foreign_keys = ON` and `PRAGMA journal_mode = WAL`,
    /// and runs pending migrations.
    pub fn open_file(path: &Path, master_key: &MasterKey) -> Result<Self, DbError> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        }
        let conn = Connection::open(path)?;
        Self::initialize_connection(conn, master_key, true)
    }

    /// Opens an ephemeral in-memory SQLCipher database (for tests and demo mode),
    /// enables `PRAGMA foreign_keys = ON`, and runs pending migrations.
    pub fn open_in_memory(master_key: &MasterKey) -> Result<Self, DbError> {
        let conn = Connection::open_in_memory()?;
        Self::initialize_connection(conn, master_key, false)
    }

    fn initialize_connection(
        conn: Connection,
        master_key: &MasterKey,
        enable_wal: bool,
    ) -> Result<Self, DbError> {
        let key_pragma = master_key.to_sqlcipher_hex_pragma();
        conn.execute_batch(key_pragma.as_str())?;

        // Verify the database can be decrypted with this key before running any DDL.
        conn.query_row("SELECT count(*) FROM sqlite_master;", [], |row| {
            row.get::<_, i64>(0)
        })
        .map_err(|e| DbError::UnlockFailed(e.to_string()))?;

        conn.execute_batch(
            "PRAGMA foreign_keys = ON;
             PRAGMA busy_timeout = 5000;
             PRAGMA temp_store = MEMORY;
             PRAGMA cache_size = -16000;",
        )?;
        if enable_wal {
            let _: String = conn.query_row("PRAGMA journal_mode = WAL;", [], |row| row.get(0))?;
        }

        let db = Self { conn };
        db.migrate()?;
        Ok(db)
    }

    /// Applies schema migrations idempotently.
    pub fn migrate(&self) -> Result<(), DbError> {
        self.conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS schema_migrations (
                version INTEGER PRIMARY KEY,
                applied_at TEXT NOT NULL
            );",
        )?;

        let current_version: i64 = self.conn.query_row(
            "SELECT COALESCE(MAX(version), 0) FROM schema_migrations;",
            [],
            |row| row.get(0),
        )?;

        if current_version < 1 {
            self.conn.execute_batch(INITIAL_MIGRATION_SQL)?;
            let now = Utc::now().to_rfc3339();
            self.conn.execute(
                "INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (1, ?1);",
                [now],
            )?;
        }

        if current_version < 2 {
            self.conn.execute_batch(MIGRATION_0002_SQL)?;
            let now = Utc::now().to_rfc3339();
            self.conn.execute(
                "INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (2, ?1);",
                [now],
            )?;
        }

        if current_version < 3 {
            self.conn.execute_batch(MIGRATION_0003_SQL)?;
            let now = Utc::now().to_rfc3339();
            self.conn.execute(
                "INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (3, ?1);",
                [now],
            )?;
        }

        if current_version < 4 {
            self.conn.execute_batch(MIGRATION_0004_SQL)?;
            self.conn.execute(
                "INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (4, ?1);",
                [Utc::now().to_rfc3339()],
            )?;
        }

        if current_version < 5 {
            self.conn.execute_batch(MIGRATION_0005_SQL)?;
            self.conn.execute(
                "INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (5, ?1);",
                [Utc::now().to_rfc3339()],
            )?;
        }

        if current_version < 6 {
            self.conn.execute_batch(MIGRATION_0006_SQL)?;
            self.conn.execute(
                "INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (6, ?1);",
                [Utc::now().to_rfc3339()],
            )?;
        }

        if current_version < 7 {
            self.conn.execute_batch(MIGRATION_0007_SQL)?;
            self.conn.execute(
                "INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (7, ?1);",
                [Utc::now().to_rfc3339()],
            )?;
        }

        if current_version < 8 {
            let has_col = |col: &str| -> Result<bool, DbError> {
                let mut stmt = self.conn.prepare("PRAGMA table_info(accounts)")?;
                let names = stmt
                    .query_map([], |r| r.get::<_, String>(1))?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(names.iter().any(|n| n == col))
            };
            if !has_col("is_name_custom")? {
                self.conn.execute_batch(
                    "ALTER TABLE accounts ADD COLUMN is_name_custom INTEGER NOT NULL DEFAULT 0 CHECK (is_name_custom IN (0, 1));",
                )?;
            }
            if !has_col("provider_name")? {
                self.conn
                    .execute_batch("ALTER TABLE accounts ADD COLUMN provider_name TEXT;")?;
            }
            self.conn.execute_batch(MIGRATION_0008_SQL)?;
            self.conn.execute(
                "INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (8, ?1);",
                [Utc::now().to_rfc3339()],
            )?;
        }

        // Ensure `vault_state`, `account_provider_aliases` (with provenance columns),
        // `privacy_marker_aliases`, triggers, and `statement_promoted_pending` exist
        // unconditionally (including on pre-existing v8 dev DBs).
        let alias_table_has_provenance: bool = {
            let mut stmt = self.conn.prepare("PRAGMA table_info(account_provider_aliases)")?;
            let cols = stmt
                .query_map([], |r| r.get::<_, String>(1))?
                .collect::<Result<Vec<_>, _>>()?;
            cols.is_empty() || cols.iter().any(|c| c == "source_connection_id")
        };
        if !alias_table_has_provenance {
            self.conn.execute_batch(
                "DROP TRIGGER IF EXISTS trg_accounts_record_provider_alias_ins;
                 DROP TRIGGER IF EXISTS trg_accounts_record_legacy_provider_alias_upd;
                 DROP TRIGGER IF EXISTS trg_accounts_record_provider_alias_upd;
                 ALTER TABLE account_provider_aliases RENAME TO _account_provider_aliases_old;
                 CREATE TABLE account_provider_aliases (
                     account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                     alias_name TEXT NOT NULL,
                     source_connection_id TEXT NOT NULL DEFAULT '',
                     source_external_id TEXT NOT NULL DEFAULT '',
                     PRIMARY KEY (account_id, alias_name, source_connection_id, source_external_id)
                 );
                 INSERT OR IGNORE INTO account_provider_aliases (account_id, alias_name, source_connection_id, source_external_id)
                 SELECT old.account_id, old.alias_name, '', ''
                 FROM _account_provider_aliases_old old
                 WHERE NOT EXISTS (
                     SELECT 1
                     FROM connection_account_links l
                     JOIN accounts a ON a.id = old.account_id
                     WHERE l.account_id = old.account_id
                       AND l.action = 'linked'
                       AND LOWER(TRIM(COALESCE(l.source_name, ''))) = LOWER(TRIM(old.alias_name))
                       AND LOWER(TRIM(COALESCE(a.provider_name, ''))) != LOWER(TRIM(old.alias_name))
                       AND LOWER(TRIM(a.name)) != LOWER(TRIM(old.alias_name))
                 );
                 DROP TABLE _account_provider_aliases_old;",
            )?;
        }
        self.conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS vault_state (
                 key TEXT PRIMARY KEY,
                 value TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS account_provider_aliases (
                 account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                 alias_name TEXT NOT NULL,
                 source_connection_id TEXT NOT NULL DEFAULT '',
                 source_external_id TEXT NOT NULL DEFAULT '',
                 PRIMARY KEY (account_id, alias_name, source_connection_id, source_external_id)
             );
             CREATE INDEX IF NOT EXISTS idx_acct_provider_aliases_name
                 ON account_provider_aliases(alias_name);
             CREATE INDEX IF NOT EXISTS idx_acct_provider_aliases_source
                 ON account_provider_aliases(source_connection_id, source_external_id);
             CREATE TABLE IF NOT EXISTS privacy_marker_aliases (
                 connection_id TEXT NOT NULL,
                 external_id TEXT NOT NULL,
                 alias_name TEXT NOT NULL,
                 PRIMARY KEY (connection_id, external_id, alias_name),
                 FOREIGN KEY (connection_id, external_id)
                     REFERENCES connection_account_links(connection_id, external_id)
                     ON DELETE CASCADE
             );
             CREATE TRIGGER IF NOT EXISTS trg_accounts_record_provider_alias_ins
             AFTER INSERT ON accounts
             WHEN NEW.provider_name IS NOT NULL AND TRIM(NEW.provider_name) != ''
             BEGIN
                 INSERT OR IGNORE INTO account_provider_aliases (account_id, alias_name, source_connection_id, source_external_id)
                 VALUES (NEW.id, LOWER(TRIM(NEW.provider_name)), '', '');
             END;
             CREATE TRIGGER IF NOT EXISTS trg_accounts_record_legacy_provider_alias_upd
             BEFORE UPDATE OF provider_name ON accounts
             WHEN OLD.provider_name IS NULL
               AND OLD.is_name_custom = 0
               AND (OLD.connection_id IS NOT NULL OR OLD.is_manual = 0)
               AND TRIM(OLD.name) != ''
             BEGIN
                 INSERT OR IGNORE INTO account_provider_aliases (account_id, alias_name, source_connection_id, source_external_id)
                 VALUES (OLD.id, LOWER(TRIM(OLD.name)), '', '');
             END;
             CREATE TRIGGER IF NOT EXISTS trg_accounts_record_provider_alias_upd
             AFTER UPDATE OF provider_name ON accounts
             WHEN NEW.provider_name IS NOT NULL AND TRIM(NEW.provider_name) != ''
             BEGIN
                 INSERT OR IGNORE INTO account_provider_aliases (account_id, alias_name, source_connection_id, source_external_id)
                 VALUES (NEW.id, LOWER(TRIM(NEW.provider_name)), '', '');
             END;
             INSERT OR IGNORE INTO account_provider_aliases (account_id, alias_name, source_connection_id, source_external_id)
             SELECT id, LOWER(TRIM(provider_name)), '', ''
             FROM accounts
             WHERE provider_name IS NOT NULL AND TRIM(provider_name) != '';
             INSERT OR IGNORE INTO account_provider_aliases (account_id, alias_name, source_connection_id, source_external_id)
             SELECT id, LOWER(TRIM(name)), '', ''
             FROM accounts
             WHERE provider_name IS NULL
               AND is_name_custom = 0
               AND (connection_id IS NOT NULL OR is_manual = 0)
               AND TRIM(name) != '';
             INSERT OR IGNORE INTO account_provider_aliases (account_id, alias_name, source_connection_id, source_external_id)
             SELECT l.account_id, LOWER(TRIM(l.source_name)), l.connection_id, l.external_id
             FROM connection_account_links l
             JOIN accounts a ON a.id = l.account_id
             JOIN connections c ON c.id = l.connection_id
             WHERE l.action = 'linked'
               AND l.account_id IS NOT NULL
               AND TRIM(COALESCE(l.source_name, '')) != ''
               AND (a.visibility = 'shared' OR a.owner_user_id = c.owner_user_id);
             CREATE TABLE IF NOT EXISTS statement_promoted_pending (
                 transaction_id TEXT PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE,
                 retired INTEGER NOT NULL DEFAULT 0 CHECK (retired IN (0, 1))
             );
             CREATE TABLE IF NOT EXISTS account_type_locks (
                 account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE
             );
             CREATE INDEX IF NOT EXISTS idx_transactions_visible_date
                 ON transactions(is_hidden, posted_date DESC, created_at DESC);
             CREATE INDEX IF NOT EXISTS idx_transactions_triage_date
                 ON transactions(is_hidden, is_reviewed, posted_date DESC, created_at DESC);",
        )?;

        Ok(())
    }

    pub fn conn(&self) -> &Connection {
        &self.conn
    }

    pub fn conn_mut(&mut self) -> &mut Connection {
        &mut self.conn
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn test_key(byte: u8) -> MasterKey {
        MasterKey::from_bytes([byte; 32])
    }

    #[test]
    fn sqlcipher_encrypts_file_and_rejects_wrong_key() {
        let dir = tempdir().expect("tempdir");
        let db_path = dir.path().join("encrypted.db");
        let key = test_key(0x42);

        {
            let db = Database::open_file(&db_path, &key).expect("open encrypted db");
            db.conn()
                .execute(
                    "INSERT INTO tags (id, name, color) VALUES ('t1', 'SuperSecretTagName', '#ffffff')",
                    [],
                )
                .expect("insert tag");
        }

        // Verify the raw file on disk is NOT plaintext SQLite and does not contain our string.
        let raw_bytes = std::fs::read(&db_path).expect("read db file");
        assert!(
            !raw_bytes.starts_with(b"SQLite format 3\0"),
            "SQLCipher file must not start with plaintext SQLite header"
        );
        assert!(
            !raw_bytes
                .windows(b"SuperSecretTagName".len())
                .any(|w| w == b"SuperSecretTagName"),
            "plaintext data must not appear in encrypted database file"
        );

        // Wrong key must fail to unlock.
        let wrong_key = test_key(0x99);
        let err = Database::open_file(&db_path, &wrong_key)
            .err()
            .expect("wrong key must fail");
        assert!(matches!(err, DbError::UnlockFailed(_)));

        // Correct key reopens and reads data.
        let reopened = Database::open_file(&db_path, &key).expect("reopen with right key");
        let name: String = reopened
            .conn()
            .query_row("SELECT name FROM tags WHERE id = 't1'", [], |r| r.get(0))
            .expect("query tag");
        assert_eq!(name, "SuperSecretTagName");
    }

    #[test]
    fn argon2id_key_derivation_is_deterministic() {
        let params = Params::new(4096, 1, 1, Some(32)).unwrap();
        let salt = b"0123456789abcdef";
        let k1 = derive_master_key_with_params("correct horse battery staple", salt, params.clone())
            .expect("kdf 1");
        let k2 = derive_master_key_with_params("correct horse battery staple", salt, params.clone())
            .expect("kdf 2");
        let k3 = derive_master_key_with_params("different passphrase", salt, params).expect("kdf 3");

        assert_eq!(k1.as_bytes(), k2.as_bytes());
        assert_ne!(k1.as_bytes(), k3.as_bytes());
        assert_eq!(format!("{k1:?}"), "MasterKey([REDACTED])");
    }

    #[test]
    fn fts5_triggers_index_insert_update_delete() {
        let db = Database::open_in_memory(&test_key(0x11)).expect("in-memory db");
        let conn = db.conn();

        conn.execute(
            "INSERT INTO users (id, email, display_name, role, password_hash, created_at, updated_at)
             VALUES ('u1', 'a@b.c', 'Alex', 'admin', 'hash', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, created_at, updated_at)
             VALUES ('a1', 'u1', 'shared', 'Checking', 'Chase', 'checking', 'USD', 100000, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO transactions (id, account_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, created_at, updated_at)
             VALUES ('tx1', 'a1', 'fp1', '2026-12-01', -675, 'USD', 'SQ *BLUE BOTTLE SF', 'Blue Bottle Coffee', 'Morning espresso', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')",
            [],
        )
        .unwrap();

        let count: i64 = conn
            .query_row(
                "SELECT count(*) FROM transactions t JOIN transactions_fts f ON t.rowid = f.rowid WHERE transactions_fts MATCH 'espresso'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(count, 1);

        // Update notes and verify FTS5 updates cleanly.
        conn.execute(
            "UPDATE transactions SET notes = 'Afternoon matcha' WHERE id = 'tx1'",
            [],
        )
        .unwrap();

        let old_count: i64 = conn
            .query_row(
                "SELECT count(*) FROM transactions_fts WHERE transactions_fts MATCH 'espresso'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let new_count: i64 = conn
            .query_row(
                "SELECT count(*) FROM transactions_fts WHERE transactions_fts MATCH 'matcha'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(old_count, 0);
        assert_eq!(new_count, 1);

        // Delete and verify removal from FTS5.
        conn.execute("DELETE FROM transactions WHERE id = 'tx1'", [])
            .unwrap();
        let after_del: i64 = conn
            .query_row(
                "SELECT count(*) FROM transactions_fts WHERE transactions_fts MATCH 'matcha'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(after_del, 0);
    }

    #[test]
    fn upgrades_existing_v1_sqlcipher_db_without_data_loss() {
        let dir = tempdir().expect("tempdir");
        let db_path = dir.path().join("legacy_v1.db");
        let key = test_key(0x55);

        // Create a v0001 encrypted database manually (simulating an existing /data/hearth.db).
        {
            let conn = Connection::open(&db_path).expect("open raw v1 db");
            let key_pragma = key.to_sqlcipher_hex_pragma();
            conn.execute_batch(key_pragma.as_str()).unwrap();
            conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
            conn.execute_batch(INITIAL_MIGRATION_SQL).unwrap();
            conn.execute(
                "INSERT INTO schema_migrations (version, applied_at) VALUES (1, '2026-01-01T00:00:00Z')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO users (id, email, display_name, role, password_hash, created_at, updated_at)
                 VALUES ('u1', 'owner@hearth.local', 'Owner', 'admin', 'hash', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO accounts (id, owner_user_id, visibility, name, institution_name, account_type, currency, current_balance_cents, created_at, updated_at)
                 VALUES ('a1', 'u1', 'shared', 'Checking', 'Chase', 'checking', 'USD', 250000, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO transactions (id, account_id, fingerprint, posted_date, amount_cents, currency, raw_name, merchant_name, notes, created_at, updated_at)
                 VALUES ('tx-legacy', 'a1', 'fp-legacy', '2026-06-15', -4250, 'USD', 'LEGACY COFFEE', 'Legacy Coffee', 'Preserved', '2026-06-15T10:00:00Z', '2026-06-15T10:00:00Z')",
                [],
            )
            .unwrap();
        }

        // Reopen with Database::open_file -> automatically applies subsequent migrations.
        let upgraded = Database::open_file(&db_path, &key).expect("upgrade v1 -> latest");
        let conn = upgraded.conn();

        let version: i64 = conn
            .query_row("SELECT MAX(version) FROM schema_migrations", [], |r| r.get(0))
            .unwrap();
        assert_eq!(version, 8);
        let (is_custom, prov_name): (i64, Option<String>) = conn
            .query_row(
                "SELECT is_name_custom, provider_name FROM accounts WHERE id = 'a1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(is_custom, 0);
        assert!(prov_name.is_none());
        let link_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM connection_account_links", [], |r| r.get(0))
            .unwrap();
        assert_eq!(link_count, 0);

        // Existing transaction is preserved with NULL AI score & provider enrichment columns.
        struct LegacyRow {
            merchant: String,
            scores: Option<String>,
            scope: Option<String>,
            latency: Option<i64>,
            pcat: Option<String>,
            pchan: Option<String>,
        }
        let legacy = conn
            .query_row(
                "SELECT merchant_name, ai_scores_json, ai_privacy_scope, ai_latency_ms,
                        provider_category, payment_channel
                 FROM transactions WHERE id = 'tx-legacy'",
                [],
                |r| {
                    Ok(LegacyRow {
                        merchant: r.get(0)?,
                        scores: r.get(1)?,
                        scope: r.get(2)?,
                        latency: r.get(3)?,
                        pcat: r.get(4)?,
                        pchan: r.get(5)?,
                    })
                },
            )
            .unwrap();
        assert_eq!(legacy.merchant, "Legacy Coffee");
        assert!(legacy.scores.is_none());
        assert!(legacy.scope.is_none());
        assert!(legacy.latency.is_none());
        assert!(legacy.pcat.is_none());
        assert!(legacy.pchan.is_none());

        // New columns accept writes cleanly, and re-running migrate() is idempotent.
        conn.execute(
            "UPDATE transactions
             SET ai_scores_json = '{\"Coffee & Cafes\":0.94}', ai_privacy_scope = 'on_this_host', ai_latency_ms = 14
             WHERE id = 'tx-legacy'",
            [],
        )
        .unwrap();
        upgraded.migrate().expect("idempotent re-migrate");
    }
}
