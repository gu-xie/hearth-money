import React, { useEffect, useMemo, useRef, useState } from "react";
import type { Account, Category, Tag, Transaction } from "../../contracts/types";
import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import { MoneyCell } from "../shared/MoneyCell";
import { PrivacyBadge } from "../shared/PrivacyBadge";

// Shared Intl formatters + per-day cache to avoid allocating Date/Intl formatters on every render.
const SAME_YEAR_DATE_FMT = new Intl.DateTimeFormat("en-US", {
  weekday: "short",
  month: "short",
  day: "numeric",
});
const OTHER_YEAR_DATE_FMT = new Intl.DateTimeFormat("en-US", {
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric",
});

let cachedDayKey = "";
let cachedTodayIso = "";
let cachedYestIso = "";
let cachedCurrentYear = 0;
const dateGroupLabelCache = new Map<string, string>();

function ensureTodayCache(): void {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  const d = now.getDate();
  const key = `${y}-${m}-${d}`;
  if (key === cachedDayKey) return;
  cachedDayKey = key;
  cachedCurrentYear = y;
  cachedTodayIso = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const yest = new Date(y, m - 1, d - 1);
  cachedYestIso = `${yest.getFullYear()}-${String(yest.getMonth() + 1).padStart(2, "0")}-${String(yest.getDate()).padStart(2, "0")}`;
  dateGroupLabelCache.clear();
}

export function formatTxDateGroup(isoDate: string): string {
  ensureTodayCache();
  const hit = dateGroupLabelCache.get(isoDate);
  if (hit !== undefined) return hit;

  let formatted = isoDate;
  if (isoDate === cachedTodayIso) {
    formatted = "Today";
  } else if (isoDate === cachedYestIso) {
    formatted = "Yesterday";
  } else {
    const parts = isoDate.split("-");
    if (parts.length === 3) {
      const year = Number(parts[0]);
      const month = Number(parts[1]);
      const day = Number(parts[2]);
      if (Number.isInteger(year) && Number.isInteger(month) && Number.isInteger(day)) {
        const dt = new Date(year, month - 1, day);
        if (!Number.isNaN(dt.getTime())) {
          formatted =
            year !== cachedCurrentYear
              ? OTHER_YEAR_DATE_FMT.format(dt)
              : SAME_YEAR_DATE_FMT.format(dt);
        }
      }
    }
  }

  dateGroupLabelCache.set(isoDate, formatted);
  return formatted;
}

export const DateGroupHeader: React.FC<{
  label: string;
  dayTotalCents: number;
}> = React.memo(({ label, dayTotalCents }) => (
  <div className="tx-date-header" aria-hidden="true">
    <span>{label}</span>
    {dayTotalCents !== 0 && (
      <span className="tabular-nums tx-date-subtotal">
        <MoneyCell cents={dayTotalCents} showSign={dayTotalCents > 0} />
      </span>
    )}
  </div>
));

export interface TransactionDrawerProps {
  tx: Transaction;
  isFocused: boolean;
  cat: Category | null;
  suggested: Category | null;
  categories: Category[];
  tags: Tag[];
  tagById: Map<string, Tag>;
  tagPickerOpen: boolean;
  creatingRule: boolean;
  categorySelectRef: React.RefObject<HTMLSelectElement | null>;
  onCommitMerchant: (tx: Transaction, nextMerchant: string) => Promise<boolean>;
  onCommitNotes: (tx: Transaction, nextNotes: string) => Promise<boolean>;
  onAssignCategory: (tx: Transaction, categoryId: string | null) => void;
  onMarkReviewed: (tx: Transaction) => void;
  onOpenSplit: (tx: Transaction) => void;
  onToggleTagPicker: () => void;
  onToggleTag: (tx: Transaction, tagId: string) => void;
  onCreateTagInline: (tx: Transaction, name: string) => Promise<boolean>;
  onCreateRule: (tx: Transaction) => void;
  onDeleteTx: (tx: Transaction) => void;
}

