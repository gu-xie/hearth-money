import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { api, setDemoAdapterMode } from "../contracts/api";
import type {
  MonarchAccount,
  MonarchInput,
  MonarchOptions,
  MonarchPreview,
  MonarchRow,
  ReviewQuestion,
} from "../contracts/monarch";
import type { AiStatus, User } from "../contracts/types";
import { AppProvider } from "../state/AppContext";
import { clearDataCache } from "../state/dataCache";
import { AccountStep } from "../ui/import/AccountStep";
import { accountQuestions } from "../ui/import/DecisionAssist";
import { TransactionStep } from "../ui/import/TransactionStep";
import type { Wizard } from "../ui/import/useMonarch";
import { VaultPage } from "../ui/vault/VaultPairPage";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const ADMIN_USER: User = {
  id: "u-admin",
  email: "admin@hearthmoney.app",
  display_name: "Admin",
  role: "admin",
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
};

const UNCONFIGURED_AI_STATUS: AiStatus = {
  local_only_mode: false,
  decision_profile: {
    id: "off",
    name: "Off",
    role: "decision",
    kind: "off",
    endpoint: "",
    host: "",
    model: "",
    enabled: false,
    privacy_scope: "on_this_host",
    auto_apply_threshold: 0.9,
  },
  insights_profile: {
    id: "mock-insights",
    name: "Built-in Local Grounded Q&A",
    role: "insights",
    kind: "local_grounded",
    endpoint: "local://grounded",
    host: "localhost",
    model: "local-grounded",
    enabled: true,
    privacy_scope: "on_this_host",
  },
};

const CONFIGURED_AI_STATUS: AiStatus = {
  ...UNCONFIGURED_AI_STATUS,
  decision_profile: {
    id: "ollama-local",
    name: "Ollama Local",
    role: "decision",
    kind: "openai_compatible",
    endpoint: "http://127.0.0.1:11434/v1/chat/completions",
    host: "127.0.0.1",
    model: "qwen2.5:7b",
    enabled: true,
    privacy_scope: "on_this_host",
    auto_apply_threshold: 0.9,
  },
};

function makeMonarchAccount(overrides: Partial<MonarchAccount> & { name: string }): MonarchAccount {
  return {
    target: "new",
    reason: "new",
    suggested_id: null,
    candidates: [],
    bulk_ready: true,
    source_mask: null,
    metadata: {
      institution: null,
      kind: null,
      subtype: null,
      status: "unknown",
      closed_on: null,
      suggested_closed_on: null,
      closed_label: false,
      ended_early: false,
      has_positive_balance: false,
      has_negative_balance: false,
    },
    same_source_as: null,
    issues: [],
    asset_kind: null,
    remembered_id: null,
    account_type: "other",
    visibility: "shared",
    before: null,
    closed_on: null,
    invert_balances: false,
    skip_balances: false,
    transactions: 0,
    balances: 1,
    from: "2022-04-09",
    to: "2024-06-28",
    bank_from: null,
    new_rows: 0,
    matched_rows: 0,
    excluded_rows: 0,
    balance_new: 1,
    balance_kept: 0,
    latest_balance: -330,
    current_after: -330,
    ...overrides,
  };
}

function makeBaseInput(): MonarchInput {
  return {
    files: [{ name: "export.csv", content: "Date,Account,Balance\n2024-06-28,Citi Double Cash Card,-3.30" }],
    mappings: {},
    category_mode: "hearth",
    category_mappings: {},
    recategorize_matches: false,
    mark_categorized_reviewed: false,
    skip_tags: false,
    session_tag: null,
    resolutions: {},
    omitted_rows: [],
  };
}

