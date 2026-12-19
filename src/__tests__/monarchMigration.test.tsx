import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { api, ApiError } from "../contracts/api";
import type { MonarchPreview } from "../contracts/monarch";
import { demoApi } from "../demo/demoApi";
import { looksLikeMonarch } from "../ui/import/files";

const file = (content: string, name = "transactions.csv") => new File([content], name, { type: "text/csv" });
const transaction = "Id,Date,Merchant,Account,Category,Amount,Notes,Tags\nabc,2023-08-02,Cedar Cafe,Old Checking,Outings,-23.00,On the road,Travel";
const balance = "Date,Account,Balance\n2023-08-31,Old Checking,123.45";
const upload = async (...files: File[]) => {
  fireEvent.change(await screen.findByLabelText("Monarch CSV files"), { target: { files } });
};
const button = (name: string | RegExp) => screen.findByRole("button", { name });
async function press(name: string | RegExp) {
  const target = await button(name);
  await waitFor(() => expect(target).toBeEnabled());
  fireEvent.click(target);
}
const edit = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const imported = () => demoApi.getTransactions({ q: "is:monarch" });

afterEach(() => { vi.restoreAllMocks(); });

describe("Guided Monarch migration", () => {
  it("hands a drop in Accounts to the wizard, combines files, and keeps a draft until discarded", async () => {
    render(<App initialRoute="accounts" />);
    await press(/Add Connection/i);
    const dialog = await screen.findByRole("dialog", { name: "Add Bank Connection" });
    fireEvent.click(await within(dialog).findByRole("button", { name: /Import .*Monarch/i }));
    fireEvent.drop(await within(dialog).findByTestId("modal-import-dropzone"), {
      dataTransfer: { files: [file(transaction), file(balance, "balances.csv")] },
    });
    await screen.findByText("Match your accounts");
    expect(screen.getByText("1 transaction · 1 balance")).toBeInTheDocument();
    expect(await imported()).toHaveLength(0);
    fireEvent.click(screen.getByRole("tab", { name: "Bank CSV" }));
    await press("Keep importing");
    expect(screen.getByLabelText("Destination for Old Checking")).toHaveValue("new");
    fireEvent.click(screen.getByRole("tab", { name: "QIF" }));
    await press("Discard and switch");
    expect(screen.getByRole("tab", { name: "QIF" })).toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getByRole("tab", { name: "Monarch CSV" }));
    expect(await screen.findByText("Move from Monarch")).toBeVisible();
    expect(screen.queryByText("transactions.csv")).not.toBeInTheDocument();
    expect(await imported()).toHaveLength(0);
  });

  it("assigns a one-account balance file, records a closing zero, and does not add it twice", async () => {
    render(<App initialRoute="import" />);
    await upload(file("Date,Balance\n2020-05-31,300.74", "savings.csv"));
    await screen.findByText(/Which Monarch account/);
    expect(await button("Match accounts")).toBeDisabled();
    edit(/Which Monarch account/, "Closed savings");
    await press("Assign");
    await press("Match accounts");
    await screen.findByText("Match your accounts");
    edit("Sharing for Closed savings", "private");
    edit("Closing date for Closed savings", "2020-05-31");
    await screen.findByText(/Choose a closing date/);
    expect(await button("Review balances")).toBeDisabled();
    edit("Closing date for Closed savings", "2020-06-02");
    await press("Review balances");
    await screen.findByText("Import Preview");
    expect(screen.getByText("Closed on 2020-06-02")).toBeVisible();
    expect(screen.queryByText("Choose categories")).not.toBeInTheDocument();
    await press("Import history");
    await screen.findByText("Import Committed");
    expect((await demoApi.getAccounts()).find((a) => a.name === "Closed savings"))
      .toMatchObject({ current_balance_cents: 0, visibility: "private", account_type: "savings" });
    await press("Import Another File");
    await upload(file("Date,Balance,Account\n2020-05-31,300.74,Closed savings"));
    await press("Review balances");
    expect(await screen.findByText("Everything is already up to date")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Import history" })).not.toBeInTheDocument();
  });

  it("requires a match decision and a warning acknowledgement before saving, then filters the review inbox", async () => {
    render(<App initialRoute="import" />);
    await upload(file([
      transaction,
      "def,2023-08-01,River Tram,Old Checking,Trips,-8.00,,",
      "ghi,2026-12-14,Whole Foods Market,Household Sapphire Reserve,Groceries,-142.85,,",
      "broken,2023-08-01,Market,Old Checking,Drinks,NaN,,",
    ].join("\n")));
    await press("Choose categories");
    edit("Category for Trips", "review");
    fireEvent.click(screen.getByLabelText(/Mark new categorized history as reviewed/));
    await press("Review import");
    const save = await button("Import history");
    expect(save).toBeDisabled();
    expect(screen.getByText("1 new transaction will be marked as reviewed.")).toBeVisible();
    await press("Same transaction");
    await screen.findByText("Review warnings first");
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/reviewed the warnings/));
    await press("Import history");
    await screen.findByText("Import Committed");
    const history = await imported();
    expect(history).toHaveLength(3);
    expect(history.find((tx) => tx.merchant_name === "Cedar Cafe")).toMatchObject({ is_reviewed: true, notes: "On the road" });
    expect(history.find((tx) => tx.merchant_name === "River Tram")).toMatchObject({ is_reviewed: false, category_id: null });
    await press("Review uncategorized");
    expect(await screen.findByText("River Tram", { selector: ".tx-merchant-text" })).toBeVisible();
    expect(screen.queryByText("Cedar Cafe")).not.toBeInTheDocument();
  });

  it("shows which new labels are shared for a private account and lets the user leave them out", async () => {
    render(<App initialRoute="import" />);
    await upload(file(transaction.replace(",Travel", ",Mountain pass")));
    await screen.findByText("Match your accounts");
    edit("Sharing for Old Checking", "private");
    await press("Choose categories");
    expect(screen.getByLabelText(/Include Monarch tags/)).toBeChecked();
    await press("Review import");
    expect(await screen.findByText(/New category and tag names are visible to your household/)).toBeVisible();
    expect(screen.getByText("Mountain pass")).toBeVisible();
    expect(await button("Import history")).toBeDisabled();
    await press("Edit categories");
    fireEvent.click(screen.getByLabelText(/Include Monarch tags/));
    edit("Category for Outings", "review");
    await press("Review import");
    expect(screen.queryByText("Mountain pass")).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/reviewed the warnings/)).not.toBeInTheDocument();
    await press("Import history");
    await screen.findByText("Import Committed");
    expect((await imported())[0]).toMatchObject({ category_id: null, tag_ids: [], notes: "On the road" });
  });

  it("can reuse mappings and tag preferences for another batch without repeating consent to bulk edits", async () => {
    render(<App initialRoute="import" />);
    await upload(file(transaction));
    await press("Choose categories");
    fireEvent.click(screen.getByLabelText(/Keep Monarch categories/));
    fireEvent.click(screen.getByLabelText(/Also recategorize matching/));
    fireEvent.click(screen.getByLabelText(/Mark new categorized history/));
    fireEvent.click(screen.getByLabelText(/Include Monarch tags/));
    const category = (await demoApi.getCategories()).find((c) => c.name === "Groceries")!;
    edit("Category for Outings", category.id);
    await press("Review import");
    await press("Import history");
    await screen.findByText("Import Committed");
    await press("Import Another File");
    await upload(file(transaction.replace("abc,2023-08-02", "def,2023-08-12")));
    await press("Choose categories");
    await press("Reuse previous choices");
    expect(screen.getByLabelText(/Keep Monarch categories/)).toBeChecked();
    expect(screen.getByLabelText("Category for Outings")).toHaveValue(category.id);
    expect(screen.getByLabelText(/Include Monarch tags/)).not.toBeChecked();
    expect(screen.getByLabelText(/Also recategorize matching/)).not.toBeChecked();
    expect(screen.getByLabelText(/Mark new categorized history/)).not.toBeChecked();
    await press("Review import");
    await press("Import history");
    await screen.findByText("Import Committed");
    const rows = await imported();
    expect(rows).toHaveLength(2);
    expect(rows.every((t) => t.category_id === category.id && !t.tag_ids.length)).toBe(true);
    expect(rows.filter((t) => t.is_reviewed)).toHaveLength(1);
  });

  it("recovers from a lost commit response by refreshing the real result instead of retrying a write", async () => {
    const commit = vi.spyOn(api, "commitMonarch").mockImplementationOnce(async (input, revision) => {
      await demoApi.commitMonarch(input, revision);
      throw new ApiError(503, "Connection interrupted while saving.");
    });
    render(<App initialRoute="import" />);
    await upload(file(transaction));
    await press("Choose categories");
    await press("Review import");
    await press("Import history");
    await screen.findByText("Connection interrupted while saving.");
    expect(await button("Import history")).toBeDisabled();
    await press("Refresh preview");
    await screen.findByText("Everything is already up to date");
    expect(await imported()).toHaveLength(1);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it("rejects late responses from an earlier mapping after a second choice", async () => {
    render(<App initialRoute="import" />);
    await upload(file(transaction));
    await press("Choose categories");
    let finish: () => void = () => {};
    const delayed = vi.spyOn(api, "previewMonarch").mockImplementationOnce(async (input) => {
      const plan = await demoApi.previewMonarch(input);
      return new Promise<MonarchPreview>((resolve) => { finish = () => resolve(plan); });
    });
    edit("Category for Outings", "review");
    await waitFor(() => expect(delayed).toHaveBeenCalledTimes(1));
    expect(await button("Review import")).toBeDisabled();
    edit("Category for Outings", "source");
    await press("Review import");
    await screen.findByText("1 new category");
    await act(async () => finish());
    expect(delayed.mock.calls[0][1]?.aborted).toBe(true);
    expect(screen.getByText("1 new category")).toBeInTheDocument();
    await press("Import history");
    await screen.findByText("Import Committed");
    expect((await imported())[0].category_id).toBeTruthy();
  });

  it("offers amount-only comparisons without merging them and allows skipping an entire account row by row", async () => {
    render(<App initialRoute="import" />);
    await upload(file(transaction + "\ndef,2026-12-13,Renamed purchase,Household Sapphire Reserve,Food,-142.85,,"));
    await press("Choose categories");
    await press("Review import");
    expect(await screen.findByText(/same amount as a ledger entry/)).toBeVisible();
    await press("Skip Cedar Cafe on 2023-08-02");
    await screen.findByText("Skipped for this import");
    await press("Include Cedar Cafe on 2023-08-02");
    await screen.findByText(/2 new transactions ·/);
    await press("Skip Cedar Cafe on 2023-08-02");
    await screen.findByText("Skipped for this import");
    const compare = await screen.findAllByRole("button", { name: "Compare amounts" });
    fireEvent.click(compare[0]);
    await screen.findByText(/In Hearth · Whole Foods Market/);
    await press("Link this entry");
    await press("Undo match");
    await press("Link this entry");
    await press("Save matches");
    await screen.findByText("Import Committed");
    expect(await imported()).toHaveLength(1);
    expect((await imported())[0].merchant_name).toBe("Whole Foods Market");
    expect((await demoApi.getAccounts()).some((a) => a.name === "Old Checking")).toBe(false);
  });

  it("routes bank statements with a running balance to Bank CSV", () => {
    expect(looksLikeMonarch("Date,Description,Amount,Account,Balance")).toBe(false);
    expect(looksLikeMonarch("Date,Merchant,Amount")).toBe(false);
    expect(looksLikeMonarch('"\uFEFFDate",Merchant,Account,Amount,Original Statement')).toBe(true);
    expect(looksLikeMonarch("Date,Account,Amount")).toBe(true);
  });

  it("recognizes a renamed account across batches and preserves different purchase IDs in the offline demo", async () => {
    render(<App initialRoute="import" />);
    const older = "Date,Account,Account ID,Merchant,Amount\n2022-03-10,Old card,source-a,Kiosk,-4.20";
    const withId = "Id,Date,Account,Account ID,Merchant,Amount\nfirst,2022-03-10,Old card,source-a,Kiosk,-4.20";
    await upload(file(older, "older.csv"), file(withId, "with-id.csv"));
    await press("Choose categories");
    await press("Review import");
    expect(await screen.findByText("Already in these files")).toBeVisible();
    await press("Import history");
    await screen.findByText("Import Committed");
    expect(await imported()).toHaveLength(1);
    await press("Import Another File");
    await upload(file(withId.replace("first,", "second,").replace("Old card", "Renamed card")));
    await screen.findByText("Match your accounts");
    expect(screen.getByLabelText("Destination for Renamed card")).toHaveValue((await imported())[0].account_id);
    await press("Choose categories");
    await press("Review import");
    await press("Import history");
    await screen.findByText("Import Committed");
    const rows = await imported();
    expect(rows).toHaveLength(2);
    expect(rows[0].account_id).toEqual(rows[1].account_id);
    await press("Import Another File");
    await upload(file(withId.replace("source-a", "source-b")));
    expect(await screen.findByText(/different Monarch account ID/)).toBeVisible();
    expect(await button("Choose categories")).toBeDisabled();
  });
});
