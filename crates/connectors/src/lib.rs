//! Read-only financial connectors (SimpleFIN, Teller BYO, Plaid BYO),
//! CSV/OFX/QFX/QIF & Monarch Money importers, and transaction deduplication.
//!
//! # Security Invariants
//! - All connectors are **strictly read-only** (no payments, transfers, or bank write-back).
//! - All outbound HTTP clients disable automatic redirects (`reqwest::redirect::Policy::none()`).
//! - Every outbound HTTP request is checked against `local_only_mode` and recorded through
//!   [`hearth_core::privacy::NetworkLogger`] without query-string or userinfo secrets.
//! - Credentials are retrieved exclusively from [`hearth_core::vault::SecretStore`] and
//!   zeroized on drop.

pub mod estimates;
pub mod import;
pub mod mock;
pub mod monarch;
pub mod plaid;
pub mod reconcile;
pub mod simplefin;
pub mod teller;

use async_trait::async_trait;
use chrono::NaiveDate;
use hearth_core::db::Database;
use hearth_core::privacy::{
    check_outbound_allowed, NetworkLogger, PrivacyError, RecordNetworkRequest,
};
use hearth_core::types::{AccountType, ConnectionStatus, ConnectorKind, NetworkPurpose};
use hearth_core::vault::VaultError;
use reqwest::header::HeaderMap;
use reqwest::{Client, Identity, Method};
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use thiserror::Error;

/// Unified error type returned by all connectors, importers, and reconciliation routines.
#[derive(Debug, Error)]
pub enum ConnectorError {
    #[error("missing secret '{0}' in vault")]
    MissingSecret(String),
    #[error("vault error: {0}")]
    Vault(#[from] VaultError),
    #[error("privacy policy error: {0}")]
    Privacy(#[from] PrivacyError),
    #[error("invalid configuration: {0}")]
    InvalidConfig(String),
    #[error("invalid URL: {0}")]
    InvalidUrl(#[from] url::ParseError),
    #[error("authentication required: {0}")]
    NeedsReauth(String),
    #[error("rate limited by upstream provider: {0}")]
    RateLimited(String),
    #[error("HTTP transport error: {0}")]
    Http(String),
    #[error("upstream HTTP {status}: {message}")]
    UpstreamStatus { status: u16, message: String },
    #[error("parse error: {0}")]
    Parse(String),
    #[error("database error: {0}")]
    Database(#[from] rusqlite::Error),
}

impl ConnectorError {
    /// Maps a connector error to a [`ConnectionStatus`] for connection health dashboards.
    pub fn to_connection_status(&self) -> ConnectionStatus {
        match self {
            Self::NeedsReauth(_) => ConnectionStatus::NeedsReauth,
            Self::RateLimited(_) => ConnectionStatus::RateLimited,
            _ => ConnectionStatus::Error,
        }
    }
}

/// Health check result for a configured financial connection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConnectorHealth {
    pub status: ConnectionStatus,
    pub message: Option<String>,
    pub latency_ms: u64,
}

/// Normalized account payload produced by any connector or file importer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConnectorAccount {
    pub external_id: String,
    pub name: String,
    pub mask: Option<String>,
    pub institution_name: String,
    pub account_type: AccountType,
    pub account_subtype: Option<String>,
    pub currency: String,
    /// Signed 64-bit cents (negative for liabilities such as credit cards and loans).
    pub current_balance_cents: i64,
    pub available_balance_cents: Option<i64>,
}

/// Normalized transaction payload produced by any connector or file importer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConnectorTransaction {
    /// Upstream provider ID if available (SimpleFIN id, Teller id, Plaid transaction_id, OFX FITID).
    pub external_id: Option<String>,
    /// Upstream account external ID (or account name for CSV/Monarch imports).
    pub account_external_id: String,
    /// ISO-8601 date (`YYYY-MM-DD`).
    pub posted_date: String,
    /// Optional authorization date (`YYYY-MM-DD`).
    pub authorized_date: Option<String>,
    /// Signed 64-bit cents: negative = outflow/expense, positive = inflow/income/refund.
    pub amount_cents: i64,
    pub currency: String,
    /// Unmodified bank statement description.
    pub raw_name: String,
    /// Cleaned display merchant name.
    pub merchant_name: String,
    pub is_pending: bool,
    /// Optional category hint (from Monarch export or bank CSV).
    pub category_hint: Option<String>,
    /// Optional user notes (from Monarch export or OFX memo).
    pub notes: Option<String>,
    /// Optional tag names (from Monarch export).
    #[serde(default)]
    pub tags: Vec<String>,
}

/// Output of a read-only transaction sync call.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConnectorSyncBatch {
    pub accounts: Vec<ConnectorAccount>,
    pub transactions: Vec<ConnectorTransaction>,
    /// External IDs explicitly marked removed by providers supporting incremental sync (e.g. Plaid).
    #[serde(default)]
    pub removed_external_ids: Vec<String>,
    /// Opaque JSON or token cursor persisted on `connections.cursor_json` for the next sync.
    pub next_cursor: Option<String>,
    /// Non-fatal warnings reported by the upstream provider (e.g. SimpleFIN `errors` array).
    #[serde(default)]
    pub warnings: Vec<String>,
}

