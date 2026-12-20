import React, { useCallback, useEffect, useRef, useState } from "react";
import { Diagnostics, LinkHistory } from "./shared";
import { useApp } from "../../state/AppContext";
import { ConnectAccountModal } from "../accounts/ConnectAccountModal";
import { Icon } from "../shared/Icon";
import { fileAccountHint } from "./accountReview";
import { AccountStep } from "./AccountStep";
import { CategoryStep } from "./MappingSteps";
import { TransactionStep } from "./TransactionStep";
import { DraftBar, SavedImports } from "./SavedImports";
import { ReviewStep, SuccessStep } from "./ReviewStep";
import { useMonarch, type Step, type Wizard, type WizardProps } from "./useMonarch";
import type { MonarchFile } from "../../contracts/monarch";

const steps = [
  ["files", "Files"], ["accounts", "Accounts"], ["categories", "Categories"], ["transactions", "Transactions"], ["review", "Review"],
] as const;

export const MonarchWizard: React.FC<WizardProps> = (props) => {
  const w = useMonarch(props);
  const { openManualAccountModal, pushToast, setNavigationGuard } = useApp();
  const [connect, setConnect] = useState(false);
  const [pendingLeave, setPendingLeave] = useState<{ reason: string; proceed: () => void } | null>(null);
  const [leavingSave, setLeavingSave] = useState(false);
  const section = useRef<HTMLDivElement>(null);
  const lastStep = useRef<Step>("files");
  const hasActiveWork = w.step !== "done" && !w.example && (w.input.files.length > 0 || !!w.input.attach);
  const needsLeaveGuard = hasActiveWork && (
    w.checking ||
    w.draft.pending ||
    Boolean(w.draft.error) ||
    !w.draft.enabled ||
    !w.draft.stamp ||
    w.draft.dirty
  );
  const canSaveBeforeLeave = Boolean(w.draft.enabled && !w.draft.error && !w.checking && !w.stale && w.preview && !w.saving);

  const requestLeave = useCallback((reason: string, proceed: () => void) => {
    if (!needsLeaveGuard) {
      proceed();
      return;
    }
    setPendingLeave({ reason, proceed });
  }, [needsLeaveGuard]);

  useEffect(() => {
    const ref = props.leaveGuardRef;
    if (!ref) return;
    ref.current = {
      needsGuard: needsLeaveGuard,
      canSave: canSaveBeforeLeave,
      reason: w.draft.error
        ? "Your latest changes could not be saved."
        : w.draft.pending
          ? "A draft save is still in progress."
          : w.checking
            ? "A preview check is still in progress."
            : "Switching formats clears unsaved choices. Saved drafts stay in your vault.",
      save: () => w.draft.save(),
    };
    return () => { ref.current = null; };
  }, [props.leaveGuardRef, needsLeaveGuard, canSaveBeforeLeave, w.draft, w.checking]);

  useEffect(() => {
    if (!needsLeaveGuard) {
      setNavigationGuard(null);
      setPendingLeave(null);
      return;
    }
    const guard = (proceed: () => void) => {
      setPendingLeave({
        reason: w.draft.error
          ? "Your latest changes could not be saved."
          : w.draft.pending
            ? "A draft save is still in progress."
            : w.checking
              ? "A preview check is still in progress."
              : "You have unsaved import changes.",
        proceed,
      });
      return true;
    };
    setNavigationGuard(guard);
    return () => setNavigationGuard(null);
  }, [needsLeaveGuard, w.draft.error, w.draft.pending, w.checking, setNavigationGuard]);

  const confirmDiscardLeave = () => {
    const action = pendingLeave;
    setPendingLeave(null);
    setNavigationGuard(null);
    action?.proceed();
  };

  const confirmSaveAndLeave = async () => {
    const action = pendingLeave;
    if (!action || !canSaveBeforeLeave) return;
    setLeavingSave(true);
    const ok = await w.draft.save();
    setLeavingSave(false);
    if (ok) {
      setPendingLeave(null);
      setNavigationGuard(null);
      action.proceed();
    }
  };

  const needsAssignment = Boolean(w.preview?.files.some((f) => !f.count || f.needs_account));
  const activeSteps = steps.filter(([id]) => {
    if (!w.preview || needsAssignment) return true;
    if (id === "transactions") return w.step === "transactions" || w.preview.rows.length > 0;
    if (id === "categories") return w.step === "categories" || w.preview.rows.some((row) => row.status !== "excluded");
    return true;
  });
  const position = activeSteps.findIndex(([id]) => id === w.step);
  const linked = Boolean(w.input.attach);

  useEffect(() => {
    if (lastStep.current !== w.step) {
      lastStep.current = w.step;
      section.current?.querySelector<HTMLElement>(".migration-panel:not(.migration-adding) h2")?.focus({ preventScroll: true });
      section.current?.scrollIntoView?.({ block: "start" });
    }
  }, [w.step]);

  useEffect(() => {
    if (w.error) section.current?.querySelector<HTMLElement>("[role=alert]")?.scrollIntoView?.({ block: "nearest" });
  }, [w.error]);

  return (
    <div className="migration" ref={section} aria-busy={w.checking || w.saving}>
      {pendingLeave && (
        <div className="migration-note warning migration-between" role="alertdialog" aria-label="Unsaved import changes">
          <span>{pendingLeave.reason} Save or discard before leaving?</span>
          <div className="migration-inline">
            <button type="button" className="btn btn-sm" disabled={leavingSave} onClick={() => setPendingLeave(null)}>Keep editing</button>
            {canSaveBeforeLeave && (
              <button type="button" className="btn btn-sm btn-primary" disabled={leavingSave} onClick={() => void confirmSaveAndLeave()}>
                {leavingSave ? "Saving…" : "Save & exit"}
              </button>
            )}
            <button type="button" className="btn btn-sm btn-ghost" disabled={leavingSave} onClick={confirmDiscardLeave}>Discard changes</button>
          </div>
        </div>
      )}
      {w.step !== "done" && !linked && (
        <nav aria-label="Monarch import steps" className="migration-steps" style={{ "--step-count": activeSteps.length } as React.CSSProperties}>
          {activeSteps.map(([id, label], index) => (
            <button type="button" key={id} aria-label={label} aria-current={position === index ? "step" : undefined}
              disabled={w.saving || (id === "review" && !!w.preview?.summary.needs_review) || (index > 0 && (!w.preview || needsAssignment ||
                (index > 1 && (!w.accountsReviewed || w.preview.blockers.length > 0)) || ((w.checking || w.stale) && position < index)))}
              onClick={() => w.setStep(id)}>
              <span>{index < position ? <Icon name="check" size={14} /> : index + 1}</span><b style={{ fontWeight: 550 }}>{label}</b>
            </button>
          ))}
        </nav>
      )}
      {w.step !== "done" && !linked && <DraftBar w={w} />}
      {w.notice && <div className="migration-note migration-between" role="status">
        <span>{w.notice}</span><button className="btn btn-ghost btn-icon" aria-label="Dismiss import notice" onClick={() => w.setNotice("")}><Icon name="x" /></button>
      </div>}
      {w.optionsError && (
        <div className="migration-note danger migration-between" role="alert">
          <span>{w.optionsError}</span>
          <button className="btn btn-sm" onClick={() => void w.refreshOptions()}>Retry connection</button>
        </div>
      )}
      {!w.isWritable && (
        <div className="migration-note warning">Your household is read-only. Importing requires write access.</div>
      )}
      {w.example && w.step !== "done" && (
        <div className="migration-note migration-between">
          <span><strong>Sample files</strong> · {w.previewOnly ? "Preview only. Sample data can’t be saved to your vault." : "These fictional entries will be added to the demo only if you confirm."}</span>
          <button className="btn btn-sm btn-ghost" disabled={w.saving} onClick={w.reset}>Use my own files</button>
        </div>
      )}
      {w.error && (
        <div className="migration-note danger migration-between" role="alert">
          <span>{w.error}</span>
          {linked && <button className="btn btn-sm" onClick={w.resumeFiles}>Cancel merge</button>}
          {w.stale && (w.input.files.length > 0 || linked) && (
            <button className="btn btn-sm" onClick={() => {
              void w.refreshOptions();
              w.check(w.input, linked ? "review" : w.step);
            }}>Refresh preview</button>
          )}
        </div>
      )}
      {linked && w.step === "files" && w.checking && <div role="status" className="migration-note">Comparing your manual history with the bank…</div>}
      {w.step === "files" && !linked && <FileStep w={w} connect={() => setConnect(true)} requestLeave={requestLeave} />}
      {w.step === "accounts" && w.preview && <AccountStep w={w} plan={w.preview} connect={() => setConnect(true)} />}
      {w.step === "categories" && w.preview && <CategoryStep w={w} plan={w.preview} />}
      {w.step === "transactions" && w.preview && <TransactionStep w={w} plan={w.preview} />}
      {w.step === "review" && w.preview && <ReviewStep w={w} plan={w.preview} />}
      {w.step === "done" && w.receipt && <SuccessStep w={w} receipt={w.receipt} connect={() => setConnect(true)} />}
      <ConnectAccountModal open={connect} onClose={() => setConnect(false)}
        onOpenManualAccount={() => {
          if (!w.input.files.length) return openManualAccountModal();
          w.setStep(w.preview && !needsAssignment ? "accounts" : "files");
          pushToast("Choose Create a manual account when matching the export.");
        }}
        onMonarchFiles={(files) => {
          if (files.length) w.upload(files);
          else if (w.step === "done") w.reset();
          else w.setStep("files");
        }}
        onConnected={() => {
          void w.refreshOptions();
          if (w.input.files.length) w.check(w.input, "accounts");
        }} />
    </div>
  );
};

