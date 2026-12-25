// Hearth Money — Core Wire Types (1:1 mirror of crates/core/src/types.rs & CONTRACTS.md)
// All monetary amounts are signed integer cents:
// - Negative = outflow / expense (e.g. -4599 = -$45.99)
// - Positive = inflow / income / refund (e.g. 325000 = +$3,250.00)

export type UserRole = "admin" | "member";
export type PlatformRole = "superadmin" | "user";

export interface User {
  id: string;
  email: string;
  display_name: string;
  role: UserRole;
  platform_role?: PlatformRole;
  avatar_url?: string | null;
  created_at: string;
  updated_at: string;
}

export type PrivacyScope =
  | "on_this_host"
  | "on_your_network"
  | "external_host"
  | "blocked";

export type NetworkPurpose =
  | "bank_sync"
  | "ai_decision"
  | "ai_insights"
  | "health_check";

export interface NetworkLogEntry {
  id: string;
  purpose: NetworkPurpose;
  provider_id: string;
  method: string;
  host: string;
  path: string;
  status_code: number | null;
  bytes_sent: number;
  bytes_received: number;
  duration_ms: number;
  privacy_scope: PrivacyScope;
  error: string | null;
  created_at: string;
}

export type ConnectorKind = "simplefin" | "teller" | "plaid" | "manual" | "import";

export type ConnectionStatus =
  | "healthy"
  | "needs_reauth"
  | "rate_limited"
  | "error"
  | "disconnected";

export interface Connection {
  id: string;
  owner_user_id: string;
  connector_kind: ConnectorKind;
  display_name: string;
  status: ConnectionStatus;
  last_sync_at: string | null;
  last_error: string | null;
  cursor_json: string | null;
  config_json: string;
  created_at: string;
  updated_at: string;
}

export type AccountVisibility = "shared" | "private";
export type AssetKind = "real_estate" | "vehicle" | "valuable" | "other_asset";

export type AccountType =
  | "checking"
  | "savings"
  | "credit"
  | "investment"
  | "loan"
  | "mortgage"
  | "cash"
  | "other";

export interface Account {
  id: string;
  connection_id: string | null;
  owner_user_id: string;
  visibility: AccountVisibility;
  external_id: string | null;
  name: string;
  mask: string | null;
  institution_name: string;
  account_type: AccountType;
  account_subtype: string | null;
  currency: string;
  current_balance_cents: number;
  available_balance_cents: number | null;
  is_manual: boolean;
  is_hidden: boolean;
  is_name_custom?: boolean;
  provider_name?: string | null;
  created_at: string;
  updated_at: string;
}

export interface NetWorthPoint {
  date: string;
  assets_cents: number;
  liabilities_cents: number;
  net_worth_cents: number;
}

export interface Category {
  id: string;
  group_name: string;
  name: string;
  icon: string;
  color: string;
  is_income: boolean;
  is_transfer: boolean;
  is_system: boolean;
  sort_order: number;
}

export interface Tag {
  id: string;
  name: string;
  color: string;
}

export interface Transaction {
  id: string;
  account_id: string;
  external_id: string | null;
  fingerprint: string;
  posted_date: string;
  authorized_date: string | null;
  amount_cents: number;
  currency: string;
  raw_name: string;
  merchant_name: string;
  category_id: string | null;
  notes: string;
  is_pending: boolean;
  is_reviewed: boolean;
  is_hidden: boolean;
  is_transfer: boolean;
  transfer_pair_id: string | null;
  parent_transaction_id: string | null;
  ai_confidence: number | null;
  ai_provider_id: string | null;
  ai_suggested_category_id: string | null;
  ai_scores?: Record<string, number>;
  ai_privacy_scope?: PrivacyScope;
  ai_latency_ms?: number;
  provider_category?: string | null;
  payment_channel?: string | null;
  user_locked_category: boolean;
  tag_ids: string[];
  created_at: string;
  updated_at: string;
}

export interface CategorizeSummary {
  total_examined: number;
  transfer_pairs_linked: number;
  rule_matched: number;
  history_matched: number;
  deterministic_categorized: number;
  ai_auto_applied: number;
  ai_suggested: number;
  ai_deduplicated: number;
  queued_background: number;
  failed: number;
}

export interface TransactionSplitInput {
  amount_cents: number;
  category_id: string | null;
  merchant_name?: string | null;
  notes?: string | null;
  tag_ids: string[];
}

export type RuleDirection = "outflow" | "inflow" | "any";