/// Strictly read-only financial data connector trait.
///
/// Implementations MUST NOT provide payment, transfer, or bank write-back operations.
#[async_trait]
pub trait FinanceConnector: Send + Sync {
    /// Connector type identifier (`simplefin`, `teller`, `plaid`, etc.).
    fn kind(&self) -> ConnectorKind;

    /// Verifies credentials and connectivity without mutating upstream state.
    async fn health_check(&self) -> Result<ConnectorHealth, ConnectorError>;

    /// Fetches the current list of accounts and balances.
    async fn sync_accounts(&self) -> Result<Vec<ConnectorAccount>, ConnectorError>;

    /// Fetches accounts and transactions incrementally from an optional opaque cursor.
    async fn sync_transactions(
        &self,
        cursor: Option<&str>,
    ) -> Result<ConnectorSyncBatch, ConnectorError>;
}

/// Response returned by [`AuditedHttpClient::execute`].
#[derive(Debug, Clone)]
pub struct AuditedHttpResponse {
    pub status: u16,
    pub body: String,
    pub duration_ms: u64,
    /// Sanitized `Location` header target when a 3xx redirect response was received
    /// (query string and URL userinfo stripped).
    pub location: Option<String>,
}

const MAX_SAFE_REDIRECTS: usize = 5;

/// Read-only HTTP client wrapper that enforces:
/// 1. `reqwest::redirect::Policy::none()` (no automatic redirects).
/// 2. `local_only_mode` blocking via [`check_outbound_allowed`].
/// 3. Sanitized audit logging via [`NetworkLogger::record`] (no query strings or URL userinfo).
#[derive(Clone)]
pub struct AuditedHttpClient {
    client: Client,
    provider_id: String,
    local_only_mode: bool,
    audit_db: Option<Arc<Mutex<Database>>>,
}

impl AuditedHttpClient {
    /// Builds a standard audited HTTP client with redirects strictly disabled.
    pub fn new(
        provider_id: impl Into<String>,
        local_only_mode: bool,
        audit_db: Option<Arc<Mutex<Database>>>,
    ) -> Result<Self, ConnectorError> {
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(90))
            .user_agent("hearth-money/0.9 (read-only)")
            .build()
            .map_err(|e| ConnectorError::Http(format!("failed to build HTTP client: {e}")))?;

