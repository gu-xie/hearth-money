import React, { useEffect, useMemo, useState } from "react";
import { api, ApiError } from "../../contracts/api";
import type {
  Account,
  AiStatus,
  CashFlowReport,
  Connection,
  NetWorthPoint,
  RecurringSeries,
  SpendPulseReport,
  Transaction,
} from "../../contracts/types";
import { useApp } from "../../state/AppContext";
import { CACHE_KEYS, dedupeFetch, getCached, setCached } from "../../state/dataCache";
import { formatYearMonth, getCurrentYearMonth, shiftYearMonth } from "../../utils/date";
import { BoardColumn, FinanceCard, HouseholdAvatars } from "../shared/BoardPrimitives";
import { Icon } from "../shared/Icon";
import { DotMatrixViz, HairlineSparkViz, ProportionalMeterViz } from "../shared/KpiMicroViz";
import { MoneyCell } from "../shared/MoneyCell";
import { NetWorthChart, type NetWorthTimeframe } from "../shared/NetWorthChart";
import { OTHER_NODE_ID, SankeyChart } from "../shared/SankeyChart";
import { VariancePill } from "../shared/VariancePill";
import {
  AiInferenceConfigSection,
  hasValidAiStatus,
  isAiInferenceConfigured,
  summarizeAiInference,
} from "../settings/AiInferenceConfigSection";

type VaultConnectionState = "ready" | "not_paired" | "offline";
type DashboardTab = "overview" | "board";

