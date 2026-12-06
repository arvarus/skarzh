/**
 * Layout maths of the virtualised filmstrip (the single row of thumbnails under the large image):
 * pure functions, no DOM. Items are fixed-size squares laid out left to right in one row; only the
 * items that intersect the viewport (plus a few of overscan) are ever rendered. Every function is
 * O(1) whatever the number of items, so a hundred thousand images cost the same as ten (the grid
 * has the same property, see `virtual-grid.ts`).
 *
 * Geometry (pixels, relative to the left edge of the scrolled content):
 * - the content has a `padding` before the first item and after the last one;
 * - item `i` starts at `padding + i * pitch` and is `itemSize` wide, `gap` px separate two items.
 *
 * Limit: browsers cap the width of an element at a few tens of millions of pixels (about 33
 * million in Chromium), see {@link maxStripItems}: with the default configuration that is a bit
 * over 300 000 images, beyond which the scroll width would need scaling.
 */

export interface StripConfig {
  /** Side of a (square) item. */
  itemSize: number;
  /** Space between two items. */
  gap: number;
  /** Space before the first item and after the last one. */
  padding: number;
  /** Items rendered on each side of the viewport. */
  overscan: number;
}

export const DEFAULT_STRIP_CONFIG: StripConfig = {
  itemSize: 88,
  gap: 6,
  padding: 8,
  overscan: 6,
};

/** Widest scroll content a browser is trusted with (Chromium stops at about 33 million). */
export const MAX_STRIP_WIDTH = 30_000_000;

export interface StripLayout {
  itemSize: number;
  gap: number;
  padding: number;
  /** Items in the strip. */
  count: number;
  /** Distance between the start of two items: `itemSize + gap`. */
  pitch: number;
  /** Width of the whole content: the exact scroll width (0 without items). */
  totalWidth: number;
}

/** Items to render for a scroll position (`end` is exclusive); empty when `start === end`. */
export interface StripRange {
  start: number;
  end: number;
}

/** Keys that move the active item of the strip, see {@link stripNavigate}. */
export type StripNavigationKey =
  "ArrowLeft" | "ArrowRight" | "Home" | "End" | "PageUp" | "PageDown";

