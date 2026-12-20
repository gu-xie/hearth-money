import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../contracts/api";
import type { Account, Connection } from "../contracts/types";
import { AppProvider } from "../state/AppContext";
import { clearDataCache } from "../state/dataCache";
import { AccountsPage } from "../ui/accounts/AccountsPage";
import { ResetVaultCard } from "../ui/settings/ResetVaultCard";

const sampleAccount: Account = {
  id: "acct-chk-1",
  connection_id: "conn-sfin-1",
  owner_user_id: "user-alex",
  visibility: "shared",
  external_id: "sfin-ext-1",
  name: "TOTAL CHECKING XXXXXX4321",
  mask: "4321",
  institution_name: "Chase",
  account_type: "checking",
  account_subtype: null,
  currency: "USD",
  current_balance_cents: 420000,
  available_balance_cents: 420000,
  is_manual: false,
  is_hidden: false,
  is_name_custom: false,
  provider_name: "TOTAL CHECKING XXXXXX4321",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

const sampleConn: Connection = {
  id: "conn-sfin-1",
  owner_user_id: "user-alex",
  connector_kind: "simplefin",
  display_name: "Sam SimpleFIN",
  status: "healthy",
  last_sync_at: "2026-12-20T12:00:00Z",
  last_error: null,
  cursor_json: null,
  config_json: "{}",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-12-20T12:00:00Z",
};

describe("Account rename, joint-account dedup links, connection purge, and Reset Vault", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    clearDataCache();
  });

  it("renames an account inline, shows bank name subtitle, and resets back to bank name", async () => {
    let currentAccount: Account = { ...sampleAccount };
    vi.spyOn(api, "getAccounts").mockImplementation(async () => [currentAccount]);
    vi.spyOn(api, "getConnections").mockResolvedValue([sampleConn]);
    vi.spyOn(api, "getSyncSettings").mockResolvedValue({ enabled: true, interval_minutes: 360, lookback_days: 90 });
    vi.spyOn(api, "getConnectionLinks").mockResolvedValue([]);
    const updateSpy = vi.spyOn(api, "updateAccount").mockImplementation(async (_id, patch) => {
      if (patch.reset_name) {
        currentAccount = { ...currentAccount, name: "TOTAL CHECKING XXXXXX4321", is_name_custom: false };
      } else {
        currentAccount = { ...currentAccount, name: patch.name ?? currentAccount.name, is_name_custom: true };
      }
      return currentAccount;
    });

    render(<AppProvider><AccountsPage /></AppProvider>);
    await waitFor(() => expect(screen.getByText("TOTAL CHECKING XXXXXX4321")).toBeInTheDocument());

    fireEvent.click(screen.getByLabelText("Rename account TOTAL CHECKING XXXXXX4321"));
    const input = screen.getByLabelText("Rename TOTAL CHECKING XXXXXX4321");
    fireEvent.change(input, { target: { value: "Joint Checking" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(updateSpy).toHaveBeenCalledWith("acct-chk-1", { name: "Joint Checking" }));
    await waitFor(() => expect(screen.getByText("Joint Checking")).toBeInTheDocument());
    expect(screen.getByText("Bank: TOTAL CHECKING XXXXXX4321")).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("Rename account Joint Checking"));
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledWith("acct-chk-1", { reset_name: true }));
    await waitFor(() => expect(screen.getByText("TOTAL CHECKING XXXXXX4321")).toBeInTheDocument());
  });

  it("shows deduplicated joint accounts on a connection card and allows separating one", async () => {
    vi.spyOn(api, "getAccounts").mockResolvedValue([sampleAccount]);
    vi.spyOn(api, "getConnections").mockResolvedValue([sampleConn]);
    vi.spyOn(api, "getSyncSettings").mockResolvedValue({ enabled: true, interval_minutes: 360, lookback_days: 90 });
    vi.spyOn(api, "getConnectionLinks").mockResolvedValue([
      {
        connection_id: "conn-sfin-1",
        external_id: "sam-chk-joint",
        action: "linked",
        match_reason: "mask+balance",
        source_name: "Chase Total Checking",
        source_institution: "Chase",
        source_mask: "4321",
        account_id: "acct-chk-1",
        linked_account_name: "Joint Checking",
        linked_account_institution: "Chase",
        linked_account_mask: "4321",
        updated_at: "2026-12-20T12:00:00Z",
      },
    ]);
    const separateSpy = vi.spyOn(api, "separateConnectionLink").mockResolvedValue({
      separated: true,
      connection_id: "conn-sfin-1",
      external_id: "sam-chk-joint",
    });

    render(<AppProvider><AccountsPage /></AppProvider>);
    const dedupBtn = await screen.findByRole("button", { name: /1 joint account deduplicated/i });
    fireEvent.click(dedupBtn);
    expect(screen.getByText(/Linked to Joint Checking/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Separate" }));
    await waitFor(() => expect(separateSpy).toHaveBeenCalledWith("conn-sfin-1", "sam-chk-joint"));
  });

  it("offers Disconnect only vs Disconnect & Purge with confirmation checkbox when removing a bank feed", async () => {
    vi.spyOn(api, "getAccounts").mockResolvedValue([sampleAccount]);
    vi.spyOn(api, "getConnections").mockResolvedValue([sampleConn]);
    vi.spyOn(api, "getSyncSettings").mockResolvedValue({ enabled: true, interval_minutes: 360, lookback_days: 90 });
    vi.spyOn(api, "getConnectionLinks").mockResolvedValue([]);
    vi.spyOn(api, "getConnectionPurgePreview").mockResolvedValue({
      connection_id: "conn-sfin-1",
      display_name: "Sam SimpleFIN",
      preview_revision: "rev-sfin-1",
      account_count: 2,
      transaction_count: 145,
      balance_count: 30,
      linked_joint_account_count: 1,
      accounts: [],
    });
    const deleteSpy = vi.spyOn(api, "deleteConnection").mockResolvedValue({
      deleted: true,
      purged: true,
      id: "conn-sfin-1",
      purged_accounts: 2,
      purged_transactions: 145,
      purged_balances: 30,
    });

    render(<AppProvider><AccountsPage /></AppProvider>);
    const removeBtn = await screen.findByLabelText("Remove Sam SimpleFIN");
    fireEvent.click(removeBtn);

    await waitFor(() => expect(screen.getByText(/145/)).toBeInTheDocument());
    expect(screen.getByText(/1 deduplicated joint account synced by another household feed will remain untouched/i)).toBeInTheDocument();

    // Select Disconnect & purge
    fireEvent.click(screen.getByLabelText(/Disconnect & purge accounts and historical transactions/i));
    const confirmBtn = screen.getByTestId("confirm-remove-connection-btn");
    expect(confirmBtn).toBeDisabled();

    // Check confirmation checkbox -> enables Disconnect & Purge
    fireEvent.click(screen.getByLabelText(/I understand this will permanently delete these accounts/i));
    expect(confirmBtn).toBeEnabled();
    fireEvent.click(confirmBtn);

    await waitFor(() =>
      expect(deleteSpy).toHaveBeenCalledWith("conn-sfin-1", {
        purge: true,
        preview_revision: "rev-sfin-1",
      }),
    );
  });

  it("ResetVaultCard requires valid summary precondition, both acknowledgements, and exact RESET VAULT phrase", async () => {
    vi.spyOn(api, "getVaultSummary").mockResolvedValue({
      vault_instance_id: "vault-inst-1",
      vault_generation: 2,
      accounts: 5,
      transactions: 412,
      connections: 2,
      rules: 8,
      monarch_imports: 1,
      saved_reports: 2,
    });
    const resetSpy = vi.spyOn(api, "resetVault").mockResolvedValue({
      reset: true,
      wiped_accounts: 5,
      wiped_transactions: 412,
      wiped_connections: 2,
      wiped_imports: 1,
      cleared_ai_keys: true,
    });

    render(<AppProvider><ResetVaultCard /></AppProvider>);
    const openBtn = await screen.findByTestId("open-reset-vault-modal");
    fireEvent.click(openBtn);

    await waitFor(() => expect(screen.getByText(/412/)).toBeInTheDocument());
    expect(screen.getByRole("button", { name: /Export JSON/i })).toBeInTheDocument();
    expect(screen.getByText(/partial JSON backup/i)).toBeInTheDocument();

    const confirmBtn = screen.getByTestId("confirm-reset-vault-btn");
    expect(confirmBtn).toBeDisabled();

    // Check first box + wrong-case phrase -> still disabled
    fireEvent.click(screen.getByLabelText(/all accounts, transactions, bank feeds, rules/i));
    fireEvent.change(screen.getByLabelText(/Type RESET VAULT to confirm/i), {
      target: { value: "reset vault" },
    });
    expect(confirmBtn).toBeDisabled();

    // Check second box + padded whitespace phrase -> still disabled (exact match required)
    fireEvent.click(screen.getByLabelText(/I have exported a backup/i));
    fireEvent.change(screen.getByLabelText(/Type RESET VAULT to confirm/i), {
      target: { value: " RESET VAULT " },
    });
    expect(confirmBtn).toBeDisabled();

    // Optional AI keys + exact phrase -> enabled!
    fireEvent.click(screen.getByLabelText(/Also remove saved AI provider API keys/i));
    fireEvent.change(screen.getByLabelText(/Type RESET VAULT to confirm/i), {
      target: { value: "RESET VAULT" },
    });
    expect(confirmBtn).toBeEnabled();

    fireEvent.click(confirmBtn);
    await waitFor(() =>
      expect(resetSpy).toHaveBeenCalledWith({
        confirm_phrase: "RESET VAULT",
        acknowledge_permanent: true,
        clear_ai_keys: true,
        expected_vault_instance_id: "vault-inst-1",
        expected_vault_generation: 2,
      }),
    );
  });

  it("Astra H49: ResetVaultCard blocks submission when vault-summary fails to load a precondition", async () => {
    vi.spyOn(api, "getVaultSummary").mockRejectedValue(new Error("Vault offline"));
    const resetSpy = vi.spyOn(api, "resetVault");

    render(<AppProvider><ResetVaultCard /></AppProvider>);
    fireEvent.click(await screen.findByTestId("open-reset-vault-modal"));

    await waitFor(() => expect(screen.getByText(/Vault offline/)).toBeInTheDocument());
    fireEvent.click(screen.getByLabelText(/all accounts, transactions, bank feeds, rules/i));
    fireEvent.click(screen.getByLabelText(/I have exported a backup/i));
    fireEvent.change(screen.getByLabelText(/Type RESET VAULT to confirm/i), {
      target: { value: "RESET VAULT" },
    });
    expect(screen.getByTestId("confirm-reset-vault-btn")).toBeDisabled();
    expect(resetSpy).not.toHaveBeenCalled();
  });

  it("Astra M11: discards stale purge preview from a previously opened feed and blocks purge until current preview resolves", async () => {
    const connA: Connection = { ...sampleConn, id: "conn-a", display_name: "Feed A" };
    const connB: Connection = { ...sampleConn, id: "conn-b", display_name: "Feed B" };
    vi.spyOn(api, "getAccounts").mockResolvedValue([sampleAccount]);
    vi.spyOn(api, "getConnections").mockResolvedValue([connA, connB]);
    vi.spyOn(api, "getSyncSettings").mockResolvedValue({ enabled: true, interval_minutes: 360, lookback_days: 90 });
    vi.spyOn(api, "getConnectionLinks").mockResolvedValue([]);

    let resolveA!: (val: Awaited<ReturnType<typeof api.getConnectionPurgePreview>>) => void;
    let resolveB!: (val: Awaited<ReturnType<typeof api.getConnectionPurgePreview>>) => void;
    vi.spyOn(api, "getConnectionPurgePreview").mockImplementation((id) => {
      if (id === "conn-a") {
        return new Promise((res) => { resolveA = res; });
      }
      return new Promise((res) => { resolveB = res; });
    });

    render(<AppProvider><AccountsPage /></AppProvider>);
    fireEvent.click(await screen.findByLabelText("Remove Feed A"));
    fireEvent.click(screen.getByLabelText("Close remove feed dialog"));
    fireEvent.click(screen.getByLabelText("Remove Feed B"));

    // Select purge while Feed B preview is still loading -> confirm button stays disabled
    fireEvent.click(screen.getByLabelText(/Disconnect & purge accounts and historical transactions/i));
    expect(screen.getByTestId("confirm-remove-connection-btn")).toBeDisabled();

    // Feed A's stale response arrives late -> must be discarded!
    resolveA({
      connection_id: "conn-a",
      display_name: "Feed A",
      preview_revision: "rev-a",
      account_count: 9,
      transaction_count: 999,
      balance_count: 99,
      linked_joint_account_count: 0,
      accounts: [],
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(/999/)).toBeNull();
    expect(screen.getByTestId("confirm-remove-connection-btn")).toBeDisabled();

    // Feed B's real response arrives -> displays Feed B's exact counts
    resolveB({
      connection_id: "conn-b",
      display_name: "Feed B",
      preview_revision: "rev-b",
      account_count: 1,
      transaction_count: 42,
      balance_count: 5,
      linked_joint_account_count: 0,
      accounts: [],
    });
    await waitFor(() => expect(screen.getByText(/42/)).toBeInTheDocument());
  });

  it("Astra M8 + M15: demo keeps hidden accounts discoverable while filtering recurring, and AccountsPage merges duplicate suggestions", async () => {
    const { demoApi } = await import("../demo/demoApi");
    const acctsBefore = await demoApi.getAccounts();
    const firstAcct = acctsBefore[0];
    await demoApi.updateAccount(firstAcct.id, { is_hidden: true });
    const acctsAfterHide = await demoApi.getAccounts();
    expect(acctsAfterHide.some((a) => a.id === firstAcct.id && a.is_hidden)).toBe(true);
    const recurringAfterHide = await demoApi.getRecurring();
    expect(recurringAfterHide.every((r) => r.account_id !== firstAcct.id)).toBe(true);
    await demoApi.updateAccount(firstAcct.id, { is_hidden: false });

    vi.spyOn(api, "getAccounts").mockResolvedValue([sampleAccount]);
    vi.spyOn(api, "getConnections").mockResolvedValue([sampleConn]);
    vi.spyOn(api, "getSyncSettings").mockResolvedValue({ enabled: true, interval_minutes: 360, lookback_days: 90 });
    vi.spyOn(api, "getConnectionLinks").mockResolvedValue([]);
    vi.spyOn(api, "getAccountDuplicates").mockResolvedValue([
      {
        primary_account_id: "acct-1",
        primary_account_name: "Joint Checking",
        primary_connection_id: "conn-a",
        duplicate_account_id: "acct-dup-2",
        duplicate_account_name: "Joint Checking (Dup)",
        duplicate_connection_id: "conn-sfin-1",
        institution_name: "Chase",
        account_type: "checking",
        mask: "4321",
        match_reason: "mask+name",
        overlapping_transactions: 3,
        merge_revision: "merge-rev-1",
        blockers: [],
      },
    ]);
    const mergeSpy = vi.spyOn(api, "mergeDuplicateAccount").mockResolvedValue({
      merged: true,
      primary_account_id: "acct-1",
      removed_account_id: "acct-dup-2",
      moved_transactions: 2,
      deduplicated_transactions: 3,
      moved_balances: 1,
      linked_connection_id: "conn-sfin-1",
    });

    render(<AppProvider><AccountsPage /></AppProvider>);
    const banner = await screen.findByTestId("duplicate-accounts-banner");
    expect(banner).toHaveTextContent(/Joint Checking \(Dup\)/);
    fireEvent.click(screen.getByRole("button", { name: /Merge & Deduplicate/i }));
    await waitFor(() => expect(mergeSpy).toHaveBeenCalledWith("acct-1", "acct-dup-2", "merge-rev-1"));
  });

  it("M51: rejected demo reset with wrong confirmation phrase does not consume vault_generation", async () => {
    const summary = await api.getVaultSummary();
    await expect(
      api.resetVault({
        confirm_phrase: "WRONG PHRASE",
        acknowledge_permanent: true,
        expected_vault_instance_id: summary.vault_instance_id,
        expected_vault_generation: summary.vault_generation,
      }),
    ).rejects.toThrow(/Explicit confirmation required/i);

    // Retrying with the original summary's vault_generation must still succeed!
    const result = await api.resetVault({
      confirm_phrase: "RESET VAULT",
      acknowledge_permanent: true,
      expected_vault_instance_id: summary.vault_instance_id,
      expected_vault_generation: summary.vault_generation,
    });
    expect(result.reset).toBe(true);
  });

  it("M53: demo purge rejects stale preview_revision after account rename without count change", async () => {
    await api.resetDemo();
    const conns = await api.getConnections();
    const conn = conns[0];
    expect(conn).toBeDefined();
    const preview = await api.getConnectionPurgePreview(conn.id);
    expect(preview.accounts.length).toBeGreaterThan(0);

    // Rename an affected account without changing transaction or account count
    await api.updateAccount(preview.accounts[0].id, { name: "Renamed Before Purge" });

    // Submitting original preview_revision must fail as stale!
    await expect(
      api.deleteConnection(conn.id, {
        purge: true,
        preview_revision: preview.preview_revision,
      }),
    ).rejects.toThrow(/changed since the purge preview/i);

    // M54: Demo purge preview_revision is an opaque digest and never leaks private names/notes
    const tellerPreview = await api.getConnectionPurgePreview("conn-teller");
    expect(tellerPreview.preview_revision).toMatch(/^demo-rev-conn-teller-[0-9a-f]{16}$/);
    expect(tellerPreview.preview_revision).not.toMatch(/Sam|Private|Secret/i);
  });
});
