# Hearth Money — End-to-End Verification & Walkthrough

This document records the comprehensive full-stack & interactive UX end-to-end verification of **Hearth Money** (`crates/core`, `crates/rules`, `crates/connectors`, `crates/classify`, `crates/insights`, `crates/server`, React 19 + TypeScript SPA, and multi-stage Docker deployment).

---

## 1. End-to-End Architecture & Verified Security Invariants

Hearth Money compiles into a single self-hosted Rust (`axum`) server binary (`hearth-server`) serving `/api/v1/*`, `/healthz`, `/api/v1/events` (SSE), and the static Vite/React SPA (`dist/`).

### Crate & Frontend Architecture

- **`crates/core` (`hearth-core`)**: Encrypted `SQLCipher` AES-256 database layer (`rusqlite` with `bundled-sqlcipher-vendored-openssl`, `PRAGMA foreign_keys = ON`, `PRAGMA journal_mode = WAL`, FTS5 triggers on `transactions`, idempotent schema migrations `0001_initial` -> `0002_ai_scores`), `Argon2id` key derivation, envelope-encrypted `EncryptedSqlVault` (`XChaCha20-Poly1305` + `HKDF-SHA256` per-key subkey with AAD binding and `zeroize`), strict `#[serde(deny_unknown_fields)]` `HearthConfig`, `PrivacyScope` URL classifier + `NetworkLogger`, deterministic `HEARTH_DEMO_MODE=1` generator, and reversible 12-month production sandbox seeder (`seed_sample_data_for_user` / `clear_sample_data` with AI score distributions).
- **`crates/connectors` (`hearth-connectors`)**: Strictly read-only `FinanceConnector` trait (`SimpleFIN Bridge`, `Teller BYO` mTLS, `Plaid BYO` `/transactions/sync`), `CSV` / `OFX` / `QFX` / `QIF` parsers, Monarch Money migration importer (`transactions.csv` & `balance-history.csv`), multi-stage pending-to-posted deduplication (`reconcile.rs`), and `AuditedHttpClient` (redirects disabled, `local_only_mode` enforcement).
- **`crates/rules` (`hearth-rules`)**: Ordered deterministic rule engine with live dry-run preview and retroactive execution, **Spend Pulse** rolling consumption baselines (`last_month`, `avg_3m`, `avg_6m`, `same_month_last_year`) with pace adjustment and merchant variance drivers, cross-account transfer detection, and recurring bill/price-hike detection.
- **`crates/classify` (`hearth-classify`)**: `DecisionProvider` router (`off`, `jev`, `jev_compatible`, `logprob`, `fallback`, `compare`) with deterministic-rules-first and `user_locked_category` guards.
- **`crates/insights` (`hearth-insights`)**: `InsightsProvider` translating natural-language queries into constrained read-only `QuerySpec` plans executed against SQLCipher (`qa.rs`) and plain-English rule drafts (`rule_drafter.rs`) with explicit user confirmation.
- **`crates/server` (`hearth-server`)**: Axum HTTP/SSE server providing `Argon2id` password auth + `HttpOnly; SameSite=Strict` session cookies, household `shared` vs `private` scoping, `op_log` undo (`POST /api/v1/undo`), reversible sandbox endpoints (`/api/v1/sandbox/{status,seed,clear}`) and CLI flags (`--seed-sample-data`, `--clear-sample-data`), same-origin CSRF middleware (`Origin` vs `Host` / `HEARTH_PUBLIC_URL`), strict security headers, `/healthz` SQLCipher readiness probe, `HEARTH_MASTER_KEY_FILE` support, and graceful `SIGINT`/`SIGTERM` shutdown.
- **Frontend (`src/`)**: React 19 + TypeScript SPA with smoked-graphite dark & crisp alabaster light themes (persisted via `localStorage`), URL hash routing (`#/<route>`), 100% offline native system typography, interactive inline SVG charts (`NetWorthChart`, `SankeyChart`, 12-month Income vs Expense & Net Worth bars), `tabular-nums`, `.privacy-blur` (`P`), keyboard-first triage (`J/K`, `V`, `A`, `C`, `T`, `S`, `X`, `Z`, `N`, `L`, `⌘K`), `PrivacyBadge` indicators, and responsive mobile drawer + bottom-sheet inspector (`<= 1023px` / `390px` viewport).

