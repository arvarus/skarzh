/**
 * Layout maths of the virtualised thumbnail grid: pure functions, no DOM. Cells are fixed-size
 * squares laid out in as many columns as fit the width; only the rows that intersect the viewport
 * (plus a few rows of overscan) are ever rendered. Every function is O(1) whatever the number of
 * items, so a million images cost the same as ten.
 *
 * Geometry (pixels, relative to the top-left corner of the scrolled content):
 * - the content has a `padding` all around;
 * - row `r` starts at `padding + r * rowPitch` and is `cellSize` high, `gap` px separate two rows;
 * - column `c` starts at `offsetX + c * rowPitch` (the columns are centred in the width).
 */

export interface GridConfig {
  /** Side of a (square) cell. */
  cellSize: number;
  /** Space between two cells, horizontally and vertically. */
  gap: number;
  /** Space between the grid and the edges of the scrolled content. */
  padding: number;
  /** Rows rendered above and below the viewport. */
  overscanRows: number;
}

/** About 176 px per cell including its gap. */
export const DEFAULT_GRID_CONFIG: GridConfig = {
  cellSize: 168,
  gap: 8,
  padding: 12,
  overscanRows: 2,
};

export interface GridLayout {
  cellSize: number;
  gap: number;
  padding: number;
  /** Items in the grid. */
  count: number;
  /** Cells per row (at least 1). */
  columns: number;
  /** Rows needed for `count` items (0 when there is none). */
  rows: number;
  /** Distance between the start of two rows, and of two columns: `cellSize + gap`. */
  pitch: number;
  /** X of the first column. */
  offsetX: number;
  /** Height of the whole content: the exact scroll height. */
  totalHeight: number;
}

/** Rows and items to render for a scroll position (`end` and `endRow` are exclusive). */
export interface VisibleRange {
  firstRow: number;
  endRow: number;
  start: number;
  end: number;
}

export interface ItemPosition {
  row: number;
  col: number;
  x: number;
  y: number;
}

/** Keys that move the active cell, see {@link navigate}. */
export type NavigationKey =
  | "ArrowLeft"
  | "ArrowRight"
  | "ArrowUp"
  | "ArrowDown"
  | "Home"
  | "End"
  | "PageUp"
  | "PageDown";

