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

    await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith("conn-sfin-1", { purge: true }));
  });

  it("ResetVaultCard requires both acknowledgements and exact RESET VAULT phrase before resetting", async () => {
    vi.spyOn(api, "getVaultSummary").mockResolvedValue({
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
    expect(screen.getByRole("link", { name: /Export JSON/i })).toHaveAttribute("href", "/api/v1/export/json");

    const confirmBtn = screen.getByTestId("confirm-reset-vault-btn");
    expect(confirmBtn).toBeDisabled();

    // Check first box + wrong-case phrase -> still disabled
    fireEvent.click(screen.getByLabelText(/all accounts, transactions, bank feeds, rules/i));
    fireEvent.change(screen.getByLabelText(/Type RESET VAULT to confirm/i), {
      target: { value: "reset vault" },
    });
    expect(confirmBtn).toBeDisabled();

    // Check second box + optional AI keys + exact phrase -> enabled!
    fireEvent.click(screen.getByLabelText(/I have exported a backup/i));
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
      }),
    );
  });
});
