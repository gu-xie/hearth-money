import { useEffect, useRef, useState } from "react";
import { api } from "../../contracts/api";
import type { ImportHistoryItem, PurgePreview } from "../../contracts/monarch";
import { useApp } from "../../state/AppContext";
import { invalidateCache, withSuppressedSseEcho } from "../../state/dataCache";
import { Icon } from "../shared/Icon";
import { countLabel } from "./shared";
import type { Wizard } from "./useMonarch";

export function DraftBar({ w }: { w: Wizard }) {
  const d = w.draft;
  const [leaving, setLeaving] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState("");
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const alive = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  useEffect(() => {
    if (!d.error) { setConfirmDiscard(false); setReloadError(""); }
  }, [d.error]);
  const disabled = w.saving || w.checking || w.stale || d.pending || leaving || reloading || !w.preview;
  async function leave() {
    setLeaving(true);
    if (await d.save()) w.reset();
    if (alive.current) setLeaving(false);
  }
  async function reloadNewest() {
    const id = d.stamp?.id;
    if (!id || reloading || w.saving) return;
    setReloading(true);
    setReloadError("");
    try {
      const [saved, fresh] = await Promise.all([api.openMonarchDraft(id), api.getMonarchOptions()]);
      if (alive.current) w.openDraft(saved, fresh);
    } catch (err) {
      if (alive.current) setReloadError(err instanceof Error ? err.message : "Unable to reload the newest draft.");
    } finally {
      if (alive.current) setReloading(false);
    }
  }
  if (!d.enabled) {
    if (!w.draftOptOut) return null;
    return <div className="migration-between draft-bar">
      <span className="migration-icon-line" role="status">
        <Icon name="alert" />
        Continuing without saving a draft. Keep this tab open until you finish importing.
      </span>
    </div>;
  }
  const statusText = d.error || (
    w.stale && !w.checking && d.stamp ? "Your last saved draft is safe. Refresh the preview to save these changes."
      : d.pending ? "Saving progress…"
        : w.checking ? "Checking changes…"
          : d.dirty ? "Unsaved changes · Autosave pending"
            : d.stamp ? "Saved privately in your vault · Autosave on"
              : "Save your files and choices privately in this vault to resume later."
  );
  return <div className="migration-between draft-bar">
    <span className="migration-icon-line" role={d.error ? "alert" : "status"}>
      <Icon name={d.error ? "alert" : d.stamp && !d.dirty && !w.checking ? "check" : "lock"} />
      {statusText}
    </span>
    <div className="migration-inline">
      {d.error && d.stamp?.id && !confirmDiscard && (
        <button type="button" className="btn btn-sm" disabled={reloading || w.saving} onClick={() => void reloadNewest()}>
          {reloading ? "Reloading…" : "Reload newest"}
        </button>
      )}
      {d.error && !confirmDiscard && (
        <button type="button" className="btn btn-sm" disabled={disabled} onClick={() => void d.save(true)}>Save as a copy</button>
      )}
      {!d.conflict && (!d.stamp || d.error) && !confirmDiscard && (
        <button type="button" className="btn btn-sm" disabled={disabled} onClick={() => void d.save()}>
          {d.error ? "Retry save" : "Save progress"}
        </button>
      )}
      {!d.stamp && d.error && !confirmDiscard && (
        <button type="button" className="btn btn-sm" disabled={w.saving} onClick={w.continueWithoutDraft}>
          Continue without saving draft
        </button>
      )}
      {d.error && !confirmDiscard && (
        <button type="button" className="btn btn-sm btn-ghost" disabled={reloading || w.saving} onClick={() => setConfirmDiscard(true)}>
          Discard &amp; exit
        </button>
      )}
      {d.error && confirmDiscard && (
        <>
          <span className="migration-warning">Discard unsaved edits?</span>
          <button type="button" className="btn btn-sm" onClick={() => setConfirmDiscard(false)}>Keep editing</button>
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => { setConfirmDiscard(false); w.reset(); }}>Confirm discard</button>
        </>
      )}
      {!d.error && <button type="button" className="migration-link" disabled={disabled} onClick={() => void leave()}>
        {d.stamp && !d.dirty ? "Exit to imports" : "Save & exit"} <Icon name="chevron-right" size={13} />
      </button>}
    </div>
    {reloadError && <p role="alert" className="migration-warning">{reloadError}</p>}
  </div>;
}

