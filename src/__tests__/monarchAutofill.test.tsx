import { useEffect, useState } from "react";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { api, ApiError, attachDecisionFailures, setDemoAdapterMode } from "../contracts/api";
import type {
  AutoFillAccountEntry,
  ClearedField,
  DraftStamp,
  ImportHistoryItem,
  ImportProgress,
  MonarchAccount,
  MonarchInput,
  MonarchPreview,
  MonarchReceipt,
  ReviewAnswer,
  ReviewQuestion,
} from "../contracts/monarch";
import { demoApi } from "../demo/demoApi";
import { AppProvider } from "../state/AppContext";
import { AccountStep } from "../ui/import/AccountStep";
import { accountBulkStatus } from "../ui/import/accountReview";
import { BulkAccounts } from "../ui/import/BulkAccounts";
import { accountQuestions, DecisionAssist, useDecisionAssist } from "../ui/import/DecisionAssist";
import { CategoryStep } from "../ui/import/MappingSteps";
import { ReviewStep, SuccessStep } from "../ui/import/ReviewStep";
import { SavedImports } from "../ui/import/SavedImports";
import { useImportDraft } from "../ui/import/useImportDraft";
import { useMonarch, type EditInput, type Wizard } from "../ui/import/useMonarch";
import { parseLedgerFilterQuery, serializeLedgerFilterState, buildActiveFilterChips } from "../ui/transactions/filterQuery";

const emptySummary = {
  new_rows: 2,
  matched_rows: 1,
  repeated_rows: 0,
  pending_rows: 0,
  excluded_rows: 0,
  needs_review: 0,
  updated_rows: 0,
  linked_rows: 0,
  balance_new: 0,
  balance_duplicates: 0,
  balance_conflicts: 0,
  balance_replaced: 0,
  balance_excluded: 0,
  recategorized: 0,
  marked_reviewed: 0,
  uncategorized: 0,
  tags_added: 0,
  notes_added: 0,
  transfer_pairs: 0,
  accounts_created: 0,
  account_links_changed: 0,
  connected_accounts: 0,
  manual_accounts: 0,
  invalid_rows: 0,
};

const baseInput = (overrides: Partial<MonarchInput> = {}): MonarchInput => ({
  files: [{ name: "export.csv", content: "Date,Account,Balance\n2024-01-01,Test,100" }],
  mappings: {},
  category_mode: "hearth",
  category_mappings: {},
  recategorize_matches: false,
  mark_categorized_reviewed: false,
  skip_tags: false,
  session_tag: null,
  resolutions: {},
  omitted_rows: [],
  ...overrides,
});

const makeAccount = (overrides: Partial<MonarchAccount> = {}): MonarchAccount => {
  const latest = overrides.latest_balance ?? 50000;
  return {
    name: "Test Account",
    target: "new",
    reason: "new",
    suggested_id: null,
    candidates: [],
    source_mask: null,
    metadata: {
      institution: null,
      kind: null,
      subtype: null,
      status: "unknown",
      closed_on: null,
      closed_label: false,
      ended_early: false,
      ...(latest > 0 ? { has_positive_balance: true } : {}),
      ...(latest < 0 ? { has_negative_balance: true } : {}),
    },
    same_source_as: null,
    issues: [],
    bulk_ready: true,
    asset_kind: null,
    remembered_id: null,
    account_type: "other",
    visibility: "shared",
    before: null,
    closed_on: null,
    invert_balances: false,
    skip_balances: false,
    transactions: 0,
    balances: 10,
    from: "2023-01-01",
    to: "2024-06-01",
    bank_from: null,
    new_rows: 0,
    matched_rows: 0,
    excluded_rows: 0,
    balance_new: 10,
    balance_kept: 0,
    latest_balance: latest,
    current_after: latest,
    ...overrides,
  };
};

const makeWizard = (overrides: Partial<Wizard> = {}): Wizard => ({
  step: "accounts",
  setStep: vi.fn(),
  input: baseInput(),
  preview: null,
  receipt: null,
  linked: false,
  checking: false,
  saving: false,
  example: false,
  previewOnly: false,
  error: "",
  optionsError: "",
  isReviewed: () => false,
  confirmAccount: vi.fn(),
  confirmAccounts: vi.fn(),
  accountsReviewed: false,
  draft: {
    enabled: false,
    savedSource: () => undefined,
    stamp: undefined,
    pending: false,
    error: "",
    conflict: false,
    dirty: false,
    save: vi.fn(async () => true),
    reset: vi.fn(),
  },
  draftOptOut: false,
  autosaveActive: Boolean(
    overrides.autosaveActive ??
      (!overrides.previewOnly && !overrides.draftOptOut && overrides.options?.saved_imports),
  ),
  autoFilled: {},
  setAutoFilled: vi.fn(),
  clearedFields: {},
  setClearedFields: vi.fn(),
  continueWithoutDraft: vi.fn(),
  getLatestState: () => ({ input: baseInput(), reviewed: new Map(), preview: null, autoFilled: {}, clearedFields: {} }),
  openDraft: vi.fn(),
  queue: null,
  setQueue: vi.fn(),
  currentAccount: null,
  setCurrentAccount: vi.fn(),
  notice: "",
  setNotice: vi.fn(),
  options: { accounts: [], categories: [], manual_ids: [] },
  connections: [],
  sync: null,
  localOnly: null,
  stale: false,
  ready: false,
  noChanges: false,
  isWritable: true,
  previousChoices: null,
  resume: null,
  resumeFiles: vi.fn(),
  acknowledged: false,
  setAcknowledged: vi.fn(),
  changeFiles: vi.fn(),
  reset: vi.fn(),
  commit: vi.fn(async () => {}),
  check: vi.fn(),
  refreshOptions: vi.fn(async () => {}),
  upload: vi.fn(async () => {}),
  paste: vi.fn(),
  attach: vi.fn(),
  edit: vi.fn(),
  editRows: vi.fn(),
  ...overrides,
});

