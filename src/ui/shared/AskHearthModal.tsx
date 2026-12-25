import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../contracts/api";
import type { AiStatus, AskHistoryTurn, InsightsAnswer, RouteId } from "../../contracts/types";
import { useApp } from "../../state/AppContext";
import {
  CACHE_KEYS,
  dedupeFetch,
  getFreshCached,
  invalidateCache,
  METADATA_CACHE_TTL_MS,
  setCached,
} from "../../state/dataCache";
import { hasValidAiStatus } from "../settings/AiInferenceConfigSection";
import { AskHearthResultCard } from "./AskHearthResultCard";
import { Icon } from "./Icon";
import { PrivacyBadge } from "./PrivacyBadge";
import { RichMarkdown } from "./RichMarkdown";

interface AskHearthModalProps {
  open: boolean;
  onClose: () => void;
}

interface AskTurn {
  id: string;
  question: string;
  status: "loading" | "done" | "error";
  answer?: InsightsAnswer;
  error?: string;
}

const ROUTE_SUGGESTIONS: Partial<Record<RouteId, string[]>> = {
  dashboard: [
    "How much did we save this month?",
    "What were our top spending categories this month?",
    "How is our net worth trending?",
    "Which subscriptions went up in price?",
  ],
  "spend-pulse": [
    "What were our top spending categories this month?",
    "How much did we spend on dining this month?",
    "Where did we spend the most by merchant this month?",
    "How much did we spend on groceries last month?",
  ],
  recurring: [
    "Which subscriptions went up in price?",
    "List our recurring bills and subscriptions",
    "How much did we spend on subscriptions this month?",
    "What are our largest expenses this month?",
  ],
  transactions: [
    "What are our largest expenses recently?",
    "Where did we spend the most by merchant this month?",
    "How much did we spend on dining this month?",
    "How much did we save last month?",
  ],
  accounts: [
    "How is our net worth trending?",
    "How much did we save this month?",
    "What are our largest expenses this month?",
    "Which subscriptions went up in price?",
  ],
  reports: [
    "How much did we save last month?",
    "What were our top spending categories this year?",
    "How is our net worth trending?",
    "Where did we spend the most by merchant this year?",
  ],
  rules: [
    "Where did we spend the most by merchant this month?",
    "What are our largest expenses recently?",
    "List our recurring bills and subscriptions",
    "How much did we spend on dining this month?",
  ],
};

const DEFAULT_SUGGESTIONS = [
  "How much did we spend on dining this month?",
  "What are our largest expenses recently?",
  "How much did we save last month?",
  "Which subscriptions went up in price?",
];

function fallbackFollowUps(answer: InsightsAnswer): string[] {
  const fromResult = answer.result?.follow_ups ?? [];
  if (fromResult.length > 0) return fromResult;
  switch (answer.query_spec.metric) {
    case "spend_by_category":
      return ["Break that down by merchant", "Compare that to last month"];
    case "spend_by_merchant":
      return ["Show that grouped by category", "What about last month?"];
    case "income_vs_expense":
      return ["What were our top spending categories?", "How is our net worth trending?"];
    case "net_worth_trend":
      return ["How much did we save this month?", "What are our largest expenses this month?"];
    case "recurring_summary":
      return ["What are our largest expenses this month?"];
    default:
      return ["Group that spending by category", "Which merchants drove that total?"];
  }
}

