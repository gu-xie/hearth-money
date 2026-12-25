import { useMemo, useState } from "react";
import { assetKindOf, assetLabels, assetSource, type AssetIndex } from "../../contracts/assets";
import type { Account, AssetKind } from "../../contracts/types";
import { useApp } from "../../state/AppContext";
import { Icon, type IconName } from "../shared/Icon";
import { MoneyCell } from "../shared/MoneyCell";
import "./assets.css";

const icons: Record<AssetKind, IconName> = {
  real_estate: "home", vehicle: "car", valuable: "gem", other_asset: "box",
};

export function AssetIcon({ kind }: { kind: AssetKind }) {
  return <span className="asset-icon" data-kind={kind}><Icon name={icons[kind]} size={18} /></span>;
}

interface Props {
  accounts: Account[];
  index: AssetIndex | null;
  open: (account: Account | "new") => void;
  hide: (account: Account) => Promise<void>;
  remove: (account: Account) => Promise<void>;
  dedicated: boolean;
}

export function AssetSection({ accounts, index, open, hide, remove, dedicated }: Props) {
  const { isWritable, currentUser, setRoute } = useApp();
  const [confirm, setConfirm] = useState<string | null>(null);
  const tracked = useMemo(() => accounts.filter(assetKindOf), [accounts]);
  const convertible = useMemo(
    () =>
      accounts.filter(
        (a) =>
          a.is_manual &&
          !a.connection_id &&
          a.account_type === "other" &&
          a.currency === "USD" &&
          !assetKindOf(a) &&
          a.current_balance_cents >= 0 &&
          a.owner_user_id === currentUser?.id,
      ),
    [accounts, currentUser?.id],
  );
  const assetInfoByAccountId = useMemo(
    () => new Map((index?.assets ?? []).map((a) => [a.account_id, a])),
    [index?.assets],
  );
  const accountById = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);
  if (!dedicated && !tracked.length) return null;
  return (
    <section className="card asset-section" aria-label="Tracked assets">
      <header className="asset-row">
        <div>
          <h2 className="card-title">{dedicated ? "Tracked assets" : "Property & vehicles"}</h2>
          <p>Values count toward net worth. Linked loans stay separate.</p>
        </div>
        {tracked.length > 0 && <strong className="asset-subtotal"><MoneyCell cents={tracked.reduce((s, a) => s + a.current_balance_cents, 0)} /></strong>}
      </header>
      {tracked.length === 0 ? (
        <div className="asset-empty">
          <div className="asset-actions" aria-hidden="true"><AssetIcon kind="real_estate" /><AssetIcon kind="vehicle" /><AssetIcon kind="valuable" /></div>
          <h3>What do you own?</h3>
          <p>Track a home, car, collection or other asset. Enter its full value, link a loan if you have one, or bring in past values from Monarch.</p>
          <div className="asset-actions">
            <button className="btn btn-primary" disabled={!isWritable} onClick={() => open("new")}>Track your first asset</button>
            <button className="btn" onClick={() => setRoute("import")}>Import from Monarch</button>
          </div>
        </div>
      ) : (
        <div className="asset-grid">
          {tracked.map((account) => {
            const kind = assetKindOf(account)!;
            const info = assetInfoByAccountId.get(account.id);
            const loanCandidate = info?.loan_id ? accountById.get(info.loan_id) : undefined;
            const loan =
              loanCandidate && loanCandidate.visibility === account.visibility
                ? loanCandidate
                : undefined;
            const mine = isWritable && account.owner_user_id === currentUser?.id;
            return (
              <article className="asset-card" key={account.id}>
                <div className="asset-identity">
                  <AssetIcon kind={kind} />
                  <div>
                    <h3>{account.name}</h3>
                    <p>{assetLabels[kind]} · {account.visibility === "private" ? "Private" : "Household"}</p>
                  </div>
                </div>
                <div>
                  <strong className="asset-amount"><MoneyCell cents={account.current_balance_cents} /></strong>
                  {info && <p>{info.as_of_date ? assetSource(info.source) + " · " + info.as_of_date : "Add a dated value to start the history."}</p>}
                </div>
                {loan && <div className="asset-equity">
                  <span>{loan.name} <MoneyCell cents={loan.current_balance_cents} /></span>
                  <strong>Equity <MoneyCell cents={account.current_balance_cents + loan.current_balance_cents} /></strong>
                </div>}
                {confirm === account.id ? <div className="asset-confirm" role="alert">
                  <p>Delete {account.name} and its entire history? Linked loans will stay in Accounts.</p>
                  <div className="asset-actions">
                    <button className="btn btn-sm" onClick={() => setConfirm(null)}>Keep asset</button>
                    <button className="btn btn-sm btn-danger" onClick={() => { setConfirm(null); void remove(account); }}>Delete asset</button>
                  </div>
                </div> : <div className="asset-actions">
                  <button className="btn btn-sm" onClick={() => open(account)} aria-label={(mine ? "Edit asset " : "View history for ") + account.name}>
                    <Icon name={mine ? "edit" : "activity"} size={13} /> {mine ? "Value & history" : "View history"}
                  </button>
                  {mine && <>
                    <button className="btn btn-ghost btn-icon" onClick={() => void hide(account)} aria-label={"Hide " + account.name} title="Hide from net worth and unlink loan"><Icon name="eye-off" /></button>
                    <button className="btn btn-ghost btn-icon" onClick={() => setConfirm(account.id)} aria-label={"Delete " + account.name} title="Delete asset"><Icon name="trash" /></button>
                  </>}
                </div>}
              </article>
            );
          })}
        </div>
      )}
      {dedicated && convertible.length > 0 && <div className="asset-convert">
        <p>Already entered as a manual account? Keep its history and start tracking it here.</p>
        {convertible.map((a) => <button className="btn btn-sm" key={a.id} onClick={() => open(a)} disabled={!isWritable}>Track {a.name} as an asset</button>)}
      </div>}
    </section>
  );
}
