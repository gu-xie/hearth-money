import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, ApiError } from "../../contracts/api";
import type { DraftStamp, ImportProgress, MonarchInput } from "../../contracts/monarch";

type Checkpoint = { input: MonarchInput; progress: ImportProgress };
interface Session {
  stamp?: DraftStamp;
  files?: MonarchInput["files"];
  saved?: Checkpoint;
  savedSubstantiveKey?: string;
  savedNavKey?: string;
  pending?: Checkpoint;
  saving?: Promise<boolean>;
  uploadingFiles?: boolean;
  failed?: boolean;
}

const NAV_SAVE_DEBOUNCE_MS = 250;

function substantiveKey(cp: Checkpoint): string {
  const autoFilled = cp.progress.auto_filled;
  const clearedFields = cp.progress.cleared_fields;
  const autoMappedCategories = cp.progress.auto_mapped_categories;
  const clearedCategories = cp.progress.cleared_categories;
  const clearedAutoTxRows = cp.progress.cleared_auto_tx_rows;
  const categoryFallbacks = cp.input.category_fallbacks;
  return JSON.stringify([
    cp.input.mappings,
    cp.input.category_mode,
    cp.input.category_mappings,
    ...(categoryFallbacks && Object.keys(categoryFallbacks).length ? [{ category_fallbacks: categoryFallbacks }] : []),
    cp.input.recategorize_matches,
    cp.input.mark_categorized_reviewed,
    cp.input.skip_tags,
    cp.input.session_tag ?? null,
    cp.input.resolutions,
    cp.input.omitted_rows,
    cp.input.attach ?? null,
    cp.input.files.map((f) => [f.name, f.account ?? "", f.content.length]),
    cp.progress.step,
    cp.progress.reviewed,
    cp.progress.queue?.filter ?? null,
    cp.progress.queue?.account ?? null,
    ...(autoFilled && Object.keys(autoFilled).length ? [{ auto_filled: autoFilled }] : []),
    ...(clearedFields && Object.keys(clearedFields).length ? [{ cleared_fields: clearedFields }] : []),
    ...(autoMappedCategories && Object.keys(autoMappedCategories).length
      ? [{ auto_mapped_categories: autoMappedCategories }]
      : []),
    ...(clearedCategories && clearedCategories.length ? [{ cleared_categories: clearedCategories }] : []),
    ...(clearedAutoTxRows && clearedAutoTxRows.length ? [{ cleared_auto_tx_rows: clearedAutoTxRows }] : []),
  ]);
}

function navKey(cp: Checkpoint): string {
  return JSON.stringify([
    cp.progress.account ?? null,
    cp.progress.queue?.search ?? "",
    cp.progress.queue?.row ?? null,
  ]);
}

