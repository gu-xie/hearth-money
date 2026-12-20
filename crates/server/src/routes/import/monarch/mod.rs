//! The same read-only plan powers previews, imports and linking historical
//! accounts to a bank later. Never commit rows or totals supplied by a browser.
mod accounts;
mod apply;
mod categories;
mod decisions;
mod drafts;
mod matching;
mod rollback;
mod suggestions;

use crate::auth::AuthUser;
use crate::categorize::load_accounts_in_scope;
use crate::db_helpers::{load_all_categories, load_visible_transactions};
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use axum::{
    extract::State,
    http::{header, HeaderMap},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use chrono::Utc;
use hearth_connectors::{
    monarch::{parse_monarch_export, AccountDetails, MonarchBalanceRow, MonarchKind},
    ConnectorTransaction,
};
use hearth_core::types::{
    Account, AccountType, AccountVisibility, AssetKind, Category, Transaction,
};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::io::Write as _;

pub(super) fn router() -> Router<AppState> {
    Router::new()
        .merge(drafts::router())
        .route("/import/monarch/decisions", post(decisions::review))
        .route("/import/monarch", get(options))
        .route(
            "/import/monarch/suggestions/{id}",
            get(suggestions::bank_match),
        )
        .route("/import/monarch/preview", post(preview))
        .route("/import/monarch/commit", post(commit))
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub(super) struct SourceFile {
    pub name: String,
    pub content: String,
    pub account: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
struct Mapping {
    // "new", "skip", "source:<another new account>", or an existing account ID.
    target: String,
    account_type: Option<AccountType>,
    asset_kind: Option<AssetKind>,
    visibility: Option<AccountVisibility>,
    before: Option<String>,
    closed_on: Option<String>,
    invert_balances: Option<bool>,
    #[serde(default)]
    skip_balances: bool,
    #[serde(default)]
    replace_imported_balances: bool,
}

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum CategoryMode {
    #[default]
    Hearth,
    Monarch,
    Rebuild,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Resolution {
    Match,
    Separate,
    Pick,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
struct Decision {
    action: Resolution,
    match_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    match_revision: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
struct Attach {
    manual_id: String,
    bank_id: String,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(default)]
pub(super) struct MigrationInput {
    pub files: Vec<SourceFile>,
    #[serde(skip_serializing_if = "Option::is_none")]
    saved_source: Option<String>,
    mappings: BTreeMap<String, Mapping>,
    category_mode: CategoryMode,
    category_mappings: BTreeMap<String, String>,
    recategorize_matches: bool,
    mark_categorized_reviewed: bool,
    skip_tags: bool,
    resolutions: BTreeMap<usize, Decision>,
    omitted_rows: BTreeSet<usize>,
    attach: Option<Attach>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct CommitRequest {
    pub input: MigrationInput,
    pub revision: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft: Option<drafts::Stamp>,
}

#[derive(Debug, Serialize)]
struct FileInfo {
    name: String,
    kind: MonarchKind,
    needs_account: bool,
    count: usize,
}

#[derive(Debug, Serialize, Default)]
pub(super) struct Summary {
    pub new_rows: usize,
    pub matched_rows: usize,
    pub repeated_rows: usize,
    pub pending_rows: usize,
    pub excluded_rows: usize,
    pub needs_review: usize,
    pub updated_rows: usize,
    pub linked_rows: usize,
    pub balance_new: usize,
    pub balance_duplicates: usize,
    pub balance_conflicts: usize,
    pub balance_replaced: usize,
    pub balance_excluded: usize,
    pub recategorized: usize,
    pub marked_reviewed: usize,
    pub uncategorized: usize,
    pub tags_added: usize,
    pub notes_added: usize,
    pub transfer_pairs: usize,
    pub accounts_created: usize,
    pub account_links_changed: usize,
    pub connected_accounts: usize,
    pub manual_accounts: usize,
    pub invalid_rows: usize,
}

#[derive(Debug, Serialize)]
struct AccountPlan {
    name: String,
    metadata: accounts::Metadata,
    source_mask: Option<String>,
    target: Option<String>,
    reason: &'static str,
    suggested_id: Option<String>,
    candidates: Vec<suggestions::Candidate>,
    same_source_as: Option<String>,
    issues: Vec<String>,
    remembered_id: Option<String>,
    account_type: AccountType,
    asset_kind: Option<AssetKind>,
    visibility: AccountVisibility,
    before: Option<String>,
    closed_on: Option<String>,
    invert_balances: bool,
    skip_balances: bool,
    transactions: usize,
    balances: usize,
    from: String,
    to: String,
    bank_from: Option<String>,
    new_rows: usize,
    matched_rows: usize,
    excluded_rows: usize,
    balance_new: usize,
    balance_kept: usize,
    latest_balance: Option<i64>,
    current_after: Option<i64>,
}

#[derive(Debug, Serialize, Default)]
pub(super) struct Row {
    pub row_index: usize,
    pub posted_date: String,
    pub merchant_name: String,
    pub account_name: String,
    pub amount_cents: i64,
    pub category_name: String,
    pub source_category: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    pub category_reason: &'static str,
    pub status: &'static str,
    pub reason: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    matched: Option<MatchedRow>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    bulk_eligible: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    nearby: Vec<MatchedRow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    resolution: Option<Resolution>,
}

#[derive(Debug, Serialize)]
struct MatchedRow {
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    revision: Option<String>,
    date: String,
    merchant: String,
    amount_cents: i64,
    category: Option<String>,
}

#[derive(Debug, Serialize)]
struct BalanceConflict {
    account_name: String,
    date: String,
    kept: i64,
    incoming: i64,
    source: String,
    replaced: bool,
}

#[derive(Debug, Serialize, Default)]
pub(super) struct Preview {
    pub revision: String,
    files: Vec<FileInfo>,
    accounts: Vec<AccountPlan>,
    categories: BTreeMap<String, usize>,
    pub created_categories: Vec<String>,
    pub created_tags: Vec<String>,
    pub rows: Vec<Row>,
    balance_conflicts: Vec<BalanceConflict>,
    pub warnings: Vec<String>,
    pub blockers: Vec<String>,
    pub summary: Summary,
}

#[derive(Debug, Serialize)]
pub(super) struct Receipt {
    pub summary: Summary,
    pub created_categories: Vec<String>,
}

#[derive(Serialize)]
struct Options {
    accounts: Vec<Account>,
    categories: Vec<Category>,
    manual_ids: Vec<String>,
    link_suggestions: bool,
    saved_imports: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    decision_review: Option<decisions::Disclosure>,
}

fn load_options(conn: &Connection, user_id: &str) -> ApiResult<Options> {
    let mut accounts = load_accounts_in_scope(conn, Some(user_id))?;
    accounts.sort_by(|a, b| a.name.cmp(&b.name).then(a.id.cmp(&b.id)));
    let mut stmt = conn.prepare(
        "SELECT a.id FROM accounts a JOIN monarch_manual_accounts m ON a.id = m.account_id
         WHERE a.is_manual = 1 AND a.connection_id IS NULL AND a.owner_user_id = ?1
           AND NOT (a.account_type = 'other' AND COALESCE(a.account_subtype,'') IN ('real_estate','vehicle','valuable','other_asset'))
         ORDER BY a.name"
    )?;
    let manual_ids = stmt
        .query_map([user_id], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    Ok(Options {
        accounts,
        categories: load_all_categories(conn)?,
        manual_ids,
        link_suggestions: true,
        saved_imports: true,
        decision_review: None,
    })
}

async fn options(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> ApiResult<Json<Options>> {
    let mut options = load_options(state.lock_db()?.conn(), &user.id)?;
    options.decision_review = decisions::disclosure(&state)?;
    Ok(Json(options))
}

fn key(value: &str) -> String {
    value
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

#[derive(Default)]
struct Sources {
    transactions: Vec<Incoming>,
    balances: Vec<MonarchBalanceRow>,
    account_ids: BTreeMap<String, String>,
    details: BTreeMap<String, BTreeSet<AccountDetails>>,
}

struct Incoming {
    tx: ConnectorTransaction,
    file: usize,
    // Set only when moving an existing historical account into a connected one.
    original_id: Option<String>,
}

struct AccountAlias {
    target: String,
    inverted: bool,
    source_id_hash: Option<String>,
}

struct Ledger {
    options: Options,
    existing: Vec<Transaction>,
    links: HashMap<(String, String), String>,
    aliases: BTreeMap<String, AccountAlias>,
    split_totals: HashMap<String, i128>,
    tag_names: HashMap<String, String>,
}

impl Ledger {
    fn load(conn: &Connection, user_id: &str) -> ApiResult<Self> {
        let options = load_options(conn, user_id)?;
        let mut existing = load_visible_transactions(conn, user_id)?;
        existing.sort_by(|a, b| a.id.cmp(&b.id));
        let mut split_totals = HashMap::new();
        for row in &existing {
            if let Some(parent) = &row.parent_transaction_id {
                *split_totals.entry(parent.clone()).or_default() += i128::from(row.amount_cents);
            }
        }
        let links = conn.prepare(
            "SELECT l.account_id, l.source_key, l.transaction_id FROM monarch_transaction_links l
             JOIN accounts a ON l.account_id = a.id WHERE a.visibility = 'shared' OR a.owner_user_id = ?1"
        )?.query_map([user_id], |r| Ok(((r.get(0)?, r.get(1)?), r.get(2)?)))?.collect::<Result<_, _>>()?;
        let aliases = conn.prepare(
            "SELECT l.source_name, l.account_id, l.invert_balances, l.source_id_hash FROM monarch_account_links l JOIN accounts a ON a.id = l.account_id
             WHERE l.user_id = ?1 AND (a.visibility = 'shared' OR a.owner_user_id = ?1)"
        )?.query_map([user_id], |r| Ok((r.get(0)?, AccountAlias {
            target: r.get(1)?, inverted: r.get(2)?, source_id_hash: r.get(3)?,
        })))?.collect::<Result<_, _>>()?;
        let tag_names = conn
            .prepare("SELECT id, name FROM tags ORDER BY id")?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<_, _>>()?;
        Ok(Self {
            options,
            existing,
            links,
            aliases,
            split_totals,
            tag_names,
        })
    }

    fn account(&self, id: &str) -> ApiResult<&Account> {
        self.options
            .accounts
            .iter()
            .find(|a| a.id == id && a.currency.eq_ignore_ascii_case("USD"))
            .ok_or_else(|| ApiError::bad_request("Choose a visible USD account for this export."))
    }
}

struct Target {
    account: Account,
    create: bool,
    current: Option<i64>,
}

#[derive(Clone, Copy, PartialEq)]
enum HistoryMerge {
    Category,
    Transfer,
    Split,
}

struct Write {
    tx: Transaction,
    insert: bool,
    changed: bool,
    source_key: String,
    original_id: Option<String>,
    confirmed_merge: Option<HistoryMerge>,
    new_tags: Vec<String>,
    extra_keys: Vec<String>,
    pending_history: Option<(String, i64)>,
}

#[derive(Default)]
struct Plan {
    preview: Preview,
    targets: BTreeMap<String, Target>,
    // Normalized CSV account -> index in the preview and resolved local account id.
    destinations: HashMap<String, (usize, String)>,
    source_id_hashes: BTreeMap<String, String>,
    writes: Vec<Write>,
    balances: Vec<MonarchBalanceRow>,
    balance_updates: Vec<MonarchBalanceRow>,
    closing_balances: Vec<(String, String)>,
    pairs: Vec<(String, String)>,
    create_categories: BTreeMap<String, Category>,
    create_tags: BTreeMap<String, String>,
}

impl MigrationInput {
    pub(super) fn from_files(files: Vec<SourceFile>) -> Self {
        Self {
            files,
            ..Default::default()
        }
    }
}

impl Plan {
    fn read_files(&mut self, input: &MigrationInput) -> ApiResult<Sources> {
        let mut data = Sources::default();
        if input.files.is_empty() {
            return Err(ApiError::bad_request(
                "Add a Monarch transactions or balances CSV.",
            ));
        }
        let today = Utc::now().date_naive().to_string();
        for (file, src) in input.files.iter().enumerate() {
            let parsed = parse_monarch_export(src.content.as_bytes(), src.account.as_deref())
                .map_err(|e| ApiError::bad_request(format!("{} · {e}", src.name)))?;
            let count = parsed.transactions.len() + parsed.balances.len();
            self.preview.files.push(FileInfo {
                name: src.name.clone(),
                kind: parsed.kind,
                needs_account: parsed.needs_account,
                count,
            });
            self.preview.summary.invalid_rows += parsed.warnings.len();
            self.preview.warnings.extend(
                parsed
                    .warnings
                    .into_iter()
                    .map(|w| format!("{} · {w}", src.name)),
            );
            if count == 0 {
                self.preview
                    .blockers
                    .push(format!("{} has no valid rows. Fix or remove it.", src.name));
            }
            if parsed.needs_account {
                self.preview
                    .blockers
                    .push(format!("Assign an account to {}.", src.name));
                continue;
            }
            for (name, id) in parsed.account_ids {
                // This cross-export identity is never displayed or stored verbatim.
                let id = hex::encode(Sha256::digest(id.as_bytes()));
                if data
                    .account_ids
                    .insert(key(&name), id.clone())
                    .is_some_and(|prior| prior != id)
                {
                    return Err(ApiError::bad_request(format!(
                        "Two different accounts share the name “{name}”. Give them distinct names in all exports and try again."
                    )));
                }
            }
            for (name, details) in parsed.details {
                data.details.entry(key(&name)).or_default().insert(details);
            }
            data.transactions
                .extend(parsed.transactions.into_iter().map(|tx| Incoming {
                    tx,
                    file,
                    original_id: None,
                }));
            for row in parsed.balances {
                if row.as_of_date > today {
                    self.preview.summary.invalid_rows += 1;
                    self.preview.warnings.push(format!(
                        "{} · Skipped a future balance on {}.",
                        src.name, row.as_of_date
                    ));
                } else {
                    data.balances.push(row);
                }
            }
        }
        Ok(data)
    }

    fn build(conn: &Connection, user_id: &str, input: &MigrationInput) -> ApiResult<Self> {
        let mut plan = Self::default();
        let ledger = Ledger::load(conn, user_id)?;
        let sources = if let Some(attach) = &input.attach {
            if !input.files.is_empty()
                || !input.mappings.is_empty()
                || !input.omitted_rows.is_empty()
            {
                return Err(ApiError::bad_request(
                    "Link one historical account at a time, without files.",
                ));
            }
            plan.read_manual(conn, &ledger, attach)?
        } else {
            plan.read_files(input)?
        };
        plan.map_accounts(conn, &ledger, user_id, input, &sources)?;
        plan.source_id_hashes = sources.account_ids;
        plan.plan_balances(conn, input, sources.balances)?;
        plan.plan_transactions(conn, &ledger, input, sources.transactions)?;
        plan.count_included_accounts();
        if input.attach.is_none() {
            plan.preview.summary.account_links_changed =
                plan.destinations
                    .iter()
                    .filter(|(label, (i, id))| {
                        let account = &plan.preview.accounts[*i];
                        account.has_history()
                            && ledger.aliases.get(*label).is_none_or(|saved| {
                                saved.target != *id
                                    || saved.inverted != account.invert_balances
                                    || plan.source_id_hashes.get(*label).is_some_and(|hash| {
                                        saved.source_id_hash.as_ref() != Some(hash)
                                    })
                            })
                    })
                    .count();
        }
        if plan.destinations.is_empty() && plan.preview.blockers.is_empty() {
            plan.preview
                .blockers
                .push("Select at least one account with valid history.".into());
        }
        // Bind reviewed choices to this user's plan. Include the matched ledger
        // identities and the originally selected files, not generated row IDs.
        let mut hash = Sha256::new();
        hash.update(serde_json::to_vec(&(user_id, input, &plan.preview))?);
        if let Some(attach) = &input.attach {
            for tx in &ledger.existing {
                if tx.account_id == attach.manual_id || tx.account_id == attach.bank_id {
                    hash.update(serde_json::to_vec(tx)?);
                }
            }
        }
        plan.preview.revision = hex::encode(hash.finalize());
        Ok(plan)
    }
}

pub(super) fn prepare(
    state: &AppState,
    user_id: &str,
    input: &MigrationInput,
) -> ApiResult<Preview> {
    let db = state.lock_db()?;
    Ok(Plan::build(db.conn(), user_id, input)?.preview)
}

pub(super) fn save(state: &AppState, user_id: &str, request: &CommitRequest) -> ApiResult<Receipt> {
    let mut db = state.lock_db()?;
    let tx = db
        .conn_mut()
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let plan = Plan::build(&tx, user_id, &request.input)?;
    if plan.preview.revision != request.revision {
        return Err(ApiError::conflict(
            "The ledger or your choices changed. Refresh the preview and review the new totals.",
        ));
    }
    if !plan.preview.blockers.is_empty() || plan.preview.summary.needs_review > 0 {
        return Err(ApiError::bad_request(
            "Resolve the remaining accounts and possible matches first.",
        ));
    }
    let batch = drafts::start(&tx, user_id, request, &plan.preview.summary)?;
    let receipt = plan.apply(&tx, user_id, request.input.attach.as_ref())?;
    if let Some(id) = batch {
        rollback::finish(&tx, &id)?;
    }
    tx.commit()?;
    drop(db);
    state.emit_event(
        "import_completed",
        serde_json::json!({
            "imported_count": receipt.summary.new_rows,
            "skipped_duplicates": receipt.summary.matched_rows + receipt.summary.repeated_rows,
            "balances_added": receipt.summary.balance_new,
        }),
    );
    Ok(receipt)
}

async fn preview(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    headers: HeaderMap,
    Json(mut input): Json<MigrationInput>,
) -> ApiResult<Response> {
    // A preview can be several times larger than the CSV. Negotiate a gzip
    // file with supporting clients so it also fits in the base64 vault frame.
    // Keep the default JSON representation for older clients and scripts.
    let accepts_gzip = headers
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.split(',').any(|mime| mime.trim() == "application/gzip"));
    tokio::task::spawn_blocking(move || {
        drafts::hydrate(&state, &user.id, &mut input)?;
        let preview = prepare(&state, &user.id, &input)?;
        let mut body = serde_json::to_vec(&preview)?;
        let mime = if accepts_gzip && body.len() > 256 * 1024 {
            let mut encoder =
                flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
            body = encoder
                .write_all(&body)
                .and_then(|_| encoder.finish())
                .map_err(|_| ApiError::internal("Could not compress the import preview."))?;
            "application/gzip"
        } else {
            "application/json"
        };
        Ok((
            [
                (header::CONTENT_TYPE, mime),
                (header::VARY, "Accept"),
                (header::CACHE_CONTROL, "no-store"),
            ],
            body,
        )
            .into_response())
    })
    .await
    .map_err(|_| ApiError::internal("Could not prepare the migration."))?
}

async fn commit(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(request): Json<CommitRequest>,
) -> ApiResult<Json<Receipt>> {
    tokio::task::spawn_blocking(move || save(&state, &user.id, &request).map(Json))
        .await
        .map_err(|_| ApiError::internal("Could not finish the migration."))?
}
