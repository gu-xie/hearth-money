import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import { api, setDemoAdapterMode } from "../contracts/api";
import { demoApi } from "../demo/demoApi";
import { CACHE_KEYS, clearDataCache, hasCached, setCached } from "../state/dataCache";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("10x UX: Optimistic Triage, SWR Cache, Bulk Merchant Apply & Live Demo", () => {
  afterEach(() => {
    clearDataCache();
    demoApi.reset();
    setDemoAdapterMode(true);
    vi.restoreAllMocks();
    window.history.replaceState({}, "", "/");
    window.location.hash = "";
  });

  it("shows suggestions as awaiting verification and saves the confirmed category", async () => {
    const [sample] = await demoApi.getTransactions({ unreviewed_only: true });
    const rows = Array.from({ length: 29 }, (_, i) => ({
      ...sample, id: `suggestion-${i}`, category_id: null,
      ai_suggested_category_id: "cat-dining", ai_confidence: 0.65,
    }));
    vi.spyOn(api, "getTransactions").mockResolvedValue(rows);
    const save = vi.spyOn(api, "updateTransaction").mockResolvedValue(rows[0]);
    render(<App initialRoute="transactions" />);

    const summary = await screen.findByTestId("triage-summary-bar");
    expect(summary).toHaveTextContent("29 suggestions to verify");
    expect(summary).toHaveTextContent("Use ✓ to confirm");
    expect(summary).not.toHaveTextContent("need a category");
    expect(summary).toHaveTextContent("Retry suggestions");
    expect(summary).not.toHaveTextContent("Auto-categorize");
    expect(screen.getByTestId("tx-row-0")).toHaveTextContent("Suggested · Dining");
    fireEvent.click(screen.getAllByTitle("Confirm Dining and mark reviewed (V)")[0]);
    expect(save).toHaveBeenCalledWith(expect.any(String), {
      category_id: "cat-dining", is_reviewed: true, user_locked_category: true,
    });
    expect(summary).toHaveTextContent("28 suggestions to verify");
  });

  it("only requests fresh suggestions for rows missing a category until retry is explicit", async () => {
    const [sample] = await demoApi.getTransactions({ unreviewed_only: true });
    const suggested = { ...sample, category_id: null, ai_suggested_category_id: "cat-dining" };
    const missing = { ...suggested, id: "missing", ai_suggested_category_id: null };
    const list = vi.spyOn(api, "getTransactions").mockResolvedValue([suggested, missing]);
    const batch = vi.spyOn(api, "categorizeTransactions").mockResolvedValue({
      total_examined: 1, transfer_pairs_linked: 0, rule_matched: 0, history_matched: 0,
      deterministic_categorized: 0, ai_auto_applied: 0, ai_suggested: 1,
      ai_deduplicated: 0, queued_background: 0, failed: 0,
    });
    render(<App initialRoute="transactions" />);
    const button = await screen.findByTestId("auto-categorize-btn");
    expect(button).toHaveTextContent("Auto-categorize (1)");
    list.mockResolvedValue([suggested, { ...missing, ai_suggested_category_id: "cat-dining" }]);
    fireEvent.click(button);
    expect(batch).toHaveBeenCalledWith({ recategorize_suggested: false, detect_transfers: true });
    fireEvent.click(await screen.findByText("Retry suggestions"));
    expect(batch).toHaveBeenLastCalledWith({ recategorize_suggested: true, detect_transfers: true });
  });

  it("updates Triage optimistically before API resolves, avoids /auth/status storms, and rolls back on failure", async () => {
    setDemoAdapterMode(false);
    let authStatusCalls = 0;
    let vaultsCalls = 0;
    let categoriesCalls = 0;
    let resolvePatch: ((res: Response) => void) | null = null;
    const sseListeners = new Map<string, Array<(e: MessageEvent<string>) => void>>();

    class MockEventSource {
      constructor(_url: string) {}
      addEventListener(type: string, cb: EventListener) {
        const list = sseListeners.get(type) ?? [];
        list.push(cb as (e: MessageEvent<string>) => void);
        sseListeners.set(type, list);
      }
      removeEventListener() {}
      close() {}
    }
    vi.stubGlobal("EventSource", MockEventSource as unknown as typeof EventSource);

    const tx1 = {
      id: "tx-opt-1",
      account_id: "acct-1",
      external_id: null,
      fingerprint: "fp-1",
      posted_date: "2026-12-18",
      authorized_date: null,
      amount_cents: -675,
      currency: "USD",
      raw_name: "SQ *BLUE BOTTLE",
      merchant_name: "Blue Bottle Coffee",
      category_id: "cat-dining",
      notes: "",
      is_pending: false,
      is_reviewed: false,
      is_hidden: false,
      is_transfer: false,
      transfer_pair_id: null,
      parent_transaction_id: null,
      ai_confidence: 0.92,
      ai_provider_id: "local-clef",
      ai_suggested_category_id: "cat-dining",
      user_locked_category: false,
      tag_ids: [],
      created_at: "2026-12-18T00:00:00Z",
      updated_at: "2026-12-18T00:00:00Z",
    };

    let patchAttempts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.endsWith("/auth/status")) {
          authStatusCalls += 1;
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
          vaultsCalls += 1;
          return jsonResponse({ connected: true, vaults: [] });
        }
        if (url.endsWith("/household/users")) return jsonResponse([]);
        if (url.endsWith("/sandbox/status")) return jsonResponse({ has_sample_data: false });
        if (url.endsWith("/categories")) {
          categoriesCalls += 1;
          return jsonResponse([
            {
              id: "cat-dining",
              name: "Dining",
              group_name: "Food",
              is_income: false,
              is_transfer: false,
              color: "#4ade9a",
            },
          ]);
        }
        if (url.endsWith("/accounts")) return jsonResponse([]);
        if (url.endsWith("/tags")) return jsonResponse([]);
        if (url.includes("/transactions/tx-opt-1") && method === "PATCH") {
          patchAttempts += 1;
          if (patchAttempts === 1) {
            return new Promise<Response>((resolve) => {
              resolvePatch = resolve;
            });
          }
          return jsonResponse({ error: "Vault temporarily busy" }, 503);
        }
        if (url.includes("/transactions")) {
          return jsonResponse([tx1]);
        }
        return jsonResponse({});
      }),
    );

    render(<App initialRoute="transactions" />);

    const row0 = await screen.findByTestId("tx-row-0");
    expect(row0.textContent).toContain("Blue Bottle Coffee");

    const authBefore = authStatusCalls;
    const vaultsBefore = vaultsCalls;
    const catsBefore = categoriesCalls;

    // Press V: row disappears IMMEDIATELY (0ms optimistic) while PATCH is still in-flight
    fireEvent.keyDown(window, { key: "v" });
    await waitFor(() => {
      expect(screen.queryByTestId("tx-row-0")).not.toBeInTheDocument();
    });
    expect(resolvePatch).not.toBeNull();

    // Resolve PATCH and simulate server SSE echo — neither should re-fetch /auth/status or /vaults
    act(() => {
      resolvePatch!(jsonResponse({ ...tx1, is_reviewed: true }));
      for (const cb of sseListeners.get("transaction_updated") ?? []) {
        cb(new MessageEvent("transaction_updated", { data: JSON.stringify({ id: tx1.id }) }));
      }
    });

    await new Promise((r) => setTimeout(r, 320));
    expect(authStatusCalls).toBe(authBefore);
    expect(vaultsCalls).toBe(vaultsBefore);
    expect(categoriesCalls).toBe(catsBefore);

    // Search typing should NOT re-fetch categories/accounts/tags
    const searchInput = screen.getByPlaceholderText(/Search or filter/i);
    fireEvent.change(searchInput, { target: { value: "b" } });
    fireEvent.change(searchInput, { target: { value: "bl" } });
    fireEvent.change(searchInput, { target: { value: "blue" } });
    await new Promise((r) => setTimeout(r, 180));
    expect(categoriesCalls).toBe(catsBefore);

    // Clear search to bring tx1 back, then trigger a failing PATCH to verify clean rollback
    fireEvent.change(searchInput, { target: { value: "" } });
    await screen.findByTestId("tx-row-0");
    fireEvent.keyDown(window, { key: "v" });

    // Rolls back after 503 error
    await waitFor(() => {
      expect(screen.getByTestId("tx-row-0")).toHaveTextContent("Blue Bottle Coffee");
    });
  });

  it("prompts to apply category changes and merchant renames across matching transactions and applies Create Rule retroactively", async () => {
    // Seed three unreviewed transactions with the same merchant in demoApi before rendering
    const accts = await api.getAccounts();
    const acctId = accts[0].id;
    await api.createTransaction({
      account_id: acctId,
      posted_date: "2026-12-17",
      amount_cents: -850,
      merchant_name: "Pixel Roasters",
      category_id: null,
      is_reviewed: false,
    });
    await api.createTransaction({
      account_id: acctId,
      posted_date: "2026-12-16",
      amount_cents: -925,
      merchant_name: "Pixel Roasters",
      category_id: null,
      is_reviewed: false,
    });
    await api.createTransaction({
      account_id: acctId,
      posted_date: "2026-12-15",
      amount_cents: -775,
      merchant_name: "Pixel Roasters",
      category_id: null,
      is_reviewed: false,
    });

    render(<App initialRoute="transactions" />);

    const searchInput = await screen.findByPlaceholderText(/Search or filter/i);
    fireEvent.change(searchInput, { target: { value: "Pixel Roasters" } });

    await waitFor(() => {
      expect(screen.getByTestId("tx-row-0")).toHaveTextContent("Pixel Roasters");
    });

    // Expand row 0 and change its category -> smart similar banner should appear for the other 2 rows
    fireEvent.click(screen.getByTestId("tx-row-0"));
    const catSelect = await screen.findByLabelText("Category");
    fireEvent.change(catSelect, { target: { value: "cat-dining" } });

    const banner = await screen.findByTestId("similar-tx-banner");
    expect(banner.textContent).toContain("2");
    expect(banner.textContent).toContain("Pixel Roasters");

    // Click "Apply ... to all 2"
    fireEvent.click(screen.getByTestId("similar-tx-apply-btn"));
    await waitFor(() => {
      expect(screen.queryByTestId("similar-tx-banner")).not.toBeInTheDocument();
    });

    // Verify all 3 Pixel Roasters rows are now Dining
    const updated = await api.getTransactions({ q: "Pixel Roasters" });
    expect(updated.length).toBe(3);
    expect(updated.every((t) => t.category_id === "cat-dining")).toBe(true);

    // Rename merchant on row 0 -> smart similar banner offers renaming the other 2 + saving rule
    const merchantInput = screen.getByLabelText("Edit merchant name");
    fireEvent.change(merchantInput, { target: { value: "Pixel Coffee" } });
    fireEvent.blur(merchantInput);

    const renameBanner = await screen.findByTestId("similar-tx-banner");
    expect(renameBanner.textContent).toContain("Pixel Roasters");
    fireEvent.click(screen.getByTestId("similar-tx-apply-rule-btn"));

    await waitFor(async () => {
      const renamed = await api.getTransactions({ q: "Pixel Coffee" });
      expect(renamed.length).toBe(3);
    });

    // Clear search and test Create Rule retroactive apply on a fresh merchant group
    await api.createTransaction({
      account_id: acctId,
      posted_date: "2026-12-14",
      amount_cents: -1200,
      merchant_name: "Solar Bakery",
      category_id: "cat-dining",
      is_reviewed: false,
    });
    await api.createTransaction({
      account_id: acctId,
      posted_date: "2026-12-13",
      amount_cents: -1400,
      merchant_name: "Solar Bakery",
      category_id: null,
      is_reviewed: false,
    });
    fireEvent.change(searchInput, { target: { value: "Solar Bakery" } });
    await waitFor(() => {
      const row = screen.getByTestId("tx-row-0");
      expect(row).toHaveTextContent("Solar Bakery");
      // Drawer was already expanded on the previous row and auto-syncs to the newly focused row
      expect(row).toHaveAttribute("aria-expanded", "true");
    });
    fireEvent.click(await screen.findByRole("button", { name: "Create Rule" }));

    // Both Solar Bakery rows should now be categorized and marked reviewed (removed from Triage)
    await waitFor(async () => {
      const solarAll = await api.getTransactions({ q: "Solar Bakery" });
      expect(solarAll.length).toBe(2);
      expect(solarAll.every((t) => t.is_reviewed && t.category_id === "cat-dining")).toBe(true);
    });
  });

  it("launches the interactive in-browser demo directly from SaaS LandingPage and exits cleanly", async () => {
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
            current_user: null,
          });
        }
        return jsonResponse({});
      }),
    );

    render(<App />);

    const tryDemoBtn = await screen.findByTestId("landing-try-demo-btn");
    fireEvent.click(tryDemoBtn);

    // Real workspace loads with Demo Mode bar and Exit Demo control
    expect(await screen.findByText("Household Net Worth")).toBeInTheDocument();
    const exitBtn = await screen.findByTestId("exit-interactive-demo-btn");
    fireEvent.click(exitBtn);

    // Returns cleanly to SaaS LandingPage
    expect(await screen.findByTestId("landing-try-demo-btn")).toBeInTheDocument();
  });

  it("lets unpaired SaaS households launch interactive demo from Dashboard onboarding card", async () => {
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

    const demoBtn = await screen.findByTestId("vault-try-demo-btn");
    fireEvent.click(demoBtn);

    expect(await screen.findByText("Household Net Worth")).toBeInTheDocument();
    expect(screen.getByTestId("exit-interactive-demo-btn")).toBeInTheDocument();
  });

  it("prevents stale SWR fetch overwrite, handles concurrent partial rollback cleanly, and orders V -> immediate Z undo", async () => {
    setDemoAdapterMode(false);
    const makeTx = (id: string, merchant: string, date: string) => ({
      id,
      account_id: "acct-1",
      external_id: null,
      fingerprint: `fp-${id}`,
      posted_date: date,
      authorized_date: null,
      amount_cents: -500,
      currency: "USD",
      raw_name: merchant.toUpperCase(),
      merchant_name: merchant,
      category_id: "cat-dining",
      notes: "",
      is_pending: false,
      is_reviewed: false,
      is_hidden: false,
      is_transfer: false,
      transfer_pair_id: null,
      parent_transaction_id: null,
      ai_confidence: 0.9,
      ai_provider_id: "local-clef",
      ai_suggested_category_id: "cat-dining",
      user_locked_category: false,
      tag_ids: [],
      created_at: `${date}T00:00:00Z`,
      updated_at: `${date}T00:00:00Z`,
    });

    const txA = makeTx("tx-a", "Alpha Cafe", "2026-12-18");
    const txB = makeTx("tx-b", "Beta Bakery", "2026-12-17");
    const txC = makeTx("tx-c", "Gamma Grill", "2026-12-16");

    // Pre-warm cache so TransactionsPage paints immediately while SWR GET is still in flight
    setCached(CACHE_KEYS.transactions("triage", ""), [txA, txB, txC]);

    let resolveStaleGet: ((res: Response) => void) | null = null;
    let resolvePatchA: ((res: Response) => void) | null = null;
    let resolvePatchC: ((res: Response) => void) | null = null;
    const callOrder: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.endsWith("/auth/status")) {
          return jsonResponse({
            edition: "self_hosted",
            auth_mode: "password",
            setup_required: false,
            vault_locked: false,
            demo_mode: false,
            current_user: {
              id: "u1",
              email: "alex@example.com",
              display_name: "Alex",
              role: "admin",
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-01T00:00:00Z",
            },
          });
        }
        if (url.endsWith("/household/users") || url.endsWith("/accounts") || url.endsWith("/tags")) {
          return jsonResponse([]);
        }
        if (url.endsWith("/categories")) {
          return jsonResponse([
            {
              id: "cat-dining",
              name: "Dining",
              group_name: "Food",
              is_income: false,
              is_transfer: false,
              color: "#4ade9a",
            },
          ]);
        }
        if (url.endsWith("/sandbox/status")) return jsonResponse({ has_sample_data: false });
        if (url.includes("/transactions/tx-a") && method === "PATCH") {
          callOrder.push("patch-a-start");
          return new Promise<Response>((resolve) => {
            resolvePatchA = resolve;
          });
        }
        if (url.includes("/transactions/tx-b") && method === "PATCH") {
          callOrder.push("patch-b-ok");
          return jsonResponse({ ...txB, is_reviewed: true });
        }
        if (url.includes("/transactions/tx-c") && method === "PATCH") {
          callOrder.push("patch-c-start");
          return new Promise<Response>((resolve) => {
            resolvePatchC = resolve;
          });
        }
        if (url.endsWith("/undo") && method === "POST") {
          callOrder.push("undo");
          return jsonResponse({ undone: true, description: "Reverted Gamma Grill" });
        }
        if (url.includes("/transactions")) {
          if (!resolveStaleGet) {
            return new Promise<Response>((resolve) => {
              resolveStaleGet = resolve;
            });
          }
          return jsonResponse([txA, txC]);
        }
        return jsonResponse({});
      }),
    );

    render(<App initialRoute="transactions" />);

    // Painted instantly from warm cache while SWR GET is still pending
    expect(await screen.findByTestId("tx-row-0")).toHaveTextContent("Alpha Cafe");
    expect(resolveStaleGet).not.toBeNull();

    // 1. Press V on Alpha Cafe (in-flight, will fail) and immediately press V on Beta Bakery (succeeds)
    fireEvent.keyDown(window, { key: "v" });
    await waitFor(() => {
      expect(screen.getByTestId("tx-row-0")).toHaveTextContent("Beta Bakery");
    });
    fireEvent.keyDown(window, { key: "v" });
    await waitFor(() => {
      expect(screen.getByTestId("tx-row-0")).toHaveTextContent("Gamma Grill");
    });

    // Resolve the stale pre-mutation GET — must NOT resurrect Alpha or Beta
    act(() => {
      resolveStaleGet!(jsonResponse([txA, txB, txC]));
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(screen.getByTestId("tx-row-0")).toHaveTextContent("Gamma Grill");

    // 2. Fail Alpha's PATCH while Beta succeeded — ONLY Alpha returns, Beta stays gone
    act(() => {
      resolvePatchA!(jsonResponse({ error: "Transient error" }, 503));
    });
    await waitFor(() => {
      expect(screen.getByTestId("tx-row-0")).toHaveTextContent("Alpha Cafe");
      expect(screen.getByTestId("tx-row-1")).toHaveTextContent("Gamma Grill");
    });
    expect(screen.queryByText("Beta Bakery")).not.toBeInTheDocument();

    // 3. Move to Gamma Grill, press V (in-flight), then immediately press Z -> undo must wait for PATCH C
    fireEvent.keyDown(window, { key: "j" });
    await waitFor(() => {
      expect(screen.getByTestId("tx-row-1")).toHaveAttribute("data-focused", "true");
    });
    fireEvent.keyDown(window, { key: "v" });
    await waitFor(() => {
      expect(resolvePatchC).not.toBeNull();
    });
    fireEvent.keyDown(window, { key: "z" });
    await new Promise((r) => setTimeout(r, 40));
    // Undo must NOT have fired before PATCH C resolves
    expect(callOrder).not.toContain("undo");

    act(() => {
      callOrder.push("patch-c-end");
      resolvePatchC!(jsonResponse({ ...txC, is_reviewed: true }));
    });
    await waitFor(() => {
      expect(callOrder).toContain("undo");
    });
    expect(callOrder.indexOf("patch-c-end")).toBeLessThan(callOrder.indexOf("undo"));
  });

  it("clears SWR dataCache when vault goes offline or session returns 401", async () => {
    setDemoAdapterMode(false);
    setCached(CACHE_KEYS.accounts, [{ id: "stale-acct" }]);
    expect(hasCached(CACHE_KEYS.accounts)).toBe(true);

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
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-01T00:00:00Z",
            },
          });
        }
        if (url.endsWith("/vaults")) {
          return jsonResponse({ connected: false, vaults: [] });
        }
        return jsonResponse({ error: "Privacy Vault offline", code: "vault_offline" }, 503);
      }),
    );

    render(<App />);
    await waitFor(() => {
      expect(hasCached(CACHE_KEYS.accounts)).toBe(false);
    });
  });

  it("virtualizes large transaction lists and reuses fresh cache across Triage/All tab switches", async () => {
    const [sample] = await demoApi.getTransactions({ unreviewed_only: true });
    const allRows = Array.from({ length: 1200 }, (_, i) => {
      const day = String(1 + (i % 28)).padStart(2, "0");
      const month = String(1 + (Math.floor(i / 28) % 12)).padStart(2, "0");
      return {
        ...sample,
        id: `tx-virt-${i}`,
        posted_date: `2026-${month}-${day}`,
        merchant_name: `Merchant ${i}`,
        is_reviewed: i >= 600,
      };
    });
    const triageRows = allRows.filter((t) => !t.is_reviewed);

    const getTxSpy = vi.spyOn(api, "getTransactions").mockImplementation(async (params) => {
      if (params?.unreviewed_only) return triageRows;
      return allRows;
    });

    render(<App initialRoute="transactions" />);

    const row0 = await screen.findByTestId("tx-row-0");
    expect(row0).toHaveTextContent("Merchant 0");

    // Virtualization caps mounted DOM rows well below the 600 unreviewed rows
    const mountedTriageRows = screen.getAllByTestId(/^tx-row-\d+$/);
    expect(mountedTriageRows.length).toBeLessThan(80);
    expect(screen.getByTestId("triage-summary-bar")).toHaveTextContent("600 unreviewed");

    // Keyboard J navigation and Ctrl+A still operate over the full 600-row dataset
    fireEvent.keyDown(window, { key: "j" });
    await waitFor(() => {
      expect(screen.getByTestId("tx-row-1")).toHaveAttribute("data-focused", "true");
    });
    fireEvent.keyDown(window, { key: "a", ctrlKey: true });
    expect(
      await screen.findByRole("button", { name: /Review 600 selected/ }),
    ).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });

    const callsAfterTriage = getTxSpy.mock.calls.length;

    // Switch to All Transactions (1,200 rows) -> fetches once and mounts bounded DOM window
    fireEvent.click(screen.getByRole("tab", { name: "All Transactions" }));
    await waitFor(() => {
      expect(screen.getByTestId("ledger-totals-strip")).toHaveTextContent("1200 matches");
    });
    expect(screen.getAllByTestId(/^tx-row-\d+$/).length).toBeLessThan(80);
    const callsAfterAll = getTxSpy.mock.calls.length;
    expect(callsAfterAll).toBe(callsAfterTriage + 1);

    // Switching back and forth within TTL reuses fresh cache with 0 extra fetches
    fireEvent.click(screen.getByRole("tab", { name: "Triage Inbox" }));
    await screen.findByTestId("triage-summary-bar");
    fireEvent.click(screen.getByRole("tab", { name: "All Transactions" }));
    await screen.findByTestId("ledger-totals-strip");
    expect(getTxSpy.mock.calls.length).toBe(callsAfterAll);
  });
});