// Serialize writes per draft. While one request is in flight, coalesce further
// edits into the newest checkpoint. Never guess a version after a lost response.
export function useImportDraft(
  input: MonarchInput,
  progress: ImportProgress,
  enabled: boolean,
  settled: boolean,
  autoCreate = false,
) {
  const session = useRef<Session>({});
  const snapshot = useMemo(() => ({ input, progress }), [input, progress]);
  const [stamp, setStamp] = useState<DraftStamp>();
  const [saved, setSaved] = useState<Checkpoint>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const latest = useRef<Checkpoint | undefined>(undefined);
  const navTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(navTimer.current);
    };
  }, []);
  useLayoutEffect(() => {
    // An edit that is still being previewed may be rejected. Never let an
    // in-flight checkpoint persist those inputs or overwrite the last good one.
    latest.current = enabled && settled ? snapshot : undefined;
  }, [snapshot, enabled, settled]);

  const recordSaved = (s: Session, cp: Checkpoint) => {
    s.saved = cp;
    s.savedSubstantiveKey = substantiveKey(cp);
    s.savedNavKey = navKey(cp);
  };

  function reset(previous?: DraftStamp, files?: MonarchInput["files"], baseline?: Checkpoint) {
    clearTimeout(navTimer.current);
    navTimer.current = undefined;
    const nextSession: Session = { stamp: previous, files };
    if (baseline) recordSaved(nextSession, baseline);
    session.current = nextSession;
    setStamp(previous);
    setSaved(baseline);
    setPending(false);
    setError("");
    setConflict(false);
  }

  function save(copy = false): Promise<boolean> {
    clearTimeout(navTimer.current);
    navTimer.current = undefined;
    const item = latest.current;
    if (!item) return Promise.resolve(false);
    if (copy) reset();
    const s = session.current;
    const sameFiles = s.files === item.input.files;
    const sameSemantic = sameFiles &&
      s.savedSubstantiveKey !== undefined &&
      s.savedSubstantiveKey === substantiveKey(item) &&
      s.savedNavKey === navKey(item);
    if ((s.saved === item || sameSemantic) && !s.saving) return Promise.resolve(true);
    s.pending = item;
    if (s.saving) return s.saving;
    setError("");
    setConflict(false);
    setPending(true);
    s.failed = false;
    const current = () => mounted.current && session.current === s;
    const drain = async () => {
      try {
        while (s.pending && current()) {
          const next = s.pending;
          s.pending = undefined;
          const nextSameFiles = s.files === next.input.files;
          if (next === s.saved || (
            nextSameFiles &&
            s.savedSubstantiveKey !== undefined &&
            s.savedSubstantiveKey === substantiveKey(next) &&
            s.savedNavKey === navKey(next)
          )) continue;
          const payload = s.stamp && nextSameFiles ? { ...next.input, files: [] } : next.input;
          s.uploadingFiles = payload.files.length > 0;
          const result = await api.saveMonarchDraft(payload, next.progress, s.stamp);
          s.uploadingFiles = false;
          if (!current()) return false;
          s.files = next.input.files;
          s.stamp = result;
          recordSaved(s, next);
          setStamp(result);
          setSaved(next);
          // Include edits made while the first opt-in request was running.
          const newest = latest.current;
          if (newest && newest !== next) {
            const newestUnchanged = s.files === newest.input.files &&
              s.savedSubstantiveKey === substantiveKey(newest) &&
              s.savedNavKey === navKey(newest);
            s.pending = newestUnchanged ? undefined : newest;
          } else {
            s.pending = undefined;
          }
        }
        if (!current()) return false;
        const newest = latest.current;
        if (!newest) return false;
        return newest === s.saved || (
          s.files === newest.input.files &&
          s.savedSubstantiveKey === substantiveKey(newest) &&
          s.savedNavKey === navKey(newest)
        );
      } catch (err) {
        s.uploadingFiles = false;
        s.failed = true;
        if (current()) {
          setConflict(err instanceof ApiError && err.status === 409);
          setError(err instanceof Error ? err.message : "Draft not saved. Keep this page open and retry.");
        }
        return false;
      } finally {
        s.uploadingFiles = false;
        s.saving = undefined;
        if (current()) setPending(false);
      }
    };
    s.saving = drain();
    return s.saving;
  }

  const sameAsSaved = useMemo(() => {
    if (!saved) return false;
    const s = session.current;
    return s.files === snapshot.input.files &&
      s.savedSubstantiveKey === substantiveKey(snapshot) &&
      s.savedNavKey === navKey(snapshot);
  }, [saved, snapshot]);

  const onlyNavChanged = useMemo(() => {
    if (!saved) return false;
    const s = session.current;
    return s.files === snapshot.input.files &&
      s.savedSubstantiveKey === substantiveKey(snapshot) &&
      s.savedNavKey !== navKey(snapshot);
  }, [saved, snapshot]);

  // No file content is retained on a device or sent to a different service.
  // A restored checkpoint uses its semantic baseline so reopening unchanged
  // drafts triggers zero writes and zero 409 conflicts.
  useEffect(() => {
    clearTimeout(navTimer.current);
    navTimer.current = undefined;
    if (!enabled || !settled || session.current.failed) return;
    if (!stamp) {
      if (autoCreate && !session.current.saving) {
        void save();
      }
      return;
    }
    if (sameAsSaved) return;
    if (onlyNavChanged) {
      navTimer.current = setTimeout(() => { void save(); }, NAV_SAVE_DEBOUNCE_MS);
      return () => {
        clearTimeout(navTimer.current);
        navTimer.current = undefined;
      };
    }
    void save();
  }, [enabled, settled, stamp, autoCreate, sameAsSaved, onlyNavChanged, snapshot]);

  const dirty = pending || (!!stamp && !sameAsSaved);
  useEffect(() => {
    if (!enabled || (!dirty && !error)) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, error, enabled]);

  const savedSource = useCallback((files: MonarchInput["files"]) => {
    const s = session.current;
    return s.files === files && !s.uploadingFiles && !s.failed ? s.stamp?.source_token : undefined;
  }, []);
  return { enabled, savedSource, stamp, pending, error, conflict, dirty, save, reset };
}
