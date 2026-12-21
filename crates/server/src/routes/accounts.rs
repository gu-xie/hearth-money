//! Accounts CRUD (with shared/private household isolation), Net Worth history,
//! and Categories & Tags endpoints.

mod assets;
mod estimates;

use crate::auth::AuthUser;
use crate::db_helpers::{load_all_categories, row_to_account, row_to_category, row_to_tag};
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use axum::extract::{Path, Query, State};
use axum::routing::{get, patch};
use axum::{Json, Router};
use chrono::Utc;
use hearth_core::types::{
    Account, AccountType, AccountVisibility, Category, Tag, UserRole,
};
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use uuid::Uuid;

pub fn router() -> Router<AppState> {
    Router::new()
        .merge(assets::router())
        .merge(estimates::router())
        .route("/accounts", get(list_accounts).post(create_account))
        .route("/accounts/net-worth", get(get_net_worth))
        .route(
            "/accounts/{id}",
            patch(update_account).delete(delete_account),
        )
        .route("/categories", get(list_categories).post(create_category))
        .route("/categories/{id}", patch(update_category))
        .route("/tags", get(list_tags).post(create_tag))
}

async fn list_accounts(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> ApiResult<Json<Vec<Account>>> {
    let db = state.lock_db()?;
    let mut stmt = db.conn().prepare(
        "SELECT id, connection_id, owner_user_id, visibility, external_id, name, mask,
                institution_name, account_type, account_subtype, currency,
                current_balance_cents, available_balance_cents, is_manual, is_hidden,
                created_at, updated_at, is_name_custom, provider_name
         FROM accounts
         WHERE visibility = 'shared' OR owner_user_id = ?1
         ORDER BY is_hidden ASC, account_type ASC, name ASC",
    )?;
    let accounts = stmt
        .query_map([&user.id], row_to_account)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Json(accounts))
}

#[derive(Debug, Deserialize)]
struct CreateAccountRequest {
    name: String,
    institution_name: String,
    account_type: AccountType,
    #[serde(default = "default_shared")]
    visibility: AccountVisibility,
    #[serde(default)]
    current_balance_cents: i64,
    available_balance_cents: Option<i64>,
    mask: Option<String>,
    account_subtype: Option<String>,
    currency: Option<String>,
    #[serde(default = "default_true")]
    is_manual: bool,
}

fn default_shared() -> AccountVisibility {
    AccountVisibility::Shared
}

fn default_true() -> bool {
    true
}

async fn create_account(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(req): Json<CreateAccountRequest>,
) -> ApiResult<Json<Account>> {
    let name = req.name.trim().to_string();
    let institution_name = req.institution_name.trim().to_string();
    if name.is_empty() {
        return Err(ApiError::bad_request("account name is required"));
    }
    if institution_name.is_empty() {
        return Err(ApiError::bad_request("institution_name is required"));
    }

    if req.account_type == AccountType::Other
        && hearth_core::types::AssetKind::from_subtype(req.account_subtype.as_deref()).is_some()
    {
        return Err(ApiError::bad_request(
            "Use Add asset to record a dated asset value.",
        ));
    }

    let now = Utc::now();
    let now_str = now.to_rfc3339();
    let today = now.format("%Y-%m-%d").to_string();
    let account = Account {
        id: format!("acct-{}", Uuid::new_v4()),
        connection_id: None,
        owner_user_id: user.id.clone(),
        visibility: req.visibility,
        external_id: None,
        name,
        mask: req.mask,
        institution_name,
        account_type: req.account_type,
        account_subtype: req.account_subtype,
        currency: req.currency.unwrap_or_else(|| "USD".to_string()),
        current_balance_cents: req.current_balance_cents,
        available_balance_cents: req.available_balance_cents,
        is_manual: req.is_manual,
        is_hidden: false,
        is_name_custom: false,
        provider_name: None,
        created_at: now_str.clone(),
        updated_at: now_str,
    };

    let db = state.lock_db()?;
    db.conn().execute(
        "INSERT INTO accounts (
            id, connection_id, owner_user_id, visibility, external_id, name, mask,
            institution_name, account_type, account_subtype, currency,
            current_balance_cents, available_balance_cents, is_manual, is_hidden,
            created_at, updated_at
         ) VALUES (?1, NULL, ?2, ?3, NULL, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 0, ?13, ?14)",
        rusqlite::params![
            account.id,
            account.owner_user_id,
            account.visibility.as_str(),
            account.name,
            account.mask,
            account.institution_name,
            account.account_type.as_str(),
            account.account_subtype,
            account.currency,
            account.current_balance_cents,
            account.available_balance_cents,
            i32::from(account.is_manual),
            account.created_at,
            account.updated_at,
        ],
    )?;

    db.conn().execute(
        "INSERT INTO account_balances (id, account_id, as_of_date, balance_cents, source)
         VALUES (?1, ?2, ?3, ?4, 'manual')
         ON CONFLICT(account_id, as_of_date) DO UPDATE SET balance_cents = excluded.balance_cents, source = 'manual'",
        rusqlite::params![
            format!("bal-{}", Uuid::new_v4()),
            account.id,
            today,
            account.current_balance_cents,
        ],
    )?;

    Ok(Json(account))
}

