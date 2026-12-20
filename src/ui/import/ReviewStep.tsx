import { useMemo, useState } from "react";
import { assetLabels } from "../../contracts/assets";
import type { MonarchPreview, MonarchReceipt, MonarchRow, Resolution } from "../../contracts/monarch";
import { useApp } from "../../state/AppContext";
import { Icon } from "../shared/Icon";
import { MoneyCell } from "../shared/MoneyCell";
import { accountLabel, countLabel, Diagnostics, LinkHistory } from "./shared";
import type { Wizard } from "./useMonarch";

const reasons: Record<MonarchRow["reason"], string> = {
  account: "Account skipped", cutoff: "Outside selected dates", new: "No strong match",
  omitted: "Skipped for this import", picked: "You selected a bank entry",
  unavailable: "The match changed. Check this transaction again.",
  saved: "Previously linked", saved_changed: "Saved ID · keeping ledger values",
  file: "Already in these files", exact: "Same date, amount and merchant or statement",
  possible: "Similar bank entry", identical: "Identical rows without an ID",
  protected_source: "These edits can’t be combined safely. Keep both only if they are distinct payments, or cancel and check the ledger.",
  reviewed_source: "Your reviewed category can move to the bank transaction",
  bank_category: "Merging keeps the bank category and discards the manual category",
  split_source: "Move the individual splits to this bank transaction. The total and bank posting date stay intact.",
  transfer_source: "Keep the transfer linked to its other account and use the bank posting date.",
};
const mergeActions: Partial<Record<MonarchRow["reason"], string>> = {
  split_source: "Merge and keep splits",
  transfer_source: "Merge and keep transfer",
  reviewed_source: "Merge with reviewed category",
  bank_category: "Merge with bank category",
};
const categoryReasons: Record<MonarchRow["category_reason"], string> = {
  "": "", existing: "Existing", protected: "Protected", rule: "Rule", history: "Merchant history",
  hearth: "Hearth", mapped: "Your mapping", monarch: "Monarch", review: "For review",
};
const rowStatus: Record<MonarchRow["status"], string> = {
  pending: "Bank pending", matched: "Matched", new: "New", repeated: "Repeat", excluded: "Excluded", review: "Check match",
};

function Totals({ data, linking }: { data: MonarchReceipt; linking?: boolean }) {
  const s = data.summary;
  const showTransactions = !!(s.new_rows || s.matched_rows || s.repeated_rows || s.needs_review || s.excluded_rows);
  const showBalances = !!(s.balance_new || s.balance_duplicates || s.balance_conflicts || s.balance_excluded);
  return (
    <div className="migration-stats" aria-label="Reconciliation totals">
      {showTransactions && <>
        <div><span>{linking ? "Moved to bank" : "New transactions"}</span><strong>{s.new_rows.toLocaleString()}</strong></div>
        <div><span>Duplicates detected</span><strong>{(s.matched_rows + s.repeated_rows).toLocaleString()}</strong></div>
      </>}
      {showBalances && <>
        <div><span>Balances added</span><strong>{s.balance_new.toLocaleString()}</strong></div>
        <div><span>Balances kept</span><strong>{(s.balance_duplicates + s.balance_conflicts - s.balance_replaced).toLocaleString()}</strong></div>
        {s.balance_replaced > 0 && <div><span>Balances corrected</span><strong>{s.balance_replaced.toLocaleString()}</strong></div>}
      </>}
    </div>
  );
}

