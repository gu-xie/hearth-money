//! SQLite row-mapping helpers, household visibility checks, and `op_log` recording.

use crate::error::{ApiError, ApiResult};
use chrono::Utc;
use hearth_core::types::{
    Account, AccountType, AccountVisibility, Category, Connection as HearthConnection,
    ConnectionStatus, ConnectorKind, OpLogEntry, PrivacyScope, RecurringCadence, RecurringSeries,
    RecurringStatus, Rule, RuleActions, RuleConditions, SavedReport, Tag, Transaction, User,
    UserRole,
};
use rusqlite::{Connection, OptionalExtension, Row};
use std::collections::HashMap;
use uuid::Uuid;

pub fn parse_user_role(s: &str) -> UserRole {
    match s {
        "admin" => UserRole::Admin,
        _ => UserRole::Member,
    }
}

pub fn parse_visibility(s: &str) -> AccountVisibility {
    match s {
        "private" => AccountVisibility::Private,
        _ => AccountVisibility::Shared,
    }
}

pub fn parse_account_type(s: &str) -> AccountType {
    match s {
        "checking" => AccountType::Checking,
        "savings" => AccountType::Savings,
        "credit" => AccountType::Credit,
        "investment" => AccountType::Investment,
        "loan" => AccountType::Loan,
        "mortgage" => AccountType::Mortgage,
        "cash" => AccountType::Cash,
        _ => AccountType::Other,
    }
}

pub fn parse_connector_kind(s: &str) -> ConnectorKind {
    match s {
        "simplefin" => ConnectorKind::Simplefin,
        "teller" => ConnectorKind::Teller,
        "plaid" => ConnectorKind::Plaid,
        "manual" => ConnectorKind::Manual,
        _ => ConnectorKind::Import,
    }
}

pub fn parse_connection_status(s: &str) -> ConnectionStatus {
    match s {
        "healthy" => ConnectionStatus::Healthy,
        "needs_reauth" => ConnectionStatus::NeedsReauth,
        "rate_limited" => ConnectionStatus::RateLimited,
        "disconnected" => ConnectionStatus::Disconnected,
        _ => ConnectionStatus::Error,
    }
}

pub fn parse_recurring_cadence(s: &str) -> RecurringCadence {
    match s {
        "weekly" => RecurringCadence::Weekly,
        "biweekly" => RecurringCadence::Biweekly,
        "quarterly" => RecurringCadence::Quarterly,
        "annual" => RecurringCadence::Annual,
        _ => RecurringCadence::Monthly,
    }
}

pub fn parse_recurring_status(s: &str) -> RecurringStatus {
    match s {
        "paused" => RecurringStatus::Paused,
        "canceled" => RecurringStatus::Canceled,
        "price_hike" => RecurringStatus::PriceHike,
        _ => RecurringStatus::Active,
    }
}

pub fn row_to_user(row: &Row<'_>) -> rusqlite::Result<User> {
    let role_str: String = row.get(3)?;
    Ok(User {
        id: row.get(0)?,
        email: row.get(1)?,
        display_name: row.get(2)?,
        role: parse_user_role(&role_str),
        created_at: row.get(4)?,
        updated_at: row.get(5)?,
    })
}

pub fn row_to_account(row: &Row<'_>) -> rusqlite::Result<Account> {
    let vis_str: String = row.get(3)?;
    let type_str: String = row.get(8)?;
    Ok(Account {
        id: row.get(0)?,
        connection_id: row.get(1)?,
        owner_user_id: row.get(2)?,
        visibility: parse_visibility(&vis_str),
        external_id: row.get(4)?,
        name: row.get(5)?,
        mask: row.get(6)?,
        institution_name: row.get(7)?,
        account_type: parse_account_type(&type_str),
        account_subtype: row.get(9)?,
        currency: row.get(10)?,
        current_balance_cents: row.get(11)?,
        available_balance_cents: row.get(12)?,
        is_manual: row.get::<_, i64>(13)? != 0,
        is_hidden: row.get::<_, i64>(14)? != 0,
        created_at: row.get(15)?,
        updated_at: row.get(16)?,
        is_name_custom: row.get::<_, i64>(17).unwrap_or(0) != 0,
        provider_name: row.get::<_, Option<String>>(18).unwrap_or(None),
    })
}

