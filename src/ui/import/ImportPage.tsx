import React, { useMemo, useRef, useState } from "react";
import { api } from "../../contracts/api";
import type { ImportCommitResponse, ImportPreviewResponse } from "../../contracts/types";
import { SAMPLE_MONARCH_CSV } from "../../demo/demoApi";
import { useApp } from "../../state/AppContext";
import { Icon } from "../shared/Icon";
import { MoneyCell } from "../shared/MoneyCell";

type PreviewStatusFilter = "all" | "new" | "duplicate";
const PREVIEW_PAGE_SIZE = 50;
const UNSUPPORTED_BINARY_EXTS = [".zip", ".pdf", ".xlsx", ".xls", ".png", ".jpg", ".jpeg", ".gif", ".dmg"];

function detectFormatFromName(name: string): ImportPreviewResponse["format"] {
  const ext = name.toLowerCase();
  if (ext.endsWith(".ofx")) return "ofx";
  if (ext.endsWith(".qfx")) return "qfx";
  if (ext.endsWith(".qif")) return "qif";
  return "monarch_csv";
}

export const ImportPage: React.FC = () => {
  const { triggerRefresh, pushToast, navigateToTransactions, isWritable } = useApp();
  const [format, setFormat] = useState<ImportPreviewResponse["format"]>("monarch_csv");
  const [rawContent, setRawContent] = useState("");
  const [loadedFileName, setLoadedFileName] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [preview, setPreview] = useState<ImportPreviewResponse | null>(null);
  const [commitResult, setCommitResult] = useState<ImportCommitResponse | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<PreviewStatusFilter>("all");
  const [previewPage, setPreviewPage] = useState(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const previewSeqRef = useRef(0);

  const runPreview = async (content: string, fmt: ImportPreviewResponse["format"]) => {
    if (!content.trim()) return;
    const reqId = ++previewSeqRef.current;
    setPreviewing(true);
    setCommitResult(null);
    setImportError(null);
    setPreview(null);
    setStatusFilter("all");
    setPreviewPage(0);
    try {
      const res = await api.previewImport(content, fmt);
      if (reqId !== previewSeqRef.current) return;
      setPreview(res);
    } catch (err) {
      if (reqId !== previewSeqRef.current) return;
      const msg = err instanceof Error ? err.message : "Failed to preview import";
      setImportError(msg);
      pushToast(msg);
    } finally {
      if (reqId === previewSeqRef.current) {
        setPreviewing(false);
      }
    }
  };

  const resetImporter = () => {
    previewSeqRef.current += 1;
    setRawContent("");
    setLoadedFileName(null);
    setPreview(null);
    setCommitResult(null);
    setImportError(null);
    setStatusFilter("all");
    setPreviewPage(0);
    setPreviewing(false);
  };

  const handleLoadSampleMonarch = async () => {
    setFormat("monarch_csv");
    setLoadedFileName("monarch-sample-transactions.csv");
    setRawContent(SAMPLE_MONARCH_CSV);
    await runPreview(SAMPLE_MONARCH_CSV, "monarch_csv");
  };

  const loadFile = async (file: File) => {
    const lowerName = file.name.toLowerCase();
    if (UNSUPPORTED_BINARY_EXTS.some((ext) => lowerName.endsWith(ext))) {
      const msg = `Unsupported file "${file.name}". Please upload a CSV, OFX, QFX, or QIF statement export.`;
      setImportError(msg);
      setPreview(null);
      pushToast(msg);
      return;
    }
    const text = await file.text();
    const detected = detectFormatFromName(file.name);
    setFormat(detected);
    setLoadedFileName(file.name);
    setRawContent(text);
    await runPreview(text, detected);
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.currentTarget.value = "";
    if (!file) return;
    await loadFile(file);
  };

  const handleDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    await loadFile(file);
  };

  const handleCommit = async () => {
    if (!preview || !isWritable) return;
    setCommitting(true);
    setImportError(null);
    try {
      const res = await api.commitImport(preview);
      setCommitResult(res);
      setPreview(null);
      setRawContent("");
      setLoadedFileName(null);
      triggerRefresh();
      pushToast(
        `Imported ${res.imported_count} transactions (${res.skipped_duplicates} duplicates skipped)`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to commit import";
      setImportError(msg);
      pushToast(msg);
    } finally {
      setCommitting(false);
    }
  };

  const filteredPreviewRows = useMemo(() => {
    if (!preview) return [];
    if (statusFilter === "new") return preview.rows.filter((r) => r.status !== "duplicate");
    if (statusFilter === "duplicate") return preview.rows.filter((r) => r.status === "duplicate");
    return preview.rows;
  }, [preview, statusFilter]);

  const totalPages = Math.max(1, Math.ceil(filteredPreviewRows.length / PREVIEW_PAGE_SIZE));
  const clampedPage = Math.min(previewPage, totalPages - 1);
  const visibleRows = filteredPreviewRows.slice(
    clampedPage * PREVIEW_PAGE_SIZE,
    (clampedPage + 1) * PREVIEW_PAGE_SIZE,
  );
  const busy = previewing || committing;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {/* Monarch Money Migration Wizard Header Card */}
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Monarch Money Migration Wizard &amp; File Importer</h2>
            <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
              Supports Monarch <code>transactions.csv</code>, generic CSV, OFX/QFX, and QIF with fingerprint deduplication.
            </div>
          </div>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void handleLoadSampleMonarch()}
          >
            <Icon name="import" size={13} /> Load Sample Monarch Export
          </button>
        </div>

        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginBottom: 12 }}>
          <div className="segmented" role="tablist" aria-label="Import format">
            {(
              [
                ["monarch_csv", "Monarch CSV"],
                ["csv", "Bank CSV"],
                ["ofx", "OFX / QFX"],
                ["qif", "QIF"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={format === id || (id === "ofx" && format === "qfx")}
                className={`segmented-btn ${format === id || (id === "ofx" && format === "qfx") ? "active" : ""}`}
                onClick={() => {
                  setFormat(id);
                  setPreview(null);
                  setImportError(null);
                }}
              >
                {label}
              </button>
            ))}
          </div>

          {loadedFileName && (
            <span className="badge badge-local">
              <Icon name="check" size={11} /> {loadedFileName}
            </span>
          )}
        </div>

        {/* Drag-and-Drop File Dropzone */}
        <div
          className={`dropzone ${dragActive ? "drag-active" : ""}`}
          role="button"
          tabIndex={0}
          aria-label="Drop CSV, OFX, QFX, or QIF file here or click to browse"
          data-testid="import-dropzone"
          onClick={() => fileInputRef.current?.click()}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              fileInputRef.current?.click();
            }
          }}
          onDragOver={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setDragActive(true);
          }}
          onDragLeave={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
            setDragActive(false);
          }}
          onDrop={(e) => void handleDrop(e)}
          style={{ marginBottom: 12 }}
        >
          <span className="empty-state-icon">
            <Icon name="import" size={16} />
          </span>
          <div style={{ fontWeight: 600, fontSize: 13 }}>
            {dragActive ? "Drop file to preview import" : "Drag & drop your Monarch CSV, Bank CSV, OFX/QFX, or QIF file"}
          </div>
          <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
            or click to browse local files · Parsed locally without leaving your server
          </div>
          <input
            ref={fileInputRef}
            type="file"
            accept=".csv,.ofx,.qfx,.qif"
            style={{ display: "none" }}
            onChange={(e) => void handleFileUpload(e)}
          />
        </div>

        <textarea
          className="textarea mono"
          rows={5}
          style={{ width: "100%", fontSize: 11 }}
          placeholder="Or paste Monarch Money transactions.csv content directly here..."
          value={rawContent}
          onChange={(e) => {
            setRawContent(e.target.value);
            if (preview) setPreview(null);
            if (importError) setImportError(null);
          }}
        />

        {importError && (
          <div
            role="alert"
            style={{
              marginTop: 10,
              padding: "8px 12px",
              borderRadius: "var(--radius-md)",
              background: "var(--red-soft)",
              color: "var(--red)",
              fontSize: 12,
            }}
          >
            {importError}
          </div>
        )}

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 10 }}>
          {(rawContent.trim() || loadedFileName || preview) && (
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={resetImporter}>
              Clear
            </button>
          )}
          <button
            type="button"
            className="btn"
            disabled={!rawContent.trim() || busy}
            onClick={() => void runPreview(rawContent, format)}
          >
            {previewing ? "Checking..." : "Preview & Check Duplicates"}
          </button>
        </div>
      </div>

      {/* Commit Confirmation Banner */}
      {commitResult && (
        <div className="card card-compact" style={{ borderColor: "var(--green-soft)" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span className="badge badge-local">Import Committed</span>
              <span style={{ fontSize: 13 }}>
                Imported <strong className="tabular-nums">{commitResult.imported_count}</strong> new transactions and skipped{" "}
                <strong className="tabular-nums">{commitResult.skipped_duplicates}</strong> duplicates.
              </span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => navigateToTransactions("", "all")}
              >
                View Transactions →
              </button>
              <button type="button" className="btn btn-sm btn-ghost" onClick={resetImporter}>
                Import Another File
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Deduplication Preview Table */}
      {preview && (
        <div className="card" style={{ padding: 0, overflow: "hidden" }}>
          <div className="card-header" style={{ padding: "14px 16px 10px", marginBottom: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <h2 className="card-title">Import Preview</h2>
              <span className="badge badge-local tabular-nums">{preview.new_rows} New</span>
              <span className="badge badge-cloud tabular-nums">{preview.duplicate_rows} Duplicates Detected</span>
              <span className="badge chip-shared tabular-nums">{preview.total_rows} Total</span>
              <div className="segmented" role="group" aria-label="Filter preview rows">
                {(
                  [
                    ["all", "All"],
                    ["new", "New"],
                    ["duplicate", "Duplicates"],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={statusFilter === id}
                    className={`segmented-btn ${statusFilter === id ? "active" : ""}`}
                    onClick={() => {
                      setStatusFilter(id);
                      setPreviewPage(0);
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!isWritable || preview.new_rows === 0 || busy}
              onClick={() => void handleCommit()}
            >
              {committing ? "Importing..." : `Commit ${preview.new_rows} New Rows`}
            </button>
          </div>

          {preview.missing_categories.length > 0 && (
            <div
              style={{
                padding: "8px 16px",
                background: "var(--amber-soft)",
                color: "var(--amber)",
                fontSize: 12,
                borderTop: "1px solid var(--border)",
              }}
            >
              Unmapped categories ({preview.missing_categories.length}): {preview.missing_categories.join(", ")} — these
              will be created or left uncategorized on commit.
            </div>
          )}

          <div style={{ overflowX: "auto" }}>
            <table className="data-table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Merchant</th>
                  <th>Category</th>
                  <th>Account</th>
                  <th>Dedup Status</th>
                  <th className="num">Amount</th>
                </tr>
              </thead>
              <tbody>
                {visibleRows.map((row) => (
                  <tr key={row.row_index}>
                    <td className="tabular-nums" style={{ color: "var(--text-muted)" }}>
                      {row.posted_date}
                    </td>
                    <td style={{ fontWeight: 500 }}>{row.merchant_name}</td>
                    <td>
                      <span className="badge chip-shared">{row.category_name}</span>
                    </td>
                    <td style={{ color: "var(--text-secondary)", fontSize: 12 }}>{row.account_name}</td>
                    <td>
                      {row.status === "duplicate" ? (
                        <span className="badge badge-cloud" title={row.reason}>
                          Duplicate (Skipped)
                        </span>
                      ) : row.status === "pending_match" ? (
                        <span className="badge badge-cloud" title={row.reason}>
                          Pending Match{row.reason ? ` · ${row.reason}` : ""}
                        </span>
                      ) : (
                        <span className="badge badge-local">New</span>
                      )}
                    </td>
                    <td className="num">
                      <MoneyCell cents={row.amount_cents} />
                    </td>
                  </tr>
                ))}
                {visibleRows.length === 0 && (
                  <tr>
                    <td colSpan={6} style={{ color: "var(--text-muted)", fontSize: 12 }}>
                      No rows match the selected filter.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {totalPages > 1 && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                padding: "10px 16px",
                borderTop: "1px solid var(--border)",
                fontSize: 12,
                color: "var(--text-muted)",
              }}
            >
              <span className="tabular-nums">
                Showing {clampedPage * PREVIEW_PAGE_SIZE + 1}–
                {Math.min((clampedPage + 1) * PREVIEW_PAGE_SIZE, filteredPreviewRows.length)} of{" "}
                {filteredPreviewRows.length} rows
              </span>
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  disabled={clampedPage === 0}
                  onClick={() => setPreviewPage((p) => Math.max(0, p - 1))}
                >
                  Previous
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  disabled={clampedPage >= totalPages - 1}
                  onClick={() => setPreviewPage((p) => Math.min(totalPages - 1, p + 1))}
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
