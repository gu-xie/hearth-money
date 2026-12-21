const PENDING_PAIR_CODE_KEY = "hearth_pending_pair_code";
const MANUAL_CONFIRM_PAIR_CODES_KEY = "hearth_manual_confirm_pair_codes";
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

/**
 * H127/H135/M56: Read expiry-aware manual-confirm-only pairing guards from `localStorage`
 * and `sessionStorage`, acquiring each backend inside its own guarded block and pruning
 * only genuinely expired entries so live guards are never evicted during a code's lifetime.
 */
function readManualOnlyState(now: number): {
  entries: Record<string, number>;
  accessibleBackends: number;
} {
  const entries: Record<string, number> = {};
  let accessibleBackends = 0;

  const mergeBackend = (kind: "localStorage" | "sessionStorage") => {
    const store = getStorageBackend(kind);
    if (!store) return;
    try {
      const raw = store.getItem(MANUAL_CONFIRM_PAIR_CODES_KEY);
      accessibleBackends += 1;
      if (!raw) return;
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        // Legacy array format compatibility
        for (const item of parsed) {
          if (typeof item !== "string") continue;
          const norm = canonicalizePairCode(item);
          if (isValidPairCode(norm)) {
            entries[norm] = Math.max(entries[norm] ?? 0, now + MANUAL_CONFIRM_TTL_MS);
          }
        }
      } else if (parsed && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          const norm = canonicalizePairCode(k);
          if (!isValidPairCode(norm)) continue;
          if (typeof v === "number" && Number.isFinite(v) && v > now) {
            entries[norm] = Math.max(entries[norm] ?? 0, v);
          }
        }
      }
    } catch {
      // Ignore corrupt payload or restricted read on this backend
    }
  };

  mergeBackend("localStorage");
  mergeBackend("sessionStorage");
  return { entries, accessibleBackends };
}

export function markPairCodeManualOnly(code: string): void {
  if (typeof window === "undefined") return;
  const normalized = canonicalizePairCode(code);
  // H135: Reject malformed URL values before recording so junk inputs never consume storage.
  if (!isValidPairCode(normalized)) return;
  const now = Date.now();
  const { entries } = readManualOnlyState(now);
  entries[normalized] = Math.max(entries[normalized] ?? 0, now + MANUAL_CONFIRM_TTL_MS);
  const serialized = JSON.stringify(entries);

  for (const kind of ["localStorage", "sessionStorage"] as const) {
    const store = getStorageBackend(kind);
    if (!store) continue;
    try {
      store.setItem(MANUAL_CONFIRM_PAIR_CODES_KEY, serialized);
    } catch {
      // Ignore storage write errors in restricted environments
    }
  }
}

function isStorageWritable(kind: "localStorage" | "sessionStorage"): boolean {
  const store = getStorageBackend(kind);
  if (!store) return false;
  try {
    const probeKey = "__hearth_pair_storage_probe__";
    store.setItem(probeKey, "1");
    store.removeItem(probeKey);
    return true;
  } catch {
    return false;
  }
}

export function isPairCodeManualOnly(code: string): boolean {
  if (typeof window === "undefined") return false;
  const normalized = canonicalizePairCode(code);
  // Fail closed on malformed codes.
  if (!isValidPairCode(normalized)) return true;
  const { entries, accessibleBackends } = readManualOnlyState(Date.now());
  if (Object.prototype.hasOwnProperty.call(entries, normalized)) return true;
  // M56: Fail closed when neither localStorage nor sessionStorage is readable and writable
  // so auto-pairing can never bypass manual confirmation in restricted storage environments.
  if (accessibleBackends === 0) return true;
  if (!isStorageWritable("localStorage") && !isStorageWritable("sessionStorage")) return true;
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
