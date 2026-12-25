import React, { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "../../contracts/api";
import type {
  AiStatus,
  HouseholdInvitesResponse,
  NetworkLogEntry,
  PrivacyScope,
  User,
  UserRole,
} from "../../contracts/types";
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
import { Icon, type IconName } from "../shared/Icon";
import { PrivacyBadge } from "../shared/PrivacyBadge";
import { VaultPage } from "../vault/VaultPairPage";
import { AiInferenceConfigSection } from "./AiInferenceConfigSection";
import { CategoriesManagerSection } from "./CategoriesManagerSection";
import { ResetVaultCard } from "./ResetVaultCard";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function escapeCsvCell(value: string | number | boolean | null | undefined): string {
  const s = value == null ? "" : String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const SettingsPage: React.FC = () => {
  const {
    route,
    currentUser,
    edition,
    authMode,
    entitlement,
    cloudHousehold,
    demoMode,
    sandboxStatus,
    sandboxBusy,
    loadSampleData,
    clearSampleData,
    logout,
    refreshTick,
    refreshHouseholdMeta,
    pushToast,
    vaultOverview,
  } = useApp();
  const isAdmin = currentUser?.role === "admin";
  const showVaultSection = edition === "saas";
  const usesGoogleIdentity = !demoMode && (authMode === "google_oauth" || edition === "saas");
  const isWritable = entitlement?.is_writable ?? true;

  type SettingsTab = "vault" | "ai" | "categories" | "household" | "privacy" | "data";
  const [activeTab, setActiveTab] = useState<SettingsTab>(() =>
    route === "vault" && edition === "saas" ? "vault" : "ai",
  );
  const tabButtonRefs = useRef<Partial<Record<SettingsTab, HTMLButtonElement | null>>>({});

  useEffect(() => {
    if (route === "vault" && showVaultSection) {
      setActiveTab("vault");
    } else if (route === "settings") {
      setActiveTab((prev) => (prev === "vault" ? "ai" : prev));
    }
  }, [route, showVaultSection]);

  const effectiveTab: SettingsTab = !showVaultSection && activeTab === "vault" ? "ai" : activeTab;

  const [users, setUsers] = useState<User[]>([]);
  const [householdRefreshTick, setHouseholdRefreshTick] = useState(0);
  const [inviteSummary, setInviteSummary] = useState<HouseholdInvitesResponse | null>(null);
  const [lastInviteMessage, setLastInviteMessage] = useState<string | null>(null);
  const [confirmRevokeInviteId, setConfirmRevokeInviteId] = useState<string | null>(null);
  const [revokingInviteId, setRevokingInviteId] = useState<string | null>(null);
  const [aiStatus, setAiStatus] = useState<AiStatus | null>(null);
  const [networkLog, setNetworkLog] = useState<NetworkLogEntry[]>([]);
  const [scopeFilter, setScopeFilter] = useState<PrivacyScope | "all">("all");
  const [localOnlySaving, setLocalOnlySaving] = useState(false);
  const [confirmClearSample, setConfirmClearSample] = useState(false);
  const [exportingKind, setExportingKind] = useState<"json" | "csv" | null>(null);
  const [deleteConfirmText, setDeleteConfirmText] = useState("");
  const [deletingHousehold, setDeletingHousehold] = useState(false);

  // Add Household Member state
  const [memberName, setMemberName] = useState("");
  const [memberEmail, setMemberEmail] = useState("");
  const [memberRole, setMemberRole] = useState<UserRole>("member");
  const [memberPassword, setMemberPassword] = useState("");
  const [memberSaving, setMemberSaving] = useState(false);
  const [memberError, setMemberError] = useState<string | null>(null);

  // Load household members (and pending Google invites in SaaS mode) only when
  // the Household tab is active, and fetch them in parallel instead of sequentially.
  useEffect(() => {
    if (effectiveTab !== "household") return;
    let cancelled = false;
    (async () => {
      const usersPromise = api
        .getHouseholdUsers()
        .then((u) => {
          if (!cancelled) setUsers(Array.isArray(u) ? u : []);
        })
        .catch((err) => {
          if (cancelled) return;
          if (
            err instanceof ApiError &&
            (err.code === "vault_not_paired" || err.code === "vault_offline")
          ) {
            setUsers([]);
          } else {
            pushToast(err instanceof Error ? err.message : "Failed to load household members");
          }
        });

      const invitesPromise = usesGoogleIdentity
        ? api
            .getHouseholdInvites()
            .then((inv) => {
              if (!cancelled) setInviteSummary(inv && Array.isArray(inv.invites) ? inv : null);
            })
            .catch(() => {
              if (!cancelled) setInviteSummary(null);
            })
        : Promise.resolve().then(() => {
            if (!cancelled) setInviteSummary(null);
          });

      await Promise.all([usersPromise, invitesPromise]);
    })();
    return () => {
      cancelled = true;
    };
  }, [effectiveTab, refreshTick, householdRefreshTick, usesGoogleIdentity, pushToast]);

  const needsAiStatus = effectiveTab === "ai" || effectiveTab === "privacy";
  const lastAiRefreshTickRef = useRef(refreshTick);

  useEffect(() => {
    if (!needsAiStatus) return;
    const isRefresh = lastAiRefreshTickRef.current !== refreshTick;
    lastAiRefreshTickRef.current = refreshTick;
    if (!isRefresh) {
      const freshAi = getFreshCached<AiStatus>(CACHE_KEYS.aiStatus, METADATA_CACHE_TTL_MS);
      if (freshAi && freshAi.decision_profile && freshAi.insights_profile) {
        setAiStatus(freshAi);
        return;
      }
    }
    let cancelled = false;
    (async () => {
      try {
        const ai = await dedupeFetch(CACHE_KEYS.aiStatus, () => api.getAiStatus());
        if (!cancelled) {
          const validAi = ai && ai.decision_profile && ai.insights_profile ? ai : null;
          setAiStatus(validAi);
          if (validAi) {
            setCached(CACHE_KEYS.aiStatus, validAi);
          } else {
            invalidateCache(CACHE_KEYS.aiStatus);
          }
        }
      } catch (err) {
        if (!cancelled) {
          if (
            err instanceof ApiError &&
            (err.code === "vault_not_paired" || err.code === "vault_offline")
          ) {
            invalidateCache(CACHE_KEYS.aiStatus);
            setAiStatus(null);
            return;
          }
          pushToast(err instanceof Error ? err.message : "Failed to load AI status");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [needsAiStatus, refreshTick, pushToast]);

  useEffect(() => {
    if (effectiveTab !== "privacy") return;
    let cancelled = false;
    (async () => {
      try {
        const logs = await api.getNetworkLog(scopeFilter);
        if (!cancelled) {
          setNetworkLog(Array.isArray(logs) ? logs : []);
        }
      } catch (err) {
        if (!cancelled) {
          if (
            err instanceof ApiError &&
            (err.code === "vault_not_paired" || err.code === "vault_offline")
          ) {
            setNetworkLog([]);
            return;
          }
          pushToast(err instanceof Error ? err.message : "Failed to load network log");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [effectiveTab, refreshTick, scopeFilter, pushToast]);

  const handleToggleLocalOnly = async () => {
    if (!aiStatus || localOnlySaving) return;
    const next = !aiStatus.local_only_mode;
    setLocalOnlySaving(true);
    try {
      await withSuppressedSseEcho("privacy_updated", () => api.setLocalOnlyMode(next));
      const updatedStatus = { ...aiStatus, local_only_mode: next };
      setAiStatus(updatedStatus);
      setCached(CACHE_KEYS.aiStatus, updatedStatus);
      pushToast(
        next
          ? "Local-Only Mode enabled — external_host calls are now blocked"
          : "Local-Only Mode disabled — external connectors allowed",
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to update Local-Only Mode");
    } finally {
      setLocalOnlySaving(false);
    }
  };

  const refreshNetworkLogsOnly = useCallback(async () => {
    try {
      const logs = await api.getNetworkLog(scopeFilter);
      setNetworkLog(logs);
    } catch {
      // Non-fatal: avoid overwriting draft form state on log refresh failures.
    }
  }, [scopeFilter]);

  const handleAddMember = async (e: React.FormEvent) => {
    e.preventDefault();
    setMemberError(null);
    const trimmedEmail = memberEmail.trim();

    if (usesGoogleIdentity) {
      if (!trimmedEmail || !trimmedEmail.includes("@")) {
        setMemberError("A valid Google email address is required.");
        return;
      }

      setMemberSaving(true);
      setLastInviteMessage(null);
      try {
        const res = await api.createHouseholdInvite({
          email: trimmedEmail,
          role: memberRole,
        });
        setMemberEmail("");
        setMemberRole("member");
        setLastInviteMessage(res.invite_message);
        setHouseholdRefreshTick((t) => t + 1);
        pushToast(`Invited ${res.invite.email} — they can sign in with Google without a password`);
      } catch (err) {
        setMemberError(err instanceof Error ? err.message : "Failed to invite household member");
      } finally {
        setMemberSaving(false);
      }
      return;
    }

    const trimmedName = memberName.trim();
    if (!trimmedName || !trimmedEmail.includes("@")) {
      setMemberError("Valid display name and email are required.");
      return;
    }
    if (memberPassword.length < 6) {
      setMemberError("Password must be at least 6 characters.");
      return;
    }

    setMemberSaving(true);
    try {
      const created = await api.addHouseholdUser({
        display_name: trimmedName,
        email: trimmedEmail,
        role: memberRole,
        password: memberPassword,
      });
      setMemberName("");
      setMemberEmail("");
      setMemberRole("member");
      setMemberPassword("");
      setHouseholdRefreshTick((t) => t + 1);
      refreshHouseholdMeta();
      pushToast(`Added household member ${created.display_name}`);
    } catch (err) {
      setMemberError(err instanceof Error ? err.message : "Failed to add household member");
    } finally {
      setMemberSaving(false);
    }
  };

  const handleRevokeInvite = async (inviteId: string) => {
    setRevokingInviteId(inviteId);
    try {
      await api.revokeHouseholdInvite(inviteId);
      setConfirmRevokeInviteId(null);
      setHouseholdRefreshTick((t) => t + 1);
      pushToast("Invite revoked");
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to revoke invite");
    } finally {
      setRevokingInviteId(null);
    }
  };

  const handleExportDownload = async (e: React.MouseEvent<HTMLAnchorElement>, kind: "json" | "csv") => {
    e.preventDefault();
    if (exportingKind) return;
    setExportingKind(kind);
    const filename = kind === "json" ? "hearth-export.json" : "hearth-transactions.csv";
    try {
      if (demoMode) {
        const [accounts, transactions, categories, rules] = await Promise.all([
          api.getAccounts(),
          api.getTransactions(),
          api.getCategories(),
          api.getRules(),
        ]);
        if (kind === "json") {
          const payload = JSON.stringify(
            { exported_at: new Date().toISOString(), demo: true, accounts, transactions, categories, rules },
            null,
            2,
          );
          triggerBlobDownload(new Blob([payload], { type: "application/json" }), filename);
        } else {
          const catMap = new Map(categories.map((c) => [c.id, c.name]));
          const acctMap = new Map(accounts.map((a) => [a.id, a.name]));
          const header = ["Date", "Merchant", "Category", "Account", "Amount", "Notes", "Reviewed"];
          const rows = transactions.map((tx) => [
            tx.posted_date,
            tx.merchant_name,
            tx.category_id ? catMap.get(tx.category_id) ?? "" : "",
            acctMap.get(tx.account_id) ?? tx.account_id,
            (tx.amount_cents / 100).toFixed(2),
            tx.notes ?? "",
            tx.is_reviewed ? "true" : "false",
          ]);
          const csv = [header, ...rows].map((row) => row.map(escapeCsvCell).join(",")).join("\n");
          triggerBlobDownload(new Blob([csv], { type: "text/csv;charset=utf-8" }), filename);
        }
        pushToast(`Downloaded ${filename}`);
        return;
      }

      const url = kind === "json" ? api.getExportJsonUrl() : api.getExportCsvUrl();
      const res = await fetch(url, { credentials: "include" });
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
      const blob = await res.blob();
      triggerBlobDownload(blob, filename);
      pushToast(`Downloaded ${filename}`);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : `Failed to export ${kind.toUpperCase()}`);
    } finally {
      setExportingKind(null);
    }
  };

  const handleDeleteHousehold = async (e: React.FormEvent) => {
    e.preventDefault();
    if (deleteConfirmText.trim() !== "DELETE" || deletingHousehold) return;
    setDeletingHousehold(true);
    try {
      await api.deleteHousehold();
      pushToast("Household deleted");
      await logout();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to delete household");
      setDeletingHousehold(false);
    }
  };

  const handleCopyInviteMessage = async () => {
    if (!lastInviteMessage) return;
    try {
      await navigator.clipboard.writeText(lastInviteMessage);
      pushToast("Invite message copied");
    } catch {
      pushToast("Select and copy the invite message manually");
    }
  };

  const localOnlyOn = Boolean(aiStatus?.local_only_mode);

  const settingsTabs: Array<{ id: SettingsTab; label: string; icon: IconName }> = [
    ...(showVaultSection ? [{ id: "vault" as const, label: "Vault", icon: "shield" as IconName }] : []),
    { id: "ai", label: "AI & Automation", icon: "sparkles" },
    { id: "categories", label: "Categories", icon: "tag" },
    { id: "household", label: "Household", icon: "users" },
    { id: "privacy", label: "Privacy & Audit", icon: "lock" },
    { id: "data", label: "Data & Export", icon: "database" },
  ];

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % settingsTabs.length;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + settingsTabs.length) % settingsTabs.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = settingsTabs.length - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    const target = settingsTabs[nextIdx];
    setActiveTab(target.id);
    tabButtonRefs.current[target.id]?.focus();
  };

  return (
    <div className="settings-layout">
      <div className="settings-tabs" role="tablist" aria-label="Settings sections">
        {settingsTabs.map((t, idx) => {
          const selected = effectiveTab === t.id;
          return (
            <button
              key={t.id}
              ref={(el) => {
                tabButtonRefs.current[t.id] = el;
              }}
              id={`settings-tab-${t.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={selected ? `settings-panel-${t.id}` : undefined}
              tabIndex={selected ? 0 : -1}
              className={`settings-tab ${selected ? "active" : ""}`}
              onClick={() => setActiveTab(t.id)}
              onKeyDown={(e) => handleTabKeyDown(e, idx)}
            >
              <Icon name={t.icon} size={14} />
              <span>{t.label}</span>
            </button>
          );
        })}
      </div>

      <div
        id={`settings-panel-${effectiveTab}`}
        role="tabpanel"
        aria-labelledby={`settings-tab-${effectiveTab}`}
        style={{ display: "flex", flexDirection: "column", gap: 16 }}
      >
      {effectiveTab === "vault" && showVaultSection && (
        <VaultPage onOpenAiTab={() => setActiveTab("ai")} />
      )}

      {effectiveTab === "categories" && <CategoriesManagerSection />}

      {/* Local-Only Mode & Privacy Hard Rules (True Pill Switch) */}
      {effectiveTab === "privacy" && (
      <div className="card card-compact">
        <div className="card-header" style={{ marginBottom: 0 }}>
          <div>
            <h2 className="card-title">Local-Only Privacy Guard</h2>
            <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
              Blocks any outbound request targeting an <code>external_host</code> before it leaves your vault.
            </div>
          </div>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
            <span
              className={`badge ${localOnlyOn ? "badge-local" : "chip-shared"}`}
              style={{ fontSize: 11 }}
            >
              <Icon name="lock" size={11} />
              {localOnlyOn ? "Local-Only: ON" : "Local-Only: OFF"}
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={localOnlyOn}
              aria-label="Toggle Local-Only Mode"
              className={`toggle-switch ${localOnlyOn ? "checked" : ""}`}
              onClick={() => void handleToggleLocalOnly()}
              disabled={!isAdmin || !aiStatus || localOnlySaving}
              title={
                !isAdmin
                  ? "Household admin role required"
                  : !aiStatus
                    ? "Connect your Privacy Vault to toggle Local-Only Mode"
                    : "Toggle Local-Only Mode"
              }
            >
              <span className="toggle-switch-thumb" />
            </button>
          </div>
        </div>
      </div>
      )}

      {/* Unified AI Provider Configuration */}
      {effectiveTab === "ai" && (
        <AiInferenceConfigSection
          aiStatus={aiStatus}
          onAiStatusChange={setAiStatus}
          onNetworkLogRefresh={() => void refreshNetworkLogsOnly()}
          variant="settings"
        />
      )}

      {/* Sample / Sandbox Data Management Card (Admin, Non-Demo) */}
      {effectiveTab === "data" && isAdmin && !demoMode && (
        <div className="card" data-testid="sandbox-settings-card">
          <div className="card-header" style={{ marginBottom: 8 }}>
            <div>
              <h2 className="card-title">Sample / Sandbox Dataset</h2>
              <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
                Populate a reversible 12-month household dataset to explore charts, triage AI scores, and Spend Pulse. Clearing removes only sample records and never touches real accounts or sessions.
              </div>
            </div>
            <span className={`badge ${sandboxStatus?.has_sample_data ? "badge-cloud" : "chip-shared"}`}>
              <Icon name="database" size={11} />
              {sandboxStatus?.has_sample_data ? "Sample Data Active" : "Clean Vault"}
            </span>
          </div>

          {sandboxStatus?.has_sample_data && (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
              <span className="badge chip-shared tabular-nums">
                {sandboxStatus.sample_accounts} sample accounts
              </span>
              <span className="badge chip-shared tabular-nums">
                {sandboxStatus.sample_transactions} sample transactions
              </span>
              <span className="badge chip-shared tabular-nums">
                {sandboxStatus.sample_connections} sample connections
              </span>
            </div>
          )}

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void loadSampleData()}
              disabled={sandboxBusy}
            >
              <Icon name="database" size={12} />
              {sandboxBusy ? "Working..." : "Load 12-Month Sample Data"}
            </button>
            {confirmClearSample ? (
              <>
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  onClick={() => {
                    setConfirmClearSample(false);
                    void clearSampleData();
                  }}
                  disabled={sandboxBusy || !sandboxStatus?.has_sample_data}
                >
                  <Icon name="trash" size={12} />
                  Confirm Clear Sample Data
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => setConfirmClearSample(false)}
                  disabled={sandboxBusy}
                >
                  Cancel
                </button>
              </>
            ) : (
              <button
                type="button"
                className="btn btn-sm btn-danger"
                onClick={() => setConfirmClearSample(true)}
                disabled={sandboxBusy || !sandboxStatus?.has_sample_data}
              >
                <Icon name="trash" size={12} />
                Clear Sample Data
              </button>
            )}
          </div>
        </div>
      )}

      {/* Household Members */}
      {effectiveTab === "household" && (() => {
        const pendingInvites = (inviteSummary?.invites ?? []).filter(
          (inv) => inv.status === "pending",
        );
        const seatsUsed = inviteSummary?.seats_used ?? users.length;
        const maxMembers = inviteSummary?.max_members ?? cloudHousehold?.max_members ?? null;
        const seatLimitReached =
          usesGoogleIdentity && maxMembers !== null && seatsUsed >= maxMembers;

        return (
          <div className="card" style={{ padding: 0, overflow: "hidden" }}>
            <div className="card-header" style={{ padding: "14px 16px 8px", marginBottom: 0 }}>
              <h2 className="card-title">Household Members</h2>
              {usesGoogleIdentity && maxMembers !== null ? (
                <span className="badge chip-shared tabular-nums">
                  {seatsUsed} / {maxMembers} seats
                </span>
              ) : (
                <span className="section-label">Shared + Private Account Isolation</span>
              )}
            </div>
            <div style={{ overflowX: "auto" }}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Member</th>
                    <th>Email</th>
                    <th>Role</th>
                    <th>Access Scope</th>
                  </tr>
                </thead>
                <tbody>
                  {users.map((u) => (
                    <tr key={u.id}>
                      <td style={{ fontWeight: 500 }}>{u.display_name}</td>
                      <td className="mono" style={{ fontSize: 12, color: "var(--text-muted)" }}>
                        {u.email}
                      </td>
                      <td>
                        <span className="badge chip-shared" style={{ textTransform: "capitalize" }}>
                          {u.role}
                        </span>
                      </td>
                      <td style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                        Shared household accounts + own private accounts
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {usesGoogleIdentity && pendingInvites.length > 0 && (
              <div style={{ padding: "12px 16px", borderTop: "1px solid var(--border-hairline)" }}>
                <div className="section-label" style={{ marginBottom: 8 }}>
                  Pending Google Invites ({pendingInvites.length})
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {pendingInvites.map((inv) => {
                    const expired = new Date(inv.expires_at).getTime() <= Date.now();
                    return (
                      <div
                        key={inv.id}
                        style={{
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                          gap: 10,
                          flexWrap: "wrap",
                          padding: "8px 10px",
                          borderRadius: 8,
                          background: "var(--surface-2)",
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                          <span className="mono" style={{ fontSize: 12, fontWeight: 500 }}>
                            {inv.email}
                          </span>
                          <span className="badge chip-shared" style={{ textTransform: "capitalize" }}>
                            {inv.role}
                          </span>
                          <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                            {expired
                              ? "Expired"
                              : `Expires ${new Date(inv.expires_at).toLocaleDateString()}`}
                          </span>
                        </div>
                        {isAdmin && (
                          confirmRevokeInviteId === inv.id ? (
                            <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                              <button
                                type="button"
                                className="btn btn-sm btn-danger"
                                disabled={revokingInviteId === inv.id}
                                onClick={() => void handleRevokeInvite(inv.id)}
                              >
                                {revokingInviteId === inv.id ? "Revoking..." : "Confirm Revoke"}
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                disabled={revokingInviteId === inv.id}
                                onClick={() => setConfirmRevokeInviteId(null)}
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={revokingInviteId === inv.id}
                              onClick={() => setConfirmRevokeInviteId(inv.id)}
                            >
                              Revoke
                            </button>
                          )
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {isAdmin && (
              <div style={{ padding: "14px 16px", borderTop: "1px solid var(--border-hairline)" }}>
                <div className="section-label" style={{ marginBottom: usesGoogleIdentity ? 4 : 10 }}>
                  Add Household Member
                </div>
                {usesGoogleIdentity && (
                  <div style={{ fontSize: 12, color: "var(--text-muted)", marginBottom: 10 }}>
                    Invite with their Google / Gmail address — no password required. They&apos;ll join automatically when signing in with Google.
                  </div>
                )}
                {lastInviteMessage && (
                  <div
                    role="status"
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: 12,
                      padding: "10px 12px",
                      marginBottom: 10,
                      borderRadius: 8,
                      border: "1px solid var(--green)",
                      background: "var(--surface-2)",
                    }}
                  >
                    <div>
                      <div className="section-label">Copyable Invite Message</div>
                      <div style={{ fontSize: 12, marginTop: 3 }}>{lastInviteMessage}</div>
                    </div>
                    <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        onClick={() => void handleCopyInviteMessage()}
                      >
                        Copy
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        onClick={() => setLastInviteMessage(null)}
                        aria-label="Dismiss invite message"
                      >
                        <Icon name="x" size={12} />
                      </button>
                    </div>
                  </div>
                )}
                {memberError && (
                  <div className="auth-alert" role="alert" style={{ marginBottom: 10 }}>
                    {memberError}
                  </div>
                )}
                {usesGoogleIdentity ? (
                  <>
                    <form
                      onSubmit={(e) => void handleAddMember(e)}
                      noValidate
                      style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 8, alignItems: "end" }}
                    >
                      <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                        <span className="section-label">Google Email</span>
                        <input
                          type="email"
                          className="input"
                          placeholder="member@gmail.com"
                          value={memberEmail}
                          onChange={(e) => setMemberEmail(e.target.value)}
                          disabled={memberSaving || seatLimitReached || !isWritable}
                          required
                        />
                      </label>

                      <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                        <span className="section-label">Role</span>
                        <select
                          className="select"
                          value={memberRole}
                          onChange={(e) => setMemberRole(e.target.value as UserRole)}
                          disabled={memberSaving || seatLimitReached || !isWritable}
                        >
                          <option value="member">Member</option>
                          <option value="admin">Admin</option>
                        </select>
                      </label>

                      <button
                        type="submit"
                        className="btn btn-primary"
                        disabled={memberSaving || seatLimitReached || !isWritable}
                        title={
                          !isWritable
                            ? "Active subscription or trial required to invite members"
                            : seatLimitReached
                              ? "Household seat limit reached"
                              : undefined
                        }
                      >
                        <Icon name="plus" size={12} />
                        {memberSaving ? "Adding..." : "Add Member"}
                      </button>
                    </form>
                    {seatLimitReached && maxMembers !== null && (
                      <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 8 }}>
                        Household member limit reached ({seatsUsed}/{maxMembers}, including pending invites).
                      </div>
                    )}
                  </>
                ) : (
                  <form
                    onSubmit={(e) => void handleAddMember(e)}
                    noValidate
                    style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 8, alignItems: "end" }}
                  >
                    <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                      <span className="section-label">Display Name</span>
                      <input
                        type="text"
                        className="input"
                        placeholder="Jordan Lee"
                        value={memberName}
                        onChange={(e) => setMemberName(e.target.value)}
                        required
                      />
                    </label>

                    <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                      <span className="section-label">Email</span>
                      <input
                        type="email"
                        className="input"
                        placeholder="member@example.com"
                        value={memberEmail}
                        onChange={(e) => setMemberEmail(e.target.value)}
                        required
                      />
                    </label>

                    <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                      <span className="section-label">Role</span>
                      <select
                        className="select"
                        value={memberRole}
                        onChange={(e) => setMemberRole(e.target.value as UserRole)}
                      >
                        <option value="member">Member</option>
                        <option value="admin">Admin</option>
                      </select>
                    </label>

                    <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                      <span className="section-label">Password</span>
                      <input
                        type="password"
                        className="input"
                        placeholder="Min 6 characters"
                        value={memberPassword}
                        onChange={(e) => setMemberPassword(e.target.value)}
                        autoComplete="new-password"
                        minLength={6}
                        required
                      />
                    </label>

                    <button type="submit" className="btn btn-primary" disabled={memberSaving}>
                      <Icon name="plus" size={12} />
                      {memberSaving ? "Adding..." : "Add Member"}
                    </button>
                  </form>
                )}
              </div>
            )}
          </div>
        );
      })()}

      {/* Data Export */}
      {effectiveTab === "data" && (
      <div className="card">
        <div className="card-header" style={{ marginBottom: 4 }}>
          <div>
            <h2 className="card-title">Data Export &amp; Portability</h2>
            <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
              Export your visible household accounts, transactions, categories, and rules at any time.
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <a
              className="btn btn-sm"
              href={api.getExportJsonUrl()}
              download="hearth-export.json"
              aria-disabled={exportingKind === "json" ? "true" : undefined}
              onClick={(e) => void handleExportDownload(e, "json")}
            >
              <Icon name="import" size={12} />
              {exportingKind === "json" ? "Exporting..." : "Export JSON"}
            </a>
            <a
              className="btn btn-sm"
              href={api.getExportCsvUrl()}
              download="hearth-transactions.csv"
              aria-disabled={exportingKind === "csv" ? "true" : undefined}
              onClick={(e) => void handleExportDownload(e, "csv")}
            >
              <Icon name="import" size={12} />
              {exportingKind === "csv" ? "Exporting..." : "Export CSV"}
            </a>
          </div>
        </div>
      </div>
      )}

      {/* Danger Zone: Reset Vault (Admin only, SaaS Privacy Vault, Cloud Vault & Self-Hosted) */}
      {effectiveTab === "data" && isAdmin && (
        <ResetVaultCard
          disabled={
            edition === "saas" &&
            !demoMode &&
            cloudHousehold?.storage_mode !== "cloud_vault" &&
            !vaultOverview?.connected
          }
          disabledReason="Connect your Privacy Vault before resetting its data."
        />
      )}

      {/* Danger Zone: Delete Cloud Household (SaaS Admin only) */}
      {effectiveTab === "data" && edition === "saas" && isAdmin && !demoMode && (
        <div className="card" style={{ borderColor: "var(--red-soft)" }} data-testid="danger-zone-delete-household">
          <div className="card-header" style={{ marginBottom: 8 }}>
            <div>
              <h2 className="card-title" style={{ color: "var(--red)" }}>Danger Zone — Delete Household</h2>
              <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
                Permanently removes your Hearth Money cloud household, member invites, and vault pairing records. Your local encrypted SQLCipher file on your computer stays untouched.
              </div>
            </div>
          </div>
          <form
            onSubmit={(e) => void handleDeleteHousehold(e)}
            style={{ display: "flex", alignItems: "flex-end", gap: 10, flexWrap: "wrap" }}
          >
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, minWidth: 220 }}>
              <span className="section-label">Type DELETE to confirm</span>
              <input
                type="text"
                className="input mono"
                placeholder="DELETE"
                value={deleteConfirmText}
                onChange={(e) => setDeleteConfirmText(e.target.value)}
                disabled={deletingHousehold}
              />
            </label>
            <button
              type="submit"
              className="btn btn-sm btn-danger"
              disabled={deleteConfirmText.trim() !== "DELETE" || deletingHousehold}
            >
              <Icon name="trash" size={12} />
              {deletingHousehold ? "Deleting Household..." : "Delete Household"}
            </button>
          </form>
        </div>
      )}

      {/* What Left My Server — Network Audit Log */}
      {effectiveTab === "privacy" && (
      <div className="card" style={{ padding: 0, overflow: "hidden" }}>
        <div
          className="card-header"
          style={{ padding: "14px 16px 10px", marginBottom: 0, flexWrap: "wrap" }}
        >
          <div>
            <h2 className="card-title">What Left My Server</h2>
            <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
              Every outbound HTTP request logged with query strings &amp; credentials stripped
            </div>
          </div>

          <div className="segmented" role="group" aria-label="Filter network log by privacy scope">
            {(
              [
                ["all", "All"],
                ["on_this_host", "This Server"],
                ["on_your_network", "Your Network"],
                ["external_host", "External"],
                ["blocked", "Blocked"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={scopeFilter === id}
                className={`segmented-btn ${scopeFilter === id ? "active" : ""}`}
                onClick={() => setScopeFilter(id)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div style={{ overflowX: "auto" }}>
          <table className="data-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Purpose</th>
                <th>Endpoint</th>
                <th>Privacy Scope</th>
                <th className="num">Status</th>
                <th className="num">Bytes (↑/↓)</th>
                <th className="num">Latency</th>
              </tr>
            </thead>
            <tbody>
              {networkLog.map((entry) => (
                <tr key={entry.id}>
                  <td
                    className="mono tabular-nums"
                    style={{ fontSize: 11, color: "var(--text-muted)", whiteSpace: "nowrap" }}
                    title={entry.created_at}
                  >
                    {entry.created_at.slice(0, 19).replace("T", " ")}
                  </td>
                  <td>
                    <span className="badge chip-shared">{["zillow", "vinaudit"].includes(entry.provider_id) ? "Asset estimate" : entry.purpose}</span>
                  </td>
                  <td className="mono" style={{ fontSize: 11 }}>
                    <div>
                      <span style={{ color: "var(--text-muted)" }}>{entry.method}</span> {entry.host}
                      {entry.path}
                    </div>
                    {entry.error && (
                      <div style={{ fontSize: 10.5, color: "var(--red)", marginTop: 2 }}>
                        {entry.error}
                      </div>
                    )}
                  </td>
                  <td>
                    <PrivacyBadge scope={entry.privacy_scope} host={entry.host} />
                  </td>
                  <td className="num mono" style={{ fontSize: 12 }}>
                    {entry.status_code ?? "BLOCKED"}
                  </td>
                  <td className="num mono" style={{ fontSize: 11, color: "var(--text-muted)", whiteSpace: "nowrap" }}>
                    {formatBytes(entry.bytes_sent)} / {formatBytes(entry.bytes_received)}
                  </td>
                  <td className="num mono" style={{ fontSize: 12 }}>
                    {entry.duration_ms}ms
                  </td>
                </tr>
              ))}
              {networkLog.length === 0 && (
                <tr>
                  <td colSpan={7} style={{ color: "var(--text-muted)", fontSize: 12 }}>
                    No outbound network entries match this filter.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
      )}
      </div>
    </div>
  );
};
