/**
 * Lightweight in-memory stale-while-revalidate (SWR) data cache,
 * per-domain mutation-epoch staleness guard, pending-mutation barrier for undo,
 * and self-mutation SSE echo suppression for the SPA.
 */

interface CacheEntry<T> {
  value: T;
  updatedAt: number;
  stale?: boolean;
}

export type CacheDomain = "transactions" | "accounts" | "rules";

const ALL_DOMAINS: readonly CacheDomain[] = ["transactions", "accounts", "rules"];

const store = new Map<string, CacheEntry<unknown>>();
const inFlight = new Map<string, Promise<unknown>>();
const suppressedSseUntil = new Map<string, number>();
const suppressedSseInFlight = new Map<string, number>();
const pendingMutations = new Set<Promise<unknown>>();
let sseSuppressionEpoch = 0;
const domainEpochs: Record<CacheDomain, number> = {
  transactions: 0,
  accounts: 0,
  rules: 0,
};

export const DEFAULT_SSE_ECHO_WINDOW_MS = 2000;
export const METADATA_CACHE_TTL_MS = 60_000;
export const TRANSACTIONS_CACHE_TTL_MS = 30_000;

export function getDomainEpoch(domain: CacheDomain): number {
  return domainEpochs[domain];
}

function clearInFlightByPrefixes(prefixes?: string[]): void {
  if (!prefixes) {
    inFlight.clear();
    return;
  }
  for (const key of Array.from(inFlight.keys())) {
    if (prefixes.some((prefix) => key === prefix || key.startsWith(prefix))) {
      inFlight.delete(key);
    }
  }
}

export function bumpDomainEpoch(domain: CacheDomain): number {
  domainEpochs[domain] += 1;
  clearInFlightByPrefixes([domain]);
  return domainEpochs[domain];
}

/**
 * Coalesces concurrent identical GET requests into a single in-flight promise.
 * Invalidations or domain epoch bumps evict in-flight entries so post-mutation
 * refetches never attach to pre-mutation promises.
 */
export function dedupeFetch<T>(key: string, fetcher: () => Promise<T>): Promise<T> {
  const existing = inFlight.get(key) as Promise<T> | undefined;
  if (existing) {
    return existing;
  }
  const promise = fetcher().finally(() => {
    if (inFlight.get(key) === promise) {
      inFlight.delete(key);
    }
  });
  inFlight.set(key, promise);
  return promise;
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

export function getFreshCached<T>(key: string, maxAgeMs: number): T | undefined {
  const entry = store.get(key);
  if (!entry || entry.stale) return undefined;
  return Date.now() - entry.updatedAt <= maxAgeMs ? (entry.value as T) : undefined;
}

export function hasCached(key: string): boolean {
  return store.has(key);
}

export function setCached<T>(key: string, value: T, opts?: { stale?: boolean }): T {
  store.set(key, { value, updatedAt: Date.now(), stale: opts?.stale });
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
    inFlight.clear();
    return;
  }
  const list = Array.isArray(prefixes) ? prefixes : [prefixes];
  bumpEpochsForPrefixes(list);
  clearInFlightByPrefixes(list);
  for (const key of Array.from(store.keys())) {
    if (list.some((prefix) => key === prefix || key.startsWith(prefix))) {
      store.delete(key);
    }
  }
}

export function clearDataCache(): void {
  sseSuppressionEpoch += 1;
  bumpAllDomainEpochs();
  store.clear();
  inFlight.clear();
  suppressedSseInFlight.clear();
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
    clearInFlightByPrefixes(["transactions"]);
  }
  suppressedSseUntil.set(eventName, Date.now() + windowMs);
}

export function shouldSuppressSseEcho(eventName: string): boolean {
  if ((suppressedSseInFlight.get(eventName) ?? 0) > 0) {
    return true;
  }
  const until = suppressedSseUntil.get(eventName);
  if (until === undefined) return false;
  if (Date.now() <= until) {
    return true;
  }
  suppressedSseUntil.delete(eventName);
  return false;
}

/**
 * Suppresses self-originated SSE echoes for the duration of an in-flight mutation
 * and for `windowMs` after resolved success (never arming the post-settle window on
 * rejection, and epoch-guarded against `clearDataCache()` session/test resets).
 */
export async function withSuppressedSseEcho<T>(
  events: string | readonly string[],
  fn: () => Promise<T>,
  windowMs: number = DEFAULT_SSE_ECHO_WINDOW_MS,
): Promise<T> {
  const list = Array.isArray(events) ? events : [events];
  const epoch = sseSuppressionEpoch;
  for (const ev of list) {
    suppressedSseInFlight.set(ev, (suppressedSseInFlight.get(ev) ?? 0) + 1);
  }
  try {
    const result = await fn();
    if (sseSuppressionEpoch === epoch) {
      for (const ev of list) {
        markLocalMutation(ev, windowMs);
      }
    }
    return result;
  } finally {
    if (sseSuppressionEpoch === epoch) {
      for (const ev of list) {
        const next = (suppressedSseInFlight.get(ev) ?? 1) - 1;
        if (next <= 0) {
          suppressedSseInFlight.delete(ev);
        } else {
          suppressedSseInFlight.set(ev, next);
        }
      }
    }
  }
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
  syncSettings: "sync-settings",
  netWorth: (months: number | "all") => `net-worth:${months}`,
  cashFlow: (month: string) => `cash-flow:${month}`,
  spendPulse: (month: string, baseline: string, paceAdjusted: boolean) =>
    `spend-pulse:${month}:${baseline}:${paceAdjusted ? "1" : "0"}`,
  transactions: (mode: "triage" | "all", query: string) =>
    `transactions:${mode}:${query.trim().toLowerCase()}`,
} as const;
