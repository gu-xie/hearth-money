# Hearth Money — System Contracts

This document is the single source of truth for security invariants, SQLCipher schema, domain and wire types, AI decision/insights JSON contracts, and HTTP/SSE endpoints across all Rust crates and the React TypeScript SPA.

---

## 1. Security & Privacy Invariants (Hard Rules)

1. **Strict Read-Only Financial Guarantee**
   - No connector, AI provider, or API endpoint has payment, transfer, wire, or bank write-back capability.
   - All financial connections (`SimpleFIN`, `Teller BYO`, `Plaid BYO`) are read-only balance and transaction feeds.

2. **Zero Plaintext Secrets**
   - Bank credentials (SimpleFIN access URLs, Teller mTLS certificates/private keys/access tokens, Plaid `client_id`/`secret`/`access_token`) and BYO AI API keys live exclusively in the envelope-encrypted `secrets` table inside SQLCipher.
   - Each secret is encrypted with `XChaCha20-Poly1305` using a 32-byte subkey derived via `HKDF-SHA256` from the master key (`info = "hearth-money-vault-v1"`, with read-only fallback for legacy `v0.1.0` `"hearth-finance-vault-v1"` rows), with a fresh 24-byte random nonce per write and the secret key name bound as Additional Authenticated Data (AAD).
   - Key material and decrypted secrets are zeroized on drop via `zeroize`.
   - `config.toml` structs strictly use `#[serde(deny_unknown_fields)]` and reject secret fields (e.g., `api_key`, `password`, `token`, `secret`, `access_url`). Config may only reference a vault key name (e.g., `secret_key_name = "ai.insights.api_key"`).

3. **Zero Telemetry & Zero External Assets**
   - No analytics, crash reporting, external CDNs, tracking pixels, or external webfont requests.
   - Frontend uses 100% offline native system fonts and inline SVGs.
   - Server sends strict `Content-Security-Policy` disallowing external scripts, styles, and fonts.

4. **Network Transparency ("What Left My Server")**
   - Every outbound HTTP request (bank sync, AI decision, AI insights) is classified into a `PrivacyScope` (`on_this_host`, `on_your_network`, `external_host`) and recorded in `network_log`.
   - Query strings, fragments, and URL userinfo are stripped before persistence so tokens or credentials never leak into `network_log`.
   - Bank and AI HTTP clients disable automatic HTTP redirects.
   - When `privacy.local_only_mode = true`, any request targeting `external_host` is blocked before leaving the server and logged with `privacy_scope = "blocked"`.

5. **Human-in-the-Loop AI**
   - Deterministic rules always run before AI categorization.
   - AI never overrides `user_locked_category = true` and never silently saves rules.
   - Categorizations below `auto_apply_threshold` populate `ai_suggested_category_id` and route to the Triage Queue for explicit user confirmation.

6. **Multi-User Household Isolation**
   - Accounts have `visibility ∈ {"shared", "private"}`.
   - Every query scopes accounts and transactions by `visibility = 'shared' OR owner_user_id = current_user.id`.

---

## 2. Database & Encryption (`crates/core/migrations/`)

- Engine: **SQLCipher AES-256** (`rusqlite` with `bundled-sqlcipher-vendored-openssl`).
- Key derivation: `Argon2id` from user passphrase + 16-byte salt (or 64-char hex `HEARTH_MASTER_KEY`).
- Connection PRAGMAs:
  - `PRAGMA key = "x'<64-hex-chars>'";`
  - `PRAGMA foreign_keys = ON;`
  - `PRAGMA journal_mode = WAL;` (file-backed databases)
  - `PRAGMA busy_timeout = 5000;`
