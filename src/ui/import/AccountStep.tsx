import { useLayoutEffect, useRef, useState } from "react";
import type { Account, AccountType, AccountVisibility } from "../../contracts/types";
import { assetKindOf, assetLabels, isAssetKind } from "../../contracts/assets";
import type { AccountMapping, MonarchAccount, MonarchPreview } from "../../contracts/monarch";
import { Icon } from "../shared/Icon";
import { MoneyCell } from "../shared/MoneyCell";
import { accountLabel, countLabel, Diagnostics, evidence } from "./shared";
import type { Wizard } from "./useMonarch";
import { accountQuestions, confidence, DecisionAssist, useDecisionAssist, type Advisor } from "./DecisionAssist";
import "./accountReview.css";

const accountTypes: Record<AccountType, string> = {
  checking: "Checking", savings: "Savings", credit: "Credit card", cash: "Cash",
  investment: "Investment", loan: "Loan", mortgage: "Mortgage", other: "Other",
};

function typeChoice(value: string): Partial<AccountMapping> {
  return isAssetKind(value) ? { account_type: "other", asset_kind: value }
    : { account_type: value as AccountType, asset_kind: null };
}

const typeLabel = (value: string) => isAssetKind(value) ? assetLabels[value] : Object.hasOwn(accountTypes, value) ? accountTypes[value as AccountType] : null;
function typeHint(account: MonarchAccount, advisor: Advisor) {
  const answer = advisor.answer(accountQuestions(account).find((q) => q.kind === "account"));
  return answer && typeLabel(answer.label) && answer.confidence >= (advisor.provider?.minimum ?? 1) ? answer : null;
}

function shortDestination(row: MonarchAccount, accounts: Map<string, Account>) {
  if (!row.target) return "Choose a destination";
  if (row.target === "skip") return "Skipped";
  if (row.target === "new") return row.asset_kind ? "New · " + assetLabels[row.asset_kind] : "New manual account";
  if (row.target.startsWith("source:")) return "Same as " + row.target.slice(7);
  const acct = accounts.get(row.target);
  return acct ? [acct.name, acct.mask && "••" + acct.mask].filter(Boolean).join(" ") : "Check destination";
}

