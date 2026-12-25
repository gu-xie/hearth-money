import React, { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../contracts/api";
import type {
  AiStatus,
  Category,
  DraftRuleResponse,
  Rule,
  RuleConditions,
  RuleDirection,
  RuleDryRunResult,
  Transaction,
} from "../../contracts/types";
import { useApp } from "../../state/AppContext";
import {
  bumpDomainEpoch,
  CACHE_KEYS,
  dedupeFetch,
  getCached,
  getDomainEpoch,
  getFreshCached,
  METADATA_CACHE_TTL_MS,
  setCached,
} from "../../state/dataCache";
import { Icon } from "../shared/Icon";
import { formatCents, MoneyCell } from "../shared/MoneyCell";
import { PrivacyBadge } from "../shared/PrivacyBadge";
import { CategoriesManagerSection } from "../settings/CategoriesManagerSection";
import { hasValidAiStatus } from "../settings/AiInferenceConfigSection";

function formatRuleConditions(cond: RuleConditions): string {
  const parts: string[] = [];
  if (cond.merchant_contains) parts.push(`merchant ~ "${cond.merchant_contains}"`);
  if (cond.merchant_regex) parts.push(`merchant /${cond.merchant_regex}/`);
  if (cond.raw_name_contains) parts.push(`raw ~ "${cond.raw_name_contains}"`);
  if (cond.amount_min_cents != null && cond.amount_max_cents != null) {
    parts.push(`${formatCents(cond.amount_min_cents)}–${formatCents(cond.amount_max_cents)}`);
  } else if (cond.amount_min_cents != null) {
    parts.push(`>= ${formatCents(cond.amount_min_cents)}`);
  } else if (cond.amount_max_cents != null) {
    parts.push(`<= ${formatCents(cond.amount_max_cents)}`);
  }
  if (cond.direction && cond.direction !== "any") {
    parts.push(cond.direction);
  }
  return parts.length > 0 ? parts.join(" · ") : "Any transaction";
}

function parseOptionalDollarsToCents(val: string): number | null {
  const trimmed = val.trim();
  if (!trimmed) return null;
  const num = Number.parseFloat(trimmed.replace(/[$,\s]/g, ""));
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round(num * 100);
}

function formatOptionalCentsToDollars(cents: number | null | undefined): string {
  if (cents == null || !Number.isFinite(cents)) return "";
  return (cents / 100).toFixed(2);
}

export const RulesPage: React.FC = () => {
  const {
    refreshTick,
    triggerRefresh,
    pushToast,
    isWritable,
    ruleDraftSeed,
    consumeRuleDraftSeed,
  } = useApp();
  const cachedRules = getCached<Rule[]>(CACHE_KEYS.rules);
  const cachedCategories = getCached<Category[]>(CACHE_KEYS.categories);
  const cachedAiStatus = getCached<AiStatus>(CACHE_KEYS.aiStatus);

  const [rules, setRules] = useState<Rule[]>(() => cachedRules ?? []);
  const [categories, setCategories] = useState<Category[]>(() => cachedCategories ?? []);
  const [aiStatus, setAiStatus] = useState<AiStatus | null>(() => cachedAiStatus ?? null);
  const [exampleMerchants, setExampleMerchants] = useState<string[]>([]);
  const [activeSection, setActiveSection] = useState<"rules" | "categories">("rules");

  // Full deterministic rule builder state (clean empty default — P1-4)
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
  const [ruleName, setRuleName] = useState("");
  const [merchantContains, setMerchantContains] = useState("");
  const [rawNameContains, setRawNameContains] = useState("");
  const [amountMinStr, setAmountMinStr] = useState("");
  const [amountMaxStr, setAmountMaxStr] = useState("");
  const [direction, setDirection] = useState<RuleDirection>("outflow");
  const [renameMerchant, setRenameMerchant] = useState("");
  const [categoryId, setCategoryId] = useState(() => cachedCategories?.[0]?.id ?? "");
  const [markReviewed, setMarkReviewed] = useState(true);
  const [dryRun, setDryRun] = useState<RuleDryRunResult | null>(null);
  const [dryRunLoading, setDryRunLoading] = useState(false);
  const [dryRunError, setDryRunError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [applyingAll, setApplyingAll] = useState(false);
  const [reordering, setReordering] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Plain-English AI Rule Drafter
  const [aiPrompt, setAiPrompt] = useState("");
  const [draftResult, setDraftResult] = useState<DraftRuleResponse | null>(null);
  const [drafting, setDrafting] = useState(false);

  // Consume contextual rule-draft handoffs (e.g. from Ask Hearth citations) — preview only, never auto-saved.
  useEffect(() => {
    if (!ruleDraftSeed) return;
    const prompt = ruleDraftSeed.prompt;
    consumeRuleDraftSeed();
    setActiveSection("rules");
    setAiPrompt(prompt);
    setDrafting(true);
    void (async () => {
      try {
        const res = await api.draftRule(prompt);
        setEditingRuleId(null);
        setDraftResult(res);
        setRuleName(res.rule.name);
        setMerchantContains(res.rule.conditions.merchant_contains ?? "");
        setRawNameContains(res.rule.conditions.raw_name_contains ?? "");
        setAmountMinStr(formatOptionalCentsToDollars(res.rule.conditions.amount_min_cents));
        setAmountMaxStr(formatOptionalCentsToDollars(res.rule.conditions.amount_max_cents));
        setDirection(res.rule.conditions.direction ?? "outflow");
        setRenameMerchant(res.rule.actions.rename_merchant ?? "");
        setCategoryId(res.rule.actions.set_category_id ?? "");
        setMarkReviewed(Boolean(res.rule.actions.mark_reviewed));
      } catch (err) {
        pushToast(err instanceof Error ? err.message : "Failed to draft rule");
      } finally {
        setDrafting(false);
      }
    })();
  }, [ruleDraftSeed, consumeRuleDraftSeed, pushToast]);

  const lastRefreshTickRef = useRef(refreshTick);

  useEffect(() => {
    let cancelled = false;
    const isRefresh = lastRefreshTickRef.current !== refreshTick;
    lastRefreshTickRef.current = refreshTick;
    const startEpoch = getDomainEpoch("rules");
    (async () => {
      try {
        const cachedAllTxs = getCached<Transaction[]>(CACHE_KEYS.transactions("all", ""));
        const freshCats = !isRefresh
          ? getFreshCached<Category[]>(CACHE_KEYS.categories, METADATA_CACHE_TTL_MS)
          : undefined;
        const freshAi = !isRefresh
          ? getFreshCached<AiStatus>(CACHE_KEYS.aiStatus, METADATA_CACHE_TTL_MS)
          : undefined;
        const validFreshAi = freshAi && hasValidAiStatus(freshAi) ? freshAi : undefined;
        const [rs, cats, ai, txs] = await Promise.all([
          api.getRules(),
          freshCats
            ? Promise.resolve(freshCats)
            : dedupeFetch(CACHE_KEYS.categories, () => api.getCategories()),
          validFreshAi
            ? Promise.resolve(validFreshAi)
            : dedupeFetch(CACHE_KEYS.aiStatus, () => api.getAiStatus()),
          cachedAllTxs
            ? Promise.resolve(cachedAllTxs)
            : api.getTransactions({ limit: 100 }),
        ]);
        if (cancelled) return;
        if (getDomainEpoch("rules") === startEpoch) {
          setCached(CACHE_KEYS.rules, rs);
          setRules(rs);
        }
        if (!freshCats) {
          setCached(CACHE_KEYS.categories, cats);
        }
        if (!validFreshAi && hasValidAiStatus(ai)) {
          setCached(CACHE_KEYS.aiStatus, ai);
        }
        setCategories(cats);
        setAiStatus(ai);
        if (cats.length > 0) {
          setCategoryId((prev) => (prev && cats.some((c) => c.id === prev) ? prev : cats[0].id));
        }

        // Derive top distinct merchant examples from real ledger transactions
        const counts = new Map<string, number>();
        for (const tx of txs) {
          if (tx.is_transfer || !tx.merchant_name.trim()) continue;
          counts.set(tx.merchant_name, (counts.get(tx.merchant_name) ?? 0) + 1);
        }
        const top = Array.from(counts.entries())
          .sort((a, b) => b[1] - a[1])
          .slice(0, 5)
          .map(([name]) => name);
        setExampleMerchants(top.length > 0 ? top : ["Whole Foods", "Blue Bottle", "Netflix"]);
      } catch (err) {
        if (!cancelled) {
          pushToast(err instanceof Error ? err.message : "Failed to load rules");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshTick, pushToast]);

  const currentConditions = useMemo<RuleConditions>(() => {
    const cond: RuleConditions = {};
    if (merchantContains.trim()) cond.merchant_contains = merchantContains.trim();
    if (rawNameContains.trim()) cond.raw_name_contains = rawNameContains.trim();
    const minC = parseOptionalDollarsToCents(amountMinStr);
    const maxC = parseOptionalDollarsToCents(amountMaxStr);
    if (minC != null) cond.amount_min_cents = minC;
    if (maxC != null) cond.amount_max_cents = maxC;
    if (direction !== "any") cond.direction = direction;
    return cond;
  }, [merchantContains, rawNameContains, amountMinStr, amountMaxStr, direction]);

  const hasMatchCriteria = Boolean(
    currentConditions.merchant_contains ||
      currentConditions.raw_name_contains ||
      currentConditions.amount_min_cents != null ||
      currentConditions.amount_max_cents != null,
  );

  const amountRangeInvalid =
    currentConditions.amount_min_cents != null &&
    currentConditions.amount_max_cents != null &&
    currentConditions.amount_min_cents > currentConditions.amount_max_cents;

  const hasAction = Boolean(categoryId || renameMerchant.trim() || markReviewed);
  const hasBuilderInput = Boolean(
    editingRuleId ||
      ruleName.trim() ||
      merchantContains.trim() ||
      rawNameContains.trim() ||
      amountMinStr.trim() ||
      amountMaxStr.trim() ||
      renameMerchant.trim(),
  );
  const enabledRuleCount = useMemo(() => rules.filter((r) => r.is_enabled).length, [rules]);

  // Debounced live dry-run preview whenever builder fields change
  useEffect(() => {
    let cancelled = false;
    if (!hasMatchCriteria || amountRangeInvalid) {
      setDryRun({ matched_count: 0, previews: [] });
      setDryRunLoading(false);
      setDryRunError(null);
      return;
    }
    setDryRunLoading(true);
    setDryRunError(null);
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const res = await api.dryRunRule({
            conditions: currentConditions,
            actions: {
              set_category_id: categoryId || null,
              rename_merchant: renameMerchant.trim() || null,
              mark_reviewed: markReviewed,
            },
          });
          if (!cancelled) {
            setDryRun(res);
            setDryRunError(null);
          }
        } catch (err) {
          if (!cancelled) {
            setDryRun(null);
            setDryRunError(err instanceof Error ? err.message : "Failed to run dry-run preview");
          }
        } finally {
          if (!cancelled) setDryRunLoading(false);
        }
      })();
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [hasMatchCriteria, amountRangeInvalid, currentConditions, categoryId, renameMerchant, markReviewed, refreshTick]);

  const catById = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories]);

  const resetBuilder = () => {
    setEditingRuleId(null);
    setRuleName("");
    setMerchantContains("");
    setRawNameContains("");
    setAmountMinStr("");
    setAmountMaxStr("");
    setDirection("outflow");
    setRenameMerchant("");
    setCategoryId(categories[0]?.id ?? "");
    setMarkReviewed(true);
    setDraftResult(null);
  };

  const startEditingRule = (rule: Rule) => {
    setEditingRuleId(rule.id);
    setDraftResult(null);
    setRuleName(rule.name);
    setMerchantContains(rule.conditions.merchant_contains ?? "");
    setRawNameContains(rule.conditions.raw_name_contains ?? "");
    setAmountMinStr(formatOptionalCentsToDollars(rule.conditions.amount_min_cents));
    setAmountMaxStr(formatOptionalCentsToDollars(rule.conditions.amount_max_cents));
    setDirection(rule.conditions.direction ?? "any");
    setCategoryId(rule.actions.set_category_id ?? "");
    setRenameMerchant(rule.actions.rename_merchant ?? "");
    setMarkReviewed(Boolean(rule.actions.mark_reviewed));
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const applyExampleChip = (merchant: string) => {
    setMerchantContains(merchant);
    const catName = catById.get(categoryId)?.name ?? "Category";
    setRuleName(`${merchant} -> ${catName}`);
  };

  const handleSaveRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isWritable) {
      pushToast("Vault is read-only — cannot save rules");
      return;
    }
    if (!hasMatchCriteria) {
      pushToast("Enter at least one match condition (merchant, raw statement, or amount range)");
      return;
    }
    if (amountRangeInvalid) {
      pushToast("Minimum amount cannot exceed maximum amount");
      return;
    }
    if (!hasAction) {
      pushToast("Choose at least one action (category, merchant rename, or auto-review)");
      return;
    }
    const finalName =
      ruleName.trim() ||
      `${merchantContains.trim() || rawNameContains.trim() || "Rule"} -> ${catById.get(categoryId)?.name ?? "Action"}`;
    const actionsPayload = {
      set_category_id: categoryId || null,
      rename_merchant: renameMerchant.trim() || null,
      mark_reviewed: markReviewed,
    };
    setSaving(true);
    try {
      if (editingRuleId) {
        const updated = await api.updateRule(editingRuleId, {
          name: finalName,
          conditions: currentConditions,
          actions: actionsPayload,
        });
        bumpDomainEpoch("rules");
        setRules((prev) => {
          const next = prev.map((r) => (r.id === updated.id ? updated : r));
          setCached(CACHE_KEYS.rules, next);
          return next;
        });
        resetBuilder();
        pushToast(`Updated rule "${finalName}"`);
      } else {
        const nextPriority = rules.reduce((max, r) => Math.max(max, r.priority), 0) + 10;
        const created = await api.createRule({
          name: finalName,
          priority: nextPriority,
          is_enabled: true,
          conditions: currentConditions,
          actions: actionsPayload,
          stop_processing: true,
        });
        bumpDomainEpoch("rules");
        setRules((prev) => {
          const next = [...prev, created].sort((a, b) => a.priority - b.priority);
          setCached(CACHE_KEYS.rules, next);
          return next;
        });
        resetBuilder();
        pushToast(`Saved deterministic rule "${finalName}"`);
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to save rule");
    } finally {
      setSaving(false);
    }
  };

  const handleDraftRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!aiPrompt.trim()) return;
    setDrafting(true);
    try {
      const res = await api.draftRule(aiPrompt.trim());
      setEditingRuleId(null);
      setDraftResult(res);
      setRuleName(res.rule.name);
      setMerchantContains(res.rule.conditions.merchant_contains ?? "");
      setRawNameContains(res.rule.conditions.raw_name_contains ?? "");
      setAmountMinStr(formatOptionalCentsToDollars(res.rule.conditions.amount_min_cents));
      setAmountMaxStr(formatOptionalCentsToDollars(res.rule.conditions.amount_max_cents));
      setDirection(res.rule.conditions.direction ?? "outflow");
      setRenameMerchant(res.rule.actions.rename_merchant ?? "");
      setCategoryId(res.rule.actions.set_category_id ?? "");
      setMarkReviewed(Boolean(res.rule.actions.mark_reviewed));
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to draft rule");
    } finally {
      setDrafting(false);
    }
  };

  const toggleRule = async (rule: Rule) => {
    if (!isWritable) {
      pushToast("Vault is read-only — cannot modify rules");
      return;
    }
    const prevEnabled = rule.is_enabled;
    const nextEnabled = !prevEnabled;
    bumpDomainEpoch("rules");
    setRules((cur) => {
      const updated = cur.map((r) => (r.id === rule.id ? { ...r, is_enabled: nextEnabled } : r));
      setCached(CACHE_KEYS.rules, updated);
      return updated;
    });
    try {
      await api.updateRule(rule.id, { is_enabled: nextEnabled });
    } catch (err) {
      bumpDomainEpoch("rules");
      setRules((cur) => {
        const reverted = cur.map((r) => (r.id === rule.id ? { ...r, is_enabled: prevEnabled } : r));
        setCached(CACHE_KEYS.rules, reverted);
        return reverted;
      });
      pushToast(err instanceof Error ? err.message : "Failed to update rule");
    }
  };

  const moveRule = async (idx: number, delta: -1 | 1) => {
    if (!isWritable) {
      pushToast("Vault is read-only — cannot reorder rules");
      return;
    }
    const targetIdx = idx + delta;
    if (targetIdx < 0 || targetIdx >= rules.length) return;
    const prevRules = rules;
    const next = [...rules];
    const [moved] = next.splice(idx, 1);
    next.splice(targetIdx, 0, moved);
    bumpDomainEpoch("rules");
    setRules(next);
    setCached(CACHE_KEYS.rules, next);
    setReordering(true);
    try {
      const updated = await api.reorderRules(next.map((r) => r.id));
      bumpDomainEpoch("rules");
      setRules(updated);
      setCached(CACHE_KEYS.rules, updated);
      pushToast(`Updated rule priority for "${moved.name}"`);
    } catch (err) {
      bumpDomainEpoch("rules");
      setRules(prevRules);
      setCached(CACHE_KEYS.rules, prevRules);
      pushToast(err instanceof Error ? err.message : "Failed to reorder rules");
    } finally {
      setReordering(false);
    }
  };

  const handleApplyRetroactively = async () => {
    setApplyingAll(true);
    try {
      const res = await api.applyRules();
      triggerRefresh();
      pushToast(
        res.updated_count > 0
          ? `Applied rules retroactively to ${res.updated_count} transactions`
          : "All transactions already match active rules (0 updated)",
        res.updated_count > 0,
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to apply rules");
    } finally {
      setApplyingAll(false);
    }
  };

  const deleteRule = async (id: string) => {
    setDeletingId(id);
    try {
      await api.deleteRule(id);
      bumpDomainEpoch("rules");
      setRules((prev) => {
        const next = prev.filter((r) => r.id !== id);
        setCached(CACHE_KEYS.rules, next);
        return next;
      });
      if (editingRuleId === id) resetBuilder();
      setConfirmDeleteId(null);
      pushToast("Deleted rule");
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to delete rule");
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div className="segmented" role="tablist" aria-label="Rules and Categories sections" style={{ alignSelf: "flex-start" }}>
        <button
          type="button"
          role="tab"
          aria-selected={activeSection === "rules"}
          className={activeSection === "rules" ? "active" : ""}
          onClick={() => setActiveSection("rules")}
        >
          <Icon name="rules" size={13} /> Rules ({rules.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeSection === "categories"}
          className={activeSection === "categories" ? "active" : ""}
          onClick={() => setActiveSection("categories")}
        >
          <Icon name="tag" size={13} /> Categories ({categories.length})
        </button>
      </div>

      {activeSection === "categories" ? (
        <CategoriesManagerSection />
      ) : (
        <>
      {/* Plain-English AI Rule Drafter */}
      <div className="card card-compact">
        <form onSubmit={handleDraftRule} style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <Icon name="sparkles" size={15} />
          <input
            type="text"
            className="input"
            style={{ flex: 1, minWidth: 240 }}
            placeholder='Draft a rule in plain English: "Categorize Stumptown Coffee charges as Coffee & Cafes and auto-review"'
            value={aiPrompt}
            onChange={(e) => setAiPrompt(e.target.value)}
          />
          <PrivacyBadge
            scope={draftResult?.privacy_scope ?? aiStatus?.insights_profile.privacy_scope ?? "on_this_host"}
            host={draftResult?.host ?? aiStatus?.insights_profile.host}
          />
          <button type="submit" className="btn btn-primary" disabled={drafting || !aiPrompt.trim()}>
            {drafting ? "Drafting..." : "Draft Rule"}
          </button>
        </form>
        {draftResult && (
          <div style={{ marginTop: 8, fontSize: 12, color: "var(--text-secondary)" }}>
            Draft loaded into the Rule Builder below — matched{" "}
            <strong className="tabular-nums">{draftResult.dry_run.matched_count}</strong> transactions. AI never saves
            rules without your explicit confirmation.
          </div>
        )}
      </div>

      {/* Rule Builder + Live Dry-Run Preview */}
      <div className="grid-2">
        <div className="card">
          <div className="card-header">
            <h2 className="card-title">
              {editingRuleId ? "Edit Deterministic Rule" : "Deterministic Rule Builder"}
            </h2>
            <span className={`badge ${editingRuleId ? "badge-cloud" : "badge-local"}`}>
              {editingRuleId ? "Editing existing rule" : "Runs before AI"}
            </span>
          </div>

          {exampleMerchants.length > 0 && (
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginBottom: 12 }}>
              <span style={{ fontSize: 11, color: "var(--text-muted)" }}>Quick examples:</span>
              {exampleMerchants.map((m) => (
                <button
                  key={m}
                  type="button"
                  className="filter-chip"
                  style={{ fontFamily: "var(--font-sans)", fontSize: 11 }}
                  onClick={() => applyExampleChip(m)}
                >
                  {m}
                </button>
              ))}
            </div>
          )}

          <form onSubmit={handleSaveRule} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              <span className="section-label">Rule Name</span>
              <input
                type="text"
                className="input"
                placeholder="e.g., Coffee Roasters -> Coffee & Cafes"
                value={ruleName}
                onChange={(e) => setRuleName(e.target.value)}
              />
            </label>

            <div className="grid-2" style={{ gap: 8 }}>
              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                <span className="section-label">If Merchant Contains</span>
                <input
                  type="text"
                  className="input"
                  placeholder="e.g., Blue Bottle"
                  value={merchantContains}
                  onChange={(e) => setMerchantContains(e.target.value)}
                />
              </label>

              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                <span className="section-label">If Raw Statement Contains</span>
                <input
                  type="text"
                  className="input mono"
                  placeholder="e.g., SQ *BLUE BOTTLE"
                  value={rawNameContains}
                  onChange={(e) => setRawNameContains(e.target.value)}
                />
              </label>
            </div>

            <div className="grid-3" style={{ gap: 8 }}>
              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                <span className="section-label">Min Amount ($)</span>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  className="input tabular-nums"
                  placeholder="0.00"
                  value={amountMinStr}
                  onChange={(e) => setAmountMinStr(e.target.value)}
                />
              </label>

              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                <span className="section-label">Max Amount ($)</span>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  className="input tabular-nums"
                  placeholder="Any"
                  value={amountMaxStr}
                  onChange={(e) => setAmountMaxStr(e.target.value)}
                />
              </label>

              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                <span className="section-label">Direction</span>
                <select
                  className="select"
                  value={direction}
                  onChange={(e) => setDirection(e.target.value as RuleDirection)}
                >
                  <option value="outflow">Outflow (−)</option>
                  <option value="inflow">Inflow (+)</option>
                  <option value="any">Any</option>
                </select>
              </label>
            </div>

            <div className="grid-2" style={{ gap: 8 }}>
              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                <span className="section-label">Then Set Category</span>
                <select className="select" value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
                  <option value="">Keep existing category</option>
                  {categories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({c.group_name})
                    </option>
                  ))}
                </select>
              </label>

              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                <span className="section-label">Rename Merchant (Optional)</span>
                <input
                  type="text"
                  className="input"
                  placeholder="Clean display name..."
                  value={renameMerchant}
                  onChange={(e) => setRenameMerchant(e.target.value)}
                />
              </label>
            </div>

            <label style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 12, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={markReviewed}
                onChange={(e) => setMarkReviewed(e.target.checked)}
              />
              <span>Auto-mark matched transactions as reviewed</span>
            </label>

            {amountRangeInvalid && (
              <div style={{ fontSize: 12, color: "var(--red)" }} role="alert">
                Min amount cannot be greater than max amount.
              </div>
            )}

            <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 4 }}>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={!isWritable || saving || !hasMatchCriteria || amountRangeInvalid || !hasAction}
              >
                {saving
                  ? editingRuleId
                    ? "Updating..."
                    : "Saving..."
                  : editingRuleId
                    ? "Update Rule"
                    : "Save Rule"}
              </button>
              {hasBuilderInput && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={resetBuilder}
                  disabled={saving}
                >
                  {editingRuleId ? "Cancel Edit" : "Clear"}
                </button>
              )}
            </div>
          </form>
        </div>

        <div className="card">
          <div className="card-header">
            <h2 className="card-title">Live Dry-Run Preview</h2>
            <span className="badge chip-shared tabular-nums">
              {dryRunLoading ? "Previewing..." : `${dryRun?.matched_count ?? 0} matches`}
            </span>
          </div>
          {!hasMatchCriteria ? (
            <div className="empty-state" style={{ padding: "24px 14px" }}>
              <div className="empty-state-icon">
                <Icon name="rules" size={16} />
              </div>
              <div className="empty-state-title">Enter a match condition to preview</div>
              <div className="empty-state-desc">
                Pick a quick example chip or type a merchant, raw statement text, or amount range to see matching transactions live.
              </div>
            </div>
          ) : dryRunError ? (
            <div style={{ padding: "16px 4px", fontSize: 12, color: "var(--red)" }} role="alert">
              {dryRunError}
            </div>
          ) : (
            <div style={{ maxHeight: 280, overflowY: "auto" }}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Merchant</th>
                    <th>Category</th>
                    <th className="num">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {(dryRun?.previews ?? []).map((p) => {
                    const beforeCat = p.before_category_id ? catById.get(p.before_category_id)?.name ?? p.before_category_id : "Uncategorized";
                    const afterCat = p.after_category_id ? catById.get(p.after_category_id)?.name ?? p.after_category_id : "Uncategorized";
                    const catChanged = p.before_category_id !== p.after_category_id;
                    return (
                      <tr key={p.transaction_id}>
                        <td className="tabular-nums" style={{ color: "var(--text-muted)", fontSize: 12 }}>
                          {p.posted_date}
                        </td>
                        <td>
                          {p.after_merchant}
                          {p.after_merchant !== p.before_merchant && (
                            <span style={{ fontSize: 10, color: "var(--text-muted)", marginLeft: 5 }}>
                              (was {p.before_merchant})
                            </span>
                          )}
                        </td>
                        <td style={{ fontSize: 11 }}>
                          {catChanged ? (
                            <span>
                              <span style={{ color: "var(--text-muted)" }}>{beforeCat}</span>
                              <span style={{ margin: "0 4px", color: "var(--text-muted)" }}>→</span>
                              <span style={{ fontWeight: 600, color: "var(--accent)" }}>{afterCat}</span>
                            </span>
                          ) : (
                            <span style={{ color: "var(--text-muted)" }}>{afterCat}</span>
                          )}
                        </td>
                        <td className="num">
                          <MoneyCell cents={p.amount_cents} />
                        </td>
                      </tr>
                    );
                  })}
                  {!dryRunLoading && (dryRun?.previews.length ?? 0) === 0 && (
                    <tr>
                      <td colSpan={4} style={{ color: "var(--text-muted)", fontSize: 12 }}>
                        No transactions match this condition yet.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
              {dryRun && dryRun.matched_count > dryRun.previews.length && (
                <div style={{ padding: "8px 10px 2px", fontSize: 11, color: "var(--text-muted)" }}>
                  Showing {dryRun.previews.length} of {dryRun.matched_count} matching transactions
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Ordered Rules Table */}
      <div className="card" style={{ padding: 0, overflow: "hidden" }}>
        <div className="card-header" style={{ padding: "14px 16px 10px", marginBottom: 0 }}>
          <div>
            <h2 className="card-title">Ordered Rules ({rules.length})</h2>
            <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
              Evaluated top-to-bottom before AI categorization
            </div>
          </div>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            onClick={() => void handleApplyRetroactively()}
            disabled={!isWritable || applyingAll || enabledRuleCount === 0}
            title={enabledRuleCount === 0 ? "Enable at least one rule to apply retroactively" : undefined}
          >
            <Icon name="check" size={12} />
            {applyingAll ? "Applying..." : "Apply Rules Retroactively"}
          </button>
        </div>

        {rules.length === 0 ? (
          <div style={{ padding: 16 }}>
            <div className="empty-state">
              <div className="empty-state-title">No deterministic rules yet</div>
              <div className="empty-state-desc">
                Create a rule above or draft one in plain English to categorize recurring merchants automatically.
              </div>
            </div>
          </div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table className="data-table">
              <thead>
                <tr>
                  <th>Priority</th>
                  <th>Rule</th>
                  <th>Conditions</th>
                  <th>Action</th>
                  <th>Status</th>
                  <th className="num">Actions</th>
                </tr>
              </thead>
              <tbody>
                {rules.map((r, idx) => (
                  <tr key={r.id}>
                    <td className="mono tabular-nums" style={{ color: "var(--text-muted)", whiteSpace: "nowrap" }}>
                      <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                        <span>#{r.priority}</span>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          style={{ padding: "1px 5px" }}
                          disabled={!isWritable || idx === 0 || reordering}
                          onClick={() => void moveRule(idx, -1)}
                          aria-label={`Move ${r.name} up`}
                          title="Increase priority"
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          style={{ padding: "1px 5px" }}
                          disabled={!isWritable || idx === rules.length - 1 || reordering}
                          onClick={() => void moveRule(idx, 1)}
                          aria-label={`Move ${r.name} down`}
                          title="Decrease priority"
                        >
                          ↓
                        </button>
                      </div>
                    </td>
                    <td style={{ fontWeight: 500 }}>{r.name}</td>
                    <td className="mono" style={{ fontSize: 11, color: "var(--text-secondary)" }}>
                      {formatRuleConditions(r.conditions)}
                    </td>
                    <td>
                      <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                        {r.actions.set_category_id && (
                          <span className="badge chip-shared">
                            {catById.get(r.actions.set_category_id)?.name ?? r.actions.set_category_id}
                          </span>
                        )}
                        {r.actions.rename_merchant && (
                          <span className="badge chip-private">→ {r.actions.rename_merchant}</span>
                        )}
                        {r.actions.mark_reviewed && (
                          <span className="badge badge-local">Auto-review</span>
                        )}
                      </div>
                    </td>
                    <td>
                      <button
                        type="button"
                        className={`badge ${r.is_enabled ? "badge-local" : "chip-shared"}`}
                        style={{ border: "none", cursor: isWritable ? "pointer" : "not-allowed" }}
                        disabled={!isWritable}
                        onClick={() => void toggleRule(r)}
                      >
                        {r.is_enabled ? "Enabled" : "Paused"}
                      </button>
                    </td>
                    <td className="num" style={{ whiteSpace: "nowrap" }}>
                      {confirmDeleteId === r.id ? (
                        <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            disabled={!isWritable || deletingId === r.id}
                            onClick={() => void deleteRule(r.id)}
                          >
                            {deletingId === r.id ? "Deleting..." : "Confirm Delete"}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            disabled={deletingId === r.id}
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            disabled={!isWritable}
                            onClick={() => startEditingRule(r)}
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            disabled={!isWritable}
                            onClick={() => setConfirmDeleteId(r.id)}
                          >
                            Delete
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
        </>
      )}
    </div>
  );
};
