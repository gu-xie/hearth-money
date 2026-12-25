import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, isUsingDemoAdapter, requestDemoReset, setDemoAdapterMode } from "../contracts/api";
import type {
  CloudHouseholdSummary,
  EntitlementSummary,
  MockConnectorMode,
  RouteId,
  SandboxStatus,
  User,
  VaultListResponse,
} from "../contracts/types";
import { readPendingPairCode } from "../utils/pairing";
import { readPendingPlaidOAuth } from "../utils/plaidLink";
import {
  CACHE_KEYS,
  clearDataCache,
  dedupeFetch,
  getDomainEpoch,
  invalidateCache,
  setCached,
  shouldSuppressSseEcho,
  waitForPendingMutations,
  withSuppressedSseEcho,
} from "./dataCache";

export type VaultConnectionPhase = "idle" | "connecting" | "online" | "offline";

export interface VaultUpdateProgress {
  phase: "idle" | "requesting" | "updating" | "completed" | "error";
  targetVersion: string | null;
  message: string | null;
  error: string | null;
}

const IDLE_VAULT_UPDATE: VaultUpdateProgress = {
  phase: "idle",
  targetVersion: null,
  message: null,
  error: null,
};

export interface ToastItem {
  id: string;
  message: string;
  canUndo?: boolean;
}

export interface TransactionSearchSeed {
  query: string;
  mode: "triage" | "all";
  nonce: number;
}

const VALID_ROUTES = new Set<RouteId>([
  "dashboard",
  "transactions",
  "spend-pulse",
  "accounts",
  "rules",
  "reports",
  "recurring",
  "import",
  "settings",
  "vault",
  "admin",
]);

const THEME_STORAGE_KEY = "hearth_theme";

