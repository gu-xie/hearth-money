import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { setDemoAdapterMode } from "../contracts/api";
import type { User } from "../contracts/types";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Issue #25 UX Polish: Triage, Spend Pulse, Rules, Recurring, Reports, Import & Settings", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setDemoAdapterMode(true);
  });

  it("supports Triage AI breakdown, V review & lock, quick filter chips, inline edit, and delete with Z undo", async () => {
    render(<App initialRoute="transactions" />);

    const row0 = await screen.findByTestId("tx-row-0");
    expect(row0).toHaveTextContent("Blue Bottle Coffee");

    // Click row to expand inline accordion drawer (AI breakdown + merchant/category/notes + actions)
    fireEvent.click(row0);
    expect(screen.getByTestId("ai-breakdown")).toBeInTheDocument();

    // Inline merchant edit inside the expanded drawer (saves on blur)
    const merchantInput = screen.getByLabelText("Edit merchant name") as HTMLInputElement;
    await waitFor(() => {
      expect(merchantInput.value).toBe("Blue Bottle Coffee");
    });
    fireEvent.change(merchantInput, { target: { value: "Blue Bottle Roasters" } });
    fireEvent.blur(merchantInput);
    await screen.findByText(/Renamed merchant to "Blue Bottle Roasters"/);

    // Undo rename via Z
    fireEvent.keyDown(window, { key: "z" });
    await waitFor(() => {
      expect(screen.getByTestId("tx-row-0")).toHaveTextContent("Blue Bottle Coffee");
    });

    // Press V to review (applies AI suggestion, locks category, marks reviewed, removing from Triage Inbox)
    expect(screen.queryByRole("button", { name: /^Accept /i })).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: "v" });
    await screen.findByText(/Reviewed Blue Bottle Coffee/);
    await waitFor(() => {
      expect(screen.getByTestId("tx-row-0")).not.toHaveTextContent("Blue Bottle Coffee");
    });

    // Undo via Z restores it
    fireEvent.keyDown(window, { key: "z" });
    await waitFor(() => {
      expect(screen.getByTestId("tx-row-0")).toHaveTextContent("Blue Bottle Coffee");
    });

    // Quick filter chip is:pending filters list
    const pendingChip = screen.getByRole("button", { name: "is:pending" });
    fireEvent.click(pendingChip);
    expect(pendingChip).toHaveAttribute("aria-pressed", "true");
    await waitFor(() => {
      expect((screen.getByPlaceholderText(/Search or filter/i) as HTMLInputElement).value).toContain("is:pending");
    });
    fireEvent.click(pendingChip);

    // Delete transaction + Z undo restores it
    fireEvent.click(screen.getByRole("button", { name: /Delete Transaction/i }));
    await screen.findByText(/Deleted Blue Bottle Coffee/);
    fireEvent.keyDown(window, { key: "z" });
    await waitFor(() => {
      expect(screen.getByTestId("tx-row-0")).toHaveTextContent("Blue Bottle Coffee");
    });
  });

  it("supports Spend Pulse month navigation and Variance Driver click drilldown", async () => {
    render(<App initialRoute="spend-pulse" />);
    await screen.findByText("Category Consumption & Variance");

    const monthEl = screen.getByTestId("spend-pulse-month");
    const initialMonth = monthEl.textContent;
    fireEvent.click(screen.getByRole("button", { name: "Previous month" }));
    await waitFor(() => {
      expect(screen.getByTestId("spend-pulse-month").textContent).not.toBe(initialMonth);
    });

    // Click Variance Driver card to drill into Transactions (scoped to month + category + merchant)
    fireEvent.click(screen.getByRole("button", { name: /DoorDash/i }));
    await screen.findByText("Triage Inbox & Ledger");
    const searchInput = screen.getByPlaceholderText(/Search or filter/i) as HTMLInputElement;
    expect(searchInput.value).toContain("DoorDash");
    expect(searchInput.value).toContain("month:");
    expect(searchInput.value).toContain("-is:transfer");
  });

  it("starts Rules builder clean, supports quick example chips, priority reorder, and retroactive apply", async () => {
    render(<App initialRoute="rules" />);
    await screen.findByText("Deterministic Rule Builder");

    // Merchant input starts empty (no hardcoded DoorDash 0-match default)
    const merchantInput = screen.getByLabelText("If Merchant Contains") as HTMLInputElement;
    expect(merchantInput.value).toBe("");

    // Clicking a quick-example chip populates builder & live dry-run matches
    const exampleChips = await screen.findAllByRole("button", {
      name: /Trader Joe|Whole Foods|Acme Systems|Rocket Mortgage/i,
    });
    expect(exampleChips.length).toBeGreaterThan(0);
    fireEvent.click(exampleChips[0]);
    expect(merchantInput.value).not.toBe("");

    // Reorder first rule down
    const moveDownBtns = screen.getAllByRole("button", { name: /Move .* down/i });
    expect(moveDownBtns.length).toBeGreaterThan(0);
    fireEvent.click(moveDownBtns[0]);
    await screen.findByText(/Updated rule priority/);

    // Apply Rules Retroactively button
    fireEvent.click(screen.getByRole("button", { name: /Apply Rules Retroactively/i }));
    await screen.findByText(/Applied rules|already match active rules/i);
  });

  it("supports Recurring Re-detect and Reports Income vs Expense chart + Saved Report delete", async () => {
    const { unmount } = render(<App initialRoute="recurring" />);
    await screen.findByText(/Upcoming Bills Calendar/i);
    fireEvent.click(screen.getByRole("button", { name: /Re-detect Recurring Bills/i }));
    await screen.findByText(/Detected \d+ recurring/);
    unmount();

    render(<App initialRoute="reports" />);
    // Cash Flow tab opens first with the range Sankey (12M default)
    await screen.findByTestId("sankey-chart");
    expect(screen.getByRole("button", { name: "12M" })).toHaveAttribute("aria-pressed", "true");

    // Switch to Custom range and verify month inputs appear
    fireEvent.click(screen.getByRole("button", { name: "Custom" }));
    expect(screen.getByLabelText("Start month")).toBeInTheDocument();
    expect(screen.getByLabelText("End month")).toBeInTheDocument();

    // Switch back to 1M and drill into a breakdown group if present
    fireEvent.click(screen.getByRole("button", { name: "1M" }));
    expect(screen.getByLabelText("Previous report month")).toBeInTheDocument();
    const breakdownRows = document.querySelectorAll(".reports-table tbody tr");
    if (breakdownRows.length > 0) {
      fireEvent.click(breakdownRows[0]);
      await screen.findByRole("button", { name: "All Cash Flow" });
      fireEvent.click(screen.getByRole("button", { name: "All Cash Flow" }));
    }

    // Switch to Trends & Net Worth tabs
    fireEvent.click(screen.getByRole("tab", { name: "Trends" }));
    await screen.findByTestId("income-expense-chart");
    fireEvent.click(screen.getByRole("tab", { name: "Net Worth" }));
    await screen.findByTestId("reports-networth-chart");

    // Save a custom report and delete it
    fireEvent.change(screen.getByPlaceholderText("New report name..."), {
      target: { value: "Q4 Cash Flow Check" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save View" }));
    await screen.findByText("Q4 Cash Flow Check");

    fireEvent.click(screen.getByRole("button", { name: "Delete saved report Q4 Cash Flow Check" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete saved report Q4 Cash Flow Check" }));
    await waitFor(() => {
      expect(screen.queryByText("Q4 Cash Flow Check")).not.toBeInTheDocument();
    });
  });

  it("renders Import drag-and-drop dropzone and Settings Local-Only pill switch, 3rd policy card, and Sandbox card", async () => {
    const { unmount } = render(<App initialRoute="import" />);
    const dropzone = await screen.findByTestId("import-dropzone");
    fireEvent.dragOver(dropzone);
    expect(dropzone).toHaveClass("drag-active");
    fireEvent.dragLeave(dropzone);
    expect(dropzone).not.toHaveClass("drag-active");
    unmount();

    // Non-demo admin Settings renders Local-Only pill switch, balanced 3rd cloud policy card, and Sample Data card
    setDemoAdapterMode(false);
    const adminUser: User = {
      id: "user-admin-1",
      email: "admin@hearth.local",
      display_name: "Jordan Admin",
      role: "admin",
      created_at: "2026-12-17T00:00:00Z",
      updated_at: "2026-12-17T00:00:00Z",
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/api/v1/auth/status") {
          return jsonResponse({
            setup_required: false,
            vault_locked: false,
            demo_mode: false,
            current_user: adminUser,
          });
        }
        if (path === "/api/v1/household/users") return jsonResponse([adminUser]);
        if (path === "/api/v1/transactions") return jsonResponse([]);
        if (path === "/api/v1/privacy/network-log") return jsonResponse([]);
        if (path === "/api/v1/sandbox/status") {
          return jsonResponse({
            has_sample_data: true,
            sample_accounts: 7,
            sample_transactions: 600,
            sample_connections: 3,
          });
        }
        if (path === "/api/v1/ai/status") {
          return jsonResponse({
            local_only_mode: true,
            decision_profile: {
              id: "off",
              role: "decision",
              name: "Disabled",
              kind: "off",
              endpoint: "",
              host: "127.0.0.1",
              model: "",
              privacy_scope: "on_this_host",
              enabled: false,
            },
            insights_profile: {
              id: "mock-insights",
              role: "insights",
              name: "Local Grounded Insights",
              kind: "local_grounded",
              endpoint: "http://127.0.0.1:11434/v1",
              host: "127.0.0.1",
              model: "qwen2.5:7b-instruct",
              privacy_scope: "on_this_host",
              enabled: true,
            },
            shadow_profile: null,
          });
        }
        return jsonResponse({}, 200);
      }),
    );

    render(<App initialRoute="settings" />);
    // Default AI & Automation tab renders balanced 3rd cloud policy card
    expect(await screen.findByTestId("external-cloud-policy-card")).toBeInTheDocument();

    // Privacy & Audit tab renders Local-Only pill switch
    fireEvent.click(screen.getByRole("tab", { name: /Privacy & Audit/i }));
    const toggle = await screen.findByRole("switch", { name: "Toggle Local-Only Mode" });
    await waitFor(() => {
      expect(toggle).toHaveAttribute("aria-checked", "true");
    });

    // Data & Export tab renders Sample / Sandbox card
    fireEvent.click(screen.getByRole("tab", { name: /Data & Export/i }));
    const sandboxCard = await screen.findByTestId("sandbox-settings-card");
    await waitFor(() => {
      expect(sandboxCard).toHaveTextContent("7 sample accounts");
      expect(sandboxCard).toHaveTextContent("600 sample transactions");
    });
  });

  it("updates AI privacy badges from live draft, requires Jev endpoint, and tests draft connectivity without saving", async () => {
    setDemoAdapterMode(false);
    const checkCalls: Array<Record<string, unknown>> = [];
    const adminUser: User = {
      id: "u1",
      email: "admin@hearth.local",
      display_name: "Admin",
      role: "admin",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/api/v1/auth/status") {
          return jsonResponse({
            edition: "saas",
            auth_mode: "google_oauth",
            setup_required: false,
            vault_locked: false,
            demo_mode: false,
            current_user: adminUser,
            household: null,
            entitlement: null,
          });
        }
        if (path === "/api/v1/ai/status") {
          return jsonResponse({
            local_only_mode: false,
            decision_profile: {
              id: "off",
              role: "decision",
              name: "Disabled",
              kind: "off",
              endpoint: "",
              host: "127.0.0.1",
              model: "",
              privacy_scope: "on_this_host",
              enabled: false,
              auto_apply_threshold: 0.85,
            },
            insights_profile: {
              id: "mock-insights",
              role: "insights",
              name: "Local Grounded Insights",
              kind: "local_grounded",
              endpoint: "http://127.0.0.1:11434/v1",
              host: "127.0.0.1",
              model: "",
              privacy_scope: "on_this_host",
              enabled: true,
            },
            shadow_profile: null,
          });
        }
        if (path === "/api/v1/household/users") return jsonResponse([adminUser]);
        if (path === "/api/v1/transactions" || path === "/api/v1/privacy/network-log") {
          return jsonResponse([]);
        }
        if (path === "/api/v1/sandbox/status") {
          return jsonResponse({ has_sample_data: false, sample_accounts: 0, sample_transactions: 0, sample_connections: 0 });
        }
        if (path === "/api/v1/ai/check" && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          checkCalls.push(body);
          return jsonResponse({
            ok: true,
            host: "generativelanguage.googleapis.com",
            privacy_scope: "external_host",
            endpoint: body.endpoint,
            models_url: "https://generativelanguage.googleapis.com/v1beta/models",
            http_status: 200,
            latency_ms: 42,
            models: ["gemini-decision-2", "gemini-2.5-flash"],
            models_error: null,
            decision:
              body.role === "decision"
                ? { label: "Coffee & Cafes", confidence: 0.94, latency_ms: 88, provider_id: "gemini-decision", privacy_scope: "external_host", scores: {} }
                : null,
            error: null,
          });
        }
        return jsonResponse({}, 200);
      }),
    );

    render(<App initialRoute="settings" />);
    await screen.findByTestId("external-cloud-policy-card");
    // Wait for initial /api/v1/ai/status load to hydrate the form before interacting
    // so an async initial response cannot overwrite the user's preset click.
    await waitFor(() => {
      expect(screen.getByDisplayValue("http://127.0.0.1:11434/v1")).toBeInTheDocument();
    });

    // Picking Jev prefills the official TypeSafe System One endpoint and updates live privacy scope
    fireEvent.click(screen.getByRole("button", { name: "Jev" }));
    expect(
      screen.getAllByText(/Sends externally/i).length,
    ).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByTitle(/api\.typesafe\.ai/i).length).toBeGreaterThanOrEqual(1);
    const epInput = screen.getByDisplayValue("https://api.typesafe.ai/v1/systemone");
    expect(epInput).toBeInTheDocument();

    // Clearing the endpoint auto-flags it as required
    fireEvent.change(epInput, { target: { value: "" } });
    expect(screen.getByText("Endpoint required")).toBeInTheDocument();
    expect(screen.getByText("Endpoint URL required")).toBeInTheDocument();

    // Picking Gemini Decision 2 updates live privacy scope and SaaS vault trust copy
    fireEvent.click(screen.getByRole("button", { name: "Gemini Decision 2" }));
    expect(
      screen.getAllByText(/Sends externally/i).length,
    ).toBeGreaterThanOrEqual(1);
    expect(
      screen.getAllByTitle(/generativelanguage\.googleapis\.com/i).length,
    ).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Keys stay in Privacy Vault/i)).toBeInTheDocument();

    // Clicking Test Decision Provider tests the live draft without saving first
    fireEvent.click(screen.getByRole("button", { name: /Test Decision Provider/i }));
    await waitFor(() => {
      expect(checkCalls).toHaveLength(1);
    });
    expect(checkCalls[0].mode).toBe("gemini");
    expect(checkCalls[0].run_decision).toBe(true);
    const checkBox = await screen.findByTestId("ai-connectivity-result");
    expect(checkBox).toHaveTextContent(/Coffee & Cafes/);
    expect(checkBox).toHaveTextContent(/HTTP 200/);
  });
});
