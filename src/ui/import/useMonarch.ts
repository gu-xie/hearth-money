import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, ApiError } from "../../contracts/api";
import type { MonarchFile, MonarchInput, MonarchOptions, MonarchPreview, MonarchReceipt } from "../../contracts/monarch";
import type { Connection, SyncSettings } from "../../contracts/types";
import { SAMPLE_MONARCH_CSV } from "../../demo/demoApi";
import { useApp } from "../../state/AppContext";
import { clearDataCache } from "../../state/dataCache";
import { readMonarchFiles, validateBatch } from "./files";

export type Step = "files" | "accounts" | "categories" | "review" | "done";
type CategoryChoices = Pick<MonarchInput, "category_mode" | "category_mappings" | "skip_tags">;
export interface WizardProps {
  sample: boolean;
  initialFiles: File[] | null;
  onSaving: (saving: boolean) => void;
  onSelection: (hasDraft: boolean) => void;
}

const blank = (): MonarchInput => ({
  files: [], mappings: {}, category_mode: "hearth", category_mappings: {},
  recategorize_matches: false, mark_categorized_reviewed: false, skip_tags: false, resolutions: {}, omitted_rows: [],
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
  const [resume, setResume] = useState<MonarchInput | null>(null);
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
  const active = useRef<AbortController | null>(null);
  const optionsVersion = useRef(0);
  const saveLock = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const selected = !example && Boolean(input.files.length || input.attach || resume);
  useLayoutEffect(() => {
    onSelection(selected);
    return () => onSelection(false);
  }, [onSelection, selected]);

  const refreshOptions = useCallback(async () => {
    const version = ++optionsVersion.current;
    setOptionsError("");
    try {
      const [opts, settings, status, providers] = await Promise.all([
        api.getMonarchOptions(),
        api.getSyncSettings().catch(() => null),
        api.getAiStatus().catch(() => null),
        api.getConnections().catch(() => []),
      ]);
      if (version !== optionsVersion.current) return;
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

  const check = useCallback((next: MonarchInput, to?: Step, debounce = false) => {
    if (saveLock.current) return;
    cancel();
    const controller = new AbortController();
    active.current = controller;
    setChecking(true);
    setInput(next);
    setError("");
    setStale(true);
    setAcknowledged(false);
    const load = async () => {
      try {
        validateBatch(next);
        const data = await api.previewMonarch(next, controller.signal);
        if (controller.signal.aborted) return;
        setPreview(data);
        setStale(false);
        if (data.files.some((f) => f.needs_account || !f.count)) setStep("files");
        else if (data.blockers.length && !next.attach && (to === "review" || to === "categories")) setStep("accounts");
        else if (to) setStep(to);
      } catch (err) {
        if (!controller.signal.aborted) setError(errorMessage(err));
      } finally {
        if (!controller.signal.aborted) setChecking(false);
      }
    };
    if (debounce) timer.current = setTimeout(() => void load(), 180);
    else void load();
  }, [cancel]);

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
      const next = { ...base, files: [...base.files, ...added], resolutions: {} };
      setExample(false);
      setPreview(null);
      setStep("files");
      check(next, "accounts");
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(errorMessage(err));
      setChecking(false);
    }
  }, [cancel, check]);

  useEffect(() => {
    void refreshOptions();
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
    setChecking(false);
    setInput(blank());
    setResume(null);
    setError("");
    setReceipt(null);
    setLinked(false);
    setPreview(null);
    setAcknowledged(false);
    setStale(false);
    setExample(false);
    setStep("files");
  };

  const changeFiles = (files: MonarchFile[]) => {
    if (!files.length) return reset();
    setPreview(null);
    check({ ...input, files, resolutions: {}, omitted_rows: [] }, "files");
  };

  const s = preview?.summary;
  const noChanges = s && !input.attach && !(s.new_rows || s.updated_rows || s.linked_rows || s.account_links_changed || s.balance_new || s.balance_replaced || s.transfer_pairs);
  const previewOnly = example && !demoMode;
  const ready = Boolean(isWritable && !previewOnly && preview && !stale && !checking && !saving && !noChanges &&
    !preview.blockers.length && !preview.summary.needs_review && !optionsError);
  const commit = async () => {
    if (!ready || !preview || saveLock.current || (preview.warnings.length && !acknowledged)) return;
    saveLock.current = true;
    setSaving(true);
    onSaving(true);
    setError("");
    try {
      const result = await api.commitMonarch(input, preview.revision);
      if (!example && !input.attach && preview.rows.some((row) => row.status !== "excluded")) {
        // Ephemeral preferences only. Never carry files, row decisions,
        // existing-ledger edits or review consent across imports.
        const { category_mode, category_mappings, skip_tags } = input;
        setPreviousChoices({ category_mode, category_mappings, skip_tags });
      }
      setLinked(Boolean(input.attach));
      setReceipt(result);
      setStep("done");
      setInput(blank());
      // Drop transaction details when the user has finished the review.
      setPreview({ ...preview, rows: [], files: [], balance_conflicts: [], warnings: [] });
      clearDataCache();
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
    options, connections, sync, localOnly, stale, ready, noChanges, isWritable, previousChoices,
    resume, resumeFiles: () => {
      if (!resume) return reset();
      setReceipt(null);
      setLinked(false);
      setResume(null);
      setStep("files");
      setPreview(null);
      check({ ...resume, resolutions: {} }, "accounts");
    },
    acknowledged, setAcknowledged, changeFiles, reset, commit, check, refreshOptions,
    upload: (files: File[]) => addFiles(files, example || input.attach ? blank() : input),
    paste: (content: string) => {
      const base = example ? blank() : input;
      setExample(false);
      setPreview(null);
      check({ ...base, files: [...base.files, { name: "Pasted export.csv", content }], resolutions: {} }, "accounts");
    },
    attach: (manual_id: string, bank_id: string) => {
      setResume(input.files.length ? input : null);
      setExample(false);
      setPreview(null);
      setReceipt(null);
      setStep("files");
      check({ ...blank(), attach: { manual_id, bank_id }, category_mode: "monarch" }, "review");
    },
    edit: (patch: Partial<MonarchInput>) => check({ ...input, ...patch }, undefined, true),
  };
}

export type Wizard = ReturnType<typeof useMonarch>;
