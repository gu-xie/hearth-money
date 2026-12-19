import { useMemo, useState } from "react";
import type { AccountType, AccountVisibility } from "../../contracts/types";
import type { AccountMapping, CategoryMode, MonarchAccount, MonarchPreview } from "../../contracts/monarch";
import { Icon } from "../shared/Icon";
import { MoneyCell } from "../shared/MoneyCell";
import { accountLabel, countLabel, Diagnostics } from "./shared";
import type { Wizard } from "./useMonarch";

type StepProps = { w: Wizard; plan: MonarchPreview };
const accountTypes: Record<AccountType, string> = {
  checking: "Checking", savings: "Savings", credit: "Credit card", cash: "Cash",
  investment: "Investment", loan: "Loan", mortgage: "Mortgage", other: "Other",
};

export function AccountStep({ w, plan, connect }: StepProps & { connect: () => void }) {
  const [filter, setFilter] = useState("");
  const shown = plan.accounts.filter((a) => a.name.toLowerCase().includes(filter.toLowerCase().trim()));
  const active = plan.accounts.filter((a) => a.target && a.target !== "skip");
  const next = active.some((a) => a.transactions > a.excluded_rows) ? "categories" : "review";
  return (
    <section className="migration-panel">
      <div className="migration-between">
        <div>
          <h2 tabIndex={-1}>Match your accounts</h2>
          <p>Match each export to a bank, combine names for one account, or keep a manual history. Bank feeds and current balances stay in place.</p>
        </div>
        <button className="btn btn-sm" disabled={w.checking || !w.isWritable} onClick={connect}><Icon name="plus" size={13} /> Connect a bank</button>
      </div>
      <div className="migration-between migration-counts">
        <div><strong>{plan.summary.connected_accounts}</strong> connected · <strong>{plan.summary.accounts_created}</strong> new manual · <strong>{plan.accounts.length - active.length}</strong> unselected</div>
        {plan.accounts.length > 5 && <input className="input" type="search" placeholder="Find an account" aria-label="Find an account" value={filter} onChange={(e) => setFilter(e.target.value)} />}
      </div>
      {shown.map((a) => <AccountRow key={a.name} w={w} account={a} plan={plan} />)}
      {!shown.length && <p>No matching accounts.</p>}
      {plan.blockers.length > 0 && <div className="migration-note warning" role="alert">{plan.blockers.join(" ")}</div>}
      {plan.warnings.length > 0 && <Diagnostics plan={plan} />}
      <footer className="migration-actions">
        <button className="btn btn-ghost" onClick={() => w.setStep("files")}>Back to files</button>
        <span role="status">{w.checking && "Checking matches…"}</span>
        <button className="btn btn-primary" disabled={w.stale || w.checking || !!plan.blockers.length}
          onClick={() => w.setStep(next)}>{next === "categories" ? "Choose categories" : "Review balances"} <Icon name="chevron-right" /></button>
      </footer>
    </section>
  );
}