function formatShortUtcDate(isoDate: string): string {
  const parsed = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return isoDate;
  return parsed.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

export const DashboardPage: React.FC = () => {
  const {
    refreshTick,
    triggerRefresh,
    setRoute,
    simulateSync,
    unreviewedCount,
    pushToast,
    currentUser,
    users,
    edition,
    demoMode,
    privacyBlur,
    enterInteractiveDemo,
    sandboxBusy,
    loadSampleData,
    navigateToTransactions,
    setNewTxModalOpen,
    openManualAccountModal,
    openConnectionModal,
    vaultConnectionPhase,
    connectingVaultName,
    beginVaultConnectionWatch,
    isWritable,
  } = useApp();

  const currentMonth = getCurrentYearMonth();
  const cachedAccounts = getCached<Account[]>(CACHE_KEYS.accounts);
  const cachedNetWorth = getCached<NetWorthPoint[]>(CACHE_KEYS.netWorth(12));
  const cachedConnections = getCached<Connection[]>(CACHE_KEYS.connections);
  const cachedCashFlow = getCached<CashFlowReport>(CACHE_KEYS.cashFlow(currentMonth));
  const cachedRecurring = getCached<RecurringSeries[]>(CACHE_KEYS.recurring);
  const cachedSpendPulse = getCached<SpendPulseReport>(
    CACHE_KEYS.spendPulse(currentMonth, "avg_6m", true),
  );
  const hasWarmCache = cachedAccounts !== undefined && cachedNetWorth !== undefined;

  const [accounts, setAccounts] = useState<Account[]>(() => cachedAccounts ?? []);
  const [netWorth, setNetWorth] = useState<NetWorthPoint[]>(() => cachedNetWorth ?? []);
  const [connections, setConnections] = useState<Connection[]>(() => cachedConnections ?? []);
  const [cashFlow, setCashFlow] = useState<CashFlowReport | null>(() => cachedCashFlow ?? null);
  const [incomeHistory, setIncomeHistory] = useState<number[]>(() =>
    Array.isArray(cachedCashFlow?.income_history_cents) && cachedCashFlow.income_history_cents.length > 0
      ? cachedCashFlow.income_history_cents
      : cachedCashFlow
        ? [cachedCashFlow.income_cents]
        : [],
  );
  const [prevMonthIncomeCents, setPrevMonthIncomeCents] = useState<number | null>(() =>
    Array.isArray(cachedCashFlow?.income_history_cents) && cachedCashFlow.income_history_cents.length >= 2
      ? cachedCashFlow.income_history_cents[cachedCashFlow.income_history_cents.length - 2]
      : null,
  );
  const [recurring, setRecurring] = useState<RecurringSeries[]>(() =>
    Array.isArray(cachedRecurring) ? cachedRecurring : [],
  );
  const [spendPulse, setSpendPulse] = useState<SpendPulseReport | null>(
    () => cachedSpendPulse ?? null,
  );
  const [unreviewedTxs, setUnreviewedTxs] = useState<Transaction[]>([]);
  const [vaultState, setVaultState] = useState<VaultConnectionState>("ready");
  const [vaultMessage, setVaultMessage] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(() => hasWarmCache);

  const [timeframe, setTimeframe] = useState<NetWorthTimeframe>("1Y");
  const [activeTab, setActiveTab] = useState<DashboardTab>(() => {
    try {
      const saved = window.sessionStorage.getItem("hearth_dashboard_tab");
      return saved === "board" ? "board" : "overview";
    } catch {
      return "overview";
    }
  });
  const [showAllSankeyGroups, setShowAllSankeyGroups] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [aiStatus, setAiStatus] = useState<AiStatus | null>(null);
  const [aiStepSkipped, setAiStepSkipped] = useState<boolean>(() => {
    try {
      return window.sessionStorage.getItem("hearth_onboarding_ai_skipped") === "1";
    } catch {
      return false;
    }
  });
  const [editingAiInOnboarding, setEditingAiInOnboarding] = useState(false);

  useEffect(() => {
    try {
      window.sessionStorage.setItem("hearth_dashboard_tab", activeTab);
    } catch {
      // ignore storage errors
    }
  }, [activeTab]);

  const handleSyncAll = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      await simulateSync();
    } finally {
      setSyncing(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [accts, nw, conns, cf, rec] = await Promise.all([
          api.getAccounts(),
          api.getNetWorth(12),
          api.getConnections(),
          api.getCashFlow(currentMonth, { includeIncomeHistory: 6 }),
          api.getRecurring(),
        ]);
        if (cancelled) return;
        const safeAccts = Array.isArray(accts) ? accts : [];
        const safeNw = Array.isArray(nw) ? nw : [];
        const safeConns = Array.isArray(conns) ? conns : [];
        const safeRec = Array.isArray(rec) ? rec : [];
        setCached(CACHE_KEYS.accounts, safeAccts);
        setCached(CACHE_KEYS.netWorth(12), safeNw);
        setCached(CACHE_KEYS.connections, safeConns);
        setCached(CACHE_KEYS.cashFlow(currentMonth), cf);
        setCached(CACHE_KEYS.recurring, safeRec);
        setAccounts(safeAccts);
        setNetWorth(safeNw);
        setConnections(safeConns);
        setCashFlow(cf);
        setRecurring(safeRec);
        setIncomeHistory((prev) => (prev.length > 1 ? prev : [cf.income_cents]));
        setVaultState("ready");
        setVaultMessage(null);
        setLoaded(true);

        // Only fetch AI status for empty-vault admin onboarding guidance.
        if (safeAccts.length === 0 && currentUser?.role === "admin" && !demoMode) {
          dedupeFetch(CACHE_KEYS.aiStatus, () => api.getAiStatus())
            .then((status) => {
              if (cancelled) return;
              if (hasValidAiStatus(status)) {
                setCached(CACHE_KEYS.aiStatus, status);
                setAiStatus(status);
              } else {
                setAiStatus(null);
              }
            })
            .catch(() => {
              if (!cancelled) setAiStatus(null);
            });
        } else {
          setAiStatus(null);
        }

        // Non-blocking enrichment for 6-month income sparkline.
        // Prefer inline `income_history_cents` returned by getCashFlow (1 request vs 6),
        // falling back to 5 cached prior-month requests only for older vault servers.
        if (safeAccts.length > 0) {
          if (Array.isArray(cf.income_history_cents) && cf.income_history_cents.length >= 2) {
            setIncomeHistory(cf.income_history_cents);
            setPrevMonthIncomeCents(cf.income_history_cents[cf.income_history_cents.length - 2]);
          } else {
            const baseMonth = cf.month || currentMonth;
            const priorMonths = [5, 4, 3, 2, 1].map((offset) => shiftYearMonth(baseMonth, -offset));
            const priorCashFlows = await Promise.all(
              priorMonths.map((m) => {
                const cachedPrior = getCached<CashFlowReport>(CACHE_KEYS.cashFlow(m));
                if (cachedPrior) return Promise.resolve(cachedPrior);
                return dedupeFetch(CACHE_KEYS.cashFlow(m), () => api.getCashFlow(m))
                  .then((res) => {
                    setCached(CACHE_KEYS.cashFlow(m), res);
                    return res;
                  })
                  .catch(() => null);
              }),
            );
            if (cancelled) return;

            const hist = [
              ...priorCashFlows.map((item) => item?.income_cents ?? 0),
              cf.income_cents,
            ];
            setIncomeHistory(hist);
            const prevMonthCf = priorCashFlows[priorCashFlows.length - 1];
            setPrevMonthIncomeCents(
              prevMonthCf && typeof prevMonthCf.income_cents === "number"
                ? prevMonthCf.income_cents
                : null,
            );
          }
        } else {
          setIncomeHistory([]);
          setPrevMonthIncomeCents(null);
          setSpendPulse(null);
          setUnreviewedTxs([]);
        }
      } catch (err) {
        if (!cancelled) {
          if (err instanceof ApiError && err.code === "vault_not_paired") {
            setVaultState("not_paired");
            setVaultMessage(err.message);
            setLoaded(true);
            return;
          }
          if (err instanceof ApiError && (err.code === "vault_offline" || err.code === "vault_timeout")) {
            setVaultState("offline");
            setVaultMessage(err.message);
            setLoaded(true);
            return;
          }
          setLoaded(true);
          pushToast(err instanceof Error ? err.message : "Failed to load dashboard data");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshTick, currentMonth, pushToast, currentUser?.role, demoMode]);

  // Fetch Spend Pulse & Triage preview only when the Household Board tab is active.
  const hasAccounts = accounts.length > 0;
  const boardMonth = cashFlow?.month || currentMonth;
  useEffect(() => {
    if (activeTab !== "board" || !hasAccounts) return;
    let cancelled = false;
    const cachedTriage = getCached<Transaction[]>(CACHE_KEYS.transactions("triage", ""));
    if (Array.isArray(cachedTriage)) {
      setUnreviewedTxs(cachedTriage.slice(0, 4));
    }
    const pulseKey = CACHE_KEYS.spendPulse(boardMonth, "avg_6m", true);
    const cachedPulse = getCached<SpendPulseReport>(pulseKey);
    if (cachedPulse && Array.isArray(cachedPulse.rows)) {
      setSpendPulse(cachedPulse);
    }
    (async () => {
      const [pulseRes, triageRes] = await Promise.all([
        dedupeFetch(pulseKey, () =>
          api.getSpendPulse({ month: boardMonth, baseline: "avg_6m", pace_adjusted: true }),
        ).catch(() => null),
        dedupeFetch(CACHE_KEYS.transactions("triage", ""), () =>
          api.getTransactions({ unreviewed_only: true }),
        ).catch(() => null),
      ]);
      if (cancelled) return;
      if (pulseRes && Array.isArray(pulseRes.rows)) {
        setCached(pulseKey, pulseRes);
        setSpendPulse(pulseRes);
      }
      if (Array.isArray(triageRes)) {
        setCached(CACHE_KEYS.transactions("triage", ""), triageRes);
        setUnreviewedTxs(triageRes.slice(0, 4));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeTab, hasAccounts, boardMonth, refreshTick]);

  const latestNw = netWorth[netWorth.length - 1];
  const prevNw = netWorth[Math.max(0, netWorth.length - 2)];
  const nwDelta = latestNw && prevNw ? latestNw.net_worth_cents - prevNw.net_worth_cents : 0;
  const nwDeltaPct = useMemo(() => {
    if (netWorth.length < 2 || !latestNw || !prevNw || prevNw.net_worth_cents === 0) return null;
    return ((latestNw.net_worth_cents - prevNw.net_worth_cents) / Math.abs(prevNw.net_worth_cents)) * 100;
  }, [netWorth.length, latestNw, prevNw]);

  const incomeDeltaPct = useMemo(() => {
    if (!cashFlow || prevMonthIncomeCents === null || prevMonthIncomeCents <= 0) return null;
    return ((cashFlow.income_cents - prevMonthIncomeCents) / prevMonthIncomeCents) * 100;
  }, [cashFlow, prevMonthIncomeCents]);

  const spendingRatioPct = useMemo(() => {
    if (!cashFlow || cashFlow.income_cents <= 0) return null;
    return Math.round((Math.abs(cashFlow.expenses_cents) / cashFlow.income_cents) * 100);
  }, [cashFlow]);

  const topSpendPulseRows = useMemo(() => {
    const rows = spendPulse?.rows ?? [];
    return [...rows]
      .sort((a, b) => Math.abs(b.delta_cents) - Math.abs(a.delta_cents))
      .slice(0, 4);
  }, [spendPulse]);

  const accountNameById = useMemo(
    () => new Map(accounts.map((a) => [a.id, a.name])),
    [accounts],
  );

  const activeRecurring = useMemo(
    () =>
      (Array.isArray(recurring) ? recurring : []).filter(
        (r) => r.status !== "paused" && r.status !== "canceled",
      ),
    [recurring],
  );

  const handleSankeySelect = (
    label: string,
    kind: "income" | "expense" | "savings",
    nodeId?: string,
  ) => {
    if (kind === "savings") return;
    if (nodeId === OTHER_NODE_ID) {
      setShowAllSankeyGroups(true);
      return;
    }
    const targetMonth = cashFlow?.month ?? currentMonth;
    const parts: string[] = [`month:${targetMonth}`, "-is:transfer"];
    if (kind === "income") {
      parts.push("is:inflow");
    } else {
      parts.push("is:outflow");
    }
    const lower = label.trim().toLowerCase();
    if (lower === "other income" || lower === "uncategorized") {
      parts.push("is:uncategorized");
    } else {
      const safe = label.replace(/"/g, "");
      parts.push(safe.includes(" ") ? `category:"${safe}"` : `category:${safe}`);
    }
    navigateToTransactions(parts.join(" "), "all");
  };

  const isVaultConnecting = !demoMode && vaultConnectionPhase === "connecting" && vaultState !== "ready";
  const isVaultUnavailable = loaded && !demoMode && vaultState !== "ready";
  const isEmptyVault = loaded && vaultState === "ready" && accounts.length === 0;
  const isAdmin = currentUser?.role === "admin";
  const aiConfigured = isAiInferenceConfigured(aiStatus);
  const showOnboardingAiForm =
    isEmptyVault &&
    isAdmin &&
    !demoMode &&
    aiStatus !== null &&
    ((!aiConfigured && !aiStepSkipped) || editingAiInOnboarding);
  const canSeedSample = demoMode || isAdmin;
  const needsAttention = connections.some((connection) => connection.status !== "healthy");

  const handleSkipOnboardingAi = () => {
    setAiStepSkipped(true);
    setEditingAiInOnboarding(false);
    try {
      window.sessionStorage.setItem("hearth_onboarding_ai_skipped", "1");
    } catch {
      // ignore storage errors
    }
  };

  const connectionHealth = (
    <div className="card">
      <div className="card-header">
        <h2 className="card-title">Connection Health</h2>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => void handleSyncAll()}
          disabled={connections.length === 0 || syncing}
        >
          <Icon name="refresh" size={12} className={syncing ? "icon-spin" : undefined} />{" "}
          {syncing ? "Syncing…" : "Sync All"}
        </button>
      </div>

      {connections.length === 0 ? (
        <div className="empty-state" style={{ padding: "20px 14px" }}>
          <div className="empty-state-icon">
            <Icon name="accounts" size={16} />
          </div>
          <div className="empty-state-title">No read-only bank feeds yet</div>
          <div className="empty-state-desc">
            Connect SimpleFIN, Teller, or Plaid to sync balances automatically.
          </div>
          <div className="empty-state-actions">
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={!isWritable}
              onClick={openConnectionModal}
            >
              <Icon name="plus" size={12} /> Add Connection
            </button>
          </div>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {connections.map((c) => (
            <div key={c.id} className="dashboard-row">
              <div style={{ minWidth: 0 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 7, fontWeight: 500, fontSize: 12.5 }}>
                  <span className={`status-dot ${c.status}`} />
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {c.display_name}
                  </span>
                </div>
                <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 2 }}>
                  {c.status === "healthy"
                    ? `Synced ${c.last_sync_at?.slice(11, 16) ?? "recently"} UTC`
                    : c.last_error ?? c.status}
                </div>
              </div>
              {c.status === "needs_reauth" || c.status === "error" || c.status === "disconnected" ? (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => setRoute("accounts")}
                >
                  Reconnect
                </button>
              ) : c.status === "rate_limited" ? (
                <span className="pill-badge tone-amber">Rate limited</span>
              ) : (
                <span className="pill-badge tone-green">Healthy</span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );

  const upcomingBills = (
    <div className="card">
      <div className="card-header">
        <h2 className="card-title">Upcoming Bills &amp; Alerts</h2>
        <button type="button" className="btn btn-sm btn-ghost" onClick={() => setRoute("recurring")}>
          All ({activeRecurring.length})
        </button>
      </div>

      {activeRecurring.length === 0 ? (
        <div className="empty-state" style={{ padding: "20px 14px" }}>
          <div className="empty-state-icon">
            <Icon name="recurring" size={16} />
          </div>
          <div className="empty-state-title">No recurring bills detected</div>
          <div className="empty-state-desc">
            Once multi-month history is present, Hearth automatically tracks due dates and price hikes.
          </div>
          <div className="empty-state-actions">
            <button type="button" className="btn btn-sm" onClick={() => setRoute("recurring")}>
              View Recurring
            </button>
          </div>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {activeRecurring.slice(0, 5).map((r) => (
            <button
              key={r.id}
              type="button"
              className="dashboard-row bill-row"
              style={{ width: "100%", border: "none", background: "transparent", cursor: "pointer", textAlign: "left" }}
              onClick={() => navigateToTransactions(r.merchant_name, "all")}
              title={`Inspect ${r.merchant_name} charges`}
            >
              <span className="bill-mark" aria-hidden="true">
                {r.merchant_name.slice(0, 1)}
              </span>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 500, fontSize: 12.5 }}>{r.merchant_name}</div>
                <div style={{ fontSize: 11.5, color: "var(--text-muted)" }} className="tabular-nums">
                  Due <time dateTime={r.next_expected_date}>{formatShortUtcDate(r.next_expected_date)}</time> · {r.cadence}
                </div>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                {r.status === "price_hike" && r.price_change_pct != null && (
                  <VariancePill variancePct={r.price_change_pct} forceSpike />
                )}
                <MoneyCell cents={r.last_amount_cents} />
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );

  const heroKpiStrip = (
    <section className="kpi-hero-grid" aria-label="Key household metrics">
      {/* KPI 1: Household Net Worth + Dot-Matrix Equalizer */}
      <div className="kpi-hero-card">
        <div className="kpi-hero-head">
          <span className="kpi-hero-label">
            <span className="kpi-hero-icon tone-orange" aria-hidden="true">
              <Icon name="wallet" size={12} />
            </span>
            <span>Balance overview</span>
          </span>
          {nwDeltaPct !== null ? (
            <span className={`pill-badge tabular-nums ${nwDeltaPct >= 0 ? "tone-green" : "tone-red"} ${privacyBlur ? "privacy-blur" : ""}`}>
              {nwDeltaPct >= 0 ? "↑" : "↓"} {Math.abs(nwDeltaPct).toFixed(1)}%
            </span>
          ) : (
            <button
              type="button"
              className="kpi-hero-action"
              onClick={() => setRoute("accounts")}
              aria-label="Open Accounts"
              title="Open Accounts"
            >
              <Icon name="arrow-up-right" size={12} />
            </button>
          )}
        </div>
        <div>
          <div className="kpi-hero-figure">
            <MoneyCell cents={latestNw?.net_worth_cents ?? 0} />
          </div>
          <div className="kpi-hero-sub">
            <span>Total Net Worth</span>
            {netWorth.length >= 2 && (
              <>
                <span>·</span>
                <span className="tabular-nums">
                  <MoneyCell cents={nwDelta} showSign /> MoM
                </span>
              </>
            )}
          </div>
        </div>
        <DotMatrixViz
          values={netWorth.map((p) => p.net_worth_cents)}
          label="12-month net worth trend"
        />
      </div>

      {/* KPI 2: Monthly Income + Hairline Bar Sparkline */}
      <div className="kpi-hero-card">
        <div className="kpi-hero-head">
          <span className="kpi-hero-label">
            <span className="kpi-hero-icon tone-blue" aria-hidden="true">
              <Icon name="calendar" size={12} />
            </span>
            <span>Monthly income</span>
          </span>
          <button
            type="button"
            className="kpi-hero-action"
            onClick={() => setRoute("reports")}
            aria-label="Open Reports"
            title="Open Reports"
          >
            <Icon name="arrow-up-right" size={12} />
          </button>
        </div>
        <div>
          <div className="kpi-hero-figure">
            <MoneyCell cents={cashFlow?.income_cents ?? 0} />
          </div>
          <div className="kpi-hero-sub">
            {incomeDeltaPct !== null ? (
              <>
                <span
                  className={`tabular-nums ${privacyBlur ? "privacy-blur" : ""}`}
                  style={{
                    fontWeight: 600,
                    color: incomeDeltaPct >= 0 ? "var(--green)" : "var(--red)",
                  }}
                >
                  {incomeDeltaPct >= 0 ? "+" : ""}
                  {incomeDeltaPct.toFixed(1)}%
                </span>
                <span>vs last month</span>
              </>
            ) : (
              <span>{formatYearMonth(cashFlow?.month ?? currentMonth, "long")} inflows</span>
            )}
          </div>
        </div>
        <HairlineSparkViz
          values={incomeHistory}
          label="6-month household income history"
        />
      </div>

      {/* KPI 3: Monthly Spending + Rounded Proportional Meter */}
      <div className="kpi-hero-card">
        <div className="kpi-hero-head">
          <span className="kpi-hero-label">
            <span className="kpi-hero-icon tone-green" aria-hidden="true">
              <Icon name="credit-card" size={12} />
            </span>
            <span>Spending</span>
          </span>
          <button
            type="button"
            className="kpi-hero-action"
            onClick={() => setRoute("spend-pulse")}
            aria-label="Open Spend Pulse"
            title="Open Spend Pulse"
          >
            <Icon name="arrow-up-right" size={12} />
          </button>
        </div>
        <div>
          <div className="kpi-hero-figure">
            <MoneyCell cents={cashFlow?.expenses_cents ?? 0} />
          </div>
          <div className="kpi-hero-sub">
            {spendingRatioPct !== null ? (
              <span className={privacyBlur ? "privacy-blur" : ""}>
                <strong className="tabular-nums" style={{ color: "var(--text-primary)" }}>
                  {spendingRatioPct}%
                </strong>{" "}
                of income spent
              </span>
            ) : (
              <span>{privacyBlur ? "Hidden by Privacy Blur" : "No income recorded this month"}</span>
            )}
          </div>
        </div>
        <ProportionalMeterViz
          ratioPct={spendingRatioPct}
          label={
            spendingRatioPct !== null
              ? `${spendingRatioPct}% of monthly income spent`
              : "No income recorded this month"
          }
        />
      </div>
    </section>
  );

  const overviewPanels = (
    <div className="dashboard-panels">
      <div className="dashboard-primary">
        <div className="card portfolio">
          <div className="card-header" style={{ alignItems: "flex-start" }}>
            <div>
              <div className="section-label">Household Net Worth</div>
              <div style={{ display: "flex", alignItems: "baseline", gap: 10, marginTop: 4, flexWrap: "wrap" }}>
                <span className="hero-figure">
                  <MoneyCell cents={latestNw?.net_worth_cents ?? 0} />
                </span>
                {netWorth.length >= 2 && (
                  <span
                    className={`pill-badge tabular-nums ${nwDelta >= 0 ? "tone-green" : "tone-red"}`}
                  >
                    <MoneyCell cents={nwDelta} showSign /> MoM
                  </span>
                )}
              </div>
            </div>

            <div className="segmented" role="group" aria-label="Net worth timeframe">
              {(["3M", "6M", "1Y"] as NetWorthTimeframe[]).map((tf) => (
                <button
                  key={tf}
                  type="button"
                  className={`segmented-btn ${timeframe === tf ? "active" : ""}`}
                  aria-pressed={timeframe === tf}
                  onClick={() => setTimeframe(tf)}
                  style={{ padding: "3px 8px", fontSize: 11 }}
                >
                  {tf}
                </button>
              ))}
            </div>
          </div>

          <NetWorthChart key={timeframe} points={netWorth} timeframe={timeframe} height={224} />

          <div className="balance-breakdown">
            <div>
              <div className="section-label">Assets</div>
              <MoneyCell cents={latestNw?.assets_cents ?? 0} />
            </div>
            <div>
              <div className="section-label">Liabilities</div>
              <MoneyCell cents={-(latestNw?.liabilities_cents ?? 0)} />
            </div>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setRoute("accounts")}>
              View accounts →
            </button>
          </div>
          <div className="portfolio-links">
            <span>
              {accounts.length} visible {accounts.length === 1 ? "account" : "accounts"} (
              {accounts.filter((a) => a.visibility === "private").length} private)
            </span>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => navigateToTransactions("", "triage")}
            >
              {unreviewedCount} items in Triage Inbox →
            </button>
          </div>
        </div>

        <div className="card cash-flow">
          <div className="card-header">
            <div>
              <h2 className="card-title">
                Cash Flow — {formatYearMonth(cashFlow?.month ?? currentMonth, "long")}
              </h2>
              <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                Transfers excluded · Select a flow to explore · Savings rate{" "}
                <strong className={`tabular-nums ${privacyBlur ? "privacy-blur" : ""}`} style={{ color: "var(--green)" }}>
                  {cashFlow?.savings_rate_pct ?? 0}%
                </strong>
              </div>
            </div>
            <button type="button" className="btn btn-sm" onClick={() => setRoute("spend-pulse")}>
              Open Spend Pulse →
            </button>
          </div>
          {!isEmptyVault && cashFlow && (
            <dl className="cash-summary">
              <div>
                <dt>Income</dt>
                <dd>
                  <MoneyCell cents={cashFlow.income_cents} />
                </dd>
              </div>
              <div>
                <dt>Spending</dt>
                <dd>
                  <MoneyCell cents={cashFlow.expenses_cents} />
                </dd>
              </div>
              <div>
                <dt>Net savings</dt>
                <dd>
                  <MoneyCell cents={cashFlow.net_savings_cents} colorize />
                </dd>
              </div>
            </dl>
          )}
          {cashFlow && (
            <SankeyChart
              report={cashFlow}
              onSelectGroup={handleSankeySelect}
              maxExpenseGroups={showAllSankeyGroups ? 20 : 6}
            />
          )}
        </div>
      </div>

      <div className="dashboard-rail">
        {needsAttention ? connectionHealth : upcomingBills}
        {needsAttention ? upcomingBills : connectionHealth}
      </div>
    </div>
  );

  const boardView = (
    <div className="board-grid" data-testid="dashboard-board-view">
      {/* Column 1: Upcoming Bills */}
      <BoardColumn
        icon="calendar"
        title="Upcoming Bills"
        count={activeRecurring.length}
        addLabel="View all recurring"
        onAdd={() => setRoute("recurring")}
        emptyText="No recurring bills detected yet."
      >
        {activeRecurring.slice(0, 4).map((r) => (
          <FinanceCard
            key={r.id}
            categoryLabel={r.cadence}
            categoryIcon="recurring"
            badgeLabel={r.status === "price_hike" ? "Price hike" : "Scheduled"}
            badgeTone={r.status === "price_hike" ? "red" : "green"}
            title={r.merchant_name}
            amountCents={Math.abs(r.last_amount_cents)}
            footerLeft={
              <>
                <Icon name="calendar" size={11} />
                <span>Due {formatShortUtcDate(r.next_expected_date)}</span>
              </>
            }
            footerRight={r.cadence}
            onClick={() => navigateToTransactions(r.merchant_name, "all")}
          />
        ))}
      </BoardColumn>

      {/* Column 2: Spend Pulse */}
      <BoardColumn
        icon="pulse"
        title="Spend Pulse"
        count={spendPulse?.rows?.length ?? 0}
        addLabel="Open Spend Pulse"
        onAdd={() => setRoute("spend-pulse")}
        emptyText="No spending variance data for this month."
      >
        {topSpendPulseRows.map((row) => {
          const base = Math.max(Math.abs(row.baseline_cents), 1);
          const pct = Math.min(100, Math.round((Math.abs(row.current_cents) / base) * 100));
          const tone =
            row.variance_pct > 10 ? "red" : row.variance_pct <= 0 ? "green" : "amber";
          const roundedPct = Math.round(row.variance_pct);
          const sign = roundedPct > 0 ? "+" : "";
          return (
            <FinanceCard
              key={row.category_id}
              categoryLabel={row.group_name}
              categoryIcon="tag"
              badgeLabel={privacyBlur ? "••%" : `${sign}${roundedPct}%`}
              badgeTone={tone}
              title={row.category_name}
              amountCents={Math.abs(row.current_cents)}
              amountSuffix={
                <>
                  / <MoneyCell cents={Math.abs(row.baseline_cents)} />
                </>
              }
              progressPct={pct}
              progressTone={tone}
              footerLeft={`${row.transaction_count} ${row.transaction_count === 1 ? "tx" : "txs"}`}
              footerRight="vs 6-mo avg"
              onClick={() => {
                const targetMonth = cashFlow?.month ?? currentMonth;
                const safe = row.category_name.replace(/"/g, "");
                const catTok = safe.includes(" ") ? `category:"${safe}"` : `category:${safe}`;
                navigateToTransactions(`month:${targetMonth} -is:transfer is:outflow ${catTok}`, "all");
              }}
            />
          );
        })}
      </BoardColumn>

      {/* Column 3: Needs Review */}
      <BoardColumn
        icon="inbox"
        title="Needs Review"
        count={unreviewedCount}
        addLabel="Open Triage Inbox"
        onAdd={() => navigateToTransactions("", "triage")}
        emptyText="Inbox zero — everything is reviewed."
      >
        {unreviewedTxs.map((tx) => (
          <FinanceCard
            key={tx.id}
            categoryLabel={tx.is_pending ? "Pending" : "Triage"}
            categoryIcon="inbox"
            badgeLabel={tx.is_pending ? "Pending" : "Unreviewed"}
            badgeTone="amber"
            title={tx.merchant_name || tx.raw_name}
            amountCents={tx.amount_cents}
            footerLeft={
              <>
                <Icon name="calendar" size={11} />
                <span>{formatShortUtcDate(tx.posted_date)}</span>
              </>
            }
            footerRight={accountNameById.get(tx.account_id) ?? "Account"}
            onClick={() => navigateToTransactions(tx.merchant_name || tx.raw_name, "triage")}
          />
        ))}
      </BoardColumn>

      {/* Column 4: Income & Savings */}
      <BoardColumn
        icon="trending-up"
        title="Income & Savings"
        count={
          (cashFlow?.income_sources?.length ?? 0) +
          (cashFlow && (cashFlow.income_cents > 0 || cashFlow.expenses_cents > 0) ? 1 : 0)
        }
        addLabel={isWritable ? "Log transaction" : undefined}
        onAdd={isWritable ? () => setNewTxModalOpen(true) : undefined}
        emptyText="No income recorded this month."
      >
        {cashFlow && (cashFlow.income_cents > 0 || cashFlow.expenses_cents > 0) && (
          <FinanceCard
            categoryLabel="Net Savings"
            categoryIcon="piggy-bank"
            badgeLabel={
              privacyBlur
                ? "••%"
                : cashFlow.savings_rate_pct >= 20
                  ? `${cashFlow.savings_rate_pct}% rate`
                  : `${cashFlow.savings_rate_pct}%`
            }
            badgeTone={cashFlow.net_savings_cents >= 0 ? "violet" : "red"}
            title={`${formatYearMonth(cashFlow.month, "long")} Retained`}
            amountCents={cashFlow.net_savings_cents}
            showSign
            colorizeAmount
            progressPct={Math.max(0, Math.min(100, cashFlow.savings_rate_pct))}
            progressTone={cashFlow.net_savings_cents >= 0 ? "violet" : "red"}
            footerLeft="After expenses"
            footerRight="Transfers excluded"
            onClick={() => setRoute("reports")}
          />
        )}
        {(cashFlow?.income_sources ?? []).slice(0, 3).map((grp) => (
          <FinanceCard
            key={grp.label}
            categoryLabel="Income"
            categoryIcon="trending-up"
            badgeLabel="Deposited"
            badgeTone="green"
            title={grp.label}
            amountCents={grp.amount_cents}
            showSign
            footerLeft={formatYearMonth(cashFlow?.month ?? currentMonth, "short")}
            footerRight="Inflow"
            onClick={() => handleSankeySelect(grp.label, "income")}
          />
        ))}
      </BoardColumn>
    </div>
  );

  const populatedDashboard = (
    <>
      <div className="overview-heading-row">
        <div>
          <h1 className="overview-title">Financial overview</h1>
          <p className="overview-subtitle">
            {formatYearMonth(cashFlow?.month ?? currentMonth, "long")} income, spending, net worth &amp; commitments
          </p>
        </div>
        <HouseholdAvatars users={users} currentUser={currentUser} />
      </div>

      {heroKpiStrip}

      <div className="workspace-toolbar" role="region" aria-label="Dashboard workspace views">
        <div className="workspace-toolbar-left">
          <span className="workspace-toolbar-title">Household finances</span>
          <div
            className="workspace-tabs"
            role="tablist"
            aria-label="Dashboard view mode"
            onKeyDown={(e) => {
              if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
                e.preventDefault();
                setActiveTab((cur) => (cur === "overview" ? "board" : "overview"));
              }
            }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "overview"}
              tabIndex={activeTab === "overview" ? 0 : -1}
              className={`workspace-tab-btn ${activeTab === "overview" ? "active" : ""}`}
              onClick={() => setActiveTab("overview")}
            >
              <Icon name="dashboard" size={14} />
              <span>Overview</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "board"}
              tabIndex={activeTab === "board" ? 0 : -1}
              className={`workspace-tab-btn ${activeTab === "board" ? "active" : ""}`}
              onClick={() => setActiveTab("board")}
            >
              <Icon name="board" size={14} />
              <span>Board</span>
            </button>
          </div>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={() => navigateToTransactions("", "all")}
          >
            <Icon name="list" size={13} />
            <span>Open Ledger →</span>
          </button>
        </div>

        <div className="workspace-toolbar-right">
          {needsAttention && (
            <button
              type="button"
              className="pill-badge tone-red"
              style={{ border: "none", cursor: "pointer" }}
              onClick={() => setRoute("accounts")}
            >
              <Icon name="alert" size={11} />
              <span>Connection needs attention</span>
            </button>
          )}
          <span className="static-period-pill">
            <Icon name="calendar" size={13} />
            <span className="tabular-nums">{formatYearMonth(cashFlow?.month ?? currentMonth, "short")}</span>
          </span>
          {connections.length > 0 && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={syncing}
              onClick={() => void handleSyncAll()}
            >
              <Icon name="refresh" size={12} className={syncing ? "icon-spin" : undefined} />
              <span>{syncing ? "Syncing…" : "Sync"}</span>
            </button>
          )}
        </div>
      </div>

      {activeTab === "overview" ? overviewPanels : boardView}
    </>
  );

  return (
    <div className="dashboard">
      {/* SaaS Vault Provisioning / Connecting / Reconnect Onboarding */}
      {isVaultUnavailable && (
        <section
          className="onboarding-hero"
          aria-label={
            isVaultConnecting
              ? "Connecting to your Privacy Vault"
              : vaultState === "not_paired"
                ? "Set up your Privacy Vault"
                : "Reconnect your Privacy Vault"
          }
          data-testid="vault-onboarding-card"
        >
          <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
            <div>
              <span className={`badge ${isVaultConnecting ? "badge-local" : ""}`} style={{ marginBottom: 8 }}>
                {isVaultConnecting ? (
                  <span className="vault-pulse-dot" aria-hidden="true" />
                ) : (
                  <Icon name="shield" size={11} />
                )}
                {isVaultConnecting
                  ? "Connecting to your computer…"
                  : vaultState === "not_paired"
                    ? "Step 1 of 3 · Link your computer"
                    : "Hearth Vault offline"}
              </span>
              <h2 className="card-title" style={{ fontSize: 18, marginTop: 4 }}>
                {isVaultConnecting
                  ? `Connecting to ${connectingVaultName ?? "your Hearth Vault"}…`
                  : vaultState === "not_paired"
                    ? "Link your computer to get started"
                    : "Your Hearth Vault is currently offline"}
              </h2>
              <p style={{ margin: "6px 0 0", fontSize: 13, color: "var(--text-secondary)", maxWidth: 640, lineHeight: 1.55 }}>
                {isVaultConnecting
                  ? "Pairing is confirmed. Waiting for Hearth Vault on your computer to finish connecting — your dashboard will load automatically."
                  : vaultState === "not_paired"
                    ? "Your accounts and transactions stay encrypted on your own Mac or Windows computer — never stored in the cloud. Link Hearth Vault once, then connect your banks or import your history."
                    : (vaultMessage ?? "Open Hearth Vault on your computer to reconnect your encrypted ledger.")}
              </p>
            </div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {!isVaultConnecting && vaultState === "offline" && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    beginVaultConnectionWatch();
                    triggerRefresh();
                  }}
                >
                  <Icon name="refresh" size={12} /> Retry Connection
                </button>
              )}
              {!isVaultConnecting && vaultState === "not_paired" && (
                <button
                  type="button"
                  className="btn btn-sm"
                  data-testid="vault-try-demo-btn"
                  onClick={enterInteractiveDemo}
                >
                  <Icon name="sparkles" size={12} /> Try Interactive Demo
                </button>
              )}
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => setRoute("vault")}
              >
                {isVaultConnecting
                  ? "View Vault Status →"
                  : vaultState === "not_paired"
                    ? "Link Hearth Vault →"
                    : "Open Vault Setup →"}
              </button>
            </div>
          </div>

          <ol className="setup-checklist">
            <li className="setup-checklist-item done">
              <div className="setup-checklist-head">
                <span className="vault-step-badge"><Icon name="check" size={11} /></span>
                <span>Sign in</span>
              </div>
              <p className="setup-checklist-desc">
                Signed in as {currentUser?.display_name ?? "household member"}.
              </p>
            </li>

            <li className="setup-checklist-item active">
              <div className="setup-checklist-head">
                <span className="vault-step-badge">2</span>
                <span>{vaultState === "not_paired" ? "Link computer" : "Open Hearth Vault"}</span>
              </div>
              <p className="setup-checklist-desc">
                {vaultState === "not_paired"
                  ? "Download Hearth Vault for Mac or Windows and click Connect in Browser."
                  : "Open Hearth Vault from your menu bar or System Tray to resume syncing."}
              </p>
            </li>

            <li className="setup-checklist-item">
              <div className="setup-checklist-head">
                <span className="vault-step-badge">3</span>
                <span>Set up AI inference</span>
              </div>
              <p className="setup-checklist-desc">
                Choose a local model or provider for automatic categorization and Ask Hearth Q&amp;A.
              </p>
            </li>

            <li className="setup-checklist-item">
              <div className="setup-checklist-head">
                <span className="vault-step-badge">4</span>
                <span>Add accounts &amp; import</span>
              </div>
              <p className="setup-checklist-desc">
                Connect your banks automatically, drop in a Monarch/CSV export, or track manually.
              </p>
            </li>
          </ol>
        </section>
      )}

      {/* Empty Vault Onboarding Hero */}
      {isEmptyVault && (
        <section className="onboarding-hero" aria-label="Welcome to Hearth Money">
          <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
            <div>
              <span className="badge badge-local" style={{ marginBottom: 8 }}>
                <Icon name="shield" size={11} />{" "}
                {showOnboardingAiForm
                  ? "Step 2 of 3 · Set up AI inference"
                  : edition === "saas" && !demoMode
                    ? "Computer linked · Ready for accounts"
                    : "Encrypted vault ready"}
              </span>
              <h2 className="card-title" style={{ fontSize: 19, marginTop: 4 }}>
                Welcome to Hearth Money — Get Started
              </h2>
              <p style={{ margin: "6px 0 0", fontSize: 13, color: "var(--text-secondary)", maxWidth: 620, lineHeight: 1.5 }}>
                {showOnboardingAiForm
                  ? "Your Privacy Vault is connected. Set up AI inference first so accounts and transactions are categorized automatically as soon as you import or connect your banks."
                  : "Bring in your accounts to see net worth, cash flow, and upcoming bills. Everything stays encrypted on your own device."}
              </p>
            </div>
            {canSeedSample && (
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => void loadSampleData()}
                disabled={sandboxBusy}
              >
                <Icon name="database" size={12} />{" "}
                {sandboxBusy ? "Loading Sample Data..." : "Load 12-Month Sample Data"}
              </button>
            )}
          </div>

          {!demoMode && (
            <ol className="setup-checklist" data-testid="onboarding-checklist">
              <li className="setup-checklist-item done">
                <div className="setup-checklist-head">
                  <span className="vault-step-badge"><Icon name="check" size={11} /></span>
                  <span>Sign in</span>
                </div>
                <p className="setup-checklist-desc">
                  Signed in as {currentUser?.display_name ?? "household member"}.
                </p>
              </li>

              <li className="setup-checklist-item done">
                <div className="setup-checklist-head">
                  <span className="vault-step-badge"><Icon name="check" size={11} /></span>
                  <span>Privacy Vault ready</span>
                </div>
                <p className="setup-checklist-desc">
                  Your encrypted ledger is online and ready on your device.
                </p>
              </li>

              <li className={`setup-checklist-item ${aiConfigured ? "done" : showOnboardingAiForm ? "active" : ""}`}>
                <div className="setup-checklist-head">
                  <span className="vault-step-badge">
                    {aiConfigured ? <Icon name="check" size={11} /> : "3"}
                  </span>
                  <span>Set up AI inference</span>
                </div>
                <p className="setup-checklist-desc">
                  {aiConfigured
                    ? summarizeAiInference(aiStatus)
                    : aiStepSkipped
                      ? "Skipped for now — you can enable AI anytime."
                      : "Configure Auto-Categorization & Ask Hearth before importing."}
                </p>
              </li>

              <li className={`setup-checklist-item ${!showOnboardingAiForm ? "active" : ""}`}>
                <div className="setup-checklist-head">
                  <span className="vault-step-badge">4</span>
                  <span>Add accounts &amp; import</span>
                </div>
                <p className="setup-checklist-desc">
                  Connect banks, import Monarch/CSV history, or add manual accounts.
                </p>
              </li>
            </ol>
          )}

          {showOnboardingAiForm && (
            <div style={{ marginTop: 14 }} data-testid="onboarding-ai-step">
              <AiInferenceConfigSection
                variant="onboarding"
                aiStatus={aiStatus}
                onAiStatusChange={setAiStatus}
                saveLabel="Save AI & Continue →"
                onSaved={(updated) => {
                  setAiStatus(updated);
                  const configured = isAiInferenceConfigured(updated);
                  setAiStepSkipped(!configured);
                  setEditingAiInOnboarding(false);
                  try {
                    if (configured) {
                      window.sessionStorage.removeItem("hearth_onboarding_ai_skipped");
                    } else {
                      window.sessionStorage.setItem("hearth_onboarding_ai_skipped", "1");
                    }
                  } catch {
                    // ignore storage errors
                  }
                }}
                onSkip={handleSkipOnboardingAi}
              />
            </div>
          )}

          {isEmptyVault && isAdmin && !demoMode && aiStatus !== null && !showOnboardingAiForm && (
            <div
              style={{
                marginTop: 12,
                padding: "10px 14px",
                borderRadius: "var(--radius-md)",
                border: "1px solid var(--border)",
                background: "var(--surface-2)",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                flexWrap: "wrap",
              }}
              data-testid="onboarding-ai-summary"
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5 }}>
                <Icon name="sparkles" size={14} />
                <span>
                  {aiConfigured ? (
                    <>
                      <strong>AI inference ready:</strong> {summarizeAiInference(aiStatus)}
                    </>
                  ) : (
                    <>
                      <strong>AI inference not configured yet.</strong> Set it up now for automatic
                      account and transaction categorization.
                    </>
                  )}
                </span>
              </div>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setEditingAiInOnboarding(true)}
              >
                {aiConfigured ? "Edit AI Settings" : "Set up AI Inference"}
              </button>
            </div>
          )}

          <div className="onboarding-grid onboarding-grid-3">
            <button
              type="button"
              className={`onboarding-tile ${showOnboardingAiForm ? "" : "featured"}`}
              disabled={!isWritable}
              onClick={openConnectionModal}
            >
              <span className="empty-state-icon" style={{ background: "var(--green-soft)", color: "var(--green)" }}>
                <Icon name="accounts" size={16} />
              </span>
              <div>
                <div style={{ fontWeight: 600, fontSize: 13.5, color: "var(--text-primary)" }}>
                  Connect a Bank
                </div>
                <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 4, lineHeight: 1.45 }}>
                  Sync checking, credit cards, and investments automatically with read-only access
                </div>
              </div>
            </button>

            <button type="button" className="onboarding-tile" onClick={() => setRoute("import")}>
              <span className="empty-state-icon">
                <Icon name="import" size={16} />
              </span>
              <div>
                <div style={{ fontWeight: 600, fontSize: 13.5, color: "var(--text-primary)" }}>
                  Import Monarch, CSV, or OFX
                </div>
                <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 4, lineHeight: 1.45 }}>
                  Match Monarch transactions and balances to your banks, or import a statement
                </div>
              </div>
            </button>

            <button
              type="button"
              className="onboarding-tile"
              disabled={!isWritable}
              onClick={openManualAccountModal}
            >
              <span className="empty-state-icon">
                <Icon name="plus" size={16} />
              </span>
              <div>
                <div style={{ fontWeight: 600, fontSize: 13.5, color: "var(--text-primary)" }}>
                  Add Manual Account
                </div>
                <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 4, lineHeight: 1.45 }}>
                  Track home equity, cash savings, brokerage, or loans without linking a bank
                </div>
              </div>
            </button>
          </div>
        </section>
      )}

      {isVaultUnavailable || isEmptyVault ? null : loaded ? (
        populatedDashboard
      ) : (
        <div className="kpi-hero-grid" role="status" aria-label="Loading dashboard">
          {[0, 1, 2].map((i) => (
            <div key={i} className="kpi-hero-card skeleton-card">
              <div className="skeleton-line" style={{ width: 120, height: 12 }} />
              <div className="skeleton-line" style={{ width: 170, height: 32, marginTop: 8 }} />
              <div className="skeleton-block" style={{ height: 38, marginTop: 12 }} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
