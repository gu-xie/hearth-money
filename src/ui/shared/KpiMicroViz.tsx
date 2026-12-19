import React from "react";
import { usePrivacyBlurOptional } from "../../state/AppContext";

interface DotMatrixVizProps {
  /** Historical numeric values (earliest to latest). */
  values: number[];
  /** Number of visual dot columns. */
  columns?: number;
  /** Number of dot rows per column. */
  rows?: number;
  /** Accessible label for the sparkline. */
  label: string;
}

/**
 * Tactile dot-matrix equalizer chart inspired by precision fintech KPI cards.
 * Every column height is computed directly from real historical data points;
 * peak/recent columns receive the highlight color while baseline dots stay quiet.
 */
export const DotMatrixViz: React.FC<DotMatrixVizProps> = ({
  values,
  columns = 20,
  rows = 6,
  label,
}) => {
  const privacyBlur = usePrivacyBlurOptional();

  if (values.length < 2 || values.every((v) => v === 0)) {
    return (
      <div className="kpi-micro-viz kpi-micro-empty" aria-label={label}>
        <span>Waiting for history</span>
      </div>
    );
  }

  // Resample/interpolate into exact `columns` buckets while preserving real relative peaks.
  const sampled: number[] = [];
  if (values.length === 1) {
    for (let i = 0; i < columns; i++) sampled.push(values[0]);
  } else {
    for (let i = 0; i < columns; i++) {
      const pos = (i / (columns - 1)) * (values.length - 1);
      const lo = Math.floor(pos);
      const hi = Math.min(values.length - 1, Math.ceil(pos));
      const frac = pos - lo;
      sampled.push(values[lo] + (values[hi] - values[lo]) * frac);
    }
  }

  const min = Math.min(...sampled);
  const max = Math.max(...sampled);
  const span = max - min;

  // Highlight the final 5 columns (most recent period) when upward or flat, or the peak cluster.
  const highlightStart = Math.max(0, columns - 5);

  const cellW = 10;
  const cellH = 6.2;
  const width = columns * cellW;
  const height = rows * cellH;

  return (
    <div className={`kpi-micro-viz ${privacyBlur ? "privacy-blur" : ""}`}>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        width="100%"
        height="38"
        preserveAspectRatio="none"
        role="img"
        aria-label={privacyBlur ? "Balance history hidden by Privacy Blur" : label}
      >
        {sampled.map((val, colIdx) => {
          const norm = span === 0 ? 0.55 : (val - min) / span;
          const activeRows = Math.max(1, Math.round(1 + norm * (rows - 1)));
          const isRecent = colIdx >= highlightStart;
          return Array.from({ length: rows }, (_, rowIdx) => {
            const fromBottom = rows - 1 - rowIdx;
            const isFilled = fromBottom < activeRows;
            const fill = isFilled
              ? isRecent
                ? "var(--orange)"
                : "var(--border-strong)"
              : "var(--border-hairline)";
            const opacity = isFilled ? (isRecent ? 0.95 : 0.72) : 0.35;
            return (
              <circle
                key={`${colIdx}-${rowIdx}`}
                cx={colIdx * cellW + cellW / 2}
                cy={rowIdx * cellH + cellH / 2}
                r={1.9}
                fill={fill}
                opacity={opacity}
              />
            );
          });
        })}
      </svg>
    </div>
  );
};

interface HairlineSparkVizProps {
  /** Chronological series values (earliest to latest). */
  values: number[];
  /** Number of bars to render (interpolated from values if shorter). */
  bars?: number;
  /** Accessible label for screen readers. */
  label: string;
}

/**
 * Crisp 2px vertical hairline bar sparkline (muted gray -> cobalt highlight on recent periods).
 */
export const HairlineSparkViz: React.FC<HairlineSparkVizProps> = ({
  values,
  bars = 24,
  label,
}) => {
  const privacyBlur = usePrivacyBlurOptional();

  if (values.length === 0 || values.every((v) => v <= 0)) {
    return (
      <div className="kpi-micro-viz kpi-micro-empty" aria-label={label}>
        <span>No income data yet</span>
      </div>
    );
  }

  const sampled: number[] = [];
  if (values.length === 1) {
    for (let i = 0; i < bars; i++) sampled.push(values[0]);
  } else {
    for (let i = 0; i < bars; i++) {
      const pos = (i / (bars - 1)) * (values.length - 1);
      const lo = Math.floor(pos);
      const hi = Math.min(values.length - 1, Math.ceil(pos));
      const frac = pos - lo;
      sampled.push(Math.max(0, values[lo] + (values[hi] - values[lo]) * frac));
    }
  }

  const max = Math.max(...sampled, 1);
  const highlightStart = Math.max(0, Math.floor(bars * 0.58));

  const step = 8;
  const width = bars * step;
  const height = 38;

  return (
    <div className={`kpi-micro-viz ${privacyBlur ? "privacy-blur" : ""}`}>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        width="100%"
        height="38"
        preserveAspectRatio="none"
        role="img"
        aria-label={privacyBlur ? "Income history hidden by Privacy Blur" : label}
      >
        {sampled.map((val, idx) => {
          const ratio = Math.max(0.12, Math.min(1, val / max));
          const barH = Math.round(ratio * (height - 4));
          const y = height - barH;
          const isRecent = idx >= highlightStart;
          return (
            <rect
              key={idx}
              x={idx * step + 2.5}
              y={y}
              width={2.6}
              height={barH}
              rx={1.3}
              fill={isRecent ? "var(--chart-income)" : "var(--border-strong)"}
              opacity={isRecent ? 0.92 : 0.55}
            />
          );
        })}
      </svg>
    </div>
  );
};

interface ProportionalMeterVizProps {
  /** Ratio of spending to income (e.g. 61 for 61%, or >100 when overspending). Null when income is 0. */
  ratioPct: number | null;
  /** Accessible description. */
  label: string;
}

/**
 * Thick rounded proportional meter for monthly spending vs income.
 * Honest read-only bar (no draggable thumb), explicit zero-income state, and semantic color thresholds.
 */
export const ProportionalMeterViz: React.FC<ProportionalMeterVizProps> = ({ ratioPct, label }) => {
  const privacyBlur = usePrivacyBlurOptional();

  if (ratioPct === null) {
    return (
      <div
        className={`kpi-micro-viz kpi-meter-wrap ${privacyBlur ? "privacy-blur" : ""}`}
        role="img"
        aria-label={privacyBlur ? "Spending ratio hidden by Privacy Blur" : label}
      >
        <div className="kpi-meter-track">
          <div className="kpi-meter-fill neutral" style={{ width: "0%" }} />
        </div>
      </div>
    );
  }

  const clamped = Math.max(0, Math.min(100, ratioPct));
  const tone = ratioPct > 100 ? "red" : ratioPct >= 85 ? "amber" : "green";

  return (
    <div
      className={`kpi-micro-viz kpi-meter-wrap ${privacyBlur ? "privacy-blur" : ""}`}
      role="img"
      aria-label={privacyBlur ? "Spending ratio hidden by Privacy Blur" : label}
    >
      <div className="kpi-meter-track">
        <div className={`kpi-meter-fill ${tone}`} style={{ width: `${clamped}%` }} />
      </div>
    </div>
  );
};