function AccountRow({ w, account: a, plan }: { w: Wizard; account: MonarchAccount; plan: MonarchPreview }) {
  const local = Object.hasOwn(w.input.mappings, a.name) ? w.input.mappings[a.name] : undefined;
  const target = (!w.stale && !w.checking ? a.target : local?.target ?? a.target) ?? "";
  const joinable = plan.accounts.filter((other) => other.name !== a.name && other.target === "new");
  const combined = target.startsWith("source:") ? target.slice("source:".length) : "";
  const selected = w.options.accounts.find((item) => item.id === target);
  const suggested = w.options.accounts.find((item) => item.id === a.suggested_id);
  const prior = w.options.accounts.find((item) => item.id === a.remembered_id);
  const linkFirst = prior && w.options.manual_ids.includes(prior.id) && selected && selected.id !== prior.id;
  const active = target && target !== "skip";
  const multiple = selected && plan.accounts.some((other) => other.name !== a.name && other.target === selected.id);
  const type = local?.account_type ?? a.account_type;
  const inverted = local?.invert_balances ?? a.invert_balances;
  const skipBalances = local?.skip_balances ?? a.skip_balances;
  const positiveDebt = ["credit", "loan", "mortgage"].includes(a.account_type) && (a.latest_balance ?? 0) > 0;
  const patch = (changes: Partial<AccountMapping>) => {
    const updated = changes.target !== undefined
      ? { target: changes.target }
      : { ...local, target, ...changes };
    w.edit({ mappings: { ...w.input.mappings, [a.name]: updated },
      ...(changes.target !== undefined || changes.before !== undefined ? { resolutions: {} } : {}) });
  };
  const badge = combined ? "Combined" : target === "skip" ? "Skipped" : !target ? "Choose a match" : target === "new" ? "New manual"
    : selected?.is_manual ? "Manual" : selected?.connection_id ? "Connected" : "Offline";
  return (
    <div className="migration-account" data-attention={!target || undefined}>
      <div className="migration-source">
        <span className="migration-tile"><Icon name={a.account_type === "credit" ? "credit-card" : "wallet"} size={20} /></span>
        <div>
          <strong>{a.name}</strong>
          <p>{countLabel(a.transactions, "transaction")} · {countLabel(a.balances, "balance")}</p>
          <p>{a.from}{a.to !== a.from && " – " + a.to}</p>
          {a.latest_balance !== null && <p>{inverted ? "Adjusted balance" : "Latest CSV balance"} <MoneyCell cents={a.latest_balance} /></p>}
        </div>
      </div>
      <div className="migration-destination">
        <label>
          <span className="migration-between">Hearth Money account
            <span className={"pill-badge " + (!target ? "tone-amber" : selected?.connection_id ? "tone-green" : "tone-neutral")}>{badge}</span>
          </span>
          <select className="select" aria-label={"Destination for " + a.name} value={target} onChange={(e) => patch({ target: e.target.value })}>
            {!target && <option value="" disabled>Choose an account</option>}
            {(["Connected", "Manual & offline"] as const).map((group, i) => {
              const accounts = w.options.accounts.filter((acct) => Boolean(acct.connection_id && !acct.is_manual) === (i === 0) && acct.currency === "USD");
              return accounts.length > 0 && (
                <optgroup label={group} key={group}>
                  {accounts.map((acct) => <option value={acct.id} key={acct.id}>{accountLabel(acct)}</option>)}
                </optgroup>
              );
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
        {!target && suggested && <p>{a.reason === "overlap" ? "Matching history" : "Matching last four"} · <button className="migration-link" onClick={() => patch({ target: suggested.id })}>Use {accountLabel(suggested)}</button></p>}
        {!target && !suggested && <p className="migration-warning">{local?.target.startsWith("source:") ? "The combined destination changed. Choose another account." : "More than one account may match. Check the institution, mask and sharing before choosing."}</p>}
        {target === "new" && (
          <>
            <div className="migration-field-pair">
              <label>Account type
                <select className="select" aria-label={"Type for " + a.name} value={type} onChange={(e) => patch({ account_type: e.target.value as AccountType })}>
                  {Object.entries(accountTypes).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                </select>
              </label>
              <label>Who can see it
                <select className="select" aria-label={"Sharing for " + a.name} value={local?.visibility ?? a.visibility}
                  onChange={(e) => patch({ visibility: e.target.value as AccountVisibility })}>
                  <option value="shared">Household</option><option value="private">Only me</option>
                </select>
              </label>
            </div>
            <p>{a.closed_on ? "Ends with a $0 balance." : a.balances && !skipBalances ? "Starts at the newest balance in the file." : "Starts at $0 until you add a balance."} Link a bank later for automatic updates.</p>
            {a.balances > 0 && !skipBalances && (
              <details className="migration-cutoff">
                <summary>{a.closed_on ? "Closed on " + a.closed_on : "Was this account closed?"}</summary>
                <p>Set a closing date to record a $0 balance and stop carrying the last amount into net worth. Leave blank for an active account.</p>
                <div className="migration-inline">
                  <input type="date" aria-label={"Closing date for " + a.name} className="input" min={a.to}
                    max={new Date().toISOString().slice(0, 10)} value={local?.closed_on ?? ""}
                    onChange={(e) => patch({ closed_on: e.target.value || null })} />
                  {local?.closed_on && <button className="migration-link" onClick={() => patch({ closed_on: null })}>Clear</button>}
                </div>
              </details>
            )}
          </>
        )}
        {combined && <p>One manual account named {combined} will hold both histories. Matching payments and balances are checked together.</p>}
        {selected && (
          <p>{!local && a.reason === "remembered" ? "Previous choice" : !local && a.reason === "name" ? "Name matches" : "Selected account"}
            {a.bank_from && " · Bank history from " + a.bank_from}
            {a.current_after !== null && <> · Balance after import <MoneyCell cents={a.current_after} /></>}
          </p>
        )}
        {selected?.is_manual && !w.options.manual_ids.includes(selected.id) && !linkFirst && (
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
        {multiple && <p className="migration-warning">Two or more histories will share this account. Overlaps will be checked together.</p>}
        {active && a.balances > 0 && a.transactions > 0 && (
          <label className="migration-check"><input type="checkbox" checked={!skipBalances}
            onChange={(e) => patch({ skip_balances: !e.target.checked, replace_imported_balances: false })} />
            Include balance history for {a.name}
          </label>
        )}
        {active && !skipBalances && a.balances > 0 && (positiveDebt || inverted) && (
          <label className="migration-check"><input type="checkbox" aria-label={"Reverse balances for " + a.name} checked={inverted} onChange={(e) => patch({ invert_balances: e.target.checked })} />
            Reverse balance signs for {a.name}. Debts usually appear as negative amounts.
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

const modes: Array<{ id: CategoryMode; title: string; text: string }> = [
  { id: "hearth", title: "Use Hearth categories", text: "Apply your rules, reviewed merchants and local classification. Keep the Monarch category when there’s no match." },
  { id: "monarch", title: "Keep Monarch categories", text: "Reuse matching names and create missing categories. Blank entries stay available for review." },
  { id: "rebuild", title: "Recategorize from scratch", text: "Use only your Hearth rules, merchant history and local classification. Send unknowns to the ledger for review." },
];

export function CategoryStep({ w, plan }: StepProps) {
  const [search, setSearch] = useState("");
  const [showAll, setShowAll] = useState(false);
  const counts = useMemo(() => {
    const result = new Map<string, Set<string>>();
    for (const row of plan.rows) {
      if (["excluded", "repeated", "review"].includes(row.status)) continue;
      const names = result.get(row.source_category) ?? new Set();
      names.add(row.category_name || "Needs review");
      result.set(row.source_category, names);
    }
    return result;
  }, [plan.rows]);
  const matches = Object.entries(plan.categories).filter(([name]) => (name || "Uncategorized").toLowerCase().includes(search.trim().toLowerCase()));
  const visible = showAll || search ? matches : matches.slice(0, 12);
  const previous = w.previousChoices;
  const reusable = Object.entries(previous?.category_mappings ?? {}).filter(([name, target]) =>
    Object.hasOwn(plan.categories, name) && (["source", "review"].includes(target) || w.options.categories.some((c) => c.id === target)));
  const offerPrevious = previous && (reusable.length || previous.category_mode !== "hearth" || previous.skip_tags) &&
    !w.example && w.input.category_mode === "hearth" && !w.input.skip_tags && !Object.keys(w.input.category_mappings).length;
  return (
    <section className="migration-panel">
      <h2 tabIndex={-1}>Choose how to categorize history</h2>
      <p>Preview changes across all dates. Category decisions run in your vault without sending your export to an AI provider.</p>
      {offerPrevious && (
        <div className="migration-note migration-between">
          <div>
            <strong>Another batch from the same export?</strong>
            <p>Reuse your category method and tag preference{reusable.length ? " along with " + countLabel(reusable.length, "matching category mapping") : ""}. Review status and changes to existing transactions stay separate.</p>
          </div>
          <button className="btn btn-sm" disabled={w.checking} onClick={() => w.edit({
            ...previous, category_mappings: Object.fromEntries(reusable),
          })}>Reuse previous choices</button>
        </div>
      )}
      <div className="migration-modes" role="radiogroup" aria-label="Categorization method">
        {modes.map((mode) => (
          <label className="migration-mode" data-selected={w.input.category_mode === mode.id} key={mode.id}>
            <strong><input type="radio" name="category-mode" checked={w.input.category_mode === mode.id}
              onChange={() => w.edit({ category_mode: mode.id })} />{mode.title}</strong>
            <span>{mode.text}</span>
          </label>
        ))}
      </div>
      <label className="migration-check">
        <input type="checkbox" checked={w.input.recategorize_matches} onChange={(e) => w.edit({ recategorize_matches: e.target.checked })} />
        <span><strong>Also recategorize matching transactions already in Hearth</strong>
          <span>Hearth fills blanks on first import. Reviewed, locked, hidden, split and paired entries keep their categories.</span>
        </span>
      </label>
      <label className="migration-check">
        <input type="checkbox" name="mark-reviewed" checked={w.input.mark_categorized_reviewed} onChange={(e) => w.edit({ mark_categorized_reviewed: e.target.checked })} />
        <span><strong>Mark new categorized history as reviewed</strong>
          <span>Keep these entries out of the review inbox and let them guide future merchant matches. Uncategorized and existing transactions keep their review status.</span>
        </span>
      </label>
      {plan.rows.some((row) => row.status !== "excluded" && row.tags?.length) && (
        <label className="migration-check">
          <input type="checkbox" name="include-tags" checked={!w.input.skip_tags} onChange={(e) => w.edit({ skip_tags: !e.target.checked })} />
          <span><strong>Include Monarch tags</strong>
            <span>Combine tags on matching transactions. Turning this off leaves existing tags in place.</span>
          </span>
        </label>
      )}
      {plan.accounts.some((a) => a.visibility === "private" && a.target && a.target !== "skip") && (
        <p>Everyone in your household can see category and tag names, even for private accounts. Check any new names before saving.</p>
      )}
      <div className="migration-between migration-counts">
        <div><h3>Category mapping</h3><p>Override the method for any category. The preview excludes duplicate rows from the final totals.</p></div>
        <input className="input" type="search" aria-label="Search categories" placeholder="Find a category" value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>
      {visible.map(([source, count]) => {
        const values = Array.from(counts.get(source) ?? []);
        const name = source || "Uncategorized";
        return (
          <div className="migration-category" key={source}>
            <div><strong>{name}</strong><p>{countLabel(count, "CSV row")}</p></div>
            <select className="select" aria-label={"Category for " + name}
              value={Object.hasOwn(w.input.category_mappings, source) ? w.input.category_mappings[source] : ""}
              onChange={(e) => {
                const mappings = { ...w.input.category_mappings };
                if (e.target.value) mappings[source] = e.target.value;
                else delete mappings[source];
                w.edit({ category_mappings: mappings });
              }}>
              <option value="">Use selected method</option>
              {source && <option value="source">Keep “{source}”</option>}
              <option value="review">Leave for review</option>
              <optgroup label="Hearth categories">
                {w.options.categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </optgroup>
            </select>
            <span className="migration-muted">{values.slice(0, 2).join(", ") || "No changes"}{values.length > 2 && " +" + (values.length - 2)}</span>
          </div>
        );
      })}
      {matches.length === 0 && <p>No matching categories.</p>}
      {matches.length > visible.length && <button className="migration-link" onClick={() => setShowAll(true)}>Show all {matches.length} categories</button>}
      <footer className="migration-actions">
        <button className="btn btn-ghost" onClick={() => w.setStep("accounts")}>Back to accounts</button>
        <span role="status">{w.checking ? "Applying categories…" : plan.summary.recategorized + " changed · " + plan.summary.uncategorized + " uncategorized"}</span>
        <button className="btn btn-primary" disabled={w.checking || w.stale} onClick={() => w.setStep("review")}>Review import <Icon name="chevron-right" /></button>
      </footer>
    </section>
  );
}
