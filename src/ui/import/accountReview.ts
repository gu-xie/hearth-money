import type { Account, AccountType } from "../../contracts/types";
import { assetLabels, isAssetKind } from "../../contracts/assets";
import type {
  AccountMapping,
  AutoFillAccountEntry,
  AutoFillBadge,
  AutoFillFieldOwnership,
  ClearedField,
  MonarchAccount,
  MonarchInput,
  MonarchOptions,
  MonarchPreview,
} from "../../contracts/monarch";

export type { AutoFillAccountEntry, AutoFillBadge, AutoFillFieldOwnership, ClearedField };

export function dict<T>(source?: Record<string, T> | null): Record<string, T> {
  const out = Object.create(null) as Record<string, T>;
  if (source) {
    for (const [k, v] of Object.entries(source)) {
      Object.defineProperty(out, k, { value: v, writable: true, enumerable: true, configurable: true });
    }
  }
  return out;
}

export function setOwn<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

export function getOwn<T>(source: Record<string, T> | undefined | null, key: string): T | undefined {
  return source && Object.hasOwn(source, key) ? source[key] : undefined;
}

export function normalizeAccountKey(value: string): string {
  return value.trim().split(/\s+/).filter(Boolean).join(" ").toLowerCase();
}

export function buildCanonicalAccountLookup(
  accounts: MonarchAccount[],
  mappings: Record<string, AccountMapping>,
): Map<string, string> {
  const byKey = new Map<string, string>();
  for (const a of accounts) {
    const k = normalizeAccountKey(a.name);
    if (!byKey.has(k)) byKey.set(k, a.name);
  }
  for (const name of Object.keys(mappings)) {
    const k = normalizeAccountKey(name);
    if (!byKey.has(k)) byKey.set(k, name);
  }
  return byKey;
}

export function resolveDestinationRoot(
  name: string,
  accountMap: Map<string, MonarchAccount>,
  mappings: Record<string, AccountMapping>,
  byKey: Map<string, string>,
): string {
  let current = byKey.get(normalizeAccountKey(name)) ?? name;
  const visited = new Set<string>();
  while (true) {
    const currentKey = normalizeAccountKey(current);
    if (visited.has(currentKey)) break;
    visited.add(currentKey);
    const target = getOwn(mappings, current)?.target ?? accountMap.get(current)?.target ?? "";
    if (!target.startsWith("source:")) break;
    const nextRaw = target.slice("source:".length);
    current = byKey.get(normalizeAccountKey(nextRaw)) ?? nextRaw;
  }
  return current;
}

export const accountTypes: Record<AccountType, string> = {
  checking: "Checking", savings: "Savings", credit: "Credit card", cash: "Cash",
  investment: "Investment", loan: "Loan", mortgage: "Mortgage", other: "Other",
};

export function typeChoice(value: string): Partial<AccountMapping> {
  return isAssetKind(value) ? { account_type: "other", asset_kind: value }
    : { account_type: value as AccountType, asset_kind: null };
}

export const typeLabel = (value: string) =>
  isAssetKind(value) ? assetLabels[value] : Object.hasOwn(accountTypes, value) ? accountTypes[value as AccountType] : null;

export function autoFillBadgeText(badge: AutoFillBadge): string {
  return badge.confidence > 0
    ? "Auto-filled · Decision API " + Math.round(badge.confidence * 100) + "%"
    : "Auto-filled · Export metadata";
}

export function hasOwnedFields(fields: AutoFillFieldOwnership): boolean {
  return Boolean(fields.type || fields.invert_balances || fields.closed_on);
}

export function rebuildAutoFillBadge(badge: AutoFillBadge, fields: AutoFillFieldOwnership): AutoFillBadge {
  const next: AutoFillBadge = { confidence: badge.confidence };
  if (fields.type && badge.typeLabel) next.typeLabel = badge.typeLabel;
  if (fields.invert_balances && badge.inverted) next.inverted = true;
  if (fields.closed_on && badge.closedOn) next.closedOn = badge.closedOn;
  return next;
}

