/**
 * Lightweight in-memory stale-while-revalidate (SWR) data cache,
 * per-domain mutation-epoch staleness guard, pending-mutation barrier for undo,
 * and self-mutation SSE echo suppression for the SPA.
 */

interface CacheEntry<T> {
  value: T;
  updatedAt: number;
}

export type CacheDomain = "transactions" | "accounts" | "rules";

const ALL_DOMAINS: readonly CacheDomain[] = ["transactions", "accounts", "rules"];

const store = new Map<string, CacheEntry<unknown>>();
const suppressedSseUntil = new Map<string, number>();
const pendingMutations = new Set<Promise<unknown>>();
const domainEpochs: Record<CacheDomain, number> = {
  transactions: 0,
  accounts: 0,
  rules: 0,
};

export const DEFAULT_SSE_ECHO_WINDOW_MS = 2000;

export function getDomainEpoch(domain: CacheDomain): number {
  return domainEpochs[domain];
}

export function bumpDomainEpoch(domain: CacheDomain): number {
  domainEpochs[domain] += 1;
  return domainEpochs[domain];
}

function bumpAllDomainEpochs(): void {
  for (const domain of ALL_DOMAINS) {
    domainEpochs[domain] += 1;
  }
}

function bumpEpochsForPrefixes(prefixes: string[]): void {
  for (const prefix of prefixes) {
    if (prefix.startsWith("transactions")) domainEpochs.transactions += 1;
    if (prefix.startsWith("accounts")) domainEpochs.accounts += 1;
    if (prefix.startsWith("rules")) domainEpochs.rules += 1;
  }
}

export function getCached<T>(key: string): T | undefined {
  const entry = store.get(key);
  return entry ? (entry.value as T) : undefined;
}

export function hasCached(key: string): boolean {
  return store.has(key);
}

export function setCached<T>(key: string, value: T): T {
  store.set(key, { value, updatedAt: Date.now() });
  return value;
}

export function updateCached<T>(key: string, updater: (prev: T) => T): T | undefined {
  const entry = store.get(key);
  if (!entry) return undefined;
  const next = updater(entry.value as T);
  store.set(key, { value: next, updatedAt: Date.now() });
  return next;
}

export function invalidateCache(prefixes?: string | string[]): void {
  if (!prefixes) {
    bumpAllDomainEpochs();
    store.clear();
    return;
  }
  const list = Array.isArray(prefixes) ? prefixes : [prefixes];
  bumpEpochsForPrefixes(list);
  for (const key of Array.from(store.keys())) {
    if (list.some((prefix) => key === prefix || key.startsWith(prefix))) {
      store.delete(key);
    }
  }
}

export function clearDataCache(): void {
  bumpAllDomainEpochs();
  store.clear();
  suppressedSseUntil.clear();
}

/**
 * Records a local mutation so an immediate server SSE echo of the same event
 * back to this tab does not trigger a redundant full-app refetch storm, and
 * advances the matching domain epoch so older in-flight SWR fetches discard stale data.
 */
export function markLocalMutation(
  eventName: string,
  windowMs: number = DEFAULT_SSE_ECHO_WINDOW_MS,
): void {
  if (eventName === "transaction_updated") {
    domainEpochs.transactions += 1;
  }
  suppressedSseUntil.set(eventName, Date.now() + windowMs);
}

export function shouldSuppressSseEcho(eventName: string): boolean {
  const until = suppressedSseUntil.get(eventName);
  if (until === undefined) return false;
  if (Date.now() <= until) {
    return true;
  }
  suppressedSseUntil.delete(eventName);
  return false;
}

/**
 * Tracks an in-flight optimistic write so `performUndo()` waits for pending
 * mutations to commit on the server before invoking `POST /api/v1/undo`.
 */
export function trackLocalMutation<T>(promise: Promise<T>): Promise<T> {
  const tracked = promise.finally(() => {
    pendingMutations.delete(tracked);
  });
  pendingMutations.add(tracked);
  return tracked;
}

export async function waitForPendingMutations(): Promise<void> {
  while (pendingMutations.size > 0) {
    await Promise.allSettled(Array.from(pendingMutations));
  }
}

export const CACHE_KEYS = {
  accounts: "accounts",
  categories: "categories",
  tags: "tags",
  connections: "connections",
  rules: "rules",
  recurring: "recurring",
  savedReports: "saved-reports",
  aiStatus: "ai-status",
  netWorth: (months: number | "all") => `net-worth:${months}`,
  cashFlow: (month: string) => `cash-flow:${month}`,
  spendPulse: (month: string, baseline: string, paceAdjusted: boolean) =>
    `spend-pulse:${month}:${baseline}:${paceAdjusted ? "1" : "0"}`,
  transactions: (mode: "triage" | "all", query: string) =>
    `transactions:${mode}:${query.trim().toLowerCase()}`,
} as const;
