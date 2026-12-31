import type {
  AccountCandidate, DraftStamp, ImportHistoryItem, ImportProgress, MonarchInput, MonarchOptions, MonarchPreview,
  MonarchReceipt, PurgePreview, ReviewAnswer, ReviewQuestion, SavedImport,
} from "./monarch";
import type { AssetAccess, AssetAccessChange, AssetDetails, AssetEstimate, AssetIndex, AssetProvider, AssetSave } from "./assets";
import { clearDataCache } from "../state/dataCache";
import type {
  Account,
  AdminHouseholdOverview,
  AdminPlatformInvite,
  AdminWaitlistEntry,
  AiConnectivityResult,
  AiDiscoveryResult,
  AiStatus,
  ApplyRulesResponse,
  AskHistoryTurn,
  AuthStatus,
  BaselineWindow,
  CashFlowReport,
  CategorizeSummary,
  Category,
  CheckAiProviderInput,
  CloudVaultInfo,
  Connection,
  ConnectionAccountLinkInfo,
  ConnectionPurgePreview,
  ConnectionWithSyncResponse,
  ConnectorHealth,
  ConnectorKind,
  CreateTransactionInput,
  DecisionRequest,
  DecisionResponse,
  DeleteConnectionResult,
  DraftRuleResponse,
  AccountTypeSuggestionsResponse,
  CreateCategoryInput,
  DeleteCategoryResult,
  DuplicateAccountSuggestion,
  MergeDuplicateStrategy,
  UpdateCategoryInput,
  HouseholdInvite,
  HouseholdInvitesResponse,
  ImportCommitResponse,
  ImportPreviewResponse,
  InsightsAnswer,
  ManagedPlaidExchangeResponse,
  ManagedPlaidStatus,
  MergeDuplicateAccountResult,
  MockConnectorMode,
  NetworkLogEntry,
  NetWorthPoint,
  PlaidEnvironment,
  PlaidLinkTokenResponse,
  PrivacyScope,
  RecurringSeries,
  ResetVaultResult,
  Rule,
  RuleDryRunResult,
  SandboxClearSummary,
  SandboxSeedSummary,
  SandboxStatus,
  SavedReport,
  SpendPulseReport,
  SyncResult,
  SyncSettings,
  Tag,
  Transaction,
  TransactionSplitInput,
  TriggerVaultUpdateResponse,
  UpdateAiConfig,
  User,
  VaultResetSummary,
  UserRole,
  VaultListResponse,
  VaultPlaidConfig,
} from "./types";

const API_BASE = "/api/v1";

const DEFAULT_SSE_EVENTS = [
  "sync_started",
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
] as const;

let forceDemoMode =
  typeof import.meta !== "undefined" &&
  (import.meta.env?.VITE_DEMO_MODE === "1" || import.meta.env?.MODE === "test");

export class ApiError extends Error {
  status: number;
  code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

export function isUsingDemoAdapter(): boolean {
  return forceDemoMode;
}

export function setDemoAdapterMode(enabled: boolean): void {
  forceDemoMode = enabled;
  clearDataCache();
}

function sanitizeErrorText(text: string, fallback: string, contentType: string): string {
  const isHtml =
    contentType.includes("text/html") ||
    /^\s*(?:<!doctype\s+html|<html\b|<head\b|<body\b)/i.test(text) ||
    /<(?:html|head|body|title|div|p|h[1-6]|script|style|br)\b[^>]*>/i.test(text);
  if (!isHtml) return text;
  const titleMatch = text.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch?.[1]?.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  if (title && title.length <= 120) {
    return `${fallback} (${title})`;
  }
  return fallback;
}

async function parseErrorBody(res: Response): Promise<{ message: string; code?: string }> {
  let message = `HTTP ${res.status}: ${res.statusText || "Request failed"}`;
  const contentType = (res.headers?.get?.("content-type") ?? "").toLowerCase();
  try {
    if (typeof res.text === "function") {
      const text = await res.text();
      if (text) {
        try {
          const parsed = JSON.parse(text) as { error?: unknown; message?: unknown; code?: unknown };
          const code = typeof parsed?.code === "string" && parsed.code.trim() ? parsed.code : undefined;
          if (typeof parsed?.error === "string" && parsed.error.trim()) {
            return { message: parsed.error, code };
          }
          if (typeof parsed?.message === "string" && parsed.message.trim()) {
            return { message: parsed.message, code };
          }
          if (code) {
            return { message, code };
          }
        } catch {
          return { message: sanitizeErrorText(text, message, contentType) };
        }
        return { message: sanitizeErrorText(text, message, contentType) };
      }
    } else if (typeof res.json === "function") {
      const parsed = (await res.json()) as { error?: unknown; message?: unknown; code?: unknown };
      const code = typeof parsed?.code === "string" && parsed.code.trim() ? parsed.code : undefined;
      if (typeof parsed?.error === "string" && parsed.error.trim()) {
        return { message: parsed.error, code };
      }
      if (typeof parsed?.message === "string" && parsed.message.trim()) {
        return { message: parsed.message, code };
      }
      if (code) {
        return { message, code };
      }
    }
  } catch {
    // Keep default status message
  }
  return { message };
}

function acceptsGzip(path: string, method?: string): boolean {
  if (typeof DecompressionStream === "undefined") return false;
  const isGet = !method || method.toUpperCase() === "GET";
  if (path === "/import/monarch/preview") return true;
  if (isGet && /^\/import\/monarch\/history\/[^/]+$/.test(path)) return true;
  if (isGet && /^\/transactions(?:\?|$)/.test(path)) return true;
  return false;
}

async function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  const compressed = acceptsGzip(path, init?.method);
  const res = await fetch(`${API_BASE}${path}`, {
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      ...(compressed ? { Accept: "application/gzip, application/json" } : {}),
      ...(init?.headers ?? {}),
    },
    ...init,
  });
  if (!res.ok) {
    const { message, code } = await parseErrorBody(res);
    throw new ApiError(res.status, message, code);
  }
  if (res.status === 204) {
    return undefined as T;
  }
  const contentType = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (compressed && res.body && contentType === "application/gzip") {
    return new Response(res.body.pipeThrough(new DecompressionStream("gzip"))).json() as Promise<T>;
  }
  return (await res.json()) as T;
}