const STRIP_KEYS: ReadonlySet<string> = new Set<StripNavigationKey>([
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

export function isStripNavigationKey(key: string): key is StripNavigationKey {
  return STRIP_KEYS.has(key);
}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(Math.max(value, min), max);

/** Lays `count` items out in a row. */
export function computeStripLayout(
  config: StripConfig,
  count: number,
): StripLayout {
  const { itemSize, gap, padding } = config;
  const pitch = itemSize + gap;
  const safeCount = Math.max(0, Math.floor(count));
  const totalWidth =
    safeCount === 0
      ? 0
      : 2 * padding + safeCount * itemSize + (safeCount - 1) * gap;
  return { itemSize, gap, padding, count: safeCount, pitch, totalWidth };
}

/** How many items a strip can hold before the browser's limit on the width of an element. */
export function maxStripItems(config: StripConfig): number {
  const pitch = config.itemSize + config.gap;
  return Math.max(
    0,
    Math.floor((MAX_STRIP_WIDTH - 2 * config.padding + config.gap) / pitch),
  );
}

/** The largest scroll position of a viewport `width` px wide. */
export function maxScrollLeft(layout: StripLayout, width: number): number {
  return Math.max(0, layout.totalWidth - Math.max(0, width));
}

/** X of the left edge of an item. */
export function itemLeft(layout: StripLayout, index: number): number {
  return layout.padding + index * layout.pitch;
}

/**
 * The items that intersect a viewport `width` px wide scrolled to `scrollLeft`, widened by
 * `overscan` items on both sides. Empty when there is nothing to show.
 */
export function visibleStripRange(
  layout: StripLayout,
  width: number,
  scrollLeft: number,
  overscan: number,
): StripRange {
  if (layout.count === 0 || width <= 0) return { start: 0, end: 0 };
  const left = clamp(scrollLeft, 0, maxScrollLeft(layout, width));
  const right = left + width;
  const { padding, itemSize, pitch } = layout;
  // First item whose right edge is after the left edge of the viewport.
  const first = Math.floor((left - padding - itemSize) / pitch) + 1;
  // Last item whose left edge is before the right edge of the viewport.
  const last = Math.ceil((right - padding) / pitch) - 1;
  const extra = Math.max(0, Math.floor(overscan));
  const start = clamp(first - extra, 0, layout.count - 1);
  const end = clamp(last + extra + 1, start + 1, layout.count);
  return { start, end };
}

/** Items that fit the viewport entirely (at least 1): the distance of PageUp and PageDown. */
export function stripPageItems(layout: StripLayout, width: number): number {
  return Math.max(
    1,
    Math.floor((width - 2 * layout.padding + layout.gap) / layout.pitch),
  );
}

/**
 * The index the active item moves to for a key (the same index when it cannot move): Left and
 * Right are the previous and next item, Home and End the first and last, PageUp and PageDown
 * `pageCount` items back or forward, stopping at the ends.
 */
export function stripNavigate(
  layout: StripLayout,
  index: number,
  key: StripNavigationKey,
  pageCount: number,
): number {
  if (layout.count === 0) return 0;
  const last = layout.count - 1;
  const current = clamp(index, 0, last);
  switch (key) {
    case "ArrowLeft":
      return Math.max(0, current - 1);
    case "ArrowRight":
      return Math.min(last, current + 1);
    case "Home":
      return 0;
    case "End":
      return last;
    case "PageUp":
      return Math.max(0, current - Math.max(1, pageCount));
    case "PageDown":
      return Math.min(last, current + Math.max(1, pageCount));
  }
}

/**
 * The scroll position that shows item `index` entirely (with the padding around it), changing
 * `scrollLeft` as little as possible; `scrollLeft` itself when it is visible already.
 */
export function scrollLeftToReveal(
  layout: StripLayout,
  index: number,
  scrollLeft: number,
  width: number,
): number {
  if (layout.count === 0 || width <= 0) return 0;
  const max = maxScrollLeft(layout, width);
  const current = clamp(scrollLeft, 0, max);
  const x = itemLeft(layout, clamp(index, 0, layout.count - 1));
  const left = x - layout.padding;
  const right = x + layout.itemSize + layout.padding;
  if (left < current) return clamp(left, 0, max);
  if (right > current + width) return clamp(right - width, 0, max);
  return current;
}

/** The scroll position that puts item `index` in the middle of the viewport (clamped). */
export function scrollLeftToCenter(
  layout: StripLayout,
  index: number,
  width: number,
): number {
  if (layout.count === 0 || width <= 0) return 0;
  const x = itemLeft(layout, clamp(index, 0, layout.count - 1));
  const middle = x + layout.itemSize / 2;
  return clamp(Math.round(middle - width / 2), 0, maxScrollLeft(layout, width));
}

/** What the browser says of a wheel turn (`WheelEvent`'s `deltaMode`: 0 pixels, 1 lines, 2 pages). */
export interface WheelTurn {
  deltaX: number;
  deltaY: number;
  deltaMode: number;
}

const LINE_PIXELS = 40;

/**
 * How many pixels a wheel turn moves a row that scrolls sideways: a vertical turn (the usual
 * mouse wheel) scrolls the row, a turn that is already horizontal (a touchpad, Shift+wheel) is
 * left to the browser and gives 0.
 */
export function wheelScrollDelta(turn: WheelTurn, width: number): number {
  const { deltaX, deltaY, deltaMode } = turn;
  if (deltaY === 0 || Math.abs(deltaX) >= Math.abs(deltaY)) return 0;
  if (deltaMode === 1) return deltaY * LINE_PIXELS;
  if (deltaMode === 2) return deltaY * Math.max(0, width);
  return deltaY;
}
