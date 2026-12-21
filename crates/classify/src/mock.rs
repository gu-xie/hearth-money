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
                const GENERIC_MERCHANT_TOKENS: &[&str] = &[
                    "the", "and", "for", "with", "from", "com", "net", "org", "www", "inc", "llc",
                    "ltd", "corp", "usa", "pay", "pos", "tst", "store", "shop", "payment",
                    "payments", "service", "services", "online", "card", "bank", "market", "mart",
                    "intl",
                ];
                let a = req.context["source_merchant"]
                    .as_str()
                    .unwrap_or_default()
                    .to_lowercase();
                let b = req.context["bank_merchant"]
                    .as_str()
                    .unwrap_or_default()
                    .to_lowercase();
                let days_apart = req.context["days_apart"].as_u64().unwrap_or(99);
                fn tokens(s: &str) -> Vec<&str> {
                    s.split(|c: char| !c.is_alphanumeric())
                        .filter(|w| {
                            w.chars().count() >= 3 && !GENERIC_MERCHANT_TOKENS.contains(w)
                        })
                        .collect()
                }
                let shared_token = if days_apart <= 1 {
                    let ta = tokens(&a);
                    let tb = tokens(&b);
                    ta.iter().any(|wa| tb.contains(wa))
                } else {
                    false
                };
                Some(if !a.is_empty()
                    && !b.is_empty()
                    && (a.contains(b.as_str()) || b.contains(a.as_str()) || shared_token)
                {
                    "same"
                } else {
                    "unsure"
                })
            }
            "monarch_account_status" => {
                let closure_in_label = req.context["closure_in_label"].as_bool().unwrap_or(false);
                let ends_early = req.context["ends_early_in_export"].as_bool().unwrap_or(false);
                let tx_inactive = req.context["transactions_inactive"].as_bool().unwrap_or(false);
                let window = req.context["inactivity_window"].as_str().unwrap_or("recent");
                let ends_at_zero = req.context["ends_at_zero"].as_bool().unwrap_or(false);
                let magnitude = req.context["balance_magnitude"].as_str().unwrap_or("unknown");
                let acct_type = req.context["account_type"].as_str().unwrap_or("");
                let has_tx = req.context["has_transactions"].as_bool().unwrap_or(false);
                let is_passive_asset = matches!(
                    acct_type,
                    "savings" | "investment" | "real_estate" | "vehicle" | "valuable" | "other_asset"
                );
                let closed = if closure_in_label {
                    true
                } else if ends_early && ends_at_zero {
                    matches!(window, "extended" | "over_year")
                        || (window == "quarter" && (has_tx || !is_passive_asset))
                } else if ends_early && matches!(window, "extended" | "over_year") {
                    matches!(magnitude, "zero" | "nominal")
                        || (window == "over_year" && has_tx)
                } else {
                    tx_inactive
                        && window == "over_year"
                        && matches!(magnitude, "zero" | "nominal")
                        && !is_passive_asset
                };
                Some(if closed { "closed" } else { "unsure" })
            }
            "monarch_account_type" => {
                let fields = ["type", "subtype", "product"]
                    .map(|k| req.context[k].as_str().unwrap_or_default().to_ascii_lowercase());
                let value = fields.join(" ");
                let words: Vec<&str> = value
                    .split(|c: char| !c.is_alphanumeric())
                    .filter(|w| !w.is_empty())
                    .collect();
                let has = |list: &[&str]| list.iter().any(|kw| words.contains(kw));
                let has_transactions = req.context["has_transactions"].as_bool().unwrap_or(false);
                let has_balances = req.context["has_balances"].as_bool().unwrap_or(false);
                let balance_only = has_balances && !has_transactions;
                let starts_with_year = req.context["starts_with_year"].as_bool().unwrap_or(false);
                let starts_with_street_number = req.context["starts_with_street_number"]
                    .as_bool()
                    .unwrap_or(false);
                let balance_negative = req.context["balance_sign"].as_str() == Some("negative");

                const VEHICLE_MAKES: &[&str] = &[
                    "tesla", "lexus", "toyota", "honda", "ford", "chevrolet", "chevy", "bmw",
                    "mercedes", "audi", "porsche", "rivian", "lucid", "subaru", "mazda", "nissan",
                    "jeep", "volvo", "acura", "infiniti", "cadillac", "gmc", "dodge", "ram",
                    "hyundai", "kia", "volkswagen", "vw", "rover", "genesis", "polestar", "buick",
                    "chrysler", "lincoln", "mercury", "saturn", "mini",
                ];
                const AUTO_LENDER_MAKES: &[&str] = &[
                    "tesla", "lexus", "toyota", "honda", "ford", "chevrolet", "chevy", "bmw",
                    "mercedes", "audi", "porsche", "rivian", "lucid", "subaru", "mazda", "nissan",
                    "jeep", "volvo", "acura", "infiniti", "cadillac", "gmc", "gm", "dodge", "ram",
                    "hyundai", "kia", "volkswagen", "vw", "rover", "genesis", "polestar", "buick",
                    "chrysler", "lincoln", "mercury", "saturn", "mini",
                ];
                const STREET_SUFFIXES: &[&str] = &[
                    "dr", "drive", "st", "street", "ave", "avenue", "rd", "road", "ln", "lane",
                    "ct", "court", "way", "blvd", "boulevard", "pl", "place", "cir", "circle",
                    "trl", "trail", "pkwy", "parkway", "ter", "terrace", "loop", "stream",
                    "creek", "ridge", "hollow", "run", "crossing", "xing", "bend", "cove", "cv",
                    "point", "pt", "pointe", "path", "row", "walk", "heights", "hts", "pass",
                    "view", "plaza", "square", "sq", "highway", "hwy", "route", "rte", "freeway",
                    "fwy", "expressway", "expy", "turnpike", "tpke", "pike", "alley", "aly",
                    "glen", "gln", "grove", "grv", "meadow", "mdw", "hill", "hl", "hills", "hls",
                    "knoll", "knl", "landing", "lndg", "manor", "mnr", "trace", "trce", "valley",
                    "vly", "vista", "vis", "estates", "est", "commons", "cmn", "bypass", "byp",
                    "causeway", "cswy", "driveway", "promenade", "esplanade", "mews", "crescent",
                    "cres", "gardens", "gdns", "green", "grn", "harbor", "hbr", "isle", "lake",
                    "lk", "lodge", "ldg", "mount", "mt", "orchard", "orch", "overlook", "ovlk",
                    "plains", "plns", "prairie", "ranch", "rnch", "rapids", "rpds", "shore",
                    "shr", "shores", "shrs", "spring", "spg", "springs", "spgs", "spur", "summit",
                    "smt", "track", "trak", "viaduct", "village", "vlg", "wells", "wls",
                ];
                const CARD_SIGNALS: &[&str] = &[
                    "card", "sapphire", "amex", "visa", "mastercard", "discover", "freedom",
                    "venture", "platinum", "citi", "barclays",
                ];
                const DEBT_OR_EXPENSE: &[&str] = &[
                    "financial", "finance", "financing", "services", "servicing", "capital",
                    "bank", "funding", "lending", "lender", "acceptance", "motors", "credit",
                    "loan", "lease", "mortgage", "heloc", "line", "debt", "insurance", "payment",
                    "rent", "hoa", "utility", "utilities",
                ];
                let has_debt_or_expense = has(DEBT_OR_EXPENSE);
                let has_vehicle_make = has(VEHICLE_MAKES);
                let has_card_signal = has(CARD_SIGNALS)
                    || value.contains("apple card")
                    || value.contains("charge card")
                    || value.contains("gold card");
                let is_auto_lender = value.contains("auto finance")
                    || value.contains("auto financing")
                    || (has(&["auto"])
                        && has(&[
                            "finance",
                            "financial",
                            "financing",
                            "lending",
                            "credit",
                            "acceptance",
                        ]))
                    || (has(AUTO_LENDER_MAKES)
                        && has(&[
                            "financial",
                            "finance",
                            "financing",
                            "lending",
                            "acceptance",
                            "credit",
                        ])
                        && !value.contains("credit union")
                        && !has_card_signal);
                let has_street_suffix = req.context["has_street_suffix"]
                    .as_bool()
                    .unwrap_or_else(|| has(STREET_SUFFIXES));

                Some(if has(&["mortgage"]) {
                    "mortgage"
                } else if has(&["loan", "heloc"])
                    || value.contains("line of credit")
                    || is_auto_lender
                {
                    "loan"
                } else if has(&["checking", "debit"]) {
                    "checking"
                } else if value.contains("education savings")
                    || value.contains("defined benefit")
                    || has(&[
                        "brokerage",
                        "retirement",
                        "pension",
                        "invest",
                        "investment",
                        "ira",
                        "roth",
                        "hsa",
                        "vanguard",
                    ])
                {
                    "investment"
                } else if has(&["savings", "saving", "hysa"]) || value.contains("money market") {
                    "savings"
                } else if has_card_signal
                    || value.contains("capital one")
                    || (has(&["credit"]) && !value.contains("credit union"))
                {
                    if has(&["auto"]) && !has(&["card"]) {
                        "unsure"
                    } else {
                        "credit"
                    }
                } else if has(&[
                    "dividend",
                    "reinvestment",
                    "espp",
                    "rsu",
                    "stock",
                    "stocks",
                    "equity",
                    "treasury",
                    "annuity",
                    "fidelity",
                    "schwab",
                    "etrade",
                    "robinhood",
                    "wealthfront",
                    "betterment",
                    "sep",
                    "utma",
                    "ugma",
                    "trust",
                ]) || value.contains("reinvest")
                {
                    "investment"
                } else if has(&["cash", "wallet"]) {
                    "cash"
                } else if !balance_negative
                    && !has_debt_or_expense
                    && (balance_only || !has_transactions)
                    && starts_with_year
                    && has_vehicle_make
                {
                    "vehicle"
                } else if !balance_negative
                    && !has_debt_or_expense
                    && starts_with_street_number
                    && has_street_suffix
                    && !has_transactions
                {
                    "real_estate"
                } else if !balance_negative
                    && !has_debt_or_expense
                    && balance_only
                    && has_vehicle_make
                {
                    "vehicle"
                } else if !has_debt_or_expense
                    && (has(&["home", "house", "residence", "property", "condo"])
                        || value.contains("real estate"))
                {
                    "real_estate"
                } else if !has_debt_or_expense
                    && has(&["vehicle", "vehicles", "car", "truck", "auto", "motorcycle"])
                {
                    "vehicle"
                } else if has(&["valuable", "valuables", "collectibles", "jewelry"]) {
                    "valuable"
                } else {
                    "unsure"
                })
            }
            "account_type_review" => {
                let product = req.context["product"]
                    .as_str()
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                let institution = req.context["institution"]
                    .as_str()
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                let subtype = req.context["subtype"]
                    .as_str()
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                let combined = format!("{product} {subtype}");
                let words: Vec<&str> = combined
                    .split(|c: char| !c.is_alphanumeric())
                    .filter(|w| !w.is_empty())
                    .collect();
                let inst_words: Vec<&str> = institution
                    .split(|c: char| !c.is_alphanumeric())
                    .filter(|w| !w.is_empty())
                    .collect();
                let has = |list: &[&str]| list.iter().any(|kw| words.contains(kw));
                let inst_has = |list: &[&str]| list.iter().any(|kw| inst_words.contains(kw));
                const COBRAND_CARDS: &[&str] = &[
                    "card",
                    "bonvoy",
                    "marriott",
                    "explorer",
                    "quest",
                    "sapphire",
                    "freedom",
                    "venture",
                    "quicksilver",
                    "savor",
                    "strata",
                    "platinum",
                    "amex",
                    "visa",
                    "mastercard",
                    "discover",
                    "skymiles",
                    "aadvantage",
                    "hilton",
                    "hyatt",
                    "ihg",
                    "ink",
                    "spark",
                    "altitude",
                    "cashback",
                    "rewards",
                ];
                let is_cash_reserve =
                    combined.contains("cash reserve") || combined.contains("money market");
                let is_credit_card = (has(COBRAND_CARDS)
                    || (has(&["credit"]) && !combined.contains("credit union"))
                    || (has(&["reserve", "preferred", "unlimited", "premier", "signature"])
                        && !is_cash_reserve
                        && !has(&["checking", "savings", "saving"])))
                    && !has(&["checking", "debit", "mortgage", "loan", "heloc"]);
                Some(if has(&["mortgage"]) {
                    "mortgage"
                } else if has(&["loan", "heloc"])
                    || combined.contains("line of credit")
                    || (has(&["auto"]) && !has(&["invest", "investing", "automated"]))
                {
                    "loan"
                } else if is_credit_card {
                    "credit"
                } else if has(&["checking", "debit"]) {
                    "checking"
                } else if is_cash_reserve || has(&["savings", "saving", "hysa"]) {
                    "savings"
                } else if has(&[
                    "brokerage",
                    "invest",
                    "investing",
                    "investment",
                    "ira",
                    "roth",
                    "retirement",
                    "pension",
                    "pcra",
                    "crypto",
                    "hsa",
                    "espp",
                    "rsu",
                    "utma",
                    "ugma",
                    "education",
                    "trust",
                    "annuity",
                ]) || (words.is_empty()
                    && inst_has(&["schwab", "fidelity", "vanguard", "robinhood", "betterment"]))
                {
                    "investment"
                } else if has(&["cash", "wallet"]) {
                    "cash"
                } else {
                    "unsure"
                })
            }
            "monarch_category_map" => {
                let src = req.context["source_category"]
                    .as_str()
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                let src_words: Vec<&str> = src
                    .split(|c: char| !c.is_alphanumeric())
                    .filter(|w| !w.is_empty())
                    .collect();
                let candidates: Vec<&str> = req
                    .labels
                    .iter()
                    .map(String::as_str)
                    .filter(|l| *l != "create_new" && *l != "unsure")
                    .collect();
                if src_words.is_empty() {
                    Some("unsure")
                } else {
                    // 1. Direct token overlap against existing Hearth category labels.
                    let mut best: Option<(&str, usize)> = None;
                    for &cand in &candidates {
                        let cand_words: Vec<&str> = cand
                            .split(|c: char| !c.is_alphanumeric())
                            .filter(|w| !w.is_empty())
                            .collect();
                        let overlap = src_words
                            .iter()
                            .filter(|w| cand_words.contains(w))
                            .count();
                        if overlap > 0 && best.is_none_or(|(_, b)| overlap > b) {
                            best = Some((cand, overlap));
                        }
                    }
                    // 2. Semantic synonym buckets when no literal word overlaps.
                    if best.is_none() {
                        const GROUPS: &[&[&str]] = &[
                            &["coffee", "cafe", "restaurant", "restaurants", "dining", "bars", "bar", "takeout", "drinks", "fast"],
                            &["grocery", "groceries", "supermarket", "supermarkets"],
                            &["gas", "fuel", "auto", "car", "parking", "transit", "transport", "transportation", "uber", "lyft", "tolls"],
                            &["paycheck", "paychecks", "salary", "wages", "income", "bonus"],
                            &["rent", "mortgage", "housing"],
                            &["utilities", "utility", "electric", "water", "internet", "phone", "telecom"],
                            &["insurance", "insurances"],
                            &["health", "medical", "doctor", "dental", "pharmacy", "healthcare"],
                            &["travel", "flight", "flights", "hotel", "hotels", "airline", "vacation"],
                            &["entertainment", "streaming", "movies", "music", "subscriptions", "subscription"],
                            &["shopping", "clothing", "clothes", "electronics", "merchandise"],
                            &["transfer", "transfers", "payment", "payments"],
                        ];
                        for group in GROUPS {
                            if src_words.iter().any(|w| group.contains(w)) {
                                if let Some(&cand) = candidates.iter().find(|cand| {
                                    cand.split(|c: char| !c.is_alphanumeric())
                                        .any(|w| group.contains(&w))
                                }) {
                                    best = Some((cand, 1));
                                    break;
                                }
                            }
                        }
                    }
                    if let Some((cand, _)) = best {
                        Some(cand)
                    } else if src_words
                        .iter()
                        .all(|w| matches!(*w, "misc" | "miscellaneous" | "other" | "general" | "uncategorized" | "unknown"))
                    {
                        Some("unsure")
                    } else {
                        Some("create_new")
                    }
                }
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

    #[tokio::test]
    async fn mock_provider_uses_monarch_account_structural_clues() {
        let provider = MockDecisionProvider::default();
        let labels: Vec<String> = [
            "checking",
            "savings",
            "credit",
            "investment",
            "loan",
            "mortgage",
            "cash",
            "real_estate",
            "vehicle",
            "valuable",
            "other_asset",
            "other",
            "unsure",
        ]
        .into_iter()
        .map(String::from)
        .collect();

        for (ctx, expected) in [
            (
                serde_json::json!({
                    "product": "lexus gx luxury", "institution": "", "type": "", "subtype": "",
                    "balance_sign": "positive", "has_transactions": false, "has_balances": true,
                    "starts_with_year": true, "starts_with_street_number": true
                }),
                "vehicle",
            ),
            (
                serde_json::json!({
                    "product": "hunters run dr", "institution": "", "type": "", "subtype": "",
                    "balance_sign": "positive", "has_transactions": false, "has_balances": true,
                    "starts_with_year": false, "starts_with_street_number": true
                }),
                "real_estate",
            ),
            (
                serde_json::json!({
                    "product": "alv dividend", "institution": "", "type": "", "subtype": "",
                    "balance_sign": "positive", "has_transactions": true, "has_balances": true,
                    "starts_with_year": false, "starts_with_street_number": false
                }),
                "investment",
            ),
            (
                serde_json::json!({
                    "product": "apple card", "institution": "", "type": "", "subtype": "",
                    "balance_sign": "negative", "has_transactions": true, "has_balances": true,
                    "starts_with_year": false, "starts_with_street_number": false
                }),
                "credit",
            ),
            (
                serde_json::json!({
                    "product": "mystery account", "institution": "", "type": "", "subtype": "",
                    "balance_sign": "positive", "has_transactions": false, "has_balances": true,
                    "starts_with_year": false, "starts_with_street_number": false
                }),
                "unsure",
            ),
            (
                serde_json::json!({
                    "product": "", "institution": "", "type": "", "subtype": "",
                    "balance_sign": "positive", "has_transactions": false, "has_balances": true,
                    "starts_with_year": false, "starts_with_street_number": true,
                    "has_street_suffix": true
                }),
                "real_estate",
            ),
            (
                serde_json::json!({
                    "product": "", "institution": "", "type": "", "subtype": "",
                    "balance_sign": "positive", "has_transactions": false, "has_balances": true,
                    "starts_with_year": false, "starts_with_street_number": true,
                    "has_street_suffix": false
                }),
                "unsure",
            ),
            (
                serde_json::json!({
                    "product": "hunters run dr", "institution": "", "type": "", "subtype": "",
                    "balance_sign": "negative", "has_transactions": false, "has_balances": true,
                    "starts_with_year": false, "starts_with_street_number": true
                }),
                "unsure",
            ),
            (
                serde_json::json!({
                    "product": "toyota financial services", "institution": "", "type": "", "subtype": "",
                    "balance_sign": "negative", "has_transactions": false, "has_balances": true,
                    "starts_with_year": false, "starts_with_street_number": false
                }),
                "loan",
            ),
            (
                serde_json::json!({
                    "product": "toyota financial services", "institution": "", "type": "", "subtype": "",
                    "balance_sign": "positive", "has_transactions": false, "has_balances": true,
                    "starts_with_year": false, "starts_with_street_number": false
                }),
                "loan",
            ),
            (
                serde_json::json!({
                    "product": "honda financial", "institution": "", "type": "", "subtype": "",
                    "balance_sign": "positive", "has_transactions": false, "has_balances": true,
                    "starts_with_year": false, "starts_with_street_number": false
                }),
                "loan",
            ),
            (
                serde_json::json!({
                    "product": "ford credit", "institution": "", "type": "", "subtype": "",
                    "balance_sign": "negative", "has_transactions": false, "has_balances": true,
                    "starts_with_year": false, "starts_with_street_number": false
                }),
                "loan",
            ),
            (
                serde_json::json!({
                    "product": "capital one auto finance", "institution": "", "type": "", "subtype": "",
                    "balance_sign": "negative", "has_transactions": false, "has_balances": true,
                    "starts_with_year": false, "starts_with_street_number": false
                }),
                "loan",
            ),
            (
                serde_json::json!({
                    "product": "gm financial", "institution": "", "type": "", "subtype": "",
                    "balance_sign": "negative", "has_transactions": false, "has_balances": true,
                    "starts_with_year": false, "starts_with_street_number": false
                }),
                "loan",
            ),
            (
                serde_json::json!({
                    "product": "honda civic", "institution": "", "type": "", "subtype": "",
                    "balance_sign": "positive", "has_transactions": false, "has_balances": true,
                    "starts_with_year": true, "starts_with_street_number": true
                }),
                "vehicle",
            ),
            (
                serde_json::json!({
                    "product": "ford visa card", "institution": "", "type": "", "subtype": "",
                    "balance_sign": "negative", "has_transactions": true, "has_balances": true,
                    "starts_with_year": false, "starts_with_street_number": false
                }),
                "credit",
            ),
        ] {
            let resp = provider
                .decide(&DecisionRequest {
                    task: "monarch_account_type".into(),
                    kind: DecisionKind::Choice,
                    prompt: "test".into(),
                    labels: labels.clone(),
                    context: ctx.clone(),
                })
                .await
                .unwrap();
            assert_eq!(resp.label, expected, "{ctx}");
        }
    }

    #[tokio::test]
    async fn mock_provider_monarch_duplicate_ignores_generic_tokens_and_tlds() {
        let provider = MockDecisionProvider::new("mock-local");
        let labels = vec!["same".into(), "separate".into(), "unsure".into()];
        for (a, b, days_apart, expected) in [
            ("Cinemark Theatres", "Cinemark USA", 1, "same"),
            ("SQ *Beans Coffee", "Beans Cafe", 1, "same"),
            ("amazon com", "walmart com", 1, "unsure"),
            ("AMAZON.COM", "WALMART.COM", 1, "unsure"),
            ("the home depot", "the coffee bean", 1, "unsure"),
            ("Cinemark USA", "Shell USA", 1, "unsure"),
            ("Apple Inc", "Target Inc", 1, "unsure"),
            ("Bar and Grill", "Pub and Kitchen", 1, "unsure"),
            ("Cinemark Theatres", "Cinemark USA", 2, "unsure"),
        ] {
            let resp = provider
                .decide(&DecisionRequest {
                    task: "monarch_duplicate".into(),
                    kind: DecisionKind::Choice,
                    prompt: "test".into(),
                    labels: labels.clone(),
                    context: serde_json::json!({
                        "source_merchant": a,
                        "bank_merchant": b,
                        "days_apart": days_apart,
                    }),
                })
                .await
                .unwrap();
            assert_eq!(resp.label, expected, "{a} vs {b} ({days_apart}d)");
        }
    }
}