function parseHashRoute(hash: string): RouteId | null {
  const cleaned = hash.replace(/^#\/?/, "").split("?")[0]?.trim() ?? "";
  if (cleaned === "vault/pair") {
    return "vault";
  }
  if (VALID_ROUTES.has(cleaned as RouteId)) {
    return cleaned as RouteId;
  }
  return null;
}

export type ThemeMode = "dark" | "light";
export type ThemePreference = "system" | ThemeMode;
export type AccountBucketFilter = "all" | "banking" | "savings" | "investments" | "property";

const PRIVACY_BLUR_STORAGE_KEY = "hearth_privacy_blur";
const INTERACTIVE_DEMO_STORAGE_KEY = "hearth_interactive_demo";

function readStoredPrivacyBlur(): boolean {
  try {
    return window.sessionStorage.getItem(PRIVACY_BLUR_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function readStoredInteractiveDemo(): boolean {
  try {
    return window.sessionStorage.getItem(INTERACTIVE_DEMO_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function readSystemTheme(): ThemeMode {
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "dark";
}

function readStoredThemePreference(): ThemePreference {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "light" || saved === "dark" || saved === "system") {
      return saved;
    }
  } catch {
    // Ignore storage access failures in restricted environments
  }
  return "system";
}

interface AppContextValue {
  route: RouteId;
  setRoute: (r: RouteId) => void;
  theme: ThemeMode;
  themePreference: ThemePreference;
  setThemePreference: (pref: ThemePreference) => void;
  toggleTheme: () => void;
  privacyBlur: boolean;
  togglePrivacyBlur: () => void;
  currentUser: User | null;
  edition: "self_hosted" | "saas";
  authMode: "password" | "google_oauth";
  entitlement: EntitlementSummary | null;
  cloudHousehold: CloudHouseholdSummary | null;
  demoMode: boolean;
  interactiveDemo: boolean;
  enterInteractiveDemo: () => void;
  exitInteractiveDemo: () => void;
  authLoading: boolean;
  authInitialized: boolean;
  isWritable: boolean;
  setupRequired: boolean;
  authError: string | null;
  users: User[];
  unreviewedCount: number;
  adjustUnreviewedCount: (delta: number) => void;
  setUnreviewedCountExact: (count: number) => void;
  refreshTick: number;
  triggerRefresh: () => void;
  refreshHouseholdMeta: () => void;
  setupAdmin: (input: { email: string; display_name: string; password: string }) => Promise<User>;
  login: (input: { email: string; password: string }) => Promise<User>;
  logout: () => Promise<void>;
  switchUser: (userId: string) => Promise<void>;
  simulateSync: () => Promise<void>;
  simulateFlaky: (input?: { connection_id?: string; mode?: MockConnectorMode }) => Promise<void>;
  resetDemo: () => Promise<void>;
  sandboxStatus: SandboxStatus | null;
  sandboxBusy: boolean;
  loadSampleData: () => Promise<void>;
  clearSampleData: () => Promise<void>;
  transactionSearchSeed: TransactionSearchSeed | null;
  transactionsMode: "triage" | "all";
  setTransactionsMode: (mode: "triage" | "all") => void;
  navigateToTransactions: (query?: string, mode?: "triage" | "all") => void;
  consumeTransactionSearchSeed: () => void;
  accountBucketFilter: AccountBucketFilter;
  setAccountBucketFilter: (bucket: AccountBucketFilter) => void;
  navigateToAccounts: (bucket?: AccountBucketFilter) => void;
  newTxModalOpen: boolean;
  setNewTxModalOpen: (open: boolean) => void;
  askHearthOpen: boolean;
  setAskHearthOpen: (open: boolean) => void;
  askHearthSeed: { prompt: string; nonce: number } | null;
  openAskHearth: (prompt?: string) => void;
  consumeAskHearthSeed: () => void;
  ruleDraftSeed: { prompt: string; nonce: number } | null;
  navigateToRulesDraft: (prompt: string) => void;
  consumeRuleDraftSeed: () => void;
  manualAccountModalOpen: boolean;
  setManualAccountModalOpen: (open: boolean) => void;
  openManualAccountModal: () => void;
  pendingMonarchFiles: React.MutableRefObject<File[] | null>;
  pendingNetWorthHistory: React.MutableRefObject<boolean>;
  pendingConnectionHealth: React.MutableRefObject<boolean>;
  setNavigationGuard: (guard: ((proceed: () => void) => boolean) | null) => void;
  connectionModalOpen: boolean;
  setConnectionModalOpen: (open: boolean) => void;
  openConnectionModal: () => void;
  toasts: ToastItem[];
  pushToast: (message: string, canUndo?: boolean) => void;
  dismissToast: (id: string) => void;
  performUndo: () => Promise<void>;
  commandPaletteOpen: boolean;
  setCommandPaletteOpen: (open: boolean) => void;
  shortcutsOpen: boolean;
  setShortcutsOpen: (open: boolean) => void;
  vaultConnectionPhase: VaultConnectionPhase;
  connectingVaultName: string | null;
  beginVaultConnectionWatch: (deviceName?: string) => void;
  stopVaultConnectionWatch: () => void;
  vaultOverview: VaultListResponse | null;
  refreshVaultOverview: (options?: {
    refresh?: boolean;
    force?: boolean;
    throwOnError?: boolean;
  }) => Promise<VaultListResponse | null>;
  vaultUpdateProgress: VaultUpdateProgress;
  dismissVaultUpdateProgress: () => void;
  triggerVaultUpdate: (vaultId: string) => Promise<void>;
}

const AppContext = createContext<AppContextValue | null>(null);

export const AppProvider: React.FC<{ children: React.ReactNode; initialRoute?: RouteId }> = ({
  children,
  initialRoute,
}) => {
  const [route, setRouteState] = useState<RouteId>(() => {
    if (initialRoute) return initialRoute;
    if (typeof window !== "undefined") {
      return parseHashRoute(window.location.hash) ?? "dashboard";
    }
    return "dashboard";
  });
  const [themePreference, setThemePreferenceState] = useState<ThemePreference>(() =>
    readStoredThemePreference(),
  );
  const [systemTheme, setSystemTheme] = useState<ThemeMode>(() => readSystemTheme());
  const theme: ThemeMode = themePreference === "system" ? systemTheme : themePreference;
  const [privacyBlur, setPrivacyBlur] = useState<boolean>(() => readStoredPrivacyBlur());
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [edition, setEdition] = useState<"self_hosted" | "saas">("self_hosted");
  const [authMode, setAuthMode] = useState<"password" | "google_oauth">("password");
  const [entitlement, setEntitlement] = useState<EntitlementSummary | null>(null);
  const [cloudHousehold, setCloudHousehold] = useState<CloudHouseholdSummary | null>(null);
  const [interactiveDemo, setInteractiveDemo] = useState<boolean>(() => {
    const stored = readStoredInteractiveDemo();
    if (stored) {
      setDemoAdapterMode(true);
    }
    return stored;
  });
  const [demoMode, setDemoMode] = useState<boolean>(() => isUsingDemoAdapter() || readStoredInteractiveDemo());
  const [authLoading, setAuthLoading] = useState(true);
  const [authInitialized, setAuthInitialized] = useState(false);
  const [setupRequired, setSetupRequired] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [users, setUsers] = useState<User[]>([]);
  const [unreviewedCount, setUnreviewedCount] = useState(0);
  const [authRefreshTick, setAuthRefreshTick] = useState(0);
  const [refreshTick, setRefreshTick] = useState(0);
  const [metaRefreshTick, setMetaRefreshTick] = useState(0);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [newTxModalOpen, setNewTxModalOpenState] = useState(false);
  const [askHearthOpen, setAskHearthOpen] = useState(false);
  const [askHearthSeed, setAskHearthSeed] = useState<{ prompt: string; nonce: number } | null>(null);
  const [ruleDraftSeed, setRuleDraftSeed] = useState<{ prompt: string; nonce: number } | null>(null);
  const [manualAccountModalOpen, setManualAccountModalOpenState] = useState(false);
  const pendingMonarchFiles = useRef<File[] | null>(null);
  const pendingNetWorthHistory = useRef(false);
  const pendingConnectionHealth = useRef(false);
  const [connectionModalOpen, setConnectionModalOpenState] = useState(false);
  const [sandboxStatus, setSandboxStatus] = useState<SandboxStatus | null>(null);
  const [sandboxBusy, setSandboxBusy] = useState(false);
  const [transactionSearchSeed, setTransactionSearchSeed] = useState<TransactionSearchSeed | null>(null);
  const [transactionsMode, setTransactionsMode] = useState<"triage" | "all">("triage");
  const [accountBucketFilter, setAccountBucketFilter] = useState<AccountBucketFilter>("all");
  const [vaultConnectionPhase, setVaultConnectionPhase] = useState<VaultConnectionPhase>("idle");
  const [connectingVaultName, setConnectingVaultName] = useState<string | null>(null);
  const [vaultOverview, setVaultOverview] = useState<VaultListResponse | null>(null);
  const [vaultUpdateProgress, setVaultUpdateProgress] =
    useState<VaultUpdateProgress>(IDLE_VAULT_UPDATE);
  const seedNonceRef = useRef(0);
  const vaultWatchSeqRef = useRef(0);
  const vaultUpdateWatchSeqRef = useRef(0);
  const undoInFlightRef = useRef(false);

  const lastHashRef = useRef<string>(
    typeof window !== "undefined" ? window.location.hash : "",
  );
  const routeRef = useRef<RouteId>(route);
  const navigationGuardRef = useRef<((proceed: () => void) => boolean) | null>(null);

  useEffect(() => {
    routeRef.current = route;
  }, [route]);

  const setNavigationGuard = useCallback((guard: ((proceed: () => void) => boolean) | null) => {
    navigationGuardRef.current = guard;
  }, []);

  const applyRoute = useCallback((next: RouteId) => {
    routeRef.current = next;
    setRouteState(next);
    if (typeof window !== "undefined") {
      const targetHash = `#/${next}`;
      if (window.location.hash !== targetHash) {
        lastHashRef.current = targetHash;
        window.location.hash = targetHash;
      }
    }
  }, []);

  const setRoute = useCallback((next: RouteId) => {
    const guard = navigationGuardRef.current;
    if (next !== routeRef.current && guard && guard(() => applyRoute(next))) {
      return;
    }
    applyRoute(next);
  }, [applyRoute]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    lastHashRef.current = window.location.hash;
    const onHashChange = () => {
      const currentHash = window.location.hash;
      if (currentHash === lastHashRef.current) return;
      const previousHash = lastHashRef.current;
      const cleaned = currentHash.replace(/^#\/?/, "").split("?")[0]?.trim() ?? "";
      const target: RouteId | null = !cleaned ? "dashboard" : parseHashRoute(currentHash);
      if (!target) {
        lastHashRef.current = currentHash;
        return;
      }
      const guard = navigationGuardRef.current;
      if (target !== routeRef.current && guard) {
        const intercepted = guard(() => applyRoute(target));
        if (intercepted) {
          lastHashRef.current = previousHash;
          window.location.hash = previousHash;
          return;
        }
      }
      lastHashRef.current = currentHash;
      routeRef.current = target;
      setRouteState(target);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [applyRoute]);

  useEffect(() => {
    try {
      window.sessionStorage.setItem(PRIVACY_BLUR_STORAGE_KEY, privacyBlur ? "1" : "0");
    } catch {
      // Ignore storage write errors
    }
  }, [privacyBlur]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia("(prefers-color-scheme: dark)");
    const sync = (event?: MediaQueryListEvent) => {
      const matches = event ? event.matches : mql.matches;
      setSystemTheme(matches ? "dark" : "light");
    };
    sync();
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", sync);
      return () => mql.removeEventListener("change", sync);
    }
    if (typeof mql.addListener === "function") {
      mql.addListener(sync);
      return () => mql.removeListener(sync);
    }
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    try {
      if (themePreference === "system") {
        window.localStorage.removeItem(THEME_STORAGE_KEY);
      } else {
        window.localStorage.setItem(THEME_STORAGE_KEY, themePreference);
      }
    } catch {
      // Ignore storage write errors
    }
  }, [theme, themePreference]);

  const isAuthenticated = demoMode || currentUser !== null;
  const isWritable = demoMode || (entitlement?.is_writable ?? true);

  const dismissVaultUpdateProgress = useCallback(() => {
    setVaultUpdateProgress(IDLE_VAULT_UPDATE);
  }, []);

  const triggerRefresh = useCallback(() => {
    setRefreshTick((t) => t + 1);
    if (!demoMode && currentUser === null) {
      setAuthRefreshTick((t) => t + 1);
    }
  }, [demoMode, currentUser]);

  const refreshHouseholdMeta = useCallback(() => {
    setMetaRefreshTick((t) => t + 1);
  }, []);

  const adjustUnreviewedCount = useCallback((delta: number) => {
    setUnreviewedCount((c) => Math.max(0, c + delta));
  }, []);

  const setUnreviewedCountExact = useCallback((count: number) => {
    setUnreviewedCount(Math.max(0, count));
  }, []);

  const enterInteractiveDemo = useCallback(() => {
    clearDataCache();
    requestDemoReset();
    try {
      window.sessionStorage.setItem(INTERACTIVE_DEMO_STORAGE_KEY, "1");
    } catch {
      // ignore storage errors
    }
    setDemoAdapterMode(true);
    setInteractiveDemo(true);
    setDemoMode(true);
    setEdition("self_hosted");
    setEntitlement(null);
    setCloudHousehold(null);
    setVaultOverview(null);
    setAuthError(null);
    setRoute("dashboard");
    setAuthRefreshTick((t) => t + 1);
    setRefreshTick((t) => t + 1);
  }, [setRoute]);

  const exitInteractiveDemo = useCallback(() => {
    pendingMonarchFiles.current = null;
    clearDataCache();
    try {
      window.sessionStorage.removeItem(INTERACTIVE_DEMO_STORAGE_KEY);
    } catch {
      // ignore storage errors
    }
    setDemoAdapterMode(false);
    setInteractiveDemo(false);
    setDemoMode(false);
    setCurrentUser(null);
    setUsers([]);
    setUnreviewedCount(0);
    setSandboxStatus(null);
    setAuthLoading(true);
    applyRoute("dashboard");
    setAuthRefreshTick((t) => t + 1);
    setRefreshTick((t) => t + 1);
  }, [applyRoute]);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const pushToast = useCallback(
    (message: string, canUndo = false) => {
      const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setToasts((prev) => [...prev.slice(-2), { id, message, canUndo }]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 4500);
    },
    [],
  );

  const navigateToTransactions = useCallback(
    (query = "", mode: "triage" | "all" = "all") => {
      seedNonceRef.current += 1;
      setTransactionsMode(mode);
      setTransactionSearchSeed({ query, mode, nonce: seedNonceRef.current });
      setRoute("transactions");
    },
    [setRoute],
  );

  const navigateToAccounts = useCallback(
    (bucket: AccountBucketFilter = "all") => {
      setAccountBucketFilter(bucket);
      setRoute("accounts");
    },
    [setRoute],
  );

  const consumeTransactionSearchSeed = useCallback(() => {
    setTransactionSearchSeed(null);
  }, []);

  const setNewTxModalOpen = useCallback(
    (open: boolean) => {
      if (open && !isWritable) {
        pushToast("Read-only mode: trial expired. Export stays unlocked.");
        return;
      }
      setNewTxModalOpenState(open);
    },
    [isWritable, pushToast],
  );

  const setManualAccountModalOpen = useCallback(
    (open: boolean) => {
      if (open && !isWritable) {
        pushToast("Read-only mode: trial expired. Export stays unlocked.");
        return;
      }
      setManualAccountModalOpenState(open);
    },
    [isWritable, pushToast],
  );

  const setConnectionModalOpen = useCallback(
    (open: boolean) => {
      if (open && !isWritable) {
        pushToast("Read-only mode: trial expired. Export stays unlocked.");
        return;
      }
      setConnectionModalOpenState(open);
    },
    [isWritable, pushToast],
  );

  const openManualAccountModal = useCallback(() => {
    if (!isWritable) {
      pushToast("Read-only mode: trial expired. Export stays unlocked.");
      return;
    }
    setManualAccountModalOpenState(true);
    setRoute("accounts");
  }, [isWritable, pushToast, setRoute]);

  const openConnectionModal = useCallback(() => {
    if (!isWritable) {
      pushToast("Read-only mode: trial expired. Export stays unlocked.");
      return;
    }
    setConnectionModalOpenState(true);
    setRoute("accounts");
  }, [isWritable, pushToast, setRoute]);

  // Effect 1: Auth, edition & initial vault status (runs only on mount or explicit auth transitions,
  // never on every transaction edit or data refresh).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let auth;
      try {
        auth = await api.getAuthStatus();
      } catch (err) {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : "Failed to load authentication status";
        clearDataCache();
        setAuthError(msg);
        setCurrentUser(null);
        setDemoMode(isUsingDemoAdapter());
        setUsers([]);
        setUnreviewedCount(0);
        setSandboxStatus(null);
        setAuthLoading(false);
        return;
      }

      if (cancelled) return;
      setCurrentUser(auth.current_user);
      setEdition(auth.edition ?? "self_hosted");
      setAuthMode(auth.auth_mode ?? "password");
      setEntitlement(auth.entitlement ?? null);
      setCloudHousehold(auth.household ?? null);
      setDemoMode(auth.demo_mode);
      setSetupRequired(auth.setup_required);
      setAuthError(null);
      setAuthInitialized(true);
      setAuthLoading(false);

      if (!auth.demo_mode && auth.current_user === null) {
        clearDataCache();
        setUsers([]);
        setUnreviewedCount(0);
        setSandboxStatus(null);
        setVaultOverview(null);
        return;
      }

      if (auth.edition === "saas" && auth.current_user && readPendingPairCode()) {
        setRoute("vault");
      } else if (
        typeof window !== "undefined" &&
        window.location.search.includes("oauth_state_id=") &&
        readPendingPlaidOAuth()
      ) {
        setRoute("accounts");
      }

      if (
        auth.edition === "saas" &&
        !auth.demo_mode &&
        auth.current_user &&
        (auth.household?.storage_mode ?? "privacy_vault") === "privacy_vault"
      ) {
        const seq = ++vaultOverviewSeqRef.current;
        api
          .getVaults()
          .then((res) => {
            if (
              !cancelled &&
              vaultOverviewSeqRef.current === seq &&
              res &&
              Array.isArray(res.vaults)
            ) {
              setVaultOverview(res);
            }
          })
          .catch(() => {
            // Silent background check; VaultPage handles explicit errors.
          });
      } else {
        vaultOverviewSeqRef.current += 1;
        setVaultOverview(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [authRefreshTick]);

  // Effect 2a: Lightweight unreviewed badge sync (runs on auth or data refresh).
  useEffect(() => {
    if (authLoading || !isAuthenticated) {
      return;
    }
    let cancelled = false;
    const startEpoch = getDomainEpoch("transactions");
    (async () => {
      try {
        const unreviewed = await dedupeFetch(CACHE_KEYS.transactions("triage", ""), () =>
          api.getTransactions({ unreviewed_only: true }),
        );
        if (cancelled) return;
        // Discard stale unreviewed list if a local optimistic mutation occurred mid-flight.
        if (getDomainEpoch("transactions") === startEpoch) {
          setUnreviewedCount(unreviewed.length);
          setCached(CACHE_KEYS.transactions("triage", ""), unreviewed);
        }
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 401) {
          clearDataCache();
          setCurrentUser(null);
          setUsers([]);
          setUnreviewedCount(0);
          setSandboxStatus(null);
        } else if (
          err instanceof ApiError &&
          (err.code === "vault_not_paired" || err.code === "vault_offline")
        ) {
          clearDataCache();
          setUsers([]);
          setUnreviewedCount(0);
          setSandboxStatus(null);
        } else {
          pushToast(err instanceof Error ? err.message : "Failed to load household data");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [authLoading, isAuthenticated, currentUser?.id, refreshTick, pushToast]);

  // Effect 2b: Household member list & sandbox status (runs on auth/user change or explicit
  // metadata refresh — never re-queried on unrelated transaction/rule/account refreshes).
  useEffect(() => {
    if (authLoading || !isAuthenticated) {
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const [household, sbStatus] = await Promise.all([
          api.getHouseholdUsers(),
          !demoMode ? api.getSandboxStatus().catch(() => null) : Promise.resolve(null),
        ]);
        if (cancelled) return;
        setUsers(household);
        setSandboxStatus(sbStatus);
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 401) {
          clearDataCache();
          setCurrentUser(null);
          setUsers([]);
          setUnreviewedCount(0);
          setSandboxStatus(null);
        } else if (
          err instanceof ApiError &&
          (err.code === "vault_not_paired" || err.code === "vault_offline")
        ) {
          clearDataCache();
          setUsers([]);
          setUnreviewedCount(0);
          setSandboxStatus(null);
        } else {
          pushToast(err instanceof Error ? err.message : "Failed to load household data");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [authLoading, isAuthenticated, demoMode, currentUser?.id, authRefreshTick, metaRefreshTick, pushToast]);

  type VaultOverviewFetchOutcome =
    | { status: "ok"; data: VaultListResponse }
    | { status: "superseded" }
    | { status: "error"; error: unknown };
  const vaultOverviewSeqRef = useRef(0);
  const vaultOverviewInFlightRef = useRef<Promise<VaultOverviewFetchOutcome> | null>(null);

  const refreshVaultOverview = useCallback(
    async (options?: {
      refresh?: boolean;
      force?: boolean;
      throwOnError?: boolean;
    }): Promise<VaultListResponse | null> => {
      const forceRefresh = Boolean(options?.refresh);
      const forceNew = forceRefresh || Boolean(options?.force);
      // M34/M35/M50: Share a single serialized in-flight fetch for timer polls, allow explicit
      // focus/confirm/watcher refreshes to preempt, clear by promise identity so superseded
      // requests never stall future refreshes, and distinguish failed requests from superseded
      // or successful empty responses when `throwOnError` is requested.
      let run!: Promise<VaultOverviewFetchOutcome>;
      if (!forceNew && vaultOverviewInFlightRef.current) {
        run = vaultOverviewInFlightRef.current;
      } else {
        const seq = ++vaultOverviewSeqRef.current;
        run = (async (): Promise<VaultOverviewFetchOutcome> => {
          try {
            const res = await api.getVaults(forceRefresh ? { refresh: true } : undefined);
            if (vaultOverviewSeqRef.current !== seq) {
              return { status: "superseded" };
            }
            if (res && Array.isArray(res.vaults)) {
              setVaultOverview(res);
              return { status: "ok", data: res };
            }
            return {
              status: "error",
              error: new Error("Invalid vault status response from server."),
            };
          } catch (error) {
            if (vaultOverviewSeqRef.current !== seq) {
              return { status: "superseded" };
            }
            return { status: "error", error };
          } finally {
            if (vaultOverviewInFlightRef.current === run) {
              vaultOverviewInFlightRef.current = null;
            }
          }
        })();
        vaultOverviewInFlightRef.current = run;
      }

      const outcome = await run;
      if (outcome.status === "ok") {
        return outcome.data;
      }
      if (outcome.status === "error" && options?.throwOnError) {
        throw outcome.error;
      }
      return null;
    },
    [],
  );

  const stopVaultConnectionWatch = useCallback(() => {
    vaultWatchSeqRef.current += 1;
    vaultUpdateWatchSeqRef.current += 1;
    setVaultConnectionPhase("idle");
    setConnectingVaultName(null);
    // M41: Reset any in-flight remote update progress so cancelling an update watcher via
    // vault revocation never leaves update controls permanently disabled on a new vault.
    setVaultUpdateProgress({ phase: "idle", targetVersion: null, message: null, error: null });
  }, []);

  const beginVaultConnectionWatch = useCallback(
    (deviceName?: string) => {
      vaultWatchSeqRef.current += 1;
      const watchSeq = vaultWatchSeqRef.current;
      setVaultConnectionPhase("connecting");
      setConnectingVaultName(deviceName?.trim() || null);

      let attempts = 0;
      const maxAttempts = 30;

      const checkOnce = async () => {
        if (vaultWatchSeqRef.current !== watchSeq) return;
        attempts += 1;
        const res = await refreshVaultOverview({ force: true });
        if (vaultWatchSeqRef.current !== watchSeq) return;
        // M35: Only apply connection state transitions from a fresh, non-superseded overview response.
        if (res && Array.isArray(res.vaults)) {
          const primary = res.vaults.find((v) => v.is_primary && !v.revoked_at);
          if (primary?.device_name) {
            setConnectingVaultName(primary.device_name);
          }
          if (res.connected) {
            setVaultConnectionPhase("online");
            refreshHouseholdMeta();
            triggerRefresh();
            pushToast(
              primary?.device_name
                ? `Privacy Vault "${primary.device_name}" is online`
                : "Privacy Vault is online and connected",
            );
            return;
          }
        }

        if (vaultWatchSeqRef.current !== watchSeq) return;
        if (attempts >= maxAttempts) {
          setVaultConnectionPhase("offline");
          return;
        }
        window.setTimeout(() => {
          void checkOnce();
        }, 1000);
      };

      window.setTimeout(() => {
        void checkOnce();
      }, 600);
    },
    [pushToast, refreshHouseholdMeta, refreshVaultOverview, triggerRefresh],
  );

  const triggerVaultUpdate = useCallback(
    async (vaultId: string) => {
      vaultUpdateWatchSeqRef.current += 1;
      const seq = vaultUpdateWatchSeqRef.current;
      setVaultUpdateProgress({
        phase: "requesting",
        targetVersion: vaultOverview?.latest_release?.version ?? null,
        message: "Sending signed update request to Privacy Vault…",
        error: null,
      });

      try {
        const res = await api.triggerVaultUpdate(vaultId);
        if (vaultUpdateWatchSeqRef.current !== seq) return;

        if (!res.ok) {
          const errMsg = res.error || "Failed to start remote vault update";
          setVaultUpdateProgress({
            phase: "error",
            targetVersion: res.target_version ?? null,
            message: null,
            error: errMsg,
          });
          pushToast(errMsg);
          return;
        }

        if (res.status === "up_to_date") {
          setVaultUpdateProgress({
            phase: "completed",
            targetVersion: res.target_version ?? res.current_version ?? null,
            message: res.message ?? "Hearth Vault is already up to date.",
            error: null,
          });
          pushToast("Hearth Vault is already up to date");
          await refreshVaultOverview();
          return;
        }

        const targetVersion =
          res.target_version ?? vaultOverview?.latest_release?.version ?? null;
        setVaultUpdateProgress({
          phase: "updating",
          targetVersion,
          message:
            res.message ??
            (targetVersion
              ? `Updating Hearth Vault to v${targetVersion} — verifying signature and restarting…`
              : "Updating Hearth Vault — verifying signature and restarting…"),
          error: null,
        });

        let attempts = 0;
        const maxAttempts = 45;
        const pollUntilUpdated = async () => {
          if (vaultUpdateWatchSeqRef.current !== seq) return;
          attempts += 1;
          const latest = await refreshVaultOverview({ force: true });
          if (vaultUpdateWatchSeqRef.current !== seq) return;
          if (latest && Array.isArray(latest.vaults)) {
            const primary = latest.vaults.find((v) => v.is_primary && !v.revoked_at);
            const reachedTarget =
              latest.connected &&
              primary &&
              ((targetVersion && primary.app_version === targetVersion) ||
                primary.is_outdated === false);
            if (reachedTarget && primary) {
              setVaultUpdateProgress({
                phase: "completed",
                targetVersion: primary.app_version || targetVersion,
                message: primary.app_version
                  ? `Hearth Vault updated to v${primary.app_version} and reconnected.`
                  : "Hearth Vault updated and reconnected.",
                error: null,
              });
              pushToast(
                primary.app_version
                  ? `Hearth Vault updated to v${primary.app_version}`
                  : "Hearth Vault updated",
              );
              refreshHouseholdMeta();
              triggerRefresh();
              return;
            }
          }

          if (vaultUpdateWatchSeqRef.current !== seq) return;
          if (attempts >= maxAttempts) {
            setVaultUpdateProgress({
              phase: "error",
              targetVersion,
              message: null,
              error:
                "Timed out waiting for Hearth Vault to restart. Click Refresh to check its status.",
            });
            return;
          }
          window.setTimeout(() => {
            void pollUntilUpdated();
          }, 2000);
        };

        window.setTimeout(() => {
          void pollUntilUpdated();
        }, 2000);
      } catch (err) {
        if (vaultUpdateWatchSeqRef.current !== seq) return;
        const errMsg = err instanceof Error ? err.message : "Failed to trigger vault update";
        setVaultUpdateProgress({
          phase: "error",
          targetVersion: vaultOverview?.latest_release?.version ?? null,
          message: null,
          error: errMsg,
        });
        pushToast(errMsg);
      }
    },
    [
      pushToast,
      refreshHouseholdMeta,
      refreshVaultOverview,
      triggerRefresh,
      vaultOverview?.latest_release?.version,
    ],
  );

  useEffect(() => {
    if (
      edition !== "saas" ||
      demoMode ||
      !currentUser ||
      (cloudHousehold?.storage_mode ?? "privacy_vault") !== "privacy_vault"
    ) {
      return;
    }
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      void refreshVaultOverview();
    }, 5 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, [edition, demoMode, currentUser, cloudHousehold?.storage_mode, refreshVaultOverview]);

  useEffect(() => {
    return () => {
      vaultWatchSeqRef.current += 1;
      vaultUpdateWatchSeqRef.current += 1;
      clearDataCache();
    };
  }, []);

  useEffect(() => {
    if (!isAuthenticated || isUsingDemoAdapter()) {
      return;
    }
    const refreshEvents = new Set([
      "sync_completed",
      "sync_error",
      "categorization_completed",
      "transaction_updated",
      "import_completed",
      "demo_reset",
      "sandbox_updated",
      "connection_health",
      "privacy_updated",
      "vault_reset",
      "accounts_updated",
    ]);
    let coalesceTimer: number | null = null;
    const pendingEvents = new Set<string>();
    const unsubscribe = api.subscribeEvents((eventName) => {
      if (!refreshEvents.has(eventName)) return;
      if (shouldSuppressSseEcho(eventName)) return;
      pendingEvents.add(eventName);
      if (coalesceTimer !== null) return;
      coalesceTimer = window.setTimeout(() => {
        coalesceTimer = null;
        const events = Array.from(pendingEvents).filter((ev) => !shouldSuppressSseEcho(ev));
        pendingEvents.clear();
        if (events.length === 0) return;
        const fullInvalidationEvents = new Set([
          "sync_completed",
          "categorization_completed",
          "import_completed",
          "demo_reset",
          "sandbox_updated",
          "vault_reset",
        ]);
        if (events.some((ev) => fullInvalidationEvents.has(ev))) {
          invalidateCache();
        } else {
          const prefixes = new Set<string>();
          for (const ev of events) {
            if (ev === "transaction_updated") {
              prefixes.add("transactions:");
              prefixes.add("cash-flow:");
              prefixes.add("spend-pulse:");
            } else if (ev === "accounts_updated") {
              prefixes.add("accounts");
              prefixes.add("net-worth:");
              prefixes.add("connections");
            } else if (ev === "connection_health" || ev === "sync_error") {
              prefixes.add("connections");
            } else if (ev === "privacy_updated") {
              prefixes.add("ai-status");
            }
          }
          if (prefixes.size > 0) {
            invalidateCache(Array.from(prefixes));
          }
        }
        if (
          events.some(
            (ev) => ev === "sandbox_updated" || ev === "vault_reset" || ev === "demo_reset",
          )
        ) {
          refreshHouseholdMeta();
        }
        triggerRefresh();
      }, 250);
    });
    return () => {
      if (coalesceTimer !== null) {
        window.clearTimeout(coalesceTimer);
      }
      unsubscribe();
    };
  }, [isAuthenticated, demoMode, refreshHouseholdMeta, triggerRefresh]);

  const setThemePreference = useCallback((next: ThemePreference) => {
    setThemePreferenceState(next);
  }, []);

  const toggleTheme = useCallback(() => {
    setThemePreferenceState((prev) => {
      const current: ThemeMode = prev === "system" ? systemTheme : prev;
      const next: ThemeMode = current === "dark" ? "light" : "dark";
      return next === systemTheme ? "system" : next;
    });
  }, [systemTheme]);

  const togglePrivacyBlur = useCallback(() => {
    setPrivacyBlur((b) => !b);
  }, []);

  const setupAdmin = useCallback(
    async (input: { email: string; display_name: string; password: string }) => {
      const user = await api.setupAdmin(input);
      clearDataCache();
      setCurrentUser(user);
      setSetupRequired(false);
      setAuthError(null);
      setAuthRefreshTick((t) => t + 1);
      setRefreshTick((t) => t + 1);
      pushToast(`Household vault initialized for ${user.display_name}`);
      return user;
    },
    [pushToast],
  );

  const login = useCallback(
    async (input: { email: string; password: string }) => {
      const user = await api.login(input);
      clearDataCache();
      setCurrentUser(user);
      setSetupRequired(false);
      setAuthError(null);
      setAuthRefreshTick((t) => t + 1);
      setRefreshTick((t) => t + 1);
      return user;
    },
    [],
  );

  const logout = useCallback(async () => {
    try {
      await api.logout();
    } finally {
      pendingMonarchFiles.current = null;
      clearDataCache();
      setCurrentUser(null);
      setUsers([]);
      setUnreviewedCount(0);
      setSandboxStatus(null);
      setCommandPaletteOpen(false);
      setShortcutsOpen(false);
      setNewTxModalOpen(false);
      setAuthRefreshTick((t) => t + 1);
      setRefreshTick((t) => t + 1);
    }
  }, []);

  const switchUser = useCallback(
    async (userId: string) => {
      const user = await api.switchDemoUser(userId);
      pendingMonarchFiles.current = null;
      clearDataCache();
      setCurrentUser(user);
      setAuthRefreshTick((t) => t + 1);
      setRefreshTick((t) => t + 1);
      pushToast(`Switched household view to ${user.display_name}`);
    },
    [pushToast],
  );

  const simulateSync = useCallback(async () => {
    try {
      const res = await withSuppressedSseEcho(["sync_completed", "sync_error"], () =>
        api.syncAllConnections(),
      );
      invalidateCache();
      triggerRefresh();
      if (
        res.skipped_local_only ||
        (res.skipped_local_only === undefined &&
          res.synced_connections === undefined &&
          res.added === 0 &&
          res.promoted_pending === 0 &&
          res.updated_accounts === 0)
      ) {
        pushToast("Sync blocked by Local-Only Mode (logged in What Left My Server)");
      } else if ((res.failed ?? 0) > 0 && (res.synced_connections ?? 0) === 0) {
        pushToast(`Sync failed for ${res.failed} ${res.failed === 1 ? "connection" : "connections"}`);
      } else if (res.added === 0 && res.promoted_pending === 0) {
        const suffix = (res.failed ?? 0) > 0 ? ` · ${res.failed} need attention` : "";
        pushToast(`All accounts are up to date (${res.updated_accounts} checked)${suffix}`);
      } else {
        const suffix = (res.failed ?? 0) > 0 ? `, ${res.failed} failed` : "";
        pushToast(
          `Sync complete: +${res.added} new, ${res.promoted_pending} pending posted, ${res.updated_accounts} updated${suffix}`,
        );
      }
    } catch (err) {
      invalidateCache();
      triggerRefresh();
      pushToast(err instanceof Error ? err.message : "Connection sync failed");
    }
  }, [pushToast, triggerRefresh]);

  const simulateFlaky = useCallback(
    async (input?: { connection_id?: string; mode?: MockConnectorMode }) => {
      try {
        const conn = await withSuppressedSseEcho("connection_health", () =>
          api.simulateFlakyConnection(input),
        );
        invalidateCache(["connections"]);
        triggerRefresh();
        pushToast(`Simulated ${conn.status} on ${conn.display_name}`);
      } catch (err) {
        pushToast(err instanceof Error ? err.message : "Failed to simulate flaky connection");
      }
    },
    [pushToast, triggerRefresh],
  );

  const resetDemo = useCallback(async () => {
    try {
      await withSuppressedSseEcho("demo_reset", () => api.resetDemo());
      invalidateCache();
      refreshHouseholdMeta();
      triggerRefresh();
      pushToast("Demo household dataset reset to initial state");
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to reset demo dataset");
    }
  }, [pushToast, refreshHouseholdMeta, triggerRefresh]);

  const loadSampleData = useCallback(async () => {
    setSandboxBusy(true);
    try {
      const summary = await withSuppressedSseEcho("sandbox_updated", () => api.seedSampleData());
      setSandboxStatus({
        has_sample_data: summary.accounts > 0 || summary.transactions > 0,
        sample_accounts: summary.accounts,
        sample_transactions: summary.transactions,
        sample_connections: summary.connections,
      });
      invalidateCache();
      triggerRefresh();
      pushToast(
        `Loaded 12-month sample dataset (${summary.accounts} accounts, ${summary.transactions} transactions)`,
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to load sample dataset");
    } finally {
      setSandboxBusy(false);
    }
  }, [pushToast, triggerRefresh]);

  const clearSampleData = useCallback(async () => {
    setSandboxBusy(true);
    try {
      await withSuppressedSseEcho("sandbox_updated", () => api.clearSampleData());
      setSandboxStatus({
        has_sample_data: false,
        sample_accounts: 0,
        sample_transactions: 0,
        sample_connections: 0,
      });
      invalidateCache();
      triggerRefresh();
      pushToast("Cleared sample dataset — real accounts untouched");
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to clear sample dataset");
    } finally {
      setSandboxBusy(false);
    }
  }, [pushToast, triggerRefresh]);

  const performUndo = useCallback(async () => {
    if (undoInFlightRef.current) return;
    undoInFlightRef.current = true;
    try {
      await waitForPendingMutations();
      const res = await api.undo();
      if (res.undone) {
        invalidateCache();
        triggerRefresh();
        pushToast(`Undid: ${res.description ?? "last change"}`);
      } else {
        pushToast("Nothing to undo");
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Undo failed");
    } finally {
      undoInFlightRef.current = false;
    }
  }, [pushToast, triggerRefresh]);

  const openAskHearth = useCallback((prompt?: string) => {
    const trimmed = prompt?.trim() ?? "";
    if (trimmed) {
      seedNonceRef.current += 1;
      setAskHearthSeed({ prompt: trimmed, nonce: seedNonceRef.current });
    }
    setAskHearthOpen(true);
  }, []);

  const consumeAskHearthSeed = useCallback(() => {
    setAskHearthSeed(null);
  }, []);

  const navigateToRulesDraft = useCallback(
    (prompt: string) => {
      const trimmed = prompt.trim();
      if (trimmed) {
        seedNonceRef.current += 1;
        setRuleDraftSeed({ prompt: trimmed, nonce: seedNonceRef.current });
      }
      setRoute("rules");
    },
    [setRoute],
  );

  const consumeRuleDraftSeed = useCallback(() => {
    setRuleDraftSeed(null);
  }, []);

  // Global keyboard shortcuts (⌘K, ⌘/, N, P, L, ?, Z, Esc)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isAuthenticated) return;

      const target = e.target as HTMLElement | null;
      const inInput =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);

      if ((e.metaKey || e.ctrlKey) && e.key === "/") {
        e.preventDefault();
        const next = !askHearthOpen;
        setAskHearthOpen(next);
        if (next) {
          setCommandPaletteOpen(false);
          setShortcutsOpen(false);
          setNewTxModalOpenState(false);
          setManualAccountModalOpen(false);
          setConnectionModalOpen(false);
        }
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        const next = !commandPaletteOpen;
        setCommandPaletteOpen(next);
        if (next) {
          setShortcutsOpen(false);
          setNewTxModalOpenState(false);
          setAskHearthOpen(false);
          setManualAccountModalOpen(false);
          setConnectionModalOpen(false);
        }
        return;
      }

      if (e.key === "Escape") {
        // Close strictly the topmost global modal and stop propagation so underlying page state
        // (e.g. Transactions multi-selection) is not wiped when dismissing a dialog.
        if (commandPaletteOpen) {
          e.stopImmediatePropagation();
          setCommandPaletteOpen(false);
          return;
        }
        if (shortcutsOpen) {
          e.stopImmediatePropagation();
          setShortcutsOpen(false);
          return;
        }
        if (askHearthOpen) {
          e.stopImmediatePropagation();
          setAskHearthOpen(false);
          return;
        }
        if (newTxModalOpen) {
          e.stopImmediatePropagation();
          const submittingDialog = document.querySelector(
            '[role="dialog"][aria-label="New Transaction"][data-submitting="true"]',
          );
          if (!submittingDialog) {
            setNewTxModalOpenState(false);
          }
          return;
        }
        if (manualAccountModalOpen) {
          e.stopImmediatePropagation();
          setManualAccountModalOpen(false);
          return;
        }
        return;
      }

      // Never trigger background single-key shortcuts while any modal dialog is open.
      const anyModalOpen =
        commandPaletteOpen ||
        shortcutsOpen ||
        askHearthOpen ||
        newTxModalOpen ||
        manualAccountModalOpen ||
        connectionModalOpen ||
        Boolean(document.querySelector('[role="dialog"][aria-modal="true"]'));
      if (anyModalOpen) return;

      if (inInput || e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === "?") {
        e.preventDefault();
        setShortcutsOpen((o) => !o);
      } else if (e.shiftKey) {
        return;
      } else if (e.key.toLowerCase() === "n") {
        e.preventDefault();
        if (!isWritable) {
          pushToast("Read-only mode: trial expired. Export stays unlocked.");
          return;
        }
        setNewTxModalOpen(true);
      } else if (e.key.toLowerCase() === "p") {
        e.preventDefault();
        setPrivacyBlur((b) => !b);
      } else if (e.key.toLowerCase() === "l") {
        e.preventDefault();
        toggleTheme();
      } else if (e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (!isWritable) {
          pushToast("Read-only mode: trial expired.");
          return;
        }
        void performUndo();
      } else if (e.key === "/" && route !== "transactions") {
        e.preventDefault();
        setCommandPaletteOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    isAuthenticated,
    isWritable,
    route,
    commandPaletteOpen,
    shortcutsOpen,
    askHearthOpen,
    newTxModalOpen,
    manualAccountModalOpen,
    connectionModalOpen,
    performUndo,
    pushToast,
    toggleTheme,
  ]);

  const contextValue = useMemo<AppContextValue>(
    () => ({
      route,
      setRoute,
      theme,
      themePreference,
      setThemePreference,
      toggleTheme,
      privacyBlur,
      togglePrivacyBlur,
      currentUser,
      edition,
      authMode,
      entitlement,
      cloudHousehold,
      demoMode,
      interactiveDemo,
      enterInteractiveDemo,
      exitInteractiveDemo,
      authLoading,
      authInitialized,
      isWritable,
      setupRequired,
      authError,
      users,
      unreviewedCount,
      adjustUnreviewedCount,
      setUnreviewedCountExact,
      refreshTick,
      triggerRefresh,
      refreshHouseholdMeta,
      setupAdmin,
      login,
      logout,
      switchUser,
      simulateSync,
      simulateFlaky,
      resetDemo,
      sandboxStatus,
      sandboxBusy,
      loadSampleData,
      clearSampleData,
      transactionSearchSeed,
      transactionsMode,
      setTransactionsMode,
      navigateToTransactions,
      consumeTransactionSearchSeed,
      accountBucketFilter,
      setAccountBucketFilter,
      navigateToAccounts,
      newTxModalOpen,
      setNewTxModalOpen,
      askHearthOpen,
      setAskHearthOpen,
      askHearthSeed,
      openAskHearth,
      consumeAskHearthSeed,
      ruleDraftSeed,
      navigateToRulesDraft,
      consumeRuleDraftSeed,
      manualAccountModalOpen,
      setManualAccountModalOpen,
      openManualAccountModal,
      pendingMonarchFiles,
      pendingNetWorthHistory,
      pendingConnectionHealth,
      setNavigationGuard,
      connectionModalOpen,
      setConnectionModalOpen,
      openConnectionModal,
      toasts,
      pushToast,
      dismissToast,
      performUndo,
      commandPaletteOpen,
      setCommandPaletteOpen,
      shortcutsOpen,
      setShortcutsOpen,
      vaultConnectionPhase,
      connectingVaultName,
      beginVaultConnectionWatch,
      stopVaultConnectionWatch,
      vaultOverview,
      refreshVaultOverview,
      vaultUpdateProgress,
      dismissVaultUpdateProgress,
      triggerVaultUpdate,
    }),
    [
      route,
      setRoute,
      theme,
      themePreference,
      setThemePreference,
      toggleTheme,
      privacyBlur,
      togglePrivacyBlur,
      currentUser,
      edition,
      authMode,
      entitlement,
      cloudHousehold,
      demoMode,
      interactiveDemo,
      enterInteractiveDemo,
      exitInteractiveDemo,
      authLoading,
      authInitialized,
      isWritable,
      setupRequired,
      authError,
      users,
      unreviewedCount,
      adjustUnreviewedCount,
      setUnreviewedCountExact,
      refreshTick,
      triggerRefresh,
      refreshHouseholdMeta,
      setupAdmin,
      login,
      logout,
      switchUser,
      simulateSync,
      simulateFlaky,
      resetDemo,
      sandboxStatus,
      sandboxBusy,
      loadSampleData,
      clearSampleData,
      transactionSearchSeed,
      transactionsMode,
      navigateToTransactions,
      consumeTransactionSearchSeed,
      accountBucketFilter,
      navigateToAccounts,
      newTxModalOpen,
      askHearthOpen,
      askHearthSeed,
      openAskHearth,
      consumeAskHearthSeed,
      ruleDraftSeed,
      navigateToRulesDraft,
      consumeRuleDraftSeed,
      manualAccountModalOpen,
      openManualAccountModal,
      setNavigationGuard,
      connectionModalOpen,
      openConnectionModal,
      toasts,
      pushToast,
      dismissToast,
      performUndo,
      commandPaletteOpen,
      shortcutsOpen,
      vaultConnectionPhase,
      connectingVaultName,
      beginVaultConnectionWatch,
      stopVaultConnectionWatch,
      vaultOverview,
      refreshVaultOverview,
      vaultUpdateProgress,
      dismissVaultUpdateProgress,
      triggerVaultUpdate,
    ],
  );

  return (
    <PrivacyBlurContext.Provider value={privacyBlur}>
      <AppContext.Provider value={contextValue}>
        {children}
      </AppContext.Provider>
    </PrivacyBlurContext.Provider>
  );
};

const PrivacyBlurContext = createContext<boolean>(false);

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) {
    throw new Error("useApp must be used inside AppProvider");
  }
  return ctx;
}

export function usePrivacyBlurOptional(): boolean {
  return useContext(PrivacyBlurContext);
}
