import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, ApiError } from "../../contracts/api";
import {
  assetCents, assetKindOf, assetLabels, assetProvider, assetReference, assetSource, sameAssetName,
  type AssetDetails, type AssetEstimate, type AssetIndex, type AssetSave,
} from "../../contracts/assets";
import type { Account, AssetKind } from "../../contracts/types";
import { useApp } from "../../state/AppContext";
import { Icon } from "../shared/Icon";
import { MoneyCell } from "../shared/MoneyCell";
import { AssetIcon } from "./AssetSection";
import { AssetLookup } from "./AssetLookup";

interface Props {
  target: Account | "new";
  accounts: Account[];
  openExisting: (account: Account) => void;
  close: () => void;
  saved: (account: Account) => void;
}

const dollars = (cents: number) => (cents / 100).toFixed(2);
// Match the user's calendar day in the Americas. The vault caps dated
// balances at today's UTC day, including clients ahead of UTC.
function defaultDate() {
  const now = new Date();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000);
  return (local < now ? local : now).toISOString().slice(0, 10);
}
const kinds = Object.keys(assetLabels) as AssetKind[];
const examples: Record<AssetKind, string> = {
  real_estate: "Primary residence", vehicle: "Family car", valuable: "Watch collection", other_asset: "Equipment",
};

export function AssetDialog({ target, close, ...rest }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [data, setData] = useState<{ index: AssetIndex; details: AssetDetails | null } | null>(null);
  const [error, setError] = useState("");
  const { currentUser, isWritable } = useApp();
  const id = target === "new" ? null : target.id;
  const readOnly = !isWritable || (data?.details && data.details.account.owner_user_id !== currentUser?.id);
  const title = readOnly ? "Value history" : !id ? "Add asset" : target !== "new" && !assetKindOf(target) ? "Track as an asset" : "Edit asset";
  useEffect(() => {
    const el = dialog.current!;
    if (el.showModal) el.showModal();
    else el.setAttribute("open", "");
    return () => el.close?.();
  }, []);
  useEffect(() => {
    let live = true;
    Promise.all([api.getAssets(), id ? api.getAsset(id) : null]).then(([index, details]) => {
      if (live) setData({ index, details });
    }).catch((err) => {
      if (live) setError(err instanceof ApiError && err.status === 404 ? "Update your Hearth Vault to manage assets, then reopen this window."
        : err instanceof Error ? err.message : "Could not load asset history.");
    });
    return () => { live = false; };
  }, [id]);

  return (
    <dialog ref={dialog} className="asset-dialog" aria-labelledby="asset-dialog-title" onCancel={(e) => { e.preventDefault(); if (!busy) close(); }}>
      <div className="asset-window">
        <header className="asset-row">
          <div><h2 id="asset-dialog-title">{title}</h2>
            <p>{readOnly ? "Shared by its owner" : id ? "New values keep earlier dates in your history." : "Track what you own alongside your bank accounts."}</p>
          </div>
          <button type="button" className="btn btn-ghost btn-icon" disabled={busy} aria-label="Close asset window" onClick={close}><Icon name="x" size={17} /></button>
        </header>
        {error ? <p role="alert" className="asset-warning">{error}</p> : !data ? <p role="status">Loading asset details…</p>
          : readOnly && data.details ? <div className="asset-body"><h3>{data.details.account.name}</h3><ValueHistory details={data.details} /></div>
          : <AssetForm {...rest} {...data} close={close} busy={busy} setBusy={setBusy} />}
      </div>
    </dialog>
  );
}

function ValueHistory({ details, choose }: { details: AssetDetails; choose?: (row: AssetDetails["history"][number]) => void }) {
  const { history } = details;
  const [limit, setLimit] = useState(12);
  return <>
    <div className="asset-current">
      <span>Current value<strong><MoneyCell cents={details.account.current_balance_cents} /></strong></span>
      {history.length > 1 && <span>Since {history.at(-1)!.as_of_date}
        <strong><MoneyCell cents={history[0].value_cents - history.at(-1)!.value_cents} showSign colorize /></strong>
      </span>}
    </div>
    {!!history.length && <details className="asset-history" open={!choose}>
      <summary>Value history ({history.length})</summary>
      <div className="asset-history-list">
        {history.slice(0, limit).map((row) => <div className="asset-history-item" key={row.as_of_date}>
          <span>{row.as_of_date}<small>{assetSource(row.source)}</small></span>
          <MoneyCell cents={row.value_cents} />
          {choose && <button type="button" className="btn btn-ghost btn-icon" onClick={() => choose(row)} aria-label={"Correct value for " + row.as_of_date}><Icon name="edit" size={14} /></button>}
        </div>)}
        {limit < history.length && <button type="button" className="btn btn-sm" onClick={() => setLimit(limit + 50)}>Show earlier dates</button>}
      </div>
    </details>}
  </>;
}

