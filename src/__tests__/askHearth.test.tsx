import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api } from "../contracts/api";
import type { AiStatus, InsightsAnswer } from "../contracts/types";
import { AppProvider } from "../state/AppContext";
import { AskHearthModal } from "../ui/shared/AskHearthModal";
import { buildLedgerQueryFromSpec } from "../ui/shared/AskHearthResultCard";
import { RichMarkdown } from "../ui/shared/RichMarkdown";

const MOCK_AI_STATUS: AiStatus = {
  local_only_mode: true,
  decision_profile: {
    id: "off",
    name: "Off",
    role: "decision",
    kind: "off",
    endpoint: "",
    host: "127.0.0.1",
    model: "",
    privacy_scope: "on_this_host",
    enabled: false,
    auto_apply_threshold: 0.85,
  },
  insights_profile: {
    id: "local-ollama",
    name: "Ollama",
    role: "insights",
    kind: "openai_compatible",
    endpoint: "http://127.0.0.1:11434/v1",
    host: "127.0.0.1",
    model: "qwen2.5:7b-instruct",
    privacy_scope: "on_this_host",
    enabled: true,
  },
};

const SPEND_ANSWER: InsightsAnswer = {
  answer:
    "### Dining Overview\nYou spent **$420.50** across **6 transactions**.\n- Top driver: **Osteria Mozza** ($185.00)\n- Second: **Blue Bottle** ($42.50)",
  query_spec: {
    metric: "spend_by_category",
    start_date: "2026-11-01",
    end_date: "2026-11-30",
    category_names: ["Dining"],
    merchant_contains: null,
    include_transfers: false,
    limit: 15,
  },
  citations: [
    {
      transaction_id: "tx-1",
      merchant_name: "Osteria Mozza",
      posted_date: "2026-11-14",
      amount_cents: -18500,
    },
    {
      transaction_id: "tx-2",
      merchant_name: "Blue Bottle",
      posted_date: "2026-11-08",
      amount_cents: -4250,
    },
  ],
  provider_id: "local-ollama",
  privacy_scope: "on_this_host",
  latency_ms: 142,
  result: {
    total_cents: 42050,
    transaction_count: 6,
    breakdown: [
      { label: "Dining", amount_cents: 37800, count: 5 },
      { label: "Coffee & Cafes", amount_cents: 4250, count: 1 },
    ],
    summary_data: { total_spend_cents: 42050 },
    follow_ups: ["Break that down by merchant", "Compare that to last month"],
  },
};

const CASHFLOW_ANSWER: InsightsAnswer = {
  answer:
    "Net cash flow was **+$3,100.00** (38.8% savings rate).\n- **Income:** $8,000.00\n- **Expenses:** $4,900.00",
  query_spec: {
    metric: "income_vs_expense",
    start_date: "2026-11-01",
    end_date: "2026-11-30",
    category_names: [],
    merchant_contains: null,
    include_transfers: false,
    limit: 10,
  },
  citations: [],
  provider_id: "local-ollama",
  privacy_scope: "on_this_host",
  latency_ms: 118,
  result: {
    total_cents: 310000,
    transaction_count: 24,
    breakdown: [
      { label: "Income", amount_cents: 800000, count: 2 },
      { label: "Expenses", amount_cents: 490000, count: 22 },
      { label: "Net Cash Flow", amount_cents: 310000, count: 24 },
    ],
    summary_data: {
      income_cents: 800000,
      expense_cents: 490000,
      net_cents: 310000,
      savings_rate_pct: 38.8,
    },
    follow_ups: ["What were our top spending categories?"],
  },
};

const RECURRING_ANSWER: InsightsAnswer = {
  answer:
    "Tracking **2 recurring bills** totaling **$114.99**.\n- Price hike detected: **Netflix** at **$24.99** (+13.6%).",
  query_spec: {
    metric: "recurring_summary",
    start_date: "2026-12-01",
    end_date: "2026-12-31",
    category_names: [],
    merchant_contains: null,
    include_transfers: false,
    limit: 15,
  },
  citations: [],
  provider_id: "local-ollama",
  privacy_scope: "on_this_host",
  latency_ms: 95,
  result: {
    total_cents: 11499,
    transaction_count: 2,
    breakdown: [
      {
        label: "Netflix",
        amount_cents: 2499,
        count: 1,
        secondary_label: "monthly · next 2027-01-04",
        change_pct: 13.6,
        status: "price_hike",
      },
      {
        label: "Fiber Internet",
        amount_cents: 9000,
        count: 1,
        secondary_label: "monthly · next 2027-01-12",
        change_pct: null,
        status: "active",
      },
    ],
    summary_data: { total_recurring_cents: 11499, price_hike_count: 1 },
    follow_ups: ["What are our largest expenses this month?"],
  },
};