### Security Invariants Verified

| Invariant | Verification Evidence |
|---|---|
| **Read-Only Financial Architecture** | Zero payment/transfer/write-back endpoints exist across `crates/connectors` and `crates/server`. |
| **SQLCipher At-Rest Encryption** | Raw `/data/hearth.db` verified on disk: first 16 bytes do not match `"SQLite format 3\0"`, wrong key fails with `DbError::UnlockFailed`, and plaintext account names/emails are absent from database bytes. |
| **Zero Plaintext Secrets** | `EncryptedSqlVault` encrypts credentials (`XChaCha20-Poly1305`), `config.toml` rejects secret/unknown fields (`#[serde(deny_unknown_fields)]`), and Settings UI AI API key inputs are password-masked and cleared after save. |
| **Zero External Assets / Telemetry** | Hygiene check confirmed zero `http://` / `https://` URLs in `index.html` and `src/styles/`; live Chrome CDP `Network.requestWillBeSent` verified zero requests outside the test server origin (`data:`/`blob:` only). |
| **Security Headers & CSRF** | HTTP checks confirmed `Content-Security-Policy` (`default-src 'self'`), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy: no-referrer`; integration tests verified cross-origin mutating requests are rejected (`403`). |
| **Household Visibility Isolation** | Switching Demo user `Alex` -> `Sam` -> `Alex` hid and restored `Alex Personal Card`; backend integration tests confirmed private accounts/transactions are isolated by `visibility = 'shared' OR owner_user_id = ?`. |
| **Reversible Sandbox Isolation** | Production sandbox `seed` and `clear` (both UI/API and CLI `--seed-sample-data`) isolate sample records with dedicated prefixes, leaving real manual accounts and admin credentials untouched. |

---

## 2. Automated Test, Lint & Build Results

All checks below were executed cleanly with `CARGO_TARGET_DIR` unset:

### Rust Workspace (`cargo test --workspace --locked` & `cargo clippy`)

- **Command**: `cargo test --workspace --locked` -> **70 passed, 0 failed, 0 ignored**
  - `hearth-classify` (unit): **8 passed** (`jev`, `logprob`, `mock`, `router`, `tasks`)
  - `hearth-connectors` (unit): **17 passed** (`import`, `mock`, `monarch`, `plaid`, `reconcile`, `simplefin`, `teller`, HTTP/date/cents)
  - `hearth-core` (unit): **16 passed** (`config`, `db` incl. `0001` -> `0002` SQLCipher migration, `demo` + idempotent reversible 12-month sample seeder & clear, `privacy`, `vault`)
  - `hearth-insights` (unit): **5 passed** (`provider`, `qa`, `rule_drafter`)
  - `hearth-rules` (unit): **10 passed** (`engine`, `recurring`, `spend_pulse`, `transfers`)
  - `hearth-server` (`main.rs` unit): **4 passed** (`HEARTH_MASTER_KEY_FILE`, existing DB key guard, config overrides)
  - `hearth-server` (`tests/api_integration.rs`): **10 passed** (`auth`, household isolation, triage/splits/undo/search, category-group search filter, Spend Pulse/rules/import/AI/privacy, sandbox seed/status/clear/AI scores/RBAC, CLI `--seed-sample-data`/`--clear-sample-data`, CSRF origin check, `/healthz`, fail-fast & `SIGTERM` shutdown)
- **Command**: `cargo clippy --workspace --all-targets -- -D warnings` -> **0 warnings, exit code 0**

### Frontend (`pnpm typecheck && pnpm test && pnpm build`)

- **Typecheck**: `pnpm typecheck` (`tsc --noEmit`) -> **0 errors, exit code 0**
- **Unit / Component Tests**: `pnpm test` (`vitest run`) -> **7 test files, 24 tests passed**
  - `src/__tests__/auth.test.tsx` (6 tests: Setup Wizard, Login + 401 handling, `ApiError`, SSE `/api/v1/events`, connector vault fields, Settings admin forms & export links)
  - `src/__tests__/import.test.tsx` (1 test: Monarch sample import preview, duplicate detection, new-row commit)
  - `src/__tests__/primitives.test.tsx` (3 tests: `PrivacyBadge` scopes, `VariancePill` thresholds, `MoneyCell` formatting & `.privacy-blur`)
  - `src/__tests__/spendPulse.test.tsx` (1 test: baseline switching & Pace Adjusted toggle)
  - `src/__tests__/triage.test.tsx` (2 tests: `J/K`/`V`/`Z` triage navigation & undo, `P` privacy blur toggle)
  - `src/__tests__/uxShellAccounts.test.tsx` (6 tests: `⌘K` keyboard navigation & URL hash updates, initial route hash restore, empty-vault onboarding + 1-click sample seed, manual account create/inline balance edit/delete, `N` NewTransactionModal + `Z` undo, `NetWorthChart` timeframes & `SankeyChart` click drilldown)
  - `src/__tests__/uxViewsErgonomics.test.tsx` (5 tests: Triage AI breakdown/`A` accept/quick filter chips/inline edit/delete+`Z`, Spend Pulse month nav & Variance Driver drilldown, Rules clean builder/example chips/priority reorder/retroactive apply, Recurring Re-detect & Reports Income vs Expense + Saved Report delete, Import dropzone & Settings Local-Only pill switch/3-card AI grid/Sandbox card)
- **Production Bundle**: `pnpm build` (`vite build`) -> built `dist/index.html`, `dist/assets/index-*.css`, `dist/assets/index-*.js` with zero errors.

---

## 3. Docker Image & Compose Verification

- **Compose validation**:
  - `docker compose config >/dev/null` -> **exit code 0**
  - `docker compose --env-file .env.example config >/dev/null` -> **exit code 0**
- **Multi-stage Docker build** (`Dockerfile`: `node:22-slim` frontend builder -> `rust:1-bookworm` server builder -> `debian:bookworm-slim` runtime):
  - `docker build -t hearth-money:e2e .` -> **exit code 0**
  - Non-root runtime identity verified (`uid=10001(hearth) gid=10001(hearth)`).
- **Hygiene check**:
  - `grep -rnE 'https?://' index.html src/styles/` -> **no matches** (zero external webfont or CDN references).

---

## 4. Live Full-Stack Interactive UX E2E Audit (`scripts/e2e-verify.mjs`)

Automated via `node scripts/e2e-verify.mjs` using Node's built-in `WebSocket` and headless Google Chrome over CDP (`--headless=new --remote-debugging-port=0`) against freshly built `hearth-money:e2e` Docker containers (cleaned up in `finally` / signal handlers with zero leftover containers or temporary directories):

### Phase A: Demo Mode (`HEARTH_DEMO_MODE=1` on `http://127.0.0.1:18080`)