const NAVIGATION_KEYS: ReadonlySet<string> = new Set<NavigationKey>([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

export function isNavigationKey(key: string): key is NavigationKey {
  return NAVIGATION_KEYS.has(key);
}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(Math.max(value, min), max);

/** Lays `count` items out in a container `width` px wide. */
export function computeLayout(
  config: GridConfig,
  width: number,
  count: number,
): GridLayout {
  const { cellSize, gap, padding } = config;
  const pitch = cellSize + gap;
  const safeCount = Math.max(0, Math.floor(count));
  const inner = Math.max(0, width - 2 * padding);
  const columns = Math.max(1, Math.floor((inner + gap) / pitch));
  const used = columns * cellSize + (columns - 1) * gap;
  // Centre the columns; never go below the padding (a container narrower than one cell).
  const offsetX = Math.max(padding, Math.floor((width - used) / 2));
  const rows = safeCount === 0 ? 0 : Math.ceil(safeCount / columns);
  const totalHeight =
    rows === 0 ? 0 : 2 * padding + rows * cellSize + (rows - 1) * gap;
  return {
    cellSize,
    gap,
    padding,
    count: safeCount,
    columns,
    rows,
    pitch,
    offsetX,
    totalHeight,
  };
}

/** The largest scroll position of a viewport `height` px high. */
export function maxScrollTop(layout: GridLayout, height: number): number {
  return Math.max(0, layout.totalHeight - Math.max(0, height));
}

/** Y of the top of a row. */
export function rowTop(layout: GridLayout, row: number): number {
  return layout.padding + row * layout.pitch;
}

/** Items of a row: from `start` (inclusive) to `end` (exclusive); the last row may be short. */
export function rowItems(
  layout: GridLayout,
  row: number,
): { start: number; end: number } {
  const start = row * layout.columns;
  return { start, end: Math.min(layout.count, start + layout.columns) };
}

/**
 * The rows that intersect a viewport `height` px high scrolled to `scrollTop`, widened by
 * `overscanRows` on both sides, and the items they hold. Empty when there is nothing to show.
 */
export function visibleRange(
  layout: GridLayout,
  height: number,
  scrollTop: number,
  overscanRows: number,
): VisibleRange {
  if (layout.rows === 0 || height <= 0) {
    return { firstRow: 0, endRow: 0, start: 0, end: 0 };
  }
  const top = clamp(scrollTop, 0, maxScrollTop(layout, height));
  const bottom = top + height;
  const { padding, cellSize, pitch } = layout;
  // First row whose bottom edge is below the top of the viewport.
  const first = Math.floor((top - padding - cellSize) / pitch) + 1;
  // Last row whose top edge is above the bottom of the viewport.
  const last = Math.ceil((bottom - padding) / pitch) - 1;
  const overscan = Math.max(0, Math.floor(overscanRows));
  const firstRow = clamp(first - overscan, 0, layout.rows - 1);
  const endRow = clamp(last + overscan + 1, firstRow + 1, layout.rows);
  return {
    firstRow,
    endRow,
    start: firstRow * layout.columns,
    end: Math.min(layout.count, endRow * layout.columns),
  };
}

/** Where item `index` is: its row and column, and the position of its top-left corner. */
export function itemPosition(layout: GridLayout, index: number): ItemPosition {
  const row = Math.floor(index / layout.columns);
  const col = index - row * layout.columns;
  return {
    row,
    col,
    x: layout.offsetX + col * layout.pitch,
    y: rowTop(layout, row),
  };
}

/** The index at a row and column, or `null` when there is no item there. */
export function indexAt(
  layout: GridLayout,
  row: number,
  col: number,
): number | null {
  if (row < 0 || col < 0 || col >= layout.columns) return null;
  const index = row * layout.columns + col;
  return index < layout.count ? index : null;
}

/** Rows that fit the viewport entirely (at least 1): the distance of PageUp and PageDown. */
export function pageRows(layout: GridLayout, height: number): number {
  return Math.max(
    1,
    Math.floor((height - 2 * layout.padding + layout.gap) / layout.pitch),
  );
}

/**
 * The index the active cell moves to for a key (the same index when it cannot move).
 * - Left and Right: previous and next item (across rows).
 * - Up and Down: same column in the previous or next row; Down from the row before a shorter last
 *   row goes to the last item.
 * - Home and End: first and last item.
 * - PageUp and PageDown: `pageRowCount` rows up or down, stopping at the first and last item.
 */
export function navigate(
  layout: GridLayout,
  index: number,
  key: NavigationKey,
  pageRowCount: number,
): number {
  if (layout.count === 0) return 0;
  const last = layout.count - 1;
  const current = clamp(index, 0, last);
  const { columns } = layout;
  switch (key) {
    case "ArrowLeft":
      return Math.max(0, current - 1);
    case "ArrowRight":
      return Math.min(last, current + 1);
    case "ArrowUp":
      return current - columns >= 0 ? current - columns : current;
    case "ArrowDown": {
      if (current + columns <= last) return current + columns;
      // Next row exists but is shorter: land on its last item.
      return Math.floor(current / columns) < Math.floor(last / columns)
        ? last
        : current;
    }
    case "Home":
      return 0;
    case "End":
      return last;
    case "PageUp":
      return Math.max(0, current - Math.max(1, pageRowCount) * columns);
    case "PageDown":
      return Math.min(last, current + Math.max(1, pageRowCount) * columns);
  }
}

/**
 * The scroll position that shows item `index` entirely (with the padding around it), changing
 * `scrollTop` as little as possible; `scrollTop` itself when it is visible already.
 */
export function scrollTopToReveal(
  layout: GridLayout,
  index: number,
  scrollTop: number,
  height: number,
): number {
  if (layout.count === 0 || height <= 0) return 0;
  const max = maxScrollTop(layout, height);
  const current = clamp(scrollTop, 0, max);
  const { y } = itemPosition(layout, clamp(index, 0, layout.count - 1));
  const top = y - layout.padding;
  const bottom = y + layout.cellSize + layout.padding;
  if (top < current) return clamp(top, 0, max);
  if (bottom > current + height) return clamp(bottom - height, 0, max);
  return current;
}

/**
 * The item to keep in place when the layout is about to change (the number of columns):
 * `selected` when it is in the viewport (at least partly), otherwise the first item of the first
 * row that intersects the viewport (the overscan rows do not count). `null` without items or
 * height.
 */
export function anchorItem(
  layout: GridLayout,
  scrollTop: number,
  height: number,
  selected: number | null,
): number | null {
  if (layout.count === 0 || height <= 0) return null;
  const top = clamp(scrollTop, 0, maxScrollTop(layout, height));
  if (
    selected !== null &&
    Number.isInteger(selected) &&
    selected >= 0 &&
    selected < layout.count
  ) {
    const { y } = itemPosition(layout, selected);
    if (y < top + height && y + layout.cellSize > top) return selected;
  }
  const { padding, cellSize, pitch } = layout;
  // First row whose bottom edge is below the top of the viewport (as in `visibleRange`).
  const row = clamp(
    Math.floor((top - padding - cellSize) / pitch) + 1,
    0,
    layout.rows - 1,
  );
  return row * layout.columns;
}

/**
 * The scroll position, in `newLayout`, that puts item `anchor` at the same distance from the top of
 * the viewport as it is in `oldLayout` at `scrollTop` (negative when it is partly above). The
 * layouts hold the same items; `height` is the viewport of the new layout. Clamped to the content,
 * 0 without items or height.
 */
export function scrollTopToKeepAnchor(
  oldLayout: GridLayout,
  newLayout: GridLayout,
  scrollTop: number,
  height: number,
  anchor: number,
): number {
  if (oldLayout.count === 0 || newLayout.count === 0 || height <= 0) return 0;
  const oldTop = clamp(scrollTop, 0, maxScrollTop(oldLayout, height));
  const oldY = itemPosition(oldLayout, clamp(anchor, 0, oldLayout.count - 1)).y;
  const newY = itemPosition(newLayout, clamp(anchor, 0, newLayout.count - 1)).y;
  return clamp(newY - (oldY - oldTop), 0, maxScrollTop(newLayout, height));
}
