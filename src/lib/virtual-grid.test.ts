import { describe, expect, it } from "vitest";
import {
  computeLayout,
  DEFAULT_GRID_CONFIG,
  indexAt,
  isNavigationKey,
  itemPosition,
  maxScrollTop,
  navigate,
  pageRows,
  rowItems,
  rowTop,
  scrollTopToReveal,
  visibleRange,
  type GridConfig,
} from "./virtual-grid";

// pitch 100, simple numbers: cell 90 + gap 10, padding 10.
const config: GridConfig = {
  cellSize: 90,
  gap: 10,
  padding: 10,
  overscanRows: 1,
};

describe("computeLayout", () => {
  it.each([
    // width, expected columns
    [0, 1],
    [50, 1],
    [110, 1], // inner 90: one cell
    [209, 1], // inner 189 -> (189 + 10) / 100 = 1.99
    [210, 2], // inner 190 -> 2
    [420, 4],
    [800, 7],
    [1920, 19],
  ])("fits the columns of a %i px wide container: %i", (width, columns) => {
    expect(computeLayout(config, width, 1000).columns).toBe(columns);
  });

  it("computes the rows and the exact scroll height", () => {
    const layout = computeLayout(config, 420, 10); // 4 columns -> 3 rows
    expect(layout.columns).toBe(4);
    expect(layout.rows).toBe(3);
    // 2 * padding + 3 cells + 2 gaps
    expect(layout.totalHeight).toBe(20 + 270 + 20);
    expect(computeLayout(config, 420, 8).rows).toBe(2);
    expect(computeLayout(config, 420, 9).rows).toBe(3);
  });

  it("is empty without items", () => {
    const layout = computeLayout(config, 800, 0);
    expect(layout.rows).toBe(0);
    expect(layout.totalHeight).toBe(0);
    expect(visibleRange(layout, 600, 0, 2)).toEqual({
      firstRow: 0,
      endRow: 0,
      start: 0,
      end: 0,
    });
  });

  it("ignores a negative or fractional count", () => {
    expect(computeLayout(config, 420, -3).count).toBe(0);
    expect(computeLayout(config, 420, 2.9).count).toBe(2);
  });

  it("centres the columns and never goes below the padding", () => {
    // 4 columns use 4 * 90 + 3 * 10 = 390 px of 420.
    expect(computeLayout(config, 420, 100).offsetX).toBe(15);
    expect(computeLayout(config, 50, 100).offsetX).toBe(10);
  });

  it("recomputes the columns on resize", () => {
    const narrow = computeLayout(config, 320, 100);
    const wide = computeLayout(config, 1020, 100);
    expect(narrow.columns).toBe(3);
    expect(wide.columns).toBe(10);
    expect(wide.rows).toBe(10);
    expect(narrow.rows).toBe(34);
  });

  it("uses the default configuration", () => {
    // ~176 px per cell with its gap: 800 px minus the padding fits 4 columns.
    const layout = computeLayout(DEFAULT_GRID_CONFIG, 800, 5000);
    expect(layout.columns).toBe(4);
    expect(layout.pitch).toBe(176);
  });
});

