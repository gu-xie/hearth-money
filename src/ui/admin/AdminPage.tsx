import React, { useCallback, useEffect, useState } from "react";
import { api } from "../../contracts/api";
import type {
  AdminHouseholdOverview,
  AdminPlatformInvite,
  AdminWaitlistEntry,
} from "../../contracts/types";
import { useApp } from "../../state/AppContext";
import { Icon } from "../shared/Icon";

export const AdminPage: React.FC = () => {
  const { currentUser, pushToast, setRoute } = useApp();
  const isSuperadmin = currentUser?.platform_role === "superadmin";

  const [waitlist, setWaitlist] = useState<AdminWaitlistEntry[]>([]);
  const [invites, setInvites] = useState<AdminPlatformInvite[]>([]);
  const [households, setHouseholds] = useState<AdminHouseholdOverview[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteTrialDays, setInviteTrialDays] = useState("14");
  const [inviteComped, setInviteComped] = useState(false);
  const [inviteNote, setInviteNote] = useState("");
  const [lastInviteMessage, setLastInviteMessage] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [confirmActionKey, setConfirmActionKey] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    if (!isSuperadmin) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const [wl, inv, hh] = await Promise.all([
        api.getAdminWaitlist(),
        api.getAdminInvites(),
        api.getAdminHouseholds(),
      ]);
      setWaitlist(wl);
      setInvites(inv);
      setHouseholds(hh);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to load admin console";
      setLoadError(msg);
      pushToast(msg);
    } finally {
      setLoading(false);
    }
  }, [isSuperadmin, pushToast]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  if (!isSuperadmin) {
    return (
      <div className="card" style={{ padding: 24 }}>
        <h2 className="card-title">Superadmin Access Required</h2>
        <p style={{ color: "var(--text-muted)", fontSize: 13, marginTop: 8, marginBottom: 14 }}>
          Only platform superadmins can manage invite-only access and household trials.
        </p>
        <button type="button" className="btn btn-sm btn-primary" onClick={() => setRoute("dashboard")}>
          Back to Dashboard
        </button>
      </div>
    );
  }

  const isBusy = busyKey !== null;

  const handleCreateInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inviteEmail.trim() || isBusy) return;
    setBusyKey("create-invite");
    try {
      const res = await api.createAdminInvite({
        email: inviteEmail.trim(),
        trial_days: Math.max(1, Number(inviteTrialDays) || 14),
        comped: inviteComped,
        note: inviteNote.trim(),
      });
      setLastInviteMessage(res.invite_message);
      setInviteEmail("");
      setInviteNote("");
      setInviteTrialDays("14");
      setInviteComped(false);
      pushToast(`Whitelisted ${res.invite.email}`);
      await loadAll();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to create invite");
    } finally {
      setBusyKey(null);
    }
  };

  const handleApproveWaitlist = async (id: string) => {
    setBusyKey(`approve:${id}`);
    try {
      const res = await api.approveAdminWaitlist(id);
      setLastInviteMessage(res.invite_message);
      pushToast(`Approved ${res.invite.email}`);
      await loadAll();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to approve waitlist entry");
    } finally {
      setBusyKey(null);
    }
  };

  const handleDismissWaitlist = async (id: string) => {
    setBusyKey(`dismiss:${id}`);
    try {
      await api.dismissAdminWaitlist(id);
      setConfirmActionKey(null);
      pushToast("Waitlist request dismissed");
      await loadAll();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to dismiss waitlist entry");
    } finally {
      setBusyKey(null);
    }
  };

  const handleRevokeInvite = async (id: string) => {
    setBusyKey(`revoke:${id}`);
    try {
      await api.revokeAdminInvite(id);
      setConfirmActionKey(null);
      pushToast("Invite revoked");
      await loadAll();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to revoke invite");
    } finally {
      setBusyKey(null);
    }
  };

  const handleExtendTrial = async (id: string, days: number) => {
    setBusyKey(`extend:${id}`);
    try {
      await api.extendHouseholdTrial(id, days);
      pushToast(`Extended trial by ${days} days`);
      await loadAll();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to extend trial");
    } finally {
      setBusyKey(null);
    }
  };

  const handleToggleComped = async (id: string, nextComped: boolean) => {
    setBusyKey(`comp:${id}`);
    try {
      await api.setHouseholdComped(id, nextComped);
      setConfirmActionKey(null);
      pushToast(nextComped ? "Household marked lifetime comped" : "Household switched to trial");
      await loadAll();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to update comped status");
    } finally {
      setBusyKey(null);
    }
  };

  const handleCopyText = async (text: string, label = "Invite message copied") => {
    try {
      await navigator.clipboard.writeText(text);
      pushToast(label);
    } catch {
      pushToast("Select and copy the invite message manually");
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {loadError && (
        <div
          className="auth-alert"
          role="alert"
          style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}
        >
          <span>{loadError}</span>
          <button type="button" className="btn btn-sm" onClick={() => void loadAll()}>
            Retry
          </button>
        </div>
      )}

      {lastInviteMessage && (
        <div className="card" role="status" style={{ padding: 14, borderColor: "var(--green)" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
            <div>
              <div className="section-label">Copyable Invite Message</div>
              <div style={{ fontSize: 13, marginTop: 4 }}>{lastInviteMessage}</div>
            </div>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => void handleCopyText(lastInviteMessage)}
              >
                Copy
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => setLastInviteMessage(null)}
                aria-label="Dismiss invite message"
              >
                <Icon name="x" size={12} />
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="card" style={{ padding: 16 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
          <h2 className="card-title">Whitelist New User</h2>
          <span className="badge badge-local">
            <Icon name="shield" size={11} />
            Invite-Only Mode
          </span>
        </div>
        <form
          onSubmit={(e) => void handleCreateInvite(e)}
          style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "flex-end" }}
        >
          <label style={{ display: "flex", flexDirection: "column", gap: 4, flex: "1 1 220px" }}>
            <span className="section-label">Google Email</span>
            <input
              type="email"
              className="input"
              placeholder="founder@gmail.com"
              value={inviteEmail}
              onChange={(e) => setInviteEmail(e.target.value)}
              required
            />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, width: 100 }}>
            <span className="section-label">Trial Days</span>
            <input
              type="number"
              className="input"
              min={1}
              max={365}
              value={inviteTrialDays}
              onChange={(e) => setInviteTrialDays(e.target.value)}
              disabled={inviteComped}
            />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, flex: "1 1 180px" }}>
            <span className="section-label">Note</span>
            <input
              type="text"
              className="input"
              placeholder="Beta cohort 1"
              value={inviteNote}
              onChange={(e) => setInviteNote(e.target.value)}
            />
          </label>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, paddingBottom: 8 }}>
            <input
              type="checkbox"
              checked={inviteComped}
              onChange={(e) => setInviteComped(e.target.checked)}
            />
            Comped (Lifetime Free)
          </label>
          <button type="submit" className="btn btn-primary" disabled={isBusy || !inviteEmail.trim()}>
            {busyKey === "create-invite" ? "Adding..." : "Add to Whitelist"}
          </button>
        </form>
      </div>

      <div className="card" style={{ padding: 16 }}>
        <h2 className="card-title" style={{ marginBottom: 12 }}>
          Waitlist Queue ({waitlist.filter((w) => w.status === "pending").length} pending)
        </h2>
        {loading ? (
          <div style={{ color: "var(--text-muted)", fontSize: 13 }}>Loading waitlist...</div>
        ) : waitlist.length === 0 ? (
          <div style={{ color: "var(--text-muted)", fontSize: 13 }}>No waitlist requests yet.</div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {waitlist.map((entry) => {
              const dismissConfirmKey = `dismiss:${entry.id}`;
              return (
                <div
                  key={entry.id}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 12,
                    padding: "8px 10px",
                    borderRadius: 8,
                    background: "var(--surface-2)",
                  }}
                >
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 13 }}>
                      {entry.email} {entry.name ? `· ${entry.name}` : ""}
                    </div>
                    {entry.note && (
                      <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{entry.note}</div>
                    )}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span className="badge">{entry.status}</span>
                    {entry.status === "pending" && (
                      <>
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={isBusy}
                          onClick={() => void handleApproveWaitlist(entry.id)}
                        >
                          {busyKey === `approve:${entry.id}` ? "Approving..." : "Approve"}
                        </button>
                        {confirmActionKey === dismissConfirmKey ? (
                          <>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              disabled={isBusy}
                              onClick={() => void handleDismissWaitlist(entry.id)}
                            >
                              {busyKey === dismissConfirmKey ? "Dismissing..." : "Confirm Dismiss"}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost"
                              disabled={isBusy}
                              onClick={() => setConfirmActionKey(null)}
                            >
                              Cancel
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            disabled={isBusy}
                            onClick={() => setConfirmActionKey(dismissConfirmKey)}
                          >
                            Dismiss
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="card" style={{ padding: 16 }}>
        <h2 className="card-title" style={{ marginBottom: 12 }}>
          Allowlist Invites ({invites.length})
        </h2>
        {loading ? (
          <div style={{ color: "var(--text-muted)", fontSize: 13 }}>Loading allowlist invites...</div>
        ) : invites.length === 0 ? (
          <div style={{ color: "var(--text-muted)", fontSize: 13 }}>No allowlist invites yet.</div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {invites.map((inv) => {
              const revokeConfirmKey = `revoke:${inv.id}`;
              const inviteBlurb = `You're invited to Hearth Money! Sign in with Google (${inv.email}) at ${typeof window !== "undefined" ? window.location.origin : "https://hearthmoney.app"} to create your household.`;
              return (
                <div
                  key={inv.id}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 12,
                    padding: "8px 10px",
                    borderRadius: 8,
                    background: "var(--surface-2)",
                  }}
                >
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 13 }}>{inv.email}</div>
                    <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                      {inv.comped ? "Comped (Lifetime)" : `${inv.trial_days}-day trial`}
                      {inv.note ? ` · ${inv.note}` : ""}
                    </div>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span className="badge">{inv.status}</span>
                    {inv.status === "pending" && (
                      <>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={isBusy}
                          onClick={() => void handleCopyText(inviteBlurb, `Copied invite for ${inv.email}`)}
                        >
                          Copy Invite
                        </button>
                        {confirmActionKey === revokeConfirmKey ? (
                          <>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              disabled={isBusy}
                              onClick={() => void handleRevokeInvite(inv.id)}
                            >
                              {busyKey === revokeConfirmKey ? "Revoking..." : "Confirm Revoke"}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost"
                              disabled={isBusy}
                              onClick={() => setConfirmActionKey(null)}
                            >
                              Cancel
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            disabled={isBusy}
                            onClick={() => setConfirmActionKey(revokeConfirmKey)}
                          >
                            Revoke
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="card" style={{ padding: 16 }}>
        <h2 className="card-title" style={{ marginBottom: 12 }}>
          Households ({households.length})
        </h2>
        {loading ? (
          <div style={{ color: "var(--text-muted)", fontSize: 13 }}>Loading households...</div>
        ) : households.length === 0 ? (
          <div style={{ color: "var(--text-muted)", fontSize: 13 }}>No households created yet.</div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {households.map((item) => {
              const isComped = item.household.subscription_status === "comped";
              const compConfirmKey = `comp:${item.household.id}`;
              return (
                <div
                  key={item.household.id}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    flexWrap: "wrap",
                    gap: 12,
                    padding: "10px 12px",
                    borderRadius: 8,
                    background: "var(--surface-2)",
                  }}
                >
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 13 }}>{item.household.name}</div>
                    <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                      {item.member_count}/{item.household.max_members} members ·{" "}
                      {item.household.storage_mode} · {item.entitlement.status}
                      {item.entitlement.days_remaining !== null
                        ? ` (${item.entitlement.days_remaining}d left)`
                        : ""}
                      {item.primary_vault_device_name
                        ? ` · Vault: ${item.primary_vault_device_name}`
                        : " · No vault paired"}
                    </div>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={isBusy || isComped}
                      title={isComped ? "Lifetime comped households do not use trials" : undefined}
                      onClick={() => void handleExtendTrial(item.household.id, 14)}
                    >
                      {busyKey === `extend:${item.household.id}` ? "Extending..." : "+14d Trial"}
                    </button>
                    {confirmActionKey === compConfirmKey ? (
                      <>
                        <button
                          type="button"
                          className={`btn btn-sm ${isComped ? "btn-danger" : "btn-primary"}`}
                          disabled={isBusy}
                          onClick={() => void handleToggleComped(item.household.id, !isComped)}
                        >
                          {busyKey === compConfirmKey
                            ? "Updating..."
                            : isComped
                              ? "Confirm Remove Comp"
                              : "Confirm Mark Comped"}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          disabled={isBusy}
                          onClick={() => setConfirmActionKey(null)}
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        disabled={isBusy}
                        onClick={() => setConfirmActionKey(compConfirmKey)}
                      >
                        {isComped ? "Remove Comp" : "Mark Comped"}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
