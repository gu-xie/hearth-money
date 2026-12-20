import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, ApiError } from "../../contracts/api";
import type { DraftStamp, ImportProgress, MonarchInput } from "../../contracts/monarch";

type Checkpoint = { input: MonarchInput; progress: ImportProgress };
interface Session {
  stamp?: DraftStamp;
  files?: MonarchInput["files"];
  saved?: Checkpoint;
  pending?: Checkpoint;
  saving?: Promise<boolean>;
  failed?: boolean;
}

// Serialize writes per draft. While one request is in flight, coalesce further
// edits into the newest checkpoint. Never guess a version after a lost response.
export function useImportDraft(input: MonarchInput, progress: ImportProgress, enabled: boolean, settled: boolean) {
  const session = useRef<Session>({});
  const snapshot = useMemo(() => ({ input, progress }), [input, progress]);
  const [stamp, setStamp] = useState<DraftStamp>();
  const [saved, setSaved] = useState<Checkpoint>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const latest = useRef<Checkpoint | undefined>(undefined);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useLayoutEffect(() => {
    // An edit that is still being previewed may be rejected. Never let an
    // in-flight checkpoint persist those inputs or overwrite the last good one.
    latest.current = enabled && settled ? snapshot : undefined;
  }, [snapshot, enabled, settled]);

  function reset(previous?: DraftStamp, files?: MonarchInput["files"]) {
    session.current = { stamp: previous, files };
    setStamp(previous);
    setSaved(undefined);
    setPending(false);
    setError("");
    setConflict(false);
  }

  function save(copy = false): Promise<boolean> {
    const item = latest.current;
    if (!item) return Promise.resolve(false);
    if (copy) reset();
    const s = session.current;
    if (s.saved === item && !s.saving) return Promise.resolve(true);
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
          if (next === s.saved) continue;
          const payload = s.stamp && s.files === next.input.files ? { ...next.input, files: [] } : next.input;
          const result = await api.saveMonarchDraft(payload, next.progress, s.stamp);
          if (!current()) return false;
          s.files = next.input.files;
          s.stamp = result;
          s.saved = next;
          setStamp(result);
          setSaved(next);
          // Include edits made while the first opt-in request was running.
          s.pending = latest.current !== next ? latest.current : undefined;
        }
        return current() && s.saved === latest.current;
      } catch (err) {
        s.failed = true;
        if (current()) {
          setConflict(err instanceof ApiError && err.status === 409);
          setError(err instanceof Error ? err.message : "Draft not saved. Keep this page open and retry.");
        }
        return false;
      } finally {
        s.saving = undefined;
        if (current()) setPending(false);
      }
    };
    s.saving = drain();
    return s.saving;
  }

  // Saving is opt-in. No file content is retained on a device or sent to a
  // different service. A restored checkpoint is updated only after revalidation.
  useEffect(() => {
    if (enabled && settled && stamp && !session.current.failed && saved !== snapshot) void save();
  }, [enabled, settled, stamp, saved, snapshot]);

  const dirty = pending || (!!stamp && snapshot !== saved);
  useEffect(() => {
    if (!enabled || (!dirty && !error)) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, error, enabled]);

  const savedSource = useCallback((files: MonarchInput["files"]) => {
    const s = session.current;
    return s.files === files && !s.saving && !s.failed ? s.stamp?.source_token : undefined;
  }, []);
  return { enabled, savedSource, stamp, pending, error, conflict, dirty, save, reset };
}
