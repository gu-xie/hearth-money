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