export function AccountStep({ w, plan, connect }: { w: Wizard; plan: MonarchPreview; connect: () => void }) {
  const rows = plan.accounts;
  const advisor = useDecisionAssist(!w.example && w.isWritable ? w.options.decision_review : undefined);
  const hints = rows.flatMap((account) => {
    const hint = typeHint(account, advisor);
    if (account.target !== "new" || w.isReviewed(account) || (Object.hasOwn(w.input.mappings, account.name) && w.input.mappings[account.name]?.account_type) ||
        !hint || hint.label === (account.asset_kind ?? account.account_type)) return [];
    return [{ account, hint }];
  });
  const applyTypes = () => {
    const mappings = new Map(Object.entries(w.input.mappings));
    for (const { account, hint } of hints) {
      mappings.set(account.name, { ...mappings.get(account.name), target: "new", ...typeChoice(hint.label) });
    }
    w.edit({ mappings: Object.fromEntries(mappings) });
  };
  const { currentAccount: current, setCurrentAccount: setCurrent } = w;
  const [filter, setFilter] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const active = rows.find((a) => a.name === current) ?? rows.find((a) => !w.isReviewed(a)) ?? rows[0];
  const index = rows.indexOf(active);
  const accounts = new Map(w.options.accounts.map((a) => [a.id, a]));
  const matched = rows.filter((a) => a.target && accounts.has(a.target)).length;
  const reviewed = rows.filter(w.isReviewed).length;
  const query = filter.trim().toLowerCase();
  const shown = rows.map((a, index) => ({ a, index })).filter(({ a }) => [a.name, shortDestination(a, accounts)].some((v) => v.toLowerCase().includes(query)));
  const pending = rows.slice(index + 1).concat(rows.slice(0, index)).find((a) => !w.isReviewed(a));
  const next = plan.rows.some((r) => r.status !== "excluded") ? "categories" : "review";
  const canProceed = active?.target && !active.issues?.length && !w.checking && !w.stale && !w.optionsError &&
    (pending || !plan.blockers.length);
  const visit = (a: MonarchAccount) => { setCurrent(a.name); setFilter(""); };
  useLayoutEffect(() => {
    const item = list.current?.querySelector<HTMLElement>('[aria-current="true"]');
    if (item && list.current) {
      const bounds = list.current.getBoundingClientRect();
      const rect = item.getBoundingClientRect();
      if (rect.top < bounds.top || rect.bottom > bounds.bottom) list.current.scrollTop += rect.top - bounds.top;
    }
    if (heading.current) {
      heading.current.focus({ preventScroll: true });
      if (heading.current.getBoundingClientRect().top < 0) heading.current.scrollIntoView?.({ block: "start" });
    }
  }, [active?.name]);

  if (!active) return <section className="migration-panel">
    <h2 tabIndex={-1}>No accounts found</h2><p>Check the account column and dates in your files.</p>
    <button className="btn" onClick={() => w.setStep("files")}>Back to files</button>
  </section>;
  const advance = () => {
    if (!canProceed) return;
    w.confirmAccount(active);
    if (pending) visit(pending);
    else w.setStep(next);
  };
  const action = pending ? (w.isReviewed(active) ? "Next account" : active.target === "skip" ? "Skip & next" : "Confirm & next")
    : next === "categories" ? "Choose categories" : "Review balances";
  const issues = pending ? active.issues ?? [] : plan.blockers;
  return (
    <section className="migration-panel match-panel" onKeyDown={(e) => {
      if (e.key === "Enter" && !e.repeat && !e.altKey && !e.metaKey && !e.ctrlKey &&
        e.target instanceof HTMLElement && e.target.matches("[data-confirm-scope='true']")) {
        e.preventDefault();
        advance();
      }
    }}>
      <header className="migration-between">
        <div>
          <h2 tabIndex={-1}>Match your accounts</h2>
          <p>{matched ? matched + " of " + rows.length + " matched to existing accounts. " : ""}Review each destination before importing.</p>
        </div>
        <DecisionAssist advisor={advisor} accounts questions={rows.flatMap(accountQuestions)}
          disabled={w.stale || w.checking} onRefresh={() => void w.refreshOptions()} />
        <button className="btn btn-sm" disabled={w.checking || !w.isWritable} onClick={connect}><Icon name="plus" size={13} /> Connect a bank</button>
      </header>
      {hints.length > 1 && <details className="migration-cutoff account-hints">
        <summary>{countLabel(hints.length, "suggested account type")} · Review together</summary>
        {hints.map(({ account, hint }) => <p key={account.name}><strong>{account.name}</strong> · {typeLabel(account.asset_kind ?? account.account_type)} → {typeLabel(hint.label)} · {confidence(hint)}</p>)}
        <button className="btn btn-sm" disabled={w.stale || w.checking || !!advisor.running} onClick={applyTypes}>Use {hints.length} suggested types</button>
        <p>You’ll still confirm each account. Closing dates and existing accounts stay unchanged.</p>
      </details>}
      <div className="match-workspace" data-single={rows.length === 1}>
        {rows.length > 1 && <aside className="match-sidebar" aria-label="Account review">
          <div className="match-progress">
            <span aria-live="polite">{reviewed} of {rows.length} reviewed</span>
            <progress aria-label="Accounts reviewed" value={reviewed} max={rows.length} />
          </div>
          <select className="select match-jump" aria-label="Jump to account" value={active.name} onChange={(e) => setCurrent(e.target.value)}>
            {rows.map((a, i) => <option key={a.name} value={a.name}>{i + 1}. {a.name} · {w.isReviewed(a) ? "Reviewed" : shortDestination(a, accounts)}</option>)}
          </select>
          {rows.length > 5 && <input className="input" type="search" placeholder="Search accounts" aria-label="Find an account"
            value={filter} onChange={(e) => setFilter(e.target.value)} />}
          <div className="match-list" ref={list}>
            {shown.map(({ a, index }) => (
              <button type="button" key={a.name} aria-current={active === a}
                aria-label={"Review " + a.name + (w.isReviewed(a) ? ", reviewed" : "")}
                data-state={w.isReviewed(a) ? "reviewed" : !a.target || a.issues?.length ? "attention" : "open"}
                onClick={() => setCurrent(a.name)}>
                <span className="match-index">{w.isReviewed(a) ? <Icon name="check" size={15} /> : !a.target || a.issues?.length ? "!" : index + 1}</span>
                <span><strong>{a.name}</strong><small>{typeHint(a, advisor) && a.target === "new" ? "Suggested · " + typeLabel(typeHint(a, advisor)!.label) : shortDestination(a, accounts)}</small></span>
              </button>
            ))}
            {!shown.length && <p>No matching accounts.</p>}
          </div>
        </aside>}
        <div className="match-main">
          <h3 tabIndex={-1} ref={heading} className="match-heading" data-confirm-scope="true">
            <span>Monarch · Account {index + 1} of {rows.length}</span>
            {w.isReviewed(active) && <span className="match-done"><Icon name="check" size={14} /> Reviewed</span>}
          </h3>
          <AccountRow key={active.name} advisor={advisor} w={w} account={active} plan={plan} />
          {issues.length > 0 && <div className="migration-note warning" role="alert">{issues.join(" ")}</div>}
          {plan.warnings.length > 0 && <Diagnostics plan={plan} />}
          <footer className="migration-actions">
            <button className="btn btn-ghost" onClick={() => index > 0 ? visit(rows[index-1]) : w.setStep("files")}>
              {index > 0 ? "Previous" : "Back to files"}
            </button>
            <span role="status">{w.checking ? "Checking matches…" : ""}</span>
            <div className="migration-inline match-confirm-group">
              <span className="match-shortcut"><kbd>Enter</kbd> confirms when account header is focused</span>
              <button className="btn btn-primary" aria-keyshortcuts="Enter" disabled={!canProceed} onClick={advance}>
                {action} <Icon name="chevron-right" />
              </button>
            </div>
          </footer>
        </div>
      </div>
    </section>
  );
}

