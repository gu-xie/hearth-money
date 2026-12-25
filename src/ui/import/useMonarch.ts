import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, ApiError } from "../../contracts/api";
import type { AccountMapping, MonarchAccount, MonarchFile, MonarchInput, MonarchOptions, MonarchPreview, MonarchReceipt } from "../../contracts/monarch";
import type { AutoFillAccountEntry, AutoMappedCategoryEntry, ClearedField, ImportProgress, MonarchStep, ReviewQueue, SavedImport } from "../../contracts/monarch";
import { useImportDraft } from "./useImportDraft";
import { dict, proposedInput, reviewKey, setOwn, stripAutoFilledEvidence } from "./accountReview";
import type { AiStatus, Connection, SyncSettings } from "../../contracts/types";
import { SAMPLE_MONARCH_CSV } from "../../demo/sampleMonarchCsv";
import { useApp } from "../../state/AppContext";
import {
  CACHE_KEYS,
  dedupeFetch,
  getFreshCached,
  invalidateCache,
  METADATA_CACHE_TTL_MS,
  setCached,
  withSuppressedSseEcho,
} from "../../state/dataCache";
import { hasValidAiStatus } from "../settings/AiInferenceConfigSection";
import { readMonarchFiles, validateBatch } from "./files";

export type Step = MonarchStep | "done";
export interface LatestWizardState {
  input: MonarchInput;
  reviewed: ReadonlyMap<string, string>;
  preview: MonarchPreview | null;
  autoFilled: Record<string, AutoFillAccountEntry>;
  clearedFields: Record<string, ClearedField[]>;
}
export type EditInput =
  | Partial<MonarchInput>
  | ((current: MonarchInput, latest: LatestWizardState) => Partial<MonarchInput> | null);
type ResumeSnapshot = {
  input: MonarchInput;
  example: boolean;
  autoFilled: Record<string, AutoFillAccountEntry>;
  clearedFields: Record<string, ClearedField[]>;
  autoMappedCategories: Record<string, AutoMappedCategoryEntry>;
  clearedCategories: string[];
  clearedAutoTxRows: number[];
  reviewed: Map<string, string>;
};
type CategoryChoices = Pick<MonarchInput, "category_mode" | "category_mappings" | "skip_tags">;
export interface LeaveGuardHandle {
  needsGuard: boolean;
  canSave: boolean;
  reason: string;
  save: () => Promise<boolean>;
}
export interface WizardProps {
  sample: boolean;
  initialFiles: File[] | null;
  onSaving: (saving: boolean) => void;
  onSelection: (hasDraft: boolean) => void;
  leaveGuardRef?: React.MutableRefObject<LeaveGuardHandle | null>;
}

const blank = (): MonarchInput => ({
  files: [], mappings: {}, category_mode: "hearth", category_mappings: {},
  recategorize_matches: false, mark_categorized_reviewed: false, skip_tags: false, session_tag: null, resolutions: {}, omitted_rows: [],
});
const sampleFiles = (): MonarchFile[] => [
  { name: "Sample transactions.csv", content: SAMPLE_MONARCH_CSV },
  { name: "Sample balances.csv", content: [
    "Date,Account,Balance",
    "2025-09-30,Joint Checking,1280.41",
    "2025-10-31,Joint Checking,1350.22",
    "2025-09-30,Household Sapphire Reserve,-93.00",
    "2025-10-31,Household Sapphire Reserve,-132.06",
  ].join("\n") },
];

function errorMessage(error: unknown) {
  if (error instanceof ApiError && error.status === 413) {
    return "This upload is too large. Split the export by account or date and try again.";
  }
  if (error instanceof ApiError && error.status === 404) {
    return "Your vault does not support guided imports yet. Update Hearth Vault, then retry.";
  }
  return error instanceof Error ? error.message : "Unable to read this export. Please try again.";
}