export function isDefaultNewMapping(m: AccountMapping): boolean {
  return m.target === "new"
    && !m.account_type
    && !m.asset_kind
    && !m.visibility
    && !m.before
    && !m.closed_on
    && m.invert_balances == null
    && !m.skip_balances
    && !m.replace_imported_balances;
}

export function stripAutoFilledEvidence(
  mappings: Record<string, AccountMapping>,
  autoFilled: Record<string, AutoFillAccountEntry>,
  fieldsToStrip: ReadonlyArray<"closed_on" | "invert_balances">,
  onlyAccount?: string,
): {
  mappings: Record<string, AccountMapping>;
  autoFilled: Record<string, AutoFillAccountEntry>;
  changed: boolean;
} {
  const stripClosed = fieldsToStrip.includes("closed_on");
  const stripInvert = fieldsToStrip.includes("invert_balances");
  const nextMappings = dict(mappings);
  const nextAutoFilled = dict(autoFilled);
  let changed = false;
  for (const [name, entry] of Object.entries(autoFilled)) {
    if (onlyAccount !== undefined && name !== onlyAccount) continue;
    const dropClosed = stripClosed && Boolean(entry.fields.closed_on);
    const dropInvert = stripInvert && Boolean(entry.fields.invert_balances);
    if (!dropClosed && !dropInvert) continue;
    const current = getOwn(nextMappings, name);
    if (current) {
      const updated: AccountMapping = { ...current };
      if (dropClosed && entry.fields.closed_on) {
        if (entry.fields.closed_on.before === undefined) delete updated.closed_on;
        else updated.closed_on = entry.fields.closed_on.before;
      }
      if (dropInvert && entry.fields.invert_balances) {
        if (entry.fields.invert_balances.before === undefined) delete updated.invert_balances;
        else updated.invert_balances = entry.fields.invert_balances.before;
      }
      if (entry.created_mapping === true && isDefaultNewMapping(updated)) {
        delete nextMappings[name];
      } else {
        setOwn(nextMappings, name, updated);
      }
    }
    const fields: AutoFillFieldOwnership = { ...entry.fields };
    if (dropClosed) delete fields.closed_on;
    if (dropInvert) delete fields.invert_balances;
    if (hasOwnedFields(fields)) {
      setOwn(nextAutoFilled, name, {
        badge: rebuildAutoFillBadge(entry.badge, fields),
        fields,
        created_mapping: entry.created_mapping,
      });
    } else {
      delete nextAutoFilled[name];
    }
    changed = true;
  }
  return { mappings: nextMappings, autoFilled: nextAutoFilled, changed };
}

export function stripAutoFilledClosures(
  mappings: Record<string, AccountMapping>,
  autoFilled: Record<string, AutoFillAccountEntry>,
  onlyAccount?: string,
): {
  mappings: Record<string, AccountMapping>;
  autoFilled: Record<string, AutoFillAccountEntry>;
  changed: boolean;
} {
  return stripAutoFilledEvidence(mappings, autoFilled, ["closed_on"], onlyAccount);
}

export function accountBulkStatus(a: MonarchAccount, options: Pick<MonarchOptions, "accounts" | "manual_ids">): {
  ready: boolean;
  reason?: string;
} {
  if (!a.target) return { ready: false, reason: "Needs a destination" };
  if (a.issues?.length) return { ready: false, reason: a.issues[0] };
  if (a.metadata?.status === "conflict") return { ready: false, reason: "Conflicting status or closing date" };
  const selectedCandidate = (a.candidates ?? []).find((c) => c.id === a.target);
  if (selectedCandidate?.signals.includes("conflict")) return { ready: false, reason: "Conflicting match signals" };
  const isSpecialTarget = a.target === "new" || a.target === "skip" || a.target.startsWith("source:");
  const selected = options.accounts.find((item) => item.id === a.target);
  if (!isSpecialTarget && !selected) return { ready: false, reason: "Destination not found" };
  const prior = options.accounts.find((item) => item.id === a.remembered_id);
  if (prior && options.manual_ids.includes(prior.id) && selected && selected.id !== prior.id) {
    return { ready: false, reason: "Link existing history first" };
  }
  if (a.bulk_ready === undefined) {
    return { ready: false, reason: "Update Hearth Vault to enable bulk account confirmation." };
  }
  if (a.bulk_ready !== true) {
    return { ready: false, reason: "Needs individual review" };
  }
  return { ready: true };
}

