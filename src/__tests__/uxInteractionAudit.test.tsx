import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

describe("Issue #117 UX Interaction Gaps Audit Regressions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setDemoAdapterMode(true);
    window.history.replaceState({}, "", "/");
  });

  it("blocks background shortcuts behind open modals and closes only topmost modal on Escape", async () => {
    render(<App initialRoute="transactions" />);

    const row0 = await screen.findByTestId("tx-row-0");
    expect(row0).toHaveTextContent("Blue Bottle Coffee");

    // Multi-select row 0
    fireEvent.keyDown(window, { key: "x" });
    const checkbox0 = screen.getByLabelText("Select Blue Bottle Coffee") as HTMLInputElement;
    expect(checkbox0.checked).toBe(true);

    // Open New Transaction modal via N
    fireEvent.keyDown(window, { key: "n" });
    const dialog = await screen.findByRole("dialog", { name: "New Transaction" });
    const merchantInput = within(dialog).getByLabelText("Merchant") as HTMLInputElement;
    fireEvent.change(merchantInput, { target: { value: "Unsaved Draft Cafe" } });

    // Background P shortcut must NOT toggle Privacy Blur while modal is open
    fireEvent.keyDown(window, { key: "p" });
    expect(screen.getAllByTestId("money-cell")[0]).not.toHaveClass("privacy-blur");

    // Pressing Escape closes the modal WITHOUT clearing the underlying row selection
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "New Transaction" })).not.toBeInTheDocument();
    });
    expect(checkbox0.checked).toBe(true);

    // Re-opening New Transaction modal has a clean reset form
    fireEvent.keyDown(window, { key: "n" });
    const reopened = await screen.findByRole("dialog", { name: "New Transaction" });
    expect((within(reopened).getByLabelText("Merchant") as HTMLInputElement).value).toBe("");
  });

  it("cancels inline merchant edit on Escape without saving, opens Tag Picker on first T press, and validates Split modal", async () => {
    render(<App initialRoute="transactions" />);

    const row0 = await screen.findByTestId("tx-row-0");
    expect(row0).toHaveTextContent("Blue Bottle Coffee");

    // First-press T on a collapsed row opens the drawer AND the Tag Picker immediately
    fireEvent.keyDown(window, { key: "t" });
    const newTagInput = await screen.findByLabelText("Create new tag");
    fireEvent.change(newTagInput, { target: { value: "CoffeeRun" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await screen.findByRole("button", { name: "CoffeeRun ×" });

    // Inline merchant edit + Escape reverts cleanly without saving
    const merchantInput = screen.getByLabelText("Edit merchant name") as HTMLInputElement;
    fireEvent.change(merchantInput, { target: { value: "Accidental Typo" } });
    fireEvent.keyDown(merchantInput, { key: "Escape" });
    fireEvent.blur(merchantInput);
    expect(merchantInput.value).toBe("Blue Bottle Coffee");
    expect(screen.queryByText(/Renamed merchant to "Accidental Typo"/)).not.toBeInTheDocument();

    // Open Split modal via S and verify balance enforcement
    fireEvent.keyDown(window, { key: "s" });
    const splitDialog = await screen.findByRole("dialog", { name: "Split Transaction" });
    const applyBtn = within(splitDialog).getByRole("button", { name: "Apply Split" });
    expect(applyBtn).not.toBeDisabled();

    // Break balance by editing first split amount
    const amtInputs = within(splitDialog).getAllByLabelText(/Split \d+ amount/i);
    fireEvent.change(amtInputs[0], { target: { value: "1.00" } });
    expect(applyBtn).toBeDisabled();
    expect(within(splitDialog).getByText(/Remaining:/i)).toBeInTheDocument();
  });

  it("supports editing existing rules, validates amount ranges, and requires 2-step delete confirmation", async () => {
    render(<App initialRoute="rules" />);
    await screen.findByText("Deterministic Rule Builder");

    // Edit the first existing rule
    const editButtons = await screen.findAllByRole("button", { name: "Edit" });
    fireEvent.click(editButtons[0]);
    expect(screen.getByText("Edit Deterministic Rule")).toBeInTheDocument();

    // Min > Max shows validation alert and disables Update Rule
    const minInput = screen.getByLabelText("Min Amount ($)");
    const maxInput = screen.getByLabelText("Max Amount ($)");
    fireEvent.change(minInput, { target: { value: "100" } });
    fireEvent.change(maxInput, { target: { value: "20" } });
    expect(screen.getByText(/Min amount cannot be greater than max amount/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Update Rule" })).toBeDisabled();

    // Cancel edit resets builder
    fireEvent.click(screen.getByRole("button", { name: "Cancel Edit" }));
    expect(screen.getByText("Deterministic Rule Builder")).toBeInTheDocument();

    // 2-step delete confirmation
    const initialDeleteButtons = screen.getAllByRole("button", { name: "Delete" });
    const initialCount = initialDeleteButtons.length;
    fireEvent.click(initialDeleteButtons[0]);
    expect(screen.getByRole("button", { name: "Confirm Delete" })).toBeInTheDocument();
    // Canceling leaves rule count untouched
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getAllByRole("button", { name: "Delete" })).toHaveLength(initialCount);
  });

  it("clears Import preview on commit to prevent duplicate re-commit and shows next-step CTAs", async () => {
    render(<App initialRoute="import" />);

    fireEvent.click(await screen.findByRole("button", { name: /Load Sample Monarch Export/i }));
    await screen.findByText("Import Preview");

    // Switching format invalidates stale preview
    fireEvent.click(screen.getByRole("tab", { name: "QIF" }));
    expect(screen.queryByText("Import Preview")).not.toBeInTheDocument();

    // Reload sample and commit
    fireEvent.click(screen.getByRole("button", { name: /Load Sample Monarch Export/i }));
    await screen.findByText("Import Preview");
    fireEvent.click(screen.getByRole("button", { name: /Commit \d+ New Rows/i }));

    await screen.findByText("Import Committed");
    expect(screen.queryByText("Import Preview")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /View Transactions/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Import Another File/i })).toBeInTheDocument();
  });

  it("requires 2-step confirmation before revoking a paired Privacy Vault", async () => {
    setDemoAdapterMode(false);
    const adminUser: User = {
      id: "u-admin",
      email: "admin@hearthmoney.app",
      display_name: "Alex Admin",
      role: "admin",
      created_at: "2026-12-17T00:00:00Z",
      updated_at: "2026-12-17T00:00:00Z",
    };

    const revokedIds: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const path = new URL(url, "http://localhost").pathname;
        const method = (init?.method ?? "GET").toUpperCase();
        if (path === "/api/v1/auth/status") {
          return jsonResponse({
            edition: "saas",
            auth_mode: "google_oauth",
            setup_required: false,
            vault_locked: false,
            demo_mode: false,
            current_user: adminUser,
            household: {
              id: "hh-1",
              name: "Alex Household",
              storage_mode: "privacy_vault",
              plan_code: "trial",
              subscription_status: "trialing",
              trial_ends_at: null,
              max_members: 4,
            },
            entitlement: {
              status: "trialing",
              plan_code: "trial",
              is_writable: true,
              is_trial_expired: false,
              trial_ends_at: null,
              days_remaining: 14,
              read_only_reason: null,
            },
          });
        }
        if (path === "/api/v1/vaults") {
          return jsonResponse({
            connected: revokedIds.length === 0,
            vaults:
              revokedIds.length === 0
                ? [
                    {
                      id: "vault-1",
                      device_name: "Home Mac Mini",
                      os: "macos",
                      is_primary: true,
                      revoked_at: null,
                      app_version: "0.10.0",
                      supports_remote_update: true,
                      update_status: "up_to_date",
                      is_outdated: false,
                    },
                  ]
                : [],
          });
        }
        if (path === "/api/v1/vaults/vault-1" && method === "DELETE") {
          revokedIds.push("vault-1");
          return jsonResponse({ ok: true });
        }
        if (path === "/api/v1/household/users") return jsonResponse([adminUser]);
        if (path === "/api/v1/transactions") return jsonResponse([]);
        return jsonResponse({});
      }),
    );

    render(<App initialRoute="vault" />);
    const revokeBtn = await screen.findByRole("button", { name: "Revoke Vault" });
    fireEvent.click(revokeBtn);
    expect(revokedIds).toEqual([]);

    const confirmBtn = screen.getByRole("button", { name: "Confirm Revoke" });
    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(revokedIds).toEqual(["vault-1"]);
    });
  });

  it("resets pathname when leaving /privacy via Back to Home", async () => {
    window.history.pushState({}, "", "/privacy");
    render(<App />);
    await screen.findByRole("heading", { name: "Privacy Policy" });
    fireEvent.click(screen.getByRole("button", { name: "Back to Home" }));
    expect(window.location.pathname).toBe("/");
    await screen.findByText("Financial overview");
  });
});
