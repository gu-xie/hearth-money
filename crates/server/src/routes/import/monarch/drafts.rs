//! Opt-in checkpoints live in the user's SQLCipher vault. A draft is never
//! authority to import. Resume goes through the ordinary live preview and
//! commit checks both the reviewed revision and the checkpoint version.
use super::*;
use axum::extract::Path;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, value::RawValue, Value};
use std::sync::Arc;
use uuid::Uuid;

const MAX_USER_DRAFTS: i64 = 25;
const MAX_USER_DRAFT_BYTES: i64 = 64 * 1024 * 1024;
const MAX_HYDRATED_BYTES: usize = 24 * 1024 * 1024;
const MAX_SOURCE_CACHE_ENTRIES: usize = 4;

pub(super) fn router() -> Router<AppState> {
    Router::new()
        .route("/import/monarch/history", get(list).post(checkpoint))
        .route("/import/monarch/history/{id}", get(open))
        .route("/import/monarch/history/{id}/forget", post(forget))
        .route("/import/monarch/history/{id}/purge", post(purge))
        .layer(axum::middleware::map_response(|mut res: Response| async {
            res.headers_mut().insert(
                header::CACHE_CONTROL,
                axum::http::HeaderValue::from_static("no-store"),
            );
            res
        }))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(in crate::routes::import) struct Stamp {
    id: String,
    version: i64,
    #[serde(default)]
    source_token: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Step {
    Files,
    Accounts,
    Categories,
    Transactions,
    Review,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum ClearedField {
    InvertBalances,
    ClosedOn,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct AutoFillBadge {
    confidence: f64,
    #[serde(default, rename = "typeLabel", skip_serializing_if = "Option::is_none")]
    type_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    inverted: Option<bool>,
    #[serde(default, rename = "closedOn", skip_serializing_if = "Option::is_none")]
    closed_on: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct AutoFillTypeOwner {
    #[serde(default, rename = "beforeType", skip_serializing_if = "Option::is_none")]
    before_type: Option<AccountType>,
    #[serde(default, rename = "beforeAsset", skip_serializing_if = "Option::is_none")]
    before_asset: Option<AssetKind>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct AutoFillBoolOwner {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    before: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct AutoFillDateOwner {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    before: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct AutoFillFields {
    #[serde(default, rename = "type", skip_serializing_if = "Option::is_none")]
    account_type: Option<AutoFillTypeOwner>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    invert_balances: Option<AutoFillBoolOwner>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    closed_on: Option<AutoFillDateOwner>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct AutoFillEntry {
    badge: AutoFillBadge,
    #[serde(default)]
    fields: AutoFillFields,
    #[serde(default)]
    created_mapping: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct AutoMappedCategoryEntry {
    target: String,
    confidence: f64,
    kind: String,
    label: String,
}

#[derive(Serialize, Deserialize)]
struct Progress {
    step: Step,
    #[serde(default)]
    reviewed: BTreeMap<String, String>,
    #[serde(default)]
    automatic: Vec<String>,
    #[serde(default)]
    remaining: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    accounts_reviewed: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    accounts_total: Option<usize>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    auto_filled: BTreeMap<String, AutoFillEntry>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    cleared_fields: BTreeMap<String, Vec<ClearedField>>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    auto_mapped_categories: BTreeMap<String, AutoMappedCategoryEntry>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    cleared_categories: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    cleared_auto_tx_rows: Vec<usize>,
    #[serde(default)]
    revision: String,
    account: Option<String>,
    queue: Option<Queue>,
}

#[derive(Serialize, Deserialize)]
struct Queue {
    filter: String,
    account: String,
    search: String,
    row: Option<usize>,
}

#[derive(Deserialize)]
struct Checkpoint {
    draft: Option<Stamp>,
    input: MigrationInput,
    progress: Progress,
}

fn changed() -> ApiError {
    ApiError::conflict("This saved import changed in another session. Reopen the latest version or save your work as a copy.")
}

#[derive(Serialize)]
struct ImportHistoryItem {
    id: String,
    version: i64,
    name: String,
    file_count: i64,
    updated_at: String,
    saved: bool,
    step: Option<String>,
    remaining: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    accounts_reviewed: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    accounts_total: Option<usize>,
    summary: Option<Value>,
}

async fn list(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> ApiResult<Json<Vec<ImportHistoryItem>>> {
    let db = state.lock_db()?;
    // Never fetch CSV content or row-level choices just to render the list.
    let mut stmt = db.conn().prepare(
        "SELECT id, version, name, file_count, updated_at, choices_json IS NOT NULL,
                json_extract(progress_json, '$.step'), json_extract(progress_json, '$.remaining'),
                json_extract(progress_json, '$.accounts_reviewed'),
                json_extract(progress_json, '$.accounts_total'),
                summary_json
         FROM monarch_imports WHERE user_id=?1 ORDER BY updated_at DESC, id"
    )?;
    let rows = stmt
        .query_map([user.id], |row| {
            let summary = row.get::<_, Option<String>>(10)?;
            Ok(ImportHistoryItem {
                id: row.get(0)?,
                version: row.get(1)?,
                name: row.get(2)?,
                file_count: row.get(3)?,
                updated_at: row.get(4)?,
                saved: row.get(5)?,
                step: row.get(6)?,
                remaining: row.get(7)?,
                accounts_reviewed: row
                    .get::<_, Option<i64>>(8)?
                    .and_then(|v| usize::try_from(v).ok()),
                accounts_total: row
                    .get::<_, Option<i64>>(9)?
                    .and_then(|v| usize::try_from(v).ok()),
                summary: summary.and_then(|s| serde_json::from_str::<Value>(&s).ok()),
            })
        })?
        .collect::<Result<_, _>>()?;
    Ok(Json(rows))
}

async fn open(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult<Response> {
    tokio::task::spawn_blocking(move || {
        let (draft, files, choices, progress, completed) = state
            .lock_db()?
            .conn()
            .query_row(
                "SELECT version, files_json, choices_json, progress_json, summary_json IS NOT NULL, source_token
                 FROM monarch_imports i JOIN monarch_import_files f ON f.import_id=i.id WHERE id=?1 AND user_id=?2",
                params![id, user.id],
                |r| Ok((Stamp {id:id.clone(),version:r.get(0)?,source_token:r.get(5)?},
                     r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?,r.get::<_,bool>(4)?)),
            )
            .optional()?
            .ok_or_else(|| ApiError::not_found("These saved files are no longer available."))?;
        // Embed raw JSON strings directly to avoid DOM round-tripping large files_json payloads.
        let mut input: BTreeMap<String, Box<RawValue>> = serde_json::from_str(&choices)?;
        let raw_files = RawValue::from_string(files)?;
        input.insert("files".to_string(), raw_files);
        let raw_progress = RawValue::from_string(progress)?;
        #[derive(Serialize)]
        struct Opened<'a> {
            draft: Stamp,
            input: BTreeMap<String, Box<RawValue>>,
            progress: &'a RawValue,
            completed: bool,
        }
        let body = serde_json::to_vec(&Opened {
            draft,
            input,
            progress: &raw_progress,
            completed,
        })?;
        respond_json_or_gzip(body, &headers)
    })
    .await
    .map_err(|_| ApiError::internal("Could not open this saved import."))?
}

// A saved import can re-preview or commit thousands of rows by sending only its
// choices. A token belongs to this user and exactly one immutable version of the
// files; parsed sources are cached in a small bounded LRU so repeated previews
// skip DB blob reads and CSV re-parsing while always re-checking live ownership.
pub(super) fn hydrate_cached(
    state: &AppState,
    user: &str,
    input: &mut MigrationInput,
) -> ApiResult<Option<Arc<CachedSources>>> {
    let Some(token) = input.saved_source.take() else {
        return Ok(None);
    };
    if !input.files.is_empty() || input.attach.is_some() {
        return Err(changed());
    }
    let meta: Option<i64> = state
        .lock_db()?
        .conn()
        .query_row(
            "SELECT f.bytes FROM monarch_import_files f JOIN monarch_imports i ON i.id=f.import_id
             WHERE user_id=?1 AND source_token=?2 AND summary_json IS NULL",
            params![user, token],
            |r| r.get(0),
        )
        .optional()?;
    let Some(file_bytes) = meta else {
        return Err(changed());
    };
    let choices_bytes = serde_json::to_vec(&input)?.len();
    if (file_bytes.max(0) as usize).saturating_add(choices_bytes) > MAX_HYDRATED_BYTES {
        return Err(ApiError::bad_request(
            "This preview exceeds 24 MB. Split the export into smaller batches.",
        ));
    }
    let cache_key = (user.to_string(), token.clone());
    if let Ok(mut cache) = state.monarch_source_cache.lock() {
        if let Some(pos) = cache.iter().position(|(k, _)| *k == cache_key) {
            let entry = cache.remove(pos).expect("position valid");
            if let Ok(cached) = entry.1.clone().downcast::<CachedSources>() {
                cache.push_back(entry);
                return Ok(Some(cached));
            }
        }
    }
    let files_raw: String = state
        .lock_db()?
        .conn()
        .query_row(
            "SELECT files_json FROM monarch_import_files f JOIN monarch_imports i ON i.id=f.import_id
             WHERE user_id=?1 AND source_token=?2 AND summary_json IS NULL",
            params![user, token],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(changed)?;
    let files: Vec<SourceFile> = serde_json::from_str(&files_raw)?;
    let parsed = parse_source_files(&files)?;
    let digest = files_digest(&files)?;
    let cached = Arc::new(CachedSources {
        files,
        parsed,
        files_digest: digest,
    });
    if let Ok(mut cache) = state.monarch_source_cache.lock() {
        if cache.len() >= MAX_SOURCE_CACHE_ENTRIES {
            cache.pop_front();
        }
        cache.push_back((cache_key, cached.clone()));
    }
    Ok(Some(cached))
}

async fn checkpoint(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(mut req): Json<Checkpoint>,
) -> ApiResult<Json<Stamp>> {
    let files = std::mem::take(&mut req.input.files);
    if req.input.attach.is_some()
        || req.input.saved_source.is_some()
        || (req.draft.is_none() && files.is_empty())
    {
        return Err(ApiError::bad_request(
            "Choose files before saving an import.",
        ));
    }
    let choices = serde_json::to_string(&req.input)?;
    let progress = serde_json::to_string(&req.progress)?;
    let name = files
        .first()
        .map(|f| f.name.chars().take(180).collect::<String>());
    let encoded = (!files.is_empty())
        .then(|| serde_json::to_string(&files))
        .transpose()?;
    let now = Utc::now().to_rfc3339();
    let mut db = state.lock_db()?;
    let tx = db.conn_mut().transaction()?;
    let mut stamp = match req.draft {
        None => {
            let count: i64 = tx.query_row(
                "SELECT COUNT(*) FROM monarch_imports WHERE user_id=?1 AND choices_json IS NOT NULL",
                [&user.id],
                |r| r.get(0),
            )?;
            if count >= MAX_USER_DRAFTS {
                return Err(ApiError::bad_request(
                    "You have reached the limit of 25 saved imports. Remove an old draft to save another.",
                ));
            }
            let id = Uuid::new_v4().to_string();
            tx.execute(
                "INSERT INTO monarch_imports (id,user_id,version,updated_at,name,file_count,choices_json,progress_json)
                 VALUES (?1,?2,1,?3,?4,?5,?6,?7)",
                params![id, user.id, now, name, files.len(), choices, progress],
            )?;
            Stamp {
                id,
                version: 1,
                source_token: String::new(),
            }
        }
        Some(mut stamp) => {
            // A checkpoint with unchanged files only needs to transmit choices.
            let updated = tx.execute(
                "UPDATE monarch_imports SET version=version+1, updated_at=?4,
                 choices_json=?5, progress_json=?6,
                 name=coalesce(?7,name), file_count=CASE WHEN ?8=0 THEN file_count ELSE ?8 END
                 WHERE id=?1 AND user_id=?2 AND version=?3 AND summary_json IS NULL",
                params![
                    stamp.id,
                    user.id,
                    stamp.version,
                    now,
                    choices,
                    progress,
                    name,
                    files.len()
                ],
            )?;
            if updated != 1 {
                return Err(changed());
            }
            stamp.version += 1;
            stamp
        }
    };
    if let Some(content) = encoded {
        let token = Uuid::new_v4().to_string();
        tx.execute(
            "INSERT INTO monarch_import_files (import_id,source_token,bytes,files_json)
            VALUES (?1,?2,?3,?4) ON CONFLICT(import_id) DO UPDATE SET
            source_token=excluded.source_token,bytes=excluded.bytes,files_json=excluded.files_json",
            params![stamp.id, token, content.len(), content],
        )?;
    }
    let bytes: usize;
    (stamp.source_token, bytes) = tx.query_row(
        "SELECT source_token,bytes FROM monarch_import_files WHERE import_id=?1",
        [&stamp.id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if bytes + choices.len() + progress.len() > 16 * 1024 * 1024 {
        return Err(ApiError::bad_request(
            "This draft is too large. Split the files into smaller batches.",
        ));
    }
    let total_bytes: i64 = tx.query_row(
        "SELECT COALESCE(SUM(COALESCE(f.bytes,0) + COALESCE(length(CAST(i.choices_json AS BLOB)),0) + COALESCE(length(CAST(i.progress_json AS BLOB)),0)), 0)
         FROM monarch_imports i
         LEFT JOIN monarch_import_files f ON f.import_id=i.id
         WHERE i.user_id=?1 AND i.choices_json IS NOT NULL",
        [&user.id],
        |r| r.get(0),
    )?;
    if total_bytes > MAX_USER_DRAFT_BYTES {
        return Err(ApiError::bad_request(
            "Your saved imports exceed the 64 MB storage limit. Remove an old draft to free space.",
        ));
    }
    tx.commit()?;
    Ok(Json(stamp))
}

#[derive(Deserialize)]
struct Version {
    version: i64,
}

async fn forget(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
    Json(req): Json<Version>,
) -> ApiResult<Json<Value>> {
    let mut db = state.lock_db()?;
    let conn = db.conn_mut().transaction()?;
    let args = params![id, user.id, req.version];
    // Discarding saved files must never change ledger data or destroy its undo record.
    if conn.execute("DELETE FROM monarch_imports WHERE id=?1 AND user_id=?2 AND version=?3 AND summary_json IS NULL",args)? == 0
        && conn.execute(
            "UPDATE monarch_imports SET choices_json=NULL, progress_json=NULL, version=version+1, name='Monarch import'
             WHERE id=?1 AND user_id=?2 AND version=?3 AND summary_json IS NOT NULL AND choices_json IS NOT NULL",args
        )? != 1 {
        return Err(changed());
    }
    conn.execute("DELETE FROM monarch_import_files WHERE import_id=?1", [id])?;
    conn.commit()?;
    Ok(Json(json!({"removed":true})))
}

// Called inside the same immediate transaction as Plan::apply. Failed commits
// leave both the previous checkpoint and the ledger untouched.
pub(super) fn start(
    conn: &Connection,
    user: &str,
    req: &CommitRequest,
    cached: Option<&CachedSources>,
    summary: &Summary,
) -> ApiResult<Option<String>> {
    if req.input.attach.is_some() {
        if req.draft.is_some() {
            return Err(ApiError::bad_request(
                "A bank merge cannot replace a saved import.",
            ));
        }
        return Ok(None);
    }
    let now = Utc::now().to_rfc3339();
    let totals = serde_json::to_string(summary)?;
    let source_files = cached.map_or(req.input.files.as_slice(), |c| c.files.as_slice());
    let id = if let Some(stamp) = &req.draft {
        let mut input = req.input.clone();
        input.files.clear();
        input.saved_source = None;
        let files = serde_json::to_string(source_files)?;
        let choices = serde_json::to_string(&input)?;
        let stored_choices: Option<String> = conn
            .query_row(
                "SELECT choices_json FROM monarch_imports
                 WHERE id=?1 AND user_id=?2 AND version=?3 AND summary_json IS NULL
                   AND EXISTS (SELECT 1 FROM monarch_import_files WHERE import_id=?1 AND files_json=?4)",
                params![stamp.id, user, stamp.version, files],
                |r| r.get(0),
            )
            .optional()?
            .flatten();
        let Some(stored_raw) = stored_choices else {
            return Err(changed());
        };
        // Normalize legacy stored choices (which may contain explicit JSON nulls
        // for absent optional Mapping fields) by round-tripping through MigrationInput.
        let stored_canonical = if stored_raw == choices {
            Some(choices.clone())
        } else {
            serde_json::from_str::<MigrationInput>(&stored_raw)
                .and_then(|mut parsed| {
                    parsed.files.clear();
                    parsed.saved_source = None;
                    serde_json::to_string(&parsed)
                })
                .ok()
        };
        if stored_canonical.as_deref() != Some(choices.as_str()) {
            return Err(changed());
        }
        if conn.execute(
            "UPDATE monarch_imports SET version=version+1,updated_at=?4,summary_json=?5,choices_json=?6
             WHERE id=?1 AND user_id=?2 AND version=?3 AND summary_json IS NULL AND choices_json=?7
               AND EXISTS (SELECT 1 FROM monarch_import_files WHERE import_id=?1 AND files_json=?8)",
            params![stamp.id, user, stamp.version, now, totals, choices, stored_raw, files],
        )? != 1
        {
            return Err(changed());
        }
        stamp.id.clone()
    } else {
        let id = Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO monarch_imports (id,user_id,version,updated_at,name,file_count,summary_json)
             VALUES (?1,?2,1,?3,'Monarch import',?4,?5)",
            params![id,user,now,source_files.len(),totals],
        )?;
        id
    };
    rollback::begin(conn, &id)?;
    Ok(Some(id))
}

#[derive(Deserialize)]
struct Purge {
    version: i64,
    revision: Option<String>,
    #[serde(default)]
    keep_files: bool,
}

async fn purge(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
    Json(req): Json<Purge>,
) -> ApiResult<Json<Value>> {
    tokio::task::spawn_blocking(move || {
        let mut db = state.lock_db()?;
        let tx = db.conn_mut().transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let row: Option<(i64, Option<String>, bool)> = tx.query_row(
            "SELECT version, digest, choices_json IS NOT NULL FROM monarch_imports WHERE id=?1 AND user_id=?2",
            params![id, user.id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).optional()?;
        let Some((version, digest_opt, saved)) = row else {
            return Err(ApiError::not_found("Import not found."));
        };
        let Some(digest) = digest_opt.filter(|_| version == req.version) else {
            return Err(changed());
        };
        let result = rollback::preview(&tx,&id,&user.id,&digest,req.version)?;
        if let Some(revision) = req.revision {
            if revision != result.revision || !result.blockers.is_empty() {
                return Err(ApiError::conflict("The import can no longer be safely reversed. Review the purge again."));
            }
            rollback::restore(&tx,&id)?;
            let redo = req.keep_files && saved;
            if redo {
                tx.execute("DELETE FROM monarch_import_changes WHERE import_id=?1",[&id])?;
                tx.execute(
                    "UPDATE monarch_imports SET version=version+1,updated_at=?2,digest=NULL,summary_json=NULL,
                        progress_json=json_object('step','accounts') WHERE id=?1",params![id,Utc::now().to_rfc3339()]
                )?;
            } else {
                tx.execute("DELETE FROM monarch_imports WHERE id=?1",[&id])?;
            }
            tx.commit()?;
            drop(db);
            state.emit_event("import_completed", json!({"purged":true}));
            return Ok(Json(json!({"purged":true, "redo":redo})));
        }
        Ok(Json(serde_json::to_value(result)?))
    }).await.map_err(|_| ApiError::internal("Could not check this import."))?
}
