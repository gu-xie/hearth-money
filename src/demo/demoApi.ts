import { assetKindOf, sameAssetName, type AssetDetails, type AssetIndex, type AssetSave } from "../contracts/assets";
import { demoBankMatch, demoMigration, demoOptions, emptyMigration } from "./monarch";
import type { MonarchInput } from "../contracts/monarch";
import type {
  Account,
  AiConnectivityResult,
  AiDiscoveryResult,
  AiStatus,
  ApplyRulesResponse,
  AskHistoryTurn,
  AuthStatus,
  BaselineWindow,
  CashFlowReport,
  CategorizeSummary,
  Category,
  CheckAiProviderInput,
  Connection,
  ConnectionAccountLinkInfo,
  ConnectionPurgePreview,
  ConnectionWithSyncResponse,
  ConnectorHealth,
  ConnectorKind,
  CreateTransactionInput,
  DecisionRequest,
  DecisionResponse,
  DeleteConnectionResult,
  DraftRuleResponse,
  AccountTypeSuggestionsResponse,
  CreateCategoryInput,
  DeleteCategoryResult,
  DuplicateAccountSuggestion,
  MergeDuplicateStrategy,
  UpdateCategoryInput,
  ImportCommitResponse,
  ImportPreviewResponse,
  ImportPreviewRow,
  InsightsAnswer,
  MergeDuplicateAccountResult,
  MockConnectorMode,
  NetworkLogEntry,
  NetWorthPoint,
  PlaidEnvironment,
  PlaidLinkTokenResponse,
  PrivacyScope,
  RecurringSeries,
  ResetVaultResult,
  Rule,
  RuleDryRunResult,
  RuleMatchPreview,
  SandboxClearSummary,
  SandboxSeedSummary,
  SandboxStatus,
  SavedReport,
  SpendPulseReport,
  SpendPulseRow,
  SyncResult,
  SyncSettings,
  Tag,
  Transaction,
  TransactionSplitInput,
  UpdateAiConfig,
  User,
  VaultResetSummary,
  UserRole,
  VarianceDriver,
  VaultPlaidConfig,
} from "../contracts/types";

export { SAMPLE_MONARCH_CSV } from "./sampleMonarchCsv";

interface OpUndoEntry {
  description: string;
  undo: () => void;
}

interface DemoState {
  migration: ReturnType<typeof emptyMigration>;
  currentUserId: string;
  demoVaultGeneration?: number;
  localOnlyMode: boolean;
  syncSettings: SyncSettings;
  plaidByoConfigured: boolean;
  plaidByoEnv: PlaidEnvironment;
  aiStatus: AiStatus;
  users: User[];
  connections: Connection[];
  accounts: Account[];
  categories: Category[];
  tags: Tag[];
  transactions: Transaction[];
  rules: Rule[];
  recurring: RecurringSeries[];
  savedReports: SavedReport[];
  networkLog: NetworkLogEntry[];
  undoStack: OpUndoEntry[];
  syncCounter: number;
}

const NOW_ISO = "2026-12-16T18:30:00Z";
const CURRENT_MONTH = "2026-12";
const AS_OF_DAY = 16;
const DAYS_IN_MONTH = 31;

function makeId(prefix: string, n: number): string {
  return `${prefix}-${String(n).padStart(4, "0")}`;
}

