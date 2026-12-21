//! Envelope-encrypted credential vault (`SecretStore`).
//!
//! Uses HKDF-SHA256 to derive a dedicated 256-bit vault subkey from the `MasterKey`,
//! then encrypts each secret with `XChaCha20-Poly1305` using a fresh 24-byte random
//! nonce and binding the secret key name as Additional Authenticated Data (AAD).

use crate::db::{Database, MasterKey};
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use chrono::Utc;
use hkdf::Hkdf;
use rand::rngs::OsRng;
use rand::RngCore;
use rusqlite::OptionalExtension;
use sha2::Sha256;
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, RwLock};
use thiserror::Error;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

const VAULT_HKDF_INFO: &[u8] = b"hearth-money-vault-v1";
/// Legacy HKDF info used in v0.1.0 before the Hearth Money rename; kept as a
/// read-only decryption fallback so existing SQLCipher vaults remain readable.
const LEGACY_VAULT_HKDF_INFO: &[u8] = b"hearth-finance-vault-v1";
const XCHACHA_NONCE_LEN: usize = 24;

#[derive(Debug, Error)]
pub enum VaultError {
    #[error("vault encryption failed")]
    Encrypt,
    #[error("vault decryption failed (corrupted ciphertext or wrong key)")]
    Decrypt,
    #[error("invalid nonce length in vault")]
    InvalidNonce,
    #[error("key derivation failed")]
    Kdf,
    #[error("database error: {0}")]
    Database(#[from] rusqlite::Error),
    #[error("lock poisoned")]
    LockPoisoned,
    #[error("secret key must not be empty")]
    EmptyKey,
}

/// Abstract secret storage used by connectors, AI providers, and server routes.
pub trait SecretStore: Send + Sync {
    fn get(&self, key: &str) -> Result<Option<Zeroizing<String>>, VaultError>;
    fn set(&self, key: &str, value: &str) -> Result<(), VaultError>;
    fn delete(&self, key: &str) -> Result<bool, VaultError>;
    fn list_keys(&self) -> Result<Vec<String>, VaultError>;
}

#[derive(Zeroize, ZeroizeOnDrop)]
struct VaultSubkey([u8; 32]);

impl VaultSubkey {
    fn derive_with_info(master_key: &MasterKey, info: &[u8]) -> Result<Self, VaultError> {
        let hk = Hkdf::<Sha256>::new(None, master_key.as_bytes());
        let mut okm = [0u8; 32];
        hk.expand(info, &mut okm).map_err(|_| VaultError::Kdf)?;
        Ok(Self(okm))
    }

    fn derive_from(master_key: &MasterKey) -> Result<Self, VaultError> {
        Self::derive_with_info(master_key, VAULT_HKDF_INFO)
    }

    fn derive_legacy_from(master_key: &MasterKey) -> Result<Self, VaultError> {
        Self::derive_with_info(master_key, LEGACY_VAULT_HKDF_INFO)
    }
}

/// Envelope-encrypted secret vault backed by the `secrets` table in SQLCipher.
pub struct EncryptedSqlVault {
    db: Arc<Mutex<Database>>,
    subkey: VaultSubkey,
    legacy_subkey: VaultSubkey,
}

impl EncryptedSqlVault {
    pub fn new(db: Arc<Mutex<Database>>, master_key: &MasterKey) -> Result<Self, VaultError> {
        let subkey = VaultSubkey::derive_from(master_key)?;
        let legacy_subkey = VaultSubkey::derive_legacy_from(master_key)?;
        Ok(Self {
            db,
            subkey,
            legacy_subkey,
        })
    }

    fn cipher(&self) -> XChaCha20Poly1305 {
        XChaCha20Poly1305::new((&self.subkey.0).into())
    }

    fn legacy_cipher(&self) -> XChaCha20Poly1305 {
        XChaCha20Poly1305::new((&self.legacy_subkey.0).into())
    }

