import { describe, expect, it } from "vitest";
import {
  computeStripLayout,
  DEFAULT_STRIP_CONFIG,
  isStripNavigationKey,
  itemLeft,
  maxScrollLeft,
  maxStripItems,
  MAX_STRIP_WIDTH,
  scrollLeftToCenter,
  scrollLeftToReveal,
  stripNavigate,
  stripPageItems,
  visibleStripRange,
  wheelScrollDelta,
  type StripConfig,
} from "./virtual-strip";

// pitch 100, simple numbers: item 90 + gap 10, padding 10.
const config: StripConfig = {
  itemSize: 90,
  gap: 10,
  padding: 10,
  overscan: 2,
};

describe("computeStripLayout", () => {
  it("computes the exact scroll width", () => {
    const layout = computeStripLayout(config, 5);
    expect(layout.pitch).toBe(100);
    // 2 * padding + 5 items + 4 gaps
    expect(layout.totalWidth).toBe(20 + 450 + 40);
    expect(computeStripLayout(config, 1).totalWidth).toBe(20 + 90);
  });

  it("is empty without items, whatever the count says", () => {
    const layout = computeStripLayout(config, 0);
    expect(layout.totalWidth).toBe(0);
    expect(visibleStripRange(layout, 600, 0, 2)).toEqual({ start: 0, end: 0 });
    expect(computeStripLayout(config, -4).count).toBe(0);
    expect(computeStripLayout(config, 3.9).count).toBe(3);
  });

  it("places an item after the padding and the items before it", () => {
    const layout = computeStripLayout(config, 10);
    expect(itemLeft(layout, 0)).toBe(10);
    expect(itemLeft(layout, 3)).toBe(310);
  });
});

describe("visibleStripRange", () => {
  const layout = computeStripLayout(config, 1000);

  it("starts at the first item and adds the overscan after the last visible one", () => {
    // 450 px: items 0..4 intersect (item 4 starts at 410), overscan 2 -> up to 6.
    expect(visibleStripRange(layout, 450, 0, 2)).toEqual({ start: 0, end: 7 });
  });

  it("follows the scroll position, with the overscan on both sides", () => {
    // left 1000: first item whose right edge (padding + i * 100 + 90) is after 1000 is 10 (1100).
    // right 1450: last item starting before it is 14 (1410).
    expect(visibleStripRange(layout, 450, 1000, 2)).toEqual({
      start: 8,
      end: 17,
    });
  });

  it("does not render an item that is only an edge-width away", () => {
    // Item 9 ends at 10 + 900 + 90 = 1000: just outside a viewport that starts there.
    expect(visibleStripRange(layout, 100, 1000, 0)).toEqual({
      start: 10,
      end: 11,
    });
  });

  it("clamps at both ends", () => {
    const end = maxScrollLeft(layout, 450);
    const range = visibleStripRange(layout, 450, end + 5000, 2);
    expect(range.end).toBe(1000);
    expect(visibleStripRange(layout, 450, -300, 0).start).toBe(0);
  });

  it("has nothing to show in a viewport without width", () => {
    expect(visibleStripRange(layout, 0, 0, 2)).toEqual({ start: 0, end: 0 });
  });

  it("renders a bounded number of items on a 100 000-image library", () => {
    const big = computeStripLayout(DEFAULT_STRIP_CONFIG, 100_000);
    for (const left of [0, 123_456, big.totalWidth / 2, big.totalWidth]) {
      const { start, end } = visibleStripRange(
        big,
        1920,
        left,
        DEFAULT_STRIP_CONFIG.overscan,
      );
      expect(end).toBeGreaterThan(start);
      // A 1920 px wide viewport shows about 21 items; with the overscan, a few dozen at most.
      expect(end - start).toBeLessThanOrEqual(40);
    }
    // A very wide screen still stays bounded.
    const wide = visibleStripRange(big, 7680, 50_000, 6);
    expect(wide.end - wide.start).toBeLessThanOrEqual(110);
  });

  it("is O(1): a library of ten million items costs the same", () => {
    const huge = computeStripLayout(config, 10_000_000);
    const range = visibleStripRange(huge, 450, 123_456_789, 2);
    expect(range.end - range.start).toBeLessThanOrEqual(10);
    expect(range.start).toBeGreaterThan(1_000_000);
  });
});

describe("maxStripItems", () => {
  it("is what fits in the widest element the browser is trusted with", () => {
    const items = maxStripItems(DEFAULT_STRIP_CONFIG);
    expect(items).toBeGreaterThan(300_000);
    expect(
      computeStripLayout(DEFAULT_STRIP_CONFIG, items).totalWidth,
    ).toBeLessThanOrEqual(MAX_STRIP_WIDTH);
    expect(
      computeStripLayout(DEFAULT_STRIP_CONFIG, items + 1).totalWidth,
    ).toBeGreaterThan(MAX_STRIP_WIDTH);
    // 100 000 images are far below it.
    expect(items).toBeGreaterThan(100_000);
  });
});

