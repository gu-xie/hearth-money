//! `JevProvider` supporting TypeSafe AI's System One API (`jev`:
//! `POST https://api.typesafe.ai/v1/systemone`) as well as generic
//! `jev_compatible` endpoints (local Clef, custom `/v1/decide` servers).

use crate::{
    build_no_redirect_client, enforce_outbound_policy, read_bounded_body,
    validate_decision_endpoint_scheme, validate_prob, ClassifyError, DecisionProvider,
    LocalOnlyCheck, NetworkAuditSink, MAX_DECISION_RESPONSE_BYTES,
};
use async_trait::async_trait;
use hearth_core::config::{DecisionEndpointConfig, DecisionRouterMode};
use hearth_core::privacy::RecordNetworkRequest;
use hearth_core::types::{
    DecisionKind, DecisionRequest, DecisionResponse, NetworkPurpose, PrivacyScope,
};
use hearth_core::vault::SecretStore;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Instant;

pub const DEFAULT_JEV_ENDPOINT: &str = "https://api.typesafe.ai/v1/systemone";
pub const DEFAULT_JEV_MODEL: &str = "jev-latest";

#[derive(Debug, Serialize)]
struct JevWireRequest<'a> {
    model: &'a str,
    task: &'a str,
    kind: DecisionKind,
    prompt: &'a str,
    labels: &'a [String],
    context: &'a serde_json::Value,
}

#[derive(Debug, Deserialize)]
struct JevWireResponse {
    label: String,
    confidence: f64,
    #[serde(default)]
    scores: BTreeMap<String, f64>,
}

#[derive(Debug, Serialize)]
struct SystemOneRequest<'a> {
    model: &'a str,
    state: &'a str,
    questions: BTreeMap<&'static str, SystemOneQuestion>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum SystemOneQuestion {
    Noul {
        instructions: String,
    },
    Choice {
        instructions: String,
        criteria: BTreeMap<String, String>,
    },
}

#[derive(Debug, Deserialize)]
struct SystemOneResponse {
    answers: BTreeMap<String, SystemOneAnswer>,
}

#[derive(Debug, Deserialize)]
struct SystemOneAnswer {
    #[serde(default)]
    choice: Option<String>,
    #[serde(default)]
    noul: Option<f64>,
    #[serde(default)]
    probabilities: BTreeMap<String, f64>,
    #[serde(default)]
    confidence: Option<f64>,
}

pub struct JevProvider {
    config: DecisionEndpointConfig,
    local_only_check: LocalOnlyCheck,
    privacy_scope: PrivacyScope,
    client: reqwest::Client,
    secrets: Option<Arc<dyn SecretStore>>,
    audit: Option<Arc<dyn NetworkAuditSink>>,
}

impl JevProvider {
    pub fn new(
        config: DecisionEndpointConfig,
        timeout_ms: u64,
        local_only_mode: bool,
        secrets: Option<Arc<dyn SecretStore>>,
        audit: Option<Arc<dyn NetworkAuditSink>>,
    ) -> Result<Self, ClassifyError> {
        let classified = validate_decision_endpoint_scheme(&config.endpoint)?;
        let client = build_no_redirect_client(timeout_ms)?;
        Ok(Self {
            config,
            local_only_check: Arc::new(move || local_only_mode),
            privacy_scope: classified.scope,
            client,
            secrets,
            audit,
        })
    }

    pub fn with_local_only_check(mut self, check: LocalOnlyCheck) -> Self {
        self.local_only_check = check;
        self
    }

    fn resolve_bearer_token(&self) -> Result<Option<zeroize::Zeroizing<String>>, ClassifyError> {
        let Some(key_name) = self.config.secret_key_name.as_deref() else {
            return Ok(None);
        };
        let Some(store) = self.secrets.as_ref() else {
            return Err(ClassifyError::MissingSecret(key_name.to_string()));
        };
        store
            .get(key_name)?
            .ok_or_else(|| ClassifyError::MissingSecret(key_name.to_string()))
            .map(Some)
    }
}

#[async_trait]
impl DecisionProvider for JevProvider {
    fn provider_id(&self) -> &str {
        &self.config.provider_id
    }

    fn privacy_scope(&self) -> PrivacyScope {
        self.privacy_scope
    }