function buildInitialState(): DemoState {
  const users: User[] = [
    {
      id: "user-alex",
      email: "alex@hearth.local",
      display_name: "Alex Chen",
      role: "admin",
      created_at: "2025-12-01T00:00:00Z",
      updated_at: NOW_ISO,
    },
    {
      id: "user-sam",
      email: "sam@hearth.local",
      display_name: "Sam Rivera",
      role: "member",
      created_at: "2025-12-01T00:00:00Z",
      updated_at: NOW_ISO,
    },
  ];

  const connections: Connection[] = [
    {
      id: "conn-simplefin",
      owner_user_id: "user-alex",
      connector_kind: "simplefin",
      display_name: "SimpleFIN Bridge (Chase & Ally)",
      status: "healthy",
      last_sync_at: "2026-12-16T17:45:00Z",
      last_error: null,
      cursor_json: null,
      config_json: JSON.stringify({ institutions: ["Chase", "Ally Bank"] }),
      created_at: "2026-01-05T00:00:00Z",
      updated_at: "2026-12-16T17:45:00Z",
    },
    {
      id: "conn-teller",
      owner_user_id: "user-alex",
      connector_kind: "teller",
      display_name: "Teller BYO mTLS (Amex & CapOne)",
      status: "healthy",
      last_sync_at: "2026-12-16T17:42:00Z",
      last_error: null,
      cursor_json: null,
      config_json: JSON.stringify({ environment: "development" }),
      created_at: "2026-02-10T00:00:00Z",
      updated_at: "2026-12-16T17:42:00Z",
    },
    {
      id: "conn-plaid",
      owner_user_id: "user-alex",
      connector_kind: "plaid",
      display_name: "Plaid BYO (Vanguard & Rocket)",
      status: "needs_reauth",
      last_sync_at: "2026-12-14T09:12:00Z",
      last_error: "ITEM_LOGIN_REQUIRED: Vanguard MFA session expired",
      cursor_json: null,
      config_json: JSON.stringify({ environment: "development" }),
      created_at: "2026-01-12T00:00:00Z",
      updated_at: "2026-12-16T14:00:00Z",
    },
  ];

  const accounts: Account[] = [
    {
      id: "acct-checking",
      connection_id: "conn-simplefin",
      owner_user_id: "user-alex",
      visibility: "shared",
      external_id: "sf-chase-chk-4821",
      name: "Joint Checking",
      mask: "4821",
      institution_name: "Chase",
      account_type: "checking",
      account_subtype: "checking",
      currency: "USD",
      current_balance_cents: 1482050,
      available_balance_cents: 1441000,
      is_manual: false,
      is_hidden: false,
      created_at: "2026-01-05T00:00:00Z",
      updated_at: NOW_ISO,
    },
    {
      id: "acct-sapphire",
      connection_id: "conn-simplefin",
      owner_user_id: "user-alex",
      visibility: "shared",
      external_id: "sf-chase-cc-9012",
      name: "Household Sapphire Reserve",
      mask: "9012",
      institution_name: "Chase",
      account_type: "credit",
      account_subtype: "credit_card",
      currency: "USD",
      current_balance_cents: -341840,
      available_balance_cents: null,
      is_manual: false,
      is_hidden: false,
      created_at: "2026-01-05T00:00:00Z",
      updated_at: NOW_ISO,
    },
    {
      id: "acct-hys",
      connection_id: "conn-simplefin",
      owner_user_id: "user-alex",
      visibility: "shared",
      external_id: "sf-ally-sav-3319",
      name: "High-Yield Savings",
      mask: "3319",
      institution_name: "Ally Bank",
      account_type: "savings",
      account_subtype: "savings",
      currency: "USD",
      current_balance_cents: 4850000,
      available_balance_cents: 4850000,
      is_manual: false,
      is_hidden: false,
      created_at: "2026-01-05T00:00:00Z",
      updated_at: NOW_ISO,
    },
    {
      id: "acct-brokerage",
      connection_id: "conn-plaid",
      owner_user_id: "user-alex",
      visibility: "shared",
      external_id: "plaid-vg-1108",
      name: "Joint Index Brokerage",
      mask: "1108",
      institution_name: "Vanguard",
      account_type: "investment",
      account_subtype: "brokerage",
      currency: "USD",
      current_balance_cents: 41820000,
      available_balance_cents: null,
      is_manual: false,
      is_hidden: false,
      created_at: "2026-01-12T00:00:00Z",
      updated_at: NOW_ISO,
    },
    {
      id: "acct-mortgage",
      connection_id: "conn-plaid",
      owner_user_id: "user-alex",
      visibility: "shared",
      external_id: "plaid-rm-7740",
      name: "Home Mortgage",
      mask: "7740",
      institution_name: "Rocket Mortgage",
      account_type: "mortgage",
      account_subtype: "mortgage",
      currency: "USD",
      current_balance_cents: -31245000,
      available_balance_cents: null,
      is_manual: false,
      is_hidden: false,
      created_at: "2026-01-12T00:00:00Z",
      updated_at: NOW_ISO,
    },
    {
      id: "acct-alex-card",
      connection_id: "conn-teller",
      owner_user_id: "user-alex",
      visibility: "private",
      external_id: "tel-amex-1004",
      name: "Alex Personal Amex Gold",
      mask: "1004",
      institution_name: "American Express",
      account_type: "credit",
      account_subtype: "credit_card",
      currency: "USD",
      current_balance_cents: -68420,
      available_balance_cents: null,
      is_manual: false,
      is_hidden: false,
      created_at: "2026-02-10T00:00:00Z",
      updated_at: NOW_ISO,
    },
    {
      id: "acct-sam-card",
      connection_id: "conn-teller",
      owner_user_id: "user-sam",
      visibility: "private",
      external_id: "tel-capone-5590",
      name: "Sam Personal Venture X",
      mask: "5590",
      institution_name: "Capital One",
      account_type: "credit",
      account_subtype: "credit_card",
      currency: "USD",
      current_balance_cents: -41280,
      available_balance_cents: null,
      is_manual: false,
      is_hidden: false,
      created_at: "2026-02-10T00:00:00Z",
      updated_at: NOW_ISO,
    },
  ];

  const categories: Category[] = [
    { id: "cat-income", group_name: "Income", name: "Paychecks", icon: "wallet", color: "#4ade9a", is_income: true, is_transfer: false, is_system: true, sort_order: 1 },
    { id: "cat-dividends", group_name: "Income", name: "Interest & Dividends", icon: "trending-up", color: "#34d399", is_income: true, is_transfer: false, is_system: false, sort_order: 2 },
    { id: "cat-housing", group_name: "Housing", name: "Mortgage & HOA", icon: "home", color: "#7b889e", is_income: false, is_transfer: false, is_system: false, sort_order: 10 },
    { id: "cat-utilities", group_name: "Housing", name: "Utilities", icon: "zap", color: "#6cc0f5", is_income: false, is_transfer: false, is_system: false, sort_order: 11 },
    { id: "cat-groceries", group_name: "Food & Drink", name: "Groceries", icon: "shopping-cart", color: "#4ade9a", is_income: false, is_transfer: false, is_system: false, sort_order: 20 },
    { id: "cat-dining", group_name: "Food & Drink", name: "Dining", icon: "utensils", color: "#f0b44c", is_income: false, is_transfer: false, is_system: false, sort_order: 21 },
    { id: "cat-coffee", group_name: "Food & Drink", name: "Coffee & Cafes", icon: "coffee", color: "#d4a373", is_income: false, is_transfer: false, is_system: false, sort_order: 22 },
    { id: "cat-subs", group_name: "Bills & Subscriptions", name: "Subscriptions", icon: "repeat", color: "#f98a98", is_income: false, is_transfer: false, is_system: false, sort_order: 30 },
    { id: "cat-transport", group_name: "Transport", name: "Transit & Fuel", icon: "car", color: "#6cc0f5", is_income: false, is_transfer: false, is_system: false, sort_order: 40 },
    { id: "cat-shopping", group_name: "Lifestyle", name: "Shopping", icon: "bag", color: "#9aa2b0", is_income: false, is_transfer: false, is_system: false, sort_order: 50 },
    { id: "cat-health", group_name: "Health", name: "Health & Fitness", icon: "heart", color: "#4ade9a", is_income: false, is_transfer: false, is_system: false, sort_order: 60 },
    { id: "cat-travel", group_name: "Lifestyle", name: "Travel", icon: "plane", color: "#6cc0f5", is_income: false, is_transfer: false, is_system: false, sort_order: 70 },
    { id: "cat-transfer", group_name: "Transfers", name: "Credit Card Payment", icon: "arrows", color: "#6e7684", is_income: false, is_transfer: true, is_system: true, sort_order: 90 },
  ];

  const tags: Tag[] = [
    { id: "tag-tax", name: "Tax Deductible", color: "#4ade9a" },
    { id: "tag-reimb", name: "Reimbursable", color: "#6cc0f5" },
    { id: "tag-date", name: "Date Night", color: "#f0b44c" },
    { id: "tag-home", name: "Home Project", color: "#9aa2b0" },
    { id: "tag-hike", name: "Price Hike", color: "#f98a98" },
  ];

  const transactions: Transaction[] = [];
  let seq = 1;

  const pushTx = (tx: Omit<Transaction, "id" | "fingerprint" | "currency" | "created_at" | "updated_at"> & { id?: string }) => {
    const id = tx.id ?? makeId("tx", seq++);
    transactions.push({
      id,
      fingerprint: `fp-${tx.account_id}-${tx.posted_date}-${tx.amount_cents}-${tx.merchant_name.toLowerCase().replace(/[^a-z0-9]/g, "")}`,
      currency: "USD",
      created_at: `${tx.posted_date}T12:00:00Z`,
      updated_at: `${tx.posted_date}T12:00:00Z`,
      ...tx,
    });
  };

  // 12 Unreviewed Triage Inbox items in Dec 2026 (current month)
  const triageItems: Array<{
    date: string;
    account_id: string;
    merchant_name: string;
    raw_name: string;
    amount_cents: number;
    suggested: string;
    confidence: number;
    scores: Record<string, number>;
    is_pending?: boolean;
    notes?: string;
    tag_ids?: string[];
  }> = [
    {
      date: "2026-12-16",
      account_id: "acct-sapphire",
      merchant_name: "Osteria Mozza",
      raw_name: "TST* OSTERIA MOZZA #102",
      amount_cents: -16450,
      suggested: "cat-dining",
      confidence: 0.93,
      scores: { Dining: 0.93, "Coffee & Cafes": 0.04, Groceries: 0.02, Travel: 0.01 },
      is_pending: true,
      notes: "Anniversary dinner",
      tag_ids: ["tag-date"],
    },
    {
      date: "2026-12-16",
      account_id: "acct-sapphire",
      merchant_name: "Blue Bottle Coffee",
      raw_name: "SQ *BLUE BOTTLE COFFEE SEATTLE",
      amount_cents: -675,
      suggested: "cat-coffee",
      confidence: 0.95,
      scores: { "Coffee & Cafes": 0.95, Dining: 0.03, Groceries: 0.01, Shopping: 0.01 },
      is_pending: true,
    },
    {
      date: "2026-12-15",
      account_id: "acct-sapphire",
      merchant_name: "DoorDash - Din Tai Fung",
      raw_name: "DD *DOORDASH DINTAIFUNG",
      amount_cents: -7840,
      suggested: "cat-dining",
      confidence: 0.89,
      scores: { Dining: 0.89, Groceries: 0.07, Shopping: 0.03, "Coffee & Cafes": 0.01 },
    },
    {
      date: "2026-12-15",
      account_id: "acct-sapphire",
      merchant_name: "Whole Foods Market",
      raw_name: "WHOLEFDS MKT #10421",
      amount_cents: -14285,
      suggested: "cat-groceries",
      confidence: 0.97,
      scores: { Groceries: 0.97, Dining: 0.02, Shopping: 0.01 },
    },
    {
      date: "2026-12-14",
      account_id: "acct-sapphire",
      merchant_name: "Comcast Xfinity",
      raw_name: "COMCAST CABLE COMM *AUTOPAY",
      amount_cents: -9999,
      suggested: "cat-utilities",
      confidence: 0.91,
      scores: { Utilities: 0.91, Subscriptions: 0.07, Housing: 0.02 },
      notes: "Up from $85.00 last month",
      tag_ids: ["tag-hike"],
    },
    {
      date: "2026-12-14",
      account_id: "acct-alex-card",
      merchant_name: "Equinox Fitness",
      raw_name: "EQUINOX #412 MONTHLY",
      amount_cents: -21500,
      suggested: "cat-health",
      confidence: 0.94,
      scores: { "Health & Fitness": 0.94, Subscriptions: 0.05, Shopping: 0.01 },
    },
    {
      date: "2026-12-13",
      account_id: "acct-sapphire",
      merchant_name: "Target",
      raw_name: "TARGET T-1284 SEATTLE WA",
      amount_cents: -11860,
      suggested: "cat-shopping",
      confidence: 0.64,
      scores: { Shopping: 0.64, Groceries: 0.28, "Health & Fitness": 0.06, Dining: 0.02 },
      notes: "Mixed household + groceries — good split candidate",
    },
    {
      date: "2026-12-13",
      account_id: "acct-sapphire",
      merchant_name: "Netflix",
      raw_name: "NETFLIX.COM *STANDARD",
      amount_cents: -1799,
      suggested: "cat-subs",
      confidence: 0.98,
      scores: { Subscriptions: 0.98, Shopping: 0.01, Utilities: 0.01 },
      tag_ids: ["tag-hike"],
    },
    {
      date: "2026-12-12",
      account_id: "acct-sapphire",
      merchant_name: "DoorDash - Sushi Kashiba",
      raw_name: "DD *DOORDASH KASHIBA",
      amount_cents: -9420,
      suggested: "cat-dining",
      confidence: 0.88,
      scores: { Dining: 0.88, Groceries: 0.08, Travel: 0.02, Shopping: 0.02 },
    },
    {
      date: "2026-12-11",
      account_id: "acct-sapphire",
      merchant_name: "Shell Service Station",
      raw_name: "SHELL OIL 57442190",
      amount_cents: -5430,
      suggested: "cat-transport",
      confidence: 0.96,
      scores: { "Transit & Fuel": 0.96, Travel: 0.03, Shopping: 0.01 },
    },
    {
      date: "2026-12-10",
      account_id: "acct-sam-card",
      merchant_name: "Apple Store",
      raw_name: "APPLE.COM/BILL US",
      amount_cents: -12900,
      suggested: "cat-shopping",
      confidence: 0.72,
      scores: { Shopping: 0.72, Subscriptions: 0.24, Utilities: 0.04 },
    },
    {
      date: "2026-12-09",
      account_id: "acct-sapphire",
      merchant_name: "Stumptown Coffee Roasters",
      raw_name: "SQ *STUMPTOWN ROASTERS",
      amount_cents: -2250,
      suggested: "cat-coffee",
      confidence: 0.92,
      scores: { "Coffee & Cafes": 0.92, Groceries: 0.05, Dining: 0.03 },
    },
  ];

  for (const item of triageItems) {
    pushTx({
      account_id: item.account_id,
      external_id: `ext-triage-${seq}`,
      posted_date: item.date,
      authorized_date: item.date,
      amount_cents: item.amount_cents,
      raw_name: item.raw_name,
      merchant_name: item.merchant_name,
      category_id: item.confidence >= 0.85 ? item.suggested : null,
      notes: item.notes ?? "",
      is_pending: Boolean(item.is_pending),
      is_reviewed: false,
      is_hidden: false,
      is_transfer: false,
      transfer_pair_id: null,
      parent_transaction_id: null,
      ai_confidence: item.confidence,
      ai_provider_id: "local-clef",
      ai_suggested_category_id: item.suggested,
      ai_scores: item.scores,
      ai_privacy_scope: "on_this_host",
      ai_latency_ms: 12 + (seq % 7),
      user_locked_category: false,
      tag_ids: item.tag_ids ?? [],
    });
  }

  // Generate 12 months of realistic reviewed household transactions (2026-01 through 2026-12)
  const months = [
    "2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06",
    "2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12",
  ];

  months.forEach((ym, mIdx) => {
    const isCurrent = ym === CURRENT_MONTH;
    // Paychecks (biweekly on 1st and 15th)
    pushTx({
      account_id: "acct-checking",
      external_id: `ext-pay1-${ym}`,
      posted_date: `${ym}-01`,
      authorized_date: null,
      amount_cents: 465000,
      raw_name: "DIRECT DEP ACME SYSTEMS PAYROLL",
      merchant_name: "Acme Systems Payroll",
      category_id: "cat-income",
      notes: "",
      is_pending: false,
      is_reviewed: true,
      is_hidden: false,
      is_transfer: false,
      transfer_pair_id: null,
      parent_transaction_id: null,
      ai_confidence: null,
      ai_provider_id: null,
      ai_suggested_category_id: null,
      user_locked_category: true,
      tag_ids: [],
    });
    pushTx({
      account_id: "acct-checking",
      external_id: `ext-pay2-${ym}`,
      posted_date: `${ym}-15`,
      authorized_date: null,
      amount_cents: 465000,
      raw_name: "DIRECT DEP NORTHWEST BIO PAYROLL",
      merchant_name: "Northwest Bio Payroll",
      category_id: "cat-income",
      notes: "",
      is_pending: false,
      is_reviewed: true,
      is_hidden: false,
      is_transfer: false,
      transfer_pair_id: null,
      parent_transaction_id: null,
      ai_confidence: null,
      ai_provider_id: null,
      ai_suggested_category_id: null,
      user_locked_category: true,
      tag_ids: [],
    });

    // Interest
    pushTx({
      account_id: "acct-hys",
      external_id: `ext-int-${ym}`,
      posted_date: `${ym}-02`,
      authorized_date: null,
      amount_cents: 16200 + mIdx * 250,
      raw_name: "ALLY BANK INTEREST PAYMENT",
      merchant_name: "Ally Bank Interest",
      category_id: "cat-dividends",
      notes: "",
      is_pending: false,
      is_reviewed: true,
      is_hidden: false,
      is_transfer: false,
      transfer_pair_id: null,
      parent_transaction_id: null,
      ai_confidence: null,
      ai_provider_id: null,
      ai_suggested_category_id: null,
      user_locked_category: true,
      tag_ids: [],
    });

    // Mortgage on the 1st
    pushTx({
      account_id: "acct-checking",
      external_id: `ext-mort-${ym}`,
      posted_date: `${ym}-01`,
      authorized_date: null,
      amount_cents: -268000,
      raw_name: "ROCKET MORTGAGE ACH PAYMENT",
      merchant_name: "Rocket Mortgage",
      category_id: "cat-housing",
      notes: "",
      is_pending: false,
      is_reviewed: true,
      is_hidden: false,
      is_transfer: false,
      transfer_pair_id: null,
      parent_transaction_id: null,
      ai_confidence: null,
      ai_provider_id: null,
      ai_suggested_category_id: null,
      user_locked_category: true,
      tag_ids: [],
    });

    // Utilities
    pushTx({
      account_id: "acct-checking",
      external_id: `ext-util-${ym}`,
      posted_date: `${ym}-03`,
      authorized_date: null,
      amount_cents: -(12800 + (mIdx % 3) * 950),
      raw_name: "SEATTLE CITY LIGHT AUTOPAY",
      merchant_name: "Seattle City Light",
      category_id: "cat-utilities",
      notes: "",
      is_pending: false,
      is_reviewed: true,
      is_hidden: false,
      is_transfer: false,
      transfer_pair_id: null,
      parent_transaction_id: null,
      ai_confidence: null,
      ai_provider_id: null,
      ai_suggested_category_id: null,
      user_locked_category: true,
      tag_ids: [],
    });

    if (!isCurrent) {
      // Comcast earlier months at $85.00
      pushTx({
        account_id: "acct-sapphire",
        external_id: `ext-comcast-${ym}`,
        posted_date: `${ym}-14`,
        authorized_date: null,
        amount_cents: -8500,
        raw_name: "COMCAST CABLE COMM *AUTOPAY",
        merchant_name: "Comcast Xfinity",
        category_id: "cat-utilities",
        notes: "",
        is_pending: false,
        is_reviewed: true,
        is_hidden: false,
        is_transfer: false,
        transfer_pair_id: null,
        parent_transaction_id: null,
        ai_confidence: null,
        ai_provider_id: null,
        ai_suggested_category_id: null,
        user_locked_category: true,
        tag_ids: [],
      });

      // Netflix earlier months at $15.49
      pushTx({
        account_id: "acct-sapphire",
        external_id: `ext-nflx-${ym}`,
        posted_date: `${ym}-13`,
        authorized_date: null,
        amount_cents: -1549,
        raw_name: "NETFLIX.COM *STANDARD",
        merchant_name: "Netflix",
        category_id: "cat-subs",
        notes: "",
        is_pending: false,
        is_reviewed: true,
        is_hidden: false,
        is_transfer: false,
        transfer_pair_id: null,
        parent_transaction_id: null,
        ai_confidence: null,
        ai_provider_id: null,
        ai_suggested_category_id: null,
        user_locked_category: true,
        tag_ids: [],
      });
    }

    // Spotify & iCloud (Subscriptions)
    pushTx({
      account_id: "acct-sapphire",
      external_id: `ext-spot-${ym}`,
      posted_date: `${ym}-05`,
      authorized_date: null,
      amount_cents: -1699,
      raw_name: "SPOTIFY USA DUO",
      merchant_name: "Spotify Duo",
      category_id: "cat-subs",
      notes: "",
      is_pending: false,
      is_reviewed: true,
      is_hidden: false,
      is_transfer: false,
      transfer_pair_id: null,
      parent_transaction_id: null,
      ai_confidence: null,
      ai_provider_id: null,
      ai_suggested_category_id: null,
      user_locked_category: true,
      tag_ids: [],
    });

    // Groceries (2-3 per month; early-month ones included in Dec)
    pushTx({
      account_id: "acct-sapphire",
      external_id: `ext-groc1-${ym}`,
      posted_date: `${ym}-04`,
      authorized_date: null,
      amount_cents: -(16200 + (mIdx % 4) * 1400),
      raw_name: "TRADER JOE S #184",
      merchant_name: "Trader Joe's",
      category_id: "cat-groceries",
      notes: "",
      is_pending: false,
      is_reviewed: true,
      is_hidden: false,
      is_transfer: false,
      transfer_pair_id: null,
      parent_transaction_id: null,
      ai_confidence: null,
      ai_provider_id: null,
      ai_suggested_category_id: null,
      user_locked_category: false,
      tag_ids: [],
    });
    pushTx({
      account_id: "acct-sapphire",
      external_id: `ext-groc2-${ym}`,
      posted_date: `${ym}-10`,
      authorized_date: null,
      amount_cents: -(18800 + (mIdx % 3) * 1100),
      raw_name: "WHOLEFDS MKT #10421",
      merchant_name: "Whole Foods Market",
      category_id: "cat-groceries",
      notes: "",
      is_pending: false,
      is_reviewed: true,
      is_hidden: false,
      is_transfer: false,
      transfer_pair_id: null,
      parent_transaction_id: null,
      ai_confidence: null,
      ai_provider_id: null,
      ai_suggested_category_id: null,
      user_locked_category: false,
      tag_ids: [],
    });
    if (!isCurrent) {
      pushTx({
        account_id: "acct-sapphire",
        external_id: `ext-groc3-${ym}`,
        posted_date: `${ym}-21`,
        authorized_date: null,
        amount_cents: -(21500 + (mIdx % 5) * 900),
        raw_name: "COSTCO WHSE #0001",
        merchant_name: "Costco Wholesale",
        category_id: "cat-groceries",
        notes: "",
        is_pending: false,
        is_reviewed: true,
        is_hidden: false,
        is_transfer: false,
        transfer_pair_id: null,
        parent_transaction_id: null,
        ai_confidence: null,
        ai_provider_id: null,
        ai_suggested_category_id: null,
        user_locked_category: false,
        tag_ids: [],
      });
    }

    // Dining (Dec is noticeably higher via DoorDash + Osteria Mozza to create rich Spend Pulse variance!)
    pushTx({
      account_id: "acct-sapphire",
      external_id: `ext-din1-${ym}`,
      posted_date: `${ym}-06`,
      authorized_date: null,
      amount_cents: isCurrent ? -12800 : -(6800 + (mIdx % 4) * 1200),
      raw_name: "TST* BALTHAZAR BISTRO",
      merchant_name: "Balthazar Bistro",
      category_id: "cat-dining",
      notes: "",
      is_pending: false,
      is_reviewed: true,
      is_hidden: false,
      is_transfer: false,
      transfer_pair_id: null,
      parent_transaction_id: null,
      ai_confidence: null,
      ai_provider_id: null,
      ai_suggested_category_id: null,
      user_locked_category: false,
      tag_ids: ["tag-date"],
    });
    pushTx({
      account_id: "acct-sapphire",
      external_id: `ext-din2-${ym}`,
      posted_date: `${ym}-08`,
      authorized_date: null,
      amount_cents: isCurrent ? -8950 : -(4400 + (mIdx % 3) * 800),
      raw_name: "DD *DOORDASH THAI TOM",
      merchant_name: "DoorDash - Thai Tom",
      category_id: "cat-dining",
      notes: "",
      is_pending: false,
      is_reviewed: true,
      is_hidden: false,
      is_transfer: false,
      transfer_pair_id: null,
      parent_transaction_id: null,
      ai_confidence: null,
      ai_provider_id: null,
      ai_suggested_category_id: null,
      user_locked_category: false,
      tag_ids: [],
    });
    if (!isCurrent) {
      pushTx({
        account_id: "acct-sapphire",
        external_id: `ext-din3-${ym}`,
        posted_date: `${ym}-22`,
        authorized_date: null,
        amount_cents: -(9200 + (mIdx % 4) * 1400),
        raw_name: "TST* WALRUS CARPENTER",
        merchant_name: "The Walrus & Carpenter",
        category_id: "cat-dining",
        notes: "",
        is_pending: false,
        is_reviewed: true,
        is_hidden: false,
        is_transfer: false,
        transfer_pair_id: null,
        parent_transaction_id: null,
        ai_confidence: null,
        ai_provider_id: null,
        ai_suggested_category_id: null,
        user_locked_category: false,
        tag_ids: [],
      });
    }

    // Coffee (lower in Dec so we see a green variance-down!)
    pushTx({
      account_id: "acct-sapphire",
      external_id: `ext-cof1-${ym}`,
      posted_date: `${ym}-07`,
      authorized_date: null,
      amount_cents: isCurrent ? -1450 : -(3200 + (mIdx % 3) * 450),
      raw_name: "SQ *BLUE BOTTLE COFFEE",
      merchant_name: "Blue Bottle Coffee",
      category_id: "cat-coffee",
      notes: "",
      is_pending: false,
      is_reviewed: true,
      is_hidden: false,
      is_transfer: false,
      transfer_pair_id: null,
      parent_transaction_id: null,
      ai_confidence: null,
      ai_provider_id: null,
      ai_suggested_category_id: null,
      user_locked_category: false,
      tag_ids: [],
    });
    if (!isCurrent) {
      pushTx({
        account_id: "acct-sapphire",
        external_id: `ext-cof2-${ym}`,
        posted_date: `${ym}-19`,
        authorized_date: null,
        amount_cents: -(2900 + (mIdx % 2) * 500),
        raw_name: "SQ *VICTROLA COFFEE",
        merchant_name: "Victrola Coffee",
        category_id: "cat-coffee",
        notes: "",
        is_pending: false,
        is_reviewed: true,
        is_hidden: false,
        is_transfer: false,
        transfer_pair_id: null,
        parent_transaction_id: null,
        ai_confidence: null,
        ai_provider_id: null,
        ai_suggested_category_id: null,
        user_locked_category: false,
        tag_ids: [],
      });
    }

    // Transport
    pushTx({
      account_id: "acct-sapphire",
      external_id: `ext-trp1-${ym}`,
      posted_date: `${ym}-09`,
      authorized_date: null,
      amount_cents: -(4800 + (mIdx % 3) * 650),
      raw_name: "ORCA TRANSIT AUTO-LOAD",
      merchant_name: "ORCA Transit",
      category_id: "cat-transport",
      notes: "",
      is_pending: false,
      is_reviewed: true,
      is_hidden: false,
      is_transfer: false,
      transfer_pair_id: null,
      parent_transaction_id: null,
      ai_confidence: null,
      ai_provider_id: null,
      ai_suggested_category_id: null,
      user_locked_category: false,
      tag_ids: [],
    });
    if (!isCurrent) {
      pushTx({
        account_id: "acct-sapphire",
        external_id: `ext-trp2-${ym}`,
        posted_date: `${ym}-24`,
        authorized_date: null,
        amount_cents: -(5600 + (mIdx % 4) * 700),
        raw_name: "SHELL OIL 57442190",
        merchant_name: "Shell Service Station",
        category_id: "cat-transport",
        notes: "",
        is_pending: false,
        is_reviewed: true,
        is_hidden: false,
        is_transfer: false,
        transfer_pair_id: null,
        parent_transaction_id: null,
        ai_confidence: null,
        ai_provider_id: null,
        ai_suggested_category_id: null,
        user_locked_category: false,
        tag_ids: [],
      });
    }

    // Shopping
    pushTx({
      account_id: "acct-sapphire",
      external_id: `ext-shp1-${ym}`,
      posted_date: `${ym}-11`,
      authorized_date: null,
      amount_cents: isCurrent ? -19400 : -(13500 + (mIdx % 4) * 2800),
      raw_name: "AMZN MKTP US*2H8K1",
      merchant_name: "Amazon",
      category_id: "cat-shopping",
      notes: "",
      is_pending: false,
      is_reviewed: true,
      is_hidden: false,
      is_transfer: false,
      transfer_pair_id: null,
      parent_transaction_id: null,
      ai_confidence: null,
      ai_provider_id: null,
      ai_suggested_category_id: null,
      user_locked_category: false,
      tag_ids: [],
    });

    // Health (Alex private account)
    if (!isCurrent) {
      pushTx({
        account_id: "acct-alex-card",
        external_id: `ext-hlth-${ym}`,
        posted_date: `${ym}-14`,
        authorized_date: null,
        amount_cents: -21500,
        raw_name: "EQUINOX #412 MONTHLY",
        merchant_name: "Equinox Fitness",
        category_id: "cat-health",
        notes: "",
        is_pending: false,
        is_reviewed: true,
        is_hidden: false,
        is_transfer: false,
        transfer_pair_id: null,
        parent_transaction_id: null,
        ai_confidence: null,
        ai_provider_id: null,
        ai_suggested_category_id: null,
        user_locked_category: true,
        tag_ids: [],
      });
    }

    // Internal Credit Card Transfer pair (excluded from expense/income analytics)
    const txOutId = makeId("tx", seq++);
    const txInId = makeId("tx", seq++);
    pushTx({
      id: txOutId,
      account_id: "acct-checking",
      external_id: `ext-xfer-out-${ym}`,
      posted_date: `${ym}-12`,
      authorized_date: null,
      amount_cents: -240000,
      raw_name: "CHASE CARD SERV AUTOPAY",
      merchant_name: "Chase Card Autopay",
      category_id: "cat-transfer",
      notes: "Paired internal transfer",
      is_pending: false,
      is_reviewed: true,
      is_hidden: false,
      is_transfer: true,
      transfer_pair_id: txInId,
      parent_transaction_id: null,
      ai_confidence: null,
      ai_provider_id: null,
      ai_suggested_category_id: null,
      user_locked_category: true,
      tag_ids: [],
    });
    pushTx({
      id: txInId,
      account_id: "acct-sapphire",
      external_id: `ext-xfer-in-${ym}`,
      posted_date: `${ym}-12`,
      authorized_date: null,
      amount_cents: 240000,
      raw_name: "PAYMENT THANK YOU - WEB",
      merchant_name: "Chase Card Autopay",
      category_id: "cat-transfer",
      notes: "Paired internal transfer",
      is_pending: false,
      is_reviewed: true,
      is_hidden: false,
      is_transfer: true,
      transfer_pair_id: txOutId,
      parent_transaction_id: null,
      ai_confidence: null,
      ai_provider_id: null,
      ai_suggested_category_id: null,
      user_locked_category: true,
      tag_ids: [],
    });
  });

  const rules: Rule[] = [
    {
      id: "rule-1",
      name: "Blue Bottle -> Coffee & Cafes",
      priority: 10,
      is_enabled: true,
      conditions: { merchant_contains: "Blue Bottle", direction: "outflow" },
      actions: { set_category_id: "cat-coffee", rename_merchant: "Blue Bottle Coffee", mark_reviewed: true },
      stop_processing: true,
      created_at: "2026-01-15T00:00:00Z",
      updated_at: NOW_ISO,
    },
    {
      id: "rule-2",
      name: "Whole Foods & Trader Joe's -> Groceries",
      priority: 20,
      is_enabled: true,
      conditions: { merchant_contains: "Whole Foods", direction: "outflow" },
      actions: { set_category_id: "cat-groceries", mark_reviewed: false },
      stop_processing: true,
      created_at: "2026-01-20T00:00:00Z",
      updated_at: NOW_ISO,
    },
    {
      id: "rule-3",
      name: "DoorDash -> Dining",
      priority: 30,
      is_enabled: true,
      conditions: { merchant_contains: "DoorDash", direction: "outflow" },
      actions: { set_category_id: "cat-dining" },
      stop_processing: true,
      created_at: "2026-03-04T00:00:00Z",
      updated_at: NOW_ISO,
    },
    {
      id: "rule-4",
      name: "Seattle City Light -> Utilities",
      priority: 40,
      is_enabled: true,
      conditions: { merchant_contains: "Seattle City Light", direction: "outflow" },
      actions: { set_category_id: "cat-utilities", mark_reviewed: true },
      stop_processing: true,
      created_at: "2026-04-11T00:00:00Z",
      updated_at: NOW_ISO,
    },
  ];

  const recurring: RecurringSeries[] = [
    {
      id: "rec-1",
      merchant_name: "Rocket Mortgage",
      category_id: "cat-housing",
      account_id: "acct-checking",
      cadence: "monthly",
      expected_amount_cents: -268000,
      last_amount_cents: -268000,
      next_expected_date: "2027-01-01",
      status: "active",
      price_change_pct: 0,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: NOW_ISO,
    },
    {
      id: "rec-2",
      merchant_name: "Comcast Xfinity",
      category_id: "cat-utilities",
      account_id: "acct-sapphire",
      cadence: "monthly",
      expected_amount_cents: -8500,
      last_amount_cents: -9999,
      next_expected_date: "2027-01-14",
      status: "price_hike",
      price_change_pct: 17.6,
      created_at: "2026-01-14T00:00:00Z",
      updated_at: NOW_ISO,
    },
    {
      id: "rec-3",
      merchant_name: "Netflix",
      category_id: "cat-subs",
      account_id: "acct-sapphire",
      cadence: "monthly",
      expected_amount_cents: -1549,
      last_amount_cents: -1799,
      next_expected_date: "2027-01-13",
      status: "price_hike",
      price_change_pct: 16.1,
      created_at: "2026-01-13T00:00:00Z",
      updated_at: NOW_ISO,
    },
    {
      id: "rec-4",
      merchant_name: "Equinox Fitness",
      category_id: "cat-health",
      account_id: "acct-alex-card",
      cadence: "monthly",
      expected_amount_cents: -21500,
      last_amount_cents: -21500,
      next_expected_date: "2027-01-14",
      status: "active",
      price_change_pct: 0,
      created_at: "2026-01-14T00:00:00Z",
      updated_at: NOW_ISO,
    },
    {
      id: "rec-5",
      merchant_name: "Spotify Duo",
      category_id: "cat-subs",
      account_id: "acct-sapphire",
      cadence: "monthly",
      expected_amount_cents: -1699,
      last_amount_cents: -1699,
      next_expected_date: "2027-01-05",
      status: "active",
      price_change_pct: 0,
      created_at: "2026-01-05T00:00:00Z",
      updated_at: NOW_ISO,
    },
    {
      id: "rec-6",
      merchant_name: "Seattle City Light",
      category_id: "cat-utilities",
      account_id: "acct-checking",
      cadence: "monthly",
      expected_amount_cents: -13500,
      last_amount_cents: -13750,
      next_expected_date: "2027-01-03",
      status: "active",
      price_change_pct: 1.9,
      created_at: "2026-01-03T00:00:00Z",
      updated_at: NOW_ISO,
    },
  ];

  const savedReports: SavedReport[] = [
    {
      id: "rep-1",
      owner_user_id: "user-alex",
      name: "Q4 Dining & Delivery Breakdown",
      report_type: "spend_by_category",
      query_json: JSON.stringify({ categories: ["Dining", "Coffee & Cafes"], months: 3 }),
      created_at: "2026-10-02T00:00:00Z",
      updated_at: NOW_ISO,
    },
    {
      id: "rep-2",
      owner_user_id: "user-alex",
      name: "12-Month Household Savings Rate",
      report_type: "cash_flow",
      query_json: JSON.stringify({ months: 12, include_transfers: false }),
      created_at: "2026-11-01T00:00:00Z",
      updated_at: NOW_ISO,
    },
  ];

  const networkLog: NetworkLogEntry[] = [
    {
      id: "net-001",
      purpose: "ai_decision",
      provider_id: "local-clef",
      method: "POST",
      host: "127.0.0.1:8090",
      path: "/v1/decide",
      status_code: 200,
      bytes_sent: 412,
      bytes_received: 286,
      duration_ms: 14,
      privacy_scope: "on_this_host",
      error: null,
      created_at: "2026-12-16T18:22:10Z",
    },
    {
      id: "net-002",
      purpose: "ai_insights",
      provider_id: "lan-ollama",
      method: "POST",
      host: "192.168.1.42:11434",
      path: "/v1/chat/completions",
      status_code: 200,
      bytes_sent: 1180,
      bytes_received: 842,
      duration_ms: 294,
      privacy_scope: "on_your_network",
      error: null,
      created_at: "2026-12-16T18:10:04Z",
    },
    {
      id: "net-003",
      purpose: "bank_sync",
      provider_id: "simplefin",
      method: "GET",
      host: "beta-bridge.simplefin.org",
      path: "/simplefin/accounts",
      status_code: 200,
      bytes_sent: 0,
      bytes_received: 18420,
      duration_ms: 612,
      privacy_scope: "external_host",
      error: null,
      created_at: "2026-12-16T17:45:00Z",
    },
    {
      id: "net-004",
      purpose: "bank_sync",
      provider_id: "teller",
      method: "GET",
      host: "api.teller.io",
      path: "/accounts/acc_1004/transactions",
      status_code: 200,
      bytes_sent: 0,
      bytes_received: 9240,
      duration_ms: 488,
      privacy_scope: "external_host",
      error: null,
      created_at: "2026-12-16T17:42:00Z",
    },
    {
      id: "net-005",
      purpose: "ai_insights",
      provider_id: "byo-openai",
      method: "POST",
      host: "api.openai.com",
      path: "/v1/chat/completions",
      status_code: null,
      bytes_sent: 0,
      bytes_received: 0,
      duration_ms: 1,
      privacy_scope: "blocked",
      error: "Blocked by privacy.local_only_mode = true",
      created_at: "2026-12-16T16:50:12Z",
    },
  ];

  return {
    migration: emptyMigration(),
    currentUserId: "user-alex",
    localOnlyMode: false,
    syncSettings: { enabled: true, interval_minutes: 360, lookback_days: 30 },
    plaidByoConfigured: false,
    plaidByoEnv: "sandbox",
    aiStatus: {
      local_only_mode: false,
      decision_profile: {
        id: "local-clef",
        role: "decision",
        name: "Local Clef / Jev Decision Model",
        kind: "jev_compatible",
        endpoint: "http://127.0.0.1:8090/v1/decide",
        host: "127.0.0.1:8090",
        model: "hearth-money-clf-v1",
        privacy_scope: "on_this_host",
        enabled: true,
        auto_apply_threshold: 0.85,
      },
      insights_profile: {
        id: "lan-ollama",
        role: "insights",
        name: "Home Server Ollama (LAN)",
        kind: "openai_compatible",
        endpoint: "http://192.168.1.42:11434/v1",
        host: "192.168.1.42:11434",
        model: "qwen2.5:14b-instruct",
        privacy_scope: "on_your_network",
        enabled: true,
      },
      shadow_profile: {
        id: "byo-openai",
        role: "insights",
        name: "Optional BYO Cloud Fallback",
        kind: "openai_compatible",
        endpoint: "https://api.openai.com/v1",
        host: "api.openai.com",
        model: "gpt-4o-mini",
        privacy_scope: "external_host",
        enabled: true,
      },
    },
    users,
    connections,
    accounts,
    categories,
    tags,
    transactions,
    rules,
    recurring,
    savedReports,
    networkLog,
    undoStack: [],
    syncCounter: 0,
  };
}

