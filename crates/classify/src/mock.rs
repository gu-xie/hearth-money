//! Deterministic local `MockDecisionProvider` for zero-dependency demos,
//! triage UI testing, and shadow-compare verification.

use crate::{ClassifyError, DecisionProvider};
use async_trait::async_trait;
use hearth_core::types::{DecisionKind, DecisionRequest, DecisionResponse, PrivacyScope};
use std::collections::BTreeMap;

/// Deterministic in-process decision provider returning realistic confidence
/// distributions, top-3 scores, `12–18ms` synthetic latency, and `on_this_host` scope.
#[derive(Debug, Clone)]
pub struct MockDecisionProvider {
    provider_id: String,
}

impl Default for MockDecisionProvider {
    fn default() -> Self {
        Self::new("mock-clef-local")
    }
}

impl MockDecisionProvider {
    pub fn new(provider_id: impl Into<String>) -> Self {
        Self {
            provider_id: provider_id.into(),
        }
    }

    fn deterministic_latency_ms(prompt: &str) -> u64 {
        let hash: u64 = prompt
            .bytes()
            .fold(0u64, |acc, b| acc.wrapping_mul(31).wrapping_add(b as u64));
        12 + (hash % 7) // 12..=18ms
    }

    fn score_choice(&self, req: &DecisionRequest) -> (String, f64, BTreeMap<String, f64>) {
        let prompt_lc = req.prompt.to_ascii_lowercase();

        // Synthetic import questions use a fixed vocabulary. Exercise the
        // same review and abstention paths without making a network call.
        let import_label = match req.task.as_str() {
            "monarch_duplicate" => {
                let a = req.context["source_merchant"].as_str().unwrap_or_default();
                let b = req.context["bank_merchant"].as_str().unwrap_or_default();
                Some(if !a.is_empty() && !b.is_empty() && (a.contains(b) || b.contains(a)) { "same" } else { "unsure" })
            }
            "monarch_account_status" => Some(if req.context["closure_in_label"] == true { "closed" } else { "unsure" }),
            "monarch_account_type" => {
                let fields = ["type","subtype","product"].map(|k| req.context[k].as_str().unwrap_or_default());
                let value = fields.join(" ");
                Some(if value.contains("brokerage") || value.contains("retirement") || value.contains("pension") {
                    "investment"
                } else if value.contains("card") { "credit" }
                else { req.labels.iter().find(|label| value.contains(label.as_str())).map_or("unsure",String::as_str) })
            }
            _ => None,
        };
        if let Some(label) = import_label.filter(|value| req.labels.iter().any(|s| s==value)) {
            return (label.into(),0.96,BTreeMap::from([(label.into(),0.96)]));
        }

        // Keyword heuristics mapping prompt text to category families.
        let keyword_families: &[(&[&str], &[&str])] = &[
            (
                &["coffee", "cafe", "starbucks", "blue bottle", "espresso", "roaster", "philz"],
                &["coffee", "cafe"],
            ),
            (
                &["whole foods", "trader joe", "safeway", "kroger", "grocery", "market", "costco"],
                &["grocer", "supermarket"],
            ),
            (
                &["osteria", "restaurant", "sushi", "pizza", "bistro", "grill", "taco", "doordash", "ubereats", "dining"],
                &["dining", "restaurant", "food"],
            ),
            (
                &["netflix", "spotify", "icloud", "apple.com/bill", "hulu", "nyt", "subscription", "openai"],
                &["subscription", "streaming", "software"],
            ),
            (
                &["uber", "lyft", "shell", "chevron", "bart", "transit", "parking", "gas"],
                &["transport", "auto", "transit", "gas"],
            ),
            (
                &["pg&e", "electric", "water", "comcast", "xfinity", "internet", "verizon", "at&t", "utility"],
                &["utilit", "internet", "phone"],
            ),
            (
                &["amazon", "target", "best buy", "apple store", "ikea", "shopping"],
                &["shopping", "retail", "home"],
            ),
            (
                &["airline", "delta", "united", "hotel", "airbnb", "marriott", "flight"],
                &["travel", "lodging"],
            ),
            (
                &["pharmacy", "cvs", "walgreens", "doctor", "dental", "clinic", "hospital"],
                &["health", "medical", "pharmacy"],
            ),
            (
                &["payroll", "direct deposit", "salary", "dividend", "interest"],
                &["income", "salary", "paycheck"],
            ),
        ];

        let mut weights: Vec<(String, f64)> = req
            .labels
            .iter()
            .map(|label| {
                let label_lc = label.to_ascii_lowercase();
                let mut w = 0.04_f64;

                // Direct label substring match in prompt.
                if prompt_lc.contains(&label_lc) {
                    w += 1.6;
                }

                for (prompt_kws, label_kws) in keyword_families {
                    let prompt_hit = prompt_kws.iter().any(|kw| prompt_lc.contains(kw));
                    let label_hit = label_kws.iter().any(|kw| label_lc.contains(kw));
                    if prompt_hit && label_hit {
                        w += 2.2;
                    }
                }
                (label.clone(), w)
            })
            .collect();

        // Sort descending by weight to keep top-3 scores clean.
        weights.sort_by(|a, b| {
            b.1.partial_cmp(&a.1)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.0.cmp(&b.0))
        });

        let has_strong_match = weights.first().is_some_and(|(_, w)| *w > 1.0);
        let top_k = weights.len().min(3);
        let mut top_slice = weights[..top_k].to_vec();