const file = (content: string, name = "balances.csv") => new File([content], name, { type: "text/csv" });

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Monarch account autofill, bulk review, auto-drafts & session tags", () => {
  it("computes structural boolean clues in accountQuestions and continues past all-null abstention batches", async () => {
    const home = makeAccount({
      name: "123 Maple Street",
      transactions: 0,
      balances: 120,
      latest_balance: 45000000,
    });
    const car = makeAccount({
      name: "2021 Honda Civic",
      transactions: 0,
      balances: 60,
      latest_balance: 2100000,
    });
    const card = makeAccount({
      name: "Everyday Card",
      transactions: 45,
      balances: 0,
      latest_balance: null,
    });

    expect(accountQuestions(home)[0]).not.toHaveProperty("has_transactions");
    expect(accountQuestions(home)[0]).not.toHaveProperty("has_balances");
    expect(accountQuestions(home)[0]).not.toHaveProperty("starts_with_year");
    expect(accountQuestions(home)[0]).not.toHaveProperty("starts_with_number");

    expect(accountQuestions(home, true)[0]).toMatchObject({
      kind: "account",
      has_transactions: false,
      has_balances: true,
      starts_with_number: true,
      starts_with_year: false,
    });
    expect(accountQuestions(car, true)[0]).toMatchObject({
      kind: "account",
      has_transactions: false,
      has_balances: true,
      starts_with_year: true,
      starts_with_number: false,
    });
    expect(accountQuestions(card, true)[0]).toMatchObject({
      kind: "account",
      has_transactions: true,
      has_balances: false,
      starts_with_year: false,
      starts_with_number: false,
    });

    // 10 questions => batch 1 (8) returns all nulls (abstentions), batch 2 (2) succeeds.
    const questions: ReviewQuestion[] = Array.from({ length: 10 }, (_, i) => ({
      kind: "account" as const,
      name: `Account ${i + 1}`,
      institution: "",
      declared_type: "",
      subtype: "",
      balance: "positive" as const,
    }));
    const reviewSpy = vi.spyOn(api, "reviewMonarch")
      .mockResolvedValueOnce(Array(8).fill(null))
      .mockResolvedValueOnce([
        { label: "checking", confidence: 0.95 },
        { label: "savings", confidence: 0.91 },
      ]);
    const onRunComplete = vi.fn();
    const Wrapper = () => {
      const advisor = useDecisionAssist({
        revision: "rev-batches",
        providers: ["Local"],
        mode: "single",
        minimum: 0.7,
        demo: false,
      });
      return <DecisionAssist advisor={advisor} accounts questions={questions} disabled={false} onRunComplete={onRunComplete} />;
    };

    render(<Wrapper />);
    fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
    fireEvent.click(screen.getByRole("button", { name: /Classify & prefill 10 questions/i }));

    await waitFor(() => expect(reviewSpy).toHaveBeenCalledTimes(2));
    expect(reviewSpy.mock.calls[0][1]).toHaveLength(8);
    expect(reviewSpy.mock.calls[1][1]).toHaveLength(2);
    await waitFor(() => expect(onRunComplete).toHaveBeenCalledTimes(1));
    expect(onRunComplete.mock.calls[0][0].size).toBe(2);
  });

  function makeLiveEdit(
    initialInput: MonarchInput,
    plan: MonarchPreview,
    initialAutoFilled: Record<string, AutoFillAccountEntry> = {},
    initialClearedFields: Record<string, ClearedField[]> = {},
  ) {
    let liveInput = initialInput;
    let liveAutoFilled = initialAutoFilled;
    let liveClearedFields = initialClearedFields;
    const liveReviewed = new Map<string, string>();
    const appliedPatches: Array<Partial<MonarchInput>> = [];
    const listeners = new Set<() => void>();
    const notify = () => {
      for (const listener of listeners) listener();
    };
    const setAutoFilled = vi.fn((
      updater:
        | Record<string, AutoFillAccountEntry>
        | ((prev: Record<string, AutoFillAccountEntry>) => Record<string, AutoFillAccountEntry>),
    ) => {
      liveAutoFilled = typeof updater === "function" ? updater(liveAutoFilled) : updater;
      notify();
    });
    const setClearedFields = vi.fn((
      updater:
        | Record<string, ClearedField[]>
        | ((prev: Record<string, ClearedField[]>) => Record<string, ClearedField[]>),
    ) => {
      liveClearedFields = typeof updater === "function" ? updater(liveClearedFields) : updater;
      notify();
    });
    const getLatestState = () => ({
      input: liveInput,
      reviewed: liveReviewed,
      preview: plan,
      autoFilled: liveAutoFilled,
      clearedFields: liveClearedFields,
    });
    const edit = vi.fn((patchOrUpdater: EditInput) => {
      const patch = typeof patchOrUpdater === "function"
        ? patchOrUpdater(liveInput, getLatestState())
        : patchOrUpdater;
      if (!patch) return;
      liveInput = { ...liveInput, ...patch };
      appliedPatches.push(patch);
      notify();
    });
    return {
      edit,
      setAutoFilled,
      setClearedFields,
      appliedPatches,
      subscribe: (fn: () => void) => {
        listeners.add(fn);
        return () => { listeners.delete(fn); };
      },
      getInput: () => liveInput,
      getAutoFilled: () => liveAutoFilled,
      getClearedFields: () => liveClearedFields,
      getReviewed: () => liveReviewed,
      getLatestState,
    };
  }

  function LiveAccountStep({
    live,
    plan,
    wizardOverrides,
  }: {
    live: ReturnType<typeof makeLiveEdit>;
    plan: MonarchPreview;
    wizardOverrides: Partial<Wizard>;
  }) {
    const [, setTick] = useState(0);
    useEffect(() => live.subscribe(() => setTick((t) => t + 1)), [live]);
    const w = makeWizard({
      ...wizardOverrides,
      input: live.getInput(),
      preview: plan,
      edit: live.edit,
      autoFilled: live.getAutoFilled(),
      setAutoFilled: live.setAutoFilled,
      clearedFields: live.getClearedFields(),
      setClearedFields: live.setClearedFields,
      getLatestState: live.getLatestState,
    });
    return <AppProvider><AccountStep w={w} plan={plan} connect={vi.fn()} /></AppProvider>;
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it("auto-fills types, debt sign flips, and new-account closing dates in place, supports Undo, and leaves existing/active zero accounts alone", async () => {
    const home = makeAccount({
      name: "123 Oak Lane",
      account_type: "other",
      asset_kind: null,
      latest_balance: 50000000,
    });
    const loan = makeAccount({
      name: "Old Auto Loan",
      account_type: "other",
      latest_balance: 1500000,
      balances: 12,
      to: "2024-03-01",
      metadata: {
        institution: null,
        kind: null,
        subtype: null,
        status: "unknown",
        closed_on: null,
        suggested_closed_on: "2024-03-02",
        closed_label: true,
        ended_early: false,
        has_positive_balance: true,
      },
    });
    const zeroActive = makeAccount({
      name: "Backup Checking",
      account_type: "checking",
      latest_balance: 0,
      balances: 10,
      to: "2024-06-01",
      metadata: {
        institution: null,
        kind: "checking",
        subtype: null,
        status: "unknown",
        closed_on: null,
        suggested_closed_on: "2024-06-01",
        closed_label: false,
        ended_early: true,
      },
    });
    const existing = makeAccount({
      name: "Joint Checking",
      target: "acct-existing",
      account_type: "checking",
      latest_balance: 0,
      metadata: {
        institution: "Chase",
        kind: "checking",
        subtype: null,
        status: "closed",
        closed_on: "2024-04-01",
        closed_label: true,
        ended_early: true,
      },
    });
    const plan: MonarchPreview = {
      revision: "rev-autofill",
      created_categories: [],
      created_tags: [],
      files: [],
      accounts: [home, loan, zeroActive, existing],
      categories: {},
      rows: [],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: emptySummary,
    };

    const live = makeLiveEdit(baseInput({ mappings: {} }), plan);
    const w = makeWizard({
      input: baseInput({ mappings: {} }),
      preview: plan,
      edit: live.edit,
      getLatestState: live.getLatestState,
      options: {
        accounts: [{
          id: "acct-existing",
          connection_id: "conn-1",
          owner_user_id: "u1",
          visibility: "shared",
          external_id: "ext-1",
          name: "Joint Checking",
          mask: "1234",
          institution_name: "Chase",
          account_type: "checking",
          account_subtype: null,
          currency: "USD",
          current_balance_cents: 0,
          available_balance_cents: null,
          is_manual: false,
          is_hidden: false,
          created_at: "2024-01-01T00:00:00Z",
          updated_at: "2024-01-01T00:00:00Z",
        }],
        categories: [],
        manual_ids: [],
        decision_review: {
          revision: "dr-autofill",
          providers: ["Local"],
          mode: "single",
          minimum: 0.7,
          demo: false,
          structural_clues: true,
        },
      },
    });

    const reviewSpy = vi.spyOn(api, "reviewMonarch").mockImplementation(async (_rev, qs) => {
      return qs.map((q) => {
        if (q.kind === "account" && q.name === "123 Oak Lane") return { label: "real_estate", confidence: 0.96 };
        if (q.kind === "account" && q.name === "Old Auto Loan") return { label: "loan", confidence: 0.93 };
        if (q.kind === "closure" && q.name === "Old Auto Loan") return { label: "closed", confidence: 0.92 };
        if (q.kind === "account" && q.name === "Backup Checking") return { label: "checking", confidence: 0.88 };
        if (q.kind === "closure" && q.name === "Backup Checking") return { label: "closed", confidence: 0.85 };
        return null;
      });
    });

    render(
      <LiveAccountStep
        live={live}
        plan={plan}
        wizardOverrides={{
          options: w.options,
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
    fireEvent.click(screen.getByRole("button", { name: /Classify & prefill/i }));

    await waitFor(() => expect(reviewSpy).toHaveBeenCalled());
    await waitFor(() => expect(live.appliedPatches).toHaveLength(1));

    const applied = live.appliedPatches[0].mappings!;
    expect(applied["123 Oak Lane"]).toMatchObject({ target: "new", account_type: "other", asset_kind: "real_estate" });
    expect(applied["Old Auto Loan"]).toMatchObject({
      target: "new",
      account_type: "loan",
      asset_kind: null,
      invert_balances: true,
      closed_on: "2024-03-02",
    });
    // Existing account is NEVER touched or closed.
    expect(applied["Joint Checking"]).toBeUndefined();
    // Backup Checking ended_early && zero gets closed using server suggested_closed_on.
    expect(applied["Backup Checking"]).toMatchObject({ closed_on: "2024-06-01" });

    expect(await screen.findByText(/Auto-filled 2 account types, 2 closing dates, 1 debt sign flip/)).toBeVisible();
    expect(screen.getAllByText(/Auto-filled · Decision API 96%/).length).toBeGreaterThanOrEqual(1);
    // Redundant secondary suggestion banner is hidden when already showing auto-fill for same type.
    expect(screen.queryByText(/Decision API suggests Real estate · 96%/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Undo auto-fill" }));
    expect(live.appliedPatches).toHaveLength(2);
    expect(live.appliedPatches[1].mappings).toEqual({});

    // Verify zero/inactivity alone (no closed_label, no ended_early, no closed_on) never closes.
    const quietZero = makeAccount({
      name: "Quiet Savings",
      account_type: "savings",
      latest_balance: 0,
      metadata: {
        institution: null,
        kind: "savings",
        subtype: null,
        status: "unknown",
        closed_on: null,
        closed_label: false,
        ended_early: false,
      },
    });
    expect(accountQuestions(quietZero).some((q) => q.kind === "closure")).toBe(false);
  });

  it("BulkAccounts allows inline editing, confirms ready accounts in one click, and leaves ambiguous/conflicting accounts unreviewed", () => {
    const readyA = makeAccount({ name: "Ready Checking", target: "new", account_type: "checking", bulk_ready: true });
    const readyB = makeAccount({ name: "Ready Savings", target: "new", account_type: "savings", bulk_ready: true });
    const unmatched = makeAccount({ name: "Ambiguous Card", target: null, reason: "ambiguous", bulk_ready: false });
    const conflicting = makeAccount({
      name: "Conflict Loan",
      target: "acct-conflict",
      bulk_ready: false,
      candidates: [{ id: "acct-conflict", signals: ["conflict"], transactions: 0, balances: 1 }],
    });
    const plan: MonarchPreview = {
      revision: "rev-bulk",
      created_categories: [],
      created_tags: [],
      files: [],
      accounts: [readyA, readyB, unmatched, conflicting],
      categories: {},
      rows: [],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: emptySummary,
    };
    const onEditAccount = vi.fn();
    const onConfirmReady = vi.fn();
    const close = vi.fn();
    const w = makeWizard({
      preview: plan,
      options: {
        accounts: [{
          id: "acct-conflict",
          connection_id: null,
          owner_user_id: "u1",
          visibility: "shared",
          external_id: null,
          name: "Old Loan",
          mask: null,
          institution_name: "Manual",
          account_type: "loan",
          account_subtype: null,
          currency: "USD",
          current_balance_cents: 0,
          available_balance_cents: null,
          is_manual: true,
          is_hidden: false,
          created_at: "2024-01-01T00:00:00Z",
          updated_at: "2024-01-01T00:00:00Z",
        }],
        categories: [],
        manual_ids: [],
        saved_imports: true,
      },
    });

    render(
      <BulkAccounts
        w={w}
        plan={plan}
        onEditAccount={onEditAccount}
        onConfirmReady={onConfirmReady}
        close={close}
      />,
    );

    expect(screen.getAllByText("Needs individual review")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Confirm 2 ready accounts" })).toBeEnabled();

    fireEvent.change(screen.getByLabelText("Type for Ready Checking (bulk)"), { target: { value: "savings" } });
    expect(onEditAccount).toHaveBeenCalledWith("Ready Checking", { account_type: "savings", asset_kind: null });

    fireEvent.change(screen.getByLabelText("Sharing for Ready Savings (bulk)"), { target: { value: "private" } });
    expect(onEditAccount).toHaveBeenCalledWith("Ready Savings", { visibility: "private" });

    // Filter to Needs attention => confirm button is scoped to visible ready accounts (0).
    fireEvent.click(screen.getByRole("button", { name: "Needs attention (2)" }));
    expect(screen.getByText("Ambiguous Card")).toBeVisible();
    expect(screen.queryByText("Ready Checking")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm 0 visible ready accounts" })).toBeDisabled();

    // Switch back to All => confirm button confirms all 2 ready accounts.
    fireEvent.click(screen.getByRole("button", { name: "All (4)" }));
    expect(screen.getByRole("button", { name: "Close" })).toBeVisible();
    expect(screen.getByText(/Edits save automatically to your draft\./)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Confirm 2 ready accounts" }));
    expect(onConfirmReady).toHaveBeenCalledTimes(1);
    expect(onConfirmReady.mock.calls[0][0].map((a: MonarchAccount) => a.name)).toEqual(["Ready Checking", "Ready Savings"]);
  });

  it("auto-creates a private draft on upload with account progress, skips leave guard when clean, and guards when dirty/error", async () => {
    const historyItems: ImportHistoryItem[] = [
      {
        id: "draft-1",
        version: 1,
        name: "balances.csv",
        file_count: 1,
        updated_at: "2026-12-20T12:00:00Z",
        saved: true,
        summary: null,
        step: "accounts",
        remaining: 0,
        accounts_reviewed: 24,
        accounts_total: 97,
      },
      {
        id: "draft-2",
        version: 2,
        name: "tx.csv",
        file_count: 1,
        updated_at: "2026-12-20T12:05:00Z",
        saved: true,
        summary: null,
        step: "transactions",
        remaining: 94,
        accounts_reviewed: 97,
        accounts_total: 97,
      },
    ];
    const baseOpts = await demoApi.getMonarchOptions();
    vi.spyOn(api, "getMonarchOptions").mockResolvedValue({ ...baseOpts, saved_imports: true });
    vi.spyOn(api, "getMonarchHistory").mockResolvedValue(historyItems);
    const saveDraft = vi.spyOn(api, "saveMonarchDraft").mockResolvedValue({
      id: "draft-auto",
      version: 1,
      source_token: "src-tok",
    } as DraftStamp);

    render(<App initialRoute="import" />);
    // SavedImports shows richer accounts_reviewed / accounts_total progress.
    expect(await screen.findByText(/Accounts · 24 of 97 reviewed/)).toBeVisible();
    expect(screen.getByText(/Transactions · 97 of 97 accounts · 94 decisions left/)).toBeVisible();

    // Auto-draft privacy copy updated.
    expect(screen.getByText(/automatically saves a private draft/)).toBeVisible();

    // Uploading a file automatically saves a private draft with accounts_reviewed / accounts_total.
    fireEvent.change(screen.getByLabelText("Monarch CSV files"), {
      target: { files: [file("Date,Account,Balance\n2024-01-01,Old Savings,100")] },
    });
    await waitFor(() => expect(saveDraft).toHaveBeenCalledTimes(1));
    expect(saveDraft.mock.calls[0][1]).toMatchObject({
      step: "accounts",
      accounts_reviewed: 0,
      accounts_total: 1,
    });
    expect(await screen.findByText(/Saved privately in your vault · Autosave on/)).toBeVisible();

    // Leaving while clean does NOT trigger the unsaved leave guard dialog!
    fireEvent.click(screen.getByRole("tab", { name: "Bank CSV" }));
    expect(screen.queryByRole("alertdialog", { name: "Unsaved import changes" })).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Bank CSV" })).toHaveAttribute("aria-selected", "true");

    // Re-enter Monarch CSV and simulate a draft save error -> leave guard MUST trigger!
    fireEvent.click(screen.getByRole("tab", { name: "Monarch CSV" }));
    saveDraft.mockRejectedValueOnce(new Error("Vault offline"));
    fireEvent.change(await screen.findByLabelText("Monarch CSV files"), {
      target: { files: [file("Date,Account,Balance\n2024-01-02,Old Checking,200", "fail.csv")] },
    });
    await screen.findByText("Vault offline");
    fireEvent.click(screen.getByRole("tab", { name: "QIF" }));
    expect(await screen.findByText(/could not be saved/i)).toBeVisible();
  });

  it("handles session_tag editing, private warning, draft persistence, demo tagging, and receipt View this batch handoff", async () => {
    const edit = vi.fn();
    const privateAcct = makeAccount({ name: "Private Card", visibility: "private", target: "new" });
    const plan: MonarchPreview = {
      revision: "rev-tag",
      created_categories: [],
      created_tags: [],
      files: [],
      accounts: [privateAcct],
      categories: { Dining: 1 },
      rows: [],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: emptySummary,
    };
    const w = makeWizard({
      input: baseInput({ session_tag: "monarch-batch 2026" }),
      preview: plan,
      edit,
      options: { accounts: [], categories: [], manual_ids: [], session_tags: true },
    });

    render(<AppProvider><CategoryStep w={w} plan={plan} /></AppProvider>);
    const input = screen.getByLabelText("Session tag");
    expect(input).toHaveValue("monarch-batch 2026");
    expect(screen.getByText(/will be visible to everyone in your household, including on private accounts/)).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(edit).toHaveBeenCalledWith({ session_tag: null });

    fireEvent.click(screen.getByRole("button", { name: /Use “monarch-import-/ }));
    expect(edit.mock.calls[1][0].session_tag).toMatch(/^monarch-import-\d{4}-\d{2}-\d{2}$/);

    // Verify ReviewStep renders active session tag pill.
    render(<AppProvider><ReviewStep w={w} plan={plan} /></AppProvider>);
    expect(screen.getByText("Session tag: monarch-batch 2026")).toBeVisible();

    // Verify session_tag triggers draft save in useImportDraft.
    const save = vi.spyOn(api, "saveMonarchDraft").mockResolvedValue({ id: "d-tag", version: 2 });
    const draftInput = baseInput({ session_tag: null });
    const baseProgress: ImportProgress = {
      step: "categories",
      reviewed: {},
      automatic: [],
      remaining: 0,
      revision: "rev-tag",
      account: null,
      queue: null,
    };
    const { result, rerender } = renderHook(
      (props) => useImportDraft(props.input, props.progress, true, true),
      { initialProps: { input: draftInput, progress: baseProgress } },
    );
    act(() => {
      result.current.reset(
        { id: "d-tag", version: 1, source_token: "tok" },
        draftInput.files,
        { input: draftInput, progress: baseProgress },
      );
    });
    expect(save).not.toHaveBeenCalled();
    rerender({ input: { ...draftInput, session_tag: "monarch-import-2026-12-20" }, progress: baseProgress });
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0][0].files).toEqual([]);
    expect(save.mock.calls[0][0].session_tag).toBe("monarch-import-2026-12-20");

    // Verify demo preview applies session_tag to imported transactions.
    const demoPlan = await demoApi.previewMonarch({
      ...baseInput({
        files: [{
          name: "tx.csv",
          content: "Id,Date,Merchant,Account,Category,Amount,Notes,Tags\nt1,2024-02-01,Cedar Cafe,Old Checking,Dining,-12.00,,",
        }],
        session_tag: "monarch-batch 2026",
      }),
    });
    expect(demoPlan.created_tags).toContain("monarch-batch 2026");

    // Verify SuccessStep "View this batch" navigates with exact tag_id when present.
    const receiptWithId: MonarchReceipt = {
      summary: emptySummary,
      created_categories: [],
      session_tag: "monarch-batch 2026",
      session_tag_id: "tag-session-123",
    };
    const { unmount } = render(<AppProvider><SuccessStep w={makeWizard({ receipt: receiptWithId, preview: plan })} receipt={receiptWithId} connect={vi.fn()} /></AppProvider>);
    expect(screen.getByRole("button", { name: /View this batch/i })).toBeVisible();
    unmount();

    // Verify SuccessStep fallback without session_tag_id shows "View tagged transactions".
    const receiptNoId: MonarchReceipt = {
      summary: emptySummary,
      created_categories: [],
      session_tag: 'monarch "batch" 2026',
    };
    render(<AppProvider><SuccessStep w={makeWizard({ receipt: receiptNoId, preview: plan })} receipt={receiptNoId} connect={vi.fn()} /></AppProvider>);
    expect(screen.getByRole("button", { name: /View tagged transactions/i })).toBeVisible();
  });

  it("renders SavedImports without account counts for older drafts gracefully", async () => {
    vi.spyOn(api, "getMonarchHistory").mockResolvedValue([{
      id: "old-draft",
      version: 1,
      name: "legacy.csv",
      file_count: 1,
      updated_at: "2026-12-19T10:00:00Z",
      saved: true,
      summary: null,
      step: "files",
      remaining: 0,
    }]);
    render(<AppProvider><SavedImports w={makeWizard()} /></AppProvider>);
    expect(await screen.findByText(/Files · Ready to resume/)).toBeVisible();
  });

  it("Astra H1: deferred classification never overwrites concurrent manual edits", async () => {
    const acct = makeAccount({
      name: "Mystery Account",
      account_type: "other",
      latest_balance: 250000,
      balances: 5,
    });
    const plan: MonarchPreview = {
      revision: "rev-h1",
      created_categories: [],
      created_tags: [],
      files: [],
      accounts: [acct],
      categories: {},
      rows: [],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: emptySummary,
    };
    const live = makeLiveEdit(baseInput({ mappings: {} }), plan);
    const w = makeWizard({
      input: baseInput({ mappings: {} }),
      preview: plan,
      edit: live.edit,
      getLatestState: live.getLatestState,
      options: {
        accounts: [],
        categories: [],
        manual_ids: [],
        decision_review: {
          revision: "dr-h1",
          providers: ["Local"],
          mode: "single",
          minimum: 0.7,
          demo: false,
          structural_clues: true,
        },
      },
    });
    const pending = deferred<(ReviewAnswer | null)[]>();
    vi.spyOn(api, "reviewMonarch").mockReturnValueOnce(pending.promise);

    render(
      <LiveAccountStep
        live={live}
        plan={plan}
        wizardOverrides={{
          options: w.options,
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
    fireEvent.click(screen.getByRole("button", { name: /Classify & prefill/i }));

    // While classification is in flight, manually change type to Savings and visibility to Only me.
    fireEvent.change(screen.getByLabelText("Type for Mystery Account"), { target: { value: "savings" } });
    fireEvent.change(screen.getByLabelText("Sharing for Mystery Account"), { target: { value: "private" } });

    await act(async () => {
      pending.resolve([{ label: "loan", confidence: 0.98 }]);
    });

    // Account stays savings + private, invert_balances NOT set, no auto-fill overwrite!
    expect(live.getInput().mappings["Mystery Account"]).toEqual({
      target: "new",
      account_type: "savings",
      asset_kind: null,
      visibility: "private",
    });
    expect(live.getInput().mappings["Mystery Account"].invert_balances).toBeUndefined();
    expect(screen.queryByText(/Auto-filled/)).not.toBeInTheDocument();
  });

  it("Astra H2: Stop, unmount, 409 conflict, and revision change never apply partial results", async () => {
    const accounts = Array.from({ length: 10 }, (_, i) => makeAccount({ name: `Acct ${i + 1}`, account_type: "other" }));
    const plan: MonarchPreview = {
      revision: "rev-h2",
      created_categories: [],
      created_tags: [],
      files: [],
      accounts,
      categories: {},
      rows: [],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: emptySummary,
    };
    const makeOpts = (rev: string) => ({
      accounts: [],
      categories: [],
      manual_ids: [],
      decision_review: {
        revision: rev,
        providers: ["Local"],
        mode: "single" as const,
        minimum: 0.7,
        demo: false,
        structural_clues: true,
      },
    });
    const batch1Answers: ReviewAnswer[] = Array.from({ length: 8 }, () => ({ label: "checking", confidence: 0.95 }));

    // (a) Stop clicked during batch 2
    {
      const batch2 = deferred<(ReviewAnswer | null)[]>();
      const reviewSpy = vi.spyOn(api, "reviewMonarch")
        .mockResolvedValueOnce(batch1Answers)
        .mockReturnValueOnce(batch2.promise);
      const live = makeLiveEdit(baseInput(), plan);
      const w = makeWizard({ preview: plan, edit: live.edit, getLatestState: live.getLatestState, options: makeOpts("rev-stop") });
      const { unmount } = render(<AppProvider><AccountStep w={w} plan={plan} connect={vi.fn()} /></AppProvider>);
      fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
      fireEvent.click(screen.getByRole("button", { name: /Classify & prefill 10 questions/i }));
      await waitFor(() => expect(reviewSpy).toHaveBeenCalledTimes(2));
      fireEvent.click(screen.getByRole("button", { name: "Stop" }));
      await act(async () => { batch2.resolve([{ label: "savings", confidence: 0.95 }, { label: "loan", confidence: 0.95 }]); });
      expect(live.appliedPatches).toHaveLength(0);
      unmount();
      reviewSpy.mockRestore();
    }

    // (b) Unmount during batch 2
    {
      const batch2 = deferred<(ReviewAnswer | null)[]>();
      const reviewSpy = vi.spyOn(api, "reviewMonarch")
        .mockResolvedValueOnce(batch1Answers)
        .mockReturnValueOnce(batch2.promise);
      const live = makeLiveEdit(baseInput(), plan);
      const w = makeWizard({ preview: plan, edit: live.edit, getLatestState: live.getLatestState, options: makeOpts("rev-unmount") });
      const { unmount } = render(<AppProvider><AccountStep w={w} plan={plan} connect={vi.fn()} /></AppProvider>);
      fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
      fireEvent.click(screen.getByRole("button", { name: /Classify & prefill 10 questions/i }));
      await waitFor(() => expect(reviewSpy).toHaveBeenCalledTimes(2));
      unmount();
      await act(async () => { batch2.resolve([{ label: "savings", confidence: 0.95 }, { label: "loan", confidence: 0.95 }]); });
      expect(live.appliedPatches).toHaveLength(0);
      reviewSpy.mockRestore();
    }

    // (c) HTTP 409 on batch 2 clears cached answers and applies zero writes
    {
      const batch2 = deferred<(ReviewAnswer | null)[]>();
      const reviewSpy = vi.spyOn(api, "reviewMonarch")
        .mockResolvedValueOnce(batch1Answers)
        .mockReturnValueOnce(batch2.promise);
      const live = makeLiveEdit(baseInput(), plan);
      const w = makeWizard({ preview: plan, edit: live.edit, getLatestState: live.getLatestState, options: makeOpts("rev-409") });
      const { unmount } = render(<AppProvider><AccountStep w={w} plan={plan} connect={vi.fn()} /></AppProvider>);
      fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
      fireEvent.click(screen.getByRole("button", { name: /Classify & prefill 10 questions/i }));
      await waitFor(() => expect(reviewSpy).toHaveBeenCalledTimes(2));
      await act(async () => { batch2.reject(new ApiError(409, "Provider config changed")); });
      expect(await screen.findByText("Provider config changed")).toBeVisible();
      expect(live.appliedPatches).toHaveLength(0);
      // Cache must be cleared => reopening disclosure asks all 10 questions again.
      fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
      expect(screen.getByRole("button", { name: /Classify & prefill 10 questions/i })).toBeVisible();
      unmount();
      reviewSpy.mockRestore();
    }

    // (d) Provider revision change during batch 2 applies zero writes
    {
      const batch2 = deferred<(ReviewAnswer | null)[]>();
      const reviewSpy = vi.spyOn(api, "reviewMonarch")
        .mockResolvedValueOnce(batch1Answers)
        .mockReturnValueOnce(batch2.promise);
      const live = makeLiveEdit(baseInput(), plan);
      const w1 = makeWizard({ preview: plan, edit: live.edit, getLatestState: live.getLatestState, options: makeOpts("rev-old") });
      const { rerender, unmount } = render(<AppProvider><AccountStep w={w1} plan={plan} connect={vi.fn()} /></AppProvider>);
      fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
      fireEvent.click(screen.getByRole("button", { name: /Classify & prefill 10 questions/i }));
      await waitFor(() => expect(reviewSpy).toHaveBeenCalledTimes(2));
      const w2 = makeWizard({ preview: plan, edit: live.edit, getLatestState: live.getLatestState, options: makeOpts("rev-new") });
      rerender(<AppProvider><AccountStep w={w2} plan={plan} connect={vi.fn()} /></AppProvider>);
      await act(async () => { batch2.resolve([{ label: "savings", confidence: 0.95 }, { label: "loan", confidence: 0.95 }]); });
      expect(live.appliedPatches).toHaveLength(0);
      unmount();
      reviewSpy.mockRestore();
    }
  });

  it("Astra H3: preview-only samples hide Compare before linking and preserve previewOnly across attach/resumeFiles", async () => {
    const manualAcct = {
      id: "manual-1",
      connection_id: null,
      owner_user_id: "u1",
      visibility: "shared" as const,
      external_id: null,
      name: "Old Manual",
      mask: null,
      institution_name: "Monarch Import",
      account_type: "checking" as const,
      account_subtype: null,
      currency: "USD",
      current_balance_cents: 10000,
      available_balance_cents: null,
      is_manual: true,
      is_hidden: false,
      created_at: "2024-01-01T00:00:00Z",
      updated_at: "2024-01-01T00:00:00Z",
    };
    const bankAcct = {
      ...manualAcct,
      id: "bank-1",
      connection_id: "conn-1",
      name: "Chase Checking",
      is_manual: false,
    };
    const sampleAcct = makeAccount({
      name: "Joint Checking",
      target: "bank-1",
      remembered_id: "manual-1",
      account_type: "checking",
    });
    const plan: MonarchPreview = {
      revision: "rev-h3",
      created_categories: [],
      created_tags: [],
      files: [],
      accounts: [sampleAcct],
      categories: {},
      rows: [],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: emptySummary,
    };
    render(
      <AppProvider>
        <AccountStep
          w={makeWizard({
            example: true,
            previewOnly: true,
            preview: plan,
            options: { accounts: [manualAcct, bankAcct], categories: [], manual_ids: ["manual-1"], saved_imports: true },
          })}
          plan={plan}
          connect={vi.fn()}
        />
      </AppProvider>,
    );
    expect(screen.queryByRole("button", { name: "Compare before linking" })).not.toBeInTheDocument();

    // Real useMonarch hook: non-demo writable vault with sample=true
    setDemoAdapterMode(false);
    const saveDraftSpy = vi.spyOn(api, "saveMonarchDraft").mockResolvedValue({ id: "d", version: 1 });
    const commitSpy = vi.spyOn(api, "commitMonarch");
    vi.spyOn(api, "getMonarchOptions").mockResolvedValue({
      accounts: [manualAcct, bankAcct],
      categories: [],
      manual_ids: ["manual-1"],
      saved_imports: true,
    });
    vi.spyOn(api, "getSyncSettings").mockResolvedValue({
      enabled: false,
      interval_minutes: 1440,
      lookback_days: 30,
    });
    vi.spyOn(api, "getAiStatus").mockResolvedValue({
      local_only_mode: true,
      has_decision_provider: false,
      has_insights_provider: false,
      providers: [],
    } as never);
    vi.spyOn(api, "getConnections").mockResolvedValue([]);
    vi.spyOn(api, "previewMonarch").mockResolvedValue(plan);

    try {
      const { result } = renderHook(
        () => useMonarch({ sample: true, initialFiles: null, onSaving: vi.fn(), onSelection: vi.fn() }),
        { wrapper: ({ children }) => <AppProvider>{children}</AppProvider> },
      );
      await waitFor(() => expect(result.current.preview).not.toBeNull());
      expect(result.current.previewOnly).toBe(true);
      expect(result.current.draft.enabled).toBe(false);

      act(() => { result.current.attach("manual-1", "bank-1"); });
      await waitFor(() => expect(result.current.preview).not.toBeNull());
      expect(result.current.previewOnly).toBe(true);
      expect(result.current.draft.enabled).toBe(false);

      act(() => { result.current.resumeFiles(); });
      await waitFor(() => expect(result.current.preview).not.toBeNull());
      expect(result.current.previewOnly).toBe(true);
      expect(result.current.draft.enabled).toBe(false);
      expect(result.current.ready).toBe(false);
      expect(saveDraftSpy).not.toHaveBeenCalled();
      expect(commitSpy).not.toHaveBeenCalled();
    } finally {
      setDemoAdapterMode(true);
    }
  });

  it("Astra H4: per-field ownership reverts invert_balances on Loan->Savings (individual & bulk) and preserves manual sharing on Undo", async () => {
    const loan = makeAccount({
      name: "Auto Loan",
      account_type: "other",
      latest_balance: 1800000,
      balances: 12,
      bulk_ready: true,
    });
    const plan: MonarchPreview = {
      revision: "rev-h4",
      created_categories: [],
      created_tags: [],
      files: [],
      accounts: [loan],
      categories: {},
      rows: [],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: emptySummary,
    };
    const makeOpts = () => ({
      accounts: [],
      categories: [],
      manual_ids: [],
      decision_review: {
        revision: "dr-h4",
        providers: ["Local"],
        mode: "single" as const,
        minimum: 0.7,
        demo: false,
        structural_clues: true,
      },
    });

    // Individual editor: auto-fill Loan (invert_balances=true), change sharing to private (Undo stays!), Undo preserves private.
    {
      const live = makeLiveEdit(baseInput({ mappings: {} }), plan);
      vi.spyOn(api, "reviewMonarch").mockResolvedValueOnce([{ label: "loan", confidence: 0.96 }]);
      const { unmount } = render(<LiveAccountStep live={live} plan={plan} wizardOverrides={{ options: makeOpts() }} />);
      fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
      fireEvent.click(screen.getByRole("button", { name: /Classify & prefill/i }));
      await waitFor(() => expect(live.getInput().mappings["Auto Loan"]?.invert_balances).toBe(true));

      fireEvent.change(screen.getByLabelText("Sharing for Auto Loan"), { target: { value: "private" } });
      expect(screen.getByRole("button", { name: "Undo auto-fill" })).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Undo auto-fill" }));
      expect(live.getInput().mappings["Auto Loan"]).toEqual({ target: "new", visibility: "private" });
      unmount();
    }

    // Individual editor: Loan -> Savings reverts invert_balances.
    {
      const live = makeLiveEdit(baseInput({ mappings: {} }), plan);
      vi.spyOn(api, "reviewMonarch").mockResolvedValueOnce([{ label: "loan", confidence: 0.96 }]);
      const { unmount } = render(<LiveAccountStep live={live} plan={plan} wizardOverrides={{ options: makeOpts() }} />);
      fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
      fireEvent.click(screen.getByRole("button", { name: /Classify & prefill/i }));
      await waitFor(() => expect(live.getInput().mappings["Auto Loan"]?.invert_balances).toBe(true));

      fireEvent.change(screen.getByLabelText("Type for Auto Loan"), { target: { value: "savings" } });
      expect(live.getInput().mappings["Auto Loan"]?.account_type).toBe("savings");
      expect(live.getInput().mappings["Auto Loan"]?.invert_balances).toBeUndefined();
      unmount();
    }

    // Bulk editor: Loan -> Savings reverts invert_balances.
    {
      const loan2 = makeAccount({ name: "Second Loan", account_type: "other", latest_balance: 900000, balances: 6, bulk_ready: true });
      const bulkPlan = { ...plan, accounts: [loan, loan2] };
      const live = makeLiveEdit(baseInput({ mappings: {} }), bulkPlan);
      vi.spyOn(api, "reviewMonarch").mockResolvedValueOnce([
        { label: "loan", confidence: 0.96 },
        { label: "loan", confidence: 0.94 },
      ]);
      render(<LiveAccountStep live={live} plan={bulkPlan} wizardOverrides={{ options: makeOpts() }} />);
      fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
      fireEvent.click(screen.getByRole("button", { name: /Classify & prefill/i }));
      await waitFor(() => expect(live.getInput().mappings["Auto Loan"]?.invert_balances).toBe(true));

      fireEvent.click(screen.getByRole("button", { name: /Review in bulk/i }));
      fireEvent.change(screen.getByLabelText("Type for Auto Loan (bulk)"), { target: { value: "savings" } });
      expect(live.getInput().mappings["Auto Loan"]?.account_type).toBe("savings");
      expect(live.getInput().mappings["Auto Loan"]?.invert_balances).toBeUndefined();
    }
  });

  it("Astra M1: does not synthesize closing date when server omits metadata.suggested_closed_on", async () => {
    const loanNoSuggestion = makeAccount({
      name: "Old Loan No Suggestion",
      account_type: "other",
      latest_balance: 1500000,
      balances: 12,
      to: "2024-03-01",
      metadata: {
        institution: null,
        kind: null,
        subtype: null,
        status: "unknown",
        closed_on: null,
        closed_label: true,
        ended_early: false,
      },
    });
    const plan: MonarchPreview = {
      revision: "rev-m1",
      created_categories: [],
      created_tags: [],
      files: [],
      accounts: [loanNoSuggestion],
      categories: {},
      rows: [],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: emptySummary,
    };
    const live = makeLiveEdit(baseInput(), plan);
    vi.spyOn(api, "reviewMonarch").mockResolvedValueOnce([
      { label: "loan", confidence: 0.94 },
      { label: "closed", confidence: 0.94 },
    ]);
    const w = makeWizard({
      preview: plan,
      edit: live.edit,
      getLatestState: live.getLatestState,
      options: {
        accounts: [],
        categories: [],
        manual_ids: [],
        decision_review: {
          revision: "dr-m1",
          providers: ["Local"],
          mode: "single",
          minimum: 0.7,
          demo: false,
          structural_clues: true,
        },
      },
    });
    render(
      <LiveAccountStep
        live={live}
        plan={plan}
        wizardOverrides={{
          options: w.options,
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
    fireEvent.click(screen.getByRole("button", { name: /Classify & prefill/i }));
    await waitFor(() => expect(live.appliedPatches).toHaveLength(1));
    expect(live.getInput().mappings["Old Loan No Suggestion"]?.closed_on).toBeUndefined();
  });

  it("Astra M3: accountBulkStatus requires bulk_ready === true and rejects older vaults, false, unknown ID, and ambiguous accounts", () => {
    const opts = { accounts: [], manual_ids: [] };
    expect(accountBulkStatus(makeAccount({ bulk_ready: false }), opts).ready).toBe(false);
    const legacy = makeAccount({});
    delete legacy.bulk_ready;
    expect(accountBulkStatus(legacy, opts)).toEqual({
      ready: false,
      reason: "Update Hearth Vault to enable bulk account confirmation.",
    });
    expect(accountBulkStatus(makeAccount({ target: "missing-acct-id", bulk_ready: true }), opts).ready).toBe(false);
    expect(accountBulkStatus(makeAccount({ target: null, reason: "ambiguous", bulk_ready: true }), opts).ready).toBe(false);
    expect(accountBulkStatus(makeAccount({ target: "new", bulk_ready: true }), opts).ready).toBe(true);
  });

  it("Astra M4: allows continuing without saving draft on initial quota error while keeping existing draft 409 blocked", async () => {
    const quotaErr = new ApiError(400, "Saved import quota reached (25 imports).");
    const plan: MonarchPreview = {
      revision: "rev-m4",
      created_categories: [],
      created_tags: [],
      files: [],
      accounts: [makeAccount({ name: "Checking", target: "new", bulk_ready: true })],
      categories: {},
      rows: [],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: emptySummary,
    };

    const baseOpts = await demoApi.getMonarchOptions();
    vi.spyOn(api, "getMonarchOptions").mockResolvedValue({ ...baseOpts, saved_imports: true });
    vi.spyOn(api, "getMonarchHistory").mockResolvedValue([]);
    vi.spyOn(api, "previewMonarch").mockResolvedValue(plan);
    vi.spyOn(api, "saveMonarchDraft").mockRejectedValueOnce(quotaErr);
    const commitSpy = vi.spyOn(api, "commitMonarch").mockResolvedValue({ summary: emptySummary, created_categories: [] });

    render(<App initialRoute="import" />);
    fireEvent.change(await screen.findByLabelText("Monarch CSV files"), {
      target: { files: [file("Date,Account,Balance\n2024-01-01,Checking,100")] },
    });
    const continueBtn = await screen.findByRole("button", { name: "Continue without saving draft" });
    fireEvent.click(continueBtn);
    expect(await screen.findByText(/Continuing without saving a draft/)).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: /Confirm & next|Review balances/i }));
    const commitBtn = await screen.findByRole("button", { name: "Import history" });
    expect(commitBtn).toBeEnabled();
    fireEvent.click(commitBtn);
    await waitFor(() => expect(commitSpy).toHaveBeenCalledTimes(1));

    // Existing saved draft with 409 MUST NOT show Continue without saving draft and MUST stay blocked.
    const conflictWizard = makeWizard({
      step: "review",
      ready: false,
      preview: plan,
      draft: {
        enabled: true,
        savedSource: () => "tok",
        stamp: { id: "draft-existing", version: 2, source_token: "tok" },
        pending: false,
        error: "Conflict",
        conflict: true,
        dirty: true,
        save: vi.fn(async () => false),
        reset: vi.fn(),
      },
    });
    render(<AppProvider><ReviewStep w={conflictWizard} plan={plan} /></AppProvider>);
    expect(screen.queryByRole("button", { name: "Continue without saving draft" })).not.toBeInTheDocument();
    expect(screen.getByText("Resolve the save issue before importing.")).toBeVisible();
  });

  it("Astra M5 & M6: filters tag_id exactly, hides Session tag & structural clues on older vaults", async () => {
    // filterQuery round-trip for tag_id: and escaped quotes
    const parsedId = parseLedgerFilterQuery("tag_id:tag-Abc-123");
    expect(parsedId.tagIds).toEqual(["tag-Abc-123"]);
    expect(serializeLedgerFilterState(parsedId)).toBe("tag_id:tag-Abc-123");
    expect(buildActiveFilterChips(parsedId)[0].label).toBe("Tag ID: tag-Abc-123");

    const parsedQuoted = parseLedgerFilterQuery('tag:"batch \\"alpha\\" 2026"');
    expect(parsedQuoted.tags).toEqual(['batch "alpha" 2026']);

    // Demo commitMonarch sets session_tag_id and demoApi filters by tag_id:
    const demoInput = baseInput({
      files: [{
        name: "tx.csv",
        content: "Id,Date,Merchant,Account,Category,Amount,Notes,Tags\ntx-m5,2024-02-01,Blue Bottle,Old Checking,Dining,-8.50,,",
      }],
      session_tag: "batch-m5",
    });
    const demoPlan = await demoApi.previewMonarch(demoInput);
    expect(demoPlan.session_tag_id).toBeTruthy();

    // Legacy options hide Session tag in CategoryStep and omit structural clues
    const plan: MonarchPreview = {
      revision: "rev-m6",
      created_categories: [],
      created_tags: [],
      files: [],
      accounts: [makeAccount({ name: "123 Main St", bulk_ready: undefined })],
      categories: { Dining: 1 },
      rows: [],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: emptySummary,
    };
    render(
      <AppProvider>
        <CategoryStep
          w={makeWizard({ preview: plan, options: { accounts: [], categories: [], manual_ids: [] } })}
          plan={plan}
        />
      </AppProvider>,
    );
    expect(screen.queryByLabelText("Session tag")).not.toBeInTheDocument();
  });

  it("Astra M7: circuit-breaks after 2 consecutive provider-failure batches without firing batch 3", async () => {
    const questions: ReviewQuestion[] = Array.from({ length: 20 }, (_, i) => ({
      kind: "account" as const,
      name: `Account ${i + 1}`,
      institution: "",
      declared_type: "",
      subtype: "",
      balance: "positive" as const,
    }));
    const reviewSpy = vi.spyOn(api, "reviewMonarch")
      .mockResolvedValueOnce(attachDecisionFailures(Array(8).fill(null), 8))
      .mockResolvedValueOnce(attachDecisionFailures(Array(8).fill(null), 8))
      .mockResolvedValueOnce(Array(4).fill({ label: "checking", confidence: 0.9 }));
    const onRunComplete = vi.fn();
    const Wrapper = () => {
      const advisor = useDecisionAssist({
        revision: "rev-m7",
        providers: ["Local"],
        mode: "single",
        minimum: 0.7,
        demo: false,
      });
      return <DecisionAssist advisor={advisor} accounts questions={questions} disabled={false} onRunComplete={onRunComplete} />;
    };

    render(<Wrapper />);
    fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
    fireEvent.click(screen.getByRole("button", { name: /Classify & prefill 20 questions/i }));

    await waitFor(() => expect(screen.getByText(/The Decision provider isn't responding/)).toBeVisible());
    expect(reviewSpy).toHaveBeenCalledTimes(2);
    expect(onRunComplete).not.toHaveBeenCalled();
  });

  it("Astra L2: bounds option elements in BulkAccounts with 100 new accounts and scopes confirm to visible ready accounts", () => {
    const accounts = Array.from({ length: 100 }, (_, i) => makeAccount({
      name: `New Account ${i + 1}`,
      target: "new",
      bulk_ready: true,
    }));
    const plan: MonarchPreview = {
      revision: "rev-l2",
      created_categories: [],
      created_tags: [],
      files: [],
      accounts,
      categories: {},
      rows: [],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: emptySummary,
    };
    const onConfirmReady = vi.fn();
    const { container } = render(
      <BulkAccounts
        w={makeWizard({ preview: plan, options: { accounts: [], categories: [], manual_ids: [], saved_imports: true } })}
        plan={plan}
        onEditAccount={vi.fn()}
        onConfirmReady={onConfirmReady}
        close={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Close" })).toBeVisible();
    expect(screen.getByText(/Edits save automatically to your draft\./)).toBeVisible();
    // Without O(N^2) "Same as ..." optgroup, 25 visible rows stay well under 1000 <option> nodes.
    expect(container.querySelectorAll("option").length).toBeLessThan(1000);
    expect(container.querySelectorAll("optgroup[label='Combine with a new manual account']").length).toBe(0);

    fireEvent.change(screen.getByLabelText("Search bulk accounts"), { target: { value: "New Account 10" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm 2 visible ready accounts" }));
    expect(onConfirmReady).toHaveBeenCalledTimes(1);
    expect(onConfirmReady.mock.calls[0][0].map((a: MonarchAccount) => a.name)).toEqual(["New Account 10", "New Account 100"]);
  });

  it("Astra H1: auto-filled loan invert_balances ownership survives Files navigation and draft restore (individual & bulk)", async () => {
    const csv = "Date,Account,Balance\n2024-06-01,Auto Loan,500.00\n2024-06-01,Manual Neg Debt,300.00";
    const opts = {
      accounts: [],
      categories: [],
      manual_ids: [],
      saved_imports: true,
      decision_review: {
        revision: "dr-h1-nav",
        providers: ["Local"],
        mode: "single" as const,
        minimum: 0.7,
        demo: false,
        structural_clues: true,
      },
    };
    const buildPlan = (input: MonarchInput): MonarchPreview => {
      const makeRow = (name: string, baseBalance: number) => {
        const m = input.mappings[name];
        const inverted = m?.invert_balances ?? false;
        return makeAccount({
          name,
          target: m?.target ?? "new",
          account_type: m?.account_type ?? "other",
          asset_kind: m?.asset_kind ?? null,
          invert_balances: inverted,
          latest_balance: inverted ? -baseBalance : baseBalance,
          current_after: inverted ? -baseBalance : baseBalance,
          balances: 1,
          to: "2024-06-01",
          from: "2024-06-01",
          bulk_ready: true,
        });
      };
      return {
        revision: "rev-h1-nav",
        created_categories: [],
        created_tags: [],
        files: [{ name: "balances.csv", kind: "balances", count: 2, needs_account: false }],
        accounts: [makeRow("Auto Loan", 50000), makeRow("Manual Neg Debt", 30000)],
        categories: {},
        rows: [],
        balance_conflicts: [],
        warnings: [],
        blockers: [],
        summary: emptySummary,
      };
    };

    const previewSpy = vi.spyOn(api, "previewMonarch").mockImplementation(async (inp) => buildPlan(inp));
    vi.spyOn(api, "getMonarchOptions").mockResolvedValue(opts);
    vi.spyOn(api, "getSyncSettings").mockRejectedValue(new Error("none"));
    vi.spyOn(api, "getAiStatus").mockRejectedValue(new Error("none"));
    vi.spyOn(api, "getConnections").mockResolvedValue([]);
    let lastSavedProgress: ImportProgress | undefined;
    let lastSavedInput: MonarchInput | undefined;
    const saveDraftSpy = vi.spyOn(api, "saveMonarchDraft").mockImplementation(async (inp, progress) => {
      lastSavedInput = inp;
      lastSavedProgress = progress;
      return { id: "draft-h1", version: 1, source_token: "tok-h1" };
    });
    vi.spyOn(api, "reviewMonarch").mockResolvedValueOnce([
      { label: "loan", confidence: 0.95 },
      { label: "loan", confidence: 0.95 },
    ]);

    function NavHarness({ initialFiles }: { initialFiles: File[] }) {
      const w = useMonarch({ sample: false, initialFiles, onSaving: () => {}, onSelection: () => {} });
      return (
        <>
          <button type="button" onClick={() => w.setStep("files")}>Go Files</button>
          <button type="button" onClick={() => w.setStep("accounts")}>Go Accounts</button>
          <div data-testid="step">{w.step}</div>
          <div data-testid="loan-invert">{String(w.input.mappings["Auto Loan"]?.invert_balances)}</div>
          <div data-testid="loan-balance">{String(w.preview?.accounts.find((a) => a.name === "Auto Loan")?.latest_balance)}</div>
          <div data-testid="manual-invert">{String(w.input.mappings["Manual Neg Debt"]?.invert_balances)}</div>
          {w.step === "accounts" && w.preview && <AccountStep w={w} plan={w.preview} connect={vi.fn()} />}
        </>
      );
    }

    // (a) Navigate Accounts -> Files -> Accounts, then change Loan -> Savings (individual & bulk)
    const { unmount } = render(<AppProvider><NavHarness initialFiles={[file(csv)]} /></AppProvider>);
    await waitFor(() => expect(screen.getByTestId("step")).toHaveTextContent("accounts"));
    fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
    fireEvent.click(screen.getByRole("button", { name: /Classify & prefill/i }));
    await waitFor(() => expect(screen.getByTestId("loan-invert")).toHaveTextContent("true"));
    await waitFor(() => expect(screen.getByTestId("loan-balance")).toHaveTextContent("-50000"));

    // Navigate away (unmounts AccountStep) and back.
    fireEvent.click(screen.getByRole("button", { name: "Go Files" }));
    await waitFor(() => expect(screen.getByTestId("step")).toHaveTextContent("files"));
    fireEvent.click(screen.getByRole("button", { name: "Go Accounts" }));
    await waitFor(() => expect(screen.getByTestId("step")).toHaveTextContent("accounts"));
    expect(screen.getByRole("button", { name: "Undo auto-fill" })).toBeVisible();

    // Individual Loan -> Savings clears auto-owned invert_balances and keeps positive balance.
    fireEvent.change(screen.getByLabelText("Type for Auto Loan"), { target: { value: "savings" } });
    await waitFor(() => expect(screen.getByTestId("loan-invert")).toHaveTextContent("undefined"));
    await waitFor(() => expect(screen.getByTestId("loan-balance")).toHaveTextContent("50000"));

    // Bulk Loan -> Savings on second account also clears auto-owned invert_balances after remount.
    await waitFor(() => expect(screen.getByRole("button", { name: /Review in bulk/i })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: /Review in bulk/i }));
    fireEvent.change(screen.getByLabelText("Type for Manual Neg Debt (bulk)"), { target: { value: "savings" } });
    await waitFor(() => expect(screen.getByTestId("manual-invert")).toHaveTextContent("undefined"));
    unmount();

    // (b) Save & reopen draft: auto-filled loan clears invert_balances on Loan->Savings,
    // while explicit manual invert_balances: true is preserved.
    saveDraftSpy.mockClear();
    expect(lastSavedInput).toBeDefined();
    expect(lastSavedProgress).toBeDefined();
    const reopenedDraft = {
      draft: { id: "draft-h1-reopen", version: 2, source_token: "tok-h1-2" },
      completed: false,
      input: baseInput({
        files: [{ name: "balances.csv", content: csv }],
        mappings: {
          "Auto Loan": { target: "new", account_type: "loan", asset_kind: null, invert_balances: true },
          "Manual Neg Debt": { target: "new", account_type: "loan", asset_kind: null, invert_balances: true },
        },
      }),
      progress: {
        step: "accounts" as const,
        reviewed: {},
        automatic: [],
        remaining: 0,
        revision: "rev-h1-nav",
        account: null,
        queue: null,
        // Simulate Rust omitting None fields (invert_balances.before omitted)
        auto_filled: {
          "Auto Loan": {
            badge: { confidence: 0.95, typeLabel: "Loan", inverted: true },
            fields: {
              type: {},
              invert_balances: {},
            },
            created_mapping: true,
          },
        },
      },
    };
    const { result: hookResult } = renderHook(
      () => useMonarch({ sample: false, initialFiles: null, onSaving: () => {}, onSelection: () => {} }),
      { wrapper: ({ children }) => <AppProvider>{children}</AppProvider> },
    );
    await waitFor(() => expect(hookResult.current.options.saved_imports).toBe(true));
    act(() => {
      hookResult.current.openDraft(reopenedDraft, opts);
    });
    await waitFor(() => expect(hookResult.current.step).toBe("accounts"));
    expect(hookResult.current.autoFilled["Auto Loan"]?.fields.invert_balances).toBeDefined();

    render(
      <AppProvider>
        <AccountStep w={hookResult.current} plan={hookResult.current.preview!} connect={vi.fn()} />
      </AppProvider>,
    );
    fireEvent.change(screen.getByLabelText("Type for Auto Loan"), { target: { value: "savings" } });
    await waitFor(() => expect(hookResult.current.input.mappings["Auto Loan"]?.invert_balances).toBeUndefined());
    await waitFor(() => expect(hookResult.current.preview?.accounts.find((a) => a.name === "Auto Loan")?.latest_balance).toBe(50000));

    // Manual invert_balances: true is NOT owned by autoFilled and MUST stay true on Loan -> Savings.
    const bulkBtn = screen.getByRole("button", { name: /Review in bulk/i });
    await waitFor(() => expect(bulkBtn).toBeEnabled());
    fireEvent.click(bulkBtn);
    fireEvent.change(screen.getByLabelText("Type for Manual Neg Debt (bulk)"), { target: { value: "savings" } });
    await waitFor(() => expect(hookResult.current.input.mappings["Manual Neg Debt"]?.account_type).toBe("savings"));
    expect(hookResult.current.input.mappings["Manual Neg Debt"]?.invert_balances).toBe(true);
    expect(previewSpy).toHaveBeenCalled();
  });

  it("Astra H2: stopped and circuit-broken runs do not leak partial answers into cache on retry", async () => {
    const accounts = Array.from({ length: 10 }, (_, i) => makeAccount({ name: `Loan ${i + 1}`, account_type: "other", latest_balance: 50000 }));
    const plan: MonarchPreview = {
      revision: "rev-h2-cache",
      created_categories: [],
      created_tags: [],
      files: [],
      accounts,
      categories: {},
      rows: [],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: emptySummary,
    };
    const makeOpts = (rev: string) => ({
      accounts: [],
      categories: [],
      manual_ids: [],
      decision_review: {
        revision: rev,
        providers: ["Local"],
        mode: "single" as const,
        minimum: 0.7,
        demo: false,
        structural_clues: true,
      },
    });
    const loanBatch: ReviewAnswer[] = Array.from({ length: 8 }, () => ({ label: "loan", confidence: 0.95 }));

    // (1) Stop during batch 2 -> Retry returning only nulls must ask ALL 10 (8, 2) and apply 0 mappings.
    {
      const batch2 = deferred<(ReviewAnswer | null)[]>();
      const callSizes: number[] = [];
      vi.spyOn(api, "reviewMonarch").mockImplementation(async (_rev, qs) => {
        callSizes.push(qs.length);
        if (callSizes.length === 1) return loanBatch;
        if (callSizes.length === 2) return batch2.promise;
        return qs.map(() => null);
      });
      const live = makeLiveEdit(baseInput({ mappings: {} }), plan);
      const { unmount } = render(<LiveAccountStep live={live} plan={plan} wizardOverrides={{ options: makeOpts("rev-stop-retry") }} />);

      fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
      fireEvent.click(screen.getByRole("button", { name: /Classify & prefill 10 questions/i }));
      await waitFor(() => expect(callSizes).toEqual([8, 2]));
      fireEvent.click(screen.getByRole("button", { name: "Stop" }));
      await act(async () => {
        batch2.resolve(Array.from({ length: 2 }, () => ({ label: "loan", confidence: 0.95 })));
      });
      expect(live.getInput().mappings).toEqual({});

      // Retry: server now returns only nulls -> must re-ask all 10 (8, 2) and apply 0 mappings!
      fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
      fireEvent.click(screen.getByRole("button", { name: /Classify & prefill 10 questions/i }));
      await waitFor(() => expect(callSizes).toEqual([8, 2, 8, 2]));
      await waitFor(() => expect(screen.getByText(/Suggestions were unavailable/)).toBeVisible());
      expect(live.getInput().mappings).toEqual({});
      unmount();
    }

    // (2) Circuit-breaker after batch 1 succeeds and batches 2 & 3 fail -> Retry returning only nulls asks ALL 20 and applies 0 mappings.
    {
      const twentyAccounts = Array.from({ length: 20 }, (_, i) => makeAccount({ name: `CB ${i + 1}`, account_type: "other", latest_balance: 50000 }));
      const cbPlan: MonarchPreview = { ...plan, accounts: twentyAccounts };
      const callSizes: number[] = [];
      vi.spyOn(api, "reviewMonarch").mockImplementation(async (_rev, qs) => {
        callSizes.push(qs.length);
        if (callSizes.length === 1) return loanBatch;
        if (callSizes.length === 2 || callSizes.length === 3) {
          return attachDecisionFailures(qs.map(() => null), qs.length);
        }
        return qs.map(() => null);
      });
      const live = makeLiveEdit(baseInput({ mappings: {} }), cbPlan);
      render(<LiveAccountStep live={live} plan={cbPlan} wizardOverrides={{ options: makeOpts("rev-cb-retry") }} />);

      fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
      fireEvent.click(screen.getByRole("button", { name: /Classify & prefill 20 questions/i }));
      await waitFor(() => expect(screen.getByText(/The Decision provider isn't responding/)).toBeVisible());
      expect(callSizes).toEqual([8, 8, 4]);
      expect(live.getInput().mappings).toEqual({});

      fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
      fireEvent.click(screen.getByRole("button", { name: /Classify & prefill 20 questions/i }));
      await waitFor(() => expect(callSizes).toEqual([8, 8, 4, 8, 8, 4]));
      await waitFor(() => expect(screen.getByText(/Suggestions were unavailable/)).toBeVisible());
      expect(live.getInput().mappings).toEqual({});
    }
  });

  it("Astra M1: Undo auto-fill preserves explicit { target: 'new' } mappings and only deletes auto-created mappings", async () => {
    const ambiguous = makeAccount({
      name: "Ambiguous Loan",
      target: "new",
      suggested_id: "bank-1",
      reason: "ambiguous",
      account_type: "other",
      latest_balance: 50000,
      balances: 2,
    });
    const plan: MonarchPreview = {
      revision: "rev-m1-undo",
      created_categories: [],
      created_tags: [],
      files: [],
      accounts: [ambiguous],
      categories: {},
      rows: [],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: emptySummary,
    };
    const live = makeLiveEdit(
      baseInput({ mappings: { "Ambiguous Loan": { target: "new" } } }),
      plan,
    );
    vi.spyOn(api, "reviewMonarch").mockResolvedValueOnce([{ label: "loan", confidence: 0.96 }]);

    render(
      <LiveAccountStep
        live={live}
        plan={plan}
        wizardOverrides={{
          options: {
            accounts: [],
            categories: [],
            manual_ids: [],
            decision_review: {
              revision: "dr-m1-undo",
              providers: ["Local"],
              mode: "single",
              minimum: 0.7,
              demo: false,
              structural_clues: true,
            },
          },
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
    fireEvent.click(screen.getByRole("button", { name: /Classify & prefill/i }));
    await waitFor(() => expect(live.getInput().mappings["Ambiguous Loan"]?.account_type).toBe("loan"));
    expect(live.getAutoFilled()["Ambiguous Loan"]?.created_mapping).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Undo auto-fill" }));
    expect(live.getInput().mappings["Ambiguous Loan"]).toEqual({ target: "new" });
    expect(Object.hasOwn(live.getInput().mappings, "Ambiguous Loan")).toBe(true);
  });

  it("Astra M2: auto-fills untouched null fields from restored drafts while preserving explicit clears", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const closedLoan = makeAccount({
      name: "Closed Loan",
      account_type: "other",
      latest_balance: 75000,
      balances: 4,
      to: "2024-02-01",
      metadata: {
        institution: "Bank",
        kind: "loan",
        subtype: null,
        status: "closed",
        closed_on: "2024-02-15",
        suggested_closed_on: today >= "2024-02-15" ? "2024-02-15" : null,
        closed_label: true,
        ended_early: false,
        has_positive_balance: true,
      },
    });
    const plan: MonarchPreview = {
      revision: "rev-m2",
      created_categories: [],
      created_tags: [],
      files: [],
      accounts: [closedLoan],
      categories: {},
      rows: [],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: emptySummary,
    };
    const makeOpts = () => ({
      accounts: [],
      categories: [],
      manual_ids: [],
      decision_review: {
        revision: "dr-m2",
        providers: ["Local"],
        mode: "single" as const,
        minimum: 0.7,
        demo: false,
        structural_clues: true,
      },
    });

    // (1) Server-shaped draft with explicit JSON nulls still auto-fills invert_balances & closed_on, preserving visibility.
    {
      const live = makeLiveEdit(
        baseInput({
          mappings: {
            "Closed Loan": {
              target: "new",
              visibility: "private",
              invert_balances: null as unknown as boolean,
              closed_on: null,
            },
          },
        }),
        plan,
      );
      vi.spyOn(api, "reviewMonarch").mockResolvedValueOnce([{ label: "loan", confidence: 0.94 }]);
      const { unmount } = render(<LiveAccountStep live={live} plan={plan} wizardOverrides={{ options: makeOpts() }} />);
      fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
      fireEvent.click(screen.getByRole("button", { name: /Classify & prefill/i }));
      await waitFor(() => expect(live.getInput().mappings["Closed Loan"]).toMatchObject({
        target: "new",
        visibility: "private",
        account_type: "loan",
        invert_balances: true,
        closed_on: "2024-02-15",
      }));
      unmount();
    }

    // (2) Explicitly cleared closed_on (tracked in clearedFields) and explicit invert_balances: false are preserved.
    {
      const live = makeLiveEdit(
        baseInput({
          mappings: {
            "Closed Loan": {
              target: "new",
              visibility: "private",
              invert_balances: false,
              closed_on: null,
            },
          },
        }),
        plan,
        {},
        { "Closed Loan": ["closed_on"] },
      );
      vi.spyOn(api, "reviewMonarch").mockResolvedValueOnce([{ label: "loan", confidence: 0.94 }]);
      render(<LiveAccountStep live={live} plan={plan} wizardOverrides={{ options: makeOpts() }} />);
      fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
      fireEvent.click(screen.getByRole("button", { name: /Classify & prefill/i }));
      await waitFor(() => expect(live.getInput().mappings["Closed Loan"]?.account_type).toBe("loan"));
      expect(live.getInput().mappings["Closed Loan"]?.invert_balances).toBe(false);
      expect(live.getInput().mappings["Closed Loan"]?.closed_on).toBeNull();
    }
  });

  it("Astra M3: closing-date shortcut button requires server-authorized suggested_closed_on", () => {
    const combined = makeAccount({
      name: "Combined Closed",
      target: "new",
      account_type: "checking",
      balances: 5,
      to: "2024-06-01",
      metadata: {
        institution: "Bank",
        kind: "checking",
        subtype: null,
        status: "closed",
        closed_on: "2024-01-15",
        suggested_closed_on: null,
        closed_label: true,
        ended_early: false,
      },
    });
    const plan: MonarchPreview = {
      revision: "rev-m3-btn",
      created_categories: [],
      created_tags: [],
      files: [],
      accounts: [combined],
      categories: {},
      rows: [],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: emptySummary,
    };
    const live = makeLiveEdit(baseInput({ mappings: {} }), plan);
    render(<LiveAccountStep live={live} plan={plan} wizardOverrides={{}} />);
    expect(screen.getByText(/Marked closed in the export/)).toBeVisible();
    expect(screen.getByText(/2024-01-15/)).toBeVisible();
    expect(screen.queryByRole("button", { name: /Use 2024-01-15/i })).not.toBeInTheDocument();
    expect(live.getInput().mappings["Combined Closed"]?.closed_on).toBeUndefined();
  });

  it("Astra M5: filterQuery round-trips escaped quotes/backslashes and demoApi matches tags exactly", async () => {
    for (const raw of [
      'tag:"batch \\"alpha\\" 2026"',
      'tag:"path\\\\name"',
      '-tag:"batch \\"alpha\\" 2026"',
    ]) {
      const parsed = parseLedgerFilterQuery(raw);
      const serialized = serializeLedgerFilterState(parsed);
      expect(parseLedgerFilterQuery(serialized)).toEqual(parsed);
      expect(serialized).toBe(raw);
    }

    const tags = await demoApi.getTags();
    const tag1 = tags.find((t) => t.name === "batch-1") ?? await demoApi.createTag("batch-1", "#111111");
    const tag10 = tags.find((t) => t.name === "batch-10") ?? await demoApi.createTag("batch-10", "#222222");
    const accts = await demoApi.getAccounts();
    const acct = accts[0];
    const tx1 = await demoApi.createTransaction({
      account_id: acct.id,
      posted_date: "2026-01-05",
      amount_cents: -1000,
      merchant_name: "Exact Tag One",
      raw_name: "Exact Tag One",
      category_id: null,
      notes: "",
      is_reviewed: true,
      tag_ids: [tag1.id],
    });
    const tx10 = await demoApi.createTransaction({
      account_id: acct.id,
      posted_date: "2026-01-06",
      amount_cents: -2000,
      merchant_name: "Exact Tag Ten",
      raw_name: "Exact Tag Ten",
      category_id: null,
      notes: "",
      is_reviewed: true,
      tag_ids: [tag10.id],
    });
    const matched = await demoApi.getTransactions({ q: "tag:batch-1" });
    expect(matched.some((t) => t.id === tx1.id)).toBe(true);
    expect(matched.some((t) => t.id === tx10.id)).toBe(false);
  });

  it("Astra L2: BulkAccounts discloses multi-page confirm scope and conditional autosave copy", () => {
    const accounts = Array.from({ length: 30 }, (_, i) => makeAccount({
      name: `Ready ${i + 1}`,
      target: "new",
      bulk_ready: true,
    }));
    const plan: MonarchPreview = {
      revision: "rev-l2-pages",
      created_categories: [],
      created_tags: [],
      files: [],
      accounts,
      categories: {},
      rows: [],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: emptySummary,
    };
    const onConfirmReady = vi.fn();
    const { container, rerender } = render(
      <BulkAccounts
        w={makeWizard({ preview: plan, draftOptOut: true, options: { accounts: [], categories: [], manual_ids: [], saved_imports: true } })}
        plan={plan}
        onEditAccount={vi.fn()}
        onConfirmReady={onConfirmReady}
        close={vi.fn()}
      />,
    );
    expect(container.querySelectorAll(".bulk-account-row")).toHaveLength(25);
    expect(screen.queryByText(/Edits save automatically to your draft\./)).not.toBeInTheDocument();
    expect(screen.getByText(/Draft saving is off — edits stay in this session until you import\./)).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Confirm all 30 matching ready accounts across 2 pages" }));
    expect(onConfirmReady).toHaveBeenCalledTimes(1);
    expect(onConfirmReady.mock.calls[0][0].map((a: MonarchAccount) => a.name)).toEqual(accounts.map((a) => a.name));

    rerender(
      <BulkAccounts
        w={makeWizard({ preview: plan, previewOnly: true, options: { accounts: [], categories: [], manual_ids: [], saved_imports: true } })}
        plan={plan}
        onEditAccount={vi.fn()}
        onConfirmReady={onConfirmReady}
        close={vi.fn()}
      />,
    );
    expect(screen.queryByText(/Edits save automatically to your draft\./)).not.toBeInTheDocument();
    expect(screen.getByText(/Preview only — edits won’t be saved to a draft\./)).toBeVisible();
  });

  it("Astra R3: preserves auto-fill ownership across bank comparison attach/resumeFiles (cancel and link)", async () => {
    const manualAcct = {
      id: "acct-manual-1",
      external_id: null,
      name: "Joint Checking",
      institution_name: "Manual",
      account_type: "checking" as const,
      account_subtype: null,
      visibility: "shared" as const,
      owner_user_id: "user-alex",
      currency: "USD",
      current_balance_cents: 100000,
      available_balance_cents: null,
      is_manual: true,
      is_hidden: false,
      connection_id: null,
      mask: null,
      created_at: "2024-01-01",
      updated_at: "2024-01-01",
    };
    const bankAcct = {
      ...manualAcct,
      id: "acct-bank-1",
      institution_name: "Chase",
      is_manual: false,
      connection_id: "conn-1",
      mask: "1234",
    };
    const makePreviewFor = (input: MonarchInput): MonarchPreview => {
      const loanMapping = input.mappings["Car Balance"];
      const inverted = loanMapping?.invert_balances === true;
      return {
        revision: `rev-${loanMapping?.account_type ?? "other"}-${inverted ? "inv" : "pos"}`,
        created_categories: [],
        created_tags: [],
        files: [{ name: "export.csv", kind: "balances", count: 1, needs_account: false }],
        accounts: [
          makeAccount({
            name: "Car Balance",
            target: loanMapping?.target ?? "new",
            account_type: loanMapping?.account_type ?? "other",
            invert_balances: inverted,
            latest_balance: inverted ? -50000 : 50000,
            current_after: inverted ? -50000 : 50000,
          }),
        ],
        categories: {},
        rows: [],
        balance_conflicts: [],
        warnings: [],
        blockers: [],
        summary: emptySummary,
      };
    };

    vi.spyOn(api, "getMonarchOptions").mockResolvedValue({
      accounts: [manualAcct, bankAcct],
      categories: [],
      manual_ids: [manualAcct.id],
      saved_imports: false,
      session_tags: true,
    });
    vi.spyOn(api, "getSyncSettings").mockResolvedValue(null as never);
    vi.spyOn(api, "getAiStatus").mockResolvedValue({ local_only_mode: true } as never);
    vi.spyOn(api, "getConnections").mockResolvedValue([]);
    vi.spyOn(api, "previewMonarch").mockImplementation(async (input) => makePreviewFor(input));
    vi.spyOn(api, "commitMonarch").mockResolvedValue({ summary: emptySummary, created_categories: [] });

    const Harness = () => {
      const w = useMonarch({
        sample: false,
        initialFiles: null,
        onSaving: vi.fn(),
        onSelection: vi.fn(),
      });
      return (
        <div>
          <button onClick={() => w.paste("Date,Account,Balance\n2024-06-01,Car Balance,500")}>Load</button>
          <button onClick={() => {
            w.setAutoFilled({
              "Car Balance": {
                badge: { confidence: 0.95, typeLabel: "Loan", inverted: true },
                fields: {
                  type: { beforeType: undefined, beforeAsset: undefined },
                  invert_balances: { before: undefined },
                },
                created_mapping: true,
              },
            });
            w.edit({ mappings: { "Car Balance": { target: "new", account_type: "loan", asset_kind: null, invert_balances: true } } });
          }}>SeedAutoFill</button>
          <button onClick={() => w.attach(manualAcct.id, bankAcct.id)}>Compare</button>
          <button onClick={() => void w.commit()}>CommitLink</button>
          <button onClick={() => w.resumeFiles()}>Resume</button>
          <span data-testid="invert-state">{String(w.input.mappings["Car Balance"]?.invert_balances)}</span>
          <span data-testid="balance-state">{String(w.preview?.accounts[0]?.current_after)}</span>
          {w.step === "accounts" && w.preview && <AccountStep w={w} plan={w.preview} connect={vi.fn()} />}
        </div>
      );
    };

    render(<AppProvider><Harness /></AppProvider>);
    fireEvent.click(screen.getByText("Load"));
    await waitFor(() => expect(screen.getByTestId("balance-state")).toHaveTextContent("50000"));
    fireEvent.click(screen.getByText("SeedAutoFill"));
    await waitFor(() => expect(screen.getByTestId("invert-state")).toHaveTextContent("true"));

    // Path 1: Compare before linking -> Cancel merge -> resumeFiles preserves ownership.
    fireEvent.click(screen.getByText("Compare"));
    await waitFor(() => expect(screen.getByTestId("invert-state")).toHaveTextContent("undefined"));
    fireEvent.click(screen.getByText("Resume"));
    await waitFor(() => expect(screen.getByTestId("invert-state")).toHaveTextContent("true"));

    // Path 2: Compare before linking -> Commit link -> resumeFiles ALSO preserves ownership.
    fireEvent.click(screen.getByText("Compare"));
    await waitFor(() => expect(screen.getByTestId("invert-state")).toHaveTextContent("undefined"));
    fireEvent.click(screen.getByText("CommitLink"));
    await waitFor(() => expect(api.commitMonarch).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByText("Resume"));
    await waitFor(() => expect(screen.getByTestId("invert-state")).toHaveTextContent("true"));

    // Changing Loan -> Savings after returning clears auto-owned invert_balances so balance stays +$500.
    fireEvent.change(screen.getByLabelText("Type for Car Balance"), { target: { value: "savings" } });
    await waitFor(() => expect(screen.getByTestId("invert-state")).toHaveTextContent("undefined"));
    await waitFor(() => expect(screen.getByTestId("balance-state")).toHaveTextContent("50000"));
  });

  it("Astra R3: Undo deletes restored auto-created mappings with default boolean flags, cleanup copy hides autosave, and 'constructor' account name is safe", async () => {
    const plan: MonarchPreview = {
      revision: "rev-r3",
      created_categories: [],
      created_tags: [],
      files: [{ name: "export.csv", kind: "balances", count: 2, needs_account: false }],
      accounts: [
        makeAccount({
          name: "Restored Auto",
          target: "new",
          account_type: "loan",
          invert_balances: true,
        }),
        makeAccount({
          name: "constructor",
          target: "new",
          account_type: "other",
          balances: 5,
          latest_balance: 0,
          metadata: {
            institution: null,
            kind: null,
            subtype: null,
            status: "closed",
            closed_on: "2024-06-01",
            suggested_closed_on: "2024-06-01",
            closed_label: true,
            ended_early: false,
          },
        }),
      ],
      categories: {},
      rows: [],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: emptySummary,
    };

    const reviewSpy = vi.spyOn(api, "reviewMonarch").mockResolvedValue([
      { label: "savings", confidence: 0.94 },
    ]);

    const live = makeLiveEdit(
      baseInput({
        mappings: {
          // Restored from Rust with default boolean flags serialized.
          "Restored Auto": {
            target: "new",
            account_type: "loan",
            invert_balances: true,
            skip_balances: false,
            replace_imported_balances: false,
          },
        },
      }),
      plan,
      {
        "Restored Auto": {
          badge: { confidence: 0.95, typeLabel: "Loan", inverted: true },
          fields: {
            type: { beforeType: undefined, beforeAsset: undefined },
            invert_balances: { before: undefined },
          },
          created_mapping: true,
        },
      },
    );

    render(
      <AppProvider>
        <LiveAccountStep
          live={live}
          plan={plan}
          wizardOverrides={{
            autosaveActive: false,
            options: {
              accounts: [],
              categories: [],
              manual_ids: [],
              saved_imports: true,
              decision_review: {
                revision: "rev-r3-dec",
                providers: ["Local"],
                mode: "single",
                minimum: 0.7,
                demo: false,
                structural_clues: true,
              },
            },
          }}
        />
      </AppProvider>,
    );

    // Reopened cleanup copy (saved_imports: true, autosaveActive: false) must NOT promise autosave in BulkAccounts.
    fireEvent.click(screen.getByRole("button", { name: /Review in bulk/i }));
    expect(screen.queryByText(/Edits save automatically to your draft\./)).not.toBeInTheDocument();
    expect(screen.getByText(/Draft saving is off — edits stay in this session until you import\./)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    // Undo auto-fill must delete restored auto-created mapping even with skip_balances: false / replace_imported_balances: false.
    fireEvent.click(screen.getByRole("button", { name: "Undo auto-fill" }));
    expect(Object.hasOwn(live.getInput().mappings, "Restored Auto")).toBe(false);

    // Account named "constructor" must classify without throwing TypeError on clearedFields lookup.
    fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
    fireEvent.click(screen.getByRole("button", { name: /Classify & prefill/i }));
    await waitFor(() => expect(reviewSpy).toHaveBeenCalled());
    await waitFor(() => expect(live.getInput().mappings["constructor"]?.closed_on).toBe("2024-06-01"));
  });

  it("Astra R4: BulkAccounts supports inline balance-sign editing and preserves __proto__ account mappings", async () => {
    const protoName = "__proto__";
    const plan: MonarchPreview = {
      revision: "rev-r4",
      created_categories: [],
      created_tags: [],
      files: [{ name: "export.csv", kind: "balances", count: 2, needs_account: false }],
      accounts: [
        makeAccount({
          name: "Car Loan",
          target: "new",
          account_type: "loan",
          balances: 5,
          latest_balance: 1500000,
          invert_balances: false,
        }),
        makeAccount({
          name: protoName,
          target: "new",
          account_type: "other",
          balances: 3,
          latest_balance: 50000,
        }),
      ],
      categories: {},
      rows: [],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: emptySummary,
    };

    const reviewSpy = vi.spyOn(api, "reviewMonarch").mockImplementation(async (_consent, qs) =>
      qs.map(() => ({ label: "loan", confidence: 0.94 })),
    );

    const live = makeLiveEdit(baseInput(), plan);
    render(
      <AppProvider>
        <LiveAccountStep
          live={live}
          plan={plan}
          wizardOverrides={{
            autosaveActive: true,
            options: {
              accounts: [],
              categories: [],
              manual_ids: [],
              saved_imports: true,
              decision_review: {
                revision: "rev-r4-dec",
                providers: ["Local"],
                mode: "single",
                minimum: 0.7,
                demo: false,
                structural_clues: true,
              },
            },
          }}
        />
      </AppProvider>,
    );

    // Inline balance-sign toggle in BulkAccounts edits invert_balances through onEditAccount.
    fireEvent.click(screen.getByRole("button", { name: /Review in bulk/i }));
    const signBox = screen.getByLabelText("Reverse balances for Car Loan (bulk)") as HTMLInputElement;
    expect(signBox.checked).toBe(false);
    fireEvent.click(signBox);
    expect(live.getInput().mappings["Car Loan"]?.invert_balances).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    // Account literally named "__proto__" retains own-property mapping & auto-fill ownership in JSON serialization.
    fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
    fireEvent.click(screen.getByRole("button", { name: /Classify & prefill/i }));
    await waitFor(() => expect(reviewSpy).toHaveBeenCalled());
    await waitFor(() => expect(Object.hasOwn(live.getInput().mappings, protoName)).toBe(true));
    expect(JSON.stringify(live.getInput().mappings)).toContain('"__proto__":');
    expect(Object.hasOwn(live.getAutoFilled(), protoName)).toBe(true);
    expect(JSON.stringify(live.getAutoFilled())).toContain('"__proto__":');

    // Undo cleanly removes the auto-created "__proto__" mapping.
    fireEvent.click(screen.getByRole("button", { name: "Undo auto-fill" }));
    expect(Object.hasOwn(live.getInput().mappings, protoName)).toBe(false);
  });

  it("Astra R7: removing a source file clears auto-filled closing dates while preserving manual closing dates", async () => {
    const previewInputs: MonarchInput[] = [];
    vi.spyOn(api, "getMonarchOptions").mockResolvedValue({
      accounts: [],
      categories: [],
      manual_ids: [],
      saved_imports: false,
      session_tags: true,
    });
    vi.spyOn(api, "getSyncSettings").mockResolvedValue(null as never);
    vi.spyOn(api, "getAiStatus").mockResolvedValue({ local_only_mode: true } as never);
    vi.spyOn(api, "getConnections").mockResolvedValue([]);
    vi.spyOn(api, "previewMonarch").mockImplementation(async (input) => {
      previewInputs.push(JSON.parse(JSON.stringify(input)));
      const hasClosureFile = input.files.some((f) => f.name === "closure.csv");
      return {
        revision: `rev-${previewInputs.length}`,
        created_categories: [],
        created_tags: [],
        files: input.files.map((f) => ({ name: f.name, kind: "balances" as const, count: 1, needs_account: false })),
        accounts: [
          makeAccount({
            name: "Auto Closed Checking",
            target: "new",
            account_type: "checking",
            closed_on: input.mappings["Auto Closed Checking"]?.closed_on ?? null,
            latest_balance: 50000,
            current_after: input.mappings["Auto Closed Checking"]?.closed_on ? 0 : 50000,
            metadata: {
              institution: null,
              kind: null,
              subtype: null,
              status: hasClosureFile ? "closed" : "unknown",
              closed_on: hasClosureFile ? "2024-03-01" : null,
              suggested_closed_on: hasClosureFile ? "2024-03-01" : null,
              closed_label: false,
              ended_early: false,
            },
          }),
          makeAccount({
            name: "Manual Closed Checking",
            target: "new",
            account_type: "checking",
            closed_on: input.mappings["Manual Closed Checking"]?.closed_on ?? null,
            latest_balance: 50000,
            current_after: input.mappings["Manual Closed Checking"]?.closed_on ? 0 : 50000,
          }),
        ],
        categories: {},
        rows: [],
        balance_conflicts: [],
        warnings: [],
        blockers: [],
        summary: emptySummary,
      };
    });

    const Harness = () => {
      const w = useMonarch({
        sample: false,
        initialFiles: null,
        onSaving: vi.fn(),
        onSelection: vi.fn(),
      });
      return (
        <div>
          <button onClick={() => w.changeFiles([
            { name: "balances.csv", content: "Date,Account,Balance\n2024-02-01,Auto Closed Checking,500" },
            { name: "closure.csv", content: "Date,Account,Account Status,Closed Date,Balance\n2024-02-01,Auto Closed Checking,closed,2024-03-01,500" },
          ])}>LoadTwo</button>
          <button onClick={() => {
            w.setAutoFilled({
              "Auto Closed Checking": {
                badge: { confidence: 0, closedOn: "2024-03-01" },
                fields: { closed_on: { before: undefined } },
                created_mapping: true,
              },
            });
            w.edit({
              mappings: {
                "Auto Closed Checking": { target: "new", closed_on: "2024-03-01" },
                "Manual Closed Checking": { target: "new", closed_on: "2024-03-15" },
              },
            });
          }}>ApplyBoth</button>
          <button onClick={() => w.changeFiles([w.input.files[0]])}>RemoveSecond</button>
          <span data-testid="auto-close">{String(w.input.mappings["Auto Closed Checking"]?.closed_on)}</span>
          <span data-testid="manual-close">{String(w.input.mappings["Manual Closed Checking"]?.closed_on)}</span>
        </div>
      );
    };

    render(<AppProvider><Harness /></AppProvider>);
    fireEvent.click(screen.getByText("LoadTwo"));
    await waitFor(() => expect(previewInputs.length).toBeGreaterThanOrEqual(1));
    fireEvent.click(screen.getByText("ApplyBoth"));
    await waitFor(() => expect(screen.getByTestId("auto-close")).toHaveTextContent("2024-03-01"));
    expect(screen.getByTestId("manual-close")).toHaveTextContent("2024-03-15");

    // Removing closure.csv must strip the auto-filled closing date before the refreshed preview request,
    // while preserving the manually entered closing date on Manual Closed Checking.
    const beforeRemove = previewInputs.length;
    fireEvent.click(screen.getByText("RemoveSecond"));
    await waitFor(() => expect(previewInputs.length).toBeGreaterThan(beforeRemove));
    const refreshedInput = previewInputs[previewInputs.length - 1];
    expect(refreshedInput.mappings["Auto Closed Checking"]).toBeUndefined();
    expect(refreshedInput.mappings["Manual Closed Checking"]?.closed_on).toBe("2024-03-15");
    expect(screen.getByTestId("auto-close")).toHaveTextContent("undefined");
    expect(screen.getByTestId("manual-close")).toHaveTextContent("2024-03-15");
  });

  it("Astra R8: pending classification skips primary account when an alias is uncombined before refreshed preview", async () => {
    const plan: MonarchPreview = {
      revision: "rev-r8",
      created_categories: [],
      created_tags: [],
      files: [{ name: "export.csv", kind: "balances", count: 2, needs_account: false }],
      accounts: [
        makeAccount({
          name: "Primary Checking",
          target: "new",
          account_type: "other",
          balances: 5,
          from: "2023-01-01",
          to: "2024-02-01",
          latest_balance: 50000,
          current_after: 50000,
          metadata: {
            institution: null,
            kind: null,
            subtype: null,
            status: "unknown",
            closed_on: null,
            suggested_closed_on: "2024-03-01",
            closed_label: true,
            ended_early: false,
          },
        }),
        makeAccount({
          name: "Closed Alias",
          target: "source:Primary Checking",
          account_type: "other",
          balances: 2,
          latest_balance: 50000,
          current_after: 50000,
          metadata: {
            institution: null,
            kind: null,
            subtype: null,
            status: "closed",
            closed_on: "2024-03-01",
            suggested_closed_on: null,
            closed_label: true,
            ended_early: false,
          },
        }),
      ],
      categories: {},
      rows: [],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: emptySummary,
    };

    let resolveClassify!: (value: Array<{ label: string; confidence: number } | null>) => void;
    const reviewSpy = vi.spyOn(api, "reviewMonarch").mockImplementation(
      () => new Promise((resolve) => { resolveClassify = resolve; }),
    );

    const live = makeLiveEdit(
      baseInput({
        mappings: {
          "Closed Alias": { target: "source:Primary Checking" },
        },
      }),
      plan,
    );

    render(
      <AppProvider>
        <LiveAccountStep
          live={live}
          plan={plan}
          wizardOverrides={{
            options: {
              accounts: [],
              categories: [],
              manual_ids: [],
              saved_imports: true,
              decision_review: {
                revision: "rev-r8-dec",
                providers: ["Local"],
                mode: "single",
                minimum: 0.7,
                demo: false,
                structural_clues: true,
              },
            },
          }}
        />
      </AppProvider>,
    );

    // Start classification while Closed Alias is combined into Primary Checking.
    fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
    fireEvent.click(screen.getByRole("button", { name: /Classify & prefill/i }));
    await waitFor(() => expect(reviewSpy).toHaveBeenCalledTimes(1));

    // Before refreshed preview returns, uncombine Closed Alias by changing it to Skip via BulkAccounts.
    fireEvent.click(screen.getByRole("button", { name: /Review in bulk/i }));
    fireEvent.change(screen.getByLabelText("Destination for Closed Alias (bulk)"), { target: { value: "skip" } });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(live.getInput().mappings["Closed Alias"]?.target).toBe("skip");

    // Resolve deferred classification against the stale preview that still has suggested_closed_on.
    resolveClassify([
      { label: "checking", confidence: 0.95 },
      { label: "closed", confidence: 0.95 },
    ]);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument());

    // Primary Checking must NOT receive the stale closing date.
    expect(live.getInput().mappings["Primary Checking"]).toBeUndefined();
    expect(live.getAutoFilled()["Primary Checking"]).toBeUndefined();
  });

  it("Astra R9: chained aliases (C -> B -> A) and alias skip_balances changes invalidate closing dates both during and after auto-fill", async () => {
    const makeChainPlan = (): MonarchPreview => ({
      revision: "rev-r9",
      created_categories: [],
      created_tags: [],
      files: [{ name: "export.csv", kind: "balances", count: 3, needs_account: false }],
      accounts: [
        makeAccount({
          name: "Root Checking",
          target: "new",
          account_type: "other",
          balances: 5,
          from: "2023-01-01",
          to: "2024-02-01",
          latest_balance: 0,
          current_after: 0,
          metadata: {
            institution: null,
            kind: null,
            subtype: null,
            status: "unknown",
            closed_on: null,
            suggested_closed_on: "2024-03-01",
            closed_label: true,
            ended_early: false,
          },
        }),
        makeAccount({
          name: "Middle Alias",
          target: "source:Root Checking",
          account_type: "other",
          transactions: 3,
          balances: 2,
          skip_balances: true,
          latest_balance: 50000,
          current_after: 50000,
        }),
        makeAccount({
          name: "Leaf Alias",
          target: "source:Middle Alias",
          account_type: "other",
          balances: 2,
          latest_balance: 0,
          current_after: 0,
          metadata: {
            institution: null,
            kind: null,
            subtype: null,
            status: "closed",
            closed_on: "2024-03-01",
            suggested_closed_on: null,
            closed_label: true,
            ended_early: false,
          },
        }),
      ],
      categories: {},
      rows: [],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: emptySummary,
    });

    // Subcase 1: Chained alias C -> B -> A skipped while classification is pending.
    {
      let resolveClassify!: (value: Array<{ label: string; confidence: number } | null>) => void;
      const reviewSpy = vi.spyOn(api, "reviewMonarch").mockImplementation(
        () => new Promise((resolve) => { resolveClassify = resolve; }),
      );
      const plan = makeChainPlan();
      const live = makeLiveEdit(
        baseInput({
          mappings: {
            "Middle Alias": { target: "source:Root Checking", skip_balances: true },
            "Leaf Alias": { target: "source:Middle Alias" },
          },
        }),
        plan,
      );
      const { unmount } = render(
        <AppProvider>
          <LiveAccountStep
            live={live}
            plan={plan}
            wizardOverrides={{
              options: {
                accounts: [],
                categories: [],
                manual_ids: [],
                saved_imports: true,
                decision_review: {
                  revision: "rev-r9-1",
                  providers: ["Local"],
                  mode: "single",
                  minimum: 0.7,
                  demo: false,
                  structural_clues: true,
                },
              },
            }}
          />
        </AppProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
      fireEvent.click(screen.getByRole("button", { name: /Classify & prefill/i }));
      await waitFor(() => expect(reviewSpy).toHaveBeenCalledTimes(1));

      // Skip Leaf Alias (chained C -> B -> A) while classification is pending.
      fireEvent.click(screen.getByRole("button", { name: /Review in bulk/i }));
      fireEvent.change(screen.getByLabelText("Destination for Leaf Alias (bulk)"), { target: { value: "skip" } });
      fireEvent.click(screen.getByRole("button", { name: "Close" }));

      resolveClassify([
        { label: "checking", confidence: 0.95 },
        { label: "closed", confidence: 0.95 },
      ]);
      await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument());
      expect(live.getInput().mappings["Root Checking"]).toBeUndefined();
      unmount();
    }

    // Subcase 2: Post-auto-fill skip of chained Leaf Alias clears Root Checking's auto-filled closing date.
    {
      const plan = makeChainPlan();
      const live = makeLiveEdit(
        baseInput({
          mappings: {
            "Root Checking": { target: "new", closed_on: "2024-03-01" },
            "Middle Alias": { target: "source:Root Checking", skip_balances: true },
            "Leaf Alias": { target: "source:Middle Alias" },
          },
        }),
        plan,
        {
          "Root Checking": {
            badge: { confidence: 0.95, closedOn: "2024-03-01" },
            fields: { closed_on: { before: undefined } },
            created_mapping: true,
          },
        },
      );
      const { unmount } = render(
        <AppProvider>
          <LiveAccountStep live={live} plan={plan} wizardOverrides={{}} />
        </AppProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: /Review in bulk/i }));
      fireEvent.change(screen.getByLabelText("Destination for Leaf Alias (bulk)"), { target: { value: "skip" } });
      expect(live.getInput().mappings["Root Checking"]).toBeUndefined();
      expect(live.getAutoFilled()["Root Checking"]).toBeUndefined();
      unmount();
    }

    // Subcase 3: Re-enabling an alias's excluded balances (skip_balances: false) invalidates Root Checking's closing date
    // both during pending classification and after auto-fill completed.
    {
      let resolveClassify!: (value: Array<{ label: string; confidence: number } | null>) => void;
      vi.spyOn(api, "reviewMonarch").mockImplementation(
        () => new Promise((resolve) => { resolveClassify = resolve; }),
      );
      const plan = makeChainPlan();
      const live = makeLiveEdit(
        baseInput({
          mappings: {
            "Middle Alias": { target: "source:Root Checking", skip_balances: true },
          },
        }),
        plan,
      );
      const { unmount } = render(
        <AppProvider>
          <LiveAccountStep
            live={live}
            plan={plan}
            wizardOverrides={{
              currentAccount: "Middle Alias",
              options: {
                accounts: [],
                categories: [],
                manual_ids: [],
                saved_imports: true,
                decision_review: {
                  revision: "rev-r9-3",
                  providers: ["Local"],
                  mode: "single",
                  minimum: 0.7,
                  demo: false,
                  structural_clues: true,
                },
              },
            }}
          />
        </AppProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
      fireEvent.click(screen.getByRole("button", { name: /Classify & prefill/i }));
      await waitFor(() => expect(screen.getByRole("button", { name: "Stop" })).toBeVisible());

      // Toggle "Include balance history for Middle Alias" on (re-enabling nonzero balances) while pending.
      fireEvent.click(screen.getByLabelText("Include balance history for Middle Alias"));
      expect(live.getInput().mappings["Middle Alias"]?.skip_balances).toBe(false);

      resolveClassify([
        { label: "checking", confidence: 0.95 },
        { label: "closed", confidence: 0.95 },
      ]);
      await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument());
      expect(live.getInput().mappings["Root Checking"]).toBeUndefined();
      unmount();
    }

    {
      const plan = makeChainPlan();
      const live = makeLiveEdit(
        baseInput({
          mappings: {
            "Root Checking": { target: "new", closed_on: "2024-03-01" },
            "Middle Alias": { target: "source:Root Checking", skip_balances: true },
          },
        }),
        plan,
        {
          "Root Checking": {
            badge: { confidence: 0.95, closedOn: "2024-03-01" },
            fields: { closed_on: { before: undefined } },
            created_mapping: true,
          },
        },
      );
      render(
        <AppProvider>
          <LiveAccountStep live={live} plan={plan} wizardOverrides={{ currentAccount: "Middle Alias" }} />
        </AppProvider>,
      );
      fireEvent.click(screen.getByLabelText("Include balance history for Middle Alias"));
      expect(live.getInput().mappings["Root Checking"]).toBeUndefined();
      expect(live.getAutoFilled()["Root Checking"]).toBeUndefined();
    }
  });

  it("Astra R10: normalized case/whitespace alias targets (source:Closed Checking -> CLOSED CHECKING) invalidate closing dates both during and after auto-fill", async () => {
    const makeNormalizedPlan = (): MonarchPreview => ({
      revision: "rev-r10",
      created_categories: [],
      created_tags: [],
      files: [{ name: "export.csv", kind: "balances", count: 2, needs_account: false }],
      accounts: [
        makeAccount({
          name: "CLOSED  CHECKING",
          target: "new",
          account_type: "other",
          balances: 5,
          from: "2023-01-01",
          to: "2024-02-01",
          latest_balance: 50000,
          current_after: 50000,
          metadata: {
            institution: null,
            kind: null,
            subtype: null,
            status: "unknown",
            closed_on: null,
            suggested_closed_on: "2024-03-01",
            closed_label: true,
            ended_early: false,
          },
        }),
        makeAccount({
          name: "Alias Row",
          target: "source:Closed Checking",
          account_type: "other",
          balances: 2,
          latest_balance: 50000,
          current_after: 50000,
        }),
      ],
      categories: {},
      rows: [],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: emptySummary,
    });

    // Pending classification: skipping Alias Row pointing via case/whitespace-different "source:Closed Checking"
    // must skip CLOSED  CHECKING.
    {
      let resolveClassify!: (value: Array<{ label: string; confidence: number } | null>) => void;
      vi.spyOn(api, "reviewMonarch").mockImplementation(
        () => new Promise((resolve) => { resolveClassify = resolve; }),
      );
      const plan = makeNormalizedPlan();
      const live = makeLiveEdit(
        baseInput({
          mappings: {
            "Alias Row": { target: "source:Closed Checking" },
          },
        }),
        plan,
      );
      const { unmount } = render(
        <AppProvider>
          <LiveAccountStep
            live={live}
            plan={plan}
            wizardOverrides={{
              options: {
                accounts: [],
                categories: [],
                manual_ids: [],
                saved_imports: true,
                decision_review: {
                  revision: "rev-r10-dec",
                  providers: ["Local"],
                  mode: "single",
                  minimum: 0.7,
                  demo: false,
                  structural_clues: true,
                },
              },
            }}
          />
        </AppProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
      fireEvent.click(screen.getByRole("button", { name: /Classify & prefill/i }));
      await waitFor(() => expect(screen.getByRole("button", { name: "Stop" })).toBeVisible());

      fireEvent.click(screen.getByRole("button", { name: /Review in bulk/i }));
      fireEvent.change(screen.getByLabelText("Destination for Alias Row (bulk)"), { target: { value: "skip" } });
      fireEvent.click(screen.getByRole("button", { name: "Close" }));

      resolveClassify([
        { label: "checking", confidence: 0.95 },
        { label: "closed", confidence: 0.95 },
      ]);
      await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument());
      expect(live.getInput().mappings["CLOSED  CHECKING"]).toBeUndefined();
      unmount();
    }

    // Post-auto-fill: skipping Alias Row clears CLOSED  CHECKING's auto-filled closing date.
    {
      const plan = makeNormalizedPlan();
      const live = makeLiveEdit(
        baseInput({
          mappings: {
            "CLOSED  CHECKING": { target: "new", closed_on: "2024-03-01" },
            "Alias Row": { target: "source:Closed Checking" },
          },
        }),
        plan,
        {
          "CLOSED  CHECKING": {
            badge: { confidence: 0.95, closedOn: "2024-03-01" },
            fields: { closed_on: { before: undefined } },
            created_mapping: true,
          },
        },
      );
      render(
        <AppProvider>
          <LiveAccountStep live={live} plan={plan} wizardOverrides={{}} />
        </AppProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: /Review in bulk/i }));
      fireEvent.change(screen.getByLabelText("Destination for Alias Row (bulk)"), { target: { value: "skip" } });
      expect(live.getInput().mappings["CLOSED  CHECKING"]).toBeUndefined();
      expect(live.getAutoFilled()["CLOSED  CHECKING"]).toBeUndefined();
    }
  });

  it("Astra R11: auto-fills alias-supplied explicit closing date on primary and displays canonical root for chained aliases across AccountStep, BulkAccounts, and ReviewStep", async () => {
    const unrelatedBank = {
      id: "acct-bank-unrelated",
      external_id: "ext-1",
      name: "Unrelated Bank",
      institution_name: "Bank",
      account_type: "checking" as const,
      account_subtype: null,
      visibility: "shared" as const,
      owner_user_id: "user-alex",
      currency: "USD",
      current_balance_cents: 10000,
      available_balance_cents: null,
      is_manual: false,
      is_hidden: false,
      connection_id: "conn-1",
      mask: "9999",
      created_at: "2024-01-01",
      updated_at: "2024-01-01",
    };

    const plan: MonarchPreview = {
      revision: "rev-r11",
      created_categories: [],
      created_tags: [],
      files: [{ name: "export.csv", kind: "balances", count: 3, needs_account: false }],
      accounts: [
        makeAccount({
          name: "Ordinary Checking",
          target: "new",
          account_type: "other",
          balances: 5,
          from: "2023-01-01",
          to: "2024-02-01",
          latest_balance: 50000,
          current_after: 50000,
          metadata: {
            institution: null,
            kind: null,
            subtype: null,
            status: "unknown",
            closed_on: null,
            suggested_closed_on: "2024-03-01",
            closed_label: false,
            ended_early: false,
          },
        }),
        makeAccount({
          name: "Middle Alias",
          target: "source:Ordinary Checking",
          account_type: "other",
          balances: 2,
          from: "2023-01-01",
          to: "2024-02-01",
          latest_balance: 50000,
          current_after: 50000,
        }),
        makeAccount({
          name: "Leaf Alias",
          target: "source:Middle Alias",
          account_type: "other",
          balances: 2,
          from: "2023-01-01",
          to: "2024-02-01",
          latest_balance: 50000,
          current_after: 50000,
          metadata: {
            institution: null,
            kind: null,
            subtype: null,
            status: "closed",
            closed_on: "2024-03-01",
            suggested_closed_on: null,
            closed_label: false,
            ended_early: false,
          },
        }),
      ],
      categories: {},
      rows: [],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: emptySummary,
    };

    const reviewSpy = vi.spyOn(api, "reviewMonarch").mockResolvedValue([
      { label: "checking", confidence: 0.94 },
    ]);

    const live = makeLiveEdit(
      baseInput({
        mappings: {
          "Middle Alias": { target: "source:Ordinary Checking" },
          "Leaf Alias": { target: "source:Middle Alias" },
        },
      }),
      plan,
    );

    const { unmount } = render(
      <AppProvider>
        <LiveAccountStep
          live={live}
          plan={plan}
          wizardOverrides={{
            currentAccount: "Leaf Alias",
            options: {
              accounts: [unrelatedBank],
              categories: [],
              manual_ids: [],
              saved_imports: true,
              decision_review: {
                revision: "rev-r11-dec",
                providers: ["Local"],
                mode: "single",
                minimum: 0.7,
                demo: false,
                structural_clues: true,
              },
            },
          }}
        />
      </AppProvider>,
    );

    // Chained Leaf Alias selector keeps value "source:Middle Alias" representable and clearly distinguishes
    // the indirect choice ("Same as Ordinary Checking via Middle Alias") from direct "Same as Ordinary Checking".
    const leafSelect = screen.getByLabelText("Destination for Leaf Alias") as HTMLSelectElement;
    expect(leafSelect.value).toBe("source:Middle Alias");
    expect(leafSelect.selectedOptions[0]?.textContent).toBe("Same as Ordinary Checking via Middle Alias");
    expect(screen.getByText(/One manual account named Ordinary Checking will hold both histories\./)).toBeVisible();

    // Bulk search by canonical root ("Ordinary Checking") includes Ordinary Checking, Middle Alias, and chained Leaf Alias.
    fireEvent.click(screen.getByRole("button", { name: /Review in bulk/i }));
    fireEvent.change(screen.getByLabelText("Search bulk accounts"), { target: { value: "Ordinary Checking" } });
    expect(screen.getByLabelText("Destination for Leaf Alias (bulk)")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    // Auto-fill applies alias-supplied explicit closing date ("2024-03-01") onto Ordinary Checking.
    fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
    fireEvent.click(screen.getByRole("button", { name: /Classify & prefill/i }));
    await waitFor(() => expect(reviewSpy).toHaveBeenCalled());
    await waitFor(() => expect(live.getInput().mappings["Ordinary Checking"]?.closed_on).toBe("2024-03-01"));
    unmount();

    // ReviewStep displays canonical root "→ Ordinary Checking · Combined history" for Leaf Alias.
    render(
      <AppProvider>
        <ReviewStep
          w={makeWizard({
            step: "review",
            input: live.getInput(),
            preview: plan,
            options: { accounts: [unrelatedBank], categories: [], manual_ids: [] },
          })}
          plan={plan}
        />
      </AppProvider>,
    );
    const leafMatches = screen.getAllByText(/→ Ordinary Checking · Combined history/);
    expect(leafMatches).toHaveLength(2);
  });

  it("Astra R12: redirecting intermediate alias B -> D invalidates downstream C confirmation in useMonarch", async () => {
    const makeChainAccounts = (bTarget: string): MonarchAccount[] => [
      makeAccount({ name: "Acct A", target: "new", account_type: "checking", visibility: "shared" }),
      makeAccount({ name: "Acct D", target: "new", account_type: "checking", visibility: "shared" }),
      makeAccount({ name: "Acct B", target: bTarget, account_type: "checking", visibility: "shared" }),
      makeAccount({ name: "Acct C", target: "source:Acct B", account_type: "checking", visibility: "shared" }),
    ];

    vi.spyOn(api, "getMonarchOptions").mockResolvedValue({
      accounts: [],
      categories: [],
      manual_ids: [],
      saved_imports: false,
      session_tags: true,
    });
    vi.spyOn(api, "getSyncSettings").mockResolvedValue(null as never);
    vi.spyOn(api, "getAiStatus").mockResolvedValue({ local_only_mode: true } as never);
    vi.spyOn(api, "getConnections").mockResolvedValue([]);
    vi.spyOn(api, "previewMonarch").mockImplementation(async (input) => {
      const bTarget = input.mappings["Acct B"]?.target ?? "source:Acct A";
      return {
        revision: `rev-${bTarget}`,
        created_categories: [],
        created_tags: [],
        files: [{ name: "export.csv", kind: "balances", count: 4, needs_account: false }],
        accounts: makeChainAccounts(bTarget),
        categories: {},
        rows: [],
        balance_conflicts: [],
        warnings: [],
        blockers: [],
        summary: emptySummary,
      };
    });

    const Harness = () => {
      const w = useMonarch({
        sample: false,
        initialFiles: null,
        onSaving: vi.fn(),
        onSelection: vi.fn(),
      });
      return (
        <div>
          <button onClick={() => w.paste("Date,Account,Balance\n2024-06-01,Acct A,100")}>Load</button>
          <button onClick={() => {
            if (!w.preview) return;
            for (const a of w.preview.accounts) w.confirmAccount(a);
          }}>ConfirmAll</button>
          <button onClick={() => w.edit({
            mappings: {
              ...w.input.mappings,
              "Acct B": { target: "source:Acct D" },
              "Acct C": { target: "source:Acct B" },
            },
          })}>RedirectB</button>
          <button onClick={() => {
            const b = w.preview?.accounts.find((a) => a.name === "Acct B");
            if (b) w.confirmAccount(b);
          }}>ConfirmB</button>
          <span data-testid="checking-state">{String(w.checking)}</span>
          <span data-testid="b-reviewed">{String(w.preview ? w.isReviewed(w.preview.accounts[2]) : false)}</span>
          <span data-testid="c-reviewed">{String(w.preview ? w.isReviewed(w.preview.accounts[3]) : false)}</span>
          <span data-testid="all-reviewed">{String(w.accountsReviewed)}</span>
        </div>
      );
    };

    render(<AppProvider><Harness /></AppProvider>);
    fireEvent.click(screen.getByText("Load"));
    await waitFor(() => expect(screen.getByTestId("checking-state")).toHaveTextContent("false"));
    await waitFor(() => expect(screen.getByTestId("all-reviewed")).toHaveTextContent("false"));
    fireEvent.click(screen.getByText("ConfirmAll"));
    await waitFor(() => expect(screen.getByTestId("all-reviewed")).toHaveTextContent("true"));
    expect(screen.getByTestId("b-reviewed")).toHaveTextContent("true");
    expect(screen.getByTestId("c-reviewed")).toHaveTextContent("true");

    // Redirect B -> D and wait for the debounced refreshed preview to settle.
    fireEvent.click(screen.getByText("RedirectB"));
    await waitFor(() => expect(screen.getByTestId("b-reviewed")).toHaveTextContent("false"));
    await waitFor(() => expect(screen.getByTestId("checking-state")).toHaveTextContent("false"));
    expect(screen.getByTestId("c-reviewed")).toHaveTextContent("false");
    expect(screen.getByTestId("all-reviewed")).toHaveTextContent("false");

    // Reconfirming only B after preview settles marks B reviewed while C stays unreviewed and accountsReviewed === false!
    fireEvent.click(screen.getByText("ConfirmB"));
    await waitFor(() => expect(screen.getByTestId("b-reviewed")).toHaveTextContent("true"));
    expect(screen.getByTestId("c-reviewed")).toHaveTextContent("false");
    expect(screen.getByTestId("all-reviewed")).toHaveTextContent("false");
  });

  it("Astra R14: mixed-sign debt ending positive does not auto-invert and file removal clears auto-owned inversion while preserving manual overrides", async () => {
    // Part 1: Credit card with historical balances -500, -250, +25 (overpayment) does NOT auto-invert.
    {
      const plan: MonarchPreview = {
        revision: "rev-r14-card",
        created_categories: [],
        created_tags: [],
        files: [{ name: "export.csv", kind: "balances", count: 3, needs_account: false }],
        accounts: [
          makeAccount({
            name: "Overpaid Card",
            target: "new",
            account_type: "other",
            balances: 3,
            latest_balance: 2500,
            current_after: 2500,
            metadata: {
              institution: null,
              kind: null,
              subtype: null,
              status: "unknown",
              closed_on: null,
              closed_label: false,
              ended_early: false,
              has_positive_balance: true,
              has_negative_balance: true,
            },
          }),
        ],
        categories: {},
        rows: [],
        balance_conflicts: [],
        warnings: [],
        blockers: [],
        summary: emptySummary,
      };
      const reviewSpy = vi.spyOn(api, "reviewMonarch").mockResolvedValue([
        { label: "credit", confidence: 0.96 },
      ]);
      const live = makeLiveEdit(baseInput(), plan);
      const { unmount } = render(
        <AppProvider>
          <LiveAccountStep
            live={live}
            plan={plan}
            wizardOverrides={{
              options: {
                accounts: [],
                categories: [],
                manual_ids: [],
                saved_imports: true,
                decision_review: {
                  revision: "rev-r14-dec",
                  providers: ["Local"],
                  mode: "single",
                  minimum: 0.7,
                  demo: false,
                  structural_clues: true,
                },
              },
            }}
          />
        </AppProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
      fireEvent.click(screen.getByRole("button", { name: /Classify & prefill/i }));
      await waitFor(() => expect(reviewSpy).toHaveBeenCalled());
      await waitFor(() => expect(live.getInput().mappings["Overpaid Card"]?.account_type).toBe("credit"));
      expect(live.getInput().mappings["Overpaid Card"]?.invert_balances).toBeUndefined();
      unmount();
    }

    // Part 2: Removing a source file strips auto-owned invert_balances while preserving manual invert_balances.
    {
      const previewInputs: MonarchInput[] = [];
      vi.spyOn(api, "getMonarchOptions").mockResolvedValue({
        accounts: [],
        categories: [],
        manual_ids: [],
        saved_imports: false,
        session_tags: true,
      });
      vi.spyOn(api, "getSyncSettings").mockResolvedValue(null as never);
      vi.spyOn(api, "getAiStatus").mockResolvedValue({ local_only_mode: true } as never);
      vi.spyOn(api, "getConnections").mockResolvedValue([]);
      vi.spyOn(api, "previewMonarch").mockImplementation(async (input) => {
        previewInputs.push(JSON.parse(JSON.stringify(input)));
        return {
          revision: `rev-r14-${previewInputs.length}`,
          created_categories: [],
          created_tags: [],
          files: input.files.map((f) => ({ name: f.name, kind: "balances" as const, count: 1, needs_account: false })),
          accounts: [
            makeAccount({ name: "Auto Loan", target: "new", account_type: "loan", latest_balance: 50000 }),
            makeAccount({ name: "Manual Loan", target: "new", account_type: "loan", latest_balance: 50000 }),
          ],
          categories: {},
          rows: [],
          balance_conflicts: [],
          warnings: [],
          blockers: [],
          summary: emptySummary,
        };
      });

      const Harness = () => {
        const w = useMonarch({
          sample: false,
          initialFiles: null,
          onSaving: vi.fn(),
          onSelection: vi.fn(),
        });
        return (
          <div>
            <button onClick={() => w.changeFiles([
              { name: "f1.csv", content: "Date,Account,Balance\n2024-01-01,Auto Loan,500" },
              { name: "f2.csv", content: "Date,Account,Balance\n2024-02-01,Auto Loan,400" },
            ])}>LoadTwo</button>
            <button onClick={() => {
              w.setAutoFilled({
                "Auto Loan": {
                  badge: { confidence: 0.95, typeLabel: "Loan", inverted: true },
                  fields: {
                    type: { beforeType: undefined, beforeAsset: undefined },
                    invert_balances: { before: undefined },
                  },
                  created_mapping: true,
                },
              });
              w.edit({
                mappings: {
                  "Auto Loan": { target: "new", account_type: "loan", asset_kind: null, invert_balances: true },
                  "Manual Loan": { target: "new", account_type: "loan", asset_kind: null, invert_balances: true },
                },
              });
            }}>SeedBoth</button>
            <button onClick={() => w.changeFiles([w.input.files[0]])}>RemoveSecond</button>
            <span data-testid="auto-inv">{String(w.input.mappings["Auto Loan"]?.invert_balances)}</span>
            <span data-testid="manual-inv">{String(w.input.mappings["Manual Loan"]?.invert_balances)}</span>
          </div>
        );
      };

      render(<AppProvider><Harness /></AppProvider>);
      fireEvent.click(screen.getByText("LoadTwo"));
      await waitFor(() => expect(previewInputs.length).toBeGreaterThanOrEqual(1));
      fireEvent.click(screen.getByText("SeedBoth"));
      await waitFor(() => expect(screen.getByTestId("auto-inv")).toHaveTextContent("true"));
      expect(screen.getByTestId("manual-inv")).toHaveTextContent("true");

      const beforeRemove = previewInputs.length;
      fireEvent.click(screen.getByText("RemoveSecond"));
      await waitFor(() => expect(previewInputs.length).toBeGreaterThan(beforeRemove));
      const refreshed = previewInputs[previewInputs.length - 1];
      expect(refreshed.mappings["Auto Loan"]?.invert_balances).toBeUndefined();
      expect(refreshed.mappings["Auto Loan"]?.account_type).toBe("loan");
      expect(refreshed.mappings["Manual Loan"]?.invert_balances).toBe(true);
    }
  });

  it("Astra R15: individual review exposes manual sign reversal for mixed-sign debt ending negative or zero, and offline demo blocks mixed-sign bulk confirmation", async () => {
    // Part 1: Single credit card with +500, +250, -25 (ends negative) exposes the individual
    // Reverse balances checkbox so the user can manually invert its sign convention.
    const card = makeAccount({
      name: "Mixed Sign Card",
      target: "new",
      account_type: "credit",
      balances: 3,
      latest_balance: -2500,
      bulk_ready: false,
      metadata: {
        institution: null,
        kind: null,
        subtype: null,
        status: "unknown",
        closed_on: null,
        closed_label: false,
        ended_early: false,
        has_positive_balance: true,
        has_negative_balance: true,
      },
    });
    const paidOffLoan = makeAccount({
      name: "Paid Off Loan",
      target: "new",
      account_type: "loan",
      balances: 3,
      latest_balance: 0,
      metadata: {
        institution: null,
        kind: null,
        subtype: null,
        status: "unknown",
        closed_on: null,
        closed_label: false,
        ended_early: false,
        has_positive_balance: true,
      },
    });
    const plan: MonarchPreview = {
      revision: "rev-r15",
      files: [{ name: "balances.csv", kind: "balances", count: 6, needs_account: false }],
      accounts: [card, paidOffLoan],
      categories: {},
      created_tags: [],
      created_categories: [],
      rows: [],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: emptySummary,
    };

    const live = makeLiveEdit({
      ...baseInput(),
      mappings: {
        "Mixed Sign Card": { target: "new", account_type: "credit" },
        "Paid Off Loan": { target: "new", account_type: "loan" },
      },
    }, plan);
    const StatefulAccountStep = () => {
      const [currentAccount, setCurrentAccount] = useState<string | null>(null);
      return (
        <LiveAccountStep
          live={live}
          plan={plan}
          wizardOverrides={{ currentAccount, setCurrentAccount }}
        />
      );
    };
    const { unmount } = render(<StatefulAccountStep />);

    const cardToggle = screen.getByLabelText("Reverse balances for Mixed Sign Card") as HTMLInputElement;
    expect(cardToggle.checked).toBe(false);
    fireEvent.click(cardToggle);
    expect(live.getInput().mappings["Mixed Sign Card"]?.invert_balances).toBe(true);

    // Switch to the paid-off loan (latest_balance === 0, historical positive balances)
    fireEvent.click(screen.getByRole("button", { name: /Review Paid Off Loan/i }));
    const loanToggle = screen.getByLabelText("Reverse balances for Paid Off Loan") as HTMLInputElement;
    expect(loanToggle.checked).toBe(false);
    fireEvent.click(loanToggle);
    expect(live.getInput().mappings["Paid Off Loan"]?.invert_balances).toBe(true);
    unmount();

    // Also verify single-account view (no bulk dialog available) still exposes manual reversal
    const singlePlan: MonarchPreview = {
      ...plan,
      accounts: [card],
    };
    const singleLive = makeLiveEdit({
      ...baseInput(),
      mappings: { "Mixed Sign Card": { target: "new", account_type: "credit" } },
    }, singlePlan);
    const { unmount: unmountSingle } = render(
      <LiveAccountStep live={singleLive} plan={singlePlan} wizardOverrides={{}} />,
    );
    expect(screen.queryByRole("button", { name: /Review in bulk/i })).toBeNull();
    const singleToggle = screen.getByLabelText("Reverse balances for Mixed Sign Card") as HTMLInputElement;
    expect(singleToggle.checked).toBe(false);
    fireEvent.click(singleToggle);
    expect(singleLive.getInput().mappings["Mixed Sign Card"]?.invert_balances).toBe(true);
    unmountSingle();

    // Part 2: Offline demo blocks bulk confirmation for mixed-sign debt accounts
    const demoPreview = await demoApi.previewMonarch({
      ...baseInput(),
      files: [{
        name: "balances.csv",
        content: [
          "Date,Account,Balance",
          "2024-01-31,Overpaid Card,-500",
          "2024-02-29,Overpaid Card,-250",
          "2024-03-31,Overpaid Card,25",
          "2024-03-31,Regular Checking,1200",
        ].join("\n"),
      }],
      mappings: {
        "Overpaid Card": { target: "new", account_type: "credit" },
        "Regular Checking": { target: "new", account_type: "checking" },
      },
    });
    const demoOptions = await demoApi.getMonarchOptions();
    const demoCard = demoPreview.accounts.find((a) => a.name === "Overpaid Card")!;
    const demoChecking = demoPreview.accounts.find((a) => a.name === "Regular Checking")!;
    expect(demoCard.metadata?.has_positive_balance).toBe(true);
    expect(demoCard.metadata?.has_negative_balance).toBe(true);
    expect(demoCard.bulk_ready).toBe(false);
    expect(accountBulkStatus(demoCard, demoOptions).ready).toBe(false);
    expect(demoChecking.bulk_ready).toBe(true);
    expect(accountBulkStatus(demoChecking, demoOptions).ready).toBe(true);
  });

  it("Astra R16: legacy vault previews without sign metadata skip automatic debt inversion, expose manual reversal, and offline demo checks previously imported signs", async () => {
    const legacyMeta = {
      institution: null,
      kind: null,
      subtype: null,
      status: "unknown" as const,
      closed_on: null,
      closed_label: false,
      ended_early: false,
    };
    const legacyPositiveEnd = makeAccount({
      name: "Legacy Overpaid Card",
      target: "new",
      account_type: "other",
      balances: 3,
      latest_balance: 2500,
      metadata: legacyMeta,
    });
    const legacyNegativeEnd = makeAccount({
      name: "Legacy Neg Card",
      target: "new",
      account_type: "credit",
      balances: 3,
      latest_balance: -2500,
      metadata: legacyMeta,
    });
    const legacyZeroEnd = makeAccount({
      name: "Legacy Zero Loan",
      target: "new",
      account_type: "loan",
      balances: 3,
      latest_balance: 0,
      metadata: legacyMeta,
    });
    const legacyPlan: MonarchPreview = {
      revision: "rev-r16-legacy",
      files: [{ name: "balances.csv", kind: "balances", count: 9, needs_account: false }],
      accounts: [legacyPositiveEnd, legacyNegativeEnd, legacyZeroEnd],
      categories: {},
      created_tags: [],
      created_categories: [],
      rows: [],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: emptySummary,
    };

    // Part 1: Legacy preview with positive latest balance (+25) must NOT auto-invert on 99% credit classification.
    const reviewSpy = vi.spyOn(api, "reviewMonarch").mockResolvedValue([
      { label: "credit", confidence: 0.99 },
      { label: "credit", confidence: 0.99 },
      { label: "loan", confidence: 0.99 },
    ]);
    const live = makeLiveEdit(baseInput(), legacyPlan);
    const StatefulLegacyStep = () => {
      const [currentAccount, setCurrentAccount] = useState<string | null>(null);
      return (
        <LiveAccountStep
          live={live}
          plan={legacyPlan}
          wizardOverrides={{
            currentAccount,
            setCurrentAccount,
            options: {
              accounts: [],
              categories: [],
              manual_ids: [],
              saved_imports: true,
              decision_review: {
                revision: "rev-r16-dec",
                providers: ["Local"],
                mode: "single",
                minimum: 0.7,
                demo: false,
                structural_clues: false,
              },
            },
          }}
        />
      );
    };
    const { unmount } = render(<StatefulLegacyStep />);
    fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
    fireEvent.click(screen.getByRole("button", { name: /Classify & prefill/i }));
    await waitFor(() => expect(reviewSpy).toHaveBeenCalled());
    await waitFor(() => expect(live.getInput().mappings["Legacy Overpaid Card"]?.account_type).toBe("credit"));
    expect(live.getInput().mappings["Legacy Overpaid Card"]?.invert_balances).toBeUndefined();

    // Part 2: Legacy previews ending negative or zero still expose the manual reversal toggle.
    fireEvent.click(screen.getByRole("button", { name: /Review Legacy Neg Card/i }));
    const negToggle = screen.getByLabelText("Reverse balances for Legacy Neg Card") as HTMLInputElement;
    expect(negToggle.checked).toBe(false);
    fireEvent.click(negToggle);
    expect(live.getInput().mappings["Legacy Neg Card"]?.invert_balances).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /Review Legacy Zero Loan/i }));
    const zeroToggle = screen.getByLabelText("Reverse balances for Legacy Zero Loan") as HTMLInputElement;
    expect(zeroToggle.checked).toBe(false);
    fireEvent.click(zeroToggle);
    expect(live.getInput().mappings["Legacy Zero Loan"]?.invert_balances).toBe(true);
    unmount();

    // Part 3: Offline demo blocks bulk confirmation when incoming positive balance contradicts
    // a previously imported negative balance on the same debt account.
    demoApi.reset();
    const janInput = {
      ...baseInput(),
      files: [{
        name: "jan.csv",
        content: "Date,Account,Balance\n2024-01-31,Multi Batch Card,-500",
      }],
      mappings: {
        "Multi Batch Card": { target: "new", account_type: "credit" as const },
      },
      remember: true,
    };
    const janPreview = await demoApi.previewMonarch(janInput);
    await demoApi.commitMonarch(janInput, janPreview.revision);

    const demoOpts = await demoApi.getMonarchOptions();
    const febPreview = await demoApi.previewMonarch({
      ...baseInput(),
      files: [{
        name: "feb.csv",
        content: [
          "Date,Account,Balance",
          "2024-02-29,Multi Batch Card,250",
          "2024-02-29,Regular Checking,1200",
        ].join("\n"),
      }],
      mappings: {
        "Regular Checking": { target: "new", account_type: "checking" },
      },
    });
    const febCard = febPreview.accounts.find((a) => a.name === "Multi Batch Card")!;
    const febChecking = febPreview.accounts.find((a) => a.name === "Regular Checking")!;
    expect(febCard.bulk_ready).toBe(false);
    expect(accountBulkStatus(febCard, demoOpts).ready).toBe(false);
    expect(febChecking.bulk_ready).toBe(true);
    expect(accountBulkStatus(febChecking, demoOpts).ready).toBe(true);
  });

  it("Astra R17: resuming a draft after a separate opposite-sign import invalidates the conflicted card's bulk confirmation while preserving unrelated accounts", async () => {
    demoApi.reset();
    // Seed an existing manual credit card so both batches target the same card destination.
    const seedInput = {
      ...baseInput(),
      files: [{
        name: "seed.csv",
        content: "Date,Account,Balance\n2023-12-31,Travel Card,0",
      }],
      mappings: {
        "Travel Card": { target: "new", account_type: "credit" as const },
      },
      remember: true,
    };
    const seedPreview = await demoApi.previewMonarch(seedInput);
    await demoApi.commitMonarch(seedInput, seedPreview.revision);

    // Wire api.* to demoApi + in-memory saved draft store
    let savedDraft: {
      draft: DraftStamp;
      input: MonarchInput;
      progress: ImportProgress;
    } | null = null;
    vi.spyOn(api, "getMonarchOptions").mockImplementation(async () => ({
      ...(await demoApi.getMonarchOptions()),
      saved_imports: true,
    }));
    vi.spyOn(api, "previewMonarch").mockImplementation(async (inp) => demoApi.previewMonarch(inp));
    vi.spyOn(api, "getSyncSettings").mockResolvedValue(null as never);
    vi.spyOn(api, "getAiStatus").mockResolvedValue(null as never);
    vi.spyOn(api, "getConnections").mockResolvedValue([]);
    vi.spyOn(api, "saveMonarchDraft").mockImplementation(async (inp, progress, prior) => {
      const version = (prior?.version ?? 0) + 1;
      const stamp: DraftStamp = { id: prior?.id ?? "draft-r17", version, source_token: `tok-r17-${version}` };
      const files = inp.files.length ? inp.files : (savedDraft?.input.files ?? []);
      savedDraft = { draft: stamp, input: { ...inp, files }, progress };
      return stamp;
    });

    const febFiles = [{
      name: "feb.csv",
      content: [
        "Date,Account,Balance",
        "2024-02-29,Travel Card,250",
        "2024-02-29,Regular Checking,1200",
      ].join("\n"),
    }];

    // 1. Open February batch, bulk-confirm both Travel Card (+250) and Regular Checking, advance to Review, save draft.
    const { result: first, unmount: unmountFirst } = renderHook(
      () => useMonarch({ sample: false, initialFiles: null, onSaving: vi.fn(), onSelection: vi.fn() }),
      { wrapper: AppProvider },
    );
    await waitFor(() => expect(first.current.options.saved_imports).toBe(true));
    act(() => { first.current.changeFiles(febFiles); });
    await waitFor(() => expect(first.current.preview?.accounts.length).toBe(2));
    await waitFor(() => expect(first.current.checking).toBe(false));
    const card1 = first.current.preview!.accounts.find((a) => a.name === "Travel Card")!;
    const checking1 = first.current.preview!.accounts.find((a) => a.name === "Regular Checking")!;
    expect(card1.bulk_ready).toBe(true);
    expect(checking1.bulk_ready).toBe(true);

    act(() => { first.current.confirmAccounts([card1, checking1]); });
    act(() => { first.current.setStep("review"); });
    await waitFor(() => expect(first.current.step).toBe("review"));
    await waitFor(() => expect(first.current.accountsReviewed).toBe(true));
    await act(async () => { await first.current.draft.save(); });
    expect(savedDraft).not.toBeNull();
    unmountFirst();

    // 2. Separately commit January -500 against the same Travel Card.
    const janInput = {
      ...baseInput(),
      files: [{ name: "jan.csv", content: "Date,Account,Balance\n2024-01-31,Travel Card,-500" }],
      remember: true,
    };
    const janPreview = await demoApi.previewMonarch(janInput);
    await demoApi.commitMonarch(janInput, janPreview.revision);

    // 3. Resume the saved February draft: Travel Card now has bulk_ready: false and must require
    // individual reconfirmation, while Regular Checking keeps its confirmation.
    const freshOpts = { ...(await demoApi.getMonarchOptions()), saved_imports: true };
    const { result: resumed, unmount: unmountResumed } = renderHook(
      () => useMonarch({ sample: false, initialFiles: null, onSaving: vi.fn(), onSelection: vi.fn() }),
      { wrapper: AppProvider },
    );
    await waitFor(() => expect(resumed.current.options.saved_imports).toBe(true));
    act(() => {
      resumed.current.openDraft(
        {
          draft: savedDraft!.draft,
          completed: false,
          input: savedDraft!.input,
          progress: savedDraft!.progress,
        },
        freshOpts,
      );
    });
    await waitFor(() => expect(resumed.current.preview?.accounts.length).toBe(2));
    await waitFor(() => expect(resumed.current.checking).toBe(false));

    const card2 = resumed.current.preview!.accounts.find((a) => a.name === "Travel Card")!;
    const checking2 = resumed.current.preview!.accounts.find((a) => a.name === "Regular Checking")!;
    expect(card2.bulk_ready).toBe(false);
    expect(checking2.bulk_ready).toBe(true);
    expect(resumed.current.isReviewed(card2)).toBe(false);
    expect(resumed.current.isReviewed(checking2)).toBe(true);
    expect(resumed.current.accountsReviewed).toBe(false);
    expect(resumed.current.ready).toBe(false);
    await waitFor(() => expect(resumed.current.step).toBe("accounts"));
    unmountResumed();
  });
});