type Item = ImportHistoryItem;
type Action = { item: Item; mode: "forget" | "purge" };
const message = (err: unknown) => err instanceof Error ? err.message : "Unable to reach the vault. Try again.";
const steps = { files: "Files", accounts: "Accounts", categories: "Categories", transactions: "Transactions", review: "Final review" };

function draftProgressText(item: ImportHistoryItem): string {
  const parts: string[] = [];
  if (item.step) parts.push(steps[item.step]);
  if (typeof item.accounts_total === "number" && item.accounts_total > 0 && typeof item.accounts_reviewed === "number") {
    const counts = item.accounts_reviewed + " of " + item.accounts_total;
    parts.push(item.step === "accounts" ? counts + " reviewed" : counts + " accounts");
  }
  if (item.remaining) parts.push(countLabel(item.remaining, "decision") + " left");
  else if (parts.length <= 1) parts.push("Ready to resume");
  return parts.join(" · ");
}

export function SavedImports({ w }: { w: Wizard }) {
  const [items, setItems] = useState<Item[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [action, setAction] = useState<Action>();
  const [showAll, setShowAll] = useState(false);
  const alive = useRef(false);
  const { pushToast, triggerRefresh } = useApp();

  useEffect(() => {
    alive.current = true;
    let cancelled = false;
    void api.getMonarchHistory().then((data) => { if (!cancelled) setItems(data); })
      .catch((err) => { if (!cancelled) setError(message(err)); });
    return () => { cancelled = true; alive.current = false; };
  }, [refresh]);
  const reload = () => { setError(""); setRefresh((n) => n + 1); };
  const open = async (id: string) => {
    setOpeningId(id);
    setError("");
    try {
      const [saved, fresh] = await Promise.all([api.openMonarchDraft(id), api.getMonarchOptions()]);
      if (alive.current) w.openDraft(saved, fresh);
    } catch (err) { if (alive.current) setError(message(err)); }
    finally { if (alive.current) setOpeningId(null); }
  };

  const drafts = items.filter((item) => !item.summary);
  const completed = items.filter((item) => item.summary);
  const visible = showAll ? [...drafts, ...completed] : [...drafts.slice(0, 3), ...completed.slice(0, drafts.length ? 1 : 3)];
  if (!items.length && !error) return null;
  return <section className="migration-panel saved-imports">
    <div className="migration-between">
      <h2 tabIndex={-1}>Your imports</h2>
      <span className="migration-icon-line migration-muted"><Icon name="lock" size={13} /> Only you can see saved files</span>
    </div>
    {error && <div role="alert" className="migration-note danger migration-between">{error}
      <button className="btn btn-sm" onClick={reload}>Refresh list</button></div>}
    {visible.map((item) => {
      const s = item.summary;
      const isOpening = openingId === item.id;
      const disabled = openingId !== null || w.checking || !w.isWritable;
      return <div key={item.id} className="migration-between saved-import">
        <div>
          <span className={"pill-badge tone-" + (s ? "neutral" : "green")}>{s ? "Imported" : "Draft"}</span>
          <strong>{item.name}{item.file_count > 1 && " +" + (item.file_count - 1)}</strong>
          <p>{new Date(item.updated_at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" })} · {s
            ? [countLabel(s.new_rows, "new transaction"), countLabel(s.matched_rows, "match", "matches"), countLabel(s.balance_new, "balance")].join(" · ")
            : draftProgressText(item)}</p>
        </div>
        <div className="migration-inline">
          {item.saved && <button className={"btn btn-sm" + (!s ? " btn-primary" : "")} disabled={disabled} onClick={() => void open(item.id)}>
            {isOpening ? "Opening…" : s ? "Reopen for cleanup" : "Resume draft"}
          </button>}
          {item.saved && <button className="btn btn-sm btn-ghost" disabled={disabled} onClick={() => setAction({ item, mode: "forget" })}>{s ? "Remove files" : "Delete draft"}</button>}
          {s && <button className="btn btn-sm btn-ghost purge-link" disabled={disabled} onClick={() => setAction({ item, mode: "purge" })}>
            <Icon name="undo" size={13} /> Review purge
          </button>}
        </div>
      </div>;
    })}
    {(showAll || visible.length < items.length) && <button className="migration-link" onClick={() => setShowAll(!showAll)}>
      {showAll ? "Show fewer imports" : "Show all " + items.length + " imports"}
    </button>}
    {action && <HistoryDialog {...action} close={() => setAction(undefined)} done={(redo) => {
      setAction(undefined);
      if (action.mode === "purge") {
        invalidateCache();
        triggerRefresh();
        if (!redo) void w.refreshOptions();
        pushToast(redo ? "Import reversed. Review your choices before importing again." : "Import reversed.");
      } else pushToast(action.item.summary ? "Saved files removed. Your ledger is unchanged." : "Draft deleted.");
      reload();
      if (redo) void open(action.item.id);
    }} />}
  </section>;
}

const effects: Record<string, string> = {
  transactions: "Transactions", account_balances: "Dated balances", accounts: "Accounts",
  categories: "Categories", tags: "Tags", transaction_tags: "Tag assignments",
  monarch_account_links: "Account matches", monarch_transaction_links: "Transaction matches",
  monarch_pending_history: "Pending matches", monarch_manual_accounts: "Manual account links",
};

function HistoryDialog({ item, mode, close, done }: Action & { close: () => void; done: (redo: boolean) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [preview, setPreview] = useState<PurgePreview>();
  const [keep, setKeep] = useState(item.saved);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const purge = mode === "purge";
  const action = purge ? keep ? "Purge & redo" : "Purge import" : item.summary ? "Remove files" : "Delete draft";
  useEffect(() => {
    let live = true;
    const el = dialog.current!;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (el.showModal) el.showModal();
    else {
      el.setAttribute("open", "");
      heading.current?.focus({ preventScroll: true });
    }
    if (purge) void api.previewMonarchPurge(item).then((p) => { if (live) setPreview(p); })
      .catch((err) => { if (live) setError(message(err)); });
    return () => {
      live = false;
      el.close?.();
      previousFocus?.focus?.();
    };
  }, [item, purge]);
  const blocked = !preview || preview.blockers.length > 0;
  const run = async () => {
    if (busy || error || (purge && (blocked || !confirmed))) return;
    setBusy(true);
    try {
      if (purge && preview) {
        const res = await withSuppressedSseEcho("import_completed", () =>
          api.purgeMonarch(item, preview.revision, keep),
        );
        done(res.redo);
      } else { await api.forgetMonarchDraft(item); done(false); }
    } catch (err) { setBusy(false); setError(message(err)); }
  };
  return <dialog ref={dialog} className="migration-panel history-dialog" aria-labelledby="history-action-title"
    onCancel={(event) => { event.preventDefault(); if (!busy) close(); }}
    onKeyDown={(event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (!busy) close();
      }
    }}>
    <h2 id="history-action-title" ref={heading} tabIndex={-1}>{purge ? "Review import purge" : action + "?"}</h2>
    <p>{item.name} · {new Date(item.updated_at).toLocaleString()}</p>
    {error ? <div role="alert" className="migration-note danger">{error}</div> : !purge ? (
      <p>{item.summary ? "Remove the original files and saved choices. You can still purge this import, but you’ll need the files to redo it." : "Delete the saved files and decisions in this draft. This can’t be undone."} Your ledger won’t change.</p>
    ) : !preview ? <p role="status">Checking for later edits and linked records…</p> : blocked ? (
      <div role="alert" className="migration-note warning">{preview.blockers.join(" ")} No changes were made.</div>
    ) : <>
      <p>Hearth will remove additions from this import and restore the previous values of entries it updated. Other imports and bank connections stay in place.</p>
      <table aria-label="Purge effects"><thead><tr><th>History</th><th>Remove</th><th>Restore</th></tr></thead>
        <tbody>{Object.entries(effects).map(([key, label]) => {
          const counts = preview.effects[key];
          return counts && <tr key={key}><td>{label}</td><td>{counts[0].toLocaleString()}</td><td>{counts[1].toLocaleString()}</td></tr>;
        })}</tbody>
      </table>
      {item.saved && <label className="migration-check"><input type="checkbox" checked={keep} disabled={busy} onChange={(event) => { setKeep(event.target.checked); setConfirmed(false); }} />
        Keep the files and decisions as a private draft to redo this import</label>}
      <label className="migration-check"><input type="checkbox" checked={confirmed} disabled={busy} onChange={(event) => setConfirmed(event.target.checked)} />
        I understand this changes the ledger{!keep && (item.saved ? " and deletes the saved files" : " and I’ll need the original files to redo it")}.</label>
    </>}
    <div className="migration-actions">
      <button className="btn" disabled={busy} onClick={close}>{error || (preview && blocked) ? "Close" : "Cancel"}</button>
      {!error && (!purge || !blocked) && <button className="btn danger-action" disabled={busy || (purge && !confirmed)} onClick={() => void run()}>
        {busy ? "Working…" : action}
      </button>}
    </div>
  </dialog>;
}
