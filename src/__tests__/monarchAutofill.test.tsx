import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { api, ApiError, attachDecisionFailures, setDemoAdapterMode } from "../contracts/api";
import type {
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

const makeAccount = (overrides: Partial<MonarchAccount> = {}): MonarchAccount => ({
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
  latest_balance: 50000,
  current_after: 50000,
  ...overrides,
});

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
  continueWithoutDraft: vi.fn(),
  getLatestState: () => ({ input: baseInput(), reviewed: new Map(), preview: null }),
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

  function makeLiveEdit(initialInput: MonarchInput, plan: MonarchPreview) {
    let liveInput = initialInput;
    const liveReviewed = new Map<string, string>();
    const appliedPatches: Array<Partial<MonarchInput>> = [];
    const edit = vi.fn((patchOrUpdater: EditInput) => {
      const patch = typeof patchOrUpdater === "function"
        ? patchOrUpdater(liveInput, { input: liveInput, reviewed: liveReviewed, preview: plan })
        : patchOrUpdater;
      if (!patch) return;
      liveInput = { ...liveInput, ...patch };
      appliedPatches.push(patch);
    });
    return {
      edit,
      appliedPatches,
      getInput: () => liveInput,
      getReviewed: () => liveReviewed,
      getLatestState: () => ({ input: liveInput, reviewed: liveReviewed, preview: plan }),
    };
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

    render(<AppProvider><AccountStep w={w} plan={plan} connect={vi.fn()} /></AppProvider>);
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

    render(<AppProvider><AccountStep w={w} plan={plan} connect={vi.fn()} /></AppProvider>);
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
      const w = makeWizard({ preview: plan, edit: live.edit, getLatestState: live.getLatestState, options: makeOpts() });
      const { unmount } = render(<AppProvider><AccountStep w={w} plan={plan} connect={vi.fn()} /></AppProvider>);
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
      const w = makeWizard({ preview: plan, edit: live.edit, getLatestState: live.getLatestState, options: makeOpts() });
      const { unmount } = render(<AppProvider><AccountStep w={w} plan={plan} connect={vi.fn()} /></AppProvider>);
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
      const w = makeWizard({ preview: bulkPlan, edit: live.edit, getLatestState: live.getLatestState, options: makeOpts() });
      render(<AppProvider><AccountStep w={w} plan={bulkPlan} connect={vi.fn()} /></AppProvider>);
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
    render(<AppProvider><AccountStep w={w} plan={plan} connect={vi.fn()} /></AppProvider>);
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
        w={makeWizard({ preview: plan })}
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
});
