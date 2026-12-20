<p align="center">
  <img src="./design/brand/hearth-money-icon.png" alt="Hearth Money" width="96" height="96" />
</p>

# Hearth Money

**Privacy-first personal & household finance** · [hearthmoney.app](https://hearthmoney.app)

Hearth Money is a Rust + React personal and household finance application that keeps your ledger encrypted at rest (`SQLCipher` AES-256 + `XChaCha20-Poly1305` envelope-encrypted credential vault) with zero external telemetry or webfonts.

## Editions

- **Self-Hosted Docker Edition:** Free and open source under **AGPL-3.0-only**, with no subscription and no relay. Run the full single-container server directly on your own hardware (such as a Mac Mini or Linux host over LAN or Tailscale).
- **Invite-Only Hosted Privacy Vault Beta ([hearthmoney.app](https://hearthmoney.app)):** Available by invite for technical founding members running the local `hearth-vault` CLI agent on Mac or Windows, starting with a 14-day free trial (no credit card required). Your SQLCipher ledger stays on your own machine and is not stored at rest on our servers. The hosted Cloudflare relay processes traffic in transit (TLS terminates at Cloudflare), and end-to-end encryption (E2EE) is not yet available. Managed Plaid and Cloud Vault are not available in the Phase 1 beta.

---

## Key Capabilities

- **Local-First Architecture & Household Support**: Single-binary Rust (`axum`, `rusqlite`/SQLCipher) backend + React 19 SPA with multi-user household support (`Shared` and `Private` account visibility), keyboard-first triage (`J/K`, `V`, `C`, `T`, `S`, `X`, `Z`, `⌘K`, `P` Privacy Blur), and full `op_log` undo.
- **Spend Pulse — Consumption & Variance**: Replaces static guilt-driven budget targets with selectable rolling consumption baselines (`vs Last Month`, `vs 3-Mo Avg`, `vs 6-Mo Avg`, `vs Last Year`), day-of-month pace adjustment, inline 6-month SVG sparklines, and merchant-level variance drivers.
- **[Property and vehicles](docs/ASSETS.md)**. Track homes, cars, valuables and other assets with dated USD values. Link an existing loan to see equity. Manual values work offline. Optional Zillow and VinAudit lookups use your own approved API access.
- **Bank sync and [Monarch migration](docs/MONARCH_IMPORT.md)**. Connect with SimpleFIN Bridge, Teller BYO (mTLS) or Plaid BYO. In **Import & Monarch**, combine transaction and balance exports, review overlaps, choose categories and link older history to a live feed. Bank CSV, OFX, QFX and QIF imports are also available.
- **Deterministic Rules + Own AI (Decision Models & Insights)**:
  - Ordered deterministic rules engine with live dry-run preview runs first.
  - `DecisionProvider` router (`jev`, `jev_compatible` for Clef/Ollama/llama.cpp, `logprob`, `off`, `fallback`, `compare`) handles auto-categorization, duplicate/transfer confirmation, and anomaly scoring.
  - `InsightsProvider` powers grounded natural-language Financial Q&A and plain-English rule drafting against your local ledger.
- **What Left My Server**: Full outbound `network_log` audit inspector recording every external request with strict `PrivacyScope` badges (`on_this_host`, `on_your_network`, `external_host`) and a hard `local_only_mode` kill switch.

---

## Quick Start on Mac Mini

### Prerequisites

- **Rust** toolchain (`rustup` / `cargo`, stable 1.85+)
- **Node.js** 22+ and **pnpm** (`corepack enable` or `brew install pnpm`)
- **C compiler / OpenSSL build tools** (Xcode Command Line Tools on macOS: `xcode-select --install`)

### 1. One-Command Full-Stack Demo

Launches the real Rust + Axum + SQLCipher server with an ephemeral encrypted database and deterministic 12-month household dataset (`Alex & Sam`, 6 accounts, ~600 transactions, triage items, recurring bills with a price hike, and mock connectors/AI):

```bash
./scripts/demo.sh
```

Then open **http://127.0.0.1:8080** in your browser. Pass `--rebuild` to force a fresh frontend build:

```bash
./scripts/demo.sh --rebuild
```

### 2. Standalone Frontend Dev Server

For fast UI iteration with the built-in stateful in-browser demo adapter (no `cargo` build required):

```bash
pnpm install --frozen-lockfile
VITE_DEMO_MODE=1 pnpm dev
```

### 3. Verification & Test Commands

```bash
# Rust workspace tests & strict clippy
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings

# Frontend typecheck, unit tests & production build
pnpm typecheck && pnpm test && pnpm build
```

---

## Self-Hosting with Docker Compose

Hearth Money ships as a single minimal container (`debian:bookworm-slim` running as non-root user `hearth`, UID/GID `10001`) serving both the Axum API and built React SPA on port `8080`, with encrypted SQLCipher storage persisted in `/data`.

### 1. Generate a Master Key & Configure `.env`

```bash
cp .env.example .env
mkdir -p secrets
openssl rand -hex 32 > secrets/master.key
chmod 600 secrets/master.key
```

> **Linux host permission note:** The container runs as UID/GID `10001` (`hearth`). On Linux hosts, ensure `secrets/master.key` is readable by UID `10001` (for example, `chown -R 10001:10001 secrets && chmod 700 secrets && chmod 600 secrets/master.key`).

Edit `.env` to mount your secrets directory read-only and point `HEARTH_MASTER_KEY_FILE` at it:

```dotenv
HEARTH_DEMO_MODE=0
HEARTH_SECRETS_DIR=./secrets
HEARTH_MASTER_KEY_FILE=/run/secrets/master.key
```

Keep `HEARTH_MASTER_KEY` blank when using `HEARTH_MASTER_KEY_FILE`. (If `HEARTH_SECRETS_DIR` is left unset, Docker Compose falls back to an empty named volume `hearth_secrets` so `docker compose up` never creates stray host directories.)

### 2. Start & Verify

Build and run locally from source:

```bash
docker compose up -d --build
curl -sf http://127.0.0.1:8080/healthz
```

Open **http://127.0.0.1:8080** in your browser to complete the first-run Setup Wizard and create your household admin account.

To preview the synthetic `Alex & Sam` demo dataset in Docker without a master key:

```bash
HEARTH_DEMO_MODE=1 docker compose up -d --build
```

#### Prebuilt Release Images (GHCR)

Multi-arch (`linux/amd64` and `linux/arm64`) release images are published to GitHub Container Registry at `ghcr.io/gu-xie/hearth-money:latest` and versioned tags such as `ghcr.io/gu-xie/hearth-money:0.1.0`:

```bash
HEARTH_IMAGE=ghcr.io/gu-xie/hearth-money:0.1.0 docker compose up -d --pull always
```

To pull the latest published release image directly:

```bash
docker pull ghcr.io/gu-xie/hearth-money:latest
```

### 3. Optional `config.toml` & Local AI (`host.docker.internal`)

Every setting in [config.toml.example](./config.toml.example) is strictly validated (`#[serde(deny_unknown_fields)]` rejects unknown keys or plaintext secret fields). To customize server, sync, or AI settings:

1. Copy `config.toml.example` into your persistent `/data` volume (or mount a created `config.toml` read-only at `/data/config.toml`).
2. Set `HEARTH_CONFIG=/data/config.toml` in `.env`.
3. `docker-compose.yml` maps `host.docker.internal:host-gateway`, so pointing `[ai.insights]` or `[ai.decision.primary]` at `http://host.docker.internal:11434/v1` reaches Ollama / Clef / Jev running on the host while logging `on_this_host` in `network_log`.

### 4. LAN & Tailscale HTTPS Reverse Proxy

- **Plain HTTP on localhost / direct LAN:** keep `HEARTH_COOKIE_SECURE=false` so browsers accept the `hearth_session` cookie over HTTP.
- **HTTPS via Tailscale Serve, Caddy, or Nginx:**
  - Set `HEARTH_COOKIE_SECURE=true` so session cookies carry the `Secure` attribute.
  - Set `HEARTH_PUBLIC_URL=https://hearth.your-tailnet.ts.net` (matching the exact external browser origin) so mutating requests pass Hearth's built-in CSRF `Origin` validation.

### 5. Backups

Back up both the `hearth_data` volume (`/data/hearth.db`) and your `secrets/master.key`. The master key is never written into the database or container image—both are required to restore an encrypted backup.

### 6. Cutting a Release

Releases are triggered manually on `main` via GitHub Actions `workflow_dispatch` (never automatically on push):

```bash
gh workflow run release.yml --ref main -f bump=auto
```

Supported `bump` inputs are `auto` (publishes the current `Cargo.toml` version if untagged, otherwise computes the next semver from Conventional Commits), `none`, `patch`, `minor`, and `major`. See [CHANGELOG.md](./CHANGELOG.md) for release history.

---

## Architecture & Design Documentation

- [CHANGELOG.md](./CHANGELOG.md) — Versioned release notes and shipped capabilities.
- [CONTRACTS.md](./CONTRACTS.md) — Security invariants, SQLCipher schema, Rust/TypeScript wire types, `DecisionRequest`/`DecisionResponse` JSON contract, and HTTP/SSE API specification.
- [docs/IMPLEMENTATION_PLAN.md](./docs/IMPLEMENTATION_PLAN.md) — End-to-end architecture, crate breakdown, mock/demo strategy, and milestone plan.
- [docs/SAAS_ARCHITECTURE_PLAN.md](./docs/SAAS_ARCHITECTURE_PLAN.md) — Privacy Vault (BYOV) & Micro-SaaS (`hearthmoney.app`) architecture spec, design decisions, security invariants, and delivered Phase 1 & Phase 2 PR status.
- [docs/CLOUDFLARE_DEPLOY.md](./docs/CLOUDFLARE_DEPLOY.md) — Step-by-step Cloudflare Workers, Durable Objects, Neon Postgres/Hyperdrive, Google OAuth, and Phase 2 deployment runbook.
- [docs/DESIGN_SYSTEM.md](./docs/DESIGN_SYSTEM.md) — Visual direction, embedded high-resolution mockups, color/typography tokens, `PrivacyBadge` & Spend Pulse variance contracts, and keyboard shortcuts.
- [docs/BRAND_IDENTITY.md](./docs/BRAND_IDENTITY.md) — Sibling brand architecture (Hearth Mail ↔ Hearth Money), logo concept explorations & selection rationale, construction grid, colorways, and production icon/favicon asset manifest.
- [docs/WALKTHROUGH.md](./docs/WALKTHROUGH.md) — End-to-end verification report, test/E2E audit results, and Mac Mini / Tailscale deployment runbook.
- [design/DESIGN_TOKENS.md](./design/DESIGN_TOKENS.md) — Implementation-ready CSS token reference (`tokens.css`).
- [design/mockups/](./design/mockups/) — High-resolution UI mockups:
  - [`dashboard-dark.jpg`](./design/mockups/dashboard-dark.jpg)
  - [`triage-inbox-dark.jpg`](./design/mockups/triage-inbox-dark.jpg)
  - [`spend-pulse-light.jpg`](./design/mockups/spend-pulse-light.jpg)
  - [`privacy-ai-dark.jpg`](./design/mockups/privacy-ai-dark.jpg)

---

## Current Milestone Status

| Issue / Phase | Scope | Status |
|---|---|---|
| **#1** (Phase 0) | Cargo workspace, `CONTRACTS.md`, `design/DESIGN_TOKENS.md`, SQLCipher schema & vault, `network_log`, demo generator | Complete |
| **#2** (Phase 1) | Axum server, household auth & RBAC, accounts/net-worth, transactions CRUD + FTS5 + splits + `op_log` undo | Complete |
| **#3** (Phase 2) | `FinanceConnector` trait, SimpleFIN, Teller BYO, Plaid BYO, CSV/OFX/QFX/QIF, Monarch importer, deduplication | Complete |
| **#4** (Phase 3) | Rules engine, Spend Pulse variance analytics, recurring/transfers, `crates/classify` Decision Models, `crates/insights` Q&A | Complete |
| **#5** (Phase 4) | React 19 + TypeScript SPA implementing the Hearth Design System (Dashboard, Triage, Spend Pulse, Accounts, Rules, Reports, Recurring, Import, Privacy/AI Settings) | Complete |
| **#6** (Phase 5) | Multi-stage `Dockerfile`, `docker-compose.yml`, `./scripts/demo.sh`, GitHub Actions CI, and full end-to-end browser verification | Complete ([walkthrough](./docs/WALKTHROUGH.md)) |
| **#35–#54** (SaaS Phase 1 & 2) | **Hearth Money** rename, Cloudflare Worker + `VaultRelayDO`, Google OAuth allowlist/waitlist, 14-day trial & Admin Console, `hearth-vault` agent, landing/legal/vault UX, plus Phase 2 backend groundwork (Postgres `FORCE RLS` schema + HKDF + SSRF guard, Stripe + Resend, and Managed Plaid Link scaffolding — not enabled in the Phase 1 beta) | Complete ([spec](./docs/SAAS_ARCHITECTURE_PLAN.md)) |

---

## License

Licensed under **AGPL-3.0-only**. See [LICENSE](./LICENSE) for details.
## Hearth Vault updates

Install the first updater-enabled release from [GitHub Releases](https://github.com/gu-xie/hearth-money/releases/latest). Keep the app in a writable location. Existing versions without the updater require this one manual upgrade.

Vault checks GitHub for stable releases on startup and every 24 hours. Checks send no ledger, pairing, or account data. Set `HEARTH_DISABLE_UPDATE_CHECKS=1` to disable background checks. Explicit checks still work.

- **macOS (Apple Silicon)** — Move Hearth Vault.app off the disk image. Choose **Release Notes** for the full notes or **Check for Updates…** to review and install. Installing restarts Vault and briefly disconnects the relay.
- **Windows (x64)** — Run `hearth-vault check-update` for the latest notes. Stop the agent, run `hearth-vault update`, then restart it. For unattended installation and restart, use `hearth-vault run --auto-update`. The default run mode only announces available updates.

Vault checks an Ed25519 signature over the version, platform and payload before extraction or execution. macOS also checks code signing and Gatekeeper. Vault smoke-tests the candidate version before swapping files and restores the previous installation if launching fails. The updater leaves the vault data directory alone.

Release maintainers must keep the Actions secret `VAULT_UPDATE_SIGNING_KEY` paired with the public key in `crates/vault-agent/update.pub`. Changing the public key without a transition release requires clients to reinstall manually. The two `.update` assets are for the updater. For a manual installation, use the macOS disk image, Windows installer or portable Windows ZIP.

### Windows release signing

The release workflow checks Azure sign-in before tagging. It signs and timestamps the Vault executable, bundles that file with Inno Setup, and signs and timestamps the installer. A clean Windows runner installs the app silently, checks the publisher and runs the installed app’s smoke test. The installed file, portable ZIP and updater must carry the same executable.

Keep the GitHub environment `Windows app` restricted to the `main` branch. The release jobs use GitHub OIDC and [Azure Artifact Signing](https://learn.microsoft.com/en-us/azure/artifact-signing/how-to-signing-integrations).

- Set repository variables `AZURE_CLIENT_ID`, `AZURE_TENANT_ID` and `AZURE_SUBSCRIPTION_ID` for the signing application. Its federated credential must match this repository’s [OIDC subject](https://docs.github.com/en/actions/reference/security/oidc#immutable-subject-claims) for the `Windows app` environment. Use the repository’s actual subject prefix from the GitHub OIDC settings.
- Set environment variables `WINDOWS_SIGNING_ACCOUNT` and `WINDOWS_CERTIFICATE_PROFILE` for the East US public trust profile. Grant the application the Artifact Signing Certificate Profile Signer role on that profile.
- Set `WINDOWS_PUBLISHER_SHA256` in the same environment to the SHA-256 digest of the verified publisher’s DER-encoded certificate subject. In PowerShell 7, use `[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($cert.SubjectName.RawData))` on a separately verified signing certificate. Ordinary certificate rotation keeps this value stable. Review any identity change before updating it.

If sign-in, timestamping or verification fails, fix the configuration and rerun the failed jobs. This avoids cutting another tag after a partially completed release.