- Tables:
  - **Auth & Vault**: `users`, `sessions`, `vault_meta`, `secrets`
  - **Connections & Accounts**: `connections`, `accounts`, `account_balances`
  - **Ledger**: `categories`, `tags`, `transactions`, `transaction_tags`, `transactions_fts` (FTS5 virtual table with `AFTER INSERT`/`UPDATE`/`DELETE` triggers)
  - **Monarch migration** (`0004_monarch.sql`) uses `monarch_account_links` for per-user account aliases, `monarch_transaction_links` for source identities independent of bank IDs, `monarch_manual_accounts` for eligible merge sources and `monarch_pending_history` for the last known values of unsettled overlaps.
  - **Monarch import history** (`0006_monarch_imports.sql`) scopes checkpoints and receipts to the importing user. `monarch_import_files` holds opt-in encrypted source data separately from mutable choices. `monarch_import_changes` records inserted keys and prior field values inside the commit. Digests protect later changes during a reversal.
  - **Monarch merchant provenance** (`0007_monarch_provenance.sql`) records transactions whose `merchant_name` came from raw `Original Statement` text (`monarch_statement_merchants`) and backfills matching pre-existing Monarch-linked rows when upgrading from v5 or v6 so Decision API comparisons exclude raw statement text by default.
  - **Rules, Analytics & Reports**: `rules`, `category_baselines`, `recurring_series`, `saved_reports`
  - **Undo & Audit**: `op_log`, `network_log`, `schema_migrations`

---

## 3. Core Wire Types (Rust <-> TypeScript)

All monetary amounts are **signed 64-bit integer cents** (`i64` in Rust, `number` in TypeScript):
- Negative `amount_cents` = outflow / expense (e.g., `-4599` = `-$45.99`).
- Positive `amount_cents` = inflow / income / refund (e.g., `325000` = `+$3,250.00`).
- Dates use ISO-8601 `YYYY-MM-DD`; timestamps use RFC 3339 UTC (`YYYY-MM-DDTHH:MM:SSZ`).
- All enums serialize in `snake_case`.

| Enum | Values |
|---|---|
| `UserRole` | `admin`, `member` |
| `AccountVisibility` | `shared`, `private` |
| `AccountType` | `checking`, `savings`, `credit`, `investment`, `loan`, `mortgage`, `cash`, `other` |
| `ConnectorKind` | `simplefin`, `teller`, `plaid`, `manual`, `import` |
| `ConnectionStatus` | `healthy`, `needs_reauth`, `rate_limited`, `error`, `disconnected` |
| `PrivacyScope` | `on_this_host`, `on_your_network`, `external_host`, `blocked` |
| `NetworkPurpose` | `bank_sync`, `ai_decision`, `ai_insights`, `health_check` |
| `BaselineWindow` | `last_month`, `avg_3m`, `avg_6m`, `same_month_last_year` |
| `RecurringCadence` | `weekly`, `biweekly`, `monthly`, `quarterly`, `annual` |
| `RecurringStatus` | `active`, `paused`, `canceled`, `price_hike` |
| `DecisionKind` | `choice`, `score`, `yes_no` |

---

## 4. AI Decision Contract (`crates/classify`)

### `DecisionRequest`
```json
{
  "task": "categorize_transaction",
  "kind": "choice",
  "prompt": "Merchant: BLUE BOTTLE COFFEE | Raw: SQ *BLUE BOTTLE | Amount: -$6.75",
  "labels": ["Coffee & Cafes", "Dining", "Groceries", "Shopping"],
  "context": {
    "account_type": "credit",
    "amount_cents": -675
  }
}
```

### `DecisionResponse`
```json
{
  "label": "Coffee & Cafes",
  "confidence": 0.94,
  "scores": {
    "Coffee & Cafes": 0.94,
    "Dining": 0.04,
    "Groceries": 0.01,
    "Shopping": 0.01
  },
  "latency_ms": 14,
  "provider_id": "local-clef",
  "privacy_scope": "on_this_host",
  "leaves_device": false
}
```

---

## 5. Grounded Insights Contract (`crates/insights`)