pub fn row_to_connection(row: &Row<'_>) -> rusqlite::Result<HearthConnection> {
    let kind_str: String = row.get(2)?;
    let status_str: String = row.get(4)?;
    Ok(HearthConnection {
        id: row.get(0)?,
        owner_user_id: row.get(1)?,
        connector_kind: parse_connector_kind(&kind_str),
        display_name: row.get(3)?,
        status: parse_connection_status(&status_str),
        last_sync_at: row.get(5)?,
        last_error: row.get(6)?,
        cursor_json: row.get(7)?,
        config_json: row.get(8)?,
        created_at: row.get(9)?,
        updated_at: row.get(10)?,
    })
}

pub fn row_to_category(row: &Row<'_>) -> rusqlite::Result<Category> {
    Ok(Category {
        id: row.get(0)?,
        group_name: row.get(1)?,
        name: row.get(2)?,
        icon: row.get(3)?,
        color: row.get(4)?,
        is_income: row.get::<_, i64>(5)? != 0,
        is_transfer: row.get::<_, i64>(6)? != 0,
        is_system: row.get::<_, i64>(7)? != 0,
        sort_order: row.get(8)?,
    })
}

pub fn row_to_tag(row: &Row<'_>) -> rusqlite::Result<Tag> {
    Ok(Tag {
        id: row.get(0)?,
        name: row.get(1)?,
        color: row.get(2)?,
    })
}

pub fn row_to_transaction(row: &Row<'_>) -> rusqlite::Result<Transaction> {
    let ai_scores_raw: Option<String> = row.get(24)?;
    let ai_scores = ai_scores_raw
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok());
    let ai_scope_raw: Option<String> = row.get(25)?;
    let ai_privacy_scope = ai_scope_raw.as_deref().and_then(PrivacyScope::from_db_str);
    let ai_latency_raw: Option<i64> = row.get(26)?;
    let ai_latency_ms = ai_latency_raw.and_then(|v| u64::try_from(v).ok());

    Ok(Transaction {
        id: row.get(0)?,
        account_id: row.get(1)?,
        external_id: row.get(2)?,
        fingerprint: row.get(3)?,
        posted_date: row.get(4)?,
        authorized_date: row.get(5)?,
        amount_cents: row.get(6)?,
        currency: row.get(7)?,
        raw_name: row.get(8)?,
        merchant_name: row.get(9)?,
        category_id: row.get(10)?,
        notes: row.get(11)?,
        is_pending: row.get::<_, i64>(12)? != 0,
        is_reviewed: row.get::<_, i64>(13)? != 0,
        is_hidden: row.get::<_, i64>(14)? != 0,
        is_transfer: row.get::<_, i64>(15)? != 0,
        transfer_pair_id: row.get(16)?,
        parent_transaction_id: row.get(17)?,
        ai_confidence: row.get(18)?,
        ai_provider_id: row.get(19)?,
        ai_suggested_category_id: row.get(20)?,
        ai_scores,
        ai_privacy_scope,
        ai_latency_ms,
        provider_category: row.get(27).ok().flatten(),
        payment_channel: row.get(28).ok().flatten(),
        user_locked_category: row.get::<_, i64>(21)? != 0,
        tag_ids: Vec::new(),
        created_at: row.get(22)?,
        updated_at: row.get(23)?,
    })
}

pub fn row_to_rule(row: &Row<'_>) -> rusqlite::Result<Rule> {
    let cond_raw: String = row.get(4)?;
    let act_raw: String = row.get(5)?;
    let conditions: RuleConditions = serde_json::from_str(&cond_raw).unwrap_or_default();
    let actions: RuleActions = serde_json::from_str(&act_raw).unwrap_or_default();
    Ok(Rule {
        id: row.get(0)?,
        name: row.get(1)?,
        priority: row.get(2)?,
        is_enabled: row.get::<_, i64>(3)? != 0,
        conditions,
        actions,
        stop_processing: row.get::<_, i64>(6)? != 0,
        created_at: row.get(7)?,
        updated_at: row.get(8)?,
    })
}

pub fn row_to_recurring(row: &Row<'_>) -> rusqlite::Result<RecurringSeries> {
    let cadence_str: String = row.get(4)?;
    let status_str: String = row.get(8)?;
    Ok(RecurringSeries {
        id: row.get(0)?,
        merchant_name: row.get(1)?,
        category_id: row.get(2)?,
        account_id: row.get(3)?,
        cadence: parse_recurring_cadence(&cadence_str),
        expected_amount_cents: row.get(5)?,
        last_amount_cents: row.get(6)?,
        next_expected_date: row.get(7)?,
        status: parse_recurring_status(&status_str),
        price_change_pct: row.get(9)?,
        created_at: row.get(10)?,
        updated_at: row.get(11)?,
    })
}