export interface RuleConditions {
  merchant_contains?: string | null;
  merchant_regex?: string | null;
  raw_name_contains?: string | null;
  amount_min_cents?: number | null;
  amount_max_cents?: number | null;
  account_ids?: string[] | null;
  direction?: RuleDirection | null;
}

export interface SplitRuleSpec {
  category_id: string;
  percentage: number;
}

export interface RuleActions {
  set_category_id?: string | null;
  rename_merchant?: string | null;
  add_tag_ids?: string[] | null;
  set_hidden?: boolean | null;
  mark_reviewed?: boolean | null;
  split_percentages?: SplitRuleSpec[] | null;
}

export interface Rule {
  id: string;
  name: string;
  priority: number;
  is_enabled: boolean;
  conditions: RuleConditions;
  actions: RuleActions;
  stop_processing: boolean;
  created_at: string;
  updated_at: string;
}

export interface RuleMatchPreview {
  transaction_id: string;
  posted_date: string;
  amount_cents: number;
  before_merchant: string;
  after_merchant: string;
  before_category_id: string | null;
  after_category_id: string | null;
}

export interface RuleDryRunResult {
  matched_count: number;
  previews: RuleMatchPreview[];
}

export type BaselineWindow =
  | "last_month"
  | "avg_3m"
  | "avg_6m"
  | "same_month_last_year";

export interface VarianceDriver {
  merchant_name: string;
  category_id: string;
  category_name: string;
  current_cents: number;
  baseline_cents: number;
  delta_cents: number;
  current_visits: number;
  baseline_avg_visits: number;
  summary: string;
}

export interface SpendPulseRow {
  category_id: string;
  category_name: string;
  group_name: string;
  current_cents: number;
  baseline_cents: number;
  delta_cents: number;
  variance_pct: number;
  projected_month_end_cents: number;
  sparkline_6m_cents: number[];
  transaction_count: number;
}

export interface SpendPulseReport {
  month: string;
  as_of_day: number;
  days_in_month: number;
  baseline_window: BaselineWindow;
  pace_adjusted: boolean;
  total_current_cents: number;
  total_baseline_cents: number;
  total_delta_cents: number;
  total_variance_pct: number;
  total_projected_cents: number;
  rows: SpendPulseRow[];
  drivers: VarianceDriver[];
}

export interface CashFlowNode {
  id: string;
  label: string;
  amount_cents: number;
  kind: "income" | "expense" | "savings";
}

export interface CashFlowReport {
  month: string;
  income_cents: number;
  expenses_cents: number;
  net_savings_cents: number;
  savings_rate_pct: number;
  income_sources: CashFlowNode[];
  expense_groups: CashFlowNode[];
  income_history_cents?: number[];
}

export type RecurringCadence =
  | "weekly"
  | "biweekly"
  | "monthly"
  | "quarterly"
  | "annual";

export type RecurringStatus = "active" | "paused" | "canceled" | "price_hike";

export interface RecurringSeries {
  id: string;
  merchant_name: string;
  category_id: string | null;
  account_id: string | null;
  cadence: RecurringCadence;
  expected_amount_cents: number;
  last_amount_cents: number;
  next_expected_date: string;
  status: RecurringStatus;
  price_change_pct: number | null;
  created_at: string;
  updated_at: string;
}

export interface SavedReport {
  id: string;
  owner_user_id: string;
  name: string;
  report_type: string;
  query_json: string;
  created_at: string;
  updated_at: string;
}

export type DecisionKind = "choice" | "score" | "yes_no";

export interface DecisionRequest {
  task: string;
  kind: DecisionKind;
  prompt: string;
  labels: string[];
  context?: Record<string, unknown>;
}

export interface DecisionResponse {
  label: string;
  confidence: number;
  scores: Record<string, number>;
  latency_ms: number;
  provider_id: string;
  privacy_scope: PrivacyScope;
  leaves_device: boolean;
}

export type QueryMetric =
  | "spend_by_category"
  | "spend_by_merchant"
  | "income_vs_expense"
  | "net_worth_trend"
  | "transaction_list"
  | "recurring_summary";

export interface QuerySpec {
  metric: QueryMetric;
  start_date: string | null;
  end_date: string | null;
  category_names: string[];
  merchant_contains: string | null;
  include_transfers: boolean;
  limit: number | null;
}

export interface InsightsCitation {
  transaction_id: string;
  merchant_name: string;
  posted_date: string;
  amount_cents: number;
}

export interface InsightsBreakdownRow {
  label: string;
  amount_cents: number;
  count: number;
  secondary_label?: string | null;
  change_pct?: number | null;
  status?: string | null;
}

