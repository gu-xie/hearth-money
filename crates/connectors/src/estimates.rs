//! Opt-in, read-only asset lookups. No connection sync, imports, or scheduled
//! tasks use these APIs. Provider credentials and identifiers are never paths.
use crate::AuditedHttpClient;
use hearth_core::{AssetKind, NetworkPurpose};
use reqwest::{
    header::{HeaderMap, HeaderValue, AUTHORIZATION},
    Method,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

pub const MAX_CENTS: i64 = 9_007_199_254_740_991;
const NO_VALUE: &str =
    "No matching estimate was returned. Check the identifier or enter a value manually.";
const UNAVAILABLE: &str =
    "The valuation service is unavailable. Try again later or enter a value manually.";

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    Zillow,
    Vinaudit,
}

impl Provider {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Zillow => "zillow",
            Self::Vinaudit => "vinaudit",
        }
    }

    pub fn for_kind(kind: AssetKind) -> Option<Self> {
        match kind {
            AssetKind::RealEstate => Some(Self::Zillow),
            AssetKind::Vehicle => Some(Self::Vinaudit),
            _ => None,
        }
    }

    pub fn normalize(self, value: &str) -> Result<String, &'static str> {
        let value = value.trim();
        match self {
            Self::Zillow => {
                let valid = value.len() <= 18
                    && !value.starts_with('0')
                    && !value.is_empty()
                    && value.bytes().all(|b| b.is_ascii_digit());
                if !valid {
                    return Err("Enter the numeric Zillow property ID (ZPID).");
                }
                Ok(value.to_owned())
            }
            Self::Vinaudit => {
                let vin = value.to_ascii_uppercase();
                if vin.len() != 17
                    || !vin
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() && !matches!(b, b'I' | b'O' | b'Q'))
                {
                    return Err("Enter the 17-character VIN without I, O or Q.");
                }
                Ok(vin)
            }
        }
    }

    pub async fn lookup(
        self,
        client: &AuditedHttpClient,
        key: &str,
        reference: &str,
    ) -> Result<i64, &'static str> {
        let endpoint = match self {
            Self::Zillow => "https://api.bridgedataoutput.com/api/v2/zestimates_v2/zestimates",
            Self::Vinaudit => "https://marketvalue.vinaudit.com/v2/marketvalue",
        };
        self.fetch(client, endpoint, key, reference).await
    }

    async fn fetch(
        self,
        client: &AuditedHttpClient,
        endpoint: &str,
        key: &str,
        reference: &str,
    ) -> Result<i64, &'static str> {
        let reference = self.normalize(reference)?;
        let mut url = Url::parse(endpoint).map_err(|_| UNAVAILABLE)?;
        let mut headers = HeaderMap::new();
        match self {
            Self::Zillow => {
                let mut token = HeaderValue::from_str(&format!("Bearer {key}"))
                    .map_err(|_| "Check your Bridge access token.")?;
                token.set_sensitive(true);
                headers.insert(AUTHORIZATION, token);
                url.query_pairs_mut().append_pair("zpid.in", &reference);
            }
            Self::Vinaudit => {
                url.query_pairs_mut()
                    .append_pair("key", key)
                    .append_pair("format", "json")
                    .append_pair("vin", &reference);
            }
        }
        // Use the audited financial sync channel. Do not follow redirects or
        // propagate a provider error/body that might echo the VIN or key.
        let response = client
            .execute(
                NetworkPurpose::BankSync,
                Method::GET,
                url.as_str(),
                None,
                Some(headers),
                None,
            )
            .await
            .map_err(|_| UNAVAILABLE)?;
        match response.status {
            200 => (),
            401 | 403 => return Err("Check your API access and permissions for this service."),
            404 => return Err(NO_VALUE),
            429 => {
                return Err(
                    "The service's request limit was reached. Try later or enter a value manually.",
                )
            }
            _ => return Err(UNAVAILABLE),
        }
        let data: Value = serde_json::from_str(&response.body).map_err(|_| NO_VALUE)?;
        self.parse(&data, &reference)
    }

    fn parse(self, data: &Value, reference: &str) -> Result<i64, &'static str> {
        if data["success"] == false || data["error"].is_object() || data["error"].is_string() {
            return Err(NO_VALUE);
        }
        let amount = match self {
            Self::Zillow => {
                let [record] = data["bundle"].as_array().ok_or(NO_VALUE)?.as_slice() else {
                    return Err(NO_VALUE);
                };
                let zpid = &record["zpid"];
                if zpid.as_str() != Some(reference)
                    && zpid.as_u64().map(|n| n.to_string()).as_deref() != Some(reference)
                {
                    return Err(NO_VALUE);
                }
                &record["zestimate"]
            }
            Self::Vinaudit => {
                if data["success"] != true || data["vin"].as_str() != Some(reference) {
                    return Err(NO_VALUE);
                }
                &data["mean"]
            }
        };
        let usd = amount
            .as_f64()
            .or_else(|| amount.as_str()?.parse::<f64>().ok())
            .ok_or(NO_VALUE)?;
        let cents = (usd * 100.).round();
        if !(1.0..=MAX_CENTS as f64).contains(&cents) {
            return Err(NO_VALUE);
        }
        Ok(cents as i64)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hearth_core::{Database, MasterKey};
    use serde_json::json;
    use std::sync::{Arc, Mutex};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    const VIN: &str = "TESTCAR0000000000";
    const ZPID: &str = "5678";

    #[tokio::test]
    async fn local_providers_receive_only_their_identifier_and_audit_contains_no_secrets() {
        let db = Arc::new(Mutex::new(
            Database::open_in_memory(&MasterKey::from_bytes([42; 32])).unwrap(),
        ));
        for provider in [Provider::Zillow, Provider::Vinaudit] {
            let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let endpoint = format!("http://{}/estimate", server.local_addr().unwrap());
            let task = tokio::spawn(async move {
                let (mut socket, _) = server.accept().await.unwrap();
                let mut input = Vec::new();
                while !input.ends_with(b"\r\n\r\n") {
                    input.push(socket.read_u8().await.unwrap());
                    assert!(input.len() < 4096);
                }
                let raw = String::from_utf8(input).unwrap();
                let reply = match provider {
                    Provider::Zillow => {
                        assert!(raw.starts_with("GET /estimate?zpid.in=5678 HTTP/"));
                        assert!(raw
                            .to_ascii_lowercase()
                            .contains("authorization: bearer fixture"));
                        json!({"bundle":[{"zpid":5678,"zestimate":419502}]})
                    }
                    Provider::Vinaudit => {
                        assert!(raw.starts_with(&format!(
                            "GET /estimate?key=fixture&format=json&vin={VIN} HTTP/"
                        )));
                        assert!(!raw.to_ascii_lowercase().contains("authorization:"));
                        json!({"success":true,"vin":VIN,"mean":10700.59})
                    }
                }
                .to_string();
                socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",reply.len()).as_bytes()).await.unwrap();
            });
            let client =
                AuditedHttpClient::new(provider.as_str(), false, Some(db.clone())).unwrap();
            let (reference, expected) = if provider == Provider::Zillow {
                (ZPID, 41_950_200)
            } else {
                (VIN, 1_070_059)
            };
            let result = provider
                .fetch(&client, &endpoint, "fixture", reference)
                .await;
            task.await.unwrap();
            assert_eq!(result, Ok(expected));
            let log: (String, Option<String>) = db
                .lock()
                .unwrap()
                .conn()
                .query_row(
                    "SELECT path,error FROM network_log WHERE provider_id=?1",
                    [provider.as_str()],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap();
            assert_eq!(log, ("/estimate".to_string(), None));
        }
    }

    #[test]
    fn rejects_ambiguous_unusable_and_mismatched_quotes() {
        for payload in [
            json!({"bundle":[]}),
            json!({"bundle":[{"zpid":5678,"zestimate":42},{"zpid":5678,"zestimate":43}]}),
            json!({"bundle":[{"zpid":42,"zestimate":100}]}),
            json!({"bundle":[{"zpid":5678,"rentZestimate":100}]}),
            json!({"bundle":[{"zpid":5678,"zestimate":"NaN"}]}),
            json!({"bundle":[{"zpid":5678,"zestimate":-1}]}),
        ] {
            assert_eq!(Provider::Zillow.parse(&payload, ZPID), Err(NO_VALUE));
        }
        for payload in [
            json!({"success":false,"vin":VIN,"mean":44}),
            json!({"success":true,"vin":"another","mean":44}),
            json!({"success":true,"vin":VIN,"mean":0}),
        ] {
            assert_eq!(Provider::Vinaudit.parse(&payload, VIN), Err(NO_VALUE));
        }
        assert!(Provider::Zillow
            .normalize("https://unrelated.invalid")
            .is_err());
        assert!(Provider::Vinaudit.normalize("INVALIDV1N0000000").is_err());
        assert_eq!(
            Provider::Vinaudit.normalize(&VIN.to_lowercase()).unwrap(),
            VIN
        );
    }
}