pub fn row_to_saved_report(row: &Row<'_>) -> rusqlite::Result<SavedReport> {
    Ok(SavedReport {
        id: row.get(0)?,
        owner_user_id: row.get(1)?,
        name: row.get(2)?,
        report_type: row.get(3)?,
        query_json: row.get(4)?,
        created_at: row.get(5)?,
        updated_at: row.get(6)?,
    })
}

pub fn load_all_categories(conn: &Connection) -> ApiResult<Vec<Category>> {
    let mut stmt = conn.prepare_cached(
        "SELECT id, group_name, name, icon, color, is_income, is_transfer, is_system, sort_order
         FROM categories ORDER BY sort_order ASC, name ASC",
    )?;
    let rows = stmt
        .query_map([], row_to_category)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn load_all_rules(conn: &Connection) -> ApiResult<Vec<Rule>> {
    let mut stmt = conn.prepare_cached(
        "SELECT id, name, priority, is_enabled, conditions_json, actions_json,
                stop_processing, created_at, updated_at
         FROM rules ORDER BY priority ASC, created_at ASC",
    )?;
    let rows = stmt
        .query_map([], row_to_rule)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn attach_tags_to_transactions(
    conn: &Connection,
    txs: &mut [Transaction],
) -> ApiResult<()> {
    if txs.is_empty() {
        return Ok(());
    }
    let has_any_tags = conn
        .prepare_cached("SELECT 1 FROM transaction_tags LIMIT 1")?
        .query_row([], |_| Ok(()))
        .optional()?
        .is_some();
    if !has_any_tags {
        return Ok(());
    }

    const CHUNK_SIZE: usize = 500;
    let mut map: HashMap<String, Vec<String>> = HashMap::new();
    if txs.len() > CHUNK_SIZE {
        let mut stmt = conn.prepare_cached("SELECT transaction_id, tag_id FROM transaction_tags")?;
        let pairs = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        for (tx_id, tag_id) in pairs {
            map.entry(tx_id).or_default().push(tag_id);
        }
    } else {
        for chunk in txs.chunks(CHUNK_SIZE) {
            let placeholders = std::iter::repeat_n("?", chunk.len())
                .collect::<Vec<_>>()
                .join(",");
            let sql = format!(
                "SELECT transaction_id, tag_id FROM transaction_tags
                 WHERE transaction_id IN ({placeholders})"
            );
            let mut stmt = conn.prepare(&sql)?;
            let params = rusqlite::params_from_iter(chunk.iter().map(|t| t.id.as_str()));
            let pairs = stmt
                .query_map(params, |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            for (tx_id, tag_id) in pairs {
                map.entry(tx_id).or_default().push(tag_id);
            }
        }
    }
    for tx in txs {
        if let Some(tags) = map.remove(&tx.id) {
            tx.tag_ids = tags;
        }
    }
    Ok(())
}

pub fn attach_tags_to_visible_transactions(
    conn: &Connection,
    user_id: &str,
    txs: &mut [Transaction],
) -> ApiResult<()> {
    if txs.is_empty() {
        return Ok(());
    }
    const CHUNK_SIZE: usize = 499;
    let mut map: HashMap<String, Vec<String>> = HashMap::new();
    for chunk in txs.chunks(CHUNK_SIZE) {
        let placeholders = std::iter::repeat_n("?", chunk.len())
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "SELECT tt.transaction_id, tt.tag_id
             FROM transaction_tags tt
             JOIN transactions t ON t.id = tt.transaction_id
             JOIN accounts a ON a.id = t.account_id
             WHERE (a.visibility = 'shared' OR a.owner_user_id = ?)
               AND tt.transaction_id IN ({placeholders})"
        );
        let mut stmt = conn.prepare(&sql)?;
        let params = rusqlite::params_from_iter(
            std::iter::once(user_id).chain(chunk.iter().map(|t| t.id.as_str())),
        );
        let pairs = stmt
            .query_map(params, |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        for (tx_id, tag_id) in pairs {
            map.entry(tx_id).or_default().push(tag_id);
        }
    }
    for tx in txs {
        if let Some(tags) = map.remove(&tx.id) {
            tx.tag_ids = tags;
        }
    }
    Ok(())
}

pub fn load_visible_transactions(
    conn: &Connection,
    user_id: &str,
) -> ApiResult<Vec<Transaction>> {
    load_visible_transactions_with_options(conn, user_id, false, true)
}

pub fn load_visible_transactions_without_tags(
    conn: &Connection,
    user_id: &str,
) -> ApiResult<Vec<Transaction>> {
    load_visible_transactions_with_options(conn, user_id, false, false)
}

pub fn load_visible_transactions_including_hidden_accounts(
    conn: &Connection,
    user_id: &str,
) -> ApiResult<Vec<Transaction>> {
    load_visible_transactions_with_options(conn, user_id, true, true)
}

pub fn load_visible_transactions_including_hidden_accounts_without_tags(
    conn: &Connection,
    user_id: &str,
) -> ApiResult<Vec<Transaction>> {
    load_visible_transactions_with_options(conn, user_id, true, false)
}

fn load_visible_transactions_with_options(
    conn: &Connection,
    user_id: &str,
    include_hidden_accounts: bool,
    include_tags: bool,
) -> ApiResult<Vec<Transaction>> {
    let sql = if include_hidden_accounts {
        "SELECT t.id, t.account_id, t.external_id, t.fingerprint, t.posted_date,
                t.authorized_date, t.amount_cents, t.currency, t.raw_name, t.merchant_name,
                t.category_id, t.notes, t.is_pending, t.is_reviewed, t.is_hidden,
                t.is_transfer, t.transfer_pair_id, t.parent_transaction_id,
                t.ai_confidence, t.ai_provider_id, t.ai_suggested_category_id,
                t.user_locked_category, t.created_at, t.updated_at,
                t.ai_scores_json, t.ai_privacy_scope, t.ai_latency_ms,
                t.provider_category, t.payment_channel
         FROM transactions t
         JOIN accounts a ON a.id = t.account_id
         WHERE a.visibility = 'shared' OR a.owner_user_id = ?1
         ORDER BY t.posted_date DESC, t.created_at DESC"
    } else {
        "SELECT t.id, t.account_id, t.external_id, t.fingerprint, t.posted_date,
                t.authorized_date, t.amount_cents, t.currency, t.raw_name, t.merchant_name,
                t.category_id, t.notes, t.is_pending, t.is_reviewed, t.is_hidden,
                t.is_transfer, t.transfer_pair_id, t.parent_transaction_id,
                t.ai_confidence, t.ai_provider_id, t.ai_suggested_category_id,
                t.user_locked_category, t.created_at, t.updated_at,
                t.ai_scores_json, t.ai_privacy_scope, t.ai_latency_ms,
                t.provider_category, t.payment_channel
         FROM transactions t
         JOIN accounts a ON a.id = t.account_id
         WHERE a.is_hidden = 0 AND (a.visibility = 'shared' OR a.owner_user_id = ?1)
         ORDER BY t.posted_date DESC, t.created_at DESC"
    };
    let mut stmt = conn.prepare_cached(sql)?;
    let mut txs = stmt
        .query_map([user_id], row_to_transaction)?
        .collect::<Result<Vec<_>, _>>()?;
    if include_tags && !txs.is_empty() {
        // Full-ledger loads use a single O(1) visibility-scoped tag query rather than
        // ceil(N/499) chunked IN(...) queries.
        let tag_sql = if include_hidden_accounts {
            "SELECT tt.transaction_id, tt.tag_id
             FROM transaction_tags tt
             JOIN transactions t ON t.id = tt.transaction_id
             JOIN accounts a ON a.id = t.account_id
             WHERE a.visibility = 'shared' OR a.owner_user_id = ?1"
        } else {
            "SELECT tt.transaction_id, tt.tag_id
             FROM transaction_tags tt
             JOIN transactions t ON t.id = tt.transaction_id
             JOIN accounts a ON a.id = t.account_id
             WHERE a.is_hidden = 0 AND (a.visibility = 'shared' OR a.owner_user_id = ?1)"
        };
        let mut tag_stmt = conn.prepare_cached(tag_sql)?;
        let mut map: HashMap<String, Vec<String>> = HashMap::new();
        let pairs = tag_stmt
            .query_map([user_id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        for (tx_id, tag_id) in pairs {
            map.entry(tx_id).or_default().push(tag_id);
        }
        for tx in &mut txs {
            if let Some(tags) = map.remove(&tx.id) {
                tx.tag_ids = tags;
            }
        }
    }
    Ok(txs)
}

/// Batch-loads visible transactions by ID (preserving the same visibility rules as
/// `load_visible_transaction_by_id`, including hidden accounts owned by or shared with `user_id`).
pub fn load_visible_transactions_by_ids(
    conn: &Connection,
    tx_ids: &[String],
    user_id: &str,
) -> ApiResult<HashMap<String, Transaction>> {
    if tx_ids.is_empty() {
        return Ok(HashMap::new());
    }
    const CHUNK_SIZE: usize = 499;
    let mut txs: Vec<Transaction> = Vec::with_capacity(tx_ids.len());
    for chunk in tx_ids.chunks(CHUNK_SIZE) {
        let placeholders = std::iter::repeat_n("?", chunk.len())
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "SELECT t.id, t.account_id, t.external_id, t.fingerprint, t.posted_date,
                    t.authorized_date, t.amount_cents, t.currency, t.raw_name, t.merchant_name,
                    t.category_id, t.notes, t.is_pending, t.is_reviewed, t.is_hidden,
                    t.is_transfer, t.transfer_pair_id, t.parent_transaction_id,
                    t.ai_confidence, t.ai_provider_id, t.ai_suggested_category_id,
                    t.user_locked_category, t.created_at, t.updated_at,
                    t.ai_scores_json, t.ai_privacy_scope, t.ai_latency_ms,
                    t.provider_category, t.payment_channel
             FROM transactions t
             JOIN accounts a ON a.id = t.account_id
             WHERE (a.visibility = 'shared' OR a.owner_user_id = ?)
               AND t.id IN ({placeholders})"
        );
        let mut stmt = conn.prepare(&sql)?;
        let params = rusqlite::params_from_iter(
            std::iter::once(user_id).chain(chunk.iter().map(String::as_str)),
        );
        let rows = stmt
            .query_map(params, row_to_transaction)?
            .collect::<Result<Vec<_>, _>>()?;
        txs.extend(rows);
    }
    attach_tags_to_transactions(conn, &mut txs)?;
    Ok(txs.into_iter().map(|t| (t.id.clone(), t)).collect())
}

pub fn load_visible_transaction_by_id(
    conn: &Connection,
    tx_id: &str,
    user_id: &str,
) -> ApiResult<Option<Transaction>> {
    let mut tx = conn
        .query_row(
            "SELECT t.id, t.account_id, t.external_id, t.fingerprint, t.posted_date,
                    t.authorized_date, t.amount_cents, t.currency, t.raw_name, t.merchant_name,
                    t.category_id, t.notes, t.is_pending, t.is_reviewed, t.is_hidden,
                    t.is_transfer, t.transfer_pair_id, t.parent_transaction_id,
                    t.ai_confidence, t.ai_provider_id, t.ai_suggested_category_id,
                    t.user_locked_category, t.created_at, t.updated_at,
                    t.ai_scores_json, t.ai_privacy_scope, t.ai_latency_ms,
                    t.provider_category, t.payment_channel
             FROM transactions t
             JOIN accounts a ON a.id = t.account_id
             WHERE t.id = ?1 AND (a.visibility = 'shared' OR a.owner_user_id = ?2)",
            rusqlite::params![tx_id, user_id],
            row_to_transaction,
        )
        .optional()?;
    if let Some(ref mut t) = tx {
        let mut stmt =
            conn.prepare("SELECT tag_id FROM transaction_tags WHERE transaction_id = ?1")?;
        t.tag_ids = stmt
            .query_map([&t.id], |r| r.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
    }
    Ok(tx)
}

pub fn is_account_visible(conn: &Connection, account_id: &str, user_id: &str) -> ApiResult<bool> {
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM accounts
         WHERE id = ?1 AND (visibility = 'shared' OR owner_user_id = ?2)",
        rusqlite::params![account_id, user_id],
        |r| r.get(0),
    )?;
    Ok(count > 0)
}

pub fn record_op_log(
    conn: &Connection,
    user_id: &str,
    entity_type: &str,
    entity_id: &str,
    op_kind: &str,
    before_json: Option<String>,
    after_json: Option<String>,
) -> ApiResult<OpLogEntry> {
    let entry = OpLogEntry {
        id: format!("op-{}", Uuid::new_v4()),
        user_id: user_id.to_string(),
        entity_type: entity_type.to_string(),
        entity_id: entity_id.to_string(),
        op_kind: op_kind.to_string(),
        before_json,
        after_json,
        undone_at: None,
        created_at: Utc::now().to_rfc3339(),
    };
    conn.execute(
        "INSERT INTO op_log (id, user_id, entity_type, entity_id, op_kind, before_json, after_json, undone_at, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, ?8)",
        rusqlite::params![
            entry.id,
            entry.user_id,
            entry.entity_type,
            entry.entity_id,
            entry.op_kind,
            entry.before_json,
            entry.after_json,
            entry.created_at,
        ],
    )?;
    Ok(entry)
}

/// Seeds a sensible default set of categories when a fresh household runs `/auth/setup`.
pub fn seed_default_categories_if_empty(conn: &Connection) -> ApiResult<()> {
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM categories", [], |r| r.get(0))?;
    if count > 0 {
        return Ok(());
    }
    let defaults = [
        ("cat-paycheck", "Income", "Paycheck", "briefcase", "#22c55e", 1, 0, 1, 1),
        ("cat-interest", "Income", "Interest & Dividends", "trending-up", "#10b981", 1, 0, 1, 2),
        ("cat-transfer", "Transfers", "Transfer", "repeat", "#64748b", 0, 1, 1, 5),
        ("cat-cc-payment", "Transfers", "Credit Card Payment", "credit-card", "#64748b", 0, 1, 1, 6),
        ("cat-investments", "Transfers", "Investments", "trending-up", "#6366f1", 0, 1, 1, 7),
        ("cat-groceries", "Food & Dining", "Groceries", "shopping-cart", "#34d399", 0, 0, 1, 10),
        ("cat-dining", "Food & Dining", "Dining", "utensils", "#fb923c", 0, 0, 1, 11),
        ("cat-coffee", "Food & Dining", "Coffee & Cafes", "coffee", "#f59e0b", 0, 0, 1, 12),
        ("cat-housing", "Housing", "Housing & Mortgage", "home", "#60a5fa", 0, 0, 1, 20),
        ("cat-utilities", "Housing", "Utilities", "zap", "#38bdf8", 0, 0, 1, 21),
        ("cat-subscriptions", "Bills & Utilities", "Subscriptions", "tv", "#a78bfa", 0, 0, 1, 30),
        ("cat-shopping", "Shopping", "Shopping", "shopping-bag", "#f472b6", 0, 0, 1, 40),
        ("cat-travel", "Travel", "Travel", "plane", "#2dd4bf", 0, 0, 1, 50),
        ("cat-transport", "Transportation", "Auto & Transit", "car", "#818cf8", 0, 0, 1, 51),
        ("cat-health", "Health", "Health & Fitness", "heart", "#fb7185", 0, 0, 1, 60),
        ("cat-entertainment", "Lifestyle", "Entertainment", "film", "#c084fc", 0, 0, 1, 70),
    ];
    for (id, grp, name, icon, color, inc, xfer, sys, order) in defaults {
        conn.execute(
            "INSERT OR IGNORE INTO categories (id, group_name, name, icon, color, is_income, is_transfer, is_system, sort_order)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            rusqlite::params![id, grp, name, icon, color, inc, xfer, sys, order],
        )?;
    }
    Ok(())
}

/// Ensures essential system transfer/brokerage categories (`Transfer`, `Credit Card Payment`,
/// `Investments`) exist on existing vaults so transfer/brokerage auto-categorization always has
/// a valid target without overwriting user-renamed categories.
pub fn ensure_system_transfer_categories(conn: &Connection) -> ApiResult<()> {
    let required = [
        ("cat-transfer", "Transfers", "Transfer", "repeat", "#64748b", 0, 1, 1, 5),
        ("cat-cc-payment", "Transfers", "Credit Card Payment", "credit-card", "#64748b", 0, 1, 1, 6),
        ("cat-investments", "Transfers", "Investments", "trending-up", "#6366f1", 0, 1, 1, 7),
    ];
    for (id, grp, name, icon, color, inc, xfer, sys, order) in required {
        conn.execute(
            "INSERT OR IGNORE INTO categories (id, group_name, name, icon, color, is_income, is_transfer, is_system, sort_order)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            rusqlite::params![id, grp, name, icon, color, inc, xfer, sys, order],
        )?;
    }
    Ok(())
}

pub fn require_admin(user: &User) -> ApiResult<()> {
    if user.role != UserRole::Admin {
        return Err(ApiError::forbidden("admin privileges required"));
    }
    Ok(())
}
