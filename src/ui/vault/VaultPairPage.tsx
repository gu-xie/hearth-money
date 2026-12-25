import React, { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "../../contracts/api";
import type { AiStatus, CloudVaultInfo, LatestVaultRelease } from "../../contracts/types";
import { useApp } from "../../state/AppContext";
import {
  CACHE_KEYS,
  clearDataCache,
  dedupeFetch,
  getFreshCached,
  invalidateCache,
  METADATA_CACHE_TTL_MS,
  setCached,
} from "../../state/dataCache";
import {
  canonicalizePairCode,
  clearPendingPairCode,
  clearUrlPairCode,
  isPairCodeManualOnly,
  isValidPairCode,
  markPairCodeManualOnly,
  readPendingPairCode,
  readUrlPairCode,
  savePendingPairCode,
} from "../../utils/pairing";
import { Icon } from "../shared/Icon";
import { ReleaseNotesMarkdown } from "../shared/ReleaseNotesMarkdown";
import { ResetVaultCard } from "../settings/ResetVaultCard";
import { hasValidAiStatus, isAiInferenceConfigured } from "../settings/AiInferenceConfigSection";

const RELEASES_URL = "https://github.com/gu-xie/hearth-money/releases/latest";

type VaultPlatform = "macos" | "windows";

function detectPlatform(): VaultPlatform {
  if (typeof navigator === "undefined") return "macos";
  return /windows|win32|win64/i.test(navigator.userAgent) ? "windows" : "macos";
}

function formatPairCode(raw: string): string {
  const cleaned = raw.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
  if (cleaned.length > 4) {
    return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
  }
  return cleaned;
}

export interface VaultPageProps {
  onOpenAiTab?: () => void;
}

export const VaultPage: React.FC<VaultPageProps> = ({ onOpenAiTab }) => {
  const {
    currentUser,
    cloudHousehold,
    pushToast,
    setRoute,
    triggerRefresh,
    vaultConnectionPhase,
    connectingVaultName,
    beginVaultConnectionWatch,
    stopVaultConnectionWatch,
    vaultOverview,
    refreshVaultOverview,
    vaultUpdateProgress,
    triggerVaultUpdate,
    dismissVaultUpdateProgress,
  } = useApp();
  const isAdmin = currentUser?.role === "admin";

  const [incomingCode, setIncomingCode] = useState<string>(() => readPendingPairCode());
  const autoPairedCodeRef = useRef<string | null>(null);
  // H106: Any pairing code observed while a primary vault is already paired requires explicit
  // confirmation and must NEVER auto-pair even if that primary is subsequently revoked.
  const manualConfirmOnlyCodesRef = useRef<Set<string>>(new Set());
  const [platform, setPlatform] = useState<VaultPlatform>(() => detectPlatform());
  const [code, setCode] = useState(() => incomingCode);
  const [deviceName, setDeviceName] = useState("");
  const [pairing, setPairing] = useState(false);
  const [autoPairing, setAutoPairing] = useState(false);
  const [pairError, setPairError] = useState<string | null>(null);
  const [vaults, setVaults] = useState<CloudVaultInfo[]>(() => vaultOverview?.vaults ?? []);
  const [connected, setConnected] = useState<boolean>(() => vaultOverview?.connected ?? false);
  const [latestRelease, setLatestRelease] = useState<LatestVaultRelease | null>(
    () => vaultOverview?.latest_release ?? null,
  );
  const [loading, setLoading] = useState(!vaultOverview);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [hasAuthoritativeLoad, setHasAuthoritativeLoad] = useState<boolean>(() =>
    Boolean(vaultOverview),
  );
  const [checking, setChecking] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokingVaultId, setRevokingVaultId] = useState<string | null>(null);
  const [aiStatus, setAiStatus] = useState<AiStatus | null>(null);
  const hadInitialOverviewRef = useRef(Boolean(vaultOverview));
  const hadActivePrimaryRef = useRef(
    Boolean(vaultOverview?.vaults.some((v) => v.is_primary && !v.revoked_at)),
  );
  const confirmedPrimaryRef = useRef<{ vault: CloudVaultInfo; confirmedAt: number } | null>(null);
  const optimisticTimerRef = useRef<number | null>(null);
  const lastAuthoritativeRef = useRef<{ vaults: CloudVaultInfo[]; connected: boolean }>({
    vaults: vaultOverview?.vaults ?? [],
    connected: vaultOverview?.connected ?? false,
  });
  const [hasPendingOptimisticPrimary, setHasPendingOptimisticPrimary] = useState(false);

  const OPTIMISTIC_PRIMARY_TTL_MS = 15_000;

  const clearOptimisticPrimary = useCallback(() => {
    if (optimisticTimerRef.current !== null) {
      window.clearTimeout(optimisticTimerRef.current);
      optimisticTimerRef.current = null;
    }
    confirmedPrimaryRef.current = null;
    setHasPendingOptimisticPrimary(false);
  }, []);

  const applyVaultList = useCallback(
    (nextVaults: CloudVaultInfo[], nextConnected: boolean) => {
      lastAuthoritativeRef.current = { vaults: nextVaults, connected: nextConnected };
      const hasPrimary = nextVaults.some((v) => v.is_primary && !v.revoked_at);
      const pending = confirmedPrimaryRef.current;
      if (hasPrimary) {
        clearOptimisticPrimary();
        setVaults(nextVaults);
      } else if (pending) {
        // M28: Honor authoritative revocation immediately if the server explicitly returns the
        // confirmed vault as revoked or non-primary, and bound optimistic retention so stale
        // client state can never mask a deleted/revoked device indefinitely.
        const authoritativeRow = nextVaults.find((v) => v.id === pending.vault.id);
        const explicitlyRevoked = Boolean(
          authoritativeRow && (authoritativeRow.revoked_at || !authoritativeRow.is_primary),
        );
        const expired = Date.now() - pending.confirmedAt >= OPTIMISTIC_PRIMARY_TTL_MS;
        if (explicitlyRevoked || expired) {
          clearOptimisticPrimary();
          setVaults(nextVaults);
        } else {
          // Preserve the just-confirmed primary vault briefly if an edge read temporarily returns empty.
          setVaults([
            { ...pending.vault, connected: nextConnected },
            ...nextVaults.filter((v) => v.id !== pending.vault.id),
          ]);
        }
      } else {
        setVaults(nextVaults);
      }
      setConnected(nextConnected);
    },
    [clearOptimisticPrimary],
  );

  // Clean up any pending optimistic expiration timer on unmount (M33).
  useEffect(() => {
    return () => {
      if (optimisticTimerRef.current !== null) {
        window.clearTimeout(optimisticTimerRef.current);
        optimisticTimerRef.current = null;
      }
    };
  }, []);

  // M34: Route all vault list fetches through the shared serialized `refreshVaultOverview`
  // sequence so local polling, focus refresh, and global overview updates can never race
  // or overwrite newer state with stale out-of-order responses.
  const loadVaults = useCallback(
    async (silent = false, forceRefresh = false, forceNew = false) => {
      if (!silent) {
        setLoading(true);
        setLoadError(null);
      }
      try {
        const res = await refreshVaultOverview({
          refresh: forceRefresh,
          force: forceNew || forceRefresh,
          throwOnError: !silent,
        });
        if (!res) return;
        setLoadError(null);
        setHasAuthoritativeLoad(true);
        const list = Array.isArray(res.vaults) ? res.vaults : [];
        const foundPrimary = list.find((v) => v.is_primary && !v.revoked_at);
        const nextConnected = Boolean(res.connected);
        applyVaultList(list, nextConnected);
        setLatestRelease(res.latest_release ?? null);
        // M27: If another tab confirmed pairing before the tunnel came online, start the
        // connection watcher on this tab too so it transitions online immediately.
        if (foundPrimary && !hadActivePrimaryRef.current && !nextConnected) {
          beginVaultConnectionWatch(foundPrimary.device_name);
        }
        if (foundPrimary) {
          hadActivePrimaryRef.current = true;
        } else if (!confirmedPrimaryRef.current) {
          hadActivePrimaryRef.current = false;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Failed to load Privacy Vault status.";
        if (!silent) {
          setLoadError(msg);
          pushToast(msg);
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [applyVaultList, beginVaultConnectionWatch, pushToast, refreshVaultOverview],
  );

  // Keep local state in sync when background monitoring or remote update polling refreshes vaultOverview.
  useEffect(() => {
    if (!vaultOverview) return;
    const overviewPrimary = vaultOverview.vaults.find((v) => v.is_primary && !v.revoked_at);
    setLoadError(null);
    setHasAuthoritativeLoad(true);
    applyVaultList(vaultOverview.vaults, vaultOverview.connected);
    setLatestRelease(vaultOverview.latest_release ?? null);
    setLoading(false);
    if (overviewPrimary && !hadActivePrimaryRef.current && !vaultOverview.connected) {
      beginVaultConnectionWatch(overviewPrimary.device_name);
    }
    if (overviewPrimary) {
      hadActivePrimaryRef.current = true;
    } else if (!confirmedPrimaryRef.current) {
      hadActivePrimaryRef.current = false;
    }
  }, [vaultOverview, applyVaultList, beginVaultConnectionWatch]);

  useEffect(() => {
    void loadVaults(hadInitialOverviewRef.current);
  }, [loadVaults]);

  useEffect(() => {
    if (!connected || !isAdmin) {
      setAiStatus(null);
      return;
    }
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
  }, [connected, isAdmin]);

  // Refresh local vault card whenever the global AppContext poller reports online/offline.
  useEffect(() => {
    if (vaultConnectionPhase === "online" || vaultConnectionPhase === "offline") {
      void loadVaults(true);
    }
  }, [vaultConnectionPhase, loadVaults]);

  const activePrimary = vaults.find((v) => v.is_primary && !v.revoked_at);
  const isManagedCloudVault = cloudHousehold?.storage_mode === "cloud_vault";

  // Auto-refresh while unpaired (Privacy Vault mode only, M52), while relay reports online
  // before vault metadata catches up, or while an optimistic confirmation is still awaiting
  // authoritative metadata (M28/M29/M34). Uses serialized post-completion scheduling and cached
  // release metadata (no `refresh=1`).
  useEffect(() => {
    const needsPoll = !isManagedCloudVault && (!activePrimary || hasPendingOptimisticPrimary);
    if (!needsPoll || loading || pairing) return;
    let cancelled = false;
    let timer: number | null = null;
    const pollMs = connected || hasPendingOptimisticPrimary ? 1500 : 3000;

    const scheduleNext = () => {
      if (cancelled) return;
      timer = window.setTimeout(() => {
        void runPoll();
      }, pollMs);
    };

    const runPoll = async () => {
      if (cancelled) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        scheduleNext();
        return;
      }
      await loadVaults(true, false);
      scheduleNext();
    };

    scheduleNext();

    const onFocusOrVisible = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void loadVaults(true, false, true);
    };
    window.addEventListener("focus", onFocusOrVisible);
    document.addEventListener("visibilitychange", onFocusOrVisible);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      window.removeEventListener("focus", onFocusOrVisible);
      document.removeEventListener("visibilitychange", onFocusOrVisible);
    };
  }, [
    isManagedCloudVault,
    activePrimary,
    hasPendingOptimisticPrimary,
    connected,
    loading,
    pairing,
    loadVaults,
  ]);
  const isConnecting = vaultConnectionPhase === "connecting" && !connected;
  const isUpdatingVault =
    vaultUpdateProgress.phase === "requesting" || vaultUpdateProgress.phase === "updating";
  const isOutdated = Boolean(activePrimary?.is_outdated);
  const isUpToDate = activePrimary?.update_status === "up_to_date";

  const handleCheckConnection = async () => {
    setChecking(true);
    try {
      await loadVaults(true, true);
      if (activePrimary && !connected) {
        beginVaultConnectionWatch(activePrimary.device_name);
      }
    } finally {
      setChecking(false);
    }
  };

  const handleCopy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedCmd(id);
      window.setTimeout(() => setCopiedCmd((curr) => (curr === id ? null : curr)), 2000);
    } catch {
      pushToast("Could not copy to clipboard");
    }
  };

  const confirmPairCode = useCallback(
    async (
      rawCode: string,
      optionalDeviceName?: string,
      isAuto = false,
      replacePrimary = false,
      expectedPrimaryVaultId?: string,
    ) => {
      const trimmedCode = rawCode.trim();
      setPairError(null);
      if (!trimmedCode) {
        setPairError("Enter the XXXX-XXXX pairing code displayed by hearth-vault.");
        return;
      }
      setPairing(true);
      if (isAuto) setAutoPairing(true);
      try {
        const res = await api.confirmVaultPair({
          code: trimmedCode,
          device_name: optionalDeviceName?.trim() || undefined,
          replace_primary: isAuto ? false : replacePrimary,
          expected_primary_vault_id:
            !isAuto && replacePrimary && expectedPrimaryVaultId
              ? expectedPrimaryVaultId
              : undefined,
        });
        clearPendingPairCode();
        setIncomingCode("");
        clearUrlPairCode();
        setCode("");
        setDeviceName("");
        // Immediately reflect the newly paired primary vault in UI state so the manual
        // pairing wizard disappears right away without waiting on a follow-up GET.
        if (res?.vault) {
          clearOptimisticPrimary();
          confirmedPrimaryRef.current = { vault: res.vault, confirmedAt: Date.now() };
          hadActivePrimaryRef.current = true;
          setHasPendingOptimisticPrimary(true);
          // M33: Schedule independent expiration so optimistic pairing cannot outlive its
          // 15-second budget even if all follow-up /vaults requests fail.
          optimisticTimerRef.current = window.setTimeout(() => {
            optimisticTimerRef.current = null;
            if (!confirmedPrimaryRef.current) return;
            confirmedPrimaryRef.current = null;
            setHasPendingOptimisticPrimary(false);
            const auth = lastAuthoritativeRef.current;
            setVaults(auth.vaults);
            setConnected(auth.connected);
            hadActivePrimaryRef.current = auth.vaults.some((v) => v.is_primary && !v.revoked_at);
          }, OPTIMISTIC_PRIMARY_TTL_MS);
          setVaults((prev) => [
            res.vault,
            ...prev
              .filter((v) => v.id !== res.vault.id)
              .map((v) => (v.is_primary ? { ...v, is_primary: false } : v)),
          ]);
          setLoadError(null);
          setHasAuthoritativeLoad(true);
          setLoading(false);
        }
        await refreshVaultOverview({ refresh: false, force: true });
        // Hand off to AppContext's global background poller so connecting finishes
        // even if the user clicks out to Dashboard or another view.
        beginVaultConnectionWatch(res.vault.device_name);
      } catch (err) {
        setPairError(err instanceof ApiError ? err.message : "Could not confirm pairing code.");
      } finally {
        setPairing(false);
        if (isAuto) setAutoPairing(false);
      }
    },
    [beginVaultConnectionWatch, clearOptimisticPrimary, refreshVaultOverview],
  );

  // H59/H93: Pick up pairing codes delivered via same-tab navigation (e.g. `#/vault` ->
  // `#/vault/pair?code=XXXX-YYYY`) in Privacy Vault mode without requiring a page reload,
  // while ignoring pairing URLs in Managed Cloud Vault mode.
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (isManagedCloudVault) {
      clearPendingPairCode();
      setIncomingCode("");
      return;
    }
    const syncUrlPairCode = () => {
      const nextCode = readUrlPairCode();
      if (!nextCode) return;
      savePendingPairCode(nextCode);
      setIncomingCode((prev) => (prev === nextCode ? prev : nextCode));
      setCode((prev) => (prev === nextCode ? prev : nextCode));
    };
    window.addEventListener("hashchange", syncUrlPairCode);
    window.addEventListener("popstate", syncUrlPairCode);
    return () => {
      window.removeEventListener("hashchange", syncUrlPairCode);
      window.removeEventListener("popstate", syncUrlPairCode);
    };
  }, [isManagedCloudVault]);

  // H106/H113/H135: Once a valid incoming pairing code is observed while an active primary
  // exists, persist its expiry-aware manual-confirm-only status across tabs and reloads so
  // revoking the primary never auto-pairs it (while ignoring malformed URL values).
  useEffect(() => {
    if (incomingCode && activePrimary) {
      const canonical = canonicalizePairCode(incomingCode);
      if (isValidPairCode(canonical)) {
        manualConfirmOnlyCodesRef.current.add(canonical);
        markPairCodeManualOnly(canonical);
      }
    }
  }, [incomingCode, activePrimary]);

  // H93/H106/H113/H120/H135: Streamlined one-click automatic pairing ONLY for unpaired
  // Privacy Vault households with a structurally valid pairing code after authoritative
  // vault status has loaded. Replacing an existing primary vault (or any Managed Cloud Vault
  // household, or a code previously seen alongside an active primary under any equivalent
  // formatting) must never auto-confirm without explicit admin approval.
  useEffect(() => {
    const canonical = canonicalizePairCode(incomingCode);
    if (
      !isAdmin ||
      !isValidPairCode(canonical) ||
      isManagedCloudVault ||
      !hasAuthoritativeLoad ||
      loading ||
      Boolean(activePrimary) ||
      manualConfirmOnlyCodesRef.current.has(canonical) ||
      isPairCodeManualOnly(canonical) ||
      autoPairedCodeRef.current === canonical
    ) {
      return;
    }
    autoPairedCodeRef.current = canonical;
    void confirmPairCode(canonical, undefined, true, false);
  }, [
    isAdmin,
    incomingCode,
    isManagedCloudVault,
    hasAuthoritativeLoad,
    loading,
    activePrimary,
    confirmPairCode,
  ]);

  const handleDismissIncomingCode = () => {
    clearPendingPairCode();
    setIncomingCode("");
    setPairError(null);
    clearUrlPairCode();
  };

  const handleConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    await confirmPairCode(code, deviceName, false, Boolean(activePrimary), activePrimary?.id);
  };

  const handleRevoke = async (vaultId: string) => {
    setRevokingVaultId(vaultId);
    try {
      await api.revokeVault(vaultId);
      // H106/H113: Revoking the current primary must NEVER authorize a pending replacement code;
      // persist its manual-only guard, clear storage, and scrub both `?code=` and hash `code=`.
      if (incomingCode) {
        const canonical = canonicalizePairCode(incomingCode);
        if (canonical) {
          manualConfirmOnlyCodesRef.current.add(canonical);
          markPairCodeManualOnly(canonical);
        }
      }
      clearPendingPairCode();
      setIncomingCode("");
      setCode("");
      setPairError(null);
      clearUrlPairCode();
      // M38: Immediately stop any active watchers, clear local active primary, and force a
      // fresh overview fetch (never reusing a stale pre-revocation in-flight request).
      stopVaultConnectionWatch();
      clearOptimisticPrimary();
      hadActivePrimaryRef.current = false;
      setVaults((prev) =>
        prev.map((v) =>
          v.id === vaultId ? { ...v, is_primary: false, revoked_at: new Date().toISOString() } : v,
        ),
      );
      setConnected(false);
      setConfirmRevokeId(null);
      clearDataCache();
      pushToast("Vault revoked and disconnected");
      await loadVaults(false, false, true);
      triggerRefresh();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to revoke vault");
    } finally {
      setRevokingVaultId(null);
    }
  };

  const serverOrigin =
    typeof window !== "undefined" && window.location.origin.startsWith("http")
      ? window.location.origin
      : "https://hearthmoney.app";
  const pairCommand = `hearth-vault pair --server ${serverOrigin}`;
  const runCommand = "hearth-vault run --auto-update";

  const hasIncomingCode = Boolean(incomingCode);

  const pairForm = (
    <>
      {pairError && (
        <div className="auth-alert" role="alert" style={{ marginBottom: 12 }}>
          {pairError}
        </div>
      )}
      <form
        onSubmit={(e) => void handleConfirm(e)}
        noValidate
        style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "flex-end" }}
      >
        <label style={{ display: "flex", flexDirection: "column", gap: 4, width: 180 }}>
          <span className="section-label">Pairing Code</span>
          <input
            type="text"
            className="input mono"
            placeholder="ABCD-2345"
            value={code}
            onChange={(e) => {
              setCode(formatPairCode(e.target.value));
              if (pairError) setPairError(null);
            }}
            required
          />
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, flex: "1 1 220px" }}>
          <span className="section-label">Device Name (optional)</span>
          <input
            type="text"
            className="input"
            placeholder="Home Mac Mini"
            value={deviceName}
            onChange={(e) => setDeviceName(e.target.value)}
          />
        </label>
        <button type="submit" className="btn btn-primary" disabled={pairing}>
          {pairing
            ? "Confirming..."
            : activePrimary
              ? "Confirm & Replace Vault"
              : "Confirm & Pair Vault"}
        </button>
      </form>
    </>
  );

  const provisioningWizard = (
    <div className="vault-wizard">
      <div className="vault-wizard-header">
        <div>
          <h2 className="card-title">Link Your Computer</h2>
          <p className="vault-wizard-subtitle">
            Hearth Vault runs quietly on your Mac or Windows computer so your financial history stays
            encrypted on your own device — never in our cloud. Open it once and click{" "}
            <strong>Connect in Browser</strong> to pair automatically.
          </p>
        </div>
        <div className="segmented" role="group" aria-label="Vault computer platform">
          <button
            type="button"
            className={`segmented-btn ${platform === "macos" ? "active" : ""}`}
            aria-pressed={platform === "macos"}
            onClick={() => setPlatform("macos")}
          >
            macOS (Apple Silicon)
          </button>
          <button
            type="button"
            className={`segmented-btn ${platform === "windows" ? "active" : ""}`}
            aria-pressed={platform === "windows"}
            onClick={() => setPlatform("windows")}
          >
            Windows (x64)
          </button>
        </div>
      </div>

      <ol className="vault-steps">
        <li className="vault-step active">
          <div className="vault-step-badge">1</div>
          <div className="vault-step-body">
            <h3>Download &amp; open Hearth Vault</h3>
            {platform === "macos" ? (
              <p>
                Download <code>Hearth-Vault-*-aarch64.dmg</code>, drag{" "}
                <strong>Hearth Vault.app</strong> to <strong>Applications</strong>, and open it.
              </p>
            ) : (
              <p>
                Download and run <code>Hearth-Vault-*-x64-setup.exe</code>, then launch{" "}
                <strong>Hearth Vault</strong>.
              </p>
            )}
            <div className="vault-step-actions">
              <a
                className="btn btn-sm btn-primary"
                href={RELEASES_URL}
                target="_blank"
                rel="noreferrer"
              >
                Download Latest Release
                <Icon name="arrow-up-right" size={12} />
              </a>
            </div>
          </div>
        </li>

        <li className="vault-step">
          <div className="vault-step-badge">2</div>
          <div className="vault-step-body">
            <h3>Click Connect in Browser</h3>
            {platform === "macos" ? (
              <p>
                Hearth Vault generates a one-time pairing code right away. Click{" "}
                <strong>Connect in Browser</strong> and this page links automatically.
              </p>
            ) : (
              <>
                <p>
                  Hearth Vault generates a one-time pairing code right away. Click{" "}
                  <strong>Connect in Browser</strong> and this page links automatically.
                </p>
                <div className="vault-cmd" style={{ marginTop: 8 }}>
                  <code>{pairCommand}</code>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void handleCopy("pair", pairCommand)}
                  >
                    {copiedCmd === "pair" ? "Copied" : "Copy"}
                  </button>
                </div>
                <div className="vault-cmd" style={{ marginTop: 6 }}>
                  <code>{runCommand}</code>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void handleCopy("run-cli", runCommand)}
                  >
                    {copiedCmd === "run-cli" ? "Copied" : "Copy"}
                  </button>
                </div>
              </>
            )}
          </div>
        </li>

        <li className="vault-step">
          <div className="vault-step-badge">3</div>
          <div className="vault-step-body">
            <h3>Or enter your 8-character code manually</h3>
            <p>
              Already see a code in Hearth Vault? Enter it below to link this computer to your household.
            </p>
            {pairForm}
          </div>
        </li>
      </ol>
    </div>
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {/* Instant Pairing Card when launched directly from Hearth Vault (Privacy Vault mode only) */}
      {isAdmin && hasIncomingCode && !isManagedCloudVault && (
        <div className="card onboarding-hero" data-testid="instant-pair-card">
          {autoPairing ? (
            <>
              <span className="badge badge-local" style={{ marginBottom: 8 }}>
                <Icon name="shield" size={11} /> Pairing automatically
              </span>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                  marginTop: 4,
                  marginBottom: 6,
                }}
              >
                <span className="vault-pulse-dot" aria-hidden="true" />
                <h2 className="card-title" style={{ fontSize: 18, margin: 0 }}>
                  Linking your Privacy Vault…
                </h2>
              </div>
              <p
                style={{
                  margin: 0,
                  fontSize: 13,
                  color: "var(--text-secondary)",
                  lineHeight: 1.55,
                }}
              >
                Confirming pairing code <span className="mono">{code}</span> and establishing your
                encrypted tunnel automatically.
              </p>
            </>
          ) : activePrimary ? (
            <>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginBottom: 8 }}>
                <span className="badge" style={{ borderColor: "var(--amber)", color: "var(--amber)" }}>
                  <Icon name="alert" size={11} /> Replace primary vault?
                </span>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={handleDismissIncomingCode}
                >
                  Cancel
                </button>
              </div>
              <h2 className="card-title" style={{ fontSize: 18, marginTop: 4, marginBottom: 6 }}>
                Replace {activePrimary.device_name} with a new Privacy Vault?
              </h2>
              <p
                style={{
                  margin: "0 0 14px",
                  fontSize: 13,
                  color: "var(--text-secondary)",
                  lineHeight: 1.55,
                }}
              >
                A primary Privacy Vault (<strong>{activePrimary.device_name}</strong>) is already
                paired. Confirming code <span className="mono">{code}</span> will revoke and
                disconnect the existing vault. Review the code and confirm explicitly below.
              </p>
              {pairForm}
            </>
          ) : (
            <>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginBottom: 8 }}>
                <span className="badge badge-local">
                  <Icon name="shield" size={11} /> Pairing code detected
                </span>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={handleDismissIncomingCode}
                >
                  Use setup guide instead
                </button>
              </div>
              <h2 className="card-title" style={{ fontSize: 18, marginTop: 4, marginBottom: 6 }}>
                Confirm pairing for your computer
              </h2>
              <p
                style={{
                  margin: "0 0 14px",
                  fontSize: 13,
                  color: "var(--text-secondary)",
                  lineHeight: 1.55,
                }}
              >
                Automatic pairing could not complete — retry below or enter a fresh code from Hearth
                Vault.
              </p>
              {pairForm}
            </>
          )}
        </div>
      )}

      <div className="card" style={{ padding: 20 }}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 10,
            marginBottom: 10,
          }}
        >
          <h2 className="card-title">
            {isManagedCloudVault ? "Managed Cloud Vault" : "Primary Privacy Vault"}
          </h2>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span className={`badge ${connected || isManagedCloudVault ? "badge-local" : ""}`}>
              <Icon name="shield" size={11} />
              {connected
                ? "Online"
                : isConnecting
                  ? "Connecting…"
                  : activePrimary
                    ? "Offline"
                    : isManagedCloudVault
                      ? "Managed Cloud"
                      : !hasAuthoritativeLoad
                        ? loading
                          ? "Checking…"
                          : "Status Unavailable"
                        : "Not Paired"}
            </span>
            {activePrimary && !isConnecting && (
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => void handleCheckConnection()}
                disabled={checking}
              >
                <Icon name="refresh" size={12} />
                {checking ? "Checking..." : "Refresh"}
              </button>
            )}
          </div>
        </div>

        {loading ? (
          <div style={{ fontSize: 13, color: "var(--text-muted)" }}>Checking vault status...</div>
        ) : activePrimary ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                flexWrap: "wrap",
                gap: 12,
              }}
            >
              <div>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <span style={{ fontWeight: 600, fontSize: 15 }}>{activePrimary.device_name}</span>
                  {isOutdated && latestRelease && (
                    <span
                      className="badge"
                      data-testid="vault-outdated-badge"
                      style={{
                        borderColor: "var(--amber)",
                        color: "var(--amber)",
                        background: "color-mix(in srgb, var(--amber) 12%, transparent)",
                      }}
                    >
                      <Icon name="alert" size={11} />
                      Update available · v{latestRelease.version}
                    </span>
                  )}
                  {isUpToDate && (
                    <span className="badge badge-local" data-testid="vault-uptodate-badge">
                      Up to date
                    </span>
                  )}
                </div>
                <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
                  OS: {activePrimary.os}
                  {activePrimary.app_version ? ` · v${activePrimary.app_version}` : ""}
                  {latestRelease && !isOutdated && !isUpToDate
                    ? ` · Latest v${latestRelease.version}`
                    : ""}
                  {activePrimary.last_seen_at
                    ? ` · Last seen ${new Date(activePrimary.last_seen_at).toLocaleString()}`
                    : ""}
                </div>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                {isAdmin && connected && activePrimary.supports_remote_update && !isOutdated && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    data-testid="remote-check-update-btn"
                    disabled={isUpdatingVault}
                    onClick={() => void triggerVaultUpdate(activePrimary.id)}
                  >
                    <Icon name="refresh" size={12} />
                    {isUpdatingVault ? "Updating…" : "Check & Update Vault"}
                  </button>
                )}
                {connected && isAdmin && aiStatus && !isAiInferenceConfigured(aiStatus) && (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    data-testid="vault-next-ai-btn"
                    onClick={() => (onOpenAiTab ? onOpenAiTab() : setRoute("settings"))}
                  >
                    <Icon name="sparkles" size={12} />
                    Next: Set up AI Inference →
                  </button>
                )}
                {connected && (
                  <button
                    type="button"
                    className={`btn btn-sm ${isAdmin && aiStatus && !isAiInferenceConfigured(aiStatus) ? "" : "btn-primary"}`}
                    onClick={() => setRoute("dashboard")}
                  >
                    Continue to Dashboard →
                  </button>
                )}
                {isAdmin && (
                  confirmRevokeId === activePrimary.id ? (
                    <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        disabled={revokingVaultId === activePrimary.id}
                        onClick={() => void handleRevoke(activePrimary.id)}
                      >
                        {revokingVaultId === activePrimary.id ? "Revoking..." : "Confirm Revoke"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        disabled={revokingVaultId === activePrimary.id}
                        onClick={() => setConfirmRevokeId(null)}
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      disabled={revokingVaultId !== null}
                      onClick={() => setConfirmRevokeId(activePrimary.id)}
                    >
                      Revoke Vault
                    </button>
                  )
                )}
              </div>
            </div>

            {(isOutdated || isUpdatingVault || vaultUpdateProgress.phase === "error") && (
              <div
                className="vault-connecting-box"
                role="status"
                data-testid="vault-update-box"
                style={{
                  borderColor:
                    vaultUpdateProgress.phase === "error"
                      ? "var(--red, #e5484d)"
                      : "var(--amber)",
                }}
              >
                {isUpdatingVault ? (
                  <>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 10,
                        fontWeight: 600,
                        fontSize: 13,
                      }}
                    >
                      <span className="vault-pulse-dot" aria-hidden="true" />
                      <span>
                        Updating {activePrimary.device_name}
                        {vaultUpdateProgress.targetVersion
                          ? ` to v${vaultUpdateProgress.targetVersion}`
                          : ""}
                        …
                      </span>
                    </div>
                    <p
                      style={{
                        margin: "6px 0 0",
                        fontSize: 12.5,
                        color: "var(--text-secondary)",
                        lineHeight: 1.55,
                      }}
                    >
                      {vaultUpdateProgress.message ||
                        "Downloading signed release, verifying signature, and restarting Hearth Vault. It will reconnect automatically."}
                    </p>
                  </>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "flex-start",
                        flexWrap: "wrap",
                        gap: 10,
                      }}
                    >
                      <div>
                        <div style={{ fontWeight: 600, fontSize: 13 }}>
                          {!isOutdated && vaultUpdateProgress.phase === "error"
                            ? "Vault update check failed"
                            : latestRelease
                              ? `Hearth Vault v${latestRelease.version} is available`
                              : "A newer Hearth Vault version is available"}
                        </div>
                        <p
                          style={{
                            margin: "4px 0 0",
                            fontSize: 12.5,
                            color: "var(--text-secondary)",
                            lineHeight: 1.5,
                          }}
                        >
                          {!isOutdated && vaultUpdateProgress.phase === "error" ? (
                            <>
                              Your vault is running{" "}
                              <strong>
                                {activePrimary.app_version
                                  ? `v${activePrimary.app_version}`
                                  : "the current build"}
                              </strong>
                              . You can retry the check or download the latest release directly.
                            </>
                          ) : (
                            <>
                              Currently running{" "}
                              <strong>
                                {activePrimary.app_version
                                  ? `v${activePrimary.app_version}`
                                  : "an older version"}
                              </strong>
                              .
                              {!connected
                                ? " Bring your vault online to update it remotely, or download the latest release."
                                : !activePrimary.supports_remote_update
                                  ? " This vault version doesn't support remote updates yet — update once from the Hearth Vault menu bar or download the latest release."
                                  : !isAdmin
                                    ? " Ask your household admin to trigger a remote update."
                                    : " Trigger a signed, verified update remotely — your vault will restart and reconnect automatically."}
                            </>
                          )}
                        </p>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        {isAdmin && connected && activePrimary.supports_remote_update && (
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            data-testid="remote-update-vault-btn"
                            onClick={() => void triggerVaultUpdate(activePrimary.id)}
                          >
                            <Icon name="refresh" size={12} />
                            {!isOutdated && vaultUpdateProgress.phase === "error"
                              ? "Retry Check"
                              : "Update Vault Now"}
                          </button>
                        )}
                        <a
                          className="btn btn-sm"
                          href={latestRelease?.url || RELEASES_URL}
                          target="_blank"
                          rel="noreferrer"
                        >
                          {latestRelease ? `Download v${latestRelease.version}` : "Download Latest"}
                          <Icon name="arrow-up-right" size={12} />
                        </a>
                        {vaultUpdateProgress.phase === "error" && (
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            onClick={dismissVaultUpdateProgress}
                          >
                            Dismiss
                          </button>
                        )}
                      </div>
                    </div>

                    {vaultUpdateProgress.phase === "error" && vaultUpdateProgress.error && (
                      <div className="auth-alert" role="alert" style={{ margin: 0 }}>
                        {vaultUpdateProgress.error}
                      </div>
                    )}

                    {latestRelease?.notes && (
                      <details style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                        <summary style={{ cursor: "pointer", fontWeight: 500 }}>
                          Release notes for {latestRelease.tag}
                        </summary>
                        <ReleaseNotesMarkdown notes={latestRelease.notes} />
                      </details>
                    )}
                  </div>
                )}
              </div>
            )}

            {isConnecting ? (
              <div className="vault-connecting-box" role="status" data-testid="vault-connecting-box">
                <div style={{ display: "flex", alignItems: "center", gap: 10, fontWeight: 600, fontSize: 13 }}>
                  <span className="vault-pulse-dot" aria-hidden="true" />
                  <span>
                    Establishing secure tunnel with {connectingVaultName ?? activePrimary.device_name}…
                  </span>
                </div>
                <p style={{ margin: "6px 0 0", fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.55 }}>
                  Pairing code confirmed. Hearth Vault is connecting automatically (usually 1–3
                  seconds). You can stay here or navigate anywhere — we’ll finish connecting in the
                  background.
                </p>
              </div>
            ) : !connected ? (
              <div className="vault-offline-box" role="status">
                <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 4 }}>
                  {activePrimary.device_name} is offline
                </div>
                <p style={{ margin: "0 0 10px", fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.55 }}>
                  Make sure Hearth Vault is running on your computer. On macOS, open the menu-bar
                  icon and click <strong>Start Vault</strong>. On Windows, run:
                </p>
                <div className="vault-cmd">
                  <code>{runCommand}</code>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void handleCopy("run", runCommand)}
                  >
                    {copiedCmd === "run" ? "Copied" : "Copy"}
                  </button>
                </div>
              </div>
            ) : null}

            {connected && isAdmin && aiStatus && !isAiInferenceConfigured(aiStatus) && (
              <div
                className="vault-connecting-box"
                role="region"
                aria-label="Next step: Set up AI inference"
                data-testid="vault-ai-next-step"
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                  flexWrap: "wrap",
                }}
              >
                <div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 600, fontSize: 13 }}>
                    <Icon name="sparkles" size={14} />
                    <span>Next step: Set up AI inference before importing</span>
                  </div>
                  <p style={{ margin: "4px 0 0", fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.5 }}>
                    Configure a local model (Ollama, LM Studio, vLLM) or external provider so Hearth
                    automatically classifies accounts and transactions as you bring them in.
                  </p>
                </div>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => (onOpenAiTab ? onOpenAiTab() : setRoute("settings"))}
                >
                  Configure AI Inference →
                </button>
              </div>
            )}

            <div
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: 8,
                padding: "10px 12px",
                borderRadius: "var(--radius-md)",
                background: "var(--surface-2)",
                fontSize: 12,
                color: "var(--text-secondary)",
                lineHeight: 1.5,
              }}
            >
              <Icon name="lock" size={13} />
              <span>
                <strong>Back up your Recovery Key:</strong> Hearth Vault stores your SQLCipher
                encryption key on your computer. Save your Recovery Key from the Hearth Vault
                window into your password manager so you can restore your ledger if you move to a
                new device.
              </span>
            </div>
          </div>
        ) : !hasAuthoritativeLoad && loadError ? (
          <div
            className="vault-error-banner"
            role="alert"
            data-testid="vault-load-error"
            style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}
          >
            <span>Could not verify Privacy Vault status: {loadError}</span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void loadVaults(false, false, true)}
            >
              Retry
            </button>
          </div>
        ) : connected ? (
          <div className="vault-connecting-box" role="status" data-testid="vault-syncing-state">
            <div style={{ display: "flex", alignItems: "center", gap: 10, fontWeight: 600, fontSize: 13 }}>
              <span className="vault-pulse-dot" aria-hidden="true" />
              <span>Privacy Vault is online — syncing paired device details…</span>
            </div>
            <p style={{ margin: "6px 0 0", fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.55 }}>
              Your vault tunnel is already connected. Refreshing device metadata automatically.
            </p>
          </div>
        ) : isManagedCloudVault ? (
          <div style={{ fontSize: 13, color: "var(--text-secondary)", lineHeight: 1.6 }}>
            Your household uses Managed Cloud Vault — your ledger runs directly in the cloud with no
            local Privacy Vault device required.
          </div>
        ) : (
          <div style={{ fontSize: 13, color: "var(--text-muted)", lineHeight: 1.6 }}>
            {isAdmin
              ? "No Privacy Vault is paired yet. Download and open Hearth Vault below — it launches your browser directly to confirm pairing."
              : "No Privacy Vault is paired yet. Ask your household admin to install and pair Hearth Vault so everyone in the household can access the ledger."}
          </div>
        )}
      </div>

      {isAdmin &&
        hasAuthoritativeLoad &&
        !isManagedCloudVault &&
        !hasIncomingCode &&
        !(!activePrimary && connected) &&
        (!activePrimary ? (
          <div className="card" style={{ padding: 20 }}>
            {provisioningWizard}
          </div>
        ) : (
          <details className="card vault-replace-details">
            <summary>Pair a replacement Privacy Vault device</summary>
            <div style={{ marginTop: 16 }}>{provisioningWizard}</div>
          </details>
        ))}

      {isAdmin && (activePrimary || cloudHousehold?.storage_mode === "cloud_vault") && (
        <ResetVaultCard
          disabled={!connected && cloudHousehold?.storage_mode !== "cloud_vault"}
          disabledReason="Connect your Privacy Vault before resetting its data."
        />
      )}
    </div>
  );
};
