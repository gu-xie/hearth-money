import type { Transaction } from "../../contracts/types";
import { formatYearMonth, shiftYearMonth } from "../../utils/date";

export type LedgerSortOrder =
  | "date_desc"
  | "date_asc"
  | "amount_desc"
  | "amount_asc"
  | "merchant_asc";

export type DatePresetId =
  | "all"
  | "this_month"
  | "last_month"
  | "30d"
  | "90d"
  | "ytd"
  | "month"
  | "custom";

export interface LedgerFilterState {
  text: string;
  accounts: string[];
  excludeAccounts: string[];
  categories: string[];
  excludeCategories: string[];
  tags: string[];
  excludeTags: string[];
  tagIds?: string[];
  excludeTagIds?: string[];
  month: string;
  afterDate: string;
  beforeDate: string;
  minAmount: string;
  maxAmount: string;
  minAmountStrict: boolean;
  maxAmountStrict: boolean;
  direction: "all" | "outflow" | "inflow";
  reviewStatus: "all" | "unreviewed" | "reviewed";
  postedStatus: "all" | "pending" | "posted";
  transferMode: "all" | "exclude" | "only";
  categoryStatus: "all" | "uncategorized" | "categorized";
  notesFilter: "all" | "has_notes" | "no_notes";
  splitFilter: "all" | "only" | "exclude";
  showHidden: boolean;
  monarchOnly: boolean;
}

export type FilterFacetId = "date" | "account" | "category" | "amount" | "status" | "tag";

export interface ActiveFilterChip {
  id: string;
  facet: FilterFacetId;
  label: string;
  exclude?: boolean;
  remove: (state: LedgerFilterState) => LedgerFilterState;
}

export const EMPTY_LEDGER_FILTER_STATE: LedgerFilterState = {
  text: "",
  accounts: [],
  excludeAccounts: [],
  categories: [],
  excludeCategories: [],
  tags: [],
  excludeTags: [],
  tagIds: [],
  excludeTagIds: [],
  month: "",
  afterDate: "",
  beforeDate: "",
  minAmount: "",
  maxAmount: "",
  minAmountStrict: false,
  maxAmountStrict: false,
  direction: "all",
  reviewStatus: "all",
  postedStatus: "all",
  transferMode: "all",
  categoryStatus: "all",
  notesFilter: "all",
  splitFilter: "all",
  showHidden: false,
  monarchOnly: false,
};

