//! DecisionProvider router (`jev`, `jev_compatible`, `logprob`, `off`, `fallback`,
//! `compare`, and `mock`) and finance decision tasks.
//!
//! Security & privacy invariants enforced on every outbound provider:
//! - Automatic HTTP redirects are strictly disabled (`reqwest::redirect::Policy::none()`).
//! - When `local_only_mode = true`, any `external_host` endpoint is blocked before leaving
//!   the server and recorded in `network_log` with `privacy_scope = "blocked"`.
//! - Every outbound request is audited in `network_log` with sanitized URLs (no query-string
//!   or userinfo secrets).
//! - API keys are read exclusively from `SecretStore` and zeroized on drop.

pub mod discovery;
pub mod gemini;
pub mod heuristics;
pub mod jev;
pub mod logprob;
pub mod mock;
pub mod router;
pub mod tasks;

use async_trait::async_trait;
use hearth_core::db::Database;
use hearth_core::privacy::{
    check_outbound_allowed, NetworkLogger, PrivacyError, RecordNetworkRequest, UrlClassification,
};
use hearth_core::types::{DecisionRequest, DecisionResponse, NetworkPurpose, PrivacyScope};
use hearth_core::vault::VaultError;
use reqwest::redirect::Policy;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use thiserror::Error;

pub use discovery::{
    fetch_provider_models, models_url_for_endpoint, parse_scan_target, probe_provider_models,
    scan_ai_servers, AiDiscoveryResult, AiServerKind, DiscoveredAiServer, ModelProbeResult,
};
pub use gemini::{
    GeminiDecisionProvider, DEFAULT_GEMINI_DECISIONS_ENDPOINT, DEFAULT_GEMINI_DECISION_MODEL,
};
pub use jev::{JevProvider, DEFAULT_JEV_ENDPOINT, DEFAULT_JEV_MODEL};
pub use logprob::LogprobProvider;
pub use mock::MockDecisionProvider;
pub use router::{
    build_decision_router, build_decision_router_with_policy, CompareMetrics, CompareRouter,
    FallbackRouter, OffProvider,
};

/// Live privacy-policy callback evaluated immediately before each outbound attempt.
pub type LocalOnlyCheck = Arc<dyn Fn() -> bool + Send + Sync>;

/// Strict byte cap for decision provider HTTP response bodies (256 KiB).
pub const MAX_DECISION_RESPONSE_BYTES: usize = 256 * 1024;
pub use heuristics::{
    build_category_criteria, classify_deterministic, select_candidate_categories,
    DeterministicMatch, TransactionAccountContext,
};
pub use tasks::{
    categorize_transaction, categorize_transaction_with_context, confirm_duplicate_or_transfer,
    score_anomaly, CategorizationOutcome,
};

