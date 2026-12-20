import { useEffect, useId, useRef, useState } from "react";
import { api, ApiError, getDecisionFailures } from "../../contracts/api";
import type { DecisionReview, MonarchAccount, MonarchRow, ReviewAnswer, ReviewQuestion } from "../../contracts/monarch";
import { Icon } from "../shared/Icon";
import { countLabel } from "./shared";

export interface DecisionRunResult {
  status: "completed" | "aborted" | "error" | "conflict";
  revision: string;
  answers: Map<string, ReviewAnswer>;
}

export function accountQuestions(a: MonarchAccount, structuralClues = false): ReviewQuestion[] {
  if (!a.metadata || a.target === "skip" || a.target?.startsWith("source:")) return [];
  const m = a.metadata;
  const questions: ReviewQuestion[] = [];
  if (a.target === "new" || !a.target) {
    const base: ReviewQuestion = {
      kind: "account",
      name: a.name,
      institution: m.institution ?? "",
      declared_type: m.kind ?? "",
      subtype: m.subtype ?? "",
      balance: a.latest_balance === null ? "unknown" : a.latest_balance === 0 ? "zero" : a.latest_balance < 0 ? "negative" : "positive",
    };
    if (structuralClues) {
      const trimmed = a.name.trim();
      const starts_with_year = /^(19[89]\d|20[0-3]\d)\b/.test(trimmed);
      const starts_with_number = /^\d{1,6}\s+[A-Za-z]/.test(trimmed) && !starts_with_year;
      base.has_transactions = a.transactions > 0;
      base.has_balances = a.balances > 0;
      base.starts_with_year = starts_with_year;
      base.starts_with_number = starts_with_number;
    }
    questions.push(base);
  }
  if (m.status === "unknown" && (m.closed_label || (m.ended_early && a.latest_balance === 0))) {
    questions.push({
      kind: "closure", name: a.name, closed_label: m.closed_label, ended_early: m.ended_early, zero: a.latest_balance === 0,
    });
  }
  return questions;
}

export function pairQuestion(row: MonarchRow): ReviewQuestion | undefined {
  if (
    row.bulk_eligible !== true ||
    row.merchant_from_statement === true ||
    row.matched?.merchant_from_statement === true ||
    row.reason !== "possible" ||
    !row.matched ||
    row.matched.amount_cents !== row.amount_cents
  ) return;
  const days_apart = Math.abs(Date.parse(row.posted_date) - Date.parse(row.matched.date)) / 86400000;
  if (days_apart <= 3) return { kind: "pair", monarch: row.merchant_name, hearth: row.matched.merchant, days_apart };
}

export const confidence = (answer: ReviewAnswer) => Math.round(answer.confidence * 100) + "%";
export const questionKey = (q: ReviewQuestion) => JSON.stringify(q);
const key = questionKey;

function redactText(value: string): string {
  return value.replace(/\d{2,}/g, "••").trim();
}

function sampleQuestionPreview(q: ReviewQuestion): string {
  if (q.kind === "pair") return redactText(q.monarch) + " ↔ " + redactText(q.hearth);
  if (q.kind === "closure") return redactText(q.name) + " (closure check)";
  return [redactText(q.name), redactText(q.institution), q.declared_type].filter(Boolean).join(" · ");
}

function providerTitle(provider: DecisionReview): string {
  if (provider.demo || provider.mode === "demo") return "Local demo suggestions";
  const list = provider.providers;
  if (provider.mode === "fallback" && list.length > 1) {
    return list[0] + ", with fallback to " + list.slice(1).join(", ") + " if unavailable";
  }
  if (provider.mode === "compare" && list.length > 1) {
    return "Compares " + list.join(" and ");
  }
  if (provider.mode === "single" && list.length > 0) {
    return "Review with " + list[0];
  }
  return "Review with " + list.join(" and ");
}

