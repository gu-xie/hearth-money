import { useState } from "react";
import { assetLabels } from "../../contracts/assets";
import type { MonarchPreview, MonarchReceipt } from "../../contracts/monarch";
import { useApp } from "../../state/AppContext";
import { Icon } from "../shared/Icon";
import { MoneyCell } from "../shared/MoneyCell";
import { accountLabel, countLabel, Diagnostics, LinkHistory } from "./shared";
import { buildCanonicalAccountLookup, resolveDestinationRoot } from "./accountReview";
import type { Wizard } from "./useMonarch";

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
    const existing = Object.hasOwn(w.input.mappings, name) ? w.input.mappings[name] : undefined;
    const choice = { ...existing, target, replace_imported_balances: checked };
    w.edit({ mappings: { ...w.input.mappings, [name]: choice } });
  };
  return (
    <section className="migration-panel">
      <div className="migration-between">
        <h3>Where your history will go</h3>
        {!w.input.attach && <button className="migration-link" disabled={w.saving} onClick={() => w.setStep("accounts")}>Edit accounts</button>}
      </div>
      {(() => {
        const accountMap = new Map(plan.accounts.map((item) => [item.name, item]));
        const optionAccountsById = new Map(w.options.accounts.map((item) => [item.id, item]));
        const byKey = buildCanonicalAccountLookup(plan.accounts, w.input.mappings);
        return plan.accounts.map((a) => {
          const target = a.target ? optionAccountsById.get(a.target) : undefined;
          const skip = a.target === "skip" || (a.transactions === a.excluded_rows && (!a.balances || a.skip_balances));
          const combined = a.target?.startsWith("source:")
            ? resolveDestinationRoot(a.name, accountMap, w.input.mappings, byKey)
            : "";
          return (
            <div key={a.name} className="migration-destination-total">
              <div>
                <strong>{a.name}</strong>
                <p>{skip ? "Skipped" : target ? "→ " + accountLabel(target, a.visibility) + " · " + (a.visibility === "private" ? "Only me" : "Household") : combined ? "→ " + combined + " · Combined history" : (a.asset_kind ? "New · " + assetLabels[a.asset_kind] : "New manual account") + " · " + (a.visibility === "private" ? "Only me" : "Household")}</p>
              </div>
              <div>{a.from}{a.to !== a.from && " – " + a.to}
                {!skip && <p>{[a.transactions ? a.new_rows.toLocaleString() + (w.input.attach ? " moved" : " new") + " · " + a.matched_rows.toLocaleString() + " matched" : "",
                  a.balances ? countLabel(a.balance_new, "balance") + " added" : ""].filter(Boolean).join(" · ")}</p>}
              </div>
              <div>{!skip && a.current_after !== null && <><MoneyCell cents={a.current_after} /><p>{a.closed_on ? "Closed on " + a.closed_on : target?.connection_id ? "Bank balance kept" : "Balance after import"}</p></>}</div>
            </div>
          );
        });
      })()}
      {conflicts.length > 0 && (
        <details className="migration-note warning">
          <summary>{countLabel(conflicts.length, "conflicting balance")} · {s.balance_replaced ? s.balance_replaced + " will be corrected" : "Keeping the existing value"}</summary>
          <p>Hearth fills missing dates. Saved balances take priority. If files disagree on a new date, the first row wins.</p>
          {!w.input.attach && [...correctable].map((name) => (
            <label key={name} className="migration-check">
              <input type="checkbox" disabled={w.saving} checked={Object.hasOwn(w.input.mappings, name) && !!w.input.mappings[name]?.replace_imported_balances} onChange={(e) => replace(name, e.target.checked)} />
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

export function ReviewStep({ w, plan }: { w: Wizard; plan: MonarchPreview }) {
  const s = plan.summary;
  const linking = Boolean(w.input.attach);
  const sessionTag = w.input.session_tag?.trim() || "";
  const privateHistory = plan.accounts.some((a) => a.visibility === "private" && a.target && a.target !== "skip");
  const decisions = plan.rows.filter((row) => row.resolution || row.reason === "omitted").length;
  const nearby = plan.rows.filter((row) => row.nearby?.length).length;
  const changed = plan.rows.filter((row) => row.reason === "saved_changed").length;
  const view = (filter: "all" | "decided" | "nearby" | "changed") => {
    w.setQueue({ filter, account: "", search: "", row: null });
    w.setStep("transactions");
  };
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
          <span className="migration-muted migration-icon-line"><Icon name="shield" /> No ledger changes yet</span>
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
        {w.options.session_tags === true && sessionTag && <p><span className="pill-badge tone-neutral">Session tag: {sessionTag}</span></p>}
        {s.marked_reviewed > 0 && <p>{countLabel(s.marked_reviewed, "new transaction")} will be marked as reviewed.</p>}
        {onlyMatching && !linking && <p>No new history to add. Save these matches so Hearth remembers the accounts and transactions on your next import.</p>}
        {!linking && <details className="migration-cutoff">
          <summary>How does Hearth check for duplicates?</summary>
          <p>Hearth remembers your account matches. It checks transaction IDs first, then looks for the same date, signed amount and merchant or statement within each account. You can check exact matches in Transactions. Similar entries need your decision.</p>
          <p>Hearth fills missing balance dates. A saved bank or manual balance wins when amounts disagree. Importing never changes a bank connection or starts a new sync.</p>
        </details>}
        {s.balance_replaced > 0 && <p className="migration-warning">{countLabel(s.balance_replaced, "previously imported balance")} will be replaced. {w.options.saved_imports && !linking
          ? "You can reverse this by purging this import while no later changes depend on it."
          : "You can’t undo these changes."}</p>}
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
      {plan.rows.length > 0 && <section className="migration-panel transaction-summary">
        <div className="migration-between">
          <div>
            <h3>Transactions</h3>
            <p>{s.recategorized.toLocaleString()} recategorized · {s.uncategorized.toLocaleString()} uncategorized · {countLabel(s.transfer_pairs, "transfer pair")}</p>
          </div>
          {!linking && <button className="migration-link" disabled={w.saving} onClick={() => w.setStep("categories")}>Edit categories</button>}
          {!!decisions && <button className="migration-link" disabled={w.saving} onClick={() => view("decided")}>Edit {countLabel(decisions, "decision")}</button>}
          <button className="btn btn-sm" disabled={w.saving} onClick={() => view("all")}>View transactions <Icon name="chevron-right" size={14} /></button>
        </div>
        {changed > 0 && <div className="migration-note migration-between">
          <span>{countLabel(changed, "linked transaction")} with a different amount or posting date. Hearth keeps the ledger values.</span>
          <button className="btn btn-sm" disabled={w.saving} onClick={() => view("changed")}>Compare values</button>
        </div>}
        {nearby > 0 && <div className="migration-note migration-between">
          <span>{countLabel(nearby, "entry", "entries")} with the same amount as a ledger entry within a week. Different names stay separate unless you link them.</span>
          <button className="btn btn-sm" disabled={w.saving} onClick={() => view("nearby")}>Compare amounts</button>
        </div>}
      </section>}
      <AccountTotals w={w} plan={plan} />
      <footer className="migration-actions migration-sticky">
        <button className="btn btn-ghost" disabled={w.saving}
          onClick={linking ? w.resumeFiles : () => w.setStep(w.queue && plan.rows.length ? "transactions" : plan.rows.some((row) => row.status !== "excluded") ? "categories" : "accounts")}>{linking ? "Cancel merge" : "Back"}</button>
        <span role="status">{w.saving ? "Saving history to your vault…" : w.checking ? "Rechecking choices…" :
          w.stale ? "Refresh your preview first" : s.needs_review ? countLabel(s.needs_review, "decision") + " left" :
          w.noChanges ? (s.excluded_rows || s.balance_excluded ? "No changes in the selected history" : "Everything is already up to date") :
          w.draft.enabled && w.draft.error
            ? (w.draft.stamp ? "Resolve the save issue before importing." : "Resolve the save issue or continue without saving a draft before importing.")
            :
          w.draft.enabled && (w.draft.pending || w.draft.dirty) ? "Waiting for draft to finish saving…" :
          plan.warnings.length && !w.acknowledged ? "Review warnings first" :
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

function quoteTag(value: string): string {
  return /[\s"'()\\]/u.test(value) ? `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : value;
}

export function SuccessStep({ w, receipt, connect }: { w: Wizard; receipt: MonarchReceipt; connect: () => void }) {
  const { navigateToTransactions, navigateToAccounts, setRoute, pendingNetWorthHistory, pendingConnectionHealth, currentUser } = useApp();
  const s = receipt.summary;
  const sessionTag = receipt.session_tag?.trim() || "";
  const sessionTagId = receipt.session_tag_id?.trim() || "";
  const tagFilter = sessionTagId
    ? `tag_id:${sessionTagId}`
    : sessionTag
      ? `tag:${quoteTag(sessionTag)}`
      : "";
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
        {w.options.saved_imports && !w.linked && <div className="migration-note migration-between">
          <span>Need to fix something? Review this import and check whether it can be safely reversed.</span>
          <button className="btn btn-sm" onClick={w.reset}>Manage imports</button>
        </div>}
        <p>{[s.recategorized > 0 && s.recategorized.toLocaleString() + " recategorized", s.marked_reviewed > 0 && s.marked_reviewed.toLocaleString() + " marked as reviewed", receipt.created_categories.length > 0 && countLabel(receipt.created_categories.length, "category", "categories") + " created", s.transfer_pairs > 0 && countLabel(s.transfer_pairs, "transfer pair"), s.invalid_rows > 0 && countLabel(s.invalid_rows, "invalid row") + " skipped"].filter(Boolean).join(" · ")}</p>
        <div className="migration-actions">
          {w.resume && <button className="btn btn-primary" onClick={w.resumeFiles}>Continue importing files</button>}
          {tagFilter && <button className="btn btn-primary" onClick={() => navigateToTransactions(tagFilter, "all")}>{sessionTagId ? "View this batch" : "View tagged transactions"} <Icon name="chevron-right" /></button>}
          {s.uncategorized > 0 && <button className={"btn" + (!tagFilter ? " btn-primary" : "")} onClick={() => navigateToTransactions("is:monarch is:uncategorized", "all")}>Review uncategorized</button>}
          {s.new_rows + s.matched_rows > 0 && <button className={"btn" + (!s.uncategorized && !tagFilter ? " btn-primary" : "")} onClick={() => navigateToTransactions("is:monarch", "all")}>View Transactions <Icon name="chevron-right" /></button>}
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