function AccountTotals({ w, plan }: { w: Wizard; plan: MonarchPreview }) {
  const s = plan.summary;
  const conflicts = plan.balance_conflicts;
  const [show, setShow] = useState(12);
  const correctable = new Set(conflicts.filter((b) => b.source === "monarch_import").map((b) => b.account_name));
  const replace = (name: string, checked: boolean) => {
    const target = plan.accounts.find((a) => a.name === name)?.target;
    if (!target) return;
    const choice = { ...w.input.mappings[name], target, replace_imported_balances: checked };
    w.edit({ mappings: { ...w.input.mappings, [name]: choice } });
  };
  return (
    <section className="migration-panel">
      <div className="migration-between">
        <h3>Where your history will go</h3>
        {!w.input.attach && <button className="migration-link" disabled={w.saving} onClick={() => w.setStep("accounts")}>Edit accounts</button>}
      </div>
      {plan.accounts.map((a) => {
        const target = w.options.accounts.find((item) => item.id === a.target);
        const skip = a.target === "skip" || (a.transactions === a.excluded_rows && (!a.balances || a.skip_balances));
        const combined = a.target?.startsWith("source:") ? a.target.slice("source:".length) : "";
        return (
          <div key={a.name} className="migration-destination-total">
            <div>
              <strong>{a.name}</strong>
              <p>{skip ? "Skipped" : target ? "→ " + accountLabel(target) : combined ? "→ " + combined + " · Combined history" : (a.asset_kind ? "New · " + assetLabels[a.asset_kind] : "New manual account") + " · " + (a.visibility === "private" ? "Only me" : "Household")}</p>
            </div>
            <div>{a.from}{a.to !== a.from && " – " + a.to}
              {!skip && <p>{[a.transactions ? a.new_rows.toLocaleString() + (w.input.attach ? " moved" : " new") + " · " + a.matched_rows.toLocaleString() + " matched" : "",
                a.balances ? countLabel(a.balance_new, "balance") + " added" : ""].filter(Boolean).join(" · ")}</p>}
            </div>
            <div>{!skip && a.current_after !== null && <><MoneyCell cents={a.current_after} /><p>{a.closed_on ? "Closed on " + a.closed_on : target?.connection_id ? "Bank balance kept" : "Balance after import"}</p></>}</div>
          </div>
        );
      })}
      {conflicts.length > 0 && (
        <details className="migration-note warning">
          <summary>{countLabel(conflicts.length, "conflicting balance")} · {s.balance_replaced ? s.balance_replaced + " will be corrected" : "Keeping the existing value"}</summary>
          <p>Hearth fills missing dates. Saved balances take priority. If files disagree on a new date, the first row wins.</p>
          {!w.input.attach && [...correctable].map((name) => (
            <label key={name} className="migration-check">
              <input type="checkbox" disabled={w.saving} checked={!!w.input.mappings[name]?.replace_imported_balances} onChange={(e) => replace(name, e.target.checked)} />
              <span>Replace conflicting balances from earlier Monarch imports for {name}
                <span>Only these imported dates will change. Bank and manually entered balances stay in place.</span>
              </span>
            </label>
          ))}
          {conflicts.slice(0, show).map((b, i) => (
            <div key={i} className="migration-between migration-balance">
              <span>{b.account_name} · {b.date}</span>
              {b.replaced
                ? <span>Prior import <MoneyCell cents={b.kept} /> → Replace with <MoneyCell cents={b.incoming} /></span>
                : <span>File <MoneyCell cents={b.incoming} /> → Kept <MoneyCell cents={b.kept} /> ({b.source === "sync" ? "bank" : b.source === "monarch_import" ? "prior import" : b.source})</span>}
            </div>
          ))}
          {show < conflicts.length && <button className="migration-link" onClick={() => setShow(show + 50)}>Show more balances</button>}
        </details>
      )}
      {(s.excluded_rows > 0 || s.balance_excluded > 0) && <p>Excluded by your choices · {countLabel(s.excluded_rows, "transaction")} and {countLabel(s.balance_excluded, "balance")}.</p>}
      {s.pending_rows > 0 && <p>{s.pending_rows} matched pending. The bank will confirm the final amount when the charge posts.</p>}
    </section>
  );
}

