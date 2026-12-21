// The standalone, offline demo has no server. Keep its scratch ledger in
// memory and swap it in only on confirmation. Real vaults always use Rust.
import type { Account, AccountType, AssetKind, Category, Rule, Tag, Transaction } from "../contracts/types";
import { assetKindOf } from "../contracts/assets";
import type { AccountCandidate, MonarchAccount, MonarchInput, MonarchOptions, MonarchPreview, MonarchRow } from "../contracts/monarch";

export function emptyMigration() {
  return {
    next: 1,
    manual: new Set<string>(),
    closing: new Map<string, string>(),
    inverted: new Set<string>(),
    accounts: new Map<string, string>(),
    sourceRefs: new Map<string, string>(),
    transactions: new Map<string, string>(),
    balances: new Map<string, Map<string, number>>(),
    assetLinks: new Map<string, { reference: string | null; loan_id: string | null }>(),
    manualValues: new Map<string, Set<string>>(),
  };
}

interface Ledger {
  currentUserId: string;
  accounts: Account[];
  categories: Category[];
  transactions: Transaction[];
  rules: Rule[];
  tags: Tag[];
  migration: ReturnType<typeof emptyMigration>;
}

const key = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
const merchant = (s: string) => key(s).replace(/[^\p{L}\p{N}]+/gu, "");
const ident = (...values: (number | string)[]) => JSON.stringify(values);
const now = "2026-12-16T18:30:00Z";

export function demoOptions(state: Ledger): MonarchOptions {
  const accounts = state.accounts.filter((a) => a.visibility === "shared" || a.owner_user_id === state.currentUserId);
  return {
    accounts,
    link_suggestions: true,
    session_tags: true,
    categories: state.categories,
    manual_ids: accounts.filter((a) => a.is_manual && !assetKindOf(a) && state.migration.manual.has(a.id) && a.owner_user_id === state.currentUserId).map((a) => a.id),
  };
}

function parseCsv(text: string) {
  const rows: string[][] = [];
  let cells: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i <= text.length; i++) {
    const ch = text[i] ?? "\n";
    if (ch === '"') {
      if (quoted && text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = !quoted;
    } else if (!quoted && (ch === "," || ch === "\n")) {
      cells.push(cell.trim());
      cell = "";
      if (ch === "\n") {
        if (cells.some(Boolean)) rows.push(cells);
        cells = [];
      }
    } else cell += ch;
  }
  if (quoted) throw new Error("Unclosed quotation mark in the CSV.");
  return rows;
}

interface Entry {
  name: string;
  accountRef?: string;
  institution?: string;
  kind?: string;
  mask?: string;
  date: string;
  cents: number;
  payee: string;
  merchantFromStatement?: boolean;
  raw: string;
  category: string;
  tags: string[];
  notes: string;
  id: string;
  file: number;
  previous?: Transaction;
}

function readFiles(input: MonarchInput, plan: MonarchPreview) {
  const entries: Entry[] = [];
  for (const [file, { name, content, account }] of input.files.entries()) {
    const [header, ...records] = parseCsv(content);
    const columns = header?.map(key) ?? [];
    const index = (...labels: string[]) => columns.findIndex((h) => labels.includes(h));
    const isTx = index("merchant", "merchant name", "original statement", "original description") >= 0;
    const value = isTx ? index("amount") : index("balance", "account balance", "amount");
    const hasAccount = index("account", "account name") >= 0;
    const needs_account = !hasAccount && !account;
    if (index("date") === -1 || value === -1) throw new Error(name + " needs Date and Amount or Balance columns.");
    if (needs_account) plan.blockers.push("Assign an account to " + name + ".");
    let count = 0;
    for (const [line, row] of records.entries()) {
      const get = (...labels: string[]) => row[index(...labels)] || "";
      const accountName = hasAccount ? get("account", "account name") : account?.trim() ?? "";
      const original = get("original statement", "original description");
      const merchantName = get("merchant", "merchant name");
      const payee = merchantName || original;
      const merchantFromStatement = !merchantName && !!original;
      const valueStr = (row[value] ?? "").replace(/[$,\s]/g, "").replace(/^\(([^)]+)\)$/, "-$1");
      const cents = Math.sign(Number(valueStr)) * Math.round(Math.abs(Number(valueStr)) * 100);
      const date = get("date").replace(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/, (_, m, d, y) => y + "-" + m.padStart(2, "0") + "-" + d.padStart(2, "0"));
      if (row.length !== columns.length || (!needs_account && !accountName) || (isTx && !payee) ||
          !/^[+-]?\d+(?:\.\d{1,2})?$/.test(valueStr) || !Number.isSafeInteger(cents) ||
          !/^(usd)?$/i.test(get("currency")) || !Number.isFinite(Date.parse(date)) ||
          new Date(date).toISOString().slice(0, 10) !== date) {
        plan.warnings.push(name + " · Row " + (line + 2) + " has invalid fields and will be skipped.");
        plan.summary.invalid_rows++;
        continue;
      }
      count++;
      if (!needs_account) entries.push({
        name: accountName, accountRef: get("account id"), date, cents, payee, merchantFromStatement,
        institution: get("institution", "institution name", "financial institution"), kind: get("account type"),
        mask: get("account mask", "last four", "last 4").replace(/^[•x* ]+/i, ""), raw: original || payee, notes: get("notes", "note"),
        category: get("category"), id: get("id", "transaction id"), file,
        tags: get("tags").split(/[,;]/).map((t) => t.trim()).filter(Boolean),
      });
    }
    if (!count) plan.blockers.push(name + " contains no valid rows.");
    plan.files.push({ name, count, needs_account, kind: isTx ? "transactions" : "balances" });
  }
  return entries;
}

