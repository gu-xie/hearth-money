//! Financial connections CRUD (secrets stored exclusively in `EncryptedSqlVault`),
//! connection health checks, and sync pipeline (`FinanceConnector` -> `reconcile` ->
//! deterministic `rules` -> `DecisionProvider` categorization).

use crate::auth::AuthUser;
use crate::categorize::{run_categorization_pipeline, CategorizeOptions};
use crate::db_helpers::row_to_connection;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use axum::extract::{Path, Query, State};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use chrono::{DateTime, Duration, Utc};
use hearth_connectors::plaid::{
    PlaidConfig, PlaidConnector, PlaidEnvironment, PlaidLinkTokenOptions,
};
use hearth_connectors::reconcile::{
    apply_reconciliation_to_db, merchant_similarity, ReconcileConfig,
};
use hearth_connectors::simplefin::{
    claim_setup_token, extract_trusted_last4_mask, SimpleFinConfig, SimpleFinConnector,
};
use hearth_connectors::teller::{TellerConfig, TellerConnector, DEFAULT_TELLER_BASE_URL};
use hearth_connectors::{
    AuditedHttpClient, ConnectorAccount, ConnectorHealth, ConnectorTransaction, FinanceConnector,
};
use hearth_core::config::SyncConfig;
use hearth_core::types::{
    AccountVisibility, Connection as HearthConnection, ConnectionStatus, ConnectorKind, UserRole,
};
use hearth_core::vault::SecretStore;
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use url::Url;
use uuid::Uuid;

const PLAID_BYO_CLIENT_ID_KEY: &str = "plaid.byo.client_id";
const PLAID_BYO_SECRET_KEY: &str = "plaid.byo.secret";
const PLAID_BYO_ENV_KEY: &str = "plaid.byo.environment";
const SYNC_SETTINGS_KEY: &str = "sync.settings";

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/connections", get(list_connections).post(create_connection))
        .route("/connections/sync-all", post(sync_all_connections))
        .route(
            "/connections/sync-settings",
            get(get_sync_settings).patch(update_sync_settings),
        )
        .route("/connections/simplefin/claim", post(claim_simplefin))
        .route(
            "/connections/plaid/config",
            get(get_plaid_config).put(update_plaid_config),
        )
        .route("/connections/plaid/link-token", post(create_plaid_link_token))
        .route("/connections/plaid/exchange", post(exchange_plaid_token))
        .route("/connections/{id}", delete(delete_connection))
        .route("/connections/{id}/purge-preview", get(connection_purge_preview))
        .route("/connections/links", get(list_all_connection_links))
        .route("/connections/{id}/links", get(list_connection_links))
        .route(
            "/connections/{id}/links/separate",
            post(separate_connection_link),
        )
        .route("/connections/{id}/health", get(connection_health))
        .route("/connections/{id}/sync", post(sync_single_connection))
        .route("/accounts/duplicates", get(list_duplicate_accounts))
        .route("/accounts/merge-duplicate", post(merge_duplicate_account))
}

async fn list_connections(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> ApiResult<Json<Vec<HearthConnection>>> {
    let db = state.lock_db()?;
    let mut stmt = if user.role == UserRole::Admin {
        db.conn().prepare(
            "SELECT id, owner_user_id, connector_kind, display_name, status,
                    last_sync_at, last_error, cursor_json, config_json, created_at, updated_at
             FROM connections ORDER BY created_at ASC",
        )?
    } else {
        db.conn().prepare(
            "SELECT id, owner_user_id, connector_kind, display_name, status,
                    last_sync_at, last_error, cursor_json, config_json, created_at, updated_at
             FROM connections WHERE owner_user_id = ?1 ORDER BY created_at ASC",
        )?
    };

    let rows = if user.role == UserRole::Admin {
        stmt.query_map([], row_to_connection)?
            .collect::<Result<Vec<_>, _>>()?
    } else {
        stmt.query_map([&user.id], row_to_connection)?
            .collect::<Result<Vec<_>, _>>()?
    };

    Ok(Json(rows))
}

#[derive(Debug, Deserialize)]
struct CreateConnectionRequest {
    connector_kind: ConnectorKind,
    display_name: String,
    /// Sensitive credentials (e.g. `access_url`, `access_token`, `cert_pem`, `key_pem`,
    /// `client_id`, `secret`) stored strictly in `EncryptedSqlVault`, never in `config_json`.
    credentials: Option<HashMap<String, String>>,
    /// Non-secret metadata (e.g. `environment`: `"sandbox"` | `"production"`).
    config: Option<serde_json::Value>,
    /// Optional vault generation & instance preconditions (captured before remote OAuth/Plaid
    /// exchange so a concurrent Reset Vault or vault replacement rejects stale provisioning with 409).
    expected_vault_generation: Option<u64>,
    expected_vault_instance_id: Option<String>,
}

async fn create_connection(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(req): Json<CreateConnectionRequest>,
) -> ApiResult<Json<HearthConnection>> {
    let display_name = req.display_name.trim().to_string();
    if display_name.is_empty() {
        return Err(ApiError::bad_request("display_name is required"));
    }

    let conn_id = format!("conn-{}", Uuid::new_v4());
    let mut secret_refs = serde_json::Map::new();
    let mut pending_secrets: Vec<(String, String)> = Vec::new();

    // Prepare credentials for atomic storage in EncryptedSqlVault alongside the connection row.
    if let Some(creds) = req.credentials {
        for (field, value) in creds {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                continue;
            }
            let vault_key = format!("connector.{conn_id}.{field}");
            pending_secrets.push((vault_key.clone(), trimmed.to_string()));
            secret_refs.insert(format!("{field}_key"), serde_json::Value::String(vault_key));
        }
    }

    let mut cfg_obj = req
        .config
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    // Never allow callers to inject arbitrary vault secret references or override upstream URLs.
    cfg_obj.remove("vault_keys");
    cfg_obj.remove("base_url_override");
    if !secret_refs.is_empty() {
        cfg_obj.insert("vault_keys".to_string(), serde_json::Value::Object(secret_refs));
    }
    let is_managed_plaid = cfg_obj
        .get("managed")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let expected_instance_id = req
        .expected_vault_instance_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if is_managed_plaid
        && (req.expected_vault_generation.is_none() || expected_instance_id.is_none())
    {
        return Err(ApiError::bad_request(
            "expected_vault_generation and expected_vault_instance_id are required for managed Plaid connections",
        ));
    }
    let config_json = serde_json::to_string(&cfg_obj)?;

    let now = Utc::now().to_rfc3339();
    let record = HearthConnection {
        id: conn_id,
        owner_user_id: user.id.clone(),
        connector_kind: req.connector_kind,
        display_name,
        status: ConnectionStatus::Healthy,
        last_sync_at: None,
        last_error: None,
        cursor_json: None,
        config_json,
        created_at: now.clone(),
        updated_at: now,
    };

    let mut db = state.lock_db()?;
    if let Some(expected_inst) = expected_instance_id {
        if state.vault_instance_id() != expected_inst {
            return Err(ApiError::conflict(
                "Target vault changed while connecting this bank feed. Please reconnect again.",
            ));
        }
    }
    if let Some(expected_gen) = req.expected_vault_generation {
        if state.vault_generation() != expected_gen {
            return Err(ApiError::conflict(
                "Vault was reset while connecting this bank feed. Please reconnect again.",
            ));
        }
    }
    let tx = db.conn_mut().transaction()?;
    tx.execute(
        "INSERT INTO connections (
            id, owner_user_id, connector_kind, display_name, status,
            last_sync_at, last_error, cursor_json, config_json, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL, NULL, ?6, ?7, ?8)",
        rusqlite::params![
            record.id,
            record.owner_user_id,
            record.connector_kind.as_str(),
            record.display_name,
            record.status.as_str(),
            record.config_json,
            record.created_at,
            record.updated_at,
        ],
    )?;
    for (vault_key, secret_val) in &pending_secrets {
        state.vault.set_in_tx(&tx, vault_key, secret_val)?;
    }
    tx.commit()?;

    Ok(Json(record))
}

#[derive(Debug, Deserialize, Default)]
struct DeleteConnectionQuery {
    #[serde(default)]
    purge: bool,
    preview_revision: Option<String>,
}

#[derive(Debug, Serialize)]
struct ConnectionPurgeAccountItem {
    id: String,
    name: String,
    transaction_count: i64,
}

#[derive(Debug, Serialize)]
struct ConnectionPurgePreviewResponse {
    connection_id: String,
    display_name: String,
    preview_revision: String,
    account_count: i64,
    transaction_count: i64,
    balance_count: i64,
    recurring_series_count: i64,
    linked_joint_account_count: i64,
    incoming_linked_feed_count: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    purge_blocked_reason: Option<String>,
    accounts: Vec<ConnectionPurgeAccountItem>,
}

