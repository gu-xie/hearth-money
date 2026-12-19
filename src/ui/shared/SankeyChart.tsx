import React, { useMemo, useState } from "react";
import type { CashFlowNode, CashFlowReport } from "../../contracts/types";
import { usePrivacyBlurOptional } from "../../state/AppContext";
import { Icon } from "./Icon";
import { formatCents } from "./MoneyCell";
import { useChartLayout } from "./useChartLayout";

export const OTHER_NODE_ID = "__other__";
export const DEFICIT_NODE_ID = "__deficit__";

export const EXPENSE_PALETTE = [
  "var(--chart-expense-1)",
  "var(--chart-expense-2)",
  "var(--chart-expense-4)",
  "var(--chart-expense-3)",
  "var(--accent-text)",
  "var(--amber, #e0a96d)",
  "var(--blue, #72b0f3)",
  "var(--purple, #b098f8)",
] as const;

export function getExpenseColor(index: number, isOther = false): string {
  if (isOther) return "var(--text-faint)";
  return EXPENSE_PALETTE[index % EXPENSE_PALETTE.length];
}

export interface SankeyChartProps {
  report: CashFlowReport;
  /** Minimum height in CSS pixels; grows automatically so rows never clip. */
  height?: number;
  /** Max visible expense nodes before folding the remainder into "Other (N)". */
  maxExpenseGroups?: number;
  onSelectGroup?: (
    groupLabel: string,
    kind: "income" | "expense" | "savings",
    nodeId: string,
  ) => void;
  /** Optional bidirectional hover state keyed by node label. */
  hoveredLabel?: string | null;
  onHoverLabel?: (label: string | null) => void;
  /** Override hint shown inside hover tooltip for clickable expense/income nodes. */
  actionHint?: string;
  /** Label shown above the center collector node when >= 2 left sources exist. */
  centerLabel?: string;
  /** Label for the percentage column/tooltip (default "Share of inflow"). */
  shareLabel?: string;
  /** Optional custom colors keyed by node label (e.g. preserving parent color on drill-down). */
  leftColor?: string;
  /** Show chevron affordance next to clickable right-hand expense rows. */
  showDrillChevron?: boolean;
  emptyTitle?: string;
  emptyDescription?: string;
}

interface PositionedNode extends CashFlowNode {
  y: number;
  h: number;
  pct: number;
  color: string;
  isOther?: boolean;
  isDeficit?: boolean;
  hiddenCount?: number;
}

interface HoveredFlow {
  key: string;
  label: string;
  amount_cents: number;
  pct: number;
  kind: "income" | "expense" | "savings";
  isDeficit?: boolean;
  isOther?: boolean;
  anchorXRatio: number;
  anchorY: number;
}

