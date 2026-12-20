import { useEffect, useRef, useState } from "react";
import { api } from "../../contracts/api";
import type { DecisionReview, MonarchAccount, MonarchRow, ReviewAnswer, ReviewQuestion } from "../../contracts/monarch";
import { Icon } from "../shared/Icon";
import { countLabel } from "./shared";

export function accountQuestions(a: MonarchAccount): ReviewQuestion[] {
  if (!a.metadata || a.target === "skip" || a.target?.startsWith("source:")) return [];
  const m = a.metadata;
  const questions: ReviewQuestion[] = [];
  if (a.target === "new" || !a.target) {
    questions.push({
      kind: "account", name: a.name, institution: m.institution ?? "", declared_type: m.kind ?? "", subtype: m.subtype ?? "",
      balance: a.latest_balance === null ? "unknown" : a.latest_balance === 0 ? "zero" : a.latest_balance < 0 ? "negative" : "positive",
    });
  }
  if (m.status === "unknown" && (m.closed_label || (m.ended_early && a.latest_balance === 0))) {
    questions.push({
      kind: "closure", name: a.name, closed_label: m.closed_label, ended_early: m.ended_early, zero: a.latest_balance === 0,
    });
  }
  return questions;
}

export function pairQuestion(row: MonarchRow): ReviewQuestion | undefined {
  if (!row.bulk_eligible || row.reason !== "possible" || !row.matched || row.matched.amount_cents !== row.amount_cents) return;
  const days_apart = Math.abs(Date.parse(row.posted_date) - Date.parse(row.matched.date)) / 86400000;
  if (days_apart <= 3) return { kind: "pair", monarch: row.merchant_name, hearth: row.matched.merchant, days_apart };
}

export const confidence = (answer: ReviewAnswer) => Math.round(answer.confidence * 100) + "%";
const key = (q: ReviewQuestion) => JSON.stringify(q);

// Cache by the actual question, never by list position. Repeated descriptions
// and date offsets share a call, but still require independent valid matches.
export function useDecisionAssist(provider: DecisionReview | undefined) {
  const [answers, setAnswers] = useState(new Map<string, ReviewAnswer>());
  const [running, setRunning] = useState<{ total: number; completed: number }>();
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  useEffect(() => {
    setAnswers(new Map());
    setRunning(undefined);
    setError("");
    return () => { active.current?.abort(); active.current = null; };
  }, [provider?.revision]);
  const answer = (question?: ReviewQuestion) => question ? answers.get(key(question)) : undefined;
  const run = async (questions: ReviewQuestion[]) => {
    if (!provider || active.current || !questions.length) return;
    const request = new AbortController();
    active.current = request;
    setError("");
    let failures = 0;
    setRunning({ total: questions.length, completed: 0 });
    try {
      for (let at = 0; at < questions.length; at += 8) {
        const batch = questions.slice(at, at + 8);
        const results = await api.reviewMonarch(provider.revision, batch, request.signal);
        if (request.signal.aborted) return;
        const updates = new Map<string, ReviewAnswer>();
        batch.forEach((q, i) => {
          const result = results[i];
          if (result) updates.set(key(q), result);
          else failures++;
        });
        setAnswers((prior) => new Map([...prior, ...updates]));
        setRunning({ total: questions.length, completed: at + batch.length });
        if (!updates.size) break;
      }
      if (failures) setError("Some suggestions were unavailable. You can retry the remaining questions or continue manually.");
    } catch (err) {
      if (!request.signal.aborted) setError(err instanceof Error ? err.message : "Couldn’t get suggestions. Continue manually or retry.");
    } finally {
      if (active.current === request) { active.current = null; setRunning(undefined); }
    }
  };
  return { provider, answer, run, running, error, stop: () => active.current?.abort() };
}

export type Advisor = ReturnType<typeof useDecisionAssist>;

export function DecisionAssist({ advisor, questions, accounts = false, disabled }: {
  advisor: Advisor; questions: ReviewQuestion[]; accounts?: boolean; disabled: boolean;
}) {
  const [confirm, setConfirm] = useState(false);
  const { provider, answer, running, error } = advisor;
  if (!provider || (!questions.length && !running)) return null;
  const unique = new Map(questions.map((q) => [key(q), q]));
  const ask = Array.from(unique.values()).filter((q) => !answer(q));
  const reviewed = unique.size - ask.length;
  const suggested = Array.from(unique.values()).filter((q) => {
    const result = answer(q);
    return result && result.label !== "unsure" && result.confidence >= provider.minimum;
  }).length;
  return <div className="decision-assist">
    <div className="migration-inline">
      {running ? <>
        <span role="status">{running.completed} of {running.total} questions checked</span>
        <button className="btn btn-sm" onClick={advisor.stop}>Stop</button>
      </> : <button className="btn btn-sm" aria-expanded={confirm} disabled={disabled} onClick={() => setConfirm(!confirm)}>
        <Icon name="sparkles" size={14} /> {reviewed && !ask.length ? "Decision API results" : "Ask Decision API"}
      </button>}
    </div>
    {confirm && !running && <div className="migration-note decision-disclosure">
      <strong>{provider.demo ? "Local demo suggestions" : "Review with " + provider.providers.join(" and ")}</strong>
      {reviewed > 0 && <p>{countLabel(suggested, "suggestion")} · {reviewed - suggested} unsure across {countLabel(reviewed, "unique question")}.</p>}
      <p>{accounts
        ? "Use account labels, institution, type, subtype, balance sign and activity clues to suggest types and flag possible closures. You choose any closing date."
        : "Compare merchant names and days apart for eligible pairs with equal signed amounts. The current filters limit which pairs are checked."}</p>
      <p>Numeric identifiers are stripped. No amounts, dates, notes or files are sent to the provider. {provider.demo ? "The demo stays on this device." : "The provider may charge for requests."} Suggestions never change your ledger.</p>
      <div className="migration-inline">
        {!!ask.length && <button className="btn btn-sm" disabled={disabled} onClick={() => { setConfirm(false); void advisor.run(ask); }}>
          Check {countLabel(ask.length, "question")}
        </button>}
        <button className="migration-link" onClick={() => setConfirm(false)}>{ask.length ? "Cancel" : "Close"}</button>
      </div>
    </div>}
    {error && <p role="alert" className="migration-warning">{error}</p>}
  </div>;
}
