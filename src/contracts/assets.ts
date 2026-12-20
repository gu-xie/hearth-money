import type { Account, AssetKind } from "./types";

export const assetLabels: Record<AssetKind, string> = {
  real_estate: "Real estate",
  vehicle: "Vehicle",
  valuable: "Valuable",
  other_asset: "Other asset",
};

export function isAssetKind(value: string | null): value is AssetKind {
  return value !== null && Object.hasOwn(assetLabels, value);
}

export function assetKindOf(account: Account): AssetKind | null {
  return account.is_manual && !account.connection_id && account.currency === "USD" && account.account_type === "other" && isAssetKind(account.account_subtype)
    ? account.account_subtype : null;
}

export type AssetProvider = "zillow" | "vinaudit";
export type AssetAccess = Record<AssetProvider, boolean> & { demo: boolean; local_only: boolean };
export type AssetAccessChange =
  | { action: "save"; provider: AssetProvider; api_key: string }
  | { action: "remove"; provider: AssetProvider };

export interface AssetIndex {
  access: AssetAccess;
  assets: Array<{ account_id: string; loan_id: string | null; as_of_date: string | null; source: string | null }>;
}

export interface AssetDetails {
  account: Account;
  reference: string | null;
  loan_id: string | null;
  history: Array<{ as_of_date: string; value_cents: number; source: string }>;
}

export interface AssetEstimate {
  provider: AssetProvider;
  as_of_date: string;
  value_cents: number;
}

export interface AssetSave {
  id?: string;
  expected_updated_at?: string;
  confirm_separate?: boolean;
  kind: AssetKind;
  name: string;
  visibility: Account["visibility"];
  reference: string | null;
  loan_id: string | null;
  valuation: {
    as_of_date: string;
    value_cents: number;
    provider?: AssetProvider;
    replace_cents?: number;
  } | null;
}

export function sameAssetName(account: Account, name: string) {
  const normalize = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
  return account.is_manual && !account.connection_id && account.currency === "USD" && account.account_type === "other"
    && normalize(name) === normalize(account.name);
}

export const assetProvider = (kind: AssetKind): AssetProvider | null =>
  kind === "real_estate" ? "zillow" : kind === "vehicle" ? "vinaudit" : null;

export function assetReference(provider: AssetProvider, text: string): string | null {
  const value = text.trim();
  if (provider === "vinaudit") return /^[A-HJ-NPR-Z0-9]{17}$/i.test(value) ? value.toUpperCase() : null;
  if (/^[1-9]\d{0,17}$/.test(value)) return value;
  try {
    const url = new URL(value);
    if (!["www.zillow.com", "zillow.com"].includes(url.hostname) || url.protocol !== "https:") return null;
    return url.pathname.match(/^\/homedetails\/(?:[^/]+\/)?([1-9]\d{0,17})_zpid\/?$/)?.[1] ?? null;
  } catch { return null; }
}

export function assetSource(source: string | null): string {
  if (source === "zillow") return "Zillow";
  if (source === "vinaudit") return "VinAudit";
  if (source === "monarch_import") return "Monarch";
  if (source === "manual") return "Manual";
  return source ? "Imported" : "No history";
}

// Parse dollars without accepting scientific notation, malformed separators,
// or rounding fractions of a cent from a pasted value.
export function assetCents(text: string): number | null {
  const cleaned = text.trim().replace(/^\$\s?/, "");
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(cleaned)) return null;
  const [whole, fraction = ""] = cleaned.replaceAll(",", "").split(".");
  const cents = Number(whole + fraction.padEnd(2, "0"));
  return Number.isSafeInteger(cents) ? cents : null;
}
