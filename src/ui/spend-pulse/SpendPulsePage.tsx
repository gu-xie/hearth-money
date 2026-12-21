import React, { useEffect, useMemo, useState } from "react";
import { api } from "../../contracts/api";
import type { BaselineWindow, SpendPulseReport, SpendPulseRow } from "../../contracts/types";
import { useApp } from "../../state/AppContext";
import { CACHE_KEYS, getCached, setCached } from "../../state/dataCache";
import {
  formatYearMonth,
  getCurrentYearMonth,
  getDaysInYearMonth,
  shiftYearMonth,
} from "../../utils/date";
import { Icon } from "../shared/Icon";
import { MoneyCell } from "../shared/MoneyCell";
import { SparklineBars } from "../shared/SparklineBars";
import { VariancePill } from "../shared/VariancePill";

const BASELINE_OPTIONS: Array<{ id: BaselineWindow; label: string }> = [
  { id: "last_month", label: "vs Last Month" },
  { id: "avg_3m", label: "vs 3-Mo Avg" },
  { id: "avg_6m", label: "vs 6-Mo Avg" },
  { id: "same_month_last_year", label: "vs Last Year" },
];

export const SpendPulsePage: React.FC = () => {
  const { refreshTick, pushToast, navigateToTransactions, openAskHearth, privacyBlur } = useApp();
  const [selectedMonth, setSelectedMonth] = useState<string>(() => getCurrentYearMonth());
  const [baseline, setBaseline] = useState<BaselineWindow>("avg_6m");
  const [paceAdjusted, setPaceAdjusted] = useState(true);
  const [report, setReport] = useState<SpendPulseReport | null>(
    () => getCached<SpendPulseReport>(CACHE_KEYS.spendPulse(getCurrentYearMonth(), "avg_6m", true)) ?? null,
  );
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    const cacheKey = CACHE_KEYS.spendPulse(selectedMonth, baseline, paceAdjusted);
    const cached = getCached<SpendPulseReport>(cacheKey);
    if (cached) {
      setReport(cached);
    }
    (async () => {
      try {
        const res = await api.getSpendPulse({
          month: selectedMonth,
          baseline,
          pace_adjusted: paceAdjusted,
        });
        if (!cancelled) {
          setCached(cacheKey, res);
          setReport(res);
          setLoadError(null);
        }
      } catch (err) {
        if (!cancelled) {
          const message = err instanceof Error ? err.message : "Failed to load Spend Pulse";
          setLoadError(message);
          pushToast(message);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [baseline, paceAdjusted, refreshTick, retryTick, selectedMonth, pushToast]);

  const baselineLabel = BASELINE_OPTIONS.find((o) => o.id === baseline)?.label ?? "vs 6-Mo Avg";
  const displayMonth = report?.month ?? selectedMonth;
  const asOfDay = report?.as_of_day ?? new Date().getDate();
  const daysInMonth = report?.days_in_month ?? getDaysInYearMonth(displayMonth);

  const sparkMonthLabels = useMemo(
    () => Array.from({ length: 6 }, (_, i) => shiftYearMonth(displayMonth, -(5 - i))),
    [displayMonth],
  );

  // Group category rows under uppercase group subheaders (P1-3)
  const groupedRows = useMemo(() => {
    const groups = new Map<string, SpendPulseRow[]>();
    for (const row of report?.rows ?? []) {
      const list = groups.get(row.group_name) ?? [];
      list.push(row);
      groups.set(row.group_name, list);
    }
    return Array.from(groups.entries());
  }, [report?.rows]);

  const drillIntoCategory = (categoryName: string) => {
    const catTok = categoryName.includes(" ") ? `category:"${categoryName}"` : `category:${categoryName}`;
    navigateToTransactions(`month:${displayMonth} -is:transfer ${catTok}`, "all");
  };

  const drillIntoMerchant = (merchantName: string, categoryName?: string) => {
    // Strip parenthetical suffix like "DoorDash (Delivery)" -> "DoorDash" for reliable search matching
    const clean = merchantName.replace(/\s*\([^)]*\)\s*$/, "").trim() || merchantName;
    const catTok = categoryName
      ? categoryName.includes(" ")
        ? ` category:"${categoryName.replace(/"/g, "")}"`
        : ` category:${categoryName}`
      : "";
    navigateToTransactions(`month:${displayMonth} -is:transfer${catTok} ${clean}`, "all");
  };

  const isCurrentOrFutureMonth = selectedMonth >= getCurrentYearMonth();

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {/* Controls Bar: Month Navigator + Rolling Baselines + Pace Adjusted Check-Pill */}
      <div
        className="card card-compact"
        style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <div
            style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
            role="group"
            aria-label="Spend Pulse month navigator"
          >
            <button
              type="button"
              className="btn btn-sm btn-icon"
              onClick={() => setSelectedMonth((m) => shiftYearMonth(m, -1))}
              aria-label="Previous month"
              title="Previous month"
            >
              ‹
            </button>
            <span
              className="tabular-nums"
              style={{ minWidth: 96, textAlign: "center", fontWeight: 600, fontSize: 13 }}
              data-testid="spend-pulse-month"
            >
              {formatYearMonth(displayMonth, "short")}
            </span>
            <button
              type="button"
              className="btn btn-sm btn-icon"
              disabled={isCurrentOrFutureMonth}
              onClick={() => setSelectedMonth((m) => shiftYearMonth(m, 1))}
              aria-label="Next month"
              title={isCurrentOrFutureMonth ? "Already viewing current month" : "Next month"}
            >
              ›
            </button>
          </div>

          <div className="segmented" role="tablist" aria-label="Spend Pulse baseline">
            {BASELINE_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                role="tab"
                aria-selected={baseline === opt.id}
                className={`segmented-btn ${baseline === opt.id ? "active" : ""}`}
                onClick={() => setBaseline(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <label className={`check-pill ${paceAdjusted ? "checked" : ""}`}>
          <input
            type="checkbox"
            checked={paceAdjusted}
            onChange={(e) => setPaceAdjusted(e.target.checked)}
          />
          <span>
            <strong>Pace Adjusted</strong>{" "}
            <span style={{ color: "var(--text-muted)" }}>
              (Day {asOfDay}/{daysInMonth})
            </span>
          </span>
        </label>
      </div>

      {/* KPI Cards */}
      <div className="grid-4">
        <div className="card card-compact">
          <div className="section-label">MTD Spend ({formatYearMonth(displayMonth, "short")})</div>
          <div className="kpi-figure" style={{ marginTop: 6 }}>
            <MoneyCell cents={report?.total_current_cents ?? 0} />
          </div>
          <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 4 }}>
            Actual categorized outflows
          </div>
        </div>

        <div className="card card-compact">
          <div className="section-label">Baseline ({baselineLabel})</div>
          <div className="kpi-figure" style={{ marginTop: 6 }}>
            <MoneyCell cents={report?.total_baseline_cents ?? 0} />
          </div>
          <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 4 }}>
            {paceAdjusted ? `Matched through day ${asOfDay}` : "Full-month rolling baseline"}
          </div>
        </div>

        <div className="card card-compact">
          <div className="section-label">Net Variance</div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 6, flexWrap: "wrap" }}>
            <span className="kpi-figure">
              <MoneyCell cents={report?.total_delta_cents ?? 0} showSign />
            </span>
            {report && <VariancePill variancePct={report.total_variance_pct} />}
          </div>
          <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 4 }}>
            Observation over guilt
          </div>
        </div>

        <div className="card card-compact">
          <div className="section-label">Projected Month-End</div>
          <div className="kpi-figure" style={{ marginTop: 6 }}>
            <MoneyCell cents={report?.total_projected_cents ?? 0} />
          </div>
          <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 4 }}>
            Fixed bills held constant
          </div>
        </div>
      </div>

      {/* Main Consumption Table + Simplified Variance Drivers Sidebar */}
      <div className="grid-main-aside">
        <div className="card" style={{ padding: 0, overflow: "hidden" }}>
          <div className="card-header" style={{ padding: "14px 16px 8px", marginBottom: 0 }}>
            <div>
              <h2 className="card-title">Category Consumption &amp; Variance</h2>
              <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                Click any category row to inspect matching transactions
              </div>
            </div>
            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
              {baselineLabel} · {paceAdjusted ? "Pace Adjusted" : "Full Month"}
            </span>
          </div>

          {loadError ? (
            <div style={{ padding: 16 }}>
              <div className="empty-state" role="alert">
                <div className="empty-state-icon">
                  <Icon name="alert" size={16} />
                </div>
                <div className="empty-state-title">Could not load Spend Pulse</div>
                <div className="empty-state-desc">{loadError}</div>
                <div className="empty-state-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setRetryTick((n) => n + 1)}
                  >
                    <Icon name="refresh" size={12} /> Retry
                  </button>
                </div>
              </div>
            </div>
          ) : groupedRows.length === 0 ? (
            <div style={{ padding: 16 }}>
              <div className="empty-state">
                <div className="empty-state-icon">
                  <Icon name="pulse" size={16} />
                </div>
                <div className="empty-state-title">No spending recorded for {formatYearMonth(displayMonth, "long")}</div>
                <div className="empty-state-desc">
                  Step to a different month or log/import transactions to see rolling consumption variance.
                </div>
              </div>
            </div>
          ) : (
            <div style={{ overflowX: "auto" }}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Category</th>
                    <th>6-Mo Trend</th>
                    <th className="num">MTD</th>
                    <th className="num">Baseline</th>
                    <th className="num">Delta</th>
                    <th className="num">Variance</th>
                    <th className="num">Projected</th>
                  </tr>
                </thead>
                <tbody>
                  {groupedRows.map(([groupName, rows]) => (
                    <React.Fragment key={groupName}>
                      <tr className="table-group-row">
                        <td colSpan={7}>{groupName}</td>
                      </tr>
                      {rows.map((row) => (
                        <tr
                          key={row.category_id}
                          tabIndex={0}
                          onClick={() => drillIntoCategory(row.category_name)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              drillIntoCategory(row.category_name);
                            }
                          }}
                          style={{ cursor: "pointer" }}
                          title={`Inspect ${row.category_name} transactions`}
                        >
                          <td>
                            <div style={{ fontWeight: 500 }}>{row.category_name}</div>
                            <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                              {row.transaction_count} {row.transaction_count === 1 ? "tx" : "txs"}
                            </div>
                            {Math.abs(row.baseline_cents) > 0 && (() => {
                              const ratio = Math.abs(row.current_cents) / Math.abs(row.baseline_cents);
                              // Map 0..1.5x baseline into 0..100% bar width, placing the 1.0x baseline tick at 66.7%.
                              const fillPct = Math.min(100, Math.round((ratio / 1.5) * 100));
                              const tone = ratio > 1.1 ? "over" : ratio > 0.9 ? "warn" : "ok";
                              return (
                                <div
                                  className={`pace-meter ${privacyBlur ? "privacy-blur" : ""}`}
                                  title={
                                    privacyBlur
                                      ? "Hidden by Privacy Blur"
                                      : `${Math.round(ratio * 100)}% of baseline`
                                  }
                                  aria-hidden="true"
                                >
                                  <div className={`pace-meter-fill ${tone}`} style={{ width: `${fillPct}%` }} />
                                  <span className="pace-meter-tick" style={{ left: "66.7%" }} />
                                </div>
                              );
                            })()}
                          </td>
                          <td onClick={(e) => e.stopPropagation()}>
                            <SparklineBars
                              values={row.sparkline_6m_cents}
                              monthLabels={sparkMonthLabels.slice(-row.sparkline_6m_cents.length)}
                            />
                          </td>
                          <td className="num">
                            <MoneyCell cents={row.current_cents} />
                          </td>
                          <td className="num" style={{ color: "var(--text-muted)" }}>
                            <MoneyCell cents={row.baseline_cents} />
                          </td>
                          <td className="num">
                            <MoneyCell cents={row.delta_cents} showSign />
                          </td>
                          <td className="num">
                            <VariancePill variancePct={row.variance_pct} />
                          </td>
                          <td className="num" style={{ color: "var(--text-secondary)" }}>
                            <MoneyCell cents={row.projected_month_end_cents} />
                          </td>
                        </tr>
                      ))}
                    </React.Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Variance Drivers Sidebar (P1-3 Simplified) */}
        <div className="card">
          <div className="card-header">
            <h2 className="card-title">Variance Drivers</h2>
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              onClick={() => {
                const topDriver = report?.drivers?.[0];
                openAskHearth(
                  topDriver
                    ? `How much did we spend on ${topDriver.category_name} in ${displayMonth}?`
                    : `What were our top spending categories in ${displayMonth}?`,
                );
              }}
              title="Ask Hearth AI to analyze spending drivers"
            >
              <Icon name="sparkles" size={11} />
              <span>Ask Hearth</span>
            </button>
          </div>

          {(report?.drivers ?? []).length === 0 ? (
            <div className="empty-state" style={{ padding: "18px 12px" }}>
              <div className="empty-state-title">No notable merchant variances</div>
              <div className="empty-state-desc">
                Merchant outliers appear here when spending shifts meaningfully vs your rolling average.
              </div>
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {(report?.drivers ?? []).map((drv) => {
                const pillTone =
                  drv.delta_cents < 0
                    ? "variance-down"
                    : drv.delta_cents >= 15000
                      ? "variance-spike"
                      : "variance-up";
                const visitSubtitle =
                  drv.baseline_avg_visits > 0
                    ? `${drv.current_visits} ${drv.current_visits === 1 ? "visit" : "visits"} vs ${drv.baseline_avg_visits.toFixed(1)} avg`
                    : `${drv.current_visits} ${drv.current_visits === 1 ? "visit" : "visits"} this month`;
                return (
                  <button
                    key={`${drv.category_id}:${drv.merchant_name}`}
                    type="button"
                    className="driver-card"
                    onClick={() => drillIntoMerchant(drv.merchant_name, drv.category_name)}
                    title={`Filter ledger by ${drv.merchant_name}`}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
                      <div style={{ minWidth: 0 }}>
                        <div
                          style={{
                            fontWeight: 600,
                            fontSize: 13,
                            color: "var(--text-primary)",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {drv.merchant_name}
                        </div>
                        <div className="tabular-nums" style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 3 }}>
                          {visitSubtitle} · {drv.category_name}
                        </div>
                      </div>
                      <span className={`variance-pill ${pillTone}`}>
                        <MoneyCell cents={drv.delta_cents} showSign /> vs avg
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
