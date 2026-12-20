//! A tracked asset is one manual USD account. A loan is a display link only;
//! it has its own balances and is already included in household net worth.
use super::estimates;
use crate::{
    auth::AuthUser,
    db_helpers::row_to_account,
    error::{ApiError, ApiResult},
    state::AppState,
};
use axum::{
    extract::{Path, State},
    routing::get,
    Json, Router,
};
use chrono::{NaiveDate, Utc};
use hearth_connectors::estimates::{Provider, MAX_CENTS};
use hearth_core::types::{Account, AccountType, AccountVisibility, AssetKind};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub(super) fn router() -> Router<AppState> {
    Router::new()
        .route("/accounts/assets", get(list).post(save))
        .route("/accounts/assets/{id}", get(details))
}

pub(super) fn is_asset(a: &Account) -> bool {
    a.account_type == AccountType::Other
        && a.is_manual
        && a.connection_id.is_none()
        && a.currency == "USD"
        && AssetKind::from_subtype(a.account_subtype.as_deref()).is_some()
}

#[derive(Serialize)]
struct AssetSummary {
    account_id: String,
    loan_id: Option<String>,
    as_of_date: Option<String>,
    source: Option<String>,
}

#[derive(Serialize)]
struct AssetIndex {
    assets: Vec<AssetSummary>,
    access: estimates::Access,
}

