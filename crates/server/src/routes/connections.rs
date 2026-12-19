//! Financial connections CRUD (secrets stored exclusively in `EncryptedSqlVault`),
//! connection health checks, and sync pipeline (`FinanceConnector` -> `reconcile` ->
//! deterministic `rules` -> `DecisionProvider` categorization).

use crate::auth::AuthUser;
use crate::categorize::{run_categorization_pipeline, CategorizeOptions};
use crate::db_helpers::row_to_connection;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use axum::extract::{Path, State};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use chrono::{DateTime, Duration, Utc};
use hearth_connectors::plaid::{
    PlaidConfig, PlaidConnector, PlaidEnvironment, PlaidLinkTokenOptions,
};
use hearth_connectors::reconcile::{apply_reconciliation_to_db, ReconcileConfig};
use hearth_connectors::simplefin::{claim_setup_token, SimpleFinConfig, SimpleFinConnector};
use hearth_connectors::teller::{TellerConfig, TellerConnector, DEFAULT_TELLER_BASE_URL};
use hearth_connectors::{AuditedHttpClient, ConnectorHealth, FinanceConnector};
use hearth_core::config::SyncConfig;
use hearth_core::types::{
    AccountVisibility, Connection as HearthConnection, ConnectionStatus, ConnectorKind, UserRole,
};
use hearth_core::vault::SecretStore;
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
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
        .route("/connections/{id}/health", get(connection_health))
        .route("/connections/{id}/sync", post(sync_single_connection))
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

    // Store all credentials strictly in EncryptedSqlVault.
    if let Some(creds) = req.credentials {
        for (field, value) in creds {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                continue;
            }
            let vault_key = format!("connector.{conn_id}.{field}");
            state.vault.set(&vault_key, trimmed)?;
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

    let db = state.lock_db()?;
    db.conn().execute(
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

    Ok(Json(record))
}

async fn delete_connection(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
) -> ApiResult<Json<serde_json::Value>> {
    let existing = {
        let db = state.lock_db()?;
        db.conn()
            .query_row(
                "SELECT id, owner_user_id, connector_kind, display_name, status,
                        last_sync_at, last_error, cursor_json, config_json, created_at, updated_at
                 FROM connections WHERE id = ?1",
                [&id],
                row_to_connection,
            )
            .optional()?
            .ok_or_else(|| ApiError::not_found(format!("connection '{id}' not found")))?
    };

    if existing.owner_user_id != user.id && user.role != UserRole::Admin {
        return Err(ApiError::forbidden(
            "only the connection owner or an admin can delete it",
        ));
    }

    // Purge any associated vault secrets.
    let prefix = format!("connector.{id}.");
    for key in state.vault.list_keys()? {
        if key.starts_with(&prefix) {
            let _ = state.vault.delete(&key);
        }
    }

    let db = state.lock_db()?;
    db.conn()
        .execute("DELETE FROM connections WHERE id = ?1", [&id])?;
    Ok(Json(serde_json::json!({ "deleted": true, "id": id })))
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

#[derive(Debug, Default, Serialize)]
pub struct SyncResult {
    pub added: usize,
    pub promoted_pending: usize,
    pub updated_accounts: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<String>,
    pub synced_connections: usize,
    pub failed: usize,
    pub skipped_local_only: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

async fn run_connection_sync(
    state: &AppState,
    record: &HearthConnection,
) -> ApiResult<SyncResult> {
    let connector = build_connector_for_record(state, record)?;
    state.emit_event(
        "sync_started",
        serde_json::json!({ "connection_id": record.id, "display_name": record.display_name }),
    );

    let batch = match connector
        .sync_transactions(record.cursor_json.as_deref())
        .await
    {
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
        connection_id: Some(record.id.clone()),
        synced_connections: 1,
        failed: 0,
        skipped_local_only: false,
        warnings: batch.warnings.clone(),
    };

    let mut newly_synced_account_ids: Vec<String> = Vec::new();

    {
        let mut db = state.lock_db()?;
        // Advance the bank cursor only when all snapshots and settlement
        // updates have succeeded, including any imported-row handoffs.
        let batch_tx = db.conn_mut().transaction()?;
        let conn = &batch_tx;
        let mut ext_to_local_acct: HashMap<String, String> = HashMap::new();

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

        for acct in &batch.accounts {
            let existing_id: Option<String> = conn
                .query_row(
                    "SELECT id FROM accounts WHERE connection_id = ?1 AND external_id = ?2",
                    rusqlite::params![record.id, acct.external_id],
                    |r| r.get(0),
                )
                .optional()?;

            let local_id = if let Some(id) = existing_id {
                conn.execute(
                    "UPDATE accounts
                     SET name = ?1, mask = ?2, institution_name = ?3,
                         account_type = CASE WHEN is_manual = 0 THEN ?4 ELSE account_type END,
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
                id
            } else {
                let id = format!("acct-{}", Uuid::new_v4());
                conn.execute(
                    "INSERT INTO accounts (
                        id, connection_id, owner_user_id, visibility, external_id, name, mask,
                        institution_name, account_type, account_subtype, currency,
                        current_balance_cents, available_balance_cents, is_manual, is_hidden,
                        created_at, updated_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, 0, 0, ?14, ?15)",
                    rusqlite::params![
                        id,
                        record.id,
                        record.owner_user_id,
                        AccountVisibility::Shared.as_str(),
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
                id
            };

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
        conn.execute(
            "UPDATE connections
             SET status = 'healthy', last_sync_at = ?1, last_error = ?2,
                 cursor_json = COALESCE(?3, cursor_json), updated_at = ?1
             WHERE id = ?4",
            rusqlite::params![now_str, warning_summary, batch.next_cursor, record.id],
        )?;
        batch_tx.commit()?;
    }

    // Post-sync pipeline: transfer pairing -> rules -> history -> deterministic -> bounded concurrent AI.
    if result.added > 0 || result.promoted_pending > 0 {
        let _ = run_categorization_pipeline(
            state,
            CategorizeOptions {
                account_ids: if newly_synced_account_ids.is_empty() {
                    None
                } else {
                    Some(newly_synced_account_ids)
                },
                user_id: None,
                recategorize_suggested: false,
                detect_transfers: true,
                max_inline_ai_groups: Some(40),
            },
        )
        .await;
    }

    state.emit_event(
        "sync_completed",
        serde_json::json!({
            "connection_id": record.id,
            "added": result.added,
            "promoted_pending": result.promoted_pending,
            "updated_accounts": result.updated_accounts,
        }),
    );

    Ok(result)
}

async fn sync_single_connection(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
) -> ApiResult<Json<SyncResult>> {
    let record = load_connection_by_id(&state, &id)?;
    ensure_connection_access(&record, &user)?;

    let res = run_connection_sync(&state, &record).await?;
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

    let mut total = SyncResult::default();
    if state.local_only_mode() && !connections.is_empty() && !state.demo_mode {
        total.skipped_local_only = true;
    }
    for conn_rec in &connections {
        match run_connection_sync(&state, conn_rec).await {
            Ok(res) => {
                total.added += res.added;
                total.promoted_pending += res.promoted_pending;
                total.updated_accounts += res.updated_accounts;
                total.synced_connections += 1;
            }
            Err(_) => {
                total.failed += 1;
            }
        }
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
    replace_connection_id: Option<String>,
}

#[derive(Debug, Serialize)]
struct ConnectionWithSyncResponse {
    connection: HearthConnection,
    #[serde(skip_serializing_if = "Option::is_none")]
    sync: Option<SyncResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sync_error: Option<String>,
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
    // Preserve previous secret when replacing so a failed DB update never destroys working credentials.
    let previous_secret = if replacing_existing.is_some() {
        state.vault.get(&access_url_key)?
    } else {
        None
    };

    // Accept either a raw base64 SimpleFIN setup token or an already-claimed access URL.
    // Stage into an ephemeral store and validate before touching the live vault so a failed
    // reconnect never destroys existing working credentials.
    let (claimed_host, staged_access_url) = if raw_token.starts_with("http://")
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
        if !state.demo_mode {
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
            probe.health_check().await?;
        }
        (host, zeroize::Zeroizing::new(raw_token.to_string()))
    } else if state.demo_mode {
        (
            "beta-bridge.simplefin.org".to_string(),
            zeroize::Zeroizing::new(
                "https://demo:demo@beta-bridge.simplefin.org/simplefin".to_string(),
            ),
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
        if replacing_existing.is_some() {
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
            probe.health_check().await?;
        }
        let claimed = temp_vault
            .get(&access_url_key)?
            .ok_or_else(|| ApiError::internal("claimed SimpleFIN access URL missing from staging store"))?;
        (host, claimed)
    };

    state.vault.set(&access_url_key, &staged_access_url)?;

    let rollback_vault = |vault: &dyn hearth_core::vault::SecretStore,
                          key: &str,
                          prev: Option<&str>| {
        match prev {
            Some(secret) => {
                if let Err(restore_err) = vault.set(key, secret) {
                    tracing::error!(
                        secret_key = key,
                        error = %restore_err,
                        "failed to restore previous SimpleFIN vault secret after DB rollback"
                    );
                }
            }
            None => {
                if let Err(delete_err) = vault.delete(key) {
                    tracing::error!(
                        secret_key = key,
                        error = %delete_err,
                        "failed to remove staged SimpleFIN vault secret after DB rollback"
                    );
                }
            }
        }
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
        let db_res = (|| -> ApiResult<()> {
            let db = state.lock_db()?;
            let updated = db.conn().execute(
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
            if updated != 1 {
                return Err(ApiError::not_found(format!(
                    "connection '{}' no longer exists",
                    existing.id
                )));
            }
            Ok(())
        })();
        if let Err(err) = db_res {
            rollback_vault(
                state.vault.as_ref(),
                &access_url_key,
                previous_secret.as_deref().map(String::as_str),
            );
            return Err(err);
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
        let db_res = (|| -> ApiResult<()> {
            let db = state.lock_db()?;
            db.conn().execute(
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
            Ok(())
        })();
        if let Err(err) = db_res {
            rollback_vault(state.vault.as_ref(), &access_url_key, None);
            return Err(err);
        }
        created
    };

    // SimpleFIN setup tokens are single-use: keep the persisted connection even if the
    // initial sync hits a transient error.
    let (sync, sync_error) = if req.sync_now.unwrap_or(false) {
        match run_connection_sync(&state, &record).await {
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
        item_id: None,
    }))
}

#[derive(Debug, Serialize)]
struct VaultPlaidConfigResponse {
    byo_configured: bool,
    environment: String,
    managed_proxy_available: bool,
    local_only_mode: bool,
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

    state.vault.set(PLAID_BYO_CLIENT_ID_KEY, client_id)?;
    state.vault.set(PLAID_BYO_SECRET_KEY, secret)?;
    state.vault.set(PLAID_BYO_ENV_KEY, env.as_str())?;
    state.set_plaid_byo_configured(true);

    Ok(Json(VaultPlaidConfigResponse {
        byo_configured: true,
        environment: env.as_str().to_string(),
        managed_proxy_available: state.cloud_relay.is_some(),
        local_only_mode: state.local_only_mode(),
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

    let conn_id = format!("conn-{}", Uuid::new_v4());
    let access_token_key = format!("connector.{conn_id}.access_token");
    let env = read_byo_plaid_environment(&state);

    let item_id = if state.demo_mode {
        state
            .vault
            .set(&access_token_key, &format!("access-demo-{conn_id}"))?;
        format!("item-demo-{conn_id}")
    } else {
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
            Arc::clone(&state.vault) as Arc<dyn SecretStore>,
            http,
        );
        connector.exchange_public_token(public_token).await?.item_id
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
        let db = state.lock_db()?;
        db.conn().execute(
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
    }

    let (sync, sync_error) = if req.sync_now.unwrap_or(false) {
        match run_connection_sync(&state, &record).await {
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
                let Ok(mut stmt) = db.conn().prepare(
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
            for conn_rec in due {
                if state.local_only_mode() {
                    break;
                }
                tracing::info!(
                    connection_id = %conn_rec.id,
                    display_name = %conn_rec.display_name,
                    "running scheduled background bank sync"
                );
                if let Err(err) = run_connection_sync(&state, &conn_rec).await {
                    tracing::warn!(
                        connection_id = %conn_rec.id,
                        error = %err.message(),
                        "scheduled background bank sync failed"
                    );
                }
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
