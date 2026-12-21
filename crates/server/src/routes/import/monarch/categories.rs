use super::*;
use crate::{categorize::merchant_history, db_helpers::load_all_rules};
use hearth_classify::{classify_deterministic, TransactionAccountContext};
use hearth_connectors::reconcile::normalize_merchant;
use hearth_rules::{detect_transfer_pairs, engine::PreparedRules};
use uuid::Uuid;

/// Preview the same local category decisions that run during sync. An import
/// never contacts a model or runs unrelated hide, review, rename or split actions.
pub(super) struct Classifier<'a> {
    rules: PreparedRules,
    history: HashMap<(String, bool), String>,
    linked: HashSet<&'a str>,
    categories: &'a [Category],
    by_name: HashMap<String, &'a Category>,
    by_id: HashMap<&'a str, &'a Category>,
    input: &'a MigrationInput,
}

impl<'a> Classifier<'a> {
    pub(super) fn new(
        conn: &Connection,
        ledger: &'a Ledger,
        input: &'a MigrationInput,
    ) -> ApiResult<Self> {
        let categories = &ledger.options.categories;
        let mut rules = if input.category_mode == CategoryMode::Monarch {
            Vec::new()
        } else {
            load_all_rules(conn)?
        };
        for rule in &mut rules {
            rule.actions.split_percentages = None;
        }
        Ok(Self {
            rules: PreparedRules::new(rules)?,
            categories,
            history: merchant_history(&ledger.existing),
            linked: ledger.links.values().map(String::as_str).collect(),
            by_name: categories.iter().map(|c| (key(&c.name), c)).collect(),
            by_id: categories.iter().map(|c| (c.id.as_str(), c)).collect(),
            input,
        })
    }

    pub(super) fn name(&self, tx: &Transaction) -> Option<String> {
        tx.category_id
            .as_deref()
            .and_then(|id| self.by_id.get(id))
            .map(|c| c.name.clone())
    }

    fn local_category(
        &self,
        tx: &Transaction,
        account: &Account,
    ) -> ApiResult<Option<(&'a Category, &'static str)>> {
        if !self.rules.is_empty() {
            let mut blank = tx.clone();
            blank.category_id = None;
            let result = self.rules.apply(&blank)?;
            if let Some(id) = result.transaction.category_id.as_deref() {
                if let Some(c) = self.by_id.get(id) {
                    return Ok(Some((c, "rule")));
                }
            }
        }
        let merchant = (normalize_merchant(&tx.merchant_name), tx.amount_cents < 0);
        if let Some(c) = self
            .history
            .get(&merchant)
            .and_then(|id| self.by_id.get(id.as_str()))
        {
            return Ok(Some((c, "history")));
        }
        let context = TransactionAccountContext {
            account_type: Some(account.account_type),
            account_name: Some(account.name.clone()),
            institution_name: Some(account.institution_name.clone()),
        };
        // A Monarch category is a fallback, not an upstream bank hint. In
        // rebuild mode it must not be smuggled back in by the hint mapper.
        let mut without_hint;
        let classifier_input = if self.input.category_mode == CategoryMode::Rebuild
            && tx.provider_category.is_some()
        {
            without_hint = tx.clone();
            without_hint.provider_category = None;
            &without_hint
        } else {
            tx
        };
        if let Some(det) = classify_deterministic(classifier_input, Some(&context), self.categories)
        {
            if let Some(c) = self.by_id.get(det.category_id.as_str()) {
                return Ok(Some((c, "hearth")));
            }
        }
        Ok(None)
    }

