import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { api } from "../contracts/api";
import { assetCents, assetReference, type AssetAccess } from "../contracts/assets";
import { demoApi } from "../demo/demoApi";

afterEach(() => vi.restoreAllMocks());

const dialog = () => within(screen.getByRole("dialog"));
const edit = (label: string | RegExp, value: string) => fireEvent.change(dialog().getByLabelText(label), { target: { value } });
const press = async (name: string | RegExp) => {
  const scope = screen.queryByRole("dialog");
  const btn = await (scope ? within(scope) : screen).findByRole("button", { name });
  await waitFor(() => expect(btn).toBeEnabled());
  await act(async () => { fireEvent.click(btn); });
};
const providerAccess: AssetAccess = { zillow: false, vinaudit: false, local_only: false, demo: false };

describe("Asset tracking", () => {
  it("saves a linked home, backfills without changing today's equity and requires confirmation to replace", async () => {
    const save = vi.spyOn(api, "saveAsset");
    render(<App initialRoute="accounts" />);
    await press("Add asset");
    await screen.findByLabelText("Asset name");
    edit("Asset name", "Maple house");
    edit("Full value (USD)", "$530,000.25");
    edit("As of", "2025-02-03");
    edit(/Linked loan/, "acct-mortgage");
    expect(dialog().getByText(/Current equity/)).toBeVisible();
    await press("Save asset");
    await press("Edit asset Maple house");
    await screen.findByLabelText("New value (USD)");
    edit("New value (USD)", "425000");
    edit("As of", "2023-02-03");
    expect(dialog().getByText(/current value stays the same/)).toBeVisible();
    await press("Save changes");
    await press("Edit asset Maple house");
    await screen.findByText("Value history (2)");
    edit("New value (USD)", "530100.55");
    edit("As of", "2025-02-03");
    expect(dialog().getByRole("button", { name: "Save changes" })).toBeDisabled();
    fireEvent.click(dialog().getByRole("checkbox"));
    edit("New value (USD)", "530101.55");
    expect(dialog().getByRole("checkbox")).not.toBeChecked();
    fireEvent.click(dialog().getByRole("checkbox"));
    await press("Save changes");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ loan_id: "acct-mortgage",
      valuation: expect.objectContaining({ value_cents: 53010155, replace_cents: 53000025 }) }));
    const { assets } = await demoApi.getAssets();
    expect(assets).toHaveLength(1);
    const details = await demoApi.getAsset(assets[0].account_id);
    expect(details.history.map((h) => h.value_cents)).toEqual([53010155, 42500000]);
    expect(details.account.current_balance_cents).toBe(53010155);
  });

  it("keeps provider access and previews separate from saving a value", async () => {
    vi.spyOn(api, "getAssets").mockResolvedValue({ assets: [], access: providerAccess });
    const change = vi.spyOn(api, "changeAssetAccess").mockResolvedValue({ ...providerAccess, zillow: true });
    const estimate = vi.spyOn(api, "estimateAsset").mockResolvedValue({
      provider: "zillow", value_cents: 45000123, as_of_date: "2025-03-04",
    });
    const save = vi.spyOn(api, "saveAsset");
    render(<App initialRoute="accounts" />);
    await press("Add asset");
    await screen.findByLabelText("Asset name");
    edit("Asset name", "Test property");
    fireEvent.click(dialog().getByText("Zillow"));
    edit(/Zillow listing/, "https://www.zillow.com/homedetails/Test-Property/12345_zpid/?tracking=test");
    expect(dialog().getByText("Open listing on Zillow").closest("a")).toHaveAttribute("href", "https://www.zillow.com/homedetails/12345_zpid/");
    await press("Set up Zillow access");
    edit("Bridge access token", "fixture");
    await press("Save access");
    expect(change).toHaveBeenCalledOnce();
    expect(estimate).not.toHaveBeenCalled();
    await press("Get Zillow estimate");
    expect(estimate).toHaveBeenCalledWith("zillow", "12345");
    await press("Use estimate");
    expect(dialog().getByLabelText("Full value (USD)")).toHaveValue("450001.23");
    expect(save).not.toHaveBeenCalled();
    edit(/Zillow listing/, "6789");
    expect(dialog().getByLabelText("Full value (USD)")).toHaveValue("");
    await press("Get Zillow estimate");
    await press("Use estimate");
    await press("Save asset");
    expect(save).toHaveBeenCalledOnce();
    expect(save.mock.calls[0][0]).toMatchObject({
      reference: "6789", valuation: { provider: "zillow", as_of_date: "2025-03-04", value_cents: 45000123 },
    });
    expect(JSON.stringify(save.mock.calls)).not.toContain("fixture");
  });

  it("retains the manual car value if a lookup fails and clears the VIN on a type change", async () => {
    vi.spyOn(api, "getAssets").mockResolvedValue({ assets: [], access: { ...providerAccess, vinaudit: true } });
    const estimate = vi.spyOn(api, "estimateAsset").mockRejectedValue(new Error("No matching estimate"));
    const save = vi.spyOn(api, "saveAsset");
    render(<App initialRoute="accounts" />);
    await press("Add asset");
    await press("Vehicle");
    edit("Asset name", "Roadster");
    edit("Full value (USD)", "12500");
    fireEvent.click(dialog().getByText("VinAudit"));
    edit(/Vehicle identification/, "testcar0000000000");
    await press("Get VinAudit estimate");
    expect(estimate).toHaveBeenCalledWith("vinaudit", "TESTCAR0000000000");
    expect(await screen.findByText("No matching estimate")).toBeVisible();
    expect(dialog().getByLabelText("Full value (USD)")).toHaveValue("12500");
    await press("Valuable");
    expect(dialog().queryByLabelText(/Vehicle identification/)).toBeNull();
    await press("Save asset");
    expect(save.mock.calls[0][0]).toMatchObject({ kind: "valuable", reference: null, valuation: { value_cents: 1250000 } });
  });

  it("offers private manual tracking without exposing any access controls in demo", async () => {
    render(<App initialRoute="accounts" />);
    await press("Property & vehicles");
    await press("Track your first asset");
    await press("Vehicle");
    edit("Who can see it", "private");
    fireEvent.click(dialog().getByText("VinAudit"));
    expect(dialog().getByText(/Demo mode uses manual values/)).toBeVisible();
    expect(dialog().queryByRole("button", { name: /Get .*estimate|Set up .*access/ })).toBeNull();
    expect(within(dialog().getByLabelText(/Linked loan/)).queryByRole("option", { name: /Mortgage/ })).toBeNull();
    edit("Asset name", "Private car");
    edit("Full value (USD)", "0");
    await press("Save asset");
    expect((await demoApi.getAccounts()).find((a) => a.name === "Private car")).toMatchObject({
      current_balance_cents: 0, visibility: "private", account_subtype: "vehicle",
    });
  });

  it("opens the matching asset instead of adding its value twice", async () => {
    const existing = await demoApi.saveAsset({ name: "City house", kind: "real_estate", visibility: "shared",
      reference: null, loan_id: null, valuation: { as_of_date: "2024-01-01", value_cents: 49500000 } });
    render(<App initialRoute="accounts" />);
    await press("Add asset");
    await screen.findByLabelText("Asset name");
    edit("Asset name", "CITY HOUSE");
    expect(await screen.findByText(/is already in Accounts/)).toBeVisible();
    expect(dialog().getByRole("button", { name: "Save asset" })).toBeDisabled();
    await press("Update existing asset");
    await screen.findByText("Value history (1)");
    edit("New value (USD)", "506000");
    await press("Save changes");
    expect((await demoApi.getAssets()).assets).toHaveLength(1);
    expect((await demoApi.getAsset(existing.id)).history).toHaveLength(2);
  });

  it("parses USD to cents exactly and limits linked references to property IDs and VINs", () => {
    expect(assetCents("$1,200,000.09")).toBe(120000009);
    expect(assetCents("0.1")).toBe(10);
    for (const invalid of ["1e4", "-1", "1,0,0", "1.002", "", "90071992547409.92"]) expect(assetCents(invalid)).toBeNull();
    expect(assetReference("zillow", "https://zillow.com/homedetails/888_zpid/")).toBe("888");
    expect(assetReference("zillow", "https://zillow.com.invalid/homedetails/888_zpid/")).toBeNull();
    expect(assetReference("vinaudit", "INVALIDV1N0000000")).toBeNull();
  });
});
