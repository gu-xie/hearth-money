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
CREATE TABLE IF NOT EXISTS account_provider_aliases (
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    alias_name TEXT NOT NULL,
    PRIMARY KEY (account_id, alias_name)
);
CREATE INDEX IF NOT EXISTS idx_acct_provider_aliases_name ON account_provider_aliases(alias_name);

CREATE TRIGGER IF NOT EXISTS trg_accounts_record_provider_alias_ins
AFTER INSERT ON accounts
WHEN NEW.provider_name IS NOT NULL AND TRIM(NEW.provider_name) != ''
BEGIN
    INSERT OR IGNORE INTO account_provider_aliases (account_id, alias_name)
    VALUES (NEW.id, LOWER(TRIM(NEW.provider_name)));
END;

CREATE TRIGGER IF NOT EXISTS trg_accounts_record_provider_alias_upd
AFTER UPDATE OF provider_name ON accounts
WHEN NEW.provider_name IS NOT NULL AND TRIM(NEW.provider_name) != ''
BEGIN
    INSERT OR IGNORE INTO account_provider_aliases (account_id, alias_name)
    VALUES (NEW.id, LOWER(TRIM(NEW.provider_name)));
END;

INSERT OR IGNORE INTO account_provider_aliases (account_id, alias_name)
SELECT id, LOWER(TRIM(provider_name))
FROM accounts
WHERE provider_name IS NOT NULL AND TRIM(provider_name) != '';

-- Tracks statement-promoted posted rows whose pending external_id was explicitly
-- removed by a prior bank sync so a subsequent settlement batch rebinds cleanly (H125).
CREATE TABLE IF NOT EXISTS retired_pending_promotions (
    transaction_id TEXT PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE
);
