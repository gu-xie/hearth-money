import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Transaction } from "../../contracts/types";

export type VirtualLedgerItem =
  | {
      kind: "date";
      key: string;
      date: string;
      label: string;
      dayTotalCents: number;
    }
  | {
      kind: "tx";
      key: string;
      tx: Transaction;
      txIndex: number;
    };

export const VIRTUALIZE_ROW_THRESHOLD = 60;
const DEFAULT_ROW_HEIGHT = 58;
const DEFAULT_DATE_HEADER_HEIGHT = 31;
const DEFAULT_EXPANDED_EXTRA_HEIGHT = 230;
const DEFAULT_VIEWPORT_HEIGHT = 720;
const DEFAULT_OVERSCAN = 16;
const RECENTER_MARGIN = 6;

interface UseVirtualRowsOptions {
  items: VirtualLedgerItem[];
  txCount: number;
  expandedTxId: string | null;
  listRef: React.RefObject<HTMLDivElement | null>;
  overscan?: number;
}

interface VisibleRange {
  start: number;
  end: number;
}

function findIndexAtOffset(offsets: Float64Array, targetOffset: number, count: number): number {
  let lo = 0;
  let hi = count - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid + 1] <= targetOffset) {
      lo = mid + 1;
    } else if (offsets[mid] > targetOffset) {
      hi = mid - 1;
    } else {
      return mid;
    }
  }
  return Math.max(0, Math.min(count - 1, lo));
}

