-- Values stay in account_balances so net worth counts each asset and debt once.
-- A provider reference (ZPID or VIN) is private to the owner, even for shared assets.
CREATE TABLE IF NOT EXISTS asset_links (
    account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    provider_ref TEXT,
    loan_id TEXT UNIQUE REFERENCES accounts(id) ON DELETE SET NULL,
    CHECK (account_id <> loan_id)
);

-- Unlink a debt immediately if it leaves the asset's visibility scope. Hiding a
-- loan also removes its contribution to the equity displayed on the asset.
CREATE TRIGGER IF NOT EXISTS asset_scope_changed
AFTER UPDATE OF visibility, is_hidden ON accounts
WHEN NEW.visibility <> OLD.visibility OR NEW.is_hidden <> OLD.is_hidden
BEGIN
    UPDATE asset_links SET loan_id = NULL WHERE loan_id = NEW.id OR account_id = NEW.id;
END;
