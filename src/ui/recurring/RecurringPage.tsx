import React, { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../contracts/api";
import type { Category, RecurringSeries } from "../../contracts/types";
import { useApp } from "../../state/AppContext";
import {
  CACHE_KEYS,
  dedupeFetch,
  getCached,
  getFreshCached,
  METADATA_CACHE_TTL_MS,
  setCached,
} from "../../state/dataCache";
import { formatYearMonth, getCurrentYearMonth } from "../../utils/date";
import { BoardColumn, FinanceCard } from "../shared/BoardPrimitives";
import { Icon } from "../shared/Icon";
import { formatCents, MoneyCell } from "../shared/MoneyCell";

type RecurringViewMode = "board" | "schedule" | "list";

/** Normalizes any recurring cadence to an estimated monthly equivalent in cents. */
export function normalizeRecurringToMonthlyCents(amountCents: number, cadence: string): number {
  const abs = Math.abs(amountCents);
  switch (cadence.toLowerCase()) {
    case "weekly":
      return Math.round((abs * 52) / 12);
    case "biweekly":
      return Math.round((abs * 26) / 12);
    case "quarterly":
      return Math.round(abs / 3);
    case "annual":
    case "yearly":
      return Math.round(abs / 12);
    default:
      return abs;
  }
}

function formatPriceHikeBadge(r: RecurringSeries, privacyBlur: boolean): string {
  if (privacyBlur) {
    return "Price hike ↑";
  }
  const deltaCents = Math.abs(r.last_amount_cents) - Math.abs(r.expected_amount_cents);
  const pct = r.price_change_pct != null ? Math.round(r.price_change_pct) : null;
  if (deltaCents > 0 && pct != null) {
    return `+${formatCents(deltaCents)} (+${pct}% ↑)`;
  }
  if (pct != null) {
    return `+${pct}% ↑`;
  }
  return "Price hike ↑";
}

function formatShortUtcDate(isoDate: string): string {
  const parsed = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return isoDate;
  return parsed.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

function daysUntilUtcDate(isoDate: string, anchorMs: number): number {
  const target = Date.parse(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(target)) return 999;
  return Math.round((target - anchorMs) / 86_400_000);
}

function getTodayLocalIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export const RecurringPage: React.FC = () => {
  const { refreshTick, pushToast, navigateToTransactions, privacyBlur, demoMode, isWritable } = useApp();
  const [series, setSeries] = useState<RecurringSeries[]>(
    () => getCached<RecurringSeries[]>(CACHE_KEYS.recurring) ?? [],
  );
  const [categories, setCategories] = useState<Category[]>(
    () => getCached<Category[]>(CACHE_KEYS.categories) ?? [],
  );
  const [detecting, setDetecting] = useState(false);
  const [viewMode, setViewMode] = useState<RecurringViewMode>("board");
  const [hikesOnly, setHikesOnly] = useState(false);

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
        const [rec, cats] = await Promise.all([
          api.getRecurring(),
          freshCats
            ? Promise.resolve(freshCats)
            : dedupeFetch(CACHE_KEYS.categories, () => api.getCategories()),
        ]);
        if (!cancelled) {
          setCached(CACHE_KEYS.recurring, rec);
          if (!freshCats) setCached(CACHE_KEYS.categories, cats);
          setSeries(rec);
          setCategories(cats);
        }
      } catch (err) {
        if (!cancelled) {
          pushToast(err instanceof Error ? err.message : "Failed to load recurring bills");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshTick, pushToast]);

  const handleRedetect = async () => {
    setDetecting(true);
    try {
      const detected = await api.detectRecurring();
      const refreshed = await api.getRecurring().catch(() => detected);
      setCached(CACHE_KEYS.recurring, refreshed);
      setSeries(refreshed);
      pushToast(`Detected ${detected.length} recurring ${detected.length === 1 ? "bill" : "bills"}`);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to re-detect recurring bills");
    } finally {
      setDetecting(false);
    }
  };

  const catById = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories]);
  const activeSeries = useMemo(
    () => series.filter((r) => r.status !== "paused" && r.status !== "canceled"),
    [series],
  );
  const inactiveSeries = useMemo(
    () => series.filter((r) => r.status === "paused" || r.status === "canceled"),
    [series],
  );
  const totalMonthly = useMemo(
    () => activeSeries.reduce((s, r) => s + normalizeRecurringToMonthlyCents(r.last_amount_cents, r.cadence), 0),
    [activeSeries],
  );
  const priceHikes = useMemo(() => activeSeries.filter((r) => r.status === "price_hike"), [activeSeries]);
  const displayedActiveSeries = useMemo(
    () => (hikesOnly ? priceHikes : activeSeries),
    [hikesOnly, priceHikes, activeSeries],
  );
  const displayedAllSeries = useMemo(
    () => (hikesOnly ? priceHikes : series),
    [hikesOnly, priceHikes, series],
  );
  const nextUpcoming = activeSeries[0] ?? null;
  const calendarMonth = nextUpcoming?.next_expected_date.slice(0, 7) || getCurrentYearMonth();

  const anchorMs = useMemo(() => {
    const todayIso = getTodayLocalIso();
    const earliest = activeSeries[0]?.next_expected_date;
    // Only shift the horizon anchor to synthetic fixture dates in demo mode.
    const anchorIso =
      demoMode &&
      earliest &&
      Math.abs(Date.parse(`${earliest}T00:00:00Z`) - Date.parse(`${todayIso}T00:00:00Z`)) > 45 * 86_400_000
        ? earliest
        : todayIso;
    return Date.parse(`${anchorIso}T00:00:00Z`);
  }, [activeSeries, demoMode]);

  // Bucket active recurring series chronologically into 4 horizon columns.
  const boardBuckets = useMemo(() => {
    const thisWeek: RecurringSeries[] = [];
    const nextWeek: RecurringSeries[] = [];
    const laterThisMonth: RecurringSeries[] = [];
    const beyond: RecurringSeries[] = [];

    for (const item of displayedActiveSeries) {
      const delta = daysUntilUtcDate(item.next_expected_date, anchorMs);
      if (delta <= 7) {
        thisWeek.push(item);
      } else if (delta <= 14) {
        nextWeek.push(item);
      } else if (delta <= 31) {
        laterThisMonth.push(item);
      } else {
        beyond.push(item);
      }
    }
    return { thisWeek, nextWeek, laterThisMonth, beyond };
  }, [displayedActiveSeries, anchorMs]);

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const order: RecurringViewMode[] = ["board", "schedule", "list"];
    const idx = order.indexOf(viewMode);
    if (e.key === "ArrowRight") {
      e.preventDefault();
      setViewMode(order[(idx + 1) % order.length]);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      setViewMode(order[(idx - 1 + order.length) % order.length]);
    }
  };

  const renderRecurringCard = (r: RecurringSeries) => {
    const catName = catById.get(r.category_id ?? "")?.name ?? "Bills";
    const isHike = r.status === "price_hike";
    const isPaused = r.status === "paused" || r.status === "canceled";
    const deltaDays = daysUntilUtcDate(r.next_expected_date, anchorMs);
    const isOverdue = !isPaused && deltaDays < 0;
    const badgeTone = isHike || isOverdue ? "red" : isPaused ? "neutral" : "green";
    const badgeLabel = isHike
      ? formatPriceHikeBadge(r, privacyBlur)
      : isOverdue
        ? `Overdue ${Math.abs(deltaDays)}d`
        : r.status === "paused"
          ? "Paused"
          : r.status === "canceled"
            ? "Canceled"
            : "Active";

    return (
      <FinanceCard
        key={r.id}
        categoryLabel={catName}
        categoryIcon="recurring"
        badgeLabel={badgeLabel}
        badgeTone={badgeTone}
        title={r.merchant_name}
        amountCents={Math.abs(r.last_amount_cents)}
        amountSuffix={r.cadence !== "monthly" ? `/ ${r.cadence}` : undefined}
        footerLeft={
          <>
            <Icon name="calendar" size={11} />
            <span>
              {isOverdue ? "Was due" : "Expected"} {formatShortUtcDate(r.next_expected_date)}
            </span>
          </>
        }
        footerRight={r.cadence}
        onClick={() => navigateToTransactions(r.merchant_name, "all")}
      />
    );
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div className="kpi-hero-grid" style={{ marginBottom: 0 }}>
        <div className="kpi-hero-card" style={{ padding: "16px 18px" }}>
          <div className="kpi-hero-head">
            <span className="kpi-hero-label">
              <span className="kpi-hero-icon tone-blue" aria-hidden="true">
                <Icon name="recurring" size={12} />
              </span>
              <span>Monthly Recurring Total</span>
            </span>
            <span className="pill-badge tone-neutral tabular-nums">{activeSeries.length} active</span>
          </div>
          <div className="kpi-hero-figure" style={{ fontSize: 28 }}>
            <MoneyCell cents={-totalMonthly} />
          </div>
          <div className="kpi-hero-sub">Normalized monthly estimate across all cadences</div>
        </div>

        <button
          type="button"
          className="kpi-hero-card"
          style={{
            padding: "16px 18px",
            textAlign: "left",
            cursor: priceHikes.length > 0 ? "pointer" : "default",
            borderColor: hikesOnly ? "var(--red)" : undefined,
          }}
          disabled={priceHikes.length === 0}
          aria-pressed={hikesOnly}
          onClick={() => setHikesOnly((prev) => !prev)}
        >
          <div className="kpi-hero-head">
            <span className="kpi-hero-label">
              <span className="kpi-hero-icon tone-orange" aria-hidden="true">
                <Icon name="alert" size={12} />
              </span>
              <span>Price-Hike Alerts</span>
            </span>
            <span className={`pill-badge ${priceHikes.length > 0 ? "tone-red" : "tone-green"}`}>
              {hikesOnly ? "Filtered" : priceHikes.length > 0 ? "Review" : "Stable"}
            </span>
          </div>
          <div
            className="kpi-hero-figure tabular-nums"
            style={{ fontSize: 28, color: priceHikes.length ? "var(--red)" : "var(--green)" }}
          >
            {priceHikes.length}
          </div>
          <div className="kpi-hero-sub" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {priceHikes.map((p) => p.merchant_name).join(", ") || "No unexpected increases detected"}
          </div>
        </button>

        <div className="kpi-hero-card" style={{ padding: "16px 18px" }}>
          <div className="kpi-hero-head">
            <span className="kpi-hero-label">
              <span className="kpi-hero-icon tone-green" aria-hidden="true">
                <Icon name="calendar" size={12} />
              </span>
              <span>Next Upcoming Bill</span>
            </span>
            {nextUpcoming && (
              <span className="pill-badge tone-neutral tabular-nums">
                {formatShortUtcDate(nextUpcoming.next_expected_date)}
              </span>
            )}
          </div>
          <div
            className="kpi-hero-figure"
            style={{ fontSize: 22, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
          >
            {nextUpcoming?.merchant_name ?? "—"}
          </div>
          <div className="kpi-hero-sub tabular-nums">
            {nextUpcoming ? (
              <>
                <span>Expected {nextUpcoming.next_expected_date}</span>
                <span>·</span>
                <MoneyCell cents={nextUpcoming.last_amount_cents} />
              </>
            ) : (
              <span>No upcoming bills yet</span>
            )}
          </div>
        </div>
      </div>

      {/* Workspace Toolbar: Board | Schedule | List */}
      <div className="workspace-toolbar" style={{ marginBottom: 0 }}>
        <div className="workspace-toolbar-left">
          <span className="workspace-toolbar-title">
            Upcoming Bills Calendar ({formatYearMonth(calendarMonth, "short")})
          </span>
          <div
            className="workspace-tabs"
            role="tablist"
            aria-label="Recurring bills view"
            onKeyDown={handleTabKeyDown}
          >
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "board"}
              tabIndex={viewMode === "board" ? 0 : -1}
              className={`workspace-tab-btn ${viewMode === "board" ? "active" : ""}`}
              onClick={() => setViewMode("board")}
            >
              <Icon name="board" size={14} />
              <span>Board</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "schedule"}
              tabIndex={viewMode === "schedule" ? 0 : -1}
              className={`workspace-tab-btn ${viewMode === "schedule" ? "active" : ""}`}
              onClick={() => setViewMode("schedule")}
            >
              <Icon name="calendar" size={14} />
              <span>Schedule</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "list"}
              tabIndex={viewMode === "list" ? 0 : -1}
              className={`workspace-tab-btn ${viewMode === "list" ? "active" : ""}`}
              onClick={() => setViewMode("list")}
            >
              <Icon name="list" size={14} />
              <span>List</span>
            </button>
          </div>
        </div>

        <div className="workspace-toolbar-right">
          {hikesOnly && (
            <button
              type="button"
              className="filter-chip active"
              onClick={() => setHikesOnly(false)}
            >
              Price hikes only ×
            </button>
          )}
          <button
            type="button"
            className="btn btn-sm btn-primary"
            onClick={() => void handleRedetect()}
            disabled={!isWritable || detecting}
          >
            <Icon name="refresh" size={12} />
            {detecting ? "Scanning..." : "Re-detect Recurring Bills"}
          </button>
        </div>
      </div>

      {series.length === 0 ? (
        <div className="card">
          <div className="empty-state">
            <div className="empty-state-icon">
              <Icon name="recurring" size={16} />
            </div>
            <div className="empty-state-title">No recurring bills detected yet</div>
            <div className="empty-state-desc">
              Once 2+ months of transactions exist, click Re-detect Recurring Bills to identify subscriptions, utilities, and price hikes.
            </div>
            <div className="empty-state-actions">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void handleRedetect()}
                disabled={!isWritable || detecting}
              >
                <Icon name="refresh" size={12} /> Scan Transaction History
              </button>
            </div>
          </div>
        </div>
      ) : viewMode === "board" ? (
        <>
          <div className="board-grid" data-testid="recurring-board-view">
            <BoardColumn
              icon="calendar"
              title="This Week"
              count={boardBuckets.thisWeek.length}
              emptyText="No bills expected in the next 7 days."
            >
              {boardBuckets.thisWeek.map(renderRecurringCard)}
            </BoardColumn>

            <BoardColumn
              icon="calendar"
              title="Next Week"
              count={boardBuckets.nextWeek.length}
              emptyText="Nothing due in days 8–14."
            >
              {boardBuckets.nextWeek.map(renderRecurringCard)}
            </BoardColumn>

            <BoardColumn
              icon="recurring"
              title="Later This Month"
              count={boardBuckets.laterThisMonth.length}
              emptyText="Nothing due later this month."
            >
              {boardBuckets.laterThisMonth.map(renderRecurringCard)}
            </BoardColumn>

            <BoardColumn
              icon="activity"
              title="Beyond"
              count={boardBuckets.beyond.length}
              emptyText="No quarterly or annual bills beyond 30 days."
            >
              {boardBuckets.beyond.map(renderRecurringCard)}
            </BoardColumn>
          </div>
          {!hikesOnly && inactiveSeries.length > 0 && (
            <div className="card">
              <div className="card-header">
                <h2 className="card-title">Paused &amp; Canceled ({inactiveSeries.length})</h2>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))", gap: 10 }}>
                {inactiveSeries.map(renderRecurringCard)}
              </div>
            </div>
          )}
        </>
      ) : viewMode === "schedule" ? (
        <div className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Upcoming Bills Schedule ({formatYearMonth(calendarMonth, "long")})</h2>
              <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                Predicted from historical cadence · Click any bill to inspect past charges
              </div>
            </div>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))", gap: 10 }}>
            {displayedAllSeries.map(renderRecurringCard)}
          </div>
        </div>
      ) : (
        <div className="card" style={{ padding: 0, overflow: "hidden" }}>
          <div className="card-header" style={{ padding: "14px 16px 8px", marginBottom: 0 }}>
            <h2 className="card-title">Detected Recurring Series</h2>
          </div>
          <div style={{ overflowX: "auto" }}>
            <table className="data-table">
              <thead>
                <tr>
                  <th>Merchant</th>
                  <th>Category</th>
                  <th>Cadence</th>
                  <th>Next Expected</th>
                  <th>Status</th>
                  <th className="num">Expected</th>
                  <th className="num">Last Charge</th>
                </tr>
              </thead>
              <tbody>
                {displayedAllSeries.map((r) => {
                  const isPaused = r.status === "paused" || r.status === "canceled";
                  const deltaDays = daysUntilUtcDate(r.next_expected_date, anchorMs);
                  const isOverdue = !isPaused && deltaDays < 0;
                  return (
                    <tr
                      key={r.id}
                      tabIndex={0}
                      style={{ cursor: "pointer" }}
                      onClick={() => navigateToTransactions(r.merchant_name, "all")}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          navigateToTransactions(r.merchant_name, "all");
                        }
                      }}
                    >
                      <td style={{ fontWeight: 500 }}>{r.merchant_name}</td>
                      <td>
                        <span className="pill-badge tone-neutral">
                          {catById.get(r.category_id ?? "")?.name ?? "Bills"}
                        </span>
                      </td>
                      <td style={{ textTransform: "capitalize", color: "var(--text-secondary)" }}>{r.cadence}</td>
                      <td className="tabular-nums" style={{ color: isOverdue ? "var(--red)" : "var(--text-muted)" }}>
                        {r.next_expected_date}
                      </td>
                      <td>
                        {r.status === "price_hike" ? (
                          <span className="pill-badge tone-red">
                            {formatPriceHikeBadge(r, privacyBlur)}
                          </span>
                        ) : isOverdue ? (
                          <span className="pill-badge tone-red">Overdue {Math.abs(deltaDays)}d</span>
                        ) : r.status === "paused" ? (
                          <span className="pill-badge tone-neutral">Paused</span>
                        ) : r.status === "canceled" ? (
                          <span className="pill-badge tone-neutral">Canceled</span>
                        ) : (
                          <span className="pill-badge tone-green">Active</span>
                        )}
                      </td>
                      <td className="num" style={{ color: "var(--text-muted)" }}>
                        <MoneyCell cents={r.expected_amount_cents} />
                      </td>
                      <td className="num" style={{ fontWeight: 600 }}>
                        <MoneyCell cents={r.last_amount_cents} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
