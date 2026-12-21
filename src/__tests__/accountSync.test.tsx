import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { setDemoAdapterMode } from "../contracts/api";
import type { Connection, User } from "../contracts/types";
import {
  clearPendingPlaidOAuth,
  resetPlaidScriptLoaderForTests,
  type PlaidLinkCreateConfig,
} from "../utils/plaidLink";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const ADMIN_USER: User = {
  id: "user-admin-1",
  email: "alex@hearthmoney.app",
  display_name: "Alex",
  role: "admin",
  created_at: "2026-12-17T00:00:00Z",
  updated_at: "2026-12-17T00:00:00Z",
};

function makeBaseFetch(overrides: (path: string, method: string, body: unknown) => Response | null) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const path = new URL(url, "http://localhost").pathname;
    const method = (init?.method ?? "GET").toUpperCase();
    let body: unknown = undefined;
    if (typeof init?.body === "string" && init.body.trim()) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const custom = overrides(path, method, body);
    if (custom) return custom;

    if (path === "/api/v1/auth/status") {
      return jsonResponse({
        setup_required: false,
        vault_locked: false,
        demo_mode: false,
        edition: "saas",
        auth_mode: "google_oauth",
        current_user: ADMIN_USER,
        household: {
          id: "hh-1",
          name: "Alex Household",
          storage_mode: "privacy_vault",
          plan_code: "pro_managed_sync",
          subscription_status: "active",
          trial_ends_at: null,
          max_members: 4,
        },
        entitlement: {
          status: "active",
          plan_code: "pro_managed_sync",
          is_writable: true,
          is_trial_expired: false,
          trial_ends_at: null,
          days_remaining: null,
          read_only_reason: null,
        },
      });
    }
    if (path === "/api/v1/vaults") return jsonResponse({ connected: true, vaults: [] });
    if (path === "/api/v1/household/users") return jsonResponse([ADMIN_USER]);
    if (path === "/api/v1/sandbox/status") {
      return jsonResponse({ has_sample_data: false, sample_accounts: 0, sample_transactions: 0, sample_connections: 0 });
    }
    if (path === "/api/v1/accounts") return jsonResponse([]);
    if (path === "/api/v1/transactions") return jsonResponse([]);
    if (path === "/api/v1/connections") return jsonResponse([]);
    if (path === "/api/v1/connections/sync-settings") {
      return jsonResponse({ enabled: true, interval_minutes: 360, lookback_days: 30 });
    }
    if (path === "/api/v1/connections/plaid/config") {
      return jsonResponse({
        byo_configured: false,
        environment: "production",
        managed_proxy_available: true,
        local_only_mode: false,
      });
    }
    if (path === "/api/v1/plaid/status") {
      return jsonResponse({
        configured: false,
        environment: "sandbox",
        eligible: true,
        reason: null,
      });
    }
    return jsonResponse({});
  });
}

