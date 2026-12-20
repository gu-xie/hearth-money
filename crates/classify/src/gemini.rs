//! `GeminiDecisionProvider` for Google's Gemini Decisions API
//! (`POST https://generativelanguage.googleapis.com/v1beta/decisions`, model `gemini-decision-2`).
//!
//! Uses `x-goog-api-key` authentication and returns calibrated probabilities in a single
//! zero-output-token pass.

use crate::{
    build_no_redirect_client, enforce_outbound_policy, read_bounded_body,
    validate_decision_endpoint_scheme, validate_prob, ClassifyError, DecisionProvider,
    LocalOnlyCheck, NetworkAuditSink, MAX_DECISION_RESPONSE_BYTES,
};
use async_trait::async_trait;
use hearth_core::config::DecisionEndpointConfig;
use hearth_core::privacy::RecordNetworkRequest;
use hearth_core::types::{
    DecisionKind, DecisionRequest, DecisionResponse, NetworkPurpose, PrivacyScope,
};
use hearth_core::vault::SecretStore;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Instant;

pub const DEFAULT_GEMINI_DECISIONS_ENDPOINT: &str =
    "https://generativelanguage.googleapis.com/v1beta/decisions";
pub const DEFAULT_GEMINI_DECISION_MODEL: &str = "gemini-decision-2";

#[derive(Debug, Serialize)]
struct GeminiDecisionWireRequest<'a> {
    model: &'a str,
    input: &'a str,
    questions: BTreeMap<&'static str, GeminiQuestion>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum GeminiQuestion {
    Noul {
        instructions: String,
    },
    Choice {
        instructions: String,
        criteria: BTreeMap<String, String>,
    },
}

#[derive(Debug, Deserialize)]
struct GeminiDecisionWireResponse {
    answers: BTreeMap<String, GeminiAnswer>,
}

#[derive(Debug, Deserialize)]
struct GeminiAnswer {
    #[serde(default)]
    choice: Option<String>,
    #[serde(default)]
    noul: Option<f64>,
    #[serde(default)]
    probabilities: BTreeMap<String, f64>,
    #[serde(default)]
    confidence: Option<f64>,
}

pub struct GeminiDecisionProvider {
    config: DecisionEndpointConfig,
    local_only_check: LocalOnlyCheck,
    privacy_scope: PrivacyScope,
    client: reqwest::Client,
    secrets: Option<Arc<dyn SecretStore>>,
    audit: Option<Arc<dyn NetworkAuditSink>>,
}

impl GeminiDecisionProvider {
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

    fn resolve_api_key(&self) -> Result<Option<zeroize::Zeroizing<String>>, ClassifyError> {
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

fn build_wire_payload<'a>(
    model: &'a str,
    req: &'a DecisionRequest,
) -> Result<GeminiDecisionWireRequest<'a>, ClassifyError> {
    if req.labels.is_empty() {
        return Err(ClassifyError::InvalidRequest(
            "DecisionRequest.labels must not be empty".to_string(),
        ));
    }

    let instructions = match req.task.as_str() {
        "categorize_transaction" => {
            "Choose the single best household finance category for this bank or credit card transaction based on the merchant, raw statement text, account type, direction (outflow vs inflow), and category definitions.".to_string()
        }
        other => format!("Evaluate the input for task '{other}' and choose the best matching option."),
    };

    let custom_criteria = req
        .context
        .get("label_criteria")
        .and_then(|v| v.as_object());

    let mut questions = BTreeMap::new();
    match req.kind {
        DecisionKind::YesNo => {
            questions.insert("result", GeminiQuestion::Noul { instructions });
        }
        DecisionKind::Choice | DecisionKind::Score => {
            if req.labels.len() < 2 {
                return Err(ClassifyError::InvalidRequest(
                    "Gemini Decisions choice requires at least 2 labels".to_string(),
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
                GeminiQuestion::Choice {
                    instructions,
                    criteria,
                },
            );
        }
    }

    Ok(GeminiDecisionWireRequest {
        model,
        input: &req.prompt,
        questions,
    })
}

fn parse_wire_answer(
    req: &DecisionRequest,
    resp: GeminiDecisionWireResponse,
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
                    ClassifyError::InvalidResponse("missing choice in Gemini answer".to_string())
                })?;

            let top_prob = scores.get(&label).copied().unwrap_or(0.0);
            let confidence = match answer.confidence {
                Some(c) => validate_prob(c, "confidence")?,
                None => top_prob,
            };
            if scores.is_empty() {
                scores.insert(label.clone(), confidence);
            }
            Ok((label, confidence, scores))
        }
    }
}

#[async_trait]
impl DecisionProvider for GeminiDecisionProvider {
    fn provider_id(&self) -> &str {
        &self.config.provider_id
    }

