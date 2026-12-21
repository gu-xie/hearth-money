const PENDING_PAIR_CODE_KEY = "hearth_pending_pair_code";
const LEGACY_MANUAL_CONFIRM_PAIR_CODES_KEY = "hearth_manual_confirm_pair_codes";
// H139: Independently keyed per canonical code so concurrent tabs writing different codes
// can never clobber each other via a racy read-modify-write of a shared JSON blob.
const MANUAL_CONFIRM_PAIR_CODE_PREFIX = "hearth_manual_confirm_pair_code:";
// Covers the Cloud Worker's 10-minute PAIRING_TTL_MS with generous clock-skew margin (H135).
const MANUAL_CONFIRM_TTL_MS = 30 * 60 * 1000;
const PAIR_CODE_PATTERN = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;

/**
 * H120: Match the Cloud Worker's `normalizePairingCode` semantics so equivalent spellings
 * (`ABCD-EFGH`, `ABCDEFGH`, `abcd efgh`) always share one canonical key.
 */
export function canonicalizePairCode(raw: string): string {
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (cleaned.length === 8) {
    return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
  }
  return cleaned;
}

/**
 * H135: True only for structurally valid 8-character pairing codes (`XXXX-XXXX`).
 */
export function isValidPairCode(raw: string): boolean {
  return PAIR_CODE_PATTERN.test(canonicalizePairCode(raw));
}

/**
 * M56: Acquire a Web Storage backend strictly inside its own `try / catch` so a browser
 * throwing `SecurityError` on `window.localStorage` or `window.sessionStorage` never aborts
 * consulting the other backend.
 */
function getStorageBackend(kind: "localStorage" | "sessionStorage"): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window[kind] ?? null;
  } catch {
    return null;
  }
}

/**
 * M59: Verify a single storage backend supports a full write -> read-back -> remove round-trip
 * so split read-only / write-only backends can never falsely authorize automatic pairing.
 */
function isBackendRoundTripCapable(kind: "localStorage" | "sessionStorage"): boolean {
  const store = getStorageBackend(kind);
  if (!store) return false;
  try {
    const probeKey = "__hearth_pair_storage_probe__";
    const probeVal = String(Date.now());
    store.setItem(probeKey, probeVal);
    const readBack = store.getItem(probeKey);
    store.removeItem(probeKey);
    return readBack === probeVal;
  } catch {
    return false;
  }
}

export function readUrlPairCode(): string {
  if (typeof window === "undefined") return "";
  const hashQuery = window.location.hash.split("?")[1] ?? "";
  const fromHash = new URLSearchParams(hashQuery).get("code");
  if (fromHash?.trim()) return canonicalizePairCode(fromHash);
  const fromSearch = new URLSearchParams(window.location.search).get("code");
  return fromSearch?.trim() ? canonicalizePairCode(fromSearch) : "";
}

export function clearUrlPairCode(): void {
  if (typeof window === "undefined") return;
  try {
    if (window.location.search && new URLSearchParams(window.location.search).has("code")) {
      const url = new URL(window.location.href);
      url.searchParams.delete("code");
      const cleanedSearch = url.search;
      window.history.replaceState(
        window.history.state,
        "",
        `${url.pathname}${cleanedSearch}${url.hash}`,
      );
    }
  } catch {
    // Ignore history API restrictions in non-standard environments
  }
  if (window.location.hash.includes("code=")) {
    window.location.hash = "#/vault";
  }
}

function pairCodeKey(normalized: string): string {
  return `${MANUAL_CONFIRM_PAIR_CODE_PREFIX}${normalized}`;
}

function pruneExpiredKeys(store: Storage, now: number): void {
  try {
    const expired: string[] = [];
    for (let i = 0; i < store.length; i += 1) {
      const k = store.key(i);
      if (!k || !k.startsWith(MANUAL_CONFIRM_PAIR_CODE_PREFIX)) continue;
      const raw = store.getItem(k);
      const exp = raw ? Number(raw) : NaN;
      if (!Number.isFinite(exp) || exp <= now) {
        expired.push(k);
      }
    }
    for (const k of expired) {
      store.removeItem(k);
    }
  } catch {
    // Ignore restricted enumeration or cleanup failures
  }
}

