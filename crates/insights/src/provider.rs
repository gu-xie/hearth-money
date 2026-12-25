//! `InsightsProvider` trait, `OpenAiCompatibleInsightsProvider` (Ollama / llama.cpp /
//! vLLM / BYO cloud), and local `MockInsightsProvider`.

use crate::qa::{
    build_structured_result, execute_query_spec, format_grounded_answer,
    format_summary_context_for_llm, infer_query_spec_from_question_with_context,
    load_household_category_names, QaError,
};
use crate::rule_drafter::{draft_rule_locally, validate_draft_rule, DraftedRulePreview};
use async_trait::async_trait;
use chrono::{NaiveDate, Utc};
use hearth_core::config::InsightsConfig;
use hearth_core::db::Database;
use hearth_core::privacy::{
    check_outbound_allowed, classify_url, NetworkLogger, PrivacyError, RecordNetworkRequest,
};
use hearth_core::types::{
    AskHistoryTurn, Category, InsightsAnswer, NetworkPurpose, PrivacyScope, QuerySpec, Rule,
    Transaction,
};
use hearth_core::vault::{SecretStore, VaultError};
use hearth_rules::engine::{dry_run_single_rule, RuleError};
use reqwest::redirect::Policy;
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Error)]
pub enum InsightsError {
    #[error("insights provider is disabled")]
    Disabled,
    #[error("outbound request to external host '{host}' blocked by local_only_mode")]
    BlockedByLocalOnly { host: String },
    #[error("invalid endpoint URL: {0}")]
    InvalidEndpoint(String),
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
    #[error("validation error: {0}")]
    Validation(String),
    #[error("query execution error: {0}")]
    Qa(#[from] QaError),
    #[error("rule engine error: {0}")]
    Rule(#[from] RuleError),
    #[error("database lock poisoned")]
    LockPoisoned,
}

#[async_trait]
pub trait InsightsProvider: Send + Sync {
    fn provider_id(&self) -> &str;
    fn privacy_scope(&self) -> PrivacyScope;

    async fn ask(
        &self,
        question: &str,
        user_id: &str,
        as_of_date: NaiveDate,
    ) -> Result<InsightsAnswer, InsightsError> {
        self.ask_with_history(question, user_id, as_of_date, &[]).await
    }

    async fn ask_with_history(
        &self,
        question: &str,
        user_id: &str,
        as_of_date: NaiveDate,
        history: &[AskHistoryTurn],
    ) -> Result<InsightsAnswer, InsightsError>;

    async fn draft_rule(
        &self,
        description: &str,
        categories: &[Category],
        transactions: &[Transaction],
    ) -> Result<DraftedRulePreview, InsightsError>;

    async fn health_check(&self) -> Result<(), InsightsError>;
}

/// Local zero-dependency `InsightsProvider` that executes real read-only SQLCipher
/// queries via `QuerySpec` and formats grounded answers and rule drafts locally.
pub struct MockInsightsProvider {
    db: Arc<Mutex<Database>>,
    provider_id: String,
}

impl MockInsightsProvider {
    pub fn new(db: Arc<Mutex<Database>>) -> Self {
        Self {
            db,
            provider_id: "mock-insights".to_string(),
        }
    }
}

#[async_trait]
impl InsightsProvider for MockInsightsProvider {
    fn provider_id(&self) -> &str {
        &self.provider_id
    }

    fn privacy_scope(&self) -> PrivacyScope {
        PrivacyScope::OnThisHost
    }

    async fn ask_with_history(
        &self,
        question: &str,
        user_id: &str,
        as_of_date: NaiveDate,
        history: &[AskHistoryTurn],
    ) -> Result<InsightsAnswer, InsightsError> {
        let started = Instant::now();
        let (spec, result) = {
            let guard = self.db.lock().map_err(|_| InsightsError::LockPoisoned)?;
            let categories = load_household_category_names(guard.conn()).unwrap_or_default();
            let spec = infer_query_spec_from_question_with_context(
                question,
                as_of_date,
                &categories,
                history,
            );
            let result = execute_query_spec(guard.conn(), user_id, &spec)?;
            (spec, result)
        };
        let answer = format_grounded_answer(&spec, &result);
        let structured = build_structured_result(&spec, &result);

        Ok(InsightsAnswer {
            answer,
            query_spec: spec,
            citations: result.citations,
            provider_id: self.provider_id.clone(),
            privacy_scope: PrivacyScope::OnThisHost,
            latency_ms: started.elapsed().as_millis() as u64,
            result: Some(structured),
        })
    }

    async fn draft_rule(
        &self,
        description: &str,
        categories: &[Category],
        transactions: &[Transaction],
    ) -> Result<DraftedRulePreview, InsightsError> {
        draft_rule_locally(description, categories, transactions)
    }

    async fn health_check(&self) -> Result<(), InsightsError> {
        Ok(())
    }
}

#[derive(Debug, Serialize)]
struct ChatMessage {
    role: &'static str,
    content: String,
}

#[derive(Debug, Serialize)]
struct ChatCompletionRequest<'a> {
    model: &'a str,
    messages: Vec<ChatMessage>,
    temperature: f32,
    max_tokens: u32,
}

const MAX_INSIGHTS_RESPONSE_BYTES: usize = 1024 * 1024;
const PLAN_MAX_TOKENS: u32 = 384;
const SUMMARY_MAX_TOKENS: u32 = 512;

#[derive(Debug, Deserialize)]
struct ChatCompletionResponse {
    choices: Vec<ChatChoice>,
}

#[derive(Debug, Deserialize)]
struct ChatChoice {
    message: ChatChoiceMessage,
}

#[derive(Debug, Deserialize)]
struct ChatChoiceMessage {
    content: String,
}

/// OpenAI-compatible `InsightsProvider` supporting local Ollama / llama.cpp / vLLM
/// or BYO cloud endpoints with API keys loaded exclusively from `SecretStore`.
pub struct OpenAiCompatibleInsightsProvider {
    config: InsightsConfig,
    chat_url: String,
    local_only_mode: bool,
    privacy_scope: PrivacyScope,
    client: reqwest::Client,
    db: Arc<Mutex<Database>>,
    secrets: Option<Arc<dyn SecretStore>>,
}

impl OpenAiCompatibleInsightsProvider {
    pub fn new(
        config: InsightsConfig,
        local_only_mode: bool,
        db: Arc<Mutex<Database>>,
        secrets: Option<Arc<dyn SecretStore>>,
    ) -> Result<Self, InsightsError> {
        let base = config.endpoint.trim_end_matches('/');
        let chat_url = if base.ends_with("/chat/completions") {
            base.to_string()
        } else {
            format!("{base}/chat/completions")
        };

        let classified = classify_url(&chat_url)
            .map_err(|e| InsightsError::InvalidEndpoint(e.to_string()))?;

        let client = reqwest::Client::builder()
            .redirect(Policy::none())
            .timeout(Duration::from_millis(config.timeout_ms.max(1000)))
            .build()?;

        Ok(Self {
            config,
            chat_url,
            local_only_mode,
            privacy_scope: classified.scope,
            client,
            db,
            secrets,
        })
    }