        if !has_strong_match && !top_slice.is_empty() {
            // Ambiguous merchant -> lower confidence (~0.64) so Triage Queue flows can be tested.
            top_slice[0].1 = 0.64;
            if top_slice.len() > 1 {
                top_slice[1].1 = 0.22;
            }
            if top_slice.len() > 2 {
                top_slice[2].1 = 0.14;
            }
        }

        let sum: f64 = top_slice.iter().map(|(_, w)| *w).sum();
        let mut scores = BTreeMap::new();
        for (label, w) in &top_slice {
            let prob = ((w / sum.max(1e-9)) * 1000.0).round() / 1000.0;
            scores.insert(label.clone(), prob);
        }

        let (best_label, best_conf) = top_slice
            .first()
            .map(|(l, _)| (l.clone(), *scores.get(l).unwrap_or(&0.5)))
            .unwrap_or_else(|| (req.labels[0].clone(), 0.5));

        (best_label, best_conf, scores)
    }

    fn score_yes_no(&self, req: &DecisionRequest) -> (String, f64, BTreeMap<String, f64>) {
        let prompt_lc = req.prompt.to_ascii_lowercase();
        let same_amount = req
            .context
            .get("same_amount")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let opposite_sign = req
            .context
            .get("opposite_sign")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let days_apart = req
            .context
            .get("days_apart")
            .and_then(|v| v.as_i64())
            .unwrap_or(10);

        let yes_prob: f64 = if (same_amount || opposite_sign) && days_apart <= 3 {
            0.93
        } else if prompt_lc.contains("transfer")
            || prompt_lc.contains("autopay")
            || prompt_lc.contains("duplicate")
        {
            0.86
        } else {
            0.14
        };

        let no_prob = ((1.0 - yes_prob) * 1000.0).round() / 1000.0;
        let yes_label = req
            .labels
            .iter()
            .find(|l| l.eq_ignore_ascii_case("yes"))
            .cloned()
            .unwrap_or_else(|| "yes".to_string());
        let no_label = req
            .labels
            .iter()
            .find(|l| l.eq_ignore_ascii_case("no"))
            .cloned()
            .unwrap_or_else(|| "no".to_string());

        let mut scores = BTreeMap::new();
        scores.insert(yes_label.clone(), yes_prob);
        scores.insert(no_label.clone(), no_prob);

        if yes_prob >= 0.5 {
            (yes_label, yes_prob, scores)
        } else {
            (no_label, no_prob, scores)
        }
    }

    fn score_anomaly(&self, req: &DecisionRequest) -> (String, f64, BTreeMap<String, f64>) {
        let amount_abs = req
            .context
            .get("amount_cents")
            .and_then(|v| v.as_i64())
            .map(i64::abs)
            .unwrap_or(0) as f64;
        let hist_avg = req
            .context
            .get("historical_avg_cents")
            .and_then(|v| v.as_i64())
            .map(i64::abs)
            .unwrap_or(0) as f64;

        let anomaly_prob: f64 = if hist_avg > 0.0 {
            let ratio = amount_abs / hist_avg;
            if ratio >= 3.0 {
                0.92
            } else if ratio >= 2.0 {
                0.78
            } else if ratio >= 1.5 {
                0.55
            } else {
                0.12
            }
        } else if amount_abs >= 100_000.0 {
            0.81
        } else {
            0.15
        };

        let normal_prob = ((1.0 - anomaly_prob) * 1000.0).round() / 1000.0;
        let mut scores = BTreeMap::new();
        scores.insert("anomaly".to_string(), anomaly_prob);
        scores.insert("normal".to_string(), normal_prob);

        if anomaly_prob >= 0.5 {
            ("anomaly".to_string(), anomaly_prob, scores)
        } else {
            ("normal".to_string(), normal_prob, scores)
        }
    }
}

#[async_trait]
impl DecisionProvider for MockDecisionProvider {
    fn provider_id(&self) -> &str {
        &self.provider_id
    }

    fn privacy_scope(&self) -> PrivacyScope {
        PrivacyScope::OnThisHost
    }

    async fn decide(&self, req: &DecisionRequest) -> Result<DecisionResponse, ClassifyError> {
        if req.labels.is_empty() {
            return Err(ClassifyError::InvalidRequest(
                "DecisionRequest.labels must not be empty".to_string(),
            ));
        }

        let (label, confidence, scores) = match req.kind {
            DecisionKind::Choice => self.score_choice(req),
            DecisionKind::YesNo => self.score_yes_no(req),
            DecisionKind::Score => self.score_anomaly(req),
        };

        Ok(DecisionResponse {
            label,
            confidence,
            scores,
            latency_ms: Self::deterministic_latency_ms(&req.prompt),
            provider_id: self.provider_id.clone(),
            privacy_scope: PrivacyScope::OnThisHost,
            leaves_device: false,
            uncalibrated: false,
        })
    }

    async fn health_check(&self) -> Result<(), ClassifyError> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn mock_provider_returns_deterministic_top_3_scores_and_on_this_host_scope() {
        let provider = MockDecisionProvider::default();
        let req = DecisionRequest {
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
            context: serde_json::json!({ "amount_cents": -675 }),
        };

        let resp = provider.decide(&req).await.unwrap();
        assert_eq!(resp.label, "Coffee & Cafes");
        assert!(resp.confidence >= 0.85);
        assert_eq!(resp.scores.len(), 3);
        assert_eq!(resp.privacy_scope, PrivacyScope::OnThisHost);
        assert!(!resp.leaves_device);
        assert!((12..=18).contains(&resp.latency_ms));
    }
}