export function useVirtualRows({
  items,
  txCount,
  expandedTxId,
  listRef,
  overscan = DEFAULT_OVERSCAN,
}: UseVirtualRowsOptions) {
  const virtualized = txCount > VIRTUALIZE_ROW_THRESHOLD;

  const [viewportHeight, setViewportHeight] = useState<number>(DEFAULT_VIEWPORT_HEIGHT);
  const [measuredRowHeight, setMeasuredRowHeight] = useState<number>(DEFAULT_ROW_HEIGHT);
  const [measuredDateHeight, setMeasuredDateHeight] = useState<number>(DEFAULT_DATE_HEADER_HEIGHT);
  const [expandedItemHeight, setExpandedItemHeight] = useState<number | null>(null);
  const [range, setRange] = useState<VisibleRange>(() => ({
    start: 0,
    end: Math.min(Math.max(0, items.length - 1), 35),
  }));

  const expandedNodeRef = useRef<HTMLDivElement | null>(null);
  const scrollTopRef = useRef(0);
  const rafIdRef = useRef<number | null>(null);

  // Reset measured expanded height when expanded row changes
  useEffect(() => {
    setExpandedItemHeight(null);
  }, [expandedTxId]);

  // Prefix-sum offsets array (O(N) Float64Array; <0.05ms for 2,000+ rows)
  const layout = useMemo(() => {
    const count = items.length;
    const offsets = new Float64Array(count + 1);
    const txIndexToItemIndex = new Int32Array(txCount);
    txIndexToItemIndex.fill(-1);

    let y = 0;
    for (let i = 0; i < count; i += 1) {
      offsets[i] = y;
      const item = items[i];
      if (item.kind === "date") {
        y += measuredDateHeight;
      } else {
        txIndexToItemIndex[item.txIndex] = i;
        if (expandedTxId && item.tx.id === expandedTxId) {
          y += expandedItemHeight ?? measuredRowHeight + DEFAULT_EXPANDED_EXTRA_HEIGHT;
        } else {
          y += measuredRowHeight;
        }
      }
    }
    offsets[count] = y;
    return { offsets, totalHeight: y, txIndexToItemIndex };
  }, [items, txCount, expandedTxId, expandedItemHeight, measuredRowHeight, measuredDateHeight]);

  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const itemCountRef = useRef(items.length);
  itemCountRef.current = items.length;
  const viewportHeightRef = useRef(viewportHeight);
  viewportHeightRef.current = viewportHeight;

  const computeRangeForScroll = useCallback(
    (scrollTop: number, vpHeight: number, prev?: VisibleRange): VisibleRange => {
      const count = itemCountRef.current;
      if (count === 0) return { start: 0, end: -1 };
      const { offsets } = layoutRef.current;
      const effectiveVp = vpHeight > 0 ? vpHeight : DEFAULT_VIEWPORT_HEIGHT;
      const clampedTop = Math.max(0, scrollTop);
      const firstVisible = findIndexAtOffset(offsets, clampedTop, count);
      const lastVisible = findIndexAtOffset(offsets, clampedTop + effectiveVp, count);

      // Hysteresis: keep existing mounted window untouched while viewport stays comfortably
      // inside the overscan margin, avoiding per-row React re-renders during smooth scrolling.
      if (prev && prev.end >= prev.start && prev.end < count) {
        const topSafe = prev.start === 0 || firstVisible >= prev.start + RECENTER_MARGIN;
        const bottomSafe =
          prev.end === count - 1 || lastVisible <= prev.end - RECENTER_MARGIN;
        if (topSafe && bottomSafe) {
          return prev;
        }
      }

      const start = Math.max(0, firstVisible - overscan);
      const end = Math.min(count - 1, lastVisible + overscan);
      return { start, end };
    },
    [overscan],
  );

  // Synchronize visible window whenever item count, layout, or viewport height changes
  useLayoutEffect(() => {
    if (!virtualized) return;
    const el = listRef.current;
    const measuredVp = el && el.clientHeight > 0 ? el.clientHeight : viewportHeightRef.current;
    if (el && el.clientHeight > 0 && el.clientHeight !== viewportHeightRef.current) {
      viewportHeightRef.current = el.clientHeight;
      setViewportHeight(el.clientHeight);
    }
    const currentScrollTop = el ? el.scrollTop : scrollTopRef.current;
    scrollTopRef.current = currentScrollTop;
    const next = computeRangeForScroll(currentScrollTop, measuredVp);
    setRange((prev) =>
      prev.start === next.start && prev.end === next.end ? prev : next,
    );
  }, [virtualized, layout, computeRangeForScroll, listRef]);

  // Passive rAF-throttled scroll listener + viewport ResizeObserver
  useEffect(() => {
    if (!virtualized) return;
    const el = listRef.current;
    if (!el) return;

    const updateFromScroll = () => {
      rafIdRef.current = null;
      const currentTop = el.scrollTop;
      scrollTopRef.current = currentTop;
      const vp = el.clientHeight > 0 ? el.clientHeight : viewportHeightRef.current;
      setRange((prev) => {
        const next = computeRangeForScroll(currentTop, vp, prev);
        return prev.start === next.start && prev.end === next.end ? prev : next;
      });
    };

    const onScroll = () => {
      if (rafIdRef.current !== null) return;
      rafIdRef.current = window.requestAnimationFrame(updateFromScroll);
    };

    el.addEventListener("scroll", onScroll, { passive: true });

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => {
        const nextVp = el.clientHeight;
        if (nextVp > 0 && nextVp !== viewportHeightRef.current) {
          viewportHeightRef.current = nextVp;
          setViewportHeight(nextVp);
          updateFromScroll();
        }
      });
      ro.observe(el);
    }

    return () => {
      el.removeEventListener("scroll", onScroll);
      if (rafIdRef.current !== null) {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      ro?.disconnect();
    };
  }, [virtualized, listRef, computeRangeForScroll]);

  // Measure actual collapsed row height & date header height once in real browsers
  useEffect(() => {
    if (!virtualized) return;
    const el = listRef.current;
    if (!el) return;
    const firstCollapsedRow = el.querySelector<HTMLElement>(".tx-item:not(.expanded) .tx-row");
    if (firstCollapsedRow) {
      const h = Math.round(firstCollapsedRow.getBoundingClientRect().height);
      if (h >= 36 && h <= 120 && Math.abs(h - measuredRowHeight) > 1) {
        setMeasuredRowHeight(h);
      }
    }
    const firstDateHeader = el.querySelector<HTMLElement>(".tx-date-header");
    if (firstDateHeader) {
      const h = Math.round(firstDateHeader.getBoundingClientRect().height);
      if (h >= 20 && h <= 64 && Math.abs(h - measuredDateHeight) > 1) {
        setMeasuredDateHeight(h);
      }
    }
  }, [virtualized, listRef, items.length, measuredRowHeight, measuredDateHeight]);

  // Observe the single expanded row height (zero per-row ResizeObserver overhead)
  const setExpandedNode = useCallback((node: HTMLDivElement | null) => {
    expandedNodeRef.current = node;
  }, []);

  useEffect(() => {
    if (!virtualized || !expandedTxId) return;
    const node = expandedNodeRef.current;
    if (!node) return;
    const measure = () => {
      const h = Math.round(node.getBoundingClientRect().height);
      if (h > 0) {
        setExpandedItemHeight((prev) => (prev !== null && Math.abs(prev - h) <= 1 ? prev : h));
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(node);
    return () => ro.disconnect();
  }, [virtualized, expandedTxId, range.start, range.end]);

  // Imperative scroll-to-transaction for keyboard J/K navigation (works even off-screen)
  const scrollToTxIndex = useCallback(
    (txIndex: number) => {
      const el = listRef.current;
      if (!el || txIndex < 0) return;

      if (!virtualized) {
        const rowEl = el.querySelector<HTMLElement>(`[data-testid="tx-row-${txIndex}"]`);
        if (rowEl && typeof rowEl.scrollIntoView === "function") {
          rowEl.scrollIntoView({ block: "nearest" });
        }
        return;
      }

      const { offsets, txIndexToItemIndex } = layoutRef.current;
      const itemIdx = txIndexToItemIndex[txIndex];
      if (itemIdx === undefined || itemIdx < 0) return;

      const stickyHeaderEl = el.querySelector<HTMLElement>(".tx-header-row");
      const stickyHeight = stickyHeaderEl ? stickyHeaderEl.getBoundingClientRect().height : 32;
      const itemTop = offsets[itemIdx];
      const itemBottom = offsets[itemIdx + 1];
      const vp = el.clientHeight > 0 ? el.clientHeight : viewportHeightRef.current;
      const visibleTop = el.scrollTop + stickyHeight;
      const visibleBottom = el.scrollTop + vp;

      let nextScrollTop = el.scrollTop;
      if (itemTop < visibleTop) {
        nextScrollTop = Math.max(0, itemTop - stickyHeight);
      } else if (itemBottom > visibleBottom) {
        nextScrollTop = Math.max(0, itemBottom - vp);
      }

      if (nextScrollTop !== el.scrollTop) {
        el.scrollTop = nextScrollTop;
        scrollTopRef.current = nextScrollTop;
        const nextRange = computeRangeForScroll(nextScrollTop, vp);
        setRange((prev) =>
          prev.start === nextRange.start && prev.end === nextRange.end ? prev : nextRange,
        );
      }
    },
    [virtualized, listRef, computeRangeForScroll],
  );

  const clampedStart = virtualized ? Math.max(0, Math.min(range.start, Math.max(0, items.length - 1))) : 0;
  const clampedEnd = virtualized
    ? Math.max(clampedStart - 1, Math.min(range.end, items.length - 1))
    : items.length - 1;

  const visibleItems = useMemo(
    () => (virtualized ? items.slice(clampedStart, clampedEnd + 1) : items),
    [virtualized, items, clampedStart, clampedEnd],
  );

  const topSpacerHeight = virtualized && items.length > 0 ? layout.offsets[clampedStart] : 0;
  const bottomSpacerHeight =
    virtualized && items.length > 0 && clampedEnd >= clampedStart
      ? Math.max(0, layout.totalHeight - layout.offsets[clampedEnd + 1])
      : 0;

  return {
    virtualized,
    visibleItems,
    topSpacerHeight,
    bottomSpacerHeight,
    setExpandedNode,
    scrollToTxIndex,
  };
}