fn compute_purge_preview_revision(
    conn: &rusqlite::Connection,
    connection_id: &str,
) -> ApiResult<String> {
    let mut acct_stmt = conn.prepare(
        "SELECT a.id, a.owner_user_id, a.visibility, a.updated_at
         FROM accounts a
         WHERE a.connection_id = ?1
         ORDER BY a.id ASC",
    )?;
    let accounts: Vec<(String, String, String, String)> = acct_stmt
        .query_map([connection_id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut tx_stmt = conn.prepare(
        "SELECT t.id, t.account_id, t.posted_date, t.amount_cents, t.updated_at
         FROM transactions t
         JOIN accounts a ON a.id = t.account_id
         WHERE a.connection_id = ?1
         ORDER BY t.id ASC",
    )?;
    let transactions: Vec<(String, String, String, i64, String)> = tx_stmt
        .query_map([connection_id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut bal_stmt = conn.prepare(
        "SELECT ab.id, ab.account_id, ab.as_of_date, ab.balance_cents, ab.source
         FROM account_balances ab
         JOIN accounts a ON a.id = ab.account_id
         WHERE a.connection_id = ?1
         ORDER BY ab.id ASC",
    )?;
    let balances: Vec<(String, String, String, i64, String)> = bal_stmt
        .query_map([connection_id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut link_stmt = conn.prepare(
        "SELECT external_id, account_id, action
         FROM connection_account_links
         WHERE connection_id = ?1
         ORDER BY external_id ASC",
    )?;
    let links: Vec<(String, Option<String>, String)> = link_stmt
        .query_map([connection_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<Result<Vec<_>, _>>()?;

    let mut incoming_link_stmt = conn.prepare(
        "SELECT l.connection_id, l.external_id, l.account_id, l.action, l.match_reason
         FROM connection_account_links l
         JOIN accounts a ON a.id = l.account_id
         WHERE a.connection_id = ?1 AND l.connection_id != ?1
         ORDER BY l.connection_id ASC, l.external_id ASC",
    )?;
    type IncomingLinkRevisionRow = (String, String, Option<String>, String, Option<String>);
    let incoming_links: Vec<IncomingLinkRevisionRow> = incoming_link_stmt
        .query_map([connection_id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut rec_stmt = conn.prepare(
        "SELECT r.id, r.account_id, r.updated_at
         FROM recurring_series r
         JOIN accounts a ON a.id = r.account_id
         WHERE a.connection_id = ?1
         ORDER BY r.id ASC",
    )?;
    let recurring_series: Vec<(String, Option<String>, String)> = rec_stmt
        .query_map([connection_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<Result<Vec<_>, _>>()?;

    let bytes = serde_json::to_vec(&(
        connection_id,
        accounts,
        transactions,
        balances,
        links,
        incoming_links,
        recurring_series,
    ))?;
    Ok(hex::encode(Sha256::digest(bytes)))
}

fn check_connection_purge_authorization(
    conn: &rusqlite::Connection,
    connection_id: &str,
    user: &hearth_core::types::User,
) -> ApiResult<Option<String>> {
    let has_other_private: bool = conn.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM accounts
            WHERE connection_id = ?1 AND visibility = 'private' AND owner_user_id != ?2
        )",
        rusqlite::params![connection_id, &user.id],
        |r| r.get(0),
    )?;
    if has_other_private {
        return Ok(Some(
            "This connection includes another household member's private accounts. Disconnect without purging instead."
                .to_string(),
        ));
    }
    if user.role != UserRole::Admin {
        let has_other_owner: bool = conn.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM accounts
                WHERE connection_id = ?1 AND owner_user_id != ?2
            )",
            rusqlite::params![connection_id, &user.id],
            |r| r.get(0),
        )?;
        if has_other_owner {
            return Ok(Some(
                "This connection includes accounts owned by another household member. Disconnect without purging instead."
                    .to_string(),
            ));
        }
    }
    Ok(None)
}

async fn connection_purge_preview(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
) -> ApiResult<Json<ConnectionPurgePreviewResponse>> {
    let existing = load_connection_by_id(&state, &id)?;
    ensure_connection_access(&existing, &user)?;

    let db = state.lock_db()?;
    let conn = db.conn();
    let purge_blocked_reason = check_connection_purge_authorization(conn, &id, &user)?;
    let preview_revision = compute_purge_preview_revision(conn, &id)?;
    let mut acct_stmt = conn.prepare(
        "SELECT a.id, a.name,
                (SELECT COUNT(*) FROM transactions t WHERE t.account_id = a.id) AS tx_count
         FROM accounts a
         WHERE a.connection_id = ?1 AND (a.visibility = 'shared' OR a.owner_user_id = ?2)
         ORDER BY a.name ASC",
    )?;
    let accounts = acct_stmt
        .query_map(rusqlite::params![&id, &user.id], |r| {
            Ok(ConnectionPurgeAccountItem {
                id: r.get(0)?,
                name: r.get(1)?,
                transaction_count: r.get(2)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let account_count = accounts.len() as i64;
    let transaction_count: i64 = accounts.iter().map(|a| a.transaction_count).sum();
    let balance_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM account_balances ab
         JOIN accounts a ON a.id = ab.account_id
         WHERE a.connection_id = ?1 AND (a.visibility = 'shared' OR a.owner_user_id = ?2)",
        rusqlite::params![&id, &user.id],
        |r| r.get(0),
    )?;
    let recurring_series_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM recurring_series r
         JOIN accounts a ON a.id = r.account_id
         WHERE a.connection_id = ?1 AND (a.visibility = 'shared' OR a.owner_user_id = ?2)",
        rusqlite::params![&id, &user.id],
        |r| r.get(0),
    )?;
    let linked_joint_account_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM connection_account_links l
         JOIN accounts a ON a.id = l.account_id
         WHERE l.connection_id = ?1 AND l.action = 'linked'
           AND a.is_hidden = 0
           AND (a.visibility = 'shared' OR a.owner_user_id = ?2)",
        rusqlite::params![&id, &user.id],
        |r| r.get(0),
    )?;
    let incoming_linked_feed_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM connection_account_links l
         JOIN accounts a ON a.id = l.account_id
         WHERE a.connection_id = ?1 AND l.connection_id != ?1
           AND l.action = 'linked'
           AND (a.visibility = 'shared' OR a.owner_user_id = ?2)",
        rusqlite::params![&id, &user.id],
        |r| r.get(0),
    )?;

    Ok(Json(ConnectionPurgePreviewResponse {
        connection_id: existing.id,
        display_name: existing.display_name,
        preview_revision,
        account_count,
        transaction_count,
        balance_count,
        recurring_series_count,
        linked_joint_account_count,
        incoming_linked_feed_count,
        purge_blocked_reason,
        accounts,
    }))
}

#[derive(Debug, Serialize)]
struct ConnectionAccountLinkInfo {
    connection_id: String,
    external_id: String,
    action: String,
    match_reason: Option<String>,
    source_name: Option<String>,
    source_institution: Option<String>,
    source_mask: Option<String>,
    account_id: Option<String>,
    linked_account_name: Option<String>,
    linked_account_institution: Option<String>,
    linked_account_mask: Option<String>,
    updated_at: String,
}

async fn list_all_connection_links(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> ApiResult<Json<Vec<ConnectionAccountLinkInfo>>> {
    let db = state.lock_db()?;
    let is_admin = i32::from(user.role == UserRole::Admin);
    // Enforce both connection access (admin or owner) and exact account-level visibility
    // matching `list_connection_links` in a single query across all connections.
    let mut stmt = db.conn().prepare_cached(
        "SELECT l.connection_id, l.external_id, l.action, l.match_reason,
                l.source_name, l.source_institution, l.source_mask,
                a.id, a.name, a.institution_name, a.mask,
                l.updated_at
         FROM connection_account_links l
         JOIN connections c ON c.id = l.connection_id
         LEFT JOIN accounts a ON a.id = l.account_id
         LEFT JOIN accounts mat ON mat.connection_id = l.connection_id AND mat.external_id = l.external_id
         WHERE (?1 = 1 OR c.owner_user_id = ?2)
           AND (a.id IS NULL OR a.visibility = 'shared' OR a.owner_user_id = ?2)
           AND (mat.id IS NULL OR mat.visibility = 'shared' OR mat.owner_user_id = ?2)
           AND NOT (l.match_reason IN ('user_separated_private', 'retained_private') AND c.owner_user_id != ?2)
         ORDER BY l.updated_at DESC",
    )?;
    let links = stmt
        .query_map(rusqlite::params![is_admin, &user.id], |r| {
            Ok(ConnectionAccountLinkInfo {
                connection_id: r.get(0)?,
                external_id: r.get(1)?,
                action: r.get(2)?,
                match_reason: r.get(3)?,
                source_name: r.get(4)?,
                source_institution: r.get(5)?,
                source_mask: r.get(6)?,
                account_id: r.get(7)?,
                linked_account_name: r.get(8)?,
                linked_account_institution: r.get(9)?,
                linked_account_mask: r.get(10)?,
                updated_at: r.get(11)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Json(links))
}

async fn list_connection_links(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
) -> ApiResult<Json<Vec<ConnectionAccountLinkInfo>>> {
    let existing = load_connection_by_id(&state, &id)?;
    ensure_connection_access(&existing, &user)?;

    let db = state.lock_db()?;
    // Enforce account-level visibility for BOTH linked target accounts (`a`) AND any
    // account later materialized from a detached `separate` link (`mat`) so source
    // names/masks/external IDs of private accounts are never disclosed to admins or other members.
    let mut stmt = db.conn().prepare(
        "SELECT l.connection_id, l.external_id, l.action, l.match_reason,
                l.source_name, l.source_institution, l.source_mask,
                a.id, a.name, a.institution_name, a.mask,
                l.updated_at
         FROM connection_account_links l
         JOIN connections c ON c.id = l.connection_id
         LEFT JOIN accounts a ON a.id = l.account_id
         LEFT JOIN accounts mat ON mat.connection_id = l.connection_id AND mat.external_id = l.external_id
         WHERE l.connection_id = ?1
           AND (a.id IS NULL OR a.visibility = 'shared' OR a.owner_user_id = ?2)
           AND (mat.id IS NULL OR mat.visibility = 'shared' OR mat.owner_user_id = ?2)
           AND NOT (l.match_reason IN ('user_separated_private', 'retained_private') AND c.owner_user_id != ?2)
         ORDER BY l.updated_at DESC",
    )?;
    let links = stmt
        .query_map(rusqlite::params![&id, &user.id], |r| {
            Ok(ConnectionAccountLinkInfo {
                connection_id: r.get(0)?,
                external_id: r.get(1)?,
                action: r.get(2)?,
                match_reason: r.get(3)?,
                source_name: r.get(4)?,
                source_institution: r.get(5)?,
                source_mask: r.get(6)?,
                account_id: r.get(7)?,
                linked_account_name: r.get(8)?,
                linked_account_institution: r.get(9)?,
                linked_account_mask: r.get(10)?,
                updated_at: r.get(11)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Json(links))
}

#[derive(Debug, Deserialize)]
struct SeparateLinkRequest {
    external_id: String,
}

async fn separate_connection_link(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
    Json(req): Json<SeparateLinkRequest>,
) -> ApiResult<Json<serde_json::Value>> {
    let existing = load_connection_by_id(&state, &id)?;
    ensure_connection_access(&existing, &user)?;

    let ext_id = req.external_id.trim();
    if ext_id.is_empty() {
        return Err(ApiError::bad_request("external_id is required"));
    }

    let now = Utc::now().to_rfc3339();
    let updated = {
        let mut db = state.lock_db()?;
        let tx = db.conn_mut().transaction()?;
        struct SeparateTargetMeta {
            prev_reason: Option<String>,
            target_vis: Option<String>,
            target_owner: Option<String>,
            mat_vis: Option<String>,
            mat_owner: Option<String>,
        }
        let target: Option<SeparateTargetMeta> = tx
            .query_row(
                "SELECT l.match_reason, a.visibility, a.owner_user_id, mat.visibility, mat.owner_user_id
                 FROM connection_account_links l
                 LEFT JOIN accounts a ON a.id = l.account_id
                 LEFT JOIN accounts mat ON mat.connection_id = l.connection_id AND mat.external_id = l.external_id
                 WHERE l.connection_id = ?1 AND l.external_id = ?2",
                rusqlite::params![&id, ext_id],
                |r| {
                    Ok(SeparateTargetMeta {
                        prev_reason: r.get(0)?,
                        target_vis: r.get(1)?,
                        target_owner: r.get(2)?,
                        mat_vis: r.get(3)?,
                        mat_owner: r.get(4)?,
                    })
                },
            )
            .optional()?;
        let Some(SeparateTargetMeta {
            prev_reason,
            target_vis,
            target_owner,
            mat_vis,
            mat_owner,
        }) = target
        else {
            return Err(ApiError::not_found(format!(
                "linked account '{ext_id}' not found on connection '{id}'"
            )));
        };
        if (target_vis.as_deref() == Some("private") && target_owner.as_deref() != Some(user.id.as_str()))
            || (mat_vis.as_deref() == Some("private") && mat_owner.as_deref() != Some(user.id.as_str()))
        {
            return Err(ApiError::forbidden(
                "Cannot separate a link to another household member's private account.",
            ));
        }
        let prev_is_private = matches!(
            prev_reason.as_deref(),
            Some("user_separated_private") | Some("retained_private")
        );
        if prev_is_private && existing.owner_user_id != user.id {
            return Err(ApiError::forbidden(
                "Cannot modify another household member's private link.",
            ));
        }
        let next_reason = if target_vis.as_deref() == Some("private")
            || mat_vis.as_deref() == Some("private")
            || prev_is_private
        {
            "user_separated_private"
        } else {
            "user_separated"
        };
        if next_reason == "user_separated_private" {
            // H136/M57: Preserve this link's own historical provider aliases on the separated
            // privacy marker before removing them from the former primary account.
            tx.execute(
                "INSERT OR IGNORE INTO privacy_marker_aliases (connection_id, external_id, alias_name)
                 SELECT source_connection_id, source_external_id, alias_name
                 FROM account_provider_aliases
                 WHERE source_connection_id = ?1 AND source_external_id = ?2",
                rusqlite::params![&id, ext_id],
            )?;
        }
        // M57: Remove secondary-link aliases from the former primary so materializing the
        // separated secondary account never creates permanent statement-import ambiguity.
        tx.execute(
            "DELETE FROM account_provider_aliases
             WHERE source_connection_id = ?1 AND source_external_id = ?2",
            rusqlite::params![&id, ext_id],
        )?;
        let n = tx.execute(
            "UPDATE connection_account_links
             SET action = 'separate', account_id = NULL, match_reason = ?1, updated_at = ?2
             WHERE connection_id = ?3 AND external_id = ?4",
            rusqlite::params![next_reason, &now, &id, ext_id],
        )?;
        if n > 0 {
            // Reset sync cursor so the next sync performs a full lookback/backfill window
            // and recovers historical transactions for the newly separated account.
            tx.execute(
                "UPDATE connections SET cursor_json = NULL, updated_at = ?1 WHERE id = ?2",
                rusqlite::params![&now, &id],
            )?;
        }
        tx.commit()?;
        n
    };
    if updated == 0 {
        return Err(ApiError::not_found(format!(
            "linked account '{ext_id}' not found on connection '{id}'"
        )));
    }
    Ok(Json(serde_json::json!({
        "separated": true,
        "connection_id": id,
        "external_id": ext_id,
    })))
}

async fn delete_connection(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
    Query(query): Query<DeleteConnectionQuery>,
) -> ApiResult<Json<serde_json::Value>> {
    let existing = load_connection_by_id(&state, &id)?;
    ensure_connection_access(&existing, &user)?;

    let (purged_accounts, purged_transactions, purged_balances) = if query.purge {
        let Some(expected_rev) = query
            .preview_revision
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return Err(ApiError::bad_request(
                "preview_revision is required when purge=true; fetch /purge-preview first",
            ));
        };
        let mut db = state.lock_db()?;
        let tx = db.conn_mut().transaction()?;

        // Enforce account-level deletion authorization (owner or admin for shared accounts;
        // owner-only for private accounts) so promoted/reattached accounts can never be
        // purged by an unauthorized member.
        if let Some(reason) = check_connection_purge_authorization(&tx, &id, &user)? {
            return Err(ApiError::forbidden(reason));
        }

        // Verify the connection's affected accounts and counts have not changed since preview.
        let current_rev = compute_purge_preview_revision(&tx, &id)?;
        if current_rev != expected_rev {
            return Err(ApiError::conflict(
                "Connection accounts changed since the purge preview was generated. Refresh the preview before confirming.",
            ));
        }

        let purged_accounts: i64 = tx.query_row(
            "SELECT COUNT(*) FROM accounts WHERE connection_id = ?1",
            [&id],
            |r| r.get(0),
        )?;
        let purged_transactions: i64 = tx.query_row(
            "SELECT COUNT(*) FROM transactions t
             JOIN accounts a ON a.id = t.account_id
             WHERE a.connection_id = ?1",
            [&id],
            |r| r.get(0),
        )?;
        let purged_balances: i64 = tx.query_row(
            "SELECT COUNT(*) FROM account_balances ab
             JOIN accounts a ON a.id = ab.account_id
             WHERE a.connection_id = ?1",
            [&id],
            |r| r.get(0),
        )?;

        let now = Utc::now().to_rfc3339();
        // Invalidate pending undo records targeting accounts/transactions being permanently purged.
        tx.execute(
            "UPDATE op_log
             SET undone_at = ?1
             WHERE undone_at IS NULL
               AND (
                   (entity_type = 'account' AND entity_id IN (SELECT id FROM accounts WHERE connection_id = ?2))
                   OR (entity_type = 'transaction' AND entity_id IN (
                       SELECT t.id FROM transactions t
                       JOIN accounts a ON a.id = t.account_id
                       WHERE a.connection_id = ?2
                   ))
               )",
            rusqlite::params![&now, &id],
        )?;

        // Delete recurring series tied to purged accounts so private recurring items never
        // degrade into account_id=NULL household-visible entries.
        tx.execute(
            "DELETE FROM recurring_series
             WHERE account_id IN (SELECT id FROM accounts WHERE connection_id = ?1)",
            [&id],
        )?;

        // Clear self-referencing and cross-account transfer/split pointers before cascading account deletion.
        tx.execute(
            "UPDATE transactions
             SET transfer_pair_id = NULL
             WHERE transfer_pair_id IN (
                 SELECT t.id FROM transactions t
                 JOIN accounts a ON a.id = t.account_id
                 WHERE a.connection_id = ?1
             )",
            [&id],
        )?;
        tx.execute(
            "UPDATE transactions
             SET transfer_pair_id = NULL, parent_transaction_id = NULL
             WHERE account_id IN (SELECT id FROM accounts WHERE connection_id = ?1)",
            [&id],
        )?;

        // Reset sync cursors on other connections whose deduplication links point to
        // accounts being purged so they can backfill cleanly if re-synced later.
        tx.execute(
            "UPDATE connections
             SET cursor_json = NULL, updated_at = ?1
             WHERE id != ?2
               AND id IN (
                   SELECT l.connection_id
                   FROM connection_account_links l
                   JOIN accounts a ON a.id = l.account_id
                   WHERE a.connection_id = ?2 AND l.action = 'linked'
               )",
            rusqlite::params![&now, &id],
        )?;
        // H136: Copy historical provider aliases of purged Private accounts onto surviving
        // same-owner secondary markers before ON DELETE CASCADE removes them.
        tx.execute(
            "INSERT OR IGNORE INTO privacy_marker_aliases (connection_id, external_id, alias_name)
             SELECT l.connection_id, l.external_id, apa.alias_name
             FROM connection_account_links l
             JOIN accounts a ON a.id = l.account_id
             JOIN connections c ON c.id = l.connection_id
             JOIN account_provider_aliases apa ON apa.account_id = a.id
             WHERE l.action = 'linked'
               AND l.connection_id != ?1
               AND a.connection_id = ?1
               AND a.visibility = 'private'
               AND c.owner_user_id = a.owner_user_id",
            [&id],
        )?;
        // Preserve detached `retained_private` markers on surviving same-owner connections BEFORE
        // ON DELETE CASCADE deletes the purged private accounts, so a subsequent sync of the
        // surviving feed never resurrects private history as Shared while still allowing re-linking.
        tx.execute(
            "UPDATE connection_account_links
             SET action = 'separate', account_id = NULL,
                 match_reason = 'retained_private', updated_at = ?1
             WHERE action = 'linked'
               AND connection_id != ?2
               AND EXISTS (
                   SELECT 1 FROM accounts a
                   JOIN connections c ON c.id = connection_account_links.connection_id
                   WHERE a.id = connection_account_links.account_id
                     AND a.connection_id = ?2
                     AND a.visibility = 'private'
                     AND c.owner_user_id = a.owner_user_id
               )",
            rusqlite::params![&now, &id],
        )?;

        tx.execute("DELETE FROM accounts WHERE connection_id = ?1", [&id])?;
        tx.execute("DELETE FROM connections WHERE id = ?1", [&id])?;
        tx.execute(
            "DELETE FROM secrets WHERE key LIKE ?1",
            [format!("connector.{id}.%")],
        )?;
        tx.commit()?;
        (purged_accounts, purged_transactions, purged_balances)
    } else {
        let mut db = state.lock_db()?;
        let tx = db.conn_mut().transaction()?;

        // If any joint account on this connection has a secondary linked feed on another
        // connection whose owner is authorized to access the account, promote that secondary
        // feed and reset its sync cursor so it backfills smoothly with zero lost history.
        let mut acct_stmt = tx.prepare(
            "SELECT id, visibility, owner_user_id FROM accounts WHERE connection_id = ?1",
        )?;
        let accts: Vec<(String, String, String)> = acct_stmt
            .query_map([&id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        drop(acct_stmt);

        let now = Utc::now().to_rfc3339();
        for (acct_id, visibility, owner_user_id) in accts {
            // H38: Clear old provider-scoped transaction external_ids whenever an account leaves
            // this connection (via promotion or detachment) so a promoted or later-reattached
            // feed can never match unrelated historical purchases by colliding external_id.
            tx.execute(
                "UPDATE transactions SET external_id = NULL, updated_at = ?1
                 WHERE account_id = ?2 AND external_id IS NOT NULL",
                rusqlite::params![&now, &acct_id],
            )?;
            type PromotedSecondary = (String, String, Option<String>, Option<String>, Option<String>);
            let secondary: Option<PromotedSecondary> = tx
                .query_row(
                    "SELECT l.connection_id, l.external_id, l.source_name, l.source_institution, l.source_mask
                     FROM connection_account_links l
                     JOIN connections c ON c.id = l.connection_id
                     WHERE l.account_id = ?1 AND l.action = 'linked' AND l.connection_id != ?2
                       AND (?3 = 'shared' OR c.owner_user_id = ?4)
                       AND NOT EXISTS (
                           SELECT 1 FROM accounts existing
                           WHERE existing.connection_id = l.connection_id
                             AND existing.external_id = l.external_id
                       )
                     ORDER BY CASE WHEN c.status = 'healthy' THEN 0 ELSE 1 END, l.created_at ASC
                     LIMIT 1",
                    rusqlite::params![&acct_id, &id, &visibility, &owner_user_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
                )
                .optional()?;
            if let Some((sec_conn_id, sec_ext_id, sec_src_name, sec_src_inst, sec_src_mask)) =
                secondary
            {
                // H61: Atomically transfer the promoted secondary feed's provider identity
                // (provider_name, institution_name, mask) onto the account while preserving
                // its display `name` (including any custom nickname), so external-ID rotation
                // on the promoted feed retains matching privacy evidence.
                let has_sec_meta = sec_src_name
                    .as_deref()
                    .is_some_and(|s| !s.trim().is_empty())
                    || sec_src_mask
                        .as_deref()
                        .is_some_and(|s| !s.trim().is_empty());
                let sec_extracted_mask = extract_last4_mask(
                    sec_src_mask.as_deref(),
                    sec_src_name.as_deref().unwrap_or(""),
                );
                tx.execute(
                    "UPDATE accounts
                     SET connection_id = ?1,
                         external_id = ?2,
                         provider_name = COALESCE(NULLIF(TRIM(?3), ''), provider_name),
                         institution_name = COALESCE(NULLIF(TRIM(?4), ''), institution_name),
                         mask = CASE WHEN ?5 THEN ?6 ELSE mask END,
                         updated_at = ?7
                     WHERE id = ?8",
                    rusqlite::params![
                        &sec_conn_id,
                        &sec_ext_id,
                        &sec_src_name,
                        &sec_src_inst,
                        has_sec_meta,
                        &sec_extracted_mask,
                        &now,
                        &acct_id,
                    ],
                )?;
                // Preserve any historical aliases saved on a privacy marker before deleting the link row.
                tx.execute(
                    "INSERT OR IGNORE INTO account_provider_aliases
                        (account_id, alias_name, source_connection_id, source_external_id)
                     SELECT ?1, alias_name, '', ''
                     FROM privacy_marker_aliases
                     WHERE connection_id = ?2 AND external_id = ?3",
                    rusqlite::params![&acct_id, &sec_conn_id, &sec_ext_id],
                )?;
                tx.execute(
                    "DELETE FROM connection_account_links
                     WHERE connection_id = ?1 AND (external_id = ?2 OR account_id = ?3)",
                    rusqlite::params![&sec_conn_id, &sec_ext_id, &acct_id],
                )?;
                tx.execute(
                    "UPDATE connections SET cursor_json = NULL, updated_at = ?1 WHERE id = ?2",
                    rusqlite::params![&now, &sec_conn_id],
                )?;
            }
        }

        tx.execute("DELETE FROM connections WHERE id = ?1", [&id])?;
        tx.execute(
            "DELETE FROM secrets WHERE key LIKE ?1",
            [format!("connector.{id}.%")],
        )?;
        tx.commit()?;
        (0, 0, 0)
    };

    Ok(Json(serde_json::json!({
        "deleted": true,
        "purged": query.purge,
        "id": id,
        "purged_accounts": purged_accounts,
        "purged_transactions": purged_transactions,
        "purged_balances": purged_balances,
    })))
}

fn parse_connection_config(record: &HearthConnection) -> serde_json::Value {
    serde_json::from_str::<serde_json::Value>(&record.config_json)
        .unwrap_or_else(|_| serde_json::json!({}))
}

fn validate_redirect_uri(raw: Option<&str>) -> ApiResult<Option<String>> {
    let Some(value) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let parsed = Url::parse(value)
        .map_err(|_| ApiError::bad_request("invalid redirect_uri: must be a valid URL"))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(ApiError::bad_request(
            "invalid redirect_uri: credentials in URL are not allowed",
        ));
    }
    let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
    let is_local = host == "localhost" || host == "127.0.0.1";
    if parsed.scheme() != "https" && !(parsed.scheme() == "http" && is_local) {
        return Err(ApiError::bad_request(
            "invalid redirect_uri: must use https (or http://localhost)",
        ));
    }
    Ok(Some(value.to_string()))
}

fn sanitize_institution_id(raw: Option<&str>) -> Option<String> {
    let trimmed = raw.map(str::trim).filter(|s| !s.is_empty())?;
    if trimmed.len() <= 64
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        Some(trimmed.to_string())
    } else {
        None
    }
}

fn build_plaid_connector_for_record(
    state: &AppState,
    record: &HearthConnection,
) -> ApiResult<(PlaidConnector, bool, PlaidEnvironment)> {
    let local_only = state.local_only_mode();
    let secrets: Arc<dyn SecretStore> = Arc::clone(&state.vault) as Arc<dyn SecretStore>;
    let audit_db = Some(Arc::clone(&state.db));

    let cfg_json = parse_connection_config(record);
    let managed = cfg_json
        .get("managed")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let environment = cfg_json
        .get("environment")
        .and_then(|v| v.as_str())
        .map(PlaidEnvironment::from_str_lossy)
        .unwrap_or(PlaidEnvironment::Production);
    let institution_name = cfg_json
        .get("institution_name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| Some(record.display_name.clone()));

    // Strictly allowlist vault key names so a connection can never read another
    // connection's access_token or unrelated secrets from EncryptedSqlVault.
    let vault_keys = cfg_json.get("vault_keys").and_then(|v| v.as_object());
    let own_access_token_key = format!("connector.{}.access_token", record.id);
    let own_client_id_key = format!("connector.{}.client_id", record.id);
    let own_secret_key = format!("connector.{}.secret", record.id);
    let requested_client_id = vault_keys
        .and_then(|m| m.get("client_id_key"))
        .and_then(|v| v.as_str())
        .map(str::trim);
    let client_id_secret_key = if requested_client_id == Some(PLAID_BYO_CLIENT_ID_KEY) {
        PLAID_BYO_CLIENT_ID_KEY.to_string()
    } else {
        own_client_id_key
    };
    let requested_secret = vault_keys
        .and_then(|m| m.get("secret_key"))
        .and_then(|v| v.as_str())
        .map(str::trim);
    let secret_key = if requested_secret == Some(PLAID_BYO_SECRET_KEY) {
        PLAID_BYO_SECRET_KEY.to_string()
    } else {
        own_secret_key
    };

    let http = AuditedHttpClient::new(format!("plaid-{}", record.id), local_only, audit_db)?;

    if managed {
        let relay = state.cloud_relay.as_ref().ok_or_else(|| {
            ApiError::bad_request(
                "Managed Plaid requires a paired Privacy Vault running in cloud relay mode",
            )
        })?;
        let proxy_base = format!("{}/api/v1/plaid-vault", relay.base_url.trim_end_matches('/'));
        let cfg = PlaidConfig {
            environment,
            base_url_override: Some(proxy_base),
            client_id_secret_key: String::new(),
            secret_key: String::new(),
            access_token_secret_key: own_access_token_key,
            institution_name,
            managed_proxy: true,
        };
        let connector = PlaidConnector::new(cfg, secrets, http)
            .with_bearer_token(relay.vault_token.as_str().to_string());
        return Ok((connector, true, environment));
    }

    let cfg = PlaidConfig {
        environment,
        base_url_override: None,
        client_id_secret_key,
        secret_key,
        access_token_secret_key: own_access_token_key,
        institution_name,
        managed_proxy: false,
    };
    Ok((PlaidConnector::new(cfg, secrets, http), false, environment))
}

fn build_connector_for_record(
    state: &AppState,
    record: &HearthConnection,
) -> ApiResult<Arc<dyn FinanceConnector>> {
    if state.demo_mode {
        let mocks = state
            .demo_mocks
            .read()
            .map_err(|_| ApiError::internal("mock connectors lock poisoned"))?;
        return match record.connector_kind {
            ConnectorKind::Simplefin => {
                Ok(Arc::clone(&mocks.simplefin) as Arc<dyn FinanceConnector>)
            }
            ConnectorKind::Teller => Ok(Arc::clone(&mocks.teller) as Arc<dyn FinanceConnector>),
            ConnectorKind::Plaid => Ok(Arc::clone(&mocks.plaid) as Arc<dyn FinanceConnector>),
            ConnectorKind::Manual | ConnectorKind::Import => Err(ApiError::bad_request(
                "manual/import connections do not support remote sync",
            )),
        };
    }

    let local_only = state.local_only_mode();
    let lookback_days = state
        .config
        .read()
        .map(|c| i64::from(c.sync.lookback_days.max(1)))
        .unwrap_or(30);
    let secrets: Arc<dyn SecretStore> = Arc::clone(&state.vault) as Arc<dyn SecretStore>;
    let audit_db = Some(Arc::clone(&state.db));

    match record.connector_kind {
        ConnectorKind::Simplefin => {
            let cfg = SimpleFinConfig {
                access_url_secret_key: format!("connector.{}.access_url", record.id),
                default_lookback_days: lookback_days,
            };
            let http = AuditedHttpClient::new(
                format!("simplefin-{}", record.id),
                local_only,
                audit_db,
            )?;
            Ok(Arc::new(SimpleFinConnector::new(cfg, secrets, http)))
        }
        ConnectorKind::Teller => {
            let cfg = TellerConfig {
                provider_id: format!("teller-{}", record.id),
                base_url: DEFAULT_TELLER_BASE_URL.to_string(),
                access_token_secret_key: format!("connector.{}.access_token", record.id),
                cert_secret_key: format!("connector.{}.cert_pem", record.id),
                key_secret_key: format!("connector.{}.key_pem", record.id),
            };
            Ok(Arc::new(TellerConnector::new(
                cfg, secrets, local_only, audit_db,
            )))
        }
        ConnectorKind::Plaid => {
            let (connector, _, _) = build_plaid_connector_for_record(state, record)?;
            Ok(Arc::new(connector))
        }
        ConnectorKind::Manual | ConnectorKind::Import => Err(ApiError::bad_request(
            "manual/import connections do not support remote sync",
        )),
    }
}

fn load_connection_by_id(state: &AppState, id: &str) -> ApiResult<HearthConnection> {
    let db = state.lock_db()?;
    db.conn()
        .query_row(
            "SELECT id, owner_user_id, connector_kind, display_name, status,
                    last_sync_at, last_error, cursor_json, config_json, created_at, updated_at
             FROM connections WHERE id = ?1",
            [id],
            row_to_connection,
        )
        .optional()?
        .ok_or_else(|| ApiError::not_found(format!("connection '{id}' not found")))
}

fn ensure_connection_access(
    record: &HearthConnection,
    user: &hearth_core::types::User,
) -> ApiResult<()> {
    if record.owner_user_id != user.id && user.role != UserRole::Admin {
        return Err(ApiError::forbidden(
            "only the connection owner or an admin can access this connection",
        ));
    }
    Ok(())
}

async fn connection_health(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
) -> ApiResult<Json<ConnectorHealth>> {
    let record = load_connection_by_id(&state, &id)?;
    ensure_connection_access(&record, &user)?;

    let connector = build_connector_for_record(&state, &record)?;
    let health = match connector.health_check().await {
        Ok(h) => h,
        Err(err) => ConnectorHealth {
            status: err.to_connection_status(),
            message: Some(err.to_string()),
            latency_ms: 0,
        },
    };

    {
        let db = state.lock_db()?;
        let now = Utc::now().to_rfc3339();
        let last_err = if health.status == ConnectionStatus::Healthy {
            None
        } else {
            health.message.clone()
        };
        db.conn().execute(
            "UPDATE connections SET status = ?1, last_error = ?2, updated_at = ?3 WHERE id = ?4",
            rusqlite::params![health.status.as_str(), last_err, now, id],
        )?;
    }

    Ok(Json(health))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeduplicatedAccountInfo {
    pub external_id: String,
    pub source_name: String,
    pub linked_account_id: String,
    pub linked_account_name: String,
    pub match_reason: String,
}

#[derive(Debug, Default, Serialize)]
pub struct SyncResult {
    pub added: usize,
    pub promoted_pending: usize,
    pub updated_accounts: usize,
    #[serde(default)]
    pub deduplicated_accounts: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deduplicated_details: Vec<DeduplicatedAccountInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<String>,
    pub synced_connections: usize,
    pub failed: usize,
    pub skipped_local_only: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

fn is_stop_or_charter_token(tok: &str) -> bool {
    matches!(
        tok,
        "bank"
            | "na"
            | "n"
            | "a"
            | "llc"
            | "inc"
            | "corp"
            | "co"
            | "ltd"
            | "association"
            | "usa"
            | "us"
            | "the"
            | "of"
            | "fcu"
            | "fsb"
            | "cu"
    )
}

fn is_specific_institution_key(norm: &str) -> bool {
    if norm.is_empty() {
        return false;
    }
    norm.split_whitespace()
        .any(|t| !is_generic_institution_token(t) && !is_stop_or_charter_token(t))
}

/// Strips parenthetical qualifiers like `(Login with App Password)` ONLY when the
/// parenthetical contains no charter-class tokens (`bank`, `cu`, `fcu`, `fsb`, `credit`, `union`)
/// and the text remaining outside parentheses still identifies a specific non-generic institution.
fn strip_institution_parentheticals(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut inside = String::new();
    let mut depth = 0usize;
    let mut saw_paren = false;
    for ch in raw.chars() {
        match ch {
            '(' => {
                saw_paren = true;
                depth += 1;
            }
            ')' => {
                if depth > 0 {
                    depth = depth.saturating_sub(1);
                    if depth == 0 {
                        inside.push(' ');
                    }
                }
            }
            _ if depth == 0 => out.push(ch),
            _ => inside.push(ch),
        }
    }
    if !saw_paren {
        return raw.trim().to_string();
    }
    let inside_has_charter = inside
        .to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .any(|tok| matches!(tok, "bank" | "cu" | "fcu" | "fsb" | "credit" | "union"));
    if inside_has_charter {
        return raw.trim().to_string();
    }
    let trimmed = out.trim();
    // Check that the outside text (after optional trailing ` - <Member>` strip) still names a
    // specific non-generic institution so `First National Bank (Omaha)` vs `(Texas)` never collapse.
    let outside_prefix = [" - ", " – ", " — "]
        .iter()
        .find_map(|d| trimmed.rsplit_once(d).map(|(p, _)| p))
        .unwrap_or(trimmed);
    if is_specific_institution_key(&normalize_institution_key_core(outside_prefix)) {
        trimmed.to_string()
    } else {
        raw.trim().to_string()
    }
}

fn normalize_institution_key_core(raw: &str) -> String {
    let lower = raw.to_lowercase();
    let cleaned: String = lower
        .chars()
        .map(|c| if c.is_alphanumeric() { c } else { ' ' })
        .collect();
    let all_tokens: Vec<&str> = cleaned.split_whitespace().collect();
    let all_joined = all_tokens.join(" ");
    match all_joined.as_str() {
        // H91/H95: Exclude synthetic display fallback placeholders from institution identity so
        // unrelated feeds with missing org/institution metadata never falsely auto-deduplicate.
        ""
        | "simplefin"
        | "simplefin bridge"
        | "simplefin connection"
        | "simplefin institution"
        | "plaid"
        | "plaid bank"
        | "plaid bank connection"
        | "plaid connection"
        | "plaid institution"
        | "teller"
        | "teller bank"
        | "teller bank connection"
        | "teller connection"
        | "teller institution"
        | "bank connection"
        | "unknown"
        | "unknown bank"
        | "unknown institution"
        | "institution"
        | "imported"
        | "qif import"
        | "manual" => return String::new(),
        "us bank" | "u s bank" | "usbank" | "us bank na" | "u s bank na" | "usbank com" => {
            return "usbank".to_string();
        }
        "bank of america" | "bankofamerica" | "bofa" | "bankofamerica com" => {
            return "bofa".to_string();
        }
        _ => {}
    }
    // H101/H105/H112: Only strip leading `www.` and trailing DNS TLDs when the input is
    // actually domain-shaped (contains `.` and no whitespace, e.g. `bankofamerica.com`,
    // `firstnationalbank.com`), so ordinary credit-union names like `First CU` are never
    // truncated to `first`.
    let raw_trimmed = raw.trim();
    let looks_like_domain =
        raw_trimmed.contains('.') && !raw_trimmed.chars().any(char::is_whitespace);
    let mut domain_trimmed: &[&str] = &all_tokens;
    if looks_like_domain {
        if domain_trimmed.len() > 1 && domain_trimmed[0] == "www" {
            domain_trimmed = &domain_trimmed[1..];
        }
        if domain_trimmed.len() > 1
            && matches!(
                *domain_trimmed.last().unwrap_or(&""),
                "com" | "org" | "net" | "io" | "co" | "edu" | "gov" | "cu" | "bank"
            )
        {
            domain_trimmed = &domain_trimmed[..domain_trimmed.len() - 1];
        }
    }
    let tokens: Vec<&str> = domain_trimmed
        .iter()
        .copied()
        .filter(|t| {
            // H128: Keep charter-class tokens (`fcu`, `fsb`, `cu`, `credit`, `union`) intact so
            // unrelated banks and credit unions (`Springfield Bank` vs `Springfield FCU`) never
            // normalize to the same key.
            !matches!(
                *t,
                "bank"
                    | "na"
                    | "n"
                    | "a"
                    | "llc"
                    | "inc"
                    | "corp"
                    | "co"
                    | "ltd"
                    | "association"
                    | "usa"
                    | "us"
                    | "the"
                    | "of"
            )
        })
        .collect();
    let joined = if tokens.is_empty() {
        domain_trimmed.join(" ")
    } else {
        tokens.join(" ")
    };
    match joined.as_str() {
        "jpmorgan chase" | "jp morgan chase" | "jpmorgan" | "jp morgan" => "chase".to_string(),
        "american express" | "americanexpress" => "amex".to_string(),
        "bankofamerica" | "bofa" | "america" => "bofa".to_string(),
        "capital one" | "capitalone" => "capitalone".to_string(),
        "wells fargo" | "wellsfargo" => "wellsfargo".to_string(),
        "citibank" | "citigroup" => "citi".to_string(),
        "usbank" => "usbank".to_string(),
        "charles schwab" | "schwab" => "schwab".to_string(),
        "fidelity investments" | "fidelity brokerage" | "fidelity" => "fidelity".to_string(),
        "vanguard group" | "vanguard" => "vanguard".to_string(),
        "discover financial" | "discover" => "discover".to_string(),
        _ => joined,
    }
}

fn normalize_institution_key(raw: &str) -> String {
    let without_parens = strip_institution_parentheticals(raw);
    // SimpleFIN Bridge lets household members suffix each bank login with ` - <Member>`
    // (e.g. `Betterment (Login with App Password) - Alex`, `Chase Bank - Sam`).
    // Strip a trailing spaced-dash suffix ONLY when the prefix before it identifies a specific
    // non-generic institution (never collapsing `Credit Union - West`, `Bank - Alpha`, or
    // `First National Bank - Omaha`).
    for delim in [" - ", " – ", " — "] {
        if let Some((prefix, _)) = without_parens.rsplit_once(delim) {
            let prefix_norm = normalize_institution_key_core(prefix);
            if is_specific_institution_key(&prefix_norm) {
                return prefix_norm;
            }
        }
    }
    normalize_institution_key_core(&without_parens)
}

/// Compact alphanumeric institution key for domain-to-name privacy matching (H108):
/// maps both `"First National Bank"` and `"firstnationalbank.com"` to `"firstnational"`.
fn compact_institution_key(raw: &str) -> String {
    let norm = normalize_institution_key(raw);
    if norm.is_empty() {
        return String::new();
    }
    let compact: String = norm.chars().filter(|c| c.is_alphanumeric()).collect();
    if compact.len() > 6 && compact.ends_with("bank") {
        compact[..compact.len() - 4].to_string()
    } else {
        compact
    }
}

fn is_generic_institution_token(tok: &str) -> bool {
    matches!(
        tok,
        "first"
            | "second"
            | "third"
            | "fifth"
            | "national"
            | "federal"
            | "financial"
            | "credit"
            | "union"
            | "united"
            | "citizens"
            | "community"
            | "american"
            | "central"
            | "state"
            | "city"
            | "metro"
            | "pacific"
            | "western"
            | "eastern"
            | "northern"
            | "southern"
            | "trust"
            | "savings"
            | "mutual"
            | "commerce"
            | "commercial"
            | "services"
            | "group"
            | "regional"
            | "local"
            | "home"
            | "peoples"
            | "farmers"
            | "merchants"
            | "heritage"
            | "liberty"
            | "premier"
            | "valley"
    )
}

fn institutions_match(a: &str, b: &str) -> bool {
    let na = normalize_institution_key(a);
    let nb = normalize_institution_key(b);
    if na.is_empty() || nb.is_empty() {
        return false;
    }
    // H105/H112/H121: Require exact canonical institution equality (never loose subset
    // containment that conflates `Springfield Bank` with `Springfield CU`), and reject lone
    // generic banking tokens (e.g. `First Bank` -> `first`) for automatic linking.
    if na != nb {
        return false;
    }
    let set_a: HashSet<&str> = na.split_whitespace().collect();
    set_a.len() >= 2 || set_a.iter().any(|t| !is_generic_institution_token(t))
}

/// Conservative institution compatibility strictly for same-owner privacy evidence
/// (H82/H90/H108): matches when institutions match normally, when their compact domain/name
/// keys agree (e.g. `First National Bank` vs `firstnationalbank.com`), or when either side
/// lacks a non-placeholder institution key. Never used for cross-connection automatic linking.
fn same_connection_privacy_inst_matches(existing_inst: &str, incoming_inst: &str) -> bool {
    if institutions_match(existing_inst, incoming_inst)
        || normalize_institution_key(existing_inst).is_empty()
        || normalize_institution_key(incoming_inst).is_empty()
    {
        return true;
    }
    let ca = compact_institution_key(existing_inst);
    let cb = compact_institution_key(incoming_inst);
    !ca.is_empty() && ca == cb
}

fn extract_last4_mask(mask: Option<&str>, name: &str) -> Option<String> {
    extract_trusted_last4_mask(mask, name)
}

fn normalize_account_label(name: &str) -> String {
    // H60: Preserve Unicode alphanumeric characters (e.g. `普通預金`, `Épargne`) so non-ASCII
    // bank labels retain conservative privacy evidence across external-ID rotations.
    let cleaned: String = name
        .to_lowercase()
        .chars()
        .map(|c| if c.is_alphanumeric() { c } else { ' ' })
        .collect();
    cleaned
        .split_whitespace()
        .filter(|tok| {
            let all_x = tok.chars().all(|c| c == 'x');
            let is_masked_num = tok.len() >= 4
                && tok.chars().all(|c| c.is_ascii_digit() || c == 'x')
                && tok.chars().any(|c| c.is_ascii_digit());
            !all_x && !is_masked_num
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn balances_close(a: i64, b: i64) -> bool {
    if a == b {
        return true;
    }
    let diff = (a as i128 - b as i128).abs();
    let scale = (a as i128).abs().max((b as i128).abs());
    let tolerance = 5_000i128.max((scale * 2) / 100);
    diff <= tolerance
}

struct DedupCandidate {
    id: String,
    connection_id: Option<String>,
    owner_user_id: String,
    visibility: String,
    name: String,
    provider_name: Option<String>,
    is_name_custom: i64,
    is_hidden: i64,
    mask: Option<String>,
    institution_name: String,
    account_type: String,
    currency: String,
    current_balance_cents: i64,
}

/// Extracts provider-sourced mask and normalized label strictly from bank metadata
/// (`mask`, `provider_name`) when an account has a custom display nickname (`is_name_custom == 1`),
/// so user-chosen nicknames like "Savings 4321" never influence automatic bank identity matching.
fn candidate_provider_identity(cand: &DedupCandidate) -> (Option<String>, String) {
    let provider_source = if cand.is_name_custom != 0 {
        cand.provider_name.as_deref().unwrap_or("")
    } else {
        cand.provider_name.as_deref().unwrap_or(&cand.name)
    };
    let mask = extract_last4_mask(cand.mask.as_deref(), provider_source);
    let label = normalize_account_label(provider_source);
    (mask, label)
}

/// Records a provider-reported account name into `account_provider_aliases` with optional
/// secondary-link provenance (`source_connection_id`, `source_external_id`) so separating a
/// secondary feed cleanly detaches secondary-only aliases (H130/H131/M57).
fn record_account_provider_alias(
    conn: &rusqlite::Connection,
    account_id: &str,
    raw_name: &str,
    source_connection_id: &str,
    source_external_id: &str,
) -> rusqlite::Result<()> {
    let normalized = raw_name.trim().to_ascii_lowercase();
    if normalized.is_empty() {
        return Ok(());
    }
    conn.execute(
        "INSERT OR IGNORE INTO account_provider_aliases (account_id, alias_name, source_connection_id, source_external_id)
         VALUES (?1, ?2, ?3, ?4)",
        rusqlite::params![account_id, normalized, source_connection_id, source_external_id],
    )?;
    Ok(())
}

/// Order-independent maximum-cardinality bipartite matching (Kuhn's augmenting-path algorithm).
fn max_bipartite_matching(left_n: usize, right_n: usize, adj: &[Vec<usize>]) -> usize {
    fn dfs(
        u: usize,
        adj: &[Vec<usize>],
        visited: &mut [bool],
        match_r: &mut [Option<usize>],
    ) -> bool {
        for &v in &adj[u] {
            if visited[v] {
                continue;
            }
            visited[v] = true;
            if match_r[v].is_none_or(|prev_u| dfs(prev_u, adj, visited, match_r)) {
                match_r[v] = Some(u);
                return true;
            }
        }
        false
    }
    let mut match_r: Vec<Option<usize>> = vec![None; right_n];
    let mut matched = 0usize;
    for u in 0..left_n {
        if adj[u].is_empty() {
            continue;
        }
        let mut visited = vec![false; right_n];
        if dfs(u, adj, &mut visited, &mut match_r) {
            matched += 1;
        }
    }
    matched
}

fn count_overlapping_transactions(
    conn: &rusqlite::Connection,
    candidate_id: &str,
    incoming_txs: &[&ConnectorTransaction],
) -> usize {
    if incoming_txs.is_empty() {
        return 0;
    }
    // H40: Match only original bank root transactions (exclude split children so one
    // split purchase can never supply multiple independent overlaps) and enforce currency.
    let Ok(mut stmt) = conn.prepare(
        "SELECT id, posted_date, amount_cents, merchant_name, raw_name, currency
         FROM transactions
         WHERE account_id = ?1 AND parent_transaction_id IS NULL",
    ) else {
        return 0;
    };
    let existing: Vec<(String, String, i64, String, String, String)> = match stmt.query_map(
        [candidate_id],
        |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
            ))
        },
    ) {
        Ok(rows) => rows.flatten().collect(),
        Err(_) => return 0,
    };
    // H43: Canonicalize incoming transactions by non-empty provider external_id (last-version-wins,
    // matching reconcile.rs) so one purchase reported twice (e.g. added + modified) can never
    // satisfy the 2-transaction overlap threshold on its own.
    let mut last_idx_by_ext: HashMap<&str, usize> = HashMap::new();
    for (idx, inc) in incoming_txs.iter().enumerate() {
        if let Some(ext) = inc.external_id.as_deref().filter(|s| !s.is_empty()) {
            last_idx_by_ext.insert(ext, idx);
        }
    }
    let canonical_incoming: Vec<&ConnectorTransaction> = incoming_txs
        .iter()
        .enumerate()
        .filter(|(idx, inc)| {
            !inc.external_id
                .as_deref()
                .filter(|s| !s.is_empty())
                .and_then(|ext| last_idx_by_ext.get(ext))
                .is_some_and(|&last| last != *idx)
        })
        .map(|(_, inc)| *inc)
        .collect();

    // H72: Index existing transactions by (posted_date, amount_cents, currency) and use
    // order-independent maximum-cardinality bipartite matching so greedy ordering can never
    // undercount overlaps and drop private evidence.
    let mut right_by_bucket: HashMap<(&str, i64, String), Vec<usize>> = HashMap::new();
    for (r_idx, (_, date, amt, _, _, curr)) in existing.iter().enumerate() {
        right_by_bucket
            .entry((date.as_str(), *amt, curr.to_ascii_uppercase()))
            .or_default()
            .push(r_idx);
    }
    let mut adj: Vec<Vec<usize>> = vec![Vec::new(); canonical_incoming.len()];
    for (l_idx, inc) in canonical_incoming.iter().enumerate() {
        if let Some(bucket) = right_by_bucket.get(&(
            inc.posted_date.as_str(),
            inc.amount_cents,
            inc.currency.to_ascii_uppercase(),
        )) {
            for &r_idx in bucket {
                let (_, _, _, merch, raw, _) = &existing[r_idx];
                let sim = merchant_similarity(merch, &inc.merchant_name)
                    .max(merchant_similarity(raw, &inc.raw_name))
                    .max(merchant_similarity(merch, &inc.raw_name))
                    .max(merchant_similarity(raw, &inc.merchant_name));
                if sim >= 0.70 {
                    adj[l_idx].push(r_idx);
                }
            }
        }
    }
    max_bipartite_matching(canonical_incoming.len(), existing.len(), &adj)
}

fn count_in_batch_tx_overlap(
    txs_a: &[&ConnectorTransaction],
    txs_b: &[&ConnectorTransaction],
) -> usize {
    if txs_a.is_empty() || txs_b.is_empty() {
        return 0;
    }
    let mut b_by_bucket: HashMap<(&str, i64, String), Vec<usize>> = HashMap::new();
    for (r_idx, b) in txs_b.iter().enumerate() {
        b_by_bucket
            .entry((b.posted_date.as_str(), b.amount_cents, b.currency.to_ascii_uppercase()))
            .or_default()
            .push(r_idx);
    }
    let mut adj: Vec<Vec<usize>> = vec![Vec::new(); txs_a.len()];
    for (l_idx, a) in txs_a.iter().enumerate() {
        if let Some(bucket) = b_by_bucket.get(&(
            a.posted_date.as_str(),
            a.amount_cents,
            a.currency.to_ascii_uppercase(),
        )) {
            for &r_idx in bucket {
                let b = txs_b[r_idx];
                let sim = merchant_similarity(&a.merchant_name, &b.merchant_name)
                    .max(merchant_similarity(&a.raw_name, &b.raw_name))
                    .max(merchant_similarity(&a.merchant_name, &b.raw_name))
                    .max(merchant_similarity(&a.raw_name, &b.merchant_name));
                if sim >= 0.70 {
                    adj[l_idx].push(r_idx);
                }
            }
        }
    }
    max_bipartite_matching(txs_a.len(), txs_b.len(), &adj)
}

/// Strict same-connection duplicate matching for multi-login aggregators (e.g. a single
/// SimpleFIN Bridge containing two household partners' logins for the same bank).
/// Requires either distinct provider login labels for the same canonical institution
/// (e.g. `Betterment ... - Alex` vs `Betterment ... - Sam`) or matching mask + overlapping
/// bank transactions so two identically-named accounts on a single login are never collapsed.
fn same_connection_duplicate_reason(
    inst_a: &str,
    inst_b: &str,
    mask_matches: bool,
    name_matches: bool,
    bal_close: bool,
    tx_overlap: usize,
) -> Option<&'static str> {
    if !institutions_match(inst_a, inst_b) {
        return None;
    }
    let distinct_org_login = !inst_a.trim().eq_ignore_ascii_case(inst_b.trim());
    if mask_matches && tx_overlap >= 1 {
        Some("mask+transactions")
    } else if distinct_org_login && mask_matches && name_matches {
        Some("mask+name")
    } else if distinct_org_login && mask_matches && bal_close {
        Some("mask+balance")
    } else if distinct_org_login && tx_overlap >= 2 {
        Some("transactions")
    } else {
        None
    }
}

enum DedupLookupResult {
    Unique(Box<DedupCandidate>, &'static str),
    Ambiguous { any_private: bool },
    None,
}

fn find_cross_connection_duplicate(
    conn: &rusqlite::Connection,
    record: &HearthConnection,
    acct: &ConnectorAccount,
    incoming_txs: &[&ConnectorTransaction],
    claimed_targets: &HashSet<String>,
    private_only: bool,
    incoming_private_identities: &[(String, String, Option<String>)],
) -> ApiResult<DedupLookupResult> {
    // Inspect visible shared non-hidden accounts AND same-owner accounts (including already-hidden
    // private accounts and same-connection private accounts so a replacement or additional external
    // ID on the primary connection never exposes private activity as Shared — H41).
    let mut stmt = conn.prepare(
        "SELECT id, connection_id, owner_user_id, visibility, name, provider_name,
                is_name_custom, is_hidden, mask, institution_name, account_type, currency,
                current_balance_cents
         FROM accounts
         WHERE ((is_hidden = 0 AND visibility = 'shared') OR owner_user_id = ?1)
           AND (connection_id IS NOT NULL OR is_manual = 0)",
    )?;
    let candidates: Vec<DedupCandidate> = stmt
        .query_map(rusqlite::params![&record.owner_user_id], |r| {
            Ok(DedupCandidate {
                id: r.get(0)?,
                connection_id: r.get(1)?,
                owner_user_id: r.get(2)?,
                visibility: r.get(3)?,
                name: r.get(4)?,
                provider_name: r.get(5)?,
                is_name_custom: r.get(6)?,
                is_hidden: r.get(7)?,
                mask: r.get(8)?,
                institution_name: r.get(9)?,
                account_type: r.get(10)?,
                currency: r.get(11)?,
                current_balance_cents: r.get(12)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let inc_mask = extract_last4_mask(acct.mask.as_deref(), &acct.name);
    let inc_label = normalize_account_label(&acct.name);
    let inc_type = acct.account_type.as_str();

    let mut unclaimed_matches: Vec<(DedupCandidate, &'static str)> = Vec::new();
    let mut any_matched_private = false;
    let mut total_matches = 0usize;
    let mut private_matches = 0usize;
    for cand in candidates {
        let same_conn = cand.connection_id.as_deref() == Some(record.id.as_str());
        let allow_same_conn_dedup =
            same_conn && record.connector_kind == ConnectorKind::Simplefin && cand.is_hidden == 0;
        let is_own_private = cand.visibility == "private" && cand.owner_user_id == record.owner_user_id;
        // Same-connection accounts are only eligible for auto-linking on multi-login SimpleFIN
        // bridges (e.g. two partners' bank logins in one SimpleFIN Bridge); same-connection
        // private accounts always contribute privacy evidence (H41).
        if same_conn && !is_own_private && !allow_same_conn_dedup {
            continue;
        }
        if private_only && !is_own_private {
            continue;
        }
        if !cand.currency.eq_ignore_ascii_case(&acct.currency) {
            continue;
        }
        let type_matches = cand.account_type == inc_type;
        // Strict account-type matching is required for automatic linking, while same-owner
        // private accounts still contribute conservative privacy evidence across unstable
        // inferred SimpleFIN account types (e.g. balance sign flipping checking <-> credit, H46).
        if !type_matches && !is_own_private {
            continue;
        }
        let inst_matches = institutions_match(&cand.institution_name, &acct.institution_name);
        // H82/H90/H94/H101: Automatic cross-connection linking strictly requires `inst_matches`,
        // while same-owner private accounts are ALWAYS evaluated for strong transaction overlap
        // even if the provider switched institution names/domains or rebranded the bank.
        if !inst_matches && !is_own_private {
            continue;
        }
        let privacy_inst_ok = is_own_private
            && same_connection_privacy_inst_matches(&cand.institution_name, &acct.institution_name);

        let (cand_mask, cand_provider_label) = candidate_provider_identity(&cand);
        // Contradictory 4-digit masks NEVER auto-link or supply privacy evidence.
        if let (Some(a), Some(b)) = (&inc_mask, &cand_mask) {
            if a != b {
                continue;
            }
        }
        let name_matches = !inc_label.is_empty()
            && inc_label.chars().count() >= 4
            && inc_label == cand_provider_label;
        // H55/H131: Conservative privacy preservation also matches short legitimate provider labels
        // (e.g. `HSA`, `IRA`, `CD`) AND historical provider aliases in `account_provider_aliases`
        // for same-owner private accounts without broadening automatic linkage eligibility.
        let privacy_alias_matches = if is_own_private && !inc_label.is_empty() && inc_label != cand_provider_label {
            conn.prepare_cached(
                "SELECT alias_name FROM account_provider_aliases WHERE account_id = ?1",
            )
            .ok()
            .and_then(|mut s| {
                s.query_map([&cand.id], |r| r.get::<_, String>(0))
                    .ok()
                    .map(|rows| {
                        rows.flatten()
                            .any(|alias| normalize_account_label(&alias) == inc_label)
                    })
            })
            .unwrap_or(false)
        } else {
            false
        };
        let privacy_name_matches = !inc_label.is_empty()
            && (inc_label == cand_provider_label || privacy_alias_matches);

        let mask_matches = matches!((&inc_mask, &cand_mask), (Some(a), Some(b)) if a == b);
        let bal_close = balances_close(acct.current_balance_cents, cand.current_balance_cents);
        let tx_overlap = if !incoming_txs.is_empty() {
            count_overlapping_transactions(conn, &cand.id, incoming_txs)
        } else {
            0
        };

        // H51/H55/H90/H94/H101/H115: Conservative same-owner privacy evidence is evaluated
        // independently of strict automatic-linking eligibility; >= 2 overlapping historical
        // transactions ALWAYS preserve same-owner privacy, and matching non-empty compact
        // institution keys (e.g. `First Bank` == `First Bank` or `First National Bank` ==
        // `firstnationalbank.com`) preserve privacy even on maskless active cross-connection feeds.
        let compact_cand = compact_institution_key(&cand.institution_name);
        let compact_inc = compact_institution_key(&acct.institution_name);
        let compact_inst_eq = !compact_cand.is_empty() && compact_cand == compact_inc;
        let private_evidence = if !is_own_private {
            false
        } else if tx_overlap >= 2 {
            true
        } else if same_conn || inst_matches || compact_inst_eq {
            mask_matches || privacy_name_matches
        } else if privacy_inst_ok {
            (mask_matches && privacy_name_matches)
                || (cand.connection_id.is_none() && (mask_matches || privacy_name_matches))
        } else {
            false
        };
        if private_evidence {
            any_matched_private = true;
            private_matches += 1;
        }

        let reason = if !inst_matches {
            None
        } else if same_conn {
            if allow_same_conn_dedup {
                same_connection_duplicate_reason(
                    &cand.institution_name,
                    &acct.institution_name,
                    mask_matches,
                    name_matches,
                    bal_close,
                    tx_overlap,
                )
            } else {
                None
            }
        } else if mask_matches && tx_overlap >= 1 {
            Some("mask+transactions")
        } else if mask_matches && name_matches {
            Some("mask+name")
        } else if mask_matches && bal_close {
            Some("mask+balance")
        } else if tx_overlap >= 2 {
            Some("transactions")
        } else {
            None
        };

        if let Some(r) = reason {
            total_matches += 1;
            if is_own_private {
                any_matched_private = true;
            }
            if type_matches && (!same_conn || allow_same_conn_dedup) && !claimed_targets.contains(&cand.id) {
                unclaimed_matches.push((cand, r));
            }
        }
    }

    // H45/H55/H56: Also evaluate both detached same-owner retained/separated private link
    // markers AND live same-owner links pointing to a private account so deleted private
    // accounts or rotated secondary external IDs never default to Shared or reattach to Shared.
    {
        let mut marker_stmt = conn.prepare(
            "SELECT l.connection_id,
                    l.external_id,
                    l.account_id,
                    l.source_name,
                    COALESCE(NULLIF(TRIM(l.source_institution), ''), a.institution_name),
                    l.source_mask
             FROM connection_account_links l
             JOIN connections c ON c.id = l.connection_id
             LEFT JOIN accounts a ON a.id = l.account_id
             WHERE c.owner_user_id = ?1
               AND (
                 l.match_reason IN ('retained_private', 'user_separated_private')
                 OR (l.action = 'linked' AND a.visibility = 'private' AND a.owner_user_id = ?1)
               )",
        )?;
        type PrivacyMarkerRow = (
            String,
            String,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
        );
        let markers: Vec<PrivacyMarkerRow> = marker_stmt
            .query_map([&record.owner_user_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        for (marker_conn_id, marker_ext_id, marker_acct_id, src_name, src_inst, src_mask) in markers {
            let inst_str = src_inst.as_deref().unwrap_or("");
            let inst_matches = institutions_match(inst_str, &acct.institution_name);
            let inst_ok = same_connection_privacy_inst_matches(inst_str, &acct.institution_name);
            if !inst_ok {
                continue;
            }
            let marker_mask = extract_last4_mask(
                src_mask.as_deref(),
                src_name.as_deref().unwrap_or(""),
            );
            if let (Some(a), Some(b)) = (&inc_mask, &marker_mask) {
                if a != b {
                    continue;
                }
            }
            let marker_label = normalize_account_label(src_name.as_deref().unwrap_or(""));
            // H136: Consult historical provider aliases preserved on detached privacy markers
            // (and live linked Private accounts) so a renamed then deleted maskless Private
            // account still protects its former provider labels.
            let marker_alias_ok = if !inc_label.is_empty() && inc_label != marker_label {
                let detached_hit = conn
                    .prepare_cached(
                        "SELECT alias_name FROM privacy_marker_aliases
                         WHERE connection_id = ?1 AND external_id = ?2",
                    )
                    .ok()
                    .and_then(|mut s| {
                        s.query_map(rusqlite::params![&marker_conn_id, &marker_ext_id], |r| {
                            r.get::<_, String>(0)
                        })
                        .ok()
                        .map(|rows| {
                            rows.flatten()
                                .any(|alias| normalize_account_label(&alias) == inc_label)
                        })
                    })
                    .unwrap_or(false);
                detached_hit
                    || marker_acct_id.as_deref().is_some_and(|aid| {
                        conn.prepare_cached(
                            "SELECT alias_name FROM account_provider_aliases WHERE account_id = ?1",
                        )
                        .ok()
                        .and_then(|mut s| {
                            s.query_map([aid], |r| r.get::<_, String>(0))
                                .ok()
                                .map(|rows| {
                                    rows.flatten()
                                        .any(|alias| normalize_account_label(&alias) == inc_label)
                                })
                        })
                        .unwrap_or(false)
                    })
            } else {
                false
            };
            let mask_ok = matches!((&inc_mask, &marker_mask), (Some(a), Some(b)) if a == b);
            let name_ok = !inc_label.is_empty() && (inc_label == marker_label || marker_alias_ok);
            // H122: Match compact institution keys (e.g. generic `First Bank` or domain fallback)
            // for detached privacy link markers identically to materialized private accounts.
            let compact_src = compact_institution_key(inst_str);
            let compact_inc = compact_institution_key(&acct.institution_name);
            let compact_eq = !compact_src.is_empty() && compact_src == compact_inc;
            let evidence = if marker_conn_id == record.id || inst_matches || compact_eq {
                mask_ok || name_ok
            } else {
                mask_ok && name_ok
            };
            if evidence {
                any_matched_private = true;
                break;
            }
        }
    }

    // H77/H82: Also evaluate incoming provider metadata from existing same-owner private accounts
    // (or live links to same-owner private accounts) present in the SAME sync batch so a
    // simultaneous provider rename + new external ID (even with blank institution) stays Private.
    if !any_matched_private {
        for (src_name, src_inst, src_mask) in incoming_private_identities {
            let inst_ok = same_connection_privacy_inst_matches(src_inst, &acct.institution_name);
            if !inst_ok {
                continue;
            }
            let fresh_mask = extract_last4_mask(src_mask.as_deref(), src_name);
            if let (Some(a), Some(b)) = (&inc_mask, &fresh_mask) {
                if a != b {
                    continue;
                }
            }
            let fresh_label = normalize_account_label(src_name);
            let mask_ok = matches!((&inc_mask, &fresh_mask), (Some(a), Some(b)) if a == b);
            let name_ok = !inc_label.is_empty() && inc_label == fresh_label;
            if mask_ok || name_ok {
                any_matched_private = true;
                break;
            }
        }
    }

    // H50: Whenever matching same-owner private evidence exists (materialized OR detached),
    // veto ALL shared auto-linking and shared reattachment while still permitting clean
    // unique same-owner private re-linking when no competing live account matches (M26).
    if any_matched_private {
        unclaimed_matches
            .retain(|(c, _)| c.visibility == "private" && c.owner_user_id == record.owner_user_id);
        if total_matches == 1 && unclaimed_matches.len() == 1 && private_matches == 1 {
            let (cand, reason) = unclaimed_matches.into_iter().next().unwrap();
            return Ok(DedupLookupResult::Unique(Box::new(cand), reason));
        }
        return Ok(DedupLookupResult::Ambiguous { any_private: true });
    }

    // Require an unambiguous unique match across ALL matching targets (claimed or unclaimed).
    if total_matches == 1 && unclaimed_matches.len() == 1 {
        let (cand, reason) = unclaimed_matches.into_iter().next().unwrap();
        Ok(DedupLookupResult::Unique(Box::new(cand), reason))
    } else if total_matches > 0 {
        Ok(DedupLookupResult::Ambiguous { any_private: false })
    } else {
        Ok(DedupLookupResult::None)
    }
}

async fn run_connection_sync(
    state: &AppState,
    initial_record: &HearthConnection,
    requesting_user_id: Option<&str>,
) -> ApiResult<SyncResult> {
    let (res, _) =
        run_connection_sync_inner(state, initial_record, requesting_user_id, true, true).await?;
    Ok(res)
}

async fn run_connection_sync_inner(
    state: &AppState,
    initial_record: &HearthConnection,
    requesting_user_id: Option<&str>,
    run_categorization: bool,
    emit_completed_sse: bool,
) -> ApiResult<(SyncResult, Vec<String>)> {
    let mut final_result: Option<(SyncResult, Vec<String>, String)> = None;

    // Retry once automatically if an in-flight incremental sync observes a concurrent
    // cursor reset (e.g. separate, promotion, privacy invalidation, or account deletion)
    // so the full lookback/backfill window is never silently overwritten or lost.
    for attempt in 0..2 {
        let record = load_connection_by_id(state, &initial_record.id)?;
        let initial_cursor = record.cursor_json.clone();
        let connector = build_connector_for_record(state, &record)?;
        if attempt == 0 {
            state.emit_event(
                "sync_started",
                serde_json::json!({ "connection_id": record.id, "display_name": record.display_name }),
            );
        }

        let batch = match connector.sync_transactions(initial_cursor.as_deref()).await {
            Ok(b) => b,
            Err(err) => {
                let status = err.to_connection_status();
                let now = Utc::now().to_rfc3339();
                if let Ok(db) = state.lock_db() {
                    let _ = db.conn().execute(
                        "UPDATE connections SET status = ?1, last_error = ?2, updated_at = ?3 WHERE id = ?4",
                        rusqlite::params![status.as_str(), err.to_string(), now, record.id],
                    );
                }
                state.emit_event(
                    "sync_error",
                    serde_json::json!({
                        "connection_id": record.id,
                        "status": status,
                        "error": err.to_string(),
                    }),
                );
                return Err(ApiError::from(err));
            }
        };

        let now = Utc::now();
        let now_str = now.to_rfc3339();
        let today = now.format("%Y-%m-%d").to_string();

        let mut result = SyncResult {
            added: 0,
            promoted_pending: 0,
            updated_accounts: 0,
            deduplicated_accounts: 0,
            deduplicated_details: Vec::new(),
            connection_id: Some(record.id.clone()),
            synced_connections: 1,
            failed: 0,
            skipped_local_only: false,
            warnings: batch.warnings.clone(),
        };

        let mut newly_synced_account_ids: Vec<String> = Vec::new();
        let mut txs_by_ext: HashMap<&str, Vec<&ConnectorTransaction>> = HashMap::new();
        for tx in &batch.transactions {
            txs_by_ext
                .entry(tx.account_external_id.as_str())
                .or_default()
                .push(tx);
        }

        let mut retry_for_cursor_reset = false;
        {
            let mut db = state.lock_db()?;
            // Advance the bank cursor only when all snapshots and settlement
            // updates have succeeded, including any imported-row handoffs.
            let batch_tx = db.conn_mut().transaction()?;
            let conn = &batch_tx;

            // Validate that the connection still exists and its cursor was not concurrently
            // reset or superseded while the remote fetch was in flight.
            let live_cursor_row: Option<Option<String>> = conn
                .query_row(
                    "SELECT cursor_json FROM connections WHERE id = ?1",
                    [&record.id],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(live_cursor) = live_cursor_row else {
                return Err(ApiError::not_found(format!(
                    "connection '{}' no longer exists",
                    record.id
                )));
            };
            if live_cursor != initial_cursor {
                if initial_cursor.is_some() && live_cursor.is_none() && attempt == 0 {
                    retry_for_cursor_reset = true;
                } else {
                    return Err(ApiError::conflict(
                        "Connection sync state changed concurrently; retry sync.",
                    ));
                }
            }

            if !retry_for_cursor_reset {
                let mut ext_to_local_acct: HashMap<String, String> = HashMap::new();
                let mut claimed_dedup_targets: HashSet<String> = HashSet::new();
                let mut reset_cursor_for_backfill = false;

                // Pre-populate existing external_id -> local account ID mappings so incremental
                // provider syncs (e.g. Plaid pages with modified/removed-only rows and empty `accounts`)
                // still reconcile against the right local account.
                {
                    let mut stmt = conn.prepare(
                        "SELECT id, external_id FROM accounts
                         WHERE connection_id = ?1 AND external_id IS NOT NULL",
                    )?;
                    let pairs = stmt.query_map([&record.id], |r| {
                        Ok((r.get::<_, String>(1)?, r.get::<_, String>(0)?))
                    })?;
                    for pair in pairs.flatten() {
                        ext_to_local_acct.insert(pair.0, pair.1);
                    }
                }
                // Preload existing linked targets for this connection so batch order can never let
                // a newly discovered external account steal a target already claimed by a saved link.
                {
                    let mut stmt = conn.prepare(
                        "SELECT account_id FROM connection_account_links
                         WHERE connection_id = ?1 AND action = 'linked' AND account_id IS NOT NULL",
                    )?;
                    let ids = stmt.query_map([&record.id], |r| r.get::<_, String>(0))?;
                    for target_id in ids.flatten() {
                        claimed_dedup_targets.insert(target_id);
                    }
                }

                // Order-independent batch-wide deduplication resolution: evaluate every new
                // incoming account against already-saved claims first. If two or more new
                // incoming accounts in the same batch propose the same target account, treat
                // that target as ambiguous and reject all competing auto-links, while preserving
                // private visibility whenever a same-owner private account is implicated (H30).
                let mut precomputed_dedup: HashMap<String, (DedupCandidate, &'static str)> =
                    HashMap::new();
                let mut ambiguous_private_exts: HashSet<String> = HashSet::new();
                let mut competing_ambiguous_exts: HashSet<String> = HashSet::new();
                {
                    let mut saved_link_exts: HashSet<String> = HashSet::new();
                    let mut retained_private_exts: HashSet<String> = HashSet::new();
                    {
                        let mut stmt = conn.prepare(
                            "SELECT external_id, action, match_reason FROM connection_account_links WHERE connection_id = ?1",
                        )?;
                        let rows = stmt.query_map([&record.id], |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, Option<String>>(2)?,
                            ))
                        })?;
                        for row in rows.flatten() {
                            let (ext, action, reason) = row;
                            if action == "separate" && reason.as_deref() == Some("retained_private") {
                                retained_private_exts.insert(ext);
                            } else {
                                saved_link_exts.insert(ext);
                            }
                        }
                    }

                    // H77: Collect incoming batch metadata for existing same-owner private accounts
                    // (and live links pointing to same-owner private accounts) before evaluating
                    // new external IDs in the same batch so simultaneous rename + rotation stays Private.
                    let mut incoming_private_identities: Vec<(String, String, Option<String>)> =
                        Vec::new();
                    for acct in &batch.accounts {
                        let is_existing_own_private: bool = conn
                            .query_row(
                                "SELECT EXISTS(
                                    SELECT 1 FROM accounts
                                    WHERE connection_id = ?1 AND external_id = ?2
                                      AND visibility = 'private' AND owner_user_id = ?3
                                )",
                                rusqlite::params![&record.id, &acct.external_id, &record.owner_user_id],
                                |r| r.get(0),
                            )
                            .unwrap_or(false);
                        let is_linked_own_private: bool = if is_existing_own_private {
                            false
                        } else {
                            conn.query_row(
                                "SELECT EXISTS(
                                    SELECT 1 FROM connection_account_links l
                                    LEFT JOIN accounts a ON a.id = l.account_id
                                    WHERE l.connection_id = ?1 AND l.external_id = ?2
                                      AND (
                                          l.match_reason IN ('retained_private', 'user_separated_private')
                                          OR (l.action = 'linked' AND a.visibility = 'private' AND a.owner_user_id = ?3)
                                      )
                                )",
                                rusqlite::params![&record.id, &acct.external_id, &record.owner_user_id],
                                |r| r.get(0),
                            )
                            .unwrap_or(false)
                        };
                        if is_existing_own_private || is_linked_own_private {
                            incoming_private_identities.push((
                                acct.name.clone(),
                                acct.institution_name.clone(),
                                acct.mask.clone(),
                            ));
                        }
                    }

                    let mut proposals_by_target: HashMap<String, Vec<(String, DedupCandidate, &'static str)>> =
                        HashMap::new();
                    for acct in &batch.accounts {
                        if ext_to_local_acct.contains_key(&acct.external_id)
                            || saved_link_exts.contains(&acct.external_id)
                        {
                            continue;
                        }
                        let inc_txs = txs_by_ext
                            .get(acct.external_id.as_str())
                            .map(Vec::as_slice)
                            .unwrap_or(&[]);
                        let private_only = retained_private_exts.contains(&acct.external_id);
                        match find_cross_connection_duplicate(
                            conn,
                            &record,
                            acct,
                            inc_txs,
                            &claimed_dedup_targets,
                            private_only,
                            &incoming_private_identities,
                        )? {
                            DedupLookupResult::Unique(cand, reason) => {
                                proposals_by_target
                                    .entry(cand.id.clone())
                                    .or_default()
                                    .push((acct.external_id.clone(), *cand, reason));
                            }
                            DedupLookupResult::Ambiguous { any_private } => {
                                competing_ambiguous_exts.insert(acct.external_id.clone());
                                if any_private {
                                    ambiguous_private_exts.insert(acct.external_id.clone());
                                }
                            }
                            DedupLookupResult::None => {}
                        }
                    }
                    for (_target_id, mut proposers) in proposals_by_target {
                        if proposers.len() == 1 {
                            let (ext_id, cand, reason) = proposers.remove(0);
                            precomputed_dedup.insert(ext_id, (cand, reason));
                        } else {
                            let any_priv = proposers.iter().any(|(_, cand, _)| {
                                cand.visibility == "private" && cand.owner_user_id == record.owner_user_id
                            });
                            for (ext_id, _, _) in proposers {
                                competing_ambiguous_exts.insert(ext_id.clone());
                                if any_priv {
                                    ambiguous_private_exts.insert(ext_id);
                                }
                            }
                        }
                    }
                }

                // In-batch SimpleFIN deduplication: when one SimpleFIN Bridge connects multiple
                // household logins (e.g. "Betterment - Alex" and "Betterment - Sam"), joint accounts
                // arrive together in the same initial sync batch with distinct external_ids. Pick a
                // deterministic winner and link the duplicate external_id to the winner automatically.
                let mut in_batch_loser_to_winner: HashMap<String, (String, &'static str)> =
                    HashMap::new();
                if record.connector_kind == ConnectorKind::Simplefin {
                    let mut saved_or_existing: HashSet<String> =
                        ext_to_local_acct.keys().cloned().collect();
                    if let Ok(mut stmt) = conn.prepare(
                        "SELECT external_id FROM connection_account_links WHERE connection_id = ?1",
                    ) {
                        if let Ok(rows) = stmt.query_map([&record.id], |r| r.get::<_, String>(0)) {
                            for ext in rows.flatten() {
                                saved_or_existing.insert(ext);
                            }
                        }
                    }
                    let eligible_indices: Vec<usize> = batch
                        .accounts
                        .iter()
                        .enumerate()
                        .filter(|(_, a)| {
                            !saved_or_existing.contains(&a.external_id)
                                && !precomputed_dedup.contains_key(&a.external_id)
                                && !ambiguous_private_exts.contains(&a.external_id)
                                && !competing_ambiguous_exts.contains(&a.external_id)
                        })
                        .map(|(idx, _)| idx)
                        .collect();

                    // Build the full undirected matching graph across all eligible in-batch accounts
                    // and auto-link ONLY connected components of exact size 2 (order-independent,
                    // rejecting 3+ duplicate clusters and ambiguous A ~ B ~ C chains).
                    let n = eligible_indices.len();
                    let mut adj: Vec<Vec<(usize, &'static str)>> = vec![Vec::new(); n];
                    let masks: Vec<Option<String>> = eligible_indices
                        .iter()
                        .map(|&idx| {
                            let a = &batch.accounts[idx];
                            extract_last4_mask(a.mask.as_deref(), &a.name)
                        })
                        .collect();
                    let labels: Vec<String> = eligible_indices
                        .iter()
                        .map(|&idx| normalize_account_label(&batch.accounts[idx].name))
                        .collect();

                    for pos_a in 0..n {
                        let idx_a = eligible_indices[pos_a];
                        let acct_a = &batch.accounts[idx_a];
                        let txs_a = txs_by_ext
                            .get(acct_a.external_id.as_str())
                            .map(Vec::as_slice)
                            .unwrap_or(&[]);
                        for pos_b in (pos_a + 1)..n {
                            let idx_b = eligible_indices[pos_b];
                            let acct_b = &batch.accounts[idx_b];
                            if acct_a.external_id == acct_b.external_id
                                || !acct_a.currency.eq_ignore_ascii_case(&acct_b.currency)
                                || acct_a.account_type != acct_b.account_type
                                || !institutions_match(
                                    &acct_a.institution_name,
                                    &acct_b.institution_name,
                                )
                            {
                                continue;
                            }
                            if let (Some(ma), Some(mb)) = (&masks[pos_a], &masks[pos_b]) {
                                if ma != mb {
                                    continue;
                                }
                            }
                            let mask_matches = matches!(
                                (&masks[pos_a], &masks[pos_b]),
                                (Some(ma), Some(mb)) if ma == mb
                            );
                            let name_matches = !labels[pos_a].is_empty()
                                && labels[pos_a].chars().count() >= 4
                                && labels[pos_a] == labels[pos_b];
                            let bal_close = balances_close(
                                acct_a.current_balance_cents,
                                acct_b.current_balance_cents,
                            );
                            let txs_b = txs_by_ext
                                .get(acct_b.external_id.as_str())
                                .map(Vec::as_slice)
                                .unwrap_or(&[]);
                            let tx_overlap = count_in_batch_tx_overlap(txs_a, txs_b);
                            if let Some(reason) = same_connection_duplicate_reason(
                                &acct_a.institution_name,
                                &acct_b.institution_name,
                                mask_matches,
                                name_matches,
                                bal_close,
                                tx_overlap,
                            ) {
                                adj[pos_a].push((pos_b, reason));
                                adj[pos_b].push((pos_a, reason));
                            }
                        }
                    }

                    let mut visited = vec![false; n];
                    for start in 0..n {
                        if visited[start] || adj[start].is_empty() {
                            continue;
                        }
                        let mut comp: Vec<usize> = Vec::new();
                        let mut stack = vec![start];
                        visited[start] = true;
                        while let Some(u) = stack.pop() {
                            comp.push(u);
                            for &(v, _) in &adj[u] {
                                if !visited[v] {
                                    visited[v] = true;
                                    stack.push(v);
                                }
                            }
                        }
                        if comp.len() == 2 {
                            let u = comp[0];
                            let v = comp[1];
                            let reason = adj[u]
                                .iter()
                                .find(|&&(nbr, _)| nbr == v)
                                .map(|&(_, r)| r)
                                .unwrap_or("mask+name");
                            let idx_0 = eligible_indices[u];
                            let idx_1 = eligible_indices[v];
                            // Deterministic winner: most incoming transactions -> nonzero balance -> lowest external_id.
                            let score = |idx: usize| -> (usize, u8, std::cmp::Reverse<&str>) {
                                let a = &batch.accounts[idx];
                                let tx_count = txs_by_ext
                                    .get(a.external_id.as_str())
                                    .map(Vec::len)
                                    .unwrap_or(0);
                                let nonzero = u8::from(a.current_balance_cents != 0);
                                (tx_count, nonzero, std::cmp::Reverse(a.external_id.as_str()))
                            };
                            let (winner_idx, loser_idx) = if score(idx_0) >= score(idx_1) {
                                (idx_0, idx_1)
                            } else {
                                (idx_1, idx_0)
                            };
                            in_batch_loser_to_winner.insert(
                                batch.accounts[loser_idx].external_id.clone(),
                                (batch.accounts[winner_idx].external_id.clone(), reason),
                            );
                        }
                    }
                }

                // Process primary/winner accounts before any in-batch losers so every loser can
                // immediately resolve its winner's newly created local account ID.
                let ordered_accounts: Vec<&ConnectorAccount> = batch
                    .accounts
                    .iter()
                    .filter(|a| !in_batch_loser_to_winner.contains_key(&a.external_id))
                    .chain(
                        batch
                            .accounts
                            .iter()
                            .filter(|a| in_batch_loser_to_winner.contains_key(&a.external_id)),
                    )
                    .collect();

                let requester_can_see = |vis: &str, owner: &str| -> bool {
                    vis == "shared" || requesting_user_id == Some(owner)
                };

                for acct in ordered_accounts {
                    let existing_row: Option<(String, String, String)> = conn
                        .query_row(
                            "SELECT id, visibility, owner_user_id FROM accounts
                             WHERE connection_id = ?1 AND external_id = ?2",
                            rusqlite::params![record.id, acct.external_id],
                            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                        )
                        .optional()?;

                    if let Some((id, existing_vis, existing_owner)) = existing_row {
                        if existing_vis == "private" && existing_owner != record.owner_user_id {
                            // Defensive H26/H42 guard: never let a foreign-owned feed write into
                            // another member's private account. Detach, clear stale external_ids,
                            // and backfill cleanly.
                            conn.execute(
                                "UPDATE accounts SET connection_id = NULL, external_id = NULL, updated_at = ?1 WHERE id = ?2",
                                rusqlite::params![now_str, &id],
                            )?;
                            conn.execute(
                                "UPDATE transactions SET external_id = NULL, updated_at = ?1
                                 WHERE account_id = ?2 AND external_id IS NOT NULL",
                                rusqlite::params![now_str, &id],
                            )?;
                            ext_to_local_acct.remove(&acct.external_id);
                            if record.cursor_json.is_some() {
                                reset_cursor_for_backfill = true;
                            }
                        } else {
                            conn.execute(
                                "UPDATE accounts
                                 SET name = CASE WHEN is_name_custom = 1 THEN name ELSE ?1 END,
                                     provider_name = ?1,
                                     mask = ?2,
                                     institution_name = ?3,
                                     account_type = CASE
                                         WHEN is_manual = 0
                                              AND NOT EXISTS (SELECT 1 FROM account_type_locks WHERE account_id = accounts.id)
                                         THEN ?4
                                         ELSE account_type
                                     END,
                                     current_balance_cents = ?5, available_balance_cents = ?6, updated_at = ?7
                                 WHERE id = ?8",
                                rusqlite::params![
                                    acct.name,
                                    acct.mask,
                                    acct.institution_name,
                                    acct.account_type.as_str(),
                                    acct.current_balance_cents,
                                    acct.available_balance_cents,
                                    now_str,
                                    id,
                                ],
                            )?;
                            // H69: Keep any explicit `separate` marker for this external_id
                            // synchronized with the bank's latest provider metadata so deleting
                            // the account later retains accurate privacy evidence.
                            conn.execute(
                                "UPDATE connection_account_links
                                 SET source_name = ?1, source_institution = ?2,
                                     source_mask = ?3, updated_at = ?4
                                 WHERE connection_id = ?5 AND external_id = ?6 AND action = 'separate'",
                                rusqlite::params![
                                    acct.name,
                                    acct.institution_name,
                                    acct.mask,
                                    now_str,
                                    record.id,
                                    acct.external_id,
                                ],
                            )?;
                            conn.execute(
                                "INSERT INTO account_balances (id, account_id, as_of_date, balance_cents, source)
                                 VALUES (?1, ?2, ?3, ?4, 'sync')
                                 ON CONFLICT(account_id, as_of_date) DO UPDATE SET balance_cents = excluded.balance_cents, source = 'sync'",
                                rusqlite::params![
                                    format!("bal-{}", Uuid::new_v4()),
                                    id,
                                    today,
                                    acct.current_balance_cents,
                                ],
                            )?;
                            ext_to_local_acct.insert(acct.external_id.clone(), id.clone());
                            newly_synced_account_ids.push(id);
                            result.updated_accounts += 1;
                            continue;
                        }
                    }

                    // Check existing cross-connection link decision (`linked`, `separate`, `ignored`).
                    let link_row: Option<(String, Option<String>, Option<String>)> = conn
                        .query_row(
                            "SELECT action, account_id, match_reason
                             FROM connection_account_links
                             WHERE connection_id = ?1 AND external_id = ?2",
                            rusqlite::params![record.id, acct.external_id],
                            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                        )
                        .optional()?;

                    let mut skip_auto_dedup = false;
                    let mut separated_as_private = false;
                    let mut consume_retained_private = false;
                    if let Some((action, linked_acct_id, existing_reason)) = link_row {
                        match action.as_str() {
                            "ignored" => {
                                continue;
                            }
                            "separate" => {
                                if existing_reason.as_deref() == Some("retained_private") {
                                    // Retained privacy after deletion/purge: stay private if
                                    // rematerialized, while still permitting automatic re-linking
                                    // with the owner's rematerialized private account (M26).
                                    separated_as_private = true;
                                    consume_retained_private = true;
                                } else {
                                    skip_auto_dedup = true;
                                    if existing_reason.as_deref() == Some("user_separated_private") {
                                        separated_as_private = true;
                                    }
                                }
                            }
                            "linked" => {
                                if let Some(target_id) = linked_acct_id {
                                    type LinkedTargetInfo = (
                                        Option<String>,
                                        Option<String>,
                                        String,
                                        String,
                                        String,
                                        i64,
                                    );
                                    let target_info: Option<LinkedTargetInfo> =
                                        conn.query_row(
                                            "SELECT connection_id, external_id, name, visibility, owner_user_id, is_hidden
                                             FROM accounts WHERE id = ?1",
                                            [&target_id],
                                            |r| {
                                                Ok((
                                                    r.get(0)?,
                                                    r.get(1)?,
                                                    r.get(2)?,
                                                    r.get(3)?,
                                                    r.get(4)?,
                                                    r.get(5)?,
                                                ))
                                            },
                                        )
                                        .optional()?;
                                    let still_accessible = target_info.as_ref().is_some_and(
                                        |(_, _, _, vis, owner, _)| {
                                            vis == "shared" || owner == &record.owner_user_id
                                        },
                                    );
                                    if !still_accessible {
                                        // Target was deleted or became private to another user:
                                        // invalidate stale link without disclosing anything and sync separately.
                                        conn.execute(
                                            "DELETE FROM account_provider_aliases
                                             WHERE source_connection_id = ?1 AND source_external_id = ?2",
                                            rusqlite::params![record.id, acct.external_id],
                                        )?;
                                        conn.execute(
                                            "DELETE FROM connection_account_links
                                             WHERE connection_id = ?1 AND external_id = ?2",
                                            rusqlite::params![record.id, acct.external_id],
                                        )?;
                                        claimed_dedup_targets.remove(&target_id);
                                        if record.cursor_json.is_some() {
                                            reset_cursor_for_backfill = true;
                                        }
                                    } else if let Some((target_conn_id, target_ext_id, target_name, target_vis, target_owner, target_hidden)) =
                                        target_info
                                    {
                                        let same_conn_primary_still_active =
                                            target_conn_id.as_deref() == Some(record.id.as_str())
                                                && target_ext_id.as_deref()
                                                    != Some(acct.external_id.as_str());
                                        if target_hidden != 0 {
                                            // Owner hid the linked target account (private or shared):
                                            // refresh the secondary link's provider metadata (H65) and
                                            // keep the link intact without materializing a duplicate so
                                            // hiding a private account can NEVER resurrect it as Shared.
                                            conn.execute(
                                                "UPDATE connection_account_links
                                                 SET source_name = ?1, source_institution = ?2,
                                                     source_mask = ?3, updated_at = ?4
                                                 WHERE connection_id = ?5 AND external_id = ?6",
                                                rusqlite::params![
                                                    acct.name,
                                                    acct.institution_name,
                                                    acct.mask,
                                                    now_str,
                                                    record.id,
                                                    acct.external_id,
                                                ],
                                            )?;
                                            record_account_provider_alias(
                                                conn,
                                                &target_id,
                                                &acct.name,
                                                &record.id,
                                                &acct.external_id,
                                            )?;
                                            claimed_dedup_targets.insert(target_id.clone());
                                            result.deduplicated_accounts += 1;
                                            if requester_can_see(&target_vis, &target_owner) {
                                                result.deduplicated_details.push(DeduplicatedAccountInfo {
                                                    external_id: acct.external_id.clone(),
                                                    source_name: acct.name.clone(),
                                                    linked_account_id: target_id,
                                                    linked_account_name: target_name,
                                                    match_reason: existing_reason
                                                        .unwrap_or_else(|| "linked".to_string()),
                                                });
                                            }
                                            continue;
                                        } else if target_conn_id.is_some()
                                            && (target_conn_id.as_deref() != Some(record.id.as_str())
                                                || same_conn_primary_still_active)
                                        {
                                            // Primary feed on another connection is active — keep deduplicated
                                            // and skip ingesting duplicate balance/transactions.
                                            conn.execute(
                                                "UPDATE connection_account_links
                                                 SET source_name = ?1, source_institution = ?2,
                                                     source_mask = ?3, updated_at = ?4
                                                 WHERE connection_id = ?5 AND external_id = ?6",
                                                rusqlite::params![
                                                    acct.name,
                                                    acct.institution_name,
                                                    acct.mask,
                                                    now_str,
                                                    record.id,
                                                    acct.external_id,
                                                ],
                                            )?;
                                            record_account_provider_alias(
                                                conn,
                                                &target_id,
                                                &acct.name,
                                                &record.id,
                                                &acct.external_id,
                                            )?;
                                            claimed_dedup_targets.insert(target_id.clone());
                                            result.deduplicated_accounts += 1;
                                            if requester_can_see(&target_vis, &target_owner) {
                                                result.deduplicated_details.push(DeduplicatedAccountInfo {
                                                    external_id: acct.external_id.clone(),
                                                    source_name: acct.name.clone(),
                                                    linked_account_id: target_id,
                                                    linked_account_name: target_name,
                                                    match_reason: existing_reason
                                                        .unwrap_or_else(|| "linked".to_string()),
                                                });
                                            }
                                            continue;
                                        } else {
                                            // Target account has no active primary connection — promote this feed!
                                            // H42: Clear any remaining provider-scoped transaction external_ids
                                            // from the previous feed before reconciling this feed's rows.
                                            conn.execute(
                                                "UPDATE transactions SET external_id = NULL, updated_at = ?1
                                                 WHERE account_id = ?2 AND external_id IS NOT NULL",
                                                rusqlite::params![now_str, &target_id],
                                            )?;
                                            conn.execute(
                                                "UPDATE accounts
                                                 SET connection_id = ?1, external_id = ?2,
                                                     name = CASE WHEN is_name_custom = 1 THEN name ELSE ?3 END,
                                                     provider_name = ?3,
                                                     mask = COALESCE(?4, mask),
                                                     institution_name = ?5,
                                                     current_balance_cents = ?6,
                                                     available_balance_cents = ?7,
                                                     is_manual = 0,
                                                     updated_at = ?8
                                                 WHERE id = ?9",
                                                rusqlite::params![
                                                    record.id,
                                                    acct.external_id,
                                                    acct.name,
                                                    acct.mask,
                                                    acct.institution_name,
                                                    acct.current_balance_cents,
                                                    acct.available_balance_cents,
                                                    now_str,
                                                    target_id,
                                                ],
                                            )?;
                                            // Preserve any historical aliases saved on a privacy marker before deleting the link row.
                                            conn.execute(
                                                "INSERT OR IGNORE INTO account_provider_aliases
                                                    (account_id, alias_name, source_connection_id, source_external_id)
                                                 SELECT ?1, alias_name, '', ''
                                                 FROM privacy_marker_aliases
                                                 WHERE connection_id = ?2 AND external_id = ?3",
                                                rusqlite::params![&target_id, &record.id, &acct.external_id],
                                            )?;
                                            conn.execute(
                                                "DELETE FROM connection_account_links
                                                 WHERE connection_id = ?1 AND (external_id = ?2 OR account_id = ?3)",
                                                rusqlite::params![record.id, acct.external_id, &target_id],
                                            )?;
                                            if record.cursor_json.is_some() {
                                                reset_cursor_for_backfill = true;
                                            }
                                            conn.execute(
                                                "INSERT INTO account_balances (id, account_id, as_of_date, balance_cents, source)
                                                 VALUES (?1, ?2, ?3, ?4, 'sync')
                                                 ON CONFLICT(account_id, as_of_date) DO UPDATE SET balance_cents = excluded.balance_cents, source = 'sync'",
                                                rusqlite::params![
                                                    format!("bal-{}", Uuid::new_v4()),
                                                    target_id,
                                                    today,
                                                    acct.current_balance_cents,
                                                ],
                                            )?;
                                            ext_to_local_acct.insert(acct.external_id.clone(), target_id.clone());
                                            newly_synced_account_ids.push(target_id);
                                            result.updated_accounts += 1;
                                            continue;
                                        }
                                    }
                                }
                            }
                            _ => {}
                        }
                    }

                    // Automatic in-batch SimpleFIN duplicate linking (loser -> newly created winner).
                    if !skip_auto_dedup {
                        if let Some((winner_ext, reason)) =
                            in_batch_loser_to_winner.remove(&acct.external_id)
                        {
                            if let Some(winner_id) = ext_to_local_acct.get(&winner_ext).cloned() {
                                if !claimed_dedup_targets.contains(&winner_id) {
                                    claimed_dedup_targets.insert(winner_id.clone());
                                    let winner_meta: Option<(String, String, String)> = conn
                                        .query_row(
                                            "SELECT name, visibility, owner_user_id FROM accounts WHERE id = ?1",
                                            [&winner_id],
                                            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                                        )
                                        .optional()?;
                                    if let Some((winner_name, winner_vis, winner_owner)) = winner_meta {
                                        conn.execute(
                                            "INSERT INTO connection_account_links (
                                                connection_id, external_id, account_id, action, match_reason,
                                                source_name, source_institution, source_mask, created_at, updated_at
                                             ) VALUES (?1, ?2, ?3, 'linked', ?4, ?5, ?6, ?7, ?8, ?8)
                                             ON CONFLICT(connection_id, external_id) DO UPDATE SET
                                                account_id = excluded.account_id,
                                                action = 'linked',
                                                match_reason = excluded.match_reason,
                                                source_name = excluded.source_name,
                                                source_institution = excluded.source_institution,
                                                source_mask = excluded.source_mask,
                                                updated_at = excluded.updated_at",
                                            rusqlite::params![
                                                record.id,
                                                acct.external_id,
                                                winner_id,
                                                reason,
                                                acct.name,
                                                acct.institution_name,
                                                acct.mask,
                                                now_str,
                                            ],
                                        )?;
                                        record_account_provider_alias(
                                            conn,
                                            &winner_id,
                                            &acct.name,
                                            &record.id,
                                            &acct.external_id,
                                        )?;
                                        result.deduplicated_accounts += 1;
                                        if requester_can_see(&winner_vis, &winner_owner) {
                                            result.deduplicated_details.push(DeduplicatedAccountInfo {
                                                external_id: acct.external_id.clone(),
                                                source_name: acct.name.clone(),
                                                linked_account_id: winner_id,
                                                linked_account_name: winner_name,
                                                match_reason: reason.to_string(),
                                            });
                                        }
                                        continue;
                                    }
                                }
                            }
                        }
                    }

                    // Automatic cross-connection duplicate detection for new incoming accounts
                    // using the order-independent batch-wide precomputed winners.
                    if !skip_auto_dedup {
                        if let Some((cand, reason)) = precomputed_dedup.remove(&acct.external_id) {
                            if !claimed_dedup_targets.contains(&cand.id) {
                                claimed_dedup_targets.insert(cand.id.clone());
                                // Keep same-owner hidden accounts (including disconnected hidden private
                                // accounts) linked rather than unhiding/reattaching or creating a Shared copy!
                                if cand.connection_id.is_some() || cand.is_hidden != 0 {
                                    conn.execute(
                                        "INSERT INTO connection_account_links (
                                            connection_id, external_id, account_id, action, match_reason,
                                            source_name, source_institution, source_mask, created_at, updated_at
                                         ) VALUES (?1, ?2, ?3, 'linked', ?4, ?5, ?6, ?7, ?8, ?8)
                                         ON CONFLICT(connection_id, external_id) DO UPDATE SET
                                            account_id = excluded.account_id,
                                            action = 'linked',
                                            match_reason = excluded.match_reason,
                                            source_name = excluded.source_name,
                                            source_institution = excluded.source_institution,
                                            source_mask = excluded.source_mask,
                                            updated_at = excluded.updated_at",
                                        rusqlite::params![
                                            record.id,
                                            acct.external_id,
                                            cand.id,
                                            reason,
                                            acct.name,
                                            acct.institution_name,
                                            acct.mask,
                                            now_str,
                                        ],
                                    )?;
                                    record_account_provider_alias(
                                        conn,
                                        &cand.id,
                                        &acct.name,
                                        &record.id,
                                        &acct.external_id,
                                    )?;
                                    // Copy any preserved privacy-marker aliases for this link onto the
                                    // target account with secondary-link provenance.
                                    conn.execute(
                                        "INSERT OR IGNORE INTO account_provider_aliases
                                            (account_id, alias_name, source_connection_id, source_external_id)
                                         SELECT ?1, alias_name, ?2, ?3
                                         FROM privacy_marker_aliases
                                         WHERE connection_id = ?2 AND external_id = ?3",
                                        rusqlite::params![&cand.id, &record.id, &acct.external_id],
                                    )?;
                                    result.deduplicated_accounts += 1;
                                    if requester_can_see(&cand.visibility, &cand.owner_user_id) {
                                        result.deduplicated_details.push(DeduplicatedAccountInfo {
                                            external_id: acct.external_id.clone(),
                                            source_name: acct.name.clone(),
                                            linked_account_id: cand.id,
                                            linked_account_name: cand.name,
                                            match_reason: reason.to_string(),
                                        });
                                    }
                                    continue;
                                } else {
                                    // Disconnected bank account with no active feed: re-attach directly!
                                    // H38: Clear any stale external_ids from the previous disconnected feed
                                    // before reconciling incoming rows from this new connection.
                                    conn.execute(
                                        "UPDATE transactions SET external_id = NULL, updated_at = ?1
                                         WHERE account_id = ?2 AND external_id IS NOT NULL",
                                        rusqlite::params![now_str, &cand.id],
                                    )?;
                                    conn.execute(
                                        "UPDATE accounts
                                         SET connection_id = ?1, external_id = ?2,
                                             name = CASE WHEN is_name_custom = 1 THEN name ELSE ?3 END,
                                             provider_name = ?3,
                                             mask = COALESCE(?4, mask),
                                             institution_name = ?5,
                                             current_balance_cents = ?6,
                                             available_balance_cents = ?7,
                                             is_manual = 0,
                                             updated_at = ?8
                                         WHERE id = ?9",
                                        rusqlite::params![
                                            record.id,
                                            acct.external_id,
                                            acct.name,
                                            acct.mask,
                                            acct.institution_name,
                                            acct.current_balance_cents,
                                            acct.available_balance_cents,
                                            now_str,
                                            cand.id,
                                        ],
                                    )?;
                                    conn.execute(
                                        "INSERT OR IGNORE INTO account_provider_aliases
                                            (account_id, alias_name, source_connection_id, source_external_id)
                                         SELECT ?1, alias_name, '', ''
                                         FROM privacy_marker_aliases
                                         WHERE connection_id = ?2 AND external_id = ?3",
                                        rusqlite::params![&cand.id, &record.id, &acct.external_id],
                                    )?;
                                    if consume_retained_private {
                                        conn.execute(
                                            "DELETE FROM connection_account_links
                                             WHERE connection_id = ?1 AND external_id = ?2
                                               AND action = 'separate' AND match_reason = 'retained_private'",
                                            rusqlite::params![record.id, acct.external_id],
                                        )?;
                                    }
                                    conn.execute(
                                        "INSERT INTO account_balances (id, account_id, as_of_date, balance_cents, source)
                                         VALUES (?1, ?2, ?3, ?4, 'sync')
                                         ON CONFLICT(account_id, as_of_date) DO UPDATE SET balance_cents = excluded.balance_cents, source = 'sync'",
                                        rusqlite::params![
                                            format!("bal-{}", Uuid::new_v4()),
                                            cand.id,
                                            today,
                                            acct.current_balance_cents,
                                        ],
                                    )?;
                                    if record.cursor_json.is_some() {
                                        reset_cursor_for_backfill = true;
                                    }
                                    ext_to_local_acct.insert(acct.external_id.clone(), cand.id.clone());
                                    newly_synced_account_ids.push(cand.id);
                                    result.updated_accounts += 1;
                                    continue;
                                }
                            }
                        }
                    }

                    let local_id = format!("acct-{}", Uuid::new_v4());
                    let new_visibility =
                        if separated_as_private || ambiguous_private_exts.contains(&acct.external_id)
                        {
                            AccountVisibility::Private
                        } else {
                            AccountVisibility::Shared
                        };
                    conn.execute(
                        "INSERT INTO accounts (
                            id, connection_id, owner_user_id, visibility, external_id, name, mask,
                            institution_name, account_type, account_subtype, currency,
                            current_balance_cents, available_balance_cents, is_manual, is_hidden,
                            is_name_custom, provider_name, created_at, updated_at
                         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, 0, 0, 0, ?6, ?14, ?15)",
                        rusqlite::params![
                            local_id,
                            record.id,
                            record.owner_user_id,
                            new_visibility.as_str(),
                            acct.external_id,
                            acct.name,
                            acct.mask,
                            acct.institution_name,
                            acct.account_type.as_str(),
                            acct.account_subtype,
                            acct.currency,
                            acct.current_balance_cents,
                            acct.available_balance_cents,
                            now_str,
                            now_str,
                        ],
                    )?;
                    // Copy any preserved historical aliases from the privacy marker back onto
                    // the rematerialized/separated account BEFORE deleting `retained_private`
                    // cascades `privacy_marker_aliases` away.
                    if separated_as_private {
                        conn.execute(
                            "INSERT OR IGNORE INTO account_provider_aliases
                                (account_id, alias_name, source_connection_id, source_external_id)
                             SELECT ?1, alias_name, '', ''
                             FROM privacy_marker_aliases
                             WHERE connection_id = ?2 AND external_id = ?3",
                            rusqlite::params![&local_id, &record.id, &acct.external_id],
                        )?;
                    }
                    if consume_retained_private {
                        conn.execute(
                            "DELETE FROM connection_account_links
                             WHERE connection_id = ?1 AND external_id = ?2
                               AND action = 'separate' AND match_reason = 'retained_private'",
                            rusqlite::params![record.id, acct.external_id],
                        )?;
                    }

                    conn.execute(
                        "INSERT INTO account_balances (id, account_id, as_of_date, balance_cents, source)
                         VALUES (?1, ?2, ?3, ?4, 'sync')
                         ON CONFLICT(account_id, as_of_date) DO UPDATE SET balance_cents = excluded.balance_cents, source = 'sync'",
                        rusqlite::params![
                            format!("bal-{}", Uuid::new_v4()),
                            local_id,
                            today,
                            acct.current_balance_cents,
                        ],
                    )?;

                    ext_to_local_acct.insert(acct.external_id.clone(), local_id.clone());
                    newly_synced_account_ids.push(local_id);
                    result.updated_accounts += 1;
                }

                // Group incoming transactions by local account ID and reconcile.
                let mut by_acct: HashMap<String, Vec<hearth_connectors::ConnectorTransaction>> =
                    HashMap::new();
                for tx in &batch.transactions {
                    if let Some(local_id) = ext_to_local_acct.get(&tx.account_external_id) {
                        by_acct.entry(local_id.clone()).or_default().push(tx.clone());
                    }
                }

                if !batch.removed_external_ids.is_empty() {
                    for account in ext_to_local_acct.values() {
                        by_acct.entry(account.clone()).or_default();
                    }
                }
                let rec_cfg = ReconcileConfig::default();
                for (acct_id, txs) in by_acct {
                    let summary = apply_reconciliation_to_db(
                        conn,
                        &acct_id,
                        &txs,
                        &batch.removed_external_ids,
                        &rec_cfg,
                    )?;
                    result.added += summary.inserted;
                    result.promoted_pending += summary.promoted_pending;
                }

                for local_id in ext_to_local_acct.values() {
                    if !newly_synced_account_ids.contains(local_id) {
                        newly_synced_account_ids.push(local_id.clone());
                    }
                }

                let warning_summary = if batch.warnings.is_empty() {
                    None
                } else {
                    Some(batch.warnings.join("; "))
                };
                if reset_cursor_for_backfill {
                    conn.execute(
                        "UPDATE connections
                         SET status = 'healthy', last_sync_at = ?1, last_error = ?2,
                             cursor_json = NULL, updated_at = ?1
                         WHERE id = ?3",
                        rusqlite::params![now_str, warning_summary, record.id],
                    )?;
                } else {
                    conn.execute(
                        "UPDATE connections
                         SET status = 'healthy', last_sync_at = ?1, last_error = ?2,
                             cursor_json = COALESCE(?3, cursor_json), updated_at = ?1
                         WHERE id = ?4",
                        rusqlite::params![now_str, warning_summary, batch.next_cursor, record.id],
                    )?;
                }
                batch_tx.commit()?;
            }
        }

        if retry_for_cursor_reset {
            continue;
        }
        final_result = Some((result, newly_synced_account_ids, record.id));
        break;
    }

    let (result, newly_synced_account_ids, conn_id) = final_result.ok_or_else(|| {
        ApiError::conflict("Connection sync state changed concurrently; retry sync.")
    })?;

    // Post-sync pipeline: transfer pairing -> rules -> history -> deterministic -> bounded concurrent AI.
    if run_categorization && (result.added > 0 || result.promoted_pending > 0) {
        let _ = run_categorization_pipeline(
            state,
            CategorizeOptions {
                account_ids: if newly_synced_account_ids.is_empty() {
                    None
                } else {
                    Some(newly_synced_account_ids.clone())
                },
                user_id: None,
                recategorize_suggested: false,
                detect_transfers: true,
                max_inline_ai_groups: Some(40),
            },
        )
        .await;
    }

    if emit_completed_sse {
        state.emit_event(
            "sync_completed",
            serde_json::json!({
                "connection_id": conn_id,
                "added": result.added,
                "promoted_pending": result.promoted_pending,
                "updated_accounts": result.updated_accounts,
            }),
        );
    }

    Ok((result, newly_synced_account_ids))
}

#[derive(Debug, Serialize)]
struct DuplicateAccountSuggestion {
    primary_account_id: String,
    primary_account_name: String,
    primary_connection_id: String,
    primary_institution_name: String,
    primary_balance_cents: i64,
    primary_transaction_count: usize,
    duplicate_account_id: String,
    duplicate_account_name: String,
    duplicate_connection_id: String,
    duplicate_institution_name: String,
    duplicate_balance_cents: i64,
    duplicate_transaction_count: usize,
    institution_name: String,
    account_type: String,
    mask: Option<String>,
    match_reason: String,
    overlapping_transactions: usize,
    merge_revision: String,
    blockers: Vec<String>,
    keep_primary_blockers: Vec<String>,
    swap_merge_revision: String,
    swap_blockers: Vec<String>,
    swap_keep_primary_blockers: Vec<String>,
}

type OverlapTxRow = (String, String, i64, String, String, String);

fn load_overlap_txs(conn: &rusqlite::Connection, id: &str) -> Vec<OverlapTxRow> {
    let Ok(mut stmt) = conn.prepare_cached(
        "SELECT id, posted_date, amount_cents, merchant_name, raw_name, currency
         FROM transactions WHERE account_id = ?1 AND is_hidden = 0 AND parent_transaction_id IS NULL",
    ) else {
        return Vec::new();
    };
    let res = match stmt.query_map([id], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, i64>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, String>(4)?,
            r.get::<_, String>(5)?,
        ))
    }) {
        Ok(rows) => rows.flatten().collect(),
        Err(_) => Vec::new(),
    };
    res
}

fn count_overlap_from_rows(a_txs: &[OverlapTxRow], b_txs: &[OverlapTxRow]) -> usize {
    // H72: Use order-independent maximum-cardinality bipartite matching for manual duplicate suggestions too.
    let mut b_by_bucket: HashMap<(&str, i64, String), Vec<usize>> = HashMap::new();
    for (r_idx, (_, date_b, amt_b, _, _, curr_b)) in b_txs.iter().enumerate() {
        b_by_bucket
            .entry((date_b.as_str(), *amt_b, curr_b.to_ascii_uppercase()))
            .or_default()
            .push(r_idx);
    }
    let mut adj: Vec<Vec<usize>> = vec![Vec::new(); a_txs.len()];
    for (l_idx, (_, date_a, amt_a, merch_a, raw_a, curr_a)) in a_txs.iter().enumerate() {
        if let Some(bucket) = b_by_bucket.get(&(
            date_a.as_str(),
            *amt_a,
            curr_a.to_ascii_uppercase(),
        )) {
            for &r_idx in bucket {
                let (_, _, _, merch_b, raw_b, _) = &b_txs[r_idx];
                let sim = merchant_similarity(merch_a, merch_b)
                    .max(merchant_similarity(raw_a, raw_b))
                    .max(merchant_similarity(merch_a, raw_b))
                    .max(merchant_similarity(raw_a, merch_b));
                if sim >= 0.70 {
                    adj[l_idx].push(r_idx);
                }
            }
        }
    }
    max_bipartite_matching(a_txs.len(), b_txs.len(), &adj)
}

fn count_account_tx_overlap(
    conn: &rusqlite::Connection,
    acct_a: &str,
    acct_b: &str,
) -> usize {
    let a_txs = load_overlap_txs(conn, acct_a);
    let b_txs = load_overlap_txs(conn, acct_b);
    count_overlap_from_rows(&a_txs, &b_txs)
}

fn count_account_tx_overlap_cached(
    conn: &rusqlite::Connection,
    acct_a: &str,
    acct_b: &str,
    cache: &mut HashMap<String, Vec<OverlapTxRow>>,
) -> usize {
    if !cache.contains_key(acct_a) {
        cache.insert(acct_a.to_string(), load_overlap_txs(conn, acct_a));
    }
    if !cache.contains_key(acct_b) {
        cache.insert(acct_b.to_string(), load_overlap_txs(conn, acct_b));
    }
    let a_txs = &cache[acct_a];
    let b_txs = &cache[acct_b];
    count_overlap_from_rows(a_txs, b_txs)
}

#[derive(Debug)]
struct MergeTxRow {
    id: String,
    parent_transaction_id: Option<String>,
    external_id: Option<String>,
    fingerprint: String,
    posted_date: String,
    amount_cents: i64,
    currency: String,
    merchant_name: String,
    raw_name: String,
    category_id: Option<String>,
    user_locked_category: i64,
    is_reviewed: i64,
    is_hidden: i64,
    is_transfer: i64,
    is_pending: i64,
    notes: String,
    transfer_pair_id: Option<String>,
}

struct MergeTxPair {
    dup_tx_id: String,
    prim_tx_id: String,
    copy_notes: Option<String>,
    copy_category: Option<String>,
    copy_lock: bool,
    copy_reviewed: bool,
    copy_transfer_pair: Option<String>,
    copy_is_transfer: bool,
}

struct DuplicateMergePlan {
    blockers: Vec<String>,
    keep_primary_blockers: Vec<String>,
    primary_tx_count: usize,
    dup_tx_count: usize,
    move_root_ids: Vec<String>,
    merge_pairs: Vec<MergeTxPair>,
}

fn load_merge_tx_rows(conn: &rusqlite::Connection, account_id: &str) -> ApiResult<Vec<MergeTxRow>> {
    let mut stmt = conn.prepare(
        "SELECT id, parent_transaction_id, external_id, fingerprint, posted_date, amount_cents,
                currency, merchant_name, raw_name, category_id, user_locked_category,
                is_reviewed, is_hidden, is_transfer, is_pending, notes, transfer_pair_id
         FROM transactions
         WHERE account_id = ?1
         ORDER BY posted_date ASC, id ASC",
    )?;
    let rows = stmt
        .query_map([account_id], |r| {
            Ok(MergeTxRow {
                id: r.get(0)?,
                parent_transaction_id: r.get(1)?,
                external_id: r.get(2)?,
                fingerprint: r.get(3)?,
                posted_date: r.get(4)?,
                amount_cents: r.get(5)?,
                currency: r.get(6)?,
                merchant_name: r.get(7)?,
                raw_name: r.get(8)?,
                category_id: r.get(9)?,
                user_locked_category: r.get(10)?,
                is_reviewed: r.get(11)?,
                is_hidden: r.get(12)?,
                is_transfer: r.get(13)?,
                is_pending: r.get(14)?,
                notes: r.get(15)?,
                transfer_pair_id: r.get(16)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn compute_merge_revision(
    conn: &rusqlite::Connection,
    primary_id: &str,
    dup_id: &str,
) -> ApiResult<String> {
    let (fwd, _) = compute_merge_revision_pair(conn, primary_id, dup_id)?;
    Ok(fwd)
}

/// Computes both `(primary_id, dup_id)` and `(dup_id, primary_id)` merge revisions
/// from a single symmetric 6-query snapshot instead of querying twice.
fn compute_merge_revision_pair(
    conn: &rusqlite::Connection,
    primary_id: &str,
    dup_id: &str,
) -> ApiResult<(String, String)> {
    #[derive(Serialize)]
    struct RevAcct {
        id: String,
        conn_id: Option<String>,
        ext_id: Option<String>,
        owner: String,
        vis: String,
        hidden: i64,
        acct_type: String,
        currency: String,
        inst: String,
        mask: Option<String>,
        bal: i64,
        updated_at: String,
    }
    let mut acct_stmt = conn.prepare_cached(
        "SELECT id, connection_id, external_id, owner_user_id, visibility, is_hidden,
                account_type, currency, institution_name, mask, current_balance_cents, updated_at
         FROM accounts WHERE id IN (?1, ?2) ORDER BY id ASC",
    )?;
    let accts: Vec<RevAcct> = acct_stmt
        .query_map(rusqlite::params![primary_id, dup_id], |r| {
            Ok(RevAcct {
                id: r.get(0)?,
                conn_id: r.get(1)?,
                ext_id: r.get(2)?,
                owner: r.get(3)?,
                vis: r.get(4)?,
                hidden: r.get(5)?,
                acct_type: r.get(6)?,
                currency: r.get(7)?,
                inst: r.get(8)?,
                mask: r.get(9)?,
                bal: r.get(10)?,
                updated_at: r.get(11)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    #[derive(Serialize)]
    struct RevTx {
        id: String,
        acct_id: String,
        parent_id: Option<String>,
        ext_id: Option<String>,
        posted_date: String,
        amount_cents: i64,
        currency: String,
        merchant_name: String,
        category_id: Option<String>,
        locked: i64,
        reviewed: i64,
        hidden: i64,
        is_transfer: i64,
        is_pending: i64,
        notes: String,
        transfer_pair_id: Option<String>,
        updated_at: String,
    }
    let mut tx_stmt = conn.prepare_cached(
        "SELECT id, account_id, parent_transaction_id, external_id, posted_date, amount_cents,
                currency, merchant_name, category_id, user_locked_category, is_reviewed, is_hidden,
                is_transfer, is_pending, notes, transfer_pair_id, updated_at
         FROM transactions WHERE account_id IN (?1, ?2) ORDER BY id ASC",
    )?;
    let txs: Vec<RevTx> = tx_stmt
        .query_map(rusqlite::params![primary_id, dup_id], |r| {
            Ok(RevTx {
                id: r.get(0)?,
                acct_id: r.get(1)?,
                parent_id: r.get(2)?,
                ext_id: r.get(3)?,
                posted_date: r.get(4)?,
                amount_cents: r.get(5)?,
                currency: r.get(6)?,
                merchant_name: r.get(7)?,
                category_id: r.get(8)?,
                locked: r.get(9)?,
                reviewed: r.get(10)?,
                hidden: r.get(11)?,
                is_transfer: r.get(12)?,
                is_pending: r.get(13)?,
                notes: r.get(14)?,
                transfer_pair_id: r.get(15)?,
                updated_at: r.get(16)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut asset_stmt = conn.prepare_cached(
        "SELECT account_id, loan_id FROM asset_links
         WHERE loan_id IN (?1, ?2) ORDER BY account_id ASC",
    )?;
    let asset_links: Vec<(String, Option<String>)> = asset_stmt
        .query_map(rusqlite::params![primary_id, dup_id], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut pending_stmt = conn.prepare_cached(
        "SELECT mph.transaction_id, mph.posted_date, mph.amount_cents
         FROM monarch_pending_history mph
         JOIN transactions t ON t.id = mph.transaction_id
         WHERE t.account_id IN (?1, ?2)
         ORDER BY mph.transaction_id ASC",
    )?;
    let pending_hist: Vec<(String, String, i64)> = pending_stmt
        .query_map(rusqlite::params![primary_id, dup_id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut bal_stmt = conn.prepare_cached(
        "SELECT id, account_id, as_of_date, balance_cents, source
         FROM account_balances WHERE account_id IN (?1, ?2) ORDER BY id ASC",
    )?;
    let bals: Vec<(String, String, String, i64, String)> = bal_stmt
        .query_map(rusqlite::params![primary_id, dup_id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut link_stmt = conn.prepare_cached(
        "SELECT connection_id, external_id, account_id, action
         FROM connection_account_links WHERE account_id IN (?1, ?2)
         ORDER BY connection_id ASC, external_id ASC",
    )?;
    let links: Vec<(String, String, Option<String>, String)> = link_stmt
        .query_map(rusqlite::params![primary_id, dup_id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let fwd_bytes = serde_json::to_vec(&(
        primary_id,
        dup_id,
        &accts,
        &txs,
        &asset_links,
        &pending_hist,
        &bals,
        &links,
    ))?;
    let swap_bytes = serde_json::to_vec(&(
        dup_id,
        primary_id,
        &accts,
        &txs,
        &asset_links,
        &pending_hist,
        &bals,
        &links,
    ))?;
    Ok((
        hex::encode(Sha256::digest(fwd_bytes)),
        hex::encode(Sha256::digest(swap_bytes)),
    ))
}

struct SymmetricPairMergeChecks {
    has_asset_link_collision: bool,
    has_balance_conflict: bool,
    has_monarch_acct_collision: bool,
    has_monarch_tx_collision: bool,
    pending_hist_by_tx: HashMap<String, (String, i64)>,
}

fn load_symmetric_pair_merge_checks(
    conn: &rusqlite::Connection,
    acct_a: &str,
    acct_b: &str,
) -> ApiResult<SymmetricPairMergeChecks> {
    let pending_hist_by_tx: HashMap<String, (String, i64)> = {
        let mut stmt = conn.prepare_cached(
            "SELECT mph.transaction_id, mph.posted_date, mph.amount_cents
             FROM monarch_pending_history mph
             JOIN transactions t ON t.id = mph.transaction_id
             WHERE t.account_id IN (?1, ?2)",
        )?;
        let out = stmt
            .query_map(rusqlite::params![acct_a, acct_b], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    (r.get::<_, String>(1)?, r.get::<_, i64>(2)?),
                ))
            })?
            .collect::<Result<HashMap<_, _>, _>>()?;
        out
    };
    let has_asset_link_collision: bool = conn
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM asset_links WHERE loan_id = ?1)
                    AND EXISTS(SELECT 1 FROM asset_links WHERE loan_id = ?2)",
        )?
        .query_row(rusqlite::params![acct_a, acct_b], |r| r.get(0))?;
    let has_balance_conflict: bool = conn
        .prepare_cached(
            "SELECT EXISTS(
                SELECT 1 FROM account_balances d
                JOIN account_balances p ON p.account_id = ?1 AND p.as_of_date = d.as_of_date
                WHERE d.account_id = ?2 AND d.balance_cents != p.balance_cents
            )",
        )?
        .query_row(rusqlite::params![acct_a, acct_b], |r| r.get(0))?;
    let has_monarch_acct_collision: bool = conn
        .prepare_cached(
            "SELECT EXISTS(
                SELECT 1 FROM monarch_account_links d
                JOIN monarch_account_links p
                  ON p.user_id = d.user_id AND p.source_name = d.source_name
                WHERE d.account_id = ?2 AND p.account_id = ?1
            )",
        )?
        .query_row(rusqlite::params![acct_a, acct_b], |r| r.get(0))?;
    let has_monarch_tx_collision: bool = conn
        .prepare_cached(
            "SELECT EXISTS(
                SELECT 1 FROM monarch_transaction_links d
                JOIN monarch_transaction_links p
                  ON p.account_id = ?1 AND p.source_key = d.source_key
                WHERE d.account_id = ?2
            )",
        )?
        .query_row(rusqlite::params![acct_a, acct_b], |r| r.get(0))?;
    Ok(SymmetricPairMergeChecks {
        has_asset_link_collision,
        has_balance_conflict,
        has_monarch_acct_collision,
        has_monarch_tx_collision,
        pending_hist_by_tx,
    })
}

fn plan_duplicate_merge(
    conn: &rusqlite::Connection,
    primary_id: &str,
    dup_id: &str,
    prim_conn_id: &str,
    dup_conn_id: &str,
    dup_external_id: Option<&str>,
) -> ApiResult<DuplicateMergePlan> {
    let prim_txs = load_merge_tx_rows(conn, primary_id)?;
    let dup_txs = load_merge_tx_rows(conn, dup_id)?;
    let shared = load_symmetric_pair_merge_checks(conn, primary_id, dup_id)?;
    plan_duplicate_merge_with_shared(
        conn,
        primary_id,
        dup_id,
        prim_conn_id,
        dup_conn_id,
        dup_external_id,
        &prim_txs,
        &dup_txs,
        &shared,
    )
}

#[allow(clippy::too_many_arguments)]
fn plan_duplicate_merge_pair(
    conn: &rusqlite::Connection,
    primary_id: &str,
    dup_id: &str,
    prim_conn_id: &str,
    dup_conn_id: &str,
    prim_external_id: Option<&str>,
    dup_external_id: Option<&str>,
) -> ApiResult<(DuplicateMergePlan, DuplicateMergePlan)> {
    let prim_txs = load_merge_tx_rows(conn, primary_id)?;
    let dup_txs = load_merge_tx_rows(conn, dup_id)?;
    let shared = load_symmetric_pair_merge_checks(conn, primary_id, dup_id)?;
    let fwd = plan_duplicate_merge_with_shared(
        conn,
        primary_id,
        dup_id,
        prim_conn_id,
        dup_conn_id,
        dup_external_id,
        &prim_txs,
        &dup_txs,
        &shared,
    )?;
    let swap = plan_duplicate_merge_with_shared(
        conn,
        dup_id,
        primary_id,
        dup_conn_id,
        prim_conn_id,
        prim_external_id,
        &dup_txs,
        &prim_txs,
        &shared,
    )?;
    Ok((fwd, swap))
}

#[allow(clippy::too_many_arguments)]
fn plan_duplicate_merge_with_shared(
    conn: &rusqlite::Connection,
    primary_id: &str,
    dup_id: &str,
    prim_conn_id: &str,
    dup_conn_id: &str,
    dup_external_id: Option<&str>,
    prim_txs: &[MergeTxRow],
    dup_txs: &[MergeTxRow],
    shared: &SymmetricPairMergeChecks,
) -> ApiResult<DuplicateMergePlan> {
    let mut blockers: Vec<String> = Vec::new();
    let mut keep_primary_blockers: Vec<String> = Vec::new();
    let primary_tx_count = prim_txs.len();
    let dup_tx_count = dup_txs.len();

    let mut split_parents: HashSet<String> = HashSet::new();
    for t in prim_txs.iter().chain(dup_txs.iter()) {
        if let Some(ref pid) = t.parent_transaction_id {
            split_parents.insert(pid.clone());
        }
    }

    let mut matched_prim_ids: HashSet<String> = HashSet::new();
    let mut move_root_ids: Vec<String> = Vec::new();
    let mut merge_pairs: Vec<MergeTxPair> = Vec::new();
    let mut split_conflict = false;
    let mut edit_conflict = false;
    let mut settlement_conflict = false;
    let mut pending_hist_conflict = false;
    let mut ambiguous_tx_conflict = false;
    let mut ext_id_collision = false;

    let prim_ext_ids: HashSet<String> = prim_txs
        .iter()
        .filter_map(|p| p.external_id.clone())
        .collect();
    let prim_roots: Vec<&MergeTxRow> = prim_txs
        .iter()
        .filter(|p| p.parent_transaction_id.is_none())
        .collect();
    let dup_roots: Vec<&MergeTxRow> = dup_txs
        .iter()
        .filter(|d| d.parent_transaction_id.is_none())
        .collect();

    // Complete bidirectional, order-independent candidate matching (H31 + H32 + H39):
    // 1. Treat external IDs as provider-scoped: equal external_id / fingerprint only qualifies
    //    when currency, posted_date, AND amount_cents all agree. Conflicting external IDs remain
    //    unmatched and fail the M23a/H31 external-ID collision check (409).
    // 2. Build the COMPLETE plausible candidate graph across ALL root transactions (both exact
    //    and fuzzy candidates together, never short-circuiting on exact_id alone) so mixed exact
    //    and fuzzy repeated same-day purchases are always flagged symmetrically in both
    //    orientations (H32 + H39).
    let mut dup_candidates: HashMap<&str, Vec<(&MergeTxRow, bool)>> = HashMap::new();
    let mut prim_candidates: HashMap<&str, Vec<&str>> = HashMap::new();

    for d in &dup_roots {
        let edges: Vec<(&MergeTxRow, bool)> = prim_roots
            .iter()
            .copied()
            .filter_map(|p| {
                if !p.currency.eq_ignore_ascii_case(&d.currency)
                    || p.posted_date != d.posted_date
                    || p.amount_cents != d.amount_cents
                {
                    return None;
                }
                let exact_id = p.fingerprint == d.fingerprint
                    || (p.external_id.is_some() && p.external_id == d.external_id);
                let sim = merchant_similarity(&p.merchant_name, &d.merchant_name)
                    .max(merchant_similarity(&p.raw_name, &d.raw_name))
                    .max(merchant_similarity(&p.merchant_name, &d.raw_name))
                    .max(merchant_similarity(&p.raw_name, &d.merchant_name));
                if !exact_id && sim < 0.70 {
                    return None;
                }
                let exact_name_eq =
                    p.merchant_name.trim().eq_ignore_ascii_case(d.merchant_name.trim())
                        && p.raw_name.trim().eq_ignore_ascii_case(d.raw_name.trim());
                let is_weak_fuzzy = !exact_id && !exact_name_eq;
                Some((p, is_weak_fuzzy))
            })
            .collect();

        for (p, _) in &edges {
            prim_candidates
                .entry(p.id.as_str())
                .or_default()
                .push(d.id.as_str());
        }
        dup_candidates.insert(d.id.as_str(), edges);
    }

    let pending_hist_by_tx = &shared.pending_hist_by_tx;

    for d in &dup_roots {
        let edges = dup_candidates
            .get(d.id.as_str())
            .map(Vec::as_slice)
            .unwrap_or(&[]);

        let matched = if edges.len() > 1 {
            ambiguous_tx_conflict = true;
            None
        } else if edges.len() == 1 {
            let (p, is_weak_fuzzy) = edges[0];
            let reverse_count = prim_candidates
                .get(p.id.as_str())
                .map(Vec::len)
                .unwrap_or(0);
            if reverse_count > 1 || is_weak_fuzzy {
                ambiguous_tx_conflict = true;
                None
            } else {
                Some(p)
            }
        } else {
            None
        };

        if let Some(p) = matched {
            matched_prim_ids.insert(p.id.clone());
            if split_parents.contains(&d.id) || split_parents.contains(&p.id) {
                split_conflict = true;
                continue;
            }
            if d.is_pending != p.is_pending {
                settlement_conflict = true;
                continue;
            }
            let d_note = d.notes.trim();
            let p_note = p.notes.trim();
            let notes_conflict = !d_note.is_empty() && !p_note.is_empty() && d_note != p_note;
            let cat_conflict = d.category_id.is_some()
                && p.category_id.is_some()
                && d.category_id != p.category_id;
            let lock_conflict = d.user_locked_category != 0 && d.category_id != p.category_id;
            let hidden_conflict = d.is_hidden != p.is_hidden;
            let transfer_pair_conflict = d.transfer_pair_id.is_some()
                && p.transfer_pair_id.is_some()
                && d.transfer_pair_id != p.transfer_pair_id;
            let transfer_flag_conflict = d.is_transfer != p.is_transfer
                && !(p.transfer_pair_id.is_none() && d.transfer_pair_id.is_some() && d.is_transfer != 0);
            // Any differing merchant_name on overlapping transactions blocks merge so neither
            // custom renames nor explicit edits back to raw_name are ever silently discarded.
            let merchant_conflict = d.merchant_name.trim() != p.merchant_name.trim();

            if notes_conflict
                || cat_conflict
                || lock_conflict
                || hidden_conflict
                || transfer_pair_conflict
                || transfer_flag_conflict
                || merchant_conflict
            {
                edit_conflict = true;
                continue;
            }

            // Check for conflicting Monarch pending-history snapshots on overlapping rows.
            let p_mph = pending_hist_by_tx.get(&p.id);
            let d_mph = pending_hist_by_tx.get(&d.id);
            if let (Some(pm), Some(dm)) = (p_mph, d_mph) {
                if pm != dm {
                    pending_hist_conflict = true;
                    continue;
                }
            }

            merge_pairs.push(MergeTxPair {
                dup_tx_id: d.id.clone(),
                prim_tx_id: p.id.clone(),
                copy_notes: if p_note.is_empty() && !d_note.is_empty() {
                    Some(d.notes.clone())
                } else {
                    None
                },
                copy_category: if p.category_id.is_none() {
                    d.category_id.clone()
                } else {
                    None
                },
                copy_lock: p.user_locked_category == 0 && d.user_locked_category != 0,
                copy_reviewed: p.is_reviewed == 0 && d.is_reviewed != 0,
                copy_transfer_pair: if p.transfer_pair_id.is_none() {
                    d.transfer_pair_id.clone()
                } else {
                    None
                },
                copy_is_transfer: p.is_transfer == 0 && d.is_transfer != 0,
            });
        } else {
            // Check M23a: moving an unmatched transaction whose external_id already exists
            // on primary would violate UNIQUE(account_id, external_id).
            if d.external_id.as_ref().is_some_and(|e| prim_ext_ids.contains(e)) {
                ext_id_collision = true;
            }
            move_root_ids.push(d.id.clone());
        }
    }
    // Also check split descendants of moved roots for external_id collisions against primary.
    for d in dup_txs {
        if d.parent_transaction_id.is_some()
            && d.external_id.as_ref().is_some_and(|e| prim_ext_ids.contains(e))
        {
            ext_id_collision = true;
        }
    }

    if ambiguous_tx_conflict {
        blockers.push(
            "Ambiguous or fuzzy-only overlapping transactions (e.g. repeated same-day purchases or differing merchant descriptions) require manual review before merging."
                .to_string(),
        );
    }
    if ext_id_collision {
        blockers.push(
            "An unmatched transaction shares a provider external ID with a different transaction on the primary account; resolve before merging."
                .to_string(),
        );
    }
    if split_conflict {
        blockers.push(
            "Overlapping split transactions exist on both accounts; reconcile splits before merging."
                .to_string(),
        );
    }
    if settlement_conflict {
        blockers.push(
            "Overlapping transactions have differing pending/posted settlement state; wait for settlement before merging."
                .to_string(),
        );
    }
    if edit_conflict {
        blockers.push(
            "Conflicting user edits (notes, categories, locks, visibility, merchant names, reviews, or transfers) exist on overlapping transactions; reconcile them before merging."
                .to_string(),
        );
    }
    if pending_hist_conflict {
        blockers.push(
            "Conflicting Monarch pending-history snapshots exist on overlapping transactions; resolve before merging."
                .to_string(),
        );
    }

    // M23b: Check asset_links loan_id uniqueness collision (both loans linked to assets).
    if shared.has_asset_link_collision {
        let msg = "Both loan accounts are linked to tracked assets; unlink one asset before merging."
            .to_string();
        blockers.push(msg.clone());
        keep_primary_blockers.push(msg);
    }

    if shared.has_balance_conflict {
        blockers.push(
            "Conflicting balance snapshots exist on the same date; reconcile balances before merging."
                .to_string(),
        );
    }

    let has_monarch_acct_collision = shared.has_monarch_acct_collision;
    let has_monarch_tx_collision = shared.has_monarch_tx_collision;
    let has_monarch_journal: bool = conn.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM monarch_import_changes
            WHERE entity = 'accounts' AND key1 = ?1
        )",
        [dup_id],
        |r| r.get(0),
    )?;
    let has_dup_monarch_data_journal: bool = conn.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM monarch_import_changes
            WHERE entity IN ('monarch_manual_accounts', 'monarch_transaction_links') AND key1 = ?1
        ) OR EXISTS(
            SELECT 1 FROM monarch_import_changes c
            JOIN transactions t ON t.id = c.key1
            WHERE c.entity IN ('transactions', 'transaction_tags', 'monarch_pending_history', 'monarch_statement_merchants')
              AND t.account_id = ?1
        ) OR EXISTS(
            SELECT 1 FROM monarch_import_changes c
            JOIN account_balances b ON b.id = c.key1
            WHERE c.entity = 'account_balances'
              AND b.account_id = ?1
        ) OR EXISTS(
            SELECT 1 FROM monarch_import_changes c
            JOIN monarch_account_links l ON l.user_id = c.key1 AND l.source_name = c.key2
            WHERE c.entity = 'monarch_account_links'
              AND l.account_id = ?1
        ) OR EXISTS(
            SELECT 1 FROM monarch_import_changes
            WHERE entity = 'monarch_account_links'
              AND before_json IS NOT NULL
              AND json_extract(before_json, '$.account_id') = ?1
        )",
        [dup_id],
        |r| r.get(0),
    )?;
    let monarch_blocker_msg = "Monarch import provenance conflicts with merging this account; resolve or forget the conflicting import first.";
    if has_monarch_acct_collision || has_monarch_tx_collision || has_monarch_journal {
        blockers.push(monarch_blocker_msg.to_string());
        keep_primary_blockers.push(monarch_blocker_msg.to_string());
    } else if has_dup_monarch_data_journal {
        keep_primary_blockers.push(
            "This duplicate account contains Monarch-imported history; swap the winner to keep it, or forget the Monarch import first."
                .to_string(),
        );
    }

    let has_link_collision: bool = conn.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM connection_account_links l1
            WHERE l1.account_id = ?2 AND l1.action = 'linked'
              AND (
                  l1.connection_id = ?3
                  OR EXISTS(
                      SELECT 1 FROM connection_account_links l2
                      WHERE l2.connection_id = l1.connection_id
                        AND l2.account_id = ?1
                        AND l2.action = 'linked'
                  )
              )
        )",
        rusqlite::params![primary_id, dup_id, prim_conn_id],
        |r| r.get(0),
    )?;
    let has_dup_conn_link_collision: bool = conn.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM connection_account_links
            WHERE connection_id = ?1 AND account_id = ?2 AND action = 'linked'
              AND external_id != COALESCE(?3, '')
        )",
        rusqlite::params![dup_conn_id, primary_id, dup_external_id],
        |r| r.get(0),
    )?;
    if has_link_collision || has_dup_conn_link_collision {
        let msg = "Another bank connection already links to both accounts; separate the conflicting link first."
            .to_string();
        blockers.push(msg.clone());
        keep_primary_blockers.push(msg);
    }

    Ok(DuplicateMergePlan {
        blockers,
        keep_primary_blockers,
        primary_tx_count,
        dup_tx_count,
        move_root_ids,
        merge_pairs,
    })
}

fn evaluate_duplicate_pair_evidence(
    conn: &rusqlite::Connection,
    primary: &DedupCandidate,
    dup: &DedupCandidate,
) -> Option<(&'static str, Option<String>, usize)> {
    evaluate_duplicate_pair_evidence_with_cache(conn, primary, dup, None)
}

fn evaluate_duplicate_pair_evidence_with_cache(
    conn: &rusqlite::Connection,
    primary: &DedupCandidate,
    dup: &DedupCandidate,
    overlap_cache: Option<&mut HashMap<String, Vec<OverlapTxRow>>>,
) -> Option<(&'static str, Option<String>, usize)> {
    if primary.id == dup.id
        || primary.connection_id.is_none()
        || dup.connection_id.is_none()
        || primary.visibility != dup.visibility
        || !dup.currency.eq_ignore_ascii_case(&primary.currency)
        || dup.account_type != primary.account_type
        || !institutions_match(&dup.institution_name, &primary.institution_name)
    {
        return None;
    }
    let same_conn = primary.connection_id == dup.connection_id;
    let (prim_mask, prim_provider_label) = candidate_provider_identity(primary);
    let (dup_mask, dup_provider_label) = candidate_provider_identity(dup);
    if let (Some(a), Some(b)) = (&prim_mask, &dup_mask) {
        if a != b {
            return None;
        }
    }
    let mask_matches = matches!((&prim_mask, &dup_mask), (Some(a), Some(b)) if a == b);
    let name_matches = !dup_provider_label.is_empty()
        && dup_provider_label.chars().count() >= 4
        && dup_provider_label == prim_provider_label;
    let bal_close = balances_close(primary.current_balance_cents, dup.current_balance_cents);
    let tx_overlap = match overlap_cache {
        Some(cache) => count_account_tx_overlap_cached(conn, &primary.id, &dup.id, cache),
        None => count_account_tx_overlap(conn, &primary.id, &dup.id),
    };
    let reason = if same_conn {
        same_connection_duplicate_reason(
            &primary.institution_name,
            &dup.institution_name,
            mask_matches,
            name_matches,
            bal_close,
            tx_overlap,
        )
    } else if mask_matches && tx_overlap >= 1 {
        Some("mask+transactions")
    } else if mask_matches && name_matches {
        Some("mask+name")
    } else if mask_matches && bal_close {
        Some("mask+balance")
    } else if tx_overlap >= 2 {
        Some("transactions")
    } else {
        None
    };
    reason.map(|r| (r, prim_mask, tx_overlap))
}

fn user_can_merge_pair(
    user: &hearth_core::types::User,
    primary: &DedupCandidate,
    dup: &DedupCandidate,
) -> bool {
    if primary.visibility != dup.visibility {
        return false;
    }
    if primary.visibility == "private" {
        primary.owner_user_id == user.id && dup.owner_user_id == user.id
    } else {
        let can_edit_prim = primary.owner_user_id == user.id || user.role == UserRole::Admin;
        let can_edit_dup = dup.owner_user_id == user.id || user.role == UserRole::Admin;
        can_edit_prim && can_edit_dup
    }
}

async fn list_duplicate_accounts(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> ApiResult<Json<Vec<DuplicateAccountSuggestion>>> {
    let db = state.lock_db()?;
    let conn = db.conn();
    let mut stmt = conn.prepare(
        "SELECT id, connection_id, owner_user_id, visibility, name, provider_name,
                is_name_custom, is_hidden, mask, institution_name, account_type, currency,
                current_balance_cents, external_id
         FROM accounts
         WHERE is_hidden = 0
           AND connection_id IS NOT NULL
           AND (visibility = 'shared' OR owner_user_id = ?1)
         ORDER BY created_at ASC, id ASC",
    )?;
    let rows: Vec<(DedupCandidate, Option<String>)> = stmt
        .query_map([&user.id], |r| {
            Ok((
                DedupCandidate {
                    id: r.get(0)?,
                    connection_id: r.get(1)?,
                    owner_user_id: r.get(2)?,
                    visibility: r.get(3)?,
                    name: r.get(4)?,
                    provider_name: r.get(5)?,
                    is_name_custom: r.get(6)?,
                    is_hidden: r.get(7)?,
                    mask: r.get(8)?,
                    institution_name: r.get(9)?,
                    account_type: r.get(10)?,
                    currency: r.get(11)?,
                    current_balance_cents: r.get(12)?,
                },
                r.get::<_, Option<String>>(13)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut suggestions: Vec<DuplicateAccountSuggestion> = Vec::new();
    let mut claimed: HashSet<String> = HashSet::new();
    let mut overlap_cache: HashMap<String, Vec<OverlapTxRow>> = HashMap::new();

    for i in 0..rows.len() {
        let (ref primary, _) = rows[i];
        if claimed.contains(&primary.id) {
            continue;
        }
        let Some(ref prim_conn) = primary.connection_id else {
            continue;
        };

        let mut matches_for_primary: Vec<(usize, &'static str, Option<String>, usize)> = Vec::new();
        for (j, (dup, _)) in rows.iter().enumerate().skip(i + 1) {
            if claimed.contains(&dup.id) || !user_can_merge_pair(&user, primary, dup) {
                continue;
            }
            if let Some((reason, mask, tx_overlap)) = evaluate_duplicate_pair_evidence_with_cache(
                conn,
                primary,
                dup,
                Some(&mut overlap_cache),
            ) {
                matches_for_primary.push((j, reason, mask, tx_overlap));
            }
        }
        if matches_for_primary.len() == 1 {
            let (j, reason, mask, tx_overlap) = matches_for_primary[0].clone();
            let (ref dup, ref dup_ext) = rows[j];
            let (_, ref prim_ext) = rows[i];
            let dup_conn = dup.connection_id.as_deref().unwrap_or("");
            let (plan, swap_plan) = plan_duplicate_merge_pair(
                conn,
                &primary.id,
                &dup.id,
                prim_conn,
                dup_conn,
                prim_ext.as_deref(),
                dup_ext.as_deref(),
            )?;
            let (merge_revision, swap_merge_revision) =
                compute_merge_revision_pair(conn, &primary.id, &dup.id)?;
            claimed.insert(primary.id.clone());
            claimed.insert(dup.id.clone());
            suggestions.push(DuplicateAccountSuggestion {
                primary_account_id: primary.id.clone(),
                primary_account_name: primary.name.clone(),
                primary_connection_id: prim_conn.clone(),
                primary_institution_name: primary.institution_name.clone(),
                primary_balance_cents: primary.current_balance_cents,
                primary_transaction_count: plan.primary_tx_count,
                duplicate_account_id: dup.id.clone(),
                duplicate_account_name: dup.name.clone(),
                duplicate_connection_id: dup.connection_id.clone().unwrap_or_default(),
                duplicate_institution_name: dup.institution_name.clone(),
                duplicate_balance_cents: dup.current_balance_cents,
                duplicate_transaction_count: plan.dup_tx_count,
                institution_name: primary.institution_name.clone(),
                account_type: primary.account_type.clone(),
                mask,
                match_reason: reason.to_string(),
                overlapping_transactions: tx_overlap,
                merge_revision,
                blockers: plan.blockers,
                keep_primary_blockers: plan.keep_primary_blockers,
                swap_merge_revision,
                swap_blockers: swap_plan.blockers,
                swap_keep_primary_blockers: swap_plan.keep_primary_blockers,
            });
        }
    }

    Ok(Json(suggestions))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
enum MergeDuplicateStrategy {
    #[default]
    Merge,
    KeepPrimary,
}

#[derive(Debug, Deserialize)]
struct MergeDuplicateAccountRequest {
    primary_account_id: String,
    duplicate_account_id: String,
    merge_revision: Option<String>,
    #[serde(default)]
    strategy: MergeDuplicateStrategy,
}

#[derive(Debug, Serialize)]
struct MergeDuplicateAccountResponse {
    merged: bool,
    primary_account_id: String,
    removed_account_id: String,
    moved_transactions: usize,
    deduplicated_transactions: usize,
    discarded_transactions: usize,
    moved_balances: usize,
    linked_connection_id: Option<String>,
}

async fn merge_duplicate_account(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(req): Json<MergeDuplicateAccountRequest>,
) -> ApiResult<Json<MergeDuplicateAccountResponse>> {
    let primary_id = req.primary_account_id.trim().to_string();
    let dup_id = req.duplicate_account_id.trim().to_string();
    if primary_id.is_empty() || dup_id.is_empty() || primary_id == dup_id {
        return Err(ApiError::bad_request(
            "primary_account_id and duplicate_account_id must be distinct non-empty IDs",
        ));
    }
    let Some(expected_rev) = req
        .merge_revision
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Err(ApiError::bad_request(
            "merge_revision is required; fetch /accounts/duplicates first",
        ));
    };

    let now = Utc::now().to_rfc3339();
    let strategy = req.strategy;
    let (
        moved_transactions,
        deduplicated_transactions,
        discarded_transactions,
        moved_balances,
        linked_connection_id,
    ) = {
        let mut db = state.lock_db()?;
        let tx = db.conn_mut().transaction()?;

        struct FullMergeAccount {
            cand: DedupCandidate,
            external_id: Option<String>,
            is_hidden: i64,
        }
        let load_meta = |id: &str| -> ApiResult<Option<FullMergeAccount>> {
            Ok(tx
                .query_row(
                    "SELECT id, connection_id, owner_user_id, visibility, name, provider_name,
                            is_name_custom, is_hidden, mask, institution_name, account_type,
                            currency, current_balance_cents, external_id
                     FROM accounts WHERE id = ?1",
                    [id],
                    |r| {
                        Ok(FullMergeAccount {
                            cand: DedupCandidate {
                                id: r.get(0)?,
                                connection_id: r.get(1)?,
                                owner_user_id: r.get(2)?,
                                visibility: r.get(3)?,
                                name: r.get(4)?,
                                provider_name: r.get(5)?,
                                is_name_custom: r.get(6)?,
                                is_hidden: r.get(7)?,
                                mask: r.get(8)?,
                                institution_name: r.get(9)?,
                                account_type: r.get(10)?,
                                currency: r.get(11)?,
                                current_balance_cents: r.get(12)?,
                            },
                            external_id: r.get(13)?,
                            is_hidden: r.get(7)?,
                        })
                    },
                )
                .optional()?)
        };

        let Some(prim) = load_meta(&primary_id)? else {
            return Err(ApiError::not_found(format!(
                "primary account '{primary_id}' not found"
            )));
        };
        let Some(dup) = load_meta(&dup_id)? else {
            return Err(ApiError::not_found(format!(
                "duplicate account '{dup_id}' not found"
            )));
        };

        // Never disclose another user's private accounts.
        if prim.cand.visibility == "private" && prim.cand.owner_user_id != user.id {
            return Err(ApiError::not_found(format!(
                "primary account '{primary_id}' not found"
            )));
        }
        if dup.cand.visibility == "private" && dup.cand.owner_user_id != user.id {
            return Err(ApiError::not_found(format!(
                "duplicate account '{dup_id}' not found"
            )));
        }
        // Require authorization for BOTH affected accounts and matching visibility.
        if !user_can_merge_pair(&user, &prim.cand, &dup.cand) {
            return Err(ApiError::forbidden(
                "You must be authorized to manage both accounts, and both must share the same visibility.",
            ));
        }
        if prim.is_hidden != 0 || dup.is_hidden != 0 {
            return Err(ApiError::bad_request(
                "Hidden accounts must be unhidden before merging.",
            ));
        }
        let (Some(ref prim_conn), Some(ref dup_conn)) =
            (&prim.cand.connection_id, &dup.cand.connection_id)
        else {
            return Err(ApiError::bad_request(
                "Only actively synced bank accounts can be merged as duplicates.",
            ));
        };
        if evaluate_duplicate_pair_evidence(&tx, &prim.cand, &dup.cand).is_none() {
            return Err(ApiError::bad_request(
                "These accounts do not meet strict duplicate-account matching criteria.",
            ));
        }

        // Verify the accounts and their data have not changed since the suggestion was loaded.
        let current_rev = compute_merge_revision(&tx, &primary_id, &dup_id)?;
        if current_rev != expected_rev {
            return Err(ApiError::conflict(
                "Account data changed since duplicate detection ran. Refresh duplicates and retry.",
            ));
        }

        // Run conflict-aware merge planning:
        // - `Merge` (default): lossless merge; blocks on transaction/balance conflicts as well as
        //   structural collisions.
        // - `KeepPrimary`: keeps the winner's transactions and balance history untouched while
        //   cleanly discarding the duplicate copy; still blocks on structural collisions (asset
        //   links, Monarch rollback provenance, or multi-connection link collisions).
        let plan = plan_duplicate_merge(
            &tx,
            &primary_id,
            &dup_id,
            prim_conn,
            dup_conn,
            dup.external_id.as_deref(),
        )?;
        match strategy {
            MergeDuplicateStrategy::Merge => {
                if !plan.blockers.is_empty() {
                    return Err(ApiError::conflict(plan.blockers.join(" ")));
                }
            }
            MergeDuplicateStrategy::KeepPrimary => {
                if !plan.keep_primary_blockers.is_empty() {
                    return Err(ApiError::conflict(plan.keep_primary_blockers.join(" ")));
                }
            }
        }

        let mut moved_txs = 0usize;
        let mut deduped_txs = 0usize;
        let mut discarded_txs = 0usize;
        let mut removed_tx_ids: Vec<String> = Vec::new();
        let mut merged_surviving_tx_ids: HashSet<String> = HashSet::new();

        match strategy {
            MergeDuplicateStrategy::Merge => {
                // 1. Move unmatched transactions AND all arbitrarily nested split descendants recursively.
                for root_id in &plan.move_root_ids {
                    let n = tx.execute(
                        "WITH RECURSIVE tree(id) AS (
                             SELECT ?3
                             UNION ALL
                             SELECT t.id FROM transactions t JOIN tree ON t.parent_transaction_id = tree.id
                         )
                         UPDATE transactions SET account_id = ?1, external_id = NULL, updated_at = ?2
                         WHERE id IN (SELECT id FROM tree)",
                        rusqlite::params![&primary_id, &now, root_id],
                    )?;
                    moved_txs += n;
                }

                // 2. Merge compatible overlapping transactions into primary, preserving all edits & provenance.
                for pair in &plan.merge_pairs {
                    tx.execute(
                        "INSERT OR IGNORE INTO transaction_tags (transaction_id, tag_id)
                         SELECT ?1, tag_id FROM transaction_tags WHERE transaction_id = ?2",
                        rusqlite::params![&pair.prim_tx_id, &pair.dup_tx_id],
                    )?;
                    if let Some(ref note) = pair.copy_notes {
                        tx.execute(
                            "UPDATE transactions SET notes = ?1, updated_at = ?2 WHERE id = ?3",
                            rusqlite::params![note, &now, &pair.prim_tx_id],
                        )?;
                    }
                    if let Some(ref cat) = pair.copy_category {
                        tx.execute(
                            "UPDATE transactions SET category_id = ?1, updated_at = ?2 WHERE id = ?3",
                            rusqlite::params![cat, &now, &pair.prim_tx_id],
                        )?;
                    }
                    if pair.copy_lock {
                        tx.execute(
                            "UPDATE transactions SET user_locked_category = 1, updated_at = ?1 WHERE id = ?2",
                            rusqlite::params![&now, &pair.prim_tx_id],
                        )?;
                    }
                    if pair.copy_reviewed {
                        tx.execute(
                            "UPDATE transactions SET is_reviewed = 1, updated_at = ?1 WHERE id = ?2",
                            rusqlite::params![&now, &pair.prim_tx_id],
                        )?;
                    }
                    if let Some(ref partner_id) = pair.copy_transfer_pair {
                        tx.execute(
                            "UPDATE transactions SET transfer_pair_id = ?1, is_transfer = 1, updated_at = ?2 WHERE id = ?3",
                            rusqlite::params![partner_id, &now, &pair.prim_tx_id],
                        )?;
                        tx.execute(
                            "UPDATE transactions SET transfer_pair_id = ?1, updated_at = ?2 WHERE id = ?3",
                            rusqlite::params![&pair.prim_tx_id, &now, partner_id],
                        )?;
                    } else if pair.copy_is_transfer {
                        tx.execute(
                            "UPDATE transactions SET is_transfer = 1, updated_at = ?1 WHERE id = ?2",
                            rusqlite::params![&now, &pair.prim_tx_id],
                        )?;
                    }
                    // H68/H71: Every surviving transaction that absorbed a duplicate during merge must
                    // invalidate pre-merge Undo snapshots (including identical shared tags or manual
                    // `create` ops) so Undo can never erase shared annotations or delete the survivor.
                    merged_surviving_tx_ids.insert(pair.prim_tx_id.clone());
                    // Migrate Monarch provenance rows attached to the deduplicated transaction onto the surviving row.
                    tx.execute(
                        "UPDATE monarch_transaction_links
                         SET account_id = ?1, transaction_id = ?2
                         WHERE account_id = ?3 AND transaction_id = ?4",
                        rusqlite::params![&primary_id, &pair.prim_tx_id, &dup_id, &pair.dup_tx_id],
                    )?;
                    tx.execute(
                        "INSERT OR IGNORE INTO monarch_pending_history (transaction_id, posted_date, amount_cents)
                         SELECT ?1, posted_date, amount_cents
                         FROM monarch_pending_history WHERE transaction_id = ?2",
                        rusqlite::params![&pair.prim_tx_id, &pair.dup_tx_id],
                    )?;
                    tx.execute(
                        "INSERT OR IGNORE INTO monarch_statement_merchants (transaction_id)
                         SELECT ?1
                         FROM monarch_statement_merchants WHERE transaction_id = ?2",
                        rusqlite::params![&pair.prim_tx_id, &pair.dup_tx_id],
                    )?;
                    tx.execute(
                        "UPDATE transactions SET transfer_pair_id = NULL WHERE transfer_pair_id = ?1",
                        [&pair.dup_tx_id],
                    )?;
                    tx.execute("DELETE FROM transactions WHERE id = ?1", [&pair.dup_tx_id])?;
                    removed_tx_ids.push(pair.dup_tx_id.clone());
                    deduped_txs += 1;
                }

                // 3. Migrate remaining Monarch provenance (moved transactions + account aliases).
                tx.execute(
                    "UPDATE monarch_transaction_links SET account_id = ?1 WHERE account_id = ?2",
                    rusqlite::params![&primary_id, &dup_id],
                )?;
            }
            MergeDuplicateStrategy::KeepPrimary => {
                // Keep winner untouched; collect and cleanly discard all transactions on the duplicate copy.
                let dup_tx_ids: Vec<String> = {
                    let mut stmt =
                        tx.prepare("SELECT id FROM transactions WHERE account_id = ?1")?;
                    let rows = stmt
                        .query_map([&dup_id], |r| r.get(0))?
                        .collect::<Result<Vec<String>, _>>()?;
                    rows
                };
                discarded_txs = dup_tx_ids.len();
                removed_tx_ids = dup_tx_ids;

                // Clear cross-account and self-referencing transfer/split links before deleting.
                tx.execute(
                    "UPDATE transactions
                     SET transfer_pair_id = NULL
                     WHERE transfer_pair_id IN (SELECT id FROM transactions WHERE account_id = ?1)",
                    [&dup_id],
                )?;
                tx.execute(
                    "UPDATE transactions
                     SET transfer_pair_id = NULL, parent_transaction_id = NULL
                     WHERE account_id = ?1",
                    [&dup_id],
                )?;
                tx.execute("DELETE FROM transactions WHERE account_id = ?1", [&dup_id])?;
            }
        }

        // Migrate non-colliding Monarch account aliases and account-scoped rules using the typed
        // `RuleConditions.account_ids` representation.
        tx.execute(
            "UPDATE monarch_account_links SET account_id = ?1 WHERE account_id = ?2",
            rusqlite::params![&primary_id, &dup_id],
        )?;
        for rule in crate::db_helpers::load_all_rules(&tx)? {
            let mut conditions = rule.conditions;
            if let Some(accounts) = conditions.account_ids.as_mut() {
                if accounts.contains(&dup_id) {
                    accounts.retain(|id| id != &dup_id);
                    if !accounts.contains(&primary_id) {
                        accounts.push(primary_id.clone());
                    }
                    tx.execute(
                        "UPDATE rules SET conditions_json = ?1, updated_at = ?2 WHERE id = ?3",
                        rusqlite::params![serde_json::to_string(&conditions)?, &now, rule.id],
                    )?;
                }
            }
        }

        // 4. Invalidate or prune pending undo records referencing the retired account,
        //    deduplicated rows, or surviving rows whose fields/tags were enriched by the merge (H68),
        //    including `bulk_update` and `rule_apply` snapshot lists.
        tx.execute(
            "UPDATE op_log SET undone_at = ?1
             WHERE undone_at IS NULL AND entity_type = 'account' AND entity_id = ?2",
            rusqlite::params![&now, &dup_id],
        )?;
        let mut invalidated_tx_ids: HashSet<String> = removed_tx_ids.iter().cloned().collect();
        invalidated_tx_ids.extend(merged_surviving_tx_ids);
        if !invalidated_tx_ids.is_empty() {
            let invalidated_vec: Vec<&str> =
                invalidated_tx_ids.iter().map(String::as_str).collect();
            for chunk in invalidated_vec.chunks(499) {
                let placeholders = std::iter::repeat_n("?", chunk.len())
                    .collect::<Vec<_>>()
                    .join(",");
                let sql = format!(
                    "UPDATE op_log SET undone_at = ?
                     WHERE undone_at IS NULL AND entity_type = 'transaction'
                       AND entity_id IN ({placeholders})"
                );
                let params = rusqlite::params_from_iter(
                    std::iter::once(now.as_str()).chain(chunk.iter().copied()),
                );
                tx.execute(&sql, params)?;
            }
            let batch_ops: Vec<(String, String)> = {
                let mut stmt = tx.prepare(
                    "SELECT id, before_json FROM op_log
                     WHERE undone_at IS NULL
                       AND entity_type = 'transaction'
                       AND op_kind IN ('bulk_update', 'rule_apply')
                       AND before_json IS NOT NULL",
                )?;
                let rows = stmt
                    .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<Result<Vec<_>, _>>()?;
                rows
            };
            for (op_id, before_json) in batch_ops {
                if let Ok(mut snapshots) =
                    serde_json::from_str::<Vec<hearth_core::types::Transaction>>(&before_json)
                {
                    let orig_len = snapshots.len();
                    snapshots.retain(|t| !invalidated_tx_ids.contains(&t.id));
                    if snapshots.len() != orig_len {
                        if snapshots.is_empty() {
                            tx.execute(
                                "UPDATE op_log SET undone_at = ?1 WHERE id = ?2",
                                rusqlite::params![&now, &op_id],
                            )?;
                        } else {
                            tx.execute(
                                "UPDATE op_log SET before_json = ?1 WHERE id = ?2",
                                rusqlite::params![serde_json::to_string(&snapshots)?, &op_id],
                            )?;
                        }
                    }
                }
            }
        }

        // 5. Move disjoint balance snapshots in lossless `Merge` mode (conflict-free because
        //    plan checked same-date agreement). In `KeepPrimary` mode, keep winner's balances
        //    untouched and let duplicate's balance snapshots cascade-delete with the account.
        let moved_bals = if strategy == MergeDuplicateStrategy::Merge {
            tx.execute(
                "INSERT OR IGNORE INTO account_balances (id, account_id, as_of_date, balance_cents, source)
                 SELECT 'bal-m-' || id, ?1, as_of_date, balance_cents, source
                 FROM account_balances
                 WHERE account_id = ?2",
                rusqlite::params![&primary_id, &dup_id],
            )?
        } else {
            0
        };

        tx.execute(
            "UPDATE recurring_series SET account_id = ?1, updated_at = ?2 WHERE account_id = ?3",
            rusqlite::params![&primary_id, &now, &dup_id],
        )?;
        tx.execute(
            "UPDATE asset_links SET loan_id = ?1 WHERE loan_id = ?2",
            rusqlite::params![&primary_id, &dup_id],
        )?;

        // 6. Re-point non-colliding secondary links (collisions were already rejected by plan).
        tx.execute(
            "UPDATE connection_account_links
             SET account_id = ?1, updated_at = ?2
             WHERE account_id = ?3",
            rusqlite::params![&primary_id, &now, &dup_id],
        )?;

        // 7. Record permanent deduplication link for the secondary feed using provider-sourced
        // metadata (never a user-chosen display nickname, H62) so future syncs and external-ID
        // rotations preserve accurate provider identity.
        let dup_provider_name = if dup.cand.is_name_custom != 0 {
            dup.cand
                .provider_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("")
        } else {
            dup.cand
                .provider_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(dup.cand.name.as_str())
        };
        let linked_conn = if let Some(ref e_id) = dup.external_id {
            tx.execute(
                "INSERT INTO connection_account_links (
                    connection_id, external_id, account_id, action, match_reason,
                    source_name, source_institution, source_mask, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, 'linked', 'user_merged_duplicate', ?4, ?5, ?6, ?7, ?7)
                 ON CONFLICT(connection_id, external_id) DO UPDATE SET
                    account_id = excluded.account_id,
                    action = 'linked',
                    match_reason = excluded.match_reason,
                    source_name = excluded.source_name,
                    source_institution = excluded.source_institution,
                    source_mask = excluded.source_mask,
                    updated_at = excluded.updated_at",
                rusqlite::params![
                    dup_conn,
                    e_id,
                    &primary_id,
                    dup_provider_name,
                    &dup.cand.institution_name,
                    &dup.cand.mask,
                    &now,
                ],
            )?;
            Some(dup_conn.clone())
        } else {
            None
        };

        // Safety invariant: never retire the duplicate account if any unplanned transaction remains.
        let remaining_txs: i64 = tx.query_row(
            "SELECT COUNT(*) FROM transactions WHERE account_id = ?1",
            [&dup_id],
            |r| r.get(0),
        )?;
        if remaining_txs != 0 {
            return Err(ApiError::conflict(
                "Unplanned transactions remained on the duplicate account; aborting merge safely.",
            ));
        }

        // Preserve historical provider aliases from the merged duplicate on the surviving primary (H123/H130/M57).
        // Tag merged aliases with the duplicate's linked connection provenance if it was converted
        // into a secondary link so a later Separate cleanly detaches them.
        let (dup_src_conn, dup_src_ext) = match (&dup.cand.connection_id, &dup.external_id) {
            (Some(c), Some(e)) if linked_conn.is_some() => (c.as_str(), e.as_str()),
            _ => ("", ""),
        };
        tx.execute(
            "INSERT OR IGNORE INTO account_provider_aliases (account_id, alias_name, source_connection_id, source_external_id)
             SELECT ?1, alias_name, CASE WHEN source_connection_id != '' THEN source_connection_id ELSE ?3 END,
                    CASE WHEN source_connection_id != '' THEN source_external_id ELSE ?4 END
             FROM account_provider_aliases WHERE account_id = ?2",
            rusqlite::params![&primary_id, &dup_id, dup_src_conn, dup_src_ext],
        )?;
        let dup_alias_source = if dup.cand.is_name_custom != 0 {
            dup.cand.provider_name.as_deref().unwrap_or("")
        } else {
            dup.cand.provider_name.as_deref().unwrap_or(&dup.cand.name)
        };
        record_account_provider_alias(&tx, &primary_id, dup_alias_source, dup_src_conn, dup_src_ext)?;

        tx.execute("DELETE FROM accounts WHERE id = ?1", [&dup_id])?;
        tx.commit()?;
        (moved_txs, deduped_txs, discarded_txs, moved_bals, linked_conn)
    };

    // Emit a generic household refresh event with NO account IDs so private merges
    // never broadcast private entity identifiers to other authenticated members.
    state.emit_event("accounts_updated", serde_json::json!({ "merged": true }));

    Ok(Json(MergeDuplicateAccountResponse {
        merged: true,
        primary_account_id: primary_id,
        removed_account_id: dup_id,
        moved_transactions,
        deduplicated_transactions,
        discarded_transactions,
        moved_balances,
        linked_connection_id,
    }))
}

async fn sync_single_connection(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
) -> ApiResult<Json<SyncResult>> {
    let record = load_connection_by_id(&state, &id)?;
    ensure_connection_access(&record, &user)?;

    let res = run_connection_sync(&state, &record, Some(&user.id)).await?;
    Ok(Json(res))
}

async fn sync_all_connections(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> ApiResult<Json<SyncResult>> {
    let connections = {
        let db = state.lock_db()?;
        let mut stmt = if user.role == UserRole::Admin {
            db.conn().prepare(
                "SELECT id, owner_user_id, connector_kind, display_name, status,
                        last_sync_at, last_error, cursor_json, config_json, created_at, updated_at
                 FROM connections WHERE connector_kind IN ('simplefin', 'teller', 'plaid')",
            )?
        } else {
            db.conn().prepare(
                "SELECT id, owner_user_id, connector_kind, display_name, status,
                        last_sync_at, last_error, cursor_json, config_json, created_at, updated_at
                 FROM connections
                 WHERE owner_user_id = ?1 AND connector_kind IN ('simplefin', 'teller', 'plaid')",
            )?
        };
        if user.role == UserRole::Admin {
            stmt.query_map([], row_to_connection)?
                .collect::<Result<Vec<_>, _>>()?
        } else {
            stmt.query_map([&user.id], row_to_connection)?
                .collect::<Result<Vec<_>, _>>()?
        }
    };

    let start_gen = state.vault_generation();
    let mut total = SyncResult::default();
    let mut synced_account_ids: Vec<String> = Vec::new();
    let mut seen_synced_accounts: HashSet<String> = HashSet::new();
    if state.local_only_mode() && !connections.is_empty() && !state.demo_mode {
        total.skipped_local_only = true;
    }
    for conn_rec in &connections {
        if state.vault_generation() != start_gen {
            break;
        }
        match run_connection_sync_inner(&state, conn_rec, Some(&user.id), false, false).await {
            Ok((res, acct_ids)) => {
                total.added += res.added;
                total.promoted_pending += res.promoted_pending;
                total.updated_accounts += res.updated_accounts;
                total.deduplicated_accounts += res.deduplicated_accounts;
                total.deduplicated_details.extend(res.deduplicated_details);
                total.synced_connections += 1;
                if res.added > 0 || res.promoted_pending > 0 {
                    for acct_id in acct_ids {
                        if seen_synced_accounts.insert(acct_id.clone()) {
                            synced_account_ids.push(acct_id);
                        }
                    }
                }
            }
            Err(_) => {
                total.failed += 1;
            }
        }
    }

    // Run categorization once across all newly synced accounts instead of N times
    // (one per connection), reducing full-ledger passes and improving cross-bank transfer pairing.
    let mut categorization_cancelled = false;
    if state.vault_generation() == start_gen && (total.added > 0 || total.promoted_pending > 0) {
        if let Ok(summary) = run_categorization_pipeline(
            &state,
            CategorizeOptions {
                account_ids: if synced_account_ids.is_empty() {
                    None
                } else {
                    Some(synced_account_ids)
                },
                user_id: None,
                recategorize_suggested: false,
                detect_transfers: true,
                max_inline_ai_groups: Some(40),
            },
        )
        .await
        {
            categorization_cancelled = summary.cancelled;
        }
    }

    if total.synced_connections > 0
        && state.vault_generation() == start_gen
        && !categorization_cancelled
    {
        state.emit_event(
            "sync_completed",
            serde_json::json!({
                "synced_connections": total.synced_connections,
                "added": total.added,
                "promoted_pending": total.promoted_pending,
                "updated_accounts": total.updated_accounts,
            }),
        );
    }

    Ok(Json(total))
}

// ============================================================================
// Streamlined Onboarding: SimpleFIN Setup Token Claim & Plaid Link (BYO/Update)
// ============================================================================

#[derive(Debug, Deserialize)]
struct ClaimSimpleFinRequest {
    setup_token: String,
    display_name: Option<String>,
    sync_now: Option<bool>,
    #[serde(default)]
    sync_in_background: bool,
    replace_connection_id: Option<String>,
}

#[derive(Debug, Serialize)]
struct ConnectionWithSyncResponse {
    connection: HearthConnection,
    #[serde(skip_serializing_if = "Option::is_none")]
    sync: Option<SyncResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sync_error: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    sync_queued: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    verified_message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    item_id: Option<String>,
}

async fn claim_simplefin(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(req): Json<ClaimSimpleFinRequest>,
) -> ApiResult<Json<ConnectionWithSyncResponse>> {
    let raw_token = req.setup_token.trim();
    if raw_token.is_empty() {
        return Err(ApiError::bad_request("setup_token is required"));
    }
    let display_name = req
        .display_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("SimpleFIN Bridge")
        .chars()
        .take(80)
        .collect::<String>();

    let start_gen = state.vault_generation();

    let replacing_existing = if let Some(replace_id) = req
        .replace_connection_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let existing = load_connection_by_id(&state, replace_id)?;
        ensure_connection_access(&existing, &user)?;
        if existing.connector_kind != ConnectorKind::Simplefin {
            return Err(ApiError::bad_request(
                "replace_connection_id must refer to an existing SimpleFIN connection",
            ));
        }
        Some(existing)
    } else {
        None
    };

    let conn_id = replacing_existing
        .as_ref()
        .map(|c| c.id.clone())
        .unwrap_or_else(|| format!("conn-{}", Uuid::new_v4()));
    let access_url_key = format!("connector.{conn_id}.access_url");

    // Accept either a raw base64 SimpleFIN setup token or an already-claimed access URL.
    // Stage into an ephemeral store and validate connectivity before touching the live vault so
    // a failed reconnect never destroys existing working credentials.
    let (claimed_host, staged_access_url, verified_message) = if raw_token.starts_with("http://")
        || raw_token.starts_with("https://")
    {
        let (parsed, auth) =
            hearth_connectors::simplefin::normalize_simplefin_accounts_url(raw_token)?;
        let host = parsed
            .host_str()
            .filter(|h| !h.is_empty())
            .ok_or_else(|| ApiError::bad_request("SimpleFIN access URL is missing a hostname"))?
            .to_string();
        if auth.is_none() && !state.demo_mode {
            return Err(ApiError::bad_request(
                "SimpleFIN access URL must include embedded credentials (or paste a base64 Setup Token)",
            ));
        }
        let verified_msg = if !state.demo_mode {
            let temp_vault = Arc::new(hearth_core::vault::InMemorySecretStore::new());
            temp_vault.set(&access_url_key, raw_token)?;
            let http = AuditedHttpClient::new(
                format!("simplefin-validate-{conn_id}"),
                state.local_only_mode(),
                Some(Arc::clone(&state.db)),
            )?;
            let probe = SimpleFinConnector::new(
                SimpleFinConfig {
                    access_url_secret_key: access_url_key.clone(),
                    default_lookback_days: 90,
                },
                temp_vault,
                http,
            );
            let health = probe.health_check().await?;
            health
                .message
                .or_else(|| Some("Verified SimpleFIN Bridge connectivity".to_string()))
        } else {
            Some("Verified SimpleFIN Bridge connectivity (demo mode)".to_string())
        };
        (host, zeroize::Zeroizing::new(raw_token.to_string()), verified_msg)
    } else if state.demo_mode {
        (
            "beta-bridge.simplefin.org".to_string(),
            zeroize::Zeroizing::new(
                "https://demo:demo@beta-bridge.simplefin.org/simplefin".to_string(),
            ),
            Some("Verified SimpleFIN Bridge connectivity (demo mode)".to_string()),
        )
    } else {
        let temp_vault: Arc<dyn hearth_core::vault::SecretStore> =
            Arc::new(hearth_core::vault::InMemorySecretStore::new());
        let http = AuditedHttpClient::new(
            format!("simplefin-claim-{conn_id}"),
            state.local_only_mode(),
            Some(Arc::clone(&state.db)),
        )?;
        let host = claim_setup_token(raw_token, temp_vault.as_ref(), &access_url_key, &http).await?;
        let probe_http = AuditedHttpClient::new(
            format!("simplefin-validate-{conn_id}"),
            state.local_only_mode(),
            Some(Arc::clone(&state.db)),
        )?;
        let probe = SimpleFinConnector::new(
            SimpleFinConfig {
                access_url_secret_key: access_url_key.clone(),
                default_lookback_days: 90,
            },
            Arc::clone(&temp_vault),
            probe_http,
        );
        let verified_msg = match probe.health_check().await {
            Ok(health) => health
                .message
                .or_else(|| Some("Verified SimpleFIN Bridge connectivity".to_string())),
            Err(err) => {
                // When replacing an existing connection or when credentials are rejected,
                // fail immediately so we never save broken credentials. For brand-new single-use
                // setup tokens that hit a transient upstream/network hiccup after claim succeeded,
                // keep the claimed access URL so the single-use token isn't lost.
                if replacing_existing.is_some()
                    || matches!(err, hearth_connectors::ConnectorError::NeedsReauth(_))
                {
                    return Err(ApiError::from(err));
                }
                tracing::warn!(
                    connection_id = %conn_id,
                    error = %err,
                    "SimpleFIN health check after setup token claim hit transient error; persisting claimed access URL"
                );
                Some(
                    if req.sync_in_background && !req.sync_now.unwrap_or(false) {
                        "Setup token claimed — background sync will retry connectivity"
                    } else {
                        "Setup token claimed — retry sync to verify connectivity"
                    }
                    .to_string(),
                )
            }
        };
        let claimed = temp_vault
            .get(&access_url_key)?
            .ok_or_else(|| ApiError::internal("claimed SimpleFIN access URL missing from staging store"))?;
        (host, claimed, verified_msg)
    };

    let config_json = serde_json::json!({
        "bridge_host": claimed_host,
        "vault_keys": { "access_url_key": access_url_key },
    })
    .to_string();

    let now = Utc::now().to_rfc3339();
    let mut record = if let Some(mut existing) = replacing_existing {
        existing.display_name = display_name;
        existing.status = ConnectionStatus::Healthy;
        existing.last_sync_at = None;
        existing.last_error = None;
        existing.cursor_json = None;
        existing.config_json = config_json;
        existing.updated_at = now.clone();
        // Update the connection row and write the new encrypted secret inside ONE atomic
        // SQLite transaction so a concurrent vault reset or delete can never race with it.
        let updated = {
            let mut db = state.lock_db()?;
            if state.vault_generation() != start_gen {
                return Err(ApiError::conflict(
                    "Vault was reset while connecting this bank feed. Please reconnect again.",
                ));
            }
            let tx = db.conn_mut().transaction()?;
            let n = tx.execute(
                "UPDATE connections
                 SET display_name = ?1, status = 'healthy', last_sync_at = NULL,
                     last_error = NULL, cursor_json = NULL, config_json = ?2, updated_at = ?3
                 WHERE id = ?4",
                rusqlite::params![
                    existing.display_name,
                    existing.config_json,
                    existing.updated_at,
                    existing.id,
                ],
            )?;
            if n == 1 {
                state.vault.set_in_tx(&tx, &access_url_key, &staged_access_url)?;
            }
            tx.commit()?;
            n
        };
        if updated != 1 {
            return Err(ApiError::not_found(format!(
                "connection '{}' no longer exists",
                existing.id
            )));
        }
        existing
    } else {
        let created = HearthConnection {
            id: conn_id,
            owner_user_id: user.id.clone(),
            connector_kind: ConnectorKind::Simplefin,
            display_name,
            status: ConnectionStatus::Healthy,
            last_sync_at: None,
            last_error: None,
            cursor_json: None,
            config_json,
            created_at: now.clone(),
            updated_at: now,
        };
        {
            let mut db = state.lock_db()?;
            if state.vault_generation() != start_gen {
                return Err(ApiError::conflict(
                    "Vault was reset while connecting this bank feed. Please reconnect again.",
                ));
            }
            let tx = db.conn_mut().transaction()?;
            tx.execute(
                "INSERT INTO connections (
                    id, owner_user_id, connector_kind, display_name, status,
                    last_sync_at, last_error, cursor_json, config_json, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL, NULL, ?6, ?7, ?8)",
                rusqlite::params![
                    created.id,
                    created.owner_user_id,
                    created.connector_kind.as_str(),
                    created.display_name,
                    created.status.as_str(),
                    created.config_json,
                    created.created_at,
                    created.updated_at,
                ],
            )?;
            state.vault.set_in_tx(&tx, &access_url_key, &staged_access_url)?;
            tx.commit()?;
        }
        created
    };

    // SimpleFIN setup tokens are single-use: keep the persisted connection even if the
    // initial sync hits a transient error. When `sync_in_background` is requested (and
    // `sync_now` is not explicitly true), return immediately after connectivity verification
    // and run the full initial sync + AI categorization pipeline asynchronously.
    let (sync, sync_error, sync_queued) = if req.sync_now.unwrap_or(false) {
        match run_connection_sync(&state, &record, Some(&user.id)).await {
            Ok(res) => {
                if let Ok(reloaded) = load_connection_by_id(&state, &record.id) {
                    record = reloaded;
                }
                (Some(res), None, false)
            }
            Err(err) => {
                let msg = err.message().to_string();
                if let Ok(reloaded) = load_connection_by_id(&state, &record.id) {
                    record = reloaded;
                }
                (None, Some(msg), false)
            }
        }
    } else if req.sync_in_background {
        let bg_state = state.clone();
        let bg_record = record.clone();
        let bg_user_id = user.id.clone();
        let bg_gen = start_gen;
        let mut gen_rx = state.subscribe_vault_generation();
        tokio::spawn(async move {
            if bg_state.vault_generation() != bg_gen {
                return;
            }
            let sync_fut = run_connection_sync(&bg_state, &bg_record, Some(&bg_user_id));
            tokio::pin!(sync_fut);
            let outcome = loop {
                tokio::select! {
                    res = &mut sync_fut => break Some(res),
                    changed = gen_rx.changed() => {
                        if changed.is_err() || *gen_rx.borrow() != bg_gen {
                            break None;
                        }
                    }
                }
            };
            if bg_state.vault_generation() != bg_gen {
                return;
            }
            if let Some(Err(err)) = outcome {
                tracing::warn!(
                    connection_id = %bg_record.id,
                    error = %err.message(),
                    "Background SimpleFIN initial sync failed"
                );
            }
        });
        (None, None, true)
    } else {
        (None, None, false)
    };

    Ok(Json(ConnectionWithSyncResponse {
        connection: record,
        sync,
        sync_error,
        sync_queued,
        verified_message,
        item_id: None,
    }))
}

#[derive(Debug, Serialize)]
struct VaultPlaidConfigResponse {
    byo_configured: bool,
    environment: String,
    managed_proxy_available: bool,
    local_only_mode: bool,
    vault_generation: u64,
    vault_instance_id: String,
}

fn read_byo_plaid_environment(state: &AppState) -> PlaidEnvironment {
    state
        .vault
        .get(PLAID_BYO_ENV_KEY)
        .ok()
        .flatten()
        .map(|v| PlaidEnvironment::from_str_lossy(v.as_str()))
        .unwrap_or(PlaidEnvironment::Production)
}

async fn get_plaid_config(
    State(state): State<AppState>,
    AuthUser(_user): AuthUser,
) -> ApiResult<Json<VaultPlaidConfigResponse>> {
    let has_client_id = state.vault.get(PLAID_BYO_CLIENT_ID_KEY)?.is_some();
    let has_secret = state.vault.get(PLAID_BYO_SECRET_KEY)?.is_some();
    let configured = has_client_id && has_secret;
    state.set_plaid_byo_configured(configured);

    Ok(Json(VaultPlaidConfigResponse {
        byo_configured: configured,
        environment: read_byo_plaid_environment(&state).as_str().to_string(),
        managed_proxy_available: state.cloud_relay.is_some(),
        local_only_mode: state.local_only_mode(),
        vault_generation: state.vault_generation(),
        vault_instance_id: state.vault_instance_id().to_string(),
    }))
}

#[derive(Debug, Deserialize)]
struct UpdatePlaidConfigRequest {
    client_id: String,
    secret: String,
    environment: Option<String>,
}

async fn update_plaid_config(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(req): Json<UpdatePlaidConfigRequest>,
) -> ApiResult<Json<VaultPlaidConfigResponse>> {
    if user.role != UserRole::Admin {
        return Err(ApiError::forbidden(
            "only a household admin can configure BYO Plaid credentials",
        ));
    }
    let client_id = req.client_id.trim();
    let secret = req.secret.trim();
    if client_id.is_empty() || secret.is_empty() {
        return Err(ApiError::bad_request(
            "both client_id and secret are required",
        ));
    }
    let env = req
        .environment
        .as_deref()
        .map(PlaidEnvironment::from_str_lossy)
        .unwrap_or(PlaidEnvironment::Production);

    {
        let mut db = state.lock_db()?;
        let tx = db.conn_mut().transaction()?;
        state.vault.set_in_tx(&tx, PLAID_BYO_CLIENT_ID_KEY, client_id)?;
        state.vault.set_in_tx(&tx, PLAID_BYO_SECRET_KEY, secret)?;
        state.vault.set_in_tx(&tx, PLAID_BYO_ENV_KEY, env.as_str())?;
        tx.commit()?;
        // Update cached flag while holding the DB lock so it stays strictly ordered with reset_vault.
        state.set_plaid_byo_configured(true);
    }

    Ok(Json(VaultPlaidConfigResponse {
        byo_configured: true,
        environment: env.as_str().to_string(),
        managed_proxy_available: state.cloud_relay.is_some(),
        local_only_mode: state.local_only_mode(),
        vault_generation: state.vault_generation(),
        vault_instance_id: state.vault_instance_id().to_string(),
    }))
}

#[derive(Debug, Deserialize)]
struct CreatePlaidLinkTokenRequest {
    connection_id: Option<String>,
    redirect_uri: Option<String>,
    institution_id: Option<String>,
}

#[derive(Debug, Serialize)]
struct VaultPlaidLinkTokenResponse {
    link_token: String,
    mode: String,
    environment: String,
}

async fn create_plaid_link_token(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(req): Json<CreatePlaidLinkTokenRequest>,
) -> ApiResult<Json<VaultPlaidLinkTokenResponse>> {
    let redirect_uri = validate_redirect_uri(req.redirect_uri.as_deref())?;

    if let Some(conn_id) = req
        .connection_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let record = load_connection_by_id(&state, conn_id)?;
        ensure_connection_access(&record, &user)?;
        if record.connector_kind != ConnectorKind::Plaid {
            return Err(ApiError::bad_request(
                "connection is not a Plaid connection",
            ));
        }
        let (connector, managed, env) = build_plaid_connector_for_record(&state, &record)?;
        let link_token = connector
            .create_link_token_with_options(PlaidLinkTokenOptions {
                client_user_id: &user.id,
                client_name: "Hearth Money",
                redirect_uri: redirect_uri.as_deref(),
                institution_id: None,
                update_mode: true,
            })
            .await?;
        return Ok(Json(VaultPlaidLinkTokenResponse {
            link_token,
            mode: if managed { "managed" } else { "byo" }.to_string(),
            environment: env.as_str().to_string(),
        }));
    }

    if !state.is_plaid_byo_configured()
        && (state.vault.get(PLAID_BYO_CLIENT_ID_KEY)?.is_none()
            || state.vault.get(PLAID_BYO_SECRET_KEY)?.is_none())
    {
        return Err(ApiError::bad_request(
            "BYO Plaid credentials are not configured in this vault yet",
        ));
    }

    let env = read_byo_plaid_environment(&state);
    let http = AuditedHttpClient::new(
        "plaid-byo-link",
        state.local_only_mode(),
        Some(Arc::clone(&state.db)),
    )?;
    let connector = PlaidConnector::new(
        PlaidConfig {
            environment: env,
            base_url_override: None,
            client_id_secret_key: PLAID_BYO_CLIENT_ID_KEY.to_string(),
            secret_key: PLAID_BYO_SECRET_KEY.to_string(),
            access_token_secret_key: String::new(),
            institution_name: None,
            managed_proxy: false,
        },
        Arc::clone(&state.vault) as Arc<dyn SecretStore>,
        http,
    );
    let institution_id = sanitize_institution_id(req.institution_id.as_deref());
    let link_token = connector
        .create_link_token_with_options(PlaidLinkTokenOptions {
            client_user_id: &user.id,
            client_name: "Hearth Money",
            redirect_uri: redirect_uri.as_deref(),
            institution_id: institution_id.as_deref(),
            update_mode: false,
        })
        .await?;

    Ok(Json(VaultPlaidLinkTokenResponse {
        link_token,
        mode: "byo".to_string(),
        environment: env.as_str().to_string(),
    }))
}

#[derive(Debug, Deserialize)]
struct ExchangePlaidTokenRequest {
    public_token: String,
    institution_name: Option<String>,
    institution_id: Option<String>,
    sync_now: Option<bool>,
}

async fn exchange_plaid_token(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(req): Json<ExchangePlaidTokenRequest>,
) -> ApiResult<Json<ConnectionWithSyncResponse>> {
    let public_token = req.public_token.trim();
    if public_token.is_empty() {
        return Err(ApiError::bad_request("public_token is required"));
    }
    let display_name = req
        .institution_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Plaid Bank Connection")
        .chars()
        .take(80)
        .collect::<String>();
    let institution_id = sanitize_institution_id(req.institution_id.as_deref());

    let start_gen = state.vault_generation();
    let conn_id = format!("conn-{}", Uuid::new_v4());
    let access_token_key = format!("connector.{conn_id}.access_token");
    let env = read_byo_plaid_environment(&state);

    let (item_id, staged_access_token) = if state.demo_mode {
        (
            format!("item-demo-{conn_id}"),
            format!("access-demo-{conn_id}"),
        )
    } else {
        // Stage the Plaid token exchange in an isolated in-memory secret store so no secret
        // is written to SQLite before the connection row transaction commits.
        let byo_client_id = state
            .vault
            .get(PLAID_BYO_CLIENT_ID_KEY)?
            .ok_or_else(|| ApiError::bad_request("BYO Plaid client_id is not configured"))?;
        let byo_secret = state
            .vault
            .get(PLAID_BYO_SECRET_KEY)?
            .ok_or_else(|| ApiError::bad_request("BYO Plaid secret is not configured"))?;
        let temp_vault: Arc<dyn SecretStore> =
            Arc::new(hearth_core::vault::InMemorySecretStore::new());
        temp_vault.set(PLAID_BYO_CLIENT_ID_KEY, &byo_client_id)?;
        temp_vault.set(PLAID_BYO_SECRET_KEY, &byo_secret)?;
        let http = AuditedHttpClient::new(
            format!("plaid-{conn_id}"),
            state.local_only_mode(),
            Some(Arc::clone(&state.db)),
        )?;
        let connector = PlaidConnector::new(
            PlaidConfig {
                environment: env,
                base_url_override: None,
                client_id_secret_key: PLAID_BYO_CLIENT_ID_KEY.to_string(),
                secret_key: PLAID_BYO_SECRET_KEY.to_string(),
                access_token_secret_key: access_token_key.clone(),
                institution_name: Some(display_name.clone()),
                managed_proxy: false,
            },
            Arc::clone(&temp_vault),
            http,
        );
        let exchanged = connector.exchange_public_token(public_token).await?;
        let token = temp_vault
            .get(&access_token_key)?
            .ok_or_else(|| ApiError::internal("exchanged Plaid access token missing from staging store"))?;
        (exchanged.item_id, token.to_string())
    };

    let mut cfg_obj = serde_json::Map::new();
    cfg_obj.insert("environment".into(), env.as_str().into());
    cfg_obj.insert("item_id".into(), item_id.clone().into());
    cfg_obj.insert("institution_name".into(), display_name.clone().into());
    cfg_obj.insert("managed".into(), false.into());
    if let Some(inst_id) = institution_id {
        cfg_obj.insert("institution_id".into(), inst_id.into());
    }
    cfg_obj.insert(
        "vault_keys".into(),
        serde_json::json!({
            "client_id_key": PLAID_BYO_CLIENT_ID_KEY,
            "secret_key": PLAID_BYO_SECRET_KEY,
            "access_token_key": access_token_key,
        }),
    );
    let config_json = serde_json::Value::Object(cfg_obj).to_string();

    let now = Utc::now().to_rfc3339();
    let mut record = HearthConnection {
        id: conn_id,
        owner_user_id: user.id.clone(),
        connector_kind: ConnectorKind::Plaid,
        display_name,
        status: ConnectionStatus::Healthy,
        last_sync_at: None,
        last_error: None,
        cursor_json: None,
        config_json,
        created_at: now.clone(),
        updated_at: now,
    };

    {
        let mut db = state.lock_db()?;
        if state.vault_generation() != start_gen {
            return Err(ApiError::conflict(
                "Vault was reset while connecting this Plaid feed. Please reconnect again.",
            ));
        }
        let tx = db.conn_mut().transaction()?;
        tx.execute(
            "INSERT INTO connections (
                id, owner_user_id, connector_kind, display_name, status,
                last_sync_at, last_error, cursor_json, config_json, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL, NULL, ?6, ?7, ?8)",
            rusqlite::params![
                record.id,
                record.owner_user_id,
                record.connector_kind.as_str(),
                record.display_name,
                record.status.as_str(),
                record.config_json,
                record.created_at,
                record.updated_at,
            ],
        )?;
        state
            .vault
            .set_in_tx(&tx, &access_token_key, &staged_access_token)?;
        tx.commit()?;
    }

    let (sync, sync_error) = if req.sync_now.unwrap_or(false) {
        match run_connection_sync(&state, &record, Some(&user.id)).await {
            Ok(res) => {
                if let Ok(reloaded) = load_connection_by_id(&state, &record.id) {
                    record = reloaded;
                }
                (Some(res), None)
            }
            Err(err) => {
                let msg = err.message().to_string();
                if let Ok(reloaded) = load_connection_by_id(&state, &record.id) {
                    record = reloaded;
                }
                (None, Some(msg))
            }
        }
    } else {
        (None, None)
    };

    Ok(Json(ConnectionWithSyncResponse {
        connection: record,
        sync,
        sync_error,
        sync_queued: false,
        verified_message: None,
        item_id: Some(item_id),
    }))
}

// ============================================================================
// Auto-Sync Settings & Background Scheduler
// ============================================================================

async fn get_sync_settings(
    State(state): State<AppState>,
    AuthUser(_user): AuthUser,
) -> ApiResult<Json<SyncConfig>> {
    let cfg = state
        .config
        .read()
        .map_err(|_| ApiError::internal("config lock poisoned"))?
        .sync
        .clone();
    Ok(Json(cfg))
}

#[derive(Debug, Deserialize)]
struct UpdateSyncSettingsRequest {
    enabled: Option<bool>,
    interval_minutes: Option<u64>,
    lookback_days: Option<u32>,
}

async fn update_sync_settings(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(req): Json<UpdateSyncSettingsRequest>,
) -> ApiResult<Json<SyncConfig>> {
    if user.role != UserRole::Admin {
        return Err(ApiError::forbidden(
            "only a household admin can update household sync settings",
        ));
    }
    let updated = {
        let mut guard = state
            .config
            .write()
            .map_err(|_| ApiError::internal("config lock poisoned"))?;
        if let Some(enabled) = req.enabled {
            guard.sync.enabled = enabled;
        }
        if let Some(interval) = req.interval_minutes {
            guard.sync.interval_minutes = interval.clamp(15, 10_080);
        }
        if let Some(lookback) = req.lookback_days {
            guard.sync.lookback_days = lookback.clamp(7, 730);
        }
        guard.sync.clone()
    };

    let serialized = serde_json::to_string(&updated)?;
    state.vault.set(SYNC_SETTINGS_KEY, &serialized)?;
    Ok(Json(updated))
}

/// Returns remote connections that are due for automatic background syncing at `now`.
pub fn find_due_connections(
    connections: &[HearthConnection],
    interval_minutes: u64,
    now: DateTime<Utc>,
) -> Vec<HearthConnection> {
    let interval = Duration::minutes(interval_minutes.max(15) as i64);
    let error_backoff = Duration::minutes(interval_minutes.max(60) as i64);

    connections
        .iter()
        .filter(|c| {
            matches!(
                c.connector_kind,
                ConnectorKind::Simplefin | ConnectorKind::Teller | ConnectorKind::Plaid
            )
        })
        .filter(|c| {
            !matches!(
                c.status,
                ConnectionStatus::NeedsReauth | ConnectionStatus::Disconnected
            )
        })
        .filter(|c| {
            let last_sync_due = match c.last_sync_at.as_deref() {
                None => true,
                Some(raw) => DateTime::parse_from_rfc3339(raw)
                    .map(|dt| now.signed_duration_since(dt.with_timezone(&Utc)) >= interval)
                    .unwrap_or(true),
            };
            if !last_sync_due {
                return false;
            }
            if matches!(
                c.status,
                ConnectionStatus::RateLimited | ConnectionStatus::Error
            ) {
                return DateTime::parse_from_rfc3339(&c.updated_at)
                    .map(|dt| now.signed_duration_since(dt.with_timezone(&Utc)) >= error_backoff)
                    .unwrap_or(false);
            }
            true
        })
        .cloned()
        .collect()
}

/// Spawns a lightweight background loop inside the Privacy Vault that periodically
/// refreshes due financial connections (including promptly after host wake from sleep).
pub fn spawn_background_sync(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(20)).await;
        let mut ticker = tokio::time::interval(std::time::Duration::from_secs(60));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            ticker.tick().await;
            if state.demo_mode || state.local_only_mode() {
                continue;
            }
            let sync_cfg = match state.config.read() {
                Ok(c) => c.sync.clone(),
                Err(_) => continue,
            };
            if !sync_cfg.enabled {
                continue;
            }
            let all_remote = {
                let Ok(db) = state.lock_db() else {
                    continue;
                };
                let Ok(mut stmt) = db.conn().prepare_cached(
                    "SELECT id, owner_user_id, connector_kind, display_name, status,
                            last_sync_at, last_error, cursor_json, config_json, created_at, updated_at
                     FROM connections WHERE connector_kind IN ('simplefin', 'teller', 'plaid')",
                ) else {
                    continue;
                };
                let collected = match stmt.query_map([], row_to_connection) {
                    Ok(rows) => rows.filter_map(Result::ok).collect::<Vec<_>>(),
                    Err(_) => continue,
                };
                collected
            };

            let due = find_due_connections(&all_remote, sync_cfg.interval_minutes, Utc::now());
            if due.is_empty() {
                continue;
            }
            let start_gen = state.vault_generation();
            let mut synced_connections = 0usize;
            let mut total_added = 0usize;
            let mut total_promoted = 0usize;
            let mut total_updated_accounts = 0usize;
            let mut synced_account_ids: Vec<String> = Vec::new();
            let mut seen_synced_accounts: HashSet<String> = HashSet::new();

            for conn_rec in due {
                if state.local_only_mode() || state.vault_generation() != start_gen {
                    break;
                }
                tracing::info!(
                    connection_id = %conn_rec.id,
                    display_name = %conn_rec.display_name,
                    "running scheduled background bank sync"
                );
                match run_connection_sync_inner(&state, &conn_rec, None, false, false).await {
                    Ok((res, acct_ids)) => {
                        synced_connections += 1;
                        total_added += res.added;
                        total_promoted += res.promoted_pending;
                        total_updated_accounts += res.updated_accounts;
                        if res.added > 0 || res.promoted_pending > 0 {
                            for acct_id in acct_ids {
                                if seen_synced_accounts.insert(acct_id.clone()) {
                                    synced_account_ids.push(acct_id);
                                }
                            }
                        }
                    }
                    Err(err) => {
                        tracing::warn!(
                            connection_id = %conn_rec.id,
                            error = %err.message(),
                            "scheduled background bank sync failed"
                        );
                    }
                }
            }

            let mut categorization_cancelled = false;
            if state.vault_generation() == start_gen && (total_added > 0 || total_promoted > 0) {
                if let Ok(summary) = run_categorization_pipeline(
                    &state,
                    CategorizeOptions {
                        account_ids: if synced_account_ids.is_empty() {
                            None
                        } else {
                            Some(synced_account_ids)
                        },
                        user_id: None,
                        recategorize_suggested: false,
                        detect_transfers: true,
                        max_inline_ai_groups: Some(40),
                    },
                )
                .await
                {
                    categorization_cancelled = summary.cancelled;
                }
            }

            if synced_connections > 0
                && state.vault_generation() == start_gen
                && !categorization_cancelled
            {
                state.emit_event(
                    "sync_completed",
                    serde_json::json!({
                        "synced_connections": synced_connections,
                        "added": total_added,
                        "promoted_pending": total_promoted,
                        "updated_accounts": total_updated_accounts,
                    }),
                );
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_conn(
        id: &str,
        status: ConnectionStatus,
        last_sync_at: Option<&str>,
        updated_at: &str,
    ) -> HearthConnection {
        HearthConnection {
            id: id.to_string(),
            owner_user_id: "u1".to_string(),
            connector_kind: ConnectorKind::Plaid,
            display_name: "Chase".to_string(),
            status,
            last_sync_at: last_sync_at.map(String::from),
            last_error: None,
            cursor_json: None,
            config_json: "{}".to_string(),
            created_at: "2026-12-01T00:00:00Z".to_string(),
            updated_at: updated_at.to_string(),
        }
    }

    #[test]
    fn find_due_connections_skips_fresh_and_needs_reauth_and_backs_off_errors() {
        let now = DateTime::parse_from_rfc3339("2026-12-18T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let conns = vec![
            sample_conn("never", ConnectionStatus::Healthy, None, "2026-12-18T11:50:00Z"),
            sample_conn("fresh", ConnectionStatus::Healthy, Some("2026-12-18T11:30:00Z"), "2026-12-18T11:30:00Z"),
            sample_conn("stale", ConnectionStatus::Healthy, Some("2026-12-18T05:00:00Z"), "2026-12-18T05:00:00Z"),
            sample_conn("reauth", ConnectionStatus::NeedsReauth, Some("2026-12-17T00:00:00Z"), "2026-12-17T00:00:00Z"),
            sample_conn("err-recent", ConnectionStatus::Error, Some("2026-12-18T00:00:00Z"), "2026-12-18T11:00:00Z"),
            sample_conn("err-old", ConnectionStatus::Error, Some("2026-12-18T00:00:00Z"), "2026-12-18T05:00:00Z"),
        ];
        let due = find_due_connections(&conns, 360, now);
        let ids: Vec<&str> = due.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids, vec!["never", "stale", "err-old"]);
    }
}