- **HTTP & Headers**: `/healthz` returned `{"demo_mode":true,"status":"ok"}`; `GET /` verified strict CSP (`default-src 'self'`), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy: no-referrer`.
- **Desktop (`1440x900`, Dark + Light themes)**:
  - **P0-1 Regression Check**: Verified all `.mobile-menu-btn` triggers have `display: none` and are non-visible on `1440px` desktop.
  - **Dashboard** checks cover the demo banner, net worth periods, connection health, bill increases, the Ask Hearth dialog and a cash flow drilldown into the correct month and category.
  - **Household User Switch (`Alex` -> `Sam` -> `Alex`)**: `Alex Personal Card` visible as Alex, hidden as Sam while shared accounts remained visible, and restored when switching back to Alex.
  - **Theme Toggle & Persistence**: Verified `L` switches `data-theme="light"` and writes `localStorage.hearth_theme="light"`, full page reload preserves `"light"`, Light-mode segmented active tab achieves `17.6:1` WCAG contrast (`#ffffff` on `#16191e`) distinct from inactive tabs, and `L` switches cleanly back to `"dark"`.
  - **URL Hash Persistence**: Navigated to `#/spend-pulse` and confirmed full page reload preserves `#/spend-pulse` and Spend Pulse view state.
  - **`⌘K` Command Palette**: Verified both `Control+K` and `Meta+K` open the palette, `ArrowDown`/`ArrowUp` move active selection across commands, and `Enter` executes the selected view command (`#/transactions`).
  - **Triage Inbox** checks compare the unreviewed count with the API and exercise the transaction drawer, suggestion review, merchant and note edits, category assignment, splits, privacy blur, pending and amount filters, deletion, undo and manual entry.
  - **Spend Pulse**: Verified `< Month >` navigation (`Previous month` / `Next month`), all 4 rolling baseline tabs (`vs Last Month`, `vs 3-Mo Avg`, `vs 6-Mo Avg`, `vs Last Year`), `Pace Adjusted` toggle, clickable category row drilldown (`category:...`), and clickable Variance Driver card drilldown to live Transactions.
  - **Rules & AI**: Verified live Dry-Run preview (`Osteria` -> `Osteria Bella`), creating a new rule (`E2E Osteria Rule`), priority `↑`/`↓` reordering, and **Apply Rules Retroactively**.
  - **Recurring**: Verified price-hike alert badges and **Re-detect Recurring Bills**.
  - **Reports**: Verified 12-Month Net Worth & Income vs Expense SVG charts, creating + clicking + deleting a Saved Report (`Q4 E2E Review`), and Top Merchants drilldown to Transactions.
  - **[Import & Monarch](MONARCH_IMPORT.md)**. A fresh demo household exercises paired files, account suggestions, debt signs, exact and possible overlaps, category overrides, review status, manual-to-bank consolidation, full net worth history and a no-growth replay. The production run also checks sample isolation and a private import across a server restart.
  - **Settings** checks exercise local-only mode, the decision provider, the network log and both export formats. The fixture listens on loopback. The Docker run starts a temporary `node:22-slim` container sharing only the test server’s network namespace.