export interface InsightsStructuredResult {
  total_cents: number;
  transaction_count: number;
  breakdown: InsightsBreakdownRow[];
  summary_data: Record<string, unknown>;
  follow_ups: string[];
}

export interface AskHistoryTurn {
  question: string;
  answer: string;
  query_spec?: QuerySpec | null;
}

export interface InsightsAnswer {
  answer: string;
  query_spec: QuerySpec;
  citations: InsightsCitation[];
  provider_id: string;
  privacy_scope: PrivacyScope;
  latency_ms: number;
  result?: InsightsStructuredResult | null;
}

export type DecisionRouterMode =
  | "off"
  | "jev"
  | "jev_compatible"
  | "gemini"
  | "logprob"
  | "fallback"
  | "compare";

export type AiServerKind =
  | "ollama"
  | "lm_studio"
  | "llama_cpp"
  | "vllm"
  | "clef"
  | "openai_compatible";

export interface DiscoveredAiServer {
  base_url: string;
  kind: AiServerKind;
  label: string;
  provider_id: string;
  models: string[];
  latency_ms: number;
  privacy_scope: PrivacyScope;
  decision_url: string;
  decision_mode: DecisionRouterMode;
  insights_url: string;
}

export interface AiDiscoveryResult {
  host: string;
  privacy_scope: PrivacyScope;
  probed: string[];
  servers: DiscoveredAiServer[];
  hint?: string;
}

export interface CheckAiProviderInput {
  role: "decision" | "insights";
  endpoint: string;
  api_key?: string;
  mode?: DecisionRouterMode;
  model?: string;
  provider_id?: string;
  run_decision?: boolean;
}

export interface AiConnectivityResult {
  ok: boolean;
  host: string;
  privacy_scope: PrivacyScope;
  endpoint: string;
  models_url: string | null;
  http_status: number | null;
  latency_ms: number;
  models: string[];
  models_error: string | null;
  decision: DecisionResponse | null;
  error: string | null;
}

export interface UpdateAiConfig {
  decision_mode?: DecisionRouterMode;
  decision_endpoint?: string;
  decision_model?: string;
  decision_provider_id?: string;
  decision_api_key?: string;
  auto_apply_threshold?: number;
  insights_enabled?: boolean;
  insights_endpoint?: string;
  insights_model?: string;
  insights_provider_id?: string;
  insights_api_key?: string;
}

export type MockConnectorMode =
  | "healthy"
  | "needs_reauth"
  | "rate_limited"
  | "error";

export interface AiProviderProfile {
  id: string;
  role: "decision" | "insights";
  name: string;
  kind: string;
  endpoint: string;
  host: string;
  model: string;
  privacy_scope: PrivacyScope;
  enabled: boolean;
  auto_apply_threshold?: number;
}

export interface AiStatus {
  local_only_mode: boolean;
  decision_profile: AiProviderProfile;
  insights_profile: AiProviderProfile;
  shadow_profile?: AiProviderProfile | null;
}

export interface EntitlementSummary {
  status: "trialing" | "active" | "past_due" | "canceled" | "comped";
  plan_code: "beta_trial" | "founding_member" | "comped" | "pro_managed_sync";
  is_writable: boolean;
  is_trial_expired: boolean;
  trial_ends_at: string | null;
  days_remaining: number | null;
  read_only_reason: string | null;
}

export interface CloudHouseholdSummary {
  id: string;
  name: string;
  storage_mode: "privacy_vault" | "cloud_vault";
  plan_code: EntitlementSummary["plan_code"];
  subscription_status: EntitlementSummary["status"];
  trial_ends_at: string | null;
  max_members: number;
}

export interface AuthStatus {
  setup_required: boolean;
  vault_locked: boolean;
  demo_mode: boolean;
  current_user: User | null;
  edition?: "self_hosted" | "saas";
  auth_mode?: "password" | "google_oauth";
  invite_only?: boolean;
  google_configured?: boolean;
  public_url?: string;
  household?: CloudHouseholdSummary | null;
  entitlement?: EntitlementSummary | null;
}

export interface AdminWaitlistEntry {
  id: string;
  email: string;
  name: string;
  note: string;
  status: "pending" | "approved" | "dismissed";
  created_at: string;
  reviewed_at: string | null;
}

export interface AdminPlatformInvite {
  id: string;
  email: string;
  trial_days: number;
  comped: boolean;
  note: string;
  status: "pending" | "accepted" | "revoked";
  created_at: string;
  accepted_at: string | null;
}

export interface HouseholdInvite {
  id: string;
  household_id: string;
  email: string;
  role: UserRole;
  invited_by_user_id: string;
  status: "pending" | "accepted" | "revoked";
  expires_at: string;
  created_at: string;
}