export function useMonarch({ sample, initialFiles, onSaving, onSelection }: WizardProps) {
  const { isWritable, demoMode, triggerRefresh } = useApp();
  const [step, setStep] = useState<Step>("files");
  const [input, setInput] = useState<MonarchInput>(blank);
  const [preview, setPreview] = useState<MonarchPreview | null>(null);
  const [resume, setResume] = useState<ResumeSnapshot | null>(null);
  const [receipt, setReceipt] = useState<MonarchReceipt | null>(null);
  const [previousChoices, setPreviousChoices] = useState<CategoryChoices | null>(null);
  const [options, setOptions] = useState<MonarchOptions>({ accounts: [], categories: [], manual_ids: [] });
  const [connections, setConnections] = useState<Connection[]>([]);
  const [sync, setSync] = useState<SyncSettings | null>(null);
  const [localOnly, setLocalOnly] = useState<boolean | null>(null);
  const [checking, setChecking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [optionsError, setOptionsError] = useState("");
  const [example, setExample] = useState(sample);
  const [linked, setLinked] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [stale, setStale] = useState(false);
  const [currentAccount, setCurrentAccount] = useState<string | null>(null);
  const [queue, setQueue] = useState<ReviewQueue | null>(null);
  const [notice, setNotice] = useState("");
  const [reopenedCopy, setReopenedCopy] = useState(false);
  const [draftOptOut, setDraftOptOut] = useState(false);
  const [reviewed, setReviewed] = useState(new Map<string, string>());
  const [autoFilled, setAutoFilled] = useState<Record<string, AutoFillAccountEntry>>({});
  const [clearedFields, setClearedFields] = useState<Record<string, ClearedField[]>>({});
  const [autoMappedCategories, setAutoMappedCategories] = useState<Record<string, AutoMappedCategoryEntry>>({});
  const [clearedCategories, setClearedCategories] = useState<string[]>([]);
  const [clearedAutoTxRows, setClearedAutoTxRows] = useState<number[]>([]);
  const inputRef = useRef<MonarchInput>(input);
  const reviewedRef = useRef<Map<string, string>>(reviewed);
  const autoFilledRef = useRef<Record<string, AutoFillAccountEntry>>(autoFilled);
  const clearedFieldsRef = useRef<Record<string, ClearedField[]>>(clearedFields);
  const autoMappedCategoriesRef = useRef<Record<string, AutoMappedCategoryEntry>>(autoMappedCategories);
  const clearedCategoriesRef = useRef<string[]>(clearedCategories);
  const clearedAutoTxRowsRef = useRef<number[]>(clearedAutoTxRows);
  const previewRef = useRef<MonarchPreview | null>(preview);
  const exampleRef = useRef<boolean>(example);
  const setInputSync = useCallback((next: MonarchInput) => {
    inputRef.current = next;
    setInput(next);
  }, []);
  const setReviewedSync = useCallback((updater: Map<string, string> | ((prev: Map<string, string>) => Map<string, string>)) => {
    const next = typeof updater === "function" ? updater(reviewedRef.current) : updater;
    reviewedRef.current = next;
    setReviewed(next);
  }, []);
  const setAutoFilledSync = useCallback((
    updater:
      | Record<string, AutoFillAccountEntry>
      | ((prev: Record<string, AutoFillAccountEntry>) => Record<string, AutoFillAccountEntry>),
  ) => {
    const next = typeof updater === "function" ? updater(autoFilledRef.current) : updater;
    autoFilledRef.current = next;
    setAutoFilled(next);
  }, []);
  const setClearedFieldsSync = useCallback((
    updater:
      | Record<string, ClearedField[]>
      | ((prev: Record<string, ClearedField[]>) => Record<string, ClearedField[]>),
  ) => {
    const next = typeof updater === "function" ? updater(clearedFieldsRef.current) : updater;
    clearedFieldsRef.current = next;
    setClearedFields(next);
  }, []);
  const setAutoMappedCategoriesSync = useCallback((
    updater:
      | Record<string, AutoMappedCategoryEntry>
      | ((prev: Record<string, AutoMappedCategoryEntry>) => Record<string, AutoMappedCategoryEntry>),
  ) => {
    const next = typeof updater === "function" ? updater(autoMappedCategoriesRef.current) : updater;
    autoMappedCategoriesRef.current = next;
    setAutoMappedCategories(next);
  }, []);
  const setClearedCategoriesSync = useCallback((
    updater: string[] | ((prev: string[]) => string[]),
  ) => {
    const next = typeof updater === "function" ? updater(clearedCategoriesRef.current) : updater;
    clearedCategoriesRef.current = next;
    setClearedCategories(next);
  }, []);
  const setClearedAutoTxRowsSync = useCallback((
    updater: number[] | ((prev: number[]) => number[]),
  ) => {
    const next = typeof updater === "function" ? updater(clearedAutoTxRowsRef.current) : updater;
    clearedAutoTxRowsRef.current = next;
    setClearedAutoTxRows(next);
  }, []);
  const setPreviewSync = useCallback((next: MonarchPreview | null) => {
    previewRef.current = next;
    setPreview(next);
  }, []);
  const setExampleSync = useCallback((next: boolean) => {
    exampleRef.current = next;
    setExample(next);
  }, []);
  const getLatestState = useCallback((): LatestWizardState => ({
    input: inputRef.current,
    reviewed: reviewedRef.current,
    preview: previewRef.current,
    autoFilled: autoFilledRef.current,
    clearedFields: clearedFieldsRef.current,
  }), []);
  const keyFor = (a: MonarchAccount) => reviewKey(a, preview?.accounts, input.mappings);
  const isReviewed = (a: MonarchAccount) => !!a.target && !a.issues?.length && reviewed.get(a.name) === keyFor(a);
  const accountsReviewed = example || !!input.attach || !!preview?.accounts.every(isReviewed);
  const confirmAccount = (a: MonarchAccount) => {
    if (!stale && !checking && a.target) setReviewedSync((previous) => new Map(previous).set(a.name, keyFor(a)));
  };
  const confirmAccounts = (accounts: MonarchAccount[]) => {
    if (stale || checking || !accounts.length) return;
    setReviewedSync((previous) => {
      const next = new Map(previous);
      for (const a of accounts) {
        if (a.bulk_ready === true && a.target && !a.issues?.length) next.set(a.name, keyFor(a));
      }
      return next;
    });
  };
  // Keep untouched proposals separate from edits. A new batch, a refreshed
  // vault or a newly connected bank can change which destination is best.
  const automatic = useRef(new WeakSet<object>());
  const active = useRef<AbortController | null>(null);
  const optionsVersion = useRef(0);
  const pendingOrphanAccounts = useRef<Set<string> | null>(null);
  const saveLock = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const progress = useMemo<ImportProgress>(() => ({
    step: step === "done" ? "files" : step,
    reviewed: Object.fromEntries(reviewed),
    automatic: Object.entries(input.mappings).filter(([, choice]) => automatic.current.has(choice)).map(([name]) => name),
    remaining: preview?.summary.needs_review ?? 0, revision: preview?.revision ?? "",
    account: currentAccount, queue,
    ...(preview ? {
      accounts_reviewed: preview.accounts.filter((a) => !!a.target && !a.issues?.length && reviewed.get(a.name) === reviewKey(a, preview.accounts, input.mappings)).length,
      accounts_total: preview.accounts.length,
    } : {}),
    ...(Object.keys(autoFilled).length ? { auto_filled: autoFilled } : {}),
    ...(Object.keys(clearedFields).length ? { cleared_fields: clearedFields } : {}),
    ...(Object.keys(autoMappedCategories).length ? { auto_mapped_categories: autoMappedCategories } : {}),
    ...(clearedCategories.length ? { cleared_categories: clearedCategories } : {}),
    ...(clearedAutoTxRows.length ? { cleared_auto_tx_rows: clearedAutoTxRows } : {}),
  }), [step, reviewed, input.mappings, preview, currentAccount, queue, autoFilled, clearedFields, autoMappedCategories, clearedCategories, clearedAutoTxRows]);
  const draft = useImportDraft(input, progress,
    Boolean(options.saved_imports && !example && !draftOptOut && isWritable && input.files.length && !input.attach && step !== "done"),
    !checking && !stale && !saving && !!preview,
    !reopenedCopy);
  const autosaveActive = Boolean(
    options.saved_imports && !example && !draftOptOut && isWritable && (!reopenedCopy || draft.stamp),
  );

  const { savedSource } = draft;
  const selected = !example && Boolean(input.files.length || input.attach || resume);
  useLayoutEffect(() => {
    onSelection(selected);
    return () => onSelection(false);
  }, [onSelection, selected]);

  const refreshOptions = useCallback(async (optsArg?: { allowCachedMetadata?: boolean }) => {
    const version = ++optionsVersion.current;
    setOptionsError("");
    const allowCached = Boolean(optsArg?.allowCachedMetadata);
    const freshSync = allowCached
      ? getFreshCached<SyncSettings>(CACHE_KEYS.syncSettings, METADATA_CACHE_TTL_MS)
      : undefined;
    const rawFreshAi = allowCached
      ? getFreshCached<AiStatus>(CACHE_KEYS.aiStatus, METADATA_CACHE_TTL_MS)
      : undefined;
    const freshAi = rawFreshAi && hasValidAiStatus(rawFreshAi) ? rawFreshAi : undefined;
    try {
      const [opts, settings, status, providers] = await Promise.all([
        api.getMonarchOptions(),
        freshSync
          ? Promise.resolve(freshSync)
          : dedupeFetch(CACHE_KEYS.syncSettings, () => api.getSyncSettings()).catch(() => null),
        freshAi
          ? Promise.resolve(freshAi)
          : dedupeFetch(CACHE_KEYS.aiStatus, () => api.getAiStatus()).catch(() => null),
        api.getConnections().catch(() => []),
      ]);
      if (version !== optionsVersion.current) return;
      if (!freshSync && settings && typeof settings.enabled === "boolean") {
        setCached(CACHE_KEYS.syncSettings, settings);
      }
      if (!freshAi && status && hasValidAiStatus(status)) {
        setCached(CACHE_KEYS.aiStatus, status);
      }
      setOptions(opts);
      setSync(settings);
      setLocalOnly(status?.local_only_mode ?? null);
      setConnections(providers);
    } catch (err) {
      if (version === optionsVersion.current) setOptionsError(errorMessage(err));
    }
  }, []);

  const cancel = useCallback(() => {
    clearTimeout(timer.current);
    active.current?.abort();
    active.current = null;
  }, []);

  const check = useCallback((draft: MonarchInput, to?: Step, debounce = false, previousRevision?: string, preserveAutomatic = false) => {
    if (saveLock.current) return;
    const next = to && !preserveAutomatic && !draft.attach ? {
      ...draft,
      mappings: Object.fromEntries(Object.entries(draft.mappings).filter(([, decision]) => !automatic.current.has(decision))),
    } : draft;
    cancel();
    const controller = new AbortController();
    active.current = controller;
    setChecking(true);
    setInputSync(next);
    setError("");
    setStale(true);
    setAcknowledged(false);
    const load = async () => {
      try {
        const source = savedSource(next.files);
        if (!source) validateBatch(next);
        let working = next;
        let data = await api.previewMonarch(working, controller.signal, source);
        if (controller.signal.aborted) return;
        const orphanNames = pendingOrphanAccounts.current;
        if (orphanNames?.size) {
          pendingOrphanAccounts.current = null;
          const resolutions = { ...working.resolutions };
          let pruned = false;
          for (const row of data.rows) {
            if (orphanNames.has(row.account_name) && Object.hasOwn(resolutions, row.row_index)) {
              delete resolutions[row.row_index];
              pruned = true;
            }
          }
          if (pruned) {
            working = { ...working, resolutions };
            if (!source) validateBatch(working);
            setInputSync(working);
            data = await api.previewMonarch(working, controller.signal, source);
            if (controller.signal.aborted) return;
          }
        }
        const proposed = proposedInput(working, data);
        if (proposed !== working) {
          if (!source) validateBatch(proposed);
          for (const [name, decision] of Object.entries(proposed.mappings)) {
            if (!Object.hasOwn(working.mappings, name)) automatic.current.add(decision);
          }
          setInputSync(proposed);
          data = await api.previewMonarch(proposed, controller.signal, source);
        }
        if (controller.signal.aborted) return;
        setPreviewSync(data);
        setStale(false);
        if (previousRevision && previousRevision !== data.revision) {
          setNotice("Your vault or the proposed matches changed since the last save. Check the refreshed preview before importing.");
        }
        if (data.files.some((f) => f.needs_account || !f.count)) setStep("files");
        else if (data.blockers.length && !working.attach && (to === "review" || to === "transactions" || to === "categories")) setStep("accounts");
        else if ((to === "review" || to === "transactions") && data.summary.needs_review) setStep("transactions");
        else if (to === "transactions" && !data.rows.length) setStep("review");
        else if (to) setStep(to);
      } catch (err) {
        if (!controller.signal.aborted) setError(errorMessage(err));
      } finally {
        if (!controller.signal.aborted) setChecking(false);
      }
    };
    if (debounce) timer.current = setTimeout(() => void load(), 180);
    else void load();
  }, [cancel, savedSource]);

  const addFiles = useCallback(async (files: File[], base: MonarchInput) => {
    if (files.length === 0 || saveLock.current) return;
    cancel();
    const controller = new AbortController();
    active.current = controller;
    setChecking(true);
    setError("");
    try {
      const added = await readMonarchFiles(files);
      if (controller.signal.aborted) return;
      // Appending files preserves prior source row indexes. The vault checks
      // each decision's candidate ID and revision against the refreshed plan.
      // Clear auto-filled closing dates and sign flips before re-previewing since new files can change evidence.
      const stripped = base.files.length
        ? stripAutoFilledEvidence(base.mappings, autoFilledRef.current, ["closed_on", "invert_balances"])
        : null;
      const next = {
        ...base,
        mappings: stripped?.changed ? stripped.mappings : base.mappings,
        files: [...base.files, ...added],
      };
      setCurrentAccount(null);
      setQueue(null);
      setDraftOptOut(false);
      setReviewedSync(new Map());
      if (!base.files.length) {
        setAutoFilledSync({});
        setClearedFieldsSync({});
        setAutoMappedCategoriesSync({});
        setClearedCategoriesSync([]);
        setClearedAutoTxRowsSync([]);
      } else if (stripped?.changed) {
        setAutoFilledSync(stripped.autoFilled);
      }
      setExampleSync(false);
      setPreviewSync(null);
      setStep("files");
      check(next, "accounts");
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(errorMessage(err));
      setChecking(false);
    }
  }, [cancel, check]);

  useEffect(() => {
    void refreshOptions({ allowCachedMetadata: true });
    if (sample) check({ ...blank(), files: sampleFiles() }, "review");
    else if (initialFiles?.length) void addFiles(initialFiles, blank());
    return () => {
      cancel();
      optionsVersion.current++;
    };
  }, [sample, initialFiles, addFiles, cancel, check, refreshOptions]);

  const reset = () => {
    if (saveLock.current) return;
    cancel();
    pendingOrphanAccounts.current = null;
    setChecking(false);
    draft.reset();
    setReopenedCopy(false);
    setDraftOptOut(false);
    setNotice("");
    setCurrentAccount(null);
    setQueue(null);
    setInputSync(blank());
    setReviewedSync(new Map());
    setAutoFilledSync({});
    setClearedFieldsSync({});
    setAutoMappedCategoriesSync({});
    setClearedCategoriesSync([]);
    setClearedAutoTxRowsSync([]);
    setResume(null);
    setError("");
    setReceipt(null);
    setLinked(false);
    setPreviewSync(null);
    setAcknowledged(false);
    setStale(false);
    setExampleSync(false);
    setStep("files");
  };

  const openDraft = (saved: SavedImport, fresh: MonarchOptions) => {
    if (saveLock.current) return;
    reset();
    optionsVersion.current += 1;
    setOptions(fresh);
    setOptionsError("");
    const { input: original, completed, progress: cursor } = saved;
    // A destination can disappear while a draft is paused. Preserve other
    // mappings, and require a fresh review for each missing destination.
    const restored = {
      ...original,
      mappings: dict(original.mappings),
      category_mappings: dict(original.category_mappings),
      ...(original.category_fallbacks ? { category_fallbacks: dict(original.category_fallbacks) } : {}),
      resolutions: { ...original.resolutions },
    };
    const confirmations = new Map(Object.entries(cursor.reviewed ?? {}));
    const accounts = new Set(fresh.accounts.filter((a) => a.currency.toUpperCase() === "USD").map((a) => a.id));
    const categories = new Set(fresh.categories.map((c) => c.id));
    const orphanedAccounts = new Set<string>();
    let orphaned = false;
    for (const [name, { target }] of Object.entries(restored.mappings)) {
      if (["new", "skip"].includes(target) || target.startsWith("source:") || accounts.has(target)) continue;
      delete restored.mappings[name];
      confirmations.delete(name);
      orphanedAccounts.add(name);
      orphaned = true;
    }
    // Prune any source:<name> pointers whose target account was deleted (including chained pointers).
    let prunedPointer = true;
    while (prunedPointer) {
      prunedPointer = false;
      for (const [name, { target }] of Object.entries(restored.mappings)) {
        if (!target.startsWith("source:")) continue;
        const targetName = target.slice("source:".length);
        if (orphanedAccounts.has(targetName) || (Object.hasOwn(restored.mappings, targetName) && restored.mappings[targetName].target === "skip")) {
          delete restored.mappings[name];
          confirmations.delete(name);
          orphanedAccounts.add(name);
          orphaned = true;
          prunedPointer = true;
        }
      }
    }
    for (const [name, target] of Object.entries(restored.category_mappings)) {
      if (["source", "review"].includes(target) || categories.has(target)) continue;
      restored.category_mappings[name] = "review";
      orphaned = true;
    }
    if (restored.category_fallbacks) {
      for (const [name, target] of Object.entries(restored.category_fallbacks)) {
        if (["source", "review"].includes(target) || categories.has(target)) continue;
        delete restored.category_fallbacks[name];
        orphaned = true;
      }
      if (!Object.keys(restored.category_fallbacks).length) delete restored.category_fallbacks;
    }
    const changed = orphaned ? "A saved account or category is no longer available. Confirm the refreshed destinations and check categories left for review. " : "";
    if (completed) {
      // A correction pass is a fresh preview against the live ledger. Do not
      // repeat blanket consent or link the old batch to a different account.
      setReopenedCopy(true);
      const mappings = dict<AccountMapping>();
      for (const [name, m] of Object.entries(restored.mappings)) {
        setOwn(mappings, name, { ...m, replace_imported_balances: false });
      }
      setNotice(changed + "Editing a copy of this import. Include skipped rows or revise categories and balances. To reverse saved matches, purge the original import first.");
      check({ ...restored, mappings, resolutions: {}, recategorize_matches: false, mark_categorized_reviewed: false }, "accounts");
      return;
    }
    pendingOrphanAccounts.current = orphanedAccounts.size ? orphanedAccounts : null;
    const restoredAutoFilled = dict<AutoFillAccountEntry>();
    for (const [name, entry] of Object.entries(cursor.auto_filled ?? {})) {
      if (orphanedAccounts.has(name) || !entry) continue;
      setOwn(restoredAutoFilled, name, entry);
    }
    const restoredClearedFields = dict<ClearedField[]>();
    for (const [name, fields] of Object.entries(cursor.cleared_fields ?? {})) {
      if (orphanedAccounts.has(name) || !fields?.length) continue;
      setOwn(restoredClearedFields, name, [...fields]);
    }
    const restoredAutoMappedCategories = dict<AutoMappedCategoryEntry>();
    for (const [name, entry] of Object.entries(cursor.auto_mapped_categories ?? {})) {
      if (!entry) continue;
      if (entry.kind === "existing" && !categories.has(entry.target)) continue;
      setOwn(restoredAutoMappedCategories, name, entry);
    }
    const restoredClearedCategories = Array.isArray(cursor.cleared_categories)
      ? [...cursor.cleared_categories]
      : [];
    const restoredClearedAutoTxRows = Array.isArray(cursor.cleared_auto_tx_rows)
      ? cursor.cleared_auto_tx_rows.filter((n): n is number => Number.isInteger(n) && n >= 0)
      : [];
    const restoredProgress: ImportProgress = {
      ...cursor,
      step: orphaned ? "accounts" : cursor.step,
      reviewed: Object.fromEntries(confirmations),
      account: cursor.account ?? null,
      queue: cursor.queue ?? null,
    };
    if (Object.keys(restoredAutoFilled).length) restoredProgress.auto_filled = restoredAutoFilled;
    else delete restoredProgress.auto_filled;
    if (Object.keys(restoredClearedFields).length) restoredProgress.cleared_fields = restoredClearedFields;
    else delete restoredProgress.cleared_fields;
    if (Object.keys(restoredAutoMappedCategories).length) {
      restoredProgress.auto_mapped_categories = restoredAutoMappedCategories;
    } else delete restoredProgress.auto_mapped_categories;
    if (restoredClearedCategories.length) {
      restoredProgress.cleared_categories = restoredClearedCategories;
    } else delete restoredProgress.cleared_categories;
    if (restoredClearedAutoTxRows.length) {
      restoredProgress.cleared_auto_tx_rows = restoredClearedAutoTxRows;
    } else delete restoredProgress.cleared_auto_tx_rows;
    // Establish semantic baseline on restore when nothing was orphaned so
    // reopening an unchanged draft triggers zero writes and zero 409 conflicts.
    draft.reset(saved.draft, restored.files, orphaned ? undefined : { input: restored, progress: restoredProgress });
    setReviewedSync(confirmations);
    setAutoFilledSync(restoredAutoFilled);
    setClearedFieldsSync(restoredClearedFields);
    setAutoMappedCategoriesSync(restoredAutoMappedCategories);
    setClearedCategoriesSync(restoredClearedCategories);
    setClearedAutoTxRowsSync(restoredClearedAutoTxRows);
    if (changed) setNotice(changed);
    for (const name of cursor.automatic ?? []) {
      if (Object.hasOwn(restored.mappings, name)) automatic.current.add(restored.mappings[name]);
    }
    setCurrentAccount(cursor.account ?? null);
    setQueue(cursor.queue ?? null);
    check(restored, orphaned ? "accounts" : cursor.step, false, orphaned ? undefined : cursor.revision, !orphaned);
  };

  const changeFiles = (files: MonarchFile[]) => {
    if (!files.length) return reset();
    setReviewedSync(new Map());
    setCurrentAccount(null);
    setQueue(null);
    setPreviewSync(null);
    setClearedAutoTxRowsSync([]);
    if (inputRef.current.omitted_rows.length || Object.keys(inputRef.current.resolutions).length) {
      setNotice("The source rows changed. Review transaction choices again.");
    }
    const stripped = stripAutoFilledEvidence(
      inputRef.current.mappings,
      autoFilledRef.current,
      ["closed_on", "invert_balances"],
    );
    if (stripped.changed) {
      setAutoFilledSync(stripped.autoFilled);
    }
    check(
      {
        ...inputRef.current,
        mappings: stripped.changed ? stripped.mappings : inputRef.current.mappings,
        files,
        resolutions: {},
        omitted_rows: [],
      },
      "files",
    );
  };

  const s = preview?.summary;
  const noChanges = s && !input.attach && !(s.new_rows || s.updated_rows || s.linked_rows || s.account_links_changed || s.balance_new || s.balance_replaced || s.transfer_pairs);
  const previewOnly = example && !demoMode;
  useEffect(() => {
    if (!accountsReviewed && !stale && !checking && (step === "categories" || step === "transactions" || (step === "review" && !noChanges))) {
      setStep("accounts");
    }
  }, [accountsReviewed, stale, checking, step, noChanges]);
  useEffect(() => {
    if (step === "review" && !checking && !stale && preview?.summary.needs_review) setStep("transactions");
  }, [step, checking, stale, preview]);
  const ready = Boolean(step === "review" && (!draft.enabled || (!draft.dirty && !draft.error)) && isWritable && accountsReviewed && !previewOnly && preview && !stale && !checking && !saving && !noChanges &&
    !preview.blockers.length && !preview.summary.needs_review && !optionsError);
  const commit = async () => {
    if (!ready || !preview || saveLock.current || (preview.warnings.length && !acknowledged)) return;
    saveLock.current = true;
    setSaving(true);
    onSaving(true);
    setError("");
    try {
      const result = await withSuppressedSseEcho("import_completed", () =>
        api.commitMonarch(
          input,
          preview.revision,
          draft.enabled ? draft.stamp : undefined,
          draft.enabled ? draft.savedSource(input.files) : undefined,
        ),
      );
      if (!input.attach) draft.reset();
      setNotice("");
      if (!example && !input.attach && preview.rows.some((row) => row.status !== "excluded")) {
        // Ephemeral preferences only. Never carry files, row decisions,
        // existing-ledger edits or review consent across imports.
        const { category_mode, category_mappings, skip_tags } = input;
        setPreviousChoices({ category_mode, category_mappings, skip_tags });
      }
      setLinked(Boolean(input.attach));
      setReceipt(result);
      setStep("done");
      setInputSync(blank());
      setAutoFilledSync({});
      setClearedFieldsSync({});
      setAutoMappedCategoriesSync({});
      setClearedCategoriesSync([]);
      setClearedAutoTxRowsSync([]);
      // Drop transaction details when the user has finished the review.
      setPreviewSync({ ...preview, rows: [], files: [], balance_conflicts: [], warnings: [] });
      invalidateCache();
      triggerRefresh();
      void refreshOptions();
    } catch (err) {
      setError(errorMessage(err));
      // A lost response may mean the vault has already committed.
      setStale(true);
    } finally {
      setSaving(false);
      onSaving(false);
      saveLock.current = false;
    }
  };

  return {
    step, setStep, input, preview, receipt, linked, checking, saving, example, previewOnly, error, optionsError,
    isReviewed, confirmAccount, confirmAccounts, accountsReviewed, draft, draftOptOut, autosaveActive,
    autoFilled, setAutoFilled: setAutoFilledSync,
    clearedFields, setClearedFields: setClearedFieldsSync,
    autoMappedCategories, setAutoMappedCategories: setAutoMappedCategoriesSync,
    clearedCategories, setClearedCategories: setClearedCategoriesSync,
    clearedAutoTxRows, setClearedAutoTxRows: setClearedAutoTxRowsSync,
    continueWithoutDraft: () => {
      if (draft.stamp) return;
      setDraftOptOut(true);
    },
    getLatestState,
    openDraft, queue, setQueue, currentAccount, setCurrentAccount, notice, setNotice,
    options, connections, sync, localOnly, stale, ready, noChanges, isWritable, previousChoices,
    resume, resumeFiles: () => {
      if (!resume) return reset();
      const target = resume;
      setReceipt(null);
      setLinked(false);
      setExampleSync(target.example);
      setAutoFilledSync(target.autoFilled);
      setClearedFieldsSync(target.clearedFields);
      setAutoMappedCategoriesSync(target.autoMappedCategories);
      setClearedCategoriesSync(target.clearedCategories);
      setClearedAutoTxRowsSync(target.clearedAutoTxRows);
      setReviewedSync(new Map(target.reviewed));
      setResume(null);
      setStep("files");
      setPreviewSync(null);
      check(target.input, "accounts");
    },
    acknowledged, setAcknowledged, changeFiles, reset, commit, check, refreshOptions,
    upload: (files: File[]) => addFiles(files, exampleRef.current || inputRef.current.attach ? blank() : inputRef.current),
    paste: (content: string) => {
      const base = exampleRef.current ? blank() : inputRef.current;
      setReviewedSync(new Map());
      let mappings = base.mappings;
      if (!base.files.length) {
        setAutoFilledSync({});
        setClearedFieldsSync({});
        setAutoMappedCategoriesSync({});
        setClearedCategoriesSync([]);
        setClearedAutoTxRowsSync([]);
      } else {
        const stripped = stripAutoFilledEvidence(base.mappings, autoFilledRef.current, ["closed_on", "invert_balances"]);
        if (stripped.changed) {
          mappings = stripped.mappings;
          setAutoFilledSync(stripped.autoFilled);
        }
      }
      setExampleSync(false);
      setDraftOptOut(false);
      setPreviewSync(null);
      setCurrentAccount(null);
      setQueue(null);
      check({ ...base, mappings, files: [...base.files, { name: "Pasted export.csv", content }] }, "accounts");
    },
    attach: (manual_id: string, bank_id: string) => {
      const wasExample = exampleRef.current;
      const savedResume: ResumeSnapshot | null = inputRef.current.files.length
        ? {
          input: inputRef.current,
          example: wasExample,
          autoFilled: autoFilledRef.current,
          clearedFields: clearedFieldsRef.current,
          autoMappedCategories: autoMappedCategoriesRef.current,
          clearedCategories: clearedCategoriesRef.current,
          clearedAutoTxRows: clearedAutoTxRowsRef.current,
          reviewed: new Map(reviewedRef.current),
        }
        : null;
      setReviewedSync(new Map());
      setAutoFilledSync({});
      setClearedFieldsSync({});
      setAutoMappedCategoriesSync({});
      setClearedCategoriesSync([]);
      setClearedAutoTxRowsSync([]);
      setQueue(null);
      setResume(savedResume);
      setExampleSync(wasExample);
      setPreviewSync(null);
      setReceipt(null);
      setStep("files");
      check({ ...blank(), attach: { manual_id, bank_id }, category_mode: "monarch" }, "review");
    },
    edit: (patchOrUpdater: EditInput) => {
      const current = inputRef.current;
      const patch = typeof patchOrUpdater === "function"
        ? patchOrUpdater(current, getLatestState())
        : patchOrUpdater;
      if (!patch) return;
      check({ ...current, ...patch }, undefined, true);
    },
    editRows: (patch: Pick<MonarchInput, "resolutions" | "omitted_rows">) => check({ ...inputRef.current, ...patch }),
  };
}

export type Wizard = ReturnType<typeof useMonarch>;
