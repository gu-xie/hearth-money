import React, { useEffect, useMemo, useRef, useState } from "react";
import type { Account, Category, Tag, Transaction } from "../../contracts/types";
import { Icon } from "../shared/Icon";
import { MoneyCell } from "../shared/MoneyCell";
import {
  applyDatePreset,
  buildActiveFilterChips,
  detectDatePreset,
  EMPTY_LEDGER_FILTER_STATE,
  formatDateFilterLabel,
  isValidFilterAmount,
  parseLedgerFilterQuery,
  serializeLedgerFilterState,
  type DatePresetId,
  type FilterFacetId,
  type LedgerFilterState,
  type LedgerSortOrder,
} from "./filterQuery";

function sanitizeDecimalDraft(raw: string): string {
  const cleaned = raw.replace(/[^0-9.]/g, "");
  const dotIdx = cleaned.indexOf(".");
  if (dotIdx === -1) return cleaned;
  return `${cleaned.slice(0, dotIdx + 1)}${cleaned.slice(dotIdx + 1).replace(/\./g, "")}`;
}

const LIABILITY_TYPES = new Set(["credit", "loan", "mortgage"]);

const DATE_PRESETS: Array<{ id: Exclude<DatePresetId, "month" | "custom">; label: string }> = [
  { id: "all", label: "All Dates" },
  { id: "this_month", label: "This Month" },
  { id: "last_month", label: "Last Month" },
  { id: "30d", label: "Last 30 Days" },
  { id: "90d", label: "Last 90 Days" },
  { id: "ytd", label: "Year to Date" },
];

const AMOUNT_PRESETS: Array<{ label: string; min: string; max: string; minStrict?: boolean; maxStrict?: boolean }> = [
  { label: "Under $25", min: "", max: "25", maxStrict: true },
  { label: "$25 – $100", min: "25", max: "100" },
  { label: "Over $100", min: "100", max: "", minStrict: true },
  { label: "Over $500", min: "500", max: "", minStrict: true },
];

const SORT_OPTIONS: Array<{ value: LedgerSortOrder; label: string }> = [
  { value: "date_desc", label: "Newest first" },
  { value: "date_asc", label: "Oldest first" },
  { value: "amount_desc", label: "Largest amount" },
  { value: "amount_asc", label: "Smallest amount" },
  { value: "merchant_asc", label: "Merchant A–Z" },
];

export interface LedgerFilterBarProps {
  filterMode: "triage" | "all";
  onFilterModeChange: (mode: "triage" | "all") => void;
  search: string;
  onSearchChange: (next: string, immediate?: boolean) => void;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  sortOrder: LedgerSortOrder;
  onSortOrderChange: (next: LedgerSortOrder) => void;
  accounts: Account[];
  categories: Category[];
  tags: Tag[];
  transactions: Transaction[];
  selectedIds: Set<string>;
  isWritable: boolean;
  onBulkReview: () => void;
  onBulkCategorize: (categoryId: string | null) => void;
  onSelectAll?: () => void;
  onClearSelection: () => void;
  openPopover: FilterFacetId | null;
  onOpenPopoverChange: (next: FilterFacetId | null) => void;
}

function toggleCI(list: string[], value: string): string[] {
  const lower = value.toLowerCase();
  if (list.some((item) => item.toLowerCase() === lower)) {
    return list.filter((item) => item.toLowerCase() !== lower);
  }
  return [...list, value];
}

function hasCI(list: string[], value: string): boolean {
  const lower = value.toLowerCase();
  return list.some((item) => item.toLowerCase() === lower);
}

