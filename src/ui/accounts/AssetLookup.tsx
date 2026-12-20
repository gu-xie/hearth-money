import { useState } from "react";
import { api } from "../../contracts/api";
import { assetReference, type AssetAccess, type AssetEstimate, type AssetProvider } from "../../contracts/assets";
import { Icon } from "../shared/Icon";
import { MoneyCell } from "../shared/MoneyCell";

interface Props {
  provider: AssetProvider;
  access: AssetAccess;
  reference: string;
  setReference: (text: string) => void;
  setAccess: (next: AssetAccess) => void;
  apply: (estimate: AssetEstimate) => void;
  busy: boolean;
  setBusy: (busy: boolean) => void;
}

export function AssetLookup({ provider, access, reference, setReference, setAccess, apply, busy, setBusy }: Props) {
  const [key, setKey] = useState("");
  const [estimate, setEstimate] = useState<AssetEstimate | null>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [removing, setRemoving] = useState(false);
  const [settings, setSettings] = useState(false);
  const zillow = provider === "zillow";
  const id = assetReference(provider, reference);
  const title = zillow ? "Zillow" : "VinAudit";
  const credential = zillow ? "Bridge access token" : "VinAudit API key";
  const link = zillow ? id ? "https://www.zillow.com/homedetails/" + id + "_zpid/"
    : "https://www.zillow.com/how-much-is-my-home-worth/" : "https://www.kbb.com/whats-my-car-worth/";
  const allowed = !access.local_only && !access.demo;
  const configured = access[provider];
  const action = async (type: "save" | "remove" | "lookup") => {
    if (busy) return;
    setBusy(true);
    setStatus("");
    setError("");
    setEstimate(null);
    try {
      if (type === "lookup") {
        if (id) setEstimate(await api.estimateAsset(provider, id));
      } else {
        setAccess(await api.changeAssetAccess(type === "remove" ? { action: "remove", provider }
          : { action: "save", provider, api_key: key.trim() }));
        setStatus(type === "save" ? "Access saved. Request an estimate to try it." : "Access removed for your profile.");
        setRemoving(false);
        setSettings(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not reach the valuation service.");
    } finally {
      setKey("");
      setBusy(false);
    }
  };

  return (
    <details className="asset-lookup" onToggle={(e) => { if (!e.currentTarget.open) { setKey(""); setRemoving(false); } }}>
      <summary>
        <strong>{title}</strong> · {id ? (zillow ? "Property ID" : "VIN") + " entered" : zillow ? "Link a listing" : "Link a vehicle"}
        <span>Optional</span>
      </summary>
      <div className="asset-lookup-body">
        <label>
          {zillow ? "Zillow listing URL or ZPID" : "Vehicle identification number (VIN)"}
          <input className="input" value={reference} autoComplete="off" spellCheck={false} disabled={busy}
            maxLength={zillow ? 2048 : 17} placeholder={zillow ? "Paste a Zillow home link or property ID" : "17 characters"}
            onChange={(e) => { setReference(e.target.value); setError(""); setEstimate(null); setStatus(""); }} />
        </label>
        <p>{zillow ? "Only the property ID is kept." : "Your VIN stays private."} Other household members can see shared values without seeing this ID.</p>
        {reference.trim() && !id && <p className="asset-warning">{zillow ? "Use a zillow.com/homedetails link or numeric property ID." : "Enter 17 letters and numbers without I, O or Q."}</p>}
        {!access.local_only && (
          <a href={link} target="_blank" rel="noreferrer" className="asset-link">
            {zillow ? id ? "Open listing on Zillow" : "Check on Zillow" : "Check on Kelley Blue Book"} <Icon name="arrow-up-right" size={13} />
          </a>
        )}
        {!allowed && <p>{access.demo ? "Demo mode uses manual values. API access is disabled." : "Local-only mode is on. Enter a value manually or change it in Privacy."}</p>}
        {allowed && (
          <>
            <div className="asset-actions">
              {configured && <button type="button" className="btn btn-sm" disabled={!id || busy} onClick={() => void action("lookup")}>
                <Icon name="refresh" size={13} /> Get {title} estimate
              </button>}
              <button type="button" className="btn btn-sm" aria-expanded={settings} disabled={busy}
                onClick={() => { setSettings(!settings); setRemoving(false); setKey(""); }}>{configured ? "Manage access" : "Set up " + title + " access"}</button>
            </div>
            <p>Requesting an estimate sends the {zillow ? "ZPID to Zillow via Bridge" : "VIN to VinAudit"}. Provider fees may apply. Review the result before saving.</p>
          </>
        )}
        {settings && allowed && <>
          <p>Use your own <a className="asset-link" href={zillow ? "https://www.zillowgroup.com/developers/api/zestimate/zestimates-api/" : "https://data.vinaudit.com/market-values-api"} target="_blank" rel="noreferrer">{title} API access</a> approved for storing valuations. Credentials are encrypted in your vault for your profile.</p>
          <label>{credential}
            <input type="password" autoComplete="new-password" className="input" value={key} disabled={busy} maxLength={4096}
              onChange={(e) => setKey(e.target.value)} onKeyDown={(e) => {
                if (e.key === "Enter") { e.preventDefault(); if (key.trim()) void action("save"); }
              }} />
          </label>
          <button type="button" className="btn btn-sm" disabled={busy || !key.trim()} onClick={() => void action("save")}>Save access</button>
        </>}
        {configured && (settings || !allowed) && <div className="asset-actions">
          {removing && <button type="button" className="btn btn-sm" disabled={busy} onClick={() => setRemoving(false)}>Keep access</button>}
          <button type="button" className="btn btn-sm" disabled={busy}
            onClick={() => removing ? void action("remove") : setRemoving(true)}>{removing ? "Confirm removal for all my assets" : "Remove " + title + " access"}</button>
        </div>}
        {busy && <p role="status">Working with {title}…</p>}
        {status && <p role="status">{status}</p>}
        {error && <p className="asset-warning" role="alert">{error}</p>}
        {estimate && <div className="asset-quote" role="status">
          <div><strong><MoneyCell cents={estimate.value_cents} /></strong><p>{title} estimate · Retrieved {estimate.as_of_date}</p></div>
          <button type="button" className="btn btn-sm" onClick={() => { apply(estimate); setEstimate(null); setStatus("Estimate added to the form. Save the asset to record it."); }}>Use estimate</button>
        </div>}
      </div>
    </details>
  );
}
