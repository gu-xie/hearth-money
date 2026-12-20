const PENDING_PAIR_CODE_KEY = "hearth_pending_pair_code";
const MANUAL_CONFIRM_PAIR_CODES_KEY = "hearth_manual_confirm_pair_codes";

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
 * H127: Persist manual-confirm-only pairing codes in `localStorage` (shared across all tabs
 * of the same origin, with `sessionStorage` fallback) so opening the same replacement URL in
 * a brand-new tab after revoking the primary still requires explicit administrator approval.
 */
function readManualOnlyStorage(): string[] {
  if (typeof window === "undefined") return [];
  const collect = (store: Storage | undefined): string[] => {
    if (!store) return [];
    try {
      const raw = store.getItem(MANUAL_CONFIRM_PAIR_CODES_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed)
        ? parsed
            .filter((v): v is string => typeof v === "string")
            .map(canonicalizePairCode)
            .filter(Boolean)
        : [];
    } catch {
      return [];
    }
  };
  const merged = new Set<string>([
    ...collect(window.localStorage),
    ...collect(window.sessionStorage),
  ]);
  return Array.from(merged);
}

export function markPairCodeManualOnly(code: string): void {
  if (typeof window === "undefined") return;
  const normalized = canonicalizePairCode(code);
  if (!normalized) return;
  const list = readManualOnlyStorage();
  if (!list.includes(normalized)) {
    list.push(normalized);
  }
  const serialized = JSON.stringify(list.slice(-20));
  try {
    window.localStorage.setItem(MANUAL_CONFIRM_PAIR_CODES_KEY, serialized);
  } catch {
    // Ignore storage access errors in restricted environments
  }
  try {
    window.sessionStorage.setItem(MANUAL_CONFIRM_PAIR_CODES_KEY, serialized);
  } catch {
    // Ignore storage access errors in restricted environments
  }
}

export function isPairCodeManualOnly(code: string): boolean {
  if (typeof window === "undefined") return false;
  const normalized = canonicalizePairCode(code);
  if (!normalized) return false;
  return readManualOnlyStorage().includes(normalized);
}

export function savePendingPairCode(code: string): void {
  if (typeof window === "undefined") return;
  const trimmed = canonicalizePairCode(code);
  if (!trimmed) return;
  try {
    window.sessionStorage.setItem(PENDING_PAIR_CODE_KEY, trimmed);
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
  if (typeof window === "undefined") return "";
  try {
    const stored = window.sessionStorage.getItem(PENDING_PAIR_CODE_KEY);
    return stored ? canonicalizePairCode(stored) : "";
  } catch {
    return "";
  }
}

export function clearPendingPairCode(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(PENDING_PAIR_CODE_KEY);
  } catch {
    // Ignore storage access errors
  }
}