- **Mobile (`390x844`)**:
  - Verified mobile navigation drawer button opens (`aside.sidebar.open` + `.drawer-backdrop.open`) and closes cleanly.
  - The transaction drawer starts closed, opens on a tap and closes on a second tap.
  - Verified **zero horizontal overflow** (`document.documentElement.scrollWidth <= 390`) across all 9 routes (`Dashboard`, `Triage & Ledger`, `Spend Pulse`, `Accounts`, `Rules & AI`, `Recurring`, `Reports`, `Import & Monarch`, `Settings`).
- **Browser Telemetry**: **0** `console.error` messages, **0** uncaught exceptions, **0** external network requests.

### Phase B: Production Mode (`HEARTH_DEMO_MODE=0` on `http://127.0.0.1:18081` with `HEARTH_MASTER_KEY_FILE` + persistent `/data`)

- The production setup wizard opens an empty household. The sample Monarch preview leaves the account list empty.
- **Manual Account Creation**: Created real manual account `Emergency Cash Reserve` (`$12,500.00`) via the `+ Add Manual Account` UI modal and verified it in `Accounts`.
- **1-Click Reversible Sample Data Lifecycle**:
  - Clicked **Load 12-Month Sample Data** -> verified sidebar `Sample Data` status pill appeared, Net Worth jumped positive (`$400,230.00`), `8` accounts (`Emergency Cash Reserve` + 7 sample accounts) and `620` transactions populated, and Spend Pulse & Triage AI probability bars rendered live.
  - Clicked **Clear Sample Data** -> verified `Sample Data` pill disappeared and all sample accounts/transactions were cleanly removed (`0` transactions remaining) while `Emergency Cash Reserve` (`$12,500.00`) and the admin user remained completely intact.
- The test imports a private account, signs out and restarts the server with the same database and key. After sign-in it checks the manual balance, private sharing, review decision and tag. Replaying the same CSV adds no rows.
- The test checks the SQLCipher file header and searches the database and any journals for plaintext values from the synthetic household and import.
- The CLI sample seeder runs against the same encrypted database. A fresh sign-in confirms the existing household and the new sample data are available.
- **Browser Telemetry**: **0** `console.error` messages, **0** uncaught exceptions, **0** external network requests.

---

## 5. Mac Mini / LAN / Tailscale Deployment Runbook

### 1. Prepare Secrets & Configuration

```bash
cp .env.example .env
mkdir -p secrets
openssl rand -hex 32 > secrets/master.key
chmod 600 secrets/master.key
```

