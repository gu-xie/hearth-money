//! AI Decision & Insights status/config (never exposing raw API keys),
//! health check, decision test, grounded Financial Q&A, and plain-English rule drafter.

use crate::auth::AuthUser;
use crate::db_helpers::{load_all_categories, load_visible_transactions, require_admin};
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use axum::extract::State;
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use chrono::Utc;
use hearth_classify::{
    build_decision_router, fetch_provider_models, parse_scan_target, probe_provider_models,
    scan_ai_servers, validate_decision_endpoint_scheme, AiDiscoveryResult, ClassifyError,
    DbNetworkAuditSink, NetworkAuditSink, DEFAULT_GEMINI_DECISIONS_ENDPOINT,
    DEFAULT_GEMINI_DECISION_MODEL, DEFAULT_JEV_ENDPOINT, DEFAULT_JEV_MODEL,
};
use hearth_core::config::{DecisionConfig, DecisionEndpointConfig, DecisionRouterMode};
use hearth_core::privacy::classify_url;
use hearth_core::types::{
    AskHistoryTurn, DecisionKind, DecisionRequest, DecisionResponse, InsightsAnswer, PrivacyScope,
    RuleActions, RuleConditions, RuleDryRunResult,
};
use hearth_core::vault::{SecretStore, VaultError};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use zeroize::Zeroizing;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/ai/status", get(get_ai_status))
        .route("/ai/config", patch(update_ai_config))
        .route("/ai/health", get(ai_health))
        .route("/ai/discover", post(discover_ai_servers))
        .route("/ai/models", post(list_ai_models))
        .route("/ai/check", post(check_ai_provider))
        .route("/ai/test-decision", post(test_ai_decision))
        .route("/ai/ask", post(ask_hearth))
        .route("/ai/draft-rule", post(draft_rule))
}

