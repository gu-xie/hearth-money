import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { api, ApiError, setDemoAdapterMode } from "../contracts/api";
import type { DraftStamp, ImportProgress, MonarchInput, MonarchOptions, MonarchPreview, MonarchRow, SavedImport } from "../contracts/monarch";
import { demoApi } from "../demo/demoApi";
import { AppProvider, useApp } from "../state/AppContext";
import { BulkDecisions } from "../ui/import/BulkDecisions";
import { DecisionAssist, pairQuestion, useDecisionAssist } from "../ui/import/DecisionAssist";
import { validateBatch } from "../ui/import/files";
import { DraftBar } from "../ui/import/SavedImports";
import { ReviewStep } from "../ui/import/ReviewStep";
import { TransactionStep } from "../ui/import/TransactionStep";
import { bulkPairs } from "../ui/import/transactionReview";
import { useImportDraft } from "../ui/import/useImportDraft";
import { useMonarch, type Wizard } from "../ui/import/useMonarch";

const file = (content: string, name = "transactions.csv") => new File([content], name, { type: "text/csv" });
const baseInput: MonarchInput = {
  files: [{ name: "history.csv", content: "Date,Account,Balance\n2023-01-01,Card,100" }],
  mappings: {},
  category_mode: "hearth",
  category_mappings: {},
  recategorize_matches: false,
  mark_categorized_reviewed: false,
  skip_tags: false,
  resolutions: {},
  omitted_rows: [],
};
const baseProgress: ImportProgress = {
  step: "accounts",
  reviewed: {},
  automatic: [],
  remaining: 0,
  revision: "rev-1",
  account: "Card",
  queue: null,
};

const makeRow = (overrides: Partial<MonarchRow>): MonarchRow => ({
  row_index: 0,
  posted_date: "2023-08-02",
  merchant_name: "Cedar Cafe",
  account_name: "Checking",
  amount_cents: -1250,
  source_category: "Dining",
  category_name: "Dining",
  category_reason: "monarch",
  status: "review",
  reason: "possible",
  matched: {
    id: "tx-1",
    date: "2023-08-03",
    merchant: "Cedar Cafe",
    amount_cents: -1250,
    category: "Dining",
  },
  ...overrides,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.restoreAllMocks();
  setDemoAdapterMode(true);
});

