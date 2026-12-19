-- A Monarch account label is a per-user alias. Bank connection identities never
-- change when an alias is matched, and a renamed bank account keeps its history.
CREATE TABLE IF NOT EXISTS monarch_account_links (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    source_name TEXT NOT NULL,
    source_id_hash TEXT,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    invert_balances INTEGER NOT NULL DEFAULT 0 CHECK (invert_balances IN (0, 1)),
    PRIMARY KEY (user_id, source_name)
);
CREATE INDEX IF NOT EXISTS idx_monarch_account ON monarch_account_links(account_id);

-- A bank and Monarch can both identify the same transaction. Keep their keys
-- independent so a later settlement / correction can still use the provider ID.
CREATE TABLE IF NOT EXISTS monarch_transaction_links (
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    source_key TEXT NOT NULL,
    transaction_id TEXT NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
    PRIMARY KEY (account_id, source_key)
);
CREATE INDEX IF NOT EXISTS idx_monarch_transaction ON monarch_transaction_links(transaction_id);

-- Only accounts created by the migration may be consolidated into a bank later.
CREATE TABLE IF NOT EXISTS monarch_manual_accounts (
    account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE
);
-- The older balance importer left both of these markers. A plain manual
-- account or an unrelated CSV import must not become a merge candidate.
INSERT OR IGNORE INTO monarch_manual_accounts (account_id)
SELECT a.id FROM accounts a
WHERE a.is_manual = 1 AND a.connection_id IS NULL AND a.external_id IS NULL
  AND a.institution_name = 'Monarch Import' AND a.currency = 'USD'
  AND EXISTS (SELECT 1 FROM account_balances b
              WHERE b.account_id = a.id AND b.source = 'monarch_import');

-- A matched bank authorization can be withdrawn before it posts. Keep the
-- original CSV date and cents just until the bank settles or drops it.
CREATE TABLE IF NOT EXISTS monarch_pending_history (
    transaction_id TEXT PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE,
    posted_date TEXT NOT NULL,
    amount_cents INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS monarch_pending_settled
AFTER UPDATE OF is_pending ON transactions WHEN OLD.is_pending = 1 AND NEW.is_pending = 0
BEGIN
    DELETE FROM monarch_pending_history WHERE transaction_id = NEW.id;
END;
