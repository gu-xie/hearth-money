import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../contracts/api";
import type {
  ConnectorKind,
  ImportPreviewResponse,
  ManagedPlaidStatus,
  PlaidEnvironment,
  SyncResult,
  VaultPlaidConfig,
} from "../../contracts/types";
import { useApp } from "../../state/AppContext";
import {
  clearPendingPlaidOAuth,
  getPlaidOAuthRedirectUri,
  openPlaidLink,
  POPULAR_INSTITUTIONS,
  savePendingPlaidOAuth,
  SIMPLEFIN_CREATE_URL,
  type PlaidLinkHandler,
  type PopularInstitution,
} from "../../utils/plaidLink";
import { looksLikeMonarch, readFile } from "../import/files";
import { Icon } from "../shared/Icon";

type ModalStep =
  | "picker"
  | "choose_method"
  | "simplefin"
  | "import_inline"
  | "plaid_byo_setup"
  | "advanced"
  | "linking"
  | "success";

interface CredentialFieldDef {
  key: string;
  label: string;
  placeholder: string;
  kind: "text" | "password" | "textarea";
}

const CONNECTOR_CREDENTIALS: Record<ConnectorKind, CredentialFieldDef[]> = {
  simplefin: [
    {
      key: "access_url",
      label: "SimpleFIN Access URL",
      placeholder: "https://...@beta-bridge.simplefin.org/simplefin",
      kind: "password",
    },
  ],
  teller: [
    {
      key: "access_token",
      label: "Teller Access Token",
      placeholder: "token_...",
      kind: "password",
    },
    {
      key: "cert_pem",
      label: "Client Certificate (cert_pem)",
      placeholder: "-----BEGIN CERTIFICATE-----",
      kind: "textarea",
    },
    {
      key: "key_pem",
      label: "Private Key (key_pem)",
      placeholder: "-----BEGIN PRIVATE KEY-----",
      kind: "textarea",
    },
  ],
  plaid: [
    {
      key: "client_id",
      label: "Plaid Client ID",
      placeholder: "Plaid client_id",
      kind: "text",
    },
    {
      key: "secret",
      label: "Plaid Secret",
      placeholder: "Plaid secret",
      kind: "password",
    },
    {
      key: "access_token",
      label: "Plaid Access Token",
      placeholder: "access-...",
      kind: "password",
    },
  ],
  manual: [],
  import: [],
};

interface SuccessSummary {
  institutionName: string;
  providerLabel: string;
  sync?: SyncResult;
  syncError?: string;
  syncQueued?: boolean;
  verifiedMessage?: string;
}

export interface ConnectAccountModalProps {
  open: boolean;
  onClose: () => void;
  onOpenManualAccount: () => void;
  onOpenAsset?: () => void;
  onConnected: () => void;
  initialStep?: "picker" | "simplefin";
  replaceConnectionId?: string;
  initialLabel?: string;
  onMonarchFiles?: (files: File[]) => void;
}