let state: DemoState = buildInitialState();

function visibleAccountIds(includeHidden = false): Set<string> {
  return new Set(
    state.accounts
      .filter(
        (a) =>
          (includeHidden || !a.is_hidden) &&
          (a.visibility === "shared" || a.owner_user_id === state.currentUserId),
      )
      .map((a) => a.id),
  );
}

function visibleTransactions(includeHiddenAccounts = false): Transaction[] {
  const acctIds = visibleAccountIds(includeHiddenAccounts);
  return state.transactions
    .filter((t) => acctIds.has(t.account_id) && !t.is_hidden)
    .sort((a, b) => b.posted_date.localeCompare(a.posted_date) || b.id.localeCompare(a.id));
}

function matchesRule(tx: Transaction, rule: Pick<Rule, "conditions">): boolean {
  const c = rule.conditions;
  if (c.merchant_contains && !tx.merchant_name.toLowerCase().includes(c.merchant_contains.toLowerCase())) {
    return false;
  }
  if (c.raw_name_contains && !tx.raw_name.toLowerCase().includes(c.raw_name_contains.toLowerCase())) {
    return false;
  }
  if (c.merchant_regex) {
    try {
      const re = new RegExp(c.merchant_regex, "i");
      if (!re.test(tx.merchant_name) && !re.test(tx.raw_name)) return false;
    } catch {
      return false;
    }
  }
  if (c.direction === "outflow" && tx.amount_cents >= 0) return false;
  if (c.direction === "inflow" && tx.amount_cents <= 0) return false;
  if (c.amount_min_cents != null && Math.abs(tx.amount_cents) < c.amount_min_cents) return false;
  if (c.amount_max_cents != null && Math.abs(tx.amount_cents) > c.amount_max_cents) return false;
  if (c.account_ids && c.account_ids.length > 0 && !c.account_ids.includes(tx.account_id)) return false;
  return true;
}

function tokenizeQuery(input: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes && ch === "\\" && i + 1 < input.length && (input[i + 1] === '"' || input[i + 1] === "\\")) {
      cur += input[++i];
    } else if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (/\s/.test(ch) && !inQuotes) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function parseDollarsToCentsDemo(raw: string): number | null {
  const cleaned = raw.trim().replace(/^\$/, "").replace(/[,\s]/g, "");
  if (!cleaned) return null;
  const num = Number(cleaned);
  if (!Number.isFinite(num)) return null;
  return Math.round(Math.abs(num) * 100);
}

function parseSearchQuery(txs: Transaction[], query: string): Transaction[] {
  const q = query.trim();
  if (!q) return txs;
  const tokens = tokenizeQuery(q);
  const catById = new Map(state.categories.map((c) => [c.id, c]));
  const tagById = new Map(state.tags.map((t) => [t.id, t]));
  const acctById = new Map(state.accounts.map((a) => [a.id, a]));

  const categoryFilters: string[] = [];
  let includeUncategorizedCategory = false;
  const excludeCategories: string[] = [];
  let excludeUncategorizedCategory = false;
  const accountFilters: string[] = [];
  const excludeAccounts: string[] = [];
  const tagFilters: string[] = [];
  const excludeTags: string[] = [];
  const tagIdFilters: string[] = [];
  const excludeTagIds: string[] = [];
  const textTerms: string[] = [];

  let minCents: number | null = null;
  let maxCents: number | null = null;
  let monthFilter: string | null = null;
  let afterDate: string | null = null;
  let beforeDate: string | null = null;
  let isUnreviewed: boolean | null = null;
  let isPending: boolean | null = null;
  let isHidden: boolean | null = null;
  let isTransfer: boolean | null = null;
  let isUncategorized: boolean | null = null;
  let hasNotes: boolean | null = null;
  let isSplit: boolean | null = null;
  let direction: 1 | -1 | null = null;

  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    if (lower.startsWith("amount:")) {
      const rest = lower.slice("amount:".length);
      if (rest.startsWith(">=")) {
        const c = parseDollarsToCentsDemo(rest.slice(2));
        if (c !== null) minCents = c;
      } else if (rest.startsWith(">")) {
        const c = parseDollarsToCentsDemo(rest.slice(1));
        if (c !== null) minCents = c + 1;
      } else if (rest.startsWith("<=")) {
        const c = parseDollarsToCentsDemo(rest.slice(2));
        if (c !== null) maxCents = c;
      } else if (rest.startsWith("<")) {
        const c = parseDollarsToCentsDemo(rest.slice(1));
        if (c !== null) maxCents = c - 1;
      } else {
        const c = parseDollarsToCentsDemo(rest);
        if (c !== null) {
          minCents = c;
          maxCents = c;
        }
      }
    } else if (lower.startsWith("category:")) {
      const needle = lower.slice("category:".length).trim();
      if (needle === "uncategorized" || needle === "other income") {
        includeUncategorizedCategory = true;
      } else if (needle) {
        categoryFilters.push(needle);
      }
    } else if (lower.startsWith("-category:")) {
      const needle = lower.slice("-category:".length).trim();
      if (needle === "uncategorized" || needle === "other income") {
        excludeUncategorizedCategory = true;
      } else if (needle) {
        excludeCategories.push(needle);
      }
    } else if (lower.startsWith("account:")) {
      const needle = lower.slice("account:".length).trim();
      if (needle) accountFilters.push(needle);
    } else if (lower.startsWith("-account:")) {
      const needle = lower.slice("-account:".length).trim();
      if (needle) excludeAccounts.push(needle);
    } else if (lower.startsWith("tag_id:")) {
      const needle = tok.slice("tag_id:".length).trim();
      if (needle) tagIdFilters.push(needle);
    } else if (lower.startsWith("-tag_id:")) {
      const needle = tok.slice("-tag_id:".length).trim();
      if (needle) excludeTagIds.push(needle);
    } else if (lower.startsWith("tag:")) {
      const needle = lower.slice("tag:".length).trim();
      if (needle) tagFilters.push(needle);
    } else if (lower.startsWith("-tag:")) {
      const needle = lower.slice("-tag:".length).trim();
      if (needle) excludeTags.push(needle);
    } else if (lower.startsWith("month:")) {
      const ym = lower.slice("month:".length).trim();
      if (/^\d{4}-\d{2}$/.test(ym)) monthFilter = ym;
    } else if (lower.startsWith("after:")) {
      const dt = lower.slice("after:".length).trim();
      if (dt) afterDate = dt;
    } else if (lower.startsWith("before:")) {
      const dt = lower.slice("before:".length).trim();
      if (dt) beforeDate = dt;
    } else if (lower === "has:notes" || lower === "has:note") {
      hasNotes = true;
    } else if (lower === "-has:notes" || lower === "-has:note" || lower === "is:no-notes") {
      hasNotes = false;
    } else if (lower === "-is:transfer" || lower === "is:not-transfer" || lower === "is:non-transfer") {
      isTransfer = false;
    } else if (lower === "-is:pending") {
      isPending = false;
    } else if (lower === "-is:split") {
      isSplit = false;
    } else if (lower === "is:unreviewed") {
      isUnreviewed = true;
    } else if (lower === "is:reviewed") {
      isUnreviewed = false;
    } else if (lower === "is:pending") {
      isPending = true;
    } else if (lower === "is:posted") {
      isPending = false;
    } else if (lower === "is:hidden") {
      isHidden = true;
    } else if (lower === "is:monarch") {
      const imported = new Set(state.migration.transactions.values());
      txs = txs.filter((tx) => imported.has(tx.id) || (tx.parent_transaction_id && imported.has(tx.parent_transaction_id)));
    } else if (lower === "is:transfer") {
      isTransfer = true;
    } else if (lower === "is:uncategorized") {
      isUncategorized = true;
    } else if (lower === "is:categorized") {
      isUncategorized = false;
    } else if (lower === "is:split") {
      isSplit = true;
    } else if (lower === "is:inflow" || lower === "is:income") {
      direction = 1;
    } else if (lower === "is:outflow" || lower === "is:expense") {
      direction = -1;
    } else if (lower.startsWith("is:")) {
      // Ignore unrecognized is:* modifiers to match Rust server behavior.
    } else {
      textTerms.push(lower);
    }
  }

  const matchesCategory = (tx: Transaction, needle: string): boolean => {
    const cat = tx.category_id ? catById.get(tx.category_id) : null;
    if (!cat) return false;
    return (
      cat.name.toLowerCase().includes(needle) ||
      cat.group_name.toLowerCase().includes(needle) ||
      cat.id.toLowerCase() === needle
    );
  };

  const matchesAccount = (tx: Transaction, needle: string): boolean => {
    const acct = acctById.get(tx.account_id);
    if (!acct) return false;
    return (
      acct.name.toLowerCase().includes(needle) ||
      acct.institution_name.toLowerCase().includes(needle) ||
      acct.id.toLowerCase() === needle
    );
  };

  const matchesTag = (tx: Transaction, needle: string): boolean =>
    tx.tag_ids.some((id) => tagById.get(id)?.name.toLowerCase() === needle);

  return txs.filter((tx) => {
    if (isHidden !== null) {
      if (tx.is_hidden !== isHidden) return false;
    } else if (tx.is_hidden) {
      return false;
    }
    if (isUnreviewed !== null && tx.is_reviewed === isUnreviewed) return false;
    if (isPending !== null && tx.is_pending !== isPending) return false;
    if (isTransfer !== null) {
      const cat = tx.category_id ? catById.get(tx.category_id) : null;
      const xfer = tx.is_transfer || Boolean(cat?.is_transfer);
      if (xfer !== isTransfer) return false;
    }
    if (isUncategorized !== null) {
      if ((tx.category_id === null) !== isUncategorized) return false;
    }
    if (hasNotes !== null) {
      if ((tx.notes.trim().length > 0) !== hasNotes) return false;
    }
    if (isSplit !== null) {
      if ((tx.parent_transaction_id !== null) !== isSplit) return false;
    }
    if (direction === 1 && tx.amount_cents <= 0) return false;
    if (direction === -1 && tx.amount_cents >= 0) return false;
    if (monthFilter && !tx.posted_date.startsWith(`${monthFilter}-`)) return false;
    if (afterDate && tx.posted_date < afterDate) return false;
    if (beforeDate && tx.posted_date > beforeDate) return false;
    if (minCents !== null && Math.abs(tx.amount_cents) < minCents) return false;
    if (maxCents !== null && Math.abs(tx.amount_cents) > maxCents) return false;

    if (categoryFilters.length > 0 || includeUncategorizedCategory) {
      const ok =
        (includeUncategorizedCategory && tx.category_id === null) ||
        categoryFilters.some((needle) => matchesCategory(tx, needle));
      if (!ok) return false;
    }
    if (excludeUncategorizedCategory && tx.category_id === null) return false;
    if (excludeCategories.some((needle) => matchesCategory(tx, needle))) return false;

    if (accountFilters.length > 0 && !accountFilters.some((needle) => matchesAccount(tx, needle))) {
      return false;
    }
    if (excludeAccounts.some((needle) => matchesAccount(tx, needle))) return false;

    if (tagFilters.length > 0 && !tagFilters.some((needle) => matchesTag(tx, needle))) {
      return false;
    }
    if (excludeTags.some((needle) => matchesTag(tx, needle))) return false;
    if (tagIdFilters.length > 0 && !tagIdFilters.some((id) => tx.tag_ids.includes(id))) {
      return false;
    }
    if (excludeTagIds.some((id) => tx.tag_ids.includes(id))) return false;

    if (textTerms.length > 0) {
      const hay = `${tx.merchant_name} ${tx.raw_name} ${tx.notes}`.toLowerCase();
      for (const term of textTerms) {
        if (!hay.includes(term)) return false;
      }
    }
    return true;
  });
}