function guessAsset(name: string): AssetKind | null {
  name = name.replace(/[_-]+/g, " ");
  if (/\b(loan|mortgage|heloc|line|debt|card|credit|savings|checking|fund|insurance)\b/i.test(name)) return null;
  if (/\b(home|house|residence|property|condo|real estate)\b/i.test(name)) return "real_estate";
  if (/\b(vehicles?|car|truck|auto|automobile|motorcycle)\b/i.test(name)) return "vehicle";
  if (/\b(valuables?|collectibles|jewelry)\b/i.test(name)) return "valuable";
  return /^other assets?$/i.test(name) ? "other_asset" : null;
}

function guessType(name: string): AccountType {
  if (/card|credit|visa|amex|sapphire/i.test(name)) return "credit";
  if (/saving/i.test(name)) return "savings";
  if (/check/i.test(name)) return "checking";
  if (/mortgage/i.test(name)) return "mortgage";
  if (/loan/i.test(name)) return "loan";
  if (/broker|invest|401k|ira\b/i.test(name)) return "investment";
  return "other";
}

// The offline demo uses the same visible evidence and never contacts a bank.
function demoSuggestions(group: Entry[], options: MonarchOptions, ledger: Transaction[], links: Ledger["migration"], saved?: Account) {
  const name = key(group[0].name);
  const explicit = group.find((e) => e.kind)?.kind;
  const kind = explicit && (guessAsset(explicit) || guessType(explicit) !== "other") ? explicit : name;
  const asset = guessAsset(kind);
  const type = asset ? "other" : guessType(kind);
  const sourceMask = group.find((e) => e.mask && /^\d{4}$/.test(e.mask))?.mask;
  const mask = sourceMask || (!asset && name.match(/\d+/g)?.filter((v) => v.length === 4).at(-1));
  const tokens = (value: string) => key(value).replace("american express", "amex").split(/[^\p{L}\p{N}]+/u)
    .filter((s) => s.length >= 3 && /\p{L}/u.test(s) && !/^(bank|credit|union|the|and|account|card|debit|visa|checking|saving|savings|cash|loan|mortgage|investment|brokerage|joint|personal|household|private|old|new|former|previous|manual|imported|monarch|import|other|car|home|vehicle|property)$/.test(s));
  const source = tokens(name);
  const issuer = group.find((e) => e.institution)?.institution;
  const institution = tokens(issuer || name);
  const ranked: Array<AccountCandidate & { rank: number }> = [];
  for (const acct of options.accounts) {
    if (acct.is_hidden || acct.currency !== "USD") continue;
    const signals: AccountCandidate["signals"] = [];
    if (saved?.id === acct.id) signals.push("remembered");
    if (key(acct.name) === name) signals.push("name");
    if (group.some((e) => e.id && links.transactions.has(ident(acct.id, "id:" + e.id, 0)))) signals.push("linked");
    if (mask && acct.mask === mask) signals.push("mask");
    const bank = tokens(acct.institution_name), label = tokens(acct.name);
    const sameType = type === acct.account_type && (type !== "other" || !!asset);
    if (bank.length && bank.every((s) => institution.includes(s)) && sameType) signals.push("institution");
    if (!signals.includes("name") && label.length && source.length &&
        (label.every((s) => source.includes(s)) || source.every((s) => label.includes(s)))) signals.push("similar");
    const txs = ledger.filter((t) => t.account_id === acct.id && !t.is_hidden && !t.is_pending && !t.parent_transaction_id);
    const transactions = new Set(group.filter((e) => e.payee && e.cents && txs.some((t) =>
      t.posted_date === e.date && t.amount_cents === e.cents &&
      (merchant(t.merchant_name) === merchant(e.payee) || merchant(t.raw_name) === merchant(e.raw)))).map((e) => ident(e.date, e.cents))).size;
    const snapshots = group.filter((e) => !e.payee && e.cents && links.balances.get(acct.id)?.get(e.date) === e.cents);
    const balances = new Set(snapshots.map((e) => e.date)).size;
    if (!signals.length && !transactions && !balances) continue;
    if (sameType) signals.push("type");
    if ((mask && acct.mask && acct.mask !== mask) || ((type !== "other" || asset) && !sameType)
      || (asset && assetKindOf(acct) && asset !== assetKindOf(acct))
      || issuer && bank.length && institution.length && !bank.some((s) => institution.includes(s))) signals.push("conflict");
    const score = { remembered: 256, name: 32, linked: 48, mask: 24, institution: 10, similar: 8, type: 2, conflict: 0 };
    const overlap = transactions >= 2 || new Set(snapshots.map((e) => e.cents)).size >= 2 || (transactions && balances);
    const rank = signals.reduce((sum, s) => sum + score[s], 0) + (overlap ? 24 : 0) + Number(!!(transactions + balances));
    ranked.push({ id: acct.id, signals, transactions, balances, rank });
  }
  ranked.sort((a, b) => b.rank - a.rank || a.id.localeCompare(b.id));
  const [top, second] = ranked;
  const candidates = ranked.slice(0, 3).map(({ id, signals, transactions, balances }) => ({ id, signals, transactions, balances }));
  const ambiguous = top && (top.signals.includes("conflict") || second?.rank === top.rank ||
    (second?.rank >= 24 && !second.signals.some((s) => (s === "mask" || s === "name") && top.signals.includes(s))));
  const reason: MonarchAccount["reason"] = saved ? saved.is_hidden ? "ambiguous" : "remembered"
    : !top || top.rank < 8 || (/\b(closed|canceled|cancelled|retired)\b/i.test(name) && top.rank < 24) ? options.accounts.some((a) => key(a.name) === name) ? "ambiguous" : "new"
    : ambiguous ? "ambiguous" : top.signals.includes("name") ? "name" : top.signals.includes("mask") ? "mask"
    : top.transactions >= 2 || top.signals.includes("linked") ? "overlap" : top.balances >= 2 ? "balance" : "details";
  const suggested_id = ["details", "mask", "overlap", "balance"].includes(reason) ? top.id : null;
  const destination = reason === "new" ? "new" : reason === "remembered" || reason === "name" ? top.id : null;
  return { asset, type, reason, suggested_id, destination, candidates, sourceMask };
}