> On Linux hosts, ensure UID/GID `10001` (container user `hearth`) can read `secrets/master.key` (for example: `chown -R 10001:10001 secrets && chmod 700 secrets && chmod 600 secrets/master.key`).

Set the following in `.env`:

```dotenv
HEARTH_PORT=8080
HEARTH_DEMO_MODE=0
HEARTH_SECRETS_DIR=./secrets
HEARTH_MASTER_KEY_FILE=/run/secrets/master.key
```

Leave `HEARTH_MASTER_KEY` empty when using `HEARTH_MASTER_KEY_FILE`.

### 2. Optional `config.toml` & Local AI (Ollama / Clef / Jev)

Copy `config.toml.example` into your persistent `/data` directory (or mount it read-only at `/data/config.toml`) and set `HEARTH_CONFIG=/data/config.toml` in `.env`. Because `docker-compose.yml` includes `host.docker.internal:host-gateway`, endpoints such as `http://host.docker.internal:11434/v1` reach local models on the Mac Mini host while logging `on_this_host` in `What Left My Server`.

### 3. Start & Verify Health

```bash
docker compose up -d --build
curl -sf http://127.0.0.1:8080/healthz
```

Open `http://127.0.0.1:8080` (or your Mac Mini LAN IP) to initialize the first household admin user in the Setup Wizard. From the empty Dashboard (or Settings -> **Sample / Sandbox Dataset**), you can optionally click **Load 12-Month Sample Data** (or run `docker compose run --rm hearth --seed-sample-data`) to explore all 9 views with a reversible dataset, and clear it at any time without affecting real accounts.

### 4. HTTPS Over Tailscale Serve (or Reverse Proxy)

When exposing Hearth Money over HTTPS (e.g., `tailscale serve` or Caddy/Nginx):

1. Update `.env`:
   ```dotenv
   HEARTH_COOKIE_SECURE=true
   HEARTH_PUBLIC_URL=https://hearth.your-tailnet.ts.net
   ```
   `HEARTH_PUBLIC_URL` must match the exact browser origin so mutating API requests pass same-origin CSRF checks, and `HEARTH_COOKIE_SECURE=true` marks `hearth_session` cookies `Secure`.
2. Recreate the container and enable Tailscale Serve:
   ```bash
   docker compose up -d
   tailscale serve --bg 8080
   ```

### 5. Encrypted Backups

Back up **both** the `hearth_data` Docker volume (`/data/hearth.db`) and `secrets/master.key` (stored separately from the DB volume). Restoring requires both the ciphertext database and the 256-bit master key.

## Reproduce the Monarch migration checks

The [user walkthrough](MONARCH_IMPORT.md) explains the decisions surfaced by the importer. These checks use synthetic data and isolated databases. Run them from the repository root with Chrome or Chromium available.

```sh
export CARGO_TARGET_DIR="$PWD/target/monarch-e2e"
cargo test --locked -p hearth-server --test monarch
HEARTH_MONARCH_DST_STEPS=2000 cargo test --locked -p hearth-server --test monarch seeded_migration_simulation
cargo test --locked -p hearth-vault --test monarch_tunnel
pnpm exec vitest run src/__tests__/monarchMigration.test.tsx
pnpm build
cargo build --locked -p hearth-server
HEARTH_E2E_BIN="$CARGO_TARGET_DIR/debug/hearth-server" node scripts/e2e-verify.mjs
```

The seeded simulation compares the database with an independent model after every transition, including cancellations, retries, changed choices and failed writes. The tunnel tests isolate two household members and drive a large import through the actual WebSocket client against a local relay. The browser suite uses the production bundle in both demo and production server modes, including a compressed 1,600-row preview on mobile.

For just the guided import and a local recording, install FFmpeg and run the following after the build. Leave the proof and video variables unset in CI.

```sh
HEARTH_E2E_BIN="$CARGO_TARGET_DIR/debug/hearth-server" \
HEARTH_E2E_MONARCH_ONLY=1 HEARTH_MONARCH_PROOF="$PWD/target/monarch-proof" \
HEARTH_MONARCH_VIDEO=1 node scripts/e2e-verify.mjs
```

The proof directory contains numbered desktop and phone screenshots plus `monarch-import.mp4`. Only the synthetic desktop session is in the recording.
