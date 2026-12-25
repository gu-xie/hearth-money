import React, { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../contracts/api";
import { assetKindOf, type AssetIndex } from "../../contracts/assets";
import { AssetSection } from "./AssetSection";
import { AssetDialog } from "./AssetDialog";
import type {
  Account,
  AccountType,
  AccountTypeSuggestion,
  AccountVisibility,
  Connection,
  ConnectionAccountLinkInfo,
  ConnectionPurgePreview,
  DuplicateAccountSuggestion,
  SyncSettings,
} from "../../contracts/types";
import { useApp } from "../../state/AppContext";
import {
  bumpDomainEpoch,
  CACHE_KEYS,
  dedupeFetch,
  getCached,
  getDomainEpoch,
  getFreshCached,
  invalidateCache,
  METADATA_CACHE_TTL_MS,
  setCached,
  withSuppressedSseEcho,
} from "../../state/dataCache";
import {
  clearPendingPlaidOAuth,
  getPlaidOAuthRedirectUri,
  openPlaidLink,
  readPendingPlaidOAuth,
  savePendingPlaidOAuth,
} from "../../utils/plaidLink";
import { AccountTypeTile } from "../shared/BoardPrimitives";
import { Icon } from "../shared/Icon";
import { formatCents, MoneyCell } from "../shared/MoneyCell";
import { ConnectAccountModal } from "./ConnectAccountModal";

function formatRelativeSync(iso: string | null): string {
  if (!iso) return "never";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso.slice(0, 16).replace("T", " ");
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 48) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}d ago`;
}

function formatConnectorBadge(conn: Connection): string {
  if (conn.connector_kind === "plaid") {
    try {
      const cfg = JSON.parse(conn.config_json || "{}") as { managed?: boolean };
      if (cfg.managed) return "PLAID · MANAGED";
    } catch {
      // Ignore invalid config JSON
    }
    return "PLAID";
  }
  return conn.connector_kind.toUpperCase();
}

const LIABILITY_TYPES = new Set<AccountType>(["credit", "loan", "mortgage"]);

const INLINE_ACCOUNT_TYPE_OPTIONS: Array<{ value: AccountType; label: string }> = [
  { value: "checking", label: "Checking" },
  { value: "savings", label: "Savings" },
  { value: "credit", label: "Credit" },
  { value: "investment", label: "Investment" },
  { value: "loan", label: "Loan" },
  { value: "mortgage", label: "Mortgage" },
  { value: "cash", label: "Cash" },
  { value: "other", label: "Other" },
];

function formatAccountTypeLabel(type: AccountType): string {
  return INLINE_ACCOUNT_TYPE_OPTIONS.find((opt) => opt.value === type)?.label ?? type;
}

const ACCOUNT_TYPES: Array<{ value: AccountType; label: string }> = [
  { value: "checking", label: "Checking" },
  { value: "savings", label: "Savings" },
  { value: "investment", label: "Investment / Brokerage" },
  { value: "cash", label: "Cash" },
  { value: "other", label: "Other account" },
  { value: "credit", label: "Credit Card (Liability)" },
  { value: "loan", label: "Loan (Liability)" },
  { value: "mortgage", label: "Mortgage (Liability)" },
];

export const AccountsPage: React.FC = () => {
  const {
    currentUser,
    refreshTick,
    triggerRefresh,
    simulateSync,
    pushToast,
    navigateToTransactions,
    manualAccountModalOpen,
    setManualAccountModalOpen,
    connectionModalOpen,
    setConnectionModalOpen,
    privacyBlur,
    accountBucketFilter,
    setAccountBucketFilter,
    pendingConnectionHealth,
    isWritable,
  } = useApp();

  const [accounts, setAccounts] = useState<Account[]>(
    () => getCached<Account[]>(CACHE_KEYS.accounts) ?? [],
  );
  const [connections, setConnections] = useState<Connection[]>(
    () => getCached<Connection[]>(CACHE_KEYS.connections) ?? [],
  );
  const [assetTarget, setAssetTarget] = useState<"new" | Account | null>(null);
  const [assetIndex, setAssetIndex] = useState<AssetIndex | null>(null);
  const propertyOnly = accountBucketFilter === "property";
  const showNewAsset = () => setAssetTarget("new");
  const [showHidden, setShowHidden] = useState(false);

  // Connect modal initial step & auto-sync settings
  const [connModalInitialStep, setConnModalInitialStep] = useState<"picker" | "simplefin">("picker");
  const [replaceSimpleFinConn, setReplaceSimpleFinConn] = useState<{ id: string; name: string } | null>(null);
  const [syncSettings, setSyncSettings] = useState<SyncSettings | null>(null);
  const [savingSyncSettings, setSavingSyncSettings] = useState(false);
  const oauthResumedRef = useRef(false);
  const healthPanel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!pendingConnectionHealth.current || !healthPanel.current || (!accounts.length && !syncSettings)) return;
    pendingConnectionHealth.current = false;
    healthPanel.current.focus({ preventScroll: true });
    healthPanel.current.scrollIntoView?.({ block: "start" });
  }, [accounts.length, pendingConnectionHealth, syncSettings]);

  // Add Manual Account Modal state
  const [acctName, setAcctName] = useState("");
  const [acctInstitution, setAcctInstitution] = useState("");
  const [acctType, setAcctType] = useState<AccountType>("checking");
  const [acctVisibility, setAcctVisibility] = useState<AccountVisibility>("shared");
  const [acctBalanceStr, setAcctBalanceStr] = useState("");
  const [savingAcct, setSavingAcct] = useState(false);
  const [acctModalError, setAcctModalError] = useState<string | null>(null);

  // Inline name & balance editing + delete/purge confirmations
  const [editingNameId, setEditingNameId] = useState<string | null>(null);
  const [editingNameVal, setEditingNameVal] = useState("");
  const [savingName, setSavingName] = useState(false);
  const [editingBalanceId, setEditingBalanceId] = useState<string | null>(null);
  const [editingBalanceVal, setEditingBalanceVal] = useState("");
  const [savingBalance, setSavingBalance] = useState(false);
  const [savingTypeId, setSavingTypeId] = useState<string | null>(null);
  const [checkingAccountTypes, setCheckingAccountTypes] = useState(false);
  const [typeSuggestions, setTypeSuggestions] = useState<AccountTypeSuggestion[]>([]);
  const [typeSuggestionsProvider, setTypeSuggestionsProvider] = useState<string | null>(null);
  const [acceptingAllTypes, setAcceptingAllTypes] = useState(false);
  const typeCheckSeqRef = useRef(0);
  const [confirmDeleteAcctId, setConfirmDeleteAcctId] = useState<string | null>(null);
  const [busyConnId, setBusyConnId] = useState<string | null>(null);
  const [connLinks, setConnLinks] = useState<Record<string, ConnectionAccountLinkInfo[]>>({});
  const [expandedLinksConnId, setExpandedLinksConnId] = useState<string | null>(null);
  const [duplicateSuggestions, setDuplicateSuggestions] = useState<DuplicateAccountSuggestion[]>([]);
  const [mergingDupId, setMergingDupId] = useState<string | null>(null);
  const [swappedDupPairs, setSwappedDupPairs] = useState<Record<string, boolean>>({});
  const [hidingDupId, setHidingDupId] = useState<string | null>(null);
  const [mergingAllDups, setMergingAllDups] = useState(false);
  const [keepPrimaryTarget, setKeepPrimaryTarget] = useState<{
    primaryId: string;
    primaryName: string;
    primaryInst: string;
    primaryBalanceCents?: number;
    primaryTxCount?: number;
    duplicateId: string;
    duplicateName: string;
    duplicateInst: string;
    duplicateBalanceCents?: number;
    duplicateTxCount?: number;
    mask: string | null;
    revision: string;
    blockers: string[];
  } | null>(null);

  // Remove / Purge Bank Feed modal state
  const [removeConnTarget, setRemoveConnTarget] = useState<Connection | null>(null);
  const [purgePreview, setPurgePreview] = useState<ConnectionPurgePreview | null>(null);
  const [loadingPurgePreview, setLoadingPurgePreview] = useState(false);
  const [purgePreviewError, setPurgePreviewError] = useState<string | null>(null);
  const purgePreviewSeqRef = useRef(0);
  const [removeMode, setRemoveMode] = useState<"disconnect" | "purge">("disconnect");
  const [purgeAck, setPurgeAck] = useState(false);
  const [removingConn, setRemovingConn] = useState(false);

  const lastSyncSettingsMetaRef = useRef({ refreshTick, userId: currentUser?.id });

  useEffect(() => {
    let cancelled = false;
    const isMetaRefresh =
      lastSyncSettingsMetaRef.current.refreshTick !== refreshTick ||
      lastSyncSettingsMetaRef.current.userId !== currentUser?.id;
    lastSyncSettingsMetaRef.current = { refreshTick, userId: currentUser?.id };
    const freshSyncSettings = !isMetaRefresh
      ? getFreshCached<SyncSettings>(CACHE_KEYS.syncSettings, METADATA_CACHE_TTL_MS)
      : undefined;
    const startEpoch = getDomainEpoch("accounts");
    (async () => {
      try {
        const [accts, conns, settings, dupes] = await Promise.all([
          api.getAccounts(),
          api.getConnections(),
          freshSyncSettings
            ? Promise.resolve(freshSyncSettings)
            : dedupeFetch(CACHE_KEYS.syncSettings, () => api.getSyncSettings()).catch(() => null),
          api.getAccountDuplicates().catch(() => []),
        ]);
        if (!cancelled) {
          setDuplicateSuggestions(Array.isArray(dupes) ? dupes : []);
          if (getDomainEpoch("accounts") === startEpoch) {
            setCached(CACHE_KEYS.accounts, accts);
            setAccounts(accts);
            const index = accts.some(assetKindOf) ? await api.getAssets().catch(() => null) : null;
            if (cancelled) return;
            if (getDomainEpoch("accounts") === startEpoch) setAssetIndex(index);
          }
          setCached(CACHE_KEYS.connections, conns);
          setConnections(conns);
          if (settings && typeof settings.enabled === "boolean") {
            if (!freshSyncSettings) {
              setCached(CACHE_KEYS.syncSettings, settings);
            }
            setSyncSettings(settings);
          }
          // Load deduplicated joint-account links for remote connections in the background.
          // Batch across multiple connections via GET /connections/links (1 request vs C),
          // falling back to per-connection calls for single-connection setups or older vaults.
          const remoteConns = conns.filter((c) => c.connector_kind !== "manual" && c.connector_kind !== "import");
          if (remoteConns.length === 1) {
            const singleId = remoteConns[0].id;
            const links = await api.getConnectionLinks(singleId).catch(() => []);
            if (!cancelled) {
              setConnLinks({ [singleId]: Array.isArray(links) ? links : [] });
            }
          } else if (remoteConns.length > 1) {
            let batched: ConnectionAccountLinkInfo[] | null = null;
            try {
              const res = await api.getAllConnectionLinks();
              if (Array.isArray(res)) batched = res;
            } catch {
              batched = null;
            }
            if (batched !== null) {
              if (!cancelled) {
                const nextLinks: Record<string, ConnectionAccountLinkInfo[]> = {};
                for (const c of remoteConns) nextLinks[c.id] = [];
                for (const item of batched) {
                  if (item.connection_id in nextLinks) {
                    nextLinks[item.connection_id].push(item);
                  }
                }
                setConnLinks(nextLinks);
              }
            } else {
              const linkEntries = await Promise.all(
                remoteConns.map(async (c) => {
                  const links = await api.getConnectionLinks(c.id).catch(() => []);
                  return [c.id, Array.isArray(links) ? links : []] as const;
                }),
              );
              if (!cancelled) {
                const nextLinks: Record<string, ConnectionAccountLinkInfo[]> = {};
                for (const [cid, list] of linkEntries) {
                  nextLinks[cid] = list;
                }
                setConnLinks(nextLinks);
              }
            }
          } else if (!cancelled) {
            setConnLinks({});
          }
        }
      } catch (err) {
        if (!cancelled) {
          pushToast(err instanceof Error ? err.message : "Failed to load accounts");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshTick, pushToast, currentUser?.id]);

  // Resume an interrupted Plaid OAuth redirect (e.g. mobile/Safari Chase or Wells Fargo).
  useEffect(() => {
    if (oauthResumedRef.current || typeof window === "undefined") return;
    if (!window.location.search.includes("oauth_state_id=")) return;
    const pending = readPendingPlaidOAuth();
    if (!pending) return;
    oauthResumedRef.current = true;
    const receivedRedirectUri = window.location.href;
    const cleanUrl = `${window.location.pathname}${window.location.hash}`;

    void openPlaidLink({
      token: pending.link_token,
      receivedRedirectUri,
      onSuccess: async (publicToken, metadata) => {
        clearPendingPlaidOAuth();
        window.history.replaceState(null, "", cleanUrl);
        try {
          if (pending.connection_id) {
            await api.syncConnection(pending.connection_id);
            pushToast(`Reconnected ${pending.institution_name ?? "Plaid connection"}`);
          } else {
            const name = metadata.institution?.name?.trim() || pending.institution_name || "Plaid Bank";
            const instId = metadata.institution?.institution_id ?? pending.institution_id;
            if (pending.mode === "managed") {
              const ex = await api.exchangeManagedPlaidToken({
                public_token: publicToken,
                institution_name: name,
                institution_id: instId,
              });
              if (ex.connection_id) {
                await api.syncConnection(ex.connection_id).catch(() => {});
              }
            } else {
              await api.exchangeVaultPlaidToken({
                public_token: publicToken,
                institution_name: name,
                institution_id: instId,
                sync_now: true,
              });
            }
            pushToast(`Connected ${name} via Plaid`);
          }
          triggerRefresh();
        } catch (err) {
          pushToast(err instanceof Error ? err.message : "Failed to finish Plaid connection");
        }
      },
      onExit: (exitErr) => {
        clearPendingPlaidOAuth();
        window.history.replaceState(null, "", cleanUrl);
        if (exitErr) {
          pushToast(exitErr.display_message || exitErr.error_message || "Plaid sign-in cancelled");
        }
      },
    }).catch((err) => {
      clearPendingPlaidOAuth();
      window.history.replaceState(null, "", cleanUrl);
      pushToast(err instanceof Error ? err.message : "Could not resume Plaid OAuth");
    });
  }, [pushToast, triggerRefresh]);

  const accountCountByConn = useMemo(() => {
    const counts = new Map<string, number>();
    for (const a of accounts) {
      if (a.connection_id) {
        counts.set(a.connection_id, (counts.get(a.connection_id) ?? 0) + 1);
      }
    }
    return counts;
  }, [accounts]);

  const hiddenAccounts = useMemo(() => accounts.filter((a) => a.is_hidden && (!propertyOnly || assetKindOf(a))), [accounts, propertyOnly]);
  const hiddenCount = hiddenAccounts.length;

  // Totals & main tables always reflect active (non-hidden) accounts
  const activeAccounts = useMemo(() => accounts.filter((a) => !a.is_hidden), [accounts]);
  const bucketedActiveAccounts = useMemo(() => {
    if (accountBucketFilter === "banking") {
      return activeAccounts.filter((a) =>
        a.account_type === "checking" || a.account_type === "credit" || a.account_type === "cash",
      );
    }
    if (accountBucketFilter === "savings") {
      return activeAccounts.filter((a) => a.account_type === "savings");
    }
    if (accountBucketFilter === "investments") {
      return activeAccounts.filter((a) => a.account_type === "investment");
    }
    return activeAccounts;
  }, [activeAccounts, accountBucketFilter]);
  const assets = useMemo(
    () => bucketedActiveAccounts.filter((a) => !LIABILITY_TYPES.has(a.account_type)),
    [bucketedActiveAccounts],
  );
  const financialAssets = assets.filter((a) => !assetKindOf(a));
  const liabilities = useMemo(
    () => bucketedActiveAccounts.filter((a) => LIABILITY_TYPES.has(a.account_type)),
    [bucketedActiveAccounts],
  );
  const totalAssets = useMemo(
    () =>
      activeAccounts
        .filter((a) => !LIABILITY_TYPES.has(a.account_type))
        .reduce((s, a) => s + a.current_balance_cents, 0),
    [activeAccounts],
  );
  const totalLiabilities = useMemo(
    () =>
      activeAccounts
        .filter((a) => LIABILITY_TYPES.has(a.account_type))
        .reduce((s, a) => s + a.current_balance_cents, 0),
    [activeAccounts],
  );
  const netWorthCents = totalAssets + totalLiabilities;
  const totalGross = Math.max(0, totalAssets) + Math.abs(totalLiabilities);
  const assetsPct = totalGross === 0 ? 0 : Math.round((Math.max(0, totalAssets) / totalGross) * 100);
  const liabilitiesPct = totalGross === 0 ? 0 : Math.max(0, 100 - assetsPct);

  const toggleVisibility = async (acct: Account) => {
    const prevVis = acct.visibility;
    const next: AccountVisibility = prevVis === "shared" ? "private" : "shared";
    bumpDomainEpoch("accounts");
    setAccounts((cur) => {
      const updated = cur.map((a) => (a.id === acct.id ? { ...a, visibility: next } : a));
      setCached(CACHE_KEYS.accounts, updated);
      return updated;
    });
    pushToast(`${acct.name} is now ${next}`);
    try {
      await api.updateAccount(acct.id, { visibility: next });
      if (assetIndex?.assets.some((a) => a.loan_id === acct.id)) triggerRefresh();
      invalidateCache(["net-worth:", "cash-flow:", "spend-pulse:"]);
    } catch (err) {
      bumpDomainEpoch("accounts");
      setAccounts((cur) => {
        const reverted = cur.map((a) => (a.id === acct.id ? { ...a, visibility: prevVis } : a));
        setCached(CACHE_KEYS.accounts, reverted);
        return reverted;
      });
      pushToast(err instanceof Error ? err.message : "Failed to update account visibility");
    }
  };

  const toggleHidden = async (acct: Account) => {
    const prevHidden = acct.is_hidden;
    const next = !prevHidden;
    bumpDomainEpoch("accounts");
    setAccounts((cur) => {
      const updated = cur.map((a) => (a.id === acct.id ? { ...a, is_hidden: next } : a));
      setCached(CACHE_KEYS.accounts, updated);
      return updated;
    });
    if (next) {
      // Automatically reveal the Hidden Accounts section so the user immediately sees how to unhide.
      setShowHidden(true);
    }
    pushToast(next ? `Hid ${acct.name} from net worth` : `Restored ${acct.name}`);
    try {
      await api.updateAccount(acct.id, { is_hidden: next });
      if (assetIndex?.assets.some((a) => a.loan_id === acct.id || a.account_id === acct.id)) triggerRefresh();
      invalidateCache(["net-worth:", "cash-flow:", "spend-pulse:"]);
    } catch (err) {
      bumpDomainEpoch("accounts");
      setAccounts((cur) => {
        const reverted = cur.map((a) => (a.id === acct.id ? { ...a, is_hidden: prevHidden } : a));
        setCached(CACHE_KEYS.accounts, reverted);
        return reverted;
      });
      pushToast(err instanceof Error ? err.message : "Failed to update account");
    }
  };

  const startNameEdit = (acct: Account) => {
    setEditingNameId(acct.id);
    setEditingNameVal(acct.name);
    setEditingBalanceId(null);
    setConfirmDeleteAcctId(null);
  };

  const saveNameEdit = async (acct: Account) => {
    if (savingName) return;
    const cleaned = editingNameVal.trim();
    if (!cleaned) {
      pushToast("Account name cannot be empty");
      return;
    }
    if (cleaned === acct.name) {
      setEditingNameId(null);
      return;
    }
    setSavingName(true);
    try {
      const updated = await api.updateAccount(acct.id, { name: cleaned });
      bumpDomainEpoch("accounts");
      setAccounts((prev) => {
        const next = prev.map((a) => (a.id === acct.id ? updated : a));
        setCached(CACHE_KEYS.accounts, next);
        return next;
      });
      invalidateCache(["transactions"]);
      setEditingNameId(null);
      pushToast(`Renamed account to ${updated.name}`);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to rename account");
    } finally {
      setSavingName(false);
    }
  };

  const resetAccountName = async (acct: Account) => {
    if (savingName) return;
    setSavingName(true);
    try {
      const updated = await api.updateAccount(acct.id, { reset_name: true });
      bumpDomainEpoch("accounts");
      setAccounts((prev) => {
        const next = prev.map((a) => (a.id === acct.id ? updated : a));
        setCached(CACHE_KEYS.accounts, next);
        return next;
      });
      invalidateCache(["transactions"]);
      setEditingNameId(null);
      pushToast(`Restored bank name: ${updated.name}`);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to restore bank name");
    } finally {
      setSavingName(false);
    }
  };

  const startBalanceEdit = (acct: Account) => {
    setEditingBalanceId(acct.id);
    setEditingBalanceVal((acct.current_balance_cents / 100).toFixed(2));
    setEditingNameId(null);
    setConfirmDeleteAcctId(null);
  };

  const saveBalanceEdit = async (acct: Account) => {
    if (savingBalance) return;
    const raw = editingBalanceVal.replace(/[$,\s]/g, "");
    const parsed = Number.parseFloat(raw);
    if (!Number.isFinite(parsed)) {
      pushToast("Enter a valid dollar balance");
      return;
    }
    // Keep liability sign consistent with Add Manual Account: positive entries on liabilities
    // represent owed balances (negative net worth) unless explicitly prefixed with '+'.
    const isLiability = LIABILITY_TYPES.has(acct.account_type);
    const signed = isLiability && parsed > 0 && !raw.startsWith("+") ? -parsed : parsed;
    const nextCents = Math.round(signed * 100);
    setSavingBalance(true);
    try {
      const updated = await api.updateAccount(acct.id, { current_balance_cents: nextCents });
      bumpDomainEpoch("accounts");
      setAccounts((prev) => {
        const next = prev.map((a) => (a.id === acct.id ? updated : a));
        setCached(CACHE_KEYS.accounts, next);
        return next;
      });
      invalidateCache(["net-worth:"]);
      setEditingBalanceId(null);
      pushToast(
        privacyBlur
          ? `Updated ${acct.name} balance`
          : `Updated ${acct.name} balance to ${formatCents(nextCents)}`,
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to update balance");
    } finally {
      setSavingBalance(false);
    }
  };

  const handleChangeAccountType = async (acct: Account, nextType: AccountType) => {
    if (nextType === acct.account_type || savingTypeId === acct.id) return;
    setSavingTypeId(acct.id);
    try {
      const updated = await api.updateAccount(acct.id, { account_type: nextType });
      bumpDomainEpoch("accounts");
      setAccounts((prev) => {
        const next = prev.map((a) => (a.id === acct.id ? updated : a));
        setCached(CACHE_KEYS.accounts, next);
        return next;
      });
      setTypeSuggestions((prev) => prev.filter((s) => s.account_id !== acct.id));
      invalidateCache(["net-worth:", "cash-flow:", "spend-pulse:"]);
      if (assetIndex?.assets.some((a) => a.loan_id === acct.id)) {
        void api.getAssets().then(setAssetIndex).catch(() => {});
      }
      pushToast(`Updated ${acct.name} to ${formatAccountTypeLabel(nextType)}`);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to update account type");
    } finally {
      setSavingTypeId(null);
    }
  };

  const handleCheckAccountTypes = async () => {
    if (checkingAccountTypes) return;
    const seq = ++typeCheckSeqRef.current;
    setCheckingAccountTypes(true);
    try {
      const res = await api.suggestAccountTypes();
      if (typeCheckSeqRef.current !== seq) return;
      if (!res.available) {
        pushToast(
          res.reason ??
            "Decision API is off or blocked by privacy settings. Configure AI Inference in Settings -> AI & Automation.",
        );
        return;
      }
      setTypeSuggestionsProvider(res.provider ?? null);
      setTypeSuggestions(res.suggestions);
      if (res.suggestions.length === 0) {
        const failNote = res.failed_count > 0 ? ` (${res.failed_count} could not be checked)` : "";
        pushToast(`Checked ${res.checked_count} accounts — all account types look good.${failNote}`);
      }
    } catch (err) {
      if (typeCheckSeqRef.current !== seq) return;
      pushToast(err instanceof Error ? err.message : "Could not check account types");
    } finally {
      if (typeCheckSeqRef.current === seq) {
        setCheckingAccountTypes(false);
      }
    }
  };

  const handleAcceptTypeSuggestion = async (sug: AccountTypeSuggestion) => {
    if (savingTypeId === sug.account_id || acceptingAllTypes) return;
    setSavingTypeId(sug.account_id);
    try {
      const updated = await api.updateAccount(sug.account_id, { account_type: sug.suggested_type });
      bumpDomainEpoch("accounts");
      setAccounts((prev) => {
        const next = prev.map((a) => (a.id === sug.account_id ? updated : a));
        setCached(CACHE_KEYS.accounts, next);
        return next;
      });
      setTypeSuggestions((prev) => prev.filter((s) => s.account_id !== sug.account_id));
      invalidateCache(["net-worth:", "cash-flow:", "spend-pulse:"]);
      if (assetIndex?.assets.some((a) => a.loan_id === sug.account_id)) {
        void api.getAssets().then(setAssetIndex).catch(() => {});
      }
      pushToast(`Updated ${sug.account_name} to ${formatAccountTypeLabel(sug.suggested_type)}`);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to update account type");
    } finally {
      setSavingTypeId(null);
    }
  };

  const handleDismissTypeSuggestion = (accountId: string) => {
    setTypeSuggestions((prev) => prev.filter((s) => s.account_id !== accountId));
  };

  const handleAcceptAllTypeSuggestions = async () => {
    if (acceptingAllTypes || Boolean(savingTypeId) || typeSuggestions.length === 0) return;
    setAcceptingAllTypes(true);
    const snapshot = [...typeSuggestions];
    const acceptedIds = new Set<string>();
    let failedCount = 0;
    let lastErr: string | null = null;
    try {
      for (const sug of snapshot) {
        try {
          await api.updateAccount(sug.account_id, { account_type: sug.suggested_type });
          acceptedIds.add(sug.account_id);
        } catch (err) {
          failedCount += 1;
          lastErr = err instanceof Error ? err.message : "Failed to update account type";
        }
      }
      setTypeSuggestions((prev) => prev.filter((s) => !acceptedIds.has(s.account_id)));
      if (acceptedIds.size > 0) {
        invalidateCache(["net-worth:", "accounts", "cash-flow:", "spend-pulse:"]);
        triggerRefresh();
      }
      if (acceptedIds.size > 0 && failedCount > 0) {
        pushToast(
          `Updated ${acceptedIds.size} account ${acceptedIds.size === 1 ? "type" : "types"} (${failedCount} failed: ${lastErr ?? "retry"})`,
        );
      } else if (acceptedIds.size > 0) {
        pushToast(
          `Updated ${acceptedIds.size} account ${acceptedIds.size === 1 ? "type" : "types"}`,
        );
      } else if (failedCount > 0) {
        pushToast(lastErr ?? "Failed to update account types");
      }
    } finally {
      setAcceptingAllTypes(false);
    }
  };

  const handleDeleteAccount = async (acct: Account) => {
    try {
      await api.deleteAccount(acct.id);
      invalidateCache(["net-worth:", "accounts", "cash-flow:", "spend-pulse:"]);
      setConfirmDeleteAcctId(null);
      triggerRefresh();
      pushToast(`Deleted account ${acct.name}`);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to delete account");
    }
  };

  const handleSyncOne = async (conn: Connection) => {
    setBusyConnId(conn.id);
    try {
      const res = await withSuppressedSseEcho(["sync_completed", "sync_error"], () =>
        api.syncConnection(conn.id),
      );
      invalidateCache();
      triggerRefresh();
      const dedupText = res.deduplicated_accounts
        ? `, ${res.deduplicated_accounts} joint deduplicated`
        : "";
      const warningText = res.warnings?.length ? ` · Warning: ${res.warnings.join("; ")}` : "";
      pushToast(
        `Synced ${conn.display_name}: +${res.added} new, ${res.updated_accounts} updated${dedupText}${warningText}`,
      );
    } catch (err) {
      invalidateCache(["connections"]);
      triggerRefresh();
      pushToast(err instanceof Error ? err.message : `Failed to sync ${conn.display_name}`);
    } finally {
      setBusyConnId(null);
    }
  };

  const handleSeparateLink = async (conn: Connection, link: ConnectionAccountLinkInfo) => {
    setBusyConnId(conn.id);
    try {
      await api.separateConnectionLink(conn.id, link.external_id);
      setConnLinks((prev) => ({
        ...prev,
        [conn.id]: (prev[conn.id] ?? []).map((item) =>
          item.external_id === link.external_id
            ? { ...item, action: "separate", account_id: null, linked_account_name: null }
            : item,
        ),
      }));
      pushToast(
        `${link.source_name ?? "Account"} will sync as a separate account on the next sync.`,
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to separate linked account");
    } finally {
      setBusyConnId(null);
    }
  };

  const handleCheckHealth = async (conn: Connection) => {
    setBusyConnId(conn.id);
    try {
      const health = await api.checkConnectionHealth(conn.id);
      triggerRefresh();
      pushToast(
        `${conn.display_name}: ${health.status} (${health.latency_ms}ms)${health.message ? ` — ${health.message}` : ""}`,
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : `Health check failed for ${conn.display_name}`);
    } finally {
      setBusyConnId(null);
    }
  };

  useEffect(() => {
    if (!removeConnTarget) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !removingConn) {
        closeRemoveConnectionModal();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [removeConnTarget, removingConn]);

  const loadPurgePreviewFor = (conn: Connection) => {
    const seq = ++purgePreviewSeqRef.current;
    setPurgePreview(null);
    setPurgePreviewError(null);
    setLoadingPurgePreview(true);
    api
      .getConnectionPurgePreview(conn.id)
      .then((preview) => {
        if (purgePreviewSeqRef.current !== seq) return;
        if (preview.connection_id !== conn.id) {
          setPurgePreviewError("Preview did not match the selected feed. Retry before purging.");
          return;
        }
        setPurgePreview(preview);
      })
      .catch((err) => {
        if (purgePreviewSeqRef.current !== seq) return;
        setPurgePreview(null);
        setPurgePreviewError(err instanceof Error ? err.message : "Could not calculate purge counts.");
      })
      .finally(() => {
        if (purgePreviewSeqRef.current === seq) {
          setLoadingPurgePreview(false);
        }
      });
  };

  const openRemoveConnectionModal = (conn: Connection) => {
    setRemoveConnTarget(conn);
    setRemoveMode("disconnect");
    setPurgeAck(false);
    loadPurgePreviewFor(conn);
  };

  const closeRemoveConnectionModal = () => {
    if (removingConn) return;
    purgePreviewSeqRef.current += 1;
    setRemoveConnTarget(null);
    setPurgePreview(null);
    setPurgePreviewError(null);
    setLoadingPurgePreview(false);
  };

  const confirmRemoveConnection = async () => {
    if (!removeConnTarget || removingConn) return;
    const purge = removeMode === "purge";
    const previewReady =
      Boolean(purgePreview) &&
      purgePreview!.connection_id === removeConnTarget.id &&
      !loadingPurgePreview &&
      !purgePreview!.purge_blocked_reason;
    if (purge && (!purgeAck || !previewReady)) return;
    setRemovingConn(true);
    setBusyConnId(removeConnTarget.id);
    try {
      const res = await api.deleteConnection(removeConnTarget.id, {
        purge,
        preview_revision: purge ? purgePreview?.preview_revision : undefined,
      });
      invalidateCache(["net-worth:", "accounts", "connections", "cash-flow:", "spend-pulse:", "transactions"]);
      const name = removeConnTarget.display_name;
      purgePreviewSeqRef.current += 1;
      setRemoveConnTarget(null);
      setPurgePreview(null);
      setPurgePreviewError(null);
      triggerRefresh();
      if (res.purged) {
        pushToast(
          `Removed ${name} and purged ${res.purged_accounts} account${res.purged_accounts === 1 ? "" : "s"} and ${res.purged_transactions} transaction${res.purged_transactions === 1 ? "" : "s"}`,
        );
      } else {
        pushToast(`Disconnected ${name} (accounts & history preserved)`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to remove connection";
      pushToast(msg);
      if (purge && removeConnTarget && /changed|preview|409|conflict/i.test(msg)) {
        setPurgeAck(false);
        loadPurgePreviewFor(removeConnTarget);
      }
    } finally {
      setRemovingConn(false);
      setBusyConnId(null);
    }
  };

  useEffect(() => {
    if (!keepPrimaryTarget) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !mergingDupId) {
        setKeepPrimaryTarget(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [keepPrimaryTarget, mergingDupId]);

  const resolveDupDirection = (sug: DuplicateAccountSuggestion) => {
    const pairKey = `${sug.primary_account_id}:${sug.duplicate_account_id}`;
    const swapped = Boolean(swappedDupPairs[pairKey] && sug.swap_merge_revision);
    const blockers = swapped ? (sug.swap_blockers ?? sug.blockers ?? []) : (sug.blockers ?? []);
    const rawKeepPrimaryBlockers = swapped
      ? sug.swap_keep_primary_blockers
      : sug.keep_primary_blockers;
    const keepPrimaryBlockers = rawKeepPrimaryBlockers ?? blockers;
    return {
      pairKey,
      swapped,
      primaryId: swapped ? sug.duplicate_account_id : sug.primary_account_id,
      primaryName: swapped ? sug.duplicate_account_name : sug.primary_account_name,
      primaryInst: swapped
        ? (sug.duplicate_institution_name ?? sug.institution_name)
        : (sug.primary_institution_name ?? sug.institution_name),
      primaryBalanceCents: swapped ? sug.duplicate_balance_cents : sug.primary_balance_cents,
      primaryTxCount: swapped ? sug.duplicate_transaction_count : sug.primary_transaction_count,
      duplicateId: swapped ? sug.primary_account_id : sug.duplicate_account_id,
      duplicateName: swapped ? sug.primary_account_name : sug.duplicate_account_name,
      duplicateInst: swapped
        ? (sug.primary_institution_name ?? sug.institution_name)
        : (sug.duplicate_institution_name ?? sug.institution_name),
      duplicateBalanceCents: swapped ? sug.primary_balance_cents : sug.duplicate_balance_cents,
      duplicateTxCount: swapped ? sug.primary_transaction_count : sug.duplicate_transaction_count,
      revision: swapped ? (sug.swap_merge_revision ?? sug.merge_revision) : sug.merge_revision,
      blockers,
      keepPrimaryBlockers,
    };
  };

  const handleMergeDuplicate = async (sug: DuplicateAccountSuggestion) => {
    const dir = resolveDupDirection(sug);
    if (mergingDupId || mergingAllDups || dir.blockers.length > 0) return;
    setMergingDupId(dir.duplicateId);
    try {
      const res = await withSuppressedSseEcho("accounts_updated", () =>
        api.mergeDuplicateAccount(
          dir.primaryId,
          dir.duplicateId,
          dir.revision,
        ),
      );
      invalidateCache(["net-worth:", "accounts", "connections", "cash-flow:", "spend-pulse:", "transactions"]);
      triggerRefresh();
      pushToast(
        `Merged ${dir.duplicateName} into ${dir.primaryName} (${res.moved_transactions} moved, ${res.deduplicated_transactions} deduplicated)`,
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Could not merge duplicate accounts");
      triggerRefresh();
    } finally {
      setMergingDupId(null);
    }
  };

  const openKeepPrimaryModal = (sug: DuplicateAccountSuggestion) => {
    const dir = resolveDupDirection(sug);
    if (mergingDupId || mergingAllDups || hidingDupId || dir.keepPrimaryBlockers.length > 0) return;
    setKeepPrimaryTarget({
      primaryId: dir.primaryId,
      primaryName: dir.primaryName,
      primaryInst: dir.primaryInst,
      primaryBalanceCents: dir.primaryBalanceCents,
      primaryTxCount: dir.primaryTxCount,
      duplicateId: dir.duplicateId,
      duplicateName: dir.duplicateName,
      duplicateInst: dir.duplicateInst,
      duplicateBalanceCents: dir.duplicateBalanceCents,
      duplicateTxCount: dir.duplicateTxCount,
      mask: sug.mask,
      revision: dir.revision,
      blockers: dir.blockers,
    });
  };

  const confirmKeepPrimaryDuplicate = async () => {
    if (!keepPrimaryTarget || mergingDupId || mergingAllDups) return;
    const target = keepPrimaryTarget;
    setMergingDupId(target.duplicateId);
    try {
      const res = await withSuppressedSseEcho("accounts_updated", () =>
        api.mergeDuplicateAccount(
          target.primaryId,
          target.duplicateId,
          target.revision,
          "keep_primary",
        ),
      );
      setKeepPrimaryTarget(null);
      invalidateCache(["net-worth:", "accounts", "connections", "cash-flow:", "spend-pulse:", "transactions"]);
      triggerRefresh();
      const discarded = res.discarded_transactions ?? 0;
      pushToast(
        `Kept ${target.primaryName} & discarded duplicate ${target.duplicateName} (${discarded} duplicate ${discarded === 1 ? "transaction" : "transactions"} removed)`,
      );
    } catch (err) {
      setKeepPrimaryTarget(null);
      pushToast(err instanceof Error ? err.message : "Could not discard duplicate account");
      triggerRefresh();
    } finally {
      setMergingDupId(null);
    }
  };

  const handleHideDuplicate = async (sug: DuplicateAccountSuggestion) => {
    const dir = resolveDupDirection(sug);
    if (hidingDupId || mergingDupId || mergingAllDups) return;
    setHidingDupId(dir.duplicateId);
    try {
      await api.updateAccount(dir.duplicateId, { is_hidden: true });
      invalidateCache(["net-worth:", "accounts", "cash-flow:", "spend-pulse:", "transactions"]);
      triggerRefresh();
      pushToast(`Hid duplicate account ${dir.duplicateName} (${dir.duplicateInst})`);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Could not hide duplicate account");
    } finally {
      setHidingDupId(null);
    }
  };

  const handleMergeAllReadyDuplicates = async () => {
    if (mergingAllDups || mergingDupId || hidingDupId) return;
    const ready = duplicateSuggestions
      .map((sug) => ({ sug, dir: resolveDupDirection(sug) }))
      .filter(({ dir }) => dir.blockers.length === 0);
    if (ready.length === 0) return;
    setMergingAllDups(true);
    let mergedCount = 0;
    let failedCount = 0;
    let lastErr: string | null = null;
    try {
      await withSuppressedSseEcho("accounts_updated", async () => {
        for (const { dir } of ready) {
          try {
            await api.mergeDuplicateAccount(dir.primaryId, dir.duplicateId, dir.revision);
            mergedCount += 1;
          } catch (err) {
            failedCount += 1;
            lastErr = err instanceof Error ? err.message : "Could not merge duplicate accounts";
          }
        }
      });
      invalidateCache(["net-worth:", "accounts", "connections", "cash-flow:", "spend-pulse:", "transactions"]);
      triggerRefresh();
      if (mergedCount > 0 && failedCount > 0) {
        pushToast(`Deduplicated ${mergedCount} accounts (${failedCount} skipped: ${lastErr ?? "retry needed"})`);
      } else if (mergedCount > 0) {
        pushToast(`Deduplicated ${mergedCount} duplicate ${mergedCount === 1 ? "account" : "accounts"}`);
      } else if (failedCount > 0) {
        pushToast(lastErr ?? "Could not merge duplicate accounts");
      }
    } finally {
      setMergingAllDups(false);
    }
  };

  const handleReconnect = async (conn: Connection) => {
    if (conn.connector_kind === "simplefin") {
      setReplaceSimpleFinConn({ id: conn.id, name: conn.display_name });
      setConnModalInitialStep("simplefin");
      setConnectionModalOpen(true);
      return;
    }
    if (conn.connector_kind !== "plaid") {
      setConnModalInitialStep("picker");
      setConnectionModalOpen(true);
      return;
    }
    setBusyConnId(conn.id);
    try {
      const redirectUri = getPlaidOAuthRedirectUri();
      const resp = await api.createVaultPlaidLinkToken({
        connection_id: conn.id,
        redirect_uri: redirectUri,
      });
      savePendingPlaidOAuth({
        link_token: resp.link_token,
        mode: resp.mode === "managed" ? "managed" : "byo",
        connection_id: conn.id,
        institution_name: conn.display_name,
      });
      await openPlaidLink({
        token: resp.link_token,
        onSuccess: async () => {
          clearPendingPlaidOAuth();
          try {
            const res = await api.syncConnection(conn.id);
            triggerRefresh();
            pushToast(
              `Reconnected ${conn.display_name}: +${res.added} new, ${res.updated_accounts} updated`,
            );
          } catch (syncErr) {
            triggerRefresh();
            pushToast(
              syncErr instanceof Error
                ? `Reconnected ${conn.display_name}, sync failed: ${syncErr.message}`
                : `Reconnected ${conn.display_name}`,
            );
          } finally {
            setBusyConnId(null);
          }
        },
        onExit: (exitErr) => {
          clearPendingPlaidOAuth();
          if (exitErr) {
            pushToast(
              exitErr.display_message || exitErr.error_message || `Reconnect cancelled for ${conn.display_name}`,
            );
          }
          setBusyConnId(null);
        },
      });
    } catch (err) {
      clearPendingPlaidOAuth();
      pushToast(err instanceof Error ? err.message : `Failed to reconnect ${conn.display_name}`);
      setBusyConnId(null);
    }
  };

  const handleAutoSyncChange = async (value: string) => {
    setSavingSyncSettings(true);
    try {
      const patch =
        value === "off"
          ? { enabled: false }
          : { enabled: true, interval_minutes: Number(value) };
      const updated = await api.updateSyncSettings(patch);
      setCached(CACHE_KEYS.syncSettings, updated);
      setSyncSettings(updated);
      pushToast(
        updated.enabled
          ? `Auto-sync set to every ${Math.round(updated.interval_minutes / 60)}h in your Privacy Vault`
          : "Automatic background sync paused",
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to update auto-sync schedule");
    } finally {
      setSavingSyncSettings(false);
    }
  };

  const closeConnModal = () => {
    setConnectionModalOpen(false);
    setConnModalInitialStep("picker");
  };

  const closeManualModal = () => {
    setManualAccountModalOpen(false);
    setAcctName("");
    setAcctInstitution("");
    setAcctType("checking");
    setAcctVisibility("shared");
    setAcctBalanceStr("");
    setAcctModalError(null);
  };



  const handleAddManualAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    setAcctModalError(null);
    const trimmedName = acctName.trim();
    const trimmedInst = acctInstitution.trim() || "Manual";
    if (!trimmedName) {
      setAcctModalError("Account name is required.");
      return;
    }

    const parsedBal = acctBalanceStr.trim()
      ? Number.parseFloat(acctBalanceStr.replace(/[$,\s]/g, ""))
      : 0;
    if (!Number.isFinite(parsedBal)) {
      setAcctModalError("Enter a valid starting balance.");
      return;
    }

    const isLiability = LIABILITY_TYPES.has(acctType);
    const rawCents = Math.round(parsedBal * 100);
    const current_balance_cents = isLiability && rawCents > 0 ? -rawCents : rawCents;

    setSavingAcct(true);
    try {
      await api.createManualAccount({
        name: trimmedName,
        institution_name: trimmedInst,
        account_type: acctType,
        visibility: acctVisibility,
        current_balance_cents,
      });
      closeManualModal();
      if (propertyOnly && acctType !== "loan" && acctType !== "mortgage") setAccountBucketFilter("all");
      invalidateCache(["accounts", "net-worth:"]);
      triggerRefresh();
      pushToast(propertyOnly && isLiability ? "Loan added. Open Value & history on your asset to link it." : `Created manual account ${trimmedName}`);
    } catch (err) {
      setAcctModalError(err instanceof Error ? err.message : "Failed to create account");
    } finally {
      setSavingAcct(false);
    }
  };

  const renderGroup = (title: string, items: Account[], totalCents: number, emptyDesc: string) => (
    <div className="card" style={{ padding: 0, overflow: "hidden" }}>
      <div className="card-header" style={{ padding: "14px 16px 10px", marginBottom: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <h2 className="card-title">{title}</h2>
          <span className="badge chip-shared tabular-nums">{items.length}</span>
        </div>
        <span style={{ fontWeight: 600 }}>
          <MoneyCell cents={totalCents} />
        </span>
      </div>

      {items.length === 0 ? (
        <div style={{ padding: "0 16px 16px" }}>
          <div className="empty-state" style={{ padding: "20px 14px" }}>
            <div className="empty-state-title">No {title.toLowerCase()} accounts yet</div>
            <div className="empty-state-desc">{emptyDesc}</div>
            <div className="empty-state-actions">
              <button
                type="button"
                className="btn btn-sm"
                disabled={!isWritable}
                onClick={() => setManualAccountModalOpen(true)}
              >
                <Icon name="plus" size={12} /> Create Manual Account
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table className="data-table">
            <thead>
              <tr>
                <th>Account</th>
                <th>Institution</th>
                <th>Type</th>
                <th>Visibility</th>
                <th className="num">Balance</th>
                <th className="num">Actions</th>
              </tr>
            </thead>
            <tbody>
              {items.map((a) => {
                const isEditing = editingBalanceId === a.id;
                const isEditingName = editingNameId === a.id;
                const isConfirmDelete = confirmDeleteAcctId === a.id;
                return (
                  <tr key={a.id} style={{ opacity: a.is_hidden ? 0.58 : 1 }}>
                    <td>
                      <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
                        <AccountTypeTile accountType={a.account_type} size="md" />
                        <div style={{ minWidth: 0 }}>
                          {isEditingName ? (
                            <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
                              <input
                                type="text"
                                className="input"
                                style={{ width: 190, padding: "3px 7px", fontSize: 12.5 }}
                                value={editingNameVal}
                                maxLength={120}
                                onChange={(e) => setEditingNameVal(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" && !savingName) void saveNameEdit(a);
                                  if (e.key === "Escape") setEditingNameId(null);
                                }}
                                aria-label={`Rename ${a.name}`}
                                autoFocus
                              />
                              <button
                                type="button"
                                className="btn btn-sm btn-primary"
                                onClick={() => void saveNameEdit(a)}
                                disabled={savingName || !editingNameVal.trim()}
                              >
                                Save
                              </button>
                              {a.is_name_custom && a.provider_name && (
                                <button
                                  type="button"
                                  className="btn btn-sm btn-ghost"
                                  onClick={() => void resetAccountName(a)}
                                  disabled={savingName}
                                  title={`Restore bank name: ${a.provider_name}`}
                                >
                                  Reset
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                onClick={() => setEditingNameId(null)}
                                disabled={savingName}
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                              <button
                                type="button"
                                className="acct-name-link"
                                onClick={() => {
                                  const clean = a.name.replace(/"/g, "");
                                  const q = clean.includes(" ") ? `account:"${clean}"` : `account:${clean}`;
                                  navigateToTransactions(q, "all");
                                }}
                                title="Filter ledger by this account"
                              >
                                {a.name}
                              </button>
                              <button
                                type="button"
                                className="btn btn-ghost btn-icon"
                                style={{ width: 22, height: 22, padding: 0 }}
                                onClick={() => startNameEdit(a)}
                                title="Rename account"
                                aria-label={`Rename account ${a.name}`}
                              >
                                <Icon name="edit" size={11} />
                              </button>
                              {a.is_manual && (
                                <span className="pill-badge tone-neutral" style={{ fontSize: 10 }}>
                                  Manual
                                </span>
                              )}
                              {a.is_hidden && (
                                <span className="pill-badge tone-amber" style={{ fontSize: 10 }}>
                                  Hidden
                                </span>
                              )}
                            </div>
                          )}
                          {(a.mask || (a.is_name_custom && a.provider_name && a.provider_name !== a.name)) && (
                            <div style={{ fontSize: 11, color: "var(--text-muted)", display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                              {a.mask && <span className="mono">•••• {a.mask}</span>}
                              {a.is_name_custom && a.provider_name && a.provider_name !== a.name && (
                                <span title={`Original bank name: ${a.provider_name}`}>
                                  Bank: {a.provider_name}
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    </td>
                    <td style={{ color: "var(--text-secondary)" }}>{a.institution_name}</td>
                    <td>
                      <select
                        className="badge chip-shared"
                        aria-label={`Account type for ${a.name}`}
                        value={a.account_type}
                        disabled={!isWritable || savingTypeId === a.id || acceptingAllTypes}
                        onChange={(e) =>
                          void handleChangeAccountType(a, e.target.value as AccountType)
                        }
                        style={{
                          cursor: isWritable ? "pointer" : "default",
                          border: "1px solid var(--border-hairline)",
                          padding: "2px 6px",
                          fontSize: 11.5,
                          fontWeight: 500,
                          borderRadius: 999,
                          background: "var(--bg-well)",
                          color: "var(--text-primary)",
                        }}
                        title="Change account type"
                      >
                        {INLINE_ACCOUNT_TYPE_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td>
                      <button
                        type="button"
                        className={`badge ${a.visibility === "private" ? "chip-private" : "chip-shared"}`}
                        style={{ border: "none", cursor: "pointer" }}
                        onClick={() => void toggleVisibility(a)}
                        title="Toggle Shared / Private household visibility"
                      >
                        <Icon name={a.visibility === "private" ? "lock" : "users"} size={11} />
                        <span>{a.visibility === "private" ? "Private" : "Shared"}</span>
                      </button>
                    </td>
                    <td className="num" style={{ fontWeight: 600 }}>
                      {isEditing ? (
                        <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                          <input
                            type="text"
                            inputMode="decimal"
                            className="input tabular-nums"
                            style={{ width: 108, padding: "3px 6px", textAlign: "right", fontSize: 12 }}
                            value={editingBalanceVal}
                            onChange={(e) => setEditingBalanceVal(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && !savingBalance) void saveBalanceEdit(a);
                              if (e.key === "Escape") setEditingBalanceId(null);
                            }}
                            aria-label={`Balance for ${a.name}`}
                            autoFocus
                          />
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            onClick={() => void saveBalanceEdit(a)}
                            disabled={savingBalance}
                          >
                            Save
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            onClick={() => setEditingBalanceId(null)}
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <MoneyCell cents={a.current_balance_cents} />
                      )}
                    </td>
                    <td className="num">
                      {isConfirmDelete ? (
                        <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            onClick={() => void handleDeleteAccount(a)}
                          >
                            Delete
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            onClick={() => setConfirmDeleteAcctId(null)}
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => startBalanceEdit(a)}
                            title="Update balance"
                            aria-label={`Edit balance for ${a.name}`}
                          >
                            <Icon name="edit" size={12} />
                            <span>Balance</span>
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost btn-icon"
                            onClick={() => void toggleHidden(a)}
                            title={a.is_hidden ? "Unhide account" : "Hide account"}
                            aria-label={a.is_hidden ? `Unhide ${a.name}` : `Hide ${a.name}`}
                          >
                            <Icon name={a.is_hidden ? "eye" : "eye-off"} size={13} />
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost btn-icon"
                            onClick={() => {
                              setEditingBalanceId(null);
                              setConfirmDeleteAcctId(a.id);
                            }}
                            title="Delete account"
                            aria-label={`Delete ${a.name}`}
                          >
                            <Icon name="trash" size={13} />
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {/* Balance Sheet Summary Header */}
      <div className="overview-heading-row" style={{ marginBottom: 0 }}>
        <div>
          <h1 className="overview-title">{propertyOnly ? "Property & vehicles" : "Balance Sheet Summary"}</h1>
          <p className="overview-subtitle">
            {propertyOnly ? <>Household net worth <MoneyCell cents={netWorthCents} /></> :
              <>Net Worth across {activeAccounts.length} active {activeAccounts.length === 1 ? "account" : "accounts"}</>}
          </p>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          {accountBucketFilter !== "all" && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setAccountBucketFilter("all")}
            >
              {propertyOnly ? "All accounts" : <>
                <span>Filter: {accountBucketFilter === "banking" ? "Cards & Bank" : accountBucketFilter === "savings" ? "Savings" : "Investments"}</span>
                <Icon name="x" size={11} />
              </>}
            </button>
          )}
          {hiddenCount > 0 && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setShowHidden((s) => !s)}
            >
              <Icon name={showHidden ? "eye-off" : "eye"} size={12} />
              {showHidden ? "Hide" : "Show"} Hidden ({hiddenCount})
            </button>
          )}
          {!propertyOnly && activeAccounts.length > 0 && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={!isWritable || checkingAccountTypes || acceptingAllTypes}
              onClick={() => void handleCheckAccountTypes()}
              title="Use the Decision API to check for misclassified account types"
            >
              <Icon name="sparkles" size={12} />{" "}
              {checkingAccountTypes ? "Checking Types…" : "Check Account Types"}
            </button>
          )}
          <button className={propertyOnly ? "btn btn-sm btn-primary" : "btn btn-sm"} disabled={!isWritable} onClick={showNewAsset}>
            <Icon name="plus" size={13} /> Add asset
          </button>
          <button
            type="button"
            className={propertyOnly ? "btn btn-sm" : "btn btn-primary btn-sm"}
            disabled={!isWritable}
            onClick={() => {
              if (propertyOnly) setAcctType("loan");
              setManualAccountModalOpen(true);
            }}
          >
            <Icon name="plus" size={12} /> {propertyOnly ? "Add loan" : "Add Manual Account"}
          </button>
        </div>
      </div>

      {!propertyOnly && typeSuggestions.length > 0 && (
        <div
          className="surface-card"
          data-testid="account-type-suggestions-banner"
          style={{
            padding: "12px 16px",
            borderColor: "var(--accent)",
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <Icon name="sparkles" size={14} />
              <strong style={{ fontSize: 13 }}>
                {typeSuggestions.length} account type{" "}
                {typeSuggestions.length === 1 ? "change" : "changes"} suggested by Decision API
              </strong>
              {typeSuggestionsProvider && (
                <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                  via {typeSuggestionsProvider}
                </span>
              )}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                disabled={acceptingAllTypes || Boolean(savingTypeId)}
                onClick={() => setTypeSuggestions([])}
              >
                Discard All
              </button>
              {typeSuggestions.length >= 2 && (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={acceptingAllTypes || Boolean(savingTypeId)}
                  onClick={() => void handleAcceptAllTypeSuggestions()}
                >
                  {acceptingAllTypes
                    ? "Applying…"
                    : `Accept All (${typeSuggestions.length})`}
                </button>
              )}
            </div>
          </div>
          {typeSuggestions.map((sug) => {
            const isSaving = savingTypeId === sug.account_id;
            const pct = Math.round(sug.confidence * 100);
            return (
              <div
                key={sug.account_id}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                  flexWrap: "wrap",
                  padding: "8px 10px",
                  borderRadius: 8,
                  background: "var(--surface-1)",
                  border: "1px solid var(--border-subtle)",
                  fontSize: 12,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <strong>{sug.account_name}</strong>
                  <span style={{ color: "var(--text-muted)" }}>({sug.institution_name})</span>
                  <span className="badge chip-shared">
                    {formatAccountTypeLabel(sug.current_type)}
                  </span>
                  <span style={{ color: "var(--text-muted)" }}>→</span>
                  <span className="pill-badge tone-green">
                    {formatAccountTypeLabel(sug.suggested_type)}
                  </span>
                  <span className="tabular-nums" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                    {pct}%
                  </span>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    disabled={isSaving || acceptingAllTypes}
                    onClick={() => handleDismissTypeSuggestion(sug.account_id)}
                  >
                    Discard
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={isSaving || acceptingAllTypes}
                    onClick={() => void handleAcceptTypeSuggestion(sug)}
                  >
                    {isSaving ? "Saving…" : "Accept"}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {!propertyOnly && duplicateSuggestions.length > 0 && (
        <div
          className="surface-card"
          data-testid="duplicate-accounts-banner"
          style={{
            padding: "12px 16px",
            borderColor: "var(--accent)",
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Icon name="wallet" size={14} />
              <strong style={{ fontSize: 13 }}>
                {duplicateSuggestions.length} existing duplicate account{duplicateSuggestions.length === 1 ? "" : "s"} detected across bank feeds
              </strong>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                Pick which account to keep, merge &amp; stop future duplicates, or hide one
              </span>
              {duplicateSuggestions.filter((s) => resolveDupDirection(s).blockers.length === 0).length >= 2 && (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={mergingAllDups || Boolean(mergingDupId)}
                  onClick={() => void handleMergeAllReadyDuplicates()}
                >
                  {mergingAllDups
                    ? "Deduplicating…"
                    : `Merge All Ready (${duplicateSuggestions.filter((s) => resolveDupDirection(s).blockers.length === 0).length})`}
                </button>
              )}
            </div>
          </div>
          {duplicateSuggestions.map((sug) => {
            const dir = resolveDupDirection(sug);
            const hasBlockers = dir.blockers.length > 0;
            const canKeepPrimary = hasBlockers && dir.keepPrimaryBlockers.length === 0;
            const displayBlockers = hasBlockers
              ? Array.from(new Set([...dir.blockers, ...dir.keepPrimaryBlockers]))
              : [];
            const distinctInst =
              dir.primaryInst &&
              dir.duplicateInst &&
              dir.primaryInst.trim().toLowerCase() !== dir.duplicateInst.trim().toLowerCase();
            return (
              <div
                key={dir.pairKey}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                  padding: "8px 10px",
                  borderRadius: 8,
                  background: "var(--surface-1)",
                  border: "1px solid var(--border-subtle)",
                  fontSize: 12,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
                  <div>
                    <strong>{dir.duplicateName}</strong>
                    {distinctInst && (
                      <span style={{ color: "var(--text-muted)" }}> ({dir.duplicateInst})</span>
                    )}{" "}
                    → keep <strong>{dir.primaryName}</strong>
                    {distinctInst && (
                      <span style={{ color: "var(--text-muted)" }}> ({dir.primaryInst})</span>
                    )}
                    <span style={{ color: "var(--text-muted)", marginLeft: 8 }}>
                      {!distinctInst ? sug.institution_name : ""}
                      {sug.mask ? ` ••••${sug.mask}` : ""} · matched by {sug.match_reason}
                    </span>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    {sug.swap_merge_revision && (
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        style={{ fontSize: 11.5, padding: "4px 8px" }}
                        disabled={mergingAllDups || mergingDupId === dir.duplicateId}
                        onClick={() =>
                          setSwappedDupPairs((prev) => ({
                            ...prev,
                            [dir.pairKey]: !prev[dir.pairKey],
                          }))
                        }
                      >
                        Swap Winner
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ fontSize: 11.5, padding: "4px 8px" }}
                      disabled={mergingAllDups || hidingDupId === dir.duplicateId || mergingDupId === dir.duplicateId}
                      onClick={() => void handleHideDuplicate(sug)}
                    >
                      {hidingDupId === dir.duplicateId ? "Hiding…" : "Hide Duplicate"}
                    </button>
                    {canKeepPrimary ? (
                      <button
                        type="button"
                        className="btn btn-danger"
                        style={{ fontSize: 12, padding: "4px 10px" }}
                        disabled={mergingAllDups || hidingDupId === dir.duplicateId || mergingDupId === dir.duplicateId}
                        onClick={() => openKeepPrimaryModal(sug)}
                      >
                        {mergingDupId === dir.duplicateId
                          ? "Discarding…"
                          : "Keep Winner & Discard Duplicate"}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-primary"
                        style={{ fontSize: 12, padding: "4px 10px" }}
                        disabled={hasBlockers || mergingAllDups || mergingDupId === dir.duplicateId}
                        onClick={() => void handleMergeDuplicate(sug)}
                      >
                        {mergingDupId === dir.duplicateId
                          ? "Merging…"
                          : hasBlockers
                            ? "Resolve Conflicts First"
                            : "Merge & Deduplicate"}
                      </button>
                    )}
                  </div>
                </div>
                {displayBlockers.length > 0 && (
                  <div style={{ fontSize: 11, color: "var(--red)" }}>
                    {displayBlockers.join(" ")}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {!propertyOnly && <div className="kpi-hero-grid" style={{ marginBottom: 0 }}>
        <div className="kpi-hero-card" style={{ padding: "16px 18px" }}>
          <div className="kpi-hero-head">
            <span className="kpi-hero-label">
              <span className="kpi-hero-icon tone-orange" aria-hidden="true">
                <Icon name="wallet" size={12} />
              </span>
              <span>Net Worth</span>
            </span>
            <span className="pill-badge tone-neutral tabular-nums">{activeAccounts.length} active</span>
          </div>
          <div className="kpi-hero-figure" style={{ fontSize: 28 }}>
            <MoneyCell cents={netWorthCents} />
          </div>
          <div
            className={`proportion-bar ${privacyBlur ? "privacy-blur" : ""}`}
            role="img"
            aria-label={
              privacyBlur
                ? "Asset vs liability split hidden by Privacy Blur"
                : `Assets ${assetsPct}% vs Liabilities ${liabilitiesPct}%`
            }
          >
            <div className="proportion-bar-assets" style={{ width: `${assetsPct}%` }} />
            <div className="proportion-bar-liabilities" style={{ width: `${liabilitiesPct}%` }} />
          </div>
        </div>

        <div className="kpi-hero-card" style={{ padding: "16px 18px" }}>
          <div className="kpi-hero-head">
            <span className="kpi-hero-label">
              <span className="kpi-hero-icon tone-green" aria-hidden="true">
                <Icon name="trending-up" size={12} />
              </span>
              <span>Total Assets</span>
            </span>
            <span className={`pill-badge tone-green tabular-nums ${privacyBlur ? "privacy-blur" : ""}`}>
              {privacyBlur ? "••%" : `${assetsPct}%`}
            </span>
          </div>
          <div className="kpi-hero-figure" style={{ fontSize: 28, color: "var(--green)" }}>
            <MoneyCell cents={totalAssets} />
          </div>
          <div className="kpi-hero-sub">
            {activeAccounts.filter((a) => !LIABILITY_TYPES.has(a.account_type)).length} active
          </div>
        </div>

        <div className="kpi-hero-card" style={{ padding: "16px 18px" }}>
          <div className="kpi-hero-head">
            <span className="kpi-hero-label">
              <span className="kpi-hero-icon tone-blue" aria-hidden="true">
                <Icon name="credit-card" size={12} />
              </span>
              <span>Total Liabilities</span>
            </span>
            <span className={`pill-badge tone-neutral tabular-nums ${privacyBlur ? "privacy-blur" : ""}`}>
              {privacyBlur ? "••%" : `${liabilitiesPct}%`}
            </span>
          </div>
          <div className="kpi-hero-figure" style={{ fontSize: 28 }}>
            <MoneyCell cents={totalLiabilities} />
          </div>
          <div className="kpi-hero-sub">
            {activeAccounts.filter((a) => LIABILITY_TYPES.has(a.account_type)).length} active
          </div>
        </div>
      </div>}

      {(propertyOnly || accountBucketFilter === "all") && <AssetSection accounts={activeAccounts} index={assetIndex}
        open={setAssetTarget} hide={toggleHidden} remove={handleDeleteAccount} dedicated={propertyOnly} />}

      {!propertyOnly && <>
      {/* Connection Health Dashboard */}
      <div className="card" ref={healthPanel} role="region" aria-label="Connection health" tabIndex={-1} style={{ scrollMarginTop: 16 }}>
        <div className="card-header">
          <div>
            <h2 className="card-title">Connection Health Dashboard</h2>
            <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
              Strictly read-only feeds · Encrypted locally inside your Hearth Vault
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            {syncSettings && (
              <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11, color: "var(--text-muted)" }}>
                <span>Auto-sync</span>
                <select
                  className="select"
                  aria-label="Auto-sync schedule"
                  style={{ fontSize: 11, padding: "4px 8px", minHeight: 28 }}
                  value={syncSettings.enabled ? String(syncSettings.interval_minutes) : "off"}
                  onChange={(e) => void handleAutoSyncChange(e.target.value)}
                  disabled={savingSyncSettings}
                >
                  <option value="off">Off</option>
                  <option value="60">Every 1h</option>
                  <option value="360">Every 6h</option>
                  <option value="720">Every 12h</option>
                  <option value="1440">Daily</option>
                </select>
              </label>
            )}
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void simulateSync()}
              disabled={connections.length === 0}
            >
              <Icon name="refresh" size={12} /> Sync All
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!isWritable}
              onClick={() => {
                setReplaceSimpleFinConn(null);
                setConnModalInitialStep("picker");
                setConnectionModalOpen(true);
              }}
            >
              <Icon name="plus" size={12} /> Add Connection
            </button>
          </div>
        </div>

        {connections.length === 0 ? (
          <div className="empty-state" style={{ padding: "22px 16px" }}>
            <div className="empty-state-icon">
              <Icon name="refresh" size={16} />
            </div>
            <div className="empty-state-title">No bank connections configured</div>
            <div className="empty-state-desc">
              Connect Chase, Wells Fargo, Fidelity, or 12,000+ other institutions through your Privacy Vault — strictly read-only and encrypted at rest.
            </div>
            <div className="empty-state-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!isWritable}
                onClick={() => {
                  setConnModalInitialStep("picker");
                  setConnectionModalOpen(true);
                }}
              >
                <Icon name="plus" size={12} /> Connect Bank Feed
              </button>
            </div>
          </div>
        ) : (
          <div className="grid-3">
            {connections.map((c) => {
              const isRemote = c.connector_kind !== "manual" && c.connector_kind !== "import";
              const isBusy = busyConnId === c.id;
              const linkedCount = accountCountByConn.get(c.id) ?? 0;
              const dedupLinks = (Array.isArray(connLinks[c.id]) ? connLinks[c.id] : []).filter((l) => l.action === "linked");
              const linksExpanded = expandedLinksConnId === c.id;
              const needsReconnect = c.status === "needs_reauth";
              return (
                <div
                  key={c.id}
                  style={{
                    padding: 12,
                    borderRadius: "var(--radius-md)",
                    background: "var(--bg-canvas)",
                    border: "1px solid var(--border-hairline)",
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "space-between",
                    gap: 10,
                  }}
                >
                  <div>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                      <span style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, fontSize: 12, minWidth: 0 }}>
                        <span className={`status-dot ${c.status}`} />
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {c.display_name}
                        </span>
                      </span>
                      <span className="badge chip-shared" style={{ textTransform: "uppercase", fontSize: 10, flexShrink: 0 }}>
                        {formatConnectorBadge(c)}
                      </span>
                    </div>
                    <div
                      style={{ fontSize: 11, color: c.last_error ? "var(--amber)" : "var(--text-muted)", marginTop: 6 }}
                      title={c.last_sync_at ?? undefined}
                    >
                      {c.last_error
                        ? c.last_error
                        : `Synced ${formatRelativeSync(c.last_sync_at)}${linkedCount > 0 ? ` · ${linkedCount} ${linkedCount === 1 ? "account" : "accounts"}` : ""}`}
                    </div>
                    {dedupLinks.length > 0 && (
                      <div style={{ marginTop: 6 }}>
                        <button
                          type="button"
                          className="pill-badge tone-green"
                          style={{ border: "none", cursor: "pointer", fontSize: 10.5 }}
                          onClick={() => setExpandedLinksConnId(linksExpanded ? null : c.id)}
                          aria-expanded={linksExpanded}
                        >
                          {dedupLinks.length} joint {dedupLinks.length === 1 ? "account" : "accounts"} deduplicated
                        </button>
                        {linksExpanded && (
                          <div
                            style={{
                              marginTop: 6,
                              padding: "8px 10px",
                              borderRadius: "var(--radius-sm)",
                              background: "var(--bg-well)",
                              border: "1px solid var(--border-hairline)",
                              display: "flex",
                              flexDirection: "column",
                              gap: 6,
                              fontSize: 11.5,
                            }}
                          >
                            {dedupLinks.map((link) => (
                              <div
                                key={link.external_id}
                                style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}
                              >
                                <div style={{ minWidth: 0 }}>
                                  <div style={{ fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                    {link.source_name ?? link.external_id}
                                    {link.source_mask ? ` •••• ${link.source_mask}` : ""}
                                  </div>
                                  <div style={{ color: "var(--text-muted)", fontSize: 11 }}>
                                    Linked to {link.linked_account_name ?? "household account"}
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  className="btn btn-sm btn-ghost"
                                  disabled={isBusy}
                                  onClick={() => void handleSeparateLink(c, link)}
                                  title="Stop deduplicating and sync as a separate account on next sync"
                                >
                                  Separate
                                </button>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, flexWrap: "wrap" }}>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      {isRemote && needsReconnect && (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() => void handleReconnect(c)}
                          disabled={isBusy}
                        >
                          <Icon name="refresh" size={11} /> Reconnect
                        </button>
                      )}
                      {isRemote && !needsReconnect && (
                        <>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => void handleSyncOne(c)}
                            disabled={isBusy}
                          >
                            <Icon name="refresh" size={11} /> Sync Now
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            onClick={() => void handleCheckHealth(c)}
                            disabled={isBusy}
                          >
                            <Icon name="activity" size={11} /> Test Health
                          </button>
                          {c.connector_kind === "simplefin" && c.status === "error" && (
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost"
                              onClick={() => void handleReconnect(c)}
                              disabled={isBusy}
                            >
                              Update Token
                            </button>
                          )}
                        </>
                      )}
                    </div>

                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      onClick={() => openRemoveConnectionModal(c)}
                      disabled={isBusy}
                      aria-label={`Remove ${c.display_name}`}
                      title="Remove or purge bank feed"
                    >
                      <Icon name="trash" size={12} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {renderGroup(
        financialAssets.length === assets.length ? "Assets" : "Financial assets",
        financialAssets,
        financialAssets.reduce((s, a) => s + a.current_balance_cents, 0),
        "Add a checking, savings, investment or cash account to track financial assets.",
      )}
      {renderGroup(
        "Liabilities",
        liabilities,
        liabilities.reduce((s, a) => s + a.current_balance_cents, 0),
        "Add a credit card, loan, or mortgage to track balances alongside your assets.",
      )}

      </>}

      {/* Hidden Accounts Section — always discoverable whenever any account is hidden */}
      {hiddenAccounts.length > 0 && (
        <div
          className="card"
          data-testid="hidden-accounts-section"
          style={{ padding: 0, overflow: "hidden", background: "var(--bg-well)" }}
        >
          <div className="card-header" style={{ padding: "14px 16px", marginBottom: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <h2 className="card-title">Hidden Accounts</h2>
              <span className="pill-badge tone-amber tabular-nums">{hiddenAccounts.length}</span>
              <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                Excluded from Net Worth &amp; Cash Flow
              </span>
            </div>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setShowHidden((s) => !s)}
              aria-expanded={showHidden}
            >
              <Icon name={showHidden ? "eye-off" : "eye"} size={12} />
              <span>{showHidden ? "Collapse" : `Show Hidden (${hiddenAccounts.length})`}</span>
            </button>
          </div>

          {showHidden && (
            <div style={{ overflowX: "auto", background: "var(--bg-surface)", borderTop: "1px solid var(--border-hairline)" }}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Account</th>
                    <th>Institution</th>
                    <th>Type</th>
                    <th className="num">Balance</th>
                    <th className="num">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {hiddenAccounts.map((a) => {
                    const isConfirmDelete = confirmDeleteAcctId === a.id;
                    return (
                      <tr key={a.id} style={{ opacity: 0.78 }}>
                        <td>
                          <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
                            <AccountTypeTile accountType={a.account_type} size="md" />
                            <div style={{ minWidth: 0 }}>
                              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                <button
                                  type="button"
                                  className="acct-name-link"
                                  onClick={() => {
                                    const clean = a.name.replace(/"/g, "");
                                    const q = clean.includes(" ") ? `account:"${clean}"` : `account:${clean}`;
                                    navigateToTransactions(q, "all");
                                  }}
                                  title="Inspect transactions for this hidden account"
                                >
                                  {a.name}
                                </button>
                                <span className="pill-badge tone-amber" style={{ fontSize: 10 }}>
                                  Hidden
                                </span>
                              </div>
                              {a.mask && (
                                <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                                  •••• {a.mask}
                                </div>
                              )}
                            </div>
                          </div>
                        </td>
                        <td style={{ color: "var(--text-secondary)" }}>{a.institution_name}</td>
                        <td>
                          <span className="badge chip-shared" style={{ textTransform: "capitalize" }}>
                            {a.account_type}
                          </span>
                        </td>
                        <td className="num" style={{ fontWeight: 600 }}>
                          <MoneyCell cents={a.current_balance_cents} />
                        </td>
                        <td className="num">
                          {isConfirmDelete ? (
                            <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                              <button
                                type="button"
                                className="btn btn-sm btn-danger"
                                onClick={() => void handleDeleteAccount(a)}
                              >
                                Delete
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                onClick={() => setConfirmDeleteAcctId(null)}
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => void toggleHidden(a)}
                                aria-label={`Unhide ${a.name}`}
                              >
                                <Icon name="eye" size={12} />
                                <span>Unhide</span>
                              </button>
                              <button
                                type="button"
                                className="btn btn-ghost btn-icon"
                                onClick={() => {
                                  setEditingBalanceId(null);
                                  setConfirmDeleteAcctId(a.id);
                                }}
                                title="Delete account"
                                aria-label={`Delete ${a.name}`}
                              >
                                <Icon name="trash" size={13} />
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {assetTarget && <AssetDialog key={assetTarget === "new" ? "new" : assetTarget.id} target={assetTarget}
        accounts={accounts} openExisting={setAssetTarget} close={() => setAssetTarget(null)}
        saved={(account) => {
          setAssetTarget(null);
          bumpDomainEpoch("accounts");
          invalidateCache(["accounts", "net-worth:", "cash-flow:", "spend-pulse:"]);
          setAccounts((existing) => [...existing.filter((a) => a.id !== account.id), account]);
          setAccountBucketFilter("property");
          triggerRefresh();
          pushToast("Saved " + account.name);
        }} />}

      {/* Add Manual Account Modal */}
      {manualAccountModalOpen && (
        <div
          className="overlay-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Add Manual Account"
          onClick={closeManualModal}
        >
          <div
            className="glass-panel"
            style={{ padding: 18, maxWidth: 460, maxHeight: "88vh", overflowY: "auto" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="card-header" style={{ marginBottom: 14 }}>
              <div>
                <h2 className="card-title">Add Manual Account</h2>
                <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 2 }}>
                  Track cash, investments or offline loans locally
                </div>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-icon"
                onClick={closeManualModal}
                aria-label="Close manual account modal"
              >
                <Icon name="x" size={14} />
              </button>
            </div>

            <button type="button" className="btn btn-sm" style={{ marginBottom: 16 }}
              onClick={() => { closeManualModal(); showNewAsset(); }}>
              <Icon name="home" size={14} /> Track a home, vehicle or other asset
            </button>

            {acctModalError && (
              <div className="auth-alert" role="alert" style={{ marginBottom: 12 }}>
                {acctModalError}
              </div>
            )}

            <form onSubmit={(e) => void handleAddManualAccount(e)} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                <span className="section-label">Account Name</span>
                <input
                  type="text"
                  className="input"
                  placeholder="e.g., Emergency High-Yield Savings"
                  value={acctName}
                  onChange={(e) => setAcctName(e.target.value)}
                  autoFocus
                  required
                />
              </label>

              <div className="grid-2" style={{ gap: 10 }}>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span className="section-label">Institution</span>
                  <input
                    type="text"
                    className="input"
                    placeholder="e.g., Ally Bank or Manual"
                    value={acctInstitution}
                    onChange={(e) => setAcctInstitution(e.target.value)}
                    required
                  />
                </label>

                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span className="section-label">Account Type</span>
                  <select
                    className="select"
                    value={acctType}
                    onChange={(e) => setAcctType(e.target.value as AccountType)}
                  >
                    {ACCOUNT_TYPES.map((t) => (
                      <option key={t.value} value={t.value}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="grid-2" style={{ gap: 10, alignItems: "end" }}>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span className="section-label">Starting Balance (USD)</span>
                  <input
                    type="number"
                    step="0.01"
                    className="input tabular-nums"
                    placeholder="5000.00"
                    value={acctBalanceStr}
                    onChange={(e) => setAcctBalanceStr(e.target.value)}
                    required
                  />
                </label>

                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  <span className="section-label">Household Visibility</span>
                  <div className="segmented" role="group" aria-label="Account visibility">
                    <button
                      type="button"
                      className={`segmented-btn ${acctVisibility === "shared" ? "active" : ""}`}
                      onClick={() => setAcctVisibility("shared")}
                    >
                      Shared
                    </button>
                    <button
                      type="button"
                      className={`segmented-btn ${acctVisibility === "private" ? "active" : ""}`}
                      onClick={() => setAcctVisibility("private")}
                    >
                      Private
                    </button>
                  </div>
                </div>
              </div>

              {LIABILITY_TYPES.has(acctType) && (
                <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                  Liability accounts are stored as negative balances in net worth calculations.
                </div>
              )}

              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
                <button type="button" className="btn" onClick={closeManualModal}>
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary" disabled={savingAcct}>
                  {savingAcct ? "Creating..." : "Create Account"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {removeConnTarget && (() => {
        const currentPreview =
          purgePreview && purgePreview.connection_id === removeConnTarget.id ? purgePreview : null;
        const purgeBlocked = Boolean(currentPreview?.purge_blocked_reason);
        const purgeReady = Boolean(currentPreview) && !loadingPurgePreview && !purgeBlocked;
        return (
        <div
          className="modal-backdrop"
          role="presentation"
          onClick={closeRemoveConnectionModal}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(0,0,0,0.55)",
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
            aria-labelledby="remove-connection-dialog-title"
            className="card"
            onClick={(e) => e.stopPropagation()}
            style={{ width: "100%", maxWidth: 480, boxShadow: "0 20px 60px rgba(0,0,0,0.45)" }}
          >
            <div className="card-header" style={{ marginBottom: 12 }}>
              <div>
                <h2 id="remove-connection-dialog-title" className="card-title">
                  Remove {removeConnTarget.display_name}
                </h2>
                <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
                  Choose whether to keep your accounts and historical transactions or permanently purge them.
                </div>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-icon"
                onClick={closeRemoveConnectionModal}
                disabled={removingConn}
                aria-label="Close remove feed dialog"
              >
                <Icon name="x" size={14} />
              </button>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <label
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  gap: 10,
                  padding: "10px 12px",
                  borderRadius: "var(--radius-md)",
                  border: `1px solid ${removeMode === "disconnect" ? "var(--accent)" : "var(--border-subtle)"}`,
                  background: removeMode === "disconnect" ? "var(--bg-well)" : "transparent",
                  cursor: "pointer",
                }}
              >
                <input
                  type="radio"
                  name="remove-connection-mode"
                  value="disconnect"
                  checked={removeMode === "disconnect"}
                  onChange={() => {
                    setRemoveMode("disconnect");
                    setPurgeAck(false);
                  }}
                  disabled={removingConn}
                  style={{ marginTop: 3 }}
                />
                <div style={{ fontSize: 13 }}>
                  <strong>Disconnect feed only</strong>
                  <div style={{ fontSize: 12, color: "var(--text-secondary)", marginTop: 2 }}>
                    Stops syncing and deletes feed credentials. Keeps all accounts and historical transactions (if another household feed tracks a joint account, it automatically takes over syncing).
                  </div>
                </div>
              </label>

              <label
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  gap: 10,
                  padding: "10px 12px",
                  borderRadius: "var(--radius-md)",
                  border: `1px solid ${removeMode === "purge" ? "var(--red)" : "var(--border-subtle)"}`,
                  background: removeMode === "purge" ? "var(--red-subtle, rgba(239,68,68,0.08))" : "transparent",
                  opacity: purgeBlocked ? 0.6 : 1,
                  cursor: purgeBlocked ? "not-allowed" : "pointer",
                }}
              >
                <input
                  type="radio"
                  name="remove-connection-mode"
                  value="purge"
                  checked={removeMode === "purge"}
                  onChange={() => setRemoveMode("purge")}
                  disabled={removingConn || purgeBlocked}
                  style={{ marginTop: 3 }}
                />
                <div style={{ fontSize: 13 }}>
                  <strong style={{ color: "var(--red)" }}>Disconnect &amp; purge accounts and historical transactions</strong>
                  <div style={{ fontSize: 12, color: "var(--text-secondary)", marginTop: 2 }}>
                    {loadingPurgePreview ? (
                      "Calculating affected accounts and transactions…"
                    ) : purgeBlocked ? (
                      currentPreview!.purge_blocked_reason
                    ) : currentPreview ? (
                      <>
                        Permanently deletes{" "}
                        <strong>{currentPreview.account_count}</strong>{" "}
                        {currentPreview.account_count === 1 ? "account" : "accounts"},{" "}
                        <strong>{currentPreview.transaction_count}</strong>{" "}
                        {currentPreview.transaction_count === 1 ? "transaction" : "transactions"},{" "}
                        {(currentPreview.recurring_series_count ?? 0) > 0 ? (
                          <>
                            <strong>{currentPreview.balance_count}</strong> balance{" "}
                            {currentPreview.balance_count === 1 ? "snapshot" : "snapshots"}, and{" "}
                            <strong>{currentPreview.recurring_series_count}</strong> recurring{" "}
                            {currentPreview.recurring_series_count === 1 ? "series" : "series"} synced by this feed.
                          </>
                        ) : (
                          <>
                            and <strong>{currentPreview.balance_count}</strong> balance{" "}
                            {currentPreview.balance_count === 1 ? "snapshot" : "snapshots"} synced by this feed.
                          </>
                        )}
                      </>
                    ) : (
                      <span>
                        {purgePreviewError ?? "Could not verify affected counts."}{" "}
                        <button
                          type="button"
                          className="migration-link"
                          onClick={(e) => {
                            e.preventDefault();
                            loadPurgePreviewFor(removeConnTarget);
                          }}
                        >
                          Retry
                        </button>
                      </span>
                    )}
                  </div>
                </div>
              </label>

              {currentPreview && currentPreview.linked_joint_account_count > 0 && (
                <div
                  style={{
                    fontSize: 12,
                    color: "var(--text-secondary)",
                    padding: "8px 10px",
                    borderRadius: "var(--radius-sm)",
                    background: "var(--bg-well)",
                    border: "1px solid var(--border-hairline)",
                  }}
                >
                  {currentPreview.linked_joint_account_count} deduplicated joint{" "}
                  {currentPreview.linked_joint_account_count === 1 ? "account" : "accounts"} synced by another household feed will remain untouched.
                </div>
              )}

              {currentPreview && (currentPreview.incoming_linked_feed_count ?? 0) > 0 && (
                <div
                  style={{
                    fontSize: 12,
                    color: "var(--text-secondary)",
                    padding: "8px 10px",
                    borderRadius: "var(--radius-sm)",
                    background: "var(--bg-well)",
                    border: "1px solid var(--border-hairline)",
                  }}
                >
                  {currentPreview.incoming_linked_feed_count} secondary{" "}
                  {currentPreview.incoming_linked_feed_count === 1 ? "link" : "links"} on other feeds pointing to these accounts will have{" "}
                  {currentPreview.incoming_linked_feed_count === 1 ? "its" : "their"} sync cursor reset and re-evaluated on next sync.
                </div>
              )}

              {removeMode === "purge" && purgeReady && (
                <label
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    gap: 8,
                    fontSize: 12.5,
                    color: "var(--red)",
                    padding: "8px 10px",
                    borderRadius: "var(--radius-sm)",
                    background: "var(--red-subtle, rgba(239,68,68,0.08))",
                    cursor: "pointer",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={purgeAck}
                    onChange={(e) => setPurgeAck(e.target.checked)}
                    disabled={removingConn}
                    style={{ marginTop: 2 }}
                  />
                  <span>
                    I understand this will permanently delete these accounts and all of their historical transactions and cannot be undone.
                  </span>
                </label>
              )}

              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 6 }}>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={closeRemoveConnectionModal}
                  disabled={removingConn}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={() => void confirmRemoveConnection()}
                  disabled={removingConn || (removeMode === "purge" && (!purgeAck || !purgeReady))}
                  data-testid="confirm-remove-connection-btn"
                >
                  {removingConn
                    ? removeMode === "purge"
                      ? "Purging…"
                      : "Disconnecting…"
                    : removeMode === "purge"
                      ? "Disconnect & Purge"
                      : "Disconnect Feed"}
                </button>
              </div>
            </div>
          </div>
        </div>
        );
      })()}

      {keepPrimaryTarget && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Keep winner and discard duplicate"
          data-testid="keep-primary-duplicate-modal"
          onClick={() => {
            if (!mergingDupId) setKeepPrimaryTarget(null);
          }}
        >
          <div
            className="glass-panel"
            style={{ padding: 20, maxWidth: 480, width: "100%", maxHeight: "88vh", overflowY: "auto" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="card-header" style={{ marginBottom: 12 }}>
              <div>
                <h2 className="card-title">Keep Winner &amp; Discard Duplicate</h2>
                <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 2 }}>
                  Keep your chosen account untouched and permanently remove the duplicate copy
                </div>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-icon"
                onClick={() => setKeepPrimaryTarget(null)}
                disabled={Boolean(mergingDupId)}
                aria-label="Close keep winner modal"
              >
                <Icon name="x" size={14} />
              </button>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div
                style={{
                  padding: "10px 12px",
                  borderRadius: "var(--radius-sm)",
                  background: "var(--bg-well)",
                  border: "1px solid var(--border-hairline)",
                  fontSize: 12.5,
                }}
              >
                <div style={{ fontSize: 11, fontWeight: 600, color: "var(--green, #16a34a)", textTransform: "uppercase", letterSpacing: "0.04em" }}>
                  Keep (Winner — stays untouched)
                </div>
                <div style={{ marginTop: 4, fontWeight: 600 }}>
                  {keepPrimaryTarget.primaryName}
                  {keepPrimaryTarget.primaryInst ? (
                    <span style={{ fontWeight: 400, color: "var(--text-muted)" }}>
                      {" "}({keepPrimaryTarget.primaryInst})
                    </span>
                  ) : null}
                </div>
                <div style={{ marginTop: 3, fontSize: 12, color: "var(--text-secondary)", display: "flex", gap: 10, flexWrap: "wrap" }}>
                  {keepPrimaryTarget.primaryBalanceCents !== undefined && (
                    <span>Balance: <MoneyCell cents={keepPrimaryTarget.primaryBalanceCents} /></span>
                  )}
                  {keepPrimaryTarget.primaryTxCount !== undefined && (
                    <span>
                      {keepPrimaryTarget.primaryTxCount}{" "}
                      {keepPrimaryTarget.primaryTxCount === 1 ? "transaction" : "transactions"}
                    </span>
                  )}
                </div>
              </div>

              <div
                style={{
                  padding: "10px 12px",
                  borderRadius: "var(--radius-sm)",
                  background: "var(--red-subtle, rgba(239,68,68,0.08))",
                  border: "1px solid var(--red)",
                  fontSize: 12.5,
                }}
              >
                <div style={{ fontSize: 11, fontWeight: 600, color: "var(--red)", textTransform: "uppercase", letterSpacing: "0.04em" }}>
                  Discard (Duplicate — permanently deleted)
                </div>
                <div style={{ marginTop: 4, fontWeight: 600 }}>
                  {keepPrimaryTarget.duplicateName}
                  {keepPrimaryTarget.duplicateInst ? (
                    <span style={{ fontWeight: 400, color: "var(--text-muted)" }}>
                      {" "}({keepPrimaryTarget.duplicateInst})
                    </span>
                  ) : null}
                </div>
                <div style={{ marginTop: 3, fontSize: 12, color: "var(--text-secondary)", display: "flex", gap: 10, flexWrap: "wrap" }}>
                  {keepPrimaryTarget.duplicateBalanceCents !== undefined && (
                    <span>Balance: <MoneyCell cents={keepPrimaryTarget.duplicateBalanceCents} /></span>
                  )}
                  {keepPrimaryTarget.duplicateTxCount !== undefined && (
                    <span>
                      {keepPrimaryTarget.duplicateTxCount}{" "}
                      {keepPrimaryTarget.duplicateTxCount === 1 ? "transaction" : "transactions"} will be deleted
                    </span>
                  )}
                </div>
                <div style={{ marginTop: 6, fontSize: 11.5, color: "var(--text-secondary)" }}>
                  Its bank feed account will be linked to the winner so future syncs will not recreate this duplicate.
                </div>
              </div>

              {keepPrimaryTarget.blockers.length > 0 && (
                <div
                  style={{
                    fontSize: 11.5,
                    color: "var(--text-secondary)",
                    padding: "8px 10px",
                    borderRadius: "var(--radius-sm)",
                    background: "var(--bg-well)",
                    border: "1px solid var(--border-hairline)",
                  }}
                >
                  <strong>Why automatic merge was blocked:</strong>{" "}
                  {keepPrimaryTarget.blockers.join(" ")}
                </div>
              )}

              <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                Want to keep the other account instead? Cancel and click <strong>Swap Winner</strong> first.
              </div>

              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => setKeepPrimaryTarget(null)}
                  disabled={Boolean(mergingDupId)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={() => void confirmKeepPrimaryDuplicate()}
                  disabled={Boolean(mergingDupId)}
                  data-testid="confirm-keep-primary-duplicate-btn"
                >
                  {mergingDupId ? "Discarding…" : "Discard Duplicate & Keep Winner"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <ConnectAccountModal
        open={connectionModalOpen}
        onClose={() => {
          setReplaceSimpleFinConn(null);
          closeConnModal();
        }}
        onOpenManualAccount={() => setManualAccountModalOpen(true)}
        onOpenAsset={showNewAsset}
        onConnected={triggerRefresh}
        initialStep={connModalInitialStep}
        replaceConnectionId={replaceSimpleFinConn?.id}
        initialLabel={replaceSimpleFinConn?.name}
      />
    </div>
  );
};
