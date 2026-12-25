import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Account, AccountVisibility } from "../../contracts/types";
import { assetKindOf, assetLabels } from "../../contracts/assets";
import type { AccountMapping, MonarchAccount, MonarchInput, MonarchPreview } from "../../contracts/monarch";
import { Icon } from "../shared/Icon";
import { MoneyCell } from "../shared/MoneyCell";
import { accountLabel, countLabel, Diagnostics, evidence } from "./shared";
import { accountTypes, autoFillBadgeText, buildCanonicalAccountLookup, dict, getOwn, hasOwnedFields, isDefaultNewMapping, normalizeAccountKey, rebuildAutoFillBadge as rebuildBadge, resolveDestinationRoot, setOwn, stripAutoFilledEvidence, typeChoice, typeLabel, type AutoFillBadge, type AutoFillFieldOwnership, type ClearedField } from "./accountReview";
import { BulkAccounts } from "./BulkAccounts";
import type { Wizard } from "./useMonarch";
import { reviewKey } from "./accountReview";
import { accountQuestions, confidence, DecisionAssist, questionKey, useDecisionAssist, type Advisor } from "./DecisionAssist";
import "./accountReview.css";

interface AccountBaseline {
  mappingKey: string;
  accountKey: string;
  aliasesKey: string;
  reviewedEntry: string | undefined;
  wasReviewed: boolean;
}

interface ClassificationBaseline {
  filesKey: string;
  accounts: Map<string, AccountBaseline>;
}

function hasCombinedExplicitClosure(
  primaryName: string,
  accounts: MonarchAccount[],
  mappings: Record<string, AccountMapping>,
): boolean {
  const accountMap = new Map(accounts.map((a) => [a.name, a]));
  const byKey = buildCanonicalAccountLookup(accounts, mappings);
  const primaryKey = normalizeAccountKey(primaryName);
  for (const other of accounts) {
    if (normalizeAccountKey(other.name) === primaryKey) continue;
    const root = resolveDestinationRoot(other.name, accountMap, mappings, byKey);
    if (normalizeAccountKey(root) !== primaryKey) continue;
    const m = other.metadata;
    if (m && m.status !== "conflict" && m.status !== "open" && (m.closed_on || m.status === "closed")) {
      return true;
    }
  }
  return false;
}

function serializeDestinationGroup(
  primaryName: string,
  accounts: MonarchAccount[],
  mappings: Record<string, AccountMapping>,
): string {
  const accountMap = new Map(accounts.map((a) => [a.name, a]));
  const byKey = buildCanonicalAccountLookup(accounts, mappings);
  const primaryKey = normalizeAccountKey(primaryName);
  const allNames = new Set<string>(accounts.map((a) => a.name));
  for (const name of Object.keys(mappings)) allNames.add(name);
  const members: Array<[string, string, boolean, string | null]> = [];
  for (const name of allNames) {
    const root = resolveDestinationRoot(name, accountMap, mappings, byKey);
    if (normalizeAccountKey(root) !== primaryKey) continue;
    const m = getOwn(mappings, name);
    const a = accountMap.get(name);
    const effectiveTarget = m?.target ?? a?.target ?? "";
    const effectiveSkipBalances = m?.skip_balances ?? a?.skip_balances ?? false;
    const effectiveBefore = m?.before !== undefined ? m.before : (a?.before ?? null);
    members.push([name, effectiveTarget, effectiveSkipBalances, effectiveBefore]);
  }
  members.sort((a, b) => a[0].localeCompare(b[0]));
  return JSON.stringify(members);
}

function serializeFiles(files: MonarchInput["files"]): string {
  return JSON.stringify(files.map((f) => [f.name, f.account ?? "", f.content.length, f.content]));
}

function serializeMapping(m: AccountMapping | undefined): string {
  if (!m) return "none";
  return JSON.stringify([
    m.target,
    m.account_type ?? null,
    m.asset_kind ?? null,
    m.visibility ?? null,
    m.before ?? null,
    m.closed_on ?? null,
    m.invert_balances ?? null,
    m.skip_balances ?? null,
    m.replace_imported_balances ?? null,
  ]);
}

function serializeAccount(a: MonarchAccount): string {
  return JSON.stringify([
    a.target,
    a.account_type,
    a.asset_kind ?? null,
    a.visibility,
    a.invert_balances,
    a.closed_on ?? null,
    a.skip_balances,
    a.balances,
    a.latest_balance,
    a.metadata?.status ?? null,
    a.metadata?.closed_on ?? null,
    a.metadata?.suggested_closed_on ?? null,
    a.metadata?.transactions_ended_early ?? false,
    a.metadata?.inactivity_window ?? null,
    a.source_mask ?? null,
    a.from,
    a.to,
    a.same_source_as ?? null,
  ]);
}

function isAccountReviewed(
  a: MonarchAccount,
  reviewed: ReadonlyMap<string, string>,
  planAccounts: MonarchAccount[],
  mappings: Record<string, AccountMapping>,
): boolean {
  return Boolean(a.target && !a.issues?.length && reviewed.get(a.name) === reviewKey(a, planAccounts, mappings));
}

function isValidIsoDate(value: string | null | undefined): value is string {
  return Boolean(value && /^\d{4}-\d{2}-\d{2}$/.test(value));
}

function ownClearedFields(record: Record<string, ClearedField[]>, name: string): ClearedField[] {
  return getOwn(record, name) ?? [];
}

function typeHint(account: MonarchAccount, advisor: Advisor) {
  const structuralClues = advisor.provider?.structural_clues === true;
  const closureSignals = advisor.provider?.closure_signals === true;
  const answer = advisor.answer(accountQuestions(account, structuralClues, closureSignals).find((q) => q.kind === "account"));
  return answer && typeLabel(answer.label) && answer.confidence >= (advisor.provider?.minimum ?? 1) ? answer : null;
}

function shortDestination(
  row: MonarchAccount,
  accounts: Map<string, Account>,
  planAccountMap: Map<string, MonarchAccount>,
  canonicalLookup: ReturnType<typeof buildCanonicalAccountLookup>,
  mappings: Record<string, AccountMapping>,
) {
  if (!row.target) return "Choose a destination";
  if (row.target === "skip") return "Skipped";
  if (row.target === "new") return row.asset_kind ? "New · " + assetLabels[row.asset_kind] : "New manual account";
  if (row.target.startsWith("source:")) {
    return "Same as " + resolveDestinationRoot(row.name, planAccountMap, mappings, canonicalLookup);
  }
  const acct = accounts.get(row.target);
  return acct ? [acct.name, acct.mask && "••" + acct.mask].filter(Boolean).join(" ") : "Check destination";
}

