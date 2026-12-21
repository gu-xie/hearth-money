-- Cross-connection account deduplication links (columns is_name_custom and
-- provider_name on accounts are added idempotently by Database::migrate).

CREATE TABLE IF NOT EXISTS connection_account_links (
    connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
    external_id TEXT NOT NULL,
    account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
    action TEXT NOT NULL CHECK (action IN ('linked', 'separate', 'ignored')),
    match_reason TEXT,
    source_name TEXT,
    source_institution TEXT,
    source_mask TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (connection_id, external_id)
);

CREATE INDEX IF NOT EXISTS idx_conn_acct_links_account ON connection_account_links(account_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_conn_acct_links_conn_acct
    ON connection_account_links(connection_id, account_id)
    WHERE account_id IS NOT NULL AND action = 'linked';

CREATE TABLE IF NOT EXISTS vault_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

-- Historical bank-reported provider names per account so older statements continue
-- resolving renamed Private accounts even after the bank also changes the product label (H123).
-- `source_connection_id` / `source_external_id` track secondary-feed provenance (empty for
-- primary account aliases) so separating a secondary feed cleanly detaches its aliases (M57).
CREATE TABLE IF NOT EXISTS account_provider_aliases (
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    alias_name TEXT NOT NULL,
    source_connection_id TEXT NOT NULL DEFAULT '',
    source_external_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (account_id, alias_name, source_connection_id, source_external_id)
);
CREATE INDEX IF NOT EXISTS idx_acct_provider_aliases_name ON account_provider_aliases(alias_name);
CREATE INDEX IF NOT EXISTS idx_acct_provider_aliases_source
    ON account_provider_aliases(source_connection_id, source_external_id);

-- Preserves historical provider aliases on detached Private markers across account deletion/purge
-- so renamed maskless Private accounts stay protected after deletion (H136).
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

-- Backfill legacy pre-v8 connected account names without mutating `accounts`
-- so Monarch rollback digests over `accounts` remain intact (H129).
INSERT OR IGNORE INTO account_provider_aliases (account_id, alias_name, source_connection_id, source_external_id)
SELECT id, LOWER(TRIM(name)), '', ''
FROM accounts
WHERE provider_name IS NULL
  AND is_name_custom = 0
  AND (connection_id IS NOT NULL OR is_manual = 0)
  AND TRIM(name) != '';

-- Backfill eligible linked secondary-feed provider names with link provenance (H130/M57).
INSERT OR IGNORE INTO account_provider_aliases (account_id, alias_name, source_connection_id, source_external_id)
SELECT l.account_id, LOWER(TRIM(l.source_name)), l.connection_id, l.external_id
FROM connection_account_links l
JOIN accounts a ON a.id = l.account_id
JOIN connections c ON c.id = l.connection_id
WHERE l.action = 'linked'
  AND l.account_id IS NOT NULL
  AND TRIM(COALESCE(l.source_name, '')) != ''
  AND (a.visibility = 'shared' OR a.owner_user_id = c.owner_user_id);

-- Tracks proven ID-less statement promotions of pending bank transactions (`retired = 0`
-- while still holding pending external_id `P`; `retired = 1` once a bank sync removes `P`
-- and detaches external_id so a subsequent settlement `S` rebinds cleanly — H125/H132).
CREATE TABLE IF NOT EXISTS statement_promoted_pending (
    transaction_id TEXT PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE,
    retired INTEGER NOT NULL DEFAULT 0 CHECK (retired IN (0, 1))
);