type DemoApiModule = typeof import("../demo/demoApi")["demoApi"];
let demoApiLoaded: DemoApiModule | null = null;
let demoApiPromise: Promise<DemoApiModule> | null = null;
let pendingDemoReset = false;

export function requestDemoReset(): void {
  pendingDemoReset = true;
  if (demoApiLoaded) {
    demoApiLoaded.reset();
    pendingDemoReset = false;
  }
}

function loadDemoApi(): Promise<DemoApiModule> {
  if (demoApiLoaded) {
    if (pendingDemoReset) {
      demoApiLoaded.reset();
      pendingDemoReset = false;
    }
    return Promise.resolve(demoApiLoaded);
  }
  if (!demoApiPromise) {
    demoApiPromise = import("../demo/demoApi").then((m) => {
      demoApiLoaded = m.demoApi;
      if (pendingDemoReset) {
        demoApiLoaded.reset();
        pendingDemoReset = false;
      }
      return demoApiLoaded;
    });
  }
  return demoApiPromise;
}

function withFallback<T>(
  remote: () => Promise<T>,
  fallback: (demo: DemoApiModule) => Promise<T>,
): Promise<T> {
  if (forceDemoMode) {
    if (demoApiLoaded) {
      if (pendingDemoReset) {
        demoApiLoaded.reset();
        pendingDemoReset = false;
      }
      return fallback(demoApiLoaded);
    }
    return loadDemoApi().then((demo) => fallback(demo));
  }
  return remote();
}

// Only a vault advertising these capabilities may receive draft files or
// Decision questions. Never send an offline demo session to a real vault.
function importRequest<T>(route: string, data?: unknown, signal?: AbortSignal): Promise<T> {
  if (forceDemoMode) return Promise.reject(new Error("This feature requires a connected vault."));
  return fetchJson<T>("/import/monarch/" + route, data === undefined
    ? { signal, cache: "no-store" }
    : { method: "POST", body: JSON.stringify(data), signal });
}

const historyPath = (id: string) => "history/" + encodeURIComponent(id);

export const DECISION_FAILURES_KEY = Symbol("x-decision-failures");

export type ReviewBatchResult = (ReviewAnswer | null)[] & {
  [DECISION_FAILURES_KEY]?: number;
};

export function attachDecisionFailures(
  results: (ReviewAnswer | null)[],
  failures: number,
): ReviewBatchResult {
  Object.defineProperty(results, DECISION_FAILURES_KEY, {
    value: failures,
    enumerable: false,
    configurable: true,
  });
  return results as ReviewBatchResult;
}

export function getDecisionFailures(results: ReviewBatchResult): number | undefined {
  const count = results[DECISION_FAILURES_KEY];
  return typeof count === "number" && Number.isFinite(count) && count >= 0 ? count : undefined;
}

