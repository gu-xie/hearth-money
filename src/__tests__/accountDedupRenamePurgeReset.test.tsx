import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../contracts/api";
import type { Account, Connection } from "../contracts/types";
import { AppProvider } from "../state/AppContext";
import { clearDataCache } from "../state/dataCache";
import { AccountsPage } from "../ui/accounts/AccountsPage";
import { CategoryStep } from "../ui/import/MappingSteps";
import { CategoriesManagerSection } from "../ui/settings/CategoriesManagerSection";
import { ResetVaultCard } from "../ui/settings/ResetVaultCard";
import type { MonarchInput, MonarchPreview } from "../contracts/monarch";
import type { Wizard } from "../ui/import/useMonarch";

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

  it("shows Keep Winner & Discard Duplicate modal when lossless merge has conflicts and calls keep_primary strategy", async () => {
    vi.spyOn(api, "getAccounts").mockResolvedValue([sampleAccount]);
    vi.spyOn(api, "getConnections").mockResolvedValue([sampleConn]);
    vi.spyOn(api, "getSyncSettings").mockResolvedValue({ enabled: true, interval_minutes: 360, lookback_days: 90 });
    vi.spyOn(api, "getConnectionLinks").mockResolvedValue([]);
    vi.spyOn(api, "getAccountDuplicates").mockResolvedValue([
      {
        primary_account_id: "acct-primary",
        primary_account_name: "Joint Checking (1364)",
        primary_connection_id: "conn-sfin-1",
        primary_institution_name: "Betterment - MemberA",
        primary_balance_cents: 250000,
        primary_transaction_count: 14,
        duplicate_account_id: "acct-dup",
        duplicate_account_name: "Joint Checking (1364)",
        duplicate_connection_id: "conn-sfin-1",
        duplicate_institution_name: "Betterment - MemberB",
        duplicate_balance_cents: 250000,
        duplicate_transaction_count: 18,
        institution_name: "Betterment - MemberA",
        account_type: "checking",
        mask: "1364",
        match_reason: "mask+transactions",
        overlapping_transactions: 10,
        merge_revision: "rev-ab",
        blockers: ["Conflicting user edits exist on overlapping transactions; reconcile them before merging."],
        keep_primary_blockers: [],
        swap_merge_revision: "rev-ba",
        swap_blockers: ["Conflicting user edits exist on overlapping transactions; reconcile them before merging."],
        swap_keep_primary_blockers: [],
      },
      {
        primary_account_id: "acct-struct-1",
        primary_account_name: "Joint Auto Loan (4444)",
        primary_connection_id: "conn-sfin-1",
        primary_institution_name: "Chase - MemberA",
        duplicate_account_id: "acct-struct-2",
        duplicate_account_name: "Joint Auto Loan (4444)",
        duplicate_connection_id: "conn-sfin-1",
        duplicate_institution_name: "Chase - MemberB",
        institution_name: "Chase - MemberA",
        account_type: "loan",
        mask: "4444",
        match_reason: "mask+name",
        overlapping_transactions: 0,
        merge_revision: "rev-loan",
        blockers: ["Both loan accounts are linked to tracked assets; unlink one asset before merging."],
        keep_primary_blockers: ["Both loan accounts are linked to tracked assets; unlink one asset before merging."],
      },
    ]);
    const mergeSpy = vi.spyOn(api, "mergeDuplicateAccount").mockResolvedValue({
      merged: true,
      primary_account_id: "acct-dup",
      removed_account_id: "acct-primary",
      moved_transactions: 0,
      deduplicated_transactions: 0,
      discarded_transactions: 14,
      moved_balances: 0,
      linked_connection_id: "conn-sfin-1",
    });

    render(<AppProvider><AccountsPage /></AppProvider>);
    const banner = await screen.findByTestId("duplicate-accounts-banner");
    expect(banner).toHaveTextContent(/Joint Checking \(1364\)/);

    // Structural blocker row stays disabled with "Resolve Conflicts First".
    const blockedBtn = screen.getByRole("button", { name: /Resolve Conflicts First/i });
    expect(blockedBtn).toBeDisabled();

    // Swap Winner on the first row so MemberB (18 txs) becomes the winner and MemberA (14 txs) is discarded.
    fireEvent.click(screen.getByRole("button", { name: /Swap Winner/i }));
    fireEvent.click(screen.getByRole("button", { name: /Keep Winner & Discard Duplicate/i }));

    const modal = await screen.findByTestId("keep-primary-duplicate-modal");
    expect(modal).toHaveTextContent(/Betterment - MemberB/);
    expect(modal).toHaveTextContent(/18 transactions/);
    expect(modal).toHaveTextContent(/Betterment - MemberA/);
    expect(modal).toHaveTextContent(/14 transactions will be deleted/);

    fireEvent.click(screen.getByTestId("confirm-keep-primary-duplicate-btn"));
    await waitFor(() =>
      expect(mergeSpy).toHaveBeenCalledWith("acct-dup", "acct-primary", "rev-ba", "keep_primary"),
    );
  });

  it("demoApi mergeDuplicateAccount with keep_primary discards duplicate transactions cleanly", async () => {
    await api.resetDemo();
    const accounts = await api.getAccounts();
    expect(accounts.length).toBeGreaterThanOrEqual(2);
    const primary = accounts[0];
    const dup = accounts[1];
    const beforeTxs = await api.getTransactions();
    const primCount = beforeTxs.filter((t) => t.account_id === primary.id).length;
    const dupCount = beforeTxs.filter((t) => t.account_id === dup.id).length;

    const res = await api.mergeDuplicateAccount(primary.id, dup.id, "demo-rev", "keep_primary");
    expect(res.merged).toBe(true);
    expect(res.moved_transactions).toBe(0);
    expect(res.discarded_transactions).toBe(dupCount);

    const afterTxs = await api.getTransactions();
    expect(afterTxs.filter((t) => t.account_id === primary.id).length).toBe(primCount);
    expect(afterTxs.filter((t) => t.account_id === dup.id).length).toBe(0);
  });

  it("allows inline account type correction and Decision API accept/discard review", async () => {
    const bonvoyAcct: Account = {
      ...sampleAccount,
      id: "acct-bonvoy",
      name: "Marriott BonvoyTM Premier (5308)",
      institution_name: "Chase Bank - MemberA",
      account_type: "checking",
      current_balance_cents: 0,
    };
    const explorerAcct: Account = {
      ...sampleAccount,
      id: "acct-explorer",
      name: "United Explorer (4493)",
      institution_name: "Chase Bank - MemberB",
      account_type: "checking",
      current_balance_cents: 0,
    };
    vi.spyOn(api, "getAccounts").mockResolvedValue([bonvoyAcct, explorerAcct]);
    vi.spyOn(api, "getConnections").mockResolvedValue([sampleConn]);
    vi.spyOn(api, "getSyncSettings").mockResolvedValue({ enabled: true, interval_minutes: 360, lookback_days: 90 });
    vi.spyOn(api, "getConnectionLinks").mockResolvedValue([]);
    vi.spyOn(api, "getAccountDuplicates").mockResolvedValue([]);
    vi.spyOn(api, "suggestAccountTypes").mockResolvedValue({
      available: true,
      provider: "Local demo",
      checked_count: 2,
      failed_count: 0,
      suggestions: [
        {
          account_id: "acct-bonvoy",
          account_name: "Marriott BonvoyTM Premier (5308)",
          institution_name: "Chase Bank - MemberA",
          current_type: "checking",
          suggested_type: "credit",
          confidence: 0.96,
        },
        {
          account_id: "acct-explorer",
          account_name: "United Explorer (4493)",
          institution_name: "Chase Bank - MemberB",
          current_type: "checking",
          suggested_type: "credit",
          confidence: 0.94,
        },
      ],
    });
    const updateSpy = vi
      .spyOn(api, "updateAccount")
      .mockImplementation(async (id, patch) => ({
        ...(id === "acct-bonvoy" ? bonvoyAcct : explorerAcct),
        ...patch,
      }));

    render(<AppProvider><AccountsPage /></AppProvider>);
    const select = await screen.findByLabelText("Account type for Marriott BonvoyTM Premier (5308)");
    fireEvent.change(select, { target: { value: "savings" } });
    await waitFor(() =>
      expect(updateSpy).toHaveBeenCalledWith("acct-bonvoy", { account_type: "savings" }),
    );
    updateSpy.mockClear();

    fireEvent.click(screen.getByRole("button", { name: /Check Account Types/i }));
    const banner = await screen.findByTestId("account-type-suggestions-banner");
    expect(banner).toHaveTextContent(/2 account type changes suggested by Decision API/i);

    // Discard the first suggestion (Marriott Bonvoy) and Accept the second (United Explorer).
    const discardButtons = screen.getAllByRole("button", { name: /^Discard$/i });
    fireEvent.click(discardButtons[0]);
    expect(banner).not.toHaveTextContent(/Marriott BonvoyTM Premier/);
    expect(updateSpy).not.toHaveBeenCalled();

    const acceptBtn = screen.getByRole("button", { name: /^Accept$/i });
    fireEvent.click(acceptBtn);
    await waitFor(() =>
      expect(updateSpy).toHaveBeenCalledWith("acct-explorer", { account_type: "credit" }),
    );
  });

  it("manages categories: create, inline edit, and delete with transaction reassignment", async () => {
    await api.resetDemo();
    render(<AppProvider><CategoriesManagerSection /></AppProvider>);
    const manager = await screen.findByTestId("categories-manager");
    expect(manager).toHaveTextContent(/Categories/);

    // Create a new custom category
    fireEvent.click(screen.getByRole("button", { name: /New Category/i }));
    const createForm = screen.getByTestId("create-category-form");
    fireEvent.change(screen.getByLabelText("Category name"), { target: { value: "Pet Boarding" } });
    fireEvent.change(screen.getByLabelText("Category group"), { target: { value: "Pets" } });
    fireEvent.submit(createForm);

    await waitFor(() => expect(manager).toHaveTextContent("Pet Boarding"));

    // Inline edit the created category
    fireEvent.click(screen.getByLabelText("Edit category Pet Boarding"));
    fireEvent.change(screen.getByLabelText("Edit name for Pet Boarding"), {
      target: { value: "Pet Care" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Save$/i }));
    await waitFor(() => expect(manager).toHaveTextContent("Pet Care"));

    // Delete the custom category
    fireEvent.click(screen.getByLabelText("Delete category Pet Care"));
    fireEvent.click(screen.getByRole("button", { name: /Confirm Delete/i }));
    await waitFor(() => expect(manager).not.toHaveTextContent("Pet Care"));
  });

  it("Monarch CategoryStep auto-maps category fallbacks via Decision API, persists Undo across remount, and gates sample/rebuild modes", async () => {
    const reviewSpy = vi.spyOn(api, "reviewMonarch").mockResolvedValue([
      { label: "cat:cat-dining", confidence: 0.96 },
      { label: "source", confidence: 0.93 },
    ]);

    let currentInput: MonarchInput = {
      files: [],
      mappings: {},
      category_mode: "hearth",
      category_mappings: {},
      recategorize_matches: false,
      mark_categorized_reviewed: false,
      skip_tags: false,
      resolutions: {},
      omitted_rows: [],
    };
    let autoMappedState: Record<string, { target: string; confidence: number; kind: "existing" | "new"; label: string }> = {};
    let clearedState: string[] = [];

    const editSpy = vi.fn((patchOrUpdater: unknown) => {
      const patch =
        typeof patchOrUpdater === "function"
          ? (patchOrUpdater as (i: MonarchInput) => Partial<MonarchInput> | null)(currentInput)
          : (patchOrUpdater as Partial<MonarchInput>);
      if (patch) currentInput = { ...currentInput, ...patch };
    });
    const setAutoMappedSpy = vi.fn((updater: unknown) => {
      autoMappedState =
        typeof updater === "function"
          ? (updater as (p: typeof autoMappedState) => typeof autoMappedState)(autoMappedState)
          : (updater as typeof autoMappedState);
    });
    const setClearedSpy = vi.fn((updater: unknown) => {
      clearedState =
        typeof updater === "function"
          ? (updater as (p: string[]) => string[])(clearedState)
          : (updater as string[]);
    });

    const plan: MonarchPreview = {
      revision: "rev-cat-1",
      created_categories: [],
      created_tags: [],
      files: [],
      accounts: [],
      categories: {
        "Coffee Shops": 5,
        Childcare: 3,
        Groceries: 2,
      },
      rows: [
        {
          row_index: 0,
          posted_date: "2026-12-01",
          merchant_name: "Blue Bottle",
          account_name: "Checking",
          amount_cents: -650,
          source_category: "Coffee Shops",
          category_name: "Coffee Shops",
          category_reason: "monarch",
          status: "new",
          reason: "new",
        },
        {
          row_index: 1,
          posted_date: "2026-12-02",
          merchant_name: "Daycare",
          account_name: "Checking",
          amount_cents: -120000,
          source_category: "Childcare",
          category_name: "Childcare",
          category_reason: "monarch",
          status: "new",
          reason: "new",
        },
      ],
      balance_conflicts: [],
      warnings: [],
      blockers: [],
      summary: {
        new_rows: 2,
        matched_rows: 0,
        repeated_rows: 0,
        pending_rows: 0,
        excluded_rows: 0,
        needs_review: 0,
        updated_rows: 0,
        linked_rows: 0,
        balance_new: 0,
        balance_duplicates: 0,
        balance_conflicts: 0,
        balance_replaced: 0,
        balance_excluded: 0,
        recategorized: 2,
        marked_reviewed: 0,
        uncategorized: 0,
        tags_added: 0,
        notes_added: 0,
        transfer_pairs: 0,
        accounts_created: 0,
        account_links_changed: 0,
        connected_accounts: 0,
        manual_accounts: 0,
        invalid_rows: 0,
      },
    };

    const makeWizard = (overrides: Partial<Wizard> = {}) =>
      ({
        input: currentInput,
        checking: false,
        saving: false,
        stale: false,
        example: false,
        isWritable: true,
        previousChoices: null,
        autoMappedCategories: autoMappedState,
        setAutoMappedCategories: setAutoMappedSpy,
        clearedCategories: clearedState,
        setClearedCategories: setClearedSpy,
        options: {
          accounts: [],
          categories: [
            {
              id: "cat-dining",
              group_name: "Food",
              name: "Dining & Drinks",
              icon: "utensils",
              color: "#e67e22",
              is_income: false,
              is_transfer: false,
              is_system: true,
              sort_order: 10,
            },
            {
              id: "cat-groceries",
              group_name: "Food",
              name: "Groceries",
              icon: "tag",
              color: "#46c392",
              is_income: false,
              is_transfer: false,
              is_system: true,
              sort_order: 20,
            },
          ],
          manual_ids: [],
          decision_review: {
            revision: "dec-cat-rev-1",
            providers: ["local (on this device)"],
            mode: "single" as const,
            minimum: 0.9,
            demo: false,
            category_mapping: true,
          },
        },
        edit: editSpy,
        setStep: vi.fn(),
        refreshOptions: vi.fn().mockResolvedValue(undefined),
        ...overrides,
      }) as unknown as Wizard;

    // 1. Sample mode (`example: true`) must NOT call reviewMonarch.
    const sampleRender = render(<CategoryStep w={makeWizard({ example: true })} plan={plan} />);
    expect(reviewSpy).not.toHaveBeenCalled();
    sampleRender.unmount();

    // 2. Normal writable Hearth mode writes Decision suggestions into `category_fallbacks`
    //    (leaving `category_mappings` empty so Hearth rules & history still run first).
    const firstRender = render(<CategoryStep w={makeWizard()} plan={plan} />);
    await waitFor(() => expect(reviewSpy).toHaveBeenCalledTimes(1));
    const [, sentQuestions] = reviewSpy.mock.calls[0];
    expect(sentQuestions).toEqual([
      { kind: "category", source: "Coffee Shops", direction: "outflow" },
      { kind: "category", source: "Childcare", direction: "outflow" },
    ]);

    expect(currentInput.category_mappings).toEqual({});
    expect(currentInput.category_fallbacks).toEqual({
      "Coffee Shops": "cat-dining",
      Childcare: "source",
    });

    // Re-render with updated lifted wizard state so banner displays and Undo works.
    firstRender.rerender(<CategoryStep w={makeWizard()} plan={plan} />);
    const banner = await screen.findByTestId("category-autofill-banner");
    expect(banner).toHaveTextContent(/Auto-mapped 2 categories/i);
    expect(banner).toHaveTextContent(/1 mapped to Hearth, 1 suggested as new/i);

    fireEvent.click(screen.getByRole("button", { name: /Undo auto-map/i }));
    expect(currentInput.category_fallbacks).toBeUndefined();
    expect(clearedState).toEqual(["Coffee Shops", "Childcare"]);
    firstRender.unmount();

    // 3. Remounting Step 3 with persisted `clearedCategories` must NOT re-apply undone mappings.
    const remount = render(<CategoryStep w={makeWizard()} plan={plan} />);
    await waitFor(() => expect(reviewSpy).toHaveBeenCalledTimes(2));
    expect(currentInput.category_fallbacks).toBeUndefined();
    expect(currentInput.category_mappings).toEqual({});
    remount.unmount();
  });
});