async fn list(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> ApiResult<Json<AssetIndex>> {
    // Vault access takes the same database mutex as ledger reads.
    let access = estimates::access(&state, &user.id)?;
    let db = state.lock_db()?;
    let mut stmt = db.conn().prepare(
        "SELECT a.id, loan.id, b.as_of_date, b.source
         FROM accounts a
         LEFT JOIN asset_links l ON l.account_id=a.id
         LEFT JOIN accounts loan ON loan.id=l.loan_id AND loan.visibility=a.visibility
            AND loan.is_hidden=0 AND (loan.visibility='shared' OR loan.owner_user_id=?1)
         LEFT JOIN account_balances b ON b.id=(
            SELECT id FROM account_balances WHERE account_id=a.id ORDER BY as_of_date DESC LIMIT 1)
         WHERE a.account_type='other' AND a.is_manual=1 AND a.connection_id IS NULL AND a.currency='USD'
           AND a.account_subtype IN ('real_estate','vehicle','valuable','other_asset')
           AND (a.visibility='shared' OR a.owner_user_id=?1) ORDER BY a.id")?;
    let assets = stmt
        .query_map([&user.id], |r| {
            Ok(AssetSummary {
                account_id: r.get(0)?,
                loan_id: r.get(1)?,
                as_of_date: r.get(2)?,
                source: r.get(3)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Json(AssetIndex { assets, access }))
}

#[derive(Serialize)]
struct HistoryEntry {
    as_of_date: String,
    value_cents: i64,
    source: String,
}

#[derive(Serialize)]
struct Details {
    account: Account,
    reference: Option<String>,
    loan_id: Option<String>,
    history: Vec<HistoryEntry>,
}

fn load(conn: &Connection, id: &str, user_id: &str) -> ApiResult<Account> {
    conn.query_row(
        "SELECT id, connection_id, owner_user_id, visibility, external_id, name, mask,
                institution_name, account_type, account_subtype, currency,
                current_balance_cents, available_balance_cents, is_manual, is_hidden,
                created_at, updated_at, is_name_custom, provider_name
         FROM accounts WHERE id=?1 AND (owner_user_id=?2 OR visibility='shared')
           AND account_type='other' AND is_manual=1 AND connection_id IS NULL AND currency='USD'",
        params![id,user_id], row_to_account).optional()?
        .ok_or_else(|| ApiError::not_found("Asset unavailable. Refresh accounts and try again."))
}

async fn details(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
) -> ApiResult<Json<Details>> {
    let db = state.lock_db()?;
    let conn = db.conn();
    let account = load(conn, &id, &user.id)?;
    if !is_asset(&account) && account.owner_user_id != user.id {
        return Err(ApiError::not_found("Asset unavailable."));
    }
    let (reference, loan_id) = conn
        .query_row(
            "SELECT CASE WHEN a.owner_user_id=?1 THEN l.provider_ref END, loan.id
         FROM asset_links l JOIN accounts a ON a.id=l.account_id
         LEFT JOIN accounts loan ON loan.id=l.loan_id AND loan.visibility=a.visibility
            AND loan.is_hidden=0 AND (loan.visibility='shared' OR loan.owner_user_id=?1)
         WHERE a.id=?2",
            params![user.id, id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .unwrap_or_default();
    let mut stmt=conn.prepare("SELECT as_of_date,balance_cents,source FROM account_balances WHERE account_id=?1 ORDER BY as_of_date DESC")?;
    let history = stmt
        .query_map([id], |r| {
            Ok(HistoryEntry {
                as_of_date: r.get(0)?,
                value_cents: r.get(1)?,
                source: r.get(2)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Json(Details {
        account,
        reference,
        loan_id,
        history,
    }))
}

#[derive(Deserialize)]
struct Save {
    id: Option<String>,
    expected_updated_at: Option<String>,
    #[serde(default)]
    confirm_separate: bool,
    name: String,
    kind: AssetKind,
    visibility: AccountVisibility,
    reference: Option<String>,
    loan_id: Option<String>,
    valuation: Option<Valuation>,
}

#[derive(Deserialize)]
struct Valuation {
    as_of_date: String,
    value_cents: i64,
    // No provider means a value entered by hand.
    provider: Option<Provider>,
    replace_cents: Option<i64>,
}

fn record_value(conn: &Connection, id: &str, value: &Valuation, today: NaiveDate) -> ApiResult<()> {
    let date = NaiveDate::parse_from_str(&value.as_of_date, "%Y-%m-%d")
        .map_err(|_| ApiError::bad_request("Enter a valid date."))?;
    if date > today || value.as_of_date.len() != 10 || date.to_string() != value.as_of_date {
        return Err(ApiError::bad_request(
            "Enter a valid date no later than today.",
        ));
    }
    if !(0..=MAX_CENTS).contains(&value.value_cents) {
        return Err(ApiError::bad_request(
            "Enter a nonnegative USD value. Track debt as a separate loan.",
        ));
    }
    let existing: Option<i64> = conn
        .query_row(
            "SELECT balance_cents FROM account_balances WHERE account_id=?1 AND as_of_date=?2",
            params![id, value.as_of_date],
            |r| r.get(0),
        )
        .optional()?;
    if existing == Some(value.value_cents) {
        return Ok(()); // Preserve provenance when saving a value twice.
    }
    if existing != value.replace_cents {
        return Err(ApiError::conflict(
            "A value on that date changed. Reload and confirm the replacement.",
        ));
    }
    conn.execute(
        "INSERT INTO account_balances (id,account_id,as_of_date,balance_cents,source) VALUES (?1,?2,?3,?4,?5)
         ON CONFLICT(account_id,as_of_date) DO UPDATE SET balance_cents=excluded.balance_cents, source=excluded.source",
        params![format!("bal-{}",Uuid::new_v4()),id,value.as_of_date,value.value_cents,
            value.provider.map_or("manual",Provider::as_str)])?;
    Ok(())
}

fn validate_links(
    conn: &Connection,
    req: &Save,
    id: &str,
    user_id: &str,
    reference: Option<&str>,
) -> ApiResult<()> {
    if let Some(reference) = reference {
        let used: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM asset_links l JOIN accounts a ON l.account_id=a.id
              WHERE a.owner_user_id=?1 AND a.id<>?2 AND l.provider_ref=?3)",
            params![user_id, id, reference],
            |r| r.get(0),
        )?;
        if used {
            return Err(ApiError::conflict("You already track this asset. Edit its value in Accounts, including hidden accounts."));
        }
    }
    if let Some(loan) = &req.loan_id {
        let available:bool=conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM accounts WHERE id=?1 AND visibility=?2 AND currency='USD'
              AND (visibility='shared' OR owner_user_id=?3) AND is_hidden=0 AND account_type IN ('loan','mortgage')
              AND NOT EXISTS(SELECT 1 FROM asset_links WHERE loan_id=?1 AND account_id<>?4))",
            params![loan,req.visibility.as_str(),user_id,id],|r|r.get(0))?;
        if !available {
            return Err(ApiError::conflict(
                "Choose an unlinked loan with the same visibility or remove the link.",
            ));
        }
    }
    Ok(())
}

async fn save(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(req): Json<Save>,
) -> ApiResult<Json<Account>> {
    let name = req.name.trim();
    if name.is_empty() || name.chars().count() > 160 {
        return Err(ApiError::bad_request(
            "Enter an asset name of up to 160 characters.",
        ));
    }
    let provider = Provider::for_kind(req.kind);
    let reference = req
        .reference
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(|s| {
            provider
                .ok_or_else(|| ApiError::bad_request("This asset type has no valuation service."))?
                .normalize(s)
                .map_err(ApiError::bad_request)
        })
        .transpose()?;
    if let Some(source) = req.valuation.as_ref().and_then(|v| v.provider) {
        if Some(source) != provider || reference.is_none() {
            return Err(ApiError::bad_request(
                "The estimate does not match this asset.",
            ));
        }
    }
    let now = Utc::now();
    let stamp = now.to_rfc3339();
    let id = req
        .id
        .clone()
        .unwrap_or_else(|| format!("acct-{}", Uuid::new_v4()));
    let mut db = state.lock_db()?;
    let tx = db
        .conn_mut()
        .transaction_with_behavior(TransactionBehavior::Immediate)?;
    if req.id.is_some() {
        let existing = load(&tx, &id, &user.id)?;
        if existing.owner_user_id != user.id {
            return Err(ApiError::forbidden("Only the asset owner can edit it."));
        }
        if req.expected_updated_at.as_deref() != Some(existing.updated_at.as_str()) {
            return Err(ApiError::conflict(
                "This asset changed. Reopen it to review the latest values.",
            ));
        }
        if existing.is_hidden && req.loan_id.is_some() {
            return Err(ApiError::bad_request(
                "Show this asset before linking a loan.",
            ));
        }
        if !is_asset(&existing) {
            let has_debt: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM account_balances WHERE account_id=?1 AND balance_cents<0)",
                [&id], |r|r.get(0))?;
            if existing.current_balance_cents < 0 || has_debt {
                return Err(ApiError::bad_request(
                    "Accounts with negative balances cannot become assets.",
                ));
            }
        }
    } else if req.valuation.is_none() {
        return Err(ApiError::bad_request(
            "Add a starting value for this asset.",
        ));
    }
    if req.id.is_none() && !req.confirm_separate {
        let same_name: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM accounts WHERE (visibility='shared' OR owner_user_id=?1)
               AND account_type='other' AND is_manual=1 AND connection_id IS NULL AND currency='USD'
               AND LOWER(TRIM(name))=LOWER(?2))",
            params![user.id, name],
            |r| r.get(0),
        )?;
        if same_name {
            return Err(ApiError::conflict("An asset with this name already exists. Reopen Accounts to update it or confirm a separate asset."));
        }
    }
    validate_links(&tx, &req, &id, &user.id, reference.as_deref())?;
    if req.id.is_none() {
        tx.execute("INSERT INTO accounts (id,owner_user_id,name,institution_name,account_type,account_subtype,
                is_manual,visibility,currency,created_at,updated_at)
                VALUES (?1,?2,?3,'Manual','other',?4,1,?5,'USD',?6,?6)",
                params![id,user.id,name,req.kind.as_str(),req.visibility.as_str(),stamp])?;
    }
    if let Some(value) = &req.valuation {
        record_value(&tx, &id, value, now.date_naive())?;
    }
    tx.execute(
        "UPDATE accounts SET name=?2,account_subtype=?3,visibility=?4,updated_at=?5,
           current_balance_cents=COALESCE((SELECT balance_cents FROM account_balances
             WHERE account_id=?1 ORDER BY as_of_date DESC LIMIT 1),current_balance_cents)
         WHERE id=?1",
        params![id, name, req.kind.as_str(), req.visibility.as_str(), stamp],
    )?;
    tx.execute(
        "INSERT INTO asset_links (account_id,provider_ref,loan_id) VALUES (?1,?2,?3)
         ON CONFLICT(account_id) DO UPDATE SET provider_ref=excluded.provider_ref, loan_id=excluded.loan_id",
        params![id,reference,req.loan_id])?;
    let saved = load(&tx, &id, &user.id)?;
    tx.commit()?;
    Ok(Json(saved))
}