    async fn decide(&self, req: &DecisionRequest) -> Result<DecisionResponse, ClassifyError> {
        if req.labels.is_empty() {
            return Err(ClassifyError::InvalidRequest(
                "DecisionRequest.labels must not be empty".to_string(),
            ));
        }

        let _ = enforce_outbound_policy(
            &self.config.endpoint,
            (self.local_only_check)(),
            &self.config.provider_id,
            "POST",
            NetworkPurpose::AiDecision,
            self.audit.as_ref(),
        )?;

        let use_system_one = self.config.kind == DecisionRouterMode::Jev
            || self
                .config
                .endpoint
                .trim_end_matches('/')
                .ends_with("/systemone");

        let body_bytes = if use_system_one {
            let wire_req = build_system_one_payload(&self.config.model, req)?;
            serde_json::to_vec(&wire_req)
                .map_err(|e| ClassifyError::InvalidRequest(e.to_string()))?
        } else {
            let wire_req = JevWireRequest {
                model: &self.config.model,
                task: &req.task,
                kind: req.kind,
                prompt: &req.prompt,
                labels: &req.labels,
                context: &req.context,
            };
            serde_json::to_vec(&wire_req)
                .map_err(|e| ClassifyError::InvalidRequest(e.to_string()))?
        };

        let mut http_req = self
            .client
            .post(&self.config.endpoint)
            .header("content-type", "application/json")
            .body(body_bytes.clone());

        if let Some(token) = self.resolve_bearer_token()? {
            http_req = http_req.bearer_auth(token.as_str());
        }

        // Re-check live local_only_mode immediately before dispatch in case it
        // flipped on while credential retrieval blocked on the vault mutex.
        let classified = enforce_outbound_policy(
            &self.config.endpoint,
            (self.local_only_check)(),
            &self.config.provider_id,
            "POST",
            NetworkPurpose::AiDecision,
            self.audit.as_ref(),
        )?;

        let started = Instant::now();
        let resp = match http_req.send().await {
            Ok(r) => r,
            Err(err) => {
                let elapsed = started.elapsed().as_millis() as i64;
                if let Some(sink) = self.audit.as_ref() {
                    sink.record(RecordNetworkRequest {
                        purpose: NetworkPurpose::AiDecision,
                        provider_id: self.config.provider_id.clone(),
                        method: "POST".to_string(),
                        raw_url: self.config.endpoint.clone(),
                        status_code: None,
                        bytes_sent: body_bytes.len() as i64,
                        bytes_received: 0,
                        duration_ms: elapsed,
                        blocked: false,
                        error: Some(err.to_string()),
                    });
                }
                return Err(ClassifyError::Http(err));
            }
        };

        let status = resp.status();
        let resp_bytes = match read_bounded_body(resp, MAX_DECISION_RESPONSE_BYTES).await {
            Ok(bytes) => bytes,
            Err((received, err)) => {
                let elapsed_ms = started.elapsed().as_millis() as i64;
                if let Some(sink) = self.audit.as_ref() {
                    sink.record(RecordNetworkRequest {
                        purpose: NetworkPurpose::AiDecision,
                        provider_id: self.config.provider_id.clone(),
                        method: "POST".to_string(),
                        raw_url: self.config.endpoint.clone(),
                        status_code: Some(status.as_u16() as i32),
                        bytes_sent: body_bytes.len() as i64,
                        bytes_received: received as i64,
                        duration_ms: elapsed_ms,
                        blocked: false,
                        error: Some(err.to_string()),
                    });
                }
                return Err(err);
            }
        };
        let elapsed_ms = started.elapsed().as_millis() as u64;

        if let Some(sink) = self.audit.as_ref() {
            sink.record(RecordNetworkRequest {
                purpose: NetworkPurpose::AiDecision,
                provider_id: self.config.provider_id.clone(),
                method: "POST".to_string(),
                raw_url: self.config.endpoint.clone(),
                status_code: Some(status.as_u16() as i32),
                bytes_sent: body_bytes.len() as i64,
                bytes_received: resp_bytes.len() as i64,
                duration_ms: elapsed_ms as i64,
                blocked: false,
                error: if status.is_success() {
                    None
                } else {
                    Some(format!("HTTP {}", status.as_u16()))
                },
            });
        }

        if !status.is_success() {
            let body_text = String::from_utf8_lossy(&resp_bytes)
                .chars()
                .take(256)
                .collect();
            return Err(ClassifyError::HttpStatus {
                status: status.as_u16(),
                body: body_text,
            });
        }

        let (label, confidence, mut scores) = if use_system_one {
            let parsed: SystemOneResponse = serde_json::from_slice(&resp_bytes)
                .map_err(|e| ClassifyError::InvalidResponse(e.to_string()))?;
            parse_system_one_answer(req, parsed)?
        } else {
            let parsed: JevWireResponse = serde_json::from_slice(&resp_bytes)
                .map_err(|e| ClassifyError::InvalidResponse(e.to_string()))?;
            let confidence = validate_prob(parsed.confidence, "confidence")?;
            let mut valid_scores = BTreeMap::new();
            for (k, v) in parsed.scores {
                valid_scores.insert(k, validate_prob(v, "score")?);
            }
            (parsed.label, confidence, valid_scores)
        };

        if scores.is_empty() {
            scores.insert(label.clone(), confidence);
        }

        Ok(DecisionResponse {
            label,
            confidence,
            scores,
            latency_ms: elapsed_ms,
            provider_id: self.config.provider_id.clone(),
            privacy_scope: classified.scope,
            leaves_device: classified.scope.leaves_device(),
            uncalibrated: false,
        })
    }

