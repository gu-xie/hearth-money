//! Opt-in checkpoints live in the user's SQLCipher vault. A draft is never
//! authority to import. Resume goes through the ordinary live preview and
//! commit checks both the reviewed revision and the checkpoint version.
use super::*;
use axum::extract::Path;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use uuid::Uuid;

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

#[derive(Serialize, Deserialize)]
struct Progress {
    step: Step,
    #[serde(default)]
    reviewed: BTreeMap<String, String>,
    #[serde(default)]
    automatic: Vec<String>,
    #[serde(default)]
    remaining: usize,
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

async fn list(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> ApiResult<Json<Vec<Value>>> {
    let db = state.lock_db()?;
    // Never fetch CSV content or row-level choices just to render the list.
    let mut stmt = db.conn().prepare(
        "SELECT id, version, name, file_count, updated_at, choices_json IS NOT NULL,
                json_extract(progress_json, '$.step'), json_extract(progress_json, '$.remaining'), summary_json
         FROM monarch_imports WHERE user_id=?1 ORDER BY updated_at DESC, id"
    )?;
    let rows = stmt
        .query_map([user.id], |row| {
            let summary = row.get::<_, Option<String>>(8)?;
            Ok(json!({
                "id":row.get::<_,String>(0)?, "version":row.get::<_,i64>(1)?,
                "name":row.get::<_,String>(2)?, "file_count":row.get::<_,i64>(3)?,
                "updated_at":row.get::<_,String>(4)?, "saved":row.get::<_,bool>(5)?,
                "step":row.get::<_,Option<String>>(6)?, "remaining":row.get::<_,Option<i64>>(7)?,
                "summary":summary.and_then(|s| serde_json::from_str::<Value>(&s).ok()),
            }))
        })?
        .collect::<Result<_, _>>()?;
    Ok(Json(rows))
}

async fn open(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<String>,
) -> ApiResult<Json<Value>> {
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
    let mut input: Value = serde_json::from_str(&choices)?;
    input["files"] = serde_json::from_str(&files)?;
    let progress: Value = serde_json::from_str(&progress)?;
    Ok(Json(
        json!({"draft":draft, "input":input, "progress":progress, "completed":completed}),
    ))
}

// A saved import can re-preview thousands of rows by sending only its
// choices. A token belongs to this user and exactly one version of the files.
pub(super) fn hydrate(state: &AppState, user: &str, input: &mut MigrationInput) -> ApiResult<()> {
    let Some(token) = input.saved_source.take() else {
        return Ok(());
    };
    if !input.files.is_empty() || input.attach.is_some() {
        return Err(changed());
    }
    let files: String = state.lock_db()?.conn().query_row(
        "SELECT files_json FROM monarch_import_files f JOIN monarch_imports i ON i.id=f.import_id
         WHERE user_id=?1 AND source_token=?2 AND summary_json IS NULL",
        params![user,token],|r|r.get(0)
    ).optional()?.ok_or_else(changed)?;
    if files.len() + serde_json::to_vec(&input)?.len() > 16 * 1024 * 1024 {
        return Err(ApiError::bad_request(
            "This preview exceeds 16 MB. Split the export into smaller batches.",
        ));
    }
    input.files = serde_json::from_str(&files)?;
    Ok(())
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
    let id = if let Some(stamp) = &req.draft {
        let mut input = req.input.clone();
        let files = serde_json::to_string(&std::mem::take(&mut input.files))?;
        let choices = serde_json::to_string(&input)?;
        if conn.execute(
            "UPDATE monarch_imports SET version=version+1,updated_at=?4,summary_json=?5
             WHERE id=?1 AND user_id=?2 AND version=?3 AND summary_json IS NULL AND choices_json=?7 AND EXISTS (SELECT 1 FROM monarch_import_files WHERE import_id=?1 AND files_json=?6)",
            params![stamp.id,user,stamp.version,now,totals,files,choices],
        )? != 1 { return Err(changed()); }
        stamp.id.clone()
    } else {
        let id = Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO monarch_imports (id,user_id,version,updated_at,name,file_count,summary_json)
             VALUES (?1,?2,1,?3,'Monarch import',?4,?5)",
            params![id,user,now,req.input.files.len(),totals],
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
        let (digest,saved): (String,bool) = tx.query_row(
            "SELECT digest,choices_json IS NOT NULL FROM monarch_imports WHERE id=?1 AND user_id=?2 AND version=?3 AND digest IS NOT NULL",
            params![id,user.id,req.version], |row| Ok((row.get(0)?,row.get(1)?))
        ).optional()?.ok_or_else(changed)?;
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