function AccountRow({ w, account: a, plan, advisor }: { w: Wizard; account: MonarchAccount; plan: MonarchPreview; advisor: Advisor }) {
  const meta = a.metadata;
  const hint = typeHint(a, advisor);
  const status = advisor.answer(accountQuestions(a).find((q) => q.kind === "closure"));
  const likelyClosed = status?.label === "closed" && status.confidence >= (advisor.provider?.minimum ?? 1);
  const closure = meta?.status === "closed" || meta?.closed_label || likelyClosed;
  const local = Object.hasOwn(w.input.mappings, a.name) ? w.input.mappings[a.name] : undefined;
  const target = (!w.stale && !w.checking ? a.target : local?.target ?? a.target) ?? "";
  const joinable = plan.accounts.filter((other) => other.name !== a.name && other.target === "new");
  const combined = target.startsWith("source:") ? target.slice("source:".length) : "";
  const selected = w.options.accounts.find((item) => item.id === target);
  const effectiveVisibility: AccountVisibility | undefined = selected
    ? (a.target === selected.id ? a.visibility : selected.visibility)
    : undefined;

  const prior = w.options.accounts.find((item) => item.id === a.remembered_id);
  const linkFirst = prior && w.options.manual_ids.includes(prior.id) && selected && selected.id !== prior.id;
  const active = target && target !== "skip";
  const multiple = selected && plan.accounts.some((other) => other.name !== a.name && other.target === selected.id);
  const type = local?.account_type ?? a.account_type;
  const asset = local?.account_type ? local.asset_kind ?? null : a.asset_kind;
  const inverted = local?.invert_balances ?? a.invert_balances;
  const skipBalances = local?.skip_balances ?? a.skip_balances;
  const positiveDebt = ["credit", "loan", "mortgage"].includes(a.account_type) && (a.latest_balance ?? 0) > 0;
  const patch = (changes: Partial<AccountMapping>) => {
    const updated = changes.target !== undefined
      ? { target: changes.target }
      : { ...local, target, ...changes };
    const resolutions = { ...w.input.resolutions };
    if (changes.target !== undefined || changes.before !== undefined) {
      for (const row of plan.rows) if (row.account_name === a.name) delete resolutions[row.row_index];
    }
    w.edit({ mappings: { ...w.input.mappings, [a.name]: updated }, resolutions });
  };
  const candidates = a.candidates ?? [];
  const selectedHint = candidates.find((c) => c.id === target);
  const signals = selectedHint ? evidence(selectedHint) :
    a.remembered_id === target ? ["Previous choice"] : a.suggested_id === target
      ? [a.reason === "mask" ? "Matching last four" : "Matching history"] : !local && a.reason === "name" ? ["Same name"] : [];
  const conflict = selectedHint?.signals.includes("conflict");
  const suggested = !!target && !conflict && (target === a.remembered_id || target === a.suggested_id ||
    (!local && a.reason === "name") || !!combined && !!a.same_source_as);
  const badge = combined ? "Combined" : target === "skip" ? "Skipped" : !target ? "Choose a match" : target === "new"
    ? asset ? "New asset" : "New manual" : selected?.is_manual ? "Manual" : selected?.connection_id ? "Connected" : "Offline";
  const options = w.options.accounts.filter((acct) => acct.currency.toUpperCase() === "USD");
  const choices = candidates.flatMap((c) => {
    const acct = options.find((item) => item.id === c.id && !item.is_hidden && item.id !== target);
    return acct ? [{ acct, hints: evidence(c) }] : [];
  });
  return (
    <div className="migration-account" data-attention={!target || undefined}>
      <div className="migration-source">
        <span className="migration-tile"><Icon name={a.account_type === "credit" ? "credit-card" : "wallet"} size={20} /></span>
        <div>
          <strong>{a.name}{a.source_mask && !a.name.includes(a.source_mask) && " · ••" + a.source_mask}</strong>
          <p>{countLabel(a.transactions, "transaction")} · {countLabel(a.balances, "balance")}</p>
          <p>{a.from}{a.to !== a.from && " – " + a.to}</p>
          {meta && <p>{[meta.institution, meta.kind, meta.subtype, meta.status === "open" && "Marked open"].filter(Boolean).join(" · ")}</p>}
        </div>
        {a.latest_balance !== null && <div className="match-balance"><span>{inverted ? "Adjusted balance" : "Latest CSV balance"}</span><MoneyCell cents={a.latest_balance} /></div>}
      </div>
      <div className="migration-destination">
        <div className="match-choice" data-suggested={suggested} data-conflict={!!conflict}>
          <label>
            <span className="migration-between">{suggested ? "Suggested destination" : selected ? "Selected destination" : "Hearth Money destination"}
              <span className={"pill-badge " + (!target ? "tone-amber" : selected?.connection_id ? "tone-green" : "tone-neutral")}>{badge}</span>
            </span>
            <select className="select" aria-label={"Destination for " + a.name} value={target} onChange={(e) => patch({ target: e.target.value })}>
              {!target && <option value="" disabled>Choose an account</option>}
              {(["Connected", "Manual & offline", "Hidden"] as const).map((group, i) => {
                const accounts = options.filter((acct) => (acct.is_hidden ? 2 : acct.connection_id && !acct.is_manual ? 0 : 1) === i);
                return accounts.length > 0 && <optgroup label={group} key={group}>
                  {accounts.map((acct) => <option value={acct.id} key={acct.id}>{accountLabel(acct, acct.id === a.target ? a.visibility : undefined)}</option>)}
                </optgroup>;
              })}
              {a.reason !== "remembered" && joinable.length > 0 && (
                <optgroup label="Combine with a new manual account">
                  {joinable.map((other) => <option key={other.name} value={"source:" + other.name}>Same as {other.name}</option>)}
                </optgroup>
              )}
              {a.reason !== "remembered" && <option value="new">Create a manual account</option>}
              <option value="skip">Skip this account</option>
            </select>
          </label>
          {selected && <p className="match-small-detail">{accountLabel(selected, effectiveVisibility)}</p>}
          {selected && <p>{assetKindOf(selected) ? assetLabels[assetKindOf(selected)!] : accountTypes[selected.account_type]} · {effectiveVisibility === "private" ? "Only me" : "Household"}{selected.connection_id ? " · Bank sync continues" : ""}</p>}
          {signals.length > 0 && <div className="match-evidence">{signals.map((s) => <span key={s}>{s}</span>)}</div>}
          {!target && <p className="migration-warning">{local?.target.startsWith("source:") ? "The combined destination changed. Choose another account." :
            choices.length ? "Check the possible matches below, or choose a different destination." : "Choose a destination or skip this account."}</p>}
          {a.same_source_as && <p>Same Monarch account ID as <strong>{a.same_source_as}</strong>. Keep these histories together.</p>}
          {target === "skip" && <p>All transactions and balances from this account will be left out.</p>}
        </div>
        {choices.length > 0 && (
          <div className="match-alternatives">
            <span>{target && target !== "new" ? "Other possible matches" : "Possible matches"}</span>
            {choices.map(({ acct, hints }) => (
              <button type="button" key={acct.id} onClick={() => patch({ target: acct.id })}>
                <span><strong>{accountLabel(acct, acct.id === a.target ? a.visibility : undefined)}</strong><small>{hints.join(" · ")}</small></span>
                <span>Use <Icon name="chevron-right" size={13} /></span>
              </button>
            ))}
          </div>
        )}
        {active && meta?.status === "conflict" && <div className="migration-note warning">The account status or closing date conflicts with this history. Verify the date before recording a closing balance.</div>}
        {active && meta?.status !== "conflict" && closure && <div className="migration-note warning">
          <strong>{meta?.status === "closed" ? "Marked closed in the export" : "Possibly closed"}</strong>
          {meta?.closed_on && " · " + meta.closed_on}
          {likelyClosed && " · Decision API " + confidence(status!)}
          <p>{meta?.closed_label ? "The account name suggests closure. " : likelyClosed ? "The balance ended at zero at least 90 days before the rest of this export. " : ""}
            {target === "new" ? a.balances && !skipBalances ? "Check the closing date below." : "This account will start at zero." : "Check that this is the right destination. Hearth won’t close an existing account."}</p>
        </div>}
        {target === "new" && (
          <>
            {hint && <div className="migration-note migration-between">
              <span className="migration-icon-line"><Icon name="sparkles" size={14} /> Decision API suggests {typeLabel(hint.label)} · {confidence(hint)}</span>
              {hint.label !== (asset ?? type) && <button className="btn btn-sm" disabled={w.checking || w.stale} onClick={() => patch(typeChoice(hint.label))}>Use {typeLabel(hint.label)}</button>}
            </div>}
            <div className="migration-field-pair">
              <label>Account type
                <select className="select" aria-label={"Type for " + a.name} value={asset ?? type} onChange={(e) => {
                  const val = e.target.value;
                  patch(typeChoice(val));
                }}>
                  {Object.entries(accountTypes).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                  {a.asset_kind !== undefined && <optgroup label="Assets">
                    {Object.entries(assetLabels).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                  </optgroup>}
                </select>
              </label>
              <label>Who can see it
                <select className="select" aria-label={"Sharing for " + a.name} value={local?.visibility ?? a.visibility}
                  onChange={(e) => patch({ visibility: e.target.value as AccountVisibility })}>
                  <option value="shared">Household</option><option value="private">Only me</option>
                </select>
              </label>
            </div>
            <p>{a.closed_on ? "Ends with a $0 balance." : a.balances && !skipBalances ? "Starts at the newest balance in the file." : "Starts at $0 until you add a balance."} {asset ? "Update its value in Accounts after import." : "Link a bank later for automatic updates."}</p>
            {a.balances > 0 && !skipBalances && (
              <details className="migration-cutoff" open={closure || undefined}>
                <summary>{a.closed_on ? "Closed on " + a.closed_on : "Was this account closed?"}</summary>
                <p>Set a closing date to record a $0 balance and stop carrying the last amount into net worth. Leave blank for an active account.</p>
                <div className="migration-inline">
                  <input type="date" aria-label={"Closing date for " + a.name} className="input" min={a.to}
                    max={new Date().toISOString().slice(0, 10)} value={local?.closed_on ?? ""}
                    onChange={(e) => patch({ closed_on: e.target.value || null })} />
                  {meta?.closed_on && meta.closed_on !== local?.closed_on && <button className="btn btn-sm" disabled={w.checking || w.stale} onClick={() => patch({ closed_on: meta.closed_on })}>Use {meta.closed_on}</button>}
                  {local?.closed_on && <button className="migration-link" onClick={() => patch({ closed_on: null })}>Clear</button>}
                </div>
              </details>
            )}
          </>
        )}
        {combined && <p>One manual account named {combined} will hold both histories. Matching payments and balances are checked together.</p>}
        {selected && !w.checking && (
          <div className="match-impact">
            <span>{[a.transactions && (a.new_rows + " new · " + a.matched_rows + " matched"), a.balances && countLabel(a.balance_new, "new balance")].filter(Boolean).join(" · ")}</span>
            {a.bank_from && <span>Bank history from {a.bank_from}</span>}
            {a.current_after !== null && <span>{selected.connection_id ? "Bank balance kept" : "Balance after import"} <MoneyCell cents={a.current_after} /></span>}
          </div>
        )}
        {selected?.is_manual && !a.asset_kind && !w.options.manual_ids.includes(selected.id) && !linkFirst && (
          <p>{["Imported", "Monarch Import"].includes(selected.institution_name) && a.matched_rows > 0
            ? "Save the matching history here first. The account owner can then compare this older import with a bank."
            : "This manual account has no bank feed. Select a connected account if you want its bank to provide future updates."}</p>
        )}
        {linkFirst && (
          <div className="migration-note warning">
            <p>{prior.name} already holds this history.</p>
            {selected.connection_id && prior.owner_user_id === selected.owner_user_id && prior.visibility === selected.visibility && !selected.is_hidden &&
              <button type="button" className="btn btn-sm" disabled={w.checking} onClick={() => w.attach(prior.id, selected.id)}>Compare before linking</button>}
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => patch({ target: prior.id })}>Keep previous account</button>
          </div>
        )}
        {multiple && <p className="migration-warning">Also selected for {plan.accounts.filter((row) => row.name !== a.name && row.target === target).map((row) => row.name).join(", ")}. Hearth checks the combined history for duplicates.</p>}
        {active && a.balances > 0 && a.transactions > 0 && (
          <label className="migration-check"><input type="checkbox" checked={!skipBalances}
            onChange={(e) => patch({ skip_balances: !e.target.checked, replace_imported_balances: false })} />
            Include balance history for {a.name}
          </label>
        )}
        {active && !skipBalances && a.balances > 0 && (positiveDebt || inverted || asset && ((a.latest_balance ?? 0) < 0 || !!a.issues?.length)) && (
          <label className="migration-check"><input type="checkbox" aria-label={"Reverse balances for " + a.name} checked={inverted} onChange={(e) => patch({ invert_balances: e.target.checked })} />
            Reverse balance signs for {a.name}. {asset ? "Assets use positive values." : "Debts usually appear as negative amounts."}
          </label>
        )}
        {selected && a.transactions > 0 && (
          <details className="migration-cutoff">
            <summary>{a.before ? "Only transactions before " + a.before : "Check all dates for duplicates"}</summary>
            <p>Leave blank to fill gaps anywhere. Set a date to keep only older transactions. Balances still fill missing dates.</p>
            <div className="migration-inline">
              <input type="date" aria-label={"Only before for " + a.name} className="input"
                value={(local?.before !== undefined ? local.before : a.before) ?? ""}
                onChange={(e) => patch({ before: e.target.value || null })} />
              {a.bank_from && <button className="migration-link" onClick={() => patch({ before: a.bank_from })}>Use bank start date</button>}
              {a.before && <button className="migration-link" onClick={() => patch({ before: null })}>Clear</button>}
            </div>
          </details>
        )}
      </div>
    </div>
  );
}