### `QuerySpec` (Constrained Read-Only Query Plan)
Natural-language questions are translated into a validated `QuerySpec` executed safely by Rust against SQLCipher (never raw model-generated SQL):
```json
{
  "metric": "spend_by_category",
  "start_date": "2026-11-01",
  "end_date": "2026-11-30",
  "category_names": ["Dining"],
  "merchant_contains": null,
  "include_transfers": false,
  "limit": 20
}
```

### `InsightsAnswer`
```json
{
  "answer": "You spent $842.50 on Dining in November 2026 across 18 transactions.",
  "query_spec": { "...": "..." },
  "citations": [
    { "transaction_id": "tx-...", "merchant_name": "Osteria Mozza", "posted_date": "2026-11-14", "amount_cents": -14800 }
  ],
  "provider_id": "local-ollama",
  "privacy_scope": "on_this_host",
  "latency_ms": 310
}
```

---

## 6. HTTP & SSE API Surface (`crates/server`)

Base path: `/api/v1`

- **Auth & Household**:
  - `GET /auth/status` (setup required / vault locked / current user)
  - `POST /auth/setup` (first admin + master vault init)
  - `POST /auth/login`, `POST /auth/logout`
  - `GET /household/users`, `POST /household/users` (admin)
- **Accounts & Net Worth**:
  - `GET /accounts`, `POST /accounts`, `PATCH /accounts/:id`, `DELETE /accounts/:id`
  - `GET /accounts/net-worth?months=12` or `GET /accounts/net-worth?all=true` for the full available monthly series
- **Transactions & Triage**:
  - `GET /transactions` supports paginated FTS5 and structured search. `is:monarch` includes linked entries and their visible splits. Combine it with `is:uncategorized` to finish reviewing history.
  - `POST /transactions`, `PATCH /transactions/:id`, `DELETE /transactions/:id`
  - `POST /transactions/:id/split`, `POST /transactions/bulk`
  - `POST /undo` (reverts last `op_log` entry for current user)
- **Categories & Tags**:
  - `GET /categories`, `POST /categories`, `PATCH /categories/:id`
  - `GET /tags`, `POST /tags`