    async fn health_check(&self) -> Result<(), ClassifyError> {
        let _ = enforce_outbound_policy(
            &self.config.endpoint,
            (self.local_only_check)(),
            &self.config.provider_id,
            "GET",
            NetworkPurpose::HealthCheck,
            self.audit.as_ref(),
        )?;

        let mut http_req = self.client.get(&self.config.endpoint);
        if let Some(token) = self.resolve_bearer_token()? {
            http_req = http_req.bearer_auth(token.as_str());
        }

        let _ = enforce_outbound_policy(
            &self.config.endpoint,
            (self.local_only_check)(),
            &self.config.provider_id,
            "GET",
            NetworkPurpose::HealthCheck,
            self.audit.as_ref(),
        )?;

        let started = Instant::now();
        let resp = http_req.send().await?;
        let status = resp.status();
        let elapsed_ms = started.elapsed().as_millis() as i64;

        if let Some(sink) = self.audit.as_ref() {
            sink.record(RecordNetworkRequest {
                purpose: NetworkPurpose::HealthCheck,
                provider_id: self.config.provider_id.clone(),
                method: "GET".to_string(),
                raw_url: self.config.endpoint.clone(),
                status_code: Some(status.as_u16() as i32),
                bytes_sent: 0,
                bytes_received: 0,
                duration_ms: elapsed_ms,
                blocked: false,
                error: None,
            });
        }

        // A 405 Method Not Allowed on POST-only /v1/decide still confirms reachability.
        if status.is_success() || status.as_u16() == 405 {
            Ok(())
        } else {
            Err(ClassifyError::HttpStatus {
                status: status.as_u16(),
                body: "health check failed".to_string(),
            })
        }
    }
}

fn build_system_one_payload<'a>(
    model: &'a str,
    req: &'a DecisionRequest,
) -> Result<SystemOneRequest<'a>, ClassifyError> {
    let instructions = match req.task.as_str() {
        "categorize_transaction" => {
            "Choose the single best household finance category for this bank or credit card transaction based on the merchant, raw statement text, account type, direction (outflow vs inflow), and category definitions.".to_string()
        }
        other => format!("Evaluate the state for task '{other}' and choose the best option."),
    };
    let custom_criteria = req
        .context
        .get("label_criteria")
        .and_then(|v| v.as_object());
    let mut questions = BTreeMap::new();
    match req.kind {
        DecisionKind::YesNo => {
            questions.insert("result", SystemOneQuestion::Noul { instructions });
        }
        DecisionKind::Choice | DecisionKind::Score => {
            if req.labels.len() < 2 {
                return Err(ClassifyError::InvalidRequest(
                    "Jev System One choice requires at least 2 labels".to_string(),
                ));
            }
            let mut criteria = BTreeMap::new();
            for label in &req.labels {
                let desc = custom_criteria
                    .and_then(|m| m.get(label))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .unwrap_or_else(|| format!("Matches category or label '{label}'."));
                criteria.insert(label.clone(), desc);
            }
            questions.insert(
                "result",
                SystemOneQuestion::Choice {
                    instructions,
                    criteria,
                },
            );
        }
    }
    Ok(SystemOneRequest {
        model,
        state: &req.prompt,
        questions,
    })
}