describe("Streamlined financial account syncing UX", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete window.Plaid;
    resetPlaidScriptLoaderForTests();
    clearPendingPlaidOAuth();
    setDemoAdapterMode(true);
  });

  it("filters popular banks and launches Managed Plaid Link immediately when eligible & configured", async () => {
    setDemoAdapterMode(false);
    const linkTokenBodies: unknown[] = [];
    const exchangeBodies: unknown[] = [];
    const syncedIds: string[] = [];

    const createdConfigs: PlaidLinkCreateConfig[] = [];
    window.Plaid = {
      create: vi.fn((cfg: PlaidLinkCreateConfig) => {
        createdConfigs.push(cfg);
        return {
          open: vi.fn(() => {
            cfg.onSuccess("public-sandbox-chase-123", {
              institution: { name: "Chase", institution_id: "ins_56" },
            });
          }),
          exit: vi.fn(),
          destroy: vi.fn(),
        };
      }),
    };

    vi.stubGlobal(
      "fetch",
      makeBaseFetch((path, method, body) => {
        if (path === "/api/v1/plaid/status") {
          return jsonResponse({
            configured: true,
            environment: "sandbox",
            eligible: true,
            reason: null,
          });
        }
        if (path === "/api/v1/plaid/link-token" && method === "POST") {
          linkTokenBodies.push(body);
          return jsonResponse({ link_token: "link-sandbox-xyz" });
        }
        if (path === "/api/v1/plaid/exchange" && method === "POST") {
          exchangeBodies.push(body);
          return jsonResponse({
            ok: true,
            item_id: "item-chase",
            display_name: "Chase",
            connection_id: "conn-chase-1",
          });
        }
        if (path === "/api/v1/connections/conn-chase-1/sync" && method === "POST") {
          syncedIds.push("conn-chase-1");
          return jsonResponse({
            added: 14,
            promoted_pending: 2,
            updated_accounts: 3,
            connection_id: "conn-chase-1",
            synced_connections: 1,
            failed: 0,
            skipped_local_only: false,
          });
        }
        return null;
      }),
    );

    render(<App initialRoute="accounts" />);
    fireEvent.click(await screen.findByRole("button", { name: /Add Connection/i }));
    const dialog = await screen.findByRole("dialog", { name: "Add Bank Connection" });

    // Search filters to Chase
    fireEvent.change(within(dialog).getByLabelText("Search financial institutions"), {
      target: { value: "chase" },
    });
    const chaseTile = await within(dialog).findByRole("button", { name: /^Chase\s*Bank$/i });
    await waitFor(() => expect(chaseTile).not.toBeDisabled());
    fireEvent.click(chaseTile);

    await within(dialog).findByText("Chase is connected");
    expect(within(dialog).getByText(/3 accounts · \+14 new transactions/)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: /Add Another Bank/i })).toBeInTheDocument();

    expect(linkTokenBodies).toHaveLength(1);
    expect(linkTokenBodies[0]).toMatchObject({ institution_id: "ins_56" });
    expect(createdConfigs[0]?.token).toBe("link-sandbox-xyz");
    expect(exchangeBodies[0]).toEqual({
      public_token: "public-sandbox-chase-123",
      institution_name: "Chase",
      institution_id: "ins_56",
    });
    expect(syncedIds).toEqual(["conn-chase-1"]);
  });

  it("guides users through one-paste SimpleFIN setup token claim when Plaid is not configured", async () => {
    setDemoAdapterMode(false);
    const claimBodies: unknown[] = [];

    vi.stubGlobal(
      "fetch",
      makeBaseFetch((path, method, body) => {
        if (path === "/api/v1/plaid/status") {
          return jsonResponse({ error: "Managed Plaid is disabled.", code: "managed_plaid_disabled" }, 403);
        }
        if (path === "/api/v1/connections/simplefin/claim" && method === "POST") {
          claimBodies.push(body);
          return jsonResponse({
            connection: {
              id: "conn-sfin-1",
              owner_user_id: ADMIN_USER.id,
              connector_kind: "simplefin",
              display_name: "SimpleFIN Bridge",
              status: "healthy",
              last_sync_at: null,
              last_error: null,
              cursor_json: null,
              config_json: "{}",
              created_at: "2026-12-18T00:00:00Z",
              updated_at: "2026-12-18T00:00:00Z",
            },
            sync_queued: true,
            verified_message: "SimpleFIN Bridge reachable (4 accounts visible)",
          });
        }
        return null;
      }),
    );

    render(<App initialRoute="accounts" />);
    fireEvent.click(await screen.findByRole("button", { name: /Add Connection/i }));
    const dialog = await screen.findByRole("dialog", { name: "Add Bank Connection" });

    // Leads directly with honest 3-path chooser when Plaid is not configured
    const simplefinBtn = await within(dialog).findByRole("button", { name: /SimpleFIN Bridge/i });
    await waitFor(() => expect(simplefinBtn).not.toBeDisabled());
    fireEvent.click(simplefinBtn);

    const tokenInput = await within(dialog).findByLabelText(/Paste Setup Token/i);
    fireEvent.change(tokenInput, { target: { value: "aHR0cHM6Ly9leGFtcGxlLmNvbS9jbGFpbQ==" } });
    fireEvent.click(within(dialog).getByRole("button", { name: /Verify & Save Connection/i }));

    await within(dialog).findByText("SimpleFIN Bridge is connected");
    expect(within(dialog).getByTestId("background-sync-queued")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: /Review transactions in Inbox/i })).toBeInTheDocument();
    expect(claimBodies[0]).toEqual({
      setup_token: "aHR0cHM6Ly9leGFtcGxlLmNvbS9jbGFpbQ==",
      display_name: "SimpleFIN Bridge",
      sync_now: false,
      sync_in_background: true,
    });
  });

  it("saves BYO Plaid keys once and immediately launches Plaid Link", async () => {
    setDemoAdapterMode(false);
    const savedConfigs: unknown[] = [];
    const byoExchanges: unknown[] = [];

    window.Plaid = {
      create: vi.fn((cfg: PlaidLinkCreateConfig) => ({
        open: vi.fn(() => {
          cfg.onSuccess("public-byo-999", {
            institution: { name: "Fidelity", institution_id: "ins_12" },
          });
        }),
        exit: vi.fn(),
        destroy: vi.fn(),
      })),
    };

    vi.stubGlobal(
      "fetch",
      makeBaseFetch((path, method, body) => {
        if (path === "/api/v1/plaid/status") {
          return jsonResponse({ code: "managed_plaid_disabled" }, 403);
        }
        if (path === "/api/v1/connections/plaid/config" && method === "PUT") {
          savedConfigs.push(body);
          return jsonResponse({
            byo_configured: true,
            environment: "sandbox",
            managed_proxy_available: false,
            local_only_mode: false,
          });
        }
        if (path === "/api/v1/connections/plaid/link-token" && method === "POST") {
          return jsonResponse({ link_token: "link-byo-abc", mode: "byo", environment: "sandbox" });
        }
        if (path === "/api/v1/connections/plaid/exchange" && method === "POST") {
          byoExchanges.push(body);
          return jsonResponse({
            connection: {
              id: "conn-fid-1",
              owner_user_id: ADMIN_USER.id,
              connector_kind: "plaid",
              display_name: "Fidelity",
              status: "healthy",
              last_sync_at: "2026-12-18T00:00:00Z",
              last_error: null,
              cursor_json: null,
              config_json: JSON.stringify({ managed: false, environment: "sandbox" }),
              created_at: "2026-12-18T00:00:00Z",
              updated_at: "2026-12-18T00:00:00Z",
            },
            item_id: "item-fid-1",
            sync: { added: 5, promoted_pending: 0, updated_accounts: 2, synced_connections: 1, failed: 0, skipped_local_only: false },
          });
        }
        return null;
      }),
    );

    render(<App initialRoute="accounts" />);
    fireEvent.click(await screen.findByRole("button", { name: /Add Connection/i }));
    const dialog = await screen.findByRole("dialog", { name: "Add Bank Connection" });

    const byoBtn = await within(dialog).findByRole("button", { name: /Plaid Link \(BYO Keys\)/i });
    await waitFor(() => expect(byoBtn).not.toBeDisabled());
    fireEvent.click(byoBtn);
    fireEvent.change(within(dialog).getByLabelText("Environment"), { target: { value: "sandbox" } });
    fireEvent.change(within(dialog).getByLabelText("Plaid Client ID"), { target: { value: "cid-1" } });
    fireEvent.change(within(dialog).getByLabelText("Plaid Secret"), { target: { value: "sec-1" } });
    fireEvent.click(within(dialog).getByRole("button", { name: /Save & Open Plaid Link/i }));

    await within(dialog).findByText("Fidelity is connected");
    expect(savedConfigs[0]).toEqual({ client_id: "cid-1", secret: "sec-1", environment: "sandbox" });
    expect(byoExchanges[0]).toMatchObject({
      public_token: "public-byo-999",
      institution_name: "Fidelity",
      institution_id: "ins_12",
      sync_now: true,
    });
  });

  it("shows Reconnect for needs_reauth Plaid connection (update mode) and updates auto-sync schedule", async () => {
    setDemoAdapterMode(false);
    const updateTokenBodies: unknown[] = [];
    const syncPatches: unknown[] = [];
    const synced: string[] = [];

    window.Plaid = {
      create: vi.fn((cfg: PlaidLinkCreateConfig) => ({
        open: vi.fn(() => {
          cfg.onSuccess("", {});
        }),
        exit: vi.fn(),
        destroy: vi.fn(),
      })),
    };

    const staleConn: Connection = {
      id: "conn-plaid-reauth",
      owner_user_id: ADMIN_USER.id,
      connector_kind: "plaid",
      display_name: "Chase",
      status: "needs_reauth",
      last_sync_at: "2026-12-17T00:00:00Z",
      last_error: "ITEM_LOGIN_REQUIRED: password changed",
      cursor_json: "cur-1",
      config_json: JSON.stringify({ managed: true, environment: "production" }),
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-17T00:00:00Z",
    };

    vi.stubGlobal(
      "fetch",
      makeBaseFetch((path, method, body) => {
        if (path === "/api/v1/connections") return jsonResponse([staleConn]);
        if (path === "/api/v1/connections/plaid/link-token" && method === "POST") {
          updateTokenBodies.push(body);
          return jsonResponse({ link_token: "link-update-1", mode: "managed", environment: "production" });
        }
        if (path === "/api/v1/connections/conn-plaid-reauth/sync" && method === "POST") {
          synced.push("conn-plaid-reauth");
          return jsonResponse({ added: 2, promoted_pending: 0, updated_accounts: 1, synced_connections: 1, failed: 0, skipped_local_only: false });
        }
        if (path === "/api/v1/connections/sync-settings" && method === "PATCH") {
          syncPatches.push(body);
          return jsonResponse({ enabled: true, interval_minutes: 60, lookback_days: 30 });
        }
        return null;
      }),
    );

    render(<App initialRoute="accounts" />);
    expect(await screen.findByText("PLAID · MANAGED")).toBeInTheDocument();

    const reconnectBtn = await screen.findByRole("button", { name: /Reconnect/i });
    fireEvent.click(reconnectBtn);

    await waitFor(() => {
      expect(updateTokenBodies).toHaveLength(1);
      expect(synced).toEqual(["conn-plaid-reauth"]);
    });
    expect(updateTokenBodies[0]).toMatchObject({ connection_id: "conn-plaid-reauth" });

    const scheduleSelect = await screen.findByLabelText("Auto-sync schedule");
    fireEvent.change(scheduleSelect, { target: { value: "60" } });
    await waitFor(() => {
      expect(syncPatches).toEqual([{ enabled: true, interval_minutes: 60 }]);
    });
  });

  it("prompts for a one-time reload after first-time self-hosted BYO Plaid save when CSP is stale", async () => {
    setDemoAdapterMode(false);
    // Ensure window.Plaid is NOT preloaded so the modal detects stale STRICT_CSP.
    delete window.Plaid;

    vi.stubGlobal(
      "fetch",
      makeBaseFetch((path, method) => {
        if (path === "/api/v1/auth/status") {
          return jsonResponse({
            setup_required: false,
            vault_locked: false,
            demo_mode: false,
            edition: "self_hosted",
            auth_mode: "password",
            current_user: ADMIN_USER,
          });
        }
        if (path === "/api/v1/connections/plaid/config" && method === "PUT") {
          return jsonResponse({
            byo_configured: true,
            environment: "sandbox",
            managed_proxy_available: false,
            local_only_mode: false,
          });
        }
        return null;
      }),
    );

    render(<App initialRoute="accounts" />);
    fireEvent.click(await screen.findByRole("button", { name: /Add Connection/i }));
    const dialog = await screen.findByRole("dialog", { name: "Add Bank Connection" });

    const byoBtn = await within(dialog).findByRole("button", { name: /Plaid Link \(BYO Keys\)/i });
    await waitFor(() => expect(byoBtn).not.toBeDisabled());
    fireEvent.click(byoBtn);
    fireEvent.change(within(dialog).getByLabelText("Plaid Client ID"), { target: { value: "cid-1" } });
    fireEvent.change(within(dialog).getByLabelText("Plaid Secret"), { target: { value: "sec-1" } });
    fireEvent.click(within(dialog).getByRole("button", { name: /Save & Open Plaid Link/i }));

    await within(dialog).findByText("Plaid API keys saved to your Privacy Vault");
    expect(within(dialog).getByRole("button", { name: /Reload Page/i })).toBeInTheDocument();
  });

  it("supports inline CSV/OFX statement drop directly inside the Add Bank Connection modal", async () => {
    setDemoAdapterMode(false);
    vi.stubGlobal(
      "fetch",
      makeBaseFetch((path, method) => {
        if (path === "/api/v1/plaid/status") {
          return jsonResponse({ code: "managed_plaid_disabled" }, 403);
        }
        if (path === "/api/v1/import/preview" && method === "POST") {
          return jsonResponse({
            format: "csv",
            total_rows: 12,
            new_rows: 10,
            duplicate_rows: 2,
            missing_categories: [],
            rows: [],
          });
        }
        if (path === "/api/v1/import/commit" && method === "POST") {
          return jsonResponse({
            imported_count: 10,
            skipped_duplicates: 2,
            created_categories: [],
          });
        }
        return null;
      }),
    );

    render(<App initialRoute="accounts" />);
    fireEvent.click(await screen.findByRole("button", { name: /Add Connection/i }));
    const dialog = await screen.findByRole("dialog", { name: "Add Bank Connection" });

    fireEvent.click(await within(dialog).findByRole("button", { name: /Import Monarch, CSV, or OFX/i }));
    const dropzone = await within(dialog).findByTestId("modal-import-dropzone");
    const csvFile = new File(["Date,Merchant,Amount\n2026-12-10,Coffee,-5.50"], "statement.csv", {
      type: "text/csv",
    });
    fireEvent.drop(dropzone, { dataTransfer: { files: [csvFile] } });

    await within(dialog).findByText(/Ready to import 10 new transactions/i);
    fireEvent.click(within(dialog).getByRole("button", { name: /Import 10 Transactions/i }));
    await within(dialog).findByText("statement.csv imported");
  });

  it("offers Update Token on a failing SimpleFIN connection and submits replace_connection_id", async () => {
    setDemoAdapterMode(false);
    const claimBodies: unknown[] = [];
    const failedSimpleFin: Connection = {
      id: "conn-sfin-err",
      owner_user_id: ADMIN_USER.id,
      connector_kind: "simplefin",
      display_name: "SimpleFIN Bridge",
      status: "error",
      last_sync_at: null,
      last_error: "upstream HTTP 307: SimpleFIN Bridge /accounts request failed",
      cursor_json: null,
      config_json: JSON.stringify({ bridge_host: "beta-bridge.simplefin.org" }),
      created_at: "2026-12-18T00:00:00Z",
      updated_at: "2026-12-18T00:00:00Z",
    };

    vi.stubGlobal(
      "fetch",
      makeBaseFetch((path, method, body) => {
        if (path === "/api/v1/connections") return jsonResponse([failedSimpleFin]);
        if (path === "/api/v1/plaid/status") {
          return jsonResponse({ code: "managed_plaid_disabled" }, 403);
        }
        if (path === "/api/v1/connections/simplefin/claim" && method === "POST") {
          claimBodies.push(body);
          return jsonResponse({
            connection: { ...failedSimpleFin, status: "healthy", last_error: null },
            sync_queued: true,
            verified_message: "SimpleFIN Bridge reachable (2 accounts visible)",
          });
        }
        return null;
      }),
    );

    render(<App initialRoute="accounts" />);
    const updateBtn = await screen.findByRole("button", { name: /Update Token/i });
    fireEvent.click(updateBtn);

    const dialog = await screen.findByRole("dialog", { name: "Add Bank Connection" });
    expect(within(dialog).getByText("Reconnect SimpleFIN Bridge")).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText(/Paste Setup Token/i), {
      target: { value: "aHR0cHM6Ly9iZXRhLWJyaWRnZS5zaW1wbGVmaW4ub3JnL3NpbXBsZWZpbi9jbGFpbS9mcmVzaA==" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: /Verify & Save Connection/i }));

    await within(dialog).findByText("SimpleFIN Bridge is connected");
    expect(within(dialog).getByTestId("background-sync-queued")).toBeInTheDocument();
    expect(claimBodies[0]).toEqual({
      setup_token: "aHR0cHM6Ly9iZXRhLWJyaWRnZS5zaW1wbGVmaW4ub3JnL3NpbXBsZWZpbi9jbGFpbS9mcmVzaA==",
      display_name: "SimpleFIN Bridge",
      sync_now: false,
      sync_in_background: true,
      replace_connection_id: "conn-sfin-err",
    });
  });
});