export const AskHearthModal: React.FC<AskHearthModalProps> = ({ open, onClose }) => {
  const {
    route,
    navigateToTransactions,
    navigateToRulesDraft,
    setRoute,
    currentUser,
    privacyBlur,
    isWritable,
    pushToast,
    askHearthSeed,
    consumeAskHearthSeed,
  } = useApp();

  const [question, setQuestion] = useState("");
  const [turns, setTurns] = useState<AskTurn[]>([]);
  const [asking, setAsking] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [copiedTurnId, setCopiedTurnId] = useState<string | null>(null);
  const [aiStatus, setAiStatus] = useState<AiStatus | null>(null);
  const [statusFailed, setStatusFailed] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);
  const threadEndRef = useRef<HTMLDivElement>(null);
  const reqSeqRef = useRef(0);
  const openRef = useRef(open);
  openRef.current = open;
  const turnsRef = useRef(turns);
  turnsRef.current = turns;

  const suggestions = useMemo(
    () => ROUTE_SUGGESTIONS[route] ?? DEFAULT_SUGGESTIONS,
    [route],
  );

  // Reset conversation state when switching household users so private answers never leak across profiles.
  useEffect(() => {
    reqSeqRef.current += 1;
    setQuestion("");
    setTurns([]);
    setAsking(false);
    setCopiedTurnId(null);
    setAiStatus(null);
    setStatusFailed(false);
  }, [currentUser?.id]);

  // Fetch AI privacy scope & focus input strictly when opening (never on parent re-renders).
  useEffect(() => {
    if (!open) {
      return;
    }
    let cancelled = false;
    setStatusFailed(false);
    const freshAi = getFreshCached<AiStatus>(CACHE_KEYS.aiStatus, METADATA_CACHE_TTL_MS);
    if (freshAi && hasValidAiStatus(freshAi)) {
      setAiStatus(freshAi);
    } else {
      dedupeFetch(CACHE_KEYS.aiStatus, () => api.getAiStatus())
        .then((status) => {
          if (cancelled) return;
          if (hasValidAiStatus(status)) {
            setCached(CACHE_KEYS.aiStatus, status);
            setAiStatus(status);
            setStatusFailed(false);
          } else {
            invalidateCache(CACHE_KEYS.aiStatus);
            setAiStatus(null);
            setStatusFailed(true);
          }
        })
        .catch(() => {
          if (!cancelled) {
            invalidateCache(CACHE_KEYS.aiStatus);
            setAiStatus(null);
            setStatusFailed(true);
          }
        });
    }
    const timer = window.setTimeout(() => inputRef.current?.focus(), 40);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open]);

  // Scroll latest turn into view when thread grows.
  useEffect(() => {
    if (!open || turns.length === 0) return;
    threadEndRef.current?.scrollIntoView?.({ behavior: "smooth", block: "end" });
  }, [open, turns]);

  const submitQuestion = useCallback(async (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const seq = ++reqSeqRef.current;
    const turnId = `turn-${seq}`;

    const history: AskHistoryTurn[] = turnsRef.current
      .filter((t): t is AskTurn & { answer: InsightsAnswer } => t.status === "done" && Boolean(t.answer))
      .slice(-4)
      .map((t) => ({
        question: t.question,
        answer: t.answer.answer,
        query_spec: t.answer.query_spec,
      }));

    setQuestion("");
    setAsking(true);
    setTurns((prev) => [...prev, { id: turnId, question: trimmed, status: "loading" }]);

    try {
      const res = await api.askHearth(trimmed, history);
      if (seq !== reqSeqRef.current) return;
      setTurns((prev) =>
        prev.map((t) => (t.id === turnId ? { ...t, status: "done", answer: res } : t)),
      );
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      const message = err instanceof Error ? err.message : "Failed to query Hearth";
      setTurns((prev) =>
        prev.map((t) => (t.id === turnId ? { ...t, status: "error", error: message } : t)),
      );
    } finally {
      if (seq === reqSeqRef.current) {
        setAsking(false);
        if (openRef.current) {
          window.setTimeout(() => inputRef.current?.focus(), 20);
        }
      }
    }
  }, []);

  // Automatically run a seeded contextual prompt when triggered from another view (e.g. Spend Pulse).
  useEffect(() => {
    if (!open || !askHearthSeed) return;
    const prompt = askHearthSeed.prompt;
    consumeAskHearthSeed();
    void submitQuestion(prompt);
  }, [open, askHearthSeed, consumeAskHearthSeed, submitQuestion]);

  if (!open) return null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (asking) return;
    void submitQuestion(question);
  };

  const inspectCitation = (merchantName: string, postedDate: string) => {
    onClose();
    const monthPrefix = postedDate.length >= 7 ? `month:${postedDate.slice(0, 7)} ` : "";
    const cleanMerchant = merchantName.replace(/"/g, "").trim();
    const merchantQuery = cleanMerchant.includes(" ") ? `"${cleanMerchant}"` : cleanMerchant;
    navigateToTransactions(`${monthPrefix}${merchantQuery}`, "all");
  };

  const inspectQuery = (query: string) => {
    onClose();
    navigateToTransactions(query, "all");
  };

  const handleDraftRule = (prompt: string) => {
    onClose();
    navigateToRulesDraft(prompt);
  };

  const handleCopySummary = async (turn: AskTurn) => {
    if (!turn.answer) return;
    const text = `Q: ${turn.question}\n\n${turn.answer.answer}`;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        setCopiedTurnId(turn.id);
        pushToast("Copied summary to clipboard");
        window.setTimeout(() => {
          setCopiedTurnId((cur) => (cur === turn.id ? null : cur));
        }, 1800);
      }
    } catch {
      pushToast("Could not copy to clipboard");
    }
  };

  const handleClearThread = () => {
    reqSeqRef.current += 1;
    setTurns([]);
    setAsking(false);
    setQuestion("");
    setCopiedTurnId(null);
    inputRef.current?.focus();
  };

  const latestCompletedTurn = [...turns]
    .reverse()
    .find((t): t is AskTurn & { answer: InsightsAnswer } => t.status === "done" && Boolean(t.answer));
  const followUpChips =
    !asking && latestCompletedTurn ? fallbackFollowUps(latestCompletedTurn.answer) : [];

  return (
    <div
      className="overlay-backdrop ask-hearth-backdrop ask-hearth-drawer-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Ask Hearth AI"
      onClick={onClose}
    >
      <div
        className={`glass-panel ask-hearth-drawer ${expanded ? "is-expanded" : ""}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="ask-hearth-head">
          <div className="ask-hearth-brand">
            <span className="ask-hearth-orb" aria-hidden="true">
              <Icon name="sparkles" size={14} />
            </span>
            <div>
              <h2 className="ask-hearth-title">Ask Hearth</h2>
              <p className="ask-hearth-sub">Grounded answers &amp; breakdowns from your ledger</p>
            </div>
          </div>
          <div className="ask-hearth-head-actions">
            {aiStatus ? (
              <PrivacyBadge
                scope={aiStatus.insights_profile.privacy_scope}
                host={aiStatus.insights_profile.host}
              />
            ) : statusFailed ? (
              <span className="pill-badge tone-amber">Privacy status unavailable</span>
            ) : (
              <span className="pill-badge tone-neutral">Checking privacy…</span>
            )}
            {turns.length > 0 && (
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                onClick={handleClearThread}
                title="Start a new conversation"
              >
                New chat
              </button>
            )}
            <button
              type="button"
              className="btn btn-icon btn-ghost ask-hearth-expand-btn"
              onClick={() => setExpanded((v) => !v)}
              aria-label={expanded ? "Compact drawer" : "Expand drawer"}
              title={expanded ? "Compact width" : "Expand width"}
            >
              <Icon name={expanded ? "minimize" : "maximize"} size={13} />
            </button>
            <button
              type="button"
              className="btn btn-icon btn-ghost"
              onClick={onClose}
              aria-label="Close Ask Hearth"
            >
              <Icon name="x" size={14} />
            </button>
          </div>
        </div>

        <div className="ask-hearth-thread">
          {turns.length === 0 && (
            <div className="ask-hearth-empty">
              <div className="ask-hearth-empty-intro">
                <p>
                  Ask questions about spending, merchants, cash flow, recurring bills, or net worth.
                  Every figure is computed directly from your encrypted ledger.
                </p>
              </div>
              <div className="ask-hearth-suggestions">
                <span className="section-label">Suggested for this view</span>
                <div className="ask-hearth-chips">
                  {suggestions.map((q, idx) => (
                    <button
                      key={q}
                      type="button"
                      className="filter-chip ask-hearth-chip"
                      style={{ animationDelay: `${idx * 45}ms` }}
                      onClick={() => void submitQuestion(q)}
                    >
                      {q}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {turns.map((turn) => (
            <div key={turn.id} className="ask-turn" data-testid="ask-hearth-turn">
              <div className="ask-turn-user">
                <div className="ask-turn-user-bubble">{turn.question}</div>
              </div>

              {turn.status === "loading" && (
                <div className="ask-hearth-loading" role="status" aria-live="polite">
                  <span className="ask-hearth-dots" aria-hidden="true">
                    <span />
                    <span />
                    <span />
                  </span>
                  <span>Checking your ledger for “{turn.question}”…</span>
                </div>
              )}

              {turn.status === "error" && (
                <div
                  className="auth-alert"
                  role="alert"
                  style={{ display: "flex", flexDirection: "column", gap: 10 }}
                >
                  <div>
                    <strong>Could not answer “{turn.question}”</strong>
                    <div style={{ marginTop: 4 }}>{turn.error}</div>
                  </div>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={asking}
                      onClick={() => void submitQuestion(turn.question)}
                    >
                      <Icon name="refresh" size={12} /> Retry
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        onClose();
                        setRoute("settings");
                      }}
                    >
                      Open AI Settings
                    </button>
                  </div>
                </div>
              )}

              {turn.status === "done" && turn.answer && (
                <div className="ask-hearth-answer">
                  <RichMarkdown
                    content={turn.answer.answer}
                    privacyBlur={privacyBlur}
                    className="ask-hearth-markdown"
                  />

                  <AskHearthResultCard
                    answer={turn.answer}
                    privacyBlur={privacyBlur}
                    isWritable={isWritable}
                    onAskFollowUp={(nextQ) => {
                      if (!asking) void submitQuestion(nextQ);
                    }}
                    onInspectQuery={inspectQuery}
                    onInspectCitation={inspectCitation}
                    onDraftRule={handleDraftRule}
                  />

                  <div className="ask-hearth-meta">
                    <span className="mono tabular-nums">
                      {turn.answer.provider_id} · {turn.answer.latency_ms}ms
                    </span>
                    <div className="ask-hearth-meta-actions">
                      <button
                        type="button"
                        className="btn btn-xs btn-ghost"
                        onClick={() => void handleCopySummary(turn)}
                        title="Copy answer as Markdown"
                      >
                        <Icon name={copiedTurnId === turn.id ? "check" : "copy"} size={11} />
                        {copiedTurnId === turn.id ? "Copied" : "Copy"}
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          ))}

          {followUpChips.length > 0 && (
            <div className="ask-hearth-followups" data-testid="ask-hearth-followups">
              <span className="section-label">Follow up</span>
              <div className="ask-hearth-chips">
                {followUpChips.map((chip) => (
                  <button
                    key={chip}
                    type="button"
                    className="filter-chip ask-hearth-chip"
                    onClick={() => void submitQuestion(chip)}
                  >
                    {chip}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div ref={threadEndRef} />
        </div>

        <form onSubmit={handleSubmit} className="ask-hearth-form ask-hearth-composer">
          <input
            ref={inputRef}
            type="text"
            className="input ask-hearth-input"
            aria-label="Ask Hearth about your finances"
            placeholder={
              turns.length > 0
                ? "Ask a follow-up (e.g. “break that down by merchant” or “last month”)…"
                : "Ask about spending, merchants, trends, or savings…"
            }
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            disabled={asking}
          />
          <button
            type="submit"
            className="btn btn-primary btn-sm"
            disabled={asking || !question.trim()}
          >
            {asking ? "Thinking…" : "Ask"}
          </button>
        </form>
      </div>
    </div>
  );
};