#[derive(Debug, Clone, Serialize)]
pub struct AiProviderProfile {
    pub id: String,
    pub role: &'static str,
    pub name: String,
    pub kind: String,
    pub endpoint: String,
    pub host: String,
    pub model: String,
    pub privacy_scope: PrivacyScope,
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_apply_threshold: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AiStatus {
    pub local_only_mode: bool,
    pub decision_profile: AiProviderProfile,
    pub insights_profile: AiProviderProfile,
    pub shadow_profile: Option<AiProviderProfile>,
}

fn host_and_scope(endpoint: &str) -> (String, PrivacyScope) {
    match classify_url(endpoint) {
        Ok(c) => (c.host, c.scope),
        Err(_) => ("127.0.0.1".to_string(), PrivacyScope::OnThisHost),
    }
}

fn build_ai_status(state: &AppState) -> ApiResult<AiStatus> {
    let cfg = state
        .config
        .read()
        .map_err(|_| ApiError::internal("config lock poisoned"))?
        .clone();

    let decision_profile = if let Some(ref primary) = cfg.ai.decision.primary {
        let (host, scope) = host_and_scope(&primary.endpoint);
        AiProviderProfile {
            id: primary.provider_id.clone(),
            role: "decision",
            name: primary.provider_id.clone(),
            kind: format!("{:?}", primary.kind).to_ascii_lowercase(),
            endpoint: primary.endpoint.clone(),
            host,
            model: primary.model.clone(),
            privacy_scope: scope,
            enabled: cfg.ai.decision.mode != DecisionRouterMode::Off,
            auto_apply_threshold: Some(cfg.ai.decision.auto_apply_threshold),
        }
    } else if state.demo_mode {
        AiProviderProfile {
            id: "mock-decision".to_string(),
            role: "decision",
            name: "Local Decision Engine (Demo)".to_string(),
            kind: "jev_compatible".to_string(),
            endpoint: "http://127.0.0.1:8787/v1/decide".to_string(),
            host: "127.0.0.1".to_string(),
            model: "hearth-mock-v1".to_string(),
            privacy_scope: PrivacyScope::OnThisHost,
            enabled: true,
            auto_apply_threshold: Some(cfg.ai.decision.auto_apply_threshold),
        }
    } else {
        AiProviderProfile {
            id: "off".to_string(),
            role: "decision",
            name: "Disabled".to_string(),
            kind: "off".to_string(),
            endpoint: String::new(),
            host: "127.0.0.1".to_string(),
            model: String::new(),
            privacy_scope: PrivacyScope::OnThisHost,
            enabled: false,
            auto_apply_threshold: Some(cfg.ai.decision.auto_apply_threshold),
        }
    };

    let (ins_host, ins_scope) = host_and_scope(&cfg.ai.insights.endpoint);
    let insights_profile = if cfg.ai.insights.enabled {
        AiProviderProfile {
            id: cfg.ai.insights.provider_id.clone(),
            role: "insights",
            name: cfg.ai.insights.provider_id.clone(),
            kind: "openai_compatible".to_string(),
            endpoint: cfg.ai.insights.endpoint.clone(),
            host: ins_host,
            model: cfg.ai.insights.model.clone(),
            privacy_scope: ins_scope,
            enabled: true,
            auto_apply_threshold: None,
        }
    } else {
        AiProviderProfile {
            id: "mock-insights".to_string(),
            role: "insights",
            name: "Local Grounded Insights (SQLCipher)".to_string(),
            kind: "local_grounded".to_string(),
            endpoint: "http://127.0.0.1:11434/v1".to_string(),
            host: "127.0.0.1".to_string(),
            model: cfg.ai.insights.model.clone(),
            privacy_scope: PrivacyScope::OnThisHost,
            enabled: true,
            auto_apply_threshold: None,
        }
    };

    let shadow_profile = cfg.ai.decision.shadow.as_ref().map(|s| {
        let (host, scope) = host_and_scope(&s.endpoint);
        AiProviderProfile {
            id: s.provider_id.clone(),
            role: "decision",
            name: s.provider_id.clone(),
            kind: format!("{:?}", s.kind).to_ascii_lowercase(),
            endpoint: s.endpoint.clone(),
            host,
            model: s.model.clone(),
            privacy_scope: scope,
            enabled: true,
            auto_apply_threshold: None,
        }
    });

    Ok(AiStatus {
        local_only_mode: cfg.privacy.local_only_mode,
        decision_profile,
        insights_profile,
        shadow_profile,
    })
}

async fn get_ai_status(
    State(state): State<AppState>,
    AuthUser(_user): AuthUser,
) -> ApiResult<Json<AiStatus>> {
    Ok(Json(build_ai_status(&state)?))
}

#[derive(Debug, Deserialize)]
struct UpdateAiConfigRequest {
    decision_mode: Option<DecisionRouterMode>,
    decision_endpoint: Option<String>,
    decision_model: Option<String>,
    decision_provider_id: Option<String>,
    decision_api_key: Option<String>,
    auto_apply_threshold: Option<f64>,
    insights_enabled: Option<bool>,
    insights_endpoint: Option<String>,
    insights_model: Option<String>,
    insights_provider_id: Option<String>,
    insights_api_key: Option<String>,
}

async fn update_ai_config(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(req): Json<UpdateAiConfigRequest>,
) -> ApiResult<Json<AiStatus>> {
    require_admin(&user)?;

    if let Some(t) = req.auto_apply_threshold {
        if !(0.0..=1.0).contains(&t) {
            return Err(ApiError::bad_request(
                "auto_apply_threshold must be between 0.0 and 1.0",
            ));
        }
    }
    if let Some(ep) = req
        .decision_endpoint
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        validate_decision_endpoint_scheme(ep).map_err(|e| ApiError::bad_request(e.to_string()))?;
    }

    // Store any supplied API keys strictly in EncryptedSqlVault.
    let mut decision_secret_key = None;
    if let Some(ref key) = req.decision_api_key {
        if !key.trim().is_empty() {
            let k = "ai.decision.primary.api_key".to_string();
            state.vault.set(&k, key.trim())?;
            decision_secret_key = Some(k);
        }
    }
    let mut insights_secret_key = None;
    if let Some(ref key) = req.insights_api_key {
        if !key.trim().is_empty() {
            let k = "ai.insights.api_key".to_string();
            state.vault.set(&k, key.trim())?;
            insights_secret_key = Some(k);
        }
    }