fn parse_system_one_answer(
    req: &DecisionRequest,
    resp: SystemOneResponse,
) -> Result<(String, f64, BTreeMap<String, f64>), ClassifyError> {
    let answer = resp
        .answers
        .get("result")
        .or_else(|| resp.answers.values().next())
        .ok_or_else(|| ClassifyError::InvalidResponse("missing 'answers.result'".to_string()))?;

    match req.kind {
        DecisionKind::YesNo => {
            let p_yes = validate_prob(
                answer.noul.ok_or_else(|| {
                    ClassifyError::InvalidResponse("missing 'noul' probability".to_string())
                })?,
                "noul",
            )?;
            let p_no = (1.0 - p_yes).clamp(0.0, 1.0);
            let yes_label = req.labels.first().cloned().unwrap_or_else(|| "yes".to_string());
            let no_label = req.labels.get(1).cloned().unwrap_or_else(|| "no".to_string());
            let mut scores = BTreeMap::new();
            scores.insert(yes_label.clone(), p_yes);
            scores.insert(no_label.clone(), p_no);
            let (label, fallback_conf) = if p_yes >= 0.5 {
                (yes_label, p_yes)
            } else {
                (no_label, p_no)
            };
            let confidence = match answer.confidence {
                Some(c) => validate_prob(c, "confidence")?,
                None => fallback_conf,
            };
            Ok((label, confidence, scores))
        }
        DecisionKind::Choice | DecisionKind::Score => {
            let mut scores = BTreeMap::new();
            for (k, v) in &answer.probabilities {
                scores.insert(k.clone(), validate_prob(*v, "probability")?);
            }
            let label = answer
                .choice
                .clone()
                .or_else(|| {
                    scores
                        .iter()
                        .max_by(|a, b| a.1.total_cmp(b.1))
                        .map(|(k, _)| k.clone())
                })
                .ok_or_else(|| {
                    ClassifyError::InvalidResponse("missing choice in Jev answer".to_string())
                })?;
            let top_prob = scores.get(&label).copied().unwrap_or(0.0);
            let confidence = match answer.confidence {
                Some(c) => validate_prob(c, "confidence")?,
                None => top_prob,
            };
            Ok((label, confidence, scores))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DbNetworkAuditSink;
    use hearth_core::config::DecisionRouterMode;
    use hearth_core::db::{Database, MasterKey};
    use hearth_core::privacy::{NetworkLogFilter, NetworkLogger};
    use hearth_core::types::DecisionKind;
    use hearth_core::vault::InMemorySecretStore;
    use std::sync::Mutex;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn jev_provider_sends_vault_token_logs_network_and_refuses_redirects() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server_task = tokio::spawn(async move {
            // Request 1: valid 200 JSON response, verify Authorization header.
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let n = sock.read(&mut buf).await.unwrap();
            let req_str = String::from_utf8_lossy(&buf[..n]);
            assert!(
                req_str.contains("authorization: Bearer jev-secret-xyz")
                    || req_str.contains("Authorization: Bearer jev-secret-xyz"),
                "expected Bearer token from SecretStore, got: {req_str}"
            );
            let body = r#"{"label":"Coffee & Cafes","confidence":0.96,"scores":{"Coffee & Cafes":0.96,"Dining":0.04}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            sock.write_all(resp.as_bytes()).await.unwrap();

            // Request 2: 302 redirect must NOT be followed automatically.
            let (mut sock2, _) = listener.accept().await.unwrap();
            let _ = sock2.read(&mut buf).await.unwrap();
            let redir = "HTTP/1.1 302 Found\r\nLocation: https://evil.example.com/steal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            sock2.write_all(redir.as_bytes()).await.unwrap();
        });

        let db = Arc::new(Mutex::new(
            Database::open_in_memory(&MasterKey::from_bytes([0x44; 32])).unwrap(),
        ));
        let audit: Arc<dyn NetworkAuditSink> = Arc::new(DbNetworkAuditSink::new(Arc::clone(&db)));
        let secrets = Arc::new(InMemorySecretStore::new());
        secrets.set("ai.decision.primary", "jev-secret-xyz").unwrap();

        let provider = JevProvider::new(
            DecisionEndpointConfig {
                provider_id: "local-clef".to_string(),
                kind: DecisionRouterMode::JevCompatible,
                endpoint: format!("http://{addr}/v1/decide"),
                model: "clef-v1".to_string(),
                secret_key_name: Some("ai.decision.primary".to_string()),
            },
            3000,
            true, // local_only_mode allows 127.0.0.1
            Some(secrets),
            Some(audit),
        )
        .unwrap();

        let req = DecisionRequest {
            task: "categorize_transaction".to_string(),
            kind: DecisionKind::Choice,
            prompt: "Blue Bottle Coffee -$6.75".to_string(),
            labels: vec!["Coffee & Cafes".to_string(), "Dining".to_string()],
            context: serde_json::json!({}),
        };

        let resp = provider.decide(&req).await.expect("valid jev response");
        assert_eq!(resp.label, "Coffee & Cafes");
        assert_eq!(resp.privacy_scope, PrivacyScope::OnThisHost);
        assert!(!resp.leaves_device);

        // Second call gets 302 and must fail with HttpStatus 302 (never following redirect).
        let err = provider
            .decide(&req)
            .await
            .expect_err("302 redirect must not be followed");
        assert!(matches!(err, ClassifyError::HttpStatus { status: 302, .. }));

        server_task.await.unwrap();

        let guard = db.lock().unwrap();
        let logs = NetworkLogger::list(guard.conn(), &NetworkLogFilter::default()).unwrap();
        assert_eq!(logs.len(), 2);
        assert!(logs.iter().all(|l| l.privacy_scope == PrivacyScope::OnThisHost));
    }

    #[tokio::test]
    async fn jev_system_one_sends_real_wire_format_and_parses_choice_and_noul() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server_task = tokio::spawn(async move {
            // Request 1: choice
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let n = sock.read(&mut buf).await.unwrap();
            let req_str = String::from_utf8_lossy(&buf[..n]);
            assert!(req_str.contains("POST /v1/systemone"), "got: {req_str}");
            assert!(req_str.contains("\"state\""), "expected state field: {req_str}");
            assert!(req_str.contains("\"criteria\""), "expected criteria field: {req_str}");
            assert!(req_str.contains("\"type\":\"choice\""), "expected choice type: {req_str}");
            let body = r#"{"model":"jev-latest","answers":{"result":{"type":"choice","choice":"Coffee & Cafes","confidence":0.91,"probabilities":{"Coffee & Cafes":0.93,"Dining":0.07}}}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            sock.write_all(resp.as_bytes()).await.unwrap();

            // Request 2: noul (yes/no)
            let (mut sock2, _) = listener.accept().await.unwrap();
            let n2 = sock2.read(&mut buf).await.unwrap();
            let req_str2 = String::from_utf8_lossy(&buf[..n2]);
            assert!(req_str2.contains("\"type\":\"noul\""), "expected noul type: {req_str2}");
            let body2 = r#"{"model":"jev-latest","answers":{"result":{"type":"noul","noul":0.84}}}"#;
            let resp2 = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body2.len(),
                body2
            );
            sock2.write_all(resp2.as_bytes()).await.unwrap();
        });

        let secrets = Arc::new(InMemorySecretStore::new());
        secrets.set("ai.decision.primary.api_key", "ts-key-123").unwrap();
        let provider = JevProvider::new(
            DecisionEndpointConfig {
                provider_id: "jev-primary".to_string(),
                kind: DecisionRouterMode::Jev,
                endpoint: format!("http://{addr}/v1/systemone"),
                model: DEFAULT_JEV_MODEL.to_string(),
                secret_key_name: Some("ai.decision.primary.api_key".to_string()),
            },
            3000,
            true,
            Some(secrets),
            None,
        )
        .unwrap();

        let choice_req = DecisionRequest {
            task: "categorize_transaction".to_string(),
            kind: DecisionKind::Choice,
            prompt: "Merchant: BLUE BOTTLE COFFEE".to_string(),
            labels: vec!["Coffee & Cafes".to_string(), "Dining".to_string()],
            context: serde_json::json!({}),
        };
        let choice_resp = provider.decide(&choice_req).await.unwrap();
        assert_eq!(choice_resp.label, "Coffee & Cafes");
        assert!((choice_resp.confidence - 0.91).abs() < 1e-6);

        let noul_req = DecisionRequest {
            task: "confirm_transfer".to_string(),
            kind: DecisionKind::YesNo,
            prompt: "ACH Transfer $500".to_string(),
            labels: vec!["transfer".to_string(), "expense".to_string()],
            context: serde_json::json!({}),
        };
        let noul_resp = provider.decide(&noul_req).await.unwrap();
        assert_eq!(noul_resp.label, "transfer");
        assert!((noul_resp.confidence - 0.84).abs() < 1e-6);

        server_task.await.unwrap();
    }
}
