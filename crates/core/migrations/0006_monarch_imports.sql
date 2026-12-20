-- Private to the importing user, including when the destination is shared.
-- Retaining source files is optional. An import without files is still reversible.
CREATE TABLE IF NOT EXISTS monarch_imports (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    version INTEGER NOT NULL CHECK (version > 0),
    updated_at TEXT NOT NULL,
    name TEXT NOT NULL,
    file_count INTEGER NOT NULL,
    choices_json TEXT,
    progress_json TEXT,
    summary_json TEXT,
    digest TEXT,
    CHECK (choices_json IS NOT NULL OR summary_json IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_monarch_imports_user ON monarch_imports(user_id, updated_at DESC);

-- Keep the large, rarely changed file payload out of checkpoint updates.
-- Rotate the source token when files or their assignments change.
CREATE TABLE IF NOT EXISTS monarch_import_files (
    import_id TEXT PRIMARY KEY REFERENCES monarch_imports(id) ON DELETE CASCADE,
    source_token TEXT NOT NULL UNIQUE,
    bytes INTEGER NOT NULL,
    files_json TEXT NOT NULL
);

-- Capture one before image per affected primary key, even for rows that are
-- subsequently tagged or paired in the same commit. NULL means newly inserted.
CREATE TABLE IF NOT EXISTS monarch_import_changes (
    import_id TEXT NOT NULL REFERENCES monarch_imports(id) ON DELETE CASCADE,
    entity TEXT NOT NULL,
    key1 TEXT NOT NULL,
    key2 TEXT NOT NULL,
    before_json TEXT,
    PRIMARY KEY (import_id, entity, key1, key2)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_transactions_pair ON transactions(transfer_pair_id) WHERE transfer_pair_id IS NOT NULL;

-- Track transactions whose stored merchant_name came from raw Original Statement
-- text during import so subsequent imports never send raw statement text to a
-- Decision provider as the Hearth-side merchant.
CREATE TABLE IF NOT EXISTS monarch_statement_merchants (
    transaction_id TEXT PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE
);