export function getTodayLocalIso(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function getCurrentLocalYearMonth(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

export function shiftLocalDays(days: number, now = new Date()): string {
  const copy = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
  return getTodayLocalIso(copy);
}

function quoteFilterValue(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/[\s"\\]/.test(trimmed)) {
    const escaped = trimmed.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `"${escaped}"`;
  }
  return trimmed;
}

function pushUniqueCI(arr: string[], value: string): void {
  const trimmed = value.trim();
  if (!trimmed) return;
  const lower = trimmed.toLowerCase();
  if (!arr.some((v) => v.toLowerCase() === lower)) {
    arr.push(trimmed);
  }
}

export function tokenizeFilterQuery(input: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes && ch === "\\" && i + 1 < input.length && (input[i + 1] === '"' || input[i + 1] === "\\")) {
      cur += input[++i];
    } else if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (/\s/.test(ch) && !inQuotes) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function stripDollarSign(raw: string): string {
  return raw.trim().replace(/^\$/, "").replace(/,/g, "");
}

export function isValidFilterAmount(raw: string): boolean {
  const cleaned = stripDollarSign(raw);
  if (!cleaned) return false;
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(cleaned)) return false;
  return Number.isFinite(Number(cleaned));
}

export function parseLedgerFilterQuery(raw: string): LedgerFilterState {
  const state: LedgerFilterState = {
    ...EMPTY_LEDGER_FILTER_STATE,
    accounts: [],
    excludeAccounts: [],
    categories: [],
    excludeCategories: [],
    tags: [],
    excludeTags: [],
    tagIds: [],
    excludeTagIds: [],
  };
  const trimmed = raw.trim();
  if (!trimmed) return state;

  const textParts: string[] = [];
  for (const token of tokenizeFilterQuery(trimmed)) {
    const lower = token.toLowerCase();
    if (lower.startsWith("amount:")) {
      const rest = token.slice("amount:".length).trim();
      if (rest.startsWith(">=")) {
        const val = stripDollarSign(rest.slice(2));
        if (isValidFilterAmount(val)) {
          state.minAmount = val;
          state.minAmountStrict = false;
        }
      } else if (rest.startsWith(">")) {
        const val = stripDollarSign(rest.slice(1));
        if (isValidFilterAmount(val)) {
          state.minAmount = val;
          state.minAmountStrict = true;
        }
      } else if (rest.startsWith("<=")) {
        const val = stripDollarSign(rest.slice(2));
        if (isValidFilterAmount(val)) {
          state.maxAmount = val;
          state.maxAmountStrict = false;
        }
      } else if (rest.startsWith("<")) {
        const val = stripDollarSign(rest.slice(1));
        if (isValidFilterAmount(val)) {
          state.maxAmount = val;
          state.maxAmountStrict = true;
        }
      } else if (rest) {
        const cleaned = stripDollarSign(rest);
        if (isValidFilterAmount(cleaned)) {
          state.minAmount = cleaned;
          state.maxAmount = cleaned;
          state.minAmountStrict = false;
          state.maxAmountStrict = false;
        }
      }
    } else if (lower.startsWith("category:")) {
      const val = token.slice("category:".length).trim();
      if (val.toLowerCase() === "uncategorized" || val.toLowerCase() === "other income") {
        pushUniqueCI(state.categories, "Uncategorized");
      } else if (val) {
        pushUniqueCI(state.categories, val);
      }
    } else if (lower.startsWith("-category:")) {
      const val = token.slice("-category:".length).trim();
      if (val.toLowerCase() === "uncategorized" || val.toLowerCase() === "other income") {
        pushUniqueCI(state.excludeCategories, "Uncategorized");
      } else if (val) {
        pushUniqueCI(state.excludeCategories, val);
      }
    } else if (lower.startsWith("account:")) {
      const val = token.slice("account:".length).trim();
      if (val) pushUniqueCI(state.accounts, val);
    } else if (lower.startsWith("-account:")) {
      const val = token.slice("-account:".length).trim();
      if (val) pushUniqueCI(state.excludeAccounts, val);
    } else if (lower.startsWith("tag_id:")) {
      const val = token.slice("tag_id:".length).trim();
      if (val && !state.tagIds!.includes(val)) state.tagIds!.push(val);
    } else if (lower.startsWith("-tag_id:")) {
      const val = token.slice("-tag_id:".length).trim();
      if (val && !state.excludeTagIds!.includes(val)) state.excludeTagIds!.push(val);
    } else if (lower.startsWith("tag:")) {
      const val = token.slice("tag:".length).trim();
      if (val) pushUniqueCI(state.tags, val);
    } else if (lower.startsWith("-tag:")) {
      const val = token.slice("-tag:".length).trim();
      if (val) pushUniqueCI(state.excludeTags, val);
    } else if (lower.startsWith("month:")) {
      const val = token.slice("month:".length).trim();
      if (/^\d{4}-\d{2}$/.test(val)) {
        state.month = val;
      }
    } else if (lower.startsWith("after:")) {
      const val = token.slice("after:".length).trim();
      if (val) state.afterDate = val;
    } else if (lower.startsWith("before:")) {
      const val = token.slice("before:".length).trim();
      if (val) state.beforeDate = val;
    } else if (lower === "has:notes" || lower === "has:note") {
      state.notesFilter = "has_notes";
    } else if (lower === "-has:notes" || lower === "-has:note" || lower === "is:no-notes") {
      state.notesFilter = "no_notes";
    } else if (lower === "-is:transfer" || lower === "is:not-transfer" || lower === "is:non-transfer") {
      state.transferMode = "exclude";
    } else if (lower === "is:transfer") {
      state.transferMode = "only";
    } else if (lower === "is:unreviewed") {
      state.reviewStatus = "unreviewed";
    } else if (lower === "is:reviewed") {
      state.reviewStatus = "reviewed";
    } else if (lower === "is:pending") {
      state.postedStatus = "pending";
    } else if (lower === "is:posted" || lower === "-is:pending") {
      state.postedStatus = "posted";
    } else if (lower === "is:uncategorized") {
      state.categoryStatus = "uncategorized";
    } else if (lower === "is:categorized") {
      state.categoryStatus = "categorized";
    } else if (lower === "is:inflow" || lower === "is:income") {
      state.direction = "inflow";
    } else if (lower === "is:outflow" || lower === "is:expense") {
      state.direction = "outflow";
    } else if (lower === "is:split") {
      state.splitFilter = "only";
    } else if (lower === "-is:split") {
      state.splitFilter = "exclude";
    } else if (lower === "is:monarch") {
      state.monarchOnly = true;
    } else if (lower === "is:hidden") {
      state.showHidden = true;
    } else if (lower.startsWith("is:")) {
      // Ignore unrecognized is:* flags to stay in sync with backend parser.
    } else {
      textParts.push(token);
    }
  }

  state.text = textParts.join(" ");
  return state;
}

export function serializeLedgerFilterState(state: LedgerFilterState): string {
  const parts: string[] = [];

  if (state.month) parts.push(`month:${state.month}`);
  if (state.afterDate) parts.push(`after:${state.afterDate}`);
  if (state.beforeDate) parts.push(`before:${state.beforeDate}`);

  if (state.transferMode === "exclude") parts.push("-is:transfer");
  else if (state.transferMode === "only") parts.push("is:transfer");

  if (state.direction === "outflow") parts.push("is:outflow");
  else if (state.direction === "inflow") parts.push("is:inflow");

  if (state.reviewStatus === "unreviewed") parts.push("is:unreviewed");
  else if (state.reviewStatus === "reviewed") parts.push("is:reviewed");

  if (state.postedStatus === "pending") parts.push("is:pending");
  else if (state.postedStatus === "posted") parts.push("is:posted");

  if (state.categoryStatus === "uncategorized") parts.push("is:uncategorized");
  else if (state.categoryStatus === "categorized") parts.push("is:categorized");

  if (state.notesFilter === "has_notes") parts.push("has:notes");
  else if (state.notesFilter === "no_notes") parts.push("-has:notes");

  if (state.splitFilter === "only") parts.push("is:split");
  else if (state.splitFilter === "exclude") parts.push("-is:split");
  if (state.monarchOnly) parts.push("is:monarch");
  if (state.showHidden) parts.push("is:hidden");

  const minClean = isValidFilterAmount(state.minAmount) ? stripDollarSign(state.minAmount) : "";
  const maxClean = isValidFilterAmount(state.maxAmount) ? stripDollarSign(state.maxAmount) : "";
  if (minClean && maxClean && minClean === maxClean && !state.minAmountStrict && !state.maxAmountStrict) {
    parts.push(`amount:${minClean}`);
  } else {
    if (minClean) parts.push(`amount:${state.minAmountStrict ? ">" : ">="}${minClean}`);
    if (maxClean) parts.push(`amount:${state.maxAmountStrict ? "<" : "<="}${maxClean}`);
  }

  for (const a of state.accounts) {
    const q = quoteFilterValue(a);
    if (q) parts.push(`account:${q}`);
  }
  for (const a of state.excludeAccounts) {
    const q = quoteFilterValue(a);
    if (q) parts.push(`-account:${q}`);
  }
  for (const c of state.categories) {
    const q = quoteFilterValue(c);
    if (q) parts.push(`category:${q}`);
  }
  for (const c of state.excludeCategories) {
    const q = quoteFilterValue(c);
    if (q) parts.push(`-category:${q}`);
  }
  for (const t of state.tags) {
    const q = quoteFilterValue(t);
    if (q) parts.push(`tag:${q}`);
  }
  for (const t of state.excludeTags) {
    const q = quoteFilterValue(t);
    if (q) parts.push(`-tag:${q}`);
  }
  for (const id of state.tagIds ?? []) {
    if (id.trim()) parts.push(`tag_id:${id.trim()}`);
  }
  for (const id of state.excludeTagIds ?? []) {
    if (id.trim()) parts.push(`-tag_id:${id.trim()}`);
  }

  if (state.text.trim()) {
    parts.push(state.text.trim());
  }

  return parts.join(" ");
}

export function detectDatePreset(state: LedgerFilterState, now = new Date()): DatePresetId {
  const thisMonth = getCurrentLocalYearMonth(now);
  const lastMonth = shiftYearMonth(thisMonth, -1);
  if (state.month && !state.afterDate && !state.beforeDate) {
    if (state.month === thisMonth) return "this_month";
    if (state.month === lastMonth) return "last_month";
    return "month";
  }
  if (!state.month && !state.afterDate && !state.beforeDate) {
    return "all";
  }
  const today = getTodayLocalIso(now);
  const d30 = shiftLocalDays(-29, now);
  const d90 = shiftLocalDays(-89, now);
  const ytdStart = `${now.getFullYear()}-01-01`;
  if (!state.month && (!state.beforeDate || state.beforeDate === today)) {
    if (state.afterDate === d30) return "30d";
    if (state.afterDate === d90) return "90d";
    if (state.afterDate === ytdStart) return "ytd";
  }
  return "custom";
}

export function applyDatePreset(
  state: LedgerFilterState,
  preset: Exclude<DatePresetId, "month" | "custom">,
  now = new Date(),
): LedgerFilterState {
  const thisMonth = getCurrentLocalYearMonth(now);
  const today = getTodayLocalIso(now);
  switch (preset) {
    case "all":
      return { ...state, month: "", afterDate: "", beforeDate: "" };
    case "this_month":
      return { ...state, month: thisMonth, afterDate: "", beforeDate: "" };
    case "last_month":
      return { ...state, month: shiftYearMonth(thisMonth, -1), afterDate: "", beforeDate: "" };
    case "30d":
      return { ...state, month: "", afterDate: shiftLocalDays(-29, now), beforeDate: today };
    case "90d":
      return { ...state, month: "", afterDate: shiftLocalDays(-89, now), beforeDate: today };
    case "ytd":
      return { ...state, month: "", afterDate: `${now.getFullYear()}-01-01`, beforeDate: today };
  }
}

export function formatDateFilterLabel(state: LedgerFilterState, now = new Date()): string | null {
  const preset = detectDatePreset(state, now);
  switch (preset) {
    case "all":
      return null;
    case "this_month":
      return `This Month (${formatYearMonth(state.month, "short")})`;
    case "last_month":
      return `Last Month (${formatYearMonth(state.month, "short")})`;
    case "30d":
      return "Last 30 Days";
    case "90d":
      return "Last 90 Days";
    case "ytd":
      return "Year to Date";
    case "month":
      return formatYearMonth(state.month, "short");
    case "custom": {
      if (state.afterDate && state.beforeDate) return `${state.afterDate} → ${state.beforeDate}`;
      if (state.afterDate) return `From ${state.afterDate}`;
      if (state.beforeDate) return `Through ${state.beforeDate}`;
      return null;
    }
  }
}

export function buildActiveFilterChips(state: LedgerFilterState, now = new Date()): ActiveFilterChip[] {
  const chips: ActiveFilterChip[] = [];

  const dateLabel = formatDateFilterLabel(state, now);
  if (dateLabel) {
    chips.push({
      id: "date",
      facet: "date",
      label: `Date: ${dateLabel}`,
      remove: (s) => ({ ...s, month: "", afterDate: "", beforeDate: "" }),
    });
  }

  for (const acct of state.accounts) {
    chips.push({
      id: `acct:${acct.toLowerCase()}`,
      facet: "account",
      label: `Account: ${acct}`,
      remove: (s) => ({
        ...s,
        accounts: s.accounts.filter((a) => a.toLowerCase() !== acct.toLowerCase()),
      }),
    });
  }
  for (const acct of state.excludeAccounts) {
    chips.push({
      id: `ex-acct:${acct.toLowerCase()}`,
      facet: "account",
      label: `Not Account: ${acct}`,
      exclude: true,
      remove: (s) => ({
        ...s,
        excludeAccounts: s.excludeAccounts.filter((a) => a.toLowerCase() !== acct.toLowerCase()),
      }),
    });
  }

  for (const cat of state.categories) {
    chips.push({
      id: `cat:${cat.toLowerCase()}`,
      facet: "category",
      label: `Category: ${cat}`,
      remove: (s) => ({
        ...s,
        categories: s.categories.filter((c) => c.toLowerCase() !== cat.toLowerCase()),
      }),
    });
  }
  for (const cat of state.excludeCategories) {
    chips.push({
      id: `ex-cat:${cat.toLowerCase()}`,
      facet: "category",
      label: `Not Category: ${cat}`,
      exclude: true,
      remove: (s) => ({
        ...s,
        excludeCategories: s.excludeCategories.filter((c) => c.toLowerCase() !== cat.toLowerCase()),
      }),
    });
  }

  if (state.categoryStatus === "uncategorized") {
    chips.push({
      id: "status:uncategorized",
      facet: "category",
      label: "Uncategorized only",
      remove: (s) => ({ ...s, categoryStatus: "all" }),
    });
  } else if (state.categoryStatus === "categorized") {
    chips.push({
      id: "status:categorized",
      facet: "category",
      label: "Categorized only",
      remove: (s) => ({ ...s, categoryStatus: "all" }),
    });
  }

  if (state.direction === "outflow") {
    chips.push({
      id: "dir:outflow",
      facet: "amount",
      label: "Outflows (−)",
      remove: (s) => ({ ...s, direction: "all" }),
    });
  } else if (state.direction === "inflow") {
    chips.push({
      id: "dir:inflow",
      facet: "amount",
      label: "Inflows (+)",
      remove: (s) => ({ ...s, direction: "all" }),
    });
  }

  const minC = isValidFilterAmount(state.minAmount) ? stripDollarSign(state.minAmount) : "";
  const maxC = isValidFilterAmount(state.maxAmount) ? stripDollarSign(state.maxAmount) : "";
  if (minC || maxC) {
    let amtLabel: string;
    if (minC && maxC && minC === maxC && !state.minAmountStrict && !state.maxAmountStrict) {
      amtLabel = `Amount: $${minC}`;
    } else if (minC && maxC) {
      amtLabel =
        state.minAmountStrict || state.maxAmountStrict
          ? `Amount: ${state.minAmountStrict ? ">" : "≥"} $${minC} & ${state.maxAmountStrict ? "<" : "≤"} $${maxC}`
          : `Amount: $${minC}–$${maxC}`;
    } else if (minC) {
      amtLabel = `Amount: ${state.minAmountStrict ? ">" : "≥"} $${minC}`;
    } else {
      amtLabel = `Amount: ${state.maxAmountStrict ? "<" : "≤"} $${maxC}`;
    }
    chips.push({
      id: "amount",
      facet: "amount",
      label: amtLabel,
      remove: (s) => ({
        ...s,
        minAmount: "",
        maxAmount: "",
        minAmountStrict: false,
        maxAmountStrict: false,
      }),
    });
  }

  if (state.reviewStatus === "unreviewed") {
    chips.push({
      id: "status:unreviewed",
      facet: "status",
      label: "Unreviewed",
      remove: (s) => ({ ...s, reviewStatus: "all" }),
    });
  } else if (state.reviewStatus === "reviewed") {
    chips.push({
      id: "status:reviewed",
      facet: "status",
      label: "Reviewed",
      remove: (s) => ({ ...s, reviewStatus: "all" }),
    });
  }

  if (state.postedStatus === "pending") {
    chips.push({
      id: "status:pending",
      facet: "status",
      label: "Pending",
      remove: (s) => ({ ...s, postedStatus: "all" }),
    });
  } else if (state.postedStatus === "posted") {
    chips.push({
      id: "status:posted",
      facet: "status",
      label: "Posted",
      remove: (s) => ({ ...s, postedStatus: "all" }),
    });
  }

  if (state.transferMode === "exclude") {
    chips.push({
      id: "status:hide-transfers",
      facet: "status",
      label: "Hide Transfers",
      remove: (s) => ({ ...s, transferMode: "all" }),
    });
  } else if (state.transferMode === "only") {
    chips.push({
      id: "status:transfers-only",
      facet: "status",
      label: "Transfers Only",
      remove: (s) => ({ ...s, transferMode: "all" }),
    });
  }

  if (state.notesFilter === "has_notes") {
    chips.push({
      id: "status:has-notes",
      facet: "status",
      label: "Has Notes",
      remove: (s) => ({ ...s, notesFilter: "all" }),
    });
  } else if (state.notesFilter === "no_notes") {
    chips.push({
      id: "status:no-notes",
      facet: "status",
      label: "No Notes",
      remove: (s) => ({ ...s, notesFilter: "all" }),
    });
  }

  if (state.splitFilter === "only") {
    chips.push({
      id: "status:split",
      facet: "status",
      label: "Split Rows",
      remove: (s) => ({ ...s, splitFilter: "all" }),
    });
  } else if (state.splitFilter === "exclude") {
    chips.push({
      id: "status:no-split",
      facet: "status",
      label: "Exclude Splits",
      exclude: true,
      remove: (s) => ({ ...s, splitFilter: "all" }),
    });
  }

  if (state.monarchOnly) {
    chips.push({
      id: "status:monarch",
      facet: "status",
      label: "Monarch history",
      remove: (s) => ({ ...s, monarchOnly: false }),
    });
  }
  if (state.showHidden) {
    chips.push({
      id: "status:hidden",
      facet: "status",
      label: "Hidden Rows",
      remove: (s) => ({ ...s, showHidden: false }),
    });
  }

  for (const tg of state.tags) {
    chips.push({
      id: `tag:${tg.toLowerCase()}`,
      facet: "tag",
      label: `Tag: #${tg}`,
      remove: (s) => ({
        ...s,
        tags: s.tags.filter((x) => x.toLowerCase() !== tg.toLowerCase()),
      }),
    });
  }
  for (const tg of state.excludeTags) {
    chips.push({
      id: `ex-tag:${tg.toLowerCase()}`,
      facet: "tag",
      label: `Not Tag: #${tg}`,
      exclude: true,
      remove: (s) => ({
        ...s,
        excludeTags: s.excludeTags.filter((x) => x.toLowerCase() !== tg.toLowerCase()),
      }),
    });
  }
  for (const id of state.tagIds ?? []) {
    chips.push({
      id: `tag_id:${id}`,
      facet: "tag",
      label: `Tag ID: ${id}`,
      remove: (s) => ({
        ...s,
        tagIds: (s.tagIds ?? []).filter((x) => x !== id),
      }),
    });
  }
  for (const id of state.excludeTagIds ?? []) {
    chips.push({
      id: `ex-tag_id:${id}`,
      facet: "tag",
      label: `Not Tag ID: ${id}`,
      exclude: true,
      remove: (s) => ({
        ...s,
        excludeTagIds: (s.excludeTagIds ?? []).filter((x) => x !== id),
      }),
    });
  }

  return chips;
}

export function sortTransactions(txs: Transaction[], sortOrder: LedgerSortOrder): Transaction[] {
  if (sortOrder === "date_desc") return txs;
  const copy = [...txs];
  switch (sortOrder) {
    case "date_asc":
      copy.sort(
        (a, b) => a.posted_date.localeCompare(b.posted_date) || a.created_at.localeCompare(b.created_at),
      );
      break;
    case "amount_desc":
      copy.sort(
        (a, b) =>
          Math.abs(b.amount_cents) - Math.abs(a.amount_cents) ||
          b.posted_date.localeCompare(a.posted_date),
      );
      break;
    case "amount_asc":
      copy.sort(
        (a, b) =>
          Math.abs(a.amount_cents) - Math.abs(b.amount_cents) ||
          b.posted_date.localeCompare(a.posted_date),
      );
      break;
    case "merchant_asc":
      copy.sort(
        (a, b) =>
          (a.merchant_name || a.raw_name).localeCompare(b.merchant_name || b.raw_name, undefined, {
            sensitivity: "base",
          }) || b.posted_date.localeCompare(a.posted_date),
      );
      break;
  }
  return copy;
}