function hasLiveGuardInBackend(
  kind: "localStorage" | "sessionStorage",
  normalized: string,
  now: number,
): boolean {
  const store = getStorageBackend(kind);
  if (!store) return false;
  try {
    const key = pairCodeKey(normalized);
    const direct = store.getItem(key);
    if (direct !== null) {
      const exp = Number(direct);
      if (Number.isFinite(exp) && exp > now) {
        return true;
      }
      try {
        store.removeItem(key);
      } catch {
        // Ignore cleanup failure
      }
    }
    // Backwards compatibility with legacy shared-object / array key if present.
    const legacyRaw = store.getItem(LEGACY_MANUAL_CONFIRM_PAIR_CODES_KEY);
    if (!legacyRaw) return false;
    const parsed = JSON.parse(legacyRaw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.some(
        (item) => typeof item === "string" && canonicalizePairCode(item) === normalized,
      );
    }
    if (parsed && typeof parsed === "object") {
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (
          canonicalizePairCode(k) === normalized &&
          typeof v === "number" &&
          Number.isFinite(v) &&
          v > now
        ) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function markPairCodeManualOnly(code: string): void {
  if (typeof window === "undefined") return;
  const normalized = canonicalizePairCode(code);
  // H135: Reject malformed URL values before recording so junk inputs never consume storage.
  if (!isValidPairCode(normalized)) return;
  const now = Date.now();
  const expiresAt = String(now + MANUAL_CONFIRM_TTL_MS);
  const key = pairCodeKey(normalized);

  for (const kind of ["localStorage", "sessionStorage"] as const) {
    const store = getStorageBackend(kind);
    if (!store) continue;
    pruneExpiredKeys(store, now);
    try {
      store.setItem(key, expiresAt);
    } catch {
      // Ignore storage write errors in restricted environments
    }
  }
}

export function isPairCodeManualOnly(code: string): boolean {
  if (typeof window === "undefined") return false;
  const normalized = canonicalizePairCode(code);
  // Fail closed on malformed codes.
  if (!isValidPairCode(normalized)) return true;
  const now = Date.now();
  // Check both backends independently so a throwing getter on one never prevents reading the other.
  if (hasLiveGuardInBackend("localStorage", normalized, now)) return true;
  if (hasLiveGuardInBackend("sessionStorage", normalized, now)) return true;
  // M59: Cross-tab guard persistence requires `localStorage` itself to support a full
  // write -> read-back -> remove round-trip; session-only, read-only, write-only, or
  // blocked storage fails closed so auto-pairing never bypasses manual confirmation.
  if (!isBackendRoundTripCapable("localStorage")) return true;
  return false;
}

export function savePendingPairCode(code: string): void {
  if (typeof window === "undefined") return;
  const trimmed = canonicalizePairCode(code);
  if (!trimmed) return;
  const store = getStorageBackend("sessionStorage");
  if (!store) return;
  try {
    store.setItem(PENDING_PAIR_CODE_KEY, trimmed);
  } catch {
    // Ignore storage access errors in restricted environments
  }
}

export function readPendingPairCode(): string {
  const fromUrl = readUrlPairCode();
  if (fromUrl) {
    savePendingPairCode(fromUrl);
    return fromUrl;
  }
  const store = getStorageBackend("sessionStorage");
  if (!store) return "";
  try {
    const stored = store.getItem(PENDING_PAIR_CODE_KEY);
    return stored ? canonicalizePairCode(stored) : "";
  } catch {
    return "";
  }
}

export function clearPendingPairCode(): void {
  const store = getStorageBackend("sessionStorage");
  if (!store) return;
  try {
    store.removeItem(PENDING_PAIR_CODE_KEY);
  } catch {
    // Ignore storage access errors
  }
}