#[derive(Debug, Error)]
pub enum ClassifyError {
    #[error("decision provider is disabled (mode = off)")]
    ProviderDisabled,
    #[error("outbound request to external host '{host}' blocked by local_only_mode")]
    BlockedByLocalOnly { host: String },
    #[error("invalid endpoint URL: {0}")]
    InvalidEndpoint(String),
    #[error("invalid decision request: {0}")]
    InvalidRequest(String),
    #[error("missing secret '{0}' in vault")]
    MissingSecret(String),
    #[error("vault error: {0}")]
    Vault(#[from] VaultError),
    #[error("privacy error: {0}")]
    Privacy(#[from] PrivacyError),
    #[error("HTTP error: {0}")]
    Http(#[from] reqwest::Error),
    #[error("provider returned HTTP {status}: {body}")]
    HttpStatus { status: u16, body: String },
    #[error("invalid provider response: {0}")]
    InvalidResponse(String),
    #[error("router configuration error: {0}")]
    Config(String),
}

/// Unified async trait implemented by all decision providers and routers.
#[async_trait]
pub trait DecisionProvider: Send + Sync {
    fn provider_id(&self) -> &str;
    fn privacy_scope(&self) -> PrivacyScope;
    async fn decide(&self, req: &DecisionRequest) -> Result<DecisionResponse, ClassifyError>;
    async fn health_check(&self) -> Result<(), ClassifyError>;
}

/// Sink for persisting sanitized outbound network audit records into `network_log`.
pub trait NetworkAuditSink: Send + Sync {
    fn record(&self, req: RecordNetworkRequest);
}

/// SQLCipher-backed `NetworkAuditSink` writing directly to `network_log`.
pub struct DbNetworkAuditSink {
    db: Arc<Mutex<Database>>,
}

impl DbNetworkAuditSink {
    pub fn new(db: Arc<Mutex<Database>>) -> Self {
        Self { db }
    }
}

impl NetworkAuditSink for DbNetworkAuditSink {
    fn record(&self, req: RecordNetworkRequest) {
        if let Ok(guard) = self.db.lock() {
            if let Err(err) = NetworkLogger::record(guard.conn(), req) {
                tracing::warn!(error = %err, "failed to record network_log entry");
            }
        }
    }
}

/// Builds a `reqwest::Client` with automatic HTTP redirects strictly disabled.
pub(crate) fn build_no_redirect_client(timeout_ms: u64) -> Result<reqwest::Client, ClassifyError> {
    reqwest::Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_millis(timeout_ms.max(500)))
        .build()
        .map_err(ClassifyError::Http)
}

/// Requires `https://` for any `ExternalHost` endpoint while allowing `http://`
/// for loopback (`OnThisHost`) and LAN/private (`OnYourNetwork`) endpoints.
pub fn validate_decision_endpoint_scheme(
    endpoint: &str,
) -> Result<UrlClassification, ClassifyError> {
    let parsed =
        url::Url::parse(endpoint).map_err(|e| ClassifyError::InvalidEndpoint(e.to_string()))?;
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return Err(ClassifyError::InvalidEndpoint(format!(
            "unsupported URL scheme '{scheme}'; use https:// (or http:// for local/LAN hosts)"
        )));
    }
    let classified = hearth_core::privacy::classify_url(endpoint)
        .map_err(|e| ClassifyError::InvalidEndpoint(e.to_string()))?;
    if classified.scope == PrivacyScope::ExternalHost && scheme != "https" {
        return Err(ClassifyError::InvalidEndpoint(format!(
            "external host '{}' requires https://",
            classified.host
        )));
    }
    Ok(classified)
}

/// Validates that a probability or confidence score is finite and within `[0.0, 1.0]`.
pub(crate) fn validate_prob(value: f64, field: &str) -> Result<f64, ClassifyError> {
    if !value.is_finite() || !(0.0..=1.0).contains(&value) {
        return Err(ClassifyError::InvalidResponse(format!(
            "{field} must be a finite number in [0.0, 1.0], got {value}"
        )));
    }
    Ok(value)
}

/// Reads an HTTP response body incrementally, rejecting payloads exceeding `max_bytes`
/// while returning the byte count received so far for network audit logging.
pub(crate) async fn read_bounded_body(
    mut resp: reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, (usize, ClassifyError)> {
    if let Some(len) = resp.content_length() {
        if len as usize > max_bytes {
            return Err((
                0,
                ClassifyError::InvalidResponse(format!(
                    "provider response too large ({len} bytes exceeds limit of {max_bytes})"
                )),
            ));
        }
    }
    let mut buf = Vec::with_capacity(max_bytes.min(4096));
    loop {
        match resp.chunk().await {
            Ok(Some(chunk)) => {
                let next_len = buf.len().saturating_add(chunk.len());
                if next_len > max_bytes {
                    return Err((
                        next_len,
                        ClassifyError::InvalidResponse(format!(
                            "provider response exceeded limit of {max_bytes} bytes"
                        )),
                    ));
                }
                buf.extend_from_slice(&chunk);
            }
            Ok(None) => return Ok(buf),
            Err(err) => return Err((buf.len(), ClassifyError::Http(err))),
        }
    }
}

/// Enforces HTTPS for external hosts and `local_only_mode` for an outbound endpoint.
/// If blocked, records a `privacy_scope = "blocked"` row in `network_log` before returning an error.
pub(crate) fn enforce_outbound_policy(
    endpoint: &str,
    local_only_mode: bool,
    provider_id: &str,
    method: &str,
    purpose: NetworkPurpose,
    audit: Option<&Arc<dyn NetworkAuditSink>>,
) -> Result<UrlClassification, ClassifyError> {
    if let Err(err) = validate_decision_endpoint_scheme(endpoint) {
        if let Some(sink) = audit {
            sink.record(RecordNetworkRequest {
                purpose,
                provider_id: provider_id.to_string(),
                method: method.to_string(),
                raw_url: endpoint.to_string(),
                status_code: None,
                bytes_sent: 0,
                bytes_received: 0,
                duration_ms: 0,
                blocked: true,
                error: Some(err.to_string()),
            });
        }
        return Err(err);
    }
    match check_outbound_allowed(endpoint, local_only_mode) {
        Ok(classified) => Ok(classified),
        Err(PrivacyError::BlockedByLocalOnly { host }) => {
            if let Some(sink) = audit {
                sink.record(RecordNetworkRequest {
                    purpose,
                    provider_id: provider_id.to_string(),
                    method: method.to_string(),
                    raw_url: endpoint.to_string(),
                    status_code: None,
                    bytes_sent: 0,
                    bytes_received: 0,
                    duration_ms: 0,
                    blocked: true,
                    error: Some(format!(
                        "blocked by local_only_mode (external host '{host}')"
                    )),
                });
            }
            Err(ClassifyError::BlockedByLocalOnly { host })
        }
        Err(err) => Err(ClassifyError::Privacy(err)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hearth_core::config::{DecisionEndpointConfig, DecisionRouterMode};
    use hearth_core::db::{Database, MasterKey};
    use hearth_core::privacy::{NetworkLogFilter, NetworkLogger};
    use hearth_core::types::DecisionKind;
    use hearth_core::vault::{SecretStore, VaultError};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc;
    use zeroize::Zeroizing;

    struct BlockingSecretStore {
        entered: Mutex<Option<mpsc::Sender<()>>>,
        release: Mutex<Option<mpsc::Receiver<()>>>,
    }

    impl SecretStore for BlockingSecretStore {
        fn get(&self, _key: &str) -> Result<Option<Zeroizing<String>>, VaultError> {
            if let Some(tx) = self.entered.lock().unwrap().take() {
                let _ = tx.send(());
            }
            if let Some(rx) = self.release.lock().unwrap().take() {
                let _ = rx.recv();
            }
            Ok(Some(Zeroizing::new("dummy-secret-key".to_string())))
        }
        fn set(&self, _key: &str, _value: &str) -> Result<(), VaultError> {
            Ok(())
        }
        fn delete(&self, _key: &str) -> Result<bool, VaultError> {
            Ok(false)
        }
        fn list_keys(&self) -> Result<Vec<String>, VaultError> {
            Ok(vec![])
        }
    }

    async fn assert_blocked_after_secret_wait(
        kind: DecisionRouterMode,
        endpoint: &str,
        call_health: bool,
    ) {
        let db = Arc::new(Mutex::new(
            Database::open_in_memory(&MasterKey::from_bytes([0x77; 32])).unwrap(),
        ));
        let audit: Arc<dyn NetworkAuditSink> = Arc::new(DbNetworkAuditSink::new(Arc::clone(&db)));
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let secrets: Arc<dyn SecretStore> = Arc::new(BlockingSecretStore {
            entered: Mutex::new(Some(entered_tx)),
            release: Mutex::new(Some(release_rx)),
        });
        let local_only = Arc::new(AtomicBool::new(false));
        let local_only_check = {
            let flag = Arc::clone(&local_only);
            Arc::new(move || flag.load(Ordering::SeqCst))
        };
        let cfg = DecisionEndpointConfig {
            provider_id: format!("test-{kind:?}"),
            kind,
            endpoint: endpoint.to_string(),
            model: "test-model".to_string(),
            secret_key_name: Some("ai.decision.key".to_string()),
        };
        let provider: Arc<dyn DecisionProvider> = match kind {
            DecisionRouterMode::Jev | DecisionRouterMode::JevCompatible => Arc::new(
                JevProvider::new(cfg, 3000, false, Some(secrets), Some(audit))
                    .unwrap()
                    .with_local_only_check(local_only_check),
            ),
            DecisionRouterMode::Gemini => Arc::new(
                GeminiDecisionProvider::new(cfg, 3000, false, Some(secrets), Some(audit))
                    .unwrap()
                    .with_local_only_check(local_only_check),
            ),
            DecisionRouterMode::Logprob => Arc::new(
                LogprobProvider::new(cfg, 3000, false, Some(secrets), Some(audit))
                    .unwrap()
                    .with_local_only_check(local_only_check),
            ),
            _ => unreachable!(),
        };
        let req = DecisionRequest {
            task: "categorize_transaction".to_string(),
            kind: DecisionKind::Choice,
            prompt: "Coffee shop -$5.00".to_string(),
            labels: vec!["Coffee".to_string(), "Dining".to_string()],
            context: serde_json::json!({}),
        };
        let task = tokio::spawn(async move {
            if call_health {
                provider.health_check().await.map(|_| ())
            } else {
                provider.decide(&req).await.map(|_| ())
            }
        });

        tokio::task::spawn_blocking(move || {
            entered_rx
                .recv_timeout(Duration::from_secs(5))
                .expect("timed out waiting for SecretStore::get entry")
        })
        .await
        .unwrap();
        local_only.store(true, Ordering::SeqCst);
        release_tx.send(()).unwrap();

        let err = tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .expect("timed out waiting for provider call")
            .unwrap()
            .expect_err("must block when local_only_mode flips during secret lookup");
        assert!(
            matches!(err, ClassifyError::BlockedByLocalOnly { ref host } if host == "blocked.example.invalid"),
            "unexpected error for {kind:?} (health={call_health}): {err:?}"
        );
        let guard = db.lock().unwrap();
        let logs = NetworkLogger::list(guard.conn(), &NetworkLogFilter::default()).unwrap();
        assert_eq!(logs.len(), 1, "expected 1 blocked audit entry for {kind:?} (health={call_health})");
        assert_eq!(logs[0].privacy_scope, PrivacyScope::Blocked);
        assert_eq!(logs[0].host, "blocked.example.invalid");
        assert_eq!(logs[0].bytes_sent, 0);
        assert_eq!(logs[0].bytes_received, 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn h5_all_providers_recheck_local_only_after_secret_retrieval() {
        for (kind, endpoint) in [
            (
                DecisionRouterMode::JevCompatible,
                "https://blocked.example.invalid/v1/decide",
            ),
            (
                DecisionRouterMode::Gemini,
                "https://blocked.example.invalid/v1beta/decisions",
            ),
            (
                DecisionRouterMode::Logprob,
                "https://blocked.example.invalid/v1",
            ),
        ] {
            assert_blocked_after_secret_wait(kind, endpoint, false).await;
            assert_blocked_after_secret_wait(kind, endpoint, true).await;
        }
    }
}