const TransactionDrawer: React.FC<TransactionDrawerProps> = React.memo(
  ({
    tx,
    isFocused,
    cat,
    suggested,
    categories,
    tags,
    tagById,
    tagPickerOpen,
    creatingRule,
    categorySelectRef,
    onCommitMerchant,
    onCommitNotes,
    onAssignCategory,
    onMarkReviewed,
    onOpenSplit,
    onToggleTagPicker,
    onToggleTag,
    onCreateTagInline,
    onCreateRule,
    onDeleteTx,
  }) => {
    const [editMerchant, setEditMerchant] = useState(tx.merchant_name);
    const [editNotes, setEditNotes] = useState(tx.notes);
    const [newTagName, setNewTagName] = useState("");
    const [creatingTag, setCreatingTag] = useState(false);
    const cancelMerchantEditRef = useRef(false);
    const cancelNotesEditRef = useRef(false);

    useEffect(() => {
      setEditMerchant(tx.merchant_name);
    }, [tx.id, tx.merchant_name]);

    useEffect(() => {
      setEditNotes(tx.notes);
    }, [tx.id, tx.notes]);

    const txAiScores = useMemo(
      () => (tx.ai_scores ? Object.entries(tx.ai_scores).sort((a, b) => b[1] - a[1]) : []),
      [tx.ai_scores],
    );
    const scoreByName = useMemo(
      () => (txAiScores.length > 0 ? new Map(txAiScores) : null),
      [txAiScores],
    );

    const handleMerchantBlur = async () => {
      if (cancelMerchantEditRef.current) {
        cancelMerchantEditRef.current = false;
        setEditMerchant(tx.merchant_name);
        return;
      }
      const trimmed = editMerchant.trim();
      if (!trimmed || trimmed === tx.merchant_name) {
        setEditMerchant(tx.merchant_name);
        return;
      }
      const ok = await onCommitMerchant(tx, trimmed);
      if (!ok) {
        setEditMerchant(tx.merchant_name);
      }
    };

    const handleNotesBlur = async () => {
      if (cancelNotesEditRef.current) {
        cancelNotesEditRef.current = false;
        setEditNotes(tx.notes);
        return;
      }
      if (editNotes === tx.notes) return;
      const ok = await onCommitNotes(tx, editNotes);
      if (!ok) {
        setEditNotes(tx.notes);
      }
    };

    const handleTagSubmit = async (e: React.FormEvent) => {
      e.preventDefault();
      const trimmed = newTagName.trim();
      if (!trimmed || creatingTag) return;
      setCreatingTag(true);
      try {
        const ok = await onCreateTagInline(tx, trimmed);
        if (ok) setNewTagName("");
      } finally {
        setCreatingTag(false);
      }
    };

    return (
      <div className="tx-drawer" onClick={(e) => e.stopPropagation()}>
        <div className="tx-drawer-grid">
          <label className="tx-drawer-field">
            <span className="section-label">Merchant</span>
            <input
              type="text"
              className="input tx-drawer-input"
              value={editMerchant}
              onChange={(e) => setEditMerchant(e.target.value)}
              onBlur={() => void handleMerchantBlur()}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.currentTarget.blur();
                } else if (e.key === "Escape") {
                  cancelMerchantEditRef.current = true;
                  setEditMerchant(tx.merchant_name);
                  e.currentTarget.blur();
                }
              }}
              aria-label="Edit merchant name"
            />
          </label>

          <label className="tx-drawer-field">
            <span className="section-label">Category</span>
            <select
              ref={isFocused ? categorySelectRef : undefined}
              className="select tx-drawer-input"
              value={tx.category_id ?? ""}
              aria-label="Category"
              onChange={(e) => {
                onAssignCategory(tx, e.target.value || null);
                e.currentTarget.blur();
              }}
            >
              <option value="">
                {suggested
                  ? `Suggested: ${suggested.name}${tx.ai_confidence != null ? ` (${Math.round(tx.ai_confidence * 100)}%)` : ""}`
                  : "Uncategorized"}
              </option>
              {categories.map((c) => {
                const score = scoreByName?.get(c.name);
                return (
                  <option key={c.id} value={c.id}>
                    {c.name}
                    {score != null ? ` (AI ${Math.round(score * 100)}%)` : ""}
                  </option>
                );
              })}
            </select>
          </label>

          <label className="tx-drawer-field">
            <span className="section-label">Notes</span>
            <input
              type="text"
              className="input tx-drawer-input"
              placeholder="Add memo…"
              value={editNotes}
              onChange={(e) => setEditNotes(e.target.value)}
              onBlur={() => void handleNotesBlur()}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.currentTarget.blur();
                } else if (e.key === "Escape") {
                  cancelNotesEditRef.current = true;
                  setEditNotes(tx.notes);
                  e.currentTarget.blur();
                }
              }}
              aria-label="Transaction note"
            />
          </label>
        </div>

        {(txAiScores.length > 0 || suggested) && (
          <div className="tx-ai-bars" data-testid="ai-breakdown">
            <div className="tx-ai-bars-head">
              <span className="section-label">AI Classification</span>
              <PrivacyBadge scope={tx.ai_privacy_scope ?? "on_this_host"} />
            </div>
            {txAiScores.slice(0, 3).map(([label, score], i) => (
              <div key={label} className="tx-ai-bar-row">
                <span className="tx-ai-bar-label">{label}</span>
                <div className="prob-bar-track">
                  <div
                    className="prob-bar-fill"
                    style={{
                      width: `${Math.round(score * 100)}%`,
                      opacity: i === 0 ? 1 : 0.45,
                    }}
                  />
                </div>
                <span className="tabular-nums tx-ai-bar-pct">{Math.round(score * 100)}%</span>
              </div>
            ))}
          </div>
        )}

        <div className="tx-drawer-actions">
          <div className="tx-drawer-left">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => onMarkReviewed(tx)}
            >
              <Icon name="check" size={12} />{" "}
              {tx.is_reviewed ? "Unreview" : !cat && suggested ? `Confirm ${suggested.name}` : "Review"}{" "}
              <KeyboardHint keys="V" />
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onOpenSplit(tx)}
            >
              <Icon name="split" size={12} /> Split <KeyboardHint keys="S" />
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={onToggleTagPicker}
            >
              <Icon name="tag" size={12} /> + Tag <KeyboardHint keys="T" />
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={creatingRule}
              onClick={() => onCreateRule(tx)}
            >
              {creatingRule ? "Saving…" : "Create Rule"}
            </button>
            {tx.tag_ids.map((tid) => {
              const tg = tagById.get(tid);
              return tg ? (
                <button
                  key={tid}
                  type="button"
                  className="badge chip-shared tx-tag-pill"
                  title={`Remove ${tg.name}`}
                  onClick={() => onToggleTag(tx, tid)}
                >
                  {tg.name} ×
                </button>
              ) : null;
            })}
          </div>

          <div className="tx-drawer-right">
            {tx.ai_provider_id && (
              <span className="mono tabular-nums tx-ai-meta">
                {tx.ai_provider_id}
                {tx.ai_latency_ms != null ? ` · ${tx.ai_latency_ms}ms` : ""}
              </span>
            )}
            <button
              type="button"
              className="btn btn-sm btn-danger"
              onClick={() => onDeleteTx(tx)}
            >
              <Icon name="trash" size={12} /> Delete Transaction
            </button>
          </div>
        </div>

        {tagPickerOpen && (
          <div className="tx-tag-picker">
            {tags.map((tg) => {
              const active = tx.tag_ids.includes(tg.id);
              return (
                <button
                  key={tg.id}
                  type="button"
                  className={`filter-chip ${active ? "active" : ""}`}
                  onClick={() => onToggleTag(tx, tg.id)}
                >
                  {active ? "✓ " : "+ "}
                  {tg.name}
                </button>
              );
            })}
            <form
              style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
              onSubmit={(e) => void handleTagSubmit(e)}
            >
              <input
                type="text"
                className="input"
                style={{ height: 26, width: 120, fontSize: 11.5, padding: "2px 7px" }}
                placeholder="New tag…"
                aria-label="Create new tag"
                value={newTagName}
                onChange={(e) => setNewTagName(e.target.value)}
                disabled={creatingTag}
              />
              <button
                type="submit"
                className="btn btn-sm"
                style={{ height: 26, padding: "0 8px", fontSize: 11 }}
                disabled={creatingTag || !newTagName.trim()}
              >
                Add
              </button>
            </form>
          </div>
        )}
      </div>
    );
  },
);

