import React, { useEffect, useRef, useState } from "react";
import { api } from "../../contracts/api";
import type { AiStatus, ImportPreviewResponse } from "../../contracts/types";
import { useApp } from "../../state/AppContext";
import {
  CACHE_KEYS,
  dedupeFetch,
  getFreshCached,
  invalidateCache,
  METADATA_CACHE_TTL_MS,
  setCached,
} from "../../state/dataCache";
import { hasValidAiStatus, isAiInferenceConfigured } from "../settings/AiInferenceConfigSection";
import { Icon } from "../shared/Icon";
import { MonarchWizard } from "./MonarchWizard";
import { StatementImport } from "./StatementImport";
import type { LeaveGuardHandle } from "./useMonarch";
import "./import.css";

const FORMATS = [
  ["monarch_csv", "Monarch CSV"], ["csv", "Bank CSV"], ["ofx", "OFX / QFX"], ["qif", "QIF"],
] as const;

export const ImportPage: React.FC = () => {
  const { currentUser } = useApp();
  return <ImportWorkspace key={currentUser?.id} />;
};

const ImportWorkspace: React.FC = () => {
  const { pendingMonarchFiles, currentUser, demoMode, setRoute } = useApp();
  const [format, setFormat] = useState<ImportPreviewResponse["format"]>("monarch_csv");
  const [sample, setSample] = useState(0);
  const [statementKey, setStatementKey] = useState(0);
  const [initialFiles, setInitialFiles] = useState(() => pendingMonarchFiles.current);
  const [hasDraft, setHasDraft] = useState(false);
  const [saving, setSaving] = useState(false);
  const [switchTo, setSwitchTo] = useState<ImportPreviewResponse["format"] | null>(null);
  const [leavingSave, setLeavingSave] = useState(false);
  const [aiStatus, setAiStatus] = useState<AiStatus | null>(null);
  const [aiTipDismissed, setAiTipDismissed] = useState(false);
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const leaveGuardRef = useRef<LeaveGuardHandle | null>(null);

  useEffect(() => {
    if (demoMode || currentUser?.role !== "admin") return;
    const freshAi = getFreshCached<AiStatus>(CACHE_KEYS.aiStatus, METADATA_CACHE_TTL_MS);
    if (freshAi && hasValidAiStatus(freshAi)) {
      setAiStatus(freshAi);
      return;
    }
    let cancelled = false;
    dedupeFetch(CACHE_KEYS.aiStatus, () => api.getAiStatus())
      .then((status) => {
        if (cancelled) return;
        if (hasValidAiStatus(status)) {
          setCached(CACHE_KEYS.aiStatus, status);
          setAiStatus(status);
        } else {
          invalidateCache(CACHE_KEYS.aiStatus);
          setAiStatus(null);
        }
      })
      .catch(() => {
        if (!cancelled) {
          invalidateCache(CACHE_KEYS.aiStatus);
          setAiStatus(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [demoMode, currentUser?.role]);
  const switchFormat = (next: ImportPreviewResponse["format"]) => {
    setFormat(next);
    setStatementKey((k) => k + 1);
    setSample(0);
    setInitialFiles(null);
    setSwitchTo(null);
  };
  useEffect(() => { pendingMonarchFiles.current = null; }, [pendingMonarchFiles]);
  useEffect(() => { if (!hasDraft) setSwitchTo(null); }, [hasDraft]);
  const selected = format === "qfx" ? "ofx" : format;
  const selectTab = (id: ImportPreviewResponse["format"]) => {
    if (selected === id) return setSwitchTo(null);
    const guard = leaveGuardRef.current;
    if (hasDraft && (guard ? guard.needsGuard : true)) setSwitchTo(id);
    else switchFormat(id);
  };
  const saveAndSwitch = async () => {
    if (!switchTo || !leaveGuardRef.current?.canSave) return;
    setLeavingSave(true);
    const ok = await leaveGuardRef.current.save();
    setLeavingSave(false);
    if (ok) switchFormat(switchTo);
  };
  const onTabKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const idx = FORMATS.findIndex(([id]) => id === selected);
    let nextIdx = -1;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % FORMATS.length;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + FORMATS.length) % FORMATS.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = FORMATS.length - 1;
    if (nextIdx === -1) return;
    e.preventDefault();
    const [nextId] = FORMATS[nextIdx];
    tabRefs.current[nextId]?.focus();
    selectTab(nextId);
  };
  return (
    <div className="import-workspace">
      {!demoMode && currentUser?.role === "admin" && aiStatus && !isAiInferenceConfigured(aiStatus) && !aiTipDismissed && (
        <div
          className="migration-note migration-between"
          role="region"
          aria-label="AI inference setup tip"
          data-testid="import-ai-setup-tip"
          style={{ marginBottom: 12 }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <Icon name="sparkles" size={14} />
            <span>
              <strong>Tip:</strong> Set up AI inference first so Hearth automatically classifies
              account types, closed accounts, and transactions during import.
            </span>
          </span>
          <div className="migration-inline">
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => setRoute("settings")}
            >
              Set up AI →
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => setAiTipDismissed(true)}
            >
              Dismiss
            </button>
          </div>
        </div>
      )}
      <div className="migration-between">
        <div className="segmented" role="tablist" aria-label="Import format" onKeyDown={onTabKeyDown}>
          {FORMATS.map(([id, label]) => {
            const isSelected = selected === id;
            return (
              <button
                ref={(el) => { tabRefs.current[id] = el; }}
                type="button"
                key={id}
                id={`import-tab-${id}`}
                role="tab"
                aria-selected={isSelected}
                aria-controls={`import-panel-${id}`}
                tabIndex={isSelected ? 0 : -1}
                className={isSelected ? "segmented-btn active" : "segmented-btn"}
                disabled={saving}
                onClick={() => selectTab(id)}
              >{label}</button>
            );
          })}
        </div>
        {!hasDraft && <button type="button" className="btn btn-ghost btn-sm" disabled={saving} onClick={() => {
          setInitialFiles(null);
          setFormat("monarch_csv");
          setSample((value) => value + 1);
        }}>
          <Icon name="eye" size={14} /> Load Sample Monarch Export
        </button>}
      </div>
      {switchTo && hasDraft && (
        <div className="migration-note warning migration-between" role="alertdialog" aria-label="Unsaved import changes">
          <span>{leaveGuardRef.current?.reason ?? "Switching formats clears unsaved choices. Saved drafts stay in your vault."}</span>
          <div className="migration-inline">
            <button type="button" className="btn btn-sm" disabled={leavingSave} onClick={() => setSwitchTo(null)}>Keep importing</button>
            {leaveGuardRef.current?.canSave && (
              <button type="button" className="btn btn-sm btn-primary" disabled={leavingSave} onClick={() => void saveAndSwitch()}>
                {leavingSave ? "Saving…" : "Save & exit"}
              </button>
            )}
            <button type="button" className="btn btn-sm" disabled={saving || leavingSave} onClick={() => switchFormat(switchTo)}>Discard and switch</button>
          </div>
        </div>
      )}
      <div role="tabpanel" id={`import-panel-${selected}`} aria-labelledby={`import-tab-${selected}`}>
        {selected === "monarch_csv"
          ? <MonarchWizard key={sample} sample={sample > 0} initialFiles={initialFiles} onSaving={setSaving} onSelection={setHasDraft} leaveGuardRef={leaveGuardRef} />
          : <StatementImport key={statementKey} initialFormat={format} onFormat={setFormat} onBusy={setSaving} />}
      </div>
    </div>
  );
};
