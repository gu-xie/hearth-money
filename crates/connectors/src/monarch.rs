//! Read Monarch Money exports without writing to the ledger. The vault plans a
//! single migration across all files, including transaction-only or balance-only exports.

use crate::{parse_amount_to_cents, parse_flexible_date, ConnectorError, ConnectorTransaction};
use hearth_core::types::{AccountType, AssetKind};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::io::Read;

/// Parsed Monarch Money `transactions.csv` payload ready for preview or database commit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MonarchTransactionsImport {
    pub transactions: Vec<ConnectorTransaction>,
    pub discovered_accounts: Vec<String>,
    pub discovered_categories: Vec<String>,
    pub discovered_tags: Vec<String>,
    pub warnings: Vec<String>,
}

/// One row from Monarch Money's `balance-history.csv`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MonarchBalanceRow {
    pub as_of_date: String,
    pub account_name: String,
    pub balance_cents: i64,
}

/// Parsed Monarch Money `balance-history.csv` payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MonarchBalancesImport {
    pub balances: Vec<MonarchBalanceRow>,
    pub discovered_accounts: Vec<String>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MonarchKind {
    Transactions,
    Balances,
}

const MAX_MONARCH_ROWS: usize = 100_000;
const MAX_MONARCH_WARNINGS: usize = 100;
const MAX_MONARCH_FIELD_BYTES: usize = 4_096;
const MAX_MONARCH_NOTES_BYTES: usize = 16_384;