    {
        let mut cfg = state
            .config
            .write()
            .map_err(|_| ApiError::internal("config lock poisoned"))?;
        if let Some(mode) = req.decision_mode {
            cfg.ai.decision.mode = mode;
        }
        if let Some(t) = req.auto_apply_threshold {
            cfg.ai.decision.auto_apply_threshold = t;
        }
        if req.decision_endpoint.is_some()
            || req.decision_model.is_some()
            || req.decision_provider_id.is_some()
            || decision_secret_key.is_some()
        {
            let existing = cfg.ai.decision.primary.clone();
            let resolved_kind = req
                .decision_mode
                .or_else(|| existing.as_ref().map(|e| e.kind))
                .unwrap_or(DecisionRouterMode::JevCompatible);
            let default_endpoint = match resolved_kind {
                DecisionRouterMode::Gemini => DEFAULT_GEMINI_DECISIONS_ENDPOINT,
                DecisionRouterMode::Jev => DEFAULT_JEV_ENDPOINT,
                _ => "http://127.0.0.1:8787/v1/decide",
            };
            let default_model = match resolved_kind {
                DecisionRouterMode::Gemini => DEFAULT_GEMINI_DECISION_MODEL,
                DecisionRouterMode::Jev => DEFAULT_JEV_MODEL,
                _ => "clef-finance-v1",
            };
            let resolved_endpoint = req
                .decision_endpoint
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| {
                    existing
                        .as_ref()
                        .filter(|e| e.kind == resolved_kind)
                        .map(|e| e.endpoint.trim().to_string())
                        .filter(|s| !s.is_empty())
                })
                .unwrap_or_else(|| default_endpoint.to_string());
            cfg.ai.decision.primary = Some(DecisionEndpointConfig {
                provider_id: req
                    .decision_provider_id
                    .or_else(|| existing.as_ref().map(|e| e.provider_id.clone()))
                    .unwrap_or_else(|| "custom-decision".to_string()),
                kind: resolved_kind,
                endpoint: resolved_endpoint,
                model: req
                    .decision_model
                    .or_else(|| existing.as_ref().map(|e| e.model.clone()))
                    .unwrap_or_else(|| default_model.to_string()),
                secret_key_name: decision_secret_key
                    .or_else(|| existing.and_then(|e| e.secret_key_name)),
            });
        }
        if let Some(enabled) = req.insights_enabled {
            cfg.ai.insights.enabled = enabled;
        }
        if let Some(ep) = req.insights_endpoint {
            cfg.ai.insights.endpoint = ep;
        }
        if let Some(model) = req.insights_model {
            cfg.ai.insights.model = model;
        }
        if let Some(pid) = req.insights_provider_id {
            cfg.ai.insights.provider_id = pid;
        }
        if let Some(sk) = insights_secret_key {
            cfg.ai.insights.secret_key_name = Some(sk);
        }
        if let Ok(serialized) = serde_json::to_string(&cfg.ai) {
            state.vault.set("ai.settings", &serialized)?;
        }
    }

    state.rebuild_ai_providers()?;
    Ok(Json(build_ai_status(&state)?))
}

#[derive(Debug, Deserialize)]
struct DiscoverAiRequest {
    host: Option<String>,
}

