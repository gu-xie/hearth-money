// The standalone, offline demo has no server. Keep its scratch ledger in
// memory and swap it in only on confirmation. Real vaults always use Rust.
import type { Account, AccountType, Category, Rule, Tag, Transaction } from "../contracts/types";
import type { MonarchAccount, MonarchInput, MonarchOptions, MonarchPreview, MonarchRow } from "../contracts/monarch";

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
    categories: state.categories,
    manual_ids: accounts.filter((a) => a.is_manual && state.migration.manual.has(a.id) && a.owner_user_id === state.currentUserId).map((a) => a.id),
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
  date: string;
  cents: number;
  payee: string;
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
      const payee = get("merchant", "merchant name") || original;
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
        name: accountName, accountRef: get("account id"), date, cents, payee, raw: original || payee, notes: get("notes", "note"),
        category: get("category"), id: get("id", "transaction id"), file,
        tags: get("tags").split(/[,;]/).map((t) => t.trim()).filter(Boolean),
      });
    }
    if (!count) plan.blockers.push(name + " contains no valid rows.");
    plan.files.push({ name, count, needs_account, kind: isTx ? "transactions" : "balances" });
  }
  return entries;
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

export function demoMigration(state: Ledger, input: MonarchInput, matchesRule: (t: Transaction, r: Rule) => boolean, revision?: string) {
  const options = demoOptions(state);
  const plan: MonarchPreview = {
    revision: "", files: [], accounts: [], categories: Object.create(null), rows: [], balance_conflicts: [],
    warnings: [], blockers: [], created_categories: [], created_tags: [],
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
  for (const e of entries) {
    const label = key(e.name);
    if (e.accountRef) {
      const ref = ident(state.currentUserId, e.accountRef);
      if (accountRefs.has(label) && accountRefs.get(label) !== ref) {
        throw new Error("Two different accounts share the name “" + e.name + "”. Give them distinct names in all exports and try again.");
      }
      accountRefs.set(label, ref);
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
    const names = options.accounts.filter((a) => key(a.name) === label);
    const mask = label.match(/\b\d{4}\b/g)?.at(-1);
    const masks = options.accounts.filter((a) => mask && a.mask === mask && !a.is_hidden && a.currency === "USD");
    const reason = saved ? "remembered" : names.length === 1 && !names[0].is_hidden && names[0].currency === "USD"
      ? "name" : names.length ? "ambiguous" : masks.length === 1 ? "mask" : masks.length ? "ambiguous" : "new";
    const target = attach?.bank_id ?? ((choice?.target === "new" || grouped(name)) && saved ? saved.id : choice?.target) ??
      (saved?.id ?? (reason === "name" ? names[0].id : reason === "new" ? "new" : null));
    const dates = group.map((e) => e.date).sort();
    const balances = group.filter((e) => !e.payee).sort((a, b) => b.date.localeCompare(a.date));
    const sign = !attach && (choice?.invert_balances ?? links.inverted.has(savedAlias)) ? -1 : 1;
    if (accountRef && target !== "skip" && links.sourceRefs.has(alias) && links.sourceRefs.get(alias) !== accountRef) {
      plan.blockers.push(name + " was used for a different Monarch account ID. Give this account a distinct name in your files or skip it.");
    }
    if (saved && !attach && saved.id !== target && target !== "skip" && links.manual.has(saved.id)) {
      plan.blockers.push("Link the existing history for " + name + " before choosing a new account.");
    }
    const info: MonarchAccount = {
      name, reason, target, remembered_id: saved?.id ?? null, skip_balances: choice?.skip_balances ?? false, suggested_id: reason === "mask" ? masks[0].id : null, account_type: choice?.account_type ?? guessType(name),
      visibility: choice?.visibility ?? "shared", before: choice?.before ?? null, invert_balances: sign < 0,
      closed_on: target === "new" && !choice?.skip_balances ? choice?.closed_on ?? null : null,
      transactions: group.length - balances.length, balances: balances.length, from: dates[0], to: dates.at(-1)!,
      bank_from: null, new_rows: 0, matched_rows: 0, excluded_rows: 0, balance_new: 0, balance_kept: 0,
      latest_balance: balances.length ? balances[0].cents * sign : null, current_after: null,
    };
    plan.accounts.push(info);
    let account = target ? byId(target) : undefined;
    if (target?.startsWith("source:")) {
      const other = targets.get(key(target.slice("source:".length)));
      if (other?.info.target === "new") account = other.account;
    }
    if (target === "new") {
      account = { id: id(), connection_id: null, owner_user_id: state.currentUserId, visibility: info.visibility,
        external_id: null, name, mask: null, institution_name: "Monarch Import", account_type: info.account_type,
        account_subtype: null, currency: "USD", current_balance_cents: 0, available_balance_cents: null,
        is_manual: true, is_hidden: false, created_at: now, updated_at: now };
      accounts.push(account);
      links.manual.add(account.id);
      summary.accounts_created++;
    }
    targets.set(label, { account, info });
    if (!account) {
      summary.balance_excluded += info.balances;
      if (target !== "skip") plan.blockers.push("Choose a destination for " + name + ".");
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
      const kept = history.get(b.date);
      if (kept !== undefined) {
        info.balance_kept++;
        if (kept === incoming) summary.balance_duplicates++;
        else {
          const closing = links.closing.get(acct.id) === b.date;
          const previous = first && !closing && state.migration.balances.get(acct.id)?.has(b.date);
          const replaced = !!previous && !!choice?.replace_imported_balances;
          plan.balance_conflicts.push({ date: b.date, account_name: name, incoming, kept, source: closing ? "manual" : previous ? "monarch_import" : "earlier file row", replaced });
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
      plan.blockers.push("Choose a closing date for " + info.name + " after the last nonzero balance and all activity, no later than today.");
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
      row_index: plan.rows.length, posted_date: e.date, merchant_name: e.payee, account_name: info.name,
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
    const protectedRow = (e.previous && (!match || row.reason === "bank_category")) || tx.user_locked_category || tx.is_reviewed || tx.is_hidden || tx.transfer_pair_id ||
      (prior && ledger.some((child) => child.parent_transaction_id === prior.id));
    const mapped = Object.hasOwn(input.category_mappings, e.category) ? input.category_mappings[e.category] : "";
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
      if (!picked && (mapped === "source" || (!mapped && input.category_mode !== "rebuild")) && e.category && key(e.category) !== "uncategorized") {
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