#[derive(Debug, Deserialize)]
struct UpdateAccountRequest {
    name: Option<String>,
    reset_name: Option<bool>,
    visibility: Option<AccountVisibility>,
    is_hidden: Option<bool>,
    current_balance_cents: Option<i64>,
    available_balance_cents: Option<i64>,
}

fn sanitize_account_name(raw: &str) -> ApiResult<String> {
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .to_string();
    if cleaned.is_empty() {
        return Err(ApiError::bad_request("account name cannot be empty"));
    }
    if cleaned.chars().count() > 120 {
        return Err(ApiError::bad_request(
            "account name must be 120 characters or fewer",
        ));
    }
    Ok(cleaned)
}

async fn update_account(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
    Json(req): Json<UpdateAccountRequest>,
) -> ApiResult<Json<Account>> {
    let mut db = state.lock_db()?;
    let tx = db.conn_mut().transaction()?;
    let existing = tx
        .query_row(
            "SELECT id, connection_id, owner_user_id, visibility, external_id, name, mask,
                    institution_name, account_type, account_subtype, currency,
                    current_balance_cents, available_balance_cents, is_manual, is_hidden,
                    created_at, updated_at, is_name_custom, provider_name
             FROM accounts
             WHERE id = ?1 AND (visibility = 'shared' OR owner_user_id = ?2)",
            rusqlite::params![&id, &user.id],
            row_to_account,
        )
        .optional()?
        .ok_or_else(|| ApiError::not_found(format!("account '{id}' not found")))?;

    if assets::is_asset(&existing) {
        if existing.owner_user_id != user.id {
            return Err(ApiError::forbidden("Only the asset owner can edit it."));
        }
        if req.current_balance_cents.is_some() || req.available_balance_cents.is_some() {
            return Err(ApiError::bad_request(
                "Edit the asset to record a dated value.",
            ));
        }
    }

    if req.visibility.is_some()
        && existing.owner_user_id != user.id
        && user.role != UserRole::Admin
    {
        return Err(ApiError::forbidden(
            "only the account owner or an admin can change visibility",
        ));
    }

    let (name, is_name_custom, provider_name) = if req.reset_name == Some(true) {
        match existing.provider_name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(orig) => (orig.to_string(), false, existing.provider_name.clone()),
            None => (existing.name.clone(), false, existing.provider_name.clone()),
        }
    } else if let Some(ref raw_name) = req.name {
        let cleaned = sanitize_account_name(raw_name)?;
        if cleaned != existing.name {
            let preserved_provider = existing.provider_name.clone().or_else(|| {
                if existing.connection_id.is_some() && !existing.is_name_custom {
                    Some(existing.name.clone())
                } else {
                    None
                }
            });
            let custom = preserved_provider
                .as_deref()
                .map(|orig| orig != cleaned)
                .unwrap_or(true);
            (cleaned, custom, preserved_provider)
        } else {
            (existing.name.clone(), existing.is_name_custom, existing.provider_name.clone())
        }
    } else {
        (existing.name.clone(), existing.is_name_custom, existing.provider_name.clone())
    };
    let visibility = req.visibility.unwrap_or(existing.visibility);
    let is_hidden = req.is_hidden.unwrap_or(existing.is_hidden);
    let balance_changed = req
        .current_balance_cents
        .is_some_and(|b| b != existing.current_balance_cents);
    let current_balance_cents = req
        .current_balance_cents
        .unwrap_or(existing.current_balance_cents);
    let available_balance_cents = req
        .available_balance_cents
        .or(existing.available_balance_cents);
    let now = Utc::now();
    let now_str = now.to_rfc3339();

    tx.execute(
        "UPDATE accounts
         SET name = ?1, visibility = ?2, is_hidden = ?3,
             current_balance_cents = ?4, available_balance_cents = ?5,
             is_name_custom = ?6, provider_name = ?7, updated_at = ?8
         WHERE id = ?9",
        rusqlite::params![
            name,
            visibility.as_str(),
            i32::from(is_hidden),
            current_balance_cents,
            available_balance_cents,
            i32::from(is_name_custom),
            provider_name,
            now_str,
            id,
        ],
    )?;

    if visibility == AccountVisibility::Private && existing.visibility != AccountVisibility::Private {
        // If this account's primary feed is owned by another household member (e.g. via
        // cross-owner promotion or reattachment), detach the foreign feed and reset its
        // cursor so another member's sync can never write into this private account.
        if let Some(ref conn_id) = existing.connection_id {
            let conn_owner: Option<String> = tx
                .query_row(
                    "SELECT owner_user_id FROM connections WHERE id = ?1",
                    [conn_id],
                    |r| r.get(0),
                )
                .optional()?;
            if conn_owner.as_deref().is_some_and(|o| o != existing.owner_user_id) {
                tx.execute(
                    "UPDATE accounts SET connection_id = NULL, external_id = NULL, updated_at = ?1 WHERE id = ?2",
                    rusqlite::params![&now_str, &id],
                )?;
                // H42: Clear stale provider-scoped transaction external_ids whenever a foreign
                // primary feed detaches so a later promoted/reattached feed can never collide
                // with the detached provider's external IDs and overwrite unrelated purchases.
                tx.execute(
                    "UPDATE transactions SET external_id = NULL, updated_at = ?1
                     WHERE account_id = ?2 AND external_id IS NOT NULL",
                    rusqlite::params![&now_str, &id],
                )?;
                tx.execute(
                    "UPDATE connections SET cursor_json = NULL, updated_at = ?1 WHERE id = ?2",
                    rusqlite::params![&now_str, conn_id],
                )?;
            } else if let Some(ref ext_id) = existing.external_id {
                // If this same-owner account was previously materialized from a `separate` link,
                // mark that detached link private so admins cannot inspect its source metadata later.
                tx.execute(
                    "UPDATE connection_account_links
                     SET match_reason = 'user_separated_private', updated_at = ?1
                     WHERE connection_id = ?2 AND external_id = ?3 AND action = 'separate'",
                    rusqlite::params![&now_str, conn_id, ext_id],
                )?;
            }
        }
        // Reset sync cursors on cross-user connections whose dedup links are being invalidated,
        // then delete those links so the other member can backfill cleanly if appropriate.
        tx.execute(
            "UPDATE connections SET cursor_json = NULL, updated_at = ?1
             WHERE id IN (
                 SELECT connection_id FROM connection_account_links
                 WHERE account_id = ?2
             ) AND owner_user_id != ?3",
            rusqlite::params![&now_str, &id, &existing.owner_user_id],
        )?;
        tx.execute(
            "DELETE FROM account_provider_aliases
             WHERE account_id = ?1
               AND source_connection_id != ''
               AND source_connection_id IN (SELECT id FROM connections WHERE owner_user_id != ?2)",
            rusqlite::params![&id, &existing.owner_user_id],
        )?;
        tx.execute(
            "DELETE FROM connection_account_links
             WHERE account_id = ?1
               AND connection_id IN (SELECT id FROM connections WHERE owner_user_id != ?2)",
            rusqlite::params![&id, &existing.owner_user_id],
        )?;
    }

    if balance_changed {
        let today = now.format("%Y-%m-%d").to_string();
        tx.execute(
            "INSERT INTO account_balances (id, account_id, as_of_date, balance_cents, source)
             VALUES (?1, ?2, ?3, ?4, 'manual')
             ON CONFLICT(account_id, as_of_date) DO UPDATE SET balance_cents = excluded.balance_cents, source = 'manual'",
            rusqlite::params![
                format!("bal-{}", Uuid::new_v4()),
                id,
                today,
                current_balance_cents,
            ],
        )?;
    }

    let updated = tx.query_row(
        "SELECT id, connection_id, owner_user_id, visibility, external_id, name, mask,
                institution_name, account_type, account_subtype, currency,
                current_balance_cents, available_balance_cents, is_manual, is_hidden,
                created_at, updated_at, is_name_custom, provider_name
         FROM accounts WHERE id = ?1",
        [&id],
        row_to_account,
    )?;
    tx.commit()?;

    Ok(Json(updated))
}