export const api = {
  getAuthStatus: (): Promise<AuthStatus> =>
    withFallback(() => fetchJson<AuthStatus>("/auth/status"), (demo) => demo.getAuthStatus()),

  setupAdmin: (input: { email: string; display_name: string; password: string }): Promise<User> =>
    withFallback(
      () => fetchJson<User>("/auth/setup", { method: "POST", body: JSON.stringify(input) }),
      (demo) => demo.setupAdmin(input),
    ),

  login: (input: { email: string; password: string }): Promise<User> =>
    withFallback(
      () => fetchJson<User>("/auth/login", { method: "POST", body: JSON.stringify(input) }),
      (demo) => demo.login(input),
    ),

  logout: (): Promise<void> =>
    withFallback(
      async () => {
        await fetchJson("/auth/logout", { method: "POST" });
      },
      (demo) => demo.logout(),
    ),

  switchDemoUser: (userId: string): Promise<User> =>
    withFallback(
      () => fetchJson<User>("/demo/switch-user", { method: "POST", body: JSON.stringify({ user_id: userId }) }),
      (demo) => demo.switchDemoUser(userId),
    ),

  resetDemo: (): Promise<void> =>
    withFallback(
      async () => {
        await fetchJson("/demo/reset", { method: "POST" });
      },
      async (demo) => {
        demo.reset();
      },
    ),

  getSandboxStatus: (): Promise<SandboxStatus> =>
    withFallback(
      () => fetchJson<SandboxStatus>("/sandbox/status"),
      (demo) => demo.getSandboxStatus(),
    ),

  seedSampleData: (): Promise<SandboxSeedSummary> =>
    withFallback(
      () => fetchJson<SandboxSeedSummary>("/sandbox/seed", { method: "POST" }),
      (demo) => demo.seedSampleData(),
    ),

  clearSampleData: (): Promise<SandboxClearSummary> =>
    withFallback(
      () => fetchJson<SandboxClearSummary>("/sandbox/clear", { method: "POST" }),
      (demo) => demo.clearSampleData(),
    ),

  simulateFlakyConnection: (input?: {
    connection_id?: string;
    mode?: MockConnectorMode;
  }): Promise<Connection> =>
    withFallback(
      () =>
        fetchJson<Connection>("/demo/simulate-flaky", {
          method: "POST",
          body: JSON.stringify(input ?? {}),
        }),
      (demo) => demo.simulateFlakyConnection(input),
    ),

  getHouseholdUsers: (): Promise<User[]> =>
    withFallback(() => fetchJson<User[]>("/household/users"), (demo) => demo.getHouseholdUsers()),

  addHouseholdUser: (input: {
    email: string;
    display_name: string;
    role: UserRole;
    password?: string;
  }): Promise<User> =>
    withFallback(
      () => fetchJson<User>("/household/users", { method: "POST", body: JSON.stringify(input) }),
      (demo) => demo.addHouseholdUser(input),
    ),

  getAccounts: (): Promise<Account[]> =>
    withFallback(() => fetchJson<Account[]>("/accounts"), (demo) => demo.getAccounts()),

  getAssets: (): Promise<AssetIndex> =>
    withFallback(() => fetchJson<AssetIndex>("/accounts/assets"), (demo) => demo.getAssets()),

  getAsset: (id: string): Promise<AssetDetails> =>
    withFallback(() => fetchJson<AssetDetails>("/accounts/assets/" + encodeURIComponent(id)), (demo) => demo.getAsset(id)),

  saveAsset: (input: AssetSave): Promise<Account> =>
    withFallback(
      () => fetchJson<Account>("/accounts/assets", { method: "POST", body: JSON.stringify(input) }),
      (demo) => demo.saveAsset(input),
    ),

  changeAssetAccess: (change: AssetAccessChange): Promise<AssetAccess> =>
    withFallback(
      () => fetchJson<AssetAccess>("/accounts/assets/access", { method: "POST", body: JSON.stringify(change) }),
      () => Promise.reject(new Error("API access is disabled in demo mode.")),
    ),

  estimateAsset: (provider: AssetProvider, reference: string): Promise<AssetEstimate> =>
    withFallback(
      () => fetchJson<AssetEstimate>("/accounts/assets/estimate", { method: "POST", body: JSON.stringify({ provider, reference }) }),
      () => Promise.reject(new Error("Online estimates are disabled in demo mode.")),
    ),

  updateAccount: (
    id: string,
    patch: Partial<
      Pick<Account, "name" | "account_type" | "visibility" | "is_hidden" | "current_balance_cents">
    > & {
      reset_name?: boolean;
    },
  ): Promise<Account> =>
    withFallback(
      () => fetchJson<Account>(`/accounts/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
      (demo) => demo.updateAccount(id, patch),
    ),

  suggestAccountTypes: (): Promise<AccountTypeSuggestionsResponse> =>
    withFallback(
      () =>
        fetchJson<AccountTypeSuggestionsResponse>("/accounts/type-suggestions", {
          method: "POST",
        }),
      (demo) => demo.suggestAccountTypes(),
    ),

  createManualAccount: (input: {
    name: string;
    institution_name: string;
    account_type: Account["account_type"];
    visibility: Account["visibility"];
    current_balance_cents: number;
  }): Promise<Account> =>
    withFallback(
      () => fetchJson<Account>("/accounts", { method: "POST", body: JSON.stringify({ ...input, is_manual: true }) }),
      (demo) => demo.createManualAccount(input),
    ),

  deleteAccount: (id: string): Promise<void> =>
    withFallback(
      async () => {
        await fetchJson(`/accounts/${id}`, { method: "DELETE" });
      },
      (demo) => demo.deleteAccount(id),
    ),

  getNetWorth: (months: number | "all" = 12): Promise<NetWorthPoint[]> =>
    withFallback(
      () => fetchJson<NetWorthPoint[]>(months === "all" ? "/accounts/net-worth?all=true" : `/accounts/net-worth?months=${months}`),
      (demo) => demo.getNetWorth(months),
    ),

  getCategories: (): Promise<Category[]> =>
    withFallback(() => fetchJson<Category[]>("/categories"), (demo) => demo.getCategories()),

  createCategory: (input: CreateCategoryInput): Promise<Category> =>
    withFallback(
      () => fetchJson<Category>("/categories", { method: "POST", body: JSON.stringify(input) }),
      (demo) => demo.createCategory(input),
    ),

  updateCategory: (id: string, patch: UpdateCategoryInput): Promise<Category> =>
    withFallback(
      () => fetchJson<Category>(`/categories/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
      (demo) => demo.updateCategory(id, patch),
    ),

  deleteCategory: (id: string, replacement_category_id?: string | null): Promise<DeleteCategoryResult> =>
    withFallback(
      () => {
        const qs = replacement_category_id
          ? `?replacement_category_id=${encodeURIComponent(replacement_category_id)}`
          : "";
        return fetchJson<DeleteCategoryResult>(`/categories/${id}${qs}`, { method: "DELETE" });
      },
      (demo) => demo.deleteCategory(id, replacement_category_id),
    ),

  getTags: (): Promise<Tag[]> =>
    withFallback(() => fetchJson<Tag[]>("/tags"), (demo) => demo.getTags()),

  createTag: (name: string, color?: string): Promise<Tag> =>
    withFallback(
      () => fetchJson<Tag>("/tags", { method: "POST", body: JSON.stringify({ name, color }) }),
      (demo) => demo.createTag(name, color),
    ),

  getTransactions: (params?: {
    q?: string;
    unreviewed_only?: boolean;
    account_id?: string;
    limit?: number;
  }): Promise<Transaction[]> => {
    const qs = new URLSearchParams();
    if (params?.q) qs.set("q", params.q);
    if (params?.unreviewed_only) qs.set("unreviewed_only", "true");
    if (params?.account_id) qs.set("account_id", params.account_id);
    if (params?.limit !== undefined) qs.set("limit", String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return withFallback(
      () => fetchJson<Transaction[]>(`/transactions${suffix}`),
      async (demo) => {
        const rows = await demo.getTransactions(params);
        return params?.limit !== undefined ? rows.slice(0, params.limit) : rows;
      },
    );
  },

  createTransaction: (input: CreateTransactionInput): Promise<Transaction> =>
    withFallback(
      () => fetchJson<Transaction>("/transactions", { method: "POST", body: JSON.stringify(input) }),
      (demo) => demo.createTransaction(input),
    ),

  updateTransaction: (
    id: string,
    patch: Partial<Pick<Transaction, "category_id" | "merchant_name" | "notes" | "is_reviewed" | "is_hidden" | "tag_ids" | "user_locked_category">>,
  ): Promise<Transaction> =>
    withFallback(
      () => fetchJson<Transaction>(`/transactions/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
      (demo) => demo.updateTransaction(id, patch),
    ),

  deleteTransaction: (id: string): Promise<void> =>
    withFallback(
      async () => {
        await fetchJson(`/transactions/${id}`, { method: "DELETE" });
      },
      (demo) => demo.deleteTransaction(id),
    ),

  splitTransaction: (id: string, splits: TransactionSplitInput[]): Promise<Transaction[]> =>
    withFallback(
      () => fetchJson<Transaction[]>(`/transactions/${id}/split`, { method: "POST", body: JSON.stringify({ splits }) }),
      (demo) => demo.splitTransaction(id, splits),
    ),

  bulkUpdateTransactions: (
    ids: string[],
    patch: Partial<Pick<Transaction, "is_reviewed" | "category_id" | "merchant_name" | "tag_ids">>,
  ): Promise<number> =>
    withFallback(
      () => fetchJson<number>("/transactions/bulk", { method: "POST", body: JSON.stringify({ ids, ...patch }) }),
      (demo) => demo.bulkUpdateTransactions(ids, patch),
    ),

  categorizeTransactions: (opts?: {
    recategorize_suggested?: boolean;
    detect_transfers?: boolean;
  }): Promise<CategorizeSummary> =>
    withFallback(
      () =>
        fetchJson<CategorizeSummary>("/transactions/categorize", {
          method: "POST",
          body: JSON.stringify(opts ?? { recategorize_suggested: true, detect_transfers: true }),
        }),
      (demo) => demo.categorizeTransactions(opts),
    ),

  undo: (): Promise<{ undone: boolean; description?: string }> =>
    withFallback(
      () => fetchJson<{ undone: boolean; description?: string }>("/undo", { method: "POST" }),
      (demo) => demo.undo(),
    ),

  getConnections: (): Promise<Connection[]> =>
    withFallback(() => fetchJson<Connection[]>("/connections"), (demo) => demo.getConnections()),

  addConnection: (input: {
    connector_kind: ConnectorKind;
    display_name: string;
    credentials?: Record<string, string>;
    config?: Record<string, unknown>;
  }): Promise<Connection> =>
    withFallback(
      () => fetchJson<Connection>("/connections", { method: "POST", body: JSON.stringify(input) }),
      (demo) => demo.addConnection(input),
    ),

  syncAllConnections: (): Promise<SyncResult> =>
    withFallback(
      () => fetchJson<SyncResult>("/connections/sync-all", { method: "POST" }),
      (demo) => demo.syncAllConnections(),
    ),

  syncConnection: (id: string): Promise<SyncResult> =>
    withFallback(
      () => fetchJson<SyncResult>(`/connections/${id}/sync`, { method: "POST" }),
      (demo) => demo.syncConnection(id),
    ),

  checkConnectionHealth: (id: string): Promise<ConnectorHealth> =>
    withFallback(
      () => fetchJson<ConnectorHealth>(`/connections/${id}/health`),
      (demo) => demo.checkConnectionHealth(id),
    ),

  getConnectionPurgePreview: (id: string): Promise<ConnectionPurgePreview> =>
    withFallback(
      () => fetchJson<ConnectionPurgePreview>(`/connections/${id}/purge-preview`),
      (demo) => demo.getConnectionPurgePreview(id),
    ),

  getAllConnectionLinks: (): Promise<ConnectionAccountLinkInfo[]> =>
    withFallback(
      () => fetchJson<ConnectionAccountLinkInfo[]>("/connections/links"),
      (demo) => demo.getAllConnectionLinks(),
    ),

  getConnectionLinks: (id: string): Promise<ConnectionAccountLinkInfo[]> =>
    withFallback(
      () => fetchJson<ConnectionAccountLinkInfo[]>(`/connections/${id}/links`),
      (demo) => demo.getConnectionLinks(id),
    ),

  separateConnectionLink: (
    id: string,
    external_id: string,
  ): Promise<{ separated: boolean; connection_id: string; external_id: string }> =>
    withFallback(
      () =>
        fetchJson<{ separated: boolean; connection_id: string; external_id: string }>(
          `/connections/${id}/links/separate`,
          { method: "POST", body: JSON.stringify({ external_id }) },
        ),
      (demo) => demo.separateConnectionLink(id, external_id),
    ),

  deleteConnection: (
    id: string,
    opts?: { purge?: boolean; preview_revision?: string },
  ): Promise<DeleteConnectionResult> =>
    withFallback(
      () => {
        const params = new URLSearchParams();
        if (opts?.purge) params.set("purge", "true");
        if (opts?.preview_revision) params.set("preview_revision", opts.preview_revision);
        const qs = params.toString();
        return fetchJson<DeleteConnectionResult>(`/connections/${id}${qs ? `?${qs}` : ""}`, {
          method: "DELETE",
        });
      },
      (demo) => demo.deleteConnection(id, opts),
    ),

  getAccountDuplicates: (): Promise<DuplicateAccountSuggestion[]> =>
    withFallback(
      () => fetchJson<DuplicateAccountSuggestion[]>("/accounts/duplicates"),
      (demo) => demo.getAccountDuplicates(),
    ),

  mergeDuplicateAccount: (
    primary_account_id: string,
    duplicate_account_id: string,
    merge_revision: string,
    strategy?: MergeDuplicateStrategy,
  ): Promise<MergeDuplicateAccountResult> =>
    withFallback(
      () =>
        fetchJson<MergeDuplicateAccountResult>("/accounts/merge-duplicate", {
          method: "POST",
          body: JSON.stringify(
            strategy
              ? { primary_account_id, duplicate_account_id, merge_revision, strategy }
              : { primary_account_id, duplicate_account_id, merge_revision },
          ),
        }),
      (demo) => demo.mergeDuplicateAccount(
          primary_account_id,
          duplicate_account_id,
          merge_revision,
          strategy,
        ),
    ),

  getSyncSettings: (): Promise<SyncSettings> =>
    withFallback(
      () => fetchJson<SyncSettings>("/connections/sync-settings"),
      (demo) => demo.getSyncSettings(),
    ),

  updateSyncSettings: (patch: Partial<SyncSettings>): Promise<SyncSettings> =>
    withFallback(
      () =>
        fetchJson<SyncSettings>("/connections/sync-settings", {
          method: "PATCH",
          body: JSON.stringify(patch),
        }),
      (demo) => demo.updateSyncSettings(patch),
    ),

  claimSimpleFinToken: (input: {
    setup_token: string;
    display_name?: string;
    sync_now?: boolean;
    sync_in_background?: boolean;
    replace_connection_id?: string;
  }): Promise<ConnectionWithSyncResponse> =>
    withFallback(
      () =>
        fetchJson<ConnectionWithSyncResponse>("/connections/simplefin/claim", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      (demo) => demo.claimSimpleFinToken(input),
    ),

  getVaultPlaidConfig: (): Promise<VaultPlaidConfig> =>
    withFallback(
      () => fetchJson<VaultPlaidConfig>("/connections/plaid/config"),
      (demo) => demo.getVaultPlaidConfig(),
    ),

  updateVaultPlaidConfig: (input: {
    client_id: string;
    secret: string;
    environment?: PlaidEnvironment;
  }): Promise<VaultPlaidConfig> =>
    withFallback(
      () =>
        fetchJson<VaultPlaidConfig>("/connections/plaid/config", {
          method: "PUT",
          body: JSON.stringify(input),
        }),
      (demo) => demo.updateVaultPlaidConfig(input),
    ),

  createVaultPlaidLinkToken: (input?: {
    connection_id?: string;
    redirect_uri?: string;
    institution_id?: string;
  }): Promise<PlaidLinkTokenResponse> =>
    withFallback(
      () =>
        fetchJson<PlaidLinkTokenResponse>("/connections/plaid/link-token", {
          method: "POST",
          body: JSON.stringify(input ?? {}),
        }),
      (demo) => demo.createVaultPlaidLinkToken(input),
    ),

  exchangeVaultPlaidToken: (input: {
    public_token: string;
    institution_name?: string;
    institution_id?: string;
    sync_now?: boolean;
  }): Promise<ConnectionWithSyncResponse> =>
    withFallback(
      () =>
        fetchJson<ConnectionWithSyncResponse>("/connections/plaid/exchange", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      (demo) => demo.exchangeVaultPlaidToken(input),
    ),

  getManagedPlaidStatus: async (): Promise<ManagedPlaidStatus> => {
    if (forceDemoMode) {
      return {
        enabled: false,
        configured: false,
        environment: "sandbox",
        eligible: false,
        reason: null,
      };
    }
    try {
      const res = await fetchJson<Omit<ManagedPlaidStatus, "enabled">>("/plaid/status");
      return { enabled: true, ...res };
    } catch (err) {
      if (err instanceof ApiError && (err.status === 403 || err.status === 404)) {
        return {
          enabled: false,
          configured: false,
          environment: "production",
          eligible: false,
          reason: err.code === "managed_plaid_disabled" ? null : err.message,
        };
      }
      throw err;
    }
  },

  createManagedPlaidLinkToken: (input?: {
    redirect_uri?: string;
    institution_id?: string;
  }): Promise<PlaidLinkTokenResponse> =>
    fetchJson<PlaidLinkTokenResponse>("/plaid/link-token", {
      method: "POST",
      body: JSON.stringify(input ?? {}),
    }),

  exchangeManagedPlaidToken: (input: {
    public_token: string;
    institution_name?: string;
    institution_id?: string;
  }): Promise<ManagedPlaidExchangeResponse> =>
    fetchJson<ManagedPlaidExchangeResponse>("/plaid/exchange", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  getSpendPulse: (params: {
    month?: string;
    baseline?: BaselineWindow;
    pace_adjusted?: boolean;
  }): Promise<SpendPulseReport> => {
    const qs = new URLSearchParams();
    if (params.month) qs.set("month", params.month);
    if (params.baseline) qs.set("baseline", params.baseline);
    if (params.pace_adjusted !== undefined) qs.set("pace_adjusted", String(params.pace_adjusted));
    return withFallback(
      () => fetchJson<SpendPulseReport>(`/spend-pulse?${qs.toString()}`),
      (demo) => demo.getSpendPulse(params),
    );
  },

  getCashFlow: (
    month?: string,
    opts?: { includeIncomeHistory?: number },
  ): Promise<CashFlowReport> => {
    const qs = new URLSearchParams();
    if (month) qs.set("month", month);
    if (opts?.includeIncomeHistory !== undefined) {
      qs.set("include_income_history", String(opts.includeIncomeHistory));
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return withFallback(
      () => fetchJson<CashFlowReport>(`/analytics/cash-flow${suffix}`),
      (demo) => demo.getCashFlow(month, opts),
    );
  },

  getRules: (): Promise<Rule[]> =>
    withFallback(() => fetchJson<Rule[]>("/rules"), (demo) => demo.getRules()),

  dryRunRule: (rule: Pick<Rule, "conditions" | "actions">): Promise<RuleDryRunResult> =>
    withFallback(
      () => fetchJson<RuleDryRunResult>("/rules/dry-run", { method: "POST", body: JSON.stringify(rule) }),
      (demo) => demo.dryRunRule(rule),
    ),

  createRule: (input: Omit<Rule, "id" | "created_at" | "updated_at">): Promise<Rule> =>
    withFallback(
      () => fetchJson<Rule>("/rules", { method: "POST", body: JSON.stringify(input) }),
      (demo) => demo.createRule(input),
    ),

  updateRule: (id: string, patch: Partial<Rule>): Promise<Rule> =>
    withFallback(
      () => fetchJson<Rule>(`/rules/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
      (demo) => demo.updateRule(id, patch),
    ),

  deleteRule: (id: string): Promise<void> =>
    withFallback(
      async () => {
        await fetchJson(`/rules/${id}`, { method: "DELETE" });
      },
      (demo) => demo.deleteRule(id),
    ),

  reorderRules: (rule_ids: string[]): Promise<Rule[]> =>
    withFallback(
      () => fetchJson<Rule[]>("/rules/reorder", { method: "POST", body: JSON.stringify({ rule_ids }) }),
      (demo) => demo.reorderRules(rule_ids),
    ),

  applyRules: (): Promise<ApplyRulesResponse> =>
    withFallback(
      () => fetchJson<ApplyRulesResponse>("/rules/apply", { method: "POST" }),
      (demo) => demo.applyRules(),
    ),

  draftRule: (prompt: string): Promise<DraftRuleResponse> =>
    withFallback(
      () => fetchJson<DraftRuleResponse>("/ai/draft-rule", { method: "POST", body: JSON.stringify({ prompt }) }),
      (demo) => demo.draftRule(prompt),
    ),

  getRecurring: (): Promise<RecurringSeries[]> =>
    withFallback(() => fetchJson<RecurringSeries[]>("/recurring"), (demo) => demo.getRecurring()),

  detectRecurring: (): Promise<RecurringSeries[]> =>
    withFallback(
      () => fetchJson<RecurringSeries[]>("/recurring/detect", { method: "POST" }),
      (demo) => demo.detectRecurring(),
    ),

  getSavedReports: (): Promise<SavedReport[]> =>
    withFallback(() => fetchJson<SavedReport[]>("/reports"), (demo) => demo.getSavedReports()),

  createSavedReport: (input: { name: string; report_type: string; query_json: string }): Promise<SavedReport> =>
    withFallback(
      () => fetchJson<SavedReport>("/reports", { method: "POST", body: JSON.stringify(input) }),
      (demo) => demo.createSavedReport(input),
    ),

  deleteSavedReport: (id: string): Promise<void> =>
    withFallback(
      async () => {
        await fetchJson(`/reports/${id}`, { method: "DELETE" });
      },
      (demo) => demo.deleteSavedReport(id),
    ),

  getAiStatus: (): Promise<AiStatus> =>
    withFallback(() => fetchJson<AiStatus>("/ai/status"), (demo) => demo.getAiStatus()),

  updateAiConfig: (input: UpdateAiConfig): Promise<AiStatus> =>
    withFallback(
      () => fetchJson<AiStatus>("/ai/config", { method: "PATCH", body: JSON.stringify(input) }),
      (demo) => demo.updateAiConfig(input),
    ),

  discoverAiServers: (host?: string | null): Promise<AiDiscoveryResult> =>
    withFallback(
      () =>
        fetchJson<AiDiscoveryResult>("/ai/discover", {
          method: "POST",
          body: JSON.stringify({ host: host?.trim() || null }),
        }),
      (demo) => demo.discoverAiServers(host),
    ),

  listAiModels: (input: {
    endpoint: string;
    api_key?: string;
    role?: "decision" | "insights";
  }): Promise<string[]> =>
    withFallback(
      async () => {
        const res = await fetchJson<{ models: string[] }>("/ai/models", {
          method: "POST",
          body: JSON.stringify(input),
        });
        return res.models;
      },
      (demo) => demo.listAiModels(input),
    ),

  checkAiProvider: (input: CheckAiProviderInput): Promise<AiConnectivityResult> =>
    withFallback(
      () =>
        fetchJson<AiConnectivityResult>("/ai/check", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      (demo) => demo.checkAiProvider(input),
    ),

  testAiDecision: (req: DecisionRequest): Promise<DecisionResponse> =>
    withFallback(
      () => fetchJson<DecisionResponse>("/ai/test-decision", { method: "POST", body: JSON.stringify(req) }),
      (demo) => demo.testAiDecision(req),
    ),

  askHearth: (question: string, history?: AskHistoryTurn[]): Promise<InsightsAnswer> =>
    withFallback(
      () =>
        fetchJson<InsightsAnswer>("/ai/ask", {
          method: "POST",
          body: JSON.stringify(history && history.length > 0 ? { question, history } : { question }),
        }),
      (demo) => demo.askHearth(question, history),
    ),

  getNetworkLog: (scopeFilter?: PrivacyScope | "all"): Promise<NetworkLogEntry[]> =>
    withFallback(
      () => fetchJson<NetworkLogEntry[]>(`/privacy/network-log${scopeFilter && scopeFilter !== "all" ? `?scope=${scopeFilter}` : ""}`),
      (demo) => demo.getNetworkLog(scopeFilter),
    ),

  setLocalOnlyMode: (enabled: boolean): Promise<{ local_only_mode: boolean }> =>
    withFallback(
      () => fetchJson<{ local_only_mode: boolean }>("/privacy/local-only", { method: "PATCH", body: JSON.stringify({ local_only_mode: enabled }) }),
      (demo) => demo.setLocalOnlyMode(enabled),
    ),

  getVaultSummary: (): Promise<VaultResetSummary> =>
    withFallback(
      () => fetchJson<VaultResetSummary>("/privacy/vault-summary"),
      (demo) => demo.getVaultSummary(),
    ),

  resetVault: (payload: {
    confirm_phrase: string;
    acknowledge_permanent: boolean;
    clear_ai_keys?: boolean;
    expected_vault_instance_id: string;
    expected_vault_generation: number;
  }): Promise<ResetVaultResult> =>
    withFallback(
      () =>
        fetchJson<ResetVaultResult>("/privacy/reset-vault", {
          method: "POST",
          body: JSON.stringify(payload),
        }),
      (demo) => demo.resetVault(payload),
    ),

  getMonarchOptions: (): Promise<MonarchOptions> =>
    withFallback(() => fetchJson<MonarchOptions>("/import/monarch"), (demo) => demo.getMonarchOptions()),

  suggestBank: (id: string, signal?: AbortSignal): Promise<AccountCandidate | null> =>
    withFallback(
      () => fetchJson<AccountCandidate | null>("/import/monarch/suggestions/" + encodeURIComponent(id), { signal }),
      (demo) => demo.suggestBank(id),
    ),

  previewMonarch: (input: MonarchInput, signal?: AbortSignal, savedSource?: string): Promise<MonarchPreview> =>
    withFallback(
      () => fetchJson<MonarchPreview>("/import/monarch/preview", {
        method: "POST", signal, body: JSON.stringify(savedSource ? { ...input, files: [], saved_source: savedSource } : input),
      }),
      (demo) => demo.previewMonarch(input),
    ),

  getMonarchHistory: () => importRequest<ImportHistoryItem[]>("history"),

  saveMonarchDraft: (input: MonarchInput, progress: ImportProgress, draft?: DraftStamp) =>
    importRequest<DraftStamp>("history", { input, progress, draft }),

  openMonarchDraft: (id: string) => importRequest<SavedImport>(historyPath(id)),

  forgetMonarchDraft: ({ id, version }: DraftStamp) =>
    importRequest<{ removed: true }>(historyPath(id) + "/forget", { version }),

  previewMonarchPurge: ({ id, version }: DraftStamp) =>
    importRequest<PurgePreview>(historyPath(id) + "/purge", { version }),

  purgeMonarch: ({ id, version }: DraftStamp, revision: string, keep_files: boolean) =>
    importRequest<{ purged: true; redo: boolean }>(historyPath(id) + "/purge", { version, revision, keep_files }),

  reviewMonarch: async (consent: string, questions: ReviewQuestion[], signal: AbortSignal): Promise<ReviewBatchResult> => {
    if (forceDemoMode) throw new Error("This feature requires a connected vault.");
    const res = await fetch(`${API_BASE}/import/monarch/decisions`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ consent, questions }),
      signal,
    });
    if (!res.ok) {
      const { message, code } = await parseErrorBody(res);
      throw new ApiError(res.status, message, code);
    }
    const results = (await res.json()) as (ReviewAnswer | null)[];
    const header = res.headers?.get?.("x-decision-failures");
    if (header !== null && header !== undefined && header.trim() !== "") {
      const parsed = Number(header);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return attachDecisionFailures(results, Math.floor(parsed));
      }
    }
    return results;
  },

  commitMonarch: (input: MonarchInput, revision: string, draft?: DraftStamp, savedSource?: string): Promise<MonarchReceipt> =>
    withFallback(
      () => fetchJson<MonarchReceipt>("/import/monarch/commit", {
        method: "POST",
        body: JSON.stringify({
          input: savedSource ? { ...input, files: [], saved_source: savedSource } : input,
          revision,
          draft,
        }),
      }),
      (demo) => demo.commitMonarch(input, revision),
    ),

  previewImport: (content: string, format: ImportPreviewResponse["format"] = "monarch_csv"): Promise<ImportPreviewResponse> =>
    withFallback(
      () => fetchJson<ImportPreviewResponse>("/import/preview", { method: "POST", body: JSON.stringify({ content, format }) }),
      (demo) => demo.previewImport(content, format),
    ),

  commitImport: (preview: ImportPreviewResponse): Promise<ImportCommitResponse> =>
    withFallback(
      () => fetchJson<ImportCommitResponse>("/import/commit", { method: "POST", body: JSON.stringify(preview) }),
      (demo) => demo.commitImport(preview),
    ),

  getExportJsonUrl: (): string => `${API_BASE}/export/json`,

  getExportCsvUrl: (): string => `${API_BASE}/export/csv`,

  // SaaS Control Plane & Superadmin endpoints
  submitWaitlist: (input: { email: string; name?: string; note?: string }) =>
    fetchJson<{ ok: boolean; already_requested: boolean; email: string; status: string }>("/waitlist", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  deleteHousehold: () =>
    fetchJson<{ ok: boolean; deleted_household_id: string }>("/household", {
      method: "DELETE",
    }),

  getHouseholdInvites: (): Promise<HouseholdInvitesResponse> =>
    fetchJson<HouseholdInvitesResponse>("/household/invites"),

  createHouseholdInvite: (input: { email: string; role: UserRole }) =>
    fetchJson<{ invite: HouseholdInvite; invite_message: string }>("/household/invites", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  revokeHouseholdInvite: (id: string): Promise<{ ok: boolean }> =>
    fetchJson<{ ok: boolean }>(`/household/invites/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  getAdminWaitlist: (): Promise<AdminWaitlistEntry[]> =>
    fetchJson<AdminWaitlistEntry[]>("/admin/waitlist"),

  approveAdminWaitlist: (id: string, input?: { trial_days?: number; comped?: boolean }) =>
    fetchJson<{ waitlist: AdminWaitlistEntry; invite: AdminPlatformInvite; invite_message: string }>(
      `/admin/waitlist/${encodeURIComponent(id)}/approve`,
      { method: "POST", body: JSON.stringify(input ?? {}) },
    ),

  dismissAdminWaitlist: (id: string): Promise<AdminWaitlistEntry> =>
    fetchJson<AdminWaitlistEntry>(`/admin/waitlist/${encodeURIComponent(id)}/dismiss`, {
      method: "POST",
    }),

  getAdminInvites: (): Promise<AdminPlatformInvite[]> =>
    fetchJson<AdminPlatformInvite[]>("/admin/invites"),

  createAdminInvite: (input: { email: string; trial_days?: number; comped?: boolean; note?: string }) =>
    fetchJson<{ invite: AdminPlatformInvite; invite_message: string }>("/admin/invites", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  revokeAdminInvite: (id: string): Promise<{ ok: boolean }> =>
    fetchJson<{ ok: boolean }>(`/admin/invites/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  getAdminHouseholds: (): Promise<AdminHouseholdOverview[]> =>
    fetchJson<AdminHouseholdOverview[]>("/admin/households"),

  extendHouseholdTrial: (id: string, days: number) =>
    fetchJson(`/admin/households/${encodeURIComponent(id)}/extend-trial`, {
      method: "POST",
      body: JSON.stringify({ days }),
    }),

  setHouseholdComped: (id: string, comped: boolean) =>
    fetchJson(`/admin/households/${encodeURIComponent(id)}/comped`, {
      method: "PATCH",
      body: JSON.stringify({ comped }),
    }),

  getVaults: (opts?: { refresh?: boolean }): Promise<VaultListResponse> =>
    fetchJson<VaultListResponse>(opts?.refresh ? "/vaults?refresh=1" : "/vaults"),

  confirmVaultPair: (input: {
    code: string;
    device_name?: string;
    replace_primary?: boolean;
    expected_primary_vault_id?: string;
  }) =>
    fetchJson<{ ok: boolean; vault: CloudVaultInfo }>("/vaults/pair/confirm", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  revokeVault: (id: string): Promise<{ ok: boolean }> =>
    fetchJson<{ ok: boolean }>(`/vaults/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  triggerVaultUpdate: (id: string): Promise<TriggerVaultUpdateResponse> =>
    fetchJson<TriggerVaultUpdateResponse>(`/vaults/${encodeURIComponent(id)}/update`, {
      method: "POST",
    }),

  subscribeEvents: (
    onEvent: (eventName: string, data: unknown) => void,
    events: readonly string[] = DEFAULT_SSE_EVENTS,
  ): (() => void) => {
    if (forceDemoMode || typeof EventSource === "undefined") {
      return () => {};
    }
    const source = new EventSource(`${API_BASE}/events`, { withCredentials: true });
    const listeners = new Map<string, EventListener>();
    for (const evt of events) {
      const handler: EventListener = (e) => {
        const msg = e as MessageEvent<string>;
        let parsed: unknown = msg.data;
        if (typeof msg.data === "string" && msg.data.length > 0) {
          try {
            parsed = JSON.parse(msg.data);
          } catch {
            parsed = msg.data;
          }
        }
        onEvent(evt, parsed);
      };
      source.addEventListener(evt, handler);
      listeners.set(evt, handler);
    }
    return () => {
      for (const [evt, handler] of listeners) {
        source.removeEventListener(evt, handler);
      }
      source.close();
    };
  },
};
