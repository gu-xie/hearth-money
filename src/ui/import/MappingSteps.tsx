import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../contracts/api";
import type { CategoryMode, MonarchPreview, ReviewAnswer } from "../../contracts/monarch";
import { Icon } from "../shared/Icon";
import {
  categoryQuestions,
  confidence,
  DecisionAssist,
  questionKey,
  useDecisionAssist,
} from "./DecisionAssist";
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

type AutoMappedCategoryEntry = {
  target: string;
  confidence: number;
  kind: "existing" | "new";
  label: string;
};

export function CategoryStep({ w, plan }: StepProps) {
  const [search, setSearch] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [tagDraft, setTagDraft] = useState(w.input.session_tag ?? "");
  const [autoMapped, setAutoMapped] = useState<Record<string, AutoMappedCategoryEntry>>({});
  const manualOverridesRef = useRef<Set<string>>(new Set());

  // Inline quick category creator right inside Monarch category mapping
  const [showNewCat, setShowNewCat] = useState(false);
  const [newCatName, setNewCatName] = useState("");
  const [newCatGroup, setNewCatGroup] = useState("Lifestyle");
  const [newCatKind, setNewCatKind] = useState<"expense" | "income" | "transfer">("expense");
  const [creatingCat, setCreatingCat] = useState(false);
  const [newCatError, setNewCatError] = useState<string | null>(null);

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

  const advisor = useDecisionAssist(w.options.decision_review);
  const categoryItems = useMemo(
    () => (w.options.decision_review?.category_mapping ? categoryQuestions(plan, w.options.categories) : []),
    [plan, w.options.categories, w.options.decision_review?.category_mapping],
  );
  const decisionQuestions = useMemo(() => categoryItems.map((i) => i.question), [categoryItems]);
  const questionBySource = useMemo(
    () => new Map(categoryItems.map((i) => [i.source, i.question])),
    [categoryItems],
  );
  const catById = useMemo(
    () => new Map(w.options.categories.map((c) => [c.id, c])),
    [w.options.categories],
  );
  const existingGroups = useMemo(
    () => Array.from(new Set(w.options.categories.map((c) => c.group_name).filter(Boolean))).sort(),
    [w.options.categories],
  );

  const applyCategorySuggestions = useCallback(
    (collected: Map<string, ReviewAnswer>) => {
      if (!collected.size) return;
      const min = advisor.provider?.minimum ?? 0.9;
      const addedEntries: Record<string, AutoMappedCategoryEntry> = {};
      w.edit((liveInput) => {
        const nextMappings = { ...liveInput.category_mappings };
        let anyChanged = false;
        for (const item of categoryItems) {
          if (
            manualOverridesRef.current.has(item.source) ||
            Object.hasOwn(liveInput.category_mappings, item.source)
          ) {
            continue;
          }
          const ans = collected.get(questionKey(item.question));
          if (!ans || ans.confidence < min || ans.label === "unsure") continue;
          if (ans.label === "source") {
            nextMappings[item.source] = "source";
            addedEntries[item.source] = {
              target: "source",
              confidence: ans.confidence,
              kind: "new",
              label: item.source,
            };
            anyChanged = true;
          } else if (ans.label.startsWith("cat:")) {
            const catId = ans.label.slice(4);
            const cat = catById.get(catId);
            if (!cat) continue;
            nextMappings[item.source] = catId;
            addedEntries[item.source] = {
              target: catId,
              confidence: ans.confidence,
              kind: "existing",
              label: cat.name,
            };
            anyChanged = true;
          }
        }
        return anyChanged ? { category_mappings: nextMappings } : null;
      });
      if (Object.keys(addedEntries).length > 0) {
        setAutoMapped((prev) => ({ ...prev, ...addedEntries }));
      }
    },
    [advisor.provider?.minimum, catById, categoryItems, w],
  );

  const undoAutoMapped = () => {
    const keys = Object.keys(autoMapped);
    if (!keys.length) return;
    for (const k of keys) manualOverridesRef.current.add(k);
    w.edit((liveInput) => {
      const nextMappings = { ...liveInput.category_mappings };
      let changed = false;
      for (const k of keys) {
        const entry = autoMapped[k];
        if (entry && nextMappings[k] === entry.target) {
          delete nextMappings[k];
          changed = true;
        }
      }
      return changed ? { category_mappings: nextMappings } : null;
    });
    setAutoMapped({});
  };

  const handleCreateCategoryInline = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newCatName.trim();
    const group_name = newCatGroup.trim() || "Lifestyle";
    if (!name || creatingCat) return;
    setCreatingCat(true);
    setNewCatError(null);
    try {
      await api.createCategory({
        name,
        group_name,
        is_income: newCatKind === "income",
        is_transfer: newCatKind === "transfer",
      });
      await w.refreshOptions();
      setNewCatName("");
      setShowNewCat(false);
    } catch (err) {
      setNewCatError(err instanceof Error ? err.message : "Could not create category");
    } finally {
      setCreatingCat(false);
    }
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

  const autoMappedEntries = Object.values(autoMapped);
  const autoMappedExistingCount = autoMappedEntries.filter((e) => e.kind === "existing").length;
  const autoMappedNewCount = autoMappedEntries.filter((e) => e.kind === "new").length;

  return (
    <section className="migration-panel">
      <h2 tabIndex={-1}>Choose how to categorize history</h2>
      <p>Preview changes across all dates. When your Decision provider is configured, Hearth can automatically map Monarch categories to existing Hearth categories or suggest creating new ones.</p>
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
      {decisionQuestions.length > 0 && (
        <DecisionAssist
          advisor={advisor}
          questions={decisionQuestions}
          disabled={w.checking || w.saving}
          autoRun
          onRefresh={() => void w.refreshOptions()}
          onRunComplete={applyCategorySuggestions}
        />
      )}
      {autoMappedEntries.length > 0 && (
        <div className="migration-note migration-between" data-testid="category-autofill-banner">
          <span>
            <Icon name="sparkles" size={13} />{" "}
            <strong>
              Auto-mapped {autoMappedEntries.length}{" "}
              {autoMappedEntries.length === 1 ? "category" : "categories"}
            </strong>
            {" "}
            ({autoMappedExistingCount} mapped to Hearth, {autoMappedNewCount} suggested as new)
          </span>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            disabled={w.checking}
            onClick={undoAutoMapped}
          >
            Undo auto-map
          </button>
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
        <div className="migration-inline">
          <button
            type="button"
            className="btn btn-sm"
            disabled={!w.isWritable || creatingCat}
            onClick={() => {
              setShowNewCat((s) => !s);
              setNewCatError(null);
            }}
          >
            <Icon name="plus" size={12} /> New category
          </button>
          <input className="input" type="search" aria-label="Search categories" placeholder="Find a category" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
      </div>
      {showNewCat && (
        <form
          onSubmit={(e) => void handleCreateCategoryInline(e)}
          className="migration-note"
          data-testid="inline-create-category-form"
          style={{ display: "flex", flexDirection: "column", gap: 8 }}
        >
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <input
              type="text"
              className="input"
              aria-label="New category name"
              placeholder="Category name (e.g. Childcare)"
              value={newCatName}
              maxLength={80}
              onChange={(e) => setNewCatName(e.target.value)}
              required
            />
            <input
              type="text"
              className="input"
              list="monarch-category-groups"
              aria-label="New category group"
              placeholder="Group (e.g. Lifestyle)"
              value={newCatGroup}
              maxLength={80}
              onChange={(e) => setNewCatGroup(e.target.value)}
              required
            />
            <datalist id="monarch-category-groups">
              {existingGroups.map((g) => <option key={g} value={g} />)}
            </datalist>
            <select
              className="select"
              aria-label="New category kind"
              value={newCatKind}
              onChange={(e) => setNewCatKind(e.target.value as "expense" | "income" | "transfer")}
            >
              <option value="expense">Expense</option>
              <option value="income">Income</option>
              <option value="transfer">Transfer</option>
            </select>
            <button type="submit" className="btn btn-sm btn-primary" disabled={creatingCat || !newCatName.trim()}>
              {creatingCat ? "Adding…" : "Add category"}
            </button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setShowNewCat(false)} disabled={creatingCat}>
              Cancel
            </button>
          </div>
          {newCatError && <div style={{ color: "var(--red)", fontSize: 12 }}>{newCatError}</div>}
        </form>
      )}
      {visible.map(([source, count]) => {
        const values = Array.from(counts.get(source) ?? []);
        const name = source || "Uncategorized";
        const q = questionBySource.get(source);
        const ans = advisor.answer(q);
        const currentValue = Object.hasOwn(w.input.category_mappings, source)
          ? w.input.category_mappings[source]
          : "";
        const autoEntry = autoMapped[source];
        const advisoryTarget =
          ans && ans.label !== "unsure" && ans.confidence >= 0.65
            ? ans.label === "source"
              ? { value: "source", text: `create new “${source}”` }
              : ans.label.startsWith("cat:") && catById.get(ans.label.slice(4))
                ? { value: ans.label.slice(4), text: catById.get(ans.label.slice(4))!.name }
                : null
            : null;

        return (
          <div className="migration-category" key={source}>
            <div>
              <strong>{name}</strong>
              <p>{countLabel(count, "CSV row")}</p>
              {autoEntry && currentValue === autoEntry.target ? (
                <div style={{ fontSize: 11.5, color: "var(--accent)", marginTop: 2 }}>
                  <Icon name="sparkles" size={11} />{" "}
                  {autoEntry.kind === "new"
                    ? `Decision API suggested creating “${autoEntry.label}”`
                    : `Decision API mapped to ${autoEntry.label}`}{" "}
                  · {confidence({ label: autoEntry.target, confidence: autoEntry.confidence })}
                </div>
              ) : advisoryTarget && currentValue !== advisoryTarget.value ? (
                <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 2, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <span>
                    <Icon name="sparkles" size={11} /> Decision API suggests {advisoryTarget.text} · {confidence(ans!)}
                  </span>
                  <button
                    type="button"
                    className="migration-link"
                    onClick={() => {
                      manualOverridesRef.current.add(source);
                      w.edit({
                        category_mappings: {
                          ...w.input.category_mappings,
                          [source]: advisoryTarget.value,
                        },
                      });
                    }}
                  >
                    Apply
                  </button>
                </div>
              ) : null}
            </div>
            <select className="select" aria-label={"Category for " + name}
              value={currentValue}
              onChange={(e) => {
                manualOverridesRef.current.add(source);
                setAutoMapped((prev) => {
                  if (!prev[source]) return prev;
                  const next = { ...prev };
                  delete next[source];
                  return next;
                });
                const mappings = { ...w.input.category_mappings };
                if (e.target.value) mappings[source] = e.target.value;
                else delete mappings[source];
                w.edit({ category_mappings: mappings });
              }}>
              <option value="">Use selected method</option>
              {source && <option value="source">Keep / create “{source}”</option>}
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