        Ok(Self {
            client,
            provider_id: provider_id.into(),
            local_only_mode,
            audit_db,
        })
    }

    /// Builds an audited mTLS HTTP client (used by Teller BYO) with redirects strictly disabled.
    pub fn with_mtls_pem(
        provider_id: impl Into<String>,
        cert_pem: &str,
        key_pem: &str,
        local_only_mode: bool,
        audit_db: Option<Arc<Mutex<Database>>>,
    ) -> Result<Self, ConnectorError> {
        let combined = format!("{}\n{}\n", cert_pem.trim(), key_pem.trim());
        let identity = Identity::from_pem(combined.as_bytes()).map_err(|e| {
            ConnectorError::InvalidConfig(format!("invalid mTLS certificate/private key PEM: {e}"))
        })?;

        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(90))
            .user_agent("hearth-money/0.9 (read-only)")
            .identity(identity)
            .build()
            .map_err(|e| ConnectorError::Http(format!("failed to build mTLS HTTP client: {e}")))?;

        Ok(Self {
            client,
            provider_id: provider_id.into(),
            local_only_mode,
            audit_db,
        })
    }

    pub fn provider_id(&self) -> &str {
        &self.provider_id
    }

    pub fn local_only_mode(&self) -> bool {
        self.local_only_mode
    }

    /// Records a synthetic or pre-blocked entry into `network_log` when an audit DB is attached.
    pub fn record_audit(&self, req: RecordNetworkRequest) {
        if let Some(db) = &self.audit_db {
            if let Ok(guard) = db.lock() {
                let _ = NetworkLogger::record(guard.conn(), req);
            }
        }
    }

    /// Sends a single HTTP request after verifying `local_only_mode` and records it in `network_log`.
    /// Does not follow redirects automatically.
    #[allow(clippy::too_many_arguments)]
    pub async fn execute(
        &self,
        purpose: NetworkPurpose,
        method: Method,
        raw_url: &str,
        basic_auth: Option<(&str, Option<&str>)>,
        headers: Option<HeaderMap>,
        body: Option<String>,
    ) -> Result<AuditedHttpResponse, ConnectorError> {
        let (resp, _raw_loc) = self
            .execute_once(purpose, method, raw_url, basic_auth, headers, body, false)
            .await?;
        Ok(resp)
    }

    /// Sends an HTTP request and follows safe **same-origin** redirects
    /// (`301`/`302`/`303`/`307`/`308`) up to [`MAX_SAFE_REDIRECTS`] hops, strictly enforcing:
    /// - Exact same host and port (or default-port HTTP -> HTTPS upgrade on the same host),
    /// - No cross-host credential or header forwarding,
    /// - No HTTPS -> HTTP downgrades,
    /// - No embedded credentials in `Location`,
    /// - Method/body preservation for `307`/`308` (`POST` -> `GET` on `301`/`302`/`303`),
    /// - Full sanitized audit logging of every hop in `network_log` (with claim tokens redacted).
    #[allow(clippy::too_many_arguments)]
    pub async fn execute_with_safe_redirects(
        &self,
        purpose: NetworkPurpose,
        mut method: Method,
        raw_url: &str,
        basic_auth: Option<(&str, Option<&str>)>,
        headers: Option<HeaderMap>,
        mut body: Option<String>,
    ) -> Result<AuditedHttpResponse, ConnectorError> {
        let mut current_url = url::Url::parse(raw_url)?;
        let origin_url = current_url.clone();
        let mut total_duration_ms: u64 = 0;

        for hop in 0..=MAX_SAFE_REDIRECTS {
            let (mut resp, raw_location) = self
                .execute_once(
                    purpose,
                    method.clone(),
                    current_url.as_str(),
                    basic_auth,
                    headers.clone(),
                    body.clone(),
                    true,
                )
                .await?;
            total_duration_ms = total_duration_ms.saturating_add(resp.duration_ms);
            resp.duration_ms = total_duration_ms;

            if !matches!(resp.status, 301 | 302 | 303 | 307 | 308) {
                return Ok(resp);
            }

            let Some(loc_header) = raw_location else {
                return Ok(resp);
            };
            if hop == MAX_SAFE_REDIRECTS {
                return Err(ConnectorError::UpstreamStatus {
                    status: resp.status,
                    message: format!(
                        "too many redirects (max {MAX_SAFE_REDIRECTS}) while contacting {}",
                        origin_url.host_str().unwrap_or("upstream")
                    ),
                });
            }

            let next_url = match current_url.join(loc_header.trim()) {
                Ok(u) => u,
                Err(_) => return Ok(resp),
            };

            if !is_safe_same_origin_redirect(&origin_url, &current_url, &next_url) {
                let safe_target = sanitize_url_for_log(&next_url);
                self.record_audit(RecordNetworkRequest {
                    purpose,
                    provider_id: self.provider_id.clone(),
                    method: method.as_str().to_string(),
                    raw_url: safe_target.clone(),
                    status_code: Some(i32::from(resp.status)),
                    bytes_sent: 0,
                    bytes_received: 0,
                    duration_ms: 0,
                    blocked: true,
                    error: Some(format!(
                        "redirect HTTP {} blocked by same-origin policy -> {}",
                        resp.status, safe_target
                    )),
                });
                return Ok(resp);
            }

            // Preserve HTTP method and body for 307/308; per RFC 9110 switch POST -> GET for 301/302/303.
            if matches!(resp.status, 301..=303) && method == Method::POST {
                method = Method::GET;
                body = None;
            }
            current_url = next_url;
        }

        Err(ConnectorError::Http("redirect loop terminated unexpectedly".to_string()))
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute_once(
        &self,
        purpose: NetworkPurpose,
        method: Method,
        raw_url: &str,
        basic_auth: Option<(&str, Option<&str>)>,
        headers: Option<HeaderMap>,
        body: Option<String>,
        allow_safe_redirects: bool,
    ) -> Result<(AuditedHttpResponse, Option<String>), ConnectorError> {
        let method_str = method.as_str().to_string();
        let bytes_sent = body.as_ref().map_or(0, |b| b.len() as i64);
        let audit_url = url::Url::parse(raw_url)
            .map(|u| sanitize_url_for_log(&u))
            .unwrap_or_else(|_| raw_url.to_string());

        if let Err(err) = check_outbound_allowed(raw_url, self.local_only_mode) {
            if matches!(err, PrivacyError::BlockedByLocalOnly { .. }) {
                self.record_audit(RecordNetworkRequest {
                    purpose,
                    provider_id: self.provider_id.clone(),
                    method: method_str,
                    raw_url: audit_url,
                    status_code: None,
                    bytes_sent: 0,
                    bytes_received: 0,
                    duration_ms: 0,
                    blocked: true,
                    error: Some(err.to_string()),
                });
            }
            return Err(ConnectorError::Privacy(err));
        }

        let start = Instant::now();
        let is_post = method == Method::POST;
        let mut req_builder = self.client.request(method, raw_url);
        if let Some((user, pass)) = basic_auth {
            req_builder = req_builder.basic_auth(user, pass);
        }
        if let Some(hdrs) = headers {
            req_builder = req_builder.headers(hdrs);
        }
        if let Some(payload) = body {
            req_builder = req_builder
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(payload);
        } else if is_post {
            // SimpleFIN and strict proxies expect explicit Content-Length: 0 on empty POSTs.
            req_builder = req_builder.header(reqwest::header::CONTENT_LENGTH, "0");
        }

        let response = match req_builder.send().await {
            Ok(resp) => resp,
            Err(err) => {
                let duration_ms = start.elapsed().as_millis() as i64;
                // Avoid leaking URL credentials or query params in error strings.
                let safe_err = sanitize_error_message(&err.to_string());
                self.record_audit(RecordNetworkRequest {
                    purpose,
                    provider_id: self.provider_id.clone(),
                    method: method_str,
                    raw_url: audit_url,
                    status_code: None,
                    bytes_sent,
                    bytes_received: 0,
                    duration_ms,
                    blocked: false,
                    error: Some(safe_err.clone()),
                });
                return Err(ConnectorError::Http(safe_err));
            }
        };

        let status = response.status().as_u16();
        let raw_location = response
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let sanitized_location = raw_location.as_deref().map(|loc| {
            url::Url::parse(raw_url)
                .ok()
                .and_then(|base| base.join(loc).ok())
                .map(|u| sanitize_url_for_log(&u))
                .unwrap_or_else(|| "(unparseable Location header)".to_string())
        });

        let text = match response.text().await {
            Ok(t) => t,
            Err(err) => {
                let duration_ms = start.elapsed().as_millis() as i64;
                let safe_err = sanitize_error_message(&err.to_string());
                self.record_audit(RecordNetworkRequest {
                    purpose,
                    provider_id: self.provider_id.clone(),
                    method: method_str,
                    raw_url: audit_url,
                    status_code: Some(i32::from(status)),
                    bytes_sent,
                    bytes_received: 0,
                    duration_ms,
                    blocked: false,
                    error: Some(safe_err.clone()),
                });
                return Err(ConnectorError::Http(safe_err));
            }
        };

        let duration_ms = start.elapsed().as_millis() as u64;
        let bytes_received = text.len() as i64;
        let audit_error = if (300..400).contains(&status) {
            if allow_safe_redirects {
                Some(match &sanitized_location {
                    Some(loc) => format!("redirect HTTP {status} -> {loc}"),
                    None => format!("redirect HTTP {status} (no Location header)"),
                })
            } else {
                Some(match &sanitized_location {
                    Some(loc) => format!("redirect HTTP {status} blocked (Policy::none) -> {loc}"),
                    None => format!("redirect HTTP {status} blocked (Policy::none)"),
                })
            }
        } else if status >= 400 {
            Some(format!("HTTP {status}"))
        } else {
            None
        };

        self.record_audit(RecordNetworkRequest {
            purpose,
            provider_id: self.provider_id.clone(),
            method: method_str,
            raw_url: audit_url,
            status_code: Some(i32::from(status)),
            bytes_sent,
            bytes_received,
            duration_ms: duration_ms as i64,
            blocked: false,
            error: audit_error,
        });

        Ok((
            AuditedHttpResponse {
                status,
                body: text,
                duration_ms,
                location: sanitized_location,
            },
            raw_location,
        ))
    }
}

