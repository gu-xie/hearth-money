import React, { useMemo, useState } from "react";
import type { InsightsAnswer, InsightsBreakdownRow, QuerySpec } from "../../contracts/types";
import { Icon } from "./Icon";
import { formatCents, MoneyCell } from "./MoneyCell";
import { VariancePill } from "./VariancePill";

interface AskHearthResultCardProps {
  answer: InsightsAnswer;
  privacyBlur: boolean;
  isWritable: boolean;
  onAskFollowUp: (question: string) => void;
  onInspectQuery: (query: string) => void;
  onInspectCitation: (merchantName: string, postedDate: string) => void;
  onDraftRule?: (prompt: string) => void;
}

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatShortIsoDate(iso: string): string {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return iso;
  const year = m[1];
  const monthIdx = Number(m[2]) - 1;
  const day = Number(m[3]);
  const mon = MONTH_NAMES[monthIdx] ?? m[2];
  return `${mon} ${day}, ${year}`;
}

function isFullMonthRange(start: string | null, end: string | null): string | null {
  if (!start || !end) return null;
  if (!start.endsWith("-01") || start.slice(0, 7) !== end.slice(0, 7)) return null;
  const day = Number(end.slice(8, 10));
  if (day >= 28 && day <= 31) return start.slice(0, 7);
  return null;
}