const pageSize = 30;
type Filter = "all" | "review" | "new" | "matched" | "excluded" | "uncategorized" | "changed" | "nearby";
function Transactions({ w, plan }: { w: Wizard; plan: MonarchPreview }) {
  const [filter, setFilter] = useState<Filter>(plan.summary.needs_review ? "review" : "all");
  const [page, setPage] = useState(0);
  const [search, setSearch] = useState("");
  const [account, setAccount] = useState("");
  const [compare, setCompare] = useState<number | null>(null);
  const differences = useMemo(() => plan.rows.filter((r) => r.reason === "saved_changed").length, [plan.rows]);
  const nearbyCount = useMemo(() => plan.rows.filter((r) => r.nearby?.length).length, [plan.rows]);
  const rows = useMemo(() => plan.rows.filter((row) => {
    if (filter === "review" && row.status !== "review" && !row.resolution) return false;
    if (filter === "changed" && row.reason !== "saved_changed") return false;
    if (filter === "nearby" && !row.nearby?.length) return false;
    if (filter === "matched" && !["matched", "pending", "repeated"].includes(row.status)) return false;
    if (filter === "uncategorized" && (row.category_name || ["excluded", "repeated", "review"].includes(row.status))) return false;
    if ((filter === "new" || filter === "excluded") && row.status !== filter) return false;
    if (account && row.account_name !== account) return false;
    return [row.merchant_name, row.source_category, row.category_name, row.posted_date].join(" ").toLowerCase().includes(search.trim().toLowerCase());
  }), [account, filter, plan.rows, search]);
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  const start = Math.min(page, pages - 1) * pageSize;
  const shown = rows.slice(start, start + pageSize);
  const resolve = (selected: MonarchRow[], action: Resolution) => {
    const resolutions = { ...w.input.resolutions };
    for (const row of selected) {
      if (row.matched) resolutions[row.row_index] = { action, match_id: row.matched.id };
    }
    w.edit({ resolutions });
  };
  const changeRow = (row: MonarchRow, action: "reset" | "omit" | "pick", matchId?: string) => {
    const resolutions = { ...w.input.resolutions };
    const omitted = new Set(w.input.omitted_rows);
    if (action === "pick" && matchId) resolutions[row.row_index] = { action, match_id: matchId };
    else delete resolutions[row.row_index];
    if (action === "omit") omitted.add(row.row_index);
    else omitted.delete(row.row_index);
    setCompare(null);
    w.edit({ resolutions, omitted_rows: [...omitted] });
  };
  // A bulk decision is limited to the visible page. Tips, similar names,
  // protected records and identical card swipes need individual decisions.
  const equal = shown.filter((r) => r.status === "review" && r.reason === "possible" && r.matched &&
    r.amount_cents === r.matched.amount_cents && r.merchant_name.trim().toLowerCase() === r.matched.merchant.trim().toLowerCase());
  const s = plan.summary;
  const review = () => { setFilter("review"); setSearch(""); setAccount(""); setPage(0); };
  return (
    <section className="migration-panel">
      <div className="migration-between">
        <div>
          <h3>Transaction details</h3>
          <p>{s.recategorized.toLocaleString()} recategorized · {s.uncategorized.toLocaleString()} uncategorized · {countLabel(s.transfer_pairs, "transfer pair")}</p>
        </div>
        {!w.input.attach && <button className="migration-link" disabled={w.saving} onClick={() => w.setStep("categories")}>Edit categories</button>}
      </div>
      {s.needs_review > 0 && (
        <div className="migration-note warning migration-between" role="status">
          <span><strong>{s.needs_review} {s.needs_review === 1 ? "match needs" : "matches need"} a decision.</strong> Compare the entries and tell Hearth whether they’re the same payment.</span>
          <button className="btn btn-sm" onClick={review}>Review matches</button>
        </div>
      )}
      {differences > 0 && (
        <div className="migration-note migration-between">
          <span>{countLabel(differences, "linked transaction")} with a different amount or posting date. Hearth keeps the ledger values.</span>
          <button className="btn btn-sm" onClick={() => { setFilter("changed"); setSearch(""); setAccount(""); setPage(0); }}>Compare values</button>
        </div>
      )}
      {nearbyCount > 0 && (
        <div className="migration-note migration-between">
          <span>{countLabel(nearbyCount, "entry", "entries")} with the same amount as a ledger entry within a week. Different merchant names stay separate unless you link them.</span>
          <button className="btn btn-sm" onClick={() => { setFilter("nearby"); setSearch(""); setAccount(""); setPage(0); }}>Compare amounts</button>
        </div>
      )}
      <div className="migration-filters">
        <select className="select" value={filter} aria-label="Filter preview rows" onChange={(e) => { setFilter(e.target.value as Filter); setPage(0); }}>
          <option value="all">All transactions ({plan.rows.length.toLocaleString()})</option>
          <option value="review">Decisions ({s.needs_review} left)</option>
          <option value="new">New ({s.new_rows.toLocaleString()})</option>
          <option value="matched">Duplicates ({(s.matched_rows + s.repeated_rows).toLocaleString()})</option>
          {differences > 0 && <option value="changed">Different values ({differences})</option>}
          {nearbyCount > 0 && <option value="nearby">Similar amounts ({nearbyCount})</option>}
          <option value="excluded">Excluded ({s.excluded_rows.toLocaleString()})</option>
          <option value="uncategorized">Uncategorized ({s.uncategorized.toLocaleString()})</option>
        </select>
        <select className="select" aria-label="Filter preview accounts" value={account} onChange={(e) => { setAccount(e.target.value); setPage(0); }}>
          <option value="">All accounts</option>
          {plan.accounts.map((a) => <option key={a.name} value={a.name}>{a.name}</option>)}
        </select>
        <input className="input" type="search" aria-label="Search preview" placeholder="Find a merchant, date or category" value={search} onChange={(e) => { setSearch(e.target.value); setPage(0); }} />
      </div>
      {equal.length > 1 && filter === "review" && (
        <div className="migration-note migration-between">
          <span>{equal.length} pairs on this page have the same merchant and amount, with different dates.</span>
          <button className="btn btn-sm" disabled={w.saving || w.checking} onClick={() => resolve(equal, "match")}>Match these {equal.length} pairs</button>
        </div>
      )}
      <div className="migration-row migration-head" aria-hidden="true"><span>Merchant / account</span><span>Category</span><span>Reconciliation</span><span>Amount</span></div>
      {shown.map((row) => (
        <div className="migration-item" key={row.row_index}>
          <div className="migration-row">
            <div>
              <strong>{row.merchant_name}</strong>
              <p>{row.posted_date} · {row.account_name}</p>
            </div>
            <div>
              {row.source_category && row.source_category !== row.category_name && <span className="migration-muted">{row.source_category} → </span>}
              {row.category_name || "Uncategorized"}
              {row.category_reason && <p>{categoryReasons[row.category_reason]}</p>}
            </div>
            <div>
              <span className={"pill-badge tone-" + (row.status === "new" ? "green" : row.status === "review" ? "amber" : "neutral")}>{rowStatus[row.status]}</span>
              <p>{row.resolution === "separate" ? "You chose to keep both" : row.resolution === "match" ? "You confirmed this match" : reasons[row.reason]}</p>
              {row.reason === "exact" && row.matched && !row.resolution && (
                <button type="button" className="migration-link" aria-expanded={compare === row.row_index}
                  onClick={() => setCompare(compare === row.row_index ? null : row.row_index)}>
                  {compare === row.row_index ? "Close comparison" : "Check this match"}
                </button>
              )}
              {row.reason === "unavailable" && <button className="migration-link" disabled={w.saving} onClick={() => changeRow(row, "reset")}>Recheck row</button>}
              {!!row.nearby?.length && filter !== "nearby" && row.reason === "new" && (
                <button className="migration-link" aria-expanded={compare === row.row_index}
                  onClick={() => setCompare(compare === row.row_index ? null : row.row_index)}>
                  {compare === row.row_index ? "Close comparison" : "Compare amounts"}
                </button>
              )}
            </div>
            <div className="migration-amount">
              <MoneyCell cents={row.amount_cents} colorize />
              {!w.input.attach && !["repeated", "excluded"].includes(row.status) && (
                <button className="migration-link" disabled={w.saving} aria-label={"Skip " + row.merchant_name + " on " + row.posted_date} onClick={() => changeRow(row, "omit")}>Skip row</button>
              )}
              {row.reason === "omitted" && <button className="migration-link" disabled={w.saving}
                aria-label={"Include " + row.merchant_name + " on " + row.posted_date} onClick={() => changeRow(row, "reset")}>Include row</button>}
            </div>
          </div>
          {(filter === "nearby" || compare === row.row_index) && row.reason === "new" && row.nearby?.map((option) => (
            <div className="migration-decision" key={option.id}>
              <div>
                <strong>In Hearth · {option.merchant}</strong>
                <p>{option.date} · <MoneyCell cents={option.amount_cents} /> · {option.category || "Uncategorized"}</p>
              </div>
              <button className="btn btn-sm" disabled={w.checking || w.saving} onClick={() => changeRow(row, "pick", option.id)}>Link this entry</button>
            </div>
          ))}
          {row.reason !== "unavailable" && (row.status === "review" || row.resolution || compare === row.row_index || row.reason === "saved_changed") && row.matched && (
            <div className="migration-decision">
              <div>
                <strong>{row.reason === "identical" ? "Earlier CSV row" : "In Hearth"} · {row.matched.merchant}</strong>
                <p>{row.matched.date} · <MoneyCell cents={row.matched.amount_cents} /> · {row.matched.category || "Uncategorized"}</p>
              </div>
              {row.reason === "picked" ? <button className="btn btn-sm" disabled={w.saving} onClick={() => changeRow(row, "reset")}>Undo match</button> : row.reason !== "saved_changed" && <div className="migration-inline" role="group" aria-label={"Decide match for " + row.merchant_name}>
                {row.reason !== "protected_source" && <button className="btn btn-sm" disabled={w.saving}
                  aria-pressed={w.input.resolutions[row.row_index]?.action === "match"} onClick={() => resolve([row], "match")}>
                  {mergeActions[row.reason] ?? "Same transaction"}
                </button>}
                <button className="btn btn-sm" disabled={w.saving} aria-pressed={w.input.resolutions[row.row_index]?.action === "separate"}
                  onClick={() => resolve([row], "separate")}>Keep both</button>
              </div>}
            </div>
          )}
        </div>
      ))}
      {!rows.length && <p>No matching transactions. <button className="migration-link" onClick={() => { setFilter("all"); setAccount(""); setSearch(""); }}>Clear filters</button></p>}
      {pages > 1 && (
        <div className="migration-between migration-pagination">
          <span>{start + 1}–{start + shown.length} of {rows.length.toLocaleString()}</span>
          <div className="migration-inline">
            <button className="btn btn-sm" disabled={!start} onClick={() => setPage(start / pageSize - 1)}>Previous</button>
            <button className="btn btn-sm" disabled={start + shown.length >= rows.length} onClick={() => setPage(start / pageSize + 1)}>Next</button>
          </div>
        </div>
      )}
    </section>
  );
}

