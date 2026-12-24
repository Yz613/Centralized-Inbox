export interface VirtualWindow {
  startIndex: number;
  endIndex: number;
  topPadding: number;
  bottomPadding: number;
}

/**
 * Pure virtual-scroll window calculator for large thread lists (1,000 - 50,000+ rows).
 * Keeps rendered DOM nodes constant (~25-40 rows) while preserving native scrollbars and layout.
 */
export function computeVirtualWindow(params: {
  totalCount: number;
  itemHeight: number;
  scrollTop: number;
  viewportHeight: number;
  overscan?: number;
}): VirtualWindow {
  const { totalCount, itemHeight, scrollTop, viewportHeight, overscan = 8 } = params;
  if (totalCount <= 0 || itemHeight <= 0) {
    return { startIndex: 0, endIndex: 0, topPadding: 0, bottomPadding: 0 };
  }
  const safeViewport = Math.max(viewportHeight, itemHeight * 12);
  const rawStart = Math.floor(Math.max(0, scrollTop) / itemHeight);
  const visibleCount = Math.ceil(safeViewport / itemHeight);
  const startIndex = Math.max(0, rawStart - overscan);
  const endIndex = Math.min(totalCount, rawStart + visibleCount + overscan);
  const topPadding = startIndex * itemHeight;
  const bottomPadding = Math.max(0, (totalCount - endIndex) * itemHeight);
  return { startIndex, endIndex, topPadding, bottomPadding };
}