interface FormProps extends Omit<Props, "target"> {
  details: AssetDetails | null;
  index: AssetIndex;
  busy: boolean;
  setBusy: (busy: boolean) => void;
}

function AssetForm({ accounts, details, index, busy, setBusy, close, saved, openExisting }: FormProps) {
  const { currentUser } = useApp();
  const existing = details?.account;
  const valueField = useRef<HTMLInputElement>(null);
  const [kind, setKind] = useState<AssetKind>(existing ? assetKindOf(existing) ?? "other_asset" : "real_estate");
  const [name, setName] = useState(existing?.name ?? "");
  const [visibility, setVisibility] = useState(existing?.visibility ?? "shared");
  const [loanId, setLoanId] = useState(details?.loan_id ?? "");
  const [access, setAccess] = useState(index.access);
  const [reference, setReference] = useState(details?.reference ?? "");
  const [value, setValue] = useState("");
  const [estimate, setEstimate] = useState<AssetEstimate | null>(null);
  const [date, setDate] = useState(defaultDate);
  const [replace, setReplace] = useState(false);
  const [separate, setSeparate] = useState(false);
  const sameName = !existing && name.trim() ? accounts.find((a) => sameAssetName(a, name)) : null;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const provider = assetProvider(kind);
  const ref = provider ? assetReference(provider, reference) : null;
  const cents = assetCents(value);
  const today = new Date().toISOString().slice(0, 10);
  const previous = details?.history.find((row) => row.as_of_date === date);
  const replaceNeeded = previous && cents !== null && previous.value_cents !== cents;
  const older = details?.history[0] && date && date < details.history[0].as_of_date;
  const current = older || cents === null ? existing?.current_balance_cents : cents;
  const loans = accounts.filter((a) => ["loan", "mortgage"].includes(a.account_type)
    && a.currency === "USD" && a.visibility === visibility && !a.is_hidden
    && !index.assets.some((x) => x.loan_id === a.id && x.account_id !== existing?.id));
  const loan = loans.find((a) => a.id === loanId);
  const unchanged = existing && existing.name === name.trim() && existing.visibility === visibility
    && assetKindOf(existing) === kind && (details.loan_id ?? "") === loanId && ref === details.reference
    && (!value.trim() || cents === previous?.value_cents);
  const setIdentifier = (text: string) => {
    setReference(text);
    if (estimate) { setValue(""); setEstimate(null); }
    setReplace(false);
  };
  const fill = (entry: AssetDetails["history"][number] | AssetEstimate) => {
    setEstimate("provider" in entry ? entry : null);
    setValue(dollars(entry.value_cents));
    setDate(entry.as_of_date);
    setReplace(false);
    requestAnimationFrame(() => valueField.current?.select());
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || unchanged || (sameName && !separate)) return;
    setError("");
    if (!name.trim()) return setError("Give this asset a name.");
    if (!ref && reference.trim()) return setError("Check the link or identifier, or clear it to save a manual value.");
    if (cents === null && (!existing || value.trim())) return setError("Enter a nonnegative USD value with at most two decimal places.");
    if (cents !== null && (!date || date > today)) return setError("Choose a valuation date no later than today.");
    if (replaceNeeded && !replace) return setError("Confirm the value to replace on this date.");
    if (loanId && !loan) return setError("This loan is no longer available. Choose another loan or unlink it.");
    const input: AssetSave = {
      confirm_separate: sameName ? separate : undefined,
      id: existing?.id, expected_updated_at: existing?.updated_at, name: name.trim(), kind, visibility, reference: ref, loan_id: loanId || null,
      valuation: cents === null ? null : { as_of_date: date, value_cents: cents, provider: estimate?.provider,
        replace_cents: replaceNeeded ? previous.value_cents : undefined },
    };
    setSaving(true);
    setBusy(true);
    try { saved(await api.saveAsset(input)); }
    catch (err) { setError(err instanceof Error ? err.message : "Could not save this asset."); }
    finally { setSaving(false); setBusy(false); }
  };

  return (
    <form className="asset-form" onSubmit={submit}>
      <fieldset disabled={busy} className="asset-body">
        {details && <ValueHistory details={details} choose={fill} />}
        <div className="asset-kinds" role="group" aria-label="Asset type">
          {kinds.map((k) => <button type="button" key={k} aria-pressed={k === kind} onClick={() => {
            if (kind !== k) { setKind(k); setIdentifier(""); setError(""); }
          }}>
            <AssetIcon kind={k} />{assetLabels[k]}
          </button>)}
        </div>
        <div className="asset-fields">
          <label>Asset name
            <input className="input" value={name} onChange={(e) => { setName(e.target.value); setSeparate(false); }} placeholder={examples[kind]} maxLength={160} required />
          </label>
          <label>Who can see it
            <select className="select" value={visibility} onChange={(e) => { setVisibility(e.target.value as Account["visibility"]); setLoanId(""); }}>
              <option value="shared">Household</option><option value="private">Only me</option>
            </select>
          </label>
        </div>
        {sameName && <div className="asset-duplicate">
          <strong>{sameName.name} is already in Accounts{sameName.is_hidden ? " (hidden)" : ""}.</strong>
          <p>Adding it twice would count its value twice in net worth.</p>
          {!sameName.is_hidden && sameName.owner_user_id === currentUser?.id && <button type="button" className="btn btn-sm"
            onClick={() => openExisting(sameName)}>Update existing asset</button>}
          <label><input type="checkbox" checked={separate} onChange={(e) => setSeparate(e.target.checked)} />This is a separate asset</label>
        </div>}
        {provider && <AssetLookup key={provider} provider={provider} reference={reference} setReference={setIdentifier}
          access={access} setAccess={setAccess} busy={busy} setBusy={setBusy} apply={fill} />}
        {details?.reference && !ref && <p className="asset-warning">Saving removes the previous identifier. Your history stays intact.</p>}
        <div>
          <div className="asset-fields">
            <label>{existing ? "New value (USD)" : "Full value (USD)"}
              <input ref={valueField} className="input" inputMode="decimal" placeholder={existing ? "Keep current value" : "0.00"} value={value}
                onChange={(e) => { setValue(e.target.value); setEstimate(null); setReplace(false); }} required={!existing} />
            </label>
            <label>As of
              <input type="date" className="input" value={date} max={today} required={!!value.trim()}
                onChange={(e) => { setDate(e.target.value); setEstimate(null); setReplace(false); }} />
            </label>
          </div>
          <p>{older && value.trim() ? "This adds an earlier value. The current value stays the same." :
            estimate ? "Using the " + assetSource(estimate.provider) + " estimate. Editing the amount or date records a manual value."
              : "Enter the full value before subtracting debt. Use zero for a sold asset."}</p>
        </div>
        {replaceNeeded && <label className="asset-replace">
          <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} />
          <span>Replace the {previous.source === "manual" ? "manual" : assetSource(previous.source)} value of <MoneyCell cents={previous.value_cents} /> on {date} with <MoneyCell cents={cents!} />.</span>
        </label>}
        <div>
          <label>Linked loan or mortgage (optional)
            <select className="select" value={loanId} onChange={(e) => setLoanId(e.target.value)}>
              <option value="">No linked debt</option>
              {loans.map((a) => <option value={a.id} key={a.id}>{a.name}{a.mask ? " · ••" + a.mask : ""} · {a.institution_name}</option>)}
            </select>
          </label>
          {loan && current !== undefined ? <div className="asset-equity">
            <span>Loan <MoneyCell cents={loan.current_balance_cents} /></span>
            <strong>Current equity <MoneyCell cents={current + loan.current_balance_cents} /></strong>
          </div> : <p>{details?.loan_id && !loanId ? "Saving removes the link. Your loan stays in Accounts." :
            "Only unlinked loans with the same visibility appear. You can add a loan in Accounts and link it later."}</p>}
        </div>
      </fieldset>
      <footer>
        {error && <p className="asset-warning" role="alert">{error}</p>}
        <div className="asset-actions">
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={close}>Cancel</button>
          <button className="btn btn-primary" disabled={busy || !!unchanged || (!!sameName && !separate) || (replaceNeeded && !replace)} type="submit">
            {saving ? "Saving…" : existing ? "Save changes" : "Save asset"}
          </button>
        </div>
      </footer>
    </form>
  );
}
