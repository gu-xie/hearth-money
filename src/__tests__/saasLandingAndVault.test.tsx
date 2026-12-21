import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import { setDemoAdapterMode } from "../contracts/api";
import type { CloudVaultInfo } from "../contracts/types";
import { AppProvider, useApp } from "../state/AppContext";
import { VaultPage } from "../ui/vault/VaultPairPage";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("SaaS Landing Page, Legal Pages & Vault Pairing", () => {
  afterEach(() => {
    setDemoAdapterMode(true);
    vi.restoreAllMocks();
    window.sessionStorage.clear();
    window.localStorage.clear();
    window.history.replaceState({}, "", "/");
    window.location.hash = "";
  });

  it("renders marketing landing page in SaaS mode, shows not_invited banner, and submits waitlist", async () => {
    setDemoAdapterMode(false);
    window.history.replaceState({}, "", "/?auth_error=not_invited&email=new%40example.com");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/auth/status")) {
          return jsonResponse({
            edition: "saas",
            auth_mode: "google_oauth",
            setup_required: false,
            vault_locked: false,
            demo_mode: false,
            current_user: null,
          });
        }
        if (url.endsWith("/waitlist") && init?.method === "POST") {
          return jsonResponse(
            { ok: true, already_requested: false, email: "new@example.com", status: "pending" },
            201,
          );
        }
        return jsonResponse({});
      }),
    );

    render(<App />);

    const alert = await screen.findByTestId("landing-auth-error");
    expect(alert.textContent).toContain("new@example.com");
    expect(screen.getAllByText("Continue with Google").length).toBeGreaterThan(0);

    expect(screen.getByRole("img", { name: "Household Net Worth 1Y trend chart" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "3M" }));
    expect(screen.getByRole("img", { name: "Household Net Worth 3M trend chart" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Spend Pulse", pressed: false }));
    expect(screen.getByText("Groceries")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Recurring", pressed: false }));
    expect(screen.getByText("Monthly recurring total")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Accounts", pressed: false }));
    expect(screen.getByText("Investments · private")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Net worth", pressed: false }));
    expect(screen.getByRole("button", { name: "3M", pressed: true })).toBeInTheDocument();

    // Step-by-step setup guide & platform switcher
    expect(screen.getByText(/Up and running in five minutes/)).toBeInTheDocument();
    expect(screen.getByText(/Hearth Vault\.app/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Windows (x64)" }));
    expect(screen.getByText(/Hearth-Vault-\*-x64-setup\.exe/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Join Waitlist" }));
    await waitFor(() => {
      expect(screen.getByText(/You're on the waitlist!/)).toBeInTheDocument();
    });

    // Navigate to Privacy Policy
    fireEvent.click(screen.getByRole("button", { name: "Privacy Policy" }));
    expect(await screen.findByText(/What Hearth Money Collects/)).toBeInTheDocument();
  });

  it("automatically confirms vault pairing when opened with a code in the hash URL", async () => {
    setDemoAdapterMode(false);
    window.location.hash = "#/vault/pair?code=ABCD-2345";
    let paired = false;
    let confirmedCode = "";

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/auth/status")) {
          return jsonResponse({
            edition: "saas",
            auth_mode: "google_oauth",
            setup_required: false,
            vault_locked: false,
            demo_mode: false,
            current_user: {
              id: "u1",
              email: "alex@example.com",
              display_name: "Alex",
              role: "admin",
              platform_role: "user",
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-01T00:00:00Z",
            },
            entitlement: {
              status: "trialing",
              plan_code: "beta_trial",
              is_writable: true,
              is_trial_expired: false,
              trial_ends_at: "2026-12-31T00:00:00Z",
              days_remaining: 14,
              read_only_reason: null,
            },
          });
        }
        if (url.endsWith("/vaults")) {
          return jsonResponse({
            connected: false,
            vaults: paired
              ? [
                  {
                    id: "v-1",
                    household_id: "hh-1",
                    device_name: "Home Mac Mini",
                    os: "macos",
                    app_version: "0.1.0",
                    is_primary: true,
                    last_seen_at: null,
                    revoked_at: null,
                    created_at: "2026-12-17T00:00:00Z",
                  },
                ]
              : [],
          });
        }
        if (url.endsWith("/vaults/pair/confirm") && init?.method === "POST") {
          paired = true;
          const body = JSON.parse(String(init.body ?? "{}")) as { code?: string };
          confirmedCode = body.code ?? "";
          return jsonResponse({
            ok: true,
            vault: {
              id: "v-1",
              household_id: "hh-1",
              device_name: "Home Mac Mini",
              os: "macos",
              app_version: "0.1.0",
              is_primary: true,
              last_seen_at: null,
              revoked_at: null,
              created_at: "2026-12-17T00:00:00Z",
            },
          });
        }
        if (url.endsWith("/household/users")) return jsonResponse([]);
        if (url.includes("/transactions")) return jsonResponse([]);
        if (url.endsWith("/sandbox/status")) return jsonResponse({ has_sample_data: false });
        return jsonResponse({});
      }),
    );

    render(<App />);

    // No manual button click required: auto-confirms code and displays the paired vault.
    await waitFor(() => {
      expect(confirmedCode).toBe("ABCD-2345");
      expect(screen.getByText("Home Mac Mini")).toBeInTheDocument();
    });
  });

  it("guides unpaired SaaS households from Dashboard to the Privacy Vault provisioning wizard", async () => {
    setDemoAdapterMode(false);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/auth/status")) {
          return jsonResponse({
            edition: "saas",
            auth_mode: "google_oauth",
            setup_required: false,
            vault_locked: false,
            demo_mode: false,
            current_user: {
              id: "u1",
              email: "alex@example.com",
              display_name: "Alex",
              role: "admin",
              platform_role: "user",
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-01T00:00:00Z",
            },
          });
        }
        if (url.endsWith("/vaults")) {
          return jsonResponse({ connected: false, vaults: [] });
        }
        return jsonResponse(
          { error: "No Privacy Vault is paired yet.", code: "vault_not_paired" },
          503,
        );
      }),
    );

    render(<App />);

    const card = await screen.findByTestId("vault-onboarding-card");
    expect(card.textContent).toContain("Link your computer to get started");
    expect(screen.queryByText(/Encrypted vault ready/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Link Hearth Vault →" }));

    expect(await screen.findByText(/Link Your Computer/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Download Latest Release/ })).toHaveAttribute(
      "href",
      "https://github.com/gu-xie/hearth-money/releases/latest",
    );

    fireEvent.click(screen.getByRole("button", { name: "Windows (x64)" }));
    expect(screen.getByText(/hearth-vault pair --server/)).toBeInTheDocument();
  });

  it("keeps pairing alive in the background if the user clicks out to Dashboard before tunnel connects", async () => {
    setDemoAdapterMode(false);
    window.location.hash = "#/vault/pair?code=WXYZ-6789";
    let paired = false;
    let vaultOnline = false;
    let vaultPollsAfterPair = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/auth/status")) {
          return jsonResponse({
            edition: "saas",
            auth_mode: "google_oauth",
            setup_required: false,
            vault_locked: false,
            demo_mode: false,
            current_user: {
              id: "u1",
              email: "alex@example.com",
              display_name: "Alex",
              role: "admin",
              platform_role: "user",
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-01T00:00:00Z",
            },
          });
        }
        if (url.endsWith("/vaults/pair/confirm") && init?.method === "POST") {
          paired = true;
          return jsonResponse({
            ok: true,
            vault: {
              id: "v-1",
              household_id: "hh-1",
              device_name: "Home Mac Mini",
              os: "macos",
              app_version: "0.3.0",
              is_primary: true,
              last_seen_at: null,
              revoked_at: null,
              created_at: "2026-12-17T00:00:00Z",
            },
          });
        }
        if (url.endsWith("/vaults")) {
          if (paired) {
            vaultPollsAfterPair += 1;
            if (vaultPollsAfterPair >= 2) {
              vaultOnline = true;
            }
          }
          return jsonResponse({
            connected: vaultOnline,
            vaults: paired
              ? [
                  {
                    id: "v-1",
                    household_id: "hh-1",
                    device_name: "Home Mac Mini",
                    os: "macos",
                    app_version: "0.3.0",
                    is_primary: true,
                    last_seen_at: null,
                    revoked_at: null,
                    created_at: "2026-12-17T00:00:00Z",
                  },
                ]
              : [],
          });
        }
        if (!vaultOnline) {
          return jsonResponse(
            {
              error: paired ? "Vault is offline." : "No Privacy Vault is paired yet.",
              code: paired ? "vault_offline" : "vault_not_paired",
            },
            503,
          );
        }
        if (url.endsWith("/accounts")) return jsonResponse([]);
        if (url.includes("/net-worth")) return jsonResponse([]);
        if (url.endsWith("/connections")) return jsonResponse([]);
        if (url.includes("/cash-flow")) {
          return jsonResponse({
            month: "2026-12",
            income_cents: 0,
            expenses_cents: 0,
            net_savings_cents: 0,
            savings_rate_pct: 0,
            income_sources: [],
            expense_groups: [],
          });
        }
        if (url.endsWith("/recurring")) return jsonResponse([]);
        if (url.endsWith("/ai/status")) {
          return jsonResponse({
            insights_profile: { privacy_scope: "on_this_host", host: "localhost" },
          });
        }
        if (url.endsWith("/household/users")) return jsonResponse([]);
        if (url.includes("/transactions")) return jsonResponse([]);
        if (url.endsWith("/sandbox/status")) return jsonResponse({ has_sample_data: false });
        return jsonResponse({});
      }),
    );

    render(<App />);

    // Auto-pairs immediately without an extra click and transitions to connecting state
    expect(await screen.findByTestId("vault-connecting-box")).toBeInTheDocument();

    // User clicks away to Dashboard while tunnel is still establishing
    fireEvent.click(screen.getByRole("button", { name: "Dashboard" }));
    expect(await screen.findByText(/Connecting to Home Mac Mini/)).toBeInTheDocument();

    // Global AppContext poller finishes connecting and refreshes Dashboard automatically
    await waitFor(
      () => {
        expect(screen.getByText(/Welcome to Hearth Money — Get Started/)).toBeInTheDocument();
      },
      { timeout: 4000 },
    );
  });

  it("monitors outdated vault version in AppShell banner and triggers remote update", async () => {
    setDemoAdapterMode(false);
    let updateTriggered = false;
    let vaultVersion = "0.3.1";
    let vaultOutdated = true;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/auth/status")) {
          return jsonResponse({
            edition: "saas",
            auth_mode: "google_oauth",
            setup_required: false,
            vault_locked: false,
            demo_mode: false,
            current_user: {
              id: "u1",
              email: "alex@example.com",
              display_name: "Alex",
              role: "admin",
              platform_role: "user",
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-01T00:00:00Z",
            },
            household: {
              id: "hh-1",
              name: "Alex Household",
              storage_mode: "privacy_vault",
              plan_code: "beta_trial",
              subscription_status: "trialing",
              trial_ends_at: "2026-12-31T00:00:00Z",
              max_members: 4,
            },
          });
        }
        if (url.endsWith("/vaults")) {
          return jsonResponse({
            connected: true,
            latest_release: {
              version: "0.4.0",
              tag: "v0.4.0",
              url: "https://github.com/gu-xie/hearth-money/releases/tag/v0.4.0",
              notes: "### Changes\n\n- **Remote update** support with `Ed25519` verification",
              published_at: "2026-12-18T00:00:00Z",
            },
            vaults: [
              {
                id: "v-1",
                household_id: "hh-1",
                device_name: "Studio Mac",
                os: "macos",
                app_version: vaultVersion,
                is_primary: true,
                last_seen_at: "2026-12-18T00:00:00Z",
                revoked_at: null,
                created_at: "2026-12-17T00:00:00Z",
                connected: true,
                update_status: vaultOutdated ? "outdated" : "up_to_date",
                is_outdated: vaultOutdated,
                supports_remote_update: true,
              },
            ],
          });
        }
        if (url.endsWith("/vaults/v-1/update") && init?.method === "POST") {
          updateTriggered = true;
          vaultVersion = "0.4.0";
          vaultOutdated = false;
          return jsonResponse({
            ok: true,
            status: "updating",
            current_version: "0.3.1",
            target_version: "0.4.0",
            message: "Downloading and installing update...",
          });
        }
        if (url.endsWith("/accounts")) return jsonResponse([]);
        if (url.includes("/net-worth")) return jsonResponse([]);
        if (url.endsWith("/connections")) return jsonResponse([]);
        if (url.includes("/cash-flow")) {
          return jsonResponse({
            month: "2026-12",
            income_cents: 0,
            expenses_cents: 0,
            net_savings_cents: 0,
            savings_rate_pct: 0,
            income_sources: [],
            expense_groups: [],
          });
        }
        if (url.endsWith("/recurring")) return jsonResponse([]);
        if (url.endsWith("/ai/status")) {
          return jsonResponse({
            insights_profile: { privacy_scope: "on_this_host", host: "localhost" },
          });
        }
        if (url.endsWith("/household/users")) return jsonResponse([]);
        if (url.includes("/transactions")) return jsonResponse([]);
        if (url.endsWith("/sandbox/status")) return jsonResponse({ has_sample_data: false });
        return jsonResponse({});
      }),
    );

    render(<App />);

    // Outdated banner appears right on Dashboard
    const banner = await screen.findByTestId("vault-outdated-banner");
    expect(banner.textContent).toContain("Studio Mac");
    expect(banner.textContent).toContain("v0.3.1");
    expect(banner.textContent).toContain("v0.4.0");

    // Navigate to Vault Settings and verify outdated badge, formatted Markdown notes & update box
    fireEvent.click(screen.getByRole("button", { name: "Vault Settings" }));
    expect(await screen.findByTestId("vault-outdated-badge")).toHaveTextContent(
      "Update available · v0.4.0",
    );
    const notesEl = screen.getByTestId("release-notes-markdown");
    expect(notesEl.textContent).toContain("Changes");
    expect(notesEl.textContent).not.toContain("###");
    expect(notesEl.textContent).not.toContain("**");
    expect(notesEl.querySelector("strong")?.textContent).toBe("Remote update");
    expect(notesEl.querySelector("code")?.textContent).toBe("Ed25519");

    const updateBtn = await screen.findByTestId("remote-update-vault-btn");
    fireEvent.click(updateBtn);

    await waitFor(
      () => {
        expect(updateTriggered).toBe(true);
        expect(screen.getByTestId("vault-uptodate-badge")).toHaveTextContent("Up to date");
        expect(screen.getByTestId("remote-check-update-btn")).toBeInTheDocument();
      },
      { timeout: 5000 },
    );
  });

  it("keeps newly confirmed vault visible even if follow-up GET /vaults returns a stale empty cache", async () => {
    setDemoAdapterMode(false);
    window.location.hash = "#/vault/pair?code=STAL-9999";

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/auth/status")) {
          return jsonResponse({
            edition: "saas",
            auth_mode: "google_oauth",
            setup_required: false,
            vault_locked: false,
            demo_mode: false,
            current_user: {
              id: "u1",
              email: "alex@example.com",
              display_name: "Alex",
              role: "admin",
              platform_role: "user",
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-01T00:00:00Z",
            },
          });
        }
        if (url.endsWith("/vaults/pair/confirm") && init?.method === "POST") {
          return jsonResponse({
            ok: true,
            vault: {
              id: "v-fresh",
              household_id: "hh-1",
              device_name: "MacBook Pro",
              os: "macos",
              app_version: "0.14.3",
              is_primary: true,
              last_seen_at: null,
              revoked_at: null,
              created_at: "2026-12-20T00:00:00Z",
            },
          });
        }
        if (url.includes("/vaults")) {
          // Simulate a stale Hyperdrive/edge read returning connected=true with empty vaults[]
          return jsonResponse({ connected: true, vaults: [] });
        }
        if (url.endsWith("/household/users")) return jsonResponse([]);
        if (url.includes("/transactions")) return jsonResponse([]);
        if (url.endsWith("/sandbox/status")) return jsonResponse({ has_sample_data: false });
        return jsonResponse({});
      }),
    );

    render(<App />);

    expect(await screen.findByText("MacBook Pro")).toBeInTheDocument();
    expect(screen.queryByText(/No Privacy Vault is paired yet/)).not.toBeInTheDocument();
    expect(screen.getByText("Pair a replacement Privacy Vault device")).toBeInTheDocument();
  });

  it("auto-refreshes an already-open #/vault screen on focus when paired in another tab", async () => {
    setDemoAdapterMode(false);
    window.location.hash = "#/vault";
    let pairedElsewhere = false;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/auth/status")) {
          return jsonResponse({
            edition: "saas",
            auth_mode: "google_oauth",
            setup_required: false,
            vault_locked: false,
            demo_mode: false,
            current_user: {
              id: "u1",
              email: "alex@example.com",
              display_name: "Alex",
              role: "admin",
              platform_role: "user",
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-01T00:00:00Z",
            },
          });
        }
        if (url.includes("/vaults")) {
          return jsonResponse({
            connected: pairedElsewhere,
            vaults: pairedElsewhere
              ? [
                  {
                    id: "v-other-tab",
                    household_id: "hh-1",
                    device_name: "Office Studio",
                    os: "macos",
                    app_version: "0.14.3",
                    is_primary: true,
                    last_seen_at: "2026-12-20T00:00:00Z",
                    revoked_at: null,
                    created_at: "2026-12-20T00:00:00Z",
                    connected: true,
                  },
                ]
              : [],
          });
        }
        if (url.endsWith("/household/users")) return jsonResponse([]);
        if (url.includes("/transactions")) return jsonResponse([]);
        if (url.endsWith("/sandbox/status")) return jsonResponse({ has_sample_data: false });
        return jsonResponse({});
      }),
    );

    render(<App />);

    // Initially shows the manual pairing wizard
    expect(await screen.findByText(/No Privacy Vault is paired yet/)).toBeInTheDocument();

    // Another tab completes pairing, then user switches back to this tab
    pairedElsewhere = true;
    window.dispatchEvent(new Event("focus"));

    await waitFor(() => {
      expect(screen.getByText("Office Studio")).toBeInTheDocument();
      expect(screen.queryByText(/No Privacy Vault is paired yet/)).not.toBeInTheDocument();
    });
  });

  it("M27: starts connection watch when another tab pairs an offline primary, then transitions online", async () => {
    setDemoAdapterMode(false);
    window.location.hash = "#/vault";
    let phase: "unpaired" | "paired_offline" | "online" = "unpaired";
    let offlinePolls = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/auth/status")) {
          return jsonResponse({
            edition: "saas",
            auth_mode: "google_oauth",
            setup_required: false,
            vault_locked: false,
            demo_mode: false,
            current_user: {
              id: "u1",
              email: "alex@example.com",
              display_name: "Alex",
              role: "admin",
              platform_role: "user",
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-01T00:00:00Z",
            },
          });
        }
        if (url.includes("/vaults")) {
          if (phase === "paired_offline") {
            offlinePolls += 1;
            if (offlinePolls >= 2) {
              phase = "online";
            }
          }
          if (phase === "unpaired") {
            return jsonResponse({ connected: false, vaults: [] });
          }
          return jsonResponse({
            connected: phase === "online",
            vaults: [
              {
                id: "v-cross-tab",
                household_id: "hh-1",
                device_name: "Home Mini",
                os: "macos",
                app_version: "0.14.3",
                is_primary: true,
                last_seen_at: phase === "online" ? "2026-12-20T00:00:00Z" : null,
                revoked_at: null,
                created_at: "2026-12-20T00:00:00Z",
                connected: phase === "online",
              },
            ],
          });
        }
        if (url.endsWith("/household/users")) return jsonResponse([]);
        if (url.includes("/transactions")) return jsonResponse([]);
        if (url.endsWith("/sandbox/status")) return jsonResponse({ has_sample_data: false });
        return jsonResponse({});
      }),
    );

    render(<App />);

    expect(await screen.findByText(/No Privacy Vault is paired yet/)).toBeInTheDocument();

    // Another tab confirms pairing BEFORE the vault agent establishes its tunnel
    phase = "paired_offline";
    window.dispatchEvent(new Event("focus"));

    expect(await screen.findByText("Home Mini")).toBeInTheDocument();
    // Connection watcher automatically picks up the offline vault and brings it online
    await waitFor(
      () => {
        expect(screen.getAllByText(/Online/).length).toBeGreaterThan(0);
      },
      { timeout: 4000 },
    );
  });

  it("M28 & M29: honors authoritative revocation over optimistic pairing and never passes refresh=1 on automatic polls", async () => {
    setDemoAdapterMode(false);
    window.location.hash = "#/vault/pair?code=REVK-1234";
    let revoked = false;
    const seenVaultUrls: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/auth/status")) {
          return jsonResponse({
            edition: "saas",
            auth_mode: "google_oauth",
            setup_required: false,
            vault_locked: false,
            demo_mode: false,
            current_user: {
              id: "u1",
              email: "alex@example.com",
              display_name: "Alex",
              role: "admin",
              platform_role: "user",
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-01T00:00:00Z",
            },
          });
        }
        if (url.endsWith("/vaults/pair/confirm") && init?.method === "POST") {
          return jsonResponse({
            ok: true,
            vault: {
              id: "v-revoked",
              household_id: "hh-1",
              device_name: "Temp Laptop",
              os: "macos",
              app_version: "0.14.3",
              is_primary: true,
              last_seen_at: null,
              revoked_at: null,
              created_at: "2026-12-20T00:00:00Z",
            },
          });
        }
        if (url.includes("/vaults")) {
          seenVaultUrls.push(url);
          if (!revoked) {
            return jsonResponse({ connected: false, vaults: [] });
          }
          // Authoritative revocation arrives from server
          return jsonResponse({
            connected: false,
            vaults: [
              {
                id: "v-revoked",
                household_id: "hh-1",
                device_name: "Temp Laptop",
                os: "macos",
                app_version: "0.14.3",
                is_primary: false,
                last_seen_at: null,
                revoked_at: "2026-12-20T00:05:00Z",
                created_at: "2026-12-20T00:00:00Z",
              },
            ],
          });
        }
        if (url.endsWith("/household/users")) return jsonResponse([]);
        if (url.includes("/transactions")) return jsonResponse([]);
        if (url.endsWith("/sandbox/status")) return jsonResponse({ has_sample_data: false });
        return jsonResponse({});
      }),
    );

    render(<App />);

    // Initially renders optimistically after confirm despite stale empty GET /vaults
    expect(await screen.findByText("Temp Laptop")).toBeInTheDocument();

    // Another tab revokes the vault; focus refresh receives authoritative revoked_at
    revoked = true;
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => {
      expect(screen.getByText(/No Privacy Vault is paired yet/)).toBeInTheDocument();
    });

    // Automatic polls/focus refreshes must never bypass the GitHub release cache (`refresh=1`)
    expect(seenVaultUrls.length).toBeGreaterThan(0);
    expect(seenVaultUrls.every((u) => !u.includes("refresh=1"))).toBe(true);
  });

  it("M33: expires optimistic pairing after 15s even when all follow-up /vaults requests fail", async () => {
    setDemoAdapterMode(false);
    window.location.hash = "#/vault/pair?code=FAIL-0001";
    let confirmed = false;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/auth/status")) {
          return jsonResponse({
            edition: "saas",
            auth_mode: "google_oauth",
            setup_required: false,
            vault_locked: false,
            demo_mode: false,
            current_user: {
              id: "u1",
              email: "alex@example.com",
              display_name: "Alex",
              role: "admin",
              platform_role: "user",
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-01T00:00:00Z",
            },
          });
        }
        if (url.endsWith("/vaults/pair/confirm") && init?.method === "POST") {
          confirmed = true;
          return jsonResponse({
            ok: true,
            vault: {
              id: "v-fail-ttl",
              household_id: "hh-1",
              device_name: "Ephemeral Mini",
              os: "macos",
              app_version: "0.14.3",
              is_primary: true,
              last_seen_at: null,
              revoked_at: null,
              created_at: "2026-12-20T00:00:00Z",
            },
          });
        }
        if (url.includes("/vaults")) {
          if (confirmed) {
            return new Response("gateway error", { status: 502 });
          }
          return jsonResponse({ connected: false, vaults: [] });
        }
        if (url.endsWith("/household/users")) return jsonResponse([]);
        if (url.includes("/transactions")) return jsonResponse([]);
        if (url.endsWith("/sandbox/status")) return jsonResponse({ has_sample_data: false });
        return jsonResponse({});
      }),
    );

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<App />);
      expect(await screen.findByText("Ephemeral Mini")).toBeInTheDocument();

      // Advance past the 15s optimistic TTL while all /vaults calls keep failing
      await vi.advanceTimersByTimeAsync(15_500);
      await waitFor(() => {
        expect(screen.getByText(/No Privacy Vault is paired yet/)).toBeInTheDocument();
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("M34: ignores stale earlier /vaults response that resolves after a newer focus refresh paired", async () => {
    setDemoAdapterMode(false);
    window.location.hash = "#/vault";

    let resolveFirstVaultReq: ((res: Response) => void) | null = null;
    let vaultReqCount = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/auth/status")) {
          return Promise.resolve(
            jsonResponse({
              edition: "saas",
              auth_mode: "google_oauth",
              setup_required: false,
              vault_locked: false,
              demo_mode: false,
              current_user: {
                id: "u1",
                email: "alex@example.com",
                display_name: "Alex",
                role: "admin",
                platform_role: "user",
                created_at: "2026-12-01T00:00:00Z",
                updated_at: "2026-12-01T00:00:00Z",
              },
            }),
          );
        }
        if (url.includes("/vaults")) {
          vaultReqCount += 1;
          if (vaultReqCount === 1) {
            // Delay the initial unpaired request until AFTER focus refresh resolves!
            return new Promise<Response>((resolve) => {
              resolveFirstVaultReq = resolve;
            });
          }
          return Promise.resolve(
            jsonResponse({
              connected: true,
              vaults: [
                {
                  id: "v-newer",
                  household_id: "hh-1",
                  device_name: "Fresh Studio",
                  os: "macos",
                  app_version: "0.14.3",
                  is_primary: true,
                  last_seen_at: "2026-12-20T00:00:00Z",
                  revoked_at: null,
                  created_at: "2026-12-20T00:00:00Z",
                  connected: true,
                },
              ],
            }),
          );
        }
        if (url.endsWith("/household/users")) return Promise.resolve(jsonResponse([]));
        if (url.includes("/transactions")) return Promise.resolve(jsonResponse([]));
        if (url.endsWith("/sandbox/status")) {
          return Promise.resolve(jsonResponse({ has_sample_data: false }));
        }
        return Promise.resolve(jsonResponse({}));
      }),
    );

    render(<App />);

    // Wait until initial /vaults request is in flight
    await waitFor(() => {
      expect(resolveFirstVaultReq).not.toBeNull();
    });

    // Trigger focus refresh -> resolves immediately with the newer paired vault
    window.dispatchEvent(new Event("focus"));
    expect(await screen.findByText("Fresh Studio")).toBeInTheDocument();

    // Now the stale earlier unpaired response finally resolves -> MUST NOT overwrite Fresh Studio!
    resolveFirstVaultReq!(jsonResponse({ connected: false, vaults: [] }));
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.getByText("Fresh Studio")).toBeInTheDocument();
    expect(screen.queryByText(/No Privacy Vault is paired yet/)).not.toBeInTheDocument();
  });

  it("M35: watcher preemption does not stall subsequent ordinary refreshes or apply stale online phase", async () => {
    setDemoAdapterMode(false);
    window.location.hash = "#/vault/pair?code=PREM-5555";
    let vaultFetches = 0;
    let paired = false;
    let resolveWatcherFetch: ((res: Response) => void) | null = null;
    let vaultOnlineNow = false;

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/auth/status")) {
          return Promise.resolve(
            jsonResponse({
              edition: "saas",
              auth_mode: "google_oauth",
              setup_required: false,
              vault_locked: false,
              demo_mode: false,
              current_user: {
                id: "u1",
                email: "alex@example.com",
                display_name: "Alex",
                role: "admin",
                platform_role: "user",
                created_at: "2026-12-01T00:00:00Z",
                updated_at: "2026-12-01T00:00:00Z",
              },
            }),
          );
        }
        if (url.endsWith("/vaults/pair/confirm") && init?.method === "POST") {
          paired = true;
          return Promise.resolve(
            jsonResponse({
              ok: true,
              vault: {
                id: "v-prem",
                household_id: "hh-1",
                device_name: "Preempt Mac",
                os: "macos",
                app_version: "0.14.3",
                is_primary: true,
                last_seen_at: null,
                revoked_at: null,
                created_at: "2026-12-20T00:00:00Z",
              },
            }),
          );
        }
        if (url.includes("/vaults")) {
          vaultFetches += 1;
          // Hold the watcher's first poll (fetch #3) so a later refresh preempts it
          if (vaultFetches === 3) {
            return new Promise<Response>((resolve) => {
              resolveWatcherFetch = resolve;
            });
          }
          return Promise.resolve(
            jsonResponse({
              connected: paired ? vaultOnlineNow : false,
              vaults: paired
                ? [
                    {
                      id: "v-prem",
                      household_id: "hh-1",
                      device_name: "Preempt Mac",
                      os: "macos",
                      app_version: "0.14.3",
                      is_primary: true,
                      last_seen_at: vaultOnlineNow ? "2026-12-20T00:00:00Z" : null,
                      revoked_at: null,
                      created_at: "2026-12-20T00:00:00Z",
                      connected: vaultOnlineNow,
                    },
                  ]
                : [],
            }),
          );
        }
        if (url.endsWith("/household/users")) return Promise.resolve(jsonResponse([]));
        if (url.includes("/transactions")) return Promise.resolve(jsonResponse([]));
        if (url.endsWith("/sandbox/status")) {
          return Promise.resolve(jsonResponse({ has_sample_data: false }));
        }
        return Promise.resolve(jsonResponse({}));
      }),
    );

    render(<App />);
    expect(await screen.findByText("Preempt Mac")).toBeInTheDocument();

    // Wait for watcher poll #3 to start in flight
    await waitFor(
      () => {
        expect(resolveWatcherFetch).not.toBeNull();
      },
      { timeout: 2000 },
    );

    // Preempt with a manual check refresh that returns connected=false
    fireEvent.click(screen.getByRole("button", { name: /Refresh|Check/i }));
    await waitFor(() => {
      expect(vaultFetches).toBeGreaterThanOrEqual(4);
    });

    // Now the superseded watcher response resolves claiming connected=true -> MUST be ignored!
    resolveWatcherFetch!(
      jsonResponse({
        connected: true,
        vaults: [
          {
            id: "v-prem",
            household_id: "hh-1",
            device_name: "Preempt Mac",
            os: "macos",
            app_version: "0.14.3",
            is_primary: true,
            last_seen_at: "2026-12-20T00:00:00Z",
            revoked_at: null,
            created_at: "2026-12-20T00:00:00Z",
            connected: true,
          },
        ],
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    // M39: Assert BOTH toast variants AND absence of Online badge after stale watcher response!
    expect(screen.queryByText(/Preempt Mac" is online/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/is online and connected/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/^Online$/)).not.toBeInTheDocument();

    // Subsequent ordinary refresh (without manual focus) still executes and transitions online!
    const fetchesBeforeRecovery = vaultFetches;
    vaultOnlineNow = true;
    await waitFor(
      () => {
        expect(vaultFetches).toBeGreaterThan(fetchesBeforeRecovery);
        expect(screen.getAllByText(/Online/).length).toBeGreaterThan(0);
      },
      { timeout: 3000 },
    );
  });

  it("M38: revoking a vault ignores a delayed pre-revocation online overview response", async () => {
    setDemoAdapterMode(false);
    window.location.hash = "#/vault";
    let revoked = false;
    let resolveDelayedRefresh: ((res: Response) => void) | null = null;
    let vaultFetches = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/auth/status")) {
          return Promise.resolve(
            jsonResponse({
              edition: "saas",
              auth_mode: "google_oauth",
              setup_required: false,
              vault_locked: false,
              demo_mode: false,
              current_user: {
                id: "u1",
                email: "alex@example.com",
                display_name: "Alex",
                role: "admin",
                platform_role: "user",
                created_at: "2026-12-01T00:00:00Z",
                updated_at: "2026-12-01T00:00:00Z",
              },
            }),
          );
        }
        if (url.endsWith("/vaults/v-live") && init?.method === "DELETE") {
          revoked = true;
          return Promise.resolve(jsonResponse({ ok: true }));
        }
        if (url.includes("/vaults")) {
          vaultFetches += 1;
          // Hold the manual Refresh call (fetch #3, ?refresh=1) until AFTER revoke finishes
          if (url.includes("refresh=1")) {
            return new Promise<Response>((resolve) => {
              resolveDelayedRefresh = resolve;
            });
          }
          return Promise.resolve(
            jsonResponse({
              connected: !revoked,
              vaults: revoked
                ? []
                : [
                    {
                      id: "v-live",
                      household_id: "hh-1",
                      device_name: "Live Mac",
                      os: "macos",
                      app_version: "0.14.3",
                      is_primary: true,
                      last_seen_at: "2026-12-20T00:00:00Z",
                      revoked_at: null,
                      created_at: "2026-12-20T00:00:00Z",
                      connected: true,
                    },
                  ],
            }),
          );
        }
        if (url.endsWith("/household/users")) return Promise.resolve(jsonResponse([]));
        if (url.includes("/transactions")) return Promise.resolve(jsonResponse([]));
        if (url.endsWith("/sandbox/status")) {
          return Promise.resolve(jsonResponse({ has_sample_data: false }));
        }
        return Promise.resolve(jsonResponse({}));
      }),
    );

    render(<App />);
    expect(await screen.findByText("Live Mac")).toBeInTheDocument();

    // Start a slow manual Refresh before revoking
    fireEvent.click(screen.getByRole("button", { name: /Refresh|Check/i }));
    await waitFor(() => {
      expect(resolveDelayedRefresh).not.toBeNull();
    });

    // Revoke the vault while that earlier refresh is still in flight
    fireEvent.click(screen.getByRole("button", { name: /Revoke/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Confirm Revoke/i }));
    expect(await screen.findByText(/No Privacy Vault is paired yet/)).toBeInTheDocument();

    // Release the delayed pre-revocation response reporting Live Mac online -> MUST NOT restore it!
    resolveDelayedRefresh!(
      jsonResponse({
        connected: true,
        vaults: [
          {
            id: "v-live",
            household_id: "hh-1",
            device_name: "Live Mac",
            os: "macos",
            app_version: "0.14.3",
            is_primary: true,
            last_seen_at: "2026-12-20T00:00:00Z",
            revoked_at: null,
            created_at: "2026-12-20T00:00:00Z",
            connected: true,
          },
        ],
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.getByText(/No Privacy Vault is paired yet/)).toBeInTheDocument();
    expect(screen.queryByText("Live Mac")).not.toBeInTheDocument();
    expect(vaultFetches).toBeGreaterThanOrEqual(3);
  });

  it("M41 & M43: ordinary non-forced refresh recovers after watcher preemption and revocation clears update progress", async () => {
    setDemoAdapterMode(false);
    let vaultCalls = 0;
    let resolveOrdinary1: ((res: Response) => void) | null = null;
    let resolveForcedWatch: ((res: Response) => void) | null = null;
    let resolveUpdatePoll: ((res: Response) => void) | null = null;
    let onlineNow = false;

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/auth/status")) {
          return Promise.resolve(
            jsonResponse({
              edition: "saas",
              auth_mode: "google_oauth",
              setup_required: false,
              vault_locked: false,
              demo_mode: false,
              current_user: {
                id: "u1",
                email: "alex@example.com",
                display_name: "Alex",
                role: "admin",
                platform_role: "user",
                created_at: "2026-12-01T00:00:00Z",
                updated_at: "2026-12-01T00:00:00Z",
              },
            }),
          );
        }
        if (url.includes("/vaults/v-m43/update")) {
          return Promise.resolve(
            jsonResponse({
              ok: true,
              status: "updating",
              target_version: "0.15.0",
              message: "Updating Hearth Vault to v0.15.0…",
            }),
          );
        }
        if (url.includes("/vaults")) {
          vaultCalls += 1;
          if (vaultCalls === 2) {
            return new Promise<Response>((resolve) => {
              resolveOrdinary1 = resolve;
            });
          }
          if (vaultCalls === 3) {
            return new Promise<Response>((resolve) => {
              resolveForcedWatch = resolve;
            });
          }
          if (vaultCalls === 5) {
            return new Promise<Response>((resolve) => {
              resolveUpdatePoll = resolve;
            });
          }
          return Promise.resolve(
            jsonResponse({
              connected: onlineNow,
              vaults: [
                {
                  id: "v-m43",
                  household_id: "hh-1",
                  device_name: "M43 Mac",
                  os: "macos",
                  app_version: "0.14.3",
                  is_primary: true,
                  last_seen_at: onlineNow ? "2026-12-20T00:00:00Z" : null,
                  revoked_at: null,
                  created_at: "2026-12-20T00:00:00Z",
                  connected: onlineNow,
                },
              ],
            }),
          );
        }
        return Promise.resolve(jsonResponse({}));
      }),
    );

    let ctxRef: ReturnType<typeof useApp> | null = null;
    const Harness = () => {
      const ctx = useApp();
      ctxRef = ctx;
      return (
        <div>
          <span data-testid="m43-connected">{String(ctx.vaultOverview?.connected ?? false)}</span>
          <span data-testid="m43-update-phase">{ctx.vaultUpdateProgress.phase}</span>
        </div>
      );
    };

    render(
      <AppProvider>
        <Harness />
      </AppProvider>,
    );

    await waitFor(() => expect(vaultCalls).toBe(1));

    // 1. Start an ordinary non-forced refreshVaultOverview() (fetch #2)
    const ordinaryPromise1 = ctxRef!.refreshVaultOverview();
    await waitFor(() => expect(resolveOrdinary1).not.toBeNull());

    // 2. Preempt it with a forced refresh (fetch #3, as the watcher does)
    const forcedPromise = ctxRef!.refreshVaultOverview({ force: true });
    await waitFor(() => expect(resolveForcedWatch).not.toBeNull());

    // 3. Resolve superseded ordinary #1 first (must return null and NOT leave a dead promise stuck!)
    resolveOrdinary1!(jsonResponse({ connected: false, vaults: [] }));
    expect(await ordinaryPromise1).toBeNull();

    // 4. Resolve forced #3 as offline
    resolveForcedWatch!(jsonResponse({ connected: false, vaults: [] }));
    await forcedPromise;

    // 5. Now invoke a REAL non-forced ordinary refreshVaultOverview() -> MUST issue fetch #4!
    onlineNow = true;
    const ordinaryRes2 = await ctxRef!.refreshVaultOverview();
    expect(vaultCalls).toBe(4);
    expect(ordinaryRes2?.connected).toBe(true);
    await waitFor(() => expect(screen.getByTestId("m43-connected")).toHaveTextContent("true"));

    // 6. M41 & M44: Wait until remote update actually enters `"updating"` and starts polling,
    // then cancel via `stopVaultConnectionWatch()`, verify `"idle"`, and confirm resolving
    // the superseded update poll leaves phase `"idle"` (never transitions to `"completed"`).
    await act(async () => {
      await ctxRef!.triggerVaultUpdate("v-m43");
    });
    await waitFor(() => expect(screen.getByTestId("m43-update-phase")).toHaveTextContent("updating"));
    await waitFor(() => expect(resolveUpdatePoll).not.toBeNull(), { timeout: 3500 });

    act(() => {
      ctxRef!.stopVaultConnectionWatch();
    });
    await waitFor(() => expect(screen.getByTestId("m43-update-phase")).toHaveTextContent("idle"));

    resolveUpdatePoll!(
      jsonResponse({
        connected: true,
        vaults: [
          {
            id: "v-m43",
            household_id: "hh-1",
            device_name: "M43 Mac",
            os: "macos",
            app_version: "0.15.0",
            is_outdated: false,
            is_primary: true,
            last_seen_at: "2026-12-20T00:05:00Z",
            revoked_at: null,
            created_at: "2026-12-20T00:00:00Z",
            connected: true,
          },
        ],
      }),
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId("m43-update-phase")).toHaveTextContent("idle");
  });

  it("H59: auto-confirms a pairing code delivered via same-tab hash navigation without reloading", async () => {
    setDemoAdapterMode(false);
    window.location.hash = "#/vault";
    const confirmedCodes: string[] = [];
    let pairedVault: CloudVaultInfo | null = null;

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/auth/status")) {
          return Promise.resolve(
            jsonResponse({
              edition: "saas",
              auth_mode: "google_oauth",
              setup_required: false,
              vault_locked: false,
              demo_mode: false,
              current_user: {
                id: "u1",
                email: "alex@example.com",
                display_name: "Alex",
                role: "admin",
                platform_role: "user",
                created_at: "2026-12-01T00:00:00Z",
                updated_at: "2026-12-01T00:00:00Z",
              },
            }),
          );
        }
        if (url.includes("/vaults/pair/confirm") && init?.method === "POST") {
          const body = JSON.parse(String(init.body ?? "{}")) as { code?: string };
          if (body.code) confirmedCodes.push(body.code);
          pairedVault = {
            id: "v-h59",
            household_id: "hh-1",
            device_name: "Same-Tab Mac",
            os: "macos",
            app_version: "0.15.0",
            is_primary: true,
            last_seen_at: "2026-12-20T00:00:00Z",
            revoked_at: null,
            created_at: "2026-12-20T00:00:00Z",
            connected: true,
          };
          return Promise.resolve(jsonResponse({ vault: pairedVault }));
        }
        if (url.includes("/vaults")) {
          return Promise.resolve(
            jsonResponse({
              connected: Boolean(pairedVault),
              vaults: pairedVault ? [pairedVault] : [],
            }),
          );
        }
        return Promise.resolve(jsonResponse({}));
      }),
    );

    render(
      <AppProvider initialRoute="vault">
        <VaultPage />
      </AppProvider>,
    );

    await waitFor(() =>
      expect(screen.getByText(/No Privacy Vault is paired yet/i)).toBeInTheDocument(),
    );
    expect(confirmedCodes).toEqual([]);

    // Same-tab navigation to the verification URL while VaultPage stays mounted
    await act(async () => {
      window.location.hash = "#/vault/pair?code=SAME-TAB1";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });

    await waitFor(() => expect(confirmedCodes).toEqual(["SAME-TAB1"]));
    await waitFor(() => expect(screen.getByText("Same-Tab Mac")).toBeInTheDocument());
    expect(window.location.hash).toBe("#/vault");
  });

  it("M50: hides provisioning wizard and Not Paired badge during initial loading, 503 errors, and delayed Retry", async () => {
    setDemoAdapterMode(false);
    window.location.hash = "#/vault";
    let mode: "initial" | "fail" | "retry" = "initial";
    const initialResolvers: Array<(r: Response) => void> = [];
    const retryResolvers: Array<(r: Response) => void> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/auth/status")) {
          return Promise.resolve(
            jsonResponse({
              edition: "saas",
              auth_mode: "google_oauth",
              setup_required: false,
              vault_locked: false,
              demo_mode: false,
              current_user: {
                id: "u1",
                email: "alex@example.com",
                display_name: "Alex",
                role: "admin",
                platform_role: "user",
                created_at: "2026-12-01T00:00:00Z",
                updated_at: "2026-12-01T00:00:00Z",
              },
            }),
          );
        }
        if (url.includes("/vaults")) {
          if (mode === "initial") {
            return new Promise<Response>((resolve) => {
              initialResolvers.push(resolve);
            });
          }
          if (mode === "fail") {
            return Promise.resolve(
              jsonResponse({ error: "Vault service temporarily unavailable" }, 503),
            );
          }
          return new Promise<Response>((resolve) => {
            retryResolvers.push(resolve);
          });
        }
        return Promise.resolve(jsonResponse({}));
      }),
    );

    render(
      <AppProvider initialRoute="vault">
        <VaultPage />
      </AppProvider>,
    );

    // 1. Initial delayed load: must show Checking…, never Not Paired or Link Your Computer
    await waitFor(() => expect(initialResolvers.length).toBeGreaterThanOrEqual(1));
    expect(screen.getByText(/Checking…/)).toBeInTheDocument();
    expect(screen.queryByText(/^Not Paired$/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Link Your Computer/i)).not.toBeInTheDocument();

    // 2. Initial lookup fails with 503: must show Status Unavailable + Retry, never Not Paired or wizard
    mode = "fail";
    await act(async () => {
      for (const r of initialResolvers.splice(0)) {
        r(jsonResponse({ error: "Vault service temporarily unavailable" }, 503));
      }
    });
    await waitFor(() => expect(screen.getByTestId("vault-load-error")).toBeInTheDocument());
    expect(screen.getByText(/Status Unavailable/)).toBeInTheDocument();
    expect(screen.queryByText(/^Not Paired$/)).not.toBeInTheDocument();
    expect(screen.queryByText(/No Privacy Vault is paired yet/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Link Your Computer/i)).not.toBeInTheDocument();

    // 3. Delayed Retry: must stay Checking… without flashing Link Your Computer
    mode = "retry";
    fireEvent.click(screen.getByRole("button", { name: /^Retry$/i }));
    await waitFor(() => expect(retryResolvers.length).toBeGreaterThanOrEqual(1));
    expect(screen.getByText(/Checking…/)).toBeInTheDocument();
    expect(screen.queryByText(/Link Your Computer/i)).not.toBeInTheDocument();

    // 4. Retry succeeds -> renders paired vault cleanly
    await act(async () => {
      for (const r of retryResolvers.splice(0)) {
        r(
          jsonResponse({
            connected: true,
            vaults: [
              {
                id: "v-m50",
                household_id: "hh-1",
                device_name: "Recovered Mac",
                os: "macos",
                app_version: "0.15.0",
                is_primary: true,
                last_seen_at: "2026-12-20T00:00:00Z",
                revoked_at: null,
                created_at: "2026-12-20T00:00:00Z",
                connected: true,
              },
            ],
          }),
        );
      }
    });
    await waitFor(() => expect(screen.getByText("Recovered Mac")).toBeInTheDocument());
    expect(screen.queryByTestId("vault-load-error")).not.toBeInTheDocument();
  });

  it("M52, M55 & M56: Managed Cloud Vault admin shows Managed Cloud copy, hides wizard, and does not run 3s polling", async () => {
    setDemoAdapterMode(false);
    window.location.hash = "#/vault";
    let vaultFetches = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/auth/status")) {
          return Promise.resolve(
            jsonResponse({
              edition: "saas",
              auth_mode: "google_oauth",
              setup_required: false,
              vault_locked: false,
              demo_mode: false,
              household: {
                id: "hh-cloud",
                name: "Cloud Household",
                storage_mode: "cloud_vault",
              },
              current_user: {
                id: "u1",
                email: "alex@example.com",
                display_name: "Alex",
                role: "admin",
                platform_role: "user",
                created_at: "2026-12-01T00:00:00Z",
                updated_at: "2026-12-01T00:00:00Z",
              },
            }),
          );
        }
        if (url.includes("/vaults")) {
          vaultFetches += 1;
          return Promise.resolve(jsonResponse({ connected: false, vaults: [] }));
        }
        return Promise.resolve(jsonResponse({}));
      }),
    );

    vi.useFakeTimers({ shouldAdvanceTime: false });
    try {
      render(
        <AppProvider initialRoute="vault">
          <VaultPage />
        </AppProvider>,
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(screen.getByTestId("reset-vault-card")).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Managed Cloud Vault" })).toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "Primary Privacy Vault" })).not.toBeInTheDocument();
      expect(screen.queryByText(/Download and open Hearth Vault below/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/Link Your Computer/i)).not.toBeInTheDocument();
      const callsAfterMount = vaultFetches;

      // H93: Navigating to a pairing URL in Managed Cloud mode must NOT auto-pair or show pair card
      await act(async () => {
        window.location.hash = "#/vault/pair?code=MGD1-2345";
        window.dispatchEvent(new HashChangeEvent("hashchange"));
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(screen.queryByTestId("instant-pair-card")).not.toBeInTheDocument();

      // M56: Advance fake timers well past the 3,000 ms unpaired polling interval
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(vaultFetches).toBe(callsAfterMount);
    } finally {
      vi.useRealTimers();
    }
  });

  it("H93: same-tab pairing URL does NOT auto-replace an existing primary vault until admin explicitly confirms", async () => {
    setDemoAdapterMode(false);
    window.location.hash = "#/vault";
    const confirmPayloads: Array<{ code?: string; replace_primary?: boolean }> = [];
    let currentPrimary = {
      id: "v-orig",
      household_id: "hh-1",
      device_name: "Original Mac",
      os: "macos",
      app_version: "0.15.0",
      is_primary: true,
      last_seen_at: "2026-12-20T00:00:00Z",
      revoked_at: null,
      created_at: "2026-12-20T00:00:00Z",
      connected: true,
    };

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/auth/status")) {
          return Promise.resolve(
            jsonResponse({
              edition: "saas",
              auth_mode: "google_oauth",
              setup_required: false,
              vault_locked: false,
              demo_mode: false,
              household: {
                id: "hh-1",
                name: "Privacy Household",
                storage_mode: "local_vault",
              },
              current_user: {
                id: "u1",
                email: "alex@example.com",
                display_name: "Alex",
                role: "admin",
                platform_role: "user",
                created_at: "2026-12-01T00:00:00Z",
                updated_at: "2026-12-01T00:00:00Z",
              },
            }),
          );
        }
        if (url.includes("/vaults/pair/confirm") && init?.method === "POST") {
          const body = JSON.parse(String(init.body ?? "{}")) as {
            code?: string;
            replace_primary?: boolean;
          };
          confirmPayloads.push(body);
          currentPrimary = {
            ...currentPrimary,
            id: "v-replaced",
            device_name: "Replacement Mac",
          };
          return Promise.resolve(jsonResponse({ ok: true, vault: currentPrimary }));
        }
        if (url.includes("/vaults")) {
          return Promise.resolve(jsonResponse({ connected: true, vaults: [currentPrimary] }));
        }
        return Promise.resolve(jsonResponse({}));
      }),
    );

    render(
      <AppProvider initialRoute="vault">
        <VaultPage />
      </AppProvider>,
    );

    await waitFor(() => expect(screen.getByText("Original Mac")).toBeInTheDocument());

    // Navigate same-tab to a pairing URL for a second device
    await act(async () => {
      window.location.hash = "#/vault/pair?code=REPL-ACE2";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });

    // Must show explicit replacement prompt and MUST NOT have auto-submitted
    await waitFor(() =>
      expect(screen.getByText(/Replace Original Mac with a new Privacy Vault/i)).toBeInTheDocument(),
    );
    expect(confirmPayloads).toEqual([]);
    expect(screen.getAllByText("Original Mac").length).toBeGreaterThanOrEqual(1);

    // Clicking "Confirm & Replace Vault" explicitly approves replacement with expected_primary_vault_id (H107)
    fireEvent.click(screen.getByRole("button", { name: "Confirm & Replace Vault" }));
    await waitFor(() =>
      expect(confirmPayloads).toEqual([
        { code: "REPL-ACE2", replace_primary: true, expected_primary_vault_id: "v-orig" },
      ]),
    );
    await waitFor(() => expect(screen.getByText("Replacement Mac")).toBeInTheDocument());
  });

  it("H106: revoking the current primary clears a pending replacement code and NEVER auto-pairs it", async () => {
    setDemoAdapterMode(false);
    window.location.hash = "#/vault";
    const confirmPayloads: Array<unknown> = [];
    let currentPrimary: {
      id: string;
      household_id: string;
      device_name: string;
      os: string;
      app_version: string;
      is_primary: boolean;
      last_seen_at: string;
      revoked_at: string | null;
      created_at: string;
      connected: boolean;
    } | null = {
      id: "v-h106",
      household_id: "hh-1",
      device_name: "Existing Mac",
      os: "macos",
      app_version: "0.15.0",
      is_primary: true,
      last_seen_at: "2026-12-20T00:00:00Z",
      revoked_at: null,
      created_at: "2026-12-20T00:00:00Z",
      connected: true,
    };

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/auth/status")) {
          return Promise.resolve(
            jsonResponse({
              edition: "saas",
              auth_mode: "google_oauth",
              setup_required: false,
              vault_locked: false,
              demo_mode: false,
              household: {
                id: "hh-1",
                name: "Privacy Household",
                storage_mode: "privacy_vault",
              },
              current_user: {
                id: "u1",
                email: "alex@example.com",
                display_name: "Alex",
                role: "admin",
                platform_role: "user",
                created_at: "2026-12-01T00:00:00Z",
                updated_at: "2026-12-01T00:00:00Z",
              },
            }),
          );
        }
        if (url.includes("/vaults/v-h106") && init?.method === "DELETE") {
          currentPrimary = null;
          return Promise.resolve(jsonResponse({ ok: true }));
        }
        if (url.includes("/vaults/pair/confirm") && init?.method === "POST") {
          confirmPayloads.push(JSON.parse(String(init.body ?? "{}")));
          return Promise.resolve(jsonResponse({ ok: true, vault: null }));
        }
        if (url.includes("/vaults")) {
          return Promise.resolve(
            jsonResponse({
              connected: Boolean(currentPrimary),
              vaults: currentPrimary ? [currentPrimary] : [],
            }),
          );
        }
        return Promise.resolve(jsonResponse({}));
      }),
    );

    render(
      <AppProvider initialRoute="vault">
        <VaultPage />
      </AppProvider>,
    );

    await waitFor(() => expect(screen.getByText("Existing Mac")).toBeInTheDocument());

    // Deliver a replacement pairing URL while Existing Mac is paired
    await act(async () => {
      window.location.hash = "#/vault/pair?code=UNAP-PRVD";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await waitFor(() =>
      expect(screen.getByText(/Replace Existing Mac with a new Privacy Vault/i)).toBeInTheDocument(),
    );
    expect(confirmPayloads).toEqual([]);

    // Leave the replacement unapproved and revoke Existing Mac instead
    fireEvent.click(screen.getByRole("button", { name: "Revoke Vault" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm Revoke" }));

    await waitFor(() =>
      expect(screen.getByText(/No Privacy Vault is paired yet/i)).toBeInTheDocument(),
    );
    expect(confirmPayloads).toEqual([]);
    expect(screen.queryByTestId("instant-pair-card")).not.toBeInTheDocument();
    expect(window.location.hash).toBe("#/vault");
  });

  it("H113: pending replacement code stays manual-confirm-only across reload after cross-tab revocation and scrubs query-string ?code=", async () => {
    setDemoAdapterMode(false);
    window.history.replaceState(null, "", "/?code=RLD1-2345#/vault");
    const confirmPayloads: Array<unknown> = [];
    let currentPrimary: {
      id: string;
      household_id: string;
      device_name: string;
      os: string;
      app_version: string;
      is_primary: boolean;
      last_seen_at: string;
      revoked_at: string | null;
      created_at: string;
      connected: boolean;
    } | null = {
      id: "v-h113",
      household_id: "hh-1",
      device_name: "TabA Mac",
      os: "macos",
      app_version: "0.15.0",
      is_primary: true,
      last_seen_at: "2026-12-20T00:00:00Z",
      revoked_at: null,
      created_at: "2026-12-20T00:00:00Z",
      connected: true,
    };

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/auth/status")) {
          return Promise.resolve(
            jsonResponse({
              edition: "saas",
              auth_mode: "google_oauth",
              setup_required: false,
              vault_locked: false,
              demo_mode: false,
              household: {
                id: "hh-1",
                name: "Privacy Household",
                storage_mode: "privacy_vault",
              },
              current_user: {
                id: "u1",
                email: "alex@example.com",
                display_name: "Alex",
                role: "admin",
                platform_role: "user",
                created_at: "2026-12-01T00:00:00Z",
                updated_at: "2026-12-01T00:00:00Z",
              },
            }),
          );
        }
        if (url.includes("/vaults/pair/confirm") && init?.method === "POST") {
          confirmPayloads.push(JSON.parse(String(init.body ?? "{}")));
          return Promise.resolve(jsonResponse({ ok: true, vault: null }));
        }
        if (url.includes("/vaults")) {
          return Promise.resolve(
            jsonResponse({
              connected: Boolean(currentPrimary),
              vaults: currentPrimary ? [currentPrimary] : [],
            }),
          );
        }
        return Promise.resolve(jsonResponse({}));
      }),
    );

    const first = render(
      <AppProvider initialRoute="vault">
        <VaultPage />
      </AppProvider>,
    );

    // Tab A sees primary vault and replacement prompt (marks RLD1-2345 manual-only in sessionStorage)
    await waitFor(() =>
      expect(screen.getByText(/Replace TabA Mac with a new Privacy Vault/i)).toBeInTheDocument(),
    );
    expect(confirmPayloads).toEqual([]);

    // Tab B revokes primary, then Tab A reloads with ?code=RLD1-2345 still present
    currentPrimary = null;
    first.unmount();

    const reloaded = render(
      <AppProvider initialRoute="vault">
        <VaultPage />
      </AppProvider>,
    );
    await waitFor(() =>
      expect(screen.getByText(/No Privacy Vault is paired yet/i)).toBeInTheDocument(),
    );
    expect(confirmPayloads).toEqual([]);
    expect(screen.getByTestId("instant-pair-card")).toBeInTheDocument();

    // Dismissing scrubs query-string ?code= as well as hash code=
    fireEvent.click(screen.getByRole("button", { name: /Use setup guide instead/i }));
    expect(window.location.search).toBe("");

    // H120: Navigating to the hyphenless equivalent spelling (RLD12345) MUST STILL be blocked
    // from auto-pairing because canonicalization matches RLD1-2345!
    await act(async () => {
      window.location.hash = "#/vault/pair?code=RLD12345";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await waitFor(() => expect(screen.getByTestId("instant-pair-card")).toBeInTheDocument());
    expect(confirmPayloads).toEqual([]);
    reloaded.unmount();

    // H127: Opening the same replacement URL in a BRAND-NEW tab (no inherited sessionStorage,
    // only same-origin localStorage) MUST STILL require manual administrator approval!
    window.sessionStorage.clear();
    window.location.hash = "#/vault/pair?code=RLD1-2345";
    const freshTab = render(
      <AppProvider initialRoute="vault">
        <VaultPage />
      </AppProvider>,
    );
    await waitFor(() =>
      expect(screen.getByText(/No Privacy Vault is paired yet/i)).toBeInTheDocument(),
    );
    expect(screen.getByTestId("instant-pair-card")).toBeInTheDocument();
    expect(confirmPayloads).toEqual([]);
    freshTab.unmount();
  });

  it("H135, H139, M56 & M59: independently-keyed guards survive 25+ extra inputs and concurrent writes without eviction, reject malformed codes, and fail closed on split/restricted storage", async () => {
    const { isPairCodeManualOnly, isValidPairCode, markPairCodeManualOnly } = await import(
      "../utils/pairing"
    );

    // H135 & H139: Guard a real replacement code under its own independent key, then spam 25 valid codes + malformed junk
    markPairCodeManualOnly("KEEP-0001");
    expect(isPairCodeManualOnly("KEEP-0001")).toBe(true);
    expect(isValidPairCode("bad")).toBe(false);
    expect(isPairCodeManualOnly("bad")).toBe(true); // malformed fails closed

    for (let i = 0; i < 25; i += 1) {
      markPairCodeManualOnly(`SPAM-${String(1000 + i)}`);
      markPairCodeManualOnly(`junk-${i}`);
    }
    // Live guard MUST NOT be evicted by subsequent inputs within its TTL
    expect(isPairCodeManualOnly("KEEP-0001")).toBe(true);
    expect(isPairCodeManualOnly("KEEP0001")).toBe(true);

    // Verify independent key storage (no shared JSON blob racy overwrite) and no malformed keys
    expect(
      Number(window.localStorage.getItem("hearth_manual_confirm_pair_code:KEEP-0001")),
    ).toBeGreaterThan(Date.now());
    expect(window.localStorage.getItem("hearth_manual_confirm_pair_codes")).toBeNull();
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const k = window.localStorage.key(i) ?? "";
      if (k.startsWith("hearth_manual_confirm_pair_code:")) {
        expect(k.slice("hearth_manual_confirm_pair_code:".length)).toMatch(
          /^[A-Z0-9]{4}-[A-Z0-9]{4}$/,
        );
      }
    }

    // M56 & M59: Restricted / split storage backend verification
    const origLocal = Object.getOwnPropertyDescriptor(window, "localStorage");
    const origSession = Object.getOwnPropertyDescriptor(window, "sessionStorage");
    try {
      // M56-A / M59-A: Throwing localStorage getter still reads sessionStorage guard safely
      // AND fails closed for unguarded codes because cross-tab persistence is unavailable
      Object.defineProperty(window, "localStorage", {
        configurable: true,
        get() {
          throw new DOMException("blocked", "SecurityError");
        },
      });
      expect(isPairCodeManualOnly("KEEP-0001")).toBe(true);
      expect(isPairCodeManualOnly("FREE-9999")).toBe(true);

      // M59-B: Write-only localStorage + read-only sessionStorage MUST fail closed (true)
      const writeOnlyLocal = {
        length: 0,
        key: () => null,
        getItem: () => null,
        setItem: () => undefined,
        removeItem: () => undefined,
        clear: () => undefined,
      } as Storage;
      const readOnlySession = {
        length: 0,
        key: () => null,
        getItem: () => null,
        setItem: () => {
          throw new DOMException("read-only", "QuotaExceededError");
        },
        removeItem: () => undefined,
        clear: () => undefined,
      } as Storage;
      Object.defineProperty(window, "localStorage", {
        configurable: true,
        get: () => writeOnlyLocal,
      });
      Object.defineProperty(window, "sessionStorage", {
        configurable: true,
        get: () => readOnlySession,
      });
      expect(isPairCodeManualOnly("FREE-9999")).toBe(true);

      // M56-B: When BOTH localStorage and sessionStorage throw SecurityError, fail closed (true)
      Object.defineProperty(window, "localStorage", {
        configurable: true,
        get() {
          throw new DOMException("blocked", "SecurityError");
        },
      });
      Object.defineProperty(window, "sessionStorage", {
        configurable: true,
        get() {
          throw new DOMException("blocked", "SecurityError");
        },
      });
      expect(isPairCodeManualOnly("FREE-9999")).toBe(true);
    } finally {
      if (origLocal) Object.defineProperty(window, "localStorage", origLocal);
      if (origSession) Object.defineProperty(window, "sessionStorage", origSession);
    }
  });
});
