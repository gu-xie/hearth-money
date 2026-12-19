import React, { useState } from "react";
import { Icon } from "../shared/Icon";

const views = [
  ["Net worth", "reports"],
  ["Spend Pulse", "pulse"],
  ["Recurring", "recurring"],
  ["Accounts", "accounts"],
] as const;

const examples = [
  {
    title: "Spending so far", total: "$1,480",
    caption: "Compare this month’s pace with past months, then dig into a category.",
    rows: [["Groceries", "$760"], ["Dining out", "$440"], ["Transport", "$280"]],
  },
  {
    title: "Monthly recurring total", total: "$154",
    caption: "Find recurring charges in your history and spot price increases.",
    rows: [["Home internet", "$80"], ["Gym membership", "$55"], ["Streaming · up $3", "$19"]],
  },
  {
    title: "Household assets", total: "$141,040",
    caption: "Choose which accounts to share with your household and which to keep private.",
    rows: [["Checking · shared", "$8,240"], ["Savings · shared", "$32,800"], ["Investments · private", "$100,000"]],
  },
] as const;

export function ProductTour({
  children,
  onTryDemo,
}: {
  children: React.ReactNode;
  onTryDemo?: () => void;
}) {
  const [index, setIndex] = useState(0);
  const example = examples[index - 1];
  return (
    <section id="tour" className="portfolio" data-theme="dark" aria-label="Sample household">
      <div
        className="tour-nav"
        role="group"
        aria-label="Explore features"
        onKeyDown={(e) => {
          if (e.key === "ArrowRight") {
            e.preventDefault();
            setIndex((i) => (i + 1) % views.length);
          } else if (e.key === "ArrowLeft") {
            e.preventDefault();
            setIndex((i) => (i - 1 + views.length) % views.length);
          }
        }}
      >
        <i style={{ transform: `translateX(${index * 100}%)` }} />
        {views.map(([label, icon], i) => (
          <button
            key={label}
            type="button"
            aria-pressed={index === i}
            onClick={() => setIndex(i)}
          >
            <Icon name={icon} size={18} />{label}
          </button>
        ))}
      </div>
      <div className="tour-screen" key={index}>
        {example ? (
          <>
            <div className="portfolio-row">{example.title}</div>
            <strong className="hero-figure">{example.total}</strong>
            {example.rows.map(([label, value], i) => (
              <div className="tour-item" key={label}>
                <span>{label}</span><b>{value}</b>
                {index === 1 && <i style={{ width: [100, 58, 37][i] + "%" }} />}
              </div>
            ))}
            <p>{example.caption}</p>
          </>
        ) : children}
      </div>
      <div className="tour-footer">
        <span aria-live="polite">0{index + 1} / 04 · Sample data</span>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
          {onTryDemo && (
            <button type="button" onClick={onTryDemo}>
              Try live demo
            </button>
          )}
          <button type="button" onClick={() => setIndex((index + 1) % views.length)}>
            {views[(index + 1) % views.length][0]} <span aria-hidden="true">→</span>
          </button>
        </div>
      </div>
    </section>
  );
}