// Cache by the actual question, never by list position. Repeated descriptions
// and date offsets share a call, but still require independent valid matches.
export function useDecisionAssist(provider: DecisionReview | undefined) {
  const [answers, setAnswers] = useState(new Map<string, ReviewAnswer>());
  const [running, setRunning] = useState<{ total: number; completed: number }>();
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const active = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const revisionRef = useRef(provider?.revision ?? "");
  revisionRef.current = provider?.revision ?? "";
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      active.current?.abort();
      active.current = null;
    };
  }, []);
  useEffect(() => {
    active.current?.abort();
    active.current = null;
    setAnswers(new Map());
    setRunning(undefined);
    setError("");
    setConflict(false);
    return () => { active.current?.abort(); active.current = null; };
  }, [provider?.revision]);
  const isCurrent = (revision: string) => mountedRef.current && revisionRef.current === revision;
  const answer = (question?: ReviewQuestion) => question ? answers.get(key(question)) : undefined;
  const run = async (questions: ReviewQuestion[]): Promise<DecisionRunResult> => {
    const startRevision = provider?.revision ?? "";
    const staged = new Map<string, ReviewAnswer>();
    if (!provider || active.current || !questions.length) {
      return { status: "aborted", revision: startRevision, answers: staged };
    }
    const request = new AbortController();
    active.current = request;
    setError("");
    setConflict(false);
    let failures = 0;
    let successes = 0;
    let consecutiveFailureBatches = 0;
    let status: DecisionRunResult["status"] = "completed";
    setRunning({ total: questions.length, completed: 0 });
    try {
      for (let at = 0; at < questions.length; at += 8) {
        if (request.signal.aborted || !isCurrent(startRevision)) {
          status = "aborted";
          break;
        }
        const batch = questions.slice(at, at + 8);
        const results = await api.reviewMonarch(startRevision, batch, request.signal);
        if (request.signal.aborted || !isCurrent(startRevision)) {
          status = "aborted";
          break;
        }
        let batchSuccesses = 0;
        batch.forEach((q, i) => {
          const result = results[i];
          if (result) {
            staged.set(key(q), result);
            successes++;
            batchSuccesses++;
          } else failures++;
        });
        setRunning({ total: questions.length, completed: at + batch.length });
        const batchProviderFailures = getDecisionFailures(results) ?? 0;
        if (batchProviderFailures > 0 && batchSuccesses === 0) {
          consecutiveFailureBatches += 1;
        } else {
          consecutiveFailureBatches = 0;
        }
        if (consecutiveFailureBatches >= 2) {
          status = "error";
          setError("The Decision provider isn't responding. Retry remaining questions or continue manually.");
          break;
        }
      }
      if (status === "completed" && !request.signal.aborted && isCurrent(startRevision)) {
        if (staged.size) {
          setAnswers((prior) => new Map([...prior, ...staged]));
        }
        if (failures) {
          setError(successes === 0
            ? "Suggestions were unavailable. You can retry or continue manually."
            : "Some suggestions were unavailable. You can retry the remaining questions or continue manually.");
        }
      }
    } catch (err) {
      if (request.signal.aborted || !isCurrent(startRevision)) {
        status = "aborted";
      } else if (err instanceof ApiError && err.status === 409) {
        status = "conflict";
        setAnswers(new Map());
        setConflict(true);
        setError(err.message);
      } else {
        status = "error";
        setError(err instanceof Error ? err.message : "Couldn’t get suggestions. Continue manually or retry.");
      }
    } finally {
      if (active.current === request) {
        active.current = null;
        if (isCurrent(startRevision)) setRunning(undefined);
      }
    }
    const completed = status === "completed" && !request.signal.aborted && isCurrent(startRevision);
    return {
      status: request.signal.aborted && status === "completed" ? "aborted" : status,
      revision: startRevision,
      answers: completed ? staged : new Map(),
    };
  };
  return { provider, answer, run, running, error, conflict, isCurrent, stop: () => active.current?.abort() };
}

export type Advisor = ReturnType<typeof useDecisionAssist>;