export interface HouseholdInvitesResponse {
  invites: HouseholdInvite[];
  seats_used: number;
  max_members: number;
}

export interface AdminHouseholdOverview {
  household: CloudHouseholdSummary & { created_at: string };
  entitlement: EntitlementSummary;
  member_count: number;
  vault_count: number;
  primary_vault_device_name: string | null;
  primary_vault_last_seen_at: string | null;
  ai_decision_calls_month: number;
  ai_insights_calls_month: number;
}

export interface ImportPreviewRow {
  row_index: number;
  posted_date: string;
  authorized_date?: string;
  merchant_name: string;
  category_name: string;
  account_name: string;
  account_id?: string;
  account_visibility?: string;
  matched_transaction_id?: string;
  amount_cents: number;
  currency?: string;
  tags: string[];
  status: "new" | "duplicate" | "pending_match";
  reason?: string;
}

export interface ImportPreviewResponse {
  format: "monarch_csv" | "csv" | "ofx" | "qfx" | "qif";
  total_rows: number;
  new_rows: number;
  duplicate_rows: number;
  missing_categories: string[];
  rows: ImportPreviewRow[];
}

export interface ImportCommitResponse {
  imported_count: number;
  skipped_duplicates: number;
  created_categories: string[];
}

export interface DeduplicatedAccountInfo {
  external_id: string;
  source_name: string;
  linked_account_id: string;
  linked_account_name: string;
  match_reason: string;
}

export interface SyncResult {
  added: number;
  promoted_pending: number;
  updated_accounts: number;
  deduplicated_accounts?: number;
  deduplicated_details?: DeduplicatedAccountInfo[];
  connection_id?: string;
  synced_connections?: number;
  failed?: number;
  skipped_local_only?: boolean;
  warnings?: string[];
}

export interface ConnectionAccountLinkInfo {
  connection_id: string;
  external_id: string;
  action: "linked" | "separate" | "ignored" | string;
  match_reason: string | null;
  source_name: string | null;
  source_institution: string | null;
  source_mask: string | null;
  account_id: string | null;
  linked_account_name: string | null;
  linked_account_institution: string | null;
  linked_account_mask: string | null;
  updated_at: string;
}

export interface ConnectionPurgePreview {
  connection_id: string;
  display_name: string;
  preview_revision: string;
  account_count: number;
  transaction_count: number;
  balance_count: number;
  recurring_series_count?: number;
  linked_joint_account_count: number;
  incoming_linked_feed_count?: number;
  purge_blocked_reason?: string | null;
  accounts: { id: string; name: string; transaction_count: number }[];
}

export type MergeDuplicateStrategy = "merge" | "keep_primary";

export interface DuplicateAccountSuggestion {
  primary_account_id: string;
  primary_account_name: string;
  primary_connection_id: string;
  primary_institution_name?: string;
  primary_balance_cents?: number;
  primary_transaction_count?: number;
  duplicate_account_id: string;
  duplicate_account_name: string;
  duplicate_connection_id: string;
  duplicate_institution_name?: string;
  duplicate_balance_cents?: number;
  duplicate_transaction_count?: number;
  institution_name: string;
  account_type: string;
  mask: string | null;
  match_reason: string;
  overlapping_transactions: number;
  merge_revision: string;
  blockers: string[];
  keep_primary_blockers?: string[];
  swap_merge_revision?: string;
  swap_blockers?: string[];
  swap_keep_primary_blockers?: string[];
}

export interface MergeDuplicateAccountResult {
  merged: boolean;
  primary_account_id: string;
  removed_account_id: string;
  moved_transactions: number;
  deduplicated_transactions: number;
  discarded_transactions?: number;
  moved_balances: number;
  linked_connection_id: string | null;
}

export interface AccountTypeSuggestion {
  account_id: string;
  account_name: string;
  institution_name: string;
  current_type: AccountType;
  suggested_type: AccountType;
  confidence: number;
}

export interface AccountTypeSuggestionsResponse {
  available: boolean;
  reason?: string | null;
  provider?: string | null;
  checked_count: number;
  failed_count: number;
  suggestions: AccountTypeSuggestion[];
}

export interface CreateCategoryInput {
  group_name: string;
  name: string;
  icon?: string;
  color?: string;
  is_income?: boolean;
  is_transfer?: boolean;
  sort_order?: number;
}

export interface UpdateCategoryInput {
  group_name?: string;
  name?: string;
  icon?: string;
  color?: string;
  is_income?: boolean;
  is_transfer?: boolean;
  sort_order?: number;
}