describe("RichMarkdown", () => {
  it("renders headings, bold, lists, tables, and highlights currency with optional privacy blur", () => {
    const md = [
      "## Monthly Summary",
      "You spent **$1,245.50** in November.",
      "- **Dining**: $420.00",
      "- **Groceries**: $825.50",
      "",
      "| Category | Amount |",
      "| --- | ---: |",
      "| Dining | $420.00 |",
      "| Groceries | $825.50 |",
      "",
      "[Safe link](https://example.com) and [Bad link](javascript:alert(1))",
    ].join("\n");

    const { container } = render(<RichMarkdown content={md} privacyBlur />);

    expect(screen.getByText("Monthly Summary")).toBeInTheDocument();
    expect(container.querySelectorAll("strong").length).toBeGreaterThanOrEqual(3);
    expect(container.querySelectorAll("li").length).toBe(2);
    expect(container.querySelector("table")).toBeInTheDocument();
    expect(container.querySelectorAll("tbody tr").length).toBe(2);

    // Safe https link is rendered; javascript: link is NOT rendered as an anchor
    const links = container.querySelectorAll("a");
    expect(links.length).toBe(1);
    expect(links[0]).toHaveAttribute("href", "https://example.com");

    // Money tokens receive tabular-nums and privacy-blur when privacyBlur is active
    const moneyTokens = container.querySelectorAll(".rich-md-money");
    expect(moneyTokens.length).toBeGreaterThanOrEqual(3);
    expect(moneyTokens[0].className).toContain("privacy-blur");
  });
});

describe("buildLedgerQueryFromSpec", () => {
  it("builds a clean full-month filter query with category and transfer exclusions", () => {
    const q = buildLedgerQueryFromSpec(SPEND_ANSWER.query_spec);
    expect(q).toBe("month:2026-11 -is:transfer is:outflow category:Dining");
  });
});

describe("AskHearthModal multi-turn drawer & visual cards", () => {
  beforeEach(() => {
    vi.spyOn(api, "getAiStatus").mockResolvedValue(MOCK_AI_STATUS);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders formatted Markdown, visual breakdown card, citations table, and sends history on follow-up", async () => {
    const askSpy = vi
      .spyOn(api, "askHearth")
      .mockResolvedValueOnce(SPEND_ANSWER)
      .mockResolvedValueOnce(CASHFLOW_ANSWER);

    const user = userEvent.setup();
    render(
      <AppProvider initialRoute="spend-pulse">
        <AskHearthModal open onClose={() => {}} />
      </AppProvider>,
    );

    // Route-aware suggestion chips appear before first turn
    expect(screen.getByText(/Suggested for this view/i)).toBeInTheDocument();

    const input = screen.getByLabelText("Ask Hearth about your finances");
    await user.type(input, "How much did we spend on dining last month?{enter}");

    // Formatted Markdown renders <strong> instead of literal "**$420.50**"
    await waitFor(() => {
      expect(screen.getByText("Dining Overview")).toBeInTheDocument();
    });
    expect(screen.queryByText(/\*\*\$420\.50\*\*/)).not.toBeInTheDocument();

    // Visual breakdown card + scope strip + supporting transactions table appear
    const breakdownCard = screen.getByTestId("ask-viz-breakdown");
    expect(within(breakdownCard).getByText("Total Spent")).toBeInTheDocument();
    expect(within(breakdownCard).getByText("Coffee & Cafes")).toBeInTheDocument();
    expect(screen.getByTestId("ask-scope-bar")).toHaveTextContent("Nov 1, 2026 – Nov 30, 2026");
    expect(screen.getByTestId("ask-citations-table")).toHaveTextContent("Osteria Mozza");

    // Follow-up chips appear and pass prior conversation history to api.askHearth
    const followUpBtn = screen.getByRole("button", { name: "Compare that to last month" });
    await user.click(followUpBtn);

    await waitFor(() => {
      expect(screen.getByTestId("ask-viz-cashflow")).toBeInTheDocument();
    });
    expect(askSpy).toHaveBeenCalledTimes(2);
    expect(askSpy.mock.calls[1][0]).toBe("Compare that to last month");
    expect(askSpy.mock.calls[1][1]).toHaveLength(1);
    expect(askSpy.mock.calls[1][1]?.[0].question).toBe(
      "How much did we spend on dining last month?",
    );

    // Both turns remain visible in the multi-turn thread
    expect(screen.getAllByTestId("ask-hearth-turn")).toHaveLength(2);

    // Clearing the thread via "New chat" resets turns cleanly
    await user.click(screen.getByRole("button", { name: "New chat" }));
    expect(screen.queryAllByTestId("ask-hearth-turn")).toHaveLength(0);
    expect(screen.getByText(/Suggested for this view/i)).toBeInTheDocument();
  });

  it("renders recurring price-hike table cleanly for subscription questions", async () => {
    vi.spyOn(api, "askHearth").mockResolvedValueOnce(RECURRING_ANSWER);
    const user = userEvent.setup();

    render(
      <AppProvider initialRoute="recurring">
        <AskHearthModal open onClose={() => {}} />
      </AppProvider>,
    );

    await user.click(screen.getByRole("button", { name: "Which subscriptions went up in price?" }));

    await waitFor(() => {
      expect(screen.getByTestId("ask-viz-recurring")).toBeInTheDocument();
    });
    const recCard = screen.getByTestId("ask-viz-recurring");
    expect(within(recCard).getByText("Netflix")).toBeInTheDocument();
    expect(within(recCard).getByText("Fiber Internet")).toBeInTheDocument();
    expect(within(recCard).getByText("+14% ↑")).toBeInTheDocument();
  });
});
