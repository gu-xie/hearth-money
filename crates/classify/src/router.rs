//! DecisionProvider routers: `OffProvider`, `FallbackRouter`, `CompareRouter`,
//! and config-driven router factory.

use crate::{
    ClassifyError, DecisionProvider, GeminiDecisionProvider, JevProvider, LocalOnlyCheck,
    LogprobProvider, NetworkAuditSink,
};
use async_trait::async_trait;
use hearth_core::config::{DecisionConfig, DecisionEndpointConfig, DecisionRouterMode};
use hearth_core::types::{DecisionRequest, DecisionResponse, PrivacyScope};
use hearth_core::vault::SecretStore;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

/// Disabled decision provider (`mode = off`).
pub struct OffProvider;

#[async_trait]
impl DecisionProvider for OffProvider {
    fn provider_id(&self) -> &str {
        "off"
    }

    fn privacy_scope(&self) -> PrivacyScope {
        PrivacyScope::OnThisHost
    }

    async fn decide(&self, _req: &DecisionRequest) -> Result<DecisionResponse, ClassifyError> {
        Err(ClassifyError::ProviderDisabled)
    }

    async fn health_check(&self) -> Result<(), ClassifyError> {
        Ok(())
    }
}

/// Tries `primary`; on any error, seamlessly falls back to `fallback`.
pub struct FallbackRouter {
    primary: Arc<dyn DecisionProvider>,
    fallback: Arc<dyn DecisionProvider>,
    provider_id: String,
}

impl FallbackRouter {
    pub fn new(primary: Arc<dyn DecisionProvider>, fallback: Arc<dyn DecisionProvider>) -> Self {
        let provider_id = format!("fallback({}->{})", primary.provider_id(), fallback.provider_id());
        Self {
            primary,
            fallback,
            provider_id,
        }
    }
}

#[async_trait]
impl DecisionProvider for FallbackRouter {
    fn provider_id(&self) -> &str {
        &self.provider_id
    }

    fn privacy_scope(&self) -> PrivacyScope {
        self.primary.privacy_scope()
    }

    async fn decide(&self, req: &DecisionRequest) -> Result<DecisionResponse, ClassifyError> {
        match self.primary.decide(req).await {
            Ok(resp) => Ok(resp),
            Err(primary_err) => {
                tracing::warn!(
                    primary = self.primary.provider_id(),
                    fallback = self.fallback.provider_id(),
                    error = %primary_err,
                    "primary decision provider failed; invoking fallback"
                );
                self.fallback.decide(req).await
            }
        }
    }

    async fn health_check(&self) -> Result<(), ClassifyError> {
        if self.primary.health_check().await.is_ok() {
            Ok(())
        } else {
            self.fallback.health_check().await
        }
    }
}

/// Agreement statistics tracked by `CompareRouter`.
#[derive(Debug, Default)]
pub struct CompareMetrics {
    pub total: AtomicU64,
    pub agreements: AtomicU64,
    pub disagreements: AtomicU64,
    pub shadow_errors: AtomicU64,
}

impl CompareMetrics {
    pub fn agreement_rate(&self) -> f64 {
        let total = self.total.load(Ordering::Relaxed);
        let shadow_errs = self.shadow_errors.load(Ordering::Relaxed);
        let compared = total.saturating_sub(shadow_errs);
        if compared == 0 {
            1.0
        } else {
            (self.agreements.load(Ordering::Relaxed) as f64) / (compared as f64)
        }
    }
}

/// Runs `primary` and `shadow` concurrently, logs agreement/disagreement metrics,
/// and returns `primary`'s decision.
pub struct CompareRouter {
    primary: Arc<dyn DecisionProvider>,
    shadow: Arc<dyn DecisionProvider>,
    provider_id: String,
    metrics: Arc<CompareMetrics>,
}

impl CompareRouter {
    pub fn new(primary: Arc<dyn DecisionProvider>, shadow: Arc<dyn DecisionProvider>) -> Self {
        let provider_id = format!("compare({}+{})", primary.provider_id(), shadow.provider_id());
        Self {
            primary,
            shadow,
            provider_id,
            metrics: Arc::new(CompareMetrics::default()),
        }
    }

    pub fn metrics(&self) -> Arc<CompareMetrics> {
        Arc::clone(&self.metrics)
    }
}

#[async_trait]
impl DecisionProvider for CompareRouter {
    fn provider_id(&self) -> &str {
        &self.provider_id
    }

    fn privacy_scope(&self) -> PrivacyScope {
        self.primary.privacy_scope()
    }