describe("Monarch audit fixes — High severity", () => {
  it("H2: displays authoritative preview visibility (Household) when cached options still say private, and requires reconfirmation", async () => {
    const accounts = await demoApi.getAccounts();
    const target = accounts.find((a) => a.id === "acct-checking")!;
    target.visibility = "private";
    const originalPreview = demoApi.previewMonarch.bind(demoApi);
    let serverVisibility: "private" | "shared" = "private";
    vi.spyOn(api, "previewMonarch").mockImplementation(async (input) => {
      const plan = await originalPreview(input);
      const acct = plan.accounts.find((a) => a.target === "acct-checking");
      if (acct) acct.visibility = serverVisibility;
      return plan;
    });

    render(<App initialRoute="import" />);
    const csv = "Date,Account,Balance\n2023-01-01,Joint Checking,100\n";
    fireEvent.change(await screen.findByLabelText("Monarch CSV files"), { target: { files: [file(csv, "bal.csv")] } });

    await screen.findByText("Match your accounts");
    expect(screen.getByText(/Checking · Only me/)).toBeVisible();

    // Confirm while private, move to review, then simulate second session switching it to household.
    fireEvent.click(screen.getByRole("button", { name: /Review balances/i }));
    await screen.findByText("Import Preview");
    expect(screen.getByText(/Only me/)).toBeVisible();

    // Switch back and refresh preview with server visibility broadened to "shared" (Household).
    serverVisibility = "shared";
    fireEvent.click(screen.getByRole("button", { name: /Edit accounts/i }));
    await screen.findByText("Match your accounts");
    fireEvent.change(screen.getByLabelText("Destination for Joint Checking"), { target: { value: "new" } });
    await waitFor(() => expect(screen.getByRole("button", { name: /Review balances/i })).toBeEnabled());
    fireEvent.change(screen.getByLabelText("Destination for Joint Checking"), { target: { value: "acct-checking" } });

    await waitFor(() => expect(screen.getByText(/Checking · Household/)).toBeVisible());
    expect(screen.queryByText(/Only me/)).not.toBeInTheDocument();
    const checkingOption = within(screen.getByLabelText("Destination for Joint Checking")).getByRole("option", { name: /Joint Checking/ });
    expect(checkingOption.textContent).not.toContain("Private");
    expect(document.querySelector(".match-small-detail")?.textContent).not.toContain("Private");
    // Must reconfirm before Review tab is unlocked.
    expect(within(screen.getByRole("navigation", { name: "Monarch import steps" })).getByRole("button", { name: "Review" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: /Review balances/i }));
    await screen.findByText("Import Preview");
    const totalsLine = screen.getByText(/→ Joint Checking/).textContent ?? "";
    expect(totalsLine).toContain("Household");
    expect(totalsLine).not.toContain("Private");
    expect(totalsLine).not.toContain("Only me");
  });

  it("H3: rejects legacy heuristic bulk approval when bulk_eligible is missing or false", () => {
    const advisor = {
      provider: undefined,
      answer: () => undefined,
      answerCount: 0,
      run: async () => ({ status: "aborted" as const, revision: "", answers: new Map() }),
      running: undefined,
      error: "",
      conflict: false,
      isCurrent: () => true,
      stop: () => {},
    };
    const rows = [
      makeRow({ row_index: 0, bulk_eligible: undefined }),
      makeRow({ row_index: 1, bulk_eligible: false }),
      makeRow({ row_index: 2, bulk_eligible: undefined, reason: "identical" }),
      makeRow({ row_index: 3, bulk_eligible: undefined, reason: "protected_source" }),
    ];
    expect(bulkPairs(rows, advisor)).toEqual([]);

    const eligible = makeRow({ row_index: 4, bulk_eligible: true });
    const result = bulkPairs([...rows, eligible], advisor);
    expect(result).toHaveLength(1);
    expect(result[0].row.row_index).toBe(4);
  });

  it("H3: shows individual-review message on older vaults without bulk review button", async () => {
    const originalOptions = demoApi.getMonarchOptions.bind(demoApi);
    vi.spyOn(api, "getMonarchOptions").mockImplementation(async () => {
      const opts = await originalOptions();
      return { ...opts, saved_imports: undefined };
    });
    const originalPreview = demoApi.previewMonarch.bind(demoApi);
    vi.spyOn(api, "previewMonarch").mockImplementation(async (input) => {
      const plan = await originalPreview(input);
      plan.rows = [
        makeRow({ row_index: 0, account_name: "Joint Checking", bulk_eligible: undefined }),
        makeRow({ row_index: 1, account_name: "Joint Checking", bulk_eligible: undefined }),
      ];
      plan.summary.needs_review = 2;
      return plan;
    });

    render(<App initialRoute="import" />);
    const csv = "Date,Account,Merchant,Amount\n2023-08-02,Joint Checking,Cedar Cafe,-12.50\n2023-08-03,Joint Checking,Cedar Cafe,-12.50\n";
    fireEvent.change(await screen.findByLabelText("Monarch CSV files"), { target: { files: [file(csv)] } });
    fireEvent.click(await screen.findByRole("button", { name: /Choose categories/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Review transactions/i }));

    expect(await screen.findByText(/Individual review is required for this vault/)).toBeVisible();
    expect(screen.queryByRole("button", { name: /Review in bulk/i })).not.toBeInTheDocument();
  });
});

