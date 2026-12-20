//! Per-member credentials, separate from the household asset. A lookup returns
//! a suggestion only. Saving it uses the same reviewed write as a manual value.
use crate::{
    auth::AuthUser,
    error::{ApiError, ApiResult},
    state::AppState,
};
use axum::{extract::State, routing::post, Json, Router};
use hearth_connectors::{estimates::Provider, AuditedHttpClient};
use hearth_core::SecretStore;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use zeroize::Zeroizing;

pub(super) fn router() -> Router<AppState> {
    Router::new()
        .route("/accounts/assets/access", post(change_access))
        .route("/accounts/assets/estimate", post(estimate))
}

fn vault_key(user_id: &str, provider: Provider) -> String {
    format!("assets.{}.{}", provider.as_str(), user_id)
}

#[derive(Serialize)]
pub(super) struct Access {
    zillow: bool,
    vinaudit: bool,
    demo: bool,
    local_only: bool,
}

pub(super) fn access(state: &AppState, user_id: &str) -> ApiResult<Access> {
    let keys = state.vault.list_keys()?;
    Ok(Access {
        zillow: keys.contains(&vault_key(user_id, Provider::Zillow)),
        vinaudit: keys.contains(&vault_key(user_id, Provider::Vinaudit)),
        demo: state.demo_mode,
        local_only: state.local_only_mode(),
    })
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
enum Change {
    Save { provider: Provider, api_key: String },
    Remove { provider: Provider },
}

async fn change_access(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(req): Json<Change>,
) -> ApiResult<Json<Access>> {
    if state.demo_mode {
        return Err(ApiError::forbidden(
            "Provider credentials are disabled in demo mode.",
        ));
    }
    match req {
        Change::Save { provider, api_key } => {
            let key = Zeroizing::new(api_key);
            let trimmed = key.trim();
            if trimmed.is_empty()
                || trimmed.len() > 4096
                || !trimmed.bytes().all(|b| b.is_ascii_graphic())
            {
                return Err(ApiError::bad_request(
                    "Enter a valid API credential without spaces.",
                ));
            }
            state.vault.set(&vault_key(&user.id, provider), trimmed)?;
        }
        Change::Remove { provider } => {
            state.vault.delete(&vault_key(&user.id, provider))?;
        }
    }
    Ok(Json(access(&state, &user.id)?))
}

#[derive(Deserialize)]
struct Lookup {
    provider: Provider,
    reference: String,
}

#[derive(Serialize)]
struct Estimate {
    provider: Provider,
    value_cents: i64,
    as_of_date: String,
}

async fn estimate(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(req): Json<Lookup>,
) -> ApiResult<Json<Estimate>> {
    if state.demo_mode || state.local_only_mode() {
        return Err(ApiError::forbidden(
            "Online estimates are disabled in demo and local-only mode.",
        ));
    }
    let reference = req
        .provider
        .normalize(&req.reference)
        .map_err(ApiError::bad_request)?;
    let key = state
        .vault
        .get(&vault_key(&user.id, req.provider))?
        .ok_or_else(|| ApiError::bad_request("Connect your provider account first."))?;
    let client = AuditedHttpClient::new(
        req.provider.as_str(),
        state.local_only_mode(),
        Some(Arc::clone(&state.db)),
    )?;
    let value_cents = req
        .provider
        .lookup(&client, &key, &reference)
        .await
        .map_err(ApiError::unprocessable)?;
    Ok(Json(Estimate {
        provider: req.provider,
        value_cents,
        as_of_date: chrono::Utc::now().date_naive().to_string(),
    }))
}