- **Connectors & Import**:
  - `GET /connections`, `POST /connections`, `DELETE /connections/:id`
  - `POST /connections/:id/sync`, `POST /connections/sync-all`, `GET /connections/:id/health`
  - `GET /connections/sync-settings`, `PATCH /connections/sync-settings`
  - `POST /connections/simplefin/claim` (claims single-use base64 setup token inside the vault)
  - `GET /connections/plaid/config`, `PUT /connections/plaid/config` (shared BYO Plaid keys stored in SQLCipher)
  - `POST /connections/plaid/link-token` (new BYO item or update-mode re-auth via `connection_id` for BYO/Managed)
  - `POST /connections/plaid/exchange` (BYO `public_token` exchange straight into SQLCipher)
  - `POST /import/preview`, `POST /import/commit` support CSV, OFX/QFX, QIF and single-file Monarch compatibility. Monarch commits require the server preview's input and revision.
  - `GET /import/monarch` returns accounts in scope, categories and the user's eligible manual account IDs. `saved_imports` indicates history support, `session_tags` indicates batch session-tag support, and `decision_pairs` indicates `decision_eligible` 1-to-1 pair support. Optional `decision_review` discloses configured destinations, routing mode (`single`, `fallback`, `compare`, or `demo`), privacy scopes, minimum confidence, demo mode, `structural_clues`, `closure_signals`, `category_mapping`, `max_batch_size` (24) and a consent revision. External Decision endpoints must use HTTPS.
  - `POST /import/monarch/decisions` accepts `{consent, questions}` with one to twenty-four bounded account (with non-PII boolean structural clues `has_transactions`, `has_balances`, `starts_with_year`, `starts_with_number`; address-like names redact street text to empty `product` + `has_street_suffix`), closure, category, or merchant-pair questions. A changed configuration returns 409. The server redacts identifiers, enforces live `local_only_mode` before every outbound attempt (primary, fallback, and shadow), caps provider responses and vault-wide concurrency, and abstains on uncalibrated confidence. Results are ordered suggestions or null with an `x-decision-failures` header distinguishing provider errors from abstentions, and no ledger writes.
  - `GET /import/monarch/history` lists the user's private draft and completed batch metadata (including optional `accounts_reviewed` and `accounts_total` progress). `POST` accepts `{input, progress, draft?}` and returns a stamp with ID, version and file token (subject to per-user draft quotas). Keep `files: []` for subsequent checkpoint writes that reuse the same source. Concurrent saves fail with 409.
  - `GET /import/monarch/history/:id` opens a retained copy (supporting `Accept: application/gzip, application/json`). `POST /import/monarch/history/:id/forget` accepts `{version}`. It discards a draft or removes only the saved files and choices of a completed import. History responses use `Cache-Control: no-store`.
  - `POST /import/monarch/history/:id/purge` with `{version}` previews effects as [remove, restore] pairs by table, blockers and a revision (returning 404 for unknown or other users' imports). Sending `{version, revision, keep_files}` rechecks access, dependencies (including surviving manual balance snapshots) and post-import values inside an immediate transaction. A successful reversal emits `import_completed`. Retained files can become a new draft. Separate bank merges have no purge entry.
  - `POST /import/monarch/preview` accepts [MonarchInput](src/contracts/monarch.ts) with files and choices, a current draft’s `saved_source` token and empty files, or an `attach` object for one historical account and bank. It returns a read-only plan with a revision, account destinations (including server-authoritative `bulk_ready` and `metadata.suggested_closed_on`), balance conflicts, new household label names, category changes, transaction decisions and blockers. Comparisons include a revision bound to the bank row (and manual source on merges), `merchant_from_statement` provenance, `bulk_eligible` flags, and `decision_eligible` flags for 1-to-1 settled visible non-split pairs (statement-only exclusion is enforced separately via `merchant_from_statement`). Dense same-day buckets are flagged `ambiguous` for individual review. The default response is JSON. Clients advertising `Accept: application/gzip, application/json` receive gzip-compressed JSON as `application/gzip` for previews over 256 KiB so larger histories can cross the vault relay.
  - `POST /import/monarch/commit` accepts `{ input, revision, draft? }` (and accepts `saved_source` with empty `files` like `/preview`, plus optional `session_tag` attached to all imported and matched transactions in the batch and returned on the receipt with exact `session_tag_id`). A supplied draft stamp must match the owner, version, full files and choices. It recomputes the plan for the authenticated user inside an immediate SQL transaction. Stale plans return 409. Unresolved accounts or row decisions return 400. A successful commit applies the whole plan and emits `import_completed`. The request limit is 16 MiB.
  - `GET /import/monarch-sample` serves synthetic CSV fixtures. `POST /import/monarch-sample` is demo-only. See the [migration walkthrough](docs/MONARCH_IMPORT.md).
- **Rules**:
  - `GET /rules`, `POST /rules`, `PATCH /rules/:id`, `DELETE /rules/:id`
  - `POST /rules/dry-run`, `POST /rules/apply`
- **Analytics & Spend Pulse**:
  - `GET /spend-pulse?month=YYYY-MM&baseline=avg_6m&pace_adjusted=true`
  - `GET /analytics/cash-flow?month=YYYY-MM`
  - `GET /recurring`, `POST /recurring/detect`
  - `GET /reports`, `POST /reports`, `DELETE /reports/:id`
- **AI Decision & Insights**:
  - `GET /ai/status`, `POST /ai/test-decision`
  - `POST /ai/ask`, `POST /ai/draft-rule`
- **Privacy & Demo**:
  - `GET /privacy/network-log`, `PATCH /privacy/local-only`
  - `GET /export/json`, `GET /export/csv`
  - `GET /events` (SSE stream for sync progress & triage updates)
  - `POST /demo/reset`, `POST /demo/switch-user` (only enabled when `demo_mode = true`)
