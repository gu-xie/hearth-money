//! Deterministic rules CRUD, priority reorder, dry-run preview, and retroactive apply.

use crate::auth::AuthUser;
use crate::db_helpers::{
    load_all_rules, load_visible_transactions, load_visible_transactions_without_tags,
    record_op_log, row_to_rule,
};
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use axum::extract::{Path, State};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use chrono::Utc;
use hearth_core::types::{Rule, RuleActions, RuleConditions, RuleDryRunResult, Transaction};
use hearth_rules::{engine::PreparedRules, dry_run_single_rule};
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/rules", get(list_rules).post(create_rule))
        .route("/rules/reorder", post(reorder_rules))
        .route("/rules/dry-run", post(dry_run_rule))
        .route("/rules/apply", post(apply_rules_retroactively))
        .route("/rules/{id}", patch(update_rule).delete(delete_rule))
}

async fn list_rules(
    State(state): State<AppState>,
    AuthUser(_user): AuthUser,
) -> ApiResult<Json<Vec<Rule>>> {
    let db = state.lock_db()?;
    Ok(Json(load_all_rules(db.conn())?))
}

#[derive(Debug, Deserialize)]
struct CreateRuleRequest {
    name: String,
    #[serde(default = "default_priority")]
    priority: i32,
    #[serde(default = "default_true")]
    is_enabled: bool,
    conditions: RuleConditions,
    actions: RuleActions,
    #[serde(default = "default_true")]
    stop_processing: bool,
}

fn default_priority() -> i32 {
    100
}

fn default_true() -> bool {
    true
}

async fn create_rule(
    State(state): State<AppState>,
    AuthUser(_user): AuthUser,
    Json(req): Json<CreateRuleRequest>,
) -> ApiResult<Json<Rule>> {
    let name = req.name.trim().to_string();
    if name.is_empty() {
        return Err(ApiError::bad_request("rule name is required"));
    }

    let now = Utc::now().to_rfc3339();
    let rule = Rule {
        id: format!("rule-{}", Uuid::new_v4()),
        name,
        priority: req.priority,
        is_enabled: req.is_enabled,
        conditions: req.conditions,
        actions: req.actions,
        stop_processing: req.stop_processing,
        created_at: now.clone(),
        updated_at: now,
    };

    let cond_json = serde_json::to_string(&rule.conditions)?;
    let act_json = serde_json::to_string(&rule.actions)?;

    let db = state.lock_db()?;
    db.conn().execute(
        "INSERT INTO rules (id, name, priority, is_enabled, conditions_json, actions_json, stop_processing, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        rusqlite::params![
            rule.id,
            rule.name,
            rule.priority,
            i32::from(rule.is_enabled),
            cond_json,
            act_json,
            i32::from(rule.stop_processing),
            rule.created_at,
            rule.updated_at,
        ],
    )?;

    Ok(Json(rule))
}

#[derive(Debug, Deserialize)]
struct UpdateRuleRequest {
    name: Option<String>,
    priority: Option<i32>,
    is_enabled: Option<bool>,
    conditions: Option<RuleConditions>,
    actions: Option<RuleActions>,
    stop_processing: Option<bool>,
}

async fn update_rule(
    State(state): State<AppState>,
    AuthUser(_user): AuthUser,
    Path(id): Path<String>,
    Json(req): Json<UpdateRuleRequest>,
) -> ApiResult<Json<Rule>> {
    let db = state.lock_db()?;
    let existing = db
        .conn()
        .query_row(
            "SELECT id, name, priority, is_enabled, conditions_json, actions_json,
                    stop_processing, created_at, updated_at
             FROM rules WHERE id = ?1",
            [&id],
            row_to_rule,
        )
        .optional()?
        .ok_or_else(|| ApiError::not_found(format!("rule '{id}' not found")))?;

    let updated = Rule {
        name: req.name.unwrap_or(existing.name),
        priority: req.priority.unwrap_or(existing.priority),
        is_enabled: req.is_enabled.unwrap_or(existing.is_enabled),
        conditions: req.conditions.unwrap_or(existing.conditions),
        actions: req.actions.unwrap_or(existing.actions),
        stop_processing: req.stop_processing.unwrap_or(existing.stop_processing),
        updated_at: Utc::now().to_rfc3339(),
        ..existing
    };

    let cond_json = serde_json::to_string(&updated.conditions)?;
    let act_json = serde_json::to_string(&updated.actions)?;

    db.conn().execute(
        "UPDATE rules
         SET name = ?1, priority = ?2, is_enabled = ?3, conditions_json = ?4,
             actions_json = ?5, stop_processing = ?6, updated_at = ?7
         WHERE id = ?8",
        rusqlite::params![
            updated.name,
            updated.priority,
            i32::from(updated.is_enabled),
            cond_json,
            act_json,
            i32::from(updated.stop_processing),
            updated.updated_at,
            id,
        ],
    )?;

    Ok(Json(updated))
}