export const LedgerFilterBar: React.FC<LedgerFilterBarProps> = React.memo(({
  filterMode,
  onFilterModeChange,
  search,
  onSearchChange,
  searchInputRef,
  sortOrder,
  onSortOrderChange,
  accounts,
  categories,
  tags,
  transactions,
  selectedIds,
  isWritable,
  onBulkReview,
  onBulkCategorize,
  onSelectAll,
  onClearSelection,
  openPopover,
  onOpenPopoverChange,
}) => {
  const activeAnchorRef = useRef<HTMLDivElement | null>(null);
  const triggerRefs = useRef<Partial<Record<FilterFacetId, HTMLButtonElement | null>>>({});
  const prevOpenPopoverRef = useRef<FilterFacetId | null>(null);
  const [accountQuery, setAccountQuery] = useState("");
  const [accountMatchMode, setAccountMatchMode] = useState<"include" | "exclude">("include");
  const [categoryQuery, setCategoryQuery] = useState("");
  const [categoryMatchMode, setCategoryMatchMode] = useState<"include" | "exclude">("include");
  const [tagMatchMode, setTagMatchMode] = useState<"include" | "exclude">("include");

  const parsed = useMemo(() => parseLedgerFilterQuery(search), [search]);
  const [minAmountDraft, setMinAmountDraft] = useState(parsed.minAmount);
  const [maxAmountDraft, setMaxAmountDraft] = useState(parsed.maxAmount);
  const activeChips = useMemo(() => buildActiveFilterChips(parsed), [parsed]);
  const activeDatePreset = useMemo(() => detectDatePreset(parsed), [parsed]);
  const dateLabel = useMemo(() => formatDateFilterLabel(parsed), [parsed]);

  // Keep local decimal drafts synchronized when parsed query changes externally (presets, clear, typing in main search)
  useEffect(() => {
    setMinAmountDraft(parsed.minAmount);
  }, [parsed.minAmount]);
  useEffect(() => {
    setMaxAmountDraft(parsed.maxAmount);
  }, [parsed.maxAmount]);

  const commitState = (next: LedgerFilterState) => {
    const serialized = serializeLedgerFilterState(next);
    onSearchChange(serialized, true);
  };

  const updateState = (updater: (cur: LedgerFilterState) => LedgerFilterState) => {
    commitState(updater(parsed));
  };

  // Close open facet popover on outside click (scoped strictly to the active popover anchor)
  useEffect(() => {
    if (!openPopover) return;
    const onMouseDown = (e: MouseEvent) => {
      if (activeAnchorRef.current && !activeAnchorRef.current.contains(e.target as Node)) {
        onOpenPopoverChange(null);
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    return () => document.removeEventListener("mousedown", onMouseDown);
  }, [openPopover, onOpenPopoverChange]);

  // Return focus to the trigger button when a popover closes via Escape
  useEffect(() => {
    const prev = prevOpenPopoverRef.current;
    prevOpenPopoverRef.current = openPopover;
    if (prev && !openPopover) {
      const activeEl = document.activeElement;
      if (!activeEl || activeEl === document.body) {
        triggerRefs.current[prev]?.focus();
      }
    }
  }, [openPopover]);

  // Reset popover-local search when switching popovers
  useEffect(() => {
    if (openPopover === "account") setAccountQuery("");
    if (openPopover === "category") setCategoryQuery("");
  }, [openPopover]);

  const togglePopover = (facet: FilterFacetId) => {
    onOpenPopoverChange(openPopover === facet ? null : facet);
  };

  const assetAccounts = useMemo(() => {
    const q = accountQuery.trim().toLowerCase();
    return accounts.filter(
      (a) =>
        !LIABILITY_TYPES.has(a.account_type) &&
        (!q ||
          a.name.toLowerCase().includes(q) ||
          a.institution_name.toLowerCase().includes(q)),
    );
  }, [accounts, accountQuery]);

  const liabilityAccounts = useMemo(() => {
    const q = accountQuery.trim().toLowerCase();
    return accounts.filter(
      (a) =>
        LIABILITY_TYPES.has(a.account_type) &&
        (!q ||
          a.name.toLowerCase().includes(q) ||
          a.institution_name.toLowerCase().includes(q)),
    );
  }, [accounts, accountQuery]);

  const groupedCategories = useMemo(() => {
    const q = categoryQuery.trim().toLowerCase();
    const map = new Map<string, Category[]>();
    for (const c of categories) {
      if (q && !c.name.toLowerCase().includes(q) && !c.group_name.toLowerCase().includes(q)) {
        continue;
      }
      const list = map.get(c.group_name) ?? [];
      list.push(c);
      map.set(c.group_name, list);
    }
    return Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [categories, categoryQuery]);

  // Facet active counts
  const dateActive = Boolean(dateLabel);
  const accountCount = parsed.accounts.length + parsed.excludeAccounts.length;
  const categoryCount =
    parsed.categories.length +
    parsed.excludeCategories.length +
    (parsed.categoryStatus !== "all" ? 1 : 0);
  const amountCount =
    (parsed.direction !== "all" ? 1 : 0) +
    (isValidFilterAmount(parsed.minAmount) || isValidFilterAmount(parsed.maxAmount) ? 1 : 0);
  const statusCount =
    (parsed.reviewStatus !== "all" ? 1 : 0) +
    (parsed.postedStatus !== "all" ? 1 : 0) +
    (parsed.transferMode !== "all" ? 1 : 0) +
    (parsed.notesFilter !== "all" ? 1 : 0) +
    (parsed.splitFilter !== "all" ? 1 : 0) +
    (parsed.monarchOnly ? 1 : 0) +
    (parsed.showHidden ? 1 : 0);
  const tagCount = parsed.tags.length + parsed.excludeTags.length;

  const minAmtNum = isValidFilterAmount(minAmountDraft) ? Number(minAmountDraft) : NaN;
  const maxAmtNum = isValidFilterAmount(maxAmountDraft) ? Number(maxAmountDraft) : NaN;
  const amountRangeInvalid =
    Number.isFinite(minAmtNum) &&
    Number.isFinite(maxAmtNum) &&
    (minAmtNum > maxAmtNum ||
      (minAmtNum === maxAmtNum && (parsed.minAmountStrict || parsed.maxAmountStrict)));

  const hasAnyFilter = Boolean(search.trim()) || sortOrder !== "date_desc";

  // Live filtered totals summary
  const summary = useMemo(() => {
    let outflows = 0;
    let inflows = 0;
    let net = 0;
    for (const tx of transactions) {
      net += tx.amount_cents;
      if (tx.amount_cents < 0) outflows += tx.amount_cents;
      else if (tx.amount_cents > 0) inflows += tx.amount_cents;
    }
    return { count: transactions.length, outflows, inflows, net };
  }, [transactions]);

  const selectedSummary = useMemo(() => {
    if (selectedIds.size === 0) return { totalCents: 0, hasUnreviewed: false };
    let totalCents = 0;
    let hasUnreviewed = false;
    for (const t of transactions) {
      if (selectedIds.has(t.id)) {
        totalCents += t.amount_cents;
        if (!t.is_reviewed) hasUnreviewed = true;
      }
    }
    return { totalCents, hasUnreviewed };
  }, [transactions, selectedIds]);

  const handleResetAll = () => {
    commitState(EMPTY_LEDGER_FILTER_STATE);
    onSortOrderChange("date_desc");
    onOpenPopoverChange(null);
  };

  const handleToggleAccount = (acctName: string) => {
    updateState((cur) => {
      if (accountMatchMode === "include") {
        const nextInc = toggleCI(cur.accounts, acctName);
        const nextExc = cur.excludeAccounts.filter(
          (a) => a.toLowerCase() !== acctName.toLowerCase(),
        );
        return { ...cur, accounts: nextInc, excludeAccounts: nextExc };
      }
      const nextExc = toggleCI(cur.excludeAccounts, acctName);
      const nextInc = cur.accounts.filter((a) => a.toLowerCase() !== acctName.toLowerCase());
      return { ...cur, accounts: nextInc, excludeAccounts: nextExc };
    });
  };

  const handleToggleCategory = (catName: string) => {
    updateState((cur) => {
      if (categoryMatchMode === "include") {
        const nextInc = toggleCI(cur.categories, catName);
        const nextExc = cur.excludeCategories.filter(
          (c) => c.toLowerCase() !== catName.toLowerCase(),
        );
        return { ...cur, categories: nextInc, excludeCategories: nextExc };
      }
      const nextExc = toggleCI(cur.excludeCategories, catName);
      const nextInc = cur.categories.filter((c) => c.toLowerCase() !== catName.toLowerCase());
      return { ...cur, categories: nextInc, excludeCategories: nextExc };
    });
  };

  const handleToggleTag = (tagName: string) => {
    updateState((cur) => {
      if (tagMatchMode === "include") {
        const nextInc = toggleCI(cur.tags, tagName);
        const nextExc = cur.excludeTags.filter((t) => t.toLowerCase() !== tagName.toLowerCase());
        return { ...cur, tags: nextInc, excludeTags: nextExc };
      }
      const nextExc = toggleCI(cur.excludeTags, tagName);
      const nextInc = cur.tags.filter((t) => t.toLowerCase() !== tagName.toLowerCase());
      return { ...cur, tags: nextInc, excludeTags: nextExc };
    });
  };

  return (
    <div className="ledger-filter-shell" data-testid="ledger-filter-bar">
      {/* Row 1: Mode Switcher + Search Input + Sort + Bulk Actions */}
      <div className="ledger-filter-row-primary">
        <div className="segmented" role="tablist" aria-label="Ledger filter">
          <button
            type="button"
            role="tab"
            aria-selected={filterMode === "triage"}
            className={`segmented-btn ${filterMode === "triage" ? "active" : ""}`}
            onClick={() => onFilterModeChange("triage")}
          >
            Triage Inbox
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filterMode === "all"}
            className={`segmented-btn ${filterMode === "all" ? "active" : ""}`}
            onClick={() => onFilterModeChange("all")}
          >
            All Transactions
          </button>
        </div>

        <div className="ledger-search-wrap">
          <span className="ledger-search-icon" aria-hidden="true">
            <Icon name="search" size={14} />
          </span>
          <input
            ref={searchInputRef}
            type="text"
            className="input ledger-search-input"
            placeholder="Search or filter: merchant, notes, category:dining, amount:>50"
            value={search}
            onChange={(e) => onSearchChange(e.target.value, false)}
          />
          {search ? (
            <button
              type="button"
              className="ledger-search-clear"
              aria-label="Clear search and filters"
              onClick={() => onSearchChange("", true)}
            >
              <Icon name="x" size={12} />
            </button>
          ) : (
            <kbd className="ledger-search-kbd" aria-hidden="true">
              /
            </kbd>
          )}
        </div>

        <label className="ledger-sort-wrap">
          <span className="sr-only">Sort transactions</span>
          <select
            className="select ledger-sort-select"
            aria-label="Sort transactions"
            value={sortOrder}
            onChange={(e) => onSortOrderChange(e.target.value as LedgerSortOrder)}
          >
            {SORT_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                Sort: {opt.label}
              </option>
            ))}
          </select>
        </label>

        {selectedIds.size > 0 && (
            <div className="ledger-bulk-group">
              {selectedSummary.hasUnreviewed && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={!isWritable}
                  onClick={onBulkReview}
                >
                  <Icon name="check" size={12} /> Review {selectedIds.size} selected ·{" "}
                  <MoneyCell cents={selectedSummary.totalCents} />
                </button>
              )}
              <select
                className="select"
                style={{ height: 30, fontSize: 12, padding: "2px 8px" }}
                aria-label="Bulk assign category"
                disabled={!isWritable}
                value=""
                onChange={(e) => {
                  if (e.target.value) {
                    onBulkCategorize(e.target.value === "__clear__" ? null : e.target.value);
                  }
                }}
              >
                <option value="">Categorize ({selectedIds.size})…</option>
                <option value="__clear__">Uncategorized</option>
                {categories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
              {onSelectAll && selectedIds.size < transactions.length && (
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={onSelectAll}
                >
                  Select all ({transactions.length})
                </button>
              )}
              <button type="button" className="btn btn-sm btn-ghost" onClick={onClearSelection}>
                Clear
              </button>
            </div>
        )}
      </div>

      {/* Row 2: Facet Filter Controls + Quick 1-Click Toggles */}
      <div className="ledger-facet-strip" role="group" aria-label="Transaction filters">
        {/* Date Facet */}
        <div
          ref={openPopover === "date" ? activeAnchorRef : undefined}
          className="filter-popover-anchor"
        >
          <button
            ref={(el) => {
              triggerRefs.current.date = el;
            }}
            type="button"
            className={`facet-trigger ${dateActive ? "active" : ""} ${openPopover === "date" ? "open" : ""}`}
            aria-expanded={openPopover === "date"}
            aria-haspopup="dialog"
            onClick={() => togglePopover("date")}
          >
            <Icon name="calendar" size={13} />
            <span>{dateLabel ?? "Date"}</span>
            <Icon name="chevron-down" size={11} />
          </button>

          {openPopover === "date" && (
            <div
              className="filter-popover"
              role="dialog"
              aria-label="Filter by date"
              data-testid="filter-popover-date"
            >
              <div className="filter-popover-head">
                <span className="section-label">Date Range</span>
                {dateActive && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ fontSize: 11, padding: "2px 6px" }}
                    onClick={() =>
                      updateState((s) => ({ ...s, month: "", afterDate: "", beforeDate: "" }))
                    }
                  >
                    Clear
                  </button>
                )}
              </div>

              <div className="filter-preset-grid">
                {DATE_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className={`filter-pill-opt ${activeDatePreset === preset.id ? "active" : ""}`}
                    aria-pressed={activeDatePreset === preset.id}
                    onClick={() => updateState((s) => applyDatePreset(s, preset.id))}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>

              <div className="filter-popover-divider" />

              <label className="filter-field">
                <span className="section-label">Specific Month</span>
                <input
                  type="month"
                  className="input"
                  aria-label="Filter by month"
                  value={parsed.month}
                  onChange={(e) => {
                    const ym = e.target.value;
                    updateState((s) => ({
                      ...s,
                      month: ym,
                      afterDate: "",
                      beforeDate: "",
                    }));
                  }}
                />
              </label>

              <div className="filter-range-pair">
                <label className="filter-field">
                  <span className="section-label">From</span>
                  <input
                    type="date"
                    className="input"
                    aria-label="Start date"
                    value={parsed.afterDate}
                    onChange={(e) => {
                      const nextAfter = e.target.value;
                      updateState((s) => ({
                        ...s,
                        month: "",
                        afterDate: nextAfter,
                        beforeDate:
                          nextAfter && s.beforeDate && nextAfter > s.beforeDate
                            ? nextAfter
                            : s.beforeDate,
                      }));
                    }}
                  />
                </label>
                <label className="filter-field">
                  <span className="section-label">To</span>
                  <input
                    type="date"
                    className="input"
                    aria-label="End date"
                    value={parsed.beforeDate}
                    onChange={(e) => {
                      const nextBefore = e.target.value;
                      updateState((s) => ({
                        ...s,
                        month: "",
                        beforeDate: nextBefore,
                        afterDate:
                          nextBefore && s.afterDate && nextBefore < s.afterDate
                            ? nextBefore
                            : s.afterDate,
                      }));
                    }}
                  />
                </label>
              </div>
            </div>
          )}
        </div>

        {/* Account Facet */}
        <div
          ref={openPopover === "account" ? activeAnchorRef : undefined}
          className="filter-popover-anchor"
        >
          <button
            ref={(el) => {
              triggerRefs.current.account = el;
            }}
            type="button"
            className={`facet-trigger ${accountCount > 0 ? "active" : ""} ${openPopover === "account" ? "open" : ""}`}
            aria-expanded={openPopover === "account"}
            aria-haspopup="dialog"
            onClick={() => togglePopover("account")}
          >
            <Icon name="wallet" size={13} />
            <span>Account</span>
            {accountCount > 0 && <span className="facet-count tabular-nums">{accountCount}</span>}
            <Icon name="chevron-down" size={11} />
          </button>

          {openPopover === "account" && (
            <div
              className="filter-popover filter-popover-wide"
              role="dialog"
              aria-label="Filter by account"
              data-testid="filter-popover-account"
            >
              <div className="filter-popover-head">
                <div className="segmented" role="group" aria-label="Account match mode">
                  <button
                    type="button"
                    className={`segmented-btn ${accountMatchMode === "include" ? "active" : ""}`}
                    aria-pressed={accountMatchMode === "include"}
                    onClick={() => setAccountMatchMode("include")}
                  >
                    Include
                  </button>
                  <button
                    type="button"
                    className={`segmented-btn ${accountMatchMode === "exclude" ? "active" : ""}`}
                    aria-pressed={accountMatchMode === "exclude"}
                    onClick={() => setAccountMatchMode("exclude")}
                  >
                    Exclude
                  </button>
                </div>
                {accountCount > 0 && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ fontSize: 11, padding: "2px 6px" }}
                    onClick={() =>
                      updateState((s) => ({ ...s, accounts: [], excludeAccounts: [] }))
                    }
                  >
                    Clear
                  </button>
                )}
              </div>

              <input
                type="text"
                className="input filter-popover-search"
                placeholder="Search accounts..."
                aria-label="Search accounts"
                value={accountQuery}
                onChange={(e) => setAccountQuery(e.target.value)}
              />

              <div className="filter-check-list">
                {assetAccounts.length > 0 && (
                  <>
                    <div className="filter-group-heading">Assets &amp; Banking</div>
                    {assetAccounts.map((a) => {
                      const included = hasCI(parsed.accounts, a.name);
                      const excluded = hasCI(parsed.excludeAccounts, a.name);
                      const checked = accountMatchMode === "include" ? included : excluded;
                      return (
                        <label
                          key={a.id}
                          className={`filter-check-row ${included ? "is-included" : excluded ? "is-excluded" : ""}`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => handleToggleAccount(a.name)}
                          />
                          <span className="filter-check-main">
                            <span className="filter-check-name">{a.name}</span>
                            <span className="filter-check-sub">
                              {a.institution_name}
                              {a.mask ? ` · ••${a.mask}` : ""}
                            </span>
                          </span>
                          {excluded && <span className="filter-excl-tag">Excl.</span>}
                        </label>
                      );
                    })}
                  </>
                )}

                {liabilityAccounts.length > 0 && (
                  <>
                    <div className="filter-group-heading">Credit &amp; Loans</div>
                    {liabilityAccounts.map((a) => {
                      const included = hasCI(parsed.accounts, a.name);
                      const excluded = hasCI(parsed.excludeAccounts, a.name);
                      const checked = accountMatchMode === "include" ? included : excluded;
                      return (
                        <label
                          key={a.id}
                          className={`filter-check-row ${included ? "is-included" : excluded ? "is-excluded" : ""}`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => handleToggleAccount(a.name)}
                          />
                          <span className="filter-check-main">
                            <span className="filter-check-name">{a.name}</span>
                            <span className="filter-check-sub">
                              {a.institution_name}
                              {a.mask ? ` · ••${a.mask}` : ""}
                            </span>
                          </span>
                          {excluded && <span className="filter-excl-tag">Excl.</span>}
                        </label>
                      );
                    })}
                  </>
                )}

                {assetAccounts.length === 0 && liabilityAccounts.length === 0 && (
                  <div className="filter-empty-note">No matching accounts.</div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Category Facet */}
        <div
          ref={openPopover === "category" ? activeAnchorRef : undefined}
          className="filter-popover-anchor"
        >
          <button
            ref={(el) => {
              triggerRefs.current.category = el;
            }}
            type="button"
            className={`facet-trigger ${categoryCount > 0 ? "active" : ""} ${openPopover === "category" ? "open" : ""}`}
            aria-expanded={openPopover === "category"}
            aria-haspopup="dialog"
            onClick={() => togglePopover("category")}
          >
            <Icon name="filter" size={13} />
            <span>Category</span>
            {categoryCount > 0 && <span className="facet-count tabular-nums">{categoryCount}</span>}
            <Icon name="chevron-down" size={11} />
          </button>

          {openPopover === "category" && (
            <div
              className="filter-popover filter-popover-wide"
              role="dialog"
              aria-label="Filter by category"
              data-testid="filter-popover-category"
            >
              <div className="filter-popover-head">
                <div className="segmented" role="group" aria-label="Category match mode">
                  <button
                    type="button"
                    className={`segmented-btn ${categoryMatchMode === "include" ? "active" : ""}`}
                    aria-pressed={categoryMatchMode === "include"}
                    onClick={() => setCategoryMatchMode("include")}
                  >
                    Include
                  </button>
                  <button
                    type="button"
                    className={`segmented-btn ${categoryMatchMode === "exclude" ? "active" : ""}`}
                    aria-pressed={categoryMatchMode === "exclude"}
                    onClick={() => setCategoryMatchMode("exclude")}
                  >
                    Exclude
                  </button>
                </div>
                {categoryCount > 0 && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ fontSize: 11, padding: "2px 6px" }}
                    onClick={() =>
                      updateState((s) => ({
                        ...s,
                        categories: [],
                        excludeCategories: [],
                        categoryStatus: "all",
                      }))
                    }
                  >
                    Clear
                  </button>
                )}
              </div>

              <div className="filter-inline-pills" role="group" aria-label="Category assignment status">
                {(
                  [
                    ["all", "All"],
                    ["uncategorized", "Uncategorized"],
                    ["categorized", "Categorized"],
                  ] as const
                ).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    className={`filter-pill-opt ${parsed.categoryStatus === val ? "active" : ""}`}
                    aria-pressed={parsed.categoryStatus === val}
                    onClick={() => updateState((s) => ({ ...s, categoryStatus: val }))}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <input
                type="text"
                className="input filter-popover-search"
                placeholder="Search categories or groups..."
                aria-label="Search categories"
                value={categoryQuery}
                onChange={(e) => setCategoryQuery(e.target.value)}
              />

              <div className="filter-check-list">
                {!categoryQuery.trim() && (
                  <label
                    className={`filter-check-row ${
                      hasCI(parsed.categories, "Uncategorized")
                        ? "is-included"
                        : hasCI(parsed.excludeCategories, "Uncategorized")
                          ? "is-excluded"
                          : ""
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={
                        categoryMatchMode === "include"
                          ? hasCI(parsed.categories, "Uncategorized")
                          : hasCI(parsed.excludeCategories, "Uncategorized")
                      }
                      onChange={() => handleToggleCategory("Uncategorized")}
                    />
                    <span className="filter-cat-dot" style={{ background: "var(--text-faint)" }} />
                    <span className="filter-check-name">Uncategorized</span>
                    {hasCI(parsed.excludeCategories, "Uncategorized") && (
                      <span className="filter-excl-tag">Excl.</span>
                    )}
                  </label>
                )}

                {groupedCategories.map(([groupName, cats]) => (
                  <React.Fragment key={groupName}>
                    <div className="filter-group-heading">{groupName}</div>
                    {cats.map((c) => {
                      const included = hasCI(parsed.categories, c.name);
                      const excluded = hasCI(parsed.excludeCategories, c.name);
                      const checked = categoryMatchMode === "include" ? included : excluded;
                      return (
                        <label
                          key={c.id}
                          className={`filter-check-row ${included ? "is-included" : excluded ? "is-excluded" : ""}`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => handleToggleCategory(c.name)}
                          />
                          <span
                            className="filter-cat-dot"
                            style={{ background: c.color || "var(--accent)" }}
                          />
                          <span className="filter-check-name">{c.name}</span>
                          {excluded && <span className="filter-excl-tag">Excl.</span>}
                        </label>
                      );
                    })}
                  </React.Fragment>
                ))}

                {groupedCategories.length === 0 && (
                  <div className="filter-empty-note">No matching categories.</div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Amount & Cashflow Facet */}
        <div
          ref={openPopover === "amount" ? activeAnchorRef : undefined}
          className="filter-popover-anchor"
        >
          <button
            ref={(el) => {
              triggerRefs.current.amount = el;
            }}
            type="button"
            className={`facet-trigger ${amountCount > 0 ? "active" : ""} ${openPopover === "amount" ? "open" : ""}`}
            aria-expanded={openPopover === "amount"}
            aria-haspopup="dialog"
            onClick={() => togglePopover("amount")}
          >
            <Icon name="trending-up" size={13} />
            <span>Amount</span>
            {amountCount > 0 && <span className="facet-count tabular-nums">{amountCount}</span>}
            <Icon name="chevron-down" size={11} />
          </button>

          {openPopover === "amount" && (
            <div
              className="filter-popover"
              role="dialog"
              aria-label="Filter by amount and cashflow"
              data-testid="filter-popover-amount"
            >
              <div className="filter-popover-head">
                <span className="section-label">Cashflow &amp; Amount</span>
                {amountCount > 0 && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ fontSize: 11, padding: "2px 6px" }}
                    onClick={() =>
                      updateState((s) => ({
                        ...s,
                        direction: "all",
                        minAmount: "",
                        maxAmount: "",
                        minAmountStrict: false,
                        maxAmountStrict: false,
                      }))
                    }
                  >
                    Clear
                  </button>
                )}
              </div>

              <div className="filter-inline-pills" role="group" aria-label="Cashflow direction">
                {(
                  [
                    ["all", "All"],
                    ["outflow", "Outflows (−)"],
                    ["inflow", "Inflows (+)"],
                  ] as const
                ).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    className={`filter-pill-opt ${parsed.direction === val ? "active" : ""}`}
                    aria-pressed={parsed.direction === val}
                    onClick={() => updateState((s) => ({ ...s, direction: val }))}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className="filter-range-pair">
                <label className="filter-field">
                  <span className="section-label">Min ($)</span>
                  <input
                    type="text"
                    inputMode="decimal"
                    className="input tabular-nums"
                    placeholder="0.00"
                    aria-label="Minimum amount"
                    value={minAmountDraft}
                    onChange={(e) => {
                      const nextDraft = sanitizeDecimalDraft(e.target.value);
                      setMinAmountDraft(nextDraft);
                      if (nextDraft === "" || isValidFilterAmount(nextDraft)) {
                        updateState((s) => ({
                          ...s,
                          minAmount: nextDraft,
                          minAmountStrict: false,
                        }));
                      }
                    }}
                  />
                </label>
                <label className="filter-field">
                  <span className="section-label">Max ($)</span>
                  <input
                    type="text"
                    inputMode="decimal"
                    className="input tabular-nums"
                    placeholder="Any"
                    aria-label="Maximum amount"
                    value={maxAmountDraft}
                    onChange={(e) => {
                      const nextDraft = sanitizeDecimalDraft(e.target.value);
                      setMaxAmountDraft(nextDraft);
                      if (nextDraft === "" || isValidFilterAmount(nextDraft)) {
                        updateState((s) => ({
                          ...s,
                          maxAmount: nextDraft,
                          maxAmountStrict: false,
                        }));
                      }
                    }}
                  />
                </label>
              </div>

              {amountRangeInvalid && (
                <div style={{ fontSize: 11, color: "var(--red)" }} role="alert">
                  Min amount exceeds max amount.
                </div>
              )}

              <div className="filter-preset-grid">
                {AMOUNT_PRESETS.map((p) => {
                  const isActive =
                    parsed.minAmount === p.min &&
                    parsed.maxAmount === p.max &&
                    parsed.minAmountStrict === Boolean(p.minStrict) &&
                    parsed.maxAmountStrict === Boolean(p.maxStrict);
                  return (
                    <button
                      key={p.label}
                      type="button"
                      className={`filter-pill-opt ${isActive ? "active" : ""}`}
                      aria-pressed={isActive}
                      onClick={() =>
                        updateState((s) =>
                          isActive
                            ? {
                                ...s,
                                minAmount: "",
                                maxAmount: "",
                                minAmountStrict: false,
                                maxAmountStrict: false,
                              }
                            : {
                                ...s,
                                minAmount: p.min,
                                maxAmount: p.max,
                                minAmountStrict: Boolean(p.minStrict),
                                maxAmountStrict: Boolean(p.maxStrict),
                              },
                        )
                      }
                    >
                      {p.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Status & Flags Facet */}
        <div
          ref={openPopover === "status" ? activeAnchorRef : undefined}
          className="filter-popover-anchor"
        >
          <button
            ref={(el) => {
              triggerRefs.current.status = el;
            }}
            type="button"
            className={`facet-trigger ${statusCount > 0 ? "active" : ""} ${openPopover === "status" ? "open" : ""}`}
            aria-expanded={openPopover === "status"}
            aria-haspopup="dialog"
            onClick={() => togglePopover("status")}
          >
            <Icon name="list" size={13} />
            <span>Status</span>
            {statusCount > 0 && <span className="facet-count tabular-nums">{statusCount}</span>}
            <Icon name="chevron-down" size={11} />
          </button>

          {openPopover === "status" && (
            <div
              className="filter-popover filter-popover-wide"
              role="dialog"
              aria-label="Filter by status and flags"
              data-testid="filter-popover-status"
            >
              <div className="filter-popover-head">
                <span className="section-label">Status &amp; Flags</span>
                {statusCount > 0 && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ fontSize: 11, padding: "2px 6px" }}
                    onClick={() =>
                      updateState((s) => ({
                        ...s,
                        reviewStatus: "all",
                        postedStatus: "all",
                        transferMode: "all",
                        notesFilter: "all",
                        splitFilter: "all",
                        monarchOnly: false,
                        showHidden: false,
                      }))
                    }
                  >
                    Clear
                  </button>
                )}
              </div>

              {filterMode === "all" && (
                <div className="filter-status-block">
                  <span className="section-label">Review</span>
                  <div className="filter-inline-pills">
                    {(
                      [
                        ["all", "All"],
                        ["unreviewed", "Unreviewed"],
                        ["reviewed", "Reviewed"],
                      ] as const
                    ).map(([val, label]) => (
                      <button
                        key={val}
                        type="button"
                        className={`filter-pill-opt ${parsed.reviewStatus === val ? "active" : ""}`}
                        aria-pressed={parsed.reviewStatus === val}
                        onClick={() => updateState((s) => ({ ...s, reviewStatus: val }))}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="filter-status-block">
                <span className="section-label">Settlement</span>
                <div className="filter-inline-pills">
                  {(
                    [
                      ["all", "All"],
                      ["pending", "Pending"],
                      ["posted", "Posted"],
                    ] as const
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={`filter-pill-opt ${parsed.postedStatus === val ? "active" : ""}`}
                      aria-pressed={parsed.postedStatus === val}
                      onClick={() => updateState((s) => ({ ...s, postedStatus: val }))}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="filter-status-block">
                <span className="section-label">Transfers</span>
                <div className="filter-inline-pills">
                  {(
                    [
                      ["all", "All"],
                      ["exclude", "Hide Transfers"],
                      ["only", "Transfers Only"],
                    ] as const
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={`filter-pill-opt ${parsed.transferMode === val ? "active" : ""}`}
                      aria-pressed={parsed.transferMode === val}
                      onClick={() => updateState((s) => ({ ...s, transferMode: val }))}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="filter-status-block">
                <span className="section-label">Notes</span>
                <div className="filter-inline-pills">
                  {(
                    [
                      ["all", "Any"],
                      ["has_notes", "Has Notes"],
                      ["no_notes", "No Notes"],
                    ] as const
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={`filter-pill-opt ${parsed.notesFilter === val ? "active" : ""}`}
                      aria-pressed={parsed.notesFilter === val}
                      onClick={() => updateState((s) => ({ ...s, notesFilter: val }))}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="filter-popover-divider" />

              <div className="filter-status-block">
                <span className="section-label">Splits</span>
                <div className="filter-inline-pills">
                  {(
                    [
                      ["all", "All"],
                      ["only", "Split Rows"],
                      ["exclude", "Exclude Splits"],
                    ] as const
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={`filter-pill-opt ${parsed.splitFilter === val ? "active" : ""}`}
                      aria-pressed={parsed.splitFilter === val}
                      onClick={() => updateState((s) => ({ ...s, splitFilter: val }))}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <label className="filter-check-row">
                <input
                  type="checkbox"
                  checked={parsed.monarchOnly}
                  onChange={(e) => updateState((s) => ({ ...s, monarchOnly: e.target.checked }))}
                />
                <span className="filter-check-name">Monarch history only</span>
              </label>
              <label className="filter-check-row">
                <input
                  type="checkbox"
                  checked={parsed.showHidden}
                  onChange={(e) => updateState((s) => ({ ...s, showHidden: e.target.checked }))}
                />
                <span className="filter-check-name">Hidden / split-parent rows only</span>
              </label>
            </div>
          )}
        </div>

        {/* Tags Facet */}
        {(tags.length > 0 || tagCount > 0) && (
          <div
            ref={openPopover === "tag" ? activeAnchorRef : undefined}
            className="filter-popover-anchor"
          >
            <button
              ref={(el) => {
                triggerRefs.current.tag = el;
              }}
              type="button"
              className={`facet-trigger ${tagCount > 0 ? "active" : ""} ${openPopover === "tag" ? "open" : ""}`}
              aria-expanded={openPopover === "tag"}
              aria-haspopup="dialog"
              onClick={() => togglePopover("tag")}
            >
              <Icon name="tag" size={13} />
              <span>Tags</span>
              {tagCount > 0 && <span className="facet-count tabular-nums">{tagCount}</span>}
              <Icon name="chevron-down" size={11} />
            </button>

            {openPopover === "tag" && (
              <div
                className="filter-popover"
                role="dialog"
                aria-label="Filter by tags"
                data-testid="filter-popover-tag"
              >
                <div className="filter-popover-head">
                  <div className="segmented" role="group" aria-label="Tag match mode">
                    <button
                      type="button"
                      className={`segmented-btn ${tagMatchMode === "include" ? "active" : ""}`}
                      aria-pressed={tagMatchMode === "include"}
                      onClick={() => setTagMatchMode("include")}
                    >
                      Include
                    </button>
                    <button
                      type="button"
                      className={`segmented-btn ${tagMatchMode === "exclude" ? "active" : ""}`}
                      aria-pressed={tagMatchMode === "exclude"}
                      onClick={() => setTagMatchMode("exclude")}
                    >
                      Exclude
                    </button>
                  </div>
                  {tagCount > 0 && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      style={{ fontSize: 11, padding: "2px 6px" }}
                      onClick={() => updateState((s) => ({ ...s, tags: [], excludeTags: [] }))}
                    >
                      Clear
                    </button>
                  )}
                </div>

                <div className="filter-check-list">
                  {tags.map((tg) => {
                    const included = hasCI(parsed.tags, tg.name);
                    const excluded = hasCI(parsed.excludeTags, tg.name);
                    const checked = tagMatchMode === "include" ? included : excluded;
                    return (
                      <label
                        key={tg.id}
                        className={`filter-check-row ${included ? "is-included" : excluded ? "is-excluded" : ""}`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => handleToggleTag(tg.name)}
                        />
                        <span
                          className="filter-cat-dot"
                          style={{ background: tg.color || "var(--accent)" }}
                        />
                        <span className="filter-check-name">#{tg.name}</span>
                        {excluded && <span className="filter-excl-tag">Excl.</span>}
                      </label>
                    );
                  })}
                  {tags.length === 0 && (
                    <div className="filter-empty-note">No tags created yet.</div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        <span className="ledger-facet-divider" aria-hidden="true" />

        {/* 1-Click Quick Toggles for the most common daily workflows */}
        <button
          type="button"
          className={`filter-chip ledger-quick-chip ${parsed.postedStatus === "pending" ? "active" : ""}`}
          aria-label="is:pending"
          aria-pressed={parsed.postedStatus === "pending"}
          onClick={() =>
            updateState((s) => ({
              ...s,
              postedStatus: s.postedStatus === "pending" ? "all" : "pending",
            }))
          }
        >
          Pending
        </button>

        <button
          type="button"
          className={`filter-chip ledger-quick-chip ${parsed.categoryStatus === "uncategorized" ? "active" : ""}`}
          aria-pressed={parsed.categoryStatus === "uncategorized"}
          onClick={() =>
            updateState((s) => ({
              ...s,
              categoryStatus: s.categoryStatus === "uncategorized" ? "all" : "uncategorized",
            }))
          }
        >
          Uncategorized
        </button>

        <button
          type="button"
          className={`filter-chip ledger-quick-chip ${parsed.transferMode === "exclude" ? "active" : ""}`}
          aria-pressed={parsed.transferMode === "exclude"}
          onClick={() =>
            updateState((s) => ({
              ...s,
              transferMode: s.transferMode === "exclude" ? "all" : "exclude",
            }))
          }
        >
          Hide Transfers
        </button>

        {hasAnyFilter && (
          <button
            type="button"
            className="btn btn-sm btn-ghost ledger-reset-btn"
            onClick={handleResetAll}
          >
            Reset filters
          </button>
        )}
      </div>

      {/* Row 3: Active Removable Filter Pills + Live Filtered Totals */}
      {(activeChips.length > 0 || (filterMode === "all" && transactions.length > 0) || search.trim()) && (
        <div className="ledger-active-row">
          {activeChips.length > 0 && (
            <div className="ledger-active-chips" aria-label="Active filters">
              {activeChips.map((chip) => (
                <span
                  key={chip.id}
                  className={`ledger-active-chip ${chip.exclude ? "is-exclude" : ""}`}
                >
                  <button
                    type="button"
                    className="ledger-active-chip-label"
                    onClick={() => onOpenPopoverChange(chip.facet)}
                    title={`Edit ${chip.facet} filter`}
                  >
                    {chip.label}
                  </button>
                  <button
                    type="button"
                    className="ledger-active-chip-remove"
                    aria-label={`Remove ${chip.label}`}
                    onClick={() => updateState(chip.remove)}
                  >
                    <Icon name="x" size={10} />
                  </button>
                </span>
              ))}
            </div>
          )}

          {(search.trim() || filterMode === "all") && (
            <div className="ledger-totals-strip" data-testid="ledger-totals-strip">
              <span className="tabular-nums">
                <strong>{summary.count}</strong> {summary.count === 1 ? "match" : "matches"}
              </span>
              {summary.count > 0 && (
                <>
                  <span className="ledger-totals-dot" aria-hidden="true">·</span>
                  <span>
                    Outflows <MoneyCell cents={summary.outflows} />
                  </span>
                  {summary.inflows > 0 && (
                    <>
                      <span className="ledger-totals-dot" aria-hidden="true">·</span>
                      <span>
                        Inflows <MoneyCell cents={summary.inflows} showSign colorize />
                      </span>
                    </>
                  )}
                  <span className="ledger-totals-dot" aria-hidden="true">·</span>
                  <span>
                    Net <MoneyCell cents={summary.net} showSign colorize />
                  </span>
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
});