async fn discover_ai_servers(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    body: Option<Json<DiscoverAiRequest>>,
) -> ApiResult<Json<AiDiscoveryResult>> {
    require_admin(&user)?;
    let host = body.and_then(|Json(b)| b.host);
    let target = parse_scan_target(host.as_deref()).map_err(ApiError::bad_request)?;
    let audit: Arc<dyn NetworkAuditSink> = Arc::new(DbNetworkAuditSink::new(state.db.clone()));
    let result = scan_ai_servers(&target, Some(&audit)).await;
    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
struct ListAiModelsRequest {
    endpoint: String,
    api_key: Option<String>,
    role: Option<String>,
}

#[derive(Debug, Serialize)]
struct ListAiModelsResponse {
    models: Vec<String>,
}

async fn list_ai_models(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(req): Json<ListAiModelsRequest>,
) -> ApiResult<Json<ListAiModelsResponse>> {
    require_admin(&user)?;
    let local_only = state.local_only_mode();
    let inline_key = req.api_key.as_deref().map(str::trim).filter(|k| !k.is_empty());
    let stored_key = if inline_key.is_none() {
        let vault_key_name = match req.role.as_deref() {
            Some("insights") => "ai.insights.api_key",
            _ => "ai.decision.primary.api_key",
        };
        state.vault.get(vault_key_name).ok().flatten()
    } else {
        None
    };
    let effective_key = inline_key.or_else(|| stored_key.as_deref().map(String::as_str));
    let audit: Arc<dyn NetworkAuditSink> = Arc::new(DbNetworkAuditSink::new(state.db.clone()));
    let models = fetch_provider_models(&req.endpoint, effective_key, local_only, Some(&audit))
        .await
        .map_err(|e| ApiError::bad_request(e.to_string()))?;
    Ok(Json(ListAiModelsResponse { models }))
}

/// Ephemeral read-only overlay so connectivity checks can test a typed (unsaved) API key
/// without mutating or persisting anything to the SQLCipher vault.
struct OverlaySecretStore {
    inner: Arc<dyn SecretStore>,
    override_key: String,
    override_value: Option<Zeroizing<String>>,
}

impl SecretStore for OverlaySecretStore {
    fn get(&self, key: &str) -> Result<Option<Zeroizing<String>>, VaultError> {
        if key == self.override_key {
            if let Some(ref val) = self.override_value {
                return Ok(Some(Zeroizing::new(val.as_str().to_string())));
            }
        }
        self.inner.get(key)
    }

    fn set(&self, _key: &str, _value: &str) -> Result<(), VaultError> {
        Err(VaultError::EmptyKey)
    }

    fn delete(&self, _key: &str) -> Result<bool, VaultError> {
        Ok(false)
    }

    fn list_keys(&self) -> Result<Vec<String>, VaultError> {
        self.inner.list_keys()
    }
}

#[derive(Debug, Deserialize)]
struct CheckAiProviderRequest {
    role: String,
    endpoint: String,
    api_key: Option<String>,
    mode: Option<DecisionRouterMode>,
    model: Option<String>,
    provider_id: Option<String>,
    run_decision: Option<bool>,
}

#[derive(Debug, Serialize)]
struct CheckAiProviderResponse {
    ok: bool,
    host: String,
    privacy_scope: PrivacyScope,
    endpoint: String,
    models_url: Option<String>,
    http_status: Option<u16>,
    latency_ms: u64,
    models: Vec<String>,
    models_error: Option<String>,
    decision: Option<DecisionResponse>,
    error: Option<String>,
}

async fn check_ai_provider(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(req): Json<CheckAiProviderRequest>,
) -> ApiResult<Json<CheckAiProviderResponse>> {
    require_admin(&user)?;
    let local_only = state.local_only_mode();
    let endpoint = req.endpoint.trim().to_string();
    let is_decision = req.role != "insights";

    if is_decision && req.mode == Some(DecisionRouterMode::Off) {
        return Ok(Json(CheckAiProviderResponse {
            ok: false,
            host: "127.0.0.1".to_string(),
            privacy_scope: PrivacyScope::OnThisHost,
            endpoint,
            models_url: None,
            http_status: None,
            latency_ms: 0,
            models: Vec::new(),
            models_error: None,
            decision: None,
            error: Some("Decision provider is set to Off. Choose a preset above to test.".to_string()),
        }));
    }

    if endpoint.is_empty() {
        return Ok(Json(CheckAiProviderResponse {
            ok: false,
            host: String::new(),
            privacy_scope: PrivacyScope::OnThisHost,
            endpoint,
            models_url: None,
            http_status: None,
            latency_ms: 0,
            models: Vec::new(),
            models_error: None,
            decision: None,
            error: Some("Endpoint URL is required before testing connectivity.".to_string()),
        }));
    }

    let classified = match classify_url(&endpoint) {
        Ok(c) => c,
        Err(err) => {
            return Ok(Json(CheckAiProviderResponse {
                ok: false,
                host: String::new(),
                privacy_scope: PrivacyScope::OnThisHost,
                endpoint,
                models_url: None,
                http_status: None,
                latency_ms: 0,
                models: Vec::new(),
                models_error: None,
                decision: None,
                error: Some(format!("Invalid endpoint URL: {err}")),
            }));
        }
    };

    if is_decision {
        if let Err(err) = validate_decision_endpoint_scheme(&endpoint) {
            return Ok(Json(CheckAiProviderResponse {
                ok: false,
                host: classified.host,
                privacy_scope: PrivacyScope::Blocked,
                endpoint,
                models_url: None,
                http_status: None,
                latency_ms: 0,
                models: Vec::new(),
                models_error: None,
                decision: None,
                error: Some(err.to_string()),
            }));
        }
    }

    if local_only && classified.scope == PrivacyScope::ExternalHost {
        return Ok(Json(CheckAiProviderResponse {
            ok: false,
            host: classified.host.clone(),
            privacy_scope: PrivacyScope::Blocked,
            endpoint,
            models_url: None,
            http_status: None,
            latency_ms: 0,
            models: Vec::new(),
            models_error: None,
            decision: None,
            error: Some(format!(
                "Blocked by Local-Only Privacy Guard (external host '{}'). Turn Local-Only OFF above to reach it.",
                classified.host
            )),
        }));
    }

    let vault_key_name = if is_decision {
        "ai.decision.primary.api_key"
    } else {
        "ai.insights.api_key"
    };
    let inline_key = req
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|k| !k.is_empty())
        .map(|k| Zeroizing::new(k.to_string()));
    let stored_key = if inline_key.is_none() {
        state.vault.get(vault_key_name).ok().flatten()
    } else {
        None
    };
    let has_key = inline_key.is_some() || stored_key.is_some();
    let effective_key = inline_key
        .as_deref()
        .or(stored_key.as_deref())
        .map(String::as_str);

    let audit: Arc<dyn NetworkAuditSink> = Arc::new(DbNetworkAuditSink::new(state.db.clone()));

    let (models_url, http_status, latency_ms, models, models_error) =
        match probe_provider_models(&endpoint, effective_key, local_only, Some(&audit)).await {
            Ok(probe) => (
                Some(probe.models_url),
                probe.http_status,
                probe.latency_ms,
                probe.models,
                probe.error,
            ),
            Err(ClassifyError::BlockedByLocalOnly { host }) => {
                return Ok(Json(CheckAiProviderResponse {
                    ok: false,
                    host: host.clone(),
                    privacy_scope: PrivacyScope::Blocked,
                    endpoint,
                    models_url: None,
                    http_status: None,
                    latency_ms: 0,
                    models: Vec::new(),
                    models_error: None,
                    decision: None,
                    error: Some(format!(
                        "Blocked by Local-Only Privacy Guard (external host '{host}')."
                    )),
                }));
            }
            Err(err) => (None, None, 0, Vec::new(), Some(err.to_string())),
        };

    let mut decision = None;
    let mut final_error = models_error.clone();

    if is_decision && req.run_decision.unwrap_or(false) {
        let mode = req.mode.unwrap_or(DecisionRouterMode::JevCompatible);
        let model = req
            .model
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .or_else(|| models.first().map(String::as_str))
            .unwrap_or(if mode == DecisionRouterMode::Gemini {
                DEFAULT_GEMINI_DECISION_MODEL
            } else {
                "jev-latest"
            })
            .to_string();
        let provider_id = req
            .provider_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("draft-decision")
            .to_string();
        let draft_cfg = DecisionConfig {
            mode,
            primary: Some(DecisionEndpointConfig {
                provider_id,
                kind: mode,
                endpoint: endpoint.clone(),
                model,
                secret_key_name: has_key.then(|| vault_key_name.to_string()),
            }),
            fallback: None,
            shadow: None,
            auto_apply_threshold: 0.85,
            timeout_ms: 10_000,
        };
        let secrets: Arc<dyn SecretStore> = Arc::new(OverlaySecretStore {
            inner: Arc::clone(&state.vault) as Arc<dyn SecretStore>,
            override_key: vault_key_name.to_string(),
            override_value: inline_key,
        });
        match build_decision_router(&draft_cfg, local_only, Some(secrets), Some(audit)) {
            Ok(router) => {
                let sample = DecisionRequest {
                    task: "categorize_transaction".to_string(),
                    kind: DecisionKind::Choice,
                    prompt: "Merchant: BLUE BOTTLE COFFEE | Raw: SQ *BLUE BOTTLE | Amount: -$6.75"
                        .to_string(),
                    labels: vec![
                        "Coffee & Cafes".to_string(),
                        "Dining".to_string(),
                        "Groceries".to_string(),
                        "Shopping".to_string(),
                    ],
                    context: serde_json::json!({}),
                };
                match router.decide(&sample).await {
                    Ok(resp) => {
                        decision = Some(resp);
                        // A passing decision overrides a missing/404 /models endpoint.
                        final_error = None;
                    }
                    Err(err) => {
                        final_error = Some(err.to_string());
                    }
                }
            }
            Err(err) => {
                final_error = Some(err.to_string());
            }
        }
    }

    let ok = if is_decision && req.run_decision.unwrap_or(false) {
        decision.is_some()
    } else {
        models_error.is_none()
    };

    Ok(Json(CheckAiProviderResponse {
        ok,
        host: classified.host,
        privacy_scope: classified.scope,
        endpoint,
        models_url,
        http_status,
        latency_ms,
        models,
        models_error,
        decision,
        error: if ok { None } else { final_error },
    }))
}