export function demoBankMatch(state: Ledger, id: string): AccountCandidate | null {
  const options = demoOptions(state);
  const source = options.accounts.find((a) => a.id === id);
  if (!source || !options.manual_ids.includes(id)) return null;
  options.accounts = options.accounts.filter((a) => a.connection_id && !a.is_manual && !a.is_hidden
    && a.visibility === source.visibility && a.owner_user_id === source.owner_user_id);
  const base = { name: source.name, kind: source.account_type, mask: source.mask ?? undefined,
    category: "", tags: [], notes: "", id: "", file: 0, raw: "", payee: "", cents: 0, date: "" };
  const group: Entry[] = [base];
  for (const tx of state.transactions) {
    if (tx.account_id === id && !tx.is_hidden && !tx.is_pending && !tx.parent_transaction_id) {
      group.push({ ...base, payee: tx.merchant_name, raw: tx.raw_name, date: tx.posted_date, cents: tx.amount_cents });
    }
  }
  for (const [date, cents] of state.migration.balances.get(id) ?? []) group.push({ ...base, date, cents });
  const result = demoSuggestions(group, options, state.transactions, state.migration);
  return result.candidates.find((a) => a.id === (result.suggested_id ?? result.destination)) ?? null;
}

export function demoMigration(state: Ledger, input: MonarchInput, matchesRule: (t: Transaction, r: Rule) => boolean, revision?: string) {
  const options = demoOptions(state);
  const sessionTag = input.session_tag?.trim() || null;
  const plan: MonarchPreview = {
    revision: "", files: [], accounts: [], categories: Object.create(null), rows: [], balance_conflicts: [],
    warnings: [], blockers: [], created_categories: [], created_tags: [],
    ...(sessionTag ? { session_tag: sessionTag } : {}),
    summary: {
      new_rows: 0, matched_rows: 0, repeated_rows: 0, pending_rows: 0, excluded_rows: 0, needs_review: 0,
      updated_rows: 0, linked_rows: 0, balance_new: 0, balance_duplicates: 0, balance_conflicts: 0, balance_replaced: 0,
      balance_excluded: 0, recategorized: 0, marked_reviewed: 0, uncategorized: 0, tags_added: 0, notes_added: 0,
      transfer_pairs: 0, accounts_created: 0, account_links_changed: 0, connected_accounts: 0, manual_accounts: 0, invalid_rows: 0,
    },
  };
  const summary = plan.summary;
  const links = structuredClone(state.migration);
  const id = () => "monarch-demo-" + links.next++;
  const accounts = state.accounts.map((a) => ({ ...a }));
  const categories = [...state.categories];
  const tags = [...state.tags];
  let sharedNames = false;
  const visible = new Set(options.accounts.map((a) => a.id));
  const ledger = state.transactions.filter((t) => visible.has(t.account_id));
  const previouslyLinked = new Set(state.migration.transactions.values());
  const transactions = new Map(state.transactions.map((t) => [t.id, t]));
  const categoryName = (t: Transaction) => categories.find((c) => c.id === t.category_id)?.name;
  const byId = (acct: string) => accounts.find((a) => a.id === acct && visible.has(a.id) && a.currency === "USD");
  const entries = readFiles(input, plan);
  let sessionTagId: string | null = null;
  const maxEntryDate = entries.reduce((max, e) => e.date > max ? e.date : max, "");
  const todayIso = new Date().toISOString().slice(0, 10);
  const attach = input.attach;
  if (attach) {
    const from = byId(attach.manual_id), to = byId(attach.bank_id);
    if (!from || !to || !options.manual_ids.includes(from.id) || !to.connection_id || to.is_manual || to.is_hidden ||
        from.owner_user_id !== to.owner_user_id || from.visibility !== to.visibility) throw new Error("Choose accounts with the same owner and sharing setting.");
    for (const tx of ledger.filter((t) => t.account_id === from.id && !t.parent_transaction_id)) {
      entries.push({ name: from.name, date: tx.posted_date, cents: tx.amount_cents, payee: tx.merchant_name,
        raw: tx.raw_name, notes: tx.notes, category: categoryName(tx) ?? "", file: 0, previous: tx, id: tx.id,
        tags: tags.filter((t) => tx.tag_ids.includes(t.id)).map((t) => t.name) });
    }
    for (const [date, cents] of links.balances.get(from.id) ?? []) {
      entries.push({ name: from.name, date, cents, payee: "", raw: "", notes: "", category: "", file: 0, id: "", tags: [] });
    }
  }

  const groups = new Map<string, Entry[]>();
  const targets = new Map<string, { account?: Account; info: MonarchAccount }>();
  const counted = new Set<string>();
  const omittedIndexes = new Set(input.omitted_rows);
  const omitted = new Set(entries.filter((e) => e.payee).filter((_, i) => omittedIndexes.has(i)));
  const usedAccounts = new Set<string>();
  const accountRefs = new Map<string, string>();
  const destinationsByRef = new Map<string, string>();
  const namesByRef = new Map<string, string>();
  for (const e of entries) {
    const label = key(e.name);
    if (e.accountRef) {
      const ref = ident(state.currentUserId, e.accountRef);
      if (accountRefs.has(label) && accountRefs.get(label) !== ref) {
        throw new Error("Two different accounts share the name “" + e.name + "”. Give them distinct names in all exports and try again.");
      }
      accountRefs.set(label, ref);
      if (!namesByRef.has(ref)) namesByRef.set(ref, e.name);
    }
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label)!.push(e);
  }
  const grouped = (name: string) => Number(!!input.mappings[name]?.target?.startsWith("source:"));
  for (const [label, group] of [...groups].sort((a,b) => grouped(a[1][0].name) - grouped(b[1][0].name))) {
    const name = group[0].name;
    const choice = Object.hasOwn(input.mappings, name) ? input.mappings[name] : undefined;
    const alias = ident(state.currentUserId, label);
    const accountRef = accountRefs.get(label);
    const former = accountRef && [...state.migration.sourceRefs].find(([, ref]) => ref === accountRef)?.[0];
    const savedAlias = !links.accounts.has(alias) && former ? former : alias;
    const saved = byId(links.accounts.get(savedAlias) ?? "");
    const { reason, candidates, suggested_id, destination, asset, type, sourceMask } = demoSuggestions(group, options, ledger, state.migration, saved);
    const target = attach?.bank_id ?? ((choice?.target === "new" || grouped(name)) && saved ? destination : choice?.target) ?? destination;
    const firstName = accountRef && namesByRef.get(accountRef);
    const blockerStart = plan.blockers.length;
    const dates = group.map((e) => e.date).sort();
    const balances = group.filter((e) => !e.payee).sort((a, b) => b.date.localeCompare(a.date));
    const sign = !attach && (choice?.invert_balances ?? links.inverted.has(savedAlias)) ? -1 : 1;
    if (target !== "skip" && new Set(group.map((e) => e.mask).filter((m) => m && /^\d{4}$/.test(m))).size > 1) {
      plan.blockers.push(name + " has different last four digits. Give separate accounts distinct names or skip it.");
    }
    if (accountRef && target !== "skip" && links.sourceRefs.has(alias) && links.sourceRefs.get(alias) !== accountRef) {
      plan.blockers.push(name + " was used for a different Monarch account ID. Give this account a distinct name in your files or skip it.");
    }
    if (saved && !attach && saved.id !== target && target !== "skip" && links.manual.has(saved.id)) {
      plan.blockers.push("Link the existing history for " + name + " before choosing a new account.");
    }
    const institution = group.find((e) => e.institution)?.institution || null;
    const declaredKind = group.find((e) => e.kind)?.kind || null;
    const closedLabel = /\b(closed|canceled|cancelled|retired)\b/i.test(name);
    const txDates = group.filter((e) => e.payee).map((e) => e.date).sort();
    const lastTxDate = txDates.at(-1) ?? null;
    const lastActivityDate = dates.at(-1) ?? "";
    const endedDays = maxEntryDate && lastActivityDate
      ? Math.max(0, Math.floor((Date.parse(maxEntryDate) - Date.parse(lastActivityDate)) / 86400000))
      : 0;
    const endedEarly = endedDays >= 90;
    const maxTxDate = entries.filter((e) => e.payee).reduce((max, e) => e.date > max ? e.date : max, "") || maxEntryDate;
    const txInactiveDays = lastTxDate && maxTxDate
      ? Math.max(0, Math.floor((Date.parse(maxTxDate) - Date.parse(lastTxDate)) / 86400000))
      : 0;
    const transactionsEndedEarly = Boolean(lastTxDate) && txInactiveDays >= 180;
    const gapDays = Math.max(endedDays, lastTxDate ? txInactiveDays : 0);
    const inactivityWindow: "quarter" | "extended" | "over_year" | null =
      gapDays >= 365 ? "over_year" : gapDays >= 180 ? "extended" : gapDays >= 90 ? "quarter" : null;
    const latestBal = balances.length ? balances[0].cents * sign : null;
    const hasPositiveBalance = balances.some((b) => b.cents > 0);
    const hasNegativeBalance = balances.some((b) => b.cents < 0);
    const metaStatus: "open" | "closed" | "conflict" | "unknown" = closedLabel ? "closed" : "unknown";
    const skipBalances = choice?.skip_balances ?? false;
    let suggestedClosedOn: string | null = null;
    if (
      balances.length > 0 &&
      !skipBalances &&
      (closedLabel || endedEarly || transactionsEndedEarly)
    ) {
      const lastDate = dates.at(-1)!;
      if (latestBal !== 0 && lastDate < todayIso) {
        const parsed = Date.parse(lastDate + "T00:00:00Z");
        if (Number.isFinite(parsed)) {
          const nextDay = new Date(parsed + 86400000).toISOString().slice(0, 10);
          suggestedClosedOn = nextDay > todayIso ? todayIso : nextDay;
        }
      } else if (latestBal === 0 && lastDate <= todayIso) {
        suggestedClosedOn = lastDate;
      }
    }
    const info: MonarchAccount = {
      name, reason, target, source_mask: sourceMask ?? null, remembered_id: saved?.id ?? null, skip_balances: skipBalances, suggested_id, candidates, account_type: choice?.account_type ?? type,
      asset_kind: choice?.account_type ? choice.asset_kind ?? null : asset,
      metadata: {
        institution,
        kind: declaredKind,
        subtype: null,
        status: metaStatus,
        closed_on: null,
        suggested_closed_on: suggestedClosedOn,
        closed_label: closedLabel,
        ended_early: endedEarly,
        transactions_ended_early: transactionsEndedEarly,
        inactivity_window: inactivityWindow,
        last_transaction_date: lastTxDate,
        has_positive_balance: hasPositiveBalance,
        has_negative_balance: hasNegativeBalance,
      },
      same_source_as: firstName && firstName !== name ? firstName : null, issues: plan.blockers.slice(blockerStart),
      visibility: choice?.visibility ?? "shared", before: choice?.before ?? null, invert_balances: sign < 0,
      closed_on: target === "new" && !skipBalances ? choice?.closed_on ?? null : null,
      transactions: group.length - balances.length, balances: balances.length, from: dates[0], to: dates.at(-1)!,
      bank_from: null, new_rows: 0, matched_rows: 0, excluded_rows: 0, balance_new: 0, balance_kept: 0,
      latest_balance: latestBal, current_after: null,
    };
    plan.accounts.push(info);
    let account = target ? byId(target) : undefined;
    if (target?.startsWith("source:")) {
      const other = targets.get(key(target.slice("source:".length)));
      if (other?.info.target === "new") account = other.account;
    }
    if (target === "new") {
      account = { id: id(), connection_id: null, owner_user_id: state.currentUserId, visibility: info.visibility,
        external_id: null, name, mask: info.asset_kind ? null : sourceMask ?? null, institution_name: "Monarch Import", account_type: info.account_type,
        account_subtype: info.asset_kind ?? null, currency: "USD", current_balance_cents: 0, available_balance_cents: null,
        is_manual: true, is_hidden: false, created_at: now, updated_at: now };
      accounts.push(account);
      links.manual.add(account.id);
      summary.accounts_created++;
    }
    targets.set(label, { account, info });
    if (!account) {
      summary.balance_excluded += info.balances;
      if (target !== "skip") {
        info.target = null;
        info.excluded_rows = info.transactions;
        plan.blockers.push("Choose a destination for " + name + ".");
      }
      continue;
    }
    const acct = account;
    if (!counted.has(acct.id)) {
      counted.add(acct.id);
      if (acct.connection_id && !acct.is_manual) summary.connected_accounts++;
      else summary.manual_accounts++;
    }
    info.visibility = acct.visibility;
    info.account_type = acct.account_type;
    info.asset_kind = assetKindOf(acct);
    if (info.asset_kind && acct.owner_user_id !== state.currentUserId) {
      const issue = "Only the owner can import values to " + acct.name + ". Select a different destination or skip the account.";
      info.issues?.push(issue);
      plan.blockers.push(issue);
    }
    info.bank_from = ledger.filter((t) => t.account_id === acct.id && !t.is_pending && t.external_id).map((t) => t.posted_date).sort()[0] ?? null;
    const participates = group.some((row) => !omitted.has(row) && (row.payee ? !info.before || row.date < info.before : !info.skip_balances));
    if (participates) usedAccounts.add(acct.id);
    if (!attach && participates) {
      if (links.accounts.get(alias) !== acct.id || links.inverted.has(alias) !== (sign < 0) ||
          (accountRef && links.sourceRefs.get(alias) !== accountRef)) summary.account_links_changed++;
      links.accounts.set(alias, acct.id);
      if (accountRef) {
        if (destinationsByRef.has(accountRef) && destinationsByRef.get(accountRef) !== acct.id) {
          plan.blockers.push(name + " shares a Monarch account ID with another name. Pick the same destination or skip one.");
        }
        destinationsByRef.set(accountRef, acct.id);
        links.sourceRefs.set(alias, accountRef);
      }
      if (sign < 0) links.inverted.add(alias);
      else links.inverted.delete(alias);
    }
    const history = links.balances.get(acct.id) ?? new Map<string, number>();
    let latest = Array.from(history.keys()).sort().at(-1);
    const visited = new Set<string>();
    for (const b of balances) {
      if (info.skip_balances) { summary.balance_excluded++; continue; }
      const first = !visited.has(b.date);
      visited.add(b.date);
      const incoming = sign * b.cents;
      if (info.asset_kind && incoming < 0) {
        const issue = name + " has negative asset values. Reverse the balance signs, exclude balances or choose a different type.";
        if (!plan.blockers.includes(issue)) { plan.blockers.push(issue); info.issues?.push(issue); }
        continue;
      }
      const kept = history.get(b.date);
      if (kept !== undefined) {
        info.balance_kept++;
        if (kept === incoming) summary.balance_duplicates++;
        else {
          const manual = links.closing.get(acct.id) === b.date || links.manualValues.get(acct.id)?.has(b.date);
          const previous = first && !manual && state.migration.balances.get(acct.id)?.has(b.date);
          const replaced = !!previous && !!choice?.replace_imported_balances;
          plan.balance_conflicts.push({ date: b.date, account_name: name, incoming, kept, source: manual ? "manual" : previous ? "monarch_import" : "earlier file row", replaced });
          if (replaced) {
            info.balance_kept--;
            summary.balance_replaced++;
            history.set(b.date, incoming);
            if (latest === b.date && acct.is_manual && acct.current_balance_cents === kept) acct.current_balance_cents = incoming;
          }
          summary.balance_conflicts++;
        }
      } else {
        info.balance_new++;
        summary.balance_new++;
        history.set(b.date, incoming);
        if (acct.is_manual && !acct.connection_id && (latest ? b.date > latest : !acct.current_balance_cents)) {
          acct.current_balance_cents = incoming;
          latest = b.date;
        }
      }
    }
    links.balances.set(acct.id, history);
  }
  plan.accounts.sort((a, b) => a.name.localeCompare(b.name));
  for (const { info, account } of targets.values()) {
    if (!account || usedAccounts.has(account.id) || !counted.delete(account.id)) continue;
    if (account.connection_id && !account.is_manual) summary.connected_accounts--;
    else summary.manual_accounts--;
    if (info.target === "new") {
      accounts.splice(accounts.indexOf(account), 1);
      links.manual.delete(account.id);
      links.balances.delete(account.id);
      summary.accounts_created--;
    }
  }
  for (const { info, account } of targets.values()) {
    const date = info.closed_on;
    if (!date || !account) continue;
    const history = links.balances.get(account.id)!;
    if (date > new Date().toISOString().slice(0, 10) || history.get(date) ||
        Array.from(targets.values()).some((t) => t.account?.id === account.id && t.info.to > date)) {
      const issue = "Choose a closing date for " + info.name + " after the last nonzero balance and all activity, no later than today.";
      info.issues?.push(issue);
      plan.blockers.push(issue);
      continue;
    }
    if (!history.has(date)) {
      links.closing.set(account.id, date);
      history.set(date, 0);
      info.balance_new++;
      summary.balance_new++;
    }
    account.current_balance_cents = 0;
  }
  for (const { info, account } of targets.values()) info.current_after = account?.current_balance_cents ?? null;
  const destMembers = new Map<string, MonarchAccount[]>();
  for (const { info, account } of targets.values()) {
    if (!account) continue;
    const list = destMembers.get(account.id) ?? [];
    list.push(info);
    destMembers.set(account.id, list);
  }
  const destSignConflict = new Set<string>();
  for (const [id, members] of destMembers) {
    const balMembers = members.filter((m) => m.balances > 0 && !m.skip_balances);
    if (!balMembers.length) continue;
    const rawPos = balMembers.some((m) => m.metadata?.has_positive_balance === true);
    const rawNeg = balMembers.some((m) => m.metadata?.has_negative_balance === true);
    const retained = links.balances.get(id);
    let retainedPos = false;
    let retainedNeg = false;
    if (retained) {
      for (const cents of retained.values()) {
        if (cents > 0) retainedPos = true;
        else if (cents < 0) retainedNeg = true;
      }
    }
    for (const m of members) {
      if (rawPos && m.metadata) m.metadata.has_positive_balance = true;
      if (rawNeg && m.metadata) m.metadata.has_negative_balance = true;
    }
    const isDebt = ["credit", "loan", "mortgage"].includes(balMembers[0].account_type) && !balMembers[0].asset_kind;
    const mixedInversion = balMembers.length >= 2 &&
      balMembers.some((m) => m.invert_balances) &&
      balMembers.some((m) => !m.invert_balances);
    if ((isDebt && ((rawPos && rawNeg) || (retainedPos && retainedNeg))) || mixedInversion) {
      destSignConflict.add(id);
    }
  }
  for (const info of plan.accounts) {
    const selectedCandidate = (info.candidates ?? []).find((c) => c.id === info.target);
    const prior = info.remembered_id ? byId(info.remembered_id) : undefined;
    const targetAcct = info.target ? byId(info.target) : undefined;
    const destId = targets.get(key(info.name))?.account?.id;
    const linkFirst = Boolean(prior && options.manual_ids.includes(prior.id) && targetAcct && targetAcct.id !== prior.id);
    const targetValid = info.target === "new" || info.target === "skip" ||
      (!!info.target && info.target.startsWith("source:") && plan.accounts.some((o) => o.name === info.target!.slice(7) && o.target === "new")) ||
      Boolean(targetAcct);
    info.bulk_ready = Boolean(
      info.target &&
      targetValid &&
      !(info.issues?.length) &&
      info.metadata?.status !== "conflict" &&
      !(destId && destSignConflict.has(destId)) &&
      !selectedCandidate?.signals.includes("conflict") &&
      !linkFirst &&
      !(info.reason === "ambiguous" && !Object.hasOwn(input.mappings, info.name)),
    );
  }

  const claimed = new Set<string>();
  const occurrences = new Map<string, number>();
  const seen = new Set<string>();
  const available = new Map<string, Transaction[]>();
  const stable = new Set([...links.transactions].filter(([ref]) => JSON.parse(ref)[1].startsWith("id:")).map(([, id]) => id));
  const legacyBase = (e: Entry) => ident(e.date, e.cents, key(e.raw));
  const modern = new Map<string, Map<string, number>>();
  for (const e of entries) {
    if (!e.id || e.previous || !e.payee || omitted.has(e)) continue;
    const { account, info } = targets.get(key(e.name))!;
    if (!account || (info.before && e.date >= info.before)) continue;
    const slot = ident(account.id, legacyBase(e));
    const refs = modern.get(slot) ?? new Map<string, number>();
    if (!refs.has(e.id)) refs.set(e.id, e.file);
    modern.set(slot, refs);
  }
  for (const tx of ledger) {
    if (tx.parent_transaction_id) continue;
    const slot = ident(tx.account_id, tx.amount_cents);
    if (!available.has(slot)) available.set(slot, []);
    available.get(slot)!.push(tx);
  }
  for (const e of entries) {
    if (!e.payee) continue;
    const { account, info } = targets.get(key(e.name))!;
    const row: MonarchRow = {
      row_index: plan.rows.length, posted_date: e.date, merchant_name: e.payee,
      ...(e.merchantFromStatement ? { merchant_from_statement: true } : {}),
      account_name: info.name,
      amount_cents: e.cents, source_category: e.category, category_name: "", category_reason: "",
      status: "new", reason: "new", tags: e.tags,
    };
    plan.rows.push(row);
    if (!account || (info.before && e.date >= info.before)) {
      row.status = "excluded";
      row.reason = account ? "cutoff" : "account";
      info.excluded_rows++;
      summary.excluded_rows++;
      continue;
    }
    const base = legacyBase(e);
    const countKey = ident(account.id, base, e.file, key(e.name));
    const occurrence = occurrences.get(countKey) ?? 0;
    if (!e.id) occurrences.set(countKey, occurrence + 1);
    if (omitted.has(e)) {
      row.status = "excluded";
      row.reason = "omitted";
      info.excluded_rows++;
      summary.excluded_rows++;
      continue;
    }
    plan.categories[e.category] = (plan.categories[e.category] ?? 0) + 1;
    const legacy = ident(account.id, base, occurrence);
    const counterpart = !e.id && Array.from(modern.get(ident(account.id, base)) ?? [])[occurrence];
    const stableId = e.id || (counterpart && counterpart[1] !== e.file && counterpart[0]);
    const ref = stableId ? ident(account.id, "id:" + stableId, 0) : legacy;
    if (seen.has(ref)) {
      const earlier = links.transactions.get(ref);
      if (!e.id && earlier) links.transactions.set(legacy, earlier);
      row.status = "repeated";
      row.reason = "file";
      summary.repeated_rows++;
      info.matched_rows++;
      continue;
    }
    seen.add(ref);
    const saved = transactions.get(links.transactions.get(ref) ?? "");
    const remaining = available.get(ident(account.id, e.cents))?.filter((tx) =>
      !claimed.has(tx.id) && (!stableId || e.previous || !stable.has(tx.id))) ?? [];
    const candidates = remaining.filter((tx) =>
      merchant(tx.raw_name) === merchant(e.raw) || merchant(tx.merchant_name) === merchant(e.payee));
    const exact = candidates.find((t) => t.posted_date === e.date);
    const repeated = !stableId && occurrence ? transactions.get(links.transactions.get(ident(account.id, base, 0)) ?? "") : undefined;
    let match = saved ?? exact ?? repeated ?? candidates.find((t) => Math.abs(Date.parse(t.posted_date) - Date.parse(e.date)) <= (t.is_pending ? 5 : 3) * 86400000);
    const choice = input.resolutions[row.row_index];
    if (!match && !e.previous) {
      const delta = (tx: Transaction) => Math.abs(Date.parse(tx.posted_date) - Date.parse(e.date));
      const nearby = remaining.filter((tx) => !tx.is_hidden && delta(tx) <= 7 * 86400000)
        .sort((a,b) => delta(a) - delta(b)).slice(0, 6);
      row.nearby = nearby.map((t) => ({ id: t.id, date: t.posted_date, merchant: t.merchant_name, amount_cents: t.amount_cents, category: categoryName(t) ?? null }));
      if (choice?.action === "pick") {
        match = nearby.find((t) => t.id === choice.match_id);
        if (match) row.resolution = "pick";
      }
    }
    if (!saved && ((choice?.action === "pick" && !row.resolution) || (choice?.action === "match" && !match))) {
      row.reason = "unavailable";
      row.status = "review";
      summary.needs_review++;
      continue;
    }
    if (match) {
      row.reason = row.resolution === "pick" ? "picked" : saved ? saved.posted_date !== e.date || saved.amount_cents !== e.cents ? "saved_changed" : "saved" : exact ? "exact" : repeated ? "identical" : "possible";
      if (e.previous) {
        if (e.previous.is_hidden || e.previous.transfer_pair_id || e.previous.external_id || match.is_hidden ||
          ledger.some((child) => child.parent_transaction_id === e.previous?.id)) row.reason = "protected_source";
        else if (e.previous.is_reviewed || e.previous.user_locked_category) {
          row.reason = !e.previous.category_id || match.is_reviewed || match.user_locked_category || match.transfer_pair_id ||
            ledger.some((child) => child.parent_transaction_id === match?.id) ? "bank_category" : "reviewed_source";
        }
      }
      row.matched = { id: match.id, date: match.posted_date, merchant: match.merchant_name, amount_cents: match.amount_cents, category: categoryName(match) ?? null };
      if (["possible", "identical", "protected_source", "bank_category", "reviewed_source"].includes(row.reason) || (row.reason === "exact" && input.resolutions[row.row_index])) {
        const decision = input.resolutions[row.row_index];
        if (!decision || decision.match_id !== match.id || (row.reason === "protected_source" && decision.action !== "separate")) {
          row.status = "review";
          summary.needs_review++;
          claimed.add(match.id);
          continue;
        }
        row.resolution = decision.action;
        if (decision.action === "separate") match = undefined;
      }
    }
    const prior = match ?? e.previous;
    const tx: Transaction = prior ? { ...prior, account_id: account.id, tag_ids: [...prior.tag_ids] } : {
      id: id(), account_id: account.id, external_id: null, fingerprint: ref,
      posted_date: e.date, authorized_date: null, amount_cents: e.cents, currency: "USD", raw_name: e.raw,
      merchant_name: e.payee, category_id: null, notes: "", is_pending: false, is_reviewed: false,
      is_hidden: false, is_transfer: false, transfer_pair_id: null, parent_transaction_id: null,
      ai_confidence: null, ai_provider_id: null, ai_suggested_category_id: null,
      user_locked_category: false, tag_ids: [], created_at: now, updated_at: now,
    };
    if (match) {
      if (e.previous && row.reason === "reviewed_source") {
        if (tx.category_id !== e.previous.category_id) summary.recategorized++;
        tx.category_id = e.previous.category_id;
        tx.is_transfer = e.previous.is_transfer;
        tx.is_reviewed = e.previous.is_reviewed;
        tx.user_locked_category = e.previous.user_locked_category;
      }
      claimed.add(match.id);
      info.matched_rows++;
      summary.matched_rows++;
      row.status = match.is_pending ? "pending" : "matched";
      if (match.is_pending) summary.pending_rows++;
      if (!saved) summary.linked_rows++;
    } else {
      info.new_rows++;
      summary.new_rows++;
    }
    if (e.previous && attach) {
      transactions.delete(e.previous.id);
      for (const [k, previous] of links.transactions) {
        if (previous !== e.previous.id) continue;
        const [, source, n] = JSON.parse(k);
        links.transactions.delete(k);
        links.transactions.set(ident(account.id, source, n), tx.id);
      }
    } else {
      links.transactions.set(ref, tx.id);
      if (!e.id && stableId) links.transactions.set(legacy, tx.id);
    }
    if (!tx.notes && e.notes) { tx.notes = e.notes; summary.notes_added++; }
    for (const name of (input.skip_tags && !e.previous) || tx.is_hidden ? [] : e.tags) {
      let tag = tags.find((tag) => key(tag.name) === key(name));
      if (!tag) { tag = { id: id(), name, color: "#6cc0f5" }; tags.push(tag); plan.created_tags.push(name); }
      if (!tx.tag_ids.includes(tag.id)) { tx.tag_ids.push(tag.id); summary.tags_added++; }
      if (account.visibility === "private" && plan.created_tags.includes(tag.name)) sharedNames = true;
    }
    if (sessionTag && !tx.is_hidden) {
      let tag = tags.find((tag) => key(tag.name) === key(sessionTag));
      if (!tag) { tag = { id: id(), name: sessionTag, color: "#6cc0f5" }; tags.push(tag); plan.created_tags.push(sessionTag); }
      sessionTagId = tag.id;
      if (!tx.tag_ids.includes(tag.id)) { tx.tag_ids.push(tag.id); summary.tags_added++; }
      if (account.visibility === "private" && plan.created_tags.includes(tag.name)) sharedNames = true;
    }
    const protectedRow = (e.previous && (!match || row.reason === "bank_category")) || tx.user_locked_category || tx.is_reviewed || tx.is_hidden || tx.transfer_pair_id ||
      (prior && ledger.some((child) => child.parent_transaction_id === prior.id));
    const mapped = Object.hasOwn(input.category_mappings, e.category) ? input.category_mappings[e.category] : "";
    const fallback =
      !mapped && input.category_fallbacks && Object.hasOwn(input.category_fallbacks, e.category)
        ? input.category_fallbacks[e.category]
        : "";
    if (protectedRow || (prior && (prior.category_id || previouslyLinked.has(prior.id)) && !input.recategorize_matches)) {
      row.category_reason = protectedRow ? "protected" : "existing";
    } else {
      let picked: Category | undefined;
      if (mapped && !["review", "source"].includes(mapped)) {
        picked = categories.find((c) => c.id === mapped);
        row.category_reason = "mapped";
      } else if (!mapped && input.category_mode !== "monarch") {
        const rule = state.rules.find((r) => r.is_enabled && r.actions.set_category_id && matchesRule(tx, r));
        const known = ledger.find((t) => t.is_reviewed && t.category_id && merchant(tx.merchant_name) === merchant(t.merchant_name) && (t.amount_cents < 0) === (tx.amount_cents < 0));
        picked = categories.find((c) => c.id === (rule?.actions.set_category_id ?? known?.category_id));
        if (picked) row.category_reason = rule ? "rule" : "history";
      }
      if (!picked && !mapped && input.category_mode !== "rebuild" && fallback && !["review", "source"].includes(fallback)) {
        picked = categories.find((c) => c.id === fallback);
        if (picked) row.category_reason = "mapped";
      }
      const allowSourceFallback =
        mapped === "source" ||
        (!mapped && input.category_mode !== "rebuild" && fallback !== "review");
      if (!picked && allowSourceFallback && e.category && key(e.category) !== "uncategorized") {
        picked = categories.find((c) => key(c.name) === key(e.category));
        if (!picked) {
          picked = { id: id(), name: e.category, group_name: "Imported", icon: "tag", color: "#7b889e",
            is_income: /income|paychecks?/i.test(e.category), is_transfer: /^(transfers?|credit card payments?)$/i.test(e.category), is_system: false, sort_order: 200 };
          categories.push(picked);
          plan.created_categories.push(e.category);
        }
        row.category_reason = "monarch";
      }
      if (picked) {
        if (prior ? tx.category_id !== picked.id : key(e.category) !== key(picked.name)) summary.recategorized++;
        tx.category_id = picked.id;
        tx.is_transfer = picked.is_transfer;
      } else row.category_reason = tx.category_id ? "existing" : "review";
    }
    row.category_name = categoryName(tx) ?? "";
    if (account.visibility === "private" && plan.created_categories.includes(row.category_name)) sharedNames = true;
    if (!tx.category_id && !tx.is_hidden) summary.uncategorized++;
    if (!prior && input.mark_categorized_reviewed && tx.category_id && !tx.is_pending) {
      tx.is_reviewed = true;
      summary.marked_reviewed++;
    }
    if (match && JSON.stringify(match) !== JSON.stringify(tx)) summary.updated_rows++;
    transactions.set(tx.id, tx);
  }
  plan.created_tags.sort();
  if (sessionTagId) plan.session_tag_id = sessionTagId;
  if (sharedNames) {
    plan.warnings.unshift("New category and tag names are visible to your household, even for private accounts. To keep names private, map categories to existing ones or leave them for review, and turn off Monarch tags.");
  }

  if (attach) {
    links.manual.delete(attach.manual_id);
    links.closing.delete(attach.manual_id);
    links.balances.delete(attach.manual_id);
    for (const [name, acct] of links.accounts) if (acct === attach.manual_id) links.accounts.set(name, attach.bank_id);
    for (const t of transactions.values()) {
      if (t.account_id === attach.manual_id && t.parent_transaction_id) transactions.set(t.id, { ...t, account_id: attach.bank_id });
    }
  }
  if (!counted.size && !plan.blockers.length) plan.blockers.push("Choose at least one account to import.");
  // This is a change detector for the in-memory demo, never an authorization token.
  const serialized = JSON.stringify([state.currentUserId, state.migration.next, input, plan]);
  let hash = 0;
  for (let i = 0; i < serialized.length; i++) hash = (Math.imul(hash, 31) + serialized.charCodeAt(i)) | 0;
  plan.revision = String(hash);
  if (revision !== undefined) {
    if (plan.revision !== revision) throw new Error("The ledger has changed. Refresh the preview and review it again.");
    if (plan.blockers.length || summary.needs_review) throw new Error("Review the unresolved matches first.");
    state.accounts = accounts.filter((a) => a.id !== attach?.manual_id);
    state.transactions = Array.from(transactions.values());
    state.categories = categories;
    state.tags = tags;
    state.migration = links;
  }
  return plan;
}
