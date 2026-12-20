import { useEffect, useState } from "react";
import { api } from "../../contracts/api";
import type { AccountCandidate } from "../../contracts/monarch";
import type { Account } from "../../contracts/types";
import type { Wizard } from "./useMonarch";

export const countLabel = (count: number, singular: string, plural = singular + "s") =>
  count.toLocaleString() + " " + (count === 1 ? singular : plural);

export const accountLabel = (a: Account, visibility?: Account["visibility"]) => {
  const effective = visibility ?? a.visibility;
  return [a.name, a.mask && "••" + a.mask, a.institution_name, a.is_hidden && "Hidden", effective === "private" && "Private"].filter(Boolean).join(" · ");
};

export function evidence(candidate: AccountCandidate) {
  const signals: Record<AccountCandidate["signals"][number], string> = {
    remembered: "Previous choice", name: "Same name", linked: "Previously linked activity",
    mask: "Matching last four", institution: "Same institution", similar: "Similar account name",
    type: "Same type", conflict: "Check the type, institution or last four",
  };
  const labels = candidate.signals.map((signal) => signals[signal]);
  if (candidate.transactions) labels.push(countLabel(candidate.transactions, "matching transaction"));
  if (candidate.balances) labels.push(countLabel(candidate.balances, "matching balance"));
  return labels;
}

export function LinkHistory({ w, connect }: { w: Wizard; connect: () => void }) {
  const accounts = w.options.accounts;
  const manual = accounts.filter((a) => w.options.manual_ids.includes(a.id));
  const [source, setSource] = useState("");
  const [choice, setChoice] = useState<{ source: string; target: string } | null>(null);
  const [proposal, setProposal] = useState<{ source: string; match: AccountCandidate } | null>(null);
  const from = manual.find((a) => a.id === source) ?? manual.find((a) =>
    w.preview?.accounts.some((row) => row.target === a.id || (row.target === "new" && row.name === a.name))) ?? manual[0];
  const eligible = from && w.options.link_suggestions ? from.id : null;
  useEffect(() => {
    setProposal(null);
    if (!eligible) return;
    const controller = new AbortController();
    void api.suggestBank(eligible, controller.signal).then((match) => {
      if (match && !controller.signal.aborted) setProposal({ source: eligible, match });
    }).catch(() => { /* Manual comparison stays available if the vault is offline. */ });
    return () => controller.abort();
  }, [eligible, w.options]);
  if (!from) return null;
  const banks = accounts.filter((a) => a.connection_id && !a.is_manual && !a.is_hidden && a.owner_user_id === from.owner_user_id && a.visibility === from.visibility && a.currency === "USD");
  const match = proposal?.source === from.id && banks.some((b) => b.id === proposal.match.id) ? proposal.match : null;
  const target = choice?.source === from.id ? choice.target : match?.id ?? "";
  return (
    <section className="migration-panel">
      <div className="migration-between">
        <h3>Link previously imported history</h3>
        {banks.length > 0 && <button type="button" className="migration-link" disabled={!w.isWritable || w.checking} onClick={connect}>Connect another bank</button>}
      </div>
      <p>Already imported a manual account? Compare it with a connected account before merging. Both need the same owner and sharing setting.</p>
      <div className="migration-link-fields">
        <label>Imported account
          <select className="select" value={from.id} onChange={(e) => { setSource(e.target.value); setChoice(null); }}>
            {manual.map((a) => <option value={a.id} key={a.id}>{accountLabel(a)}</option>)}
          </select>
        </label>
        <label>Connected account
          <select className="select" value={target} onChange={(e) => setChoice({ source: from.id, target: e.target.value })}>
            <option value="">{banks.length ? "Choose the same account" : "No eligible bank accounts"}</option>
            {banks.map((a) => <option key={a.id} value={a.id}>{accountLabel(a)}</option>)}
          </select>
        </label>
        {banks.length > 0
          ? <button className="btn" disabled={w.checking || !banks.some((b) => b.id === target)} onClick={() => w.attach(from.id, target)}>Compare history</button>
          : <button className="btn" disabled={!w.isWritable} onClick={connect}>Connect a bank</button>}
      </div>
      {match && target === match.id && <p role="status"><strong>Suggested bank</strong> · {evidence(match).join(" · ")}. Compare before merging.</p>}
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