export const ConnectAccountModal: React.FC<ConnectAccountModalProps> = ({
  open,
  onClose,
  onOpenManualAccount,
  onOpenAsset,
  onConnected,
  initialStep = "picker",
  replaceConnectionId,
  initialLabel,
  onMonarchFiles,
}) => {
  const { edition, demoMode, setRoute, pushToast, pendingMonarchFiles, isWritable, navigateToAccounts } = useApp();

  const [step, setStep] = useState<ModalStep>(initialStep);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedInstitution, setSelectedInstitution] = useState<PopularInstitution | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState("Connecting...");
  const [success, setSuccess] = useState<SuccessSummary | null>(null);

  // Provider readiness fetched on open
  const [managedPlaid, setManagedPlaid] = useState<ManagedPlaidStatus | null>(null);
  const [vaultPlaid, setVaultPlaid] = useState<VaultPlaidConfig | null>(null);
  const [loadingProviders, setLoadingProviders] = useState(false);

  // SimpleFIN guided paste flow
  const [sfinToken, setSfinToken] = useState("");
  const [sfinName, setSfinName] = useState("SimpleFIN Bridge");
  const [busy, setBusy] = useState(false);

  // BYO Plaid one-time setup
  const [byoClientId, setByoClientId] = useState("");
  const [byoSecret, setByoSecret] = useState("");
  const [byoEnv, setByoEnv] = useState<PlaidEnvironment>("production");
  const [byoNeedsReload, setByoNeedsReload] = useState(false);

  // Advanced / manual credentials fallback
  const [connectorKind, setConnectorKind] = useState<ConnectorKind>("simplefin");
  const [displayName, setDisplayName] = useState("");
  const [credentials, setCredentials] = useState<Record<string, string>>({});

  // Inline CSV / OFX / Monarch import
  const [importDragActive, setImportDragActive] = useState(false);
  const [importFileName, setImportFileName] = useState<string | null>(null);
  const [importPreview, setImportPreview] = useState<ImportPreviewResponse | null>(null);
  const [importBusy, setImportBusy] = useState(false);
  const [showPrivacyInfo, setShowPrivacyInfo] = useState(false);
  const importFileInputRef = useRef<HTMLInputElement | null>(null);
  const importRequestSeqRef = useRef(0);
  const [activeReplaceId, setActiveReplaceId] = useState<string | null>(replaceConnectionId ?? null);
  const initialLabelRef = useRef(initialLabel);
  initialLabelRef.current = initialLabel;
  const replaceIdRef = useRef(replaceConnectionId ?? null);
  replaceIdRef.current = replaceConnectionId ?? null;

  const plaidHandlerRef = useRef<PlaidLinkHandler | null>(null);

  const resetForm = useCallback(
    (targetStep: ModalStep = "picker", preserveReplace = false) => {
      importRequestSeqRef.current += 1;
      const nextReplace = preserveReplace ? replaceIdRef.current : null;
      setActiveReplaceId(nextReplace);
      setStep(targetStep);
      setSearchQuery("");
      setSelectedInstitution(null);
      setError(null);
      setStatusMessage("Connecting...");
      setSuccess(null);
      setSfinToken("");
      setSfinName(
        preserveReplace && initialLabelRef.current?.trim()
          ? initialLabelRef.current.trim()
          : "SimpleFIN Bridge",
      );
      setByoClientId("");
      setByoSecret("");
      setByoNeedsReload(false);
      setConnectorKind("simplefin");
      setDisplayName("");
      setCredentials({});
      setImportDragActive(false);
      setImportFileName(null);
      setImportPreview(null);
      setImportBusy(false);
      setShowPrivacyInfo(false);
      setBusy(false);
    },
    [],
  );

  const handleClose = useCallback(() => {
    try {
      plaidHandlerRef.current?.destroy?.();
    } catch {
      // Ignore cleanup errors
    }
    plaidHandlerRef.current = null;
    resetForm("picker", false);
    onClose();
  }, [onClose, resetForm]);

  useEffect(() => {
    if (!open) return;
    resetForm(initialStep, Boolean(replaceIdRef.current));
    let cancelled = false;
    setLoadingProviders(true);
    Promise.all([
      edition === "saas" && !demoMode
        ? api.getManagedPlaidStatus().catch(() => null)
        : Promise.resolve(null),
      api.getVaultPlaidConfig().catch(() => null),
    ])
      .then(([managed, vault]) => {
        if (cancelled) return;
        setManagedPlaid(managed);
        setVaultPlaid(vault);
        if (vault?.environment) {
          setByoEnv(vault.environment);
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingProviders(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, initialStep, edition, demoMode, resetForm]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && step !== "linking") {
        handleClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, step, handleClose]);

  const filteredInstitutions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return POPULAR_INSTITUTIONS;
    return POPULAR_INSTITUTIONS.filter(
      (inst) =>
        inst.name.toLowerCase().includes(q) ||
        inst.category.toLowerCase().includes(q) ||
        inst.keywords.some((kw) => kw.includes(q)),
    );
  }, [searchQuery]);

  const managedPlaidReady = Boolean(
    managedPlaid?.enabled &&
      managedPlaid.configured &&
      managedPlaid.eligible &&
      (vaultPlaid?.managed_proxy_available ?? true),
  );
  const byoPlaidReady = Boolean(vaultPlaid?.byo_configured);
  const canLaunchPlaidInCurrentDoc =
    edition !== "saas" ||
    Boolean(managedPlaid?.enabled) ||
    (typeof window !== "undefined" && Boolean(window.Plaid));
  const isLocalOnly = Boolean(vaultPlaid?.local_only_mode);

  const launchPlaidFlow = useCallback(
    async (mode: "managed" | "byo", inst: PopularInstitution | null) => {
      setError(null);
      setStep("linking");
      setStatusMessage(
        inst ? `Preparing secure Plaid Link for ${inst.name}...` : "Preparing secure Plaid Link...",
      );
      try {
        const redirectUri = getPlaidOAuthRedirectUri();
        const tokenResp =
          mode === "managed"
            ? await api.createManagedPlaidLinkToken({
                redirect_uri: redirectUri,
                institution_id: inst?.id,
              })
            : await api.createVaultPlaidLinkToken({
                redirect_uri: redirectUri,
                institution_id: inst?.id,
              });

        savePendingPlaidOAuth({
          link_token: tokenResp.link_token,
          mode,
          institution_name: inst?.name,
          institution_id: inst?.id,
        });

        setStatusMessage(
          inst
            ? `Waiting for ${inst.name} sign-in in Plaid Link...`
            : "Waiting for bank sign-in in Plaid Link...",
        );

        plaidHandlerRef.current = await openPlaidLink({
          token: tokenResp.link_token,
          onSuccess: async (publicToken, metadata) => {
            clearPendingPlaidOAuth();
            const resolvedName =
              metadata.institution?.name?.trim() || inst?.name || "Plaid Bank Connection";
            const resolvedId = metadata.institution?.institution_id ?? inst?.id;
            setStep("linking");
            setStatusMessage(`Saving encrypted ${resolvedName} token to your Privacy Vault...`);
            try {
              if (mode === "managed") {
                const exchanged = await api.exchangeManagedPlaidToken({
                  public_token: publicToken,
                  institution_name: resolvedName,
                  institution_id: resolvedId,
                });
                let sync: SyncResult | undefined;
                let syncError: string | undefined;
                if (exchanged.connection_id) {
                  setStatusMessage(`Syncing ${resolvedName} accounts and transactions...`);
                  try {
                    sync = await api.syncConnection(exchanged.connection_id);
                  } catch (syncErr) {
                    syncError =
                      syncErr instanceof Error
                        ? syncErr.message
                        : "Initial sync failed — click Sync Now to retry.";
                  }
                }
                setSuccess({
                  institutionName: resolvedName,
                  providerLabel: "Plaid (Managed)",
                  sync,
                  syncError,
                });
              } else {
                setStatusMessage(`Saving & syncing ${resolvedName} inside your Privacy Vault...`);
                const exchanged = await api.exchangeVaultPlaidToken({
                  public_token: publicToken,
                  institution_name: resolvedName,
                  institution_id: resolvedId,
                  sync_now: true,
                });
                setSuccess({
                  institutionName: resolvedName,
                  providerLabel: "Plaid (BYO)",
                  sync: exchanged.sync,
                  syncError: exchanged.sync_error,
                });
              }
              setStep("success");
              onConnected();
              pushToast(`Connected ${resolvedName} via Plaid`);
            } catch (exErr) {
              setError(
                exErr instanceof Error ? exErr.message : "Failed to save Plaid connection.",
              );
              setStep("picker");
            }
          },
          onExit: (exitErr) => {
            clearPendingPlaidOAuth();
            if (exitErr) {
              setError(
                exitErr.display_message ||
                  exitErr.error_message ||
                  "Plaid Link exited before connecting.",
              );
            }
            setStep(inst ? "choose_method" : "picker");
          },
        });
      } catch (err) {
        clearPendingPlaidOAuth();
        setError(err instanceof Error ? err.message : "Failed to start Plaid Link.");
        setStep(inst ? "choose_method" : "picker");
      }
    },
    [onConnected, pushToast],
  );

  const handleSelectInstitution = async (inst: PopularInstitution | null) => {
    setError(null);
    setSelectedInstitution(inst);

    if (demoMode) {
      const targetName = inst?.name || searchQuery.trim() || "Demo Bank";
      setStep("linking");
      setStatusMessage(`Connecting ${targetName} in demo mode...`);
      try {
        const res = await api.exchangeVaultPlaidToken({
          public_token: "public-demo-token",
          institution_name: targetName,
          institution_id: inst?.id,
          sync_now: true,
        });
        setSuccess({
          institutionName: targetName,
          providerLabel: "Demo Plaid",
          sync: res.sync,
        });
        setStep("success");
        onConnected();
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to add demo connection");
        setStep("picker");
      }
      return;
    }

    if (isLocalOnly) {
      setError("Local-Only Mode is enabled. Turn it off in Settings before linking a live bank feed.");
      return;
    }

    if (managedPlaidReady) {
      void launchPlaidFlow("managed", inst);
      return;
    }
    if (byoPlaidReady && canLaunchPlaidInCurrentDoc) {
      void launchPlaidFlow("byo", inst);
      return;
    }

    setStep("choose_method");
  };

  const handleClaimSimpleFin = async (e: React.FormEvent) => {
    e.preventDefault();
    const token = sfinToken.trim();
    if (!token) {
      setError("Paste your SimpleFIN setup token or access URL.");
      return;
    }
    setError(null);
    setBusy(true);
    setStep("linking");
    setStatusMessage("Verifying SimpleFIN credentials and saving to your Privacy Vault...");
    try {
      const res = await api.claimSimpleFinToken({
        setup_token: token,
        display_name: sfinName.trim() || "SimpleFIN Bridge",
        sync_now: false,
        sync_in_background: true,
        ...(activeReplaceId ? { replace_connection_id: activeReplaceId } : {}),
      });
      setSuccess({
        institutionName: res.connection.display_name,
        providerLabel: "SimpleFIN Bridge",
        sync: res.sync,
        syncError: res.sync_error ?? (res.sync?.warnings?.length ? res.sync.warnings.join("; ") : undefined),
        syncQueued: res.sync_queued,
        verifiedMessage: res.verified_message,
      });
      setStep("success");
      onConnected();
      pushToast(
        res.sync_queued
          ? `Saved ${res.connection.display_name} — importing & classifying in the background`
          : `Connected ${res.connection.display_name}`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to verify SimpleFIN credentials.");
      setStep("simplefin");
    } finally {
      setBusy(false);
    }
  };

  const handleSaveByoPlaidAndLaunch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!byoClientId.trim() || !byoSecret.trim()) {
      setError("Enter both your Plaid Client ID and Secret.");
      return;
    }
    setError(null);
    setBusy(true);
    const wasConfigured = Boolean(vaultPlaid?.byo_configured);
    try {
      const updated = await api.updateVaultPlaidConfig({
        client_id: byoClientId.trim(),
        secret: byoSecret.trim(),
        environment: byoEnv,
      });
      setVaultPlaid(updated);
      setByoClientId("");
      setByoSecret("");
      setBusy(false);
      // On self-hosted first-time BYO setup, the current document was loaded with
      // STRICT_CSP (before `cdn.plaid.com` was allowed). Prompt for a one-time reload
      // unless Plaid Link is already loaded or Managed Plaid CSP is already active.
      const cspAlreadyAllowsPlaid =
        Boolean(managedPlaid?.enabled) ||
        wasConfigured ||
        (typeof window !== "undefined" && Boolean(window.Plaid));
      if (!cspAlreadyAllowsPlaid) {
        setByoNeedsReload(true);
        return;
      }
      await launchPlaidFlow("byo", selectedInstitution);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save Plaid credentials.");
      setBusy(false);
    }
  };

  const handleAddAdvanced = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!displayName.trim()) return;
    setError(null);

    const fields = CONNECTOR_CREDENTIALS[connectorKind] ?? [];
    const filteredCreds: Record<string, string> = {};
    for (const field of fields) {
      const val = credentials[field.key]?.trim();
      if (val) filteredCreds[field.key] = val;
    }

    setBusy(true);
    try {
      await api.addConnection({
        connector_kind: connectorKind,
        display_name: displayName.trim(),
        credentials: Object.keys(filteredCreds).length > 0 ? filteredCreds : undefined,
      });
      onConnected();
      pushToast(
        `Added read-only ${connectorKind} connection (credentials stored in encrypted vault)`,
      );
      handleClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to add connection");
    } finally {
      setBusy(false);
    }
  };

  const openMonarch = useCallback((files: File[]) => {
    handleClose();
    if (onMonarchFiles) {
      onMonarchFiles(files);
    } else {
      pendingMonarchFiles.current = files;
      setRoute("import");
    }
  }, [handleClose, onMonarchFiles, pendingMonarchFiles, setRoute]);

  const handleInlineImportFile = useCallback(async (files: File[]) => {
    const file = files[0];
    if (!file) return;
    if (files.length > 1) {
      openMonarch(files);
      return;
    }
    const seq = ++importRequestSeqRef.current;
    setError(null);
    setImportPreview(null);
    setImportBusy(true);
    setImportFileName(file.name);
    try {
      const text = await readFile(file);
      if (seq !== importRequestSeqRef.current) return;
      const lower = file.name.toLowerCase();
      if (lower.endsWith(".csv") && looksLikeMonarch(text)) {
        openMonarch(files);
        return;
      }
      const format: ImportPreviewResponse["format"] =
        lower.endsWith(".qfx")
          ? "qfx"
          : lower.endsWith(".ofx")
            ? "ofx"
            : lower.endsWith(".qif")
              ? "qif"
              : "csv";
      const preview = await api.previewImport(text, format);
      if (seq !== importRequestSeqRef.current) return;
      setImportPreview(preview);
      setStep("import_inline");
    } catch (err) {
      if (seq !== importRequestSeqRef.current) return;
      setError(err instanceof Error ? err.message : "Could not parse file. Try CSV, OFX, or QFX.");
      setImportPreview(null);
    } finally {
      if (seq === importRequestSeqRef.current) {
        setImportBusy(false);
      }
    }
  }, [openMonarch]);

  const handleCommitInlineImport = async () => {
    if (!importPreview || !isWritable || importBusy) return;
    setError(null);
    setImportBusy(true);
    setStep("linking");
    setStatusMessage(`Importing ${importPreview.new_rows} transactions into your encrypted ledger...`);
    try {
      const committed = await api.commitImport(importPreview);
      setSuccess({
        institutionName: importFileName || "Statement Import",
        providerLabel: "Local File Import",
        sync: {
          added: committed.imported_count,
          promoted_pending: 0,
          updated_accounts: 0,
          synced_connections: 1,
          failed: 0,
          skipped_local_only: false,
        },
      });
      setStep("success");
      onConnected();
      pushToast(`Imported ${committed.imported_count} transactions`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to import file.");
      setStep("import_inline");
    } finally {
      setImportBusy(false);
    }
  };

  if (!open) return null;

  const targetBankLabel = selectedInstitution?.name || searchQuery.trim() || "your bank";
  const showDirectPicker = managedPlaidReady || byoPlaidReady || demoMode;
  const showBack =
    step === "choose_method" ||
    step === "simplefin" ||
    step === "import_inline" ||
    step === "plaid_byo_setup" ||
    step === "advanced";

  return (
    <div
      className="overlay-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Add Bank Connection"
      onClick={() => {
        if (step !== "linking") handleClose();
      }}
    >
      <div
        className="glass-panel bank-connect-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="card-header" style={{ marginBottom: 12 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
            {showBack && (
              <button
                type="button"
                className="btn btn-ghost btn-icon"
                onClick={() => {
                  importRequestSeqRef.current += 1;
                  setImportBusy(false);
                  setImportPreview(null);
                  setImportFileName(null);
                  setError(null);
                  setStep(
                    step === "simplefin" || step === "plaid_byo_setup"
                      ? selectedInstitution
                        ? "choose_method"
                        : "picker"
                      : "picker",
                  );
                }}
                aria-label="Back"
              >
                <span aria-hidden="true">←</span>
              </button>
            )}
            <div style={{ minWidth: 0 }}>
              <h2 className="card-title">
                {step === "picker" && (showDirectPicker ? "Connect a Bank" : "Add Your Accounts")}
                {step === "choose_method" && `Connect ${targetBankLabel}`}
                {step === "simplefin" && (activeReplaceId ? "Reconnect SimpleFIN Bridge" : "Connect with SimpleFIN Bridge")}
                {step === "import_inline" && "Import Statements"}
                {step === "plaid_byo_setup" && "Configure Plaid API Keys"}
                {step === "advanced" && "Add Read-Only Bank Connection"}
                {step === "linking" && "Connecting Account"}
                {step === "success" && "You're Connected"}
              </h2>
              <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 2, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <Icon name="shield" size={11} />
                <span>Read-only access · Saved encrypted on your device</span>
                <button
                  type="button"
                  className="btn-link-inline"
                  onClick={() => setShowPrivacyInfo((v) => !v)}
                  style={{ fontSize: 11, padding: 0 }}
                >
                  {showPrivacyInfo ? "Hide details" : "How your privacy works"}
                </button>
              </div>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={handleClose}
            aria-label="Close modal"
          >
            <Icon name="x" size={14} />
          </button>
        </div>

        {showPrivacyInfo && (
          <div className="privacy-disclosure-box" style={{ marginBottom: 12 }}>
            <strong>Zero-cloud ledger:</strong> Bank logins are strictly read-only — Hearth Money can never move money or see your bank password. Balances and transactions are saved directly inside your encrypted local database.
          </div>
        )}

        {error && (
          <div className="auth-alert" role="alert" style={{ marginBottom: 12 }}>
            {error}
          </div>
        )}

        {/* Step 1: Instant Plaid Picker (when Plaid or Demo is ready) OR Honest 3-Path Chooser */}
        {step === "picker" && showDirectPicker && (
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <div style={{ position: "relative" }}>
              <input
                type="search"
                className="input"
                placeholder="Search Chase, Wells Fargo, Amex, Fidelity..."
                aria-label="Search financial institutions"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                autoFocus
                style={{ width: "100%", paddingLeft: 32 }}
              />
              <span
                aria-hidden="true"
                style={{
                  position: "absolute",
                  left: 10,
                  top: "50%",
                  transform: "translateY(-50%)",
                  color: "var(--text-muted)",
                  pointerEvents: "none",
                  display: "flex",
                }}
              >
                <Icon name="search" size={14} />
              </span>
            </div>

            {isLocalOnly && (
              <div
                style={{
                  padding: "8px 10px",
                  borderRadius: "var(--radius-sm)",
                  background: "var(--bg-canvas)",
                  border: "1px solid var(--border-hairline)",
                  fontSize: 11,
                  color: "var(--amber)",
                }}
              >
                Local-Only Mode is active. External bank syncing is paused until disabled in Settings.
              </div>
            )}

            <div className="bank-picker-grid">
              {filteredInstitutions.map((inst) => (
                <button
                  key={inst.id}
                  type="button"
                  className="bank-picker-tile"
                  onClick={() => void handleSelectInstitution(inst)}
                  disabled={loadingProviders}
                >
                  <span className="bank-monogram" aria-hidden="true">
                    {inst.monogram}
                  </span>
                  <span style={{ minWidth: 0, textAlign: "left" }}>
                    <span className="bank-tile-name">{inst.name}</span>
                    <span className="bank-tile-cat">{inst.category}</span>
                  </span>
                </button>
              ))}
            </div>

            <button
              type="button"
              className="btn"
              style={{ justifyContent: "space-between", width: "100%" }}
              onClick={() => void handleSelectInstitution(null)}
              disabled={loadingProviders}
            >
              <span>
                {searchQuery.trim()
                  ? `Search for "${searchQuery.trim()}" across 12,000+ institutions`
                  : "Browse 12,000+ other banks & credit unions"}
              </span>
              <span className="badge chip-shared" style={{ fontSize: 10 }}>
                {managedPlaidReady
                  ? "Plaid Instant"
                  : byoPlaidReady
                    ? "Plaid Link"
                    : "Demo"}
              </span>
            </button>

            <div className="bank-picker-footer">
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  setSelectedInstitution(null);
                  setError(null);
                  setStep("simplefin");
                }}
              >
                SimpleFIN Bridge
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  setError(null);
                  setStep("import_inline");
                }}
              >
                Import CSV / OFX / Monarch
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  handleClose();
                  onOpenManualAccount();
                }}
              >
                Manual Account
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  setError(null);
                  setStep("advanced");
                }}
              >
                Advanced
              </button>
            </div>
          </div>
        )}

        {step === "picker" && !showDirectPicker && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {isLocalOnly && (
              <div
                style={{
                  padding: "8px 10px",
                  borderRadius: "var(--radius-sm)",
                  background: "var(--bg-canvas)",
                  border: "1px solid var(--border-hairline)",
                  fontSize: 11.5,
                  color: "var(--amber)",
                }}
              >
                Local-Only Mode is active. You can import CSV/OFX files or track manual accounts offline, or disable Local-Only Mode in Settings for live syncing.
              </div>
            )}

            <button
              type="button"
              className="bank-method-card bank-method-card-featured"
              onClick={() => {
                setSelectedInstitution(null);
                setError(null);
                setStep("simplefin");
              }}
              disabled={loadingProviders || isLocalOnly}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <span style={{ fontWeight: 600, fontSize: 13.5, display: "flex", alignItems: "center", gap: 7 }}>
                  <Icon name="accounts" size={14} />
                  <span>Automatic Bank Sync (SimpleFIN Bridge)</span>
                </span>
                <span className="badge badge-local" style={{ fontSize: 10 }}>
                  Recommended
                </span>
              </div>
              <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 5, textAlign: "left", lineHeight: 1.45 }}>
                Connect Chase, Amex, Wells Fargo, Fidelity, and 15,000+ banks in ~60 seconds ($1.50/mo directly to SimpleFIN). One setup token syncs every account automatically.
              </div>
            </button>

            <button
              type="button"
              className="bank-method-card"
              onClick={() => {
                setError(null);
                setStep("import_inline");
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <span style={{ fontWeight: 600, fontSize: 13.5, display: "flex", alignItems: "center", gap: 7 }}>
                  <Icon name="import" size={14} />
                  <span>Import Monarch, CSV, or OFX</span>
                </span>
                <span className="badge" style={{ fontSize: 10 }}>
                  Instant · Free
                </span>
              </div>
              <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 5, textAlign: "left", lineHeight: 1.45 }}>
                Match Monarch transactions and balances to your accounts, or import a bank statement.
              </div>
            </button>

            <button type="button" className="bank-method-card" onClick={() => {
              handleClose();
              if (onOpenAsset) onOpenAsset();
              else navigateToAccounts("property");
            }}>
              <strong className="asset-identity"><Icon name="home" size={14} /> Track a home, vehicle or valuable</strong>
              <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 5, textAlign: "left", lineHeight: 1.45 }}>
                Record dated values, link a loan or review an estimate from Zillow or VinAudit.
              </div>
            </button>

            <button
              type="button"
              className="bank-method-card"
              onClick={() => {
                handleClose();
                onOpenManualAccount();
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <span style={{ fontWeight: 600, fontSize: 13.5, display: "flex", alignItems: "center", gap: 7 }}>
                  <Icon name="plus" size={14} />
                  <span>Track a Manual Account</span>
                </span>
                <span className="badge" style={{ fontSize: 10 }}>
                  Offline
                </span>
              </div>
              <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 5, textAlign: "left", lineHeight: 1.45 }}>
                Add cash savings, Treasury Direct, or any balance you prefer to update yourself.
              </div>
            </button>

            <div className="bank-picker-footer" style={{ marginTop: 2 }}>
              <span style={{ fontSize: 11, color: "var(--text-muted)", marginRight: "auto" }}>
                Developer options:
              </span>
              {canLaunchPlaidInCurrentDoc && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    setError(null);
                    setStep("plaid_byo_setup");
                  }}
                  disabled={loadingProviders}
                >
                  Plaid Link (BYO Keys)
                </button>
              )}
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  setError(null);
                  setStep("advanced");
                }}
              >
                Advanced
              </button>
            </div>
          </div>
        )}

        {/* Inline Drag-and-Drop File Import */}
        {step === "import_inline" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <input
              ref={importFileInputRef}
              multiple
              type="file"
              accept=".csv,.ofx,.qfx,.qif"
              style={{ display: "none" }}
              onChange={(e) => {
                const files = Array.from(e.target.files ?? []);
                e.currentTarget.value = "";
                void handleInlineImportFile(files);
              }}
            />
            <div
              data-testid="modal-import-dropzone"
              aria-label="Drop a CSV, OFX, QFX, QIF, or Monarch export file"
              className={`import-dropzone-inline ${importDragActive ? "drag-active" : ""}`}
              onDragOver={(e) => {
                e.preventDefault();
                setImportDragActive(true);
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                  setImportDragActive(false);
                }
              }}
              onDrop={(e) => {
                e.preventDefault();
                setImportDragActive(false);
                void handleInlineImportFile(Array.from(e.dataTransfer.files));
              }}
              onClick={() => importFileInputRef.current?.click()}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  importFileInputRef.current?.click();
                }
              }}
            >
              <Icon name="import" size={20} />
              <div style={{ fontWeight: 600, fontSize: 13 }}>
                {importBusy
                  ? "Parsing statement..."
                  : importFileName
                    ? importFileName
                    : "Drop a CSV, OFX, QFX, or Monarch export here"}
              </div>
              <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                Choose Monarch transactions and balances together, or one bank statement.
              </div>
            </div>

            {importPreview && (
              <div
                style={{
                  padding: "10px 12px",
                  borderRadius: "var(--radius-sm)",
                  background: "var(--bg-canvas)",
                  border: "1px solid var(--border-hairline)",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: 12,
                  fontSize: 12,
                }}
              >
                <div>
                  <div style={{ fontWeight: 600 }}>
                    Ready to import {importPreview.new_rows} new transactions
                  </div>
                  <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 2 }}>
                    {importPreview.total_rows} total rows · {importPreview.duplicate_rows} duplicates skipped
                  </div>
                </div>
                <span className="badge badge-local">{importPreview.format}</span>
              </div>
            )}

            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => openMonarch([])}
              >
                Open Monarch guide
              </button>
              <div style={{ display: "flex", gap: 8 }}>
                <button type="button" className="btn" onClick={handleClose}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!isWritable || !importPreview || importPreview.new_rows === 0 || importBusy}
                  onClick={() => void handleCommitInlineImport()}
                >
                  {importBusy
                    ? "Importing..."
                    : importPreview
                      ? importPreview.new_rows === 0
                        ? "All Rows Already Imported"
                        : `Import ${importPreview.new_rows} Transactions`
                      : "Import Transactions"}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Step 2: Choose connection method (when Plaid isn't immediately ready) */}
        {step === "choose_method" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
              Choose how your Privacy Vault should pull read-only balances and transactions for{" "}
              <strong style={{ color: "var(--text-primary)" }}>{targetBankLabel}</strong>:
            </div>

            <button
              type="button"
              className="bank-method-card"
              onClick={() => {
                setError(null);
                setStep("simplefin");
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <span style={{ fontWeight: 600, fontSize: 13 }}>SimpleFIN Bridge</span>
                <span className="badge badge-local" style={{ fontSize: 10 }}>
                  Recommended · 1 token = all banks
                </span>
              </div>
              <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 4, textAlign: "left" }}>
                Connect Chase, Wells Fargo, Fidelity, and 15,000+ institutions in ~60 seconds ($1.50/mo directly to SimpleFIN). Paste one Setup Token and your vault syncs everything directly.
              </div>
            </button>

            {canLaunchPlaidInCurrentDoc && (
              <button
                type="button"
                className="bank-method-card"
                onClick={() => {
                  setError(null);
                  if (managedPlaidReady) {
                    void launchPlaidFlow("managed", selectedInstitution);
                  } else if (byoPlaidReady) {
                    void launchPlaidFlow("byo", selectedInstitution);
                  } else {
                    setStep("plaid_byo_setup");
                  }
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <span style={{ fontWeight: 600, fontSize: 13 }}>Plaid Link</span>
                  <span className="badge chip-shared" style={{ fontSize: 10 }}>
                    {managedPlaid?.enabled && managedPlaid.configured && !managedPlaid.eligible
                      ? "Pro Managed Sync or BYO"
                      : "Enter keys once"}
                  </span>
                </div>
                <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 4, textAlign: "left" }}>
                  {managedPlaid?.enabled && managedPlaid.configured && !managedPlaid.eligible
                    ? "Managed Plaid Link is included on the Pro Managed Sync plan — or save your own Plaid Client ID & Secret once inside your Privacy Vault to launch Plaid Link right away."
                    : "Save your own Plaid Client ID & Secret once in your Privacy Vault, then link every bank with the official Plaid Link sign-in screen."}
                </div>
              </button>
            )}

            <div className="bank-picker-footer" style={{ marginTop: 4 }}>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  handleClose();
                  setRoute("import");
                }}
              >
                Import CSV / Monarch
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  handleClose();
                  onOpenManualAccount();
                }}
              >
                Manual Account
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  setError(null);
                  setStep("advanced");
                }}
              >
                Advanced (Teller / Raw)
              </button>
            </div>
          </div>
        )}

        {/* SimpleFIN Guided 2-Step Claim */}
        {step === "simplefin" && (
          <form onSubmit={(e) => void handleClaimSimpleFin(e)} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div
              style={{
                padding: "10px 12px",
                borderRadius: "var(--radius-md)",
                background: "var(--bg-canvas)",
                border: "1px solid var(--border-hairline)",
                display: "flex",
                flexDirection: "column",
                gap: 6,
                fontSize: 12,
              }}
            >
              <div style={{ fontWeight: 600 }}>1. Generate a Setup Token on SimpleFIN Bridge</div>
              <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                Link your banks inside SimpleFIN, then click <strong>New Connection</strong> to copy a single-use Setup Token.
              </div>
              <div>
                <a
                  href={SIMPLEFIN_CREATE_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn btn-sm"
                  style={{ display: "inline-flex", alignItems: "center", gap: 6, textDecoration: "none" }}
                >
                  <span>Open SimpleFIN Bridge</span>
                  <Icon name="arrow-up-right" size={12} />
                </a>
              </div>
            </div>

            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              <span className="section-label">2. Paste Setup Token (or Access URL)</span>
              <textarea
                rows={3}
                className="textarea mono"
                placeholder="aHR0cHM6Ly9iZXRhLWJyaWRnZS5zaW1wbGVmaW4ub3JnL3NpbXBsZWZpbi9jbGFpbS8..."
                value={sfinToken}
                onChange={(e) => setSfinToken(e.target.value)}
                spellCheck={false}
                autoComplete="off"
                autoFocus
                required
              />
              <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                Your Privacy Vault claims this token directly and stores the resulting Access URL encrypted inside SQLCipher.
              </span>
            </label>

            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              <span className="section-label">Connection Label</span>
              <input
                type="text"
                className="input"
                value={sfinName}
                onChange={(e) => setSfinName(e.target.value)}
                placeholder="SimpleFIN Bridge"
              />
            </label>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="btn" onClick={handleClose}>
                Cancel
              </button>
              <button type="submit" className="btn btn-primary" disabled={busy || !sfinToken.trim()}>
                {busy ? "Verifying & Saving..." : "Verify & Save Connection"}
              </button>
            </div>
          </form>
        )}

        {/* BYO Plaid One-Time Credentials Setup */}
        {step === "plaid_byo_setup" && byoNeedsReload && (
          <div style={{ display: "flex", flexDirection: "column", gap: 12, padding: "8px 0" }}>
            <div style={{ fontSize: 13, fontWeight: 600 }}>Plaid API keys saved to your Privacy Vault</div>
            <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
              Reload this page once so your browser picks up the updated Content Security Policy allowing Plaid Link, then click <strong>Add Connection</strong> to sign in to {targetBankLabel}.
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="btn" onClick={handleClose}>
                Later
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => window.location.reload()}
              >
                Reload Page
              </button>
            </div>
          </div>
        )}

        {step === "plaid_byo_setup" && !byoNeedsReload && (
          <form onSubmit={(e) => void handleSaveByoPlaidAndLaunch(e)} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
              Save your Plaid API credentials once inside your Privacy Vault. You will not need to enter them again when linking additional banks.
            </div>

            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              <span className="section-label">Environment</span>
              <select
                className="select"
                value={byoEnv}
                onChange={(e) => setByoEnv(e.target.value as PlaidEnvironment)}
              >
                <option value="production">Production (Limited Production / Live)</option>
                <option value="sandbox">Sandbox (Testing)</option>
              </select>
            </label>

            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              <span className="section-label">Plaid Client ID</span>
              <input
                type="text"
                className="input mono"
                placeholder="65f..."
                value={byoClientId}
                onChange={(e) => setByoClientId(e.target.value)}
                autoComplete="off"
                autoFocus
                required
              />
            </label>

            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              <span className="section-label">Plaid Secret</span>
              <input
                type="password"
                className="input mono"
                placeholder="Plaid secret"
                value={byoSecret}
                onChange={(e) => setByoSecret(e.target.value)}
                autoComplete="off"
                required
              />
            </label>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="btn" onClick={handleClose}>
                Cancel
              </button>
              <button type="submit" className="btn btn-primary" disabled={busy}>
                {busy ? "Saving..." : "Save & Open Plaid Link"}
              </button>
            </div>
          </form>
        )}

        {/* Advanced / Raw Credentials Form */}
        {step === "advanced" && (
          <form onSubmit={(e) => void handleAddAdvanced(e)} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              <span className="section-label">Connector Type</span>
              <select
                className="select"
                value={connectorKind}
                onChange={(e) => {
                  setConnectorKind(e.target.value as ConnectorKind);
                  setCredentials({});
                  setError(null);
                }}
              >
                <option value="simplefin">SimpleFIN Bridge (Access URL)</option>
                <option value="teller">Teller BYO (mTLS Cert + Token)</option>
                <option value="plaid">Plaid BYO (Client ID + Secret)</option>
                <option value="manual">Manual Account Feed</option>
              </select>
            </label>

            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              <span className="section-label">Connection Name</span>
              <input
                type="text"
                className="input"
                placeholder="e.g., SimpleFIN — Credit Union"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                required
              />
            </label>

            {(CONNECTOR_CREDENTIALS[connectorKind] ?? []).map((field) => (
              <label key={field.key} style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                <span className="section-label">{field.label} (Encrypted at rest)</span>
                {field.kind === "textarea" ? (
                  <textarea
                    rows={3}
                    className="textarea mono"
                    placeholder={field.placeholder}
                    value={credentials[field.key] ?? ""}
                    onChange={(e) =>
                      setCredentials((prev) => ({ ...prev, [field.key]: e.target.value }))
                    }
                    spellCheck={false}
                    autoComplete="off"
                  />
                ) : (
                  <input
                    type={field.kind}
                    className="input mono"
                    placeholder={field.placeholder}
                    value={credentials[field.key] ?? ""}
                    onChange={(e) =>
                      setCredentials((prev) => ({ ...prev, [field.key]: e.target.value }))
                    }
                    autoComplete="off"
                  />
                )}
              </label>
            ))}

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
              <button type="button" className="btn" onClick={handleClose}>
                Cancel
              </button>
              <button type="submit" className="btn btn-primary" disabled={busy}>
                {busy ? "Saving..." : "Save Read-Only Connection"}
              </button>
            </div>
          </form>
        )}

        {/* Linking / Syncing Progress */}
        {step === "linking" && (
          <div style={{ padding: "28px 12px", textAlign: "center", display: "flex", flexDirection: "column", alignItems: "center", gap: 12 }}>
            <div className="empty-state-icon">
              <Icon name="refresh" size={18} />
            </div>
            <div style={{ fontSize: 13, fontWeight: 500 }}>{statusMessage}</div>
            <div style={{ fontSize: 11, color: "var(--text-muted)", maxWidth: 360 }}>
              Credentials never leave your Privacy Vault in plaintext. Your bank sign-in stays strictly read-only.
            </div>
            <button
              type="button"
              className="btn btn-sm"
              style={{ marginTop: 6 }}
              onClick={() => {
                try {
                  plaidHandlerRef.current?.exit?.({ force: true });
                } catch {
                  // ignore
                }
                resetForm("picker", false);
              }}
            >
              Cancel
            </button>
          </div>
        )}

        {/* Success Summary */}
        {step === "success" && success && (
          <div style={{ padding: "18px 8px 6px", textAlign: "center", display: "flex", flexDirection: "column", alignItems: "center", gap: 12 }}>
            <div
              className="empty-state-icon"
              style={{ color: "var(--green)", borderColor: "var(--green)" }}
            >
              <Icon name="check" size={18} />
            </div>
            <div>
              <div style={{ fontSize: 15, fontWeight: 600 }}>
                {success.providerLabel === "Local File Import"
                  ? `${success.institutionName} imported`
                  : `${success.institutionName} is connected`}
              </div>
              <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 4 }}>
                {success.providerLabel}
                {success.sync
                  ? success.providerLabel === "Local File Import"
                    ? ` · +${success.sync.added} new ${success.sync.added === 1 ? "transaction" : "transactions"}`
                    : ` · ${success.sync.updated_accounts} ${success.sync.updated_accounts === 1 ? "account" : "accounts"} · +${success.sync.added} new ${success.sync.added === 1 ? "transaction" : "transactions"}${
                        success.sync.deduplicated_accounts
                          ? ` · ${success.sync.deduplicated_accounts} joint ${success.sync.deduplicated_accounts === 1 ? "account" : "accounts"} deduplicated`
                          : ""
                      }`
                  : success.verifiedMessage
                    ? ` · ${success.verifiedMessage}`
                    : ""}
              </div>
            </div>
            {success.syncQueued && (
              <div
                style={{
                  width: "100%",
                  textAlign: "left",
                  padding: "10px 12px",
                  borderRadius: "var(--radius-md)",
                  border: "1px solid var(--border-subtle)",
                  background: "var(--bg-well)",
                  fontSize: 12,
                }}
                data-testid="background-sync-queued"
              >
                <div style={{ fontWeight: 600, marginBottom: 4, display: "flex", alignItems: "center", gap: 6 }}>
                  <Icon name="refresh" size={12} className="icon-spin" />
                  <span>Importing &amp; classifying transactions in the background</span>
                </div>
                <div style={{ color: "var(--text-secondary)", lineHeight: 1.45 }}>
                  Credentials are verified and saved. Accounts, balances, and AI categorization are
                  running asynchronously — your dashboard and ledger will update automatically as
                  they finish.
                </div>
              </div>
            )}
            {(success.sync?.deduplicated_accounts ?? 0) > 0 && (
              <div
                style={{
                  width: "100%",
                  textAlign: "left",
                  padding: "10px 12px",
                  borderRadius: "var(--radius-md)",
                  border: "1px solid var(--border-subtle)",
                  background: "var(--bg-well)",
                  fontSize: 12,
                }}
                data-testid="dedup-sync-summary"
              >
                <div style={{ fontWeight: 600, marginBottom: 4 }}>
                  Automatically deduplicated {success.sync!.deduplicated_accounts} joint{" "}
                  {success.sync!.deduplicated_accounts === 1 ? "account" : "accounts"}
                </div>
                <div style={{ color: "var(--text-secondary)", lineHeight: 1.45 }}>
                  Already synced through another household feed — skipped duplicate balances and transactions:
                </div>
                {success.sync?.deduplicated_details?.length ? (
                  <ul style={{ margin: "6px 0 0 16px", padding: 0, color: "var(--text-primary)" }}>
                    {success.sync.deduplicated_details.map((d) => (
                      <li key={d.external_id} style={{ marginBottom: 2 }}>
                        {d.source_name} → <strong>{d.linked_account_name}</strong>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            )}
            {success.syncError && (
              <div className="auth-alert" style={{ width: "100%", textAlign: "left" }}>
                Connection saved, but initial sync reported: {success.syncError}
              </div>
            )}
            <div style={{ display: "flex", gap: 8, marginTop: 6, flexWrap: "wrap", justifyContent: "center" }}>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  handleClose();
                  if (!onMonarchFiles) setRoute("transactions");
                }}
              >
                {onMonarchFiles ? "Return to import" : "Review transactions in Inbox →"}
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => resetForm("picker", false)}
              >
                <Icon name="plus" size={12} /> Add Another Bank
              </button>
              <button type="button" className="btn btn-ghost" onClick={handleClose}>
                Done
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
