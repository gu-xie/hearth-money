//! Grounded financial Q&A (`QuerySpec` execution against SQLCipher),
//! plain-English rule drafting with dry-run previews, and `InsightsProvider`
//! implementations (OpenAI-compatible + local `MockInsightsProvider`).

pub mod provider;
pub mod qa;
pub mod rule_drafter;

pub use provider::{
    InsightsError, InsightsProvider, MockInsightsProvider, OpenAiCompatibleInsightsProvider,
};
pub use qa::{
    build_structured_result, execute_query_spec, format_cents_usd, format_grounded_answer,
    format_summary_context_for_llm, generate_follow_ups, infer_query_spec_from_question,
    infer_query_spec_from_question_with_context, load_household_category_names, QaError,
    QueryBreakdownRow, QueryResult,
};
pub use rule_drafter::{draft_rule_locally, validate_draft_rule, DraftedRulePreview};
