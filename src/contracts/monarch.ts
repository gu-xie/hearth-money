import type { Account, AccountType, AccountVisibility, AssetKind, Category } from "./types";

export interface MonarchOptions {
  accounts: Account[];
  categories: Category[];
  manual_ids: string[];
  link_suggestions?: boolean;
}

export interface MonarchFile {
  name: string;
  content: string;
  account?: string;
}

export interface AccountMapping {
  target: string;
  account_type?: AccountType;
  asset_kind?: AssetKind | null;
  visibility?: AccountVisibility;
  before?: string | null;
  closed_on?: string | null;
  invert_balances?: boolean;
  skip_balances?: boolean;
  replace_imported_balances?: boolean;
}

export type CategoryMode = "hearth" | "monarch" | "rebuild";
export type Resolution = "match" | "separate" | "pick";

export interface MonarchInput {
  files: MonarchFile[];
  mappings: Record<string, AccountMapping>;
  category_mode: CategoryMode;
  category_mappings: Record<string, string>;
  recategorize_matches: boolean;
  mark_categorized_reviewed: boolean;
  skip_tags: boolean;
  resolutions: Record<number, { action: Resolution; match_id: string }>;
  omitted_rows: number[];
  attach?: { manual_id: string; bank_id: string };
}

export interface AccountCandidate {
  id: string;
  signals: Array<"remembered" | "name" | "linked" | "mask" | "institution" | "similar" | "type" | "conflict">;
  transactions: number;
  balances: number;
}

export interface MonarchAccount {
  name: string;
  target: string | null;
  reason: "new" | "name" | "mask" | "overlap" | "balance" | "details" | "remembered" | "ambiguous";
  suggested_id: string | null;
  // Optional while a hosted client may still be talking to an older Vault.
  candidates?: AccountCandidate[];
  source_mask?: string | null;
  same_source_as?: string | null;
  issues?: string[];
  asset_kind?: AssetKind | null;
  remembered_id: string | null;
  account_type: AccountType;
  visibility: AccountVisibility;
  before: string | null;
  closed_on: string | null;
  invert_balances: boolean;
  skip_balances: boolean;
  transactions: number;
  balances: number;
  from: string;
  to: string;
  bank_from: string | null;
  new_rows: number;
  matched_rows: number;
  excluded_rows: number;
  balance_new: number;
  balance_kept: number;
  latest_balance: number | null;
  current_after: number | null;
}

export interface MonarchComparison {
  id: string;
  date: string;
  merchant: string;
  amount_cents: number;
  category: string | null;
}

export interface MonarchRow {
  row_index: number;
  posted_date: string;
  merchant_name: string;
  account_name: string;
  amount_cents: number;
  source_category: string;
  category_name: string;
  category_reason: "" | "hearth" | "rule" | "history" | "mapped" | "monarch" | "existing" | "protected" | "review";
  status: "new" | "matched" | "pending" | "repeated" | "review" | "excluded";
  reason: "new" | "account" | "cutoff" | "file" | "saved" | "exact" | "possible" | "identical" | "saved_changed" | "protected_source" | "bank_category" | "reviewed_source" | "split_source" | "transfer_source" | "omitted" | "picked" | "unavailable";
  matched?: MonarchComparison;
  nearby?: MonarchComparison[];
  resolution?: Resolution;
  tags?: string[];
}

export interface MonarchSummary {
  new_rows: number;
  matched_rows: number;
  repeated_rows: number;
  pending_rows: number;
  excluded_rows: number;
  needs_review: number;
  updated_rows: number;
  linked_rows: number;
  balance_new: number;
  balance_duplicates: number;
  balance_conflicts: number;
  balance_replaced: number;
  balance_excluded: number;
  recategorized: number;
  marked_reviewed: number;
  uncategorized: number;
  tags_added: number;
  notes_added: number;
  transfer_pairs: number;
  accounts_created: number;
  account_links_changed: number;
  connected_accounts: number;
  manual_accounts: number;
  invalid_rows: number;
}

export interface MonarchReceipt {
  summary: MonarchSummary;
  created_categories: string[];
}

export interface MonarchPreview extends MonarchReceipt {
  revision: string;
  created_tags: string[];
  files: Array<{ name: string; kind: "transactions" | "balances"; count: number; needs_account: boolean }>;
  accounts: MonarchAccount[];
  categories: Record<string, number>;
  rows: MonarchRow[];
  balance_conflicts: Array<{ account_name: string; date: string; kept: number; incoming: number; source: string; replaced: boolean }>;
  warnings: string[];
  blockers: string[];
}
