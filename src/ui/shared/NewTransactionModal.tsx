import React, { useEffect, useMemo, useState } from "react";
import { api } from "../../contracts/api";
import type { Account, Category } from "../../contracts/types";
import { useApp } from "../../state/AppContext";
import {
  CACHE_KEYS,
  dedupeFetch,
  getCached,
  invalidateCache,
  markLocalMutation,
  setCached,
} from "../../state/dataCache";
import { Icon } from "./Icon";
import { formatCents } from "./MoneyCell";

function getTodayLocalIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export const NewTransactionModal: React.FC = () => {
  const {
    newTxModalOpen,
    setNewTxModalOpen,
    triggerRefresh,
    pushToast,
    openManualAccountModal,
    privacyBlur,
  } = useApp();

  const [accounts, setAccounts] = useState<Account[]>([]);
  const [hiddenAccountCount, setHiddenAccountCount] = useState(0);
  const [categories, setCategories] = useState<Category[]>([]);
  const [loading, setLoading] = useState(false);

  const [direction, setDirection] = useState<"outflow" | "inflow">("outflow");
  const [accountId, setAccountId] = useState("");
  const [postedDate, setPostedDate] = useState(getTodayLocalIso);
  const [merchantName, setMerchantName] = useState("");
  const [amountStr, setAmountStr] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [notes, setNotes] = useState("");
  const [isReviewed, setIsReviewed] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Reset form cleanly whenever the modal closes (whether via button, backdrop, or Escape).
  useEffect(() => {
    if (!newTxModalOpen) {
      setMerchantName("");
      setAmountStr("");
      setCategoryId("");
      setNotes("");
      setDirection("outflow");
      setIsReviewed(true);
      setError(null);
      return;
    }
    let cancelled = false;
    setError(null);
    setPostedDate(getTodayLocalIso());
    const applyLoaded = (accts: Account[], cats: Category[]) => {
      const active = accts.filter((a) => !a.is_hidden);
      setHiddenAccountCount(accts.length - active.length);
      setAccounts(active);
      setCategories(cats);
      setAccountId((prev) => (prev && active.some((a) => a.id === prev) ? prev : active[0]?.id ?? ""));
    };
    const cachedAccts = getCached<Account[]>(CACHE_KEYS.accounts);
    const cachedCats = getCached<Category[]>(CACHE_KEYS.categories);
    if (cachedAccts && cachedCats) {
      applyLoaded(cachedAccts, cachedCats);
      setLoading(false);
      return;
    }
    setLoading(true);
    (async () => {
      try {
        const [accts, cats] = await Promise.all([
          cachedAccts
            ? Promise.resolve(cachedAccts)
            : dedupeFetch(CACHE_KEYS.accounts, () => api.getAccounts()).then((res) =>
                setCached(CACHE_KEYS.accounts, res),
              ),
          cachedCats
            ? Promise.resolve(cachedCats)
            : dedupeFetch(CACHE_KEYS.categories, () => api.getCategories()).then((res) =>
                setCached(CACHE_KEYS.categories, res),
              ),
        ]);
        if (cancelled) return;
        applyLoaded(accts, cats);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed to load accounts");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [newTxModalOpen]);

  const groupedCategories = useMemo(() => {
    const groups = new Map<string, Category[]>();
    for (const c of categories) {
      const groupName = c.is_transfer ? "Transfers" : c.group_name;
      const list = groups.get(groupName) ?? [];
      list.push(c);
      groups.set(groupName, list);
    }
    return Array.from(groups.entries());
  }, [categories]);

  if (!newTxModalOpen) return null;

  const closeModal = () => {
    if (submitting) return;
    setNewTxModalOpen(false);
  };

  const handleAmountChange = (val: string) => {
    if (val.trim().startsWith("-")) {
      setDirection("outflow");
    } else if (val.trim().startsWith("+")) {
      setDirection("inflow");
    }
    setAmountStr(val);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || loading) return;
    setError(null);

    const trimmedMerchant = merchantName.trim();
    if (!trimmedMerchant) {
      setError("Merchant name is required.");
      return;
    }
    if (!accountId) {
      setError("Please select an account.");
      return;
    }
    const cleaned = amountStr.replace(/[$,\s]/g, "");
    const parsed = Number.parseFloat(cleaned);
    const absCents = Number.isFinite(parsed) ? Math.round(Math.abs(parsed) * 100) : 0;
    if (!Number.isFinite(parsed) || absCents <= 0) {
      setError("Enter a valid amount of at least $0.01.");
      return;
    }

    const amount_cents = direction === "outflow" ? -absCents : absCents;

    setSubmitting(true);
    try {
      await api.createTransaction({
        account_id: accountId,
        posted_date: postedDate || getTodayLocalIso(),
        amount_cents,
        merchant_name: trimmedMerchant,
        category_id: categoryId || null,
        notes: notes.trim(),
        is_reviewed: isReviewed,
      });
      markLocalMutation("transaction_updated");
      invalidateCache(["transactions:", "accounts", "cash-flow:", "spend-pulse:", "net-worth:", "recurring"]);
      setNewTxModalOpen(false);
      triggerRefresh();
      pushToast(
        privacyBlur
          ? `Added ${trimmedMerchant}`
          : `Added ${trimmedMerchant} (${formatCents(amount_cents, { showSign: true })})`,
        true,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create transaction");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="overlay-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="New Transaction"
      data-submitting={submitting ? "true" : undefined}
      onClick={closeModal}
    >
      <div
        className="glass-panel"
        style={{ padding: 18, maxWidth: 460, maxHeight: "82vh", overflowY: "auto" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="card-header" style={{ marginBottom: 14 }}>
          <div>
            <h2 className="card-title">New Manual Transaction</h2>
            <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 2 }}>
              Stored encrypted in SQLCipher · Undoable with Z
            </div>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={closeModal}
            disabled={submitting}
            aria-label="Close new transaction modal"
          >
            <Icon name="x" size={14} />
          </button>
        </div>

        {error && (
          <div className="auth-alert" role="alert" style={{ marginBottom: 12 }}>
            {error}
          </div>
        )}

        {loading ? (
          <div style={{ padding: "24px 0", textAlign: "center", fontSize: 13, color: "var(--text-muted)" }}>
            Loading accounts &amp; categories…
          </div>
        ) : accounts.length === 0 ? (
          <div className="empty-state">
            <div className="empty-state-icon">
              <Icon name="accounts" size={18} />
            </div>
            <div className="empty-state-title">
              {hiddenAccountCount > 0 ? "All accounts are hidden" : "Add an account first"}
            </div>
            <div className="empty-state-desc">
              {hiddenAccountCount > 0
                ? `You have ${hiddenAccountCount} hidden ${hiddenAccountCount === 1 ? "account" : "accounts"}. Unhide one on the Accounts page or create a new manual account.`
                : "Create a manual account or connect a read-only bank feed before logging transactions."}
            </div>
            <div className="empty-state-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => {
                  setNewTxModalOpen(false);
                  openManualAccountModal();
                }}
              >
                <Icon name="plus" size={12} /> Add Manual Account
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)} noValidate style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
              <span className="section-label">Direction</span>
              <div className="segmented" role="group" aria-label="Transaction direction">
                <button
                  type="button"
                  aria-pressed={direction === "outflow"}
                  className={`segmented-btn ${direction === "outflow" ? "active" : ""}`}
                  onClick={() => setDirection("outflow")}
                  disabled={submitting}
                >
                  Outflow (−)
                </button>
                <button
                  type="button"
                  aria-pressed={direction === "inflow"}
                  className={`segmented-btn ${direction === "inflow" ? "active" : ""}`}
                  onClick={() => setDirection("inflow")}
                  disabled={submitting}
                >
                  Inflow (+)
                </button>
              </div>
            </div>

            <div className="grid-2" style={{ gap: 10 }}>
              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                <span className="section-label">Account</span>
                <select
                  className="select"
                  value={accountId}
                  onChange={(e) => setAccountId(e.target.value)}
                  disabled={submitting}
                  required
                >
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name} ({a.institution_name})
                    </option>
                  ))}
                </select>
              </label>

              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                <span className="section-label">Date</span>
                <input
                  type="date"
                  className="input tabular-nums"
                  value={postedDate}
                  onChange={(e) => setPostedDate(e.target.value)}
                  disabled={submitting}
                  required
                />
              </label>
            </div>

            <div className="grid-2" style={{ gap: 10 }}>
              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                <span className="section-label">Merchant</span>
                <input
                  type="text"
                  className="input"
                  placeholder="e.g., Farmers Market"
                  value={merchantName}
                  onChange={(e) => setMerchantName(e.target.value)}
                  disabled={submitting}
                  autoFocus
                  required
                />
              </label>

              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                <span className="section-label">Amount (USD)</span>
                <input
                  type="text"
                  inputMode="decimal"
                  className="input tabular-nums"
                  placeholder="42.50"
                  value={amountStr}
                  onChange={(e) => handleAmountChange(e.target.value)}
                  disabled={submitting}
                  required
                />
              </label>
            </div>

            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              <span className="section-label">Category</span>
              <select
                className="select"
                value={categoryId}
                onChange={(e) => setCategoryId(e.target.value)}
                disabled={submitting}
              >
                <option value="">Uncategorized</option>
                {groupedCategories.map(([group, cats]) => (
                  <optgroup key={group} label={group}>
                    {cats.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </label>

            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              <span className="section-label">Notes (Optional)</span>
              <input
                type="text"
                className="input"
                placeholder="Receipt memo or split context..."
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                disabled={submitting}
              />
            </label>

            <label
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                fontSize: 12,
                color: "var(--text-secondary)",
                cursor: "pointer",
              }}
            >
              <input
                type="checkbox"
                checked={isReviewed}
                onChange={(e) => setIsReviewed(e.target.checked)}
                disabled={submitting}
              />
              <span>Mark as reviewed immediately</span>
            </label>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
              <button type="button" className="btn" onClick={closeModal} disabled={submitting}>
                Cancel
              </button>
              <button type="submit" className="btn btn-primary" disabled={submitting}>
                {submitting ? "Adding..." : "Add Transaction"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
