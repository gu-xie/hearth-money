import type { Account, AccountType, AccountVisibility, AssetKind, Category } from "./types";

export interface MonarchOptions {
  accounts: Account[];
  categories: Category[];
  manual_ids: string[];
  link_suggestions?: boolean;
  saved_imports?: boolean;
  session_tags?: boolean;
  decision_pairs?: boolean;
  decision_review?: DecisionReview;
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
  category_fallbacks?: Record<string, string>;
  recategorize_matches: boolean;
  mark_categorized_reviewed: boolean;
  skip_tags: boolean;
  session_tag?: string | null;
  resolutions: Record<number, { action: Resolution; match_id: string; match_revision?: string }>;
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
  bulk_ready?: boolean;
  source_mask?: string | null;
  metadata?: {
    institution: string | null;
    kind: string | null;
    subtype: string | null;
    status: "open" | "closed" | "conflict" | "unknown";
    closed_on: string | null;
    suggested_closed_on?: string | null;
    closed_label: boolean;
    ended_early: boolean;
    transactions_ended_early?: boolean;
    inactivity_window?: "quarter" | "extended" | "over_year" | null;
    last_transaction_date?: string | null;
    has_positive_balance?: boolean;
    has_negative_balance?: boolean;
  };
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
  revision?: string;
  date: string;
  merchant: string;
  amount_cents: number;
  category: string | null;
  merchant_from_statement?: boolean;
}

export interface MonarchRow {
  row_index: number;
  posted_date: string;
  merchant_name: string;
  merchant_from_statement?: boolean;
  account_name: string;
  amount_cents: number;
  source_category: string;
  category_name: string;
  category_reason: "" | "hearth" | "rule" | "history" | "mapped" | "monarch" | "existing" | "protected" | "review";
  status: "new" | "matched" | "pending" | "repeated" | "review" | "excluded";
  reason: "new" | "account" | "cutoff" | "file" | "saved" | "exact" | "possible" | "identical" | "ambiguous" | "saved_changed" | "protected_source" | "bank_category" | "reviewed_source" | "split_source" | "transfer_source" | "omitted" | "picked" | "unavailable";
  matched?: MonarchComparison;
  bulk_eligible?: boolean;
  decision_eligible?: boolean;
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
  session_tag?: string | null;
  session_tag_id?: string | null;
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

export type MonarchStep = "files" | "accounts" | "categories" | "transactions" | "review";
export type RowFilter = "all" | "review" | "decided" | "new" | "matched" | "excluded" | "uncategorized" | "changed" | "nearby";
export interface ReviewQueue {
  filter: RowFilter;
  account: string;
  search: string;
  row: number | null;
}
export type ClearedField = "invert_balances" | "closed_on";

export interface AutoFillBadge {
  confidence: number;
  typeLabel?: string;
  inverted?: boolean;
  closedOn?: string;
}

export interface AutoFillFieldOwnership {
  type?: { beforeType?: AccountType; beforeAsset?: AssetKind | null };
  invert_balances?: { before?: boolean };
  closed_on?: { before?: string | null };
}

export interface AutoFillAccountEntry {
  badge: AutoFillBadge;
  fields: AutoFillFieldOwnership;
  created_mapping?: boolean;
}

export interface AutoMappedCategoryEntry {
  target: string;
  confidence: number;
  kind: "existing" | "new";
  label: string;
}

export interface ImportProgress {
  step: MonarchStep;
  reviewed: Record<string, string>;
  automatic: string[];
  remaining: number;
  revision: string;
  account: string | null;
  queue: ReviewQueue | null;
  accounts_reviewed?: number;
  accounts_total?: number;
  auto_filled?: Record<string, AutoFillAccountEntry>;
  cleared_fields?: Record<string, ClearedField[]>;
  auto_mapped_categories?: Record<string, AutoMappedCategoryEntry>;
  cleared_categories?: string[];
  cleared_auto_tx_rows?: number[];
}
export interface DraftStamp { id: string; version: number; source_token?: string }
export interface ImportHistoryItem extends DraftStamp {
  name: string;
  file_count: number;
  updated_at: string;
  saved: boolean;
  summary: MonarchSummary | null;
  step: MonarchStep | null;
  remaining: number | null;
  accounts_reviewed?: number | null;
  accounts_total?: number | null;
}
export interface SavedImport {
  input: MonarchInput;
  progress: ImportProgress;
  draft: DraftStamp;
  completed: boolean;
}
export interface PurgePreview {
  revision: string;
  blockers: string[];
  effects: Record<string, [number, number]>;
}
export interface DecisionReview {
  revision: string;
  providers: string[];
  mode?: "single" | "fallback" | "compare" | "demo";
  minimum: number;
  demo: boolean;
  structural_clues?: boolean;
  closure_signals?: boolean;
  category_mapping?: boolean;
  max_batch_size?: number;
}
export type ReviewQuestion =
  | {
    kind: "account";
    name: string;
    institution: string;
    declared_type: string;
    subtype: string;
    balance: "positive" | "negative" | "zero" | "unknown";
    has_transactions?: boolean;
    has_balances?: boolean;
    starts_with_year?: boolean;
    starts_with_number?: boolean;
  }
  | {
    kind: "closure";
    name: string;
    closed_label: boolean;
    ended_early: boolean;
    zero: boolean;
    account_type?: string;
    transactions_ended_early?: boolean;
    inactivity_window?: string;
    balance?: "positive" | "negative" | "zero" | "unknown";
    balance_magnitude?: "zero" | "nominal" | "moderate" | "large" | "unknown";
    has_transactions?: boolean;
    has_balances?: boolean;
  }
  | { kind: "pair"; monarch: string; hearth: string; days_apart: number }
  | { kind: "category"; source: string; direction: "outflow" | "inflow" | "mixed" };
export interface ReviewAnswer { label: string; confidence: number }