describe("visibleRange", () => {
  const layout = computeLayout(config, 420, 100); // 4 columns, 25 rows
  // Row r spans [10 + 100 r, 100 + 100 r).

  it("shows the first rows at the top, with the overscan below", () => {
    // Viewport 0..250: rows 0, 1, 2 (row 2 starts at 210) + 1 overscan row.
    expect(visibleRange(layout, 250, 0, 1)).toEqual({
      firstRow: 0,
      endRow: 4,
      start: 0,
      end: 16,
    });
  });

  it("widens the range by the overscan in the middle", () => {
    // Viewport 1000..1250: row 9 spans 910..1000 (not visible), row 10 starts at 1010.
    // Visible rows 10, 11, 12 (starts 1010, 1110, 1210); overscan 1 -> 9..13.
    const range = visibleRange(layout, 250, 1000, 1);
    expect(range.firstRow).toBe(9);
    expect(range.endRow).toBe(14);
    expect(range.start).toBe(36);
    expect(range.end).toBe(56);
  });

  it("includes a row that is partly visible", () => {
    // Viewport 1050..1300: row 10 (1010..1100) is partly visible.
    const range = visibleRange(layout, 250, 1050, 0);
    expect(range.firstRow).toBe(10);
    expect(range.endRow).toBe(13);
  });

  it("stops at the last row at the bottom", () => {
    const top = maxScrollTop(layout, 250);
    expect(top).toBe(layout.totalHeight - 250);
    const range = visibleRange(layout, 250, top, 2);
    expect(range.endRow).toBe(25);
    expect(range.end).toBe(100);
    expect(range.firstRow).toBe(20); // rows 22..24 visible, 2 overscan
  });

  it("clamps a scroll position beyond the content", () => {
    const top = maxScrollTop(layout, 250);
    expect(visibleRange(layout, 250, top + 5000, 1)).toEqual(
      visibleRange(layout, 250, top, 1),
    );
    expect(visibleRange(layout, 250, -40, 1)).toEqual(
      visibleRange(layout, 250, 0, 1),
    );
  });

  it("stops the last item at the count when the last row is short", () => {
    const short = computeLayout(config, 420, 10); // rows of 4, 4, 2
    const range = visibleRange(short, 1000, 0, 0);
    expect(range.endRow).toBe(3);
    expect(range.end).toBe(10);
  });

  it("is empty for a viewport without height", () => {
    expect(visibleRange(layout, 0, 0, 2).end).toBe(0);
  });

  it("covers a small content with a taller viewport", () => {
    const small = computeLayout(config, 420, 3);
    expect(visibleRange(small, 600, 0, 2)).toEqual({
      firstRow: 0,
      endRow: 1,
      start: 0,
      end: 3,
    });
  });

  it("renders a bounded number of items whatever the count", () => {
    const huge = computeLayout(DEFAULT_GRID_CONFIG, 800, 1_000_000);
    expect(huge.rows).toBe(250_000);
    const bounded = (scrollTop: number): number => {
      const range = visibleRange(huge, 600, scrollTop, 2);
      return range.end - range.start;
    };
    const rowsFitting = Math.ceil(600 / huge.pitch) + 1;
    const limit = (rowsFitting + 2 * 2) * huge.columns;
    for (const scrollTop of [
      0,
      1234,
      huge.totalHeight / 2,
      huge.totalHeight - 600,
      huge.totalHeight * 2,
    ]) {
      expect(bounded(scrollTop)).toBeLessThanOrEqual(limit);
      expect(bounded(scrollTop)).toBeGreaterThan(0);
    }
  });

  it("stays O(1): a million items cost the same as ten", () => {
    const huge = computeLayout(DEFAULT_GRID_CONFIG, 800, 1_000_000);
    const started = performance.now();
    for (let i = 0; i < 100_000; i++) {
      visibleRange(huge, 600, (i * 7919) % huge.totalHeight, 2);
    }
    // 100k calls: a loop over the rows (250k) per call would take many seconds.
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("keeps the last item in range with a million items", () => {
    const huge = computeLayout(DEFAULT_GRID_CONFIG, 800, 1_000_000);
    const range = visibleRange(huge, 600, huge.totalHeight, 2);
    expect(range.end).toBe(1_000_000);
    expect(range.endRow).toBe(huge.rows);
  });
});

describe("item positions", () => {
  const layout = computeLayout(config, 420, 10); // 4 columns, offsetX 15

  it("maps an index to its row, column and corner", () => {
    expect(itemPosition(layout, 0)).toEqual({ row: 0, col: 0, x: 15, y: 10 });
    expect(itemPosition(layout, 5)).toEqual({ row: 1, col: 1, x: 115, y: 110 });
    expect(itemPosition(layout, 9)).toEqual({ row: 2, col: 1, x: 115, y: 210 });
  });

  it("maps a row and a column back to an index", () => {
    expect(indexAt(layout, 1, 1)).toBe(5);
    expect(indexAt(layout, 2, 1)).toBe(9);
    expect(indexAt(layout, 2, 2)).toBeNull(); // past the last item
    expect(indexAt(layout, 3, 0)).toBeNull();
    expect(indexAt(layout, 0, 4)).toBeNull(); // past the last column
    expect(indexAt(layout, -1, 0)).toBeNull();
  });

  it("gives the items of a row, the last one being short", () => {
    expect(rowItems(layout, 0)).toEqual({ start: 0, end: 4 });
    expect(rowItems(layout, 2)).toEqual({ start: 8, end: 10 });
    expect(rowTop(layout, 2)).toBe(210);
  });
});

describe("navigate", () => {
  // 4 columns, 10 items: rows [0..3] [4..7] [8,9]
  const layout = computeLayout(config, 420, 10);
  const go = (index: number, key: Parameters<typeof navigate>[2], page = 2) =>
    navigate(layout, index, key, page);

  it("moves left and right across rows, and stops at the ends", () => {
    expect(go(5, "ArrowRight")).toBe(6);
    expect(go(3, "ArrowRight")).toBe(4);
    expect(go(4, "ArrowLeft")).toBe(3);
    expect(go(0, "ArrowLeft")).toBe(0);
    expect(go(9, "ArrowRight")).toBe(9);
  });

  it("moves up and down by a row", () => {
    expect(go(5, "ArrowDown")).toBe(9);
    expect(go(5, "ArrowUp")).toBe(1);
    expect(go(1, "ArrowUp")).toBe(1);
  });

  it("goes to the last item when the next row is shorter", () => {
    expect(go(7, "ArrowDown")).toBe(9);
    expect(go(6, "ArrowDown")).toBe(9);
    expect(go(9, "ArrowDown")).toBe(9);
    expect(go(8, "ArrowDown")).toBe(8);
  });

  it("goes to the first and last item with Home and End", () => {
    expect(go(6, "Home")).toBe(0);
    expect(go(6, "End")).toBe(9);
  });

  it("moves by pages and stops at the ends", () => {
    expect(go(1, "PageDown", 1)).toBe(5);
    expect(go(1, "PageDown", 2)).toBe(9);
    expect(go(1, "PageDown", 50)).toBe(9);
    expect(go(9, "PageUp", 1)).toBe(5);
    expect(go(5, "PageUp", 3)).toBe(0);
    expect(go(1, "PageDown", 0)).toBe(5); // a page is at least one row
  });

  it("does nothing without items", () => {
    const empty = computeLayout(config, 420, 0);
    expect(navigate(empty, 0, "End", 2)).toBe(0);
    expect(navigate(empty, 0, "ArrowDown", 2)).toBe(0);
  });

  it("clamps an index that is out of range", () => {
    expect(go(99, "ArrowLeft")).toBe(8);
    expect(go(-4, "ArrowRight")).toBe(1);
  });

  it("recognises the navigation keys", () => {
    expect(isNavigationKey("PageDown")).toBe(true);
    expect(isNavigationKey("a")).toBe(false);
    expect(isNavigationKey("Enter")).toBe(false);
  });
});

describe("pageRows", () => {
  it("counts the rows that fit the viewport, at least one", () => {
    const layout = computeLayout(config, 420, 100);
    expect(pageRows(layout, 450)).toBe(4); // (450 - 20 + 10) / 100
    expect(pageRows(layout, 50)).toBe(1);
    expect(pageRows(layout, 0)).toBe(1);
  });
});

describe("scrollTopToReveal", () => {
  const layout = computeLayout(config, 420, 100); // 25 rows
  const height = 250;

  it("keeps the scroll position when the item is visible", () => {
    expect(scrollTopToReveal(layout, 0, 0, height)).toBe(0);
    // Row 1 (110..200) inside 50..300 with its padding (100..210).
    expect(scrollTopToReveal(layout, 4, 50, height)).toBe(50);
  });

  it("scrolls up to show the padding above a row", () => {
    // Row 10 starts at 1010: scroll so that 1000 is the top.
    expect(scrollTopToReveal(layout, 40, 5000, height)).toBe(1000);
  });

  it("scrolls down just enough to show a row and its padding below", () => {
    // Row 10 ends at 1100, +10 padding = 1110: bottom of the viewport.
    expect(scrollTopToReveal(layout, 40, 0, height)).toBe(1110 - height);
  });

  it("stops at the ends of the content", () => {
    expect(scrollTopToReveal(layout, 0, 900, height)).toBe(0);
    expect(scrollTopToReveal(layout, 99, 0, height)).toBe(
      maxScrollTop(layout, height),
    );
  });

  it("is 0 without items or height", () => {
    expect(scrollTopToReveal(computeLayout(config, 420, 0), 0, 40, 250)).toBe(
      0,
    );
    expect(scrollTopToReveal(layout, 10, 40, 0)).toBe(0);
  });
});