fn redact_sensitive_path(path: &str) -> String {
    let mut out = Vec::new();
    let mut redact_next = false;
    for seg in path.split('/') {
        if redact_next && !seg.is_empty() {
            out.push("redacted");
            redact_next = false;
            continue;
        }
        out.push(seg);
        if seg.eq_ignore_ascii_case("claim") {
            redact_next = true;
        }
    }
    out.join("/")
}

fn sanitize_url_for_log(parsed: &url::Url) -> String {
    let mut clean = parsed.clone();
    let _ = clean.set_username("");
    let _ = clean.set_password(None);
    clean.set_query(None);
    clean.set_fragment(None);
    let redacted_path = redact_sensitive_path(clean.path());
    clean.set_path(&redacted_path);
    clean.to_string()
}

fn is_safe_same_origin_redirect(
    origin: &url::Url,
    current: &url::Url,
    target: &url::Url,
) -> bool {
    if !matches!(target.scheme(), "http" | "https") {
        return false;
    }
    // Never downgrade HTTPS to HTTP.
    if (origin.scheme() == "https" || current.scheme() == "https") && target.scheme() != "https" {
        return false;
    }
    // Never follow redirects that embed userinfo credentials in the Location URL.
    if !target.username().is_empty() || target.password().is_some() {
        return false;
    }

    let Some(orig_host) = origin.host_str().map(|h| h.trim_end_matches('.').to_ascii_lowercase()) else {
        return false;
    };
    let Some(target_host) = target.host_str().map(|h| h.trim_end_matches('.').to_ascii_lowercase()) else {
        return false;
    };

    // Strict same-origin policy: exact host match and either identical port or
    // default-port HTTP -> HTTPS upgrade on the exact same host.
    if target_host != orig_host {
        return false;
    }
    let same_port = target.port_or_known_default() == origin.port_or_known_default();
    let http_to_https_upgrade = origin.scheme() == "http"
        && target.scheme() == "https"
        && origin.port().is_none()
        && target.port().is_none();
    same_port || http_to_https_upgrade
}

