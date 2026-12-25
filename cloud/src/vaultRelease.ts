import type { Env } from "./types";

export const LATEST_RELEASE_API_URL =
  "https://api.github.com/repos/gu-xie/hearth-money/releases/latest";
export const LATEST_RELEASE_PAGE_URL =
  "https://github.com/gu-xie/hearth-money/releases/latest";

const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const NEGATIVE_CACHE_TTL_MS = 60 * 1000; // 1 minute
const FORCE_REFRESH_COOLDOWN_MS = 30 * 1000; // 30 seconds
const EDGE_CACHE_KEY = "https://hearthmoney.app/__internal/latest-vault-release-v1";

export type ReleaseFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface LatestVaultRelease {
  version: string;
  tag: string;
  url: string;
  notes: string;
  published_at: string | null;
}

export type VaultUpdateStatus = "up_to_date" | "outdated" | "unknown";

interface CacheEntry {
  release: LatestVaultRelease | null;
  fetchedAt: number;
  expiresAt: number;
}

let cachedRelease: CacheEntry | null = null;
let inFlightReleaseFetch: Promise<LatestVaultRelease | null> | null = null;

export function clearLatestVaultReleaseCache(): void {
  cachedRelease = null;
  inFlightReleaseFetch = null;
}

function getDefaultEdgeCache(): Cache | null {
  if (typeof caches === "undefined") return null;
  const candidate = (caches as unknown as { default?: Cache }).default;
  return candidate ?? null;
}

/**
 * Strictly parses a `major.minor.patch` version string (with optional leading `v`).
 * Matches the version parser in `crates/vault-agent/src/update.rs`.
 */
export function parseSemver(raw: string): [number, number, number] | null {
  const cleaned = raw.trim().replace(/^v/i, "");
  const parts = cleaned.split(".");
  if (parts.length !== 3) return null;
  const nums: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const part = parts[i];
    if (!/^(0|[1-9]\d*)$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isSafeInteger(n)) return null;
    nums[i] = n;
  }
  return nums;
}

export function compareSemver(a: string, b: string): -1 | 0 | 1 | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] < pb[i]) return -1;
    if (pa[i] > pb[i]) return 1;
  }
  return 0;
}

export function evaluateVaultUpdateStatus(
  runningVersion: string,
  latestVersion: string | null | undefined,
): { update_status: VaultUpdateStatus; is_outdated: boolean } {
  if (!runningVersion || !latestVersion) {
    return { update_status: "unknown", is_outdated: false };
  }
  const cmp = compareSemver(runningVersion, latestVersion);
  if (cmp === null) {
    return { update_status: "unknown", is_outdated: false };
  }
  if (cmp < 0) {
    return { update_status: "outdated", is_outdated: true };
  }
  return { update_status: "up_to_date", is_outdated: false };
}

function sanitizeReleaseNotes(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return "";
  return raw
    .replace(/[^\S\n]+/g, " ")
    // Strip ASCII control characters except newline
    .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "")
    .trim()
    .slice(0, 4000);
}

export async function fetchLatestVaultRelease(
  env?: Env,
  releaseFetch?: ReleaseFetch,
  forceRefresh = false,
): Promise<LatestVaultRelease | null> {
  const overrideRaw = env?.LATEST_VAULT_VERSION?.trim();
  if (overrideRaw) {
    const parsed = parseSemver(overrideRaw);
    if (parsed) {
      const version = parsed.join(".");
      const tag = `v${version}`;
      return {
        version,
        tag,
        url: `https://github.com/gu-xie/hearth-money/releases/tag/${tag}`,
        notes: "",
        published_at: null,
      };
    }
  }

  const useCache = !releaseFetch;
  const now = Date.now();
  if (useCache && cachedRelease) {
    if (!forceRefresh && cachedRelease.expiresAt > now) {
      return cachedRelease.release;
    }
    if (forceRefresh && now - cachedRelease.fetchedAt < FORCE_REFRESH_COOLDOWN_MS) {
      return cachedRelease.release;
    }
  }

  if (useCache && !forceRefresh) {
    const edgeCache = getDefaultEdgeCache();
    if (edgeCache) {
      try {
        const hit = await edgeCache.match(EDGE_CACHE_KEY);
        if (hit) {
          const parsed = (await hit.json()) as { release: LatestVaultRelease | null };
          cachedRelease = {
            release: parsed.release ?? null,
            fetchedAt: now,
            expiresAt: now + (parsed.release ? CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS),
          };
          return cachedRelease.release;
        }
      } catch {
        // Ignore edge cache read failures.
      }
    }
  }

  if (useCache && inFlightReleaseFetch) {
    return inFlightReleaseFetch;
  }

  const runFetch = async (): Promise<LatestVaultRelease | null> => {
    const fetcher: ReleaseFetch = releaseFetch ?? ((input, init) => fetch(input, init));
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "Hearth-Money-Cloud",
    };
    if (env?.GITHUB_TOKEN?.trim()) {
      headers.Authorization = `Bearer ${env.GITHUB_TOKEN.trim()}`;
    }

    const writeCache = async (release: LatestVaultRelease | null, ttlMs: number) => {
      if (!useCache) return;
      const fetchedAt = Date.now();
      cachedRelease = { release, fetchedAt, expiresAt: fetchedAt + ttlMs };
      const edgeCache = getDefaultEdgeCache();
      if (edgeCache) {
        const ttlSec = Math.max(1, Math.floor(ttlMs / 1000));
        await edgeCache
          .put(
            EDGE_CACHE_KEY,
            new Response(JSON.stringify({ release }), {
              headers: {
                "content-type": "application/json",
                "cache-control": `public, max-age=${ttlSec}`,
              },
            }),
          )
          .catch(() => {});
      }
    };

    try {
      const resp = await fetcher(LATEST_RELEASE_API_URL, {
        method: "GET",
        headers,
      });
      if (!resp.ok) {
        await writeCache(null, NEGATIVE_CACHE_TTL_MS);
        return null;
      }
      const data = (await resp.json()) as {
        tag_name?: unknown;
        html_url?: unknown;
        body?: unknown;
        draft?: unknown;
        prerelease?: unknown;
        published_at?: unknown;
      };
      if (data.draft === true || data.prerelease === true) {
        await writeCache(null, NEGATIVE_CACHE_TTL_MS);
        return null;
      }
      const tag = typeof data.tag_name === "string" ? data.tag_name.trim() : "";
      const parsed = parseSemver(tag);
      if (!parsed) {
        await writeCache(null, NEGATIVE_CACHE_TTL_MS);
        return null;
      }
      const version = parsed.join(".");
      const release: LatestVaultRelease = {
        version,
        tag: tag.startsWith("v") ? tag : `v${version}`,
        url:
          typeof data.html_url === "string" && data.html_url.startsWith("https://")
            ? data.html_url
            : LATEST_RELEASE_PAGE_URL,
        notes: sanitizeReleaseNotes(data.body),
        published_at: typeof data.published_at === "string" ? data.published_at : null,
      };
      await writeCache(release, CACHE_TTL_MS);
      return release;
    } catch {
      await writeCache(null, NEGATIVE_CACHE_TTL_MS);
      return null;
    }
  };

  if (!useCache) {
    return runFetch();
  }
  const promise = runFetch().finally(() => {
    if (inFlightReleaseFetch === promise) {
      inFlightReleaseFetch = null;
    }
  });
  inFlightReleaseFetch = promise;
  return promise;
}