export function buildLedgerQueryFromSpec(spec: QuerySpec): string {
  const parts: string[] = [];
  const fullMonth = isFullMonthRange(spec.start_date, spec.end_date);
  if (fullMonth) {
    parts.push(`month:${fullMonth}`);
  } else {
    if (spec.start_date) parts.push(`after:${spec.start_date}`);
    if (spec.end_date) parts.push(`before:${spec.end_date}`);
  }
  if (!spec.include_transfers) {
    parts.push("-is:transfer");
  }
  if (spec.metric === "spend_by_category" || spec.metric === "spend_by_merchant") {
    parts.push("is:outflow");
  }
  for (const cat of spec.category_names) {
    const clean = cat.replace(/"/g, "").trim();
    if (!clean) continue;
    parts.push(clean.includes(" ") ? `category:"${clean}"` : `category:${clean}`);
  }
  if (spec.merchant_contains) {
    const clean = spec.merchant_contains.replace(/"/g, "").trim();
    if (clean) parts.push(clean.includes(" ") ? `"${clean}"` : clean);
  }
  return parts.join(" ");
}

function formatDateRangeLabel(spec: QuerySpec): string {
  if (spec.start_date && spec.end_date) {
    return `${formatShortIsoDate(spec.start_date)} – ${formatShortIsoDate(spec.end_date)}`;
  }
  if (spec.start_date) return `Since ${formatShortIsoDate(spec.start_date)}`;
  if (spec.end_date) return `Through ${formatShortIsoDate(spec.end_date)}`;
  return "All dates";
}

function readNum(obj: Record<string, unknown> | undefined, key: string): number | null {
  const val = obj?.[key];
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

const NetWorthMiniChart: React.FC<{ points: InsightsBreakdownRow[]; privacyBlur: boolean }> = ({
  points,
  privacyBlur,
}) => {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  if (points.length < 2) return null;

  const width = 440;
  const height = 108;
  const padX = 8;
  const padY = 12;
  const values = points.map((p) => p.amount_cents);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = Math.max(1, max - min);

  const coords = points.map((p, idx) => {
    const x = padX + (idx / Math.max(1, points.length - 1)) * (width - padX * 2);
    const y = padY + (1 - (p.amount_cents - min) / span) * (height - padY * 2);
    return { x, y, point: p };
  });

  const linePath = coords.map((c, idx) => `${idx === 0 ? "M" : "L"}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ");
  const areaPath = `${linePath} L${coords[coords.length - 1].x.toFixed(1)},${(height - padY + 4).toFixed(1)} L${coords[0].x.toFixed(1)},${(height - padY + 4).toFixed(1)} Z`;
  const active = hoveredIdx !== null ? coords[hoveredIdx] : coords[coords.length - 1];
  const isPositive = values[values.length - 1] >= values[0];
  const stroke = isPositive ? "var(--green)" : "var(--red)";

  return (
    <div className="ask-viz-nw" onMouseLeave={() => setHoveredIdx(null)}>
      <div className="ask-viz-nw-readout">
        <span className="ask-viz-nw-date mono">{active.point.label}</span>
        <strong className={`tabular-nums ${privacyBlur ? "privacy-blur" : ""}`}>
          {formatCents(active.point.amount_cents)}
        </strong>
      </div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        width="100%"
        height="108"
        className={`ask-viz-nw-svg ${privacyBlur ? "privacy-blur" : ""}`}
        role="img"
        aria-label="Net worth trend sparkline"
      >
        <defs>
          <linearGradient id="askNwFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={stroke} stopOpacity="0.26" />
            <stop offset="100%" stopColor={stroke} stopOpacity="0.01" />
          </linearGradient>
        </defs>
        <path d={areaPath} fill="url(#askNwFill)" />
        <path d={linePath} fill="none" stroke={stroke} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        {coords.map((c, idx) => (
          <g key={c.point.label}>
            <circle
              cx={c.x}
              cy={c.y}
              r={hoveredIdx === idx || (hoveredIdx === null && idx === coords.length - 1) ? 4 : 2.5}
              fill={stroke}
              opacity={hoveredIdx === idx || idx === coords.length - 1 ? 1 : 0.55}
            />
            <rect
              x={c.x - Math.max(10, (width / points.length) / 2)}
              y={0}
              width={Math.max(20, width / points.length)}
              height={height}
              fill="transparent"
              style={{ cursor: "pointer" }}
              onMouseEnter={() => setHoveredIdx(idx)}
            />
          </g>
        ))}
      </svg>
      <div className="ask-viz-nw-axis mono">
        <span>{points[0].label}</span>
        <span>{points[points.length - 1].label}</span>
      </div>
    </div>
  );
};

export const AskHearthResultCard: React.FC<AskHearthResultCardProps> = ({
  answer,
  privacyBlur,
  isWritable,
  onAskFollowUp,
  onInspectQuery,
  onInspectCitation,
  onDraftRule,
}) => {
  const [showAllBreakdown, setShowAllBreakdown] = useState(false);
  const [showAllCitations, setShowAllCitations] = useState(answer.query_spec.metric === "transaction_list");

  const { query_spec: spec, result, citations } = answer;
  const ledgerQuery = useMemo(() => buildLedgerQueryFromSpec(spec), [spec]);
  const canOpenLedger = spec.metric !== "net_worth_trend" && spec.metric !== "recurring_summary";

  const breakdown = result?.breakdown ?? [];
  const visibleBreakdown = showAllBreakdown ? breakdown : breakdown.slice(0, 6);
  const visibleCitations = showAllCitations ? citations : citations.slice(0, 5);

  const renderMetricBody = () => {
    if (!result) return null;

    if (spec.metric === "spend_by_category" || spec.metric === "spend_by_merchant") {
      if (breakdown.length === 0) return null;
      const totalAbs = Math.max(1, Math.abs(result.total_cents));
      const maxRow = Math.max(1, ...breakdown.map((r) => Math.abs(r.amount_cents)));
      const avgCents =
        result.transaction_count > 0 ? Math.round(result.total_cents / result.transaction_count) : 0;

      return (
        <div className="ask-viz-card" data-testid="ask-viz-breakdown">
          <div className="ask-viz-kpis">
            <div className="ask-viz-kpi">
              <span className="ask-viz-kpi-label">Total Spent</span>
              <span className="ask-viz-kpi-val">
                <MoneyCell cents={result.total_cents} blurOverride={privacyBlur} />
              </span>
            </div>
            <div className="ask-viz-kpi">
              <span className="ask-viz-kpi-label">Transactions</span>
              <span className="ask-viz-kpi-val tabular-nums">{result.transaction_count}</span>
            </div>
            <div className="ask-viz-kpi">
              <span className="ask-viz-kpi-label">Average</span>
              <span className="ask-viz-kpi-val">
                <MoneyCell cents={avgCents} blurOverride={privacyBlur} />
              </span>
            </div>
          </div>

          <div className="ask-viz-bars">
            {visibleBreakdown.map((row, idx) => {
              const sharePct = Math.round((Math.abs(row.amount_cents) / totalAbs) * 100);
              const widthPct = Math.max(4, Math.round((Math.abs(row.amount_cents) / maxRow) * 100));
              const isMerchant = spec.metric === "spend_by_merchant";
              return (
                <button
                  key={`${row.label}-${idx}`}
                  type="button"
                  className="ask-viz-bar-row"
                  title={
                    isMerchant
                      ? `Inspect ${row.label} in Ledger`
                      : `Break down ${row.label} by merchant`
                  }
                  onClick={() => {
                    if (isMerchant) {
                      const clean = row.label.replace(/"/g, "").trim();
                      const mTok = clean.includes(" ") ? `"${clean}"` : clean;
                      onInspectQuery(`${ledgerQuery} ${mTok}`.trim());
                    } else {
                      onAskFollowUp(`Break down ${row.label} by merchant`);
                    }
                  }}
                >
                  <div className="ask-viz-bar-head">
                    <span className="ask-viz-bar-label">
                      <span className="ask-viz-bar-name">{row.label}</span>
                      <span className="ask-viz-bar-sub tabular-nums">
                        {row.count} {row.count === 1 ? "tx" : "txs"} · {sharePct}%
                      </span>
                    </span>
                    <span className="ask-viz-bar-amount">
                      <MoneyCell cents={row.amount_cents} blurOverride={privacyBlur} />
                    </span>
                  </div>
                  <div className="ask-viz-bar-track" aria-hidden="true">
                    <div
                      className={`ask-viz-bar-fill ${idx === 0 ? "is-top" : ""}`}
                      style={{ width: `${widthPct}%` }}
                    />
                  </div>
                </button>
              );
            })}
          </div>

          {breakdown.length > 6 && (
            <button
              type="button"
              className="btn btn-xs btn-ghost ask-viz-more"
              onClick={() => setShowAllBreakdown((v) => !v)}
            >
              {showAllBreakdown ? "Show fewer" : `Show all ${breakdown.length} items`}
            </button>
          )}
        </div>
      );
    }

    if (spec.metric === "income_vs_expense") {
      const income =
        readNum(result.summary_data, "income_cents") ??
        breakdown.find((r) => r.label.toLowerCase() === "income")?.amount_cents ??
        0;
      const expense =
        readNum(result.summary_data, "expense_cents") ??
        breakdown.find((r) => r.label.toLowerCase().startsWith("expense"))?.amount_cents ??
        0;
      const net = readNum(result.summary_data, "net_cents") ?? income - expense;
      const savingsRate =
        readNum(result.summary_data, "savings_rate_pct") ??
        (income > 0 ? Math.round((net / income) * 1000) / 10 : 0);
      const spendRatio = income > 0 ? Math.round((expense / income) * 100) : null;
      const meterTone =
        spendRatio === null ? "neutral" : spendRatio > 100 ? "red" : spendRatio >= 85 ? "amber" : "green";

      return (
        <div className="ask-viz-card" data-testid="ask-viz-cashflow">
          <div className="ask-viz-kpis">
            <div className="ask-viz-kpi">
              <span className="ask-viz-kpi-label">Income</span>
              <span className="ask-viz-kpi-val money-positive">
                <MoneyCell cents={income} blurOverride={privacyBlur} />
              </span>
            </div>
            <div className="ask-viz-kpi">
              <span className="ask-viz-kpi-label">Expenses</span>
              <span className="ask-viz-kpi-val">
                <MoneyCell cents={expense} blurOverride={privacyBlur} />
              </span>
            </div>
            <div className="ask-viz-kpi">
              <span className="ask-viz-kpi-label">Net Cash Flow</span>
              <span className="ask-viz-kpi-val">
                <MoneyCell cents={net} showSign colorize blurOverride={privacyBlur} />
              </span>
            </div>
          </div>

          <div className="ask-viz-meter">
            <div className="ask-viz-meter-head">
              <span>
                {spendRatio !== null
                  ? `Spent ${spendRatio}% of income`
                  : "No recorded income in this window"}
              </span>
              <span
                className={`pill-badge tabular-nums ${
                  savingsRate >= 20 ? "tone-green" : savingsRate >= 0 ? "tone-neutral" : "tone-red"
                } ${privacyBlur ? "privacy-blur" : ""}`}
              >
                {savingsRate.toFixed(1)}% saved
              </span>
            </div>
            <div className="kpi-meter-track">
              <div
                className={`kpi-meter-fill ${meterTone}`}
                style={{ width: `${spendRatio === null ? 0 : Math.min(100, Math.max(0, spendRatio))}%` }}
              />
            </div>
          </div>
        </div>
      );
    }

    if (spec.metric === "net_worth_trend") {
      const deltaCents = readNum(result.summary_data, "delta_cents");
      const deltaPct = readNum(result.summary_data, "delta_pct");
      return (
        <div className="ask-viz-card" data-testid="ask-viz-networth">
          <div className="ask-viz-kpis">
            <div className="ask-viz-kpi">
              <span className="ask-viz-kpi-label">Latest Net Worth</span>
              <span className="ask-viz-kpi-val">
                <MoneyCell cents={result.total_cents} blurOverride={privacyBlur} />
              </span>
            </div>
            {deltaCents !== null && (
              <div className="ask-viz-kpi">
                <span className="ask-viz-kpi-label">Period Change</span>
                <span className="ask-viz-kpi-val">
                  <MoneyCell cents={deltaCents} showSign colorize blurOverride={privacyBlur} />
                  {deltaPct !== null && (
                    <span className={`ask-viz-delta-pct tabular-nums ${privacyBlur ? "privacy-blur" : ""}`}>
                      {" "}
                      ({deltaPct >= 0 ? "+" : ""}
                      {deltaPct.toFixed(1)}%)
                    </span>
                  )}
                </span>
              </div>
            )}
          </div>
          <NetWorthMiniChart points={breakdown} privacyBlur={privacyBlur} />
        </div>
      );
    }

    if (spec.metric === "recurring_summary") {
      if (breakdown.length === 0) return null;
      const hikeCount =
        readNum(result.summary_data, "price_hike_count") ??
        breakdown.filter((r) => r.status === "price_hike" || (r.change_pct ?? 0) > 0).length;

      return (
        <div className="ask-viz-card" data-testid="ask-viz-recurring">
          <div className="ask-viz-kpis">
            <div className="ask-viz-kpi">
              <span className="ask-viz-kpi-label">Tracked Bills</span>
              <span className="ask-viz-kpi-val tabular-nums">{result.transaction_count}</span>
            </div>
            <div className="ask-viz-kpi">
              <span className="ask-viz-kpi-label">Combined Total</span>
              <span className="ask-viz-kpi-val">
                <MoneyCell cents={result.total_cents} blurOverride={privacyBlur} />
              </span>
            </div>
            <div className="ask-viz-kpi">
              <span className="ask-viz-kpi-label">Price Hikes</span>
              <span className={`ask-viz-kpi-val tabular-nums ${hikeCount > 0 ? "money-negative" : ""}`}>
                {hikeCount}
              </span>
            </div>
          </div>

          <div className="ask-viz-table-wrap">
            <table className="ask-viz-table">
              <thead>
                <tr>
                  <th>Bill / Subscription</th>
                  <th className="num">Amount</th>
                  <th className="num">Status</th>
                </tr>
              </thead>
              <tbody>
                {visibleBreakdown.map((row, idx) => (
                  <tr key={`${row.label}-${idx}`}>
                    <td>
                      <div className="ask-viz-rec-name">{row.label}</div>
                      {row.secondary_label && (
                        <div className="ask-viz-rec-sub mono">{row.secondary_label}</div>
                      )}
                    </td>
                    <td className="num">
                      <MoneyCell cents={row.amount_cents} blurOverride={privacyBlur} />
                    </td>
                    <td className="num">
                      {row.change_pct != null && row.change_pct > 0 ? (
                        <VariancePill
                          variancePct={row.change_pct}
                          forceSpike={row.status === "price_hike"}
                        />
                      ) : row.status === "price_hike" ? (
                        <span className="variance-pill variance-spike">Hike ↑</span>
                      ) : (
                        <span className="pill-badge tone-neutral">{row.status ?? "active"}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {breakdown.length > 6 && (
            <button
              type="button"
              className="btn btn-xs btn-ghost ask-viz-more"
              onClick={() => setShowAllBreakdown((v) => !v)}
            >
              {showAllBreakdown ? "Show fewer" : `Show all ${breakdown.length} bills`}
            </button>
          )}
        </div>
      );
    }

    if (spec.metric === "transaction_list") {
      return (
        <div className="ask-viz-card" data-testid="ask-viz-txlist">
          <div className="ask-viz-kpis">
            <div className="ask-viz-kpi">
              <span className="ask-viz-kpi-label">Matched</span>
              <span className="ask-viz-kpi-val tabular-nums">{result.transaction_count}</span>
            </div>
            <div className="ask-viz-kpi">
              <span className="ask-viz-kpi-label">Total</span>
              <span className="ask-viz-kpi-val">
                <MoneyCell cents={result.total_cents} blurOverride={privacyBlur} />
              </span>
            </div>
          </div>
        </div>
      );
    }

    return null;
  };

  return (
    <div className="ask-result-structured">
      {/* Transparent Query Scope Strip */}
      <div className="ask-scope-bar" data-testid="ask-scope-bar">
        <div className="ask-scope-chips">
          <span className="ask-scope-chip">
            <Icon name="calendar" size={11} />
            {formatDateRangeLabel(spec)}
          </span>
          {spec.category_names.map((cat) => (
            <span key={cat} className="ask-scope-chip is-accent">
              {cat}
            </span>
          ))}
          {spec.merchant_contains && (
            <span className="ask-scope-chip is-accent">
              Merchant: {spec.merchant_contains}
            </span>
          )}
          {!spec.include_transfers &&
            spec.metric !== "net_worth_trend" &&
            spec.metric !== "recurring_summary" && (
              <span className="ask-scope-chip">Excl. transfers</span>
            )}
        </div>
        {canOpenLedger && (
          <button
            type="button"
            className="btn btn-xs btn-ghost ask-scope-open"
            onClick={() => onInspectQuery(ledgerQuery)}
            title="View matching transactions in the full Ledger"
          >
            Open in Ledger <Icon name="arrow-up-right" size={11} />
          </button>
        )}
      </div>

      {renderMetricBody()}

      {/* Supporting Transactions Mini-Ledger */}
      {citations.length > 0 && (
        <div className="ask-citations-box" data-testid="ask-citations-table">
          <div className="ask-citations-head">
            <span className="section-label">
              Supporting transactions ({citations.length})
            </span>
            {citations.length > 5 && (
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                onClick={() => setShowAllCitations((v) => !v)}
              >
                {showAllCitations ? "Show top 5" : `Show all ${citations.length}`}
              </button>
            )}
          </div>
          <div className="ask-citations-list">
            {visibleCitations.map((cit) => (
              <div key={cit.transaction_id} className="ask-citation-row">
                <button
                  type="button"
                  className="ask-citation-main"
                  onClick={() => onInspectCitation(cit.merchant_name, cit.posted_date)}
                  title={`Inspect ${cit.merchant_name} (${cit.posted_date}) in Ledger`}
                >
                  <span className="ask-citation-date mono tabular-nums">{cit.posted_date}</span>
                  <span className="ask-citation-merchant">{cit.merchant_name}</span>
                  <span className="ask-citation-amount">
                    <MoneyCell cents={cit.amount_cents} colorize blurOverride={privacyBlur} />
                  </span>
                </button>
                {isWritable && onDraftRule && (
                  <button
                    type="button"
                    className="btn btn-xs btn-ghost ask-citation-rule-btn"
                    title={`Draft an automation rule for ${cit.merchant_name}`}
                    aria-label={`Draft rule for ${cit.merchant_name}`}
                    onClick={() =>
                      onDraftRule(`Whenever merchant contains ${cit.merchant_name}, mark reviewed`)
                    }
                  >
                    <Icon name="rules" size={11} />
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