function FileStep({ w, connect, requestLeave }: { w: Wizard; connect: () => void; requestLeave: (reason: string, proceed: () => void) => void }) {
  const { pendingConnectionHealth, navigateToAccounts } = useApp();
  const [dragging, setDragging] = useState(false);
  const [paste, setPaste] = useState("");
  const [draftAccounts, setDraftAccounts] = useState<Record<string, string>>({});
  const fileIds = useRef(new WeakMap<MonarchFile, string>());
  const nextFileId = useRef(0);
  const getFileId = (f: MonarchFile) => {
    let id = fileIds.current.get(f);
    if (!id) {
      id = `monarch-file-${++nextFileId.current}`;
      fileIds.current.set(f, id);
    }
    return id;
  };
  const inputRef = useRef<HTMLInputElement>(null);
  const plan = w.preview;
  const files = w.input.files;
  const hasFiles = files.length > 0;
  const bankIds = new Set(w.options.accounts.filter((a) => a.connection_id && !a.is_manual && !a.is_hidden).map((a) => a.connection_id));
  const hasBanks = bankIds.size > 0;
  const checkSync = hasBanks && (w.localOnly || w.connections.some((c) =>
    bankIds.has(c.id) && (c.status !== "healthy" || !c.last_sync_at)));
  const choose = (files: FileList | null) => { if (files?.length) void w.upload(Array.from(files)); };

  return (
    <>
      {!hasFiles && w.options.saved_imports && <SavedImports w={w} />}
      <section className={"migration-panel migration-welcome" + (hasFiles ? " migration-adding" : "")}>
        <div className="migration-guide">
          <h2 tabIndex={-1}>Move from Monarch</h2>
          <p>Hearth suggests a destination for each account. Review them one by one before adding transactions and balance history.</p>
          <ol>
            <li>
              <Icon name="accounts" size={18} />
              <div>
                <strong>{checkSync ? "Check your bank sync" : hasBanks ? "Your banks are connected" : "Connect the banks you still use"}</strong>
                <p>{checkSync
                  ? (w.localOnly ? "Local-only mode pauses bank sync." : "A bank needs attention or hasn’t synced yet.") + " Sync first so Hearth can check recent activity, or import history now."
                  : hasBanks ? "Let the first sync finish, then match each export to a connected account. Closed accounts can stay manual."
                    : "Sync first for easier matching. You can also import now and link a bank later."}</p>
                <div className="migration-inline">
                  {checkSync && <button type="button" className="migration-link" disabled={w.checking} onClick={() => {
                    pendingConnectionHealth.current = true;
                    navigateToAccounts();
                  }}>Check connections <Icon name="chevron-right" size={14} /></button>}
                  <button type="button" className="migration-link" disabled={!w.isWritable || w.checking} onClick={connect}>
                    {hasBanks ? "Connect another bank" : "Connect a bank"} <Icon name="chevron-right" size={14} />
                  </button>
                </div>
              </div>
            </li>
            <li>
              <Icon name="import" size={18} />
              <div>
                <strong>In Monarch, open Settings → Data</strong>
                <p>On the web, select <b>Download transactions</b>. For net worth history, choose the accounts under <b>Download account balances</b> and download that CSV too.</p>
                <a className="migration-link" href="https://help.monarch.com/hc/en-us/articles/15526600975764-Downloading-Transaction-or-Account-History" target="_blank" rel="noreferrer">
                  Monarch’s export guide <Icon name="arrow-up-right" size={14} />
                </a>
                <details className="migration-cutoff">
                  <summary>Large exports or individual accounts</summary>
                  <p>For smaller date ranges, filter the Transactions page in Monarch before downloading. For one account, open Accounts, choose the account, then select Edit and the download option. Give different accounts distinct names before exporting.</p>
                </details>
              </div>
            </li>
          </ol>
        </div>
        <div className="migration-upload">
          <input hidden ref={inputRef} type="file" accept=".csv,text/csv" multiple
            aria-label="Monarch CSV files" onChange={(e) => { choose(e.target.files); e.target.value = ""; }} />
          <button type="button" className={"dropzone migration-drop" + (dragging ? " drag-active" : "")} disabled={w.checking}
            data-testid="import-dropzone"
            onClick={() => inputRef.current?.click()}
            onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
            onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); }}
            onDrop={(e) => { e.preventDefault(); setDragging(false); if (!w.checking) choose(e.dataTransfer.files); }}>
            <span className="migration-drop-icon"><Icon name="import" size={24} /></span>
            <strong>{dragging ? "Drop to add your exports" : hasFiles ? "Add more CSV files" : "Drop your Monarch CSV files here"}</strong>
            <span>Transactions, balances, or both · USD</span>
            <span>Up to 16 MB per batch after encoding</span>
            <span className="btn btn-primary">{hasFiles ? "Add files" : "Choose files"}</span>
          </button>
          <div className="migration-muted migration-icon-line">
            <Icon name="shield" size={15} />
            <span>Your vault automatically saves a private draft so you can pause and resume anytime. Delete it anytime under Your imports.</span>
          </div>
          <details className="migration-paste">
            <summary>Paste CSV instead</summary>
            <textarea aria-label="Paste Monarch CSV" className="textarea mono" rows={5}
              value={paste} placeholder="Paste rows including the column headers"
              onChange={(e) => setPaste(e.target.value)} />
            <button type="button" className="btn btn-sm" disabled={!paste.trim() || w.checking}
              onClick={() => { w.paste(paste); setPaste(""); }}>Preview &amp; Check Duplicates</button>
          </details>
        </div>
      </section>
      {w.checking && <div role="status" className="migration-note migration-icon-line"><Icon name="refresh" /> Reading exports and checking your ledger…</div>}
      {hasFiles && (
        <div className="migration-panel">
          <div className="migration-between">
            <h2 tabIndex={-1}>Selected files</h2>
            <button type="button" className="btn btn-ghost btn-sm"
              onClick={() => requestLeave(w.draft.stamp ? "You have unsaved draft changes." : "Clearing all removes these selected files and choices.", w.reset)}>
              {w.draft.stamp ? "Close draft" : "Clear all"}
            </button>
          </div>
          {files.map((file, i) => {
            const fileId = getFileId(file);
            const info = plan?.files[i];
            const hint = info?.needs_account && plan ? fileAccountHint(file.name, plan.accounts, w.options.accounts) : undefined;
            const currentText = Object.hasOwn(draftAccounts, fileId) ? draftAccounts[fileId] : (file.account ?? hint ?? "");
            return (
              <div className="migration-file" key={fileId}>
                <Icon name={info?.kind === "balances" ? "reports" : "list"} size={18} />
                <div>
                  <strong>{file.name}</strong>
                  {info && <p>{info.count.toLocaleString()} {info.kind} {file.account && " · " + file.account}</p>}
                  {(info?.needs_account || file.account) && (
                    <form className="migration-assignment" onSubmit={(e) => {
                      e.preventDefault();
                      const name = currentText.trim();
                      if (!name) return;
                      const updated = { ...file, account: name };
                      fileIds.current.set(updated, fileId);
                      w.changeFiles(files.map((f, index) => i === index ? updated : f));
                    }}>
                      <label>Which Monarch account is this file for?
                        <input list="migration-sources" name="account" className="input" required
                          placeholder="Choose or enter the account name"
                          value={currentText}
                          onChange={(e) => setDraftAccounts((prev) => ({ ...prev, [fileId]: e.target.value }))} />
                      </label>
                      <button className="btn btn-sm" disabled={w.checking}>Assign</button>
                      {hint && <span className="migration-hint">Suggested from the file name. Check it before assigning.</span>}
                    </form>
                  )}
                </div>
                <button type="button" className="btn btn-icon btn-ghost" aria-label={"Remove " + file.name}
                  onClick={() => {
                    const remaining = files.filter((_, j) => j !== i);
                    if (!remaining.length) {
                      requestLeave("Removing the final file closes this import and clears unsaved choices.", () => w.changeFiles(remaining));
                    } else {
                      w.changeFiles(remaining);
                    }
                  }}><Icon name="x" /></button>
              </div>
            );
          })}
          <datalist id="migration-sources">
            {Array.from(new Set([...(plan?.accounts.map((a) => a.name) ?? []), ...w.options.accounts.map((a) => a.name)])).map((name) => <option key={name} value={name} />)}
          </datalist>
          {plan && plan.files.some((f) => f.needs_account || !f.count) &&
            <div className="migration-note warning" role="alert">{plan.blockers.join(" ")}</div>}
          {plan && plan.warnings.length > 0 && <Diagnostics plan={plan} />}
          <div className="migration-actions">
            <button className="btn btn-primary" disabled={!plan || w.stale || w.checking || plan.files.some((f) => f.needs_account || !f.count)}
              onClick={() => w.setStep("accounts")}>Match accounts <Icon name="chevron-right" /></button>
          </div>
        </div>
      )}
      {!hasFiles && w.options.manual_ids.length > 0 && <LinkHistory w={w} connect={connect} />}
    </>
  );
}