    fn choose(
        &self,
        tx: &Transaction,
        source: &str,
        account: &Account,
        new: &mut BTreeMap<String, Category>,
    ) -> ApiResult<(Option<Category>, &'static str)> {
        let mapping = self.input.category_mappings.get(source).map(String::as_str);
        match mapping {
            Some("review") => return Ok((None, "review")),
            Some("source") => {}
            Some(id) => {
                let c = self
                    .by_id
                    .get(id)
                    .ok_or_else(|| ApiError::bad_request("A category changed. Choose it again."))?;
                return Ok((Some((*c).clone()), "mapped"));
            }
            None if self.input.category_mode != CategoryMode::Monarch => {
                if let Some((category, reason)) = self.local_category(tx, account)? {
                    return Ok((Some(category.clone()), reason));
                }
                if self.input.category_mode == CategoryMode::Rebuild {
                    return Ok((None, "review"));
                }
                // Decision API fallback mapping: only consulted in `hearth` mode after local
                // Hearth rules, reviewed merchant history, and deterministic heuristics miss.
                if let Some(fb) = self.input.category_fallbacks.get(source).map(String::as_str) {
                    match fb {
                        "review" => return Ok((None, "review")),
                        "source" => {}
                        id => {
                            let c = self.by_id.get(id).ok_or_else(|| {
                                ApiError::bad_request("A category changed. Choose it again.")
                            })?;
                            return Ok((Some((*c).clone()), "mapped"));
                        }
                    }
                }
            }
            None => {
                if let Some(fb) = self.input.category_fallbacks.get(source).map(String::as_str) {
                    match fb {
                        "review" => return Ok((None, "review")),
                        "source" => {}
                        id => {
                            let c = self.by_id.get(id).ok_or_else(|| {
                                ApiError::bad_request("A category changed. Choose it again.")
                            })?;
                            return Ok((Some((*c).clone()), "mapped"));
                        }
                    }
                }
            }
        }
        let label = key(source);
        if label.is_empty() || label == "uncategorized" {
            return Ok((None, "review"));
        }
        if let Some(c) = self.by_name.get(&label) {
            return Ok((Some((*c).clone()), "monarch"));
        }
        let income = matches!(
            label.as_str(),
            "paycheck"
                | "paychecks"
                | "salary"
                | "dividends"
                | "interest"
                | "dividends & interest"
                | "interest & dividends"
        ) || label.ends_with("income");
        let transfer = matches!(
            label.as_str(),
            "transfer"
                | "transfers"
                | "internal transfer"
                | "credit card payment"
                | "credit card payments"
                | "investments"
        );
        let c = new.entry(label).or_insert_with(|| Category {
            id: format!("cat-{}", Uuid::new_v4()),
            name: source.into(),
            group_name: "Imported".into(),
            icon: "tag".into(),
            color: "#7b889e".into(),
            is_income: income,
            is_transfer: transfer,
            is_system: false,
            sort_order: 200,
        });
        Ok((Some(c.clone()), "monarch"))
    }

    pub(super) fn categorize(
        &self,
        plan: &mut Plan,
        tx: &mut Transaction,
        row: &mut Row,
        existing: bool,
        protected: bool,
    ) -> ApiResult<()> {
        let old = tx.category_id.clone();
        // A blank category can itself be a saved choice. Only fill an empty
        // bank category on the first import unless recategorization is enabled.
        let preserve = protected
            || (existing
                && !self.input.recategorize_matches
                && (old.is_some() || self.linked.contains(tx.id.as_str())));
        if preserve {
            row.category_name = self.name(tx).unwrap_or_default();
            row.category_reason = if protected { "protected" } else { "existing" };
        } else {
            let account = &plan.targets[&tx.account_id].account;
            let (picked, reason) = self.choose(
                tx,
                &row.source_category,
                account,
                &mut plan.create_categories,
            )?;
            if let Some(c) = picked {
                tx.category_id = Some(c.id);
                tx.is_transfer = c.is_transfer;
                row.category_name = c.name;
                row.category_reason = reason;
            } else if existing && old.is_some() {
                // A failed guess must never clear a category already on the ledger.
                row.category_name = self.name(tx).unwrap_or_default();
                row.category_reason = "existing";
            } else {
                row.category_name.clear();
                row.category_reason = "review";
            }
            if old != tx.category_id {
                clear_prediction(tx);
            }
        }
        if tx.category_id.is_none() && !tx.is_hidden {
            plan.preview.summary.uncategorized += 1;
        }
        if (existing && tx.category_id != old)
            || (!existing
                && !row.category_name.is_empty()
                && key(&row.category_name) != key(&row.source_category))
        {
            plan.preview.summary.recategorized += 1;
        }
        Ok(())
    }
}

pub(super) fn clear_prediction(tx: &mut Transaction) {
    tx.ai_suggested_category_id = None;
    tx.ai_confidence = None;
    tx.ai_provider_id = None;
    tx.ai_scores = None;
    tx.ai_privacy_scope = None;
    tx.ai_latency_ms = None;
}

impl Plan {
    /// Require an actual transfer category on both sides. Equal amounts on two
    /// accounts alone do not make an ordinary purchase and refund a transfer.
    pub(super) fn pair_transfers(&mut self) {
        // The pair detector uses IDs to break ties. Temporary, ordered row
        // identifiers make preview and commit agree even for repeated amounts.
        let mut original_ids = HashMap::new();
        let transfers: Vec<_> = self
            .writes
            .iter()
            .filter(|w| {
                w.tx.is_transfer
                    && !w.tx.is_pending
                    && !w.tx.is_reviewed
                    && !w.tx.user_locked_category
                    && w.tx.transfer_pair_id.is_none()
            })
            .enumerate()
            .map(|(index, w)| {
                let mut tx = w.tx.clone();
                tx.id = format!("row-{index:012}");
                original_ids.insert(tx.id.clone(), &w.tx.id);
                tx
            })
            .collect();
        if transfers.len() < 2 {
            return;
        }
        let accounts: Vec<_> = self.targets.values().map(|t| t.account.clone()).collect();
        let pairs = detect_transfer_pairs(&transfers, &accounts, 5);
        self.preview.summary.transfer_pairs = pairs.len();
        self.pairs = pairs
            .into_iter()
            .map(|p| {
                (
                    original_ids[&p.outflow_tx_id].clone(),
                    original_ids[&p.inflow_tx_id].clone(),
                )
            })
            .collect();
    }
}
