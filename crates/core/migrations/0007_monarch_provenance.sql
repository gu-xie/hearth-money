-- Track transactions whose merchant_name was promoted from Original Statement
-- so later Decision API comparisons exclude raw statement text by default.
CREATE TABLE IF NOT EXISTS monarch_statement_merchants (
    transaction_id TEXT PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE
);

-- Conservatively backfill pre-existing Monarch-linked transactions whose
-- merchant name matches raw_name (upgrading from schema v5 or v6).
INSERT OR IGNORE INTO monarch_statement_merchants (transaction_id)
SELECT t.id
FROM transactions t
WHERE EXISTS (
    SELECT 1 FROM monarch_transaction_links l WHERE l.transaction_id = t.id
)
  AND length(trim(t.raw_name)) > 0
  AND lower(trim(t.merchant_name)) = lower(trim(t.raw_name));