describe("stripNavigate", () => {
  const layout = computeStripLayout(config, 50);

  it("moves one item at a time and stops at the ends", () => {
    expect(stripNavigate(layout, 10, "ArrowRight", 5)).toBe(11);
    expect(stripNavigate(layout, 10, "ArrowLeft", 5)).toBe(9);
    expect(stripNavigate(layout, 0, "ArrowLeft", 5)).toBe(0);
    expect(stripNavigate(layout, 49, "ArrowRight", 5)).toBe(49);
  });

  it("goes to the first and the last item", () => {
    expect(stripNavigate(layout, 20, "Home", 5)).toBe(0);
    expect(stripNavigate(layout, 20, "End", 5)).toBe(49);
  });

  it("moves by a page and stops at the ends", () => {
    expect(stripNavigate(layout, 20, "PageDown", 6)).toBe(26);
    expect(stripNavigate(layout, 20, "PageUp", 6)).toBe(14);
    expect(stripNavigate(layout, 47, "PageDown", 6)).toBe(49);
    expect(stripNavigate(layout, 2, "PageUp", 6)).toBe(0);
    // A page is never less than one item.
    expect(stripNavigate(layout, 20, "PageDown", 0)).toBe(21);
  });

  it("clamps an index that is out of range and handles an empty strip", () => {
    expect(stripNavigate(layout, 500, "ArrowLeft", 5)).toBe(48);
    expect(stripNavigate(computeStripLayout(config, 0), 3, "End", 5)).toBe(0);
  });

  it("knows its keys", () => {
    for (const key of [
      "ArrowLeft",
      "ArrowRight",
      "Home",
      "End",
      "PageUp",
      "PageDown",
    ]) {
      expect(isStripNavigationKey(key)).toBe(true);
    }
    expect(isStripNavigationKey("ArrowUp")).toBe(false);
    expect(isStripNavigationKey("Enter")).toBe(false);
  });
});

describe("stripPageItems", () => {
  it("counts the items that fit entirely, at least one", () => {
    const layout = computeStripLayout(config, 50);
    // (450 - 20 + 10) / 100 = 4.4 -> 4
    expect(stripPageItems(layout, 450)).toBe(4);
    expect(stripPageItems(layout, 10)).toBe(1);
  });
});

describe("scrollLeftToReveal", () => {
  const layout = computeStripLayout(config, 100);

  it("keeps the position when the item is entirely visible", () => {
    expect(scrollLeftToReveal(layout, 3, 100, 450)).toBe(100);
  });

  it("scrolls back just enough to show an item on the left", () => {
    // item 3 starts at 310; with its padding the left edge is 300.
    expect(scrollLeftToReveal(layout, 3, 800, 450)).toBe(300);
  });

  it("scrolls forward just enough to show an item on the right", () => {
    // item 20 starts at 2010, ends at 2100, padding 10 -> 2110; viewport 450.
    expect(scrollLeftToReveal(layout, 20, 0, 450)).toBe(2110 - 450);
  });

  it("stays inside the content", () => {
    expect(scrollLeftToReveal(layout, 0, 500, 450)).toBe(0);
    const max = maxScrollLeft(layout, 450);
    expect(scrollLeftToReveal(layout, 99, 0, 450)).toBe(max);
  });

  it("does nothing without items or width", () => {
    expect(scrollLeftToReveal(computeStripLayout(config, 0), 0, 50, 450)).toBe(
      0,
    );
    expect(scrollLeftToReveal(layout, 5, 50, 0)).toBe(0);
  });
});

describe("scrollLeftToCenter", () => {
  const layout = computeStripLayout(config, 100);

  it("puts the item in the middle of the viewport", () => {
    // item 20: 2010..2100, middle 2055; viewport 450 -> left 1830.
    expect(scrollLeftToCenter(layout, 20, 450)).toBe(1830);
  });

  it("stops at the ends of the content", () => {
    expect(scrollLeftToCenter(layout, 0, 450)).toBe(0);
    expect(scrollLeftToCenter(layout, 99, 450)).toBe(
      maxScrollLeft(layout, 450),
    );
    expect(scrollLeftToCenter(layout, 99, 0)).toBe(0);
  });
});

describe("wheelScrollDelta", () => {
  it("turns a vertical wheel into a horizontal move", () => {
    expect(
      wheelScrollDelta({ deltaX: 0, deltaY: 100, deltaMode: 0 }, 800),
    ).toBe(100);
    expect(
      wheelScrollDelta({ deltaX: 0, deltaY: -100, deltaMode: 0 }, 800),
    ).toBe(-100);
  });

  it("converts lines and pages to pixels", () => {
    expect(wheelScrollDelta({ deltaX: 0, deltaY: 3, deltaMode: 1 }, 800)).toBe(
      120,
    );
    expect(wheelScrollDelta({ deltaX: 0, deltaY: 1, deltaMode: 2 }, 800)).toBe(
      800,
    );
  });

  it("leaves a horizontal turn to the browser", () => {
    expect(wheelScrollDelta({ deltaX: 80, deltaY: 0, deltaMode: 0 }, 800)).toBe(
      0,
    );
    expect(
      wheelScrollDelta({ deltaX: 80, deltaY: 10, deltaMode: 0 }, 800),
    ).toBe(0);
    expect(wheelScrollDelta({ deltaX: 0, deltaY: 0, deltaMode: 0 }, 800)).toBe(
      0,
    );
  });
});