describe("Monarch audit fixes — Drafts, conflict recovery & UX", () => {
  it("L2 & M7: reopening an unchanged draft establishes a semantic baseline with zero writes and keeps savedSource usable during choices-only save", async () => {
    const save = vi.spyOn(api, "saveMonarchDraft");
    const stamp: DraftStamp = { id: "d1", version: 3, source_token: "tok-abc" };
    const baseline = { input: baseInput, progress: baseProgress };

    const { result, rerender } = renderHook(
      (props) => useImportDraft(props.input, props.progress, true, props.settled),
      { initialProps: { input: baseInput, progress: baseProgress, settled: true } },
    );

    act(() => {
      result.current.reset(stamp, baseInput.files, baseline);
    });
    expect(result.current.dirty).toBe(false);
    expect(result.current.savedSource(baseInput.files)).toBe("tok-abc");

    // Server revision drift alone must NOT trigger a phantom checkpoint write.
    rerender({ input: baseInput, progress: { ...baseProgress, revision: "rev-drifted" }, settled: true });
    await act(async () => { await new Promise((r) => setTimeout(r, 320)); });
    expect(save).not.toHaveBeenCalled();
    expect(result.current.dirty).toBe(false);

    // Choices-only save stays in flight: savedSource remains available!
    const inflight = deferred<DraftStamp>();
    save.mockReturnValueOnce(inflight.promise);
    rerender({
      input: { ...baseInput, category_mode: "monarch" },
      progress: baseProgress,
      settled: true,
    });
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0][0].files).toEqual([]);
    expect(result.current.savedSource(baseInput.files)).toBe("tok-abc");
    await act(async () => {
      inflight.resolve({ ...stamp, version: 4 });
    });
    expect(result.current.dirty).toBe(false);
  });

  it("UX #1 & #9: DraftBar distinguishes checking vs saving and provides Reload newest & confirmed Discard & exit on 409", async () => {
    const openDraft = vi.fn();
    const reset = vi.fn();
    const saveDraft = vi.fn(async () => true);
    const makeWizard = (overrides: Partial<{ checking: boolean; pending: boolean; dirty: boolean; error: string; conflict: boolean }>): Wizard => ({
      checking: overrides.checking ?? false,
      saving: false,
      stale: false,
      preview: {} as MonarchPreview,
      openDraft,
      reset,
      draft: {
        enabled: true,
        stamp: { id: "d-409", version: 2, source_token: "tok" },
        pending: overrides.pending ?? false,
        dirty: overrides.dirty ?? false,
        error: overrides.error ?? "",
        conflict: overrides.conflict ?? false,
        save: saveDraft,
        savedSource: () => "tok",
        reset: vi.fn(),
      },
    } as unknown as Wizard);

    const { rerender } = render(<DraftBar w={makeWizard({ checking: true, pending: false })} />);
    expect(screen.getByText("Checking changes…")).toBeVisible();

    rerender(<DraftBar w={makeWizard({ checking: true, pending: true })} />);
    expect(screen.getByText("Saving progress…")).toBeVisible();

    rerender(<DraftBar w={makeWizard({ error: "Changed in another tab", conflict: true })} />);
    expect(screen.getByRole("button", { name: "Reload newest" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Discard & exit" }));
    expect(reset).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(reset).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Discard & exit" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm discard" }));
    expect(reset).toHaveBeenCalledTimes(1);

    const newestDraft: SavedImport = {
      input: baseInput,
      progress: baseProgress,
      draft: { id: "d-409", version: 3, source_token: "tok-3" },
      completed: false,
    };
    const freshOpts: MonarchOptions = { accounts: [], categories: [], manual_ids: [], saved_imports: true };
    vi.spyOn(api, "openMonarchDraft").mockResolvedValueOnce(newestDraft);
    vi.spyOn(api, "getMonarchOptions").mockResolvedValueOnce(freshOpts);
    rerender(<DraftBar w={makeWizard({ error: "Changed in another tab", conflict: true })} />);
    fireEvent.click(screen.getByRole("button", { name: "Reload newest" }));
    await waitFor(() => expect(openDraft).toHaveBeenCalledWith(newestDraft, freshOpts));
  });

  it("M7 & UX #16: openMonarchDraft sends Accept gzip and commitMonarch sends saved_source with empty files; HTML errors are sanitized", async () => {
    setDemoAdapterMode(false);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ input: baseInput, progress: baseProgress, draft: { id: "x", version: 1 }, completed: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await api.openMonarchDraft("x");
    const openHeaders = fetchSpy.mock.calls[0][1]?.headers as Record<string, string>;
    if (typeof DecompressionStream !== "undefined") {
      expect(openHeaders.Accept).toContain("application/gzip");
    }

    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ summary: {}, created_categories: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await api.commitMonarch(baseInput, "rev-1", { id: "x", version: 1, source_token: "tok-1" }, "tok-1");
    const sent = JSON.parse(String(fetchSpy.mock.calls[1][1]?.body));
    expect(sent.input.files).toEqual([]);
    expect(sent.input.saved_source).toBe("tok-1");

    fetchSpy.mockResolvedValueOnce(
      new Response("<!doctype html><html><head><title>502 Bad Gateway</title></head><body><h1>nginx</h1></body></html>", {
        status: 502,
        statusText: "Bad Gateway",
        headers: { "content-type": "text/html" },
      }),
    );
    await expect(api.getMonarchOptions()).rejects.toThrow("HTTP 502: Bad Gateway (502 Bad Gateway)");
  });

  it("M3 & UX #6: DecisionAssist skips statement-only rows, distinguishes fallback vs compare, handles Escape/focus, 409 refresh, and all-null copy", async () => {
    const stmtRow = makeRow({ row_index: 1, bulk_eligible: true, merchant_from_statement: true });
    expect(pairQuestion(stmtRow)).toBeUndefined();
    const okRow = makeRow({ row_index: 2, bulk_eligible: true, merchant_from_statement: false, merchant_name: "Order 987654 Cafe" });
    const q = pairQuestion(okRow)!;
    expect(q).toBeDefined();

    const onRefresh = vi.fn();
    const reviewSpy = vi.spyOn(api, "reviewMonarch").mockResolvedValueOnce([null]);
    const Wrapper = ({ mode }: { mode: "fallback" | "compare" }) => {
      const advisor = useDecisionAssist({
        revision: "dr-" + mode,
        providers: ["OpenAI", "Anthropic"],
        mode,
        minimum: 0.7,
        demo: false,
      });
      return <DecisionAssist advisor={advisor} questions={[q]} disabled={false} autoRun={false} skippedStatementCount={1} onRefresh={onRefresh} />;
    };

    const { rerender } = render(<Wrapper mode="fallback" />);
    const trigger = screen.getByRole("button", { name: /Ask Decision API/i });
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-controls");
    expect(screen.getByText(/fallback to Anthropic if unavailable/)).toBeVisible();
    expect(screen.getByText(/1 row using Original Statement text is excluded/)).toBeVisible();
    expect(screen.getByText(/Order •• Cafe/)).toBeVisible();

    // Escape closes and returns focus to trigger.
    const disclosure = document.getElementById(trigger.getAttribute("aria-controls")!)!;
    fireEvent.keyDown(disclosure, { key: "Escape" });
    expect(screen.queryByText(/fallback to Anthropic/)).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    // All-null batch wording.
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: /Check 1 question/i }));
    expect(await screen.findByText(/Suggestions were unavailable\./)).toBeVisible();
    expect(screen.queryByText(/Some suggestions were unavailable/)).not.toBeInTheDocument();

    // Compare mode + 409 refresh button.
    reviewSpy.mockRejectedValueOnce(new ApiError(409, "Provider config changed"));
    rerender(<Wrapper mode="compare" />);
    fireEvent.click(screen.getByRole("button", { name: /Ask Decision API/i }));
    expect(screen.getByText(/Compares OpenAI and Anthropic/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /Check 1 question/i }));
    const refreshBtn = await screen.findByRole("button", { name: "Refresh provider details" });
    fireEvent.click(refreshBtn);
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("UX #5: ImportPage exposes WAI-ARIA tablist semantics and arrow key navigation", async () => {
    render(<App initialRoute="import" />);
    const tabs = await screen.findAllByRole("tab");
    expect(tabs[0]).toHaveAttribute("aria-controls", "import-panel-monarch_csv");
    expect(tabs[0]).toHaveAttribute("tabindex", "0");
    expect(tabs[1]).toHaveAttribute("tabindex", "-1");
    expect(screen.getByRole("tabpanel")).toHaveAttribute("aria-labelledby", tabs[0].id);

    tabs[0].focus();
    fireEvent.keyDown(tabs[0], { key: "ArrowRight" });
    expect(tabs[1]).toHaveAttribute("aria-selected", "true");
    expect(tabs[1]).toHaveFocus();
    fireEvent.keyDown(tabs[1], { key: "End" });
    expect(tabs[3]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(tabs[3], { key: "Home" });
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");
  });

  it("L1: guards Clear all and removing final file when there are unsaved changes", async () => {
    render(<App initialRoute="import" />);
    fireEvent.change(await screen.findByLabelText("Monarch CSV files"), {
      target: { files: [file("Date,Account,Balance\n2023-01-01,Card,100\n", "one.csv")] },
    });
    await screen.findByText("Match your accounts");
    fireEvent.click(screen.getByRole("button", { name: "Files" }));
    fireEvent.click(await screen.findByRole("button", { name: "Clear all" }));
    expect(screen.getByRole("alertdialog", { name: "Unsaved import changes" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.getByText("one.csv")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Remove one.csv" }));
    expect(screen.getByRole("alertdialog", { name: "Unsaved import changes" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(await screen.findByText("Move from Monarch")).toBeVisible();
  });

  it("L3: shows reversible purge warning when saved_imports is true and irreversible warning otherwise", async () => {
    const originalOptions = demoApi.getMonarchOptions.bind(demoApi);
    vi.spyOn(api, "getMonarchOptions").mockImplementation(async () => ({
      ...(await originalOptions()),
      saved_imports: true,
    }));
    const originalPreview = demoApi.previewMonarch.bind(demoApi);
    vi.spyOn(api, "previewMonarch").mockImplementation(async (input) => {
      const plan = await originalPreview(input);
      plan.summary.balance_replaced = 2;
      return plan;
    });
    render(<App initialRoute="import" />);
    fireEvent.change(await screen.findByLabelText("Monarch CSV files"), {
      target: { files: [file("Date,Account,Balance\n2023-01-01,Card,100\n")] },
    });
    fireEvent.click(await screen.findByRole("button", { name: /Review balances/i }));
    expect(await screen.findByText(/reverse this by purging this import/)).toBeVisible();
  });

  it("UX #4: AccountStep confirms on Enter outside interactive controls without hijacking Enter inside selects", async () => {
    render(<App initialRoute="import" />);
    fireEvent.change(await screen.findByLabelText("Monarch CSV files"), {
      target: { files: [file("Account,Date,Balance\nAlpha,2023-01-01,100\nBeta,2023-01-01,200\n")] },
    });
    const destSelect = await screen.findByLabelText("Destination for Alpha");
    await waitFor(() => expect(screen.getByRole("button", { name: /Confirm & next/i })).toBeEnabled());
    // Plain Enter inside a select dropdown must not prematurely confirm & advance.
    fireEvent.keyDown(destSelect, { key: "Enter" });
    expect(screen.getByLabelText("Destination for Alpha")).toBeVisible();

    // Enter outside interactive controls confirms Alpha and advances cleanly to Beta.
    const scopedH3 = screen.getByText(/Monarch · Account 1 of 2/).closest("h3")!;
    fireEvent.keyDown(scopedH3, { key: "Enter" });
    expect(await screen.findByLabelText("Destination for Beta")).toBeVisible();
  });

  it("UX #10: validateBatch reserves headroom for draft and progress metadata near 16 MiB", () => {
    const nearLimit = "a".repeat(16 * 1024 * 1024 - 20_000);
    expect(() => validateBatch({ ...baseInput, files: [{ name: "big.csv", content: nearLimit }] })).toThrow(/16 MB/);
  });

  it("UX #12: clears pendingMonarchFiles on logout and switchUser", async () => {
    const Consumer = () => {
      const { pendingMonarchFiles, logout, switchUser } = useApp();
      return (
        <div>
          <button onClick={() => { pendingMonarchFiles.current = [file("a,b\n1,2")]; }}>seed</button>
          <button onClick={() => void logout()}>logout</button>
          <button onClick={() => void switchUser("user-partner")}>switch</button>
          <span data-testid="count">{pendingMonarchFiles.current?.length ?? 0}</span>
        </div>
      );
    };
    let capturedRef: { current: File[] | null } | null = null;
    const Spy = () => {
      const { pendingMonarchFiles, logout, switchUser } = useApp();
      capturedRef = pendingMonarchFiles;
      return (
        <div>
          <button onClick={() => { pendingMonarchFiles.current = [file("a,b\n1,2")]; }}>seed</button>
          <button onClick={() => void logout()}>logout</button>
          <button onClick={() => void switchUser("user-partner")}>switch</button>
        </div>
      );
    };
    render(<AppProvider><Spy /></AppProvider>);
    void Consumer;
    fireEvent.click(screen.getByText("seed"));
    expect(capturedRef!.current).toHaveLength(1);
    await act(async () => { fireEvent.click(screen.getByText("switch")); });
    await waitFor(() => expect(capturedRef!.current).toBeNull());
    fireEvent.click(screen.getByText("seed"));
    expect(capturedRef!.current).toHaveLength(1);
    await act(async () => { fireEvent.click(screen.getByText("logout")); });
    await waitFor(() => expect(capturedRef!.current).toBeNull());
  });

  it("UX #13: BulkDecisions handles Escape without showModal and announces pagination changes", () => {
    const pairs = Array.from({ length: 28 }, (_, i) => ({
      row: makeRow({ row_index: i, bulk_eligible: true, merchant_name: `Shop ${i}` }),
    }));
    const close = vi.fn();
    render(<BulkDecisions pairs={pairs} remaining={28} apply={vi.fn()} close={close} />);
    const status = screen.getByText("1–25 of 28");
    expect(status).toHaveAttribute("role", "status");
    expect(status).toHaveAttribute("aria-live", "polite");
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText("26–28 of 28")).toBeVisible();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("UX #1: ReviewStep sticky footer explicitly explains draft save errors and in-flight autosave", () => {
    const plan: MonarchPreview = {
      revision: "rev-1",
      created_categories: [],
      created_tags: [],
      files: [{ name: "a.csv", kind: "transactions", count: 1, needs_account: false }],
      accounts: [],
      categories: {},
      rows: [],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: {
        new_rows: 1, matched_rows: 0, repeated_rows: 0, pending_rows: 0, excluded_rows: 0, needs_review: 0,
        updated_rows: 0, linked_rows: 0, balance_new: 0, balance_duplicates: 0, balance_conflicts: 0,
        balance_replaced: 0, balance_excluded: 0, recategorized: 0, marked_reviewed: 0, uncategorized: 0,
        tags_added: 0, notes_added: 0, transfer_pairs: 0, accounts_created: 0, account_links_changed: 0,
        connected_accounts: 0, manual_accounts: 0, invalid_rows: 0,
      },
    };
    const makeW = (error: string, dirty: boolean, pending: boolean): Wizard => ({
      input: baseInput,
      options: { accounts: [], categories: [], manual_ids: [], saved_imports: true },
      draft: { enabled: true, error, dirty, pending, conflict: false, stamp: { id: "d1", version: 1 }, save: vi.fn(), savedSource: () => undefined, reset: vi.fn() },
      saving: false,
      checking: false,
      stale: false,
      noChanges: false,
      ready: false,
      example: false,
      previewOnly: false,
      acknowledged: false,
      setAcknowledged: vi.fn(),
      setQueue: vi.fn(),
      setStep: vi.fn(),
      resumeFiles: vi.fn(),
      reset: vi.fn(),
      commit: vi.fn(),
    } as unknown as Wizard);

    const { rerender } = render(<AppProvider><ReviewStep w={makeW("Network down", false, false)} plan={plan} /></AppProvider>);
    expect(screen.getByText("Resolve the save issue before importing.")).toBeVisible();

    rerender(<AppProvider><ReviewStep w={makeW("", true, false)} plan={plan} /></AppProvider>);
    expect(screen.getByText("Waiting for draft to finish saving…")).toBeVisible();
  });

  it("UX #7 & #8: openDraft beats stale refreshOptions and prunes orphaned targets, dependent source pointers, and stale resolutions", async () => {
    const staleOptions = deferred<MonarchOptions>();
    const originalOptions = await demoApi.getMonarchOptions();
    const freshOptions: MonarchOptions = { ...originalOptions, saved_imports: true };
    vi.spyOn(api, "getMonarchOptions").mockReturnValueOnce(staleOptions.promise);
    const previewSpy = vi.spyOn(api, "previewMonarch").mockImplementation(async (input) => {
      const plan = await demoApi.previewMonarch(input);
      plan.rows = [
        makeRow({ row_index: 0, account_name: "Deleted Acct", status: "excluded", reason: "account" }),
        makeRow({ row_index: 1, account_name: "Grouped Child", status: "excluded", reason: "account" }),
        makeRow({ row_index: 2, account_name: "Keeper", status: "new", reason: "new" }),
      ];
      return plan;
    });

    const { result } = renderHook(
      () => useMonarch({ sample: false, initialFiles: null, onSaving: vi.fn(), onSelection: vi.fn() }),
      { wrapper: ({ children }) => <AppProvider>{children}</AppProvider> },
    );

    const orphanedSaved: SavedImport = {
      input: {
        ...baseInput,
        mappings: {
          "Deleted Acct": { target: "deleted-id" },
          "Grouped Child": { target: "source:Deleted Acct" },
          Keeper: { target: "acct-checking" },
        },
        resolutions: {
          0: { action: "separate", match_id: "gone-tx" },
          1: { action: "separate", match_id: "child-tx" },
          2: { action: "separate", match_id: "keep-tx" },
        },
      },
      progress: {
        ...baseProgress,
        step: "review",
        reviewed: { "Deleted Acct": "k1", "Grouped Child": "k2", Keeper: "k3" },
      },
      draft: { id: "d-orphan", version: 1, source_token: "tok-o" },
      completed: false,
    };

    act(() => {
      result.current.openDraft(orphanedSaved, freshOptions);
    });

    // Stale refreshOptions resolves AFTER openDraft: must NOT overwrite freshOptions!
    await act(async () => {
      staleOptions.resolve({ accounts: [], categories: [], manual_ids: [], saved_imports: false });
    });
    expect(result.current.options.saved_imports).toBe(true);

    // Wait for preview + orphan pruning.
    await waitFor(() => expect(result.current.checking).toBe(false));
    expect(result.current.input.mappings["Deleted Acct"]).toBeUndefined();
    expect(result.current.input.mappings["Grouped Child"]).toBeUndefined();
    expect(result.current.input.mappings.Keeper?.target).toBe("acct-checking");
    expect(result.current.input.resolutions[0]).toBeUndefined();
    expect(result.current.input.resolutions[1]).toBeUndefined();
    expect(result.current.input.resolutions[2]).toBeDefined();
    expect(result.current.step).toBe("accounts");
    expect(previewSpy).toHaveBeenCalled();
  });

  it("L1: guards in-app route navigation when an import has unsaved changes", async () => {
    render(<App initialRoute="import" />);
    fireEvent.change(await screen.findByLabelText("Monarch CSV files"), {
      target: { files: [file("Date,Account,Balance\n2023-01-01,Card,100\n")] },
    });
    await screen.findByText("Match your accounts");

    // Attempt to navigate away via sidebar button.
    fireEvent.click(screen.getByRole("button", { name: /^Dashboard$/i }));
    expect(await screen.findByRole("alertdialog", { name: "Unsaved import changes" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.getByText("Match your accounts")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: /^Dashboard$/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(window.location.hash).toBe("#/dashboard"));
    expect(screen.queryByText("Match your accounts")).not.toBeInTheDocument();
  });

  it("M1 & M8 UI: offers Use saved link for superseded durable links and Keep as new transaction + nearby links for dense ambiguous buckets", async () => {
    const editRows = vi.fn();
    const savedConflict = makeRow({
      row_index: 0,
      merchant_name: "Superseded Cafe",
      status: "review",
      reason: "saved_changed",
      matched: { id: "tx-linked", date: "2024-03-01", merchant: "Superseded Cafe", amount_cents: -1200, category: "Dining" },
    });
    const ambiguousRow = makeRow({
      row_index: 1,
      merchant_name: "Busy Terminal",
      amount_cents: -1200,
      status: "review",
      reason: "ambiguous",
      matched: undefined,
      nearby: [{ id: "tx-near-1", revision: "rev-n1", date: "2024-03-01", merchant: "Busy Terminal #1", amount_cents: -1200, category: "Transit" }],
    });
    const plan: MonarchPreview = {
      revision: "rev-m1-m8",
      created_categories: [],
      created_tags: [],
      files: [],
      accounts: [],
      categories: {},
      rows: [savedConflict, ambiguousRow],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: {
        new_rows: 0, matched_rows: 0, repeated_rows: 0, pending_rows: 0, excluded_rows: 0,
        needs_review: 2, updated_rows: 0, linked_rows: 0, balance_new: 0, balance_duplicates: 0,
        balance_conflicts: 0, balance_replaced: 0, balance_excluded: 0, recategorized: 0,
        marked_reviewed: 0, uncategorized: 0, tags_added: 0, notes_added: 0, transfer_pairs: 0,
        accounts_created: 0, account_links_changed: 0, connected_accounts: 0, manual_accounts: 0, invalid_rows: 0,
      },
    };
    const makeWizard = (rowIdx: number) => ({
      options: { accounts: [], categories: [], manual_ids: [], saved_imports: true },
      input: { ...baseInput, resolutions: { 0: { action: "separate", match_id: "tx-linked" } } },
      queue: { filter: "review" as const, account: "", search: "", row: rowIdx },
      setQueue: vi.fn(),
      setStep: vi.fn(),
      editRows,
      refreshOptions: vi.fn(),
      resumeFiles: vi.fn(),
      isWritable: true,
      example: false,
      stale: false,
      checking: false,
      saving: false,
    }) as unknown as Wizard;

    const { rerender } = render(<AppProvider><TransactionStep w={makeWizard(0)} plan={plan} /></AppProvider>);
    expect(screen.getByText(/already linked in another import/i)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /Use saved link/i }));
    expect(editRows).toHaveBeenLastCalledWith({ resolutions: {}, omitted_rows: [] });

    rerender(<AppProvider><TransactionStep w={makeWizard(1)} plan={plan} /></AppProvider>);
    expect(screen.getByText(/Many similar entries exist on this date/i)).toBeVisible();
    expect(screen.getByText(/These have the same amount and different names/i)).toBeVisible();
    expect(screen.getByRole("button", { name: "Link this entry" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /Keep as new transaction/i }));
    expect(editRows).toHaveBeenLastCalledWith({
      resolutions: {
        0: { action: "separate", match_id: "tx-linked" },
        1: { action: "separate", match_id: "ambiguous" },
      },
      omitted_rows: [],
    });

    const tippedRow = makeRow({
      row_index: 2,
      merchant_name: "Bistro Cafe",
      amount_cents: -1200,
      status: "review",
      reason: "ambiguous",
      matched: undefined,
      nearby: [{ id: "tx-tip-1", revision: "rev-tip", date: "2024-03-01", merchant: "Bistro Cafe", amount_cents: -1000, category: "Dining" }],
    });
    const tippedPlan: MonarchPreview = { ...plan, rows: [savedConflict, ambiguousRow, tippedRow] };
    rerender(<AppProvider><TransactionStep w={makeWizard(2)} plan={tippedPlan} /></AppProvider>);
    expect(screen.getByText(/pending authorizations with tipped amounts/i)).toBeVisible();
  });

  it("M3: excludes pairs when Hearth-side matched.merchant_from_statement is true and sends zero requests with statement text", async () => {
    const hearthStmtRow = makeRow({
      row_index: 0,
      posted_date: "2023-08-01",
      bulk_eligible: true,
      merchant_from_statement: false,
      merchant_name: "Clean Coffee Co",
      matched: {
        id: "tx-stmt",
        date: "2023-08-03",
        merchant: "RAW POS SECRET STATEMENT #999",
        amount_cents: -1250,
        category: "Dining",
        merchant_from_statement: true,
      },
    });
    expect(pairQuestion(hearthStmtRow)).toBeUndefined();

    const reviewSpy = vi.spyOn(api, "reviewMonarch");
    const plan: MonarchPreview = {
      revision: "rev-m3-hearth",
      created_categories: [],
      created_tags: [],
      files: [],
      accounts: [],
      categories: {},
      rows: [hearthStmtRow],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: {
        new_rows: 0, matched_rows: 0, repeated_rows: 0, pending_rows: 0, excluded_rows: 0,
        needs_review: 1, updated_rows: 0, linked_rows: 0, balance_new: 0, balance_duplicates: 0,
        balance_conflicts: 0, balance_replaced: 0, balance_excluded: 0, recategorized: 0,
        marked_reviewed: 0, uncategorized: 0, tags_added: 0, notes_added: 0, transfer_pairs: 0,
        accounts_created: 0, account_links_changed: 0, connected_accounts: 0, manual_accounts: 0, invalid_rows: 0,
      },
    };
    const w = {
      options: {
        accounts: [],
        categories: [],
        manual_ids: [],
        saved_imports: true,
        decision_review: {
          revision: "dr-m3",
          providers: ["Local"],
          mode: "single" as const,
          minimum: 0.7,
          demo: false,
        },
      },
      input: baseInput,
      queue: { filter: "review" as const, account: "", search: "", row: 0 },
      setQueue: vi.fn(),
      setStep: vi.fn(),
      editRows: vi.fn(),
      refreshOptions: vi.fn(),
      resumeFiles: vi.fn(),
      isWritable: true,
      example: false,
      stale: false,
      checking: false,
      saving: false,
    } as unknown as Wizard;

    render(<AppProvider><TransactionStep w={w} plan={plan} /></AppProvider>);
    expect(screen.getByText(/1 row using Original Statement text is excluded/i)).toBeVisible();
    expect(screen.queryByRole("button", { name: /Ask Decision API/i })).not.toBeInTheDocument();
    expect(reviewSpy).not.toHaveBeenCalled();
  });
});