export function ReviewStep({ w, plan }: { w: Wizard; plan: MonarchPreview }) {
  const s = plan.summary;
  const linking = Boolean(w.input.attach);
  const privateHistory = plan.accounts.some((a) => a.visibility === "private" && a.target && a.target !== "skip");
  const canSubmit = w.ready && (!plan.warnings.length || w.acknowledged);
  const changes = [
    s.new_rows > 0 && countLabel(s.new_rows, "new transaction"),
    s.updated_rows > 0 && countLabel(s.updated_rows, "update"),
    s.linked_rows > 0 && countLabel(s.linked_rows, "transaction linked", "transactions linked"),
    s.account_links_changed > 0 && countLabel(s.account_links_changed, "account match", "account matches"),
    s.balance_new > 0 && countLabel(s.balance_new, "new balance"),
    s.balance_replaced > 0 && countLabel(s.balance_replaced, "balance correction"),
    s.transfer_pairs > 0 && countLabel(s.transfer_pairs, "transfer pair"),
  ].filter(Boolean).join(" · ");
  const onlyMatching = (s.account_links_changed > 0 || s.linked_rows > 0) && !(s.new_rows || s.updated_rows || s.balance_new || s.balance_replaced || s.transfer_pairs);
  const action = linking ? "Merge accounts" : w.example ? "Commit " + s.new_rows + " New Rows" : onlyMatching ? "Save matches" : "Import history";
  return (
    <>
      <section className="migration-panel">
        <div className="migration-between">
          <h2 tabIndex={-1}>{linking ? "Review account merge" : "Import Preview"}</h2>
          <span className="migration-muted migration-icon-line"><Icon name="shield" /> Nothing saved yet</span>
        </div>
        <Totals data={plan} linking={linking} />
        {linking ? (
          <div className="migration-note warning">
            This moves the history into your bank account and removes the separate manual account. The bank’s current balance and overlapping dates win. You can’t undo this merge.
          </div>
        ) : plan.rows.length > 0 ? (
          <p>{s.matched_rows.toLocaleString()} already in Hearth · {s.repeated_rows.toLocaleString()} repeated in files · {countLabel(s.updated_rows, "existing transaction")} updated. Existing notes stay in place. {w.input.skip_tags ? "Monarch tags are excluded." : ""}</p>
        ) : <p>Balance history only. This import won’t create transactions or change a connected account’s current balance.</p>}
        {(s.notes_added > 0 || s.tags_added > 0) && <p>Adding {[s.notes_added > 0 && countLabel(s.notes_added, "note"), s.tags_added > 0 && countLabel(s.tags_added, "tag assignment")].filter(Boolean).join(" and ")}.</p>}
        {s.marked_reviewed > 0 && <p>{countLabel(s.marked_reviewed, "new transaction")} will be marked as reviewed.</p>}
        {onlyMatching && !linking && <p>No new history to add. Save these matches so Hearth remembers the accounts and transactions on your next import.</p>}
        {!linking && <details className="migration-cutoff">
          <summary>How does Hearth check for duplicates?</summary>
          <p>Hearth remembers your account matches. It checks transaction IDs first, then looks for the same date, signed amount and merchant or statement within each account. You can check exact matches below. Similar entries need your decision.</p>
          <p>Hearth fills missing balance dates. A saved bank or manual balance wins when amounts disagree. Importing never changes a bank connection or starts a new sync.</p>
        </details>}
        {s.balance_replaced > 0 && <p className="migration-warning">{countLabel(s.balance_replaced, "previously imported balance")} will be replaced. You can’t undo these changes.</p>}
        {plan.created_categories.length > 0 && <details className="migration-cutoff" open={privateHistory}>
          <summary>{countLabel(plan.created_categories.length, "new category", "new categories")}</summary>
          <p>{plan.created_categories.join(", ")}</p>
        </details>}
        {plan.created_tags.length > 0 && <details className="migration-cutoff" open={privateHistory}>
          <summary>{countLabel(plan.created_tags.length, "new tag")}</summary>
          <p>{plan.created_tags.join(", ")}</p>
        </details>}
        {plan.blockers.length > 0 && <div role="alert" className="migration-note warning">{plan.blockers.join(" ")}</div>}
        {plan.warnings.length > 0 && <>
          <Diagnostics plan={plan} expanded />
          <label className="migration-check"><input type="checkbox" name="accept-warnings" checked={w.acknowledged} disabled={w.saving} onChange={(e) => w.setAcknowledged(e.target.checked)} />I’ve reviewed the warnings and want to continue.</label>
        </>}
      </section>
      <AccountTotals w={w} plan={plan} />
      {plan.rows.length > 0 && <Transactions w={w} plan={plan} />}
      <footer className="migration-actions migration-sticky">
        <button className="btn btn-ghost" disabled={w.saving}
          onClick={linking ? w.resumeFiles : () => w.setStep(plan.rows.some((row) => row.status !== "excluded") ? "categories" : "accounts")}>{linking ? "Cancel merge" : "Back"}</button>
        <span role="status">{w.saving ? "Saving history to your vault…" : w.checking ? "Rechecking choices…" :
          w.stale ? "Refresh your preview first" : s.needs_review ? countLabel(s.needs_review, "decision") + " left" :
          w.noChanges ? (s.excluded_rows || s.balance_excluded ? "No changes in the selected history" : "Everything is already up to date") : plan.warnings.length && !w.acknowledged ? "Review warnings first" :
          linking ? "One connected account will remain" : changes}</span>
        {w.previewOnly ? <button className="btn btn-primary" onClick={w.reset}>Use my files</button> : w.noChanges && !s.needs_review && !linking
          ? <button className="btn" onClick={w.reset}>Import Another File</button>
          : <button className="btn btn-primary" disabled={!canSubmit} onClick={() => void w.commit()}>
            {w.saving ? "Saving…" : action}
          </button>}
      </footer>
    </>
  );
}