function shorten(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function formatPct(value: number): string {
  if (value <= 0) return "0%";
  if (value < 1) return `${value.toFixed(1)}%`;
  if (value < 10) return `${value.toFixed(1).replace(/\.0$/, "")}%`;
  return `${Math.round(value)}%`;
}

function ribbonPath(
  x0: number,
  y0: number,
  h0: number,
  x1: number,
  y1: number,
  h1: number,
): string {
  const cx = (x0 + x1) / 2;
  return `M ${x0} ${y0} C ${cx} ${y0}, ${cx} ${y1}, ${x1} ${y1} L ${x1} ${y1 + h1} C ${cx} ${y1 + h1}, ${cx} ${y0 + h0}, ${x0} ${y0 + h0} Z`;
}

export const SankeyChart: React.FC<SankeyChartProps> = ({
  report,
  height = 220,
  maxExpenseGroups = 6,
  onSelectGroup,
  hoveredLabel,
  onHoverLabel,
  actionHint = "Click to inspect transactions →",
  centerLabel = "Total Inflow",
  shareLabel = "Share of inflow",
  leftColor = "var(--chart-income)",
  showDrillChevron = false,
  emptyTitle = "No cash flow activity yet",
  emptyDescription = "Log transactions, import your Monarch or bank CSV, or load sample data to see income and spending flows.",
}) => {
  const { compact, width: measuredWidth, setContainer } = useChartLayout();
  const blurred = usePrivacyBlurOptional();
  const [localHovered, setLocalHovered] = useState<HoveredFlow | null>(null);

  const isEmpty =
    report.income_cents <= 0 &&
    report.expenses_cents <= 0 &&
    report.income_sources.length === 0 &&
    report.expense_groups.length === 0;

  const layout = useMemo(() => {
    const svgW = compact
      ? Math.max(340, Math.min(520, measuredWidth))
      : Math.max(620, Math.min(1180, measuredWidth));

    const sortedIncome = [...report.income_sources]
      .filter((s) => s.amount_cents > 0)
      .sort((a, b) => b.amount_cents - a.amount_cents);

    const sortedExpenses = [...report.expense_groups]
      .filter((g) => g.amount_cents > 0)
      .sort((a, b) => b.amount_cents - a.amount_cents);

    const deficitCents = Math.max(0, report.expenses_cents - report.income_cents);

    const inItems: Array<CashFlowNode & { color: string; isDeficit?: boolean }> = sortedIncome.map(
      (src) => ({ ...src, color: leftColor }),
    );
    if (deficitCents > 0) {
      inItems.push({
        id: DEFICIT_NODE_ID,
        label: "Deficit",
        amount_cents: deficitCents,
        kind: "income",
        color: "var(--chart-expense-4)",
        isDeficit: true,
      });
    }

    const visibleExpenses = sortedExpenses.slice(0, maxExpenseGroups);
    const overflowExpenses = sortedExpenses.slice(maxExpenseGroups);
    const overflowCents = overflowExpenses.reduce((sum, g) => sum + g.amount_cents, 0);

    const outItems: Array<
      CashFlowNode & { color: string; isOther?: boolean; hiddenCount?: number }
    > = visibleExpenses.map((g, i) => ({
      ...g,
      color: getExpenseColor(i, false),
    }));

    if (overflowCents > 0) {
      outItems.push({
        id: OTHER_NODE_ID,
        label: `Other (${overflowExpenses.length})`,
        amount_cents: overflowCents,
        kind: "expense",
        color: getExpenseColor(visibleExpenses.length, true),
        isOther: true,
        hiddenCount: overflowExpenses.length,
      });
    }

    if (report.net_savings_cents > 0) {
      outItems.push({
        id: "net-savings",
        label: "Net Savings",
        amount_cents: report.net_savings_cents,
        kind: "savings",
        color: "var(--chart-savings)",
      });
    }

    const totalIn = Math.max(
      inItems.reduce((sum, x) => sum + x.amount_cents, 0),
      1,
    );
    const totalOut = Math.max(
      outItems.reduce((sum, x) => sum + x.amount_cents, 0),
      1,
    );
    const pctDenom = Math.max(totalIn, totalOut, 1);

    const singleSource = inItems.length === 1;
    const padTop = singleSource ? 12 : 24;
    const padBottom = 12;
    const nodeW = compact ? 7 : 10;

    // Reserve crisp gutters for labels; let ribbons span the rest of the card width
    const leftLabelGutter = compact ? 92 : 126;
    const rightLabelGutter = compact ? 168 : 238;
    const leftX = leftLabelGutter;
    const rightX = Math.max(leftX + (compact ? 100 : 200), svgW - rightLabelGutter);
    const midX = singleSource ? leftX : Math.round((leftX + rightX) / 2);

    const baseUsableH = Math.max(120, height - padTop - padBottom);
    const leftGap = 10;
    const rightGap = 8;
    const savingsExtraGap = report.net_savings_cents > 0 && outItems.length > 1 ? 6 : 0;
    const minLeftH = compact ? 24 : 28;
    const minRightH = compact ? 18 : 20;

    // Compute raw proportional heights with minimums, then expand SVG if needed so nothing clips
    const rawRightHeights = outItems.map((item) => {
      const targetPool = Math.max(
        60,
        baseUsableH - Math.max(0, outItems.length - 1) * rightGap - savingsExtraGap,
      );
      const minH = item.kind === "savings" ? Math.max(minRightH, 30) : minRightH;
      return Math.max(minH, (item.amount_cents / totalOut) * targetPool);
    });
    const rightStackH =
      rawRightHeights.reduce((s, h) => s + h, 0) +
      Math.max(0, outItems.length - 1) * rightGap +
      savingsExtraGap;

    const rawLeftHeights = singleSource
      ? [Math.max(baseUsableH, rightStackH) - 4]
      : inItems.map((item) => {
          const targetPool = Math.max(
            60,
            baseUsableH - Math.max(0, inItems.length - 1) * leftGap,
          );
          return Math.max(minLeftH, (item.amount_cents / totalIn) * targetPool);
        });
    const leftStackH =
      rawLeftHeights.reduce((s, h) => s + h, 0) + Math.max(0, inItems.length - 1) * leftGap;

    const contentH = Math.max(baseUsableH, leftStackH, rightStackH);
    const svgH = Math.ceil(contentH + padTop + padBottom);

    // Vertically center both stacks within contentH
    let curLeftY = padTop + (contentH - leftStackH) / 2;
    const leftNodes: PositionedNode[] = inItems.map((item, i) => {
      const h = rawLeftHeights[i];
      const node: PositionedNode = {
        ...item,
        y: curLeftY,
        h,
        pct: (item.amount_cents / pctDenom) * 100,
      };
      curLeftY += h + leftGap;
      return node;
    });

    let curRightY = padTop + (contentH - rightStackH) / 2;
    const rightNodes: PositionedNode[] = outItems.map((item, i) => {
      if (item.kind === "savings" && i > 0) {
        curRightY += savingsExtraGap;
      }
      const h = rawRightHeights[i];
      const node: PositionedNode = {
        ...item,
        y: curRightY,
        h,
        pct: (item.amount_cents / pctDenom) * 100,
      };
      curRightY += h + rightGap;
      return node;
    });

    const midH = singleSource ? (leftNodes[0]?.h ?? contentH) : Math.min(contentH, Math.max(leftStackH, rightStackH) * 0.92);
    const midY = singleSource ? (leftNodes[0]?.y ?? padTop) : padTop + (contentH - midH) / 2;

    return {
      svgW,
      svgH,
      nodeW,
      leftX,
      midX,
      rightX,
      midY,
      midH,
      singleSource,
      totalIn,
      totalOut,
      leftNodes,
      rightNodes,
      rightLabelGutter,
    };
  }, [report, height, maxExpenseGroups, compact, measuredWidth, leftColor]);

  if (isEmpty) {
    return (
      <div className="empty-state" style={{ padding: "28px 16px" }} data-testid="sankey-empty">
        <div className="empty-state-icon">
          <Icon name="reports" size={16} />
        </div>
        <div className="empty-state-title">{emptyTitle}</div>
        <div className="empty-state-desc">{emptyDescription}</div>
      </div>
    );
  }

  const {
    svgW,
    svgH,
    nodeW,
    leftX,
    midX,
    rightX,
    midY,
    midH,
    singleSource,
    totalIn,
    totalOut,
    leftNodes,
    rightNodes,
  } = layout;

  const activeLabel = localHovered?.label ?? hoveredLabel ?? null;

  const getRibbonOpacity = (label: string, kind: "income" | "expense" | "savings") => {
    const base = kind === "savings" ? 0.22 : 0.3;
    if (!activeLabel) return base;
    return activeLabel === label ? 0.58 : 0.1;
  };

  const getNodeOpacity = (label: string) => {
    if (!activeLabel) return 1;
    return activeLabel === label ? 1 : 0.45;
  };

  const enterNode = (flow: HoveredFlow) => {
    setLocalHovered(flow);
    onHoverLabel?.(flow.label);
  };

  const leaveAll = () => {
    setLocalHovered(null);
    onHoverLabel?.(null);
  };

  const canDrill = Boolean(onSelectGroup);

  let midInOffset = midY;
  let midOutOffset = midY;

  const stream = (from: number, y: number, to: number, endY: number, color: string) => {
    const mid = (from + to) / 2;
    return (
      <path
        className="flow-stream"
        pathLength={100}
        pointerEvents="none"
        d={`M${from} ${y} C${mid} ${y}, ${mid} ${endY}, ${to} ${endY}`}
        stroke={color}
        fill="none"
        strokeLinecap="round"
      />
    );
  };

  // Column x-positions on the right side
  const amtX = svgW - (showDrillChevron ? 16 : 4);
  const pctX = amtX - (compact ? 48 : 66);
  const maxLabelChars = compact ? 13 : 21;

  return (
    <div
      ref={setContainer}
      className="chart-wrap sankey-wrap"
      onMouseLeave={leaveAll}
      data-testid="sankey-chart"
    >
      <svg
        viewBox={`0 0 ${svgW} ${svgH}`}
        style={{ width: "100%", height: `${svgH}px`, display: "block" }}
        role="img"
        aria-label="Cash Flow Sankey diagram"
      >
        {/* Left -> Mid ribbons (only when >= 2 sources) */}
        {!singleSource &&
          leftNodes.map((ln) => {
            const key = `l-${ln.id}`;
            const segH = (ln.amount_cents / totalIn) * midH;
            const path = ribbonPath(leftX + nodeW, ln.y, ln.h, midX, midInOffset, segH);
            const center = midInOffset + segH / 2;
            midInOffset += segH;
            const clickable = canDrill && !ln.isDeficit;
            return (
              <g key={key} className="flow-ribbon">
                <path
                  d={path}
                  fill={ln.color}
                  fillOpacity={getRibbonOpacity(ln.label, "income")}
                  style={{
                    cursor: clickable ? "pointer" : "default",
                    transition: "fill-opacity 120ms ease",
                  }}
                  onMouseEnter={() =>
                    enterNode({
                      key,
                      label: ln.label,
                      amount_cents: ln.amount_cents,
                      pct: ln.pct,
                      kind: "income",
                      isDeficit: ln.isDeficit,
                      anchorXRatio: (leftX + midX) / (2 * svgW),
                      anchorY: ln.y + ln.h / 2,
                    })
                  }
                  onClick={() => {
                    if (clickable) onSelectGroup?.(ln.label, "income", ln.id);
                  }}
                />
                {stream(leftX + nodeW, ln.y + ln.h / 2, midX, center, ln.color)}
              </g>
            );
          })}

        {/* Mid (or single left node) -> Right ribbons */}
        {rightNodes.map((rn) => {
          const key = `r-${rn.id}`;
          const segH = (rn.amount_cents / totalOut) * midH;
          const startX = (singleSource ? leftX : midX) + nodeW;
          const path = ribbonPath(startX, midOutOffset, segH, rightX, rn.y, rn.h);
          const center = midOutOffset + segH / 2;
          midOutOffset += segH;
          const clickable = canDrill && rn.kind !== "savings";
          return (
            <g key={key} className="flow-ribbon">
              <path
                d={path}
                fill={rn.color}
                fillOpacity={getRibbonOpacity(rn.label, rn.kind)}
                style={{
                  cursor: clickable ? "pointer" : "default",
                  transition: "fill-opacity 120ms ease",
                }}
                onMouseEnter={() =>
                  enterNode({
                    key,
                    label: rn.label,
                    amount_cents: rn.amount_cents,
                    pct: rn.pct,
                    kind: rn.kind,
                    isOther: rn.isOther,
                    anchorXRatio: (startX + rightX) / (2 * svgW),
                    anchorY: rn.y + rn.h / 2,
                  })
                }
                onClick={() => {
                  if (clickable) onSelectGroup?.(rn.label, rn.kind, rn.id);
                }}
              />
              {stream(startX, center, rightX, rn.y + rn.h / 2, rn.color)}
            </g>
          );
        })}

        {/* Left Nodes + Outside-Left Labels */}
        {leftNodes.map((ln) => {
          const key = `ln-${ln.id}`;
          const clickable = canDrill && !ln.isDeficit;
          const cy = ln.y + ln.h / 2;
          return (
            <g
              key={key}
              style={{
                cursor: clickable ? "pointer" : "default",
                opacity: singleSource ? 1 : getNodeOpacity(ln.label),
                transition: "opacity 120ms ease",
              }}
              onMouseEnter={() =>
                enterNode({
                  key: `l-${ln.id}`,
                  label: ln.label,
                  amount_cents: ln.amount_cents,
                  pct: ln.pct,
                  kind: "income",
                  isDeficit: ln.isDeficit,
                  anchorXRatio: leftX / svgW,
                  anchorY: cy,
                })
              }
              onClick={() => {
                if (clickable) onSelectGroup?.(ln.label, "income", ln.id);
              }}
            >
              <rect x={leftX} y={ln.y} width={nodeW} height={ln.h} rx="3" fill={ln.color} />
              <text
                x={leftX - 10}
                y={cy - 2}
                textAnchor="end"
                fill={ln.isDeficit ? "var(--chart-expense-4)" : "var(--text-primary)"}
                fontSize={compact ? "10.5" : "11.5"}
                fontWeight="600"
              >
                {shorten(ln.label, compact ? 11 : 15)}
              </text>
              <text
                x={leftX - 10}
                y={cy + 12}
                textAnchor="end"
                fill="var(--text-muted)"
                fontSize={compact ? "9.5" : "10.5"}
                className={`tabular-nums ${blurred ? "privacy-blur" : ""}`}
              >
                {formatCents(ln.amount_cents, { compact: true })}
              </text>
            </g>
          );
        })}

        {/* Center Cash Pool Node (only when >= 2 left sources) */}
        {!singleSource && (
          <g>
            <rect
              x={midX}
              y={midY}
              width={nodeW}
              height={midH}
              rx="3"
              fill="var(--accent-text)"
              fillOpacity={0.78}
            />
            <text
              x={midX + nodeW / 2}
              y={midY - 8}
              textAnchor="middle"
              fill="var(--text-muted)"
              fontSize="10"
              fontWeight="500"
            >
              {centerLabel}
            </text>
          </g>
        )}

        {/* Right Expense & Savings Nodes with aligned % and Amount */}
        {rightNodes.map((rn) => {
          const key = `rn-${rn.id}`;
          const clickable = canDrill && rn.kind !== "savings";
          const cy = rn.y + rn.h / 2;
          const isSavings = rn.kind === "savings";
          const showSub = isSavings && rn.h >= 34;
          const isHighlighted = activeLabel === rn.label;
          return (
            <g
              key={key}
              style={{
                cursor: clickable ? "pointer" : "default",
                opacity: getNodeOpacity(rn.label),
                transition: "opacity 120ms ease",
              }}
              onMouseEnter={() =>
                enterNode({
                  key: `r-${rn.id}`,
                  label: rn.label,
                  amount_cents: rn.amount_cents,
                  pct: rn.pct,
                  kind: rn.kind,
                  isOther: rn.isOther,
                  anchorXRatio: (rightX - 120) / svgW,
                  anchorY: cy,
                })
              }
              onClick={() => {
                if (clickable) onSelectGroup?.(rn.label, rn.kind, rn.id);
              }}
            >
              {/* Invisible hit zone across the label row */}
              <rect
                x={rightX}
                y={rn.y - 2}
                width={svgW - rightX}
                height={rn.h + 4}
                fill="transparent"
              />
              <rect x={rightX} y={rn.y} width={nodeW} height={rn.h} rx="2.5" fill={rn.color} />
              <text
                x={rightX + nodeW + 9}
                y={showSub ? cy - 2 : cy + 3.5}
                fill={
                  isSavings
                    ? "var(--green)"
                    : rn.isOther
                      ? "var(--text-secondary)"
                      : "var(--text-primary)"
                }
                fontSize={compact ? "10.5" : "11.5"}
                fontWeight={isSavings || isHighlighted ? "600" : "500"}
              >
                {shorten(rn.label, maxLabelChars)}
              </text>
              {showSub && (
                <text
                  x={rightX + nodeW + 9}
                  y={cy + 11}
                  fill="var(--text-faint)"
                  fontSize="9.5"
                >
                  Retained
                </text>
              )}
              <text
                x={pctX}
                y={cy + 3.5}
                textAnchor="end"
                fill={isSavings ? "var(--green)" : "var(--text-muted)"}
                fontSize={compact ? "9.5" : "10.5"}
                fontWeight={isSavings ? "600" : "400"}
                className={`tabular-nums ${blurred ? "privacy-blur" : ""}`}
              >
                {blurred ? "••%" : formatPct(rn.pct)}
              </text>
              <text
                x={amtX}
                y={cy + 3.5}
                textAnchor="end"
                fill={isSavings ? "var(--green)" : "var(--text-primary)"}
                fontSize={compact ? "10.5" : "11"}
                fontWeight={isSavings ? "700" : "500"}
                className={`tabular-nums ${blurred ? "privacy-blur" : ""}`}
              >
                {formatCents(rn.amount_cents, { compact: true })}
              </text>
              {showDrillChevron && clickable && (
                <text
                  x={svgW - 4}
                  y={cy + 3.5}
                  textAnchor="end"
                  fill={isHighlighted ? "var(--text-primary)" : "var(--text-faint)"}
                  fontSize="12"
                >
                  ›
                </text>
              )}
            </g>
          );
        })}
      </svg>

      {localHovered && (
        <div
          className="chart-tooltip"
          style={{
            top: Math.max(6, Math.min(localHovered.anchorY - 36, svgH - 92)),
            left: `clamp(8px, calc(${(localHovered.anchorXRatio * 100).toFixed(1)}% - 85px), calc(100% - 196px))`,
          }}
        >
          <div className="chart-tooltip-title">{localHovered.label}</div>
          <div className="chart-tooltip-row">
            <span>Amount</span>
            <strong
              className={`tabular-nums ${blurred ? "privacy-blur" : ""}`}
              style={{
                color:
                  localHovered.isDeficit
                    ? "var(--chart-expense-4)"
                    : localHovered.kind === "income" || localHovered.kind === "savings"
                      ? "var(--green)"
                      : "var(--text-primary)",
              }}
            >
              {formatCents(localHovered.amount_cents)}
            </strong>
          </div>
          <div className="chart-tooltip-row">
            <span>{report.income_cents <= 0 && localHovered.kind === "expense" ? "Share of outflow" : shareLabel}</span>
            <span className={`tabular-nums ${blurred ? "privacy-blur" : ""}`}>
              {blurred ? "••%" : formatPct(localHovered.pct)}
            </span>
          </div>
          {canDrill && localHovered.kind !== "savings" && !localHovered.isDeficit && (
            <div style={{ marginTop: 4, fontSize: 10, color: "var(--text-muted)" }}>
              {localHovered.isOther ? "Click to expand remaining →" : actionHint}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
