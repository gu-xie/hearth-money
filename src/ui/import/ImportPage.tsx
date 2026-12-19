import React, { useEffect, useState } from "react";
import type { ImportPreviewResponse } from "../../contracts/types";
import { useApp } from "../../state/AppContext";
import { Icon } from "../shared/Icon";
import { MonarchWizard } from "./MonarchWizard";
import { StatementImport } from "./StatementImport";
import "./import.css";

const FORMATS = [
  ["monarch_csv", "Monarch CSV"], ["csv", "Bank CSV"], ["ofx", "OFX / QFX"], ["qif", "QIF"],
] as const;

export const ImportPage: React.FC = () => {
  const { currentUser } = useApp();
  return <ImportWorkspace key={currentUser?.id} />;
};

const ImportWorkspace: React.FC = () => {
  const { pendingMonarchFiles } = useApp();
  const [format, setFormat] = useState<ImportPreviewResponse["format"]>("monarch_csv");
  const [sample, setSample] = useState(0);
  const [statementKey, setStatementKey] = useState(0);
  const [initialFiles, setInitialFiles] = useState(() => pendingMonarchFiles.current);
  const [hasDraft, setHasDraft] = useState(false);
  const [saving, setSaving] = useState(false);
  const [switchTo, setSwitchTo] = useState<ImportPreviewResponse["format"] | null>(null);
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
  return (
    <div className="import-workspace">
      <div className="migration-between">
        <div className="segmented" role="tablist" aria-label="Import format">
          {FORMATS.map(([id, label]) => (
            <button
              type="button" key={id} role="tab" aria-selected={selected === id}
              className={selected === id ? "segmented-btn active" : "segmented-btn"}
              disabled={saving}
              onClick={() => {
                if (selected === id) return setSwitchTo(null);
                if (hasDraft) setSwitchTo(id);
                else switchFormat(id);
              }}
            >{label}</button>
          ))}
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
        <div className="migration-note warning migration-between" role="alert">
          <span>Switching formats clears the selected files and your unsaved import choices.</span>
          <div className="migration-inline">
            <button className="btn btn-sm" onClick={() => setSwitchTo(null)}>Keep importing</button>
            <button className="btn btn-sm" disabled={saving} onClick={() => switchFormat(switchTo)}>Discard and switch</button>
          </div>
        </div>
      )}
      {selected === "monarch_csv"
        ? <MonarchWizard key={sample} sample={sample > 0} initialFiles={initialFiles} onSaving={setSaving} onSelection={setHasDraft} />
        : <StatementImport key={statementKey} initialFormat={format} onFormat={setFormat} onBusy={setSaving} />}
    </div>
  );
};
