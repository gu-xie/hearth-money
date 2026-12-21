//! Shared domain and HTTP/JSON wire types for Hearth Money.
//!
//! All monetary values are represented as signed 64-bit integer cents (`i64`):
//! - Negative = outflow / expense
//! - Positive = inflow / income / refund

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

// ============================================================================
// Household & Auth
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UserRole {
    Admin,
    Member,
}

impl UserRole {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Admin => "admin",
            Self::Member => "member",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct User {
    pub id: String,
    pub email: String,
    pub display_name: String,
    pub role: UserRole,
    pub created_at: String,
    pub updated_at: String,
}

// ============================================================================
// Privacy & Network Audit
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrivacyScope {
    OnThisHost,
    OnYourNetwork,
    ExternalHost,
    Blocked,
}

impl PrivacyScope {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::OnThisHost => "on_this_host",
            Self::OnYourNetwork => "on_your_network",
            Self::ExternalHost => "external_host",
            Self::Blocked => "blocked",
        }
    }

    pub fn from_db_str(s: &str) -> Option<Self> {
        match s {
            "on_this_host" => Some(Self::OnThisHost),
            "on_your_network" => Some(Self::OnYourNetwork),
            "external_host" => Some(Self::ExternalHost),
            "blocked" => Some(Self::Blocked),
            _ => None,
        }
    }

    pub fn leaves_device(&self) -> bool {
        !matches!(self, Self::OnThisHost | Self::Blocked)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NetworkPurpose {
    BankSync,
    AiDecision,
    AiInsights,
    HealthCheck,
}

impl NetworkPurpose {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::BankSync => "bank_sync",
            Self::AiDecision => "ai_decision",
            Self::AiInsights => "ai_insights",
            Self::HealthCheck => "health_check",
        }
    }

    pub fn from_db_str(s: &str) -> Option<Self> {
        match s {
            "bank_sync" => Some(Self::BankSync),
            "ai_decision" => Some(Self::AiDecision),
            "ai_insights" => Some(Self::AiInsights),
            "health_check" => Some(Self::HealthCheck),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NetworkLogEntry {
    pub id: String,
    pub purpose: NetworkPurpose,
    pub provider_id: String,
    pub method: String,
    pub host: String,
    pub path: String,
    pub status_code: Option<i32>,
    pub bytes_sent: i64,
    pub bytes_received: i64,
    pub duration_ms: i64,
    pub privacy_scope: PrivacyScope,
    pub error: Option<String>,
    pub created_at: String,
}

// ============================================================================
// Connections & Accounts
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectorKind {
    Simplefin,
    Teller,
    Plaid,
    Manual,
    Import,
}

impl ConnectorKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Simplefin => "simplefin",
            Self::Teller => "teller",
            Self::Plaid => "plaid",
            Self::Manual => "manual",
            Self::Import => "import",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionStatus {
    Healthy,
    NeedsReauth,
    RateLimited,
    Error,
    Disconnected,
}

impl ConnectionStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Healthy => "healthy",
            Self::NeedsReauth => "needs_reauth",
            Self::RateLimited => "rate_limited",
            Self::Error => "error",
            Self::Disconnected => "disconnected",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Connection {
    pub id: String,
    pub owner_user_id: String,
    pub connector_kind: ConnectorKind,
    pub display_name: String,
    pub status: ConnectionStatus,
    pub last_sync_at: Option<String>,
    pub last_error: Option<String>,
    pub cursor_json: Option<String>,
    pub config_json: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountVisibility {
    Shared,
    Private,
}

impl AccountVisibility {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Shared => "shared",
            Self::Private => "private",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountType {
    Checking,
    Savings,
    Credit,
    Investment,
    Loan,
    Mortgage,
    Cash,
    Other,
}

/// Physical assets use the same account and dated balances as the rest of
/// the ledger. The subtype describes the asset, never a second balance.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AssetKind {
    RealEstate,
    Vehicle,
    Valuable,
    OtherAsset,
}

impl AssetKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::RealEstate => "real_estate",
            Self::Vehicle => "vehicle",
            Self::Valuable => "valuable",
            Self::OtherAsset => "other_asset",
        }
    }

    pub fn from_subtype(value: Option<&str>) -> Option<Self> {
        match value? {
            "real_estate" => Some(Self::RealEstate),
            "vehicle" => Some(Self::Vehicle),
            "valuable" => Some(Self::Valuable),
            "other_asset" => Some(Self::OtherAsset),
            _ => None,
        }
    }
}