async fn delete_account(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
) -> ApiResult<Json<serde_json::Value>> {
    let mut db = state.lock_db()?;
    let tx = db.conn_mut().transaction()?;
    struct DeleteAcctMeta {
        owner_id: String,
        visibility: String,
        connection_id: Option<String>,
        external_id: Option<String>,
        name: String,
        institution_name: String,
        mask: Option<String>,
    }
    let target: Option<DeleteAcctMeta> = tx
        .query_row(
            "SELECT owner_user_id, visibility, connection_id, external_id,
                    CASE WHEN is_name_custom = 1 THEN COALESCE(provider_name, '')
                         ELSE COALESCE(NULLIF(TRIM(provider_name), ''), name)
                    END,
                    institution_name, mask
             FROM accounts
             WHERE id = ?1 AND (visibility = 'shared' OR owner_user_id = ?2)",
            rusqlite::params![&id, &user.id],
            |r| {
                Ok(DeleteAcctMeta {
                    owner_id: r.get(0)?,
                    visibility: r.get(1)?,
                    connection_id: r.get(2)?,
                    external_id: r.get(3)?,
                    name: r.get(4)?,
                    institution_name: r.get(5)?,
                    mask: r.get(6)?,
                })
            },
        )
        .optional()?;
    let Some(meta) = target else {
        return Err(ApiError::not_found(format!("account '{id}' not found")));
    };
    if meta.owner_id != user.id && user.role != UserRole::Admin {
        return Err(ApiError::forbidden(
            "only the account owner or an admin can delete an account",
        ));
    }

    let now = Utc::now().to_rfc3339();
    // Reset sync cursors on any secondary connections deduplicated into this account
    // BEFORE ON DELETE CASCADE removes connection_account_links, AND reset the account's
    // own primary connection cursor when deleting a private or linked account so either
    // sync order performs a full lookback/backfill and retains overlap evidence (M32).
    let had_linked_secondaries: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM connection_account_links WHERE account_id = ?1 AND action = 'linked')",
        [&id],
        |r| r.get(0),
    )?;
    tx.execute(
        "UPDATE connections
         SET cursor_json = NULL, updated_at = ?1
         WHERE id IN (
             SELECT connection_id FROM connection_account_links
             WHERE account_id = ?2 AND action = 'linked'
         )",
        rusqlite::params![&now, &id],
    )?;
    if meta.visibility == "private" || had_linked_secondaries {
        if let Some(ref conn_id) = meta.connection_id {
            tx.execute(
                "UPDATE connections SET cursor_json = NULL, updated_at = ?1 WHERE id = ?2",
                rusqlite::params![&now, conn_id],
            )?;
        }
    }
    // If the deleted account was private, preserve detached `retained_private`
    // privacy markers for BOTH surviving same-owner secondary links AND the account's own
    // primary `(connection_id, external_id)` so syncing either feed later never resurrects
    // the deleted private account as Shared, while preserving any existing explicit
    // `user_separated_private` user override (M31) and allowing previously linked feeds to
    // re-link cleanly when rematerialized (M26).
    if meta.visibility == "private" {
        // H136: Preserve ALL historical provider aliases of this deleted Private account
        // on both surviving same-owner secondary markers and its primary marker before
        // `ON DELETE CASCADE` removes `account_provider_aliases`.
        tx.execute(
            "INSERT OR IGNORE INTO privacy_marker_aliases (connection_id, external_id, alias_name)
             SELECT l.connection_id, l.external_id, apa.alias_name
             FROM connection_account_links l
             JOIN account_provider_aliases apa ON apa.account_id = l.account_id
             WHERE l.account_id = ?1 AND l.action = 'linked'
               AND l.connection_id IN (SELECT id FROM connections WHERE owner_user_id = ?2)",
            rusqlite::params![&id, &meta.owner_id],
        )?;
        tx.execute(
            "UPDATE connection_account_links
             SET action = 'separate', account_id = NULL,
                 match_reason = 'retained_private', updated_at = ?1
             WHERE account_id = ?2 AND action = 'linked'
               AND connection_id IN (SELECT id FROM connections WHERE owner_user_id = ?3)",
            rusqlite::params![&now, &id, &meta.owner_id],
        )?;
        if let (Some(ref conn_id), Some(ref ext_id)) = (&meta.connection_id, &meta.external_id) {
            tx.execute(
                "INSERT INTO connection_account_links (
                    connection_id, external_id, account_id, action, match_reason,
                    source_name, source_institution, source_mask, created_at, updated_at
                 ) VALUES (?1, ?2, NULL, 'separate', 'retained_private', ?3, ?4, ?5, ?6, ?6)
                 ON CONFLICT(connection_id, external_id) DO UPDATE SET
                    account_id = NULL,
                    action = 'separate',
                    match_reason = CASE
                        WHEN connection_account_links.match_reason = 'user_separated_private'
                            THEN 'user_separated_private'
                        ELSE 'retained_private'
                    END,
                    source_name = excluded.source_name,
                    source_institution = excluded.source_institution,
                    source_mask = excluded.source_mask,
                    updated_at = excluded.updated_at",
                rusqlite::params![
                    conn_id,
                    ext_id,
                    &meta.name,
                    &meta.institution_name,
                    &meta.mask,
                    &now,
                ],
            )?;
            tx.execute(
                "INSERT OR IGNORE INTO privacy_marker_aliases (connection_id, external_id, alias_name)
                 SELECT ?1, ?2, alias_name
                 FROM account_provider_aliases
                 WHERE account_id = ?3",
                rusqlite::params![conn_id, ext_id, &id],
            )?;
        }
    }
    // Remove recurring series tied to this account inside the same transaction
    // so ON DELETE SET NULL cannot promote private recurring activity to household-visible.
    tx.execute("DELETE FROM recurring_series WHERE account_id = ?1", [&id])?;
    tx.execute("DELETE FROM accounts WHERE id = ?1", [&id])?;
    tx.commit()?;
    Ok(Json(serde_json::json!({ "deleted": true, "id": id })))
}