    /// Encrypts and upserts a secret inside an existing SQLite transaction so callers can
    /// atomically pair credential writes with connection/entity mutations.
    pub fn set_in_tx(
        &self,
        tx: &rusqlite::Transaction<'_>,
        key: &str,
        value: &str,
    ) -> Result<(), VaultError> {
        if key.is_empty() {
            return Err(VaultError::EmptyKey);
        }
        let mut nonce_bytes = [0u8; XCHACHA_NONCE_LEN];
        OsRng.fill_bytes(&mut nonce_bytes);
        let nonce = XNonce::from_slice(&nonce_bytes);

        let ciphertext = self
            .cipher()
            .encrypt(
                nonce,
                Payload {
                    msg: value.as_bytes(),
                    aad: key.as_bytes(),
                },
            )
            .map_err(|_| VaultError::Encrypt)?;

        let now = Utc::now().to_rfc3339();
        tx.execute(
            "INSERT INTO secrets (key, nonce, ciphertext, updated_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(key) DO UPDATE SET
               nonce = excluded.nonce,
               ciphertext = excluded.ciphertext,
               updated_at = excluded.updated_at",
            rusqlite::params![key, nonce_bytes.as_slice(), ciphertext, now],
        )?;
        Ok(())
    }
}

impl SecretStore for EncryptedSqlVault {
    fn get(&self, key: &str) -> Result<Option<Zeroizing<String>>, VaultError> {
        if key.is_empty() {
            return Err(VaultError::EmptyKey);
        }
        let db = self.db.lock().map_err(|_| VaultError::LockPoisoned)?;
        let row: Option<(Vec<u8>, Vec<u8>)> = db
            .conn()
            .query_row(
                "SELECT nonce, ciphertext FROM secrets WHERE key = ?1",
                [key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;

        let Some((nonce_bytes, ciphertext)) = row else {
            return Ok(None);
        };

        if nonce_bytes.len() != XCHACHA_NONCE_LEN {
            return Err(VaultError::InvalidNonce);
        }
        let nonce = XNonce::from_slice(&nonce_bytes);
        let plaintext = self
            .cipher()
            .decrypt(
                nonce,
                Payload {
                    msg: &ciphertext,
                    aad: key.as_bytes(),
                },
            )
            .or_else(|_| {
                self.legacy_cipher().decrypt(
                    nonce,
                    Payload {
                        msg: &ciphertext,
                        aad: key.as_bytes(),
                    },
                )
            })
            .map_err(|_| VaultError::Decrypt)?;

        let s = String::from_utf8(plaintext).map_err(|_| VaultError::Decrypt)?;
        Ok(Some(Zeroizing::new(s)))
    }

    fn set(&self, key: &str, value: &str) -> Result<(), VaultError> {
        if key.is_empty() {
            return Err(VaultError::EmptyKey);
        }
        let mut nonce_bytes = [0u8; XCHACHA_NONCE_LEN];
        OsRng.fill_bytes(&mut nonce_bytes);
        let nonce = XNonce::from_slice(&nonce_bytes);

        let ciphertext = self
            .cipher()
            .encrypt(
                nonce,
                Payload {
                    msg: value.as_bytes(),
                    aad: key.as_bytes(),
                },
            )
            .map_err(|_| VaultError::Encrypt)?;

        let now = Utc::now().to_rfc3339();
        let db = self.db.lock().map_err(|_| VaultError::LockPoisoned)?;
        db.conn().execute(
            "INSERT INTO secrets (key, nonce, ciphertext, updated_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(key) DO UPDATE SET
               nonce = excluded.nonce,
               ciphertext = excluded.ciphertext,
               updated_at = excluded.updated_at",
            rusqlite::params![key, nonce_bytes.as_slice(), ciphertext, now],
        )?;
        Ok(())
    }

    fn delete(&self, key: &str) -> Result<bool, VaultError> {
        if key.is_empty() {
            return Err(VaultError::EmptyKey);
        }
        let db = self.db.lock().map_err(|_| VaultError::LockPoisoned)?;
        let affected = db
            .conn()
            .execute("DELETE FROM secrets WHERE key = ?1", [key])?;
        Ok(affected > 0)
    }

    fn list_keys(&self) -> Result<Vec<String>, VaultError> {
        let db = self.db.lock().map_err(|_| VaultError::LockPoisoned)?;
        let mut stmt = db
            .conn()
            .prepare("SELECT key FROM secrets ORDER BY key ASC")?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }
}

/// Thread-safe in-memory `SecretStore` for unit tests and local mocks.
#[derive(Default)]
pub struct InMemorySecretStore {
    entries: RwLock<BTreeMap<String, Zeroizing<String>>>,
}

impl InMemorySecretStore {
    pub fn new() -> Self {
        Self::default()
    }
}

impl SecretStore for InMemorySecretStore {
    fn get(&self, key: &str) -> Result<Option<Zeroizing<String>>, VaultError> {
        if key.is_empty() {
            return Err(VaultError::EmptyKey);
        }
        let guard = self.entries.read().map_err(|_| VaultError::LockPoisoned)?;
        Ok(guard.get(key).cloned())
    }

    fn set(&self, key: &str, value: &str) -> Result<(), VaultError> {
        if key.is_empty() {
            return Err(VaultError::EmptyKey);
        }
        let mut guard = self.entries.write().map_err(|_| VaultError::LockPoisoned)?;
        guard.insert(key.to_string(), Zeroizing::new(value.to_string()));
        Ok(())
    }

    fn delete(&self, key: &str) -> Result<bool, VaultError> {
        if key.is_empty() {
            return Err(VaultError::EmptyKey);
        }
        let mut guard = self.entries.write().map_err(|_| VaultError::LockPoisoned)?;
        Ok(guard.remove(key).is_some())
    }

    fn list_keys(&self) -> Result<Vec<String>, VaultError> {
        let guard = self.entries.read().map_err(|_| VaultError::LockPoisoned)?;
        Ok(guard.keys().cloned().collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encrypted_sql_vault_roundtrip_and_aad_binding() {
        let master = MasterKey::from_bytes([0xAB; 32]);
        let db = Arc::new(Mutex::new(
            Database::open_in_memory(&master).expect("open memory db"),
        ));
        let vault = EncryptedSqlVault::new(Arc::clone(&db), &master).expect("create vault");

        let secret_val = "https://user:supersecret@bridge.simplefin.org/simplefin";
        vault
            .set("connector.simplefin.1", secret_val)
            .expect("set secret");

        // Verify ciphertext stored in DB is not plaintext.
        {
            let guard = db.lock().unwrap();
            let raw_ct: Vec<u8> = guard
                .conn()
                .query_row(
                    "SELECT ciphertext FROM secrets WHERE key = 'connector.simplefin.1'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert!(!raw_ct
                .windows(b"supersecret".len())
                .any(|w| w == b"supersecret"));
        }

        let fetched = vault
            .get("connector.simplefin.1")
            .expect("get secret")
            .expect("secret exists");
        assert_eq!(fetched.as_str(), secret_val);
        assert_eq!(
            vault.list_keys().unwrap(),
            vec!["connector.simplefin.1".to_string()]
        );

        // Swapping ciphertext to another key name must fail AAD verification.
        {
            let guard = db.lock().unwrap();
            guard
                .conn()
                .execute(
                    "UPDATE secrets SET key = 'connector.simplefin.2' WHERE key = 'connector.simplefin.1'",
                    [],
                )
                .unwrap();
        }
        let err = vault
            .get("connector.simplefin.2")
            .expect_err("AAD mismatch must fail decryption");
        assert!(matches!(err, VaultError::Decrypt));

        // Delete works.
        assert!(vault.delete("connector.simplefin.2").unwrap());
        assert!(vault.get("connector.simplefin.2").unwrap().is_none());
    }

    #[test]
    fn encrypted_sql_vault_decrypts_legacy_v01_secrets() {
        let master = MasterKey::from_bytes([0xCD; 32]);
        let db = Arc::new(Mutex::new(
            Database::open_in_memory(&master).expect("open memory db"),
        ));
        let vault = EncryptedSqlVault::new(Arc::clone(&db), &master).expect("create vault");

        // Encrypt a row using the legacy v0.1.0 HKDF info string.
        let mut nonce_bytes = [0u8; XCHACHA_NONCE_LEN];
        OsRng.fill_bytes(&mut nonce_bytes);
        let legacy_ct = vault
            .legacy_cipher()
            .encrypt(
                XNonce::from_slice(&nonce_bytes),
                Payload {
                    msg: b"legacy-token-value",
                    aad: b"connector.legacy.token",
                },
            )
            .expect("encrypt legacy");

        {
            let guard = db.lock().unwrap();
            guard
                .conn()
                .execute(
                    "INSERT INTO secrets (key, nonce, ciphertext, updated_at) VALUES (?1, ?2, ?3, ?4)",
                    rusqlite::params![
                        "connector.legacy.token",
                        nonce_bytes.as_slice(),
                        legacy_ct,
                        Utc::now().to_rfc3339(),
                    ],
                )
                .unwrap();
        }

        let decrypted = vault
            .get("connector.legacy.token")
            .expect("decrypt legacy secret")
            .expect("secret exists");
        assert_eq!(decrypted.as_str(), "legacy-token-value");
    }

    #[test]
    fn in_memory_secret_store_roundtrip() {
        let store = InMemorySecretStore::new();
        store.set("ai.openai", "sk-test-123").unwrap();
        assert_eq!(
            store.get("ai.openai").unwrap().unwrap().as_str(),
            "sk-test-123"
        );
        assert_eq!(store.list_keys().unwrap(), vec!["ai.openai".to_string()]);
        assert!(store.delete("ai.openai").unwrap());
        assert!(store.get("ai.openai").unwrap().is_none());
    }
}
