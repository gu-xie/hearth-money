import React, { useEffect, useRef, useState } from "react";
import { api } from "../../contracts/api";
import type { AiStatus, InsightsAnswer } from "../../contracts/types";
import { useApp } from "../../state/AppContext";
import { Icon } from "./Icon";
import { MoneyCell } from "./MoneyCell";
import { PrivacyBadge } from "./PrivacyBadge";

interface AskHearthModalProps {
  open: boolean;
  onClose: () => void;
}

const SUGGESTED_QUESTIONS = [
  "How much did we spend on dining this month?",
  "What are our largest expenses recently?",
  "How much did we save last month?",
  "Which subscriptions went up in price?",
];

export const AskHearthModal: React.FC<AskHearthModalProps> = ({ open, onClose }) => {
  const { navigateToTransactions, setRoute, currentUser, privacyBlur } = useApp();
  const [question, setQuestion] = useState("");
  const [asking, setAsking] = useState(false);
  const [answer, setAnswer] = useState<InsightsAnswer | null>(null);
  const [askError, setAskError] = useState<string | null>(null);
  const [lastPrompt, setLastPrompt] = useState<string | null>(null);
  const [aiStatus, setAiStatus] = useState<AiStatus | null>(null);
  const [statusFailed, setStatusFailed] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const reqSeqRef = useRef(0);
  const openRef = useRef(open);
  openRef.current = open;

  // Reset conversation state when switching household users so private answers never leak across profiles.
  useEffect(() => {
    reqSeqRef.current += 1;
    setQuestion("");
    setAnswer(null);
    setAskError(null);
    setLastPrompt(null);
    setAsking(false);
  }, [currentUser?.id]);

  // Fetch AI privacy scope & focus input strictly when opening (never on parent re-renders).
  useEffect(() => {
    if (!open) {
      reqSeqRef.current += 1;
      setAsking(false);
      return;
    }
    let cancelled = false;
    setStatusFailed(false);
    api
      .getAiStatus()
      .then((status) => {
        if (!cancelled) {
          setAiStatus(status);
          setStatusFailed(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setStatusFailed(true);
        }
      });
    const timer = window.setTimeout(() => inputRef.current?.focus(), 40);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open]);

  if (!open) return null;

  const submitQuestion = async (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed || asking) return;
    const seq = ++reqSeqRef.current;
    setQuestion(trimmed);
    setLastPrompt(trimmed);
    setAnswer(null);
    setAskError(null);
    setAsking(true);
    try {
      const res = await api.askHearth(trimmed);
      if (seq !== reqSeqRef.current || !openRef.current) return;
      setAnswer(res);
    } catch (err) {
      if (seq !== reqSeqRef.current || !openRef.current) return;
      setAskError(err instanceof Error ? err.message : "Failed to query Hearth");
    } finally {
      if (seq === reqSeqRef.current && openRef.current) {
        setAsking(false);
        window.setTimeout(() => inputRef.current?.focus(), 20);
      }
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void submitQuestion(question);
  };

  const inspectCitation = (merchantName: string, postedDate: string) => {
    onClose();
    const monthPrefix = postedDate.length >= 7 ? `month:${postedDate.slice(0, 7)} ` : "";
    const cleanMerchant = merchantName.replace(/"/g, "").trim();
    const merchantQuery = cleanMerchant.includes(" ") ? `"${cleanMerchant}"` : cleanMerchant;
    navigateToTransactions(`${monthPrefix}${merchantQuery}`, "all");
  };

  return (
    <div
      className="overlay-backdrop ask-hearth-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Ask Hearth AI"
      onClick={onClose}
    >
      <div
        className="glass-panel ask-hearth-panel"
        style={{ maxHeight: "82vh", overflowY: "auto" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="ask-hearth-head">
          <div className="ask-hearth-brand">
            <span className="ask-hearth-orb" aria-hidden="true">
              <Icon name="sparkles" size={14} />
            </span>
            <div>
              <h2 className="ask-hearth-title">Ask Hearth</h2>
              <p className="ask-hearth-sub">Grounded answers straight from your ledger</p>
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

        <form onSubmit={handleSubmit} className="ask-hearth-form">
          <input
            ref={inputRef}
            type="text"
            className="input ask-hearth-input"
            aria-label="Ask Hearth about your finances"
            placeholder="Ask about spending, merchants, trends, or savings…"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            disabled={asking}
          />
          <button type="submit" className="btn btn-primary btn-sm" disabled={asking || !question.trim()}>
            {asking ? "Thinking…" : "Ask"}
          </button>
        </form>

        {!answer && !askError && !asking && (
          <div className="ask-hearth-suggestions">
            <span className="section-label">Try asking</span>
            <div className="ask-hearth-chips">
              {SUGGESTED_QUESTIONS.map((q, idx) => (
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
        )}

        {asking && (
          <div className="ask-hearth-loading" role="status" aria-live="polite">
            <span className="ask-hearth-dots" aria-hidden="true">
              <span />
              <span />
              <span />
            </span>
            <span>Checking your ledger for “{lastPrompt}”…</span>
          </div>
        )}

        {askError && !asking && (
          <div className="auth-alert" role="alert" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div>
              <strong>Could not answer “{lastPrompt}”</strong>
              <div style={{ marginTop: 4 }}>{askError}</div>
            </div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {lastPrompt && (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => void submitQuestion(lastPrompt)}
                >
                  <Icon name="refresh" size={12} /> Retry
                </button>
              )}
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

        {answer && !asking && (
          <div className="ask-hearth-answer">
            {lastPrompt && <div className="ask-hearth-prompt">{lastPrompt}</div>}
            <p className={`ask-hearth-text ${privacyBlur ? "privacy-blur" : ""}`}>{answer.answer}</p>
            {answer.citations.length > 0 && (
              <div className="ask-hearth-citations">
                {answer.citations.map((cit) => (
                  <button
                    key={cit.transaction_id}
                    type="button"
                    className="badge chip-shared tabular-nums ask-hearth-citation"
                    onClick={() => inspectCitation(cit.merchant_name, cit.posted_date)}
                    title={`Inspect ${cit.merchant_name} (${cit.posted_date})`}
                  >
                    {cit.posted_date} · {cit.merchant_name} (<MoneyCell cents={cit.amount_cents} />)
                  </button>
                ))}
              </div>
            )}
            <div className="ask-hearth-meta">
              <span className="mono tabular-nums">
                {answer.provider_id} · {answer.latency_ms}ms
              </span>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => {
                  setAnswer(null);
                  setAskError(null);
                  setLastPrompt(null);
                  setQuestion("");
                  inputRef.current?.focus();
                }}
              >
                Ask another
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