    fn privacy_scope(&self) -> PrivacyScope {
        self.privacy_scope
    }

    async fn decide(&self, req: &DecisionRequest) -> Result<DecisionResponse, ClassifyError> {
        let model = if self.config.model.trim().is_empty() {
            DEFAULT_GEMINI_DECISION_MODEL
        } else {
            self.config.model.trim()
        };
        let wire_req = build_wire_payload(model, req)?;

        let _ = enforce_outbound_policy(
            &self.config.endpoint,
            (self.local_only_check)(),
            &self.config.provider_id,
            "POST",
            NetworkPurpose::AiDecision,
            self.audit.as_ref(),
        )?;

        let body_bytes = serde_json::to_vec(&wire_req)
            .map_err(|e| ClassifyError::InvalidRequest(e.to_string()))?;

        let mut http_req = self
            .client
            .post(&self.config.endpoint)
            .header("content-type", "application/json")
            .body(body_bytes.clone());

        if let Some(key) = self.resolve_api_key()? {
            http_req = http_req.header("x-goog-api-key", key.as_str());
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
                if let Some(sink) = self.audit.as_ref() {
                    sink.record(RecordNetworkRequest {
                        purpose: NetworkPurpose::AiDecision,
                        provider_id: self.config.provider_id.clone(),
                        method: "POST".to_string(),
                        raw_url: self.config.endpoint.clone(),
                        status_code: None,
                        bytes_sent: body_bytes.len() as i64,
                        bytes_received: 0,
                        duration_ms: started.elapsed().as_millis() as i64,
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

        let parsed: GeminiDecisionWireResponse = serde_json::from_slice(&resp_bytes)
            .map_err(|e| ClassifyError::InvalidResponse(e.to_string()))?;
        let (label, confidence, scores) = parse_wire_answer(req, parsed)?;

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
        if let Some(key) = self.resolve_api_key()? {
            http_req = http_req.header("x-goog-api-key", key.as_str());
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
        if let Some(sink) = self.audit.as_ref() {
            sink.record(RecordNetworkRequest {
                purpose: NetworkPurpose::HealthCheck,
                provider_id: self.config.provider_id.clone(),
                method: "GET".to_string(),
                raw_url: self.config.endpoint.clone(),
                status_code: Some(status.as_u16() as i32),
                bytes_sent: 0,
                bytes_received: 0,
                duration_ms: started.elapsed().as_millis() as i64,
                blocked: false,
                error: None,
            });
        }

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_and_parses_choice_decision() {
        let req = DecisionRequest {
            task: "categorize_transaction".to_string(),
            kind: DecisionKind::Choice,
            prompt: "Blue Bottle Coffee -$6.75".to_string(),
            labels: vec!["Coffee & Cafes".to_string(), "Dining".to_string()],
            context: serde_json::json!({}),
        };

        let wire = build_wire_payload("gemini-decision-2", &req).unwrap();
        let json = serde_json::to_value(&wire).unwrap();
        assert_eq!(json["model"], "gemini-decision-2");
        assert_eq!(json["questions"]["result"]["type"], "choice");
        assert!(json["questions"]["result"]["criteria"]["Coffee & Cafes"].is_string());

        let resp: GeminiDecisionWireResponse = serde_json::from_value(serde_json::json!({
            "answers": {
                "result": {
                    "type": "choice",
                    "choice": "Coffee & Cafes",
                    "probabilities": { "Coffee & Cafes": 0.96, "Dining": 0.04 },
                    "confidence": 0.97
                }
            }
        }))
        .unwrap();

        let (label, conf, scores) = parse_wire_answer(&req, resp).unwrap();
        assert_eq!(label, "Coffee & Cafes");
        assert!((conf - 0.97).abs() < 1e-6);
        assert_eq!(scores.len(), 2);
    }

    #[test]
    fn builds_and_parses_noul_decision() {
        let req = DecisionRequest {
            task: "is_duplicate".to_string(),
            kind: DecisionKind::YesNo,
            prompt: "Two identical charges".to_string(),
            labels: vec!["yes".to_string(), "no".to_string()],
            context: serde_json::json!({}),
        };

        let wire = build_wire_payload("gemini-decision-2", &req).unwrap();
        let json = serde_json::to_value(&wire).unwrap();
        assert_eq!(json["questions"]["result"]["type"], "noul");

        let resp: GeminiDecisionWireResponse = serde_json::from_value(serde_json::json!({
            "answers": {
                "result": { "type": "noul", "noul": 0.92, "confidence": 0.94 }
            }
        }))
        .unwrap();

        let (label, conf, scores) = parse_wire_answer(&req, resp).unwrap();
        assert_eq!(label, "yes");
        assert!((conf - 0.94).abs() < 1e-6);
        assert!((scores["yes"] - 0.92).abs() < 1e-6);
    }
}
