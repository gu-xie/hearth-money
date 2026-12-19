import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { App } from "../App";
import {
  applyDatePreset,
  buildActiveFilterChips,
  EMPTY_LEDGER_FILTER_STATE,
  parseLedgerFilterQuery,
  serializeLedgerFilterState,
} from "../ui/transactions/filterQuery";

describe("Triage & Ledger Multi-Facet Filter Engine & UI", () => {
  it("parses and serializes multi-facet filter queries bidirectionally", () => {
    const raw =
      'month:2026-12 -is:transfer is:outflow is:pending has:notes is:split amount:>=25 amount:<=200 account:"Sapphire Reserve" -account:Savings category:Dining category:Groceries -category:Housing tag:Tax -tag:Reimbursed blue bottle';
    const parsed = parseLedgerFilterQuery(raw);

    expect(parsed.month).toBe("2026-12");
    expect(parsed.transferMode).toBe("exclude");
    expect(parsed.direction).toBe("outflow");
    expect(parsed.postedStatus).toBe("pending");
    expect(parsed.notesFilter).toBe("has_notes");
    expect(parsed.splitFilter).toBe("only");
    expect(parsed.minAmount).toBe("25");
    expect(parsed.maxAmount).toBe("200");
    expect(parsed.accounts).toEqual(["Sapphire Reserve"]);
    expect(parsed.excludeAccounts).toEqual(["Savings"]);
    expect(parsed.categories).toEqual(["Dining", "Groceries"]);
    expect(parsed.excludeCategories).toEqual(["Housing"]);
    expect(parsed.tags).toEqual(["Tax"]);
    expect(parsed.excludeTags).toEqual(["Reimbursed"]);
    expect(parsed.text).toBe("blue bottle");

    const serialized = serializeLedgerFilterState(parsed);
    const reparsed = parseLedgerFilterQuery(serialized);
    expect(reparsed).toEqual(parsed);

    const chips = buildActiveFilterChips(parsed, new Date(2026, 11, 19));
    expect(chips.map((c) => c.label)).toEqual(
      expect.arrayContaining([
        "Account: Sapphire Reserve",
        "Not Account: Savings",
        "Category: Dining",
        "Category: Groceries",
        "Not Category: Housing",
        "Amount: $25–$200",
        "Outflows (−)",
        "Pending",
        "Hide Transfers",
        "Has Notes",
        "Split Rows",
        "Tag: #Tax",
        "Not Tag: #Reimbursed",
      ]),
    );
  });

  it("computes local date presets cleanly", () => {
    const fixedNow = new Date(2026, 11, 19); // 2026-12-19
    const thisMonth = applyDatePreset(EMPTY_LEDGER_FILTER_STATE, "this_month", fixedNow);
    expect(thisMonth.month).toBe("2026-12");
    expect(thisMonth.afterDate).toBe("");

    const lastMonth = applyDatePreset(EMPTY_LEDGER_FILTER_STATE, "last_month", fixedNow);
    expect(lastMonth.month).toBe("2026-11");

    const last30 = applyDatePreset(EMPTY_LEDGER_FILTER_STATE, "30d", fixedNow);
    expect(last30.afterDate).toBe("2026-11-20");
    expect(last30.beforeDate).toBe("2026-12-19");

    const ytd = applyDatePreset(EMPTY_LEDGER_FILTER_STATE, "ytd", fixedNow);
    expect(ytd.afterDate).toBe("2026-01-01");
    expect(ytd.beforeDate).toBe("2026-12-19");
  });

  it("filters transactions via Category multi-select, Exclusion, Amount presets, Status, Sort, and Reset", async () => {
    render(<App initialRoute="transactions" />);
    await screen.findByTestId("tx-row-0");

    // Switch to All Transactions so full ledger is visible
    fireEvent.click(screen.getByRole("tab", { name: "All Transactions" }));
    await screen.findByTestId("ledger-totals-strip");
    const filterBar = screen.getByTestId("ledger-filter-bar");

    // Open Category popover and multi-select Dining + Groceries
    fireEvent.click(within(filterBar).getByRole("button", { name: /^Category/i }));
    const catPopover = await screen.findByTestId("filter-popover-category");
    fireEvent.click(within(catPopover).getByLabelText("Dining"));
    fireEvent.click(within(catPopover).getByLabelText("Groceries"));

    // Active filter pills appear for both categories & query string syncs
    expect(within(filterBar).getByRole("button", { name: "Remove Category: Dining" })).toBeInTheDocument();
    expect(within(filterBar).getByRole("button", { name: "Remove Category: Groceries" })).toBeInTheDocument();
    const searchInput = within(filterBar).getByPlaceholderText(/Search or filter/i) as HTMLInputElement;
    expect(searchInput.value).toContain("category:Dining");
    expect(searchInput.value).toContain("category:Groceries");

    // Escape closes the open popover cleanly
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("filter-popover-category")).not.toBeInTheDocument();
    });

    // Remove one category pill individually
    fireEvent.click(within(filterBar).getByRole("button", { name: "Remove Category: Groceries" }));
    expect(within(filterBar).queryByRole("button", { name: "Remove Category: Groceries" })).not.toBeInTheDocument();
    expect(within(filterBar).getByRole("button", { name: "Remove Category: Dining" })).toBeInTheDocument();

    // Open Amount popover and pick Outflows + Over $100
    fireEvent.click(within(filterBar).getByRole("button", { name: /^Amount/i }));
    const amtPopover = await screen.findByTestId("filter-popover-amount");
    fireEvent.click(within(amtPopover).getByRole("button", { name: "Outflows (−)" }));
    fireEvent.click(within(amtPopover).getByRole("button", { name: "Over $100" }));
    expect(searchInput.value).toContain("is:outflow");
    expect(searchInput.value).toContain("amount:>100");
    fireEvent.keyDown(window, { key: "Escape" });

    // Sort by Largest amount and verify Reset filters restores everything
    const sortSelect = within(filterBar).getByLabelText("Sort transactions") as HTMLSelectElement;
    fireEvent.change(sortSelect, { target: { value: "amount_desc" } });
    expect(sortSelect.value).toBe("amount_desc");

    fireEvent.click(within(filterBar).getByRole("button", { name: "Reset filters" }));
    expect(searchInput.value).toBe("");
    expect(sortSelect.value).toBe("date_desc");
    expect(within(filterBar).queryByRole("button", { name: "Remove Category: Dining" })).not.toBeInTheDocument();
  }, 15_000);

  it("filters by Account and Date range via popovers and keeps Privacy Blur safe on totals strip", async () => {
    render(<App initialRoute="transactions" />);
    await screen.findByTestId("tx-row-0");

    fireEvent.click(screen.getByRole("tab", { name: "All Transactions" }));
    await screen.findByTestId("ledger-totals-strip");

    // Open Account popover and search + exclude an account
    const filterBar = screen.getByTestId("ledger-filter-bar");
    fireEvent.click(within(filterBar).getByRole("button", { name: "Account" }));
    const acctPopover = await screen.findByTestId("filter-popover-account");
    fireEvent.click(within(acctPopover).getByRole("button", { name: "Exclude" }));
    const firstCheckbox = within(acctPopover).getAllByRole("checkbox")[0];
    fireEvent.click(firstCheckbox);
    expect(within(filterBar).getByRole("button", { name: /Remove Not Account:/i })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });

    // Open Date popover and pick Last Month
    fireEvent.click(within(filterBar).getByRole("button", { name: /^Date/i }));
    const datePopover = await screen.findByTestId("filter-popover-date");
    fireEvent.click(within(datePopover).getByRole("button", { name: "Last Month" }));
    expect(within(filterBar).getByRole("button", { name: /Remove Date: Last Month/i })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });

    // Privacy Blur (P) blurs every MoneyCell inside the live totals strip too
    fireEvent.keyDown(window, { key: "p" });
    const totalsStrip = screen.getByTestId("ledger-totals-strip");
    const totalsMoneyCells = within(totalsStrip).queryAllByTestId("money-cell");
    for (const cell of totalsMoneyCells) {
      expect(cell).toHaveClass("privacy-blur");
    }
  }, 15_000);

  it("keeps Hide Transfers inside Triage Inbox and ignores partial/invalid decimal drafts until valid", async () => {
    render(<App initialRoute="transactions" />);
    await screen.findByTestId("tx-row-0");

    const filterBar = screen.getByTestId("ledger-filter-bar");
    // Clicking Hide Transfers in Triage Inbox must NOT switch to All Transactions
    expect(screen.getByRole("tab", { name: "Triage Inbox" })).toHaveAttribute("aria-selected", "true");
    fireEvent.click(within(filterBar).getByRole("button", { name: "Hide Transfers" }));
    expect(screen.getByRole("tab", { name: "Triage Inbox" })).toHaveAttribute("aria-selected", "true");
    expect(within(filterBar).getByRole("button", { name: "Remove Hide Transfers" })).toBeInTheDocument();

    // Typing "." or "12.3.4" into Min Amount must not create bogus active chips or invalid query tokens
    fireEvent.click(within(filterBar).getByRole("button", { name: /^Amount/i }));
    const amtPopover = await screen.findByTestId("filter-popover-amount");
    const minInput = within(amtPopover).getByLabelText("Minimum amount") as HTMLInputElement;
    const searchInput = within(filterBar).getByPlaceholderText(/Search or filter/i) as HTMLInputElement;

    fireEvent.change(minInput, { target: { value: "." } });
    expect(minInput.value).toBe(".");
    expect(searchInput.value).not.toContain("amount:");
    expect(within(filterBar).queryByRole("button", { name: /Remove Amount:/i })).not.toBeInTheDocument();

    fireEvent.change(minInput, { target: { value: "12.3.4" } });
    expect(minInput.value).toBe("12.34");
    expect(searchInput.value).toContain("amount:>=12.34");
    expect(within(filterBar).getByRole("button", { name: "Remove Amount: ≥ $12.34" })).toBeInTheDocument();
  }, 15_000);
});