describe("Onboarding AI setup, triage multi-select shortcuts, and seamless Monarch Decision API", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    clearDataCache();
    window.sessionStorage.clear();
    setDemoAdapterMode(true);
  });

  it("guides users to set up AI inference on an empty paired vault before adding accounts", async () => {
    setDemoAdapterMode(false);
    let currentAiStatus: AiStatus = UNCONFIGURED_AI_STATUS;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(typeof input === "string" ? input : input.toString(), "http://localhost").pathname;
        const method = (init?.method ?? "GET").toUpperCase();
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
              name: "Household",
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
        if (path === "/api/v1/vaults") {
          return jsonResponse({
            connected: true,
            vaults: [
              {
                id: "v-1",
                household_id: "hh-1",
                device_name: "Home Mac",
                os: "macos",
                app_version: "0.15.0",
                is_primary: true,
                last_seen_at: "2026-12-20T00:00:00Z",
                revoked_at: null,
                created_at: "2026-12-01T00:00:00Z",
                connected: true,
              },
            ],
          });
        }
        if (path === "/api/v1/household/users") return jsonResponse([ADMIN_USER]);
        if (path === "/api/v1/sandbox/status") {
          return jsonResponse({ has_sample_data: false, sample_accounts: 0, sample_transactions: 0, sample_connections: 0 });
        }
        if (path === "/api/v1/accounts") return jsonResponse([]);
        if (path === "/api/v1/accounts/net-worth") return jsonResponse([]);
        if (path === "/api/v1/connections") return jsonResponse([]);
        if (path === "/api/v1/transactions") return jsonResponse([]);
        if (path === "/api/v1/recurring") return jsonResponse([]);
        if (path === "/api/v1/analytics/cash-flow") {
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
        if (path === "/api/v1/ai/status") return jsonResponse(currentAiStatus);
        if (path === "/api/v1/ai/config" && method === "PATCH") {
          currentAiStatus = CONFIGURED_AI_STATUS;
          return jsonResponse(currentAiStatus);
        }
        return jsonResponse({});
      }),
    );

    render(<App initialRoute="dashboard" />);

    expect(await screen.findByText("Welcome to Hearth Money — Get Started")).toBeInTheDocument();
    expect(await screen.findByTestId("onboarding-ai-step")).toBeInTheDocument();
    expect(screen.getByText(/Step 2 of 3 · Set up AI inference/i)).toBeInTheDocument();

    // Skipping hides the inline AI form and surfaces the compact summary bar.
    fireEvent.click(screen.getByRole("button", { name: /Skip for now/i }));
    await waitFor(() => expect(screen.queryByTestId("onboarding-ai-step")).not.toBeInTheDocument());
    expect(await screen.findByTestId("onboarding-ai-summary")).toBeInTheDocument();

    // Re-opening AI setup from summary and saving transitions to configured summary.
    fireEvent.click(screen.getByRole("button", { name: /Set up AI Inference/i }));
    expect(await screen.findByTestId("onboarding-ai-step")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Save AI & Continue/i }));
    await waitFor(() => expect(screen.queryByTestId("onboarding-ai-step")).not.toBeInTheDocument());
    expect(await screen.findByText(/AI inference ready:/i)).toBeInTheDocument();
  });

  it("shows Next: Set up AI Inference CTA on connected VaultPage when AI is unconfigured", async () => {
    setDemoAdapterMode(false);
    const onOpenAiTab = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const path = new URL(typeof input === "string" ? input : input.toString(), "http://localhost").pathname;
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
              name: "Household",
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
        if (path === "/api/v1/vaults") {
          return jsonResponse({
            connected: true,
            vaults: [
              {
                id: "v-1",
                household_id: "hh-1",
                device_name: "Home Mac",
                os: "macos",
                app_version: "0.15.0",
                is_primary: true,
                last_seen_at: "2026-12-20T00:00:00Z",
                revoked_at: null,
                created_at: "2026-12-01T00:00:00Z",
                connected: true,
              },
            ],
          });
        }
        if (path === "/api/v1/ai/status") return jsonResponse(UNCONFIGURED_AI_STATUS);
        if (path === "/api/v1/household/users") return jsonResponse([ADMIN_USER]);
        if (path === "/api/v1/sandbox/status") {
          return jsonResponse({ has_sample_data: false, sample_accounts: 0, sample_transactions: 0, sample_connections: 0 });
        }
        return jsonResponse({});
      }),
    );

    render(
      <AppProvider initialRoute="vault">
        <VaultPage onOpenAiTab={onOpenAiTab} />
      </AppProvider>,
    );

    const nextAiBtn = await screen.findByTestId("vault-next-ai-btn");
    fireEvent.click(nextAiBtn);
    expect(onOpenAiTab).toHaveBeenCalledTimes(1);
  });

  it("supports Ctrl/Cmd+A select-all, Shift+Click range select, Shift+Arrow/J/K extend, and tri-state Select All in Triage", async () => {
    setDemoAdapterMode(true);
    render(<App initialRoute="transactions" />);

    const row0 = await screen.findByTestId("tx-row-0");
    const row2 = screen.getByTestId("tx-row-2");
    const selectAllCheckbox = screen.getByTestId("select-all-tx-checkbox") as HTMLInputElement;
    const allRows = screen.getAllByTestId(/^tx-row-\d+$/);
    expect(allRows.length).toBeGreaterThanOrEqual(4);

    // 1. Ctrl+A selects all visible transactions
    fireEvent.keyDown(window, { key: "a", ctrlKey: true });
    await waitFor(() => expect(selectAllCheckbox.checked).toBe(true));
    expect(screen.getByRole("button", { name: new RegExp(`Review ${allRows.length} selected`) })).toBeInTheDocument();

    // 2. Cmd+A when all are selected toggles selection off
    fireEvent.keyDown(window, { key: "a", metaKey: true });
    await waitFor(() => expect(selectAllCheckbox.checked).toBe(false));

    // 3. Ctrl+A inside search input is ignored (native text selection preserved)
    const searchInput = screen.getByPlaceholderText(/Search or filter/i);
    fireEvent.keyDown(searchInput, { key: "a", ctrlKey: true });
    expect(selectAllCheckbox.checked).toBe(false);

    // 4. Shift+Click range select from row 0 to row 2 selects rows 0, 1, 2 (3 rows)
    const checkbox0 = row0.querySelector('input[type="checkbox"]') as HTMLInputElement;
    const checkbox2 = row2.querySelector('input[type="checkbox"]') as HTMLInputElement;
    fireEvent.click(checkbox0);
    await waitFor(() => expect(checkbox0.checked).toBe(true));
    fireEvent.click(checkbox2, { shiftKey: true });
    await waitFor(() => expect(screen.getByRole("button", { name: /Review 3 selected/ })).toBeInTheDocument());
    expect(selectAllCheckbox.indeterminate).toBe(true);

    // 5. Shift+ArrowDown extends selection to row 3 (4 rows selected)
    fireEvent.keyDown(window, { key: "ArrowDown", shiftKey: true });
    await waitFor(() => expect(screen.getByRole("button", { name: /Review 4 selected/ })).toBeInTheDocument());

    // 6. Escape clears selection
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("button", { name: /Review \d+ selected/ })).not.toBeInTheDocument());
    expect(selectAllCheckbox.checked).toBe(false);
    expect(selectAllCheckbox.indeterminate).toBe(false);

    // 7. Focusing a checkbox still allows Ctrl+A and Shift+ArrowDown shortcuts (Neon R1 #6)
    checkbox0.focus();
    fireEvent.click(checkbox0);
    await waitFor(() => expect(checkbox0.checked).toBe(true));
    fireEvent.keyDown(checkbox0, { key: "ArrowDown", shiftKey: true });
    await waitFor(() => expect(screen.getByRole("button", { name: /Review 2 selected/ })).toBeInTheDocument());
    fireEvent.keyDown(checkbox0, { key: "a", ctrlKey: true });
    await waitFor(() => expect(selectAllCheckbox.checked).toBe(true));
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(selectAllCheckbox.checked).toBe(false));

    // 8. Shift+Click directly on rows selects range without toggling expand
    fireEvent.click(row0);
    fireEvent.click(row2, { shiftKey: true });
    await waitFor(() => expect(screen.getByRole("button", { name: /Review 3 selected/ })).toBeInTheDocument());
  });

  it("automatically runs Monarch Decision API without manual prompts and closes stale residual-balance accounts", async () => {
    const citi = makeMonarchAccount({
      name: "Citi Double Cash Card",
      account_type: "other",
      transactions: 69,
      balances: 634,
      from: "2022-04-09",
      to: "2024-06-28",
      latest_balance: -330,
      current_after: -330,
      metadata: {
        institution: null,
        kind: null,
        subtype: null,
        status: "unknown",
        closed_on: null,
        suggested_closed_on: "2024-06-29",
        closed_label: false,
        ended_early: true,
        transactions_ended_early: true,
        inactivity_window: "over_year",
        last_transaction_date: "2024-06-28",
        has_positive_balance: false,
        has_negative_balance: true,
      },
    });

    const qs = accountQuestions(citi, true, true);
    const closureQ = qs.find((q) => q.kind === "closure");
    expect(closureQ).toEqual({
      kind: "closure",
      name: "Citi Double Cash Card",
      closed_label: false,
      ended_early: true,
      zero: false,
      account_type: "other",
      transactions_ended_early: true,
      inactivity_window: "over_year",
      balance: "negative",
      balance_magnitude: "nominal",
      has_transactions: true,
      has_balances: true,
    });

    const plan: MonarchPreview = {
      revision: "rev-citi-auto",
      created_tags: [],
      created_categories: [],
      files: [{ name: "export.csv", kind: "balances", count: 634, needs_account: false }],
      accounts: [citi],
      categories: {},
      rows: [],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: {
        new_rows: 69, matched_rows: 0, repeated_rows: 0, pending_rows: 0, excluded_rows: 0, needs_review: 0,
        updated_rows: 0, linked_rows: 0, balance_new: 634, balance_duplicates: 0, balance_conflicts: 0,
        balance_replaced: 0, balance_excluded: 0, recategorized: 0, marked_reviewed: 0, uncategorized: 0,
        tags_added: 0, notes_added: 0, transfer_pairs: 0, accounts_created: 1, account_links_changed: 0,
        connected_accounts: 0, manual_accounts: 1, invalid_rows: 0,
      },
    };

    const appliedPatches: Partial<MonarchInput>[] = [];
    let currentInput = makeBaseInput();
    let autoFilled: Wizard["autoFilled"] = {};
    const options: MonarchOptions = {
      accounts: [],
      categories: [],
      manual_ids: [],
      decision_review: {
        revision: "dr-auto-citi",
        providers: ["Local Ollama"],
        mode: "single",
        minimum: 0.9,
        demo: false,
        structural_clues: true,
        closure_signals: true,
      },
    };

    const seenQuestions: ReviewQuestion[] = [];
    vi.spyOn(api, "reviewMonarch").mockImplementation(async (_rev, batch) => {
      seenQuestions.push(...batch);
      return batch.map((q) => {
        if (q.kind === "account") return { label: "credit", confidence: 0.98 };
        if (q.kind === "closure") return { label: "closed", confidence: 0.95 };
        return { label: "unsure", confidence: 0.5 };
      });
    });

    const wizard: Wizard = {
      step: "accounts",
      setStep: vi.fn(),
      input: currentInput,
      preview: plan,
      options,
      optionsError: "",
      refreshOptions: vi.fn(async () => {}),
      checking: false,
      stale: false,
      saving: false,
      example: false,
      previewOnly: false,
      isWritable: true,
      autosaveActive: false,
      currentAccount: citi.name,
      setCurrentAccount: vi.fn(),
      queue: null,
      setQueue: vi.fn(),
      autoFilled,
      setAutoFilled: (next: Wizard["autoFilled"]) => { autoFilled = next; },
      clearedFields: {},
      setClearedFields: vi.fn(),
      isReviewed: () => false,
      confirmAccount: vi.fn(),
      confirmAccounts: vi.fn(),
      attach: vi.fn(),
      resumeFiles: vi.fn(),
      editRows: vi.fn(),
      getLatestState: () => ({
        input: currentInput,
        preview: plan,
        reviewed: new Map(),
        autoFilled,
        clearedFields: {},
      }),
      edit: (patchOrFn: Parameters<Wizard["edit"]>[0]) => {
        const patch = typeof patchOrFn === "function"
          ? patchOrFn(currentInput, { input: currentInput, preview: plan, reviewed: new Map(), autoFilled, clearedFields: {} })
          : patchOrFn;
        if (!patch) return;
        currentInput = { ...currentInput, ...patch };
        appliedPatches.push(patch);
      },
    } as unknown as Wizard;

    render(
      <AppProvider>
        <AccountStep w={wizard} plan={plan} connect={vi.fn()} />
      </AppProvider>,
    );

    // Zero manual clicks: Decision API auto-runs and fills BOTH credit card type AND closing date!
    await waitFor(() => expect(appliedPatches.length).toBeGreaterThanOrEqual(1));
    expect(seenQuestions.some((q) => q.kind === "closure")).toBe(true);
    expect(currentInput.mappings["Citi Double Cash Card"]).toMatchObject({
      target: "new",
      account_type: "credit",
      closed_on: "2024-06-29",
    });
  });

  it("automatically runs Monarch Decision API in TransactionStep for eligible duplicate pairs without manual clicks", async () => {
    const row: MonarchRow = {
      row_index: 0,
      posted_date: "2026-06-10",
      merchant_name: "Blue Bottle",
      account_name: "Checking",
      amount_cents: -675,
      source_category: "Coffee",
      category_name: "Coffee & Cafes",
      category_reason: "hearth",
      status: "review",
      reason: "possible",
      bulk_eligible: true,
      matched: {
        id: "tx-bank-1",
        date: "2026-06-12",
        merchant: "BLUE BOTTLE COFFEE",
        amount_cents: -675,
        category: "Coffee & Cafes",
      },
    };
    const row2: MonarchRow = {
      row_index: 1,
      posted_date: "2026-06-12",
      merchant_name: "Cinemark",
      account_name: "Checking",
      amount_cents: -1190,
      source_category: "Entertainment",
      category_name: "Entertainment",
      category_reason: "protected",
      status: "review",
      reason: "possible",
      bulk_eligible: false,
      decision_eligible: true,
      matched: {
        id: "tx-bank-reviewed",
        date: "2026-06-14",
        merchant: "Cinemark",
        amount_cents: -1190,
        category: "Entertainment",
      },
    };
    const plan: MonarchPreview = {
      revision: "rev-tx-auto",
      created_tags: [],
      created_categories: [],
      files: [],
      accounts: [makeMonarchAccount({ name: "Checking", target: "acct-1" })],
      categories: {},
      rows: [row, row2],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: {
        new_rows: 0, matched_rows: 0, repeated_rows: 0, pending_rows: 0, excluded_rows: 0, needs_review: 2,
        updated_rows: 0, linked_rows: 0, balance_new: 0, balance_duplicates: 0, balance_conflicts: 0,
        balance_replaced: 0, balance_excluded: 0, recategorized: 0, marked_reviewed: 0, uncategorized: 0,
        tags_added: 0, notes_added: 0, transfer_pairs: 0, accounts_created: 0, account_links_changed: 0,
        connected_accounts: 1, manual_accounts: 0, invalid_rows: 0,
      },
    };
    const reviewSpy = vi.spyOn(api, "reviewMonarch").mockResolvedValueOnce([
      { label: "same", confidence: 0.96 },
      { label: "same", confidence: 0.98 },
    ]);
    const editRowsSpy = vi.fn();
    let clearedRows: number[] = [];
    const setClearedSpy = vi.fn((updater: number[] | ((prev: number[]) => number[])) => {
      clearedRows = typeof updater === "function" ? updater(clearedRows) : updater;
    });
    const wizard: Wizard = {
      step: "transactions",
      setStep: vi.fn(),
      input: makeBaseInput(),
      preview: plan,
      options: {
        accounts: [],
        categories: [],
        manual_ids: [],
        saved_imports: true,
        decision_review: {
          revision: "dr-tx-auto",
          providers: ["Local Ollama"],
          mode: "single",
          minimum: 0.9,
          demo: false,
          max_batch_size: 24,
        },
      },
      checking: false,
      stale: false,
      saving: false,
      example: false,
      isWritable: true,
      queue: { filter: "review", account: "", search: "", row: 0 },
      setQueue: vi.fn(),
      refreshOptions: vi.fn(async () => {}),
      editRows: editRowsSpy,
      resumeFiles: vi.fn(),
      clearedAutoTxRows: clearedRows,
      setClearedAutoTxRows: setClearedSpy,
    } as unknown as Wizard;

    render(
      <AppProvider>
        <TransactionStep w={wizard} plan={plan} />
      </AppProvider>,
    );

    await waitFor(() => expect(reviewSpy).toHaveBeenCalledTimes(1));
    // Both bulk_eligible and reviewed/locked decision_eligible pairs are sent & auto-applied!
    expect(reviewSpy.mock.calls[0][1]).toHaveLength(2);
    await waitFor(() =>
      expect(editRowsSpy).toHaveBeenCalledWith({
        resolutions: {
          0: { action: "match", match_id: "tx-bank-1", match_revision: undefined },
          1: { action: "match", match_id: "tx-bank-reviewed", match_revision: undefined },
        },
        omitted_rows: [],
      }),
    );
    const banner = await screen.findByTestId("tx-autofill-banner");
    expect(banner).toHaveTextContent(/Decision API auto-decided 2 matches/i);

    // Clicking Undo auto-decisions reverts editRows and records clearedAutoTxRows.
    fireEvent.click(screen.getByRole("button", { name: /Undo auto-decisions/i }));
    expect(editRowsSpy).toHaveBeenLastCalledWith({ resolutions: {}, omitted_rows: [] });
    expect(clearedRows).toEqual([0, 1]);
  });

  it("excludes statement-only decision_eligible rows, auto-applies separate decisions, and respects clearedAutoTxRows across remount/reset (Neon R1 H1/M3/L5)", async () => {
    const rows: MonarchRow[] = [
      {
        row_index: 0,
        account_name: "Amex Gold",
        posted_date: "2026-12-15",
        merchant_name: "Cinemark",
        merchant_from_statement: false,
        amount_cents: -1190,
        source_category: "Entertainment",
        category_name: "Entertainment",
        category_reason: "protected",
        status: "review",
        reason: "possible",
        bulk_eligible: false,
        decision_eligible: true,
        matched: {
          id: "tx-bank-same",
          date: "2026-12-17",
          merchant: "Cinemark",
          merchant_from_statement: false,
          amount_cents: -1190,
          category: "Entertainment",
        },
      },
      {
        row_index: 1,
        account_name: "Amex Gold",
        posted_date: "2026-12-15",
        merchant_name: "Corner Bakery",
        merchant_from_statement: false,
        amount_cents: -850,
        source_category: "Dining",
        category_name: "Dining",
        category_reason: "protected",
        status: "review",
        reason: "possible",
        bulk_eligible: false,
        decision_eligible: true,
        matched: {
          id: "tx-bank-sep",
          date: "2026-12-17",
          merchant: "City Parking",
          merchant_from_statement: false,
          amount_cents: -850,
          category: "Parking",
        },
      },
      {
        row_index: 2,
        account_name: "Amex Gold",
        posted_date: "2026-12-15",
        merchant_name: "RAW POS #8821",
        merchant_from_statement: true,
        amount_cents: -450,
        source_category: "Dining",
        category_name: "Dining",
        category_reason: "protected",
        status: "review",
        reason: "possible",
        bulk_eligible: false,
        decision_eligible: true,
        matched: {
          id: "tx-bank-stmt",
          date: "2026-12-17",
          merchant: "Coffee Bar",
          merchant_from_statement: false,
          amount_cents: -450,
          category: "Dining",
        },
      },
      {
        row_index: 3,
        account_name: "Amex Gold",
        posted_date: "2026-12-14",
        merchant_name: "Already Cleared",
        merchant_from_statement: false,
        amount_cents: -1200,
        source_category: "Shopping",
        category_name: "Shopping",
        category_reason: "hearth",
        status: "review",
        reason: "possible",
        bulk_eligible: false,
        decision_eligible: true,
        matched: {
          id: "tx-bank-cleared",
          date: "2026-12-16",
          merchant: "Already Cleared",
          merchant_from_statement: false,
          amount_cents: -1200,
          category: "Shopping",
        },
      },
    ];
    const plan: MonarchPreview = {
      revision: "rev-tx-edge",
      created_tags: [],
      created_categories: [],
      files: [],
      accounts: [makeMonarchAccount({ name: "Amex Gold", target: "acct-amex", bulk_ready: true })],
      categories: {},
      rows,
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: {
        new_rows: 0, matched_rows: 0, repeated_rows: 0, pending_rows: 0, excluded_rows: 0, needs_review: 4,
        updated_rows: 0, linked_rows: 0, balance_new: 0, balance_duplicates: 0, balance_conflicts: 0,
        balance_replaced: 0, balance_excluded: 0, recategorized: 0, marked_reviewed: 0, uncategorized: 0,
        tags_added: 0, notes_added: 0, transfer_pairs: 0, accounts_created: 0, account_links_changed: 0,
        connected_accounts: 1, manual_accounts: 0, invalid_rows: 0,
      },
    };

    const reviewSpy = vi.spyOn(api, "reviewMonarch").mockResolvedValueOnce([
      { label: "same", confidence: 0.97 },
      { label: "separate", confidence: 0.95 },
      { label: "same", confidence: 0.99 },
    ]);
    const editRowsSpy = vi.fn();
    let clearedRows: number[] = [3]; // Simulates a row previously undone/reset and restored from draft.
    const setClearedSpy = vi.fn((updater: number[] | ((prev: number[]) => number[])) => {
      clearedRows = typeof updater === "function" ? updater(clearedRows) : updater;
    });
    const makeWizard = (queue: Wizard["queue"], input = makeBaseInput()): Wizard =>
      ({
        step: "transactions",
        setStep: vi.fn(),
        input,
        preview: plan,
        options: {
          accounts: [],
          categories: [],
          manual_ids: [],
          saved_imports: true,
          decision_review: {
            revision: "dr-tx-edge",
            providers: ["Local Ollama"],
            mode: "single",
            minimum: 0.9,
            demo: false,
            max_batch_size: 24,
          },
        },
        checking: false,
        stale: false,
        saving: false,
        example: false,
        isWritable: true,
        queue,
        setQueue: vi.fn(),
        refreshOptions: vi.fn(async () => {}),
        editRows: editRowsSpy,
        resumeFiles: vi.fn(),
        clearedAutoTxRows: clearedRows,
        setClearedAutoTxRows: setClearedSpy,
        getLatestState: () => ({
          input,
          preview: plan,
          reviewed: new Map(),
          autoFilled: {},
          clearedFields: {},
        }),
      }) as unknown as Wizard;

    const { unmount } = render(
      <AppProvider>
        <TransactionStep w={makeWizard({ filter: "review", account: "", search: "", row: 0 })} plan={plan} />
      </AppProvider>,
    );

    await waitFor(() => expect(reviewSpy).toHaveBeenCalledTimes(1));
    // Row 2 has merchant_from_statement: true, so only rows 0, 1, and 3 (3 questions) are sent.
    expect(reviewSpy.mock.calls[0][1]).toHaveLength(3);
    expect(reviewSpy.mock.calls[0][1].map((q: any) => q.monarch)).not.toContain("RAW POS #8821");

    // Row 3 is in clearedAutoTxRows so only rows 0 ("same") and 1 ("separate") are auto-applied.
    await waitFor(() =>
      expect(editRowsSpy).toHaveBeenCalledWith({
        resolutions: {
          0: { action: "match", match_id: "tx-bank-same", match_revision: undefined },
          1: { action: "separate", match_id: "tx-bank-sep", match_revision: undefined },
        },
        omitted_rows: [],
      }),
    );
    const banner = await screen.findByTestId("tx-autofill-banner");
    expect(banner).toHaveTextContent(/1 same transaction, 1 kept separate/i);

    // Manually resetting a decided row records its row_index in clearedAutoTxRows.
    unmount();
    const decidedPlan: MonarchPreview = {
      ...plan,
      revision: "rev-tx-decided",
      rows: [
        {
          ...rows[0],
          status: "matched",
          reason: "picked",
          resolution: "match",
        },
      ],
      summary: { ...plan.summary, needs_review: 0, matched_rows: 1 },
    };
    const decidedInput: MonarchInput = {
      ...makeBaseInput(),
      resolutions: { 0: { action: "match", match_id: "tx-bank-same" } },
    };
    render(
      <AppProvider>
        <TransactionStep
          w={makeWizard({ filter: "decided", account: "", search: "", row: 0 }, decidedInput)}
          plan={decidedPlan}
        />
      </AppProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /Undo match/i }));
    expect(clearedRows).toContain(0);
  });

  it("avoids stale filter-switch callback races and applies cached answers after concurrent manual edits finish (Neon R1 H2/M4)", async () => {
    const rows: MonarchRow[] = [
      {
        row_index: 0,
        account_name: "Amex Gold",
        posted_date: "2026-12-15",
        merchant_name: "Cinemark",
        merchant_from_statement: false,
        amount_cents: -1190,
        source_category: "Entertainment",
        category_name: "Entertainment",
        category_reason: "protected",
        status: "review",
        reason: "possible",
        bulk_eligible: false,
        decision_eligible: true,
        matched: {
          id: "tx-race-0",
          date: "2026-12-17",
          merchant: "Cinemark",
          merchant_from_statement: false,
          amount_cents: -1190,
          category: "Entertainment",
        },
      },
      {
        row_index: 1,
        account_name: "Amex Gold",
        posted_date: "2026-12-15",
        merchant_name: "Starbucks",
        merchant_from_statement: false,
        amount_cents: -1513,
        source_category: "Coffee",
        category_name: "Coffee",
        category_reason: "protected",
        status: "review",
        reason: "possible",
        bulk_eligible: false,
        decision_eligible: true,
        matched: {
          id: "tx-race-1",
          date: "2026-12-17",
          merchant: "Starbucks",
          merchant_from_statement: false,
          amount_cents: -1513,
          category: "Coffee",
        },
      },
    ];
    const plan: MonarchPreview = {
      revision: "rev-tx-race",
      created_tags: [],
      created_categories: [],
      files: [],
      accounts: [makeMonarchAccount({ name: "Amex Gold", target: "acct-amex", bulk_ready: true })],
      categories: {},
      rows,
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: {
        new_rows: 0, matched_rows: 0, repeated_rows: 0, pending_rows: 0, excluded_rows: 0, needs_review: 2,
        updated_rows: 0, linked_rows: 0, balance_new: 0, balance_duplicates: 0, balance_conflicts: 0,
        balance_replaced: 0, balance_excluded: 0, recategorized: 0, marked_reviewed: 0, uncategorized: 0,
        tags_added: 0, notes_added: 0, transfer_pairs: 0, accounts_created: 0, account_links_changed: 0,
        connected_accounts: 1, manual_accounts: 0, invalid_rows: 0,
      },
    };

    let resolveReview!: (value: Array<{ label: string; confidence: number }>) => void;
    const reviewSpy = vi.spyOn(api, "reviewMonarch").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveReview = resolve;
        }),
    );
    const editRowsSpy = vi.fn();
    const setQueueSpy = vi.fn();
    const makeWizard = (opts: { filter: "review" | "all"; checking: boolean; input?: MonarchInput }): Wizard => {
      const input = opts.input ?? makeBaseInput();
      return {
        step: "transactions",
        setStep: vi.fn(),
        input,
        preview: plan,
        options: {
          accounts: [],
          categories: [],
          manual_ids: [],
          saved_imports: true,
          decision_review: {
            revision: "dr-tx-race",
            providers: ["Local Ollama"],
            mode: "single",
            minimum: 0.9,
            demo: false,
            max_batch_size: 24,
          },
        },
        checking: opts.checking,
        stale: false,
        saving: false,
        example: false,
        isWritable: true,
        queue: { filter: opts.filter, account: "", search: "", row: 0 },
        setQueue: setQueueSpy,
        refreshOptions: vi.fn(async () => {}),
        editRows: editRowsSpy,
        resumeFiles: vi.fn(),
        clearedAutoTxRows: [],
        setClearedAutoTxRows: vi.fn(),
        getLatestState: () => ({
          input,
          preview: plan,
          reviewed: new Map(),
          autoFilled: {},
          clearedFields: {},
        }),
      } as unknown as Wizard;
    };

    const { rerender } = render(
      <AppProvider>
        <TransactionStep w={makeWizard({ filter: "review", checking: false })} plan={plan} />
      </AppProvider>,
    );

    await waitFor(() => expect(reviewSpy).toHaveBeenCalledTimes(1));

    // User switches away from "review" filter while reviewMonarch is still in flight.
    rerender(
      <AppProvider>
        <TransactionStep w={makeWizard({ filter: "all", checking: false })} plan={plan} />
      </AppProvider>,
    );

    resolveReview([
      { label: "same", confidence: 0.97 },
      { label: "same", confidence: 0.98 },
    ]);
    await new Promise((r) => setTimeout(r, 30));

    // Must NOT hijack queue or call editRows while user is on "all" filter.
    expect(editRowsSpy).not.toHaveBeenCalled();
    expect(setQueueSpy).not.toHaveBeenCalled();

    // User returns to "review" while a manual edit on row 0 is currently checking (busy = true).
    const inputAfterManual: MonarchInput = {
      ...makeBaseInput(),
      resolutions: { 0: { action: "separate", match_id: "tx-race-0" } },
    };
    rerender(
      <AppProvider>
        <TransactionStep w={makeWizard({ filter: "review", checking: true, input: inputAfterManual })} plan={plan} />
      </AppProvider>,
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(editRowsSpy).not.toHaveBeenCalled();

    // Once checking finishes (busy = false), cached answer for row 1 is applied without overwriting row 0!
    rerender(
      <AppProvider>
        <TransactionStep w={makeWizard({ filter: "review", checking: false, input: inputAfterManual })} plan={plan} />
      </AppProvider>,
    );
    await waitFor(() =>
      expect(editRowsSpy).toHaveBeenCalledWith({
        resolutions: {
          0: { action: "separate", match_id: "tx-race-0" },
          1: { action: "match", match_id: "tx-race-1", match_revision: undefined },
        },
        omitted_rows: [],
      }),
    );
  });

  it("instantly auto-matches unambiguous 1-day same-account exact-amount pairs without calling Decision API, and sends only 2-3 day pairs", async () => {
    const rows: MonarchRow[] = [
      {
        row_index: 0,
        account_name: "Amex Gold",
        posted_date: "2026-12-15",
        merchant_name: "Cinemark",
        merchant_from_statement: false,
        amount_cents: -1190,
        source_category: "Entertainment",
        category_name: "Entertainment",
        category_reason: "protected",
        status: "review",
        reason: "possible",
        bulk_eligible: false,
        decision_eligible: true,
        matched: {
          id: "tx-1d-0",
          date: "2026-12-16",
          merchant: "Cinemark",
          merchant_from_statement: false,
          amount_cents: -1190,
          category: "Entertainment",
        },
      },
      {
        row_index: 1,
        account_name: "Amex Gold",
        posted_date: "2026-12-15",
        merchant_name: "POS #9921 STARBUCKS",
        merchant_from_statement: true,
        amount_cents: -1513,
        source_category: "Coffee",
        category_name: "Coffee",
        category_reason: "protected",
        status: "review",
        reason: "possible",
        bulk_eligible: false,
        decision_eligible: true,
        matched: {
          id: "tx-1d-stmt",
          date: "2026-12-15",
          merchant: "Starbucks",
          merchant_from_statement: false,
          amount_cents: -1513,
          category: "Coffee",
        },
      },
      {
        row_index: 2,
        account_name: "Amex Gold",
        posted_date: "2026-12-13",
        merchant_name: "Great Wall",
        merchant_from_statement: false,
        amount_cents: -498,
        source_category: "Groceries",
        category_name: "Groceries",
        category_reason: "protected",
        status: "review",
        reason: "possible",
        bulk_eligible: false,
        decision_eligible: true,
        matched: {
          id: "tx-2d-2",
          date: "2026-12-15",
          merchant: "Great Wall Supermarket",
          merchant_from_statement: false,
          amount_cents: -498,
          category: "Groceries",
        },
      },
    ];
    const plan: MonarchPreview = {
      revision: "rev-1d-auto",
      created_tags: [],
      created_categories: [],
      files: [],
      accounts: [makeMonarchAccount({ name: "Amex Gold", target: "acct-amex", bulk_ready: true })],
      categories: {},
      rows,
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: {
        new_rows: 0, matched_rows: 0, repeated_rows: 0, pending_rows: 0, excluded_rows: 0, needs_review: 3,
        updated_rows: 0, linked_rows: 0, balance_new: 0, balance_duplicates: 0, balance_conflicts: 0,
        balance_replaced: 0, balance_excluded: 0, recategorized: 0, marked_reviewed: 0, uncategorized: 0,
        tags_added: 0, notes_added: 0, transfer_pairs: 0, accounts_created: 0, account_links_changed: 0,
        connected_accounts: 1, manual_accounts: 0, invalid_rows: 0,
      },
    };
    const reviewSpy = vi.spyOn(api, "reviewMonarch").mockResolvedValueOnce([
      { label: "same", confidence: 0.96 },
    ]);
    const editRowsSpy = vi.fn();
    let clearedRows: number[] = [];
    const setClearedSpy = vi.fn((updater: number[] | ((prev: number[]) => number[])) => {
      clearedRows = typeof updater === "function" ? updater(clearedRows) : updater;
    });
    const wizard: Wizard = {
      step: "transactions",
      setStep: vi.fn(),
      input: makeBaseInput(),
      preview: plan,
      options: {
        accounts: [],
        categories: [],
        manual_ids: [],
        saved_imports: true,
        decision_pairs: true,
        decision_review: {
          revision: "dr-1d-auto",
          providers: ["Local Ollama"],
          mode: "single",
          minimum: 0.9,
          demo: false,
          max_batch_size: 24,
        },
      },
      checking: false,
      stale: false,
      saving: false,
      example: false,
      isWritable: true,
      queue: { filter: "review", account: "", search: "", row: 0 },
      setQueue: vi.fn(),
      refreshOptions: vi.fn(async () => {}),
      editRows: editRowsSpy,
      resumeFiles: vi.fn(),
      clearedAutoTxRows: clearedRows,
      setClearedAutoTxRows: setClearedSpy,
      getLatestState: () => ({
        input: makeBaseInput(),
        preview: plan,
        reviewed: new Map(),
        autoFilled: {},
        clearedFields: {},
      }),
    } as unknown as Wizard;

    render(
      <AppProvider>
        <TransactionStep w={wizard} plan={plan} />
      </AppProvider>,
    );

    // 1-day pairs (rows 0 & 1, including statement-only row 1) auto-match immediately without Decision API.
    // Note: row 1 is 1-day auto-matched locally so DecisionAssist does NOT falsely report it as skipped.
    await waitFor(() =>
      expect(editRowsSpy).toHaveBeenCalledWith({
        resolutions: {
          0: { action: "match", match_id: "tx-1d-0", match_revision: undefined },
          1: { action: "match", match_id: "tx-1d-stmt", match_revision: undefined },
        },
        omitted_rows: [],
      }),
    );
    expect(screen.queryByText(/using Original Statement text/i)).not.toBeInTheDocument();

    // Only the 2-day pair (row 2) is sent to Decision API!
    await waitFor(() => expect(reviewSpy).toHaveBeenCalledTimes(1));
    expect(reviewSpy.mock.calls[0][1]).toHaveLength(1);
    expect(reviewSpy.mock.calls[0][1][0]).toMatchObject({ kind: "pair", monarch: "Great Wall", days_apart: 2 });

    // Once Decision API settles on the same mock plan, the single atomic auto-apply combines
    // remaining rows cleanly without double-firing in the same commit, and Undo records exact indices.
    await waitFor(() => expect(editRowsSpy).toHaveBeenCalledTimes(2));
    expect(editRowsSpy).toHaveBeenLastCalledWith({
      resolutions: {
        0: { action: "match", match_id: "tx-1d-0", match_revision: undefined },
        1: { action: "match", match_id: "tx-1d-stmt", match_revision: undefined },
        2: { action: "match", match_id: "tx-2d-2", match_revision: undefined },
      },
      omitted_rows: [],
    });
    expect(await screen.findByTestId("tx-autofill-banner")).toHaveTextContent(
      /Auto-decided 3 matches \(2 within 1 day, 1 via Decision API\)/i,
    );
    fireEvent.click(await screen.findByRole("button", { name: /Undo auto-decisions/i }));
    expect(clearedRows).toEqual([0, 1, 2]);
    expect(reviewSpy).toHaveBeenCalledTimes(1);
  });

  it("auto-matches 1-day pairs when Decision API is disabled, respects Undo across rerenders, and shows accurate vault compatibility messages", async () => {
    const oneDayRows: MonarchRow[] = [
      {
        row_index: 0,
        account_name: "Amex Gold",
        posted_date: "2026-12-15",
        merchant_name: "Cinemark",
        amount_cents: -1190,
        source_category: "Entertainment",
        category_name: "Entertainment",
        category_reason: "protected",
        status: "review",
        reason: "possible",
        bulk_eligible: false,
        decision_eligible: true,
        matched: {
          id: "tx-nodr-0",
          date: "2026-12-16",
          merchant: "Cinemark",
          amount_cents: -1190,
          category: "Entertainment",
        },
      },
      {
        row_index: 1,
        account_name: "Amex Gold",
        posted_date: "2026-12-15",
        merchant_name: "Starbucks",
        amount_cents: -625,
        source_category: "Coffee",
        category_name: "Coffee",
        category_reason: "protected",
        status: "review",
        reason: "possible",
        bulk_eligible: true,
        decision_eligible: true,
        matched: {
          id: "tx-nodr-1",
          date: "2026-12-15",
          merchant: "Starbucks",
          amount_cents: -625,
          category: "Coffee",
        },
      },
    ];
    const plan: MonarchPreview = {
      revision: "rev-nodr-1d",
      created_tags: [],
      created_categories: [],
      files: [],
      accounts: [makeMonarchAccount({ name: "Amex Gold", target: "acct-amex", bulk_ready: true })],
      categories: {},
      rows: oneDayRows,
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: {
        new_rows: 0, matched_rows: 0, repeated_rows: 0, pending_rows: 0, excluded_rows: 0, needs_review: 2,
        updated_rows: 0, linked_rows: 0, balance_new: 0, balance_duplicates: 0, balance_conflicts: 0,
        balance_replaced: 0, balance_excluded: 0, recategorized: 0, marked_reviewed: 0, uncategorized: 0,
        tags_added: 0, notes_added: 0, transfer_pairs: 0, accounts_created: 0, account_links_changed: 0,
        connected_accounts: 1, manual_accounts: 0, invalid_rows: 0,
      },
    };
    const reviewSpy = vi.spyOn(api, "reviewMonarch");
    const editRowsSpy = vi.fn();
    let clearedRows: number[] = [];
    const makeWizard = (cleared: number[]): Wizard =>
      ({
        step: "transactions",
        setStep: vi.fn(),
        input: makeBaseInput(),
        preview: plan,
        options: {
          accounts: [],
          categories: [],
          manual_ids: [],
          saved_imports: true,
          decision_pairs: true,
          decision_review: undefined,
        },
        checking: false,
        stale: false,
        saving: false,
        example: false,
        isWritable: true,
        queue: { filter: "review", account: "", search: "", row: 0 },
        setQueue: vi.fn(),
        refreshOptions: vi.fn(async () => {}),
        editRows: editRowsSpy,
        resumeFiles: vi.fn(),
        clearedAutoTxRows: cleared,
        setClearedAutoTxRows: (updater: number[] | ((prev: number[]) => number[])) => {
          clearedRows = typeof updater === "function" ? updater(clearedRows) : updater;
        },
        getLatestState: () => ({
          input: makeBaseInput(),
          preview: plan,
          reviewed: new Map(),
          autoFilled: {},
          clearedFields: {},
        }),
      }) as unknown as Wizard;

    const { rerender, unmount } = render(
      <AppProvider>
        <TransactionStep w={makeWizard(clearedRows)} plan={plan} />
      </AppProvider>,
    );

    await waitFor(() =>
      expect(editRowsSpy).toHaveBeenCalledWith({
        resolutions: {
          0: { action: "match", match_id: "tx-nodr-0", match_revision: undefined },
          1: { action: "match", match_id: "tx-nodr-1", match_revision: undefined },
        },
        omitted_rows: [],
      }),
    );
    expect(reviewSpy).not.toHaveBeenCalled();
    expect(await screen.findByTestId("tx-autofill-banner")).toHaveTextContent(
      /Auto-matched 2 matches \(same account & exact amount within 1 day\)/i,
    );

    // Undo records exact indices [0, 1], and rerendering with clearedAutoTxRows does NOT re-auto-match.
    fireEvent.click(screen.getByRole("button", { name: /Undo auto-decisions/i }));
    expect(clearedRows).toEqual([0, 1]);
    editRowsSpy.mockClear();
    rerender(
      <AppProvider>
        <TransactionStep w={makeWizard([...clearedRows])} plan={{ ...plan, revision: "rev-nodr-1d-after" }} />
      </AppProvider>,
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(editRowsSpy).not.toHaveBeenCalled();
    expect(reviewSpy).not.toHaveBeenCalled();
    unmount();

    // Compatibility branches for bulkUnavailableMessage when no rows are eligible.
    const ineligibleRows: MonarchRow[] = oneDayRows.map((r) => ({
      ...r,
      bulk_eligible: false,
      decision_eligible: false,
    }));
    const ineligiblePlan: MonarchPreview = { ...plan, revision: "rev-ineligible", rows: ineligibleRows };
    const makeCompatWizard = (options: Wizard["options"]): Wizard =>
      ({
        ...makeWizard([]),
        preview: ineligiblePlan,
        options,
      }) as unknown as Wizard;

    const c1 = render(
      <AppProvider>
        <TransactionStep
          w={makeCompatWizard({ accounts: [], categories: [], manual_ids: [], saved_imports: true, decision_pairs: true })}
          plan={ineligiblePlan}
        />
      </AppProvider>,
    );
    expect(screen.getByText("These matches require individual review.")).toBeVisible();
    c1.unmount();

    const c2 = render(
      <AppProvider>
        <TransactionStep
          w={makeCompatWizard({
            accounts: [],
            categories: [],
            manual_ids: [],
            saved_imports: true,
            decision_review: { revision: "dr-v162", providers: ["Local"], mode: "single", minimum: 0.9, demo: false, max_batch_size: 24 },
          })}
          plan={ineligiblePlan}
        />
      </AppProvider>,
    );
    expect(screen.getByText("These matches require individual review.")).toBeVisible();
    c2.unmount();

    render(
      <AppProvider>
        <TransactionStep
          w={makeCompatWizard({ accounts: [], categories: [], manual_ids: [], saved_imports: true })}
          plan={ineligiblePlan}
        />
      </AppProvider>,
    );
    expect(screen.getByText(/Update Hearth Vault to enable automatic 1-day matching and bulk review/i)).toBeVisible();
  });

  it("supports keyboard navigation in Monarch AccountStep (J/K, Arrows, Enter, S, B) and BulkAccounts dialog", async () => {
    const a1 = makeMonarchAccount({ name: "Card One", account_type: "credit", target: "new", bulk_ready: true });
    const a2 = makeMonarchAccount({ name: "Card Two", account_type: "credit", target: "new", bulk_ready: true });
    const plan: MonarchPreview = {
      revision: "rev-kbd-monarch",
      created_tags: [],
      created_categories: [],
      files: [],
      accounts: [a1, a2],
      categories: {},
      rows: [],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: {
        new_rows: 0, matched_rows: 0, repeated_rows: 0, pending_rows: 0, excluded_rows: 0, needs_review: 0,
        updated_rows: 0, linked_rows: 0, balance_new: 2, balance_duplicates: 0, balance_conflicts: 0,
        balance_replaced: 0, balance_excluded: 0, recategorized: 0, marked_reviewed: 0, uncategorized: 0,
        tags_added: 0, notes_added: 0, transfer_pairs: 0, accounts_created: 2, account_links_changed: 0,
        connected_accounts: 0, manual_accounts: 2, invalid_rows: 0,
      },
    };
    const setCurrentAccount = vi.fn();
    const confirmAccount = vi.fn();
    const confirmAccounts = vi.fn();
    const edit = vi.fn();
    const wizard: Wizard = {
      step: "accounts",
      setStep: vi.fn(),
      input: makeBaseInput(),
      preview: plan,
      options: { accounts: [], categories: [], manual_ids: [] },
      optionsError: "",
      refreshOptions: vi.fn(async () => {}),
      checking: false,
      stale: false,
      saving: false,
      example: false,
      previewOnly: false,
      isWritable: true,
      autosaveActive: false,
      currentAccount: "Card One",
      setCurrentAccount,
      queue: null,
      setQueue: vi.fn(),
      autoFilled: {},
      setAutoFilled: vi.fn(),
      clearedFields: {},
      setClearedFields: vi.fn(),
      isReviewed: () => false,
      confirmAccount,
      confirmAccounts,
      attach: vi.fn(),
      resumeFiles: vi.fn(),
      editRows: vi.fn(),
      getLatestState: () => ({
        input: makeBaseInput(),
        preview: plan,
        reviewed: new Map(),
        autoFilled: {},
        clearedFields: {},
      }),
      edit,
    } as unknown as Wizard;

    render(
      <AppProvider>
        <AccountStep w={wizard} plan={plan} connect={vi.fn()} />
      </AppProvider>,
    );

    // Move focus away from heading onto document.body and press J -> visits Card Two
    (document.activeElement as HTMLElement | null)?.blur?.();
    fireEvent.keyDown(window, { key: "j" });
    expect(setCurrentAccount).toHaveBeenCalledWith("Card Two");

    // Enter confirms active account even when heading is NOT focused!
    fireEvent.keyDown(window, { key: "Enter" });
    expect(confirmAccount).toHaveBeenCalledWith(a1);

    // S skips active account
    fireEvent.keyDown(window, { key: "s" });
    expect(edit).toHaveBeenCalled();

    // B opens Review in bulk dialog
    fireEvent.keyDown(window, { key: "b" });
    const bulkHeading = await screen.findByText("Review accounts in bulk");
    const bulkDialog = bulkHeading.closest("dialog")!;
    expect(bulkDialog).toBeInTheDocument();

    // J moves focused row inside BulkAccounts, Cmd+Enter confirms ready accounts!
    fireEvent.keyDown(bulkDialog, { key: "j" });
    const focusedRows = bulkDialog.querySelectorAll('.bulk-account-row[data-focused="true"]');
    expect(focusedRows).toHaveLength(1);
    expect(focusedRows[0].textContent).toContain("Card Two");

    fireEvent.keyDown(bulkDialog, { key: "Enter", metaKey: true });
    expect(confirmAccounts).toHaveBeenCalledWith([a1, a2]);
  });

  it("does not auto-retry in a loop when DecisionAssist receives a partial failure (Neon R1 #5)", async () => {
    const a1 = makeMonarchAccount({ name: "Account A", account_type: "other", target: "new" });
    const a2 = makeMonarchAccount({ name: "Account B", account_type: "other", target: "new" });
    const plan: MonarchPreview = {
      revision: "rev-partial-fail",
      created_tags: [],
      created_categories: [],
      files: [],
      accounts: [a1, a2],
      categories: {},
      rows: [],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: {
        new_rows: 0, matched_rows: 0, repeated_rows: 0, pending_rows: 0, excluded_rows: 0, needs_review: 0,
        updated_rows: 0, linked_rows: 0, balance_new: 2, balance_duplicates: 0, balance_conflicts: 0,
        balance_replaced: 0, balance_excluded: 0, recategorized: 0, marked_reviewed: 0, uncategorized: 0,
        tags_added: 0, notes_added: 0, transfer_pairs: 0, accounts_created: 2, account_links_changed: 0,
        connected_accounts: 0, manual_accounts: 2, invalid_rows: 0,
      },
    };
    const reviewSpy = vi
      .spyOn(api, "reviewMonarch")
      .mockResolvedValueOnce([{ label: "checking", confidence: 0.95 }, null]);

    const wizard: Wizard = {
      step: "accounts",
      setStep: vi.fn(),
      input: makeBaseInput(),
      preview: plan,
      options: {
        accounts: [],
        categories: [],
        manual_ids: [],
        decision_review: {
          revision: "dr-partial",
          providers: ["Local Ollama"],
          mode: "single",
          minimum: 0.9,
          demo: false,
        },
      },
      optionsError: "",
      refreshOptions: vi.fn(async () => {}),
      checking: false,
      stale: false,
      saving: false,
      example: false,
      previewOnly: false,
      isWritable: true,
      autosaveActive: false,
      currentAccount: "Account A",
      setCurrentAccount: vi.fn(),
      queue: null,
      setQueue: vi.fn(),
      autoFilled: {},
      setAutoFilled: vi.fn(),
      clearedFields: {},
      setClearedFields: vi.fn(),
      isReviewed: () => false,
      confirmAccount: vi.fn(),
      confirmAccounts: vi.fn(),
      attach: vi.fn(),
      resumeFiles: vi.fn(),
      editRows: vi.fn(),
      getLatestState: () => ({
        input: makeBaseInput(),
        preview: plan,
        reviewed: new Map(),
        autoFilled: {},
        clearedFields: {},
      }),
      edit: vi.fn(),
    } as unknown as Wizard;

    render(
      <AppProvider>
        <AccountStep w={wizard} plan={plan} connect={vi.fn()} />
      </AppProvider>,
    );

    expect(await screen.findByText(/Some suggestions were unavailable/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Retry Decision API/i })).toBeInTheDocument();
    // Must stay at 1 call — never auto-looping on partial failure!
    expect(reviewSpy).toHaveBeenCalledTimes(1);
  });
});