export function SuccessStep({ w, receipt, connect }: { w: Wizard; receipt: MonarchReceipt; connect: () => void }) {
  const { navigateToTransactions, navigateToAccounts, setRoute, pendingNetWorthHistory, pendingConnectionHealth, currentUser } = useApp();
  const s = receipt.summary;
  const minutes = w.sync?.interval_minutes ?? 0;
  const period = minutes === 1440 ? "daily" : minutes === 60 ? "hourly" : minutes % 60 === 0 ? "every " + (minutes / 60) + " hours" : "every " + minutes + " minutes";
  const assetCount = new Set(w.preview?.accounts.filter((a) => a.asset_kind && a.target && a.target !== "skip"
    && (a.transactions > a.excluded_rows || (a.balances > 0 && !a.skip_balances))).map((a) => a.target === "new" ? "source:" + a.name : a.target)).size;
  const manualCount = Math.max(0, s.manual_accounts - assetCount);
  const providers = w.preview?.accounts.map((a) => w.options.accounts.find((acct) => acct.id === a.target)?.connection_id);
  const unhealthy = w.connections.filter((c) => providers?.includes(c.id) && c.status !== "healthy");
  return (
    <>
      <section className="migration-panel">
        <div className="migration-icon-line">
          <span className="migration-tile success"><Icon name="check" size={22} /></span>
          <div>
            <h2 tabIndex={-1}>{w.linked ? "History linked" : "Import Committed"}</h2>
            <p>{w.linked ? "Your bank account now holds the combined history. The manual account has been removed." : s.new_rows + s.matched_rows + s.repeated_rows > 0 ? countLabel(s.new_rows, "new transaction") + " · " + s.updated_rows.toLocaleString() + " updated · " + countLabel(s.matched_rows + s.repeated_rows, "duplicate") + " skipped" : "Your balance history is ready to view."}</p>
          </div>
        </div>
        <Totals data={receipt} linking={w.linked} />
        <p>{[s.recategorized > 0 && s.recategorized.toLocaleString() + " recategorized", s.marked_reviewed > 0 && s.marked_reviewed.toLocaleString() + " marked as reviewed", receipt.created_categories.length > 0 && countLabel(receipt.created_categories.length, "category", "categories") + " created", s.transfer_pairs > 0 && countLabel(s.transfer_pairs, "transfer pair"), s.invalid_rows > 0 && countLabel(s.invalid_rows, "invalid row") + " skipped"].filter(Boolean).join(" · ")}</p>
        <div className="migration-actions">
          {w.resume && <button className="btn btn-primary" onClick={w.resumeFiles}>Continue importing files</button>}
          {s.uncategorized > 0 && <button className="btn btn-primary" onClick={() => navigateToTransactions("is:monarch is:uncategorized", "all")}>Review uncategorized</button>}
          {s.new_rows + s.matched_rows > 0 && <button className={"btn" + (!s.uncategorized ? " btn-primary" : "")} onClick={() => navigateToTransactions("is:monarch", "all")}>View Transactions <Icon name="chevron-right" /></button>}
          {s.balance_new + s.balance_duplicates + s.balance_conflicts > 0 && <button className="btn" onClick={() => { pendingNetWorthHistory.current = true; setRoute("reports"); }}>View net worth</button>}
          {assetCount > 0 && <button className="btn btn-primary" onClick={() => navigateToAccounts("property")}>Manage assets <Icon name="chevron-right" /></button>}
          {!w.resume && <button className="btn btn-ghost" onClick={w.reset}>Import Another File</button>}
        </div>
      </section>
      <section className="migration-panel">
        <div className="migration-between">
          <div>
            <h3>Going forward</h3>
            {s.connected_accounts > 0 && <p>{countLabel(s.connected_accounts, "connected account")} · {w.localOnly ? "Local-only mode pauses bank sync." : !w.sync || w.localOnly === null ? "Check your sync schedule in Accounts." : w.sync.enabled ? "Auto-sync runs " + period + "." : currentUser?.role === "admin" ? "Auto-sync is off. Choose a schedule or sync manually in Accounts." : "Auto-sync is off. A household admin can turn it on."}</p>}
            {unhealthy.length > 0 && <p className="migration-warning">Check the connection for {unhealthy.map((c) => c.display_name).join(", ")} in Accounts.</p>}
            {assetCount > 0 && <p>{countLabel(assetCount, "asset")} with dated history. Open Property &amp; vehicles to link a loan or update a value.</p>}
            {manualCount > 0 && <p>{countLabel(manualCount, "manual account")} without a live feed. Connect active accounts and compare eligible imports before merging. Closed accounts can stay manual.</p>}
          </div>
          <button type="button" className="btn" onClick={() => {
            pendingConnectionHealth.current = s.connected_accounts > 0;
            navigateToAccounts();
          }}>{s.connected_accounts ? "Manage bank sync" : "Manage accounts"}</button>
        </div>
      </section>
      {!w.resume && <LinkHistory w={w} connect={connect} />}
    </>
  );
}
