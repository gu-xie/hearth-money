import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { MonarchPreview, MonarchRow, ReviewQueue, RowFilter } from "../../contracts/monarch";
import { Icon } from "../shared/Icon";
import { MoneyCell } from "../shared/MoneyCell";
import { BulkDecisions } from "./BulkDecisions";
import { confidence, DecisionAssist, pairQuestion, useDecisionAssist, type Advisor } from "./DecisionAssist";
import { countLabel } from "./shared";
import { bulkPairs, categoryReasons, changeRows, daysApart, hasDecision, isAutoMatchOneDay, matchesFilter, mergeActions, reasons, rowLabel } from "./transactionReview";
import type { RowChange, RowChoices } from "./transactionReview";
import type { Wizard } from "./useMonarch";
import "./transactionReview.css";

const pageSize = 30;
const startQueue = (filter: RowFilter): ReviewQueue => ({ filter, account: "", search: "", row: null });

export function TransactionStep({ w, plan }: { w: Wizard; plan: MonarchPreview }) {
  const linking = !!w.input.attach;
  const busy = w.stale || w.checking || w.saving;
  const remaining = plan.summary.needs_review;
  const queue = w.queue ?? startQueue(remaining ? "review" : "all");
  const [bulk, setBulk] = useState(false);
  const [undo, setUndo] = useState<Array<{ before: RowChoices; queue: ReviewQueue; count: number; rowIndices: number[]; auto?: boolean }>>([]);
  const [autoDecidedBanner, setAutoDecidedBanner] = useState<{
    source: "one_day" | "decision_api";
    total: number;
    matched: number;
    separated: number;
  } | null>(null);
  const advisor = useDecisionAssist(!linking && !w.example && w.isWritable ? w.options.decision_review : undefined);
  const clearedAutoSet = useMemo(() => new Set(w.clearedAutoTxRows ?? []), [w.clearedAutoTxRows]);
  const heading = useRef<HTMLHeadingElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const focusAfterChange = useRef(false);
  const decisions = useMemo(() => plan.rows.filter(hasDecision).length, [plan.rows]);
  const total = decisions + remaining;
  const rows = useMemo(() => plan.rows.filter((row) => matchesFilter(row, queue)),
    [plan.rows, queue.filter, queue.account, queue.search]);
  const index = Math.max(0, rows.findIndex((row) => row.row_index === queue.row));
  const active = rows[index];
  const start = Math.floor(index / pageSize) * pageSize;
  const page = rows.slice(start, start + pageSize);
  const selected = queue.filter === "review";
  const pairs = linking ? [] : bulkPairs(rows, advisor);
  const suggested = pairs.filter((p) => p.suggested).length;
  // Unambiguous 1-to-1 same-account, exact-same-amount pairs within ±1 day are
  // auto-matched immediately without spending Decision API calls; only 2-3 day
  // pairs that truly require a decision are sent to the Decision API.
  const questions = pairs.flatMap(({ row }) => (isAutoMatchOneDay(row) ? [] : (pairQuestion(row) ?? [])));
  const skippedStatementCount = linking || !selected ? 0 : pairs.filter(({ row }) =>
    (row.merchant_from_statement === true || row.matched?.merchant_from_statement === true) &&
    row.reason === "possible" &&
    row.matched &&
    daysApart(row.posted_date, row.matched.date) <= 3,
  ).length;
  const hasPossibleReviewRows = rows.some((r) => r.status === "review" && r.reason === "possible");
  const vaultSupportsDecisionPairs = Boolean(
    w.options.decision_pairs || (w.options.decision_review?.max_batch_size ?? 0) >= 24,
  );
  const bulkUnavailableMessage = selected && !linking && remaining > 1 && pairs.length === 0 && hasPossibleReviewRows
    ? !w.options.saved_imports || !vaultSupportsDecisionPairs
      ? "Individual review is required for this vault. Update Hearth Vault to enable automatic 1-day matching and bulk review."
      : "These matches require individual review."
    : "";
  const complete = selected && !remaining;
  const filtered = !!queue.account || !!queue.search;
  const previous = undo.at(-1);
  const setFilter = (patch: Partial<ReviewQueue>) => w.setQueue({ ...queue, row: null, ...patch });
  const visit = (at: number) => {
    if (rows[at]) w.setQueue({ ...queue, row: rows[at].row_index });
  };
  const review = () => w.setQueue(startQueue("review"));

  useLayoutEffect(() => {
    if (busy) return;
    const item = list.current?.querySelector<HTMLElement>('[aria-current="true"]');
    if (list.current && item) {
      const box = list.current.getBoundingClientRect();
      const rect = item.getBoundingClientRect();
      if (rect.top < box.top || rect.bottom > box.bottom) list.current.scrollTop += rect.top - box.top;
    }
    if (focusAfterChange.current) {
      focusAfterChange.current = false;
      heading.current?.focus({ preventScroll: true });
      const rect = heading.current?.getBoundingClientRect();
      if (rect && (rect.top < 0 || rect.bottom > window.innerHeight)) heading.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [active?.row_index, busy]);

  const apply = useCallback((changes: RowChange[], opts?: { auto?: boolean }) => {
    if (busy || !changes.length) return;
    const liveInput = w.getLatestState?.().input ?? w.input;
    const before = { resolutions: liveInput.resolutions, omitted_rows: liveInput.omitted_rows };
    const rowIndices = changes.map((c) => c.row.row_index);
    const resetIndices = changes.filter((c) => c.action === "reset").map((c) => c.row.row_index);
    if (resetIndices.length > 0) {
      w.setClearedAutoTxRows?.((prev) => Array.from(new Set([...prev, ...resetIndices])));
    }
    setUndo((stack) => [
      ...stack.slice(-19),
      { before, queue: { ...queue, row: active?.row_index ?? null }, count: changes.length, rowIndices, auto: opts?.auto },
    ]);
    if (!opts?.auto) {
      setAutoDecidedBanner(null);
    }
    setBulk(false);
    if (selected) {
      const affected = new Set(rowIndices);
      const next = rows.slice(index).concat(rows.slice(0, index)).find((r) => !affected.has(r.row_index));
      w.setQueue({ ...queue, row: next?.row_index ?? null });
    } else w.setQueue({ ...queue, row: active?.row_index ?? null });
    focusAfterChange.current = true;
    w.editRows(changeRows(before, changes));
  }, [active?.row_index, busy, index, queue, rows, selected, w]);

  // Reactively apply cached high-confidence Decision API answers whenever the review view
  // is active and idle. Avoids stale unmounted-callback races on filter switches, recovers
  // seamlessly after concurrent manual decisions finish checking, and picks up cached answers
  // revealed when filters are cleared.
  const applyRef = useRef(apply);
  applyRef.current = apply;
  const advisorRef = useRef(advisor);
  advisorRef.current = advisor;
  const pairsRef = useRef(pairs);
  pairsRef.current = pairs;
  const appliedOneDaySigRef = useRef("");
  const appliedAutoSigRef = useRef("");

  // Pass 1: Instantly auto-match unambiguous 1-to-1 same-account, exact-amount pairs
  // within ±1 day (zero LLM calls, works even with Decision API off, 1-click Undo).
  useEffect(() => {
    if (busy || !selected || linking || w.example || !w.isWritable) return;
    const liveInput = w.getLatestState?.().input ?? w.input;
    const oneDayChanges: RowChange[] = [];
    for (const { row } of pairsRef.current) {
      if (
        !isAutoMatchOneDay(row) ||
        clearedAutoSet.has(row.row_index) ||
        Object.hasOwn(liveInput.resolutions, row.row_index) ||
        liveInput.omitted_rows.includes(row.row_index)
      ) {
        continue;
      }
      oneDayChanges.push({ row, action: "match" });
    }
    if (!oneDayChanges.length) return;
    const sig =
      (plan.revision ?? "") +
      "|1d:" +
      oneDayChanges.map((c) => c.row.row_index).join(",");
    if (appliedOneDaySigRef.current === sig) return;
    appliedOneDaySigRef.current = sig;
    setAutoDecidedBanner({
      source: "one_day",
      total: oneDayChanges.length,
      matched: oneDayChanges.length,
      separated: 0,
    });
    applyRef.current(oneDayChanges, { auto: true });
  }, [
    busy,
    clearedAutoSet,
    linking,
    pairs.length,
    plan.revision,
    queue.account,
    queue.search,
    selected,
    w,
  ]);

  // Pass 2: Reactively apply cached high-confidence Decision API answers for remaining
  // 2-3 day pairs that truly require a decision.
  useEffect(() => {
    if (busy || advisor.running || !selected || linking || w.example || !w.isWritable) return;
    const currentAdvisor = advisorRef.current;
    const min = currentAdvisor.provider?.minimum ?? 0.9;
    if (!currentAdvisor.provider || currentAdvisor.answerCount === 0) return;
    const liveInput = w.getLatestState?.().input ?? w.input;
    const autoChanges: RowChange[] = [];
    let matched = 0;
    let separated = 0;
    for (const { row } of pairsRef.current) {
      if (
        isAutoMatchOneDay(row) ||
        clearedAutoSet.has(row.row_index) ||
        Object.hasOwn(liveInput.resolutions, row.row_index) ||
        liveInput.omitted_rows.includes(row.row_index)
      ) {
        continue;
      }
      const q = pairQuestion(row);
      if (!q) continue;
      const ans = currentAdvisor.answer(q);
      if (!ans || ans.confidence < min) continue;
      if (ans.label === "same") {
        autoChanges.push({ row, action: "match" });
        matched += 1;
      } else if (ans.label === "separate") {
        autoChanges.push({ row, action: "separate" });
        separated += 1;
      }
    }
    if (!autoChanges.length) return;
    const sig =
      (plan.revision ?? "") +
      "|" +
      (currentAdvisor.provider.revision ?? "") +
      ":" +
      autoChanges.map((c) => `${c.row.row_index}=${c.action}`).join(",");
    if (appliedAutoSigRef.current === sig) return;
    appliedAutoSigRef.current = sig;
    setAutoDecidedBanner({ source: "decision_api", total: autoChanges.length, matched, separated });
    applyRef.current(autoChanges, { auto: true });
  }, [
    advisor.answerCount,
    advisor.running,
    busy,
    clearedAutoSet,
    linking,
    pairs.length,
    plan.revision,
    queue.account,
    queue.search,
    selected,
    w,
  ]);

  const revert = () => {
    if (busy || !previous) return;
    if (previous.rowIndices.length > 0) {
      w.setClearedAutoTxRows?.((prev) => Array.from(new Set([...prev, ...previous.rowIndices])));
    }
    setUndo(undo.slice(0, -1));
    setAutoDecidedBanner(null);
    w.setQueue(previous.queue);
    focusAfterChange.current = true;
    w.editRows(previous.before);
  };
  const goToReview = () => {
    if (remaining || busy) return;
    w.setQueue({ ...queue, row: active?.row_index ?? null });
    w.setStep("review");
  };

  // Keyboard shortcuts for fast Monarch transaction comparison:
  // J/K or ↑/↓ navigate rows, M/Enter confirms same transaction, B keeps both, S skips, Z undoes.
  const txKeyRef = useRef({
    bulk,
    busy,
    linking,
    rows,
    index,
    active,
    previous,
    visit,
    apply,
    revert,
  });
  txKeyRef.current = {
    bulk,
    busy,
    linking,
    rows,
    index,
    active,
    previous,
    visit,
    apply,
    revert,
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const st = txKeyRef.current;
      if (st.bulk || st.busy || st.rows.length === 0) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"], dialog[open]')) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName ?? "";
      const inInput =
        Boolean(target) &&
        (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target!.isContentEditable);
      if (inInput || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;

      const onInteractive =
        target instanceof Element && Boolean(target.closest("button, a, [role='button'], summary"));
      const lower = e.key.toLowerCase();
      if (lower === "j" || e.key === "ArrowDown") {
        if (st.index < st.rows.length - 1) {
          e.preventDefault();
          st.visit(st.index + 1);
        }
      } else if (lower === "k" || e.key === "ArrowUp") {
        if (st.index > 0) {
          e.preventDefault();
          st.visit(st.index - 1);
        }
      } else if (lower === "z" && st.previous && !onInteractive) {
        e.preventDefault();
        st.revert();
      } else if (st.active && !onInteractive) {
        const why = st.active.reason;
        const compare = Boolean(
          st.active.matched && !["saved", "saved_changed", "picked", "unavailable"].includes(why),
        );
        const canSkip = !st.linking && !["repeated", "excluded"].includes(st.active.status);
        if ((lower === "m" || e.key === "Enter") && compare && why !== "protected_source") {
          e.preventDefault();
          st.apply([{ row: st.active, action: "match" }]);
        } else if (lower === "b" && compare) {
          e.preventDefault();
          st.apply([{ row: st.active, action: "separate" }]);
        } else if (lower === "s" && canSkip) {
          e.preventDefault();
          st.apply([{ row: st.active, action: "omit" }]);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return <section className="migration-panel transaction-step">
    <header className="migration-between">
      <div>
        <h2 tabIndex={-1}>Review transactions</h2>
        <p>{remaining ? countLabel(remaining, "possible match", "possible matches") + " left to check. Compare the entries, then decide if they’re the same payment."
          : "No outstanding matches. You can still change a decision before the final review."}</p>
      </div>
      {total > 0 && <div className="match-progress">
        <span aria-live="polite">{decisions} of {total} decided</span>
        <progress aria-label="Transaction decisions" value={decisions} max={total} />
      </div>}
    </header>
    <div className="migration-filters">
      <select className="select" value={queue.filter} aria-label="Filter preview rows" onChange={(e) => setFilter({ filter: e.target.value as RowFilter })}>
        <option value="review">Needs a decision ({remaining.toLocaleString()})</option>
        <option value="decided">Your decisions ({decisions.toLocaleString()})</option>
        <option value="all">All transactions ({plan.rows.length.toLocaleString()})</option>
        <option value="new">New ({plan.summary.new_rows.toLocaleString()})</option>
        <option value="matched">Duplicates ({(plan.summary.matched_rows + plan.summary.repeated_rows).toLocaleString()})</option>
        <option value="changed">Different values</option>
        <option value="nearby">Similar amounts</option>
        <option value="excluded">Excluded ({plan.summary.excluded_rows.toLocaleString()})</option>
        <option value="uncategorized">Uncategorized ({plan.summary.uncategorized.toLocaleString()})</option>
      </select>
      <select className="select" value={queue.account} aria-label="Filter preview accounts" onChange={(e) => setFilter({ account: e.target.value })}>
        <option value="">All accounts</option>
        {plan.accounts.map((a) => <option key={a.name} value={a.name}>{a.name}</option>)}
      </select>
      <input className="input" type="search" aria-label="Search preview" placeholder="Find a merchant, date or category"
        value={queue.search} onChange={(e) => setFilter({ search: e.target.value })} />
    </div>
    <div className="migration-between queue-tools">
      <div className="migration-inline">
        {remaining > 0 && (!selected || filtered) && <button className="migration-link" onClick={review}>Show all {remaining} remaining</button>}
        {decisions > 0 && queue.filter !== "decided" && <button className="migration-link" onClick={() => w.setQueue(startQueue("decided"))}>Your decisions ({decisions})</button>}
        {filtered && <button className="migration-link" onClick={() => w.setQueue(startQueue(queue.filter))}>Clear filters</button>}
        {previous && <button className="migration-link" disabled={busy} onClick={revert}><Icon name="undo" size={13} /> Undo {previous.count > 1 ? countLabel(previous.count, "decision") : "last decision"}</button>}
      </div>
      {selected && <div className="migration-inline">
        <DecisionAssist advisor={advisor} questions={questions} disabled={busy}
          skippedStatementCount={skippedStatementCount} onRefresh={() => void w.refreshOptions()} />
        {pairs.length > 1 && <button className="btn btn-sm" disabled={busy || !!advisor.running} onClick={() => setBulk(true)}>
          <Icon name="list" size={14} /> Review in bulk ({pairs.length}){suggested ? " · " + suggested + " suggested" : ""}
        </button>}
        {bulkUnavailableMessage && <span className="migration-muted" role="status">{bulkUnavailableMessage}</span>}
      </div>}
    </div>
    {autoDecidedBanner && (
      <div className="migration-note migration-between" data-testid="tx-autofill-banner">
        <span>
          <Icon name="sparkles" size={13} />{" "}
          {autoDecidedBanner.source === "one_day" ? (
            <>
              <strong>
                Auto-matched {countLabel(autoDecidedBanner.total, "match", "matches")}
              </strong>{" "}
              (same account &amp; exact amount within 1 day)
            </>
          ) : (
            <>
              <strong>
                Decision API auto-decided {countLabel(autoDecidedBanner.total, "match", "matches")}
              </strong>{" "}
              ({autoDecidedBanner.matched} same transaction, {autoDecidedBanner.separated} kept separate)
            </>
          )}
        </span>
        {previous?.auto && (
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            disabled={busy}
            onClick={revert}
          >
            Undo auto-decisions
          </button>
        )}
      </div>
    )}
    {bulk && <BulkDecisions pairs={pairs} remaining={remaining} apply={apply} close={() => setBulk(false)} />}
    {active ? <div className="match-workspace queue-grid">
      <aside className="match-sidebar" aria-label="Transaction queue">
        <div className="migration-between queue-pager">
          <span>{index + 1} of {rows.length.toLocaleString()}{filtered ? " filtered" : ""}</span>
          <div className="migration-inline">
            <button className="btn btn-sm" disabled={!index} aria-label="Previous transaction" onClick={() => visit(index - 1)}>‹</button>
            <button className="btn btn-sm" aria-label="Next transaction" disabled={index === rows.length - 1} onClick={() => visit(index + 1)}>›</button>
          </div>
        </div>
        <select className="select match-jump" aria-label="Jump to transaction" value={index} onChange={(e) => visit(Number(e.target.value))}>
          {page.map((row, i) => <option key={row.row_index} value={i + start}>{i + start + 1}. {row.merchant_name} · {row.posted_date}</option>)}
        </select>
        <div className="match-list" ref={list}>
          {page.map((row, i) => <button key={row.row_index} aria-current={row === active}
            aria-label={"Review " + row.merchant_name + " on " + row.posted_date + ", row " + (row.row_index + 1)}
            onClick={() => visit(start + i)}>
            <span><strong>{row.merchant_name}</strong><small>{row.posted_date} · {row.account_name}</small></span>
            <span><MoneyCell cents={row.amount_cents} /><small>{row.status === "review" ? "" : rowLabel(row)}</small></span>
          </button>)}
        </div>
        {rows.length > pageSize && <div className="migration-between queue-pages">
          <button className="migration-link" disabled={!start} onClick={() => visit(start - pageSize)}>Previous page</button>
          <button className="migration-link" disabled={start + pageSize >= rows.length} onClick={() => visit(start + pageSize)}>Next page</button>
        </div>}
      </aside>
      <div className="match-main">
        <h3 tabIndex={-1} ref={heading} className="match-heading">
          <span>{active.status === "review" ? "Compare entries" : rowLabel(active)} · {active.account_name}</span>
        </h3>
        <Comparison key={active.row_index} row={active} advisor={advisor} linking={linking} busy={busy} apply={(c) => apply([c])} />
      </div>
    </div> : <div className="queue-empty">
      <Icon name={complete ? "check" : "filter"} size={24} />
      <h3 ref={heading} tabIndex={-1}>{complete ? "All matches reviewed" : "No transactions in this view"}</h3>
      <p>{complete ? "Your choices are ready for the final review. Nothing has been imported." :
        remaining ? "There are still " + countLabel(remaining, "match", "matches") + " to review." : "Try another filter to see more entries."}</p>
      <button className="migration-link" onClick={remaining ? review : () => w.setQueue(startQueue("all"))}>{remaining ? "Return to remaining matches" : "View all transactions"}</button>
    </div>}
    <footer className="migration-actions">
      <button className="btn btn-ghost" disabled={w.saving} onClick={linking ? w.resumeFiles : () => w.setStep(plan.rows.some((row) => row.status !== "excluded") ? "categories" : "accounts")}>
        {linking ? "Cancel merge" : "Back"}
      </button>
      <span role="status">{w.checking ? "Checking choices…" : w.stale ? "Refresh the preview first" : remaining ? countLabel(remaining, "decision") + " left" :
        plan.summary.new_rows.toLocaleString() + " new · " + plan.summary.matched_rows.toLocaleString() + " matched · " + plan.summary.excluded_rows.toLocaleString() + " excluded"}</span>
      <button className="btn btn-primary" disabled={busy || !!remaining || !!plan.blockers.length} onClick={goToReview}>
        {linking ? "Review account merge" : "Review import"} <Icon name="chevron-right" />
      </button>
    </footer>
  </section>;
}

function Comparison({ row, advisor, linking, busy, apply }: {
  row: MonarchRow; advisor: Advisor; linking: boolean; busy: boolean; apply: (change: RowChange) => void;
}) {
  const bank = row.matched;
  const why = row.reason;
  const answer = advisor.answer(pairQuestion(row));
  const suggested = answer && answer.confidence >= (advisor.provider?.minimum ?? 1) && (answer.label === "same" || answer.label === "separate");
  const compare = bank && !["saved", "saved_changed", "picked", "unavailable"].includes(why);
  const days = bank ? Math.abs(Date.parse(bank.date) - Date.parse(row.posted_date)) / 86400000 : 0;
  const question = row.status === "review";
  const category = row.category_name || (question && row.source_category) || "Uncategorized";
  const canSkip = !linking && !["repeated", "excluded"].includes(row.status);
  return <div className="comparison">
    <div className="entry-pair" data-single={!bank}>
      <article>
        <span>{linking ? "Manual history" : "Monarch"}</span>
        <strong>{row.merchant_name}</strong>
        <MoneyCell cents={row.amount_cents} colorize />
        <p>{row.posted_date}</p>
        <div>{row.source_category && row.source_category !== category && <span>{row.source_category} → </span>}{category}</div>
        {row.category_reason && <p>{categoryReasons[row.category_reason]}</p>}
      </article>
      {bank && <article>
        <span>{why === "identical" ? "Earlier CSV row" : "In Hearth"}</span>
        <strong>{bank.merchant}</strong>
        <MoneyCell cents={bank.amount_cents} colorize />
        <p>{bank.date}</p>
        <div>{bank.category || "Uncategorized"}</div>
      </article>}
    </div>
    <div className="comparison-reason">
      {bank && <strong>{bank.amount_cents === row.amount_cents ? "Same amount" : "Different amounts"} · {days ? countLabel(days, "day") + " apart" : "Same date"}</strong>}
      <p>{question && why === "saved_changed"
        ? "This transaction was already linked in another import. Your earlier choice was superseded."
        : row.resolution === "separate" ? "You chose to keep both." : row.resolution === "match" ? "You confirmed this match." : reasons[why]}</p>
      {answer && <p className="advisor-result"><Icon name="sparkles" size={14} /> {suggested
        ? "Decision API suggests “" + (answer.label === "same" ? "Same transaction" : "Keep both") + "” · " + confidence(answer)
        : "Decision API is unsure. Check this pair yourself."}</p>}
    </div>
    {question && why === "saved_changed" && <div className="comparison-choices" role="group" aria-label={"Resolve linked entry for " + row.merchant_name}>
      <button className="btn" disabled={busy} onClick={() => apply({ row, action: "reset" })}>
        <strong>Use saved link</strong><small>Keep the existing linked transaction</small>
      </button>
    </div>}
    {question && why === "ambiguous" && <div className="comparison-choices" role="group" aria-label={"Resolve ambiguous entry for " + row.merchant_name}>
      <button className="btn" disabled={busy} onClick={() => apply({ row, action: "separate" })}>
        <strong>Keep as new transaction</strong><small>Add this entry separately</small>
      </button>
    </div>}
    {compare && <div className="comparison-choices" role="group" aria-label={"Decide match for " + row.merchant_name}>
      {why !== "protected_source" && <button className="btn" disabled={busy} aria-label={mergeActions[why] ?? "Same transaction"} aria-pressed={row.resolution === "match"}
        onClick={() => apply({ row, action: "match" })}>
        <strong>{mergeActions[why] ?? "Same transaction"}</strong>
        <small>{why === "identical" ? "Count the earlier row once" : "Keep one entry in Hearth"}</small>
      </button>}
      <button className="btn" disabled={busy} aria-label="Keep both" aria-pressed={row.resolution === "separate"} onClick={() => apply({ row, action: "separate" })}>
        <strong>Keep both</strong><small>Count two separate entries</small>
      </button>
    </div>}
    {(why === "new" || why === "ambiguous") && !!row.nearby?.length && <>
      <p>{row.nearby.some((option) => option.amount_cents !== row.amount_cents)
        ? "Compare these nearby entries, including pending authorizations with tipped amounts. Link only an entry you recognize."
        : "These have the same amount and different names. Link only an entry you recognize."}</p>
      {row.nearby.map((option) => <div className="migration-decision" key={option.id}>
        <div><strong>In Hearth · {option.merchant}</strong><p>{option.date} · <MoneyCell cents={option.amount_cents} /> · {option.category || "Uncategorized"}</p></div>
        <button className="btn btn-sm" disabled={busy} onClick={() => apply({ row, action: "pick", id: option.id })}>Link this entry</button>
      </div>)}
    </>}
    <div className="migration-inline comparison-extras">
      {(hasDecision(row) || why === "unavailable") && <button className="migration-link" disabled={busy}
        aria-label={why === "omitted" ? "Include " + row.merchant_name + " on " + row.posted_date : undefined}
        onClick={() => apply({ row, action: "reset" })}>
        <Icon name="undo" size={13} />{why === "omitted" ? "Include row" : why === "picked" ? "Undo match" : why === "unavailable" ? "Recheck row" : "Reset decision"}
      </button>}
      {canSkip && <button className="migration-link" disabled={busy} aria-label={"Skip " + row.merchant_name + " on " + row.posted_date} onClick={() => apply({ row, action: "omit" })}>Skip row</button>}
    </div>
  </div>;
}
