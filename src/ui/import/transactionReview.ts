import type { MonarchInput, MonarchRow, Resolution, ReviewQueue } from "../../contracts/monarch";
import type { Advisor } from "./DecisionAssist";
import { pairQuestion } from "./DecisionAssist";

export const reasons: Record<MonarchRow["reason"], string> = {
  account: "Account skipped", cutoff: "Outside selected dates", new: "No strong match",
  omitted: "Skipped for this import", picked: "You selected a bank entry",
  unavailable: "The match changed. Check this transaction again.",
  saved: "Previously linked", saved_changed: "Saved ID · keeping ledger values",
  file: "Already in these files", exact: "Same date, amount and merchant or statement",
  possible: "Similar bank entry", identical: "Identical rows without an ID",
  ambiguous: "Many similar entries exist on this date. Link a bank entry below or keep this as a new transaction.",
  protected_source: "These edits can’t be combined safely. Keep both only if they are distinct payments, or cancel and check the ledger.",
  reviewed_source: "Your reviewed category can move to the bank transaction",
  bank_category: "Merging keeps the bank category and discards the manual category",
  split_source: "Move the individual splits to this bank transaction. The total and bank posting date stay intact.",
  transfer_source: "Keep the transfer linked to its other account and use the bank posting date.",
};
export const mergeActions: Partial<Record<MonarchRow["reason"], string>> = {
  split_source: "Merge and keep splits",
  transfer_source: "Merge and keep transfer",
  reviewed_source: "Merge with reviewed category",
  bank_category: "Merge with bank category",
};
export const categoryReasons: Record<MonarchRow["category_reason"], string> = {
  "": "", existing: "Existing", protected: "Protected", rule: "Rule", history: "Merchant history",
  hearth: "Hearth", mapped: "Your mapping", monarch: "Monarch", review: "For review",
};
export const rowStatus: Record<MonarchRow["status"], string> = {
  pending: "Bank pending", matched: "Matched", new: "New", repeated: "Repeat", excluded: "Excluded", review: "Check match",
};

export function matchesFilter(row: MonarchRow, q: ReviewQueue) {
  if (q.account && row.account_name !== q.account) return false;
  switch (q.filter) {
    case "review": if (row.status !== "review") return false; break;
    case "decided": if (!hasDecision(row)) return false; break;
    case "changed": if (row.reason !== "saved_changed") return false; break;
    case "nearby": if (!row.nearby?.length && row.reason !== "picked") return false; break;
    case "matched": if (!["matched", "pending", "repeated"].includes(row.status)) return false; break;
    case "uncategorized": if (row.category_name || ["excluded", "repeated", "review"].includes(row.status)) return false; break;
    case "new": case "excluded": if (row.status !== q.filter) return false; break;
  }
  const search = q.search.trim().toLowerCase();
  return !search || [row.merchant_name, row.source_category, row.category_name, row.posted_date, row.account_name,
    row.matched?.merchant, row.matched?.date, row.matched?.category].join(" ").toLowerCase().includes(search);
}

export const hasDecision = (row: MonarchRow) => row.status !== "review" && (!!row.resolution || row.reason === "omitted");

export function rowLabel(row: MonarchRow) {
  if (row.status === "review") return rowStatus.review;
  if (row.resolution === "match") return "Confirmed match";
  if (row.resolution === "separate") return "Kept both";
  if (row.reason === "omitted") return "Skipped";
  return rowStatus[row.status];
}

export type RowChange = { row: MonarchRow; action: Resolution | "omit" | "reset"; id?: string };
export type RowChoices = Pick<MonarchInput, "resolutions" | "omitted_rows">;

export function changeRows(choices: RowChoices, changes: RowChange[]): RowChoices {
  const resolutions = { ...choices.resolutions };
  const omitted = new Set(choices.omitted_rows);
  for (const { row, action, id } of changes) {
    const i = row.row_index;
    omitted.delete(i);
    delete resolutions[i];
    if (action === "omit") omitted.add(i);
    else if (action === "pick" && id) {
      const selected = row.nearby?.find((option) => option.id === id);
      resolutions[i] = { action, match_id: id, match_revision: selected?.revision };
    }
    else if ((action === "match" || action === "separate") && row.matched) {
      resolutions[i] = { action, match_id: row.matched.id, match_revision: row.matched.revision };
    }
    else if (action === "separate" && row.reason === "ambiguous") {
      resolutions[i] = { action, match_id: "ambiguous" };
    }
  }
  return { resolutions, omitted_rows: [...omitted] };
}

export interface BulkPair {
  row: MonarchRow;
  suggested?: "match" | "separate";
  source?: string;
}

export function daysApart(a: string, b: string): number {
  const msA = Date.parse(a);
  const msB = Date.parse(b);
  if (!Number.isFinite(msA) || !Number.isFinite(msB)) return Number.POSITIVE_INFINITY;
  return Math.abs(msA - msB) / 86400000;
}

/**
 * Unambiguous 1-to-1 same-account, exact-same-amount match within ±1 calendar day.
 * Eligible to auto-match immediately without spending a Decision API call (with 1-click Undo).
 */
export function isAutoMatchOneDay(row: MonarchRow): boolean {
  const bank = row.matched;
  if (!bank || row.status !== "review" || row.reason !== "possible") return false;
  if (row.amount_cents !== bank.amount_cents) return false;
  if (row.bulk_eligible !== true && row.decision_eligible !== true) return false;
  return daysApart(row.posted_date, bank.date) <= 1;
}

export function bulkPairs(rows: MonarchRow[], advisor: Advisor): BulkPair[] {
  return rows.flatMap((row): BulkPair[] => {
    const bank = row.matched;
    if (!bank || row.status !== "review" || row.reason !== "possible" || row.amount_cents !== bank.amount_cents) return [];
    if (row.bulk_eligible !== true && row.decision_eligible !== true) return [];
    const preservesExisting = row.bulk_eligible !== true && row.decision_eligible === true;
    const suffix = preservesExisting ? " · keeps existing category & review" : "";
    const oneDay = daysApart(row.posted_date, bank.date) <= 1;
    const same = row.merchant_name.trim().toLowerCase() === bank.merchant.trim().toLowerCase() && row.posted_date !== bank.date;
    const answer = advisor.answer(pairQuestion(row));
    if (answer && answer.confidence >= (advisor.provider?.minimum ?? 1) && ["same", "separate"].includes(answer.label)) {
      return [{ row, suggested: answer.label === "same" ? "match" : "separate", source: "Decision API · " + Math.round(answer.confidence * 100) + "%" + suffix }];
    }
    if (oneDay && (!answer || answer.label === "same")) {
      return [{ row, suggested: "match", source: "Same account & amount within 1 day" + suffix }];
    }
    if (same && (!answer || answer.label === "same")) return [{ row, suggested: "match", source: "Same merchant and amount" + suffix }];
    return [{ row, ...(preservesExisting ? { source: "Keeps existing category & review on match" } : {}) }];
  });
}