#[derive(Debug)]
pub struct MonarchFile {
    pub kind: MonarchKind,
    /// A single-account export has no Account column. The caller must
    /// explicitly assign it before using its rows.
    pub needs_account: bool,
    /// For identifying ambiguous labels in a batch. Never expose IDs in diagnostics.
    pub account_ids: BTreeSet<(String, String)>,
    pub details: BTreeSet<(String, AccountDetails)>,
    pub transactions: Vec<ConnectorTransaction>,
    /// Aligned 1:1 with `transactions`; `true` when `Merchant` was absent/empty
    /// and `Original Statement` was promoted to `merchant_name`.
    pub merchant_from_statement: Vec<bool>,
    pub balances: Vec<MonarchBalanceRow>,
    pub warnings: Vec<String>,
    /// Total count of rejected/invalid rows, independent of warning truncation.
    pub invalid_rows: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct AccountDetails {
    pub institution: Option<String>,
    pub kind: Option<String>,
    pub subtype: Option<String>,
    pub closed: Option<bool>,
    pub closed_on: Option<String>,
    pub invalid_closed_on: bool,
    pub mask: Option<String>,
}

fn parse_export_amount(raw: &str) -> Option<i64> {
    // The bank parsers also accept loosely formatted OFX amounts. In an
    // export, stripping punctuation from "1,23" or "-12-" changes its value.
    let raw = raw.trim();
    let parens = raw.starts_with('(') && raw.ends_with(')');
    let inner = if parens {
        raw[1..raw.len() - 1].trim()
    } else {
        raw
    };
    let inner = inner.strip_prefix('$').unwrap_or(inner).trim_start();
    let (negative, digits) = if parens {
        (true, inner)
    } else if let Some(number) = inner.strip_prefix('-').or_else(|| inner.strip_suffix('-')) {
        (true, number.trim())
    } else {
        (false, inner.strip_prefix('+').unwrap_or(inner).trim_start())
    };
    let digits = digits.strip_prefix('$').unwrap_or(digits).trim_start();
    if raw.matches('$').count() > 1
        || !digits
            .bytes()
            .all(|c| c.is_ascii_digit() || matches!(c, b',' | b'.'))
    {
        return None;
    }
    let (whole, cents) = digits.split_once('.').unwrap_or((digits, ""));
    if !cents.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if whole.contains(',') {
        let mut groups = whole.split(',');
        if !(1..=3).contains(&groups.next()?.len()) || groups.any(|g| g.len() != 3) {
            return None;
        }
    }
    let cents = parse_amount_to_cents(digits).ok()?;
    (cents <= 9_007_199_254_740_991).then_some(if negative { -cents } else { cents })
}

fn export_date(raw: &str) -> Option<String> {
    // Do not let a damaged ISO date pass as an OFX timestamp.
    if raw.len() > 10 && raw.as_bytes()[4] == b'-' && raw.as_bytes()[7] == b'-' {
        if let Ok(timestamp) = chrono::DateTime::parse_from_rfc3339(raw) {
            return Some(timestamp.date_naive().to_string());
        }
        return ["%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%dT%H:%M:%S%.f"]
            .iter()
            .find_map(|fmt| chrono::NaiveDateTime::parse_from_str(raw, fmt).ok())
            .map(|timestamp| timestamp.date().to_string());
    }
    if raw.len() > 8 && raw.as_bytes()[..8].iter().all(|b| b.is_ascii_digit()) {
        return None;
    }
    parse_flexible_date(raw).ok()
}

/// Recognize files by their headers, never by their names. Do not pass a
/// transaction export through the balance parser just because it has Amount.
pub fn parse_monarch_export<R: Read>(
    reader: R,
    single_account: Option<&str>,
) -> Result<MonarchFile, ConnectorError> {
    use MonarchKind::*;
    let mut rdr = csv::ReaderBuilder::new()
        .trim(csv::Trim::All)
        .from_reader(reader);
    let headers: Vec<_> = rdr
        .headers()
        .map_err(|_| {
            ConnectorError::Parse("Could not read the CSV header. Export a UTF-8 CSV.".into())
        })?
        .iter()
        .map(|h| h.trim_start_matches('\u{feff}').trim().to_ascii_lowercase())
        .collect();
    let column = |names: &[&str]| -> Result<Option<usize>, ConnectorError> {
        let mut matches = headers
            .iter()
            .enumerate()
            .filter(|(_, h)| names.contains(&h.as_str()));
        let first = matches.next().map(|(index, _)| index);
        if matches.next().is_some() {
            return Err(ConnectorError::Parse(format!(
                "Duplicate {} column. Keep one column and try again.",
                names[0]
            )));
        }
        Ok(first)
    };
    let date =
        column(&["date"])?.ok_or_else(|| ConnectorError::Parse("Missing Date column.".into()))?;
    let merchant = column(&["merchant", "merchant name"])?;
    let original = column(&["original statement", "original description"])?;
    let category = column(&["category"])?;
    let notes = column(&["notes", "note"])?;
    let tags = column(&["tags"])?;
    let id = column(&["id", "transaction id"])?;
    let account = column(&["account", "account name"])?;
    let account_id = column(&["account id"])?;
    let institution = column(&["institution", "institution name", "financial institution"])?;
    let account_type = column(&["account type"])?;
    let subtype = column(&["account subtype", "account sub-type", "account sub type"])?;
    let status = column(&["account status", "account state"])?;
    let is_closed = column(&["closed", "is closed", "account closed", "is account closed"])?;
    let closure = column(&[
        "closed on",
        "closed date",
        "date closed",
        "closure date",
        "account closed date",
    ])?;
    let mask = column(&["account mask", "last four", "last 4"])?;
    let currency = column(&["currency"])?;
    let balance = column(&["balance", "account balance"])?;
    let amount = column(&["amount"])?;
    let kind = if merchant.is_some() || original.is_some() {
        Transactions
    } else if balance.is_some()
        || (amount.is_some()
            && headers.iter().all(|h| {
                matches!(
                    h.as_str(),
                    "amount"
                        | "date"
                        | "account"
                        | "account name"
                        | "currency"
                        | "institution"
                        | "institution name"
                        | "financial institution"
                        | "account type"
                        | "account subtype"
                        | "account sub-type"
                        | "account sub type"
                        | "account status"
                        | "account state"
                        | "is closed"
                        | "closed"
                        | "account closed"
                        | "is account closed"
                        | "closed on"
                        | "closed date"
                        | "date closed"
                        | "closure date"
                        | "account closed date"
                        | "account mask"
                        | "last four"
                        | "last 4"
                        | "account id"
                )
            }))
    {
        Balances
    } else {
        return Err(ConnectorError::Parse("Expected a Monarch transaction CSV with Merchant or a balance CSV with Balance. Use Bank CSV for a bank statement.".into()));
    };
    let value = match kind {
        Transactions => {
            amount.ok_or_else(|| ConnectorError::Parse("Missing Amount column.".into()))?
        }
        Balances => balance
            .or(amount)
            .ok_or_else(|| ConnectorError::Parse("Missing Balance column.".into()))?,
    };
    let assigned = single_account.map(str::trim).filter(|s| !s.is_empty());
    let mut file = MonarchFile {
        kind,
        needs_account: account.is_none() && assigned.is_none(),
        account_ids: BTreeSet::new(),
        details: BTreeSet::new(),
        transactions: Vec::new(),
        merchant_from_statement: Vec::new(),
        balances: Vec::new(),
        warnings: Vec::new(),
        invalid_rows: 0,
    };
    let mut warnings_truncated = false;
    let mut push_warning = |warnings: &mut Vec<String>, invalid_rows: &mut usize, msg: String| {
        *invalid_rows += 1;
        if warnings.len() < MAX_MONARCH_WARNINGS {
            warnings.push(msg);
        } else if !warnings_truncated {
            warnings_truncated = true;
            warnings.push(format!(
                "Additional warnings omitted (showing first {MAX_MONARCH_WARNINGS})."
            ));
        }
    };
    let mut missing_names = false;
    let mut row_count = 0usize;
    for (index, record) in rdr.records().enumerate() {
        row_count += 1;
        if row_count > MAX_MONARCH_ROWS {
            return Err(ConnectorError::Parse(format!(
                "This export exceeds the {MAX_MONARCH_ROWS} row limit. Split it into smaller files."
            )));
        }
        let row = index + 2;
        let Ok(record) = record else {
            push_warning(
                &mut file.warnings,
                &mut file.invalid_rows,
                format!("Row {row} has invalid CSV or a different column count."),
            );
            continue;
        };
        if record.iter().all(str::is_empty) {
            continue;
        }
        let field = |col: Option<usize>| col.and_then(|i| record.get(i)).filter(|s| !s.is_empty());
        let account_name = if account.is_none() {
            assigned.unwrap_or_default()
        } else if let Some(name) = field(account).or(assigned) {
            name
        } else {
            missing_names = true;
            push_warning(
                &mut file.warnings,
                &mut file.invalid_rows,
                format!("Row {row} has no account name."),
            );
            continue;
        };
        if account_name.len() > MAX_MONARCH_FIELD_BYTES {
            push_warning(
                &mut file.warnings,
                &mut file.invalid_rows,
                format!("Row {row} has an account name that is too long."),
            );
            continue;
        }
        let Some(posted_date) = export_date(&record[date]) else {
            push_warning(
                &mut file.warnings,
                &mut file.invalid_rows,
                format!("Row {row} has an invalid date."),
            );
            continue;
        };
        let raw = &record[value];
        if field(currency).is_some_and(|s| !s.eq_ignore_ascii_case("USD"))
            || raw.contains(['€', '£'])
        {
            push_warning(
                &mut file.warnings,
                &mut file.invalid_rows,
                format!("Row {row} is not in USD."),
            );
            continue;
        }
        let Some(cents) = parse_export_amount(raw) else {
            push_warning(
                &mut file.warnings,
                &mut file.invalid_rows,
                format!("Row {row} has an invalid amount."),
            );
            continue;
        };
        if let Some(id) = field(account_id) {
            file.account_ids.insert((account_name.into(), id.into()));
        }
        if [
            institution,
            account_type,
            subtype,
            mask,
            status,
            is_closed,
            closure,
        ]
        .iter()
        .any(Option::is_some)
        {
            // Never interpret a transaction's generic Status (e.g. settled)
            // as account status. Preserve conflicting account hints for review.
            let parse_status = |s: &str| match s.trim().to_ascii_lowercase().as_str() {
                "closed" | "cancelled" | "canceled" | "paid off" | "true" | "yes" | "1" => {
                    Some(true)
                }
                "open" | "active" | "false" | "no" | "0" => Some(false),
                _ => None,
            };
            let flag = field(is_closed).and_then(parse_status);
            let state = field(status).and_then(parse_status);
            let raw_closure = field(closure);
            let parsed_closure = raw_closure.and_then(export_date);
            let invalid_closed_on = raw_closure.is_some() && parsed_closure.is_none();
            let details = AccountDetails {
                institution: field(institution).map(str::to_owned),
                kind: field(account_type).map(str::to_owned),
                subtype: field(subtype).map(str::to_owned),
                closed: flag.or(state),
                closed_on: parsed_closure,
                invalid_closed_on,
                mask: field(mask)
                    .map(|s| s.trim_start_matches(['*', '•', 'X', 'x', ' ']))
                    .filter(|s| s.len() == 4 && s.bytes().all(|b| b.is_ascii_digit()))
                    .map(str::to_owned),
            };
            if state.is_some() && flag.is_some() && state != flag {
                file.details.insert((
                    account_name.into(),
                    AccountDetails {
                        closed: state,
                        ..Default::default()
                    },
                ));
            }
            file.details.insert((account_name.into(), details));
        }
        if kind == Balances {
            file.balances.push(MonarchBalanceRow {
                as_of_date: posted_date,
                account_name: account_name.to_string(),
                balance_cents: cents,
            });
            continue;
        }
        let from_statement = field(merchant).is_none();
        let Some(merchant_name) = field(merchant).or_else(|| field(original)) else {
            push_warning(
                &mut file.warnings,
                &mut file.invalid_rows,
                format!("Row {row} has no merchant or original statement."),
            );
            continue;
        };
        let raw_name = field(original).unwrap_or(merchant_name);
        if merchant_name.len() > MAX_MONARCH_FIELD_BYTES
            || raw_name.len() > MAX_MONARCH_FIELD_BYTES
            || field(notes).is_some_and(|n| n.len() > MAX_MONARCH_NOTES_BYTES)
        {
            push_warning(
                &mut file.warnings,
                &mut file.invalid_rows,
                format!("Row {row} has a text field that exceeds the maximum allowed length."),
            );
            continue;
        }
        file.merchant_from_statement.push(from_statement);
        file.transactions.push(ConnectorTransaction {
            external_id: field(id).map(str::to_owned),
            account_external_id: account_name.to_string(),
            posted_date,
            authorized_date: None,
            amount_cents: cents,
            currency: "USD".into(),
            raw_name: raw_name.to_string(),
            merchant_name: merchant_name.to_string(),
            is_pending: false,
            category_hint: field(category).map(str::to_owned),
            notes: field(notes).map(str::to_owned),
            tags: field(tags)
                .unwrap_or_default()
                .split([',', ';'])
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect(),
        });
    }
    if missing_names && file.transactions.is_empty() && file.balances.is_empty() {
        file.needs_account = true;
    }
    Ok(file)
}

fn distinct<'a>(items: impl Iterator<Item = &'a String>) -> Vec<String> {
    items
        .cloned()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

pub fn parse_monarch_transactions_csv<R: Read>(
    reader: R,
) -> Result<MonarchTransactionsImport, ConnectorError> {
    let file = parse_monarch_export(reader, None)?;
    if file.kind != MonarchKind::Transactions || file.needs_account {
        return Err(ConnectorError::Parse(
            "Expected a transaction export with an Account column.".into(),
        ));
    }
    let transactions = file.transactions;
    Ok(MonarchTransactionsImport {
        discovered_accounts: distinct(transactions.iter().map(|r| &r.account_external_id)),
        discovered_categories: distinct(
            transactions.iter().filter_map(|r| r.category_hint.as_ref()),
        ),
        discovered_tags: distinct(transactions.iter().flat_map(|r| &r.tags)),
        transactions,
        warnings: file.warnings,
    })
}

pub fn parse_monarch_balances_csv<R: Read>(
    reader: R,
) -> Result<MonarchBalancesImport, ConnectorError> {
    let file = parse_monarch_export(reader, None)?;
    if file.kind != MonarchKind::Balances || file.needs_account {
        return Err(ConnectorError::Parse(
            "Expected a balance export with an Account column.".into(),
        ));
    }
    Ok(MonarchBalancesImport {
        discovered_accounts: distinct(file.balances.iter().map(|r| &r.account_name)),
        balances: file.balances,
        warnings: file.warnings,
    })
}

pub fn infer_monarch_account_type(name: &str) -> AccountType {
    monarch_type_hint(name).unwrap_or(AccountType::Checking)
}

/// An unknown name is not evidence that an account is a checking account.
pub fn monarch_type_hint(name: &str) -> Option<AccountType> {
    let lower = name.to_ascii_lowercase();
    let words: Vec<&str> = lower
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect();
    let has_word = |list: &[&str]| list.iter().any(|w| words.contains(w));
    let is_auto = has_word(&["auto"]);
    const AUTO_LENDER_MAKES: &[&str] = &[
        "tesla", "lexus", "toyota", "honda", "ford", "chevrolet", "chevy", "bmw", "mercedes",
        "audi", "porsche", "rivian", "lucid", "subaru", "mazda", "nissan", "jeep", "volvo",
        "acura", "infiniti", "cadillac", "gmc", "gm", "dodge", "ram", "hyundai", "kia",
        "volkswagen", "vw", "rover", "genesis", "polestar", "buick", "chrysler", "lincoln",
        "mercury", "saturn", "mini",
    ];
    let has_card_signal = lower.contains("card")
        || lower.contains("sapphire")
        || lower.contains("amex")
        || lower.contains("visa")
        || lower.contains("mastercard")
        || lower.contains("apple card")
        || lower.contains("charge card")
        || lower.contains("gold card")
        || has_word(&[
            "discover", "freedom", "venture", "platinum", "citi", "barclays",
        ]);
    let is_auto_lender = lower.contains("auto finance")
        || lower.contains("auto financing")
        || (is_auto
            && has_word(&[
                "finance",
                "financial",
                "financing",
                "lending",
                "credit",
                "acceptance",
            ]))
        || (has_word(AUTO_LENDER_MAKES)
            && has_word(&[
                "financial",
                "finance",
                "financing",
                "lending",
                "acceptance",
                "credit",
            ])
            && !lower.contains("credit union")
            && !has_card_signal);
    Some(if lower.contains("checking") || lower.contains("debit") {
        AccountType::Checking
    } else if lower.contains("saving") || lower.contains("hysa") || lower.contains("money market") {
        AccountType::Savings
    } else if lower.contains("mortgage") {
        AccountType::Mortgage
    } else if lower.contains("loan")
        || lower.contains("line of credit")
        || lower.contains("heloc")
        || is_auto_lender
    {
        AccountType::Loan
    } else if lower.contains("vanguard")
        || lower.contains("401k")
        || lower.contains("401(k)")
        || lower.contains("invest")
        || has_word(&["ira", "roth", "403b", "hsa", "529"])
        || lower.contains("brokerage")
    {
        AccountType::Investment
    } else if has_card_signal
        || (!is_auto && lower.contains("capital one"))
        || lower.contains("credit") && !lower.contains("credit union")
    {
        AccountType::Credit
    } else if lower.contains("dividend")
        || lower.contains("reinvestment")
        || lower.contains("e-trade")
        || lower.contains("457(b)")
        || has_word(&[
            "espp",
            "rsu",
            "stock",
            "stocks",
            "equity",
            "treasury",
            "annuity",
            "pension",
            "fidelity",
            "schwab",
            "etrade",
            "robinhood",
            "wealthfront",
            "betterment",
            "457b",
            "sep",
            "utma",
            "ugma",
            "trust",
        ])
    {
        AccountType::Investment
    } else if has_word(&["cash", "wallet"]) {
        AccountType::Cash
    } else if monarch_asset_kind(name).is_some() {
        AccountType::Other
    } else {
        return None;
    })
}

pub fn monarch_asset_kind(name: &str) -> Option<AssetKind> {
    let lower = name.to_lowercase().replace(['_', '-'], " ");
    let words: BTreeSet<_> = lower.split(|c: char| !c.is_alphanumeric()).collect();
    let has = |list: &[&str]| list.iter().any(|s| words.contains(s));
    if has(&[
        "financial",
        "finance",
        "financing",
        "services",
        "servicing",
        "capital",
        "bank",
        "funding",
        "lending",
        "lender",
        "acceptance",
        "motors",
        "credit",
        "loan",
        "lease",
        "mortgage",
        "heloc",
        "line",
        "debt",
        "card",
        "savings",
        "checking",
        "fund",
        "insurance",
        "payment",
    ]) {
        return None;
    }
    const VEHICLE_MAKES: &[&str] = &[
        "tesla",
        "lexus",
        "toyota",
        "honda",
        "ford",
        "chevrolet",
        "chevy",
        "bmw",
        "mercedes",
        "audi",
        "porsche",
        "rivian",
        "lucid",
        "subaru",
        "mazda",
        "nissan",
        "jeep",
        "volvo",
        "acura",
        "infiniti",
        "cadillac",
        "gmc",
        "dodge",
        "ram",
        "hyundai",
        "kia",
        "volkswagen",
        "vw",
        "rover",
        "genesis",
        "polestar",
        "buick",
        "chrysler",
        "lincoln",
    ];
    const STREET_SUFFIXES: &[&str] = &[
        "dr",
        "drive",
        "st",
        "street",
        "ave",
        "avenue",
        "rd",
        "road",
        "ln",
        "lane",
        "ct",
        "court",
        "way",
        "blvd",
        "boulevard",
        "pl",
        "place",
        "cir",
        "circle",
        "trl",
        "trail",
        "pkwy",
        "parkway",
        "ter",
        "terrace",
        "loop",
        "stream",
        "creek",
        "ridge",
        "run",
        "heights",
        "pass",
        "bend",
        "cove",
        "crossing",
        "xing",
    ];
    let trimmed = name.trim();
    let digit_len = trimmed.bytes().take_while(|b| b.is_ascii_digit()).count();
    let starts_with_street_num = (1..=6).contains(&digit_len)
        && trimmed
            .as_bytes()
            .get(digit_len)
            .is_some_and(|b| b.is_ascii_whitespace());
    let has_vehicle_make = has(VEHICLE_MAKES);
    let has_model_year = words.iter().any(|w| {
        w.len() == 4
            && w.bytes().all(|b| b.is_ascii_digit())
            && w.parse::<u16>().is_ok_and(|y| (1980..=2035).contains(&y))
    });
    let explicit_vehicle_word = has(&[
        "vehicle",
        "vehicles",
        "car",
        "truck",
        "suv",
        "sedan",
        "coupe",
        "van",
        "auto",
        "automobile",
        "motorcycle",
    ]);
    let non_empty_word_count = words.iter().filter(|w| !w.is_empty()).count();
    let starts_with_model_year = digit_len == 4
        && trimmed[..4]
            .parse::<u16>()
            .is_ok_and(|y| (1980..=2035).contains(&y))
        && has_vehicle_make;

    if has(&["home", "house", "residence", "property", "condo"])
        || lower.contains("real estate")
        || lower == "realestate"
    {
        Some(AssetKind::RealEstate)
    } else if explicit_vehicle_word {
        Some(AssetKind::Vehicle)
    } else if starts_with_street_num
        && !starts_with_model_year
        && has(STREET_SUFFIXES)
        && !has(&["rent", "hoa", "utility", "utilities"])
    {
        Some(AssetKind::RealEstate)
    } else if has_vehicle_make
        && (has_model_year || explicit_vehicle_word || non_empty_word_count >= 2)
    {
        Some(AssetKind::Vehicle)
    } else if has(&["valuables", "valuable", "collectibles", "jewelry"]) {
        Some(AssetKind::Valuable)
    } else if lower == "other asset" || lower == "other assets" {
        Some(AssetKind::OtherAsset)
    } else {
        None
    }
}

/// Bundled synthetic Monarch Money `transactions.csv` fixture for 1-click demo import testing.
pub const SAMPLE_MONARCH_TRANSACTIONS_CSV: &str = "\
Date,Merchant,Category,Account,Original Statement,Notes,Amount,Tags
2026-11-01,Direct Deposit - Acme Corp,Paychecks,Joint Checking,ACH CREDIT ACME CORP PAYROLL,Biweekly payroll,4250.00,Income
2026-11-02,Trader Joe's,Groceries,Joint Sapphire Card,TRADER JOE S #142 SAN FRANCISCO,Weekly groceries,-134.82,Household
2026-11-04,Blue Bottle Coffee,Coffee & Cafes,Joint Sapphire Card,SQ *BLUE BOTTLE COFFEE,, -6.75,
2026-11-06,Osteria Mozza,Dining,Joint Sapphire Card,TST* OSTERIA MOZZA,Date night with Sam,-148.50,\"Date Night,Shared\"
2026-11-09,PG&E Utilities,Utilities,Joint Checking,PGE WEB ONLINE PMT,Monthly electric & gas,-168.40,Recurring
2026-11-12,Spotify,Subscriptions,Amex Personal Gold,SPOTIFY USA,Duo plan,-16.99,Recurring
2026-11-15,Direct Deposit - Acme Corp,Paychecks,Joint Checking,ACH CREDIT ACME CORP PAYROLL,Biweekly payroll,4250.00,Income
2026-11-18,Whole Foods Market,Groceries,Joint Sapphire Card,WHOLEFDS MKT 10293,Thanksgiving prep,-214.30,\"Household,Holiday\"
2026-11-22,Alaska Airlines,Travel,Joint Sapphire Card,ALASKA AIR 0272199381,Holiday flights,-482.00,\"Travel,Holiday\"
2026-11-28,Ally Bank Interest,Dividends & Interest,High-Yield Savings,INTEREST PAYMENT,Monthly HYSA interest,142.15,Income
";

/// Bundled synthetic Monarch Money `balance-history.csv` fixture for 1-click demo import testing.
pub const SAMPLE_MONARCH_BALANCES_CSV: &str = "\
Date,Amount,Account
2026-10-31,12450.00,Joint Checking
2026-10-31,-2140.25,Joint Sapphire Card
2026-10-31,38500.00,High-Yield Savings
2026-10-31,-640.10,Amex Personal Gold
2026-11-30,14250.00,Joint Checking
2026-11-30,-2845.00,Joint Sapphire Card
2026-11-30,39142.15,High-Yield Savings
2026-11-30,-924.00,Amex Personal Gold
";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_sample_exports() {
        let tx =
            parse_monarch_transactions_csv(SAMPLE_MONARCH_TRANSACTIONS_CSV.as_bytes()).unwrap();
        assert_eq!(tx.transactions.len(), 10);
        assert!(tx.warnings.is_empty());
        assert_eq!(tx.discovered_accounts.len(), 4);
        assert!(tx.discovered_tags.contains(&"Date Night".to_string()));
        assert!(tx.discovered_tags.contains(&"Holiday".to_string()));
        let bal = parse_monarch_balances_csv(SAMPLE_MONARCH_BALANCES_CSV.as_bytes()).unwrap();
        assert_eq!(bal.balances.len(), 8);
        assert!(bal.warnings.is_empty());
    }

    #[test]
    fn header_order_single_account_and_diagnostics() {
        let csv = "\u{feff}Amount,Date,Id,Merchant,Original Statement,Notes,Tags\r\n\"($1,234.50)\",11/01/2025,001,Store,POS DEBIT STORE,\"One,\nTwo\",A;B\r\nx,2025-11-02,002,C,D,E,F";
        let file = parse_monarch_export(csv.as_bytes(), Some("Everyday")).unwrap();
        assert!(!file.needs_account);
        let tx = &file.transactions[0];
        assert_eq!(tx.account_external_id, "Everyday");
        assert_eq!(tx.external_id.as_deref(), Some("001"));
        assert_eq!(tx.amount_cents, -123450);
        assert_eq!(tx.notes.as_deref(), Some("One,\nTwo"));
        assert_eq!(tx.tags, ["A", "B"]);
        assert_eq!(file.warnings.len(), 1);
        let b = parse_monarch_export("Date,Balance\n2025-11-01,(300)".as_bytes(), None).unwrap();
        assert!(b.needs_account);
        assert_eq!(b.balances[0].balance_cents, -30000);
        assert!(parse_monarch_export("Date,Account,Amount,Amount".as_bytes(), None).is_err());
        assert!(parse_monarch_export("Date,Description,Amount".as_bytes(), None).is_err());
    }

    #[test]
    fn reject_damaged_values_and_avoid_misleading_account_types() {
        for bad in [
            "-12-",
            "(+12)",
            "(-45.90)",
            "$$",
            "$1$2",
            "1,23",
            "12 3",
            "4.0,3",
            "abc",
            "9.0.1",
            "0x08",
            "1e3",
            "(\u{2603})",
            "9,007,199,254,741,000.99",
        ] {
            assert_eq!(parse_export_amount(bad), None, "{bad}");
        }
        for good in [
            "-$1,200.70",
            "$-1,200.70",
            "($1,200.70)",
            "1,200.7-",
            "-1200.70",
        ] {
            assert_eq!(parse_export_amount(good), Some(-120070), "{good}");
        }
        assert_eq!(
            export_date("2025-03-10T10:11:12-05:00").as_deref(),
            Some("2025-03-10")
        );
        for bad in ["2025-03-10oops", "2025010112", "2025-02-29", "2025-03-💰"] {
            assert!(export_date(bad).is_none(), "{bad}");
        }
        for (name, expected) in [
            ("Credit Union Checking", AccountType::Checking),
            ("Federal Credit Union Savings", AccountType::Savings),
            ("Debit Card", AccountType::Checking),
            ("Miranda Checking", AccountType::Checking),
            ("Roth IRA", AccountType::Investment),
            ("Old Visa", AccountType::Credit),
            ("Cash", AccountType::Cash),
            ("HELOC", AccountType::Loan),
        ] {
            assert_eq!(infer_monarch_account_type(name), expected);
        }
        let csv = "Date,Account,Balance\n2024-10-26,,10";
        assert!(
            parse_monarch_export(csv.as_bytes(), None)
                .unwrap()
                .needs_account
        );
        let parsed = parse_monarch_export(csv.as_bytes(), Some("Wallet")).unwrap();
        assert_eq!(parsed.balances[0].account_name, "Wallet");
    }

    #[test]
    fn invalid_rows_counter_is_uncapped_while_warnings_stay_bounded() {
        let mut content = String::from("Date,Account,Merchant,Amount\n");
        for i in 0..1_000 {
            content.push_str(&format!("not-a-date-{i},Checking,Store,-10.00\n"));
        }
        content.push_str("2025-03-01,Checking,Valid Store,-12.34\n");
        let parsed = parse_monarch_export(content.as_bytes(), None).unwrap();
        assert_eq!(parsed.transactions.len(), 1);
        assert_eq!(parsed.invalid_rows, 1_000);
        assert!(
            parsed.warnings.len() <= MAX_MONARCH_WARNINGS + 1,
            "warnings not bounded: {}",
            parsed.warnings.len()
        );
    }

    #[test]
    fn expanded_account_type_and_asset_kind_inference() {
        for (name, expected) in [
            ("Allianz Dividend Reinvestment", AccountType::Investment),
            ("ALV_DIVIDEND", AccountType::Investment),
            ("ALV_EQUITY", AccountType::Investment),
            ("Employer ESPP", AccountType::Investment),
            ("Company RSU", AccountType::Investment),
            ("Tech Stock", AccountType::Investment),
            ("Growth Stocks", AccountType::Investment),
            ("Treasury Direct", AccountType::Investment),
            ("Fixed Annuity", AccountType::Investment),
            ("State Pension", AccountType::Investment),
            ("Fidelity Individual", AccountType::Investment),
            ("Charles Schwab", AccountType::Investment),
            ("ETRADE Account", AccountType::Investment),
            ("E-TRADE Brokerage", AccountType::Investment),
            ("Robinhood", AccountType::Investment),
            ("Wealthfront", AccountType::Investment),
            ("Betterment", AccountType::Investment),
            ("457b Plan", AccountType::Investment),
            ("457(b) Deferred Comp", AccountType::Investment),
            ("SEP Account", AccountType::Investment),
            ("UTMA Kids", AccountType::Investment),
            ("UGMA Kids", AccountType::Investment),
            ("Revocable Trust", AccountType::Investment),
            ("Apple Card", AccountType::Credit),
            ("World Elite Mastercard", AccountType::Credit),
            ("Discover It", AccountType::Credit),
            ("Charge Card", AccountType::Credit),
            ("Chase Freedom Unlimited", AccountType::Credit),
            ("Capital One Venture X", AccountType::Credit),
            ("Amex Platinum", AccountType::Credit),
            ("Gold Card", AccountType::Credit),
            ("Citi Custom Cash", AccountType::Credit),
            ("Barclays Arrival", AccountType::Credit),
            ("Robinhood Gold Card", AccountType::Credit),
            ("Fidelity Rewards Visa", AccountType::Credit),
            ("Schwab Investor Checking", AccountType::Checking),
            ("Capital One Savings", AccountType::Savings),
            ("Barclays Savings", AccountType::Savings),
            ("Auto Loan", AccountType::Loan),
            ("Capital One Auto Loan", AccountType::Loan),
            ("Home Mortgage", AccountType::Mortgage),
            ("123 Main St Mortgage", AccountType::Mortgage),
            ("2024 Lexus GX Luxury", AccountType::Other),
            ("2021 Tesla Model Y Long Range", AccountType::Other),
            ("2024 Ford Way", AccountType::Other),
            ("10206 Hunters Run Dr", AccountType::Other),
            ("307 Ringtail Stream", AccountType::Other),
            ("456 Lincoln Ave", AccountType::Other),
        ] {
            assert_eq!(monarch_type_hint(name), Some(expected), "{name}");
        }

        for (name, expected) in [
            ("2024 Lexus GX Luxury", Some(AssetKind::Vehicle)),
            ("2021 Tesla Model Y Long Range", Some(AssetKind::Vehicle)),
            ("2023 Rivian R1S", Some(AssetKind::Vehicle)),
            ("2024 Ford Way", Some(AssetKind::Vehicle)),
            ("10206 Hunters Run Dr", Some(AssetKind::RealEstate)),
            ("307 Ringtail Stream", Some(AssetKind::RealEstate)),
            ("456 Lincoln Ave", Some(AssetKind::RealEstate)),
            ("123 Main St", Some(AssetKind::RealEstate)),
            ("2024 Tesla Lease", None),
            ("2024 Honda Payment", None),
            ("2024 Ford Auto Loan", None),
            ("123 Main St Mortgage", None),
            ("123 Main St HOA", None),
            ("123 Main St Rent", None),
            ("456 Oak Ave Utilities", None),
            ("Auto Loan", None),
            ("Home Mortgage", None),
            ("1234567 Too Long St", None),
            ("Mystery Account", None),
        ] {
            assert_eq!(monarch_asset_kind(name), expected, "{name}");
        }

        assert_eq!(monarch_asset_kind("Toyota Financial Services"), None);
        assert_eq!(monarch_asset_kind("Capital One Auto Finance"), None);
        assert_eq!(monarch_asset_kind("Ford Credit"), None);
        assert_eq!(monarch_asset_kind("Honda Financial"), None);
        assert_eq!(monarch_asset_kind("Honda"), None);
        assert_eq!(monarch_asset_kind("Tesla Motors"), None);
        assert_eq!(monarch_asset_kind("2024 Lexus GX Luxury"), Some(AssetKind::Vehicle));
        assert_eq!(monarch_asset_kind("2021 Tesla Model Y Long Range"), Some(AssetKind::Vehicle));
        assert_eq!(monarch_asset_kind("10206 Hunters Run Dr"), Some(AssetKind::RealEstate));
        assert_eq!(monarch_asset_kind("307 Ringtail Stream"), Some(AssetKind::RealEstate));
        assert_eq!(monarch_asset_kind("Home Mortgage"), None);
        assert_eq!(monarch_asset_kind("Auto Loan"), None);

        assert_eq!(monarch_type_hint("Capital One Auto Finance"), Some(AccountType::Loan));
        assert_ne!(monarch_type_hint("Capital One Auto Finance"), Some(AccountType::Credit));
        for lender in [
            "Toyota Financial Services",
            "Honda Financial",
            "Ford Credit",
            "Capital One Auto Finance",
            "GM Financial",
        ] {
            assert_eq!(monarch_type_hint(lender), Some(AccountType::Loan), "{lender}");
            assert_ne!(monarch_type_hint(lender), Some(AccountType::Credit), "{lender}");
            assert_eq!(monarch_asset_kind(lender), None, "{lender}");
        }
        assert_eq!(monarch_type_hint("Ford Credit Union"), None);
        assert_eq!(monarch_type_hint("Ford Visa Card"), Some(AccountType::Credit));
        assert_eq!(monarch_asset_kind("2024 Lexus GX Luxury"), Some(AssetKind::Vehicle));
        assert_eq!(monarch_asset_kind("2022 Honda Civic"), Some(AssetKind::Vehicle));
        assert_eq!(monarch_type_hint("2024 Lexus GX Luxury"), Some(AccountType::Other));
        assert_eq!(monarch_type_hint("2022 Honda Civic"), Some(AccountType::Other));
        assert_eq!(monarch_type_hint("Mystery Account"), None);
    }
}