function logNetwork(entry: Omit<NetworkLogEntry, "id" | "created_at">) {
  state.networkLog.unshift({
    id: `net-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    created_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    ...entry,
  });
}

function classifyEndpoint(endpoint: string): { host: string; scope: PrivacyScope } {
  try {
    const parsed = new URL(endpoint);
    const host = parsed.host || parsed.hostname || "127.0.0.1";
    const hn = parsed.hostname.toLowerCase();
    if (hn === "127.0.0.1" || hn === "localhost" || hn === "::1") {
      return { host, scope: "on_this_host" };
    }
    if (
      hn.startsWith("192.168.") ||
      hn.startsWith("10.") ||
      hn.endsWith(".local") ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(hn)
    ) {
      return { host, scope: "on_your_network" };
    }
    return { host, scope: state.localOnlyMode ? "blocked" : "external_host" };
  } catch {
    return { host: "127.0.0.1", scope: "on_this_host" };
  }
}

export const demoApi = {
  reset(): void {
    state = buildInitialState();
  },

  async getSandboxStatus(): Promise<SandboxStatus> {
    return {
      has_sample_data: false,
      sample_accounts: 0,
      sample_transactions: 0,
      sample_connections: 0,
    };
  },

  async seedSampleData(): Promise<SandboxSeedSummary> {
    state = buildInitialState();
    return {
      connections: state.connections.length,
      accounts: state.accounts.length,
      categories: state.categories.length,
      tags: state.tags.length,
      transactions: state.transactions.length,
      unreviewed_transactions: state.transactions.filter((t) => !t.is_reviewed).length,
      pending_transactions: state.transactions.filter((t) => t.is_pending).length,
      rules: state.rules.length,
      recurring_series: state.recurring.length,
      saved_reports: state.savedReports.length,
      balance_snapshots: state.accounts.length * 12,
      network_logs: state.networkLog.length,
    };
  },

  async clearSampleData(): Promise<SandboxClearSummary> {
    const summary: SandboxClearSummary = {
      deleted_transactions: state.transactions.length,
      deleted_balance_snapshots: state.accounts.length * 12,
      deleted_recurring_series: state.recurring.length,
      deleted_accounts: state.accounts.length,
      deleted_connections: state.connections.length,
      deleted_rules: state.rules.length,
      deleted_saved_reports: state.savedReports.length,
      deleted_tags: 0,
      deleted_network_logs: state.networkLog.length,
    };
    state.accounts = [];
    state.connections = [];
    state.transactions = [];
    state.recurring = [];
    return summary;
  },

  async getAuthStatus(): Promise<AuthStatus> {
    const user = state.users.find((u) => u.id === state.currentUserId) ?? state.users[0];
    return {
      setup_required: false,
      vault_locked: false,
      demo_mode: true,
      current_user: user,
    };
  },

  async setupAdmin(input: { email: string; display_name: string; password: string }): Promise<User> {
    const now = new Date().toISOString();
    const user: User = {
      id: "user-admin",
      email: input.email.trim().toLowerCase(),
      display_name: input.display_name.trim(),
      role: "admin",
      created_at: now,
      updated_at: now,
    };
    state.users.unshift(user);
    state.currentUserId = user.id;
    return user;
  },

  async login(input: { email: string; password: string }): Promise<User> {
    const email = input.email.trim().toLowerCase();
    const found = state.users.find((u) => u.email.toLowerCase() === email);
    if (!found || !input.password) {
      throw new Error("invalid email or password");
    }
    state.currentUserId = found.id;
    return found;
  },

  async logout(): Promise<void> {
    // Demo mode stays active in-memory
  },

  async switchDemoUser(userId: string): Promise<User> {
    const found = state.users.find((u) => u.id === userId) ?? state.users[0];
    state.currentUserId = found.id;
    return found;
  },

  async getHouseholdUsers(): Promise<User[]> {
    return [...state.users];
  },

  async addHouseholdUser(input: {
    email: string;
    display_name: string;
    role: UserRole;
    password?: string;
  }): Promise<User> {
    const u: User = {
      id: `user-${Date.now()}`,
      email: input.email,
      display_name: input.display_name,
      role: input.role,
      created_at: NOW_ISO,
      updated_at: NOW_ISO,
    };
    state.users.push(u);
    return u;
  },

  async getAccounts(): Promise<Account[]> {
    // Include hidden accounts so AccountsPage can list and unhide them (matching Rust GET /accounts).
    const ids = visibleAccountIds(true);
    return state.accounts.filter((a) => ids.has(a.id));
  },

  async getAssets(): Promise<AssetIndex> {
    const accounts = await this.getAccounts();
    const assets = accounts.filter(assetKindOf).map((a) => {
      const as_of_date = [...(state.migration.balances.get(a.id)?.keys() ?? [])].sort().at(-1) ?? null;
      const source = !as_of_date ? null : state.migration.manualValues.get(a.id)?.has(as_of_date)
        || state.migration.closing.get(a.id) === as_of_date ? "manual" : "monarch_import";
      return { account_id: a.id, as_of_date, source, loan_id: state.migration.assetLinks.get(a.id)?.loan_id ?? null };
    });
    return { assets, access: { demo: true, local_only: state.localOnlyMode, zillow: false, vinaudit: false } };
  },

  async getAsset(id: string): Promise<AssetDetails> {
    const account = (await this.getAccounts()).find((a) => a.id === id && a.is_manual && a.account_type === "other");
    if (!account) throw new Error("Asset unavailable.");
    const links = state.migration.assetLinks.get(id);
    const history = [...(state.migration.balances.get(id) ?? [])].sort(([a], [b]) => b.localeCompare(a))
      .map(([as_of_date, value_cents]) => ({
        as_of_date, value_cents,
        source: state.migration.manualValues.get(id)?.has(as_of_date) || state.migration.closing.get(id) === as_of_date ? "manual" : "monarch_import",
      }));
    return { account, history, loan_id: links?.loan_id ?? null,
      reference: account.owner_user_id === state.currentUserId ? links?.reference ?? null : null };
  },

  async saveAsset(input: AssetSave): Promise<Account> {
    const { name, kind, visibility, reference, loan_id, valuation } = input;
    const links = state.migration.assetLinks;
    const existing = input.id ? (await this.getAsset(input.id)).account : null;
    if (existing && (existing.owner_user_id !== state.currentUserId || input.expected_updated_at !== existing.updated_at)) {
      throw new Error("Reopen this asset to review the latest changes.");
    }
    if (!existing && !valuation) throw new Error("Add a starting value for this asset.");
    if (!existing && !input.confirm_separate && (await this.getAccounts()).some((a) => sameAssetName(a, name))) {
      throw new Error("An asset with this name already exists. Update it or confirm a separate asset.");
    }
    if (reference && state.accounts.some((a) => a.id !== input.id && a.owner_user_id === state.currentUserId
      && links.get(a.id)?.reference === reference)) throw new Error("You already track this asset. Edit it in Accounts.");
    if (loan_id && (!(await this.getAccounts()).some((a) => a.id === loan_id && !a.is_hidden
      && ["mortgage", "loan"].includes(a.account_type) && a.visibility === visibility)
      || [...links].some(([id, l]) => id !== input.id && l.loan_id === loan_id))) throw new Error("Choose an available loan with the same visibility.");
    const history = state.migration.balances.get(input.id ?? "") ?? new Map<string, number>();
    const manual = state.migration.manualValues.get(input.id ?? "") ?? new Set<string>();
    if (valuation) {
      const { as_of_date, value_cents, replace_cents } = valuation;
      const kept = history.get(as_of_date);
      if (kept !== value_cents) {
        if (kept !== replace_cents) throw new Error("Confirm the value being replaced.");
        history.set(as_of_date, value_cents);
        manual.add(as_of_date);
      }
    }
    const account = existing ?? await this.createManualAccount({
      name, visibility, account_type: "other", institution_name: "Manual", current_balance_cents: 0,
    });
    const latest = [...history.keys()].sort().at(-1);
    Object.assign(account, { name, visibility, account_subtype: kind, available_balance_cents: null,
      current_balance_cents: latest ? history.get(latest) : account.current_balance_cents, updated_at: new Date().toISOString() });
    links.set(account.id, { reference, loan_id });
    state.migration.balances.set(account.id, history);
    state.migration.manualValues.set(account.id, manual);
    return account;
  },

  async updateAccount(
    id: string,
    patch: Partial<
      Pick<Account, "name" | "account_type" | "visibility" | "is_hidden" | "current_balance_cents">
    > & {
      reset_name?: boolean;
    },
  ): Promise<Account> {
    const idx = state.accounts.findIndex((a) => a.id === id);
    if (idx === -1) throw new Error("Account not found");
    const existing = state.accounts[idx];
    const isAsset =
      existing.account_type === "other" &&
      Boolean(existing.account_subtype) &&
      ["real_estate", "vehicle", "valuable", "other_asset"].includes(existing.account_subtype!);
    if (isAsset && patch.account_type !== undefined && patch.account_type !== existing.account_type) {
      throw new Error("Use Edit Asset to manage tracked physical assets.");
    }
    const leavingLoan =
      (existing.account_type === "loan" || existing.account_type === "mortgage") &&
      patch.account_type !== undefined &&
      patch.account_type !== "loan" &&
      patch.account_type !== "mortgage";
    if (patch.visibility !== undefined || patch.is_hidden !== undefined || leavingLoan) {
      for (const [accountId, link] of state.migration.assetLinks) {
        if (accountId === id || link.loan_id === id) link.loan_id = null;
      }
    }
    const { reset_name, name: rawName, ...rest } = patch;
    let nextName = existing.name;
    let isNameCustom = existing.is_name_custom ?? false;
    let providerName = existing.provider_name ?? null;
    if (reset_name) {
      if (providerName) nextName = providerName;
      isNameCustom = false;
    } else if (rawName !== undefined) {
      const cleaned = rawName.replace(/[\x00-\x1f\x7f]/g, "").trim();
      if (!cleaned) throw new Error("account name cannot be empty");
      if (cleaned.length > 120) throw new Error("account name must be 120 characters or fewer");
      if (cleaned !== existing.name) {
        if (!providerName && existing.connection_id && !isNameCustom) {
          providerName = existing.name;
        }
        nextName = cleaned;
        isNameCustom = providerName ? providerName !== cleaned : true;
      }
    }
    state.accounts[idx] = {
      ...existing,
      ...rest,
      name: nextName,
      is_name_custom: isNameCustom,
      ...(providerName ? { provider_name: providerName } : {}),
      updated_at: NOW_ISO,
    };
    return state.accounts[idx];
  },

  async createManualAccount(input: {
    name: string;
    institution_name: string;
    account_type: Account["account_type"];
    visibility: Account["visibility"];
    current_balance_cents: number;
  }): Promise<Account> {
    const acct: Account = {
      id: `acct-${Date.now()}`,
      connection_id: null,
      owner_user_id: state.currentUserId,
      visibility: input.visibility,
      external_id: null,
      name: input.name,
      mask: null,
      institution_name: input.institution_name,
      account_type: input.account_type,
      account_subtype: null,
      currency: "USD",
      current_balance_cents: input.current_balance_cents,
      available_balance_cents: input.current_balance_cents,
      is_manual: true,
      is_hidden: false,
      created_at: NOW_ISO,
      updated_at: NOW_ISO,
    };
    state.accounts.push(acct);
    return acct;
  },

  async deleteAccount(id: string): Promise<void> {
    state.migration.assetLinks.delete(id);
    state.migration.manualValues.delete(id);
    state.migration.balances.delete(id);
    for (const link of state.migration.assetLinks.values()) {
      if (link.loan_id === id) link.loan_id = null;
    }
    state.accounts = state.accounts.filter((a) => a.id !== id);
    state.transactions = state.transactions.filter((t) => t.account_id !== id);
  },

  async getNetWorth(months: number | "all" = 12): Promise<NetWorthPoint[]> {
    const accts = (await this.getAccounts()).filter((a) => !a.is_hidden);
    let currentAssets = 0;
    let currentLiabilities = 0;
    for (const a of accts) {
      if (a.current_balance_cents >= 0) currentAssets += a.current_balance_cents;
      else currentLiabilities += Math.abs(a.current_balance_cents);
    }
    const pts: NetWorthPoint[] = [];
    const labels = [
      "2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06",
      "2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12",
    ];

    labels.forEach((ym, i) => {
      const stepsBack = labels.length - 1 - i;
      const assets = Math.round(currentAssets - stepsBack * 420000 + Math.sin(i * 1.1) * 180000);
      const liabilities = Math.round(currentLiabilities + stepsBack * 135000);
      pts.push({
        date: `${ym}-01`,
        assets_cents: assets,
        liabilities_cents: liabilities,
        net_worth_cents: assets - liabilities,
      });
    });
    // Keep the demo curve for seeded accounts and show actual imported months.
    const history = accts.filter((a) => !a.is_hidden && state.migration.balances.has(a.id));
    const actual = new Map(pts.map((p) => [p.date.slice(0, 7), p]));
    for (const account of history) {
      for (const date of state.migration.balances.get(account.id)!.keys()) {
        const ym = date.slice(0, 7);
        if (!actual.has(ym)) actual.set(ym, { date, assets_cents: 0, liabilities_cents: 0, net_worth_cents: 0 });
      }
    }
    for (const [ym, point] of actual) {
      for (const a of history) {
        const snapshots = state.migration.balances.get(a.id)!;
        const date = [...snapshots.keys()].filter((d) => d.slice(0, 7) <= ym).sort().at(-1);
        if (labels.includes(ym) && !state.migration.manual.has(a.id) && !assetKindOf(a)) continue;
        const value = date ? snapshots.get(date)! : 0;
        const current = labels.includes(ym) ? a.current_balance_cents : 0;
        point.assets_cents += Math.max(value, 0) - Math.max(current, 0);
        point.liabilities_cents += Math.max(-value, 0) - Math.max(-current, 0);
        point.net_worth_cents = point.assets_cents - point.liabilities_cents;
      }
    }
    const series = [...actual.values()].sort((a, b) => a.date.localeCompare(b.date));
    return months === "all" ? series : series.slice(-months);
  },

  async getCategories(): Promise<Category[]> {
    return [...state.categories];
  },

  async createCategory(input: CreateCategoryInput): Promise<Category> {
    const name = input.name.replace(/[\x00-\x1f\x7f]/g, "").trim();
    const group_name = input.group_name.replace(/[\x00-\x1f\x7f]/g, "").trim();
    if (!name || !group_name) throw new Error("category name and group_name are required");
    if (name.length > 80 || group_name.length > 80) throw new Error("category labels must be 80 characters or fewer");
    if (input.is_income && input.is_transfer) throw new Error("a category cannot be both income and transfer");
    if (state.categories.some((c) => c.name.trim().toLowerCase() === name.toLowerCase())) {
      throw new Error("A category with that name already exists.");
    }
    const cat: Category = {
      id: `cat-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      group_name,
      name,
      icon: input.icon?.trim() || "tag",
      color: input.color?.trim() || "#7b889e",
      is_income: Boolean(input.is_income),
      is_transfer: Boolean(input.is_transfer),
      is_system: false,
      sort_order: input.sort_order ?? 100,
    };
    state.categories.push(cat);
    return { ...cat };
  },

  async updateCategory(id: string, patch: UpdateCategoryInput): Promise<Category> {
    const idx = state.categories.findIndex((c) => c.id === id);
    if (idx === -1) throw new Error(`category '${id}' not found`);
    const existing = state.categories[idx];
    if (
      existing.is_system &&
      ((patch.is_income !== undefined && patch.is_income !== existing.is_income) ||
        (patch.is_transfer !== undefined && patch.is_transfer !== existing.is_transfer))
    ) {
      throw new Error("System category income/transfer flags cannot be changed.");
    }
    const nextName =
      patch.name !== undefined ? patch.name.replace(/[\x00-\x1f\x7f]/g, "").trim() : existing.name;
    const nextGroup =
      patch.group_name !== undefined
        ? patch.group_name.replace(/[\x00-\x1f\x7f]/g, "").trim()
        : existing.group_name;
    if (!nextName || !nextGroup) throw new Error("category name and group_name are required");
    const nextIncome = patch.is_income ?? existing.is_income;
    const nextTransfer = patch.is_transfer ?? existing.is_transfer;
    if (nextIncome && nextTransfer) throw new Error("a category cannot be both income and transfer");
    if (state.categories.some((c) => c.id !== id && c.name.trim().toLowerCase() === nextName.toLowerCase())) {
      throw new Error("A category with that name already exists.");
    }
    const updated: Category = {
      ...existing,
      group_name: nextGroup,
      name: nextName,
      icon: patch.icon?.trim() || existing.icon,
      color: patch.color?.trim() || existing.color,
      is_income: nextIncome,
      is_transfer: nextTransfer,
      sort_order: patch.sort_order ?? existing.sort_order,
    };
    state.categories[idx] = updated;
    return { ...updated };
  },

  async deleteCategory(id: string, replacement_category_id?: string | null): Promise<DeleteCategoryResult> {
    const existing = state.categories.find((c) => c.id === id);
    if (!existing) throw new Error(`category '${id}' not found`);
    if (existing.is_system) throw new Error("System categories cannot be deleted.");
    const rep = replacement_category_id?.trim() || null;
    if (rep === id) throw new Error("replacement_category_id must be different from the deleted category");
    if (rep && !state.categories.some((c) => c.id === rep)) {
      throw new Error(`replacement category '${rep}' not found`);
    }
    let reassigned_transactions = 0;
    state.transactions = state.transactions.map((t) => {
      if (t.category_id === id || t.ai_suggested_category_id === id) {
        if (t.category_id === id && rep) reassigned_transactions += 1;
        return {
          ...t,
          category_id: t.category_id === id ? rep : t.category_id,
          ai_suggested_category_id:
            t.ai_suggested_category_id === id ? rep : t.ai_suggested_category_id,
        };
      }
      return t;
    });
    state.recurring = state.recurring.map((r) =>
      r.category_id === id ? { ...r, category_id: rep } : r,
    );
    let updated_rules = 0;
    state.rules = state.rules.map((r) => {
      if (r.actions.set_category_id === id) {
        updated_rules += 1;
        return { ...r, actions: { ...r.actions, set_category_id: rep } };
      }
      return r;
    });
    state.categories = state.categories.filter((c) => c.id !== id);
    return { deleted: true, id, reassigned_transactions, updated_rules };
  },

  async getTags(): Promise<Tag[]> {
    return [...state.tags];
  },

  async createTag(name: string, color = "#6cc0f5"): Promise<Tag> {
    const existing = state.tags.find((t) => t.name.toLowerCase() === name.toLowerCase());
    if (existing) return existing;
    const tag: Tag = { id: `tag-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, name, color };
    state.tags.push(tag);
    return tag;
  },

  async getTransactions(params?: { q?: string; unreviewed_only?: boolean; account_id?: string }): Promise<Transaction[]> {
    const wantsHidden = Boolean(params?.q && /\bis:hidden\b/i.test(params.q));
    const explicitAccountScope = Boolean(
      params?.account_id || (params?.q && /\baccount:/i.test(params.q)),
    );
    const acctIds = visibleAccountIds(wantsHidden || explicitAccountScope);
    let txs = wantsHidden
      ? state.transactions
          .filter((t) => acctIds.has(t.account_id))
          .sort((a, b) => b.posted_date.localeCompare(a.posted_date) || b.id.localeCompare(a.id))
      : visibleTransactions(explicitAccountScope);
    if (params?.unreviewed_only) {
      txs = txs.filter((t) => !t.is_reviewed);
    }
    if (params?.account_id) {
      txs = txs.filter((t) => t.account_id === params.account_id);
    }
    if (params?.q) {
      txs = parseSearchQuery(txs, params.q);
    }
    return txs;
  },

  async createTransaction(input: CreateTransactionInput): Promise<Transaction> {
    const now = new Date().toISOString();
    const merchant = input.merchant_name.trim();
    if (!merchant) throw new Error("merchant_name is required");
    const tx: Transaction = {
      id: `tx-manual-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      account_id: input.account_id,
      external_id: null,
      fingerprint: `fp-manual-${input.account_id}-${input.posted_date}-${input.amount_cents}-${merchant.toLowerCase()}`,
      posted_date: input.posted_date,
      authorized_date: null,
      amount_cents: input.amount_cents,
      currency: "USD",
      raw_name: input.raw_name?.trim() || merchant.toUpperCase(),
      merchant_name: merchant,
      category_id: input.category_id ?? null,
      notes: input.notes ?? "",
      is_pending: Boolean(input.is_pending),
      is_reviewed: Boolean(input.is_reviewed),
      is_hidden: false,
      is_transfer: false,
      transfer_pair_id: null,
      parent_transaction_id: null,
      ai_confidence: null,
      ai_provider_id: null,
      ai_suggested_category_id: null,
      user_locked_category: Boolean(input.category_id),
      tag_ids: input.tag_ids ?? [],
      created_at: now,
      updated_at: now,
    };
    state.transactions.unshift(tx);
    state.undoStack.push({
      description: `Added ${tx.merchant_name}`,
      undo: () => {
        state.transactions = state.transactions.filter((t) => t.id !== tx.id);
      },
    });
    return tx;
  },

  async updateTransaction(
    id: string,
    patch: Partial<Pick<Transaction, "category_id" | "merchant_name" | "notes" | "is_reviewed" | "is_hidden" | "tag_ids" | "user_locked_category">>,
  ): Promise<Transaction> {
    const idx = state.transactions.findIndex((t) => t.id === id);
    if (idx === -1) throw new Error("Transaction not found");
    const prev = { ...state.transactions[idx], tag_ids: [...state.transactions[idx].tag_ids] };
    const next: Transaction = {
      ...prev,
      ...patch,
      user_locked_category:
        patch.user_locked_category !== undefined
          ? patch.user_locked_category
          : patch.category_id !== undefined
            ? Boolean(patch.category_id)
            : prev.user_locked_category,
      updated_at: new Date().toISOString(),
    };
    state.transactions[idx] = next;
    state.undoStack.push({
      description: `Updated ${prev.merchant_name}`,
      undo: () => {
        const i = state.transactions.findIndex((t) => t.id === id);
        if (i !== -1) state.transactions[i] = prev;
      },
    });
    return next;
  },

  async deleteTransaction(id: string): Promise<void> {
    const idx = state.transactions.findIndex((t) => t.id === id);
    if (idx === -1) throw new Error("Transaction not found");
    const prev = { ...state.transactions[idx], tag_ids: [...state.transactions[idx].tag_ids] };
    state.transactions.splice(idx, 1);
    state.undoStack.push({
      description: `Deleted ${prev.merchant_name}`,
      undo: () => {
        state.transactions.splice(Math.min(idx, state.transactions.length), 0, prev);
      },
    });
  },

  async splitTransaction(id: string, splits: TransactionSplitInput[]): Promise<Transaction[]> {
    if (splits.length < 2) {
      throw new Error("At least 2 split rows are required");
    }
    const idx = state.transactions.findIndex((t) => t.id === id);
    if (idx === -1) throw new Error("Transaction not found");
    const parent = { ...state.transactions[idx], tag_ids: [...state.transactions[idx].tag_ids] };
    for (const sp of splits) {
      if (!Number.isFinite(sp.amount_cents) || sp.amount_cents === 0) {
        throw new Error("Every split row must have a valid non-zero amount");
      }
    }
    const total = splits.reduce((sum, sp) => sum + sp.amount_cents, 0);
    if (total !== parent.amount_cents) {
      throw new Error("Split amounts must sum exactly to the parent transaction amount");
    }
    const children: Transaction[] = splits.map((sp, i) => ({
      ...parent,
      id: `${parent.id}-split-${i + 1}`,
      amount_cents: sp.amount_cents,
      category_id: sp.category_id,
      merchant_name: sp.merchant_name?.trim() || `${parent.merchant_name} (Split ${i + 1})`,
      notes: sp.notes ?? parent.notes,
      tag_ids: sp.tag_ids,
      parent_transaction_id: parent.id,
      is_reviewed: true,
      user_locked_category: true,
    }));
    state.transactions[idx] = { ...parent, is_hidden: true, is_reviewed: true };
    state.transactions.unshift(...children);
    state.undoStack.push({
      description: `Split ${parent.merchant_name}`,
      undo: () => {
        const childIds = new Set(children.map((c) => c.id));
        state.transactions = state.transactions.filter((t) => !childIds.has(t.id));
        const pIdx = state.transactions.findIndex((t) => t.id === parent.id);
        if (pIdx !== -1) state.transactions[pIdx] = parent;
      },
    });
    return children;
  },

  async bulkUpdateTransactions(
    ids: string[],
    patch: Partial<Pick<Transaction, "is_reviewed" | "category_id" | "merchant_name" | "tag_ids">>,
  ): Promise<number> {
    const idSet = new Set(ids);
    const trimmedMerchant = patch.merchant_name?.trim() || undefined;
    const snapshots = state.transactions
      .filter((t) => idSet.has(t.id))
      .map((t) => ({ ...t, tag_ids: [...t.tag_ids] }));
    for (let i = 0; i < state.transactions.length; i++) {
      const tx = state.transactions[i];
      if (idSet.has(tx.id)) {
        state.transactions[i] = {
          ...tx,
          ...patch,
          merchant_name: trimmedMerchant ?? tx.merchant_name,
          tag_ids: patch.tag_ids ? Array.from(new Set([...tx.tag_ids, ...patch.tag_ids])) : tx.tag_ids,
          user_locked_category: patch.category_id !== undefined ? Boolean(patch.category_id) : tx.user_locked_category,
        };
      }
    }
    state.undoStack.push({
      description: `Bulk updated ${snapshots.length} transactions`,
      undo: () => {
        const snapMap = new Map(snapshots.map((s) => [s.id, s]));
        state.transactions = state.transactions.map((t) => snapMap.get(t.id) ?? t);
      },
    });
    return snapshots.length;
  },

  async categorizeTransactions(opts?: {
    recategorize_suggested?: boolean;
    detect_transfers?: boolean;
  }): Promise<CategorizeSummary> {
    let examined = 0;
    let applied = 0;
    for (const tx of state.transactions) {
      if (tx.is_hidden || tx.user_locked_category || tx.category_id) continue;
      if (!opts?.recategorize_suggested && tx.ai_suggested_category_id) continue;
      examined += 1;
      if (tx.ai_suggested_category_id) {
        tx.category_id = tx.ai_suggested_category_id;
        tx.ai_suggested_category_id = null;
        applied += 1;
      }
    }
    return {
      total_examined: examined,
      transfer_pairs_linked: 0,
      rule_matched: 0,
      history_matched: 0,
      deterministic_categorized: 0,
      ai_auto_applied: applied,
      ai_suggested: 0,
      ai_deduplicated: 0,
      queued_background: 0,
      failed: 0,
    };
  },

  async undo(): Promise<{ undone: boolean; description?: string }> {
    const entry = state.undoStack.pop();
    if (!entry) return { undone: false };
    entry.undo();
    return { undone: true, description: entry.description };
  },

  async getConnections(): Promise<Connection[]> {
    return [...state.connections];
  },

  async addConnection(input: {
    connector_kind: ConnectorKind;
    display_name: string;
    credentials?: Record<string, string>;
    config?: Record<string, unknown>;
  }): Promise<Connection> {
    const conn: Connection = {
      id: `conn-${Date.now()}`,
      owner_user_id: state.currentUserId,
      connector_kind: input.connector_kind,
      display_name: input.display_name,
      status: "healthy",
      last_sync_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      last_error: null,
      cursor_json: null,
      config_json: JSON.stringify(input.config ?? {}),
      created_at: NOW_ISO,
      updated_at: NOW_ISO,
    };
    state.connections.push(conn);
    return conn;
  },

  async simulateFlakyConnection(input?: {
    connection_id?: string;
    mode?: MockConnectorMode;
  }): Promise<Connection> {
    const target = input?.connection_id
      ? state.connections.find((c) => c.id === input.connection_id)
      : state.connections[0];
    if (!target) {
      throw new Error("no connections available");
    }
    const mode = input?.mode ?? "needs_reauth";
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    target.status = mode;
    target.updated_at = now;
    if (mode === "healthy") {
      target.last_error = null;
    } else if (mode === "needs_reauth") {
      target.last_error = "Simulated OAuth / bank token expiration — reconnect required";
    } else if (mode === "rate_limited") {
      target.last_error = "Simulated upstream HTTP 429 rate limit";
    } else {
      target.last_error = "Simulated upstream institution timeout";
    }
    return { ...target };
  },

  async syncAllConnections(): Promise<SyncResult> {
    state.syncCounter += 1;
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    if (state.localOnlyMode) {
      logNetwork({
        purpose: "bank_sync",
        provider_id: "simplefin",
        method: "GET",
        host: "beta-bridge.simplefin.org",
        path: "/simplefin/accounts",
        status_code: null,
        bytes_sent: 0,
        bytes_received: 0,
        duration_ms: 1,
        privacy_scope: "blocked",
        error: "Blocked by privacy.local_only_mode = true",
      });
      return { added: 0, promoted_pending: 0, updated_accounts: 0 };
    }

    // Reconnect Plaid if needs_reauth on sync
    let updatedAccounts = 0;
    for (const c of state.connections) {
      c.status = "healthy";
      c.last_error = null;
      c.last_sync_at = now;
      c.updated_at = now;
      updatedAccounts += 1;
    }

    // Promote first pending transaction to posted (preserving user category!)
    let promoted = 0;
    const pendingTx = state.transactions.find((t) => t.is_pending);
    if (pendingTx) {
      pendingTx.is_pending = false;
      pendingTx.updated_at = now;
      promoted = 1;
    }

    // Add 1 realistic new pending transaction
    const newTx: Transaction = {
      id: `tx-sync-${state.syncCounter}-${Date.now()}`,
      account_id: "acct-sapphire",
      external_id: `ext-sync-${state.syncCounter}`,
      fingerprint: `fp-sync-${state.syncCounter}`,
      posted_date: "2026-12-16",
      authorized_date: "2026-12-16",
      amount_cents: -(1950 + state.syncCounter * 425),
      currency: "USD",
      raw_name: "SQ *PIKE PLACE BAKERY",
      merchant_name: "Pike Place Bakery",
      category_id: null,
      notes: "",
      is_pending: true,
      is_reviewed: false,
      is_hidden: false,
      is_transfer: false,
      transfer_pair_id: null,
      parent_transaction_id: null,
      ai_confidence: 0.87,
      ai_provider_id: "local-clef",
      ai_suggested_category_id: "cat-coffee",
      ai_scores: { "Coffee & Cafes": 0.87, Dining: 0.09, Groceries: 0.04 },
      ai_privacy_scope: "on_this_host",
      ai_latency_ms: 13,
      user_locked_category: false,
      tag_ids: [],
      created_at: now,
      updated_at: now,
    };
    state.transactions.unshift(newTx);

    logNetwork({
      purpose: "bank_sync",
      provider_id: "simplefin",
      method: "GET",
      host: "beta-bridge.simplefin.org",
      path: "/simplefin/accounts",
      status_code: 200,
      bytes_sent: 0,
      bytes_received: 14280,
      duration_ms: 520,
      privacy_scope: "external_host",
      error: null,
    });
    logNetwork({
      purpose: "ai_decision",
      provider_id: "local-clef",
      method: "POST",
      host: "127.0.0.1:8090",
      path: "/v1/decide",
      status_code: 200,
      bytes_sent: 398,
      bytes_received: 274,
      duration_ms: 13,
      privacy_scope: "on_this_host",
      error: null,
    });

    return { added: 1, promoted_pending: promoted, updated_accounts: updatedAccounts };
  },

  async syncConnection(id: string): Promise<SyncResult> {
    const conn = state.connections.find((c) => c.id === id);
    if (!conn) throw new Error("Connection not found");
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    if (state.localOnlyMode) {
      logNetwork({
        purpose: "bank_sync",
        provider_id: conn.connector_kind,
        method: "GET",
        host: `${conn.connector_kind}.local`,
        path: "/accounts",
        status_code: null,
        bytes_sent: 0,
        bytes_received: 0,
        duration_ms: 1,
        privacy_scope: "blocked",
        error: "Blocked by privacy.local_only_mode = true",
      });
      return { added: 0, promoted_pending: 0, updated_accounts: 0, connection_id: id };
    }
    conn.status = "healthy";
    conn.last_error = null;
    conn.last_sync_at = now;
    conn.updated_at = now;
    const linkedCount = state.accounts.filter((a) => a.connection_id === id).length;
    return {
      added: 0,
      promoted_pending: 0,
      updated_accounts: Math.max(linkedCount, 1),
      connection_id: id,
    };
  },

  async checkConnectionHealth(id: string): Promise<ConnectorHealth> {
    const conn = state.connections.find((c) => c.id === id);
    if (!conn) throw new Error("Connection not found");
    return {
      status: conn.status,
      message: conn.last_error ?? "Connection responsive",
      latency_ms: 142,
    };
  },

  async getConnectionPurgePreview(id: string): Promise<ConnectionPurgePreview> {
    const conn = state.connections.find((c) => c.id === id);
    if (!conn) throw new Error(`connection '${id}' not found`);
    const caller = state.users.find((u) => u.id === state.currentUserId);
    const allAccts = state.accounts.filter((a) => a.connection_id === id);
    const hasOtherPrivate = allAccts.some(
      (a) => a.visibility === "private" && a.owner_user_id !== state.currentUserId,
    );
    const hasOtherOwner = allAccts.some((a) => a.owner_user_id !== state.currentUserId);
    const purge_blocked_reason = hasOtherPrivate
      ? "This connection includes another household member's private accounts. Disconnect without purging instead."
      : caller?.role !== "admin" && hasOtherOwner
        ? "This connection includes accounts owned by another household member. Disconnect without purging instead."
        : null;
    const visibleAccts = allAccts.filter(
      (a) => a.visibility === "shared" || a.owner_user_id === state.currentUserId,
    );
    const accounts = visibleAccts.map((a) => ({
      id: a.id,
      name: a.name,
      transaction_count: state.transactions.filter((t) => t.account_id === a.id).length,
    }));
    const transaction_count = accounts.reduce((sum, a) => sum + a.transaction_count, 0);
    const revisionRaw = [...allAccts]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((a) => {
        const acctTxs = state.transactions
          .filter((t) => t.account_id === a.id)
          .sort((x, y) => x.id.localeCompare(y.id))
          .map(
            (t) =>
              `${t.id}:${t.posted_date}:${t.amount_cents}:${t.merchant_name}:${t.category_id ?? ""}:${t.notes}:${t.is_reviewed ? 1 : 0}:${t.updated_at}`,
          )
          .join(",");
        const acctRecs = state.recurring
          .filter((r) => r.account_id === a.id)
          .sort((x, y) => x.id.localeCompare(y.id))
          .map((r) => `${r.id}:${r.updated_at}`)
          .join(",");
        return `${a.id}:${a.name}:${a.owner_user_id}:${a.visibility}:${a.updated_at}:[${acctTxs}]:[${acctRecs}]`;
      })
      .join("|");
    // M54: Hash into an opaque digest so private account names, merchants, amounts, and notes
    // are never exposed in plaintext inside preview_revision.
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b1;
    for (let i = 0; i < revisionRaw.length; i++) {
      const ch = revisionRaw.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 0x01000193);
      h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b);
    }
    const opaqueDigest = `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
    return {
      connection_id: conn.id,
      display_name: conn.display_name,
      preview_revision: `demo-rev-${conn.id}-${opaqueDigest}`,
      account_count: accounts.length,
      transaction_count,
      balance_count: accounts.length,
      recurring_series_count: 0,
      linked_joint_account_count: 0,
      incoming_linked_feed_count: 0,
      purge_blocked_reason,
      accounts,
    };
  },

  async getAllConnectionLinks(): Promise<ConnectionAccountLinkInfo[]> {
    return [];
  },

  async getConnectionLinks(_id: string): Promise<ConnectionAccountLinkInfo[]> {
    return [];
  },

  async separateConnectionLink(
    id: string,
    external_id: string,
  ): Promise<{ separated: boolean; connection_id: string; external_id: string }> {
    return { separated: true, connection_id: id, external_id };
  },

  async deleteConnection(
    id: string,
    opts?: { purge?: boolean; preview_revision?: string },
  ): Promise<DeleteConnectionResult> {
    let purged_accounts = 0;
    let purged_transactions = 0;
    let purged_balances = 0;
    if (opts?.purge) {
      const preview = await this.getConnectionPurgePreview(id);
      if (preview.purge_blocked_reason) {
        throw new Error(preview.purge_blocked_reason);
      }
      if (!opts.preview_revision) {
        throw new Error("preview_revision is required when purge=true; fetch /purge-preview first");
      }
      if (opts.preview_revision !== preview.preview_revision) {
        throw new Error(
          "Connection accounts changed since the purge preview was generated. Refresh the preview before confirming.",
        );
      }
      const acctIds = new Set(state.accounts.filter((a) => a.connection_id === id).map((a) => a.id));
      purged_accounts = acctIds.size;
      purged_balances = acctIds.size;
      const beforeTx = state.transactions.length;
      state.transactions = state.transactions.filter((t) => !acctIds.has(t.account_id));
      purged_transactions = beforeTx - state.transactions.length;
      state.recurring = state.recurring.filter((r) => !r.account_id || !acctIds.has(r.account_id));
      state.accounts = state.accounts.filter((a) => !acctIds.has(a.id));
    } else {
      state.accounts = state.accounts.map((a) =>
        a.connection_id === id ? { ...a, connection_id: null } : a,
      );
    }
    state.connections = state.connections.filter((c) => c.id !== id);
    return {
      deleted: true,
      purged: Boolean(opts?.purge),
      id,
      purged_accounts,
      purged_transactions,
      purged_balances,
    };
  },

  async getAccountDuplicates(): Promise<DuplicateAccountSuggestion[]> {
    return [];
  },

  async suggestAccountTypes(): Promise<AccountTypeSuggestionsResponse> {
    const active = state.accounts.filter(
      (a) =>
        !a.is_hidden &&
        !(
          a.account_type === "other" &&
          a.account_subtype &&
          ["real_estate", "vehicle", "valuable", "other_asset"].includes(a.account_subtype)
        ),
    );
    const suggestions: AccountTypeSuggestionsResponse["suggestions"] = [];
    for (const a of active) {
      const text = `${a.name} ${a.account_subtype ?? ""}`.toLowerCase();
      let suggested: Account["account_type"] | null = null;
      if (/\b(mortgage)\b/.test(text)) suggested = "mortgage";
      else if (/\b(loan|heloc)\b/.test(text)) suggested = "loan";
      else if (
        /\b(card|bonvoy|marriott|explorer|quest|sapphire|freedom|venture|quicksilver|savor|strata|platinum|amex|visa|mastercard|discover|skymiles|aadvantage|hilton|hyatt|ihg|rewards)\b/.test(
          text,
        ) &&
        !/\b(checking|debit)\b/.test(text)
      ) {
        suggested = "credit";
      } else if (/\b(cash reserve|money market|savings|saving|hysa)\b/.test(text)) {
        suggested = "savings";
      } else if (/\b(brokerage|invest|investing|investment|ira|roth|401k|retirement|pcra|crypto|hsa)\b/.test(text)) {
        suggested = "investment";
      } else if (/\b(checking|debit)\b/.test(text)) {
        suggested = "checking";
      }
      if (suggested && suggested !== a.account_type) {
        suggestions.push({
          account_id: a.id,
          account_name: a.name,
          institution_name: a.institution_name,
          current_type: a.account_type,
          suggested_type: suggested,
          confidence: 0.92,
        });
      }
    }
    return {
      available: true,
      reason: null,
      provider: "Local demo",
      checked_count: active.length,
      failed_count: 0,
      suggestions,
    };
  },

  async mergeDuplicateAccount(
    primary_account_id: string,
    duplicate_account_id: string,
    _merge_revision?: string,
    strategy: MergeDuplicateStrategy = "merge",
  ): Promise<MergeDuplicateAccountResult> {
    const primary = state.accounts.find((a) => a.id === primary_account_id);
    const dup = state.accounts.find((a) => a.id === duplicate_account_id);
    if (!primary || !dup || primary.id === dup.id) {
      throw new Error("Invalid accounts for duplicate merge");
    }
    let moved_transactions = 0;
    let discarded_transactions = 0;
    if (strategy === "keep_primary") {
      const removedIds = new Set(
        state.transactions.filter((t) => t.account_id === dup.id).map((t) => t.id),
      );
      discarded_transactions = removedIds.size;
      state.transactions = state.transactions
        .filter((t) => !removedIds.has(t.id))
        .map((t) =>
          t.transfer_pair_id && removedIds.has(t.transfer_pair_id)
            ? { ...t, transfer_pair_id: null }
            : t,
        );
    } else {
      state.transactions = state.transactions.map((t) => {
        if (t.account_id === dup.id) {
          moved_transactions += 1;
          return { ...t, account_id: primary.id };
        }
        return t;
      });
    }
    state.recurring = state.recurring.map((r) =>
      r.account_id === dup.id ? { ...r, account_id: primary.id } : r,
    );
    state.accounts = state.accounts.filter((a) => a.id !== dup.id);
    return {
      merged: true,
      primary_account_id: primary.id,
      removed_account_id: dup.id,
      moved_transactions,
      deduplicated_transactions: 0,
      discarded_transactions,
      moved_balances: 0,
      linked_connection_id: dup.connection_id,
    };
  },

  async getSyncSettings(): Promise<SyncSettings> {
    return { ...state.syncSettings };
  },

  async updateSyncSettings(patch: Partial<SyncSettings>): Promise<SyncSettings> {
    state.syncSettings = {
      enabled: patch.enabled ?? state.syncSettings.enabled,
      interval_minutes: Math.max(15, Math.min(10_080, patch.interval_minutes ?? state.syncSettings.interval_minutes)),
      lookback_days: Math.max(7, Math.min(730, patch.lookback_days ?? state.syncSettings.lookback_days)),
    };
    return { ...state.syncSettings };
  },

  async claimSimpleFinToken(input: {
    setup_token: string;
    display_name?: string;
    sync_now?: boolean;
    sync_in_background?: boolean;
    replace_connection_id?: string;
  }): Promise<ConnectionWithSyncResponse> {
    if (!input.setup_token.trim()) {
      throw new Error("setup_token is required");
    }
    let conn: Connection;
    const replaceId = input.replace_connection_id?.trim();
    if (replaceId) {
      const existing = state.connections.find((c) => c.id === replaceId);
      if (!existing) {
        throw new Error(`connection '${replaceId}' not found`);
      }
      if (existing.connector_kind !== "simplefin") {
        throw new Error("replace_connection_id must refer to an existing SimpleFIN connection");
      }
      existing.display_name = input.display_name?.trim() || existing.display_name;
      existing.status = "healthy";
      existing.last_sync_at = null;
      existing.last_error = null;
      existing.updated_at = new Date().toISOString();
      conn = { ...existing };
    } else {
      conn = await this.addConnection({
        connector_kind: "simplefin",
        display_name: input.display_name?.trim() || "SimpleFIN Bridge",
        config: { bridge_host: "beta-bridge.simplefin.org" },
      });
    }
    const sync = input.sync_now
      ? { added: 0, promoted_pending: 0, updated_accounts: 1, connection_id: conn.id, synced_connections: 1, failed: 0, skipped_local_only: false }
      : undefined;
    const sync_queued = Boolean(!input.sync_now && input.sync_in_background);
    return {
      connection: conn,
      sync,
      sync_queued: sync_queued || undefined,
      verified_message: "Verified SimpleFIN Bridge connectivity (demo mode)",
    };
  },

  async getVaultPlaidConfig(): Promise<VaultPlaidConfig> {
    return {
      byo_configured: state.plaidByoConfigured,
      environment: state.plaidByoEnv,
      managed_proxy_available: false,
      local_only_mode: state.localOnlyMode,
    };
  },

  async updateVaultPlaidConfig(input: {
    client_id: string;
    secret: string;
    environment?: PlaidEnvironment;
  }): Promise<VaultPlaidConfig> {
    if (!input.client_id.trim() || !input.secret.trim()) {
      throw new Error("both client_id and secret are required");
    }
    state.plaidByoConfigured = true;
    state.plaidByoEnv = input.environment ?? "sandbox";
    return this.getVaultPlaidConfig();
  },

  async createVaultPlaidLinkToken(input?: {
    connection_id?: string;
    redirect_uri?: string;
    institution_id?: string;
  }): Promise<PlaidLinkTokenResponse> {
    return {
      link_token: `link-demo-${input?.connection_id ?? Date.now()}`,
      mode: "byo",
      environment: state.plaidByoEnv,
    };
  },

  async exchangeVaultPlaidToken(input: {
    public_token: string;
    institution_name?: string;
    institution_id?: string;
    sync_now?: boolean;
  }): Promise<ConnectionWithSyncResponse> {
    const conn = await this.addConnection({
      connector_kind: "plaid",
      display_name: input.institution_name?.trim() || "Plaid Bank Connection",
      config: {
        environment: state.plaidByoEnv,
        institution_name: input.institution_name?.trim() || "Plaid Bank Connection",
        institution_id: input.institution_id,
        managed: false,
      },
    });
    const sync = input.sync_now
      ? { added: 0, promoted_pending: 0, updated_accounts: 1, connection_id: conn.id, synced_connections: 1, failed: 0, skipped_local_only: false }
      : undefined;
    return { connection: conn, sync, item_id: `item-demo-${Date.now()}` };
  },

  async getSpendPulse(params: {
    month?: string;
    baseline?: BaselineWindow;
    pace_adjusted?: boolean;
  }): Promise<SpendPulseReport> {
    const monthOrder = [
      "2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06",
      "2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12",
    ];
    const requestedMonth = params.month ?? CURRENT_MONTH;
    const month = monthOrder.includes(requestedMonth) ? requestedMonth : CURRENT_MONTH;
    const baselineWindow = params.baseline ?? "avg_6m";
    const paceAdjusted = params.pace_adjusted ?? true;
    const txs = visibleTransactions().filter((t) => !t.is_transfer && t.amount_cents < 0);

    const curIdx = Math.max(0, monthOrder.indexOf(month));

    let baselineMonths: string[];
    if (baselineWindow === "last_month") {
      baselineMonths = curIdx > 0 ? [monthOrder[curIdx - 1]] : [monthOrder[0]];
    } else if (baselineWindow === "avg_3m") {
      baselineMonths = monthOrder.slice(Math.max(0, curIdx - 3), curIdx);
    } else if (baselineWindow === "same_month_last_year") {
      // Simulate seasonal baseline using Jan + slight 0.94 factor
      baselineMonths = ["2026-01"];
    } else {
      baselineMonths = monthOrder.slice(Math.max(0, curIdx - 6), curIdx);
    }
    if (baselineMonths.length === 0) baselineMonths = [monthOrder[0]];

    const sparkMonths = monthOrder.slice(Math.max(0, curIdx - 5), curIdx + 1);
    const expenseCategories = state.categories.filter((c) => !c.is_income && !c.is_transfer);
    const paceFactor = paceAdjusted ? AS_OF_DAY / DAYS_IN_MONTH : 1;

    const rows: SpendPulseRow[] = [];
    let totalCurrent = 0;
    let totalBaseline = 0;
    let totalProjected = 0;

    for (const cat of expenseCategories) {
      const catTxs = txs.filter(
        (t) => (t.category_id ?? t.ai_suggested_category_id) === cat.id,
      );
      const currentMonthTxs = catTxs.filter((t) => t.posted_date.startsWith(month));
      const currentCents = currentMonthTxs.reduce((s, t) => s + Math.abs(t.amount_cents), 0);

      let baselineSum = 0;
      for (const bm of baselineMonths) {
        const bmTxs = catTxs.filter((t) => {
          if (!t.posted_date.startsWith(bm)) return false;
          if (paceAdjusted) {
            const day = Number(t.posted_date.slice(8, 10));
            return day <= AS_OF_DAY;
          }
          return true;
        });
        baselineSum += bmTxs.reduce((s, t) => s + Math.abs(t.amount_cents), 0);
      }

      let baselineCents = Math.round(baselineSum / baselineMonths.length);
      if (baselineWindow === "same_month_last_year") {
        baselineCents = Math.round(baselineCents * 0.94);
      }
      if (currentCents === 0 && baselineCents === 0) continue;

      const deltaCents = currentCents - baselineCents;
      const variancePct = baselineCents > 0 ? Number(((deltaCents / baselineCents) * 100).toFixed(1)) : 0;
      const projectedCents =
        cat.id === "cat-housing" || cat.id === "cat-health"
          ? currentCents
          : Math.round(currentCents / Math.max(0.25, paceFactor));

      const sparkline = sparkMonths.map((sm) =>
        catTxs.filter((t) => t.posted_date.startsWith(sm)).reduce((s, t) => s + Math.abs(t.amount_cents), 0),
      );

      totalCurrent += currentCents;
      totalBaseline += baselineCents;
      totalProjected += projectedCents;

      rows.push({
        category_id: cat.id,
        category_name: cat.name,
        group_name: cat.group_name,
        current_cents: currentCents,
        baseline_cents: baselineCents,
        delta_cents: deltaCents,
        variance_pct: variancePct,
        projected_month_end_cents: projectedCents,
        sparkline_6m_cents: sparkline,
        transaction_count: currentMonthTxs.length,
      });
    }

    rows.sort((a, b) => Math.abs(b.delta_cents) - Math.abs(a.delta_cents));

    const totalDelta = totalCurrent - totalBaseline;
    const totalVariancePct =
      totalBaseline > 0 ? Number(((totalDelta / totalBaseline) * 100).toFixed(1)) : 0;

    // Merchant-level variance drivers
    const drivers: VarianceDriver[] = [
      {
        merchant_name: "DoorDash (Delivery)",
        category_id: "cat-dining",
        category_name: "Dining",
        current_cents: 26210,
        baseline_cents: 4800,
        delta_cents: 21410,
        current_visits: 3,
        baseline_avg_visits: 1.0,
        summary: "3 orders MTD vs 1.0 avg (+$214.10)",
      },
      {
        merchant_name: "Osteria Mozza",
        category_id: "cat-dining",
        category_name: "Dining",
        current_cents: 16450,
        baseline_cents: 0,
        delta_cents: 16450,
        current_visits: 1,
        baseline_avg_visits: 0,
        summary: "Anniversary dinner ($164.50)",
      },
      {
        merchant_name: "Comcast Xfinity",
        category_id: "cat-utilities",
        category_name: "Utilities",
        current_cents: 9999,
        baseline_cents: 8500,
        delta_cents: 1499,
        current_visits: 1,
        baseline_avg_visits: 1.0,
        summary: "Recurring bill increased +17.6% (+$14.99)",
      },
      {
        merchant_name: "Blue Bottle Coffee",
        category_id: "cat-coffee",
        category_name: "Coffee & Cafes",
        current_cents: 2125,
        baseline_cents: 3450,
        delta_cents: -1325,
        current_visits: 2,
        baseline_avg_visits: 4.5,
        summary: "Down 38% vs rolling average (-$13.25)",
      },
    ];

    return {
      month,
      as_of_day: AS_OF_DAY,
      days_in_month: DAYS_IN_MONTH,
      baseline_window: baselineWindow,
      pace_adjusted: paceAdjusted,
      total_current_cents: totalCurrent,
      total_baseline_cents: totalBaseline,
      total_delta_cents: totalDelta,
      total_variance_pct: totalVariancePct,
      total_projected_cents: totalProjected,
      rows,
      drivers,
    };
  },

  async getCashFlow(
    month = CURRENT_MONTH,
    opts?: { includeIncomeHistory?: number },
  ): Promise<CashFlowReport> {
    const visible = visibleTransactions();
    const hasMonthTxs = visible.some((t) => t.posted_date.startsWith(month));
    const effectiveMonth = hasMonthTxs ? month : CURRENT_MONTH;
    const txs = visible.filter((t) => t.posted_date.startsWith(effectiveMonth) && !t.is_transfer);
    const catById = new Map(state.categories.map((c) => [c.id, c]));

    const incomeByCat = new Map<string, number>();
    const expenseByGroup = new Map<string, number>();

    let incomeCents = 0;
    let expensesCents = 0;

    for (const tx of txs) {
      const cat = tx.category_id ? catById.get(tx.category_id) : undefined;
      if (cat?.is_transfer) continue;
      if (tx.amount_cents > 0) {
        incomeCents += tx.amount_cents;
        const label = cat?.name ?? "Other Income";
        incomeByCat.set(label, (incomeByCat.get(label) ?? 0) + tx.amount_cents);
      } else {
        const abs = Math.abs(tx.amount_cents);
        expensesCents += abs;
        const group = cat?.group_name ?? "Uncategorized";
        expenseByGroup.set(group, (expenseByGroup.get(group) ?? 0) + abs);
      }
    }

    const netSavings = Math.max(0, incomeCents - expensesCents);
    const savingsRate = incomeCents > 0 ? Number(((netSavings / incomeCents) * 100).toFixed(1)) : 0;

    let incomeHistoryCents: number[] | undefined;
    if (opts?.includeIncomeHistory && opts.includeIncomeHistory > 0) {
      const count = Math.min(24, Math.max(1, Math.floor(opts.includeIncomeHistory)));
      const [yStr, mStr] = effectiveMonth.split("-");
      const baseYear = Number(yStr);
      const baseMonth = Number(mStr);
      const months: string[] = [];
      for (let offset = count - 1; offset >= 0; offset -= 1) {
        const total = baseYear * 12 + (baseMonth - 1) - offset;
        const y = Math.floor(total / 12);
        const m = ((total % 12) + 12) % 12 + 1;
        months.push(`${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}`);
      }
      const byMonth = new Map<string, number>();
      for (const tx of visible) {
        if (tx.is_transfer || tx.amount_cents <= 0) continue;
        const cat = tx.category_id ? catById.get(tx.category_id) : undefined;
        if (cat?.is_transfer) continue;
        const ym = tx.posted_date.slice(0, 7);
        byMonth.set(ym, (byMonth.get(ym) ?? 0) + tx.amount_cents);
      }
      incomeHistoryCents = months.map((m) => byMonth.get(m) ?? 0);
    }

    return {
      month: effectiveMonth,
      income_cents: incomeCents,
      expenses_cents: expensesCents,
      net_savings_cents: netSavings,
      savings_rate_pct: savingsRate,
      income_sources: Array.from(incomeByCat.entries()).map(([label, amount_cents], i) => ({
        id: `inc-${i}`,
        label,
        amount_cents,
        kind: "income",
      })),
      expense_groups: Array.from(expenseByGroup.entries())
        .sort((a, b) => b[1] - a[1])
        .map(([label, amount_cents], i) => ({
          id: `exp-${i}`,
          label,
          amount_cents,
          kind: "expense",
        })),
      ...(incomeHistoryCents ? { income_history_cents: incomeHistoryCents } : {}),
    };
  },

  async getRules(): Promise<Rule[]> {
    return [...state.rules].sort((a, b) => a.priority - b.priority);
  },

  async dryRunRule(rule: Pick<Rule, "conditions" | "actions">): Promise<RuleDryRunResult> {
    const txs = visibleTransactions();
    const matched = txs.filter((tx) => matchesRule(tx, rule));
    const previews: RuleMatchPreview[] = matched.slice(0, 12).map((tx) => ({
      transaction_id: tx.id,
      posted_date: tx.posted_date,
      amount_cents: tx.amount_cents,
      before_merchant: tx.merchant_name,
      after_merchant: rule.actions.rename_merchant || tx.merchant_name,
      before_category_id: tx.category_id,
      after_category_id: rule.actions.set_category_id ?? tx.category_id,
    }));
    return { matched_count: matched.length, previews };
  },

  async createRule(input: Omit<Rule, "id" | "created_at" | "updated_at">): Promise<Rule> {
    const r: Rule = {
      ...input,
      id: `rule-${Date.now()}`,
      created_at: NOW_ISO,
      updated_at: NOW_ISO,
    };
    state.rules.push(r);
    return r;
  },

  async updateRule(id: string, patch: Partial<Rule>): Promise<Rule> {
    const idx = state.rules.findIndex((r) => r.id === id);
    if (idx === -1) throw new Error("Rule not found");
    state.rules[idx] = { ...state.rules[idx], ...patch, updated_at: NOW_ISO };
    return state.rules[idx];
  },

  async deleteRule(id: string): Promise<void> {
    state.rules = state.rules.filter((r) => r.id !== id);
  },

  async reorderRules(rule_ids: string[]): Promise<Rule[]> {
    const now = new Date().toISOString();
    rule_ids.forEach((id, idx) => {
      const rule = state.rules.find((r) => r.id === id);
      if (rule) {
        rule.priority = (idx + 1) * 10;
        rule.updated_at = now;
      }
    });
    return [...state.rules].sort((a, b) => a.priority - b.priority);
  },

  async applyRules(): Promise<ApplyRulesResponse> {
    const sorted = [...state.rules].filter((r) => r.is_enabled).sort((a, b) => a.priority - b.priority);
    const snapshots: Transaction[] = [];
    for (let i = 0; i < state.transactions.length; i++) {
      const tx = state.transactions[i];
      if (tx.is_hidden) continue;
      let updated = { ...tx, tag_ids: [...tx.tag_ids] };
      let changed = false;
      for (const rule of sorted) {
        if (!matchesRule(updated, rule)) continue;
        if (rule.actions.set_category_id && !updated.user_locked_category) {
          if (updated.category_id !== rule.actions.set_category_id) {
            updated.category_id = rule.actions.set_category_id;
            changed = true;
          }
        }
        if (rule.actions.rename_merchant && updated.merchant_name !== rule.actions.rename_merchant) {
          updated.merchant_name = rule.actions.rename_merchant;
          changed = true;
        }
        if (rule.actions.mark_reviewed && !updated.is_reviewed) {
          updated.is_reviewed = true;
          changed = true;
        }
        if (rule.stop_processing) break;
      }
      if (changed) {
        snapshots.push({ ...tx, tag_ids: [...tx.tag_ids] });
        state.transactions[i] = { ...updated, updated_at: new Date().toISOString() };
      }
    }
    if (snapshots.length > 0) {
      state.undoStack.push({
        description: `Applied rules to ${snapshots.length} transactions`,
        undo: () => {
          const snapMap = new Map(snapshots.map((s) => [s.id, s]));
          state.transactions = state.transactions.map((t) => snapMap.get(t.id) ?? t);
        },
      });
    }
    return { updated_count: snapshots.length };
  },

  async draftRule(prompt: string): Promise<DraftRuleResponse> {
    const lower = prompt.toLowerCase();
    let merchant = "Trader Joe";
    let categoryId = "cat-groceries";
    if (lower.includes("coffee") || lower.includes("starbucks") || lower.includes("stumptown")) {
      merchant = lower.includes("starbucks") ? "Starbucks" : "Stumptown";
      categoryId = "cat-coffee";
    } else if (lower.includes("doordash") || lower.includes("uber eats") || lower.includes("dining")) {
      merchant = "DoorDash";
      categoryId = "cat-dining";
    } else if (lower.includes("amazon")) {
      merchant = "Amazon";
      categoryId = "cat-shopping";
    } else if (lower.includes("shell") || lower.includes("gas") || lower.includes("transit")) {
      merchant = "Shell";
      categoryId = "cat-transport";
    }

    const rule: Omit<Rule, "id" | "created_at" | "updated_at"> = {
      name: `Auto: ${merchant} -> ${state.categories.find((c) => c.id === categoryId)?.name ?? "Category"}`,
      priority: 50,
      is_enabled: true,
      conditions: { merchant_contains: merchant, direction: "outflow" },
      actions: { set_category_id: categoryId, mark_reviewed: true },
      stop_processing: true,
    };
    const dry_run = await this.dryRunRule(rule);
    logNetwork({
      purpose: "ai_insights",
      provider_id: "lan-ollama",
      method: "POST",
      host: "192.168.1.42:11434",
      path: "/v1/chat/completions",
      status_code: 200,
      bytes_sent: 640,
      bytes_received: 410,
      duration_ms: 218,
      privacy_scope: "on_your_network",
      error: null,
    });
    return {
      rule,
      dry_run,
      provider_id: "lan-ollama",
      privacy_scope: "on_your_network",
    };
  },

  async getRecurring(): Promise<RecurringSeries[]> {
    const visibleActiveIds = visibleAccountIds(false);
    return state.recurring
      .filter((r) => !r.account_id || visibleActiveIds.has(r.account_id))
      .sort((a, b) => a.next_expected_date.localeCompare(b.next_expected_date));
  },

  async detectRecurring(): Promise<RecurringSeries[]> {
    const visibleActiveIds = visibleAccountIds(false);
    return state.recurring
      .filter((r) => !r.account_id || visibleActiveIds.has(r.account_id))
      .sort((a, b) => a.next_expected_date.localeCompare(b.next_expected_date));
  },

  async getSavedReports(): Promise<SavedReport[]> {
    return [...state.savedReports];
  },

  async createSavedReport(input: { name: string; report_type: string; query_json: string }): Promise<SavedReport> {
    const rep: SavedReport = {
      id: `rep-${Date.now()}`,
      owner_user_id: state.currentUserId,
      ...input,
      created_at: NOW_ISO,
      updated_at: NOW_ISO,
    };
    state.savedReports.unshift(rep);
    return rep;
  },

  async deleteSavedReport(id: string): Promise<void> {
    state.savedReports = state.savedReports.filter((r) => r.id !== id);
  },

  async getAiStatus(): Promise<AiStatus> {
    return {
      ...state.aiStatus,
      local_only_mode: state.localOnlyMode,
      decision_profile: { ...state.aiStatus.decision_profile },
      insights_profile: { ...state.aiStatus.insights_profile },
      shadow_profile: state.aiStatus.shadow_profile
        ? {
            ...state.aiStatus.shadow_profile,
            privacy_scope: state.localOnlyMode ? "blocked" : "external_host",
            enabled: !state.localOnlyMode,
          }
        : null,
    };
  },

  async listAiModels(input: { endpoint: string; role?: "decision" | "insights" }): Promise<string[]> {
    const ep = input.endpoint.toLowerCase();
    if (ep.includes("typesafe.ai") || ep.endsWith("/systemone")) {
      return ["jev-latest", "jev-preview", "jev-1.16.0"];
    }
    if (ep.includes("generativelanguage.googleapis.com")) {
      return input.role === "decision"
        ? ["gemini-decision-2", "gemini-decision-1"]
        : ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.0-flash"];
    }
    if (ep.includes("api.anthropic.com")) {
      return ["claude-sonnet-4-5", "claude-haiku-4-5", "claude-opus-4-5"];
    }
    if (ep.includes("api.openai.com")) {
      return ["gpt-4o-mini", "gpt-4.1-mini", "gpt-4.1", "gpt-4o"];
    }
    if (ep.includes("8787")) {
      return ["clef-finance-v1"];
    }
    return ["qwen2.5:14b-instruct", "qwen2.5:7b-instruct", "llama3.2:3b"];
  },

  async checkAiProvider(input: CheckAiProviderInput): Promise<AiConnectivityResult> {
    const endpoint = input.endpoint.trim();
    if (input.role === "decision" && input.mode === "off") {
      return {
        ok: false,
        host: "127.0.0.1",
        privacy_scope: "on_this_host",
        endpoint,
        models_url: null,
        http_status: null,
        latency_ms: 0,
        models: [],
        models_error: null,
        decision: null,
        error: "Decision provider is set to Off. Choose a preset above to test.",
      };
    }
    if (!endpoint) {
      return {
        ok: false,
        host: "",
        privacy_scope: "on_this_host",
        endpoint,
        models_url: null,
        http_status: null,
        latency_ms: 0,
        models: [],
        models_error: null,
        decision: null,
        error: "Endpoint URL is required before testing connectivity.",
      };
    }
    let host = "";
    try {
      host = new URL(endpoint).hostname;
    } catch {
      return {
        ok: false,
        host: "",
        privacy_scope: "on_this_host",
        endpoint,
        models_url: null,
        http_status: null,
        latency_ms: 0,
        models: [],
        models_error: null,
        decision: null,
        error: `Invalid endpoint URL: ${endpoint}`,
      };
    }
    const isLocal = host === "127.0.0.1" || host === "localhost" || host === "host.docker.internal";
    const isLan =
      host.endsWith(".local") ||
      host.startsWith("10.") ||
      host.startsWith("192.168.") ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host);
    const scope = isLocal ? "on_this_host" : isLan ? "on_your_network" : "external_host";
    if (state.localOnlyMode && scope === "external_host") {
      return {
        ok: false,
        host,
        privacy_scope: "blocked",
        endpoint,
        models_url: null,
        http_status: null,
        latency_ms: 0,
        models: [],
        models_error: null,
        decision: null,
        error: `Blocked by Local-Only Privacy Guard (external host '${host}').`,
      };
    }
    const models = await demoApi.listAiModels({ endpoint, role: input.role });
    const decision =
      input.role === "decision" && input.run_decision
        ? await demoApi.testAiDecision({
            task: "categorize_transaction",
            kind: "choice",
            prompt: "Merchant: BLUE BOTTLE COFFEE | Raw: SQ *BLUE BOTTLE | Amount: -$6.75",
            labels: ["Coffee & Cafes", "Dining", "Groceries", "Shopping"],
          })
        : null;
    return {
      ok: true,
      host,
      privacy_scope: scope,
      endpoint,
      models_url: `${endpoint.replace(/\/+$/, "").replace(/\/(chat\/completions|completions|decide|decisions|systemone|messages)$/, "")}/models`,
      http_status: 200,
      latency_ms: 14,
      models,
      models_error: null,
      decision,
      error: null,
    };
  },

  async discoverAiServers(host?: string | null): Promise<AiDiscoveryResult> {
    const cleanHost = host?.trim() || "127.0.0.1";
    const isLocal = cleanHost === "127.0.0.1" || cleanHost === "localhost";
    const scope = isLocal ? "on_this_host" : "on_your_network";
    const base = `http://${cleanHost.replace(/^https?:\/\//, "").replace(/\/.*$/, "")}`;
    return {
      host: cleanHost,
      privacy_scope: scope,
      probed: [`${cleanHost}:11434`, `${cleanHost}:1234`, `${cleanHost}:8080`, `${cleanHost}:8081`, `${cleanHost}:8000`, `${cleanHost}:8787`],
      servers: [
        {
          base_url: `${base}:11434`,
          kind: "ollama",
          label: "Ollama",
          provider_id: "local-ollama",
          models: ["qwen2.5:14b-instruct", "qwen2.5:7b-instruct", "llama3.2:3b"],
          latency_ms: isLocal ? 4 : 11,
          privacy_scope: scope,
          decision_url: `${base}:11434/v1/chat/completions`,
          decision_mode: "logprob",
          insights_url: `${base}:11434/v1`,
        },
        {
          base_url: `${base}:8787`,
          kind: "clef",
          label: "Clef / Jev",
          provider_id: "local-clef",
          models: ["clef-finance-v1"],
          latency_ms: isLocal ? 3 : 9,
          privacy_scope: scope,
          decision_url: `${base}:8787/v1/decide`,
          decision_mode: "jev_compatible",
          insights_url: `${base}:8787/v1`,
        },
      ],
    };
  },

  async updateAiConfig(input: UpdateAiConfig): Promise<AiStatus> {
    const cur = state.aiStatus;
    const decEndpoint = input.decision_endpoint?.trim() || cur.decision_profile.endpoint;
    const decMeta = classifyEndpoint(decEndpoint);
    const decMode = input.decision_mode;
    const decEnabled = decMode !== undefined ? decMode !== "off" : cur.decision_profile.enabled;

    cur.decision_profile = {
      ...cur.decision_profile,
      id: input.decision_provider_id?.trim() || cur.decision_profile.id,
      name: input.decision_provider_id?.trim() || cur.decision_profile.name,
      kind: decMode ?? cur.decision_profile.kind,
      endpoint: decEndpoint,
      host: decMeta.host,
      model: input.decision_model?.trim() || cur.decision_profile.model,
      privacy_scope: decMeta.scope,
      enabled: decEnabled,
      auto_apply_threshold: input.auto_apply_threshold ?? cur.decision_profile.auto_apply_threshold,
    };

    const insEndpoint = input.insights_endpoint?.trim() || cur.insights_profile.endpoint;
    const insMeta = classifyEndpoint(insEndpoint);
    const insEnabled = input.insights_enabled ?? cur.insights_profile.enabled;
    cur.insights_profile = {
      ...cur.insights_profile,
      id: insEnabled
        ? input.insights_provider_id?.trim() || cur.insights_profile.id
        : "mock-insights",
      name: insEnabled
        ? input.insights_provider_id?.trim() || cur.insights_profile.name
        : "Local Grounded Insights (SQLCipher)",
      kind: insEnabled ? "openai_compatible" : "local_grounded",
      endpoint: insEnabled ? insEndpoint : "http://127.0.0.1:11434/v1",
      host: insEnabled ? insMeta.host : "127.0.0.1",
      model: input.insights_model?.trim() || cur.insights_profile.model,
      privacy_scope: insEnabled ? insMeta.scope : "on_this_host",
      enabled: true,
    };

    return this.getAiStatus();
  },

  async testAiDecision(req: DecisionRequest): Promise<DecisionResponse> {
    logNetwork({
      purpose: "ai_decision",
      provider_id: "local-clef",
      method: "POST",
      host: "127.0.0.1:8090",
      path: "/v1/decide",
      status_code: 200,
      bytes_sent: 384,
      bytes_received: 268,
      duration_ms: 14,
      privacy_scope: "on_this_host",
      error: null,
    });
    const labels = req.labels.length ? req.labels : ["Coffee & Cafes", "Dining", "Groceries", "Shopping"];
    return {
      label: labels[0],
      confidence: 0.94,
      scores: {
        [labels[0]]: 0.94,
        ...(labels[1] ? { [labels[1]]: 0.04 } : {}),
        ...(labels[2] ? { [labels[2]]: 0.02 } : {}),
      },
      latency_ms: 14,
      provider_id: "local-clef",
      privacy_scope: "on_this_host",
      leaves_device: false,
    };
  },

  async askHearth(question: string, history: AskHistoryTurn[] = []): Promise<InsightsAnswer> {
    const q = question.toLowerCase();
    const prevSpec = history.length > 0 ? history[history.length - 1]?.query_spec ?? null : null;
    const isFollowup =
      Boolean(prevSpec) &&
      (q.includes("that") ||
        q.includes("those") ||
        q.includes("same") ||
        q.startsWith("what about") ||
        q.startsWith("how about") ||
        q.startsWith("break") ||
        q.startsWith("and ") ||
        q.includes("instead"));

    const targetMonth = q.includes("last month")
      ? "2026-11"
      : q.includes("this month") || q.includes("mtd")
        ? CURRENT_MONTH
        : isFollowup && prevSpec?.start_date
          ? prevSpec.start_date.slice(0, 7)
          : CURRENT_MONTH;
    const monthStart = `${targetMonth}-01`;
    const monthEnd = targetMonth === "2026-11" ? "2026-11-30" : "2026-12-31";
    const monthLabel = targetMonth === "2026-11" ? "November 2026" : "December 2026 (MTD)";

    const fmt = (c: number) =>
      `${c < 0 ? "-" : ""}$${(Math.abs(c) / 100).toLocaleString("en-US", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}`;

    const txs = visibleTransactions().filter((t) => !t.is_transfer && t.posted_date.startsWith(targetMonth));
    const catById = new Map(state.categories.map((c) => [c.id, c]));

    logNetwork({
      purpose: "ai_insights",
      provider_id: "lan-ollama",
      method: "POST",
      host: "192.168.1.42:11434",
      path: "/v1/chat/completions",
      status_code: 200,
      bytes_sent: 920,
      bytes_received: 615,
      duration_ms: 214,
      privacy_scope: "on_your_network",
      error: null,
    });

    if (q.includes("net worth")) {
      const nw = await this.getNetWorth(6);
      const breakdown = nw.map((p) => ({
        label: p.date,
        amount_cents: p.net_worth_cents,
        count: 1,
      }));
      const first = breakdown[0];
      const last = breakdown[breakdown.length - 1];
      const delta = first && last ? last.amount_cents - first.amount_cents : 0;
      const deltaPct = first && first.amount_cents !== 0 ? Math.round((delta / Math.abs(first.amount_cents)) * 1000) / 10 : 0;
      return {
        answer: `Latest net worth is **${fmt(last?.amount_cents ?? 0)}** (as of **${last?.label ?? monthEnd}**).\n- Changed by **${delta >= 0 ? "+" : ""}${fmt(delta)}** (${deltaPct >= 0 ? "+" : ""}${deltaPct.toFixed(1)}%) since **${first?.label ?? monthStart}**.`,
        query_spec: {
          metric: "net_worth_trend",
          start_date: first?.label ?? monthStart,
          end_date: last?.label ?? monthEnd,
          category_names: [],
          merchant_contains: null,
          include_transfers: false,
          limit: 12,
        },
        citations: [],
        provider_id: "lan-ollama",
        privacy_scope: "on_your_network",
        latency_ms: 198,
        result: {
          total_cents: last?.amount_cents ?? 0,
          transaction_count: breakdown.length,
          breakdown,
          summary_data: {
            latest_net_worth_cents: last?.amount_cents ?? 0,
            delta_cents: delta,
            delta_pct: deltaPct,
          },
          follow_ups: [
            "How much did we save this month?",
            "What are our largest expenses this month?",
          ],
        },
      };
    }

    if (q.includes("recurring") || q.includes("subscription") || q.includes("bill") || q.includes("price hike") || q.includes("went up in price")) {
      const visibleAcctIds = visibleAccountIds();
      const recs = state.recurring
        .filter((r) => !r.account_id || visibleAcctIds.has(r.account_id))
        .sort((a, b) => {
          const aHike = a.status === "price_hike" ? 0 : 1;
          const bHike = b.status === "price_hike" ? 0 : 1;
          if (aHike !== bHike) return aHike - bHike;
          return Math.abs(b.last_amount_cents) - Math.abs(a.last_amount_cents);
        });
      const hikes = recs.filter((r) => r.status === "price_hike" || (r.price_change_pct ?? 0) > 0);
      const totalRecurring = recs.reduce((s, r) => s + Math.abs(r.last_amount_cents), 0);
      const lines = [
        `Tracking **${recs.length} recurring bills** totaling **${fmt(totalRecurring)}**.`,
        ...hikes.slice(0, 3).map(
          (h) =>
            `- Price hike detected: **${h.merchant_name}** at **${fmt(Math.abs(h.last_amount_cents))}**${h.price_change_pct ? ` (+${h.price_change_pct.toFixed(1)}%)` : ""}.`,
        ),
      ];
      return {
        answer: lines.join("\n"),
        query_spec: {
          metric: "recurring_summary",
          start_date: monthStart,
          end_date: monthEnd,
          category_names: [],
          merchant_contains: null,
          include_transfers: false,
          limit: 15,
        },
        citations: [],
        provider_id: "lan-ollama",
        privacy_scope: "on_your_network",
        latency_ms: 205,
        result: {
          total_cents: totalRecurring,
          transaction_count: recs.length,
          breakdown: recs.map((r) => ({
            label: r.merchant_name,
            amount_cents: Math.abs(r.last_amount_cents),
            count: 1,
            secondary_label: `${r.cadence} · next ${r.next_expected_date}`,
            change_pct: r.price_change_pct,
            status: r.status,
          })),
          summary_data: {
            total_recurring_cents: totalRecurring,
            price_hike_count: hikes.length,
          },
          follow_ups: [
            "How much did we spend on subscriptions this month?",
            "What are our largest expenses this month?",
          ],
        },
      };
    }

    if (q.includes("save") || q.includes("saving") || q.includes("income") || q.includes("cash flow")) {
      const inflow = txs.filter((t) => t.amount_cents > 0).reduce((s, t) => s + t.amount_cents, 0);
      const outflow = txs.filter((t) => t.amount_cents < 0).reduce((s, t) => s + Math.abs(t.amount_cents), 0);
      const net = inflow - outflow;
      const rate = inflow > 0 ? Math.round((net / inflow) * 1000) / 10 : 0;
      return {
        answer: `In **${monthLabel}**, your household saved **${fmt(net)}** (**${rate.toFixed(1)}%** savings rate).\n- **Income:** ${fmt(inflow)}\n- **Expenses:** ${fmt(outflow)}`,
        query_spec: {
          metric: "income_vs_expense",
          start_date: monthStart,
          end_date: monthEnd,
          category_names: [],
          merchant_contains: null,
          include_transfers: false,
          limit: 10,
        },
        citations: txs
          .slice()
          .sort((a, b) => Math.abs(b.amount_cents) - Math.abs(a.amount_cents))
          .slice(0, 6)
          .map((t) => ({
            transaction_id: t.id,
            posted_date: t.posted_date,
            merchant_name: t.merchant_name,
            amount_cents: t.amount_cents,
          })),
        provider_id: "lan-ollama",
        privacy_scope: "on_your_network",
        latency_ms: 214,
        result: {
          total_cents: net,
          transaction_count: txs.length,
          breakdown: [
            { label: "Income", amount_cents: inflow, count: txs.filter((t) => t.amount_cents > 0).length },
            { label: "Expenses", amount_cents: outflow, count: txs.filter((t) => t.amount_cents < 0).length },
            { label: "Net Cash Flow", amount_cents: net, count: txs.length },
          ],
          summary_data: {
            income_cents: inflow,
            expense_cents: outflow,
            net_cents: net,
            savings_rate_pct: rate,
          },
          follow_ups: [
            "What were our top spending categories?",
            targetMonth === CURRENT_MONTH ? "How much did we save last month?" : "How much did we save this month?",
            "How is our net worth trending?",
          ],
        },
      };
    }

    let matched = txs.filter((t) => t.amount_cents < 0);
    let categoryNames: string[] = [];
    for (const cat of state.categories) {
      if (!cat.is_transfer && !cat.is_income && cat.name.length >= 3 && q.includes(cat.name.toLowerCase())) {
        categoryNames.push(cat.name);
      }
    }
    if (categoryNames.length === 0) {
      if (q.includes("dining") || q.includes("restaurant") || q.includes("doordash")) categoryNames = ["Dining"];
      else if (q.includes("grocer")) categoryNames = ["Groceries"];
      else if (q.includes("coffee")) categoryNames = ["Coffee & Cafes"];
      else if (q.includes("shopping")) categoryNames = ["Shopping"];
      else if (q.includes("travel")) categoryNames = ["Travel"];
      else if (isFollowup && prevSpec?.category_names?.length) categoryNames = [...prevSpec.category_names];
    }

    if (categoryNames.length > 0) {
      const wanted = new Set(categoryNames.map((n) => n.toLowerCase()));
      matched = matched.filter((t) => {
        const cat = catById.get(t.category_id ?? t.ai_suggested_category_id ?? "");
        return cat ? wanted.has(cat.name.toLowerCase()) : false;
      });
    }

    const byMerchant = q.includes("merchant") || q.includes("where did");
    const isList = q.includes("largest") || q.includes("biggest") || q.includes("list transaction") || q.includes("show the largest");
    const sorted = [...matched].sort((a, b) => Math.abs(b.amount_cents) - Math.abs(a.amount_cents));
    const total = sorted.reduce((s, t) => s + Math.abs(t.amount_cents), 0);

    const metric = isList
      ? "transaction_list"
      : byMerchant
        ? "spend_by_merchant"
        : "spend_by_category";

    const groups = new Map<string, { amount: number; count: number }>();
    for (const tx of sorted) {
      const key =
        metric === "spend_by_merchant"
          ? tx.merchant_name
          : catById.get(tx.category_id ?? tx.ai_suggested_category_id ?? "")?.name ?? "Uncategorized";
      const cur = groups.get(key) ?? { amount: 0, count: 0 };
      cur.amount += Math.abs(tx.amount_cents);
      cur.count += 1;
      groups.set(key, cur);
    }

    const breakdown =
      metric === "transaction_list"
        ? []
        : Array.from(groups.entries())
            .map(([label, stats]) => ({ label, amount_cents: stats.amount, count: stats.count }))
            .sort((a, b) => b.amount_cents - a.amount_cents);

    const label = categoryNames.length ? categoryNames.join(" & ") : "household spending";
    const topItem = breakdown[0];
    const topShare = topItem && total > 0 ? Math.round((topItem.amount_cents / total) * 100) : 0;

    const answerText =
      metric === "transaction_list"
        ? `Found **${sorted.length} expenses** in **${monthLabel}** totaling **${fmt(total)}**.\n- Largest charge: **${sorted[0]?.merchant_name ?? "N/A"}** (${sorted[0] ? fmt(Math.abs(sorted[0].amount_cents)) : "$0.00"}) on ${sorted[0]?.posted_date ?? monthEnd}.`
        : metric === "spend_by_merchant"
          ? `Merchant spend for **${label}** in **${monthLabel}** totaled **${fmt(total)}** across **${sorted.length} transactions**.\n- Top merchant: **${topItem?.label ?? "N/A"}** at **${fmt(topItem?.amount_cents ?? 0)}** (${topItem?.count ?? 0} visits).`
          : `In **${monthLabel}**, **${label}** totaled **${fmt(total)}** across **${sorted.length} transactions**.\n- Top driver: **${topItem?.label ?? sorted[0]?.merchant_name ?? "N/A"}** at **${fmt(topItem?.amount_cents ?? 0)}** (${topShare}% of total).`;

    const followUps =
      metric === "spend_by_category"
        ? [
            categoryNames.length > 0
              ? "Break that down by merchant"
              : topItem
                ? `Break down ${topItem.label} by merchant`
                : "Break that down by merchant",
            targetMonth === CURRENT_MONTH ? "Compare that to last month" : "Compare that to this month",
            "Show the largest transactions for that",
          ]
        : metric === "spend_by_merchant"
          ? [
              "Show that grouped by category",
              targetMonth === CURRENT_MONTH ? "What about last month?" : "What about this month?",
            ]
          : ["Group that spending by category", "Which merchants drove that total?"];

    return {
      answer: answerText,
      query_spec: {
        metric,
        start_date: monthStart,
        end_date: monthEnd,
        category_names: categoryNames,
        merchant_contains: null,
        include_transfers: false,
        limit: 15,
      },
      citations: sorted.slice(0, 8).map((t) => ({
        transaction_id: t.id,
        merchant_name: t.merchant_name,
        posted_date: t.posted_date,
        amount_cents: t.amount_cents,
      })),
      provider_id: "lan-ollama",
      privacy_scope: "on_your_network",
      latency_ms: 268,
      result: {
        total_cents: metric === "transaction_list" ? -total : total,
        transaction_count: sorted.length,
        breakdown,
        summary_data: {
          total_spend_cents: total,
        },
        follow_ups: followUps,
      },
    };
  },

  async getNetworkLog(scopeFilter?: PrivacyScope | "all"): Promise<NetworkLogEntry[]> {
    if (!scopeFilter || scopeFilter === "all") return [...state.networkLog];
    return state.networkLog.filter((n) => n.privacy_scope === scopeFilter);
  },

  async setLocalOnlyMode(enabled: boolean): Promise<{ local_only_mode: boolean }> {
    state.localOnlyMode = enabled;
    if (enabled) {
      logNetwork({
        purpose: "health_check",
        provider_id: "byo-openai",
        method: "GET",
        host: "api.openai.com",
        path: "/v1/models",
        status_code: null,
        bytes_sent: 0,
        bytes_received: 0,
        duration_ms: 0,
        privacy_scope: "blocked",
        error: "Blocked by privacy.local_only_mode = true",
      });
    }
    return { local_only_mode: state.localOnlyMode };
  },

  async getVaultSummary(): Promise<VaultResetSummary> {
    return {
      vault_instance_id: "demo-vault-instance",
      vault_generation: state.demoVaultGeneration ?? 0,
      accounts: state.accounts.length,
      transactions: state.transactions.length,
      connections: state.connections.length,
      rules: state.rules.length,
      monarch_imports: 0,
      saved_reports: state.savedReports.length,
    };
  },

  async resetVault(payload: {
    confirm_phrase: string;
    acknowledge_permanent: boolean;
    clear_ai_keys?: boolean;
    expected_vault_instance_id: string;
    expected_vault_generation: number;
  }): Promise<ResetVaultResult> {
    const caller = state.users.find((u) => u.id === state.currentUserId);
    if (!caller || caller.role !== "admin") {
      throw new Error("admin privileges required");
    }
    const currentGen = state.demoVaultGeneration ?? 0;
    if (
      payload.expected_vault_instance_id !== "demo-vault-instance" ||
      payload.expected_vault_generation !== currentGen
    ) {
      throw new Error(
        "The target vault changed or was already reset since confirmation opened. Reload vault summary and confirm again.",
      );
    }
    if (!payload.acknowledge_permanent || payload.confirm_phrase !== "RESET VAULT") {
      throw new Error('Explicit confirmation required: set acknowledge_permanent=true and exact confirm_phrase="RESET VAULT".');
    }
    state.demoVaultGeneration = currentGen + 1;
    const wiped_accounts = state.accounts.length;
    const wiped_transactions = state.transactions.length;
    const wiped_connections = state.connections.length;
    const defaults = buildInitialState();
    state.accounts = [];
    state.transactions = [];
    state.connections = [];
    state.rules = [];
    state.recurring = [];
    state.savedReports = [];
    state.tags = [];
    state.networkLog = [];
    state.undoStack = [];
    state.categories = defaults.categories;
    state.plaidByoConfigured = false;
    state.migration = emptyMigration();
    if (payload.clear_ai_keys) {
      state.aiStatus = {
        ...state.aiStatus,
        decision_profile: { ...state.aiStatus.decision_profile, enabled: false },
        insights_profile: { ...state.aiStatus.insights_profile, enabled: false },
        shadow_profile: state.aiStatus.shadow_profile
          ? { ...state.aiStatus.shadow_profile, enabled: false }
          : null,
      };
    }
    return {
      reset: true,
      wiped_accounts,
      wiped_transactions,
      wiped_connections,
      wiped_imports: 0,
      cleared_ai_keys: Boolean(payload.clear_ai_keys),
    };
  },

  async getMonarchOptions() {
    return demoOptions(state);
  },

  async suggestBank(id: string) {
    return demoBankMatch(state, id);
  },

  async previewMonarch(input: MonarchInput) {
    return demoMigration(state, input, matchesRule);
  },

  async commitMonarch(input: MonarchInput, revision: string) {
    const { summary, created_categories, session_tag, session_tag_id } = demoMigration(state, input, matchesRule, revision);
    return {
      summary,
      created_categories,
      ...(session_tag ? { session_tag } : {}),
      ...(session_tag_id ? { session_tag_id } : {}),
    };
  },

  async previewImport(content: string, format: ImportPreviewResponse["format"] = "monarch_csv"): Promise<ImportPreviewResponse> {
    const lines = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const dataLines = lines.length > 1 && lines[0].toLowerCase().includes("date") ? lines.slice(1) : lines;
    const existingCats = new Set(state.categories.map((c) => c.name.toLowerCase()));
    const missingCats = new Set<string>();

    const parseCsvLine = (line: string): string[] => {
      const cells: string[] = [];
      let cur = "";
      let inQuotes = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (inQuotes) {
          if (ch === '"' && line[i + 1] === '"') {
            cur += '"';
            i++;
          } else if (ch === '"') {
            inQuotes = false;
          } else {
            cur += ch;
          }
        } else if (ch === '"') {
          inQuotes = true;
        } else if (ch === ",") {
          cells.push(cur.trim());
          cur = "";
        } else {
          cur += ch;
        }
      }
      cells.push(cur.trim());
      return cells;
    };

    const rows: ImportPreviewRow[] = dataLines.map((line, i) => {
      const cols = parseCsvLine(line);
      const posted_date = cols[0] || "2026-12-10";
      const merchant_name = cols[1] || "Imported Merchant";
      const category_name = cols[2] || "Shopping";
      const account_name = cols[3] || "Household Sapphire Reserve";
      const amountRaw = (cols[6] ?? cols[2] ?? "-10.00").replace(/[$,\s]/g, "");
      const amountFloat = Number(amountRaw);
      const amount_cents = Number.isNaN(amountFloat) ? -1000 : Math.round(amountFloat * 100);
      const tags = cols[7] ? cols[7].split(";").map((t) => t.trim()).filter(Boolean) : [];

      if (!existingCats.has(category_name.toLowerCase())) {
        missingCats.add(category_name);
      }

      // Duplicate check against existing transactions (date within ±2 days, same amount & merchant prefix)
      const isDup = state.transactions.some(
        (t) =>
          t.amount_cents === amount_cents &&
          t.merchant_name.toLowerCase().includes(merchant_name.toLowerCase().slice(0, 8)) &&
          Math.abs(Date.parse(t.posted_date) - Date.parse(posted_date)) <= 3 * 86400 * 1000,
      );

      return {
        row_index: i + 1,
        posted_date,
        merchant_name,
        category_name,
        account_name,
        amount_cents,
        tags,
        status: isDup ? "duplicate" : "new",
        reason: isDup ? "Matches existing ledger fingerprint" : undefined,
      };
    });

    return {
      format,
      total_rows: rows.length,
      new_rows: rows.filter((r) => r.status === "new").length,
      duplicate_rows: rows.filter((r) => r.status === "duplicate").length,
      missing_categories: Array.from(missingCats),
      rows,
    };
  },

  async commitImport(preview: ImportPreviewResponse): Promise<ImportCommitResponse> {
    const toImport = preview.rows.filter((r) => r.status === "new");
    const createdCats: string[] = [];
    for (const catName of preview.missing_categories) {
      const id = `cat-imp-${Date.now()}-${createdCats.length}`;
      state.categories.push({
        id,
        group_name: "Imported",
        name: catName,
        icon: "tag",
        color: "#7b889e",
        is_income: false,
        is_transfer: false,
        is_system: false,
        sort_order: 80,
      });
      createdCats.push(catName);
    }

    const catByName = new Map(state.categories.map((c) => [c.name.toLowerCase(), c.id]));
    const acctByName = new Map(state.accounts.map((a) => [a.name.toLowerCase(), a.id]));

    for (const row of toImport) {
      state.transactions.unshift({
        id: `tx-imp-${Date.now()}-${row.row_index}`,
        account_id: acctByName.get(row.account_name.toLowerCase()) ?? "acct-sapphire",
        external_id: null,
        fingerprint: `fp-imp-${row.posted_date}-${row.amount_cents}-${row.row_index}`,
        posted_date: row.posted_date,
        authorized_date: null,
        amount_cents: row.amount_cents,
        currency: "USD",
        raw_name: row.merchant_name.toUpperCase(),
        merchant_name: row.merchant_name,
        category_id: catByName.get(row.category_name.toLowerCase()) ?? null,
        notes: "Imported via Monarch Money Migration Wizard",
        is_pending: false,
        is_reviewed: true,
        is_hidden: false,
        is_transfer: false,
        transfer_pair_id: null,
        parent_transaction_id: null,
        ai_confidence: null,
        ai_provider_id: null,
        ai_suggested_category_id: null,
        user_locked_category: true,
        tag_ids: [],
        created_at: NOW_ISO,
        updated_at: NOW_ISO,
      });
    }

    return {
      imported_count: toImport.length,
      skipped_duplicates: preview.duplicate_rows,
      created_categories: createdCats,
    };
  },
};
