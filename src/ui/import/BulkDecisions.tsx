import { useEffect, useRef, useState } from "react";
import { MoneyCell } from "../shared/MoneyCell";
import { countLabel } from "./shared";
import type { BulkPair, RowChange } from "./transactionReview";

type Choice = "match" | "separate" | "";
const size = 25;
export function BulkDecisions({ pairs: incomingPairs, remaining, apply, close }: {
  pairs: BulkPair[]; remaining: number; apply: (changes: RowChange[]) => void; close: () => void;
}) {
  const pairs = incomingPairs.filter(
    (pair) => pair.row.bulk_eligible === true || pair.row.decision_eligible === true,
  );
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [page, setPage] = useState(0);
  const [choices, setChoices] = useState<Map<number, Choice>>(() => new Map(pairs.map(({ row, suggested }) => [row.row_index, suggested ?? ""])));
  const start = page * size;
  const selected = pairs.flatMap(({ row }): RowChange[] => {
    const action = choices.get(row.row_index);
    return action ? [{ row, action }] : [];
  });
  const matches = selected.filter((it) => it.action === "match").length;
  useEffect(() => {
    const el = dialog.current!;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (el.showModal) el.showModal();
    else {
      el.setAttribute("open", "");
      heading.current?.focus({ preventScroll: true });
    }
    return () => {
      el.close?.();
      previousFocus?.focus?.();
    };
  }, []);
  const assign = (all?: Choice) => setChoices(new Map(pairs.map(({ row, suggested }) => [row.row_index, all ?? suggested ?? ""])));
  return <dialog className="migration-panel bulk-dialog" ref={dialog} aria-labelledby="bulk-heading"
    onCancel={(e) => { e.preventDefault(); close(); }}
    onKeyDown={(e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
    }}>
    <header>
      <h2 id="bulk-heading" ref={heading} tabIndex={-1}>Review in bulk</h2>
      <p>{countLabel(pairs.length, "eligible pair")} across all filtered pages. Each has one settled match with the same signed amount. Change any suggestion or leave it for later.</p>
      <div className="migration-inline bulk-presets">
        {pairs.some((pair) => pair.suggested) && <button className="btn btn-sm" onClick={() => assign()}>Use suggestions</button>}
        <button className="btn btn-sm" onClick={() => assign("match")}>Match all {pairs.length}</button>
        <button className="btn btn-sm" onClick={() => assign("separate")}>Keep both for all {pairs.length}</button>
        <button className="migration-link" onClick={() => assign("")}>Clear all</button>
      </div>
    </header>
    <div className="bulk-scroll" key={page}>
      {pairs.slice(start, start + size).map(({ row, source }, index) => {
        const bank = row.matched!;
        return <div className="bulk-pair" key={row.row_index}>
          <div><strong>{row.merchant_name}</strong><p>Monarch · {row.posted_date} · {row.account_name}</p></div>
          <div><strong>{bank.merchant}</strong><p>Hearth · {bank.date}</p></div>
          <MoneyCell cents={row.amount_cents} colorize />
          <div>
            <select className="select" aria-label={"Decision " + (start + index + 1) + " for " + row.merchant_name}
              value={choices.get(row.row_index)} onChange={(event) => setChoices(new Map(choices).set(row.row_index, event.target.value as Choice))}>
              <option value="">Decide later</option>
              <option value="match">Same transaction</option>
              <option value="separate">Keep both</option>
            </select>
            {source && <p>{source}</p>}
          </div>
        </div>;
      })}
    </div>
    {pairs.length > size && <div className="migration-between migration-pagination">
      <span role="status" aria-live="polite">{start + 1}–{Math.min(start + size, pairs.length)} of {pairs.length}</span>
      <div className="migration-inline">
        <button className="btn btn-sm" disabled={!page} onClick={() => setPage(page - 1)}>Previous</button>
        <button className="btn btn-sm" disabled={start + size >= pairs.length} onClick={() => setPage(page + 1)}>Next</button>
      </div>
    </div>}
    <footer className="migration-actions">
      <button className="btn btn-ghost" onClick={close}>Cancel</button>
      <span role="status">{matches} match · {selected.length - matches} keep both · {remaining - selected.length} left to review</span>
      <button className="btn btn-primary" disabled={!selected.length} onClick={() => apply(selected)}>Apply {countLabel(selected.length, "decision")}</button>
    </footer>
  </dialog>;
}