#[derive(Debug, Deserialize)]
struct NetWorthQuery {
    months: Option<usize>,
    #[serde(default)]
    all: bool,
}

#[derive(Debug, Serialize)]
pub struct NetWorthPoint {
    pub date: String,
    pub assets_cents: i64,
    pub liabilities_cents: i64,
    pub net_worth_cents: i64,
}

async fn get_net_worth(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Query(q): Query<NetWorthQuery>,
) -> ApiResult<Json<Vec<NetWorthPoint>>> {
    let months = q.months.unwrap_or(12).clamp(1, 60);
    let db = state.lock_db()?;

    // Aggregate historical snapshots from `account_balances` scoped to visible, non-hidden accounts.
    let mut stmt = db.conn().prepare(
        "SELECT substr(b.as_of_date, 1, 7) AS ym, b.as_of_date, b.account_id, b.balance_cents
         FROM account_balances b
         JOIN accounts a ON a.id = b.account_id
         WHERE a.is_hidden = 0 AND (a.visibility = 'shared' OR a.owner_user_id = ?1)
         ORDER BY b.as_of_date ASC",
    )?;

    // For each (month, account_id), keep the latest snapshot in that month.
    let mut by_month: BTreeMap<String, (String, BTreeMap<String, i64>)> = BTreeMap::new();
    let rows = stmt
        .query_map([&user.id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;

    for (ym, as_of_date, account_id, balance_cents) in rows {
        let entry = by_month
            .entry(ym)
            .or_insert_with(|| (as_of_date.clone(), BTreeMap::new()));
        if as_of_date > entry.0 {
            entry.0 = as_of_date;
        }
        entry.1.insert(account_id, balance_cents);
    }

    let mut points: Vec<NetWorthPoint> = Vec::new();
    let mut latest_known: BTreeMap<String, i64> = BTreeMap::new();

    for (_ym, (date, acct_map)) in by_month {
        for (acct_id, bal) in acct_map {
            latest_known.insert(acct_id, bal);
        }
        let mut assets_cents = 0i64;
        let mut liabilities_cents = 0i64;
        for &bal in latest_known.values() {
            if bal >= 0 {
                assets_cents += bal;
            } else {
                liabilities_cents += bal.abs();
            }
        }
        points.push(NetWorthPoint {
            date,
            assets_cents,
            liabilities_cents,
            net_worth_cents: assets_cents - liabilities_cents,
        });
    }

    // If no historical snapshots exist yet, synthesize a single point from current balances.
    if points.is_empty() {
        let mut acct_stmt = db.conn().prepare(
            "SELECT current_balance_cents FROM accounts
             WHERE is_hidden = 0 AND (visibility = 'shared' OR owner_user_id = ?1)",
        )?;
        let bals: Vec<i64> = acct_stmt
            .query_map([&user.id], |r| r.get(0))?
            .collect::<Result<Vec<_>, _>>()?;
        let mut assets_cents = 0i64;
        let mut liabilities_cents = 0i64;
        for bal in bals {
            if bal >= 0 {
                assets_cents += bal;
            } else {
                liabilities_cents += bal.abs();
            }
        }
        points.push(NetWorthPoint {
            date: Utc::now().format("%Y-%m-%d").to_string(),
            assets_cents,
            liabilities_cents,
            net_worth_cents: assets_cents - liabilities_cents,
        });
    }

    if !q.all && points.len() > months {
        points = points.split_off(points.len() - months);
    }

    Ok(Json(points))
}

// ============================================================================
// Categories & Tags
// ============================================================================

async fn list_categories(
    State(state): State<AppState>,
    AuthUser(_user): AuthUser,
) -> ApiResult<Json<Vec<Category>>> {
    let db = state.lock_db()?;
    Ok(Json(load_all_categories(db.conn())?))
}

#[derive(Debug, Deserialize)]
struct CreateCategoryRequest {
    group_name: String,
    name: String,
    icon: Option<String>,
    color: Option<String>,
    #[serde(default)]
    is_income: bool,
    #[serde(default)]
    is_transfer: bool,
    #[serde(default = "default_sort")]
    sort_order: i32,
}

fn default_sort() -> i32 {
    100
}

async fn create_category(
    State(state): State<AppState>,
    AuthUser(_user): AuthUser,
    Json(req): Json<CreateCategoryRequest>,
) -> ApiResult<Json<Category>> {
    let name = req.name.trim().to_string();
    let group_name = req.group_name.trim().to_string();
    if name.is_empty() || group_name.is_empty() {
        return Err(ApiError::bad_request(
            "category name and group_name are required",
        ));
    }

    let cat = Category {
        id: format!("cat-{}", Uuid::new_v4()),
        group_name,
        name,
        icon: req.icon.unwrap_or_else(|| "tag".to_string()),
        color: req.color.unwrap_or_else(|| "#7b889e".to_string()),
        is_income: req.is_income,
        is_transfer: req.is_transfer,
        is_system: false,
        sort_order: req.sort_order,
    };

    let db = state.lock_db()?;
    db.conn().execute(
        "INSERT INTO categories (id, group_name, name, icon, color, is_income, is_transfer, is_system, sort_order)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8)",
        rusqlite::params![
            cat.id,
            cat.group_name,
            cat.name,
            cat.icon,
            cat.color,
            i32::from(cat.is_income),
            i32::from(cat.is_transfer),
            cat.sort_order,
        ],
    )?;

    Ok(Json(cat))
}

#[derive(Debug, Deserialize)]
struct UpdateCategoryRequest {
    group_name: Option<String>,
    name: Option<String>,
    icon: Option<String>,
    color: Option<String>,
    sort_order: Option<i32>,
}

async fn update_category(
    State(state): State<AppState>,
    AuthUser(_user): AuthUser,
    Path(id): Path<String>,
    Json(req): Json<UpdateCategoryRequest>,
) -> ApiResult<Json<Category>> {
    let db = state.lock_db()?;
    let existing = db
        .conn()
        .query_row(
            "SELECT id, group_name, name, icon, color, is_income, is_transfer, is_system, sort_order
             FROM categories WHERE id = ?1",
            [&id],
            row_to_category,
        )
        .optional()?
        .ok_or_else(|| ApiError::not_found(format!("category '{id}' not found")))?;

    let updated = Category {
        group_name: req.group_name.unwrap_or(existing.group_name),
        name: req.name.unwrap_or(existing.name),
        icon: req.icon.unwrap_or(existing.icon),
        color: req.color.unwrap_or(existing.color),
        sort_order: req.sort_order.unwrap_or(existing.sort_order),
        ..existing
    };

    db.conn().execute(
        "UPDATE categories SET group_name = ?1, name = ?2, icon = ?3, color = ?4, sort_order = ?5
         WHERE id = ?6",
        rusqlite::params![
            updated.group_name,
            updated.name,
            updated.icon,
            updated.color,
            updated.sort_order,
            id,
        ],
    )?;

    Ok(Json(updated))
}

async fn list_tags(
    State(state): State<AppState>,
    AuthUser(_user): AuthUser,
) -> ApiResult<Json<Vec<Tag>>> {
    let db = state.lock_db()?;
    let mut stmt = db
        .conn()
        .prepare("SELECT id, name, color FROM tags ORDER BY name ASC")?;
    let tags = stmt
        .query_map([], row_to_tag)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Json(tags))
}

#[derive(Debug, Deserialize)]
struct CreateTagRequest {
    name: String,
    color: Option<String>,
}

async fn create_tag(
    State(state): State<AppState>,
    AuthUser(_user): AuthUser,
    Json(req): Json<CreateTagRequest>,
) -> ApiResult<Json<Tag>> {
    let name = req.name.trim().to_string();
    if name.is_empty() {
        return Err(ApiError::bad_request("tag name is required"));
    }

    let db = state.lock_db()?;
    if let Some(existing) = db
        .conn()
        .query_row(
            "SELECT id, name, color FROM tags WHERE lower(name) = lower(?1)",
            [&name],
            row_to_tag,
        )
        .optional()?
    {
        return Ok(Json(existing));
    }

    let tag = Tag {
        id: format!("tag-{}", Uuid::new_v4()),
        name,
        color: req.color.unwrap_or_else(|| "#6cc0f5".to_string()),
    };
    db.conn().execute(
        "INSERT INTO tags (id, name, color) VALUES (?1, ?2, ?3)",
        rusqlite::params![tag.id, tag.name, tag.color],
    )?;
    Ok(Json(tag))
}