export function DecisionAssist({ advisor, questions, accounts = false, disabled, skippedStatementCount = 0, onRefresh, onRunStart, onRunComplete }: {
  advisor: Advisor;
  questions: ReviewQuestion[];
  accounts?: boolean;
  disabled: boolean;
  skippedStatementCount?: number;
  onRefresh?: () => void;
  onRunStart?: () => void;
  onRunComplete?: (collected: Map<string, ReviewAnswer>) => void;
}) {
  const [confirm, setConfirm] = useState(false);
  const disclosureId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { provider, answer, running, error, conflict } = advisor;
  if (!provider) return null;
  if (!questions.length && !running) {
    if (skippedStatementCount > 0) {
      return <div className="decision-assist">
        <p className="migration-muted" role="status">
          {countLabel(skippedStatementCount, "row")} using Original Statement text {skippedStatementCount === 1 ? "is" : "are"} excluded from Decision API checks and require manual review.
        </p>
      </div>;
    }
    return null;
  }
  const unique = new Map(questions.map((q) => [key(q), q]));
  const ask = Array.from(unique.values()).filter((q) => !answer(q));
  const reviewed = unique.size - ask.length;
  const suggested = Array.from(unique.values()).filter((q) => {
    const result = answer(q);
    return result && result.label !== "unsure" && result.confidence >= provider.minimum;
  }).length;
  const samples = ask.slice(0, 3).map(sampleQuestionPreview);
  const closeDisclosure = () => {
    setConfirm(false);
    triggerRef.current?.focus();
  };
  return <div className="decision-assist">
    <div className="migration-inline">
      {running ? <>
        <span role="status">{accounts
          ? "Checking " + running.completed + " of " + running.total + "…"
          : running.completed + " of " + running.total + " questions checked"}</span>
        <button className="btn btn-sm" onClick={advisor.stop}>Stop</button>
      </> : <button ref={triggerRef} type="button" className="btn btn-sm" aria-expanded={confirm}
        aria-controls={confirm ? disclosureId : undefined} disabled={disabled} onClick={() => setConfirm(!confirm)}>
        <Icon name="sparkles" size={14} /> {reviewed && !ask.length ? "Decision API results" : "Ask Decision API"}
      </button>}
    </div>
    {confirm && !running && <div id={disclosureId} className="migration-note decision-disclosure"
      onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeDisclosure(); } }}>
      <strong>{providerTitle(provider)}</strong>
      {reviewed > 0 && <p>{countLabel(suggested, "suggestion")} · {reviewed - suggested} unsure across {countLabel(reviewed, "unique question")}.</p>}
      <p>{accounts
        ? "Use account labels, institution, type, subtype, balance sign and activity clues to classify types, flip debt balance signs, and suggest closing dates on new manual accounts. You can undo auto-fill in one click."
        : "Compare merchant names and days apart for eligible pairs with equal signed amounts. The current filters limit which pairs are checked."}</p>
      {skippedStatementCount > 0 && <p>{countLabel(skippedStatementCount, "row")} using Original Statement text {skippedStatementCount === 1 ? "is" : "are"} excluded from this batch and kept for manual review.</p>}
      {samples.length > 0 && <p>Sample preview (digits redacted): {samples.join(" · ")}{ask.length > samples.length ? " · +" + (ask.length - samples.length) + " more" : ""}</p>}
      <p>Numeric identifiers are stripped. No amounts, dates, notes or files are sent to the provider. {provider.demo ? "The demo stays on this device." : "The provider may charge for requests."} {accounts ? "Existing accounts are never modified." : "Suggestions never change your ledger."}</p>
      <div className="migration-inline">
        {!!ask.length && <button type="button" className="btn btn-sm" disabled={disabled} onClick={() => {
          const startRevision = provider.revision;
          setConfirm(false);
          onRunStart?.();
          void advisor.run(ask).then((result) => {
            if (result.status === "completed" && advisor.isCurrent(startRevision) && onRunComplete) {
              onRunComplete(result.answers);
            }
          });
        }}>
          {accounts ? "Classify & prefill " : "Check "}{countLabel(ask.length, "question")}
        </button>}
        <button type="button" className="migration-link" onClick={closeDisclosure}>{ask.length ? "Cancel" : "Close"}</button>
      </div>
    </div>}
    {error && <div role="alert" className="migration-inline">
      <p className="migration-warning">{error}</p>
      {conflict && onRefresh && <button type="button" className="btn btn-sm" onClick={onRefresh}>Refresh provider details</button>}
    </div>}
  </div>;
}