impl AccountType {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Checking => "checking",
            Self::Savings => "savings",
            Self::Credit => "credit",
            Self::Investment => "investment",
            Self::Loan => "loan",
            Self::Mortgage => "mortgage",
            Self::Cash => "cash",
            Self::Other => "other",
        }
    }

    pub fn is_liability(&self) -> bool {
        matches!(self, Self::Credit | Self::Loan | Self::Mortgage)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Account {
    pub id: String,
    pub connection_id: Option<String>,
    pub owner_user_id: String,
    pub visibility: AccountVisibility,
    pub external_id: Option<String>,
    pub name: String,
    pub mask: Option<String>,
    pub institution_name: String,
    pub account_type: AccountType,
    pub account_subtype: Option<String>,
    pub currency: String,
    pub current_balance_cents: i64,
    pub available_balance_cents: Option<i64>,
    pub is_manual: bool,
    pub is_hidden: bool,
    #[serde(default)]
    pub is_name_custom: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_name: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccountBalance {
    pub id: String,
    pub account_id: String,
    pub as_of_date: String,
    pub balance_cents: i64,
    pub source: String,
}

// ============================================================================
// Categories, Tags & Transactions
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Category {
    pub id: String,
    pub group_name: String,
    pub name: String,
    pub icon: String,
    pub color: String,
    pub is_income: bool,
    pub is_transfer: bool,
    pub is_system: bool,
    pub sort_order: i32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Tag {
    pub id: String,
    pub name: String,
    pub color: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Transaction {
    pub id: String,
    pub account_id: String,
    pub external_id: Option<String>,
    pub fingerprint: String,
    pub posted_date: String,
    pub authorized_date: Option<String>,
    pub amount_cents: i64,
    pub currency: String,
    pub raw_name: String,
    pub merchant_name: String,
    pub category_id: Option<String>,
    pub notes: String,
    pub is_pending: bool,
    pub is_reviewed: bool,
    pub is_hidden: bool,
    pub is_transfer: bool,
    pub transfer_pair_id: Option<String>,
    pub parent_transaction_id: Option<String>,
    pub ai_confidence: Option<f64>,
    pub ai_provider_id: Option<String>,
    pub ai_suggested_category_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai_scores: Option<BTreeMap<String, f64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai_privacy_scope: Option<PrivacyScope>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai_latency_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_category: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payment_channel: Option<String>,
    pub user_locked_category: bool,
    pub tag_ids: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TransactionSplitInput {
    pub amount_cents: i64,
    pub category_id: Option<String>,
    pub merchant_name: Option<String>,
    pub notes: Option<String>,
    pub tag_ids: Vec<String>,
}

// ============================================================================
// Deterministic Rules Engine
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuleDirection {
    Outflow,
    Inflow,
    Any,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuleConditions {
    pub merchant_contains: Option<String>,
    pub merchant_regex: Option<String>,
    pub raw_name_contains: Option<String>,
    pub amount_min_cents: Option<i64>,
    pub amount_max_cents: Option<i64>,
    pub account_ids: Option<Vec<String>>,
    pub direction: Option<RuleDirection>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SplitRuleSpec {
    pub category_id: String,
    pub percentage: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct RuleActions {
    pub set_category_id: Option<String>,
    pub rename_merchant: Option<String>,
    pub add_tag_ids: Option<Vec<String>>,
    pub set_hidden: Option<bool>,
    pub mark_reviewed: Option<bool>,
    pub split_percentages: Option<Vec<SplitRuleSpec>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Rule {
    pub id: String,
    pub name: String,
    pub priority: i32,
    pub is_enabled: bool,
    pub conditions: RuleConditions,
    pub actions: RuleActions,
    pub stop_processing: bool,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RuleMatchPreview {
    pub transaction_id: String,
    pub posted_date: String,
    pub amount_cents: i64,
    pub before_merchant: String,
    pub after_merchant: String,
    pub before_category_id: Option<String>,
    pub after_category_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RuleDryRunResult {
    pub matched_count: usize,
    pub previews: Vec<RuleMatchPreview>,
}

// ============================================================================
// Spend Pulse (Consumption & Variance Analytics)
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BaselineWindow {
    LastMonth,
    Avg3m,
    Avg6m,
    SameMonthLastYear,
}

impl BaselineWindow {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::LastMonth => "last_month",
            Self::Avg3m => "avg_3m",
            Self::Avg6m => "avg_6m",
            Self::SameMonthLastYear => "same_month_last_year",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CategoryBaseline {
    pub category_id: String,
    pub default_baseline_window: BaselineWindow,
    pub optional_soft_cap_cents: Option<i64>,
    pub excluded_from_pulse: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VarianceDriver {
    pub merchant_name: String,
    pub category_id: String,
    pub category_name: String,
    pub current_cents: i64,
    pub baseline_cents: i64,
    pub delta_cents: i64,
    pub current_visits: u32,
    pub baseline_avg_visits: f64,
    pub summary: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SpendPulseRow {
    pub category_id: String,
    pub category_name: String,
    pub group_name: String,
    pub current_cents: i64,
    pub baseline_cents: i64,
    pub delta_cents: i64,
    pub variance_pct: f64,
    pub projected_month_end_cents: i64,
    pub sparkline_6m_cents: Vec<i64>,
    pub transaction_count: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SpendPulseReport {
    pub month: String,
    pub as_of_day: u32,
    pub days_in_month: u32,
    pub baseline_window: BaselineWindow,
    pub pace_adjusted: bool,
    pub total_current_cents: i64,
    pub total_baseline_cents: i64,
    pub total_delta_cents: i64,
    pub total_variance_pct: f64,
    pub total_projected_cents: i64,
    pub rows: Vec<SpendPulseRow>,
    pub drivers: Vec<VarianceDriver>,
}

// ============================================================================
// Recurring Series & Saved Reports
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecurringCadence {
    Weekly,
    Biweekly,
    Monthly,
    Quarterly,
    Annual,
}

impl RecurringCadence {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Weekly => "weekly",
            Self::Biweekly => "biweekly",
            Self::Monthly => "monthly",
            Self::Quarterly => "quarterly",
            Self::Annual => "annual",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecurringStatus {
    Active,
    Paused,
    Canceled,
    PriceHike,
}

impl RecurringStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Paused => "paused",
            Self::Canceled => "canceled",
            Self::PriceHike => "price_hike",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RecurringSeries {
    pub id: String,
    pub merchant_name: String,
    pub category_id: Option<String>,
    pub account_id: Option<String>,
    pub cadence: RecurringCadence,
    pub expected_amount_cents: i64,
    pub last_amount_cents: i64,
    pub next_expected_date: String,
    pub status: RecurringStatus,
    pub price_change_pct: Option<f64>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedReport {
    pub id: String,
    pub owner_user_id: String,
    pub name: String,
    pub report_type: String,
    pub query_json: String,
    pub created_at: String,
    pub updated_at: String,
}

// ============================================================================
// Undo Log (op_log)
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpLogEntry {
    pub id: String,
    pub user_id: String,
    pub entity_type: String,
    pub entity_id: String,
    pub op_kind: String,
    pub before_json: Option<String>,
    pub after_json: Option<String>,
    pub undone_at: Option<String>,
    pub created_at: String,
}

// ============================================================================
// AI Decision & Insights Contracts
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DecisionKind {
    Choice,
    Score,
    YesNo,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DecisionRequest {
    pub task: String,
    pub kind: DecisionKind,
    pub prompt: String,
    pub labels: Vec<String>,
    #[serde(default)]
    pub context: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DecisionResponse {
    pub label: String,
    pub confidence: f64,
    pub scores: BTreeMap<String, f64>,
    pub latency_ms: u64,
    pub provider_id: String,
    pub privacy_scope: PrivacyScope,
    pub leaves_device: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub uncalibrated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QueryMetric {
    SpendByCategory,
    SpendByMerchant,
    IncomeVsExpense,
    NetWorthTrend,
    TransactionList,
    RecurringSummary,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuerySpec {
    pub metric: QueryMetric,
    pub start_date: Option<String>,
    pub end_date: Option<String>,
    #[serde(default)]
    pub category_names: Vec<String>,
    pub merchant_contains: Option<String>,
    #[serde(default)]
    pub include_transfers: bool,
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InsightsCitation {
    pub transaction_id: String,
    pub merchant_name: String,
    pub posted_date: String,
    pub amount_cents: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InsightsBreakdownRow {
    pub label: String,
    pub amount_cents: i64,
    pub count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secondary_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub change_pct: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InsightsStructuredResult {
    pub total_cents: i64,
    pub transaction_count: usize,
    #[serde(default)]
    pub breakdown: Vec<InsightsBreakdownRow>,
    #[serde(default)]
    pub summary_data: serde_json::Value,
    #[serde(default)]
    pub follow_ups: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AskHistoryTurn {
    pub question: String,
    pub answer: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query_spec: Option<QuerySpec>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InsightsAnswer {
    pub answer: String,
    pub query_spec: QuerySpec,
    pub citations: Vec<InsightsCitation>,
    pub provider_id: String,
    pub privacy_scope: PrivacyScope,
    pub latency_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<InsightsStructuredResult>,
}