    async fn decide(&self, req: &DecisionRequest) -> Result<DecisionResponse, ClassifyError> {
        let (primary_res, shadow_res) = tokio::join!(self.primary.decide(req), self.shadow.decide(req));
        let primary = primary_res?;

        self.metrics.total.fetch_add(1, Ordering::Relaxed);
        match shadow_res {
            Ok(shadow) => {
                if shadow.label == primary.label {
                    self.metrics.agreements.fetch_add(1, Ordering::Relaxed);
                } else {
                    self.metrics.disagreements.fetch_add(1, Ordering::Relaxed);
                    tracing::info!(
                        task = %req.task,
                        primary_provider = %primary.provider_id,
                        primary_label = %primary.label,
                        primary_conf = primary.confidence,
                        shadow_provider = %shadow.provider_id,
                        shadow_label = %shadow.label,
                        shadow_conf = shadow.confidence,
                        "shadow decision provider disagreed with primary"
                    );
                }
            }
            Err(err) => {
                self.metrics.shadow_errors.fetch_add(1, Ordering::Relaxed);
                tracing::debug!(
                    shadow = self.shadow.provider_id(),
                    error = %err,
                    "shadow decision provider errored"
                );
            }
        }

        Ok(primary)
    }

    async fn health_check(&self) -> Result<(), ClassifyError> {
        self.primary.health_check().await
    }
}

fn build_single_endpoint(
    cfg: &DecisionEndpointConfig,
    timeout_ms: u64,
    local_only_check: LocalOnlyCheck,
    secrets: Option<Arc<dyn SecretStore>>,
    audit: Option<Arc<dyn NetworkAuditSink>>,
) -> Result<Arc<dyn DecisionProvider>, ClassifyError> {
    let initial_local_only = local_only_check();
    match cfg.kind {
        DecisionRouterMode::Jev | DecisionRouterMode::JevCompatible => Ok(Arc::new(
            JevProvider::new(cfg.clone(), timeout_ms, initial_local_only, secrets, audit)?
                .with_local_only_check(local_only_check),
        )),
        DecisionRouterMode::Gemini => Ok(Arc::new(
            GeminiDecisionProvider::new(
                cfg.clone(),
                timeout_ms,
                initial_local_only,
                secrets,
                audit,
            )?
            .with_local_only_check(local_only_check),
        )),
        DecisionRouterMode::Logprob => Ok(Arc::new(
            LogprobProvider::new(cfg.clone(), timeout_ms, initial_local_only, secrets, audit)?
                .with_local_only_check(local_only_check),
        )),
        DecisionRouterMode::Off => Ok(Arc::new(OffProvider)),
        DecisionRouterMode::Fallback | DecisionRouterMode::Compare => Err(ClassifyError::Config(
            "endpoint kind must be jev, jev_compatible, gemini, logprob, or off".to_string(),
        )),
    }
}

/// Builds a `DecisionProvider` router from `DecisionConfig` with a static `local_only_mode` flag.
pub fn build_decision_router(
    config: &DecisionConfig,
    local_only_mode: bool,
    secrets: Option<Arc<dyn SecretStore>>,
    audit: Option<Arc<dyn NetworkAuditSink>>,
) -> Result<Arc<dyn DecisionProvider>, ClassifyError> {
    build_decision_router_with_policy(
        config,
        Arc::new(move || local_only_mode),
        secrets,
        audit,
    )
}

