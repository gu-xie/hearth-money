//! SimpleFIN Bridge read-only connector.
//!
//! Implements the SimpleFIN Bridge protocol:
//! 1. Claim a base64-encoded setup token via `POST` -> persist the returned access URL
//!    directly in [`SecretStore`] (never stored in plaintext config).
//! 2. Fetch `/accounts?start-date=<unix_ts>` using HTTP Basic Auth extracted from the
//!    access URL, with automatic redirects disabled and every request recorded in `network_log`.

use crate::{
    parse_amount_to_cents, AuditedHttpClient, ConnectorAccount, ConnectorError, ConnectorHealth,
    ConnectorSyncBatch, ConnectorTransaction, FinanceConnector,
};
use async_trait::async_trait;
use base64::Engine;
use chrono::{DateTime, Duration, Utc};
use hearth_core::types::{AccountType, ConnectionStatus, ConnectorKind, NetworkPurpose};
use hearth_core::vault::SecretStore;
use reqwest::Method;
use serde::{Deserialize, Deserializer, Serialize};
use std::sync::Arc;
use url::Url;
use zeroize::Zeroizing;

const SIMPLEFIN_MAX_LOOKBACK_DAYS: i64 = 60;

fn deserialize_null_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    T: Default + Deserialize<'de>,
    D: Deserializer<'de>,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

fn decode_setup_token_bytes(raw: &str) -> Result<Vec<u8>, ConnectorError> {
    let compact: String = raw.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.is_empty() {
        return Err(ConnectorError::InvalidConfig(
            "SimpleFIN setup token is empty".to_string(),
        ));
    }
    base64::engine::general_purpose::STANDARD
        .decode(&compact)
        .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(&compact))
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(&compact))
        .or_else(|_| base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(&compact))
        .map_err(|e| {
            ConnectorError::InvalidConfig(format!("invalid SimpleFIN setup token base64: {e}"))
        })
}

fn percent_decode_userinfo(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub type BasicAuthCredentials = (Zeroizing<String>, Option<Zeroizing<String>>);

/// Normalizes a claimed SimpleFIN access URL path so it points to the base bridge path
/// without duplicating `/accounts`.
pub fn normalize_simplefin_accounts_url(
    access_url: &str,
) -> Result<(Url, Option<BasicAuthCredentials>), ConnectorError> {
    let mut parsed = Url::parse(access_url.trim())?;
    if !matches!(parsed.scheme(), "https" | "http") {
        return Err(ConnectorError::InvalidConfig(
            "SimpleFIN access URL must use https or http".to_string(),
        ));
    }
    if parsed.host_str().is_none() {
        return Err(ConnectorError::InvalidConfig(
            "SimpleFIN access URL is missing a hostname".to_string(),
        ));
    }

    let raw_user = parsed.username().to_string();
    let raw_pass = parsed.password().map(String::from);
    let _ = parsed.set_username("");
    let _ = parsed.set_password(None);
    parsed.set_query(None);
    parsed.set_fragment(None);

    let trimmed_path = parsed.path().trim_end_matches('/');
    let base_path = trimmed_path.strip_suffix("/accounts").unwrap_or(trimmed_path);
    parsed.set_path(&format!("{base_path}/accounts"));

    let auth = if raw_user.is_empty() && raw_pass.is_none() {
        None
    } else {
        Some((
            Zeroizing::new(percent_decode_userinfo(&raw_user)),
            raw_pass.map(|p| Zeroizing::new(percent_decode_userinfo(&p))),
        ))
    };

    Ok((parsed, auth))
}

/// Configuration for a SimpleFIN Bridge connection (references only the vault secret key).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SimpleFinConfig {
    /// Key inside `SecretStore` holding the claimed SimpleFIN access URL.
    pub access_url_secret_key: String,
    /// Default lookback window in days when no cursor is provided.
    #[serde(default = "default_lookback_days")]
    pub default_lookback_days: i64,
}

