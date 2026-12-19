import { useState } from "react";
import type { Account } from "../../contracts/types";
import type { Wizard } from "./useMonarch";

export const countLabel = (count: number, singular: string, plural = singular + "s") =>
  count.toLocaleString() + " " + (count === 1 ? singular : plural);

export const accountLabel = (a: Account) =>
  [a.name, a.mask && "••" + a.mask, a.institution_name, a.is_hidden && "Hidden", a.visibility === "private" && "Private"].filter(Boolean).join(" · ");

export function LinkHistory({ w, connect }: { w: Wizard; connect: () => void }) {
  const accounts = w.options.accounts;
  const manual = accounts.filter((a) => w.options.manual_ids.includes(a.id));
  const [source, setSource] = useState("");
  const [target, setTarget] = useState("");
  const from = manual.find((a) => a.id === source) ?? manual.find((a) =>
    w.preview?.accounts.some((row) => row.target === a.id || (row.target === "new" && row.name === a.name))) ?? manual[0];
  if (!from) return null;
  const banks = accounts.filter((a) => a.connection_id && !a.is_manual && !a.is_hidden && a.owner_user_id === from.owner_user_id && a.visibility === from.visibility && a.currency === "USD");
  return (
    <section className="migration-panel">
      <div className="migration-between">
        <h3>Link previously imported history</h3>
        {banks.length > 0 && <button type="button" className="migration-link" disabled={!w.isWritable || w.checking} onClick={connect}>Connect another bank</button>}
      </div>
      <p>Already imported a manual account? Compare it with a connected account before merging. Both need the same owner and sharing setting.</p>
      <div className="migration-link-fields">
        <label>Imported account
          <select className="select" value={from.id} onChange={(e) => { setSource(e.target.value); setTarget(""); }}>
            {manual.map((a) => <option value={a.id} key={a.id}>{accountLabel(a)}</option>)}
          </select>
        </label>
        <label>Connected account
          <select className="select" value={target} onChange={(e) => setTarget(e.target.value)}>
            <option value="">{banks.length ? "Choose the same account" : "No eligible bank accounts"}</option>
            {banks.map((a) => <option key={a.id} value={a.id}>{accountLabel(a)}</option>)}
          </select>
        </label>
        {banks.length > 0
          ? <button className="btn" disabled={w.checking || !banks.some((b) => b.id === target)} onClick={() => w.attach(from.id, target)}>Compare history</button>
          : <button className="btn" disabled={!w.isWritable} onClick={connect}>Connect a bank</button>}
      </div>
    </section>
  );
}

export function Diagnostics({ plan, expanded = false }: { plan: NonNullable<Wizard["preview"]>; expanded?: boolean }) {
  return (
    <details className="migration-note warning" open={expanded}>
      <summary>{plan.warnings.length.toLocaleString()} {plan.warnings.length === 1 ? "warning" : "warnings"} · Review details</summary>
      <ul>{plan.warnings.slice(0, 50).map((message, i) => <li key={i}>{message}</li>)}</ul>
      {plan.warnings.length > 50 && <p>Showing the first 50. Correct the file and preview it again to see remaining warnings.</p>}
    </details>
  );
}
