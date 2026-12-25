import React, { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../contracts/api";
import type { Category } from "../../contracts/types";
import { useApp } from "../../state/AppContext";
import {
  CACHE_KEYS,
  dedupeFetch,
  getFreshCached,
  invalidateCache,
  METADATA_CACHE_TTL_MS,
  setCached,
} from "../../state/dataCache";
import { Icon } from "../shared/Icon";

const COLOR_SWATCHES = [
  "#5ea2ef",
  "#46c392",
  "#e69b3a",
  "#e06c75",
  "#a97cf0",
  "#44b8c9",
  "#d97757",
  "#7b889e",
];

type CategoryKind = "expense" | "income" | "transfer";

function categoryKindOf(c: Pick<Category, "is_income" | "is_transfer">): CategoryKind {
  if (c.is_income) return "income";
  if (c.is_transfer) return "transfer";
  return "expense";
}

function categoryKindLabel(kind: CategoryKind): string {
  if (kind === "income") return "Income";
  if (kind === "transfer") return "Transfer";
  return "Expense";
}

export const CategoriesManagerSection: React.FC = () => {
  const { isWritable, refreshTick, pushToast } = useApp();
  const [categories, setCategories] = useState<Category[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");

  // Create form state
  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState("");
  const [newGroup, setNewGroup] = useState("Lifestyle");
  const [newKind, setNewKind] = useState<CategoryKind>("expense");
  const [newColor, setNewColor] = useState(COLOR_SWATCHES[0]);
  const [creating, setCreating] = useState(false);

  // Edit row state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editGroup, setEditGroup] = useState("");
  const [editKind, setEditKind] = useState<CategoryKind>("expense");
  const [editColor, setEditColor] = useState(COLOR_SWATCHES[0]);
  const [savingEdit, setSavingEdit] = useState(false);

  // Delete row state
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [replacementId, setReplacementId] = useState<string>("");
  const [submittingDelete, setSubmittingDelete] = useState(false);

  const lastRefreshTickRef = useRef(refreshTick);

  useEffect(() => {
    const isRefresh = lastRefreshTickRef.current !== refreshTick;
    lastRefreshTickRef.current = refreshTick;
    if (!isRefresh) {
      const freshCats = getFreshCached<Category[]>(CACHE_KEYS.categories, METADATA_CACHE_TTL_MS);
      if (freshCats) {
        setCategories(freshCats);
        setLoading(false);
        return;
      }
    }
    let cancelled = false;
    setLoading(true);
    dedupeFetch(CACHE_KEYS.categories, () => api.getCategories())
      .then((cats) => {
        if (!cancelled) {
          setCategories(cats);
          setCached(CACHE_KEYS.categories, cats);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          pushToast(err instanceof Error ? err.message : "Failed to load categories");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [refreshTick, pushToast]);

  const existingGroups = useMemo(
    () => Array.from(new Set(categories.map((c) => c.group_name).filter(Boolean))).sort(),
    [categories],
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return categories;
    return categories.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.group_name.toLowerCase().includes(q) ||
        categoryKindLabel(categoryKindOf(c)).toLowerCase().includes(q),
    );
  }, [categories, search]);

  const grouped = useMemo(() => {
    const map = new Map<string, Category[]>();
    for (const c of filtered) {
      const list = map.get(c.group_name) ?? [];
      list.push(c);
      map.set(c.group_name, list);
    }
    return Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [filtered]);

  const syncCategories = (next: Category[]) => {
    setCategories(next);
    invalidateCache(["transactions", "spend-pulse:", "cash-flow:", "rules"]);
    setCached(CACHE_KEYS.categories, next);
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newName.trim();
    const group_name = newGroup.trim();
    if (!name || !group_name || creating) return;
    setCreating(true);
    try {
      const created = await api.createCategory({
        name,
        group_name,
        color: newColor,
        is_income: newKind === "income",
        is_transfer: newKind === "transfer",
      });
      syncCategories([...categories, created]);
      setNewName("");
      setShowCreate(false);
      pushToast(`Created category “${created.name}”`);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to create category");
    } finally {
      setCreating(false);
    }
  };

  const startEdit = (c: Category) => {
    setDeletingId(null);
    setEditingId(c.id);
    setEditName(c.name);
    setEditGroup(c.group_name);
    setEditKind(categoryKindOf(c));
    setEditColor(c.color || COLOR_SWATCHES[0]);
  };

  const handleSaveEdit = async (c: Category) => {
    const name = editName.trim();
    const group_name = editGroup.trim();
    if (!name || !group_name || savingEdit) return;
    setSavingEdit(true);
    try {
      const patch = c.is_system
        ? { name, group_name, color: editColor }
        : {
            name,
            group_name,
            color: editColor,
            is_income: editKind === "income",
            is_transfer: editKind === "transfer",
          };
      const updated = await api.updateCategory(c.id, patch);
      syncCategories(categories.map((item) => (item.id === c.id ? updated : item)));
      setEditingId(null);
      pushToast(`Updated category “${updated.name}”`);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to update category");
    } finally {
      setSavingEdit(false);
    }
  };

  const handleConfirmDelete = async (c: Category) => {
    if (submittingDelete) return;
    setSubmittingDelete(true);
    try {
      const res = await api.deleteCategory(c.id, replacementId || null);
      syncCategories(categories.filter((item) => item.id !== c.id));
      setDeletingId(null);
      setReplacementId("");
      const reassignedNote =
        res.reassigned_transactions > 0
          ? ` (${res.reassigned_transactions} ${res.reassigned_transactions === 1 ? "transaction" : "transactions"} reassigned)`
          : "";
      pushToast(`Deleted category “${c.name}”${reassignedNote}`);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "Failed to delete category");
    } finally {
      setSubmittingDelete(false);
    }
  };

  return (
    <div className="card" data-testid="categories-manager">
      <div className="card-header" style={{ flexWrap: "wrap", gap: 10 }}>
        <div>
          <h2 className="card-title">Categories</h2>
          <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
            Add, rename, organize, or retire spending and income categories across your household ledger.
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <input
            type="search"
            className="input"
            style={{ width: 200 }}
            aria-label="Filter categories"
            placeholder="Filter categories…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={!isWritable}
            onClick={() => setShowCreate((s) => !s)}
          >
            <Icon name="plus" size={12} /> New Category
          </button>
        </div>
      </div>

      {showCreate && (
        <form
          onSubmit={(e) => void handleCreate(e)}
          data-testid="create-category-form"
          style={{
            padding: 14,
            marginBottom: 14,
            borderRadius: "var(--radius-md)",
            background: "var(--bg-well)",
            border: "1px solid var(--border-hairline)",
            display: "flex",
            flexDirection: "column",
            gap: 10,
          }}
        >
          <div style={{ fontSize: 12.5, fontWeight: 600 }}>Create a new category</div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <input
              type="text"
              className="input"
              style={{ flex: "1 1 180px" }}
              aria-label="Category name"
              placeholder="Name (e.g. Childcare, Pet Care)"
              value={newName}
              maxLength={80}
              onChange={(e) => setNewName(e.target.value)}
              autoFocus
              required
            />
            <input
              type="text"
              className="input"
              list="settings-category-groups"
              style={{ flex: "1 1 150px" }}
              aria-label="Category group"
              placeholder="Group (e.g. Lifestyle)"
              value={newGroup}
              maxLength={80}
              onChange={(e) => setNewGroup(e.target.value)}
              required
            />
            <datalist id="settings-category-groups">
              {existingGroups.map((g) => (
                <option key={g} value={g} />
              ))}
            </datalist>
            <select
              className="select"
              aria-label="Category type"
              value={newKind}
              onChange={(e) => setNewKind(e.target.value as CategoryKind)}
            >
              <option value="expense">Expense</option>
              <option value="income">Income</option>
              <option value="transfer">Transfer</option>
            </select>
          </div>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>Color:</span>
              {COLOR_SWATCHES.map((hex) => (
                <button
                  key={hex}
                  type="button"
                  aria-label={`Select color ${hex}`}
                  onClick={() => setNewColor(hex)}
                  style={{
                    width: 18,
                    height: 18,
                    borderRadius: "50%",
                    background: hex,
                    border: newColor === hex ? "2px solid var(--text-primary)" : "1px solid var(--border-hairline)",
                    cursor: "pointer",
                    padding: 0,
                  }}
                />
              ))}
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => setShowCreate(false)}
                disabled={creating}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="btn btn-sm btn-primary"
                disabled={creating || !newName.trim() || !newGroup.trim()}
              >
                {creating ? "Creating…" : "Create Category"}
              </button>
            </div>
          </div>
        </form>
      )}

      {loading && categories.length === 0 ? (
        <div style={{ padding: 20, fontSize: 12.5, color: "var(--text-muted)" }}>
          Loading categories…
        </div>
      ) : grouped.length === 0 ? (
        <div style={{ padding: 20, fontSize: 12.5, color: "var(--text-muted)" }}>
          No matching categories.
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          {grouped.map(([groupName, items]) => (
            <div key={groupName}>
              <div
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  textTransform: "uppercase",
                  letterSpacing: "0.05em",
                  color: "var(--text-muted)",
                  marginBottom: 6,
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                }}
              >
                <span>{groupName}</span>
                <span className="pill-badge tone-neutral tabular-nums" style={{ fontSize: 10 }}>
                  {items.length}
                </span>
              </div>
              <div
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: "var(--radius-md)",
                  overflow: "hidden",
                }}
              >
                {items.map((c, idx) => {
                  const isEditing = editingId === c.id;
                  const isDeleting = deletingId === c.id;
                  const kind = categoryKindOf(c);
                  return (
                    <div
                      key={c.id}
                      style={{
                        padding: "9px 12px",
                        borderTop: idx === 0 ? "none" : "1px solid var(--border-hairline)",
                        display: "flex",
                        flexDirection: "column",
                        gap: 8,
                        background: "var(--bg-surface)",
                      }}
                    >
                      {isEditing ? (
                        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                            <input
                              type="text"
                              className="input"
                              style={{ flex: "1 1 160px" }}
                              aria-label={`Edit name for ${c.name}`}
                              value={editName}
                              maxLength={80}
                              onChange={(e) => setEditName(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" && !savingEdit) void handleSaveEdit(c);
                                if (e.key === "Escape") setEditingId(null);
                              }}
                              autoFocus
                            />
                            <input
                              type="text"
                              className="input"
                              list="settings-category-groups"
                              style={{ flex: "1 1 140px" }}
                              aria-label={`Edit group for ${c.name}`}
                              value={editGroup}
                              maxLength={80}
                              onChange={(e) => setEditGroup(e.target.value)}
                            />
                            {!c.is_system && (
                              <select
                                className="select"
                                aria-label={`Edit type for ${c.name}`}
                                value={editKind}
                                onChange={(e) => setEditKind(e.target.value as CategoryKind)}
                              >
                                <option value="expense">Expense</option>
                                <option value="income">Income</option>
                                <option value="transfer">Transfer</option>
                              </select>
                            )}
                          </div>
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                            <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                              {COLOR_SWATCHES.map((hex) => (
                                <button
                                  key={hex}
                                  type="button"
                                  aria-label={`Color ${hex}`}
                                  onClick={() => setEditColor(hex)}
                                  style={{
                                    width: 16,
                                    height: 16,
                                    borderRadius: "50%",
                                    background: hex,
                                    border: editColor === hex ? "2px solid var(--text-primary)" : "1px solid var(--border-hairline)",
                                    cursor: "pointer",
                                    padding: 0,
                                  }}
                                />
                              ))}
                            </div>
                            <div style={{ display: "flex", gap: 6 }}>
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                onClick={() => setEditingId(null)}
                                disabled={savingEdit}
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm btn-primary"
                                onClick={() => void handleSaveEdit(c)}
                                disabled={savingEdit || !editName.trim() || !editGroup.trim()}
                              >
                                {savingEdit ? "Saving…" : "Save"}
                              </button>
                            </div>
                          </div>
                        </div>
                      ) : (
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                            <span
                              style={{
                                width: 10,
                                height: 10,
                                borderRadius: "50%",
                                background: c.color || "#7b889e",
                                flexShrink: 0,
                              }}
                            />
                            <span style={{ fontWeight: 500, fontSize: 13 }}>{c.name}</span>
                            <span
                              className={`pill-badge ${
                                kind === "income"
                                  ? "tone-green"
                                  : kind === "transfer"
                                    ? "tone-blue"
                                    : "tone-neutral"
                              }`}
                              style={{ fontSize: 10.5 }}
                            >
                              {categoryKindLabel(kind)}
                            </span>
                            {c.is_system && (
                              <span style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                                System
                              </span>
                            )}
                          </div>
                          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost"
                              disabled={!isWritable}
                              onClick={() => startEdit(c)}
                              aria-label={`Edit category ${c.name}`}
                            >
                              <Icon name="edit" size={11} /> Edit
                            </button>
                            {!c.is_system && (
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                disabled={!isWritable}
                                onClick={() => {
                                  setEditingId(null);
                                  setDeletingId(isDeleting ? null : c.id);
                                  setReplacementId("");
                                }}
                                aria-label={`Delete category ${c.name}`}
                                title="Delete category"
                              >
                                <Icon name="trash" size={11} />
                              </button>
                            )}
                          </div>
                        </div>
                      )}

                      {isDeleting && (
                        <div
                          data-testid={`delete-category-confirm-${c.id}`}
                          style={{
                            padding: "8px 10px",
                            borderRadius: "var(--radius-sm)",
                            background: "var(--red-subtle, rgba(239,68,68,0.08))",
                            border: "1px solid var(--red)",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 8,
                            flexWrap: "wrap",
                            fontSize: 12,
                          }}
                        >
                          <label style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <span>Reassign existing transactions to:</span>
                            <select
                              className="select"
                              aria-label={`Reassign transactions from ${c.name}`}
                              value={replacementId}
                              onChange={(e) => setReplacementId(e.target.value)}
                              disabled={submittingDelete}
                            >
                              <option value="">Leave uncategorized</option>
                              {categories
                                .filter((other) => other.id !== c.id)
                                .map((other) => (
                                  <option key={other.id} value={other.id}>
                                    {other.name} ({other.group_name})
                                  </option>
                                ))}
                            </select>
                          </label>
                          <div style={{ display: "flex", gap: 6 }}>
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost"
                              onClick={() => setDeletingId(null)}
                              disabled={submittingDelete}
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              onClick={() => void handleConfirmDelete(c)}
                              disabled={submittingDelete}
                            >
                              {submittingDelete ? "Deleting…" : "Confirm Delete"}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