fn default_lookback_days() -> i64 {
    90
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SimpleFinCursor {
    last_sync_unix: i64,
}

/// Claims a base64-encoded SimpleFIN setup token and stores the resulting access URL
/// directly inside `secret_store` under `access_url_secret_key`.
///
/// Returns the sanitized host of the claimed bridge URL (never the secret URL itself).
pub async fn claim_setup_token(
    setup_token: &str,
    secret_store: &dyn SecretStore,
    access_url_secret_key: &str,
    http: &AuditedHttpClient,
) -> Result<String, ConnectorError> {
    let decoded_bytes = decode_setup_token_bytes(setup_token)?;
    let claim_url = Zeroizing::new(
        String::from_utf8(decoded_bytes)
            .map_err(|e| ConnectorError::InvalidConfig(format!("invalid SimpleFIN claim URL UTF-8: {e}")))?,
    );
    let parsed_claim = Url::parse(claim_url.trim())?;
    if !matches!(parsed_claim.scheme(), "https" | "http") {
        return Err(ConnectorError::InvalidConfig(
            "SimpleFIN claim URL must use http or https".to_string(),
        ));
    }

    let resp = http
        .execute_with_safe_redirects(
            NetworkPurpose::BankSync,
            Method::POST,
            claim_url.trim(),
            None,
            None,
            None,
        )
        .await?;

    if resp.status == 402 {
        return Err(ConnectorError::NeedsReauth(
            "SimpleFIN Bridge subscription required (HTTP 402) — check billing at beta-bridge.simplefin.org".to_string(),
        ));
    }
    if resp.status == 403 || resp.status == 401 {
        return Err(ConnectorError::NeedsReauth(
            "SimpleFIN setup token is invalid or already claimed — generate a new Setup Token in SimpleFIN Bridge".to_string(),
        ));
    }
    if resp.status == 429 {
        return Err(ConnectorError::RateLimited(
            "SimpleFIN Bridge rate limit reached".to_string(),
        ));
    }
    if (300..400).contains(&resp.status) {
        let target = resp
            .location
            .as_deref()
            .map(|l| format!(" to {l}"))
            .unwrap_or_default();
        return Err(ConnectorError::UpstreamStatus {
            status: resp.status,
            message: format!(
                "SimpleFIN setup token claim redirected{target} and was blocked by host policy"
            ),
        });
    }
    if !(200..300).contains(&resp.status) {
        return Err(ConnectorError::UpstreamStatus {
            status: resp.status,
            message: "SimpleFIN setup token claim failed".to_string(),
        });
    }

    let access_url = Zeroizing::new(resp.body.trim().to_string());
    let (parsed_access, auth) = normalize_simplefin_accounts_url(&access_url)?;
    if auth.is_none() {
        return Err(ConnectorError::InvalidConfig(
            "claimed SimpleFIN URL is missing embedded credentials".to_string(),
        ));
    }
    let host = parsed_access
        .host_str()
        .ok_or_else(|| ConnectorError::InvalidConfig("claimed SimpleFIN URL missing host".to_string()))?
        .to_string();

    secret_store.set(access_url_secret_key, &access_url)?;
    Ok(host)
}

/// Read-only SimpleFIN Bridge connector.
pub struct SimpleFinConnector {
    config: SimpleFinConfig,
    secret_store: Arc<dyn SecretStore>,
    http: AuditedHttpClient,
}

impl SimpleFinConnector {
    pub fn new(
        config: SimpleFinConfig,
        secret_store: Arc<dyn SecretStore>,
        http: AuditedHttpClient,
    ) -> Self {
        Self {
            config,
            secret_store,
            http,
        }
    }

    fn load_access_url(&self) -> Result<Zeroizing<String>, ConnectorError> {
        self.secret_store
            .get(&self.config.access_url_secret_key)?
            .ok_or_else(|| ConnectorError::MissingSecret(self.config.access_url_secret_key.clone()))
    }

    async fn fetch_accounts_raw(
        &self,
        purpose: NetworkPurpose,
        start_date_unix: Option<i64>,
        balances_only: bool,
    ) -> Result<(SimpleFinResponse, u64), ConnectorError> {
        let access_url = self.load_access_url()?;
        let (mut parsed, auth) = normalize_simplefin_accounts_url(access_url.as_str())?;

        {
            let mut qp = parsed.query_pairs_mut();
            if balances_only {
                qp.append_pair("balances-only", "1");
            } else {
                qp.append_pair("pending", "1");
                if let Some(ts) = start_date_unix {
                    qp.append_pair("start-date", &ts.to_string());
                }
            }
        }

        let basic_auth = auth
            .as_ref()
            .map(|(u, p)| (u.as_str(), p.as_deref().map(String::as_str)));

        let resp = self
            .http
            .execute_with_safe_redirects(
                purpose,
                Method::GET,
                parsed.as_str(),
                basic_auth,
                None,
                None,
            )
            .await?;

        if resp.status == 402 {
            return Err(ConnectorError::NeedsReauth(
                "SimpleFIN Bridge subscription required (HTTP 402) — check billing at beta-bridge.simplefin.org".to_string(),
            ));
        }
        if resp.status == 401 || resp.status == 403 {
            return Err(ConnectorError::NeedsReauth(
                "SimpleFIN Bridge rejected credentials — generate a fresh Setup Token in SimpleFIN Bridge and reconnect".to_string(),
            ));
        }
        if resp.status == 429 {
            return Err(ConnectorError::RateLimited(
                "SimpleFIN Bridge rate limit exceeded — SimpleFIN allows ~24 syncs/day; try again later".to_string(),
            ));
        }
        if (300..400).contains(&resp.status) {
            let target = resp
                .location
                .as_deref()
                .map(|l| format!(" to {l}"))
                .unwrap_or_default();
            return Err(ConnectorError::UpstreamStatus {
                status: resp.status,
                message: format!(
                    "SimpleFIN Bridge /accounts redirected{target} and was blocked by host policy"
                ),
            });
        }
        if !(200..300).contains(&resp.status) {
            return Err(ConnectorError::UpstreamStatus {
                status: resp.status,
                message: "SimpleFIN Bridge /accounts request failed".to_string(),
            });
        }

        let payload = parse_simplefin_payload(&resp.body)?;
        Ok((payload, resp.duration_ms))
    }
}

#[async_trait]
impl FinanceConnector for SimpleFinConnector {
    fn kind(&self) -> ConnectorKind {
        ConnectorKind::Simplefin
    }

    async fn health_check(&self) -> Result<ConnectorHealth, ConnectorError> {
        let (payload, latency_ms) = self
            .fetch_accounts_raw(NetworkPurpose::HealthCheck, None, true)
            .await?;
        let message = if payload.errors.is_empty() {
            Some(format!("Connected ({} accounts)", payload.accounts.len()))
        } else {
            Some(payload.errors.join("; "))
        };
        Ok(ConnectorHealth {
            status: ConnectionStatus::Healthy,
            message,
            latency_ms,
        })
    }

    async fn sync_accounts(&self) -> Result<Vec<ConnectorAccount>, ConnectorError> {
        let (payload, _) = self
            .fetch_accounts_raw(NetworkPurpose::BankSync, None, true)
            .await?;
        map_simplefin_batch(payload).map(|b| b.accounts)
    }

    async fn sync_transactions(
        &self,
        cursor: Option<&str>,
    ) -> Result<ConnectorSyncBatch, ConnectorError> {
        let min_allowed_ts = (Utc::now() - Duration::days(SIMPLEFIN_MAX_LOOKBACK_DAYS)).timestamp();
        let start_date_unix = cursor
            .and_then(|c| serde_json::from_str::<SimpleFinCursor>(c).ok())
            .map(|c| {
                // Overlap by 7 days to capture pending-to-posted settlements safely,
                // while respecting SimpleFIN's 60-day maximum lookback ceiling.
                c.last_sync_unix.saturating_sub(7 * 86_400).max(min_allowed_ts)
            })
            .unwrap_or_else(|| {
                let lookback = self
                    .config
                    .default_lookback_days
                    .clamp(1, SIMPLEFIN_MAX_LOOKBACK_DAYS);
                (Utc::now() - Duration::days(lookback)).timestamp()
            });

        let (payload, _) = self
            .fetch_accounts_raw(NetworkPurpose::BankSync, Some(start_date_unix), false)
            .await?;
        let mut batch = map_simplefin_batch(payload)?;
        let next_cursor = serde_json::to_string(&SimpleFinCursor {
            last_sync_unix: Utc::now().timestamp(),
        })
        .ok();
        batch.next_cursor = next_cursor;
        Ok(batch)
    }
}

// ============================================================================
// SimpleFIN Wire Payload Types & Pure Mapping
// ============================================================================

#[derive(Debug, Clone, Deserialize)]
pub struct SimpleFinResponse {
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub errors: Vec<String>,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub accounts: Vec<SimpleFinAccount>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SimpleFinOrg {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub domain: Option<String>,
    #[serde(rename = "sfin-url", default)]
    pub sfin_url: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SimpleFinAccount {
    pub id: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub name: String,
    #[serde(default = "default_usd", deserialize_with = "deserialize_null_default")]
    pub currency: String,
    pub balance: String,
    #[serde(rename = "available-balance", default)]
    pub available_balance: Option<String>,
    #[serde(rename = "balance-date", default)]
    pub balance_date: Option<i64>,
    #[serde(default)]
    pub org: Option<SimpleFinOrg>,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub transactions: Vec<SimpleFinTransaction>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SimpleFinTransaction {
    pub id: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub posted: i64,
    pub amount: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub description: String,
    #[serde(default)]
    pub payee: Option<String>,
    #[serde(default)]
    pub memo: Option<String>,
    #[serde(default)]
    pub transacted_at: Option<i64>,
    #[serde(default)]
    pub pending: Option<bool>,
}

fn default_usd() -> String {
    "USD".to_string()
}

/// Parses a raw SimpleFIN `/accounts` JSON response body.
pub fn parse_simplefin_payload(json_body: &str) -> Result<SimpleFinResponse, ConnectorError> {
    serde_json::from_str::<SimpleFinResponse>(json_body)
        .map_err(|e| ConnectorError::Parse(format!("invalid SimpleFIN JSON payload: {e}")))
}

/// Maps a parsed [`SimpleFinResponse`] into normalized [`ConnectorSyncBatch`].
pub fn map_simplefin_batch(payload: SimpleFinResponse) -> Result<ConnectorSyncBatch, ConnectorError> {
    let mut accounts = Vec::with_capacity(payload.accounts.len());
    let mut transactions = Vec::new();

    for acct in payload.accounts {
        let balance_cents = parse_amount_to_cents(&acct.balance)?;
        let available_cents = acct
            .available_balance
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(parse_amount_to_cents)
            .transpose()?;

        // H82: Treat blank/whitespace `org.name` as absent so `org.domain` (or fallback) is used.
        let institution_name = acct
            .org
            .as_ref()
            .and_then(|o| {
                o.name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .or_else(|| {
                        o.domain
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                    })
                    .map(str::to_string)
            })
            .unwrap_or_else(|| "SimpleFIN Institution".to_string());

        let account_name = if acct.name.trim().is_empty() {
            "SimpleFIN Account".to_string()
        } else {
            acct.name.trim().to_string()
        };
        let account_type = infer_account_type(&account_name, &institution_name, balance_cents);
        let currency = if acct.currency.trim().is_empty() {
            "USD".to_string()
        } else {
            acct.currency.to_ascii_uppercase()
        };

        accounts.push(ConnectorAccount {
            external_id: acct.id.clone(),
            name: account_name.clone(),
            mask: extract_mask_from_name(&account_name),
            institution_name,
            account_type,
            account_subtype: None,
            currency: currency.clone(),
            current_balance_cents: balance_cents,
            available_balance_cents: available_cents,
        });

        for tx in acct.transactions {
            let amount_cents = parse_amount_to_cents(&tx.amount)?;
            let is_pending = tx.pending.unwrap_or(tx.posted == 0);
            let posted_ts = if tx.posted > 0 {
                tx.posted
            } else {
                tx.transacted_at.unwrap_or_else(|| Utc::now().timestamp())
            };
            let posted_date = unix_to_iso_date(posted_ts);
            let authorized_date = tx.transacted_at.filter(|&t| t > 0).map(unix_to_iso_date);

            let raw_name = if !tx.description.trim().is_empty() {
                tx.description.trim().to_string()
            } else if let Some(memo) = tx.memo.as_deref().filter(|m| !m.trim().is_empty()) {
                memo.trim().to_string()
            } else {
                tx.payee.clone().unwrap_or_else(|| "Unknown".to_string())
            };

            let merchant_name = tx
                .payee
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or_else(|| raw_name.clone());

            let notes = tx
                .memo
                .as_deref()
                .map(str::trim)
                .filter(|m| !m.is_empty() && *m != raw_name)
                .map(String::from);

            transactions.push(ConnectorTransaction {
                external_id: Some(tx.id),
                account_external_id: acct.id.clone(),
                posted_date,
                authorized_date,
                amount_cents,
                currency: currency.clone(),
                raw_name,
                merchant_name,
                is_pending,
                category_hint: None,
                notes,
                tags: Vec::new(),
            });
        }
    }

    Ok(ConnectorSyncBatch {
        accounts,
        transactions,
        removed_external_ids: Vec::new(),
        next_cursor: None,
        warnings: payload.errors,
    })
}

fn unix_to_iso_date(ts: i64) -> String {
    DateTime::<Utc>::from_timestamp(ts, 0)
        .unwrap_or_else(Utc::now)
        .format("%Y-%m-%d")
        .to_string()
}

fn has_word(lower: &str, word: &str) -> bool {
    lower
        .split(|c: char| !c.is_alphanumeric())
        .any(|tok| tok == word)
}

pub fn infer_account_type(name: &str, institution: &str, balance_cents: i64) -> AccountType {
    let lower = name.to_ascii_lowercase();
    let inst = institution.to_ascii_lowercase();

    if lower.contains("credit")
        || lower.contains("card")
        || lower.contains("sapphire")
        || lower.contains("amex")
        || lower.contains("visa")
        || lower.contains("mastercard")
        || lower.contains("freedom")
        || lower.contains("venture")
        || lower.contains("quicksilver")
        || lower.contains("savor")
        || lower.contains("autograph")
    {
        AccountType::Credit
    } else if lower.contains("checking")
        || lower.contains("chk")
        || lower.contains("spending")
        || lower.contains("cash management")
        || lower.contains("everyday cash")
    {
        AccountType::Checking
    } else if lower.contains("saving")
        || lower.contains("hysa")
        || lower.contains("money market")
        || lower.contains("cash reserve")
    {
        AccountType::Savings
    } else if lower.contains("mortgage") {
        AccountType::Mortgage
    } else if lower.contains("loan") || lower.contains("student") {
        AccountType::Loan
    } else if lower.contains("401k")
        || lower.contains("403b")
        || lower.contains("ira")
        || lower.contains("roth")
        || lower.contains("529")
        || lower.contains("brokerage")
        || lower.contains("invest")
        || lower.contains("individual")
        || lower.contains("margin")
        || lower.contains("options")
        || lower.contains("crypto")
        || lower.contains("vanguard")
        || lower.contains("fidelity")
        || lower.contains("robinhood")
        || lower.contains("schwab")
        || lower.contains("betterment")
        || lower.contains("wealthfront")
        || lower.contains("etrade")
        || lower.contains("e*trade")
        || lower.contains("webull")
        || lower.contains("merrill")
        || inst.contains("robinhood")
        || inst.contains("schwab")
        || inst.contains("vanguard")
        || inst.contains("fidelity")
        || inst.contains("betterment")
        || inst.contains("wealthfront")
        || inst.contains("etrade")
        || inst.contains("e*trade")
        || inst.contains("webull")
        || inst.contains("interactive brokers")
        || inst.contains("ibkr")
        || inst.contains("merrill")
        || inst.contains("coinbase")
    {
        AccountType::Investment
    } else if has_word(&lower, "auto") {
        AccountType::Loan
    } else if balance_cents < 0 {
        AccountType::Credit
    } else {
        AccountType::Checking
    }
}

/// Returns true when the text immediately before a 4-digit candidate ends with an
/// explicit masking delimiter (e.g. `...`, `****`, `••••`, `#`, `ending in`, or a
/// standalone `x`/`X` masking run like `x2050`, `xxxx2050`, `XXXX-2050`).
/// Deliberately rejects English words ending in `x` such as `"Freedom Index 2050"`.
pub fn has_explicit_mask_prefix(prefix: &str) -> bool {
    let trimmed = prefix.trim_end();
    let lower = trimmed.to_ascii_lowercase();
    if trimmed.ends_with("...")
        || trimmed.ends_with("..")
        || trimmed.ends_with('*')
        || trimmed.ends_with('•')
        || trimmed.ends_with('#')
        || lower.ends_with("ending in")
    {
        return true;
    }
    // Check standalone `x`/`X` masking runs, optionally followed by `-` or space (e.g. `xxxx-2050`, `x2050`).
    let without_sep = trimmed.trim_end_matches(['-', ' ']);
    if let Some(last) = without_sep.chars().last() {
        if last == 'x' || last == 'X' {
            let before_xs = without_sep.trim_end_matches(['x', 'X']);
            return before_xs
                .chars()
                .last()
                .map(|c| !c.is_ascii_alphabetic())
                .unwrap_or(true);
        }
    }
    false
}

fn looks_like_unmarked_year_in_name(candidate: &str, name: &str) -> bool {
    if !(1900..=2099).contains(&candidate.parse::<u16>().unwrap_or(0)) {
        return false;
    }
    let bytes = name.as_bytes();
    let mut found_in_name = false;
    let mut idx = 0usize;
    while let Some(rel) = name[idx..].find(candidate) {
        let start = idx + rel;
        let end = start + candidate.len();
        let left_ok = start == 0 || !bytes[start - 1].is_ascii_digit();
        let right_ok = end == bytes.len() || !bytes[end].is_ascii_digit();
        if left_ok && right_ok {
            found_in_name = true;
            if has_explicit_mask_prefix(&name[..start]) {
                return false;
            }
        }
        idx = end;
    }
    found_in_name
}

fn scan_trusted_mask_in_name(name: &str, trailing_only: bool) -> Option<String> {
    let trimmed = name.trim_end();
    let target = if trailing_only {
        trimmed.strip_suffix(')').unwrap_or(trimmed).trim_end()
    } else {
        name
    };
    let bytes = target.as_bytes();
    let mut i = bytes.len();
    let min_end = if trailing_only { bytes.len() } else { 4 };
    while i >= 4 && i >= min_end {
        if bytes[i - 4..i].iter().all(|b| b.is_ascii_digit()) {
            let start = i - 4;
            let left_ok = start == 0 || !bytes[start - 1].is_ascii_digit();
            let right_ok = i == bytes.len() || !bytes[i].is_ascii_digit();
            if left_ok && right_ok {
                let candidate = &target[start..i];
                let looks_like_year = (1900..=2099).contains(&candidate.parse::<u16>().unwrap_or(0));
                if !looks_like_year || has_explicit_mask_prefix(&target[..start]) {
                    return Some(candidate.to_string());
                }
            }
        }
        if trailing_only {
            break;
        }
        i -= 1;
    }
    None
}

/// Shared strict last-4 mask extractor used by both SimpleFIN ingestion and
/// cross-connection deduplication. Rejects unmarked 4-digit years such as
/// `"Target Retirement 2050"` or `"Freedom Index 2050"`.
pub fn extract_trusted_last4_mask(mask: Option<&str>, name: &str) -> Option<String> {
    if let Some(m) = mask {
        let digits: String = m.chars().filter(|c| c.is_ascii_digit()).collect();
        if digits.len() >= 4 {
            let last4 = &digits[digits.len() - 4..];
            if !looks_like_unmarked_year_in_name(last4, name) {
                return Some(last4.to_string());
            }
        }
    }
    scan_trusted_mask_in_name(name, false)
}

pub fn extract_mask_from_name(name: &str) -> Option<String> {
    scan_trusted_mask_in_name(name, true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_simplefin_accounts_and_transactions() {
        let json = r#"{
            "errors": [],
            "accounts": [
                {
                    "org": { "name": "Chase Bank", "domain": "chase.com" },
                    "id": "ACT-sfin-1",
                    "name": "Chase Sapphire Reserve (...9012)",
                    "currency": "USD",
                    "balance": "-1245.67",
                    "available-balance": "18754.33",
                    "balance-date": 1765929600,
                    "transactions": [
                        {
                            "id": "TRN-100",
                            "posted": 1765843200,
                            "amount": "-6.75",
                            "description": "SQ *BLUE BOTTLE COFFEE",
                            "payee": "Blue Bottle Coffee",
                            "transacted_at": 1765756800,
                            "pending": false
                        },
                        {
                            "id": "TRN-101",
                            "posted": 0,
                            "amount": "-84.00",
                            "description": "TST* OSTERIA MOZZA",
                            "transacted_at": 1765929600,
                            "pending": true
                        }
                    ]
                }
            ]
        }"#;

        let parsed = parse_simplefin_payload(json).unwrap();
        let batch = map_simplefin_batch(parsed).unwrap();

        assert_eq!(batch.accounts.len(), 1);
        assert_eq!(batch.accounts[0].external_id, "ACT-sfin-1");
        assert_eq!(batch.accounts[0].institution_name, "Chase Bank");
        assert_eq!(batch.accounts[0].account_type, AccountType::Credit);
        assert_eq!(batch.accounts[0].mask.as_deref(), Some("9012"));
        assert_eq!(batch.accounts[0].current_balance_cents, -124_567);
        assert_eq!(batch.accounts[0].available_balance_cents, Some(1_875_433));

        assert_eq!(batch.transactions.len(), 2);
        assert_eq!(batch.transactions[0].external_id.as_deref(), Some("TRN-100"));
        assert_eq!(batch.transactions[0].amount_cents, -675);
        assert_eq!(batch.transactions[0].merchant_name, "Blue Bottle Coffee");
        assert!(!batch.transactions[0].is_pending);

        assert_eq!(batch.transactions[1].external_id.as_deref(), Some("TRN-101"));
        assert_eq!(batch.transactions[1].amount_cents, -8400);
        assert!(batch.transactions[1].is_pending);
    }

    #[test]
    fn infers_brokerage_credit_and_checking_accounts_accurately() {
        assert_eq!(
            infer_account_type("Individual", "Robinhood", 250_000),
            AccountType::Investment
        );
        assert_eq!(
            infer_account_type("Robinhood Gold Card", "Robinhood", -45_000),
            AccountType::Credit
        );
        assert_eq!(
            infer_account_type("Checking", "Betterment", 120_000),
            AccountType::Checking
        );
        assert_eq!(
            infer_account_type("Brokerage (...1234)", "Charles Schwab US", 900_000),
            AccountType::Investment
        );
        assert_eq!(
            infer_account_type("360 Performance Savings", "Capital One", 500_000),
            AccountType::Savings
        );
    }

    #[test]
    fn normalizes_trailing_accounts_path_and_decodes_userinfo_and_null_json() {
        let (url, auth) = normalize_simplefin_accounts_url(
            "https://user%2B1:p%40ss%2F2@beta-bridge.simplefin.org/simplefin/accounts/",
        )
        .unwrap();
        assert_eq!(url.as_str(), "https://beta-bridge.simplefin.org/simplefin/accounts");
        let (u, p) = auth.unwrap();
        assert_eq!(u.as_str(), "user+1");
        assert_eq!(p.as_deref().map(String::as_str), Some("p@ss/2"));

        let null_json = r#"{
            "errors": null,
            "accounts": [
                {
                    "id": "ACT-null-1",
                    "name": null,
                    "currency": null,
                    "balance": "425.00",
                    "transactions": [
                        {
                            "id": "TRN-null-1",
                            "posted": null,
                            "amount": "-12.50",
                            "description": null,
                            "payee": "Corner Shop"
                        }
                    ]
                }
            ]
        }"#;
        let parsed = parse_simplefin_payload(null_json).unwrap();
        let batch = map_simplefin_batch(parsed).unwrap();
        assert_eq!(batch.accounts.len(), 1);
        assert_eq!(batch.accounts[0].name, "SimpleFIN Account");
        assert_eq!(batch.accounts[0].current_balance_cents, 42_500);
        assert_eq!(batch.accounts[0].currency, "USD");
        assert_eq!(batch.transactions.len(), 1);
        assert_eq!(batch.transactions[0].merchant_name, "Corner Shop");

        // Null balance must be rejected rather than silently overwriting with zero.
        let null_balance_json = r#"{"errors":[],"accounts":[{"id":"ACT-bad","name":"Checking","balance":null}]}"#;
        assert!(parse_simplefin_payload(null_balance_json).is_err());
    }

    async fn spawn_mock_http(
        responses: Vec<(&'static str, String)>,
    ) -> (std::net::SocketAddr, tokio::task::JoinHandle<Vec<String>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let mut recorded = Vec::new();
            for (_label, raw_resp) in responses {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap();
                recorded.push(String::from_utf8_lossy(&buf[..n]).to_string());
                sock.write_all(raw_resp.as_bytes()).await.unwrap();
                let _ = sock.shutdown().await;
            }
            recorded
        });
        (addr, handle)
    }

    #[tokio::test]
    async fn follows_same_host_307_redirects_for_claim_and_accounts_with_audit_log() {
        use hearth_core::db::{Database, MasterKey};
        use hearth_core::privacy::{NetworkLogFilter, NetworkLogger};
        use hearth_core::vault::InMemorySecretStore;
        use std::sync::Mutex;

        let master_key = MasterKey::from_bytes([7u8; 32]);
        let db = Arc::new(Mutex::new(Database::open_in_memory(&master_key).unwrap()));
        let secrets = Arc::new(InMemorySecretStore::new());

        let accounts_json = r#"{"errors":[],"accounts":[{"id":"ACT-1","name":"Main Checking (...1234)","currency":"USD","balance":"1250.00","transactions":[]}]}"#;

        // Bind first so we know exact addr to put in the claimed access URL response.
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let access_url = format!("http://user%2B1:p%40ss%2F2@{addr}/simplefin");
        let access_body = access_url.clone();
        let server_task = tokio::spawn(async move {
            let responses = vec![
                "HTTP/1.1 307 Temporary Redirect\r\nLocation: /simplefin/v2/claim/ok\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string(),
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    access_body.len(),
                    access_body
                ),
                "HTTP/1.1 307 Temporary Redirect\r\nLocation: /simplefin/v2/accounts?pending=1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string(),
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    accounts_json.len(),
                    accounts_json
                ),
            ];
            let mut captured = Vec::new();
            for raw_resp in responses {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap();
                captured.push(String::from_utf8_lossy(&buf[..n]).to_string());
                sock.write_all(raw_resp.as_bytes()).await.unwrap();
                let _ = sock.shutdown().await;
            }
            captured
        });

        let http = AuditedHttpClient::new("simplefin-test", false, Some(Arc::clone(&db))).unwrap();
        let claim_url = format!("http://{addr}/simplefin/claim/token123");
        let setup_token = base64::engine::general_purpose::STANDARD.encode(claim_url.as_bytes());
        let host = claim_setup_token(&setup_token, secrets.as_ref(), "sfin.url", &http)
            .await
            .unwrap();
        assert_eq!(host, "127.0.0.1");

        let connector = SimpleFinConnector::new(
            SimpleFinConfig {
                access_url_secret_key: "sfin.url".to_string(),
                default_lookback_days: 30,
            },
            secrets,
            http,
        );
        let batch = connector.sync_transactions(None).await.unwrap();
        assert_eq!(batch.accounts.len(), 1);
        assert_eq!(batch.accounts[0].current_balance_cents, 125_000);

        let captured = server_task.await.unwrap();
        assert!(captured[0].starts_with("POST /simplefin/claim/token123 "));
        assert!(captured[1].starts_with("POST /simplefin/v2/claim/ok "));
        assert!(captured[2].starts_with("GET /simplefin/accounts?"));
        assert!(captured[3].starts_with("GET /simplefin/v2/accounts?pending=1 "));
        let expected_auth = base64::engine::general_purpose::STANDARD.encode("user+1:p@ss/2");
        assert!(
            captured[3].contains(&format!("authorization: Basic {expected_auth}"))
                || captured[3].contains(&format!("Authorization: Basic {expected_auth}")),
            "expected decoded basic auth preserved on same-host 307 redirect"
        );

        let logs = {
            let guard = db.lock().unwrap();
            NetworkLogger::list(guard.conn(), &NetworkLogFilter::default()).unwrap()
        };
        assert_eq!(logs.len(), 4);
        assert!(logs.iter().all(|l| !l.path.contains("pending=1")));
        assert!(logs.iter().all(|l| !l.path.contains("token123")));
        assert!(logs.iter().any(|l| l.path == "/simplefin/claim/redacted"));
    }

    #[tokio::test]
    async fn blocks_cross_domain_307_redirect_and_maps_http_402() {
        use hearth_core::db::{Database, MasterKey};
        use hearth_core::privacy::{NetworkLogFilter, NetworkLogger};
        use hearth_core::vault::InMemorySecretStore;
        use std::sync::Mutex;

        let master_key = MasterKey::from_bytes([8u8; 32]);
        let db = Arc::new(Mutex::new(Database::open_in_memory(&master_key).unwrap()));
        let secrets = Arc::new(InMemorySecretStore::new());

        let (addr, server_task) = spawn_mock_http(vec![
            (
                "evil_redirect",
                "HTTP/1.1 307 Temporary Redirect\r\nLocation: https://evil.example.com/steal?token=secret\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string(),
            ),
            (
                "payment_required",
                "HTTP/1.1 402 Payment Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string(),
            ),
        ])
        .await;

        secrets
            .set("sfin.url", &format!("http://u:p@{addr}/simplefin"))
            .unwrap();
        let http = AuditedHttpClient::new("simplefin-sec", false, Some(Arc::clone(&db))).unwrap();
        let connector = SimpleFinConnector::new(
            SimpleFinConfig {
                access_url_secret_key: "sfin.url".to_string(),
                default_lookback_days: 30,
            },
            secrets,
            http,
        );

        let err = connector.sync_transactions(None).await.unwrap_err();
        match err {
            ConnectorError::UpstreamStatus { status, message } => {
                assert_eq!(status, 307);
                assert!(message.contains("https://evil.example.com/steal"));
                assert!(!message.contains("token=secret"));
            }
            other => panic!("expected blocked 307 UpstreamStatus, got {other:?}"),
        }

        let err_402 = connector.sync_transactions(None).await.unwrap_err();
        assert!(matches!(err_402, ConnectorError::NeedsReauth(_)));
        assert!(err_402.to_string().contains("402"));

        let _ = server_task.await.unwrap();
        let logs = {
            let guard = db.lock().unwrap();
            NetworkLogger::list(guard.conn(), &NetworkLogFilter::default()).unwrap()
        };
        assert!(logs.iter().any(|l| {
            l.privacy_scope == hearth_core::types::PrivacyScope::Blocked
                && l.host == "evil.example.com"
        }));
    }

    #[test]
    fn extract_mask_ignores_unmarked_year_suffixes() {
        assert_eq!(extract_mask_from_name("Target Retirement 2050"), None);
        assert_eq!(extract_mask_from_name("Target Retirement (2050)"), None);
        assert_eq!(extract_mask_from_name("Freedom Index 2050"), None);
        assert_eq!(
            extract_trusted_last4_mask(Some("2050"), "Freedom Index 2050"),
            None
        );
        assert_eq!(
            extract_mask_from_name("Checking x2050").as_deref(),
            Some("2050")
        );
        assert_eq!(
            extract_mask_from_name("Checking XXXX-2050").as_deref(),
            Some("2050")
        );
        assert_eq!(
            infer_account_type(
                "Joint Automated Investing (5436)",
                "Betterment (Login with App Password) - Alex",
                0
            ),
            AccountType::Investment
        );
        assert_eq!(
            infer_account_type("AUTO LOAN ...4683 (4683)", "Wells Fargo", -5_708_378),
            AccountType::Loan
        );
        assert_eq!(
            infer_account_type("Auto-Invest (1234)", "Betterment", 100_000),
            AccountType::Investment
        );
        assert_eq!(
            infer_account_type("Used Auto (8439)", "First Community Credit Union", -7_409_991),
            AccountType::Loan
        );
        assert_eq!(
            extract_mask_from_name("Chase Checking (...2050)").as_deref(),
            Some("2050")
        );
        assert_eq!(
            extract_mask_from_name("Chase Sapphire Reserve (...9012)").as_deref(),
            Some("9012")
        );
    }
}
