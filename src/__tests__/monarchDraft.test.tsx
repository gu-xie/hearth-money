import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "../contracts/api";
import type { DraftStamp, ImportProgress, MonarchInput } from "../contracts/monarch";
import { useImportDraft } from "../ui/import/useImportDraft";

const input: MonarchInput = {
  files: [{ name: "history.csv", content: "Date,Account,Balance\n2020-01-01,Card,0" }],
  mappings: {}, category_mode: "hearth", category_mappings: {}, resolutions: {}, omitted_rows: [],
  skip_tags: false, mark_categorized_reviewed: false, recategorize_matches: false,
};
const progress: ImportProgress = {
  step: "accounts", revision: "initial", reviewed: {}, automatic: [], remaining: 0, account: null, queue: null,
};
const initialProps = { input, progress, settled: true };
const editor = () => renderHook(
  (props) => useImportDraft(props.input, props.progress, true, props.settled),
  { initialProps },
);
const stamp = (version: number) => ({ id: "draft", version, source_token: "original-files" });
function deferred() {
  let resolve!: (value: DraftStamp) => void;
  const promise = new Promise<DraftStamp>((r) => { resolve = r; });
  return { promise, resolve };
}
afterEach(() => { vi.restoreAllMocks(); });

describe("Monarch checkpoints", () => {
  it("waits for consent and serializes rapid edits without resending unchanged files", async () => {
    const first = deferred();
    const save = vi.spyOn(api, "saveMonarchDraft").mockReturnValueOnce(first.promise).mockResolvedValueOnce(stamp(2));
    const { result, rerender } = editor();
    expect(save).not.toHaveBeenCalled();
    let saved!: Promise<boolean>;
    act(() => { saved = result.current.save(); });
    rerender({ ...initialProps, progress: { ...progress, account: "Card" } });
    const final = { ...progress, step: "review" as const, revision: "reviewed" };
    rerender({ ...initialProps, progress: final });
    expect(save).toHaveBeenCalledTimes(1);
    await act(async () => {
      first.resolve(stamp(1));
      expect(await saved).toBe(true);
    });
    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenLastCalledWith({ ...input, files: [] }, final, stamp(1));
    expect(result.current.dirty).toBe(false);
    expect(result.current.savedSource(input.files)).toBe("original-files");
    expect(result.current.savedSource([...input.files])).toBeUndefined();
  });

  it("does not replace a valid draft with an unverified upload while a save is in flight", async () => {
    const first = deferred();
    const save = vi.spyOn(api, "saveMonarchDraft").mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ ...stamp(2), source_token: "updated-files" });
    const { result, rerender } = editor();
    let saved!: Promise<boolean>;
    act(() => { saved = result.current.save(); });
    const edited = { ...input, files: [...input.files, { name: "more.csv", content: "Date,Account,Balance\n2021-02-01,Card,0" }] };
    rerender({ ...initialProps, input: edited, settled: false });
    await act(async () => {
      first.resolve(stamp(1));
      expect(await saved).toBe(false);
    });
    expect(save).toHaveBeenCalledTimes(1);
    expect(result.current.dirty).toBe(true);
    rerender({ ...initialProps, input: edited });
    await waitFor(() => expect(result.current.dirty).toBe(false));
    expect(save).toHaveBeenLastCalledWith(edited, progress, stamp(1));
    expect(result.current.savedSource(edited.files)).toBe("updated-files");
  });

  it("stops on a concurrent edit and saves a separate copy only on request", async () => {
    const save = vi.spyOn(api, "saveMonarchDraft").mockResolvedValueOnce(stamp(1))
      .mockRejectedValueOnce(new ApiError(409, "Changed in another session"))
      .mockResolvedValueOnce({ id: "copy", version: 1 });
    const { result, rerender } = editor();
    await act(async () => { await result.current.save(); });
    rerender({ ...initialProps, progress: { ...progress, account: "Card" } });
    await waitFor(() => expect(result.current.conflict).toBe(true));
    const latest = { ...progress, revision: "new" };
    rerender({ ...initialProps, progress: latest });
    expect(save).toHaveBeenCalledTimes(2);
    await act(async () => { expect(await result.current.save(true)).toBe(true); });
    expect(save).toHaveBeenLastCalledWith(input, latest, undefined);
    expect(result.current.stamp?.id).toBe("copy");
    expect(result.current.error).toBe("");
  });
});