async fn ai_health(
    State(state): State<AppState>,
    AuthUser(_user): AuthUser,
) -> ApiResult<Json<serde_json::Value>> {
    let dec = state
        .decision_provider
        .read()
        .map_err(|_| ApiError::internal("decision provider lock poisoned"))?
        .clone();
    let ins = state
        .insights_provider
        .read()
        .map_err(|_| ApiError::internal("insights provider lock poisoned"))?
        .clone();

    let dec_res = dec.health_check().await;
    let ins_res = ins.health_check().await;

    Ok(Json(serde_json::json!({
        "decision": {
            "provider_id": dec.provider_id(),
            "privacy_scope": dec.privacy_scope(),
            "healthy": dec_res.is_ok(),
            "error": dec_res.err().map(|e| e.to_string()),
        },
        "insights": {
            "provider_id": ins.provider_id(),
            "privacy_scope": ins.privacy_scope(),
            "healthy": ins_res.is_ok(),
            "error": ins_res.err().map(|e| e.to_string()),
        }
    })))
}

async fn test_ai_decision(
    State(state): State<AppState>,
    AuthUser(_user): AuthUser,
    Json(req): Json<DecisionRequest>,
) -> ApiResult<Json<DecisionResponse>> {
    let dec = state
        .decision_provider
        .read()
        .map_err(|_| ApiError::internal("decision provider lock poisoned"))?
        .clone();
    let resp = dec.decide(&req).await?;
    Ok(Json(resp))
}

