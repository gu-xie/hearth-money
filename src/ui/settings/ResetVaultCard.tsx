import React, { useEffect, useRef, useState } from "react";
import { api } from "../../contracts/api";
import type { VaultResetSummary } from "../../contracts/types";
import { useApp } from "../../state/AppContext";
import { invalidateCache, withSuppressedSseEcho } from "../../state/dataCache";
import { Icon } from "../shared/Icon";

const REQUIRED_PHRASE = "RESET VAULT";

interface ResetVaultCardProps {
  disabled?: boolean;
  disabledReason?: string;
}

export const ResetVaultCard: React.FC<ResetVaultCardProps> = ({
  disabled = false,
  disabledReason,
}) => {
  const { currentUser, demoMode, pushToast, triggerRefresh, refreshHouseholdMeta, vaultOverview } = useApp();
  const isAdmin = currentUser?.role === "admin";
  const activePrimaryVaultId =
    vaultOverview?.vaults.find((v) => v.is_primary && !v.revoked_at)?.id ?? null;

  const [modalOpen, setModalOpen] = useState(false);
  const [summaryReloadTick, setSummaryReloadTick] = useState(0);
  const [loadingSummary, setLoadingSummary] = useState(false);
  const [summary, setSummary] = useState<VaultResetSummary | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [exportingBackup, setExportingBackup] = useState(false);
  const openedPrimaryIdRef = useRef<string | null>(null);

  const [ackPermanent, setAckPermanent] = useState(false);
  const [ackBackup, setAckBackup] = useState(false);
  const [clearAiKeys, setClearAiKeys] = useState(false);
  const [confirmPhrase, setConfirmPhrase] = useState("");
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);

  useEffect(() => {
    if (!modalOpen) return;
    let active = true;
    setLoadingSummary(true);
    setSummaryError(null);
    setSummary(null);
    api
      .getVaultSummary()
      .then((res) => {
        if (active) setSummary(res);
      })
      .catch((err) => {
        if (active) {
          setSummary(null);
          setSummaryError(err instanceof Error ? err.message : "Could not load vault counts.");
        }
      })
      .finally(() => {
        if (active) setLoadingSummary(false);
      });
    return () => {
      active = false;
    };
  }, [modalOpen, summaryReloadTick]);

  // H49: If the household's active primary vault changes while the reset modal is open,
  // clear all confirmation inputs and reload the new target's summary/precondition.
  useEffect(() => {
    if (!modalOpen) return;
    if (openedPrimaryIdRef.current !== activePrimaryVaultId) {
      openedPrimaryIdRef.current = activePrimaryVaultId;
      setAckPermanent(false);
      setAckBackup(false);
      setClearAiKeys(false);
      setConfirmPhrase("");
      setSummary(null);
      setResetError(
        "The connected Privacy Vault changed. Review the updated summary and confirm again before resetting.",
      );
      setSummaryReloadTick((t) => t + 1);
    }
  }, [modalOpen, activePrimaryVaultId]);

  useEffect(() => {
    if (!modalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !resetting) {
        setModalOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [modalOpen, resetting]);

  if (!isAdmin) return null;

  const openModal = () => {
    openedPrimaryIdRef.current = activePrimaryVaultId;
    setAckPermanent(false);
    setAckBackup(false);
    setClearAiKeys(false);
    setConfirmPhrase("");
    setSummary(null);
    setSummaryError(null);
    setResetError(null);
    setModalOpen(true);
  };

  const closeModal = () => {
    if (resetting) return;
    setModalOpen(false);
  };

  const hasValidPrecondition =
    Boolean(summary?.vault_instance_id) &&
    typeof summary?.vault_generation === "number" &&
    !loadingSummary &&
    !summaryError;

  const canSubmit =
    hasValidPrecondition &&
    ackPermanent &&
    ackBackup &&
    confirmPhrase === REQUIRED_PHRASE &&
    !resetting;

  const handleDownloadBackup = async () => {
    if (exportingBackup) return;
    setExportingBackup(true);
    try {
      let blob: Blob;
      if (demoMode) {
        const [accounts, transactions, categories, rules] = await Promise.all([
          api.getAccounts(),
          api.getTransactions(),
          api.getCategories(),
          api.getRules(),
        ]);
        blob = new Blob(
          [
            JSON.stringify(
              { exported_at: new Date().toISOString(), demo: true, accounts, transactions, categories, rules },
              null,
              2,
            ),
          ],
          { type: "application/json" },
        );
      } else {
        const res = await fetch(api.getExportJsonUrl(), { credentials: "include" });
        if (!res.ok) {
          let msg = `Export failed (HTTP ${res.status})`;
          try {
            const errJson = (await res.json()) as { error?: string; message?: string };
            if (errJson?.error || errJson?.message) msg = errJson.error ?? errJson.message ?? msg;
          } catch {
            // ignore parse error
          }
          pushToast(msg);
          return;
        }
        blob = await res.blob();
      }
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "hearth-export.json";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      pushToast("Downloaded hearth-export.json");
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to export JSON backup");
    } finally {
      setExportingBackup(false);
    }
  };

  const handleReset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit || !summary) return;
    setResetting(true);
    setResetError(null);
    try {
      const res = await withSuppressedSseEcho("vault_reset", () =>
        api.resetVault({
          confirm_phrase: confirmPhrase,
          acknowledge_permanent: true,
          clear_ai_keys: clearAiKeys,
          expected_vault_instance_id: summary.vault_instance_id,
          expected_vault_generation: summary.vault_generation,
        }),
      );
      invalidateCache();
      setModalOpen(false);
      refreshHouseholdMeta();
      triggerRefresh();
      pushToast(
        `Vault reset complete — removed ${res.wiped_accounts} account${res.wiped_accounts === 1 ? "" : "s"}, ${res.wiped_transactions} transaction${res.wiped_transactions === 1 ? "" : "s"}, and ${res.wiped_connections} bank feed${res.wiped_connections === 1 ? "" : "s"}.`,
      );
    } catch (err) {
      setResetError(err instanceof Error ? err.message : "Failed to reset vault.");
    } finally {
      setResetting(false);
    }
  };

  return (
    <>
      <div
        className="card"
        data-testid="reset-vault-card"
        style={{ borderColor: "var(--red-border, rgba(239,68,68,0.35))" }}
      >
        <div className="card-header">
          <div>
            <h2 className="card-title" style={{ color: "var(--red)" }}>
              Danger Zone — Reset Vault
            </h2>
            <p className="card-subtitle">
              Permanently erase all accounts, transactions, bank feeds, rules, and import history in this vault to start completely fresh. Your login session and vault pairing stay connected.
            </p>
          </div>
          <span className="pill-badge tone-red">Irreversible</span>
        </div>

        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
          <div style={{ fontSize: 12.5, color: "var(--text-secondary)", maxWidth: 560 }}>
            {disabled && disabledReason
              ? disabledReason
              : "Requires exporting or acknowledging backup and typing RESET VAULT to confirm."}
          </div>
          <button
            type="button"
            className="btn btn-danger"
            onClick={openModal}
            disabled={disabled}
            data-testid="open-reset-vault-modal"
          >
            <Icon name="trash" size={13} />
            <span>Reset Vault…</span>
          </button>
        </div>
      </div>

      {modalOpen && (
        <div
          className="modal-backdrop"
          role="presentation"
          onClick={closeModal}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(0,0,0,0.58)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 16,
            zIndex: 1200,
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="reset-vault-dialog-title"
            className="card"
            onClick={(e) => e.stopPropagation()}
            style={{
              width: "100%",
              maxWidth: 520,
              maxHeight: "90vh",
              overflowY: "auto",
              borderColor: "var(--red-border, rgba(239,68,68,0.45))",
              boxShadow: "0 20px 60px rgba(0,0,0,0.45)",
            }}
          >
            <div className="card-header" style={{ marginBottom: 12 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Icon name="alert" size={18} />
                <h2 id="reset-vault-dialog-title" className="card-title" style={{ color: "var(--red)" }}>
                  Permanently Reset Vault
                </h2>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-icon"
                onClick={closeModal}
                disabled={resetting}
                aria-label="Close reset vault dialog"
              >
                <Icon name="x" size={14} />
              </button>
            </div>

            <form onSubmit={(e) => void handleReset(e)} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <div
                style={{
                  padding: "12px 14px",
                  borderRadius: "var(--radius-md)",
                  background: "var(--red-subtle, rgba(239,68,68,0.08))",
                  border: "1px solid var(--red-border, rgba(239,68,68,0.28))",
                  fontSize: 13,
                  lineHeight: 1.5,
                }}
              >
                <strong style={{ color: "var(--red)", display: "block", marginBottom: 4 }}>
                  This action permanently wipes your encrypted ledger and cannot be undone.
                </strong>
                {loadingSummary ? (
                  <span style={{ color: "var(--text-secondary)" }}>Checking vault contents…</span>
                ) : summary ? (
                  <span style={{ color: "var(--text-primary)" }}>
                    This will permanently delete{" "}
                    <strong>{summary.accounts}</strong> account{summary.accounts === 1 ? "" : "s"},{" "}
                    <strong>{summary.transactions}</strong> transaction{summary.transactions === 1 ? "" : "s"},{" "}
                    <strong>{summary.connections}</strong> bank feed{summary.connections === 1 ? "" : "s"},{" "}
                    <strong>{summary.rules}</strong> rule{summary.rules === 1 ? "" : "s"},{" "}
                    <strong>{summary.monarch_imports}</strong> import record{summary.monarch_imports === 1 ? "" : "s"}, and{" "}
                    <strong>{summary.saved_reports}</strong> saved report{summary.saved_reports === 1 ? "" : "s"}.
                  </span>
                ) : (
                  <span style={{ color: "var(--text-secondary)" }}>
                    {summaryError ?? "All accounts, transactions, bank feeds, rules, and import history will be permanently deleted."}
                  </span>
                )}
              </div>

              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                  padding: "10px 12px",
                  borderRadius: "var(--radius-md)",
                  border: "1px solid var(--border-subtle)",
                  background: "var(--bg-well)",
                }}
              >
                <div style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
                  <strong style={{ color: "var(--text-primary)", display: "block" }}>
                    Recommended: Download a partial JSON backup first
                  </strong>
                  Exports your visible accounts, transactions, categories, tags, rules, and recurring series (excludes other members&apos; private accounts, balance history, saved reports, and Monarch import history).
                </div>
                <button
                  type="button"
                  onClick={() => void handleDownloadBackup()}
                  disabled={exportingBackup || resetting}
                  className="btn btn-sm"
                  style={{ flexShrink: 0 }}
                >
                  <Icon name="arrow-up-right" size={12} />
                  <span>{exportingBackup ? "Exporting…" : "Export JSON"}</span>
                </button>
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: 9, fontSize: 13 }}>
                <label style={{ display: "flex", alignItems: "flex-start", gap: 8, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={ackPermanent}
                    onChange={(e) => setAckPermanent(e.target.checked)}
                    disabled={resetting}
                    style={{ marginTop: 2 }}
                  />
                  <span>
                    I understand all accounts, transactions, bank feeds, rules, and import history in this vault will be permanently deleted.
                  </span>
                </label>

                <label style={{ display: "flex", alignItems: "flex-start", gap: 8, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={ackBackup}
                    onChange={(e) => setAckBackup(e.target.checked)}
                    disabled={resetting}
                    style={{ marginTop: 2 }}
                  />
                  <span>
                    I have exported a backup or do not need to recover any of this data.
                  </span>
                </label>

                <label
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    gap: 8,
                    cursor: "pointer",
                    color: "var(--text-secondary)",
                    paddingTop: 4,
                    borderTop: "1px solid var(--border-hairline)",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={clearAiKeys}
                    onChange={(e) => setClearAiKeys(e.target.checked)}
                    disabled={resetting}
                    style={{ marginTop: 2 }}
                  />
                  <span>
                    Also remove saved AI provider API keys and reset AI settings (optional)
                  </span>
                </label>
              </div>

              <div>
                <label
                  htmlFor="reset-vault-phrase"
                  style={{ display: "block", fontSize: 12.5, fontWeight: 600, marginBottom: 6 }}
                >
                  Type <code className="mono">{REQUIRED_PHRASE}</code> to confirm
                </label>
                <input
                  id="reset-vault-phrase"
                  type="text"
                  className="input mono"
                  value={confirmPhrase}
                  onChange={(e) => setConfirmPhrase(e.target.value)}
                  placeholder={REQUIRED_PHRASE}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={resetting}
                  style={{ width: "100%" }}
                />
              </div>

              {resetError && (
                <div
                  role="alert"
                  style={{
                    fontSize: 12.5,
                    color: "var(--red)",
                    padding: "8px 10px",
                    borderRadius: "var(--radius-sm)",
                    background: "var(--red-subtle, rgba(239,68,68,0.08))",
                  }}
                >
                  {resetError}
                </div>
              )}

              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, paddingTop: 4 }}>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={closeModal}
                  disabled={resetting}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn btn-danger"
                  disabled={!canSubmit}
                  data-testid="confirm-reset-vault-btn"
                >
                  {resetting ? "Resetting Vault…" : "Permanently Reset Vault"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
};