export interface TransactionRowProps {
  tx: Transaction;
  idx: number;
  isFocused: boolean;
  isChecked: boolean;
  isExpanded: boolean;
  cat: Category | null;
  suggested: Category | null;
  acct: Account | undefined;
  tagById: Map<string, Tag>;
  onRowClick: (tx: Transaction, idx: number, shiftKey: boolean) => void;
  onCheckboxClick: (shiftKey: boolean) => void;
  onCheckboxChange: (txId: string, idx: number) => void;
  onMarkReviewed: (tx: Transaction) => void;
  // Expanded drawer props (only meaningful when isExpanded is true)
  expandedNodeRef?: (node: HTMLDivElement | null) => void;
  categories?: Category[];
  tags?: Tag[];
  tagPickerOpen?: boolean;
  creatingRule?: boolean;
  categorySelectRef?: React.RefObject<HTMLSelectElement | null>;
  onCommitMerchant?: (tx: Transaction, nextMerchant: string) => Promise<boolean>;
  onCommitNotes?: (tx: Transaction, nextNotes: string) => Promise<boolean>;
  onAssignCategory?: (tx: Transaction, categoryId: string | null) => void;
  onOpenSplit?: (tx: Transaction) => void;
  onToggleTagPicker?: () => void;
  onToggleTag?: (tx: Transaction, tagId: string) => void;
  onCreateTagInline?: (tx: Transaction, name: string) => Promise<boolean>;
  onCreateRule?: (tx: Transaction) => void;
  onDeleteTx?: (tx: Transaction) => void;
}

