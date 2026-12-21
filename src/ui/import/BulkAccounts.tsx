import { useEffect, useMemo, useRef, useState } from "react";
import type { AccountVisibility } from "../../contracts/types";
import { assetKindOf, assetLabels } from "../../contracts/assets";
import type { AccountMapping, MonarchAccount, MonarchPreview } from "../../contracts/monarch";
import { Icon } from "../shared/Icon";
import { MoneyCell } from "../shared/MoneyCell";
import { accountBulkStatus, accountTypes, autoFillBadgeText, buildCanonicalAccountLookup, normalizeAccountKey, resolveDestinationRoot, typeChoice, type AutoFillBadge } from "./accountReview";
import { accountLabel, countLabel } from "./shared";
import type { Wizard } from "./useMonarch";

type FilterMode = "all" | "ready" | "attention";
const PAGE_SIZE = 25;

export function BulkAccounts({
  w,
  plan,
  badges,
  autosaveMode,
  onEditAccount,
  onConfirmReady,
  close,
}: {
  w: Wizard;
  plan: MonarchPreview;
  badges?: Map<string, AutoFillBadge>;
  autosaveMode?: "saved" | "unsaved" | "preview";
  onEditAccount: (name: string, patch: Partial<AccountMapping>) => void;
  onConfirmReady: (accounts: MonarchAccount[]) => void;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const rowRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const [filter, setFilter] = useState<FilterMode>("all");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const [focusedRow, setFocusedRow] = useState(0);

  useEffect(() => {
    const el = dialog.current!;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (el.showModal) el.showModal();
    else {
      el.setAttribute("open", "");
      heading.current?.focus({ preventScroll: true });
    }
    return () => {
      el.close?.();
      previousFocus?.focus?.();
    };
  }, []);

  const enriched = useMemo(() => plan.accounts.map((a) => {
    const status = accountBulkStatus(a, w.options);
    const reviewed = w.isReviewed(a);
    return { a, status, reviewed };
  }), [plan.accounts, w.options, w.isReviewed]);

  const readyCount = enriched.filter((it) => it.status.ready).length;
  const attentionCount = enriched.filter((it) => !it.status.ready).length;

  const accountMap = useMemo(() => new Map(plan.accounts.map((item) => [item.name, item])), [plan.accounts]);
  const byKey = useMemo(() => buildCanonicalAccountLookup(plan.accounts, w.input.mappings), [plan.accounts, w.input.mappings]);

  const query = search.trim().toLowerCase();
  const isFiltered = filter !== "all" || query.length > 0;
  const filtered = enriched.filter(({ a, status }) => {
    if (filter === "ready" && !status.ready) return false;
    if (filter === "attention" && status.ready) return false;
    if (!query) return true;
    const selected = w.options.accounts.find((item) => item.id === a.target);
    const canonicalRoot = a.target?.startsWith("source:")
      ? resolveDestinationRoot(a.name, accountMap, w.input.mappings, byKey)
      : "";
    return [a.name, selected?.name ?? "", a.target ?? "", canonicalRoot].some((s) => s.toLowerCase().includes(query));
  });
  const visibleReadyUnreviewed = filtered.filter((it) => it.status.ready && !it.reviewed).map((it) => it.a);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const maxPage = totalPages - 1;
  const currentPage = Math.min(page, maxPage);
  const start = currentPage * PAGE_SIZE;
  const pageItems = filtered.slice(start, start + PAGE_SIZE);
  const clampedFocusedRow = pageItems.length > 0 ? Math.min(focusedRow, pageItems.length - 1) : 0;

  useEffect(() => {
    setFocusedRow(0);
  }, [filter, search, currentPage]);

  useEffect(() => {
    const rowEl = rowRefs.current.get(clampedFocusedRow);
    rowEl?.scrollIntoView?.({ block: "nearest" });
  }, [clampedFocusedRow]);
  const resolvedAutosaveMode: "saved" | "unsaved" | "preview" = autosaveMode ?? (
    w.previewOnly
      ? "preview"
      : (w.draftOptOut || !w.options.saved_imports)
        ? "unsaved"
        : "saved"
  );
  const autosaveCopy = resolvedAutosaveMode === "preview"
    ? "Preview only — edits won’t be saved to a draft."
    : resolvedAutosaveMode === "unsaved"
      ? "Draft saving is off — edits stay in this session until you import."
      : "Edits save automatically to your draft.";
  const readyScopeLabel = totalPages > 1
    ? `${visibleReadyUnreviewed.length} matching ready ${visibleReadyUnreviewed.length === 1 ? "account" : "accounts"} across ${totalPages} pages`
    : countLabel(visibleReadyUnreviewed.length, isFiltered ? "visible ready account" : "ready account");
  const confirmButtonLabel = totalPages > 1
    ? `Confirm all ${visibleReadyUnreviewed.length} matching ready accounts across ${totalPages} pages`
    : `Confirm ${countLabel(visibleReadyUnreviewed.length, isFiltered ? "visible ready account" : "ready account")}`;
  const usdOptions = useMemo(() => w.options.accounts.filter((acct) => acct.currency.toUpperCase() === "USD"), [w.options.accounts]);
  const today = new Date().toISOString().slice(0, 10);

  return (
    <dialog
      className="migration-panel bulk-dialog bulk-account-dialog"
      ref={dialog}
      aria-labelledby="bulk-accounts-heading"
      onCancel={(e) => { e.preventDefault(); close(); }}
      onKeyDown={(e) => {
        const target = e.target as HTMLElement | null;
        const tag = target?.tagName ?? "";
        const inTextInput =
          Boolean(target) &&
          (tag === "TEXTAREA" ||
            target!.isContentEditable ||
            (tag === "INPUT" &&
              !["checkbox", "radio", "button", "submit"].includes(
                (target as HTMLInputElement).type,
              )));
        const inSelect = tag === "SELECT";

        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          if (inTextInput) {
            target?.blur();
            return;
          }
          close();
          return;
        }

        if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.altKey) {
          if (visibleReadyUnreviewed.length > 0 && !w.checking && !w.stale) {
            e.preventDefault();
            e.stopPropagation();
            onConfirmReady(visibleReadyUnreviewed);
          }
          return;
        }

        if (e.metaKey || e.ctrlKey || e.altKey || inTextInput || inSelect) return;

        const lower = e.key.toLowerCase();
        if (e.key === "/" && !e.shiftKey) {
          e.preventDefault();
          searchRef.current?.focus();
        } else if ((lower === "j" || e.key === "ArrowDown") && !e.shiftKey) {
          if (pageItems.length > 0) {
            e.preventDefault();
            setFocusedRow((cur) => Math.min(pageItems.length - 1, cur + 1));
          }
        } else if ((lower === "k" || e.key === "ArrowUp") && !e.shiftKey) {
          if (pageItems.length > 0) {
            e.preventDefault();
            setFocusedRow((cur) => Math.max(0, cur - 1));
          }
        } else if ((e.key === "]" || e.key === "PageDown") && currentPage < maxPage) {
          e.preventDefault();
          setPage(currentPage + 1);
        } else if ((e.key === "[" || e.key === "PageUp") && currentPage > 0) {
          e.preventDefault();
          setPage(currentPage - 1);
        } else if ((lower === "d" || lower === "t" || lower === "v") && !e.shiftKey) {
          const rowEl = rowRefs.current.get(clampedFocusedRow);
          const prefix = lower === "d" ? "Destination for " : lower === "t" ? "Type for " : "Sharing for ";
          const field = rowEl?.querySelector<HTMLElement>(`select[aria-label^="${prefix}"]`);
          if (field) {
            e.preventDefault();
            field.focus();
          }
        }
      }}
    >
      <header>
        <h2 id="bulk-accounts-heading" ref={heading} tabIndex={-1}>Review accounts in bulk</h2>
        <p>Adjust destinations, types, or sharing inline. Only ready accounts can be confirmed together; ambiguous or conflicting accounts stay for individual review. {autosaveCopy}</p>
        <div className="bulk-account-tools">
          <div className="bulk-account-filters" role="group" aria-label="Filter accounts">
            <button type="button" className="btn btn-sm" aria-pressed={filter === "all"} onClick={() => { setFilter("all"); setPage(0); }}>
              All ({enriched.length})
            </button>
            <button type="button" className="btn btn-sm" aria-pressed={filter === "ready"} onClick={() => { setFilter("ready"); setPage(0); }}>
              Ready ({readyCount})
            </button>
            <button type="button" className="btn btn-sm" aria-pressed={filter === "attention"} onClick={() => { setFilter("attention"); setPage(0); }}>
              Needs attention ({attentionCount})
            </button>
          </div>
          <input
            ref={searchRef}
            type="search"
            className="input"
            aria-label="Search bulk accounts"
            placeholder="Search accounts (/)"
            value={search}
            onChange={(e) => { setSearch(e.target.value); setPage(0); }}
          />
        </div>
      </header>
      <div className="bulk-scroll" key={filter + ":" + currentPage}>
        {pageItems.map(({ a, status, reviewed }, rowIdx) => {
          const local = Object.hasOwn(w.input.mappings, a.name) ? w.input.mappings[a.name] : undefined;
          const target = (!w.stale && !w.checking ? a.target : local?.target ?? a.target) ?? "";
          const selected = w.options.accounts.find((item) => item.id === target);
          const type = local?.account_type ?? a.account_type;
          const asset = local?.account_type ? local.asset_kind ?? null : a.asset_kind;
          const inverted = local?.invert_balances ?? a.invert_balances;
          const closedOn = local?.closed_on !== undefined ? local.closed_on : a.closed_on;
          const badge = badges?.get(a.name);
          const effectiveVisibility: AccountVisibility = selected
            ? (a.target === selected.id ? a.visibility : selected.visibility)
            : (local?.visibility ?? a.visibility);
          const isRowFocused = rowIdx === clampedFocusedRow;
          return (
            <div
              ref={(el) => {
                if (el) rowRefs.current.set(rowIdx, el);
                else rowRefs.current.delete(rowIdx);
              }}
              className="bulk-account-row"
              key={a.name}
              data-attention={!status.ready || undefined}
              data-focused={isRowFocused ? "true" : undefined}
              onClick={() => setFocusedRow(rowIdx)}
              style={isRowFocused ? { outline: "2px solid var(--accent)", outlineOffset: -2 } : undefined}
            >
              <div>
                <div className="bulk-account-name">
                  <strong>{a.name}{a.source_mask && !a.name.includes(a.source_mask) && " · ••" + a.source_mask}</strong>
                  {a.latest_balance !== null && <MoneyCell cents={a.latest_balance} />}
                </div>
                <p>{a.transactions} tx · {a.balances} bal{a.from ? " · " + a.from + (a.to !== a.from ? " – " + a.to : "") : ""}</p>
                <div className="bulk-account-meta">
                  {reviewed ? (
                    <span className="pill-badge tone-green"><Icon name="check" size={12} /> Reviewed</span>
                  ) : !status.ready ? (
                    <span className="pill-badge tone-amber">Needs individual review</span>
                  ) : (
                    <span className="pill-badge tone-neutral">Ready</span>
                  )}
                  {badge && (
                    <span className="autofill-badge">
                      <Icon name="sparkles" size={12} /> {autoFillBadgeText(badge)}
                    </span>
                  )}
                  {inverted && <span className="pill-badge tone-neutral">Reverse sign</span>}
                  {closedOn && target === "new" && !a.skip_balances && (
                    <span className="pill-badge tone-neutral">Closed {closedOn}</span>
                  )}
                </div>
                {!status.ready && status.reason && <p className="bulk-account-reason">{status.reason}</p>}
                {a.balances > 0 && !a.skip_balances && target !== "skip" && (
                  <label className="bulk-account-sign-toggle">
                    <input
                      type="checkbox"
                      aria-label={"Reverse balances for " + a.name + " (bulk)"}
                      checked={Boolean(inverted)}
                      onChange={(e) => onEditAccount(a.name, { invert_balances: e.target.checked })}
                    />
                    <span>Reverse balance signs</span>
                  </label>
                )}
                {target === "new" && a.balances > 0 && !a.skip_balances && (closedOn || a.metadata?.closed_on || a.metadata?.closed_label) && (
                  <div className="bulk-account-closing">
                    <label>
                      <span className="bulk-account-field-label">Closing date</span>
                      <input
                        type="date"
                        className="input"
                        aria-label={"Closing date for " + a.name + " (bulk)"}
                        min={a.to}
                        max={today}
                        value={closedOn ?? ""}
                        onChange={(e) => onEditAccount(a.name, { closed_on: e.target.value || null })}
                      />
                    </label>
                  </div>
                )}
              </div>
              <div>
                <label>
                  <span className="bulk-account-field-label">Destination</span>
                  <select
                    className="select"
                    aria-label={"Destination for " + a.name + " (bulk)"}
                    value={target}
                    onChange={(e) => onEditAccount(a.name, { target: e.target.value })}
                  >
                    {!target && <option value="" disabled>Choose an account</option>}
                    {(["Connected", "Manual & offline", "Hidden"] as const).map((group, i) => {
                      const accts = usdOptions.filter((acct) => (acct.is_hidden ? 2 : acct.connection_id && !acct.is_manual ? 0 : 1) === i);
                      return accts.length > 0 && (
                        <optgroup label={group} key={group}>
                          {accts.map((acct) => (
                            <option value={acct.id} key={acct.id}>
                              {accountLabel(acct, acct.id === a.target ? a.visibility : undefined)}
                            </option>
                          ))}
                        </optgroup>
                      );
                    })}
                    {target.startsWith("source:") && (() => {
                      const direct = target.slice("source:".length);
                      const root = resolveDestinationRoot(a.name, accountMap, w.input.mappings, byKey);
                      const label = normalizeAccountKey(root) !== normalizeAccountKey(direct)
                        ? `Same as ${root} via ${direct}`
                        : `Same as ${root}`;
                      return <option value={target}>{label}</option>;
                    })()}
                    {a.reason !== "remembered" && <option value="new">Create a manual account</option>}
                    <option value="skip">Skip this account</option>
                  </select>
                </label>
              </div>
              <div>
                {target === "new" ? (
                  <label>
                    <span className="bulk-account-field-label">Account type</span>
                    <select
                      className="select"
                      aria-label={"Type for " + a.name + " (bulk)"}
                      value={asset ?? type}
                      onChange={(e) => onEditAccount(a.name, typeChoice(e.target.value))}
                    >
                      {Object.entries(accountTypes).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                      {a.asset_kind !== undefined && (
                        <optgroup label="Assets">
                          {Object.entries(assetLabels).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                        </optgroup>
                      )}
                    </select>
                  </label>
                ) : (
                  <div>
                    <span className="bulk-account-field-label">Account type</span>
                    <div className="bulk-account-static">
                      {target === "skip"
                        ? "—"
                        : selected
                          ? (assetKindOf(selected) ? assetLabels[assetKindOf(selected)!] : accountTypes[selected.account_type])
                          : target.startsWith("source:")
                            ? "Combined"
                            : "—"}
                    </div>
                  </div>
                )}
              </div>
              <div>
                {target === "new" ? (
                  <label>
                    <span className="bulk-account-field-label">Sharing</span>
                    <select
                      className="select"
                      aria-label={"Sharing for " + a.name + " (bulk)"}
                      value={local?.visibility ?? a.visibility}
                      onChange={(e) => onEditAccount(a.name, { visibility: e.target.value as AccountVisibility })}
                    >
                      <option value="shared">Household</option>
                      <option value="private">Only me</option>
                    </select>
                  </label>
                ) : (
                  <div>
                    <span className="bulk-account-field-label">Sharing</span>
                    <div className="bulk-account-static">
                      {target === "skip" || !selected ? "—" : effectiveVisibility === "private" ? "Only me" : "Household"}
                    </div>
                  </div>
                )}
              </div>
            </div>
          );
        })}
        {!pageItems.length && <p className="migration-muted">No accounts match this filter.</p>}
      </div>
      {filtered.length > PAGE_SIZE && (
        <div className="migration-between migration-pagination">
          <span role="status" aria-live="polite">
            {start + 1}–{Math.min(start + PAGE_SIZE, filtered.length)} of {filtered.length}
          </span>
          <div className="migration-inline">
            <button type="button" className="btn btn-sm" disabled={!currentPage} onClick={() => setPage(currentPage - 1)}>Previous</button>
            <button type="button" className="btn btn-sm" disabled={start + PAGE_SIZE >= filtered.length} onClick={() => setPage(currentPage + 1)}>Next</button>
          </div>
        </div>
      )}
      <footer className="migration-actions">
        <button type="button" className="btn btn-ghost" onClick={close}>Close</button>
        <span role="status">
          {w.checking
            ? "Checking changes…"
            : [
              readyScopeLabel,
              attentionCount > 0 && attentionCount + " need" + (attentionCount === 1 ? "s" : "") + " individual review",
            ].filter(Boolean).join(" · ")}
          {" · "}
          <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
            ↑↓/J K row · [ ] page · / search · ⌘↵ confirm
          </span>
        </span>
        <button
          type="button"
          className="btn btn-primary"
          disabled={!visibleReadyUnreviewed.length || w.checking || w.stale}
          onClick={() => onConfirmReady(visibleReadyUnreviewed)}
        >
          {confirmButtonLabel}
        </button>
      </footer>
    </dialog>
  );
}