export function AccountStep({ w, plan, connect }: { w: Wizard; plan: MonarchPreview; connect: () => void }) {
  const rows = plan.accounts;
  const advisor = useDecisionAssist(!w.example && w.isWritable ? w.options.decision_review : undefined);
  const structuralClues = advisor.provider?.structural_clues === true;
  const closureSignals = advisor.provider?.closure_signals === true;
  const questionsFor = (a: MonarchAccount) => accountQuestions(a, structuralClues, closureSignals);
  const autoQuestionsFor = (a: MonarchAccount) =>
    questionsFor(a).filter((q) => q.kind !== "closure" || !a.closed_on);
  const baselineRef = useRef<ClassificationBaseline | null>(null);
  const [bulkOpen, setBulkOpen] = useState(false);
  const autoFilled = w.autoFilled;
  const autoFillEntries = Object.entries(autoFilled);

  const captureClassificationBaseline = () => {
    const latest = w.getLatestState();
    const liveAccounts = latest.preview?.accounts ?? rows;
    const snap = new Map<string, AccountBaseline>();
    for (const a of liveAccounts) {
      const mapping = getOwn(latest.input.mappings, a.name);
      snap.set(a.name, {
        mappingKey: serializeMapping(mapping),
        accountKey: serializeAccount(a),
        aliasesKey: serializeDestinationGroup(a.name, liveAccounts, latest.input.mappings),
        reviewedEntry: latest.reviewed.get(a.name),
        wasReviewed: latest.reviewed.size > 0 ? isAccountReviewed(a, latest.reviewed, liveAccounts, latest.input.mappings) : w.isReviewed(a),
      });
    }
    baselineRef.current = { filesKey: serializeFiles(latest.input.files), accounts: snap };
  };

  const applyAutoFill = (collected: Map<string, { label: string; confidence: number }>) => {
    const min = advisor.provider?.minimum ?? 1;
    const today = new Date().toISOString().slice(0, 10);
    const baseline = baselineRef.current;

    w.edit((liveInput, latest) => {
      if (baseline && serializeFiles(liveInput.files) !== baseline.filesKey) return null;
      const liveAccounts = latest.preview?.accounts ?? rows;
      const updatedMappings = dict(liveInput.mappings);
      const nextAutoFill = dict(latest.autoFilled);
      const latestCleared = latest.clearedFields;
      let anyChanged = false;

      for (const a of liveAccounts) {
        if (baseline) {
          const base = baseline.accounts.get(a.name);
          if (!base) continue;
          const liveMapping = getOwn(liveInput.mappings, a.name);
          if (serializeMapping(liveMapping) !== base.mappingKey) continue;
          if (serializeAccount(a) !== base.accountKey) continue;
          if (serializeDestinationGroup(a.name, liveAccounts, liveInput.mappings) !== base.aliasesKey) continue;
          if (latest.reviewed.get(a.name) !== base.reviewedEntry) continue;
          if (isAccountReviewed(a, latest.reviewed, liveAccounts, liveInput.mappings) !== base.wasReviewed) continue;
        }
        if (a.target !== "new" || isAccountReviewed(a, latest.reviewed, liveAccounts, liveInput.mappings)) continue;
        const hadMapping = Object.hasOwn(liveInput.mappings, a.name);
        const existing = hadMapping ? getOwn(liveInput.mappings, a.name) : undefined;
        const questions = questionsFor(a);
        const acctQ = questions.find((q) => q.kind === "account");
        const acctAnswer = acctQ ? collected.get(questionKey(acctQ)) : undefined;
        const closeQ = questions.find((q) => q.kind === "closure");
        const closeAnswer = closeQ ? collected.get(questionKey(closeQ)) : undefined;

        const validType = acctAnswer && acctAnswer.label !== "unsure" && typeLabel(acctAnswer.label) && acctAnswer.confidence >= min
          ? acctAnswer
          : null;
        const next: AccountMapping = { ...(existing ?? {}), target: "new" };
        const priorEntry = getOwn(nextAutoFill, a.name);
        const fields: AutoFillFieldOwnership = { ...(priorEntry?.fields ?? {}) };
        const badge: AutoFillBadge = { confidence: priorEntry?.badge.confidence ?? 0, ...(priorEntry?.badge ?? {}) };
        let changed = false;

        if (validType && !existing?.account_type && validType.label !== (a.asset_kind ?? a.account_type)) {
          if (!fields.type) {
            fields.type = { beforeType: existing?.account_type, beforeAsset: existing?.asset_kind };
          }
          Object.assign(next, typeChoice(validType.label));
          badge.typeLabel = typeLabel(validType.label)!;
          badge.confidence = Math.max(badge.confidence, validType.confidence);
          changed = true;
        }

        const meta = a.metadata;
        const effectiveType = next.account_type ?? a.account_type;
        const effectiveAsset = next.account_type ? (next.asset_kind ?? null) : (a.asset_kind ?? null);
        const isDebt = ["credit", "loan", "mortgage"].includes(effectiveType) && !effectiveAsset;
        const hasPositiveEvidence = meta?.has_positive_balance === true;
        const hasNegativeEvidence = meta?.has_negative_balance === true;
        if (
          validType &&
          ["credit", "loan", "mortgage"].includes(validType.label) &&
          isDebt &&
          hasPositiveEvidence &&
          !hasNegativeEvidence &&
          a.balances > 0 &&
          !a.skip_balances &&
          existing?.invert_balances == null &&
          !a.invert_balances
        ) {
          if (!fields.invert_balances) {
            fields.invert_balances = { before: existing?.invert_balances ?? undefined };
          }
          next.invert_balances = true;
          badge.inverted = true;
          badge.confidence = Math.max(badge.confidence, validType.confidence);
          changed = true;
        }

        const suggestedDate = meta?.suggested_closed_on;
        const validSuggestedDate = isValidIsoDate(suggestedDate) && suggestedDate >= a.to && suggestedDate <= today;
        const closedByMeta = Boolean(
          meta?.closed_on
          || (meta?.status === "closed" && validSuggestedDate)
          || (validSuggestedDate && hasCombinedExplicitClosure(a.name, liveAccounts, liveInput.mappings)),
        );
        const closedByDecision = Boolean(
          closeAnswer &&
          closeAnswer.label === "closed" &&
          closeAnswer.confidence >= min &&
          meta?.status === "unknown" &&
          (meta.closed_label ||
            (meta.ended_early && a.latest_balance === 0) ||
            (closureSignals && (meta.ended_early || meta.transactions_ended_early === true))),
        );
        const closedExplicitlyCleared = ownClearedFields(latestCleared, a.name).includes("closed_on");
        if (
          a.balances > 0 &&
          !a.skip_balances &&
          !existing?.closed_on &&
          !closedExplicitlyCleared &&
          !a.closed_on &&
          meta?.status !== "open" &&
          meta?.status !== "conflict" &&
          validSuggestedDate &&
          (closedByMeta || closedByDecision)
        ) {
          if (!fields.closed_on) {
            fields.closed_on = { before: existing?.closed_on ?? undefined };
          }
          next.closed_on = suggestedDate;
          badge.closedOn = suggestedDate;
          if (closedByDecision && closeAnswer) badge.confidence = Math.max(badge.confidence, closeAnswer.confidence);
          changed = true;
        }

        if (changed) {
          setOwn(nextAutoFill, a.name, {
            badge: rebuildBadge(badge, fields),
            fields,
            created_mapping: priorEntry ? priorEntry.created_mapping : !hadMapping,
          });
          setOwn(updatedMappings, a.name, next);
          anyChanged = true;
        }
      }

      if (!anyChanged) return null;
      w.setAutoFilled(nextAutoFill);
      return { mappings: updatedMappings };
    });
  };

  const undoAutoFill = () => {
    const snapshot = Object.entries(w.getLatestState().autoFilled);
    if (!snapshot.length) return;
    w.setAutoFilled(dict());
    w.edit((liveInput) => {
      const restored = dict(liveInput.mappings);
      let changed = false;
      for (const [name, entry] of snapshot) {
        const current = getOwn(restored, name);
        if (!current) continue;
        const next: AccountMapping = { ...current };
        if (entry.fields.type) {
          if (entry.fields.type.beforeType === undefined) delete next.account_type;
          else next.account_type = entry.fields.type.beforeType;
          const beforeAsset = entry.fields.type.beforeAsset ?? null;
          if (beforeAsset === null) delete next.asset_kind;
          else next.asset_kind = beforeAsset;
          changed = true;
        }
        if (entry.fields.invert_balances) {
          if (entry.fields.invert_balances.before === undefined) delete next.invert_balances;
          else next.invert_balances = entry.fields.invert_balances.before;
          changed = true;
        }
        if (entry.fields.closed_on) {
          if (entry.fields.closed_on.before === undefined) delete next.closed_on;
          else next.closed_on = entry.fields.closed_on.before;
          changed = true;
        }
        if (entry.created_mapping === true && isDefaultNewMapping(next)) {
          delete restored[name];
        } else {
          setOwn(restored, name, next);
        }
      }
      return changed ? { mappings: restored } : null;
    });
  };

  const badgeMap = new Map<string, AutoFillBadge>();
  for (const [name, entry] of autoFillEntries) badgeMap.set(name, entry.badge);

  const autoFillCounts = autoFillEntries.length
    ? autoFillEntries.reduce((acc, [, entry]) => {
      if (entry.fields.type) acc.types++;
      if (entry.fields.closed_on) acc.closures++;
      if (entry.fields.invert_balances) acc.signFlips++;
      return acc;
    }, { types: 0, closures: 0, signFlips: 0 })
    : null;
  const autoFillSummary = autoFillCounts
    ? [
      autoFillCounts.types > 0 && countLabel(autoFillCounts.types, "account type"),
      autoFillCounts.closures > 0 && countLabel(autoFillCounts.closures, "closing date"),
      autoFillCounts.signFlips > 0 && countLabel(autoFillCounts.signFlips, "debt sign flip"),
    ].filter(Boolean).join(", ")
    : "";

  const hints = rows.flatMap((account) => {
    const hint = typeHint(account, advisor);
    if (account.target !== "new" || w.isReviewed(account) || (Object.hasOwn(w.input.mappings, account.name) && w.input.mappings[account.name]?.account_type) ||
        !hint || hint.label === (account.asset_kind ?? account.account_type)) return [];
    return [{ account, hint }];
  });
  const applyTypes = () => {
    w.edit((liveInput) => {
      const mappings = dict(liveInput.mappings);
      for (const { account, hint } of hints) {
        setOwn(mappings, account.name, { ...getOwn(mappings, account.name), target: "new", ...typeChoice(hint.label) });
      }
      return { mappings };
    });
  };
  const editAccount = (name: string, changes: Partial<AccountMapping>) => {
    w.edit((liveInput, latest) => {
      const liveRows = latest.preview?.accounts ?? rows;
      const a = liveRows.find((item) => item.name === name);
      if (!a) return null;
      const local = getOwn(liveInput.mappings, name);
      const target = (!w.stale && !w.checking ? a.target : local?.target ?? a.target) ?? "";
      const updated: AccountMapping = changes.target !== undefined
        ? { target: changes.target }
        : { ...local, target, ...changes };

      const priorEntry = getOwn(latest.autoFilled, name);
      if (priorEntry) {
        const nextAutoFill = dict(latest.autoFilled);
        if (changes.target !== undefined) {
          delete nextAutoFill[name];
        } else {
          const fields: AutoFillFieldOwnership = { ...priorEntry.fields };
          if (changes.account_type !== undefined || changes.asset_kind !== undefined) {
            delete fields.type;
            const newType = changes.account_type ?? local?.account_type ?? a.account_type;
            const newAsset = changes.account_type !== undefined
              ? (changes.asset_kind ?? null)
              : (changes.asset_kind !== undefined ? changes.asset_kind : (local?.asset_kind ?? a.asset_kind ?? null));
            const isDebt = ["credit", "loan", "mortgage"].includes(newType) && !newAsset;
            if (!isDebt && fields.invert_balances && changes.invert_balances === undefined) {
              if (fields.invert_balances.before === undefined) delete updated.invert_balances;
              else updated.invert_balances = fields.invert_balances.before;
              delete fields.invert_balances;
            }
          }
          if (changes.invert_balances !== undefined) delete fields.invert_balances;
          if (changes.closed_on !== undefined) delete fields.closed_on;
          if (hasOwnedFields(fields)) {
            setOwn(nextAutoFill, name, {
              badge: rebuildBadge(priorEntry.badge, fields),
              fields,
              created_mapping: priorEntry.created_mapping,
            });
          } else {
            delete nextAutoFill[name];
          }
        }
        w.setAutoFilled(nextAutoFill);
      }

      if (changes.target !== undefined && Object.hasOwn(latest.clearedFields, name)) {
        const nextCleared = dict(latest.clearedFields);
        delete nextCleared[name];
        w.setClearedFields(nextCleared);
      } else if (changes.closed_on !== undefined) {
        const existingCleared = ownClearedFields(latest.clearedFields, name);
        if (changes.closed_on === null) {
          if (!existingCleared.includes("closed_on")) {
            const nextCleared = dict(latest.clearedFields);
            setOwn(nextCleared, name, [...existingCleared, "closed_on"]);
            w.setClearedFields(nextCleared);
          }
        } else if (existingCleared.includes("closed_on")) {
          const remaining = existingCleared.filter((f) => f !== "closed_on");
          const nextCleared = dict(latest.clearedFields);
          if (remaining.length) setOwn(nextCleared, name, remaining);
          else delete nextCleared[name];
          w.setClearedFields(nextCleared);
        }
      }

      const resolutions = { ...liveInput.resolutions };
      if (changes.target !== undefined || changes.before !== undefined) {
        for (const row of (latest.preview?.rows ?? plan.rows)) {
          if (row.account_name === name) delete resolutions[row.row_index];
        }
      }
      let nextMappings = dict(liveInput.mappings);
      setOwn(nextMappings, name, updated);
      // If changing an account's destination, balance inclusion, or cutoff alters
      // any combined destination group (including transitive chains C -> B -> A),
      // clear auto-filled closing dates on the affected root(s).
      if (changes.target !== undefined || changes.skip_balances !== undefined || changes.before !== undefined) {
        const accountMap = new Map(liveRows.map((item) => [item.name, item]));
        const beforeByKey = buildCanonicalAccountLookup(liveRows, liveInput.mappings);
        const afterByKey = buildCanonicalAccountLookup(liveRows, nextMappings);
        const affectedRoots = new Set<string>([
          resolveDestinationRoot(name, accountMap, liveInput.mappings, beforeByKey),
          resolveDestinationRoot(name, accountMap, nextMappings, afterByKey),
        ]);
        let currentAuto = w.getLatestState().autoFilled;
        let autoChanged = false;
        for (const rootName of affectedRoots) {
          const stripped = stripAutoFilledEvidence(nextMappings, currentAuto, ["closed_on", "invert_balances"], rootName);
          if (stripped.changed) {
            nextMappings = stripped.mappings;
            currentAuto = stripped.autoFilled;
            autoChanged = true;
          }
        }
        if (autoChanged) w.setAutoFilled(currentAuto);
      }
      return { mappings: nextMappings, resolutions };
    });
  };
  const { currentAccount: current, setCurrentAccount: setCurrent } = w;
  const [filter, setFilter] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const active = rows.find((a) => a.name === current) ?? rows.find((a) => !w.isReviewed(a)) ?? rows[0];
  const index = rows.indexOf(active);
  const accounts = useMemo(
    () => new Map(w.options.accounts.map((a) => [a.id, a])),
    [w.options.accounts],
  );
  const planAccountMap = useMemo(() => new Map(rows.map((a) => [a.name, a])), [rows]);
  const canonicalLookup = useMemo(
    () => buildCanonicalAccountLookup(rows, w.input.mappings),
    [rows, w.input.mappings],
  );
  const matched = rows.filter((a) => a.target && accounts.has(a.target)).length;
  const reviewed = rows.filter(w.isReviewed).length;
  const unreviewedCount = rows.length - reviewed;
  const query = filter.trim().toLowerCase();
  const shown = rows
    .map((a, index) => ({ a, index }))
    .filter(({ a }) =>
      [a.name, shortDestination(a, accounts, planAccountMap, canonicalLookup, w.input.mappings)].some((v) =>
        v.toLowerCase().includes(query),
      ),
    );
  const pending = rows.slice(index + 1).concat(rows.slice(0, index)).find((a) => !w.isReviewed(a));
  const next = plan.rows.some((r) => r.status !== "excluded") ? "categories" : "review";
  const canProceed = active?.target && !active.issues?.length && !w.checking && !w.stale && !w.optionsError &&
    (pending || !plan.blockers.length);
  const visit = (a: MonarchAccount) => { setCurrent(a.name); setFilter(""); };
  useLayoutEffect(() => {
    const item = list.current?.querySelector<HTMLElement>('[aria-current="true"]');
    if (item && list.current) {
      const bounds = list.current.getBoundingClientRect();
      const rect = item.getBoundingClientRect();
      if (rect.top < bounds.top || rect.bottom > bounds.bottom) list.current.scrollTop += rect.top - bounds.top;
    }
    if (heading.current) {
      heading.current.focus({ preventScroll: true });
      if (heading.current.getBoundingClientRect().top < 0) heading.current.scrollIntoView?.({ block: "start" });
    }
  }, [active?.name]);

  if (!active) return <section className="migration-panel">
    <h2 tabIndex={-1}>No accounts found</h2><p>Check the account column and dates in your files.</p>
    <button className="btn" onClick={() => w.setStep("files")}>Back to files</button>
  </section>;
  const advance = () => {
    if (!canProceed) return;
    w.confirmAccount(active);
    if (pending) visit(pending);
    else w.setStep(next);
  };

  // Full keyboard navigation across the Monarch account matcher:
  // J/K or ↑/↓ navigate accounts, Enter (or ⌘/Ctrl+Enter anywhere) confirms & advances,
  // S skips the current account, B opens bulk review, and / focuses account search.
  const keyboardStateRef = useRef({
    rows,
    index,
    active,
    canProceed,
    bulkOpen,
    unreviewedCount,
    checking: w.checking,
    stale: w.stale,
    advance,
    visit,
    editAccount,
    setBulkOpen,
  });
  keyboardStateRef.current = {
    rows,
    index,
    active,
    canProceed,
    bulkOpen,
    unreviewedCount,
    checking: w.checking,
    stale: w.stale,
    advance,
    visit,
    editAccount,
    setBulkOpen,
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const st = keyboardStateRef.current;
      if (st.bulkOpen || !st.active || st.rows.length === 0) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"], dialog[open]')) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName ?? "";
      const inTextInput =
        Boolean(target) &&
        (tag === "TEXTAREA" ||
          target!.isContentEditable ||
          (tag === "INPUT" &&
            !["checkbox", "radio", "button", "submit"].includes(
              (target as HTMLInputElement).type,
            )));
      const inSelect = tag === "SELECT";
      const onInteractive =
        target instanceof Element &&
        Boolean(target.closest("button, a, [role='button'], summary, input, select, textarea"));

      // Cmd/Ctrl+Enter confirms & advances from anywhere (including dropdowns/checkboxes).
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey) {
        if (st.canProceed) {
          e.preventDefault();
          st.advance();
        }
        return;
      }

      if (e.metaKey || e.ctrlKey || e.altKey || inTextInput) return;

      if (e.key === "Enter" && !e.repeat && !e.shiftKey && !onInteractive) {
        if (st.canProceed) {
          e.preventDefault();
          st.advance();
        }
        return;
      }

      if (inSelect) return;

      const lower = e.key.toLowerCase();
      if (e.key === "/" && !e.shiftKey && searchInputRef.current) {
        e.preventDefault();
        searchInputRef.current.focus();
      } else if ((lower === "j" || e.key === "ArrowDown") && !e.shiftKey) {
        if (st.rows.length > 1) {
          e.preventDefault();
          const nextIdx = Math.min(st.rows.length - 1, st.index + 1);
          if (nextIdx !== st.index) st.visit(st.rows[nextIdx]);
        }
      } else if ((lower === "k" || e.key === "ArrowUp") && !e.shiftKey) {
        if (st.rows.length > 1) {
          e.preventDefault();
          const prevIdx = Math.max(0, st.index - 1);
          if (prevIdx !== st.index) st.visit(st.rows[prevIdx]);
        }
      } else if (lower === "s" && !e.shiftKey && !onInteractive) {
        e.preventDefault();
        st.editAccount(st.active.name, { target: "skip" });
      } else if (lower === "b" && !e.shiftKey && !onInteractive) {
        if (st.unreviewedCount >= 2 && !st.checking && !st.stale) {
          e.preventDefault();
          st.setBulkOpen(true);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  const action = pending ? (w.isReviewed(active) ? "Next account" : active.target === "skip" ? "Skip & next" : "Confirm & next")
    : next === "categories" ? "Choose categories" : "Review balances";
  const issues = pending ? active.issues ?? [] : plan.blockers;
  return (
    <section className="migration-panel match-panel" onKeyDown={(e) => {
      if (e.key === "Enter" && !e.repeat && !e.altKey && !e.metaKey && !e.ctrlKey &&
        e.target instanceof HTMLElement && e.target.matches("[data-confirm-scope='true']")) {
        e.preventDefault();
        advance();
      }
    }}>
      <header className="migration-between">
        <div>
          <h2 tabIndex={-1}>Match your accounts</h2>
          <p>{matched ? matched + " of " + rows.length + " matched to existing accounts. " : ""}Review each destination before importing.</p>
        </div>
        <div className="migration-inline">
          <DecisionAssist advisor={advisor} accounts questions={rows.flatMap(autoQuestionsFor)}
            disabled={w.stale || w.checking} onRefresh={() => void w.refreshOptions()}
            onRunStart={captureClassificationBaseline} onRunComplete={applyAutoFill} />
          {unreviewedCount >= 2 && (
            <button type="button" className="btn btn-sm" disabled={w.checking || w.stale} onClick={() => setBulkOpen(true)}>
              Review in bulk ({unreviewedCount})
            </button>
          )}
          <button className="btn btn-sm" disabled={w.checking || !w.isWritable} onClick={connect}><Icon name="plus" size={13} /> Connect a bank</button>
        </div>
      </header>
      {autoFillEntries.length > 0 && autoFillSummary && (
        <div className="migration-note migration-between autofill-banner" role="status">
          <span className="migration-icon-line">
            <Icon name="sparkles" size={14} /> Auto-filled {autoFillSummary}
          </span>
          <button type="button" className="migration-link" disabled={w.checking} onClick={undoAutoFill}>Undo auto-fill</button>
        </div>
      )}
      {hints.length > 1 && <details className="migration-cutoff account-hints">
        <summary>{countLabel(hints.length, "suggested account type")} · Review together</summary>
        {hints.map(({ account, hint }) => <p key={account.name}><strong>{account.name}</strong> · {typeLabel(account.asset_kind ?? account.account_type)} → {typeLabel(hint.label)} · {confidence(hint)}</p>)}
        <button className="btn btn-sm" disabled={w.stale || w.checking || !!advisor.running} onClick={applyTypes}>Use {hints.length} suggested types</button>
        <p>You’ll still confirm each account. Closing dates and existing accounts stay unchanged.</p>
      </details>}
      <div className="match-workspace" data-single={rows.length === 1}>
        {rows.length > 1 && <aside className="match-sidebar" aria-label="Account review">
          <div className="match-progress">
            <span aria-live="polite">{reviewed} of {rows.length} reviewed</span>
            <progress aria-label="Accounts reviewed" value={reviewed} max={rows.length} />
          </div>
          <select className="select match-jump" aria-label="Jump to account" value={active.name} onChange={(e) => setCurrent(e.target.value)}>
            {rows.map((a, i) => <option key={a.name} value={a.name}>{i + 1}. {a.name} · {w.isReviewed(a) ? "Reviewed" : shortDestination(a, accounts, planAccountMap, canonicalLookup, w.input.mappings)}</option>)}
          </select>
          {rows.length > 5 && <input ref={searchInputRef} className="input" type="search" placeholder="Search accounts" aria-label="Find an account"
            value={filter} onChange={(e) => setFilter(e.target.value)} />}
          <div className="match-list" ref={list}>
            {shown.map(({ a, index }) => {
              const badge = badgeMap.get(a.name);
              return (
                <button type="button" key={a.name} aria-current={active === a}
                  aria-label={"Review " + a.name + (w.isReviewed(a) ? ", reviewed" : "")}
                  data-state={w.isReviewed(a) ? "reviewed" : !a.target || a.issues?.length ? "attention" : "open"}
                  onClick={() => setCurrent(a.name)}>
                  <span className="match-index">{w.isReviewed(a) ? <Icon name="check" size={15} /> : !a.target || a.issues?.length ? "!" : index + 1}</span>
                  <span>
                    <strong>{a.name}</strong>
                    <small>{typeHint(a, advisor) && a.target === "new" ? "Suggested · " + typeLabel(typeHint(a, advisor)!.label) : shortDestination(a, accounts, planAccountMap, canonicalLookup, w.input.mappings)}</small>
                    {badge && <span className="autofill-badge">{autoFillBadgeText(badge)}</span>}
                  </span>
                </button>
              );
            })}
            {!shown.length && <p>No matching accounts.</p>}
          </div>
        </aside>}
        <div className="match-main">
          <h3 tabIndex={-1} ref={heading} className="match-heading" data-confirm-scope="true">
            <span>Monarch · Account {index + 1} of {rows.length}</span>
            {w.isReviewed(active) && <span className="match-done"><Icon name="check" size={14} /> Reviewed</span>}
          </h3>
          <AccountRow key={active.name} advisor={advisor} w={w} account={active} plan={plan}
            autoFillBadge={badgeMap.get(active.name)} onEditAccount={editAccount} />
          {issues.length > 0 && <div className="migration-note warning" role="alert">{issues.join(" ")}</div>}
          {plan.warnings.length > 0 && <Diagnostics plan={plan} />}
          <footer className="migration-actions">
            <button className="btn btn-ghost" onClick={() => index > 0 ? visit(rows[index-1]) : w.setStep("files")}>
              {index > 0 ? "Previous" : "Back to files"}
            </button>
            <span role="status">{w.checking ? "Checking matches…" : ""}</span>
            <div className="migration-inline match-confirm-group">
              <span className="match-shortcut"><kbd>↑↓</kbd>/<kbd>J K</kbd> navigate · <kbd>Enter</kbd> confirm · <kbd>S</kbd> skip · <kbd>B</kbd> bulk</span>
              <button className="btn btn-primary" aria-keyshortcuts="Enter" disabled={!canProceed} onClick={advance}>
                {action} <Icon name="chevron-right" />
              </button>
            </div>
          </footer>
        </div>
      </div>
      {bulkOpen && (
        <BulkAccounts
          w={w}
          plan={plan}
          badges={badgeMap}
          autosaveMode={w.previewOnly ? "preview" : w.autosaveActive ? "saved" : "unsaved"}
          onEditAccount={editAccount}
          onConfirmReady={(readyAccounts) => {
            w.confirmAccounts(readyAccounts);
            setBulkOpen(false);
          }}
          close={() => setBulkOpen(false)}
        />
      )}
    </section>
  );
}

function AccountRow({ w, account: a, plan, advisor, autoFillBadge, onEditAccount }: {
  w: Wizard;
  account: MonarchAccount;
  plan: MonarchPreview;
  advisor: Advisor;
  autoFillBadge?: AutoFillBadge;
  onEditAccount: (name: string, changes: Partial<AccountMapping>) => void;
}) {
  const meta = a.metadata;
  const hint = typeHint(a, advisor);
  const status = advisor.answer(
    accountQuestions(
      a,
      advisor.provider?.structural_clues === true,
      advisor.provider?.closure_signals === true,
    ).find((q) => q.kind === "closure"),
  );
  const likelyClosed = status?.label === "closed" && status.confidence >= (advisor.provider?.minimum ?? 1);
  const closure =
    meta?.status === "closed" ||
    meta?.closed_label ||
    likelyClosed ||
    Boolean(meta?.closed_on) ||
    Boolean(meta?.ended_early && a.latest_balance === 0);
  const local = Object.hasOwn(w.input.mappings, a.name) ? w.input.mappings[a.name] : undefined;
  const target = (!w.stale && !w.checking ? a.target : local?.target ?? a.target) ?? "";
  const joinable = plan.accounts.filter((other) => other.name !== a.name && other.target === "new");
  const combined = target.startsWith("source:") ? target.slice("source:".length) : "";
  const planAccountMap = new Map(plan.accounts.map((item) => [item.name, item]));
  const planByKey = buildCanonicalAccountLookup(plan.accounts, w.input.mappings);
  const combinedRoot = combined ? resolveDestinationRoot(a.name, planAccountMap, w.input.mappings, planByKey) : "";
  const hasCurrentCombinedOption = Boolean(combined && joinable.some((other) => "source:" + other.name === target));
  const selected = w.options.accounts.find((item) => item.id === target);
  const effectiveVisibility: AccountVisibility | undefined = selected
    ? (a.target === selected.id ? a.visibility : selected.visibility)
    : undefined;

  const prior = w.options.accounts.find((item) => item.id === a.remembered_id);
  const linkFirst = prior && w.options.manual_ids.includes(prior.id) && selected && selected.id !== prior.id;
  const active = target && target !== "skip";
  const multiple = selected && plan.accounts.some((other) => other.name !== a.name && other.target === selected.id);
  const type = local?.account_type ?? a.account_type;
  const asset = local?.account_type ? local.asset_kind ?? null : a.asset_kind;
  const inverted = local?.invert_balances ?? a.invert_balances;
  const skipBalances = local?.skip_balances ?? a.skip_balances;
  const hasSignMetadata = meta?.has_positive_balance !== undefined || meta?.has_negative_balance !== undefined;
  const positiveDebt = ["credit", "loan", "mortgage"].includes(type) && !asset
    && ((a.latest_balance ?? 0) > 0 || meta?.has_positive_balance === true || !hasSignMetadata);
  const patch = (changes: Partial<AccountMapping>) => {
    onEditAccount(a.name, changes);
  };
  const candidates = a.candidates ?? [];
  const selectedHint = candidates.find((c) => c.id === target);
  const signals = selectedHint ? evidence(selectedHint) :
    a.remembered_id === target ? ["Previous choice"] : a.suggested_id === target
      ? [a.reason === "mask" ? "Matching last four" : "Matching history"] : !local && a.reason === "name" ? ["Same name"] : [];
  const conflict = selectedHint?.signals.includes("conflict");
  const suggested = !!target && !conflict && (target === a.remembered_id || target === a.suggested_id ||
    (!local && a.reason === "name") || !!combined && !!a.same_source_as);
  const badge = combined ? "Combined" : target === "skip" ? "Skipped" : !target ? "Choose a match" : target === "new"
    ? asset ? "New asset" : "New manual" : selected?.is_manual ? "Manual" : selected?.connection_id ? "Connected" : "Offline";
  const options = w.options.accounts.filter((acct) => acct.currency.toUpperCase() === "USD");
  const choices = candidates.flatMap((c) => {
    const acct = options.find((item) => item.id === c.id && !item.is_hidden && item.id !== target);
    return acct ? [{ acct, hints: evidence(c) }] : [];
  });
  return (
    <div className="migration-account" data-attention={!target || undefined}>
      <div className="migration-source">
        <span className="migration-tile"><Icon name={a.account_type === "credit" ? "credit-card" : "wallet"} size={20} /></span>
        <div>
          <strong>{a.name}{a.source_mask && !a.name.includes(a.source_mask) && " · ••" + a.source_mask}</strong>
          <p>{countLabel(a.transactions, "transaction")} · {countLabel(a.balances, "balance")}</p>
          <p>{a.from}{a.to !== a.from && " – " + a.to}</p>
          {meta && <p>{[meta.institution, meta.kind, meta.subtype, meta.status === "open" && "Marked open"].filter(Boolean).join(" · ")}</p>}
        </div>
        {a.latest_balance !== null && <div className="match-balance"><span>{inverted ? "Adjusted balance" : "Latest CSV balance"}</span><MoneyCell cents={a.latest_balance} /></div>}
      </div>
      <div className="migration-destination">
        <div className="match-choice" data-suggested={suggested} data-conflict={!!conflict}>
          <label>
            <span className="migration-between">{suggested ? "Suggested destination" : selected ? "Selected destination" : "Hearth Money destination"}
              <span className={"pill-badge " + (!target ? "tone-amber" : selected?.connection_id ? "tone-green" : "tone-neutral")}>{badge}</span>
            </span>
            <select className="select" aria-label={"Destination for " + a.name} value={target} onChange={(e) => patch({ target: e.target.value })}>
              {!target && <option value="" disabled>Choose an account</option>}
              {(["Connected", "Manual & offline", "Hidden"] as const).map((group, i) => {
                const accounts = options.filter((acct) => (acct.is_hidden ? 2 : acct.connection_id && !acct.is_manual ? 0 : 1) === i);
                return accounts.length > 0 && <optgroup label={group} key={group}>
                  {accounts.map((acct) => <option value={acct.id} key={acct.id}>{accountLabel(acct, acct.id === a.target ? a.visibility : undefined)}</option>)}
                </optgroup>;
              })}
              {a.reason !== "remembered" && (joinable.length > 0 || (combined && !hasCurrentCombinedOption)) && (
                <optgroup label="Combine with a new manual account">
                  {combined && !hasCurrentCombinedOption && (
                    <option value={target}>
                      {normalizeAccountKey(combinedRoot) !== normalizeAccountKey(combined)
                        ? `Same as ${combinedRoot} via ${combined}`
                        : `Same as ${combinedRoot}`}
                    </option>
                  )}
                  {joinable.map((other) => <option key={other.name} value={"source:" + other.name}>Same as {other.name}</option>)}
                </optgroup>
              )}
              {a.reason !== "remembered" && <option value="new">Create a manual account</option>}
              <option value="skip">Skip this account</option>
            </select>
          </label>
          {selected && <p className="match-small-detail">{accountLabel(selected, effectiveVisibility)}</p>}
          {selected && <p>{assetKindOf(selected) ? assetLabels[assetKindOf(selected)!] : accountTypes[selected.account_type]} · {effectiveVisibility === "private" ? "Only me" : "Household"}{selected.connection_id ? " · Bank sync continues" : ""}</p>}
          {signals.length > 0 && <div className="match-evidence">{signals.map((s) => <span key={s}>{s}</span>)}</div>}
          {!target && <p className="migration-warning">{local?.target.startsWith("source:") ? "The combined destination changed. Choose another account." :
            choices.length ? "Check the possible matches below, or choose a different destination." : "Choose a destination or skip this account."}</p>}
          {a.same_source_as && <p>Same Monarch account ID as <strong>{a.same_source_as}</strong>. Keep these histories together.</p>}
          {target === "skip" && <p>All transactions and balances from this account will be left out.</p>}
        </div>
        {choices.length > 0 && (
          <div className="match-alternatives">
            <span>{target && target !== "new" ? "Other possible matches" : "Possible matches"}</span>
            {choices.map(({ acct, hints }) => (
              <button type="button" key={acct.id} onClick={() => patch({ target: acct.id })}>
                <span><strong>{accountLabel(acct, acct.id === a.target ? a.visibility : undefined)}</strong><small>{hints.join(" · ")}</small></span>
                <span>Use <Icon name="chevron-right" size={13} /></span>
              </button>
            ))}
          </div>
        )}
        {active && meta?.status === "conflict" && <div className="migration-note warning">The account status or closing date conflicts with this history. Verify the date before recording a closing balance.</div>}
        {active && meta?.status !== "conflict" && closure && <div className="migration-note warning">
          <strong>{meta?.status === "closed" ? "Marked closed in the export" : "Possibly closed"}</strong>
          {meta?.closed_on && " · " + meta.closed_on}
          {likelyClosed && " · Decision API " + confidence(status!)}
          <p>{meta?.closed_label
            ? "The account name suggests closure. "
            : likelyClosed
              ? a.latest_balance === 0 && meta?.ended_early
                ? "The balance ended at zero at least 90 days before the rest of this export. "
                : "No recent transactions or balance updates appeared for an extended period before the end of this export. "
              : ""}
            {target === "new" ? a.balances && !skipBalances ? "Check the closing date below." : "This account will start at zero." : "Check that this is the right destination. Hearth won’t close an existing account."}</p>
        </div>}
        {target === "new" && (
          <>
            {autoFillBadge && (
              <div className="migration-note migration-between">
                <span className="migration-icon-line">
                  <Icon name="sparkles" size={14} /> {autoFillBadgeText(autoFillBadge)}
                  {[
                    autoFillBadge.typeLabel && "Type: " + autoFillBadge.typeLabel,
                    autoFillBadge.inverted && "Balance sign reversed",
                    autoFillBadge.closedOn && "Closed " + autoFillBadge.closedOn,
                  ].filter(Boolean).length > 0 && " · " + [
                    autoFillBadge.typeLabel && "Type: " + autoFillBadge.typeLabel,
                    autoFillBadge.inverted && "Balance sign reversed",
                    autoFillBadge.closedOn && "Closed " + autoFillBadge.closedOn,
                  ].filter(Boolean).join(" · ")}
                </span>
              </div>
            )}
            {hint && !(autoFillBadge?.typeLabel && autoFillBadge.typeLabel === typeLabel(hint.label)) && (
              <div className="migration-note migration-between">
                <span className="migration-icon-line"><Icon name="sparkles" size={14} /> Decision API suggests {typeLabel(hint.label)} · {confidence(hint)}</span>
                {hint.label !== (asset ?? type) && <button className="btn btn-sm" disabled={w.checking || w.stale} onClick={() => patch(typeChoice(hint.label))}>Use {typeLabel(hint.label)}</button>}
              </div>
            )}
            <div className="migration-field-pair">
              <label>Account type
                <select className="select" aria-label={"Type for " + a.name} value={asset ?? type} onChange={(e) => {
                  const val = e.target.value;
                  patch(typeChoice(val));
                }}>
                  {Object.entries(accountTypes).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                  {a.asset_kind !== undefined && <optgroup label="Assets">
                    {Object.entries(assetLabels).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                  </optgroup>}
                </select>
              </label>
              <label>Who can see it
                <select className="select" aria-label={"Sharing for " + a.name} value={local?.visibility ?? a.visibility}
                  onChange={(e) => patch({ visibility: e.target.value as AccountVisibility })}>
                  <option value="shared">Household</option><option value="private">Only me</option>
                </select>
              </label>
            </div>
            <p>{a.closed_on ? "Ends with a $0 balance." : a.balances && !skipBalances ? "Starts at the newest balance in the file." : "Starts at $0 until you add a balance."} {asset ? "Update its value in Accounts after import." : "Link a bank later for automatic updates."}</p>
            {a.balances > 0 && !skipBalances && (
              <details className="migration-cutoff" open={closure || !!local?.closed_on || undefined}>
                <summary>{a.closed_on ? "Closed on " + a.closed_on : "Was this account closed?"}</summary>
                <p>Set a closing date to record a $0 balance and stop carrying the last amount into net worth. Leave blank for an active account.</p>
                <div className="migration-inline">
                  <input type="date" aria-label={"Closing date for " + a.name} className="input" min={a.to}
                    max={new Date().toISOString().slice(0, 10)} value={local?.closed_on ?? ""}
                    onChange={(e) => patch({ closed_on: e.target.value || null })} />
                  {meta?.suggested_closed_on && meta.suggested_closed_on !== local?.closed_on && (
                    <button className="btn btn-sm" disabled={w.checking || w.stale} onClick={() => patch({ closed_on: meta.suggested_closed_on! })}>
                      Use {meta.suggested_closed_on}
                    </button>
                  )}
                  {local?.closed_on && <button className="migration-link" onClick={() => patch({ closed_on: null })}>Clear</button>}
                </div>
              </details>
            )}
          </>
        )}
        {combined && <p>One manual account named {combinedRoot} will hold both histories. Matching payments and balances are checked together.</p>}
        {selected && !w.checking && (
          <div className="match-impact">
            <span>{[a.transactions && (a.new_rows + " new · " + a.matched_rows + " matched"), a.balances && countLabel(a.balance_new, "new balance")].filter(Boolean).join(" · ")}</span>
            {a.bank_from && <span>Bank history from {a.bank_from}</span>}
            {a.current_after !== null && <span>{selected.connection_id ? "Bank balance kept" : "Balance after import"} <MoneyCell cents={a.current_after} /></span>}
          </div>
        )}
        {selected?.is_manual && !a.asset_kind && !w.options.manual_ids.includes(selected.id) && !linkFirst && (
          <p>{["Imported", "Monarch Import"].includes(selected.institution_name) && a.matched_rows > 0
            ? "Save the matching history here first. The account owner can then compare this older import with a bank."
            : "This manual account has no bank feed. Select a connected account if you want its bank to provide future updates."}</p>
        )}
        {linkFirst && (
          <div className="migration-note warning">
            <p>{prior.name} already holds this history.</p>
            {!w.previewOnly && !w.example && selected.connection_id && prior.owner_user_id === selected.owner_user_id && prior.visibility === selected.visibility && !selected.is_hidden &&
              <button type="button" className="btn btn-sm" disabled={w.checking} onClick={() => w.attach(prior.id, selected.id)}>Compare before linking</button>}
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => patch({ target: prior.id })}>Keep previous account</button>
          </div>
        )}
        {multiple && <p className="migration-warning">Also selected for {plan.accounts.filter((row) => row.name !== a.name && row.target === target).map((row) => row.name).join(", ")}. Hearth checks the combined history for duplicates.</p>}
        {active && a.balances > 0 && a.transactions > 0 && (
          <label className="migration-check"><input type="checkbox" checked={!skipBalances}
            onChange={(e) => patch({ skip_balances: !e.target.checked, replace_imported_balances: false })} />
            Include balance history for {a.name}
          </label>
        )}
        {active && !skipBalances && a.balances > 0 && (positiveDebt || inverted || asset && ((a.latest_balance ?? 0) < 0 || meta?.has_negative_balance === true || !hasSignMetadata || !!a.issues?.length)) && (
          <label className="migration-check"><input type="checkbox" aria-label={"Reverse balances for " + a.name} checked={inverted} onChange={(e) => patch({ invert_balances: e.target.checked })} />
            Reverse balance signs for {a.name}. {asset ? "Assets use positive values." : "Debts usually appear as negative amounts."}
          </label>
        )}
        {selected && a.transactions > 0 && (
          <details className="migration-cutoff">
            <summary>{a.before ? "Only transactions before " + a.before : "Check all dates for duplicates"}</summary>
            <p>Leave blank to fill gaps anywhere. Set a date to keep only older transactions. Balances still fill missing dates.</p>
            <div className="migration-inline">
              <input type="date" aria-label={"Only before for " + a.name} className="input"
                value={(local?.before !== undefined ? local.before : a.before) ?? ""}
                onChange={(e) => patch({ before: e.target.value || null })} />
              {a.bank_from && <button className="migration-link" onClick={() => patch({ before: a.bank_from })}>Use bank start date</button>}
              {a.before && <button className="migration-link" onClick={() => patch({ before: null })}>Clear</button>}
            </div>
          </details>
        )}
      </div>
    </div>
  );
}