export interface DeleteCategoryResult {
  deleted: boolean;
  id: string;
  reassigned_transactions: number;
  updated_rules: number;
}

export interface DeleteConnectionResult {
  deleted: boolean;
  purged: boolean;
  id: string;
  purged_accounts: number;
  purged_transactions: number;
  purged_balances: number;
}

export interface VaultResetSummary {
  vault_instance_id: string;
  vault_generation: number;
  accounts: number;
  transactions: number;
  connections: number;
  rules: number;
  monarch_imports: number;
  saved_reports: number;
}

export interface ResetVaultResult {
  reset: boolean;
  wiped_accounts: number;
  wiped_transactions: number;
  wiped_connections: number;
  wiped_imports: number;
  cleared_ai_keys: boolean;
}

export interface SyncSettings {
  enabled: boolean;
  interval_minutes: number;
  lookback_days: number;
}

export type PlaidEnvironment = "sandbox" | "development" | "production";

export interface ManagedPlaidStatus {
  enabled: boolean;
  configured: boolean;
  environment: PlaidEnvironment;
  eligible: boolean;
  reason: string | null;
}

export interface VaultPlaidConfig {
  byo_configured: boolean;
  environment: PlaidEnvironment;
  managed_proxy_available: boolean;
  local_only_mode: boolean;
}

export interface PlaidLinkTokenResponse {
  link_token: string;
  expiration?: string;
  mode?: "managed" | "byo";
  environment?: PlaidEnvironment;
}

export interface ManagedPlaidExchangeResponse {
  ok: boolean;
  item_id: string;
  display_name: string;
  connection_id: string | null;
}

export interface ConnectionWithSyncResponse {
  connection: Connection;
  sync?: SyncResult;
  sync_error?: string;
  sync_queued?: boolean;
  verified_message?: string;
  item_id?: string;
}

export interface ConnectorHealth {
  status: ConnectionStatus;
  message: string | null;
  latency_ms: number;
}

export interface SandboxStatus {
  has_sample_data: boolean;
  sample_accounts: number;
  sample_transactions: number;
  sample_connections: number;
}

export interface SandboxSeedSummary {
  connections: number;
  accounts: number;
  categories: number;
  tags: number;
  transactions: number;
  unreviewed_transactions: number;
  pending_transactions: number;
  rules: number;
  recurring_series: number;
  saved_reports: number;
  balance_snapshots: number;
  network_logs: number;
}

export interface SandboxClearSummary {
  deleted_transactions: number;
  deleted_balance_snapshots: number;
  deleted_recurring_series: number;
  deleted_accounts: number;
  deleted_connections: number;
  deleted_rules: number;
  deleted_saved_reports: number;
  deleted_tags: number;
  deleted_network_logs: number;
}

export interface CreateTransactionInput {
  account_id: string;
  posted_date: string;
  amount_cents: number;
  merchant_name: string;
  raw_name?: string;
  category_id?: string | null;
  notes?: string;
  is_pending?: boolean;
  is_reviewed?: boolean;
  tag_ids?: string[];
}

export interface ApplyRulesResponse {
  updated_count: number;
}

export interface DraftRuleResponse {
  rule: Omit<Rule, "id" | "created_at" | "updated_at">;
  dry_run: RuleDryRunResult;
  provider_id: string;
  privacy_scope: PrivacyScope;
  host?: string;
}

export type VaultUpdateStatus = "up_to_date" | "outdated" | "unknown";

export interface LatestVaultRelease {
  version: string;
  tag: string;
  url: string;
  notes: string;
  published_at: string | null;
}

export interface CloudVaultInfo {
  id: string;
  household_id: string;
  device_name: string;
  os: "macos" | "windows" | "linux";
  app_version: string;
  is_primary: boolean;
  last_seen_at: string | null;
  revoked_at: string | null;
  created_at: string;
  connected?: boolean;
  update_status?: VaultUpdateStatus;
  is_outdated?: boolean;
  supports_remote_update?: boolean;
}

export interface VaultListResponse {
  connected: boolean;
  latest_release?: LatestVaultRelease | null;
  vaults: CloudVaultInfo[];
}

export interface TriggerVaultUpdateResponse {
  ok: boolean;
  status: string;
  current_version?: string;
  target_version?: string;
  message?: string;
  error?: string;
  code?: string;
}

export type RouteId =
  | "dashboard"
  | "transactions"
  | "spend-pulse"
  | "accounts"
  | "rules"
  | "reports"
  | "recurring"
  | "import"
  | "settings"
  | "vault"
  | "admin";