#[derive(Debug, Deserialize)]
struct ReorderRulesRequest {
    rule_ids: Vec<String>,
}

async fn reorder_rules(
    State(state): State<AppState>,
    AuthUser(_user): AuthUser,
    Json(req): Json<ReorderRulesRequest>,
) -> ApiResult<Json<Vec<Rule>>> {
    let db = state.lock_db()?;
    let now = Utc::now().to_rfc3339();
    let tx_guard = db.conn().unchecked_transaction()?;
    {
        let mut stmt =
            tx_guard.prepare_cached("UPDATE rules SET priority = ?1, updated_at = ?2 WHERE id = ?3")?;
        for (idx, rule_id) in req.rule_ids.iter().enumerate() {
            let priority = ((idx + 1) * 10) as i32;
            stmt.execute(rusqlite::params![priority, now, rule_id])?;
        }
    }
    tx_guard.commit()?;
    Ok(Json(load_all_rules(db.conn())?))
}

async fn delete_rule(
    State(state): State<AppState>,
    AuthUser(_user): AuthUser,
    Path(id): Path<String>,
) -> ApiResult<Json<serde_json::Value>> {
    let db = state.lock_db()?;
    let affected = db
        .conn()
        .execute("DELETE FROM rules WHERE id = ?1", [&id])?;
    if affected == 0 {
        return Err(ApiError::not_found(format!("rule '{id}' not found")));
    }
    Ok(Json(serde_json::json!({ "deleted": true, "id": id })))
}

#[derive(Debug, Deserialize)]
struct DryRunRequest {
    conditions: RuleConditions,
    actions: RuleActions,
    #[serde(default = "default_preview_limit")]
    limit: usize,
}

fn default_preview_limit() -> usize {
    25
}

async fn dry_run_rule(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(req): Json<DryRunRequest>,
) -> ApiResult<Json<RuleDryRunResult>> {
    let db = state.lock_db()?;
    let txs = load_visible_transactions_without_tags(db.conn(), &user.id)?;
    let now = Utc::now().to_rfc3339();
    let candidate = Rule {
        id: "dry-run".to_string(),
        name: "Dry Run".to_string(),
        priority: 1,
        is_enabled: true,
        conditions: req.conditions,
        actions: req.actions,
        stop_processing: true,
        created_at: now.clone(),
        updated_at: now,
    };

    let result = dry_run_single_rule(&candidate, &txs, req.limit.clamp(1, 200))?;
    Ok(Json(result))
}

#[derive(Debug, Serialize)]
pub struct ApplyRulesResponse {
    pub updated_count: usize,
}

async fn apply_rules_retroactively(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> ApiResult<Json<ApplyRulesResponse>> {
    let db = state.lock_db()?;
    let rules = PreparedRules::new(load_all_rules(db.conn())?)?;
    let txs = load_visible_transactions(db.conn(), &user.id)?;
    let now = Utc::now().to_rfc3339();
    let mut before_changed: Vec<Transaction> = Vec::new();
    let tx_guard = db.conn().unchecked_transaction()?;

    for tx in &txs {
        if tx.is_hidden {
            continue;
        }
        let Some(app) = rules.apply_if_matched(tx)? else {
            continue;
        };
        let changed = app.transaction.category_id != tx.category_id
            || app.transaction.merchant_name != tx.merchant_name
            || app.transaction.is_hidden != tx.is_hidden
            || app.transaction.is_reviewed != tx.is_reviewed
            || app.transaction.tag_ids != tx.tag_ids;

        if changed {
            before_changed.push(tx.clone());
            tx_guard
                .prepare_cached(
                    "UPDATE transactions
                     SET category_id = ?1, merchant_name = ?2, is_hidden = ?3,
                         is_reviewed = ?4, updated_at = ?5
                     WHERE id = ?6",
                )?
                .execute(rusqlite::params![
                    app.transaction.category_id,
                    app.transaction.merchant_name,
                    i32::from(app.transaction.is_hidden),
                    i32::from(app.transaction.is_reviewed),
                    now,
                    tx.id,
                ])?;
            for tag_id in &app.transaction.tag_ids {
                tx_guard
                    .prepare_cached(
                        "INSERT OR IGNORE INTO transaction_tags (transaction_id, tag_id) VALUES (?1, ?2)",
                    )?
                    .execute(rusqlite::params![tx.id, tag_id])?;
            }
        }
    }

    let updated_count = before_changed.len();
    if updated_count > 0 {
        record_op_log(
            &tx_guard,
            &user.id,
            "transaction",
            "rules",
            "rule_apply",
            Some(serde_json::to_string(&before_changed)?),
            None,
        )?;
    }
    tx_guard.commit()?;

    Ok(Json(ApplyRulesResponse { updated_count }))
}