/// Builds a `DecisionProvider` router from `DecisionConfig` with a live `local_only_mode`
/// policy check evaluated immediately before every primary, fallback, and shadow outbound attempt.
pub fn build_decision_router_with_policy(
    config: &DecisionConfig,
    local_only_check: LocalOnlyCheck,
    secrets: Option<Arc<dyn SecretStore>>,
    audit: Option<Arc<dyn NetworkAuditSink>>,
) -> Result<Arc<dyn DecisionProvider>, ClassifyError> {
    match config.mode {
        DecisionRouterMode::Off => Ok(Arc::new(OffProvider)),
        DecisionRouterMode::Jev
        | DecisionRouterMode::JevCompatible
        | DecisionRouterMode::Gemini
        | DecisionRouterMode::Logprob => {
            let primary_cfg = config.primary.as_ref().ok_or_else(|| {
                ClassifyError::Config("ai.decision.primary must be configured".to_string())
            })?;
            build_single_endpoint(
                primary_cfg,
                config.timeout_ms,
                local_only_check,
                secrets,
                audit,
            )
        }
        DecisionRouterMode::Fallback => {
            let primary_cfg = config.primary.as_ref().ok_or_else(|| {
                ClassifyError::Config("fallback mode requires ai.decision.primary".to_string())
            })?;
            let fallback_cfg = config.fallback.as_ref().ok_or_else(|| {
                ClassifyError::Config("fallback mode requires ai.decision.fallback".to_string())
            })?;
            let primary = build_single_endpoint(
                primary_cfg,
                config.timeout_ms,
                Arc::clone(&local_only_check),
                secrets.clone(),
                audit.clone(),
            )?;
            let fallback = build_single_endpoint(
                fallback_cfg,
                config.timeout_ms,
                local_only_check,
                secrets,
                audit,
            )?;
            Ok(Arc::new(FallbackRouter::new(primary, fallback)))
        }
        DecisionRouterMode::Compare => {
            let primary_cfg = config.primary.as_ref().ok_or_else(|| {
                ClassifyError::Config("compare mode requires ai.decision.primary".to_string())
            })?;
            let shadow_cfg = config.shadow.as_ref().ok_or_else(|| {
                ClassifyError::Config("compare mode requires ai.decision.shadow".to_string())
            })?;
            let primary = build_single_endpoint(
                primary_cfg,
                config.timeout_ms,
                Arc::clone(&local_only_check),
                secrets.clone(),
                audit.clone(),
            )?;
            let shadow = build_single_endpoint(
                shadow_cfg,
                config.timeout_ms,
                local_only_check,
                secrets,
                audit,
            )?;
            Ok(Arc::new(CompareRouter::new(primary, shadow)))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{DbNetworkAuditSink, MockDecisionProvider};
    use hearth_core::db::{Database, MasterKey};
    use hearth_core::privacy::{NetworkLogFilter, NetworkLogger};
    use hearth_core::types::DecisionKind;
    use std::sync::Mutex;

    #[tokio::test]
    async fn fallback_router_recovers_from_off_or_failing_primary() {
        let primary: Arc<dyn DecisionProvider> = Arc::new(OffProvider);
        let fallback: Arc<dyn DecisionProvider> = Arc::new(MockDecisionProvider::new("mock-fb"));
        let router = FallbackRouter::new(primary, fallback);

        let req = DecisionRequest {
            task: "categorize_transaction".to_string(),
            kind: DecisionKind::Choice,
            prompt: "Merchant: Whole Foods Market | Amount: -$82.00".to_string(),
            labels: vec!["Groceries".to_string(), "Dining".to_string()],
            context: serde_json::json!({}),
        };
        let resp = router.decide(&req).await.expect("fallback should succeed");
        assert_eq!(resp.label, "Groceries");
        assert_eq!(resp.provider_id, "mock-fb");
    }

    #[tokio::test]
    async fn compare_router_tracks_agreement_metrics() {
        let primary: Arc<dyn DecisionProvider> = Arc::new(MockDecisionProvider::new("p1"));
        let shadow: Arc<dyn DecisionProvider> = Arc::new(MockDecisionProvider::new("s1"));
        let router = CompareRouter::new(primary, shadow);
        let metrics = router.metrics();

        let req = DecisionRequest {
            task: "categorize_transaction".to_string(),
            kind: DecisionKind::Choice,
            prompt: "Merchant: Blue Bottle Coffee | Amount: -$6.50".to_string(),
            labels: vec!["Coffee & Cafes".to_string(), "Dining".to_string()],
            context: serde_json::json!({}),
        };

        let resp = router.decide(&req).await.unwrap();
        assert_eq!(resp.label, "Coffee & Cafes");
        assert_eq!(metrics.total.load(Ordering::Relaxed), 1);
        assert_eq!(metrics.agreements.load(Ordering::Relaxed), 1);
        assert_eq!(metrics.agreement_rate(), 1.0);
    }

    #[tokio::test]
    async fn local_only_mode_blocks_external_host_and_logs_blocked_entry() {
        let db = Arc::new(Mutex::new(
            Database::open_in_memory(&MasterKey::from_bytes([0x55; 32])).unwrap(),
        ));
        let audit: Arc<dyn NetworkAuditSink> = Arc::new(DbNetworkAuditSink::new(Arc::clone(&db)));

        let cfg = DecisionConfig {
            mode: DecisionRouterMode::JevCompatible,
            primary: Some(DecisionEndpointConfig {
                provider_id: "cloud-jev".to_string(),
                kind: DecisionRouterMode::JevCompatible,
                endpoint: "https://api.example.com/v1/decide?secret=LEAK".to_string(),
                model: "jev-v1".to_string(),
                secret_key_name: None,
            }),
            fallback: None,
            shadow: None,
            auto_apply_threshold: 0.85,
            timeout_ms: 2000,
        };

        let router = build_decision_router(&cfg, true, None, Some(audit)).unwrap();
        let req = DecisionRequest {
            task: "categorize_transaction".to_string(),
            kind: DecisionKind::Choice,
            prompt: "Merchant: Starbucks".to_string(),
            labels: vec!["Coffee & Cafes".to_string(), "Dining".to_string()],
            context: serde_json::json!({}),
        };

        let err = router
            .decide(&req)
            .await
            .expect_err("external host must be blocked in local_only_mode");
        assert!(matches!(err, ClassifyError::BlockedByLocalOnly { .. }));

        let guard = db.lock().unwrap();
        let logs = NetworkLogger::list(guard.conn(), &NetworkLogFilter::default()).unwrap();
        assert_eq!(logs.len(), 1);
        assert_eq!(logs[0].privacy_scope, PrivacyScope::Blocked);
        assert_eq!(logs[0].host, "api.example.com");
        assert_eq!(logs[0].path, "/v1/decide");
        assert!(!logs[0].path.contains("LEAK"));
    }
}