// Some single-account exports omit the account column. A filename can
// prefill the assignment, but it still needs an explicit Assign action.
export function fileAccountHint(file: string, sources: MonarchAccount[], accounts: Account[]): string | undefined {
  const words = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const tokens = words(file.replace(/\.csv$/i, ""));
  const stem = " " + tokens.join(" ") + " ";
  const candidates = accounts.filter((a) => !a.is_hidden && a.currency === "USD");
  const suffix = tokens.filter((w) => /^\d{4}$/.test(w) && !/^(19|20)\d{2}$/.test(w));
  for (const names of [sources.map((a) => a.name), candidates.map((a) => a.name)]) {
    const matches = names.filter((name) => {
      const parts = words(name);
      return parts.length && stem.includes(" " + parts.join(" ") + " ");
    });
    if (matches.length) return matches.length === 1 ? matches[0] : undefined;
  }
  if (suffix.length === 1) {
    const names = sources.filter((a) => words(a.name).includes(suffix[0]));
    if (names.length) return names.length === 1 ? names[0].name : undefined;
    const visible = candidates.filter((a) => a.mask === suffix[0]);
    if (visible.length === 1) return visible[0].name;
  }
  return undefined;
}

// Prepare all proposed destinations in a single read-only preview. No network
// request is needed to accept an unchanged proposal and move to the next row.
export function proposedInput(input: MonarchInput, plan: MonarchPreview): MonarchInput {
  if (input.attach || plan.files.some((file) => file.needs_account || !file.count)) return input;
  const additions = new Map<string, AccountMapping>();
  const groups = new Map<string, MonarchAccount[]>();
  for (const a of plan.accounts) {
    const name = a.same_source_as ?? a.name;
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name)!.push(a);
    if (!Object.hasOwn(input.mappings, a.name) && !a.target && a.suggested_id) {
      additions.set(a.name, { target: a.suggested_id });
    }
  }
  // Two names in a batch with the same stable source ID can share a single
  // destination. Never override an explicit choice or a conflicting link.
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const targets = group.map((a) => a.target ?? a.suggested_id);
    const linked = new Set(targets.filter((id) => id && id !== "new" && id !== "skip" && !id.startsWith("source:")));
    if (linked.size > 1 || targets.includes(null)) continue;
    const first = group.find((a) => a.target === "new");
    for (const a of group) {
      if (Object.hasOwn(input.mappings, a.name) || a.target !== "new") continue;
      if (linked.size) additions.set(a.name, { target: Array.from(linked)[0]! });
      else if (first && a !== first) additions.set(a.name, { target: "source:" + first.name });
    }
  }
  if (!additions.size) return input;
  const mappings = dict(input.mappings);
  for (const [k, v] of additions) setOwn(mappings, k, v);
  return { ...input, mappings };
}

// Row and category decisions do not change an account's destination. A change
// to the account, its sharing, its resolved destination root, or the import scope
// requires another review.
export function reviewKey(
  a: MonarchAccount,
  planAccounts?: MonarchAccount[],
  mappings?: Record<string, AccountMapping>,
): string {
  const base: unknown[] = [
    a.target, a.source_mask, a.visibility, a.account_type, a.asset_kind, a.before, a.closed_on,
    a.skip_balances, a.invert_balances, a.transactions, a.balances, a.from, a.to,
  ];
  if (a.target?.startsWith("source:") && planAccounts) {
    const accountMap = new Map(planAccounts.map((item) => [item.name, item]));
    const byKey = buildCanonicalAccountLookup(planAccounts, mappings ?? {});
    const root = resolveDestinationRoot(a.name, accountMap, mappings ?? {}, byKey);
    const direct = a.target.slice("source:".length);
    if (normalizeAccountKey(root) !== normalizeAccountKey(direct)) {
      base.push("root:" + normalizeAccountKey(root));
    }
  }
  if (a.bulk_ready === false) {
    base.push("bulk:false");
  }
  return JSON.stringify(base);
}
