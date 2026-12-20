import { useEffect, useMemo, useState } from "react";
import type { CategoryMode, MonarchPreview } from "../../contracts/monarch";
import { Icon } from "../shared/Icon";
import { countLabel } from "./shared";
import type { Wizard } from "./useMonarch";

function defaultSessionTag(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `monarch-import-${y}-${m}-${d}`;
}

type StepProps = { w: Wizard; plan: MonarchPreview };
const modes: Array<{ id: CategoryMode; title: string; text: string }> = [
  { id: "hearth", title: "Use Hearth categories", text: "Apply your rules, reviewed merchants and local classification. Keep the Monarch category when there’s no match." },
  { id: "monarch", title: "Keep Monarch categories", text: "Reuse matching names and create missing categories. Blank entries stay available for review." },
  { id: "rebuild", title: "Recategorize from scratch", text: "Use only your Hearth rules, merchant history and local classification. Send unknowns to the ledger for review." },
];

export function CategoryStep({ w, plan }: StepProps) {
  const [search, setSearch] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [tagDraft, setTagDraft] = useState(w.input.session_tag ?? "");
  useEffect(() => {
    setTagDraft(w.input.session_tag ?? "");
  }, [w.input.session_tag]);
  const suggestedTag = useMemo(() => defaultSessionTag(), []);
  const hasPrivateAccounts = plan.accounts.some((a) => a.visibility === "private" && a.target && a.target !== "skip");
  const updateSessionTag = (value: string) => {
    setTagDraft(value);
    const trimmed = value.trim();
    w.edit({ session_tag: trimmed || null });
  };
  const counts = useMemo(() => {
    const result = new Map<string, Set<string>>();
    for (const row of plan.rows) {
      if (["excluded", "repeated", "review"].includes(row.status)) continue;
      const names = result.get(row.source_category) ?? new Set();
      names.add(row.category_name || "Needs review");
      result.set(row.source_category, names);
    }
    return result;
  }, [plan.rows]);
  const matches = Object.entries(plan.categories).filter(([name]) => (name || "Uncategorized").toLowerCase().includes(search.trim().toLowerCase()));
  const visible = showAll || search ? matches : matches.slice(0, 12);
  const previous = w.previousChoices;
  const reusable = Object.entries(previous?.category_mappings ?? {}).filter(([name, target]) =>
    Object.hasOwn(plan.categories, name) && (["source", "review"].includes(target) || w.options.categories.some((c) => c.id === target)));
  const offerPrevious = previous && (reusable.length || previous.category_mode !== "hearth" || previous.skip_tags) &&
    !w.example && w.input.category_mode === "hearth" && !w.input.skip_tags && !Object.keys(w.input.category_mappings).length;
  return (
    <section className="migration-panel">
      <h2 tabIndex={-1}>Choose how to categorize history</h2>
      <p>Preview changes across all dates. Category decisions run in your vault without sending your export to an AI provider.</p>
      {offerPrevious && (
        <div className="migration-note migration-between">
          <div>
            <strong>Another batch from the same export?</strong>
            <p>Reuse your category method and tag preference{reusable.length ? " along with " + countLabel(reusable.length, "matching category mapping") : ""}. Review status and changes to existing transactions stay separate.</p>
          </div>
          <button className="btn btn-sm" disabled={w.checking} onClick={() => w.edit({
            ...previous, category_mappings: Object.fromEntries(reusable),
          })}>Reuse previous choices</button>
        </div>
      )}
      <div className="migration-modes" role="radiogroup" aria-label="Categorization method">
        {modes.map((mode) => (
          <label className="migration-mode" data-selected={w.input.category_mode === mode.id} key={mode.id}>
            <strong><input type="radio" name="category-mode" checked={w.input.category_mode === mode.id}
              onChange={() => w.edit({ category_mode: mode.id })} />{mode.title}</strong>
            <span>{mode.text}</span>
          </label>
        ))}
      </div>
      <label className="migration-check">
        <input type="checkbox" checked={w.input.recategorize_matches} onChange={(e) => w.edit({ recategorize_matches: e.target.checked })} />
        <span><strong>Also recategorize matching transactions already in Hearth</strong>
          <span>Hearth fills blanks on first import. Reviewed, locked, hidden, split and paired entries keep their categories.</span>
        </span>
      </label>
      <label className="migration-check">
        <input type="checkbox" name="mark-reviewed" checked={w.input.mark_categorized_reviewed} onChange={(e) => w.edit({ mark_categorized_reviewed: e.target.checked })} />
        <span><strong>Mark new categorized history as reviewed</strong>
          <span>Keep these entries out of the review inbox and let them guide future merchant matches. Uncategorized and existing transactions keep their review status.</span>
        </span>
      </label>
      {plan.rows.some((row) => row.status !== "excluded" && row.tags?.length) && (
        <label className="migration-check">
          <input type="checkbox" name="include-tags" checked={!w.input.skip_tags} onChange={(e) => w.edit({ skip_tags: !e.target.checked })} />
          <span><strong>Include Monarch tags</strong>
            <span>Combine tags on matching transactions. Turning this off leaves existing tags in place.</span>
          </span>
        </label>
      )}
      {hasPrivateAccounts && (
        <p>Everyone in your household can see category and tag names, even for private accounts. Check any new names before saving.</p>
      )}
      {w.options.session_tags === true && (
        <div className="migration-cutoff">
          <label>
            <strong>Session tag</strong>
            <div className="migration-inline">
              <input
                type="text"
                className="input"
                aria-label="Session tag"
                placeholder={suggestedTag}
                value={tagDraft}
                onChange={(e) => updateSessionTag(e.target.value)}
              />
              {tagDraft.trim() !== suggestedTag && (
                <button type="button" className="btn btn-sm" onClick={() => updateSessionTag(suggestedTag)}>
                  Use “{suggestedTag}”
                </button>
              )}
              {tagDraft && (
                <button type="button" className="migration-link" onClick={() => updateSessionTag("")}>Clear</button>
              )}
            </div>
          </label>
          <p>Applied to every imported and matched transaction in this batch so you can filter or clean up this session later. Tag names are visible to your household.</p>
          {hasPrivateAccounts && tagDraft.trim() && (
            <p className="migration-warning">“{tagDraft.trim()}” will be visible to everyone in your household, including on private accounts.</p>
          )}
        </div>
      )}
      <div className="migration-between migration-counts">
        <div><h3>Category mapping</h3><p>Override the method for any category. The preview excludes duplicate rows from the final totals.</p></div>
        <input className="input" type="search" aria-label="Search categories" placeholder="Find a category" value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>
      {visible.map(([source, count]) => {
        const values = Array.from(counts.get(source) ?? []);
        const name = source || "Uncategorized";
        return (
          <div className="migration-category" key={source}>
            <div><strong>{name}</strong><p>{countLabel(count, "CSV row")}</p></div>
            <select className="select" aria-label={"Category for " + name}
              value={Object.hasOwn(w.input.category_mappings, source) ? w.input.category_mappings[source] : ""}
              onChange={(e) => {
                const mappings = { ...w.input.category_mappings };
                if (e.target.value) mappings[source] = e.target.value;
                else delete mappings[source];
                w.edit({ category_mappings: mappings });
              }}>
              <option value="">Use selected method</option>
              {source && <option value="source">Keep “{source}”</option>}
              <option value="review">Leave for review</option>
              <optgroup label="Hearth categories">
                {w.options.categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </optgroup>
            </select>
            <span className="migration-muted">{values.slice(0, 2).join(", ") || "No changes"}{values.length > 2 && " +" + (values.length - 2)}</span>
          </div>
        );
      })}
      {matches.length === 0 && <p>No matching categories.</p>}
      {matches.length > visible.length && <button className="migration-link" onClick={() => setShowAll(true)}>Show all {matches.length} categories</button>}
      <footer className="migration-actions">
        <button className="btn btn-ghost" onClick={() => w.setStep("accounts")}>Back to accounts</button>
        <span role="status">{w.checking ? "Applying categories…" : plan.summary.recategorized + " changed · " + plan.summary.uncategorized + " uncategorized"}</span>
        <button className="btn btn-primary" disabled={w.checking || w.stale} onClick={() => w.setStep(plan.summary.needs_review ? "transactions" : "review")}>
          {plan.summary.needs_review ? "Review transactions" : "Review import"} <Icon name="chevron-right" /></button>
      </footer>
    </section>
  );
}