#[derive(Debug, Deserialize)]
struct AskRequest {
    question: String,
    #[serde(default)]
    history: Vec<AskHistoryTurn>,
}

async fn ask_hearth(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(req): Json<AskRequest>,
) -> ApiResult<Json<InsightsAnswer>> {
    let q = req.question.trim();
    if q.is_empty() {
        return Err(ApiError::bad_request("question must not be empty"));
    }
    let ins = state
        .insights_provider
        .read()
        .map_err(|_| ApiError::internal("insights provider lock poisoned"))?
        .clone();
    let today = Utc::now().date_naive();
    let bounded_history: Vec<AskHistoryTurn> = req.history.into_iter().rev().take(6).rev().collect();
    let answer = ins
        .ask_with_history(q, &user.id, today, &bounded_history)
        .await?;
    Ok(Json(answer))
}

#[derive(Debug, Deserialize)]
struct DraftRuleRequest {
    prompt: String,
}

#[derive(Debug, Serialize)]
pub struct DraftRulePayload {
    pub name: String,
    pub priority: i32,
    pub is_enabled: bool,
    pub conditions: RuleConditions,
    pub actions: RuleActions,
    pub stop_processing: bool,
}

#[derive(Debug, Serialize)]
pub struct DraftRuleResponse {
    pub rule: DraftRulePayload,
    pub dry_run: RuleDryRunResult,
    pub provider_id: String,
    pub privacy_scope: PrivacyScope,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
}

async fn draft_rule(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(req): Json<DraftRuleRequest>,
) -> ApiResult<Json<DraftRuleResponse>> {
    let prompt = req.prompt.trim();
    if prompt.is_empty() {
        return Err(ApiError::bad_request("prompt must not be empty"));
    }

    let (categories, txs) = {
        let db = state.lock_db()?;
        (
            load_all_categories(db.conn())?,
            load_visible_transactions(db.conn(), &user.id)?,
        )
    };

    let ins = state
        .insights_provider
        .read()
        .map_err(|_| ApiError::internal("insights provider lock poisoned"))?
        .clone();

    let drafted = ins.draft_rule(prompt, &categories, &txs).await?;
    Ok(Json(DraftRuleResponse {
        rule: DraftRulePayload {
            name: drafted.rule.name,
            priority: drafted.rule.priority,
            is_enabled: drafted.rule.is_enabled,
            conditions: drafted.rule.conditions,
            actions: drafted.rule.actions,
            stop_processing: drafted.rule.stop_processing,
        },
        dry_run: drafted.dry_run,
        provider_id: drafted.provider_id,
        privacy_scope: drafted.privacy_scope,
        host: Some("127.0.0.1".to_string()),
    }))
}
