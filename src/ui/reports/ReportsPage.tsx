import React, { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../contracts/api";
import type {
  CashFlowReport,
  Category,
  NetWorthPoint,
  SavedReport,
  Transaction,
} from "../../contracts/types";
import { useApp, usePrivacyBlurOptional } from "../../state/AppContext";
import {
  CACHE_KEYS,
  dedupeFetch,
  getCached,
  getFreshCached,
  METADATA_CACHE_TTL_MS,
  setCached,
} from "../../state/dataCache";
import {
  formatYearMonth,
  getCurrentYearMonth,
  getDaysInYearMonth,
  shiftYearMonth,
} from "../../utils/date";
import { Icon } from "../shared/Icon";
import { formatCents, MoneyCell } from "../shared/MoneyCell";
import {
  DEFICIT_NODE_ID,
  getExpenseColor,
  OTHER_NODE_ID,
  SankeyChart,
} from "../shared/SankeyChart";
import { useChartLayout } from "../shared/useChartLayout";

type ReportTab = "cash-flow" | "spending" | "net-worth" | "trends";
type RangePreset = "1M" | "3M" | "6M" | "YTD" | "12M" | "ALL" | "CUSTOM";
type GroupMode = "groups" | "categories";

interface DrillState {
  group: string;
  category?: string;
  color: string;
}

interface MonthlyRow {
  month: string;
  income_cents: number;
  expense_cents: number;
  net_savings_cents: number;
  savings_rate_pct: number;
  tx_count: number;
}

interface BreakdownRow {
  id: string;
  label: string;
  amount_cents: number;
  tx_count: number;
  share_of_spend_pct: number;
  share_of_inflow_pct: number;
  delta_pct: number | null;
  color: string;
  drillable: boolean;
  isOther?: boolean;
}

interface SavedReportQuery {
  tab?: ReportTab;
  preset?: RangePreset;
  month?: string;
  startMonth?: string;
  endMonth?: string;
  groupMode?: GroupMode;
  excludeHousing?: boolean;
  drillGroup?: string | null;
  drillCategory?: string | null;
}

const RANGE_PRESETS: Array<{ id: RangePreset; label: string }> = [
  { id: "1M", label: "1M" },
  { id: "3M", label: "3M" },
  { id: "6M", label: "6M" },
  { id: "YTD", label: "YTD" },
  { id: "12M", label: "12M" },
  { id: "ALL", label: "All" },
  { id: "CUSTOM", label: "Custom" },
];

const REPORT_TABS: Array<{ id: ReportTab; label: string }> = [
  { id: "cash-flow", label: "Cash Flow" },
  { id: "spending", label: "Spending" },
  { id: "net-worth", label: "Net Worth" },
  { id: "trends", label: "Trends" },
];

const FIXED_PATTERN =
  /housing|rent|mortgage|bill|utilit|insurance|subscription|debt|loan|tax|childcare/i;
const HOUSING_PATTERN = /housing|rent|mortgage/i;

function isYearMonth(val: string | undefined): val is string {
  return Boolean(val && /^\d{4}-\d{2}$/.test(val));
}

function niceStep(roughStep: number): number {
  if (roughStep <= 0) return 10000;
  const exp = Math.floor(Math.log10(roughStep));
  const frac = roughStep / Math.pow(10, exp);
  const niceFrac = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 2.5 ? 2.5 : frac <= 5 ? 5 : 10;
  return niceFrac * Math.pow(10, exp);
}

function niceCeilingCents(maxCents: number, tickIntervals = 2): number {
  const safe = Math.max(maxCents, 10000);
  const step = niceStep((safe * 1.08) / tickIntervals);
  return Math.ceil(safe / step) * step;
}

function niceBoundsCents(
  minCents: number,
  maxCents: number,
  tickIntervals = 2,
): { min: number; max: number; ticks: number[] } {
  const span = Math.max(maxCents - minCents, 10000);
  const step = niceStep((span * 1.15) / tickIntervals);
  const min = Math.floor((minCents - span * 0.06) / step) * step;
  const max = Math.ceil((maxCents + span * 0.06) / step) * step;
  const ticks: number[] = [];
  for (let i = 0; i <= tickIntervals; i++) {
    ticks.push(Math.round(min + ((max - min) * i) / tickIntervals));
  }
  return { min, max, ticks };
}

function quoteQueryValue(value: string): string {
  const cleaned = value.replace(/"/g, "");
  return /\s/.test(cleaned) ? `"${cleaned}"` : cleaned;
}

function monthDiffInclusive(startYm: string, endYm: string): number {
  const [sy, sm] = startYm.split("-").map(Number);
  const [ey, em] = endYm.split("-").map(Number);
  if (!Number.isFinite(sy) || !Number.isFinite(sm) || !Number.isFinite(ey) || !Number.isFinite(em)) {
    return 1;
  }
  return Math.max(1, (ey - sy) * 12 + (em - sm) + 1);
}

function formatRangeSpan(startYm: string, endYm: string): string {
  if (startYm === endYm) return formatYearMonth(startYm, "long");
  const [sy] = startYm.split("-");
  const [ey] = endYm.split("-");
  const startLabel =
    sy === ey
      ? formatYearMonth(startYm, "short").split(" ")[0] ?? startYm
      : formatYearMonth(startYm, "short");
  return `${startLabel} – ${formatYearMonth(endYm, "short")}`;
}

export const ReportsPage: React.FC = () => {
  const { refreshTick, pushToast, navigateToTransactions, isWritable, pendingNetWorthHistory } = useApp();
  const blurred = usePrivacyBlurOptional();
  const nwLayout = useChartLayout();
  const ieLayout = useChartLayout();

  const [activeTab, setActiveTab] = useState<ReportTab>(() => pendingNetWorthHistory.current ? "net-worth" : "cash-flow");
  const [rangePreset, setRangePreset] = useState<RangePreset>(() => pendingNetWorthHistory.current ? "ALL" : "12M");
  useEffect(() => { pendingNetWorthHistory.current = false; }, [pendingNetWorthHistory]);
  const [selectedMonth, setSelectedMonth] = useState<string>(() => getCurrentYearMonth());
  const [customStart, setCustomStart] = useState<string>(() => shiftYearMonth(getCurrentYearMonth(), -5));
  const [customEnd, setCustomEnd] = useState<string>(() => getCurrentYearMonth());
  const [groupMode, setGroupMode] = useState<GroupMode>("groups");
  const [excludeHousing, setExcludeHousing] = useState(false);
  const [drill, setDrill] = useState<DrillState | null>(null);
  const [showAllNodes, setShowAllNodes] = useState(false);
  const [hoveredLabel, setHoveredLabel] = useState<string | null>(null);
  const [nwMode, setNwMode] = useState<"net" | "breakdown">("net");
  const [hoveredNwIdx, setHoveredNwIdx] = useState<number | null>(null);
  const [hoveredIeIdx, setHoveredIeIdx] = useState<number | null>(null);
  const [activeSavedId, setActiveSavedId] = useState<string | null>(null);
  const [savingReport, setSavingReport] = useState(false);
  const [confirmDeleteReportId, setConfirmDeleteReportId] = useState<string | null>(null);
  const [deletingReportId, setDeletingReportId] = useState<string | null>(null);

  const [transactions, setTransactions] = useState<Transaction[]>(
    () => getCached<Transaction[]>(CACHE_KEYS.transactions("all", "")) ?? [],
  );
  const [categories, setCategories] = useState<Category[]>(
    () => getCached<Category[]>(CACHE_KEYS.categories) ?? [],
  );
  const [netWorth, setNetWorth] = useState<NetWorthPoint[]>(
    () => getCached<NetWorthPoint[]>(CACHE_KEYS.netWorth("all")) ?? [],
  );
  const [savedReports, setSavedReports] = useState<SavedReport[]>(
    () => getCached<SavedReport[]>(CACHE_KEYS.savedReports) ?? [],
  );
  const [newReportName, setNewReportName] = useState("");

  const lastRefreshTickRef = useRef(refreshTick);

  useEffect(() => {
    let cancelled = false;
    const isRefresh = lastRefreshTickRef.current !== refreshTick;
    lastRefreshTickRef.current = refreshTick;
    (async () => {
      try {
        const freshCats = !isRefresh
          ? getFreshCached<Category[]>(CACHE_KEYS.categories, METADATA_CACHE_TTL_MS)
          : undefined;
        const [txs, cats, nw, reps] = await Promise.all([
          api.getTransactions(),
          freshCats
            ? Promise.resolve(freshCats)
            : dedupeFetch(CACHE_KEYS.categories, () => api.getCategories()),
          api.getNetWorth("all"),
          api.getSavedReports(),
        ]);
        if (!cancelled) {
          setCached(CACHE_KEYS.transactions("all", ""), txs);
          if (!freshCats) setCached(CACHE_KEYS.categories, cats);
          setCached(CACHE_KEYS.netWorth("all"), nw);
          setCached(CACHE_KEYS.savedReports, reps);
          setTransactions(txs);
          setCategories(cats);
          setNetWorth(nw);
          setSavedReports(reps);
        }
      } catch (err) {
        if (!cancelled) {
          pushToast(err instanceof Error ? err.message : "Failed to load reports");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshTick, pushToast]);

  const catById = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories]);

  // All non-transfer, non-hidden transactions normalized once (mirrors server analytics.rs)
  const cleanTxs = useMemo(() => {
    return transactions
      .filter((tx) => {
        if (tx.is_hidden || tx.is_transfer) return false;
        const ym = tx.posted_date.slice(0, 7);
        if (!isYearMonth(ym)) return false;
        const cat = tx.category_id ? catById.get(tx.category_id) : undefined;
        if (cat?.is_transfer) return false;
        return true;
      })
      .map((tx) => {
        const cat = tx.category_id ? catById.get(tx.category_id) : undefined;
        const ym = tx.posted_date.slice(0, 7);
        const groupName = cat?.group_name ?? "Uncategorized";
        const catName = cat?.name ?? (tx.amount_cents > 0 ? "Other Income" : "Uncategorized");
        const isHousing =
          HOUSING_PATTERN.test(groupName) || HOUSING_PATTERN.test(catName);
        const isFixed =
          FIXED_PATTERN.test(groupName) || FIXED_PATTERN.test(catName);
        return { tx, ym, groupName, catName, isHousing, isFixed };
      });
  }, [transactions, catById]);

  const monthlyHistory = useMemo<MonthlyRow[]>(() => {
    const map = new Map<string, { income: number; expense: number; count: number }>();
    for (const item of cleanTxs) {
      const cur = map.get(item.ym) ?? { income: 0, expense: 0, count: 0 };
      if (item.tx.amount_cents > 0) cur.income += item.tx.amount_cents;
      else if (item.tx.amount_cents < 0) cur.expense += Math.abs(item.tx.amount_cents);
      cur.count += 1;
      map.set(item.ym, cur);
    }
    return Array.from(map.keys())
      .sort()
      .map((month) => {
        const { income, expense, count } = map.get(month)!;
        const net = income - expense;
        const rate = income > 0 ? Number(((net / income) * 100).toFixed(1)) : 0;
        return {
          month,
          income_cents: income,
          expense_cents: expense,
          net_savings_cents: net,
          savings_rate_pct: rate,
          tx_count: count,
        };
      });
  }, [cleanTxs]);

  const availableMonths = useMemo(() => activeTab === "net-worth" && netWorth.length
    ? netWorth.map((p) => p.date.slice(0, 7))
    : monthlyHistory.map((m) => m.month), [activeTab, monthlyHistory, netWorth]);
  const latestDataMonth = availableMonths[availableMonths.length - 1] ?? getCurrentYearMonth();
  const earliestDataMonth = availableMonths[0] ?? latestDataMonth;

  // Resolve the single active [rangeStart, rangeEnd] window used across the entire page
  const { rangeStart, rangeEnd, monthCount } = useMemo(() => {
    let start = latestDataMonth;
    let end = latestDataMonth;
    if (rangePreset === "1M") {
      start = selectedMonth;
      end = selectedMonth;
    } else if (rangePreset === "3M") {
      end = latestDataMonth;
      start = shiftYearMonth(end, -2);
    } else if (rangePreset === "6M") {
      end = latestDataMonth;
      start = shiftYearMonth(end, -5);
    } else if (rangePreset === "YTD") {
      end = latestDataMonth;
      start = `${end.slice(0, 4)}-01`;
    } else if (rangePreset === "12M") {
      end = latestDataMonth;
      start = shiftYearMonth(end, -11);
    } else if (rangePreset === "ALL") {
      start = earliestDataMonth;
      end = latestDataMonth;
    } else {
      start = isYearMonth(customStart) ? customStart : earliestDataMonth;
      end = isYearMonth(customEnd) ? customEnd : latestDataMonth;
    }
    if (start > end) {
      [start, end] = [end, start];
    }
    return { rangeStart: start, rangeEnd: end, monthCount: monthDiffInclusive(start, end) };
  }, [rangePreset, selectedMonth, customStart, customEnd, latestDataMonth, earliestDataMonth]);

  const rangeLabel = useMemo(() => formatRangeSpan(rangeStart, rangeEnd), [rangeStart, rangeEnd]);
  const shortPeriodTag = useMemo(() => {
    if (rangePreset === "1M") return formatYearMonth(rangeStart, "short");
    if (rangePreset === "ALL") return `All · ${monthCount}M`;
    if (rangePreset === "CUSTOM") return `${monthCount}M custom`;
    return rangePreset;
  }, [rangePreset, rangeStart, monthCount]);

  // Transactions in the active range
  const rangeTxs = useMemo(
    () => cleanTxs.filter((item) => item.ym >= rangeStart && item.ym <= rangeEnd),
    [cleanTxs, rangeStart, rangeEnd],
  );

  // Immediately preceding equal-length window for delta comparisons
  const priorTxs = useMemo(() => {
    const priorEnd = shiftYearMonth(rangeStart, -1);
    const priorStart = shiftYearMonth(priorEnd, -(monthCount - 1));
    return cleanTxs.filter((item) => item.ym >= priorStart && item.ym <= priorEnd);
  }, [cleanTxs, rangeStart, monthCount]);

  // Core KPIs (synced to active range, ignoring excludeHousing so net savings stays accurate)
  const kpis = useMemo(() => {
    let income = 0;
    let expenses = 0;
    let expenseCount = 0;
    for (const item of rangeTxs) {
      if (item.tx.amount_cents > 0) income += item.tx.amount_cents;
      else if (item.tx.amount_cents < 0) {
        expenses += Math.abs(item.tx.amount_cents);
        expenseCount += 1;
      }
    }
    let priorIncome = 0;
    let priorExpenses = 0;
    for (const item of priorTxs) {
      if (item.tx.amount_cents > 0) priorIncome += item.tx.amount_cents;
      else if (item.tx.amount_cents < 0) priorExpenses += Math.abs(item.tx.amount_cents);
    }
    const net = income - expenses;
    const rate = income > 0 ? Number(((net / income) * 100).toFixed(1)) : 0;
    const incomeDeltaPct =
      priorIncome > 0 ? Number((((income - priorIncome) / priorIncome) * 100).toFixed(1)) : null;
    const expenseDeltaPct =
      priorExpenses > 0
        ? Number((((expenses - priorExpenses) / priorExpenses) * 100).toFixed(1))
        : null;
    const activeMonthsInRange = new Set(rangeTxs.map((t) => t.ym)).size || monthCount;
    const daysInSingleMonth = getDaysInYearMonth(rangeStart);
    return {
      income,
      expenses,
      net,
      rate,
      txCount: rangeTxs.length,
      expenseCount,
      incomeDeltaPct,
      expenseDeltaPct,
      monthlyAvgSpend: Math.round(expenses / Math.max(activeMonthsInRange, 1)),
      dailyAvgSpend: Math.round(expenses / Math.max(daysInSingleMonth, 1)),
      activeMonthsInRange,
      daysInSingleMonth,
    };
  }, [rangeTxs, priorTxs, monthCount, rangeStart]);

  // Distinct categories inside each expense group (used to skip straight to merchants if count <= 1)
  const categoriesInGroup = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const item of rangeTxs) {
      if (item.tx.amount_cents >= 0) continue;
      const set = map.get(item.groupName) ?? new Set<string>();
      set.add(item.catName);
      map.set(item.groupName, set);
    }
    return map;
  }, [rangeTxs]);

  // Build prior-period totals by key for delta badges in the breakdown table
  const priorBucketTotals = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of priorTxs) {
      if (item.tx.amount_cents >= 0) continue;
      if (excludeHousing && item.isHousing) continue;
      let key: string | null = null;
      if (drill?.category) {
        if (item.catName === drill.category && (!drill.group || item.groupName === drill.group)) {
          key = item.tx.merchant_name;
        }
      } else if (drill?.group) {
        if (item.groupName === drill.group) {
          const singleCat = (categoriesInGroup.get(drill.group)?.size ?? 0) <= 1;
          key = singleCat ? item.tx.merchant_name : item.catName;
        }
      } else {
        key = groupMode === "groups" ? item.groupName : item.catName;
      }
      if (key) {
        map.set(key, (map.get(key) ?? 0) + Math.abs(item.tx.amount_cents));
      }
    }
    return map;
  }, [priorTxs, drill, groupMode, excludeHousing, categoriesInGroup]);

  // Active Sankey report + synchronized breakdown rows (supports root + 2 drill-down levels)
  const sankeyModel = useMemo(() => {
    const maxVisible = showAllNodes ? 24 : 8;
    const isMerchantLevel = Boolean(
      drill?.category || (drill?.group && (categoriesInGroup.get(drill.group)?.size ?? 0) <= 1),
    );
    const isCategoryDrill = Boolean(drill?.group && !isMerchantLevel);

    if (drill) {
      const matching = rangeTxs.filter((item) => {
        if (item.tx.amount_cents >= 0) return false;
        if (drill.category) {
          return item.catName === drill.category;
        }
        return item.groupName === drill.group;
      });
      const buckets = new Map<string, { cents: number; count: number }>();
      let total = 0;
      for (const item of matching) {
        const key = isMerchantLevel ? item.tx.merchant_name : item.catName;
        const abs = Math.abs(item.tx.amount_cents);
        total += abs;
        const cur = buckets.get(key) ?? { cents: 0, count: 0 };
        cur.cents += abs;
        cur.count += 1;
        buckets.set(key, cur);
      }
      const sorted = Array.from(buckets.entries()).sort((a, b) => b[1].cents - a[1].cents);
      const sourceLabel = drill.category ?? drill.group;
      const report: CashFlowReport = {
        month: rangeEnd,
        income_cents: total,
        expenses_cents: total,
        net_savings_cents: 0,
        savings_rate_pct: 0,
        income_sources:
          total > 0
            ? [{ id: "drill-root", label: sourceLabel, amount_cents: total, kind: "income" }]
            : [],
        expense_groups: sorted.map(([label, v], i) => ({
          id: `drill-${i}`,
          label,
          amount_cents: v.cents,
          kind: "expense",
        })),
      };
      const rows: BreakdownRow[] = sorted.map(([label, v], i) => {
        const prior = priorBucketTotals.get(label) ?? 0;
        return {
          id: `drill-${i}`,
          label,
          amount_cents: v.cents,
          tx_count: v.count,
          share_of_spend_pct: total > 0 ? (v.cents / total) * 100 : 0,
          share_of_inflow_pct: kpis.income > 0 ? (v.cents / kpis.income) * 100 : 0,
          delta_pct: prior > 0 ? Number((((v.cents - prior) / prior) * 100).toFixed(0)) : null,
          color: getExpenseColor(i, false),
          drillable: isCategoryDrill,
        };
      });
      return {
        report,
        rows,
        totalSpend: total,
        totalTx: matching.length,
        maxVisible,
        isMerchantLevel,
        isCategoryDrill,
        hiddenCount: Math.max(0, sorted.length - maxVisible),
      };
    }

    // Root level: Income sources -> Expense groups (or categories) + Net Savings
    const incomeMap = new Map<string, number>();
    const expenseMap = new Map<string, { cents: number; count: number }>();
    let totalIncome = 0;
    let totalExpense = 0;
    let totalExpenseTx = 0;

    for (const item of rangeTxs) {
      if (item.tx.amount_cents > 0) {
        totalIncome += item.tx.amount_cents;
        incomeMap.set(item.catName, (incomeMap.get(item.catName) ?? 0) + item.tx.amount_cents);
      } else if (item.tx.amount_cents < 0) {
        if (excludeHousing && item.isHousing) continue;
        const abs = Math.abs(item.tx.amount_cents);
        totalExpense += abs;
        totalExpenseTx += 1;
        const key = groupMode === "groups" ? item.groupName : item.catName;
        const cur = expenseMap.get(key) ?? { cents: 0, count: 0 };
        cur.cents += abs;
        cur.count += 1;
        expenseMap.set(key, cur);
      }
    }

    const sortedExpenses = Array.from(expenseMap.entries()).sort(
      (a, b) => b[1].cents - a[1].cents,
    );
    const netSavings = Math.max(0, totalIncome - totalExpense);
    const report: CashFlowReport = {
      month: rangeEnd,
      income_cents: totalIncome,
      expenses_cents: totalExpense,
      net_savings_cents: netSavings,
      savings_rate_pct:
        totalIncome > 0 ? Number((((totalIncome - totalExpense) / totalIncome) * 100).toFixed(1)) : 0,
      income_sources: Array.from(incomeMap.entries())
        .sort((a, b) => b[1] - a[1])
        .map(([label, amount_cents], i) => ({
          id: `inc-${i}`,
          label,
          amount_cents,
          kind: "income",
        })),
      expense_groups: sortedExpenses.map(([label, v], i) => ({
        id: `exp-${i}`,
        label,
        amount_cents: v.cents,
        kind: "expense",
      })),
    };

    const rows: BreakdownRow[] = sortedExpenses.map(([label, v], i) => {
      const prior = priorBucketTotals.get(label) ?? 0;
      const inOther = i >= maxVisible;
      return {
        id: `exp-${i}`,
        label,
        amount_cents: v.cents,
        tx_count: v.count,
        share_of_spend_pct: totalExpense > 0 ? (v.cents / totalExpense) * 100 : 0,
        share_of_inflow_pct: totalIncome > 0 ? (v.cents / totalIncome) * 100 : 0,
        delta_pct: prior > 0 ? Number((((v.cents - prior) / prior) * 100).toFixed(0)) : null,
        color: getExpenseColor(i, inOther),
        drillable: true,
      };
    });

    return {
      report,
      rows,
      totalSpend: totalExpense,
      totalTx: totalExpenseTx,
      maxVisible,
      isMerchantLevel: false,
      isCategoryDrill: false,
      hiddenCount: Math.max(0, sortedExpenses.length - maxVisible),
    };
  }, [
    drill,
    rangeTxs,
    rangeEnd,
    groupMode,
    excludeHousing,
    showAllNodes,
    categoriesInGroup,
    priorBucketTotals,
    kpis.income,
  ]);

  // Spending tab: Top Merchants + Fixed vs Discretionary + Largest Transactions
  const spendingModel = useMemo(() => {
    const merchants = new Map<string, { cents: number; count: number; group: string }>();
    let fixedCents = 0;
    let discretionaryCents = 0;
    let filteredTotal = 0;
    const outflows: Array<{ tx: Transaction; catName: string }> = [];

    for (const item of rangeTxs) {
      if (item.tx.amount_cents >= 0) continue;
      const abs = Math.abs(item.tx.amount_cents);
      if (item.isFixed) fixedCents += abs;
      else discretionaryCents += abs;

      if (excludeHousing && item.isHousing) continue;
      filteredTotal += abs;
      outflows.push({ tx: item.tx, catName: item.catName });

      const cur = merchants.get(item.tx.merchant_name) ?? {
        cents: 0,
        count: 0,
        group: item.groupName,
      };
      cur.cents += abs;
      cur.count += 1;
      merchants.set(item.tx.merchant_name, cur);
    }

    const topMerchants = Array.from(merchants.entries())
      .map(([name, v]) => ({
        name,
        ...v,
        pct: filteredTotal > 0 ? (v.cents / filteredTotal) * 100 : 0,
      }))
      .sort((a, b) => b.cents - a.cents)
      .slice(0, 10);

    const largest = outflows
      .sort((a, b) => Math.abs(b.tx.amount_cents) - Math.abs(a.tx.amount_cents))
      .slice(0, 6);

    const totalSplit = fixedCents + discretionaryCents;
    return {
      topMerchants,
      maxMerchant: Math.max(...topMerchants.map((m) => m.cents), 1),
      fixedCents,
      discretionaryCents,
      fixedPct: totalSplit > 0 ? Math.round((fixedCents / totalSplit) * 100) : 0,
      largest,
      filteredTotal,
    };
  }, [rangeTxs, excludeHousing]);

  // Net worth slice synced to active range (fall back to last 12M when viewing 1M so line is meaningful)
  const visibleNetWorth = useMemo(() => {
    if (rangePreset === "1M") return netWorth.slice(-12);
    const inRange = netWorth.filter((pt) => {
      const ym = pt.date.slice(0, 7);
      return ym >= rangeStart && ym <= rangeEnd;
    });
    return inRange.length >= 2 ? inRange : netWorth.slice(-Math.max(monthCount, 6));
  }, [netWorth, rangePreset, rangeStart, rangeEnd, monthCount]);

  // Trends slice synced to active range (show at least 6M when in 1M so user sees context)
  const visibleTrends = useMemo(() => {
    if (rangePreset === "1M") return monthlyHistory.slice(-12);
    const inRange = monthlyHistory.filter((m) => m.month >= rangeStart && m.month <= rangeEnd);
    return inRange.length > 0 ? inRange : monthlyHistory.slice(-12);
  }, [monthlyHistory, rangePreset, rangeStart, rangeEnd]);

  // Handlers
  const selectPreset = (preset: RangePreset) => {
    setRangePreset(preset);
    setActiveSavedId(null);
    if (preset === "CUSTOM") {
      setCustomStart(rangeStart);
      setCustomEnd(rangeEnd);
    } else if (preset === "1M") {
      setSelectedMonth(latestDataMonth);
    }
    setHoveredLabel(null);
    setShowAllNodes(false);
  };

  const handleScrubberClick = (month: string, e: React.MouseEvent<HTMLButtonElement>) => {
    setActiveSavedId(null);
    if (e.shiftKey) {
      const anchor = rangePreset === "1M" ? selectedMonth : rangeStart;
      const [start, end] = anchor <= month ? [anchor, month] : [month, anchor];
      setCustomStart(start);
      setCustomEnd(end);
      setRangePreset("CUSTOM");
    } else {
      setSelectedMonth(month);
      setRangePreset("1M");
    }
  };

  const buildDateRangePrefix = (): string => {
    if (rangePreset === "ALL") return "";
    if (rangeStart === rangeEnd) return `month:${rangeStart} `;
    const endDay = String(getDaysInYearMonth(rangeEnd)).padStart(2, "0");
    return `after:${rangeStart}-01 before:${rangeEnd}-${endDay} `;
  };

  const handleSankeySelect = (
    label: string,
    kind: "income" | "expense" | "savings",
    nodeId: string,
  ) => {
    if (kind === "savings" || nodeId === DEFICIT_NODE_ID) return;
    if (nodeId === OTHER_NODE_ID) {
      setShowAllNodes(true);
      setHoveredLabel(null);
      return;
    }
    if (kind === "income") {
      // Clicking the drilled-in left node navigates back; clicking an income source at root opens ledger
      if (drill) {
        if (drill.category) {
          setDrill({ group: drill.group, color: drill.color });
        } else {
          setDrill(null);
        }
        setHoveredLabel(null);
        return;
      }
      const lower = label.trim().toLowerCase();
      const datePrefix = buildDateRangePrefix();
      const catFilter =
        lower === "other income" || lower === "uncategorized"
          ? "is:uncategorized"
          : `category:${quoteQueryValue(label)}`;
      navigateToTransactions(`${datePrefix}-is:transfer is:inflow ${catFilter}`, "all");
      return;
    }

    // Expense click
    const matchedRow = sankeyModel.rows.find((r) => r.label === label);
    const color = matchedRow?.color ?? "var(--chart-expense-1)";
    if (!drill) {
      if (groupMode === "categories") {
        setDrill({ group: "", category: label, color });
      } else {
        setDrill({ group: label, color });
      }
      setHoveredLabel(null);
      setShowAllNodes(false);
    } else if (sankeyModel.isCategoryDrill) {
      setDrill({ group: drill.group, category: label, color });
      setHoveredLabel(null);
      setShowAllNodes(false);
    } else {
      // Leaf merchant -> open ledger scoped to active date range
      navigateToTransactions(
        `${buildDateRangePrefix()}-is:transfer ${quoteQueryValue(label)}`,
        "all",
      );
    }
  };

  const handleInspectRow = (label: string) => {
    const datePrefix = buildDateRangePrefix();
    if (sankeyModel.isMerchantLevel) {
      navigateToTransactions(`${datePrefix}-is:transfer ${quoteQueryValue(label)}`, "all");
    } else {
      const lower = label.trim().toLowerCase();
      const catFilter =
        lower === "other income" || lower === "uncategorized"
          ? "is:uncategorized"
          : `category:${quoteQueryValue(label)}`;
      navigateToTransactions(`${datePrefix}-is:transfer ${catFilter}`, "all");
    }
  };

  const handleSaveReport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isWritable || !newReportName.trim() || savingReport) return;
    const query: SavedReportQuery = {
      tab: activeTab,
      preset: rangePreset,
      month: selectedMonth,
      startMonth: rangeStart,
      endMonth: rangeEnd,
      groupMode,
      excludeHousing,
      drillGroup: drill?.group ?? null,
      drillCategory: drill?.category ?? null,
    };
    setSavingReport(true);
    try {
      const created = await api.createSavedReport({
        name: newReportName.trim(),
        report_type: "custom_cash_flow",
        query_json: JSON.stringify(query),
      });
      setSavedReports((prev) => {
        const next = [created, ...prev.filter((r) => r.id !== created.id)];
        setCached(CACHE_KEYS.savedReports, next);
        return next;
      });
      setNewReportName("");
      pushToast("Saved custom report");
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to save report");
    } finally {
      setSavingReport(false);
    }
  };

  const handleLoadSavedReport = (rep: SavedReport) => {
    try {
      const parsed = JSON.parse(rep.query_json) as SavedReportQuery & { months?: number };
      if (parsed.tab && REPORT_TABS.some((t) => t.id === parsed.tab)) {
        setActiveTab(parsed.tab);
      }
      if (parsed.preset && RANGE_PRESETS.some((p) => p.id === parsed.preset)) {
        setRangePreset(parsed.preset);
      } else if (parsed.months === 6) {
        setRangePreset("6M");
      } else if (parsed.months === 12) {
        setRangePreset("12M");
      } else if (isYearMonth(parsed.month)) {
        setRangePreset("1M");
      }
      if (isYearMonth(parsed.month)) setSelectedMonth(parsed.month);
      if (isYearMonth(parsed.startMonth)) setCustomStart(parsed.startMonth);
      if (isYearMonth(parsed.endMonth)) setCustomEnd(parsed.endMonth);
      if (parsed.groupMode === "groups" || parsed.groupMode === "categories") {
        setGroupMode(parsed.groupMode);
      }
      if (typeof parsed.excludeHousing === "boolean") {
        setExcludeHousing(parsed.excludeHousing);
      }
      if (parsed.drillGroup || parsed.drillCategory) {
        setDrill({
          group: parsed.drillGroup ?? "",
          category: parsed.drillCategory ?? undefined,
          color: "var(--chart-expense-1)",
        });
      } else {
        setDrill(null);
      }
      setActiveSavedId(rep.id);
      setConfirmDeleteReportId(null);
      pushToast(`Loaded saved view: ${rep.name}`);
    } catch {
      pushToast(`Could not load saved report "${rep.name}" — saved configuration is invalid`);
    }
  };

  const handleDeleteSavedReport = async (rep: SavedReport) => {
    setDeletingReportId(rep.id);
    try {
      await api.deleteSavedReport(rep.id);
      if (activeSavedId === rep.id) setActiveSavedId(null);
      setConfirmDeleteReportId(null);
      setSavedReports((prev) => {
        const next = prev.filter((r) => r.id !== rep.id);
        setCached(CACHE_KEYS.savedReports, next);
        return next;
      });
      pushToast(`Deleted saved report "${rep.name}"`);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to delete report");
    } finally {
      setDeletingReportId(null);
    }
  };

  // ==================== FULL-BLEED CHARTS ====================

  const renderIncomeVsExpenseChart = () => {
    if (visibleTrends.length === 0) {
      return (
        <div className="empty-state reports-empty">
          <div className="empty-state-title">No income or expense history yet</div>
          <div className="empty-state-desc">
            Import transactions or load sample data to compare monthly income and spending.
          </div>
        </div>
      );
    }

    const svgW = Math.max(360, Math.min(1180, ieLayout.width));
    const svgH = 240;
    const padLeft = 52;
    const padRight = 14;
    const padTop = 14;
    const padBottom = 26;
    const plotW = svgW - padLeft - padRight;
    const plotH = svgH - padTop - padBottom;
    const plotBottom = padTop + plotH;

    const maxVal = Math.max(
      ...visibleTrends.flatMap((m) => [m.income_cents, m.expense_cents]),
      10000,
    );
    const yMax = niceCeilingCents(maxVal, 4);
    const yTicks = [0, 0.25, 0.5, 0.75, 1].map((r) => ({
      y: padTop + r * plotH,
      label: formatCents(Math.round((1 - r) * yMax), { compact: true }),
    }));

    const slotW = plotW / Math.max(visibleTrends.length, 1);
    const pairGap = slotW > 36 ? 4 : 2;
    const barW = Math.min(24, Math.max(5, (slotW * 0.66 - pairGap) / 2));

    const hovered = hoveredIeIdx !== null ? visibleTrends[hoveredIeIdx] : null;
    const leftPct =
      hoveredIeIdx !== null ? ((padLeft + (hoveredIeIdx + 0.5) * slotW) / svgW) * 100 : 0;
    const tipOnLeft = hoveredIeIdx !== null && hoveredIeIdx > visibleTrends.length / 2;

    return (
      <div
        ref={ieLayout.setContainer}
        className="chart-wrap reports-chart"
        onMouseLeave={() => setHoveredIeIdx(null)}
        data-testid="income-expense-chart"
      >
        <svg
          viewBox={`0 0 ${svgW} ${svgH}`}
          style={{ width: "100%", height: `${svgH}px`, display: "block" }}
          role="img"
          aria-label="Income vs Expense bar chart"
        >
          {yTicks.map((t, i) => (
            <g key={i}>
              <line
                x1={padLeft}
                x2={svgW - padRight}
                y1={t.y}
                y2={t.y}
                stroke="var(--chart-grid)"
                strokeDasharray={i === yTicks.length - 1 ? undefined : "3 4"}
              />
              <text
                x={padLeft - 8}
                y={t.y + 3.5}
                textAnchor="end"
                fontSize="10"
                fill="var(--text-faint)"
                className={`tabular-nums ${blurred ? "privacy-blur" : ""}`}
              >
                {t.label}
              </text>
            </g>
          ))}

          {visibleTrends.map((m, i) => {
            const centerX = padLeft + (i + 0.5) * slotW;
            const incH = m.income_cents > 0 ? Math.max(2, (m.income_cents / yMax) * plotH) : 0;
            const expH = m.expense_cents > 0 ? Math.max(2, (m.expense_cents / yMax) * plotH) : 0;
            const incX = centerX - barW - pairGap / 2;
            const expX = centerX + pairGap / 2;
            const isHovered = hoveredIeIdx === i;
            const inRange = m.month >= rangeStart && m.month <= rangeEnd;
            const monthShort = formatYearMonth(m.month, "short").split(" ")[0] ?? m.month;

            return (
              <g
                key={m.month}
                style={{ cursor: "pointer" }}
                onMouseEnter={() => setHoveredIeIdx(i)}
                onClick={() => {
                  setActiveSavedId(null);
                  setSelectedMonth(m.month);
                  setRangePreset("1M");
                  setActiveTab("cash-flow");
                }}
              >
                <rect
                  x={padLeft + i * slotW}
                  y={padTop}
                  width={Math.max(slotW, 8)}
                  height={plotH}
                  fill="transparent"
                />
                {(isHovered || (rangePreset === "1M" && inRange)) && (
                  <rect
                    x={padLeft + i * slotW + 2}
                    y={padTop}
                    width={Math.max(slotW - 4, 8)}
                    height={plotH}
                    rx="5"
                    fill={inRange ? "var(--green-soft)" : "var(--accent-soft)"}
                  />
                )}
                {incH > 0 && (
                  <rect
                    x={incX}
                    y={plotBottom - incH}
                    width={barW}
                    height={incH}
                    rx="2.5"
                    fill="var(--chart-income)"
                    fillOpacity={isHovered ? 1 : inRange ? 0.86 : 0.4}
                  />
                )}
                {expH > 0 && (
                  <rect
                    x={expX}
                    y={plotBottom - expH}
                    width={barW}
                    height={expH}
                    rx="2.5"
                    fill="var(--chart-expense-1)"
                    fillOpacity={isHovered ? 0.98 : inRange ? 0.68 : 0.3}
                  />
                )}
                <text
                  x={centerX}
                  y={svgH - 7}
                  textAnchor="middle"
                  fontSize="10"
                  fill={
                    rangePreset === "1M" && inRange
                      ? "var(--green)"
                      : isHovered
                        ? "var(--text-primary)"
                        : "var(--text-muted)"
                  }
                  fontWeight={isHovered || (rangePreset === "1M" && inRange) ? "600" : "400"}
                  className="tabular-nums"
                >
                  {monthShort}
                </text>
              </g>
            );
          })}
        </svg>

        {hovered && (
          <div
            className="chart-tooltip"
            style={{
              top: 8,
              left: tipOnLeft
                ? undefined
                : `min(calc(${leftPct.toFixed(1)}% + 10px), calc(100% - 196px))`,
              right: tipOnLeft
                ? `min(calc(${(100 - leftPct).toFixed(1)}% + 10px), calc(100% - 196px))`
                : undefined,
            }}
          >
            <div className="chart-tooltip-title">{formatYearMonth(hovered.month, "long")}</div>
            <div className="chart-tooltip-row">
              <span>Income</span>
              <strong
                className={`tabular-nums ${blurred ? "privacy-blur" : ""}`}
                style={{ color: "var(--green)" }}
              >
                {formatCents(hovered.income_cents)}
              </strong>
            </div>
            <div className="chart-tooltip-row">
              <span>Expense</span>
              <span className={`tabular-nums ${blurred ? "privacy-blur" : ""}`}>
                {formatCents(hovered.expense_cents)}
              </span>
            </div>
            <div className="chart-tooltip-row">
              <span>Net</span>
              <strong className={`tabular-nums ${blurred ? "privacy-blur" : ""}`}>
                {formatCents(hovered.net_savings_cents, { showSign: true })} (
                {hovered.savings_rate_pct}%)
              </strong>
            </div>
            <div style={{ marginTop: 4, fontSize: 10, color: "var(--text-muted)" }}>
              Click to open Cash Flow →
            </div>
          </div>
        )}
      </div>
    );
  };

  const renderNetWorthArea = () => {
    if (visibleNetWorth.length === 0) {
      return (
        <div className="empty-state reports-empty">
          <div className="empty-state-title">No net worth history yet</div>
          <div className="empty-state-desc">
            Add accounts or load sample data to track monthly net worth progression.
          </div>
        </div>
      );
    }

    const svgW = Math.max(360, Math.min(1180, nwLayout.width));
    const svgH = 250;
    const padLeft = 56;
    const padRight = 18;
    const padTop = 16;
    const padBottom = 26;
    const plotW = svgW - padLeft - padRight;
    const plotH = svgH - padTop - padBottom;
    const plotBottom = padTop + plotH;

    const seriesVals =
      nwMode === "net"
        ? visibleNetWorth.map((p) => p.net_worth_cents)
        : visibleNetWorth.flatMap((p) => [p.assets_cents, p.liabilities_cents]);

    const bounds = niceBoundsCents(
      nwMode === "breakdown" ? 0 : Math.min(...seriesVals),
      Math.max(...seriesVals),
      4,
    );
    const span = Math.max(bounds.max - bounds.min, 1);

    const xFor = (i: number) =>
      visibleNetWorth.length === 1
        ? padLeft + plotW / 2
        : padLeft + (i / (visibleNetWorth.length - 1)) * plotW;
    const yFor = (val: number) => plotBottom - ((val - bounds.min) / span) * plotH;

    const linePath = (getter: (p: NetWorthPoint) => number) =>
      visibleNetWorth
        .map((p, i) => `${i === 0 ? "M" : "L"} ${xFor(i).toFixed(1)} ${yFor(getter(p)).toFixed(1)}`)
        .join(" ");

    const areaPath =
      visibleNetWorth.length > 0
        ? `${linePath((p) => p.net_worth_cents)} L ${xFor(visibleNetWorth.length - 1).toFixed(1)} ${plotBottom} L ${xFor(0).toFixed(1)} ${plotBottom} Z`
        : "";

    const hovered = hoveredNwIdx !== null ? visibleNetWorth[hoveredNwIdx] : null;
    const prevPoint = hoveredNwIdx !== null && hoveredNwIdx > 0 ? visibleNetWorth[hoveredNwIdx - 1] : null;
    const leftPct = hoveredNwIdx !== null ? (xFor(hoveredNwIdx) / svgW) * 100 : 0;
    const tipOnLeft = hoveredNwIdx !== null && hoveredNwIdx > visibleNetWorth.length / 2;

    const slotW = plotW / Math.max(visibleNetWorth.length, 1);

    return (
      <div
        ref={nwLayout.setContainer}
        className="chart-wrap reports-chart"
        onMouseLeave={() => setHoveredNwIdx(null)}
        data-testid="reports-networth-chart"
      >
        <svg
          viewBox={`0 0 ${svgW} ${svgH}`}
          style={{ width: "100%", height: `${svgH}px`, display: "block" }}
          role="img"
          aria-label="Net worth history area chart"
        >
          <defs>
            <linearGradient id="reportsNwFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--chart-income)" stopOpacity="0.28" />
              <stop offset="100%" stopColor="var(--chart-income)" stopOpacity="0" />
            </linearGradient>
          </defs>

          {bounds.ticks.map((val, i) => {
            const y = yFor(val);
            return (
              <g key={i}>
                <line
                  x1={padLeft}
                  x2={svgW - padRight}
                  y1={y}
                  y2={y}
                  stroke="var(--chart-grid)"
                  strokeDasharray={i === 0 ? undefined : "3 4"}
                />
                <text
                  x={padLeft - 8}
                  y={y + 3.5}
                  textAnchor="end"
                  fontSize="10"
                  fill="var(--text-faint)"
                  className={`tabular-nums ${blurred ? "privacy-blur" : ""}`}
                >
                  {formatCents(val, { compact: true })}
                </text>
              </g>
            );
          })}

          {nwMode === "net" ? (
            <>
              <path d={areaPath} fill="url(#reportsNwFill)" />
              <path
                d={linePath((p) => p.net_worth_cents)}
                fill="none"
                stroke="var(--chart-income)"
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </>
          ) : (
            <>
              <path
                d={linePath((p) => p.assets_cents)}
                fill="none"
                stroke="var(--chart-income)"
                strokeWidth="2.2"
                strokeLinecap="round"
              />
              <path
                d={linePath((p) => p.liabilities_cents)}
                fill="none"
                stroke="var(--chart-expense-4)"
                strokeWidth="2.2"
                strokeDasharray="5 4"
                strokeLinecap="round"
              />
            </>
          )}

          {visibleNetWorth.map((pt, i) => {
            const x = xFor(i);
            const isHovered = hoveredNwIdx === i;
            const isLast = i === visibleNetWorth.length - 1;
            const monthShort =
              formatYearMonth(pt.date.slice(0, 7), "short").split(" ")[0] ?? pt.date.slice(5, 7);
            const stride = Math.max(1, Math.ceil(visibleNetWorth.length / Math.max(2, Math.floor(plotW / 56))));
            const showLabel = isLast || isHovered || (i % stride === 0 && visibleNetWorth.length - 1 - i >= stride);
            return (
              <g
                key={pt.date}
                style={{ cursor: "pointer" }}
                onMouseEnter={() => setHoveredNwIdx(i)}
                onClick={() => {
                  setSelectedMonth(pt.date.slice(0, 7));
                  setRangePreset("1M");
                  setActiveTab("cash-flow");
                }}
              >
                <rect
                  x={x - slotW / 2}
                  y={padTop}
                  width={slotW}
                  height={plotH}
                  fill="transparent"
                />
                {isHovered && (
                  <line
                    x1={x}
                    x2={x}
                    y1={padTop}
                    y2={plotBottom}
                    stroke="var(--border-strong)"
                    strokeDasharray="2 3"
                  />
                )}
                {nwMode === "net" && (isHovered || isLast) && (
                  <circle
                    cx={x}
                    cy={yFor(pt.net_worth_cents)}
                    r={isHovered ? 4.5 : 3.5}
                    fill="var(--chart-income)"
                  />
                )}
                {nwMode === "breakdown" && isHovered && (
                  <>
                    <circle cx={x} cy={yFor(pt.assets_cents)} r={4} fill="var(--chart-income)" />
                    <circle
                      cx={x}
                      cy={yFor(pt.liabilities_cents)}
                      r={4}
                      fill="var(--chart-expense-4)"
                    />
                  </>
                )}
                {showLabel && (
                  <text
                    x={x}
                    y={svgH - 7}
                    textAnchor="middle"
                    fontSize="10"
                    fill={
                      isLast || isHovered
                        ? isLast
                          ? "var(--green)"
                          : "var(--text-primary)"
                        : "var(--text-muted)"
                    }
                    fontWeight={isLast || isHovered ? "600" : "400"}
                  >
                    {visibleNetWorth.length > 12 ? pt.date.slice(0, 7) : monthShort}
                  </text>
                )}
              </g>
            );
          })}
        </svg>

        {hovered && (
          <div
            className="chart-tooltip"
            style={{
              top: 8,
              left: tipOnLeft
                ? undefined
                : `min(calc(${leftPct.toFixed(1)}% + 10px), calc(100% - 196px))`,
              right: tipOnLeft
                ? `min(calc(${(100 - leftPct).toFixed(1)}% + 10px), calc(100% - 196px))`
                : undefined,
            }}
          >
            <div className="chart-tooltip-title">
              {formatYearMonth(hovered.date.slice(0, 7), "long")}
            </div>
            <div className="chart-tooltip-row">
              <span>Net Worth</span>
              <strong
                className={`tabular-nums ${blurred ? "privacy-blur" : ""}`}
                style={{ color: "var(--green)" }}
              >
                {formatCents(hovered.net_worth_cents)}
              </strong>
            </div>
            {prevPoint && (
              <div className="chart-tooltip-row">
                <span>MoM change</span>
                <span className={`tabular-nums ${blurred ? "privacy-blur" : ""}`}>
                  {formatCents(hovered.net_worth_cents - prevPoint.net_worth_cents, {
                    showSign: true,
                  })}
                </span>
              </div>
            )}
            <div className="chart-tooltip-row">
              <span>Assets</span>
              <span className={`tabular-nums ${blurred ? "privacy-blur" : ""}`}>
                {formatCents(hovered.assets_cents)}
              </span>
            </div>
            <div className="chart-tooltip-row">
              <span>Liabilities</span>
              <span className={`tabular-nums ${blurred ? "privacy-blur" : ""}`}>
                {formatCents(-hovered.liabilities_cents)}
              </span>
            </div>
          </div>
        )}
      </div>
    );
  };

  const latestNw = visibleNetWorth[visibleNetWorth.length - 1];
  const firstNw = visibleNetWorth[0];
  const nwDelta = latestNw && firstNw ? latestNw.net_worth_cents - firstNw.net_worth_cents : 0;
  const nwDeltaPct =
    firstNw && firstNw.net_worth_cents !== 0
      ? Number(((nwDelta / Math.abs(firstNw.net_worth_cents)) * 100).toFixed(1))
      : null;

  const isDeficit = !drill && sankeyModel.report.expenses_cents > sankeyModel.report.income_cents;
  const scrubberMonths = monthlyHistory.slice(-24);
  const maxScrubberSpend = Math.max(...scrubberMonths.map((m) => m.expense_cents), 1);

  return (
    <div className="reports-page">
      {/* Unified Toolbar: Report Tabs + Single Time-Range Selector + Save View */}
      <div className="card card-compact reports-toolbar">
        <div className="reports-toolbar-main">
          <div
            className="segmented reports-tabs"
            role="tablist"
            aria-label="Report views"
            onKeyDown={(e) => {
              const idx = REPORT_TABS.findIndex((t) => t.id === activeTab);
              if (e.key === "ArrowRight") {
                e.preventDefault();
                setActiveSavedId(null);
                setActiveTab(REPORT_TABS[(idx + 1) % REPORT_TABS.length].id);
              } else if (e.key === "ArrowLeft") {
                e.preventDefault();
                setActiveSavedId(null);
                setActiveTab(REPORT_TABS[(idx - 1 + REPORT_TABS.length) % REPORT_TABS.length].id);
              }
            }}
          >
            {REPORT_TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={activeTab === tab.id}
                tabIndex={activeTab === tab.id ? 0 : -1}
                className={`segmented-btn ${activeTab === tab.id ? "active" : ""}`}
                onClick={() => {
                  setActiveSavedId(null);
                  setActiveTab(tab.id);
                }}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="reports-controls">
            <div className="segmented" role="group" aria-label="Report time range">
              {RANGE_PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={`segmented-btn ${rangePreset === p.id ? "active" : ""}`}
                  aria-pressed={rangePreset === p.id}
                  onClick={() => selectPreset(p.id)}
                >
                  {p.label}
                </button>
              ))}
            </div>

            {rangePreset === "1M" && (
              <div className="reports-month-nav" role="group" aria-label="Report month">
                <button
                  type="button"
                  className="btn btn-sm btn-icon"
                  onClick={() => {
                    setActiveSavedId(null);
                    setSelectedMonth((m) => shiftYearMonth(m, -1));
                  }}
                  aria-label="Previous report month"
                >
                  ‹
                </button>
                <span className="tabular-nums reports-month-label">
                  {formatYearMonth(selectedMonth, "short")}
                </span>
                <button
                  type="button"
                  className="btn btn-sm btn-icon"
                  onClick={() => {
                    setActiveSavedId(null);
                    setSelectedMonth((m) => shiftYearMonth(m, 1));
                  }}
                  aria-label="Next report month"
                >
                  ›
                </button>
              </div>
            )}

            {rangePreset === "CUSTOM" && (
              <div className="reports-custom-range" aria-label="Custom month range">
                <input
                  type="month"
                  className="input reports-month-input"
                  aria-label="Start month"
                  value={customStart}
                  onChange={(e) => {
                    const nextStart = e.target.value;
                    setActiveSavedId(null);
                    setCustomStart(nextStart);
                    if (isYearMonth(nextStart) && isYearMonth(customEnd) && nextStart > customEnd) {
                      setCustomEnd(nextStart);
                    }
                  }}
                />
                <span className="reports-range-sep">–</span>
                <input
                  type="month"
                  className="input reports-month-input"
                  aria-label="End month"
                  value={customEnd}
                  onChange={(e) => {
                    const nextEnd = e.target.value;
                    setActiveSavedId(null);
                    setCustomEnd(nextEnd);
                    if (isYearMonth(nextEnd) && isYearMonth(customStart) && nextEnd < customStart) {
                      setCustomStart(nextEnd);
                    }
                  }}
                />
              </div>
            )}

            {rangePreset !== "1M" && rangePreset !== "CUSTOM" && (
              <button
                type="button"
                className="reports-span-pill tabular-nums"
                onClick={() => selectPreset("CUSTOM")}
                title="Click to edit custom date range"
              >
                {rangeLabel}
              </button>
            )}

            <form onSubmit={handleSaveReport} className="reports-save-form">
              <input
                type="text"
                className="input reports-save-input"
                placeholder="New report name..."
                value={newReportName}
                onChange={(e) => setNewReportName(e.target.value)}
              />
              <button
                type="submit"
                className="btn btn-primary btn-sm"
                disabled={!isWritable || !newReportName.trim() || savingReport}
              >
                {savingReport ? "Saving..." : "Save View"}
              </button>
            </form>
          </div>
        </div>

        {savedReports.length > 0 && (
          <div className="reports-saved-chips" aria-label="Saved custom reports">
            <span className="section-label">Saved</span>
            {savedReports.map((r) => (
              <span
                key={r.id}
                className={`badge chip-shared reports-saved-chip ${
                  activeSavedId === r.id ? "is-active" : ""
                }`}
              >
                <button
                  type="button"
                  className="reports-chip-load"
                  onClick={() => handleLoadSavedReport(r)}
                >
                  {r.name}
                </button>
                {confirmDeleteReportId === r.id ? (
                  <>
                    <button
                      type="button"
                      className="reports-chip-del"
                      style={{ color: "var(--red)", fontWeight: 600, fontSize: 10, padding: "0 4px" }}
                      disabled={deletingReportId === r.id}
                      onClick={() => void handleDeleteSavedReport(r)}
                      aria-label={`Confirm delete saved report ${r.name}`}
                    >
                      {deletingReportId === r.id ? "..." : "Delete"}
                    </button>
                    <button
                      type="button"
                      className="reports-chip-del"
                      style={{ fontSize: 10, padding: "0 3px" }}
                      disabled={deletingReportId === r.id}
                      onClick={() => setConfirmDeleteReportId(null)}
                      aria-label={`Cancel delete saved report ${r.name}`}
                    >
                      Cancel
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="reports-chip-del"
                    disabled={!isWritable}
                    onClick={() => setConfirmDeleteReportId(r.id)}
                    aria-label={`Delete saved report ${r.name}`}
                    title="Delete saved report"
                  >
                    <Icon name="x" size={11} />
                  </button>
                )}
              </span>
            ))}
          </div>
        )}
      </div>

      {/* ==================== TAB 1: CASH FLOW (SANKEY HERO) ==================== */}
      {activeTab === "cash-flow" && (
        <>
          <div className="grid-4 reports-kpis">
            <div className="card card-compact">
              <div className="section-label">Income · {shortPeriodTag}</div>
              <div className="reports-kpi-row">
                <span className="kpi-figure reports-kpi-val">
                  <MoneyCell cents={kpis.income} />
                </span>
                {kpis.incomeDeltaPct !== null && (
                  <span
                    className={`badge tabular-nums ${
                      kpis.incomeDeltaPct >= 0 ? "badge-local" : "variance-spike"
                    }`}
                    style={{ fontSize: 10 }}
                  >
                    {kpis.incomeDeltaPct >= 0 ? "+" : ""}
                    {kpis.incomeDeltaPct}%
                  </span>
                )}
              </div>
            </div>

            <div className="card card-compact">
              <div className="section-label">Spending · {shortPeriodTag}</div>
              <div className="reports-kpi-row">
                <span className="kpi-figure reports-kpi-val">
                  <MoneyCell cents={kpis.expenses} />
                </span>
                {kpis.expenseDeltaPct !== null && (
                  <span
                    className={`badge tabular-nums ${
                      kpis.expenseDeltaPct <= 0 ? "badge-local" : "variance-spike"
                    }`}
                    style={{ fontSize: 10 }}
                  >
                    {kpis.expenseDeltaPct >= 0 ? "+" : ""}
                    {kpis.expenseDeltaPct}%
                  </span>
                )}
              </div>
            </div>

            <div className="card card-compact">
              <div className="section-label">Net Savings · {shortPeriodTag}</div>
              <div className="reports-kpi-row">
                <span className="kpi-figure reports-kpi-val">
                  <MoneyCell cents={kpis.net} colorize />
                </span>
                <span
                  className={`badge tabular-nums ${
                    kpis.net >= 0 ? "badge-local" : "variance-spike"
                  }`}
                  style={{ fontSize: 10 }}
                >
                  {kpis.rate}% rate
                </span>
              </div>
            </div>

            <div className="card card-compact">
              <div className="section-label">
                {rangePreset === "1M" ? "Daily Avg Spend" : "Monthly Avg Spend"}
              </div>
              <div className="reports-kpi-row">
                <span className="kpi-figure reports-kpi-val">
                  <MoneyCell
                    cents={rangePreset === "1M" ? kpis.dailyAvgSpend : kpis.monthlyAvgSpend}
                  />
                </span>
                <span className="badge chip-shared tabular-nums" style={{ fontSize: 10 }}>
                  {rangePreset === "1M"
                    ? `${kpis.daysInSingleMonth}d · ${kpis.expenseCount} tx`
                    : `${kpis.activeMonthsInRange} mo · ${kpis.expenseCount} tx`}
                </span>
              </div>
            </div>
          </div>

          <div className="card card-compact reports-sankey-card">
            <div className="card-header reports-card-head">
              <div>
                {drill ? (
                  <nav className="reports-breadcrumb" aria-label="Cash flow drill-down">
                    <button
                      type="button"
                      className="reports-crumb-btn"
                      onClick={() => {
                        setDrill(null);
                        setShowAllNodes(false);
                        setHoveredLabel(null);
                      }}
                    >
                      All Cash Flow
                    </button>
                    {drill.group && (
                      <>
                        <span className="reports-crumb-sep">›</span>
                        {drill.category ? (
                          <button
                            type="button"
                            className="reports-crumb-btn"
                            onClick={() => {
                              setDrill({ group: drill.group, color: drill.color });
                              setShowAllNodes(false);
                              setHoveredLabel(null);
                            }}
                          >
                            {drill.group}
                          </button>
                        ) : (
                          <span className="reports-crumb-cur">{drill.group}</span>
                        )}
                      </>
                    )}
                    {drill.category && (
                      <>
                        <span className="reports-crumb-sep">›</span>
                        <span className="reports-crumb-cur">{drill.category}</span>
                      </>
                    )}
                  </nav>
                ) : (
                  <h2 className="card-title">Cash Flow — {rangeLabel}</h2>
                )}
                <div className="reports-card-sub">
                  {drill
                    ? sankeyModel.isMerchantLevel
                      ? `${sankeyModel.totalTx} transactions · Click any merchant to open the ledger`
                      : `${sankeyModel.totalTx} transactions · Click a category to see top merchants`
                    : `${kpis.txCount} transactions · Transfers excluded · Click any spending flow to drill in`}
                </div>
              </div>

              <div className="reports-sankey-actions">
                {drill ? (
                  <>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        if (drill.category && drill.group) {
                          setDrill({ group: drill.group, color: drill.color });
                        } else {
                          setDrill(null);
                        }
                        setShowAllNodes(false);
                      }}
                    >
                      ← Back
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() =>
                        navigateToTransactions(
                          `${buildDateRangePrefix()}-is:transfer category:${quoteQueryValue(drill.category ?? drill.group)}`,
                          "all",
                        )
                      }
                    >
                      Inspect {sankeyModel.totalTx} tx →
                    </button>
                  </>
                ) : (
                  <>
                    <div className="segmented" role="group" aria-label="Spending grouping">
                      <button
                        type="button"
                        className={`segmented-btn ${groupMode === "groups" ? "active" : ""}`}
                        aria-pressed={groupMode === "groups"}
                        onClick={() => {
                          setGroupMode("groups");
                          setShowAllNodes(false);
                        }}
                      >
                        Groups
                      </button>
                      <button
                        type="button"
                        className={`segmented-btn ${groupMode === "categories" ? "active" : ""}`}
                        aria-pressed={groupMode === "categories"}
                        onClick={() => {
                          setGroupMode("categories");
                          setShowAllNodes(false);
                        }}
                      >
                        Categories
                      </button>
                    </div>
                    <button
                      type="button"
                      className={`btn btn-sm ${excludeHousing ? "btn-primary" : ""}`}
                      aria-pressed={excludeHousing}
                      onClick={() => setExcludeHousing((v) => !v)}
                    >
                      {excludeHousing ? "Housing hidden" : "Excl. Housing"}
                    </button>
                    {showAllNodes && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setShowAllNodes(false)}
                      >
                        Collapse
                      </button>
                    )}
                    <span
                      className={`badge ${isDeficit ? "variance-spike" : "badge-local"}`}
                      style={{ fontSize: 10 }}
                    >
                      {isDeficit
                        ? "Deficit"
                        : excludeHousing
                          ? "Excl. housing"
                          : "100% accounted"}
                    </span>
                  </>
                )}
              </div>
            </div>

            <SankeyChart
              report={sankeyModel.report}
              height={drill ? 230 : 280}
              maxExpenseGroups={sankeyModel.maxVisible}
              onSelectGroup={handleSankeySelect}
              hoveredLabel={hoveredLabel}
              onHoverLabel={setHoveredLabel}
              leftColor={drill?.color ?? "var(--chart-income)"}
              shareLabel={drill ? "Share of selection" : "Share of inflow"}
              actionHint={
                sankeyModel.isMerchantLevel
                  ? "Click to inspect transactions →"
                  : "Click to drill down →"
              }
              showDrillChevron
              emptyTitle={`No cash flow activity in ${rangeLabel}`}
              emptyDescription="Try widening the time range above, importing transactions, or loading sample data."
            />

            {/* Interactive Month-Range Scrubber */}
            {scrubberMonths.length >= 2 && (
              <div className="reports-scrubber" aria-label="Quick month range selector">
                <div className="reports-scrubber-bars">
                  {scrubberMonths.map((m) => {
                    const inRange = m.month >= rangeStart && m.month <= rangeEnd;
                    const isEdge = m.month === rangeStart || m.month === rangeEnd;
                    const hPct = Math.max(
                      18,
                      Math.round((m.expense_cents / maxScrubberSpend) * 100),
                    );
                    const shortMo =
                      formatYearMonth(m.month, "short").split(" ")[0] ?? m.month.slice(5);
                    return (
                      <button
                        key={m.month}
                        type="button"
                        className={`reports-scrubber-col ${inRange ? "in-range" : ""} ${
                          isEdge ? "is-edge" : ""
                        }`}
                        onClick={(e) => handleScrubberClick(m.month, e)}
                        title={
                          blurred
                            ? formatYearMonth(m.month, "long")
                            : `${formatYearMonth(m.month, "long")}: ${formatCents(m.expense_cents)} spent · ${formatCents(m.net_savings_cents, { showSign: true })} net`
                        }
                        aria-label={`Select ${formatYearMonth(m.month, "long")}`}
                      >
                        <span className="reports-scrubber-track">
                          <span
                            className="reports-scrubber-bar"
                            style={{ height: `${hPct}%` }}
                          />
                        </span>
                        <span className="reports-scrubber-lbl">{shortMo.slice(0, 3)}</span>
                      </button>
                    );
                  })}
                </div>
                <span className="reports-scrubber-hint">
                  Click a month to focus · Shift-click to set a custom range
                </span>
              </div>
            )}
          </div>

          {/* Synchronized Breakdown Table */}
          {sankeyModel.rows.length > 0 && (
            <div className="card card-compact">
              <div className="card-header reports-card-head">
                <div>
                  <h2 className="card-title">
                    {drill
                      ? sankeyModel.isMerchantLevel
                        ? `Merchants in ${drill.category ?? drill.group}`
                        : `Categories in ${drill.group}`
                      : groupMode === "groups"
                        ? "Category Group Breakdown"
                        : "Category Breakdown"}
                  </h2>
                  <div className="reports-card-sub">
                    Share of spending · Hover a row to highlight its flow
                  </div>
                </div>
                <span className="section-label tabular-nums">
                  {sankeyModel.rows.length}{" "}
                  {sankeyModel.isMerchantLevel ? "merchants" : "categories"} ·{" "}
                  {sankeyModel.totalTx} tx
                </span>
              </div>

              <div className="reports-table-wrap">
                <table className="reports-table">
                  <thead>
                    <tr>
                      <th style={{ width: "28%" }}>
                        {sankeyModel.isMerchantLevel ? "Merchant" : "Category"}
                      </th>
                      <th style={{ width: "26%" }}>Share of Spend</th>
                      <th className="num" style={{ width: "9%" }}>
                        %
                      </th>
                      <th className="num" style={{ width: "7%" }}>
                        Tx
                      </th>
                      <th className="num" style={{ width: "12%" }}>
                        {rangePreset === "1M" ? "vs Prior" : "Avg / mo"}
                      </th>
                      <th className="num" style={{ width: "12%" }}>
                        Amount
                      </th>
                      <th style={{ width: "6%" }} />
                    </tr>
                  </thead>
                  <tbody>
                    {sankeyModel.rows.map((row) => {
                      const isActive = hoveredLabel === row.label;
                      return (
                        <tr
                          key={row.id}
                          className={isActive ? "is-hovered" : ""}
                          onMouseEnter={() => setHoveredLabel(row.label)}
                          onMouseLeave={() => setHoveredLabel(null)}
                          onClick={() => handleSankeySelect(row.label, "expense", row.id)}
                        >
                          <td>
                            <span className="reports-cat-cell">
                              <span
                                className="reports-swatch"
                                style={{ background: row.color }}
                              />
                              <span className="reports-cat-name">{row.label}</span>
                            </span>
                          </td>
                          <td>
                            <div className="prob-bar-track reports-table-bar">
                              <div
                                className="prob-bar-fill"
                                style={{
                                  width: `${Math.max(2, Math.min(100, row.share_of_spend_pct))}%`,
                                  background: row.color,
                                }}
                              />
                            </div>
                          </td>
                          <td className="num tabular-nums muted">
                            {row.share_of_spend_pct.toFixed(1)}%
                          </td>
                          <td className="num tabular-nums muted">{row.tx_count}</td>
                          <td className="num tabular-nums">
                            {rangePreset === "1M" ? (
                              row.delta_pct === null ? (
                                <span className="muted">—</span>
                              ) : (
                                <span
                                  className={
                                    row.delta_pct <= 0 ? "reports-pos" : "reports-neg"
                                  }
                                >
                                  {row.delta_pct >= 0 ? "+" : ""}
                                  {row.delta_pct}%
                                </span>
                              )
                            ) : (
                              <span className="muted">
                                <MoneyCell
                                  cents={Math.round(
                                    row.amount_cents / Math.max(kpis.activeMonthsInRange, 1),
                                  )}
                                />
                              </span>
                            )}
                          </td>
                          <td className="num tabular-nums reports-amt-cell">
                            <MoneyCell cents={row.amount_cents} />
                          </td>
                          <td className="num">
                            <button
                              type="button"
                              className="reports-inspect-btn"
                              aria-label={`Inspect ${row.label} transactions`}
                              title={`Inspect ${row.label} in ledger`}
                              onClick={(e) => {
                                e.stopPropagation();
                                handleInspectRow(row.label);
                              }}
                            >
                              →
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td>Total</td>
                      <td />
                      <td className="num tabular-nums">100%</td>
                      <td className="num tabular-nums">{sankeyModel.totalTx}</td>
                      <td className="num tabular-nums muted">
                        {rangePreset === "1M" ? (
                          "—"
                        ) : (
                          <MoneyCell
                            cents={Math.round(
                              sankeyModel.totalSpend / Math.max(kpis.activeMonthsInRange, 1),
                            )}
                          />
                        )}
                      </td>
                      <td className="num tabular-nums">
                        <MoneyCell cents={sankeyModel.totalSpend} />
                      </td>
                      <td />
                    </tr>
                  </tfoot>
                </table>
              </div>
            </div>
          )}
        </>
      )}

      {/* ==================== TAB 2: SPENDING ==================== */}
      {activeTab === "spending" && (
        <div className="reports-grid">
          <div className="card card-compact">
            <div className="card-header reports-card-head">
              <div>
                <h2 className="card-title">Top Merchants · {rangeLabel}</h2>
                <div className="reports-card-sub">
                  Synced to toolbar range · Click any merchant to filter ledger
                </div>
              </div>
              <div className="segmented" role="group" aria-label="Merchant filter">
                <button
                  type="button"
                  className={`segmented-btn ${!excludeHousing ? "active" : ""}`}
                  aria-pressed={!excludeHousing}
                  onClick={() => setExcludeHousing(false)}
                >
                  All
                </button>
                <button
                  type="button"
                  className={`segmented-btn ${excludeHousing ? "active" : ""}`}
                  aria-pressed={excludeHousing}
                  onClick={() => setExcludeHousing(true)}
                >
                  Excl. Housing
                </button>
              </div>
            </div>

            {spendingModel.topMerchants.length === 0 ? (
              <div className="empty-state reports-empty">
                <div className="empty-state-title">No merchant spend in {rangeLabel}</div>
                <div className="empty-state-desc">
                  Widen the date range or clear the housing filter to see top merchants.
                </div>
              </div>
            ) : (
              <div className="reports-merchant-list">
                {spendingModel.topMerchants.map((m) => (
                  <button
                    key={m.name}
                    type="button"
                    className="reports-merchant-row"
                    onClick={() =>
                      navigateToTransactions(
                        `${buildDateRangePrefix()}-is:transfer ${quoteQueryValue(m.name)}`,
                        "all",
                      )
                    }
                    title={`Inspect ${m.name} transactions`}
                  >
                    <div className="reports-merchant-meta">
                      <span className="reports-merchant-name">{m.name}</span>
                      <span className="reports-merchant-count tabular-nums">{m.count} tx</span>
                      <span className="reports-merchant-pct tabular-nums">
                        {m.pct.toFixed(1)}%
                      </span>
                      <span className="reports-merchant-amt tabular-nums">
                        <MoneyCell cents={m.cents} />
                      </span>
                    </div>
                    <div className="prob-bar-track reports-merchant-bar">
                      <div
                        className="prob-bar-fill"
                        style={{
                          width: `${Math.max(3, Math.round((m.cents / spendingModel.maxMerchant) * 100))}%`,
                          background: "var(--chart-expense-2)",
                        }}
                      />
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="reports-stack-col">
            <div className="card card-compact">
              <div className="card-header reports-card-head">
                <div>
                  <h2 className="card-title">Fixed vs Discretionary</h2>
                  <div className="reports-card-sub">
                    Housing, bills, utilities, insurance &amp; subscriptions vs everything else
                  </div>
                </div>
              </div>
              <div className="reports-alloc-bar">
                <div
                  className="reports-alloc-seg"
                  style={{
                    width: `${spendingModel.fixedPct}%`,
                    background: "var(--chart-expense-1)",
                  }}
                />
                <div
                  className="reports-alloc-seg"
                  style={{
                    width: `${100 - spendingModel.fixedPct}%`,
                    background: "var(--chart-expense-2)",
                  }}
                />
              </div>
              <div className="reports-alloc-meta tabular-nums">
                <span>
                  <span className="status-dot" style={{ background: "var(--chart-expense-1)" }} />{" "}
                  Fixed <strong><MoneyCell cents={spendingModel.fixedCents} /></strong> (
                  {spendingModel.fixedPct}%)
                </span>
                <span>
                  <span className="status-dot" style={{ background: "var(--chart-expense-2)" }} />{" "}
                  Discretionary{" "}
                  <strong><MoneyCell cents={spendingModel.discretionaryCents} /></strong> (
                  {100 - spendingModel.fixedPct}%)
                </span>
              </div>
            </div>

            <div className="card card-compact">
              <div className="card-header reports-card-head">
                <div>
                  <h2 className="card-title">Largest Expenses</h2>
                  <div className="reports-card-sub">Top individual outflows in {rangeLabel}</div>
                </div>
              </div>
              {spendingModel.largest.length === 0 ? (
                <div className="reports-card-sub">No outflows in this period.</div>
              ) : (
                <div className="reports-merchant-list">
                  {spendingModel.largest.map(({ tx, catName }) => (
                    <button
                      key={tx.id}
                      type="button"
                      className="reports-merchant-row"
                      onClick={() =>
                        navigateToTransactions(
                          `${buildDateRangePrefix()}-is:transfer ${quoteQueryValue(tx.merchant_name)}`,
                          "all",
                        )
                      }
                    >
                      <div className="reports-merchant-meta">
                        <span className="reports-merchant-name">{tx.merchant_name}</span>
                        <span className="reports-merchant-count">{catName}</span>
                        <span className="reports-merchant-count tabular-nums">
                          {tx.posted_date.slice(5)}
                        </span>
                        <span className="reports-merchant-amt tabular-nums">
                          <MoneyCell cents={Math.abs(tx.amount_cents)} />
                        </span>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ==================== TAB 3: NET WORTH ==================== */}
      {activeTab === "net-worth" && (
        <>
          <div className="grid-4 reports-kpis">
            <div className="card card-compact">
              <div className="section-label">Net Worth</div>
              <div className="kpi-figure reports-kpi-val">
                <MoneyCell cents={latestNw?.net_worth_cents ?? 0} />
              </div>
            </div>
            <div className="card card-compact">
              <div className="section-label">Change ({visibleNetWorth.length}M)</div>
              <div className="reports-kpi-row">
                <span className="kpi-figure reports-kpi-val">
                  <MoneyCell cents={nwDelta} showSign colorize />
                </span>
                {nwDeltaPct !== null && (
                  <span
                    className={`badge tabular-nums ${
                      nwDelta >= 0 ? "badge-local" : "variance-spike"
                    }`}
                    style={{ fontSize: 10 }}
                  >
                    {nwDeltaPct >= 0 ? "+" : ""}
                    {nwDeltaPct}%
                  </span>
                )}
              </div>
            </div>
            <div className="card card-compact">
              <div className="section-label">Total Assets</div>
              <div className="kpi-figure reports-kpi-val">
                <MoneyCell cents={latestNw?.assets_cents ?? 0} />
              </div>
            </div>
            <div className="card card-compact">
              <div className="section-label">Total Liabilities</div>
              <div className="kpi-figure reports-kpi-val">
                <MoneyCell cents={-(latestNw?.liabilities_cents ?? 0)} />
              </div>
            </div>
          </div>

          <div className="card card-compact">
            <div className="card-header reports-card-head">
              <div>
                <h2 className="card-title">Net Worth History</h2>
                <div className="reports-card-sub">
                  Click any month to open its Cash Flow breakdown
                </div>
              </div>
              <div className="reports-sankey-actions">
                {nwMode === "breakdown" && (
                  <div className="reports-legend">
                    <span>
                      <span className="status-dot" style={{ background: "var(--chart-income)" }} />{" "}
                      Assets
                    </span>
                    <span>
                      <span
                        className="status-dot"
                        style={{ background: "var(--chart-expense-4)" }}
                      />{" "}
                      Liabilities
                    </span>
                  </div>
                )}
                <div className="segmented" role="group" aria-label="Net worth chart mode">
                  <button
                    type="button"
                    className={`segmented-btn ${nwMode === "net" ? "active" : ""}`}
                    aria-pressed={nwMode === "net"}
                    onClick={() => setNwMode("net")}
                  >
                    Net Worth
                  </button>
                  <button
                    type="button"
                    className={`segmented-btn ${nwMode === "breakdown" ? "active" : ""}`}
                    aria-pressed={nwMode === "breakdown"}
                    onClick={() => setNwMode("breakdown")}
                  >
                    Assets vs Debt
                  </button>
                </div>
              </div>
            </div>
            {renderNetWorthArea()}
          </div>
        </>
      )}

      {/* ==================== TAB 4: TRENDS ==================== */}
      {activeTab === "trends" && (
        <>
          <div className="card card-compact">
            <div className="card-header reports-card-head">
              <div>
                <h2 className="card-title">Income vs Expense · {visibleTrends.length} Months</h2>
                <div className="reports-card-sub">
                  Transfers excluded · Click any month to open its Cash Flow Sankey
                </div>
              </div>
              <div className="reports-legend">
                <span>
                  <span className="status-dot" style={{ background: "var(--chart-income)" }} />{" "}
                  Income
                </span>
                <span>
                  <span className="status-dot" style={{ background: "var(--chart-expense-1)" }} />{" "}
                  Expense
                </span>
              </div>
            </div>
            {renderIncomeVsExpenseChart()}
          </div>

          {visibleTrends.length > 0 && (
            <div className="card card-compact">
              <div className="card-header reports-card-head">
                <h2 className="card-title">Monthly Summary</h2>
              </div>
              <div className="reports-table-wrap">
                <table className="reports-table">
                  <thead>
                    <tr>
                      <th>Month</th>
                      <th className="num">Income</th>
                      <th className="num">Expense</th>
                      <th className="num">Net Savings</th>
                      <th className="num">Savings Rate</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...visibleTrends].reverse().map((m) => (
                      <tr
                        key={m.month}
                        onClick={() => {
                          setSelectedMonth(m.month);
                          setRangePreset("1M");
                          setActiveTab("cash-flow");
                        }}
                      >
                        <td className="reports-cat-name">{formatYearMonth(m.month, "long")}</td>
                        <td className="num tabular-nums">
                          <MoneyCell cents={m.income_cents} />
                        </td>
                        <td className="num tabular-nums">
                          <MoneyCell cents={m.expense_cents} />
                        </td>
                        <td className="num tabular-nums">
                          <MoneyCell cents={m.net_savings_cents} showSign colorize />
                        </td>
                        <td className="num tabular-nums muted">{m.savings_rate_pct}%</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
};