/// Strips credentials, query strings, fragments, and sensitive path segments (like `/claim/<token>`)
/// from any URLs that might appear in transport errors.
fn sanitize_error_message(msg: &str) -> String {
    msg.split_whitespace()
        .map(|token| {
            let trimmed = token.trim_matches(|c: char| {
                matches!(c, '(' | ')' | '\'' | '"' | ':' | ',' | ';' | '[' | ']')
            });
            if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
                if let Ok(parsed) = url::Url::parse(trimmed) {
                    return sanitize_url_for_log(&parsed);
                }
                return "(redacted-url)".to_string();
            }
            token.to_string()
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// Parses a monetary string (e.g. `"-45.99"`, `"$1,234.50"`, `"(18.25)"`, `"+100"`)
/// into exact signed 64-bit integer cents without floating-point rounding errors.
pub fn parse_amount_to_cents(raw: &str) -> Result<i64, ConnectorError> {
    let s = raw.trim();
    if s.is_empty() {
        return Err(ConnectorError::Parse("empty amount string".to_string()));
    }

    let (negative, inner) = if s.starts_with('(') && s.ends_with(')') && s.len() >= 2 {
        (true, s[1..s.len() - 1].trim())
    } else if let Some(rest) = s.strip_prefix('-') {
        (true, rest.trim())
    } else if let Some(rest) = s.strip_prefix('+') {
        (false, rest.trim())
    } else {
        (false, s)
    };

    // Strip common currency symbols and thousands separators.
    let cleaned: String = inner
        .chars()
        .filter(|c| !matches!(c, '$' | '€' | '£' | ',' | ' '))
        .collect();

    // Handle trailing minus sign (e.g. "45.99-")
    let (negative, cleaned) = if let Some(rest) = cleaned.strip_suffix('-') {
        (!negative, rest.to_string())
    } else {
        (negative, cleaned)
    };

    if cleaned.is_empty() {
        return Err(ConnectorError::Parse(format!("invalid amount: '{raw}'")));
    }

    let mut parts = cleaned.split('.');
    let whole_str = parts.next().unwrap_or("");
    let frac_str = parts.next();
    if parts.next().is_some() {
        return Err(ConnectorError::Parse(format!(
            "multiple decimal points in amount: '{raw}'"
        )));
    }

    if !whole_str.bytes().all(|b| b.is_ascii_digit()) || !cleaned.bytes().any(|b| b.is_ascii_digit()) {
        return Err(ConnectorError::Parse("invalid amount".to_string()));
    }

    let whole: i64 = if whole_str.is_empty() {
        0
    } else {
        whole_str
            .parse::<i64>()
            .map_err(|_| ConnectorError::Parse(format!("invalid integer part in '{raw}'")))?
    };

    let frac_cents: i64 = match frac_str {
        None | Some("") => 0,
        Some(f) => {
            if !f.chars().all(|c| c.is_ascii_digit()) {
                return Err(ConnectorError::Parse(format!(
                    "invalid fractional part in '{raw}'"
                )));
            }
            let bytes = f.as_bytes();
            let d1 = i64::from(bytes[0] - b'0');
            let d2 = if bytes.len() >= 2 {
                i64::from(bytes[1] - b'0')
            } else {
                0
            };
            // Round half up if a 3rd digit >= 5 exists.
            let round = if bytes.len() >= 3 && bytes[2] >= b'5' {
                1
            } else {
                0
            };
            d1 * 10 + d2 + round
        }
    };

    let total = whole
        .checked_mul(100)
        .and_then(|v| v.checked_add(frac_cents))
        .ok_or_else(|| ConnectorError::Parse(format!("amount overflow: '{raw}'")))?;

    Ok(if negative { -total } else { total })
}

/// Parses common bank/CSV/OFX/QIF date formats into ISO-8601 `YYYY-MM-DD`.
pub fn parse_flexible_date(raw: &str) -> Result<String, ConnectorError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ConnectorError::Parse("empty date".to_string()));
    }

    // Handle OFX compact date `YYYYMMDD...` (8+ leading digits)
    if trimmed.len() >= 8 && trimmed.as_bytes()[..8].iter().all(|b| b.is_ascii_digit()) {
        if let Ok(d) = NaiveDate::parse_from_str(&trimmed[..8], "%Y%m%d") {
            return Ok(d.format("%Y-%m-%d").to_string());
        }
    }

    // Strip RFC3339 / ISO timestamp suffix if present (e.g. `2026-11-15T12:00:00Z`)
    if trimmed.len() >= 10 && trimmed.is_char_boundary(10) && trimmed.as_bytes()[4] == b'-' && trimmed.as_bytes()[7] == b'-' {
        if let Ok(d) = NaiveDate::parse_from_str(&trimmed[..10], "%Y-%m-%d") {
            return Ok(d.format("%Y-%m-%d").to_string());
        }
    }

    // Normalize QIF apostrophe year separator (`11/15'26` or `11/15'2026`)
    let normalized = trimmed.replace('\'', "/");

    let four_digit_formats = [
        "%Y-%m-%d",
        "%m/%d/%Y",
        "%m-%d-%Y",
        "%Y/%m/%d",
        "%b %d, %Y",
        "%d %b %Y",
    ];
    for fmt in four_digit_formats {
        if let Ok(d) = NaiveDate::parse_from_str(&normalized, fmt) {
            if chrono::Datelike::year(&d) >= 1000 {
                return Ok(d.format("%Y-%m-%d").to_string());
            }
        }
    }

    let two_digit_formats = ["%m/%d/%y", "%m-%d-%y"];
    for fmt in two_digit_formats {
        if let Ok(d) = NaiveDate::parse_from_str(&normalized, fmt) {
            return Ok(d.format("%Y-%m-%d").to_string());
        }
    }

    Err(ConnectorError::Parse(format!(
        "unrecognized date format: '{raw}'"
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use hearth_core::db::MasterKey;
    use hearth_core::privacy::NetworkLogFilter;
    use hearth_core::types::PrivacyScope;

    #[test]
    fn parses_exact_cents_without_float_drift() {
        assert_eq!(parse_amount_to_cents("-45.99").unwrap(), -4599);
        assert_eq!(parse_amount_to_cents("+$1,234.56").unwrap(), 123_456);
        assert_eq!(parse_amount_to_cents("(18.25)").unwrap(), -1825);
        assert_eq!(parse_amount_to_cents("100").unwrap(), 10_000);
        assert_eq!(parse_amount_to_cents("0.1").unwrap(), 10);
        assert_eq!(parse_amount_to_cents("45.99-").unwrap(), -4599);
        assert_eq!(parse_amount_to_cents("19.995").unwrap(), 2000);
        assert!(parse_amount_to_cents("").is_err());
        assert!(parse_amount_to_cents("abc").is_err());
    }

    #[test]
    fn parses_flexible_dates() {
        assert_eq!(parse_flexible_date("2026-11-15").unwrap(), "2026-11-15");
        assert_eq!(parse_flexible_date("11/15/2026").unwrap(), "2026-11-15");
        assert_eq!(parse_flexible_date("11/15/26").unwrap(), "2026-11-15");
        assert_eq!(parse_flexible_date("11/15'26").unwrap(), "2026-11-15");
        assert_eq!(
            parse_flexible_date("20261115120000[-5:EST]").unwrap(),
            "2026-11-15"
        );
        assert_eq!(
            parse_flexible_date("2026-11-15T18:30:00Z").unwrap(),
            "2026-11-15"
        );
    }

    #[test]
    fn sanitize_error_message_redacts_claim_tokens_and_credentials() {
        let raw = "error sending request for url (https://user:pass@beta-bridge.simplefin.org/simplefin/claim/SECRET_TOKEN_123?foo=bar): connection reset";
        let sanitized = sanitize_error_message(raw);
        assert!(sanitized.contains("https://beta-bridge.simplefin.org/simplefin/claim/redacted"));
        assert!(!sanitized.contains("SECRET_TOKEN_123"));
        assert!(!sanitized.contains("user"));
        assert!(!sanitized.contains("pass"));
        assert!(!sanitized.contains("foo=bar"));
    }

    #[tokio::test]
    async fn audited_http_client_blocks_external_in_local_only_mode_and_logs() {
        let db = Arc::new(Mutex::new(
            Database::open_in_memory(&MasterKey::from_bytes([0x11; 32])).unwrap(),
        ));
        let client =
            AuditedHttpClient::new("test-connector", true, Some(Arc::clone(&db))).unwrap();

        let err = client
            .execute(
                NetworkPurpose::BankSync,
                Method::GET,
                "https://user:secretpass@beta-bridge.simplefin.org/simplefin/accounts?token=LEAK",
                None,
                None,
                None,
            )
            .await
            .expect_err("external host must be blocked in local_only_mode");

        assert!(matches!(
            err,
            ConnectorError::Privacy(PrivacyError::BlockedByLocalOnly { .. })
        ));

        let guard = db.lock().unwrap();
        let logs = NetworkLogger::list(guard.conn(), &NetworkLogFilter::default()).unwrap();
        assert_eq!(logs.len(), 1);
        assert_eq!(logs[0].privacy_scope, PrivacyScope::Blocked);
        assert_eq!(logs[0].host, "beta-bridge.simplefin.org");
        assert_eq!(logs[0].path, "/simplefin/accounts");
        assert!(!logs[0].path.contains("LEAK"));
        assert!(!logs[0].host.contains("secretpass"));
    }
}