    fn record_network(&self, req: RecordNetworkRequest) {
        if let Ok(guard) = self.db.lock() {
            if let Err(err) = NetworkLogger::record(guard.conn(), req) {
                tracing::warn!(error = %err, "failed to record insights network_log");
            }
        }
    }

    fn resolve_bearer_token(&self) -> Result<Option<zeroize::Zeroizing<String>>, InsightsError> {
        let Some(key_name) = self.config.secret_key_name.as_deref() else {
            return Ok(None);
        };
        let Some(store) = self.secrets.as_ref() else {
            return Err(InsightsError::MissingSecret(key_name.to_string()));
        };
        store
            .get(key_name)?
            .ok_or_else(|| InsightsError::MissingSecret(key_name.to_string()))
            .map(Some)
    }

    async fn chat_complete(
        &self,
        system_prompt: &str,
        user_prompt: &str,
        max_tokens: u32,
    ) -> Result<(String, PrivacyScope, u64), InsightsError> {
        if !self.config.enabled {
            return Err(InsightsError::Disabled);
        }

        let classified = match check_outbound_allowed(&self.chat_url, self.local_only_mode) {
            Ok(c) => c,
            Err(PrivacyError::BlockedByLocalOnly { host }) => {
                self.record_network(RecordNetworkRequest {
                    purpose: NetworkPurpose::AiInsights,
                    provider_id: self.config.provider_id.clone(),
                    method: "POST".to_string(),
                    raw_url: self.chat_url.clone(),
                    status_code: None,
                    bytes_sent: 0,
                    bytes_received: 0,
                    duration_ms: 0,
                    blocked: true,
                    error: Some(format!(
                        "blocked by local_only_mode (external host '{host}')"
                    )),
                });
                return Err(InsightsError::BlockedByLocalOnly { host });
            }
            Err(e) => return Err(InsightsError::Privacy(e)),
        };

        let wire = ChatCompletionRequest {
            model: &self.config.model,
            messages: vec![
                ChatMessage {
                    role: "system",
                    content: system_prompt.to_string(),
                },
                ChatMessage {
                    role: "user",
                    content: user_prompt.to_string(),
                },
            ],
            temperature: 0.0,
            max_tokens,
        };

        let body_bytes =
            serde_json::to_vec(&wire).map_err(|e| InsightsError::Validation(e.to_string()))?;

        let mut req = self
            .client
            .post(&self.chat_url)
            .header("content-type", "application/json")
            .body(body_bytes.clone());
        if let Some(token) = self.resolve_bearer_token()? {
            req = req.bearer_auth(token.as_str());
        }

        let started = Instant::now();
        let resp = match req.send().await {
            Ok(r) => r,
            Err(err) => {
                self.record_network(RecordNetworkRequest {
                    purpose: NetworkPurpose::AiInsights,
                    provider_id: self.config.provider_id.clone(),
                    method: "POST".to_string(),
                    raw_url: self.chat_url.clone(),
                    status_code: None,
                    bytes_sent: body_bytes.len() as i64,
                    bytes_received: 0,
                    duration_ms: started.elapsed().as_millis() as i64,
                    blocked: false,
                    error: Some(err.to_string()),
                });
                return Err(InsightsError::Http(err));
            }
        };

        let status = resp.status();
        if let Some(len) = resp.content_length() {
            if len as usize > MAX_INSIGHTS_RESPONSE_BYTES {
                return Err(InsightsError::InvalidResponse(format!(
                    "response exceeded {} bytes",
                    MAX_INSIGHTS_RESPONSE_BYTES
                )));
            }
        }
        let resp_bytes = resp.bytes().await?;
        if resp_bytes.len() > MAX_INSIGHTS_RESPONSE_BYTES {
            return Err(InsightsError::InvalidResponse(format!(
                "response exceeded {} bytes",
                MAX_INSIGHTS_RESPONSE_BYTES
            )));
        }
        let elapsed_ms = started.elapsed().as_millis() as u64;

        self.record_network(RecordNetworkRequest {
            purpose: NetworkPurpose::AiInsights,
            provider_id: self.config.provider_id.clone(),
            method: "POST".to_string(),
            raw_url: self.chat_url.clone(),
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

        if !status.is_success() {
            let body_text = String::from_utf8_lossy(&resp_bytes)
                .chars()
                .take(256)
                .collect();
            return Err(InsightsError::HttpStatus {
                status: status.as_u16(),
                body: body_text,
            });
        }

        let parsed: ChatCompletionResponse = serde_json::from_slice(&resp_bytes)
            .map_err(|e| InsightsError::InvalidResponse(e.to_string()))?;
        let content = parsed
            .choices
            .first()
            .map(|c| c.message.content.clone())
            .ok_or_else(|| InsightsError::InvalidResponse("empty choices".to_string()))?;

        Ok((content, classified.scope, elapsed_ms))
    }
}

fn extract_json_block(raw: &str) -> &str {
    let trimmed = raw.trim();
    if let Some(start) = trimmed.find('{') {
        if let Some(end) = trimmed.rfind('}') {
            if end >= start {
                return &trimmed[start..=end];
            }
        }
    }
    trimmed
}

#[async_trait]
impl InsightsProvider for OpenAiCompatibleInsightsProvider {
    fn provider_id(&self) -> &str {
        &self.config.provider_id
    }

    fn privacy_scope(&self) -> PrivacyScope {
        self.privacy_scope
    }

    async fn ask_with_history(
        &self,
        question: &str,
        user_id: &str,
        as_of_date: NaiveDate,
        history: &[AskHistoryTurn],
    ) -> Result<InsightsAnswer, InsightsError> {
        let total_started = Instant::now();

        let categories = {
            let guard = self.db.lock().map_err(|_| InsightsError::LockPoisoned)?;
            load_household_category_names(guard.conn()).unwrap_or_default()
        };

        let plan_system = "You translate personal finance questions into a strict JSON QuerySpec. \
            Return ONLY JSON with fields: metric (one of: spend_by_category, spend_by_merchant, \
            income_vs_expense, net_worth_trend, transaction_list, recurring_summary), \
            start_date (YYYY-MM-DD or null), end_date (YYYY-MM-DD or null), \
            category_names (array of strings matching available household categories when applicable), \
            merchant_contains (string or null), include_transfers (boolean), limit (integer 1..100). \
            If prior turns are provided and the user asks a follow-up (e.g. 'break that down by merchant' \
            or 'what about last month?'), preserve relevant filters from the previous QuerySpec.";

        let history_block = if history.is_empty() {
            String::new()
        } else {
            let recent: Vec<serde_json::Value> = history
                .iter()
                .rev()
                .take(4)
                .rev()
                .map(|t| {
                    serde_json::json!({
                        "question": t.question,
                        "query_spec": t.query_spec,
                    })
                })
                .collect();
            format!(
                "\nRecent conversation turns: {}",
                serde_json::to_string(&recent).unwrap_or_default()
            )
        };

        let plan_user = format!(
            "As of date: {as_of_date}\nAvailable categories: {}{history_block}\nQuestion: {question}",
            serde_json::to_string(&categories).unwrap_or_else(|_| "[]".to_string()),
        );

        let (plan_text, scope, _) = self
            .chat_complete(plan_system, &plan_user, PLAN_MAX_TOKENS)
            .await?;
        let spec: QuerySpec = serde_json::from_str(extract_json_block(&plan_text))
            .unwrap_or_else(|_| {
                infer_query_spec_from_question_with_context(
                    question,
                    as_of_date,
                    &categories,
                    history,
                )
            });

        let result = {
            let guard = self.db.lock().map_err(|_| InsightsError::LockPoisoned)?;
            execute_query_spec(guard.conn(), user_id, &spec)?
        };

        // Skip the second LLM narration call when no matching rows exist (except NetWorthTrend,
        // which may still synthesize a balance snapshot when transaction_count == 0).
        let answer = if result.transaction_count == 0
            && result.metric != hearth_core::types::QueryMetric::NetWorthTrend
        {
            format_grounded_answer(&spec, &result)
        } else {
            let summary_system = "You are Hearth Money's grounded personal finance assistant. \
                Write a crisp, helpful Markdown response summarizing the verified ledger data below. \
                Rules:\n\
                - Start with a direct 1-sentence takeaway with **bold** key USD figures and dates.\n\
                - Follow with 2-3 short bullet points highlighting the most useful insights (top drivers, shares, savings rate, or price hikes).\n\
                - Use ONLY the exact pre-formatted `amount_usd` and metric values provided — NEVER invent, estimate, or alter any number.\n\
                - Do NOT output raw JSON or huge tables (the UI already displays an interactive visual breakdown and transactions table right below your text).";
            let summary_user = format!(
                "Question: {question}\nVerified Ledger Data: {}",
                format_summary_context_for_llm(&spec, &result)
            );

            match self
                .chat_complete(summary_system, &summary_user, SUMMARY_MAX_TOKENS)
                .await
            {
                Ok((text, _, _)) if !text.trim().is_empty() => text.trim().to_string(),
                _ => format_grounded_answer(&spec, &result),
            }
        };
        let structured = build_structured_result(&spec, &result);

        Ok(InsightsAnswer {
            answer,
            query_spec: spec,
            citations: result.citations,
            provider_id: self.config.provider_id.clone(),
            privacy_scope: scope,
            latency_ms: total_started.elapsed().as_millis() as u64,
            result: Some(structured),
        })
    }

    async fn draft_rule(
        &self,
        description: &str,
        categories: &[Category],
        transactions: &[Transaction],
    ) -> Result<DraftedRulePreview, InsightsError> {
        let started = Instant::now();
        let cat_catalog: Vec<serde_json::Value> = categories
            .iter()
            .map(|c| serde_json::json!({ "id": c.id, "name": c.name }))
            .collect();

        let system = "Translate the user's plain-English rule into a strict JSON object with fields: \
            name (string), priority (integer), conditions (object with optional merchant_contains, \
            merchant_regex, raw_name_contains, amount_min_cents, amount_max_cents, direction), \
            actions (object with optional set_category_id, rename_merchant, set_hidden, mark_reviewed), \
            stop_processing (boolean). Return ONLY JSON.";
        let user = format!(
            "Description: {description}\nAvailable categories: {}",
            serde_json::to_string(&cat_catalog).unwrap_or_default()
        );

        let (raw, scope, _) = self.chat_complete(system, &user, PLAN_MAX_TOKENS).await?;
        let json_str = extract_json_block(&raw);

        #[derive(Deserialize)]
        struct RawDraft {
            name: String,
            #[serde(default = "default_priority")]
            priority: i32,
            conditions: hearth_core::types::RuleConditions,
            actions: hearth_core::types::RuleActions,
            #[serde(default = "default_stop")]
            stop_processing: bool,
        }
        fn default_priority() -> i32 {
            100
        }
        fn default_stop() -> bool {
            true
        }

        let draft: RawDraft = serde_json::from_str(json_str)
            .map_err(|e| InsightsError::InvalidResponse(format!("invalid drafted rule JSON: {e}")))?;

        let now = Utc::now().to_rfc3339();
        let rule = Rule {
            id: Uuid::new_v4().to_string(),
            name: draft.name,
            priority: draft.priority,
            is_enabled: true,
            conditions: draft.conditions,
            actions: draft.actions,
            stop_processing: draft.stop_processing,
            created_at: now.clone(),
            updated_at: now,
        };

        validate_draft_rule(&rule)?;
        let dry_run = dry_run_single_rule(&rule, transactions, 20)?;
        let explanation = format!(
            "Drafted rule '{}' matching {} existing transaction(s). Not saved until confirmed.",
            rule.name, dry_run.matched_count
        );

        Ok(DraftedRulePreview {
            rule,
            dry_run,
            explanation,
            provider_id: self.config.provider_id.clone(),
            privacy_scope: scope,
            latency_ms: started.elapsed().as_millis() as u64,
        })
    }

    async fn health_check(&self) -> Result<(), InsightsError> {
        if !self.config.enabled {
            return Err(InsightsError::Disabled);
        }
        let models_url = format!(
            "{}/models",
            self.config
                .endpoint
                .trim_end_matches('/')
                .trim_end_matches("/chat/completions")
        );

        match check_outbound_allowed(&models_url, self.local_only_mode) {
            Ok(_) => {}
            Err(PrivacyError::BlockedByLocalOnly { host }) => {
                self.record_network(RecordNetworkRequest {
                    purpose: NetworkPurpose::HealthCheck,
                    provider_id: self.config.provider_id.clone(),
                    method: "GET".to_string(),
                    raw_url: models_url,
                    status_code: None,
                    bytes_sent: 0,
                    bytes_received: 0,
                    duration_ms: 0,
                    blocked: true,
                    error: Some(format!(
                        "blocked by local_only_mode (external host '{host}')"
                    )),
                });
                return Err(InsightsError::BlockedByLocalOnly { host });
            }
            Err(e) => return Err(InsightsError::Privacy(e)),
        }

        let started = Instant::now();
        let mut req = self.client.get(&models_url);
        if let Some(token) = self.resolve_bearer_token()? {
            req = req.bearer_auth(token.as_str());
        }
        let resp = req.send().await?;
        let status = resp.status();

        self.record_network(RecordNetworkRequest {
            purpose: NetworkPurpose::HealthCheck,
            provider_id: self.config.provider_id.clone(),
            method: "GET".to_string(),
            raw_url: models_url,
            status_code: Some(status.as_u16() as i32),
            bytes_sent: 0,
            bytes_received: 0,
            duration_ms: started.elapsed().as_millis() as i64,
            blocked: false,
            error: None,
        });

        if status.is_success() {
            Ok(())
        } else {
            Err(InsightsError::HttpStatus {
                status: status.as_u16(),
                body: "insights health check failed".to_string(),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hearth_core::db::MasterKey;
    use hearth_core::demo::seed_demo_data_as_of;
    use hearth_core::privacy::NetworkLogFilter;

    #[tokio::test]
    async fn mock_insights_provider_answers_grounded_questions_from_sqlcipher() {
        let db = Arc::new(Mutex::new(
            Database::open_in_memory(&MasterKey::from_bytes([0x77; 32])).unwrap(),
        ));
        let as_of = NaiveDate::from_ymd_opt(2026, 12, 16).unwrap();
        {
            let guard = db.lock().unwrap();
            seed_demo_data_as_of(guard.conn(), as_of).unwrap();
        }

        let provider = MockInsightsProvider::new(Arc::clone(&db));
        let ans = provider
            .ask(
                "How much did I spend on Dining last month?",
                hearth_core::demo::DEMO_ALEX_ID,
                as_of,
            )
            .await
            .expect("mock insights ask");

        assert_eq!(ans.privacy_scope, PrivacyScope::OnThisHost);
        assert_eq!(ans.provider_id, "mock-insights");
        assert_eq!(ans.query_spec.start_date.as_deref(), Some("2026-11-01"));
        assert_eq!(ans.query_spec.end_date.as_deref(), Some("2026-11-30"));
        assert!(!ans.citations.is_empty());
        assert!(ans.answer.contains('$'));
        let structured = ans.result.as_ref().expect("structured result attached");
        assert!(structured.total_cents > 0);
        assert!(!structured.breakdown.is_empty());
        assert!(!structured.follow_ups.is_empty());

        // Follow-up turn using ask_with_history preserves category & window.
        let followup = provider
            .ask_with_history(
                "Break that down by merchant",
                hearth_core::demo::DEMO_ALEX_ID,
                as_of,
                &[AskHistoryTurn {
                    question: "How much did I spend on Dining last month?".to_string(),
                    answer: ans.answer.clone(),
                    query_spec: Some(ans.query_spec.clone()),
                }],
            )
            .await
            .expect("mock insights follow-up");
        assert_eq!(
            followup.query_spec.metric,
            hearth_core::types::QueryMetric::SpendByMerchant
        );
        assert_eq!(followup.query_spec.category_names, vec!["Dining".to_string()]);
        assert_eq!(followup.query_spec.start_date.as_deref(), Some("2026-11-01"));
        assert!(followup.result.is_some());
    }

    #[tokio::test]
    async fn openai_compatible_provider_blocks_external_host_in_local_only_mode() {
        let db = Arc::new(Mutex::new(
            Database::open_in_memory(&MasterKey::from_bytes([0x88; 32])).unwrap(),
        ));
        let cfg = InsightsConfig {
            enabled: true,
            provider_id: "byo-openai".to_string(),
            endpoint: "https://api.openai.com/v1".to_string(),
            model: "gpt-4o-mini".to_string(),
            secret_key_name: None,
            timeout_ms: 2000,
        };

        let provider = OpenAiCompatibleInsightsProvider::new(cfg, true, Arc::clone(&db), None)
            .expect("create provider");
        let as_of = NaiveDate::from_ymd_opt(2026, 12, 16).unwrap();
        let err = provider
            .ask("What did I spend this month?", "u1", as_of)
            .await
            .expect_err("must block external host in local_only_mode");
        assert!(matches!(err, InsightsError::BlockedByLocalOnly { .. }));

        let guard = db.lock().unwrap();
        let logs = NetworkLogger::list(guard.conn(), &NetworkLogFilter::default()).unwrap();
        assert_eq!(logs.len(), 1);
        assert_eq!(logs[0].privacy_scope, PrivacyScope::Blocked);
        assert_eq!(logs[0].purpose, NetworkPurpose::AiInsights);
        assert_eq!(logs[0].host, "api.openai.com");
    }
}