export const TransactionRow: React.FC<TransactionRowProps> = React.memo(
  ({
    tx,
    idx,
    isFocused,
    isChecked,
    isExpanded,
    cat,
    suggested,
    acct,
    tagById,
    onRowClick,
    onCheckboxClick,
    onCheckboxChange,
    onMarkReviewed,
    expandedNodeRef,
    categories,
    tags,
    tagPickerOpen,
    creatingRule,
    categorySelectRef,
    onCommitMerchant,
    onCommitNotes,
    onAssignCategory,
    onOpenSplit,
    onToggleTagPicker,
    onToggleTag,
    onCreateTagInline,
    onCreateRule,
    onDeleteTx,
  }) => {
    return (
      <div
        ref={isExpanded ? expandedNodeRef : undefined}
        className={`tx-item ${isExpanded ? "expanded" : ""}`}
      >
        <div
          role="option"
          aria-selected={isFocused}
          aria-expanded={isExpanded}
          data-testid={`tx-row-${idx}`}
          data-focused={isFocused ? "true" : "false"}
          className={`tx-row ${isFocused ? "focused" : ""} ${!tx.is_reviewed ? "unreviewed" : ""}`}
          onClick={(e) => {
            if (e.shiftKey) {
              e.preventDefault();
              window.getSelection?.()?.removeAllRanges?.();
            }
            onRowClick(tx, idx, e.shiftKey);
          }}
        >
          <input
            type="checkbox"
            checked={isChecked}
            onChange={() => onCheckboxChange(tx.id, idx)}
            onClick={(e) => {
              e.stopPropagation();
              if (e.shiftKey) {
                window.getSelection?.()?.removeAllRanges?.();
              }
              onCheckboxClick(e.shiftKey);
            }}
            aria-label={`Select ${tx.merchant_name}`}
          />

          <span className="tabular-nums tx-row-hide-sm" style={{ fontSize: 12, color: "var(--text-muted)" }}>
            {tx.posted_date}
          </span>

          <div style={{ minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
              <span className="tx-merchant-text">{tx.merchant_name}</span>
              {tx.is_pending && (
                <span className="badge badge-cloud" style={{ fontSize: 10, padding: "0 5px" }}>
                  Pending
                </span>
              )}
              {tx.notes && !isExpanded && (
                <span className="tx-note-dot" title={tx.notes} aria-label="Has note" />
              )}
              {!isExpanded &&
                tx.tag_ids.length > 0 &&
                tx.tag_ids.slice(0, 2).map((tid) => {
                  const tg = tagById.get(tid);
                  return tg ? (
                    <span key={tid} className="badge chip-shared" style={{ fontSize: 10, padding: "0 5px" }}>
                      {tg.name}
                    </span>
                  ) : null;
                })}
            </div>
            <div className="mono tx-raw-sub">{tx.raw_name}</div>
          </div>

          <div className="tx-cell-cat tx-row-hide-sm">
            {cat ? (
              <span className="badge chip-shared">
                <span
                  className="tx-cat-dot"
                  style={{ background: cat.color || "var(--green)" }}
                  aria-hidden="true"
                />
                {cat.name}
              </span>
            ) : suggested ? (
              <span className="badge badge-local tx-suggestion" title={`Suggested category: ${suggested.name}`}>
                <Icon name="sparkles" size={10} /> Suggested · {suggested.name}
              </span>
            ) : (
              <span className="badge" style={{ color: "var(--text-muted)" }}>
                Uncategorized
              </span>
            )}
            {tx.ai_confidence != null && !tx.user_locked_category && (
              <span className="tabular-nums" style={{ fontSize: 10, color: "var(--text-muted)" }}>
                {Math.round(tx.ai_confidence * 100)}%
              </span>
            )}
          </div>

          <div className="tx-cell-acct tx-row-hide-sm">
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {acct?.name ?? "Account"}
            </span>
            {acct?.visibility === "private" && (
              <span className="badge chip-private" style={{ fontSize: 9, padding: "0 4px" }}>
                Private
              </span>
            )}
          </div>

          <div style={{ textAlign: "right", fontWeight: 500 }}>
            <MoneyCell cents={tx.amount_cents} colorize showSign={tx.amount_cents > 0} />
          </div>

          <button
            type="button"
            className={`btn btn-icon tx-row-hide-sm ${tx.is_reviewed ? "btn-ghost" : ""}`}
            title={
              tx.is_reviewed
                ? "Reviewed"
                : !cat && suggested
                  ? `Confirm ${suggested.name} and mark reviewed (V)`
                  : "Review & Lock (V)"
            }
            onClick={(e) => {
              e.stopPropagation();
              onMarkReviewed(tx);
            }}
          >
            <Icon name="check" size={13} />
          </button>
        </div>

        {isExpanded &&
          categories &&
          tags &&
          categorySelectRef &&
          onCommitMerchant &&
          onCommitNotes &&
          onAssignCategory &&
          onOpenSplit &&
          onToggleTagPicker &&
          onToggleTag &&
          onCreateTagInline &&
          onCreateRule &&
          onDeleteTx && (
            <TransactionDrawer
              tx={tx}
              isFocused={isFocused}
              cat={cat}
              suggested={suggested}
              categories={categories}
              tags={tags}
              tagById={tagById}
              tagPickerOpen={Boolean(tagPickerOpen)}
              creatingRule={Boolean(creatingRule)}
              categorySelectRef={categorySelectRef}
              onCommitMerchant={onCommitMerchant}
              onCommitNotes={onCommitNotes}
              onAssignCategory={onAssignCategory}
              onMarkReviewed={onMarkReviewed}
              onOpenSplit={onOpenSplit}
              onToggleTagPicker={onToggleTagPicker}
              onToggleTag={onToggleTag}
              onCreateTagInline={onCreateTagInline}
              onCreateRule={onCreateRule}
              onDeleteTx={onDeleteTx}
            />
          )}
      </div>
    );
  },
);
