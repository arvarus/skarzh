// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string) => `asset://${encodeURIComponent(path)}`,
}));

import type { ImageRecord } from "#lib/library.ts";
import { computeLayout, DEFAULT_GRID_CONFIG } from "#lib/virtual-grid.ts";
import { stubGridViewport } from "../../test/grid";
import ThumbnailGrid from "./ThumbnailGrid.svelte";

function record(id: number, extra: Partial<ImageRecord> = {}): ImageRecord {
  return {
    id,
    path: `C:\\photos\\img-${id}.jpg`,
    size: 1,
    width: 4,
    height: 3,
    format: "jpeg",
    dateTaken: null,
    cameraMake: null,
    cameraModel: null,
    orientation: 1,
    thumbnail: `${id}.jpg`,
    thumbnailPath: `C:\\thumbs\\${id}.jpg`,
    dhash: null,
    error: null,
    scannedAt: "2024-07-15T10:00:00Z",
    modifiedMs: 1_720_951_200_000,
    ...extra,
  };
}

const COUNT = 10_000;
let viewport: ReturnType<typeof stubGridViewport>;

beforeEach(() => {
  viewport = stubGridViewport({ width: 800, height: 600 });
});
afterEach(() => {
  cleanup();
  viewport.restore();
});

const grid = () => screen.getByRole("grid");
const cells = () => screen.queryAllByRole("gridcell");
const indexOf = (cell: HTMLElement) => Number(cell.dataset.index);

function renderGrid(
  props: {
    count?: number;
    getItem?: (index: number) => ImageRecord | undefined;
    onRange?: (start: number, end: number) => void;
    resetKey?: number;
    selected?: number | null;
    revealKey?: number;
  } = {},
) {
  const onRange = vi.fn(props.onRange ?? (() => {}));
  const onSelect = vi.fn();
  const onOpen = vi.fn();
  const result = render(ThumbnailGrid, {
    count: props.count ?? COUNT,
    getItem: props.getItem ?? ((index: number) => record(index)),
    onRange,
    resetKey: props.resetKey ?? 0,
    selected: props.selected ?? null,
    revealKey: props.revealKey ?? 0,
    onSelect,
    onOpen,
  });
  return { ...result, onRange, onSelect, onOpen };
}

describe("rendering", () => {
  it("renders a bounded number of cells for 10,000 images", () => {
    renderGrid();
    const layout = computeLayout(DEFAULT_GRID_CONFIG, 800, COUNT);
    const rendered = cells().length;
    expect(layout.columns).toBe(4);
    // 600 px: ~4 rows visible + 2 rows of overscan below, 4 columns.
    expect(rendered).toBeGreaterThan(0);
    expect(rendered).toBeLessThanOrEqual(40);
    expect(document.querySelectorAll("*").length).toBeLessThan(500);
  });

  it("gives the grid the exact scroll height and the aria counts", () => {
    renderGrid();
    const layout = computeLayout(DEFAULT_GRID_CONFIG, 800, COUNT);
    expect(grid()).toHaveAttribute("aria-rowcount", String(layout.rows));
    expect(grid()).toHaveAttribute("aria-colcount", "4");
    expect(grid().querySelector<HTMLElement>(".sizer")!.style.height).toBe(
      `${layout.totalHeight}px`,
    );
    expect(grid()).toHaveAccessibleName("Image thumbnails");
  });

  it("reports the rendered range to its owner", () => {
    const { onRange } = renderGrid();
    expect(onRange).toHaveBeenLastCalledWith(0, expect.any(Number));
    const [, end] = onRange.mock.lastCall as [number, number];
    expect(end).toBe(cells().length);
  });

  it("shows thumbnails through <img> with the file name as alt text", () => {
    renderGrid({ count: 5 });
    const image = screen.getByAltText("img-3.jpg");
    expect(image.tagName).toBe("IMG");
    expect(image).toHaveAttribute("loading", "lazy");
    expect(image).toHaveAttribute("decoding", "async");
    expect(image).toHaveAttribute(
      "src",
      `asset://${encodeURIComponent("C:\\thumbs\\3.jpg")}`,
    );
  });

  it("shows a skeleton for a record that is not loaded yet", () => {
    renderGrid({
      count: 5,
      getItem: (index) => (index < 2 ? record(index) : undefined),
    });
    const all = cells();
    expect(all).toHaveLength(5);
    expect(all[0]).not.toHaveAttribute("aria-busy");
    expect(all[3]).toHaveAttribute("aria-busy", "true");
    expect(all[3]).toHaveAccessibleName("Loading");
  });

  it("shows a placeholder, with the localised reason, for an unreadable image", () => {
    renderGrid({
      count: 3,
      getItem: (index) =>
        index === 1
          ? record(1, {
              error: "decode: C:\\secret\\img-1.jpg is broken",
              thumbnail: null,
              thumbnailPath: null,
            })
          : record(index),
    });
    const placeholder = screen.getByRole("img", {
      name: "img-1.jpg: The image is damaged and could not be decoded.",
    });
    expect(placeholder).toBeInTheDocument();
    expect(screen.queryByText(/secret/)).toBeNull();
    expect(screen.getByText("Unreadable image")).toBeInTheDocument();
    expect(cells()[1]).toHaveAttribute(
      "title",
      "img-1.jpg: The image is damaged and could not be decoded.",
    );
    expect(screen.queryByAltText("img-1.jpg")).toBeNull();
  });

  it("falls back to a placeholder when the image cannot be loaded", async () => {
    renderGrid({ count: 2 });
    await fireEvent.error(screen.getByAltText("img-0.jpg"));
    expect(
      screen.getByRole("img", {
        name: "img-0.jpg: No thumbnail available",
      }),
    ).toBeInTheDocument();
  });

  it("renders nothing for an empty library", () => {
    renderGrid({ count: 0 });
    expect(cells()).toHaveLength(0);
    expect(grid()).toHaveAttribute("aria-rowcount", "0");
  });
});

describe("scrolling", () => {
  it("renders the rows around the new position, and still a bounded number", async () => {
    renderGrid();
    expect(indexOf(cells()[0])).toBe(0);

    await viewport.scrollTo(grid(), 100_000);

    const rendered = cells().map(indexOf);
    const layout = computeLayout(DEFAULT_GRID_CONFIG, 800, COUNT);
    const firstVisibleRow = Math.floor(100_000 / layout.pitch);
    expect(rendered).not.toContain(0);
    expect(rendered).toContain(firstVisibleRow * 4 + 4);
    expect(rendered.length).toBeLessThanOrEqual(40);
    expect(document.querySelectorAll("*").length).toBeLessThan(500);
  });

  it("tells the owner about the new range", async () => {
    const { onRange } = renderGrid();
    await viewport.scrollTo(grid(), 50_000);
    const [start, end] = onRange.mock.lastCall as [number, number];
    expect(start).toBeGreaterThan(1000);
    expect(end - start).toBeLessThanOrEqual(40);
  });

  it("keeps a bounded DOM from the top to the bottom", async () => {
    renderGrid();
    const layout = computeLayout(DEFAULT_GRID_CONFIG, 800, COUNT);
    let most = 0;
    for (let top = 0; top <= layout.totalHeight; top += 5000) {
      await viewport.scrollTo(grid(), top);
      most = Math.max(most, cells().length);
    }
    await viewport.scrollTo(grid(), layout.totalHeight);
    expect(indexOf(cells().at(-1)!)).toBe(COUNT - 1);
    expect(most).toBeLessThanOrEqual(40);
  });

  it("recomputes the columns when the container is resized", async () => {
    renderGrid();
    expect(grid()).toHaveAttribute("aria-colcount", "4");
    await viewport.resize(1200, 600);
    expect(grid()).toHaveAttribute("aria-colcount", "6");
    await viewport.resize(400, 600);
    expect(grid()).toHaveAttribute("aria-colcount", "2");
    expect(cells().length).toBeLessThanOrEqual(40);
  });

  it("goes back to the top when the reset key changes", async () => {
    const { rerender } = renderGrid();
    await viewport.scrollTo(grid(), 50_000);
    expect(cells().map(indexOf)).not.toContain(0);

    await rerender({ resetKey: 1 });

    expect(grid().scrollTop).toBe(0);
    expect(cells().map(indexOf)).toContain(0);
  });
});

describe("keyboard", () => {
  const press = async (key: string) => fireEvent.keyDown(grid(), { key });
  const activeIndex = () => {
    const id = grid().getAttribute("aria-activedescendant");
    return id ? indexOf(document.getElementById(id)!) : null;
  };

  it("is focusable and starts on the first image", () => {
    renderGrid();
    expect(grid()).toHaveAttribute("tabindex", "0");
    expect(activeIndex()).toBe(0);
    expect(cells()[0]).toHaveClass("active");
  });

  it("moves with the arrow keys", async () => {
    renderGrid();
    await press("ArrowRight");
    expect(activeIndex()).toBe(1);
    await press("ArrowDown");
    expect(activeIndex()).toBe(5); // 4 columns
    await press("ArrowLeft");
    expect(activeIndex()).toBe(4);
    await press("ArrowUp");
    expect(activeIndex()).toBe(0);
    await press("ArrowUp");
    expect(activeIndex()).toBe(0);
  });

  it("moves exactly one cell on a key, and marks only that cell active", async () => {
    renderGrid();
    await press("ArrowRight");
    const marked = cells().filter((cell) => cell.classList.contains("active"));
    expect(marked.map(indexOf)).toEqual([1]);
  });

  it("scrolls the active cell into view", async () => {
    renderGrid();
    for (let i = 0; i < 10; i++) await press("ArrowDown"); // row 10
    expect(activeIndex()).toBe(40);
    expect(grid().scrollTop).toBeGreaterThan(0);
    expect(cells().map(indexOf)).toContain(40);
  });

  it("goes to the last and first image with End and Home", async () => {
    renderGrid();
    await press("End");
    expect(activeIndex()).toBe(COUNT - 1);
    expect(cells().map(indexOf)).toContain(COUNT - 1);
    expect(grid().scrollTop).toBeGreaterThan(0);
    await press("Home");
    expect(activeIndex()).toBe(0);
    expect(grid().scrollTop).toBe(0);
  });

  it("moves by a page with PageDown and PageUp", async () => {
    renderGrid();
    await press("PageDown");
    const afterDown = activeIndex()!;
    // 600 px fit 3 whole rows of 176 px: 3 rows of 4 columns.
    expect(afterDown).toBe(12);
    await press("PageUp");
    expect(activeIndex()).toBe(0);
  });

  it("ignores the other keys and the modified keys", async () => {
    renderGrid();
    const unhandled = await fireEvent.keyDown(grid(), { key: "a" });
    expect(unhandled).toBe(true); // not default-prevented
    await fireEvent.keyDown(grid(), { key: "ArrowRight", ctrlKey: true });
    expect(activeIndex()).toBe(0);
  });

  it("prevents the page from scrolling on a navigation key", async () => {
    renderGrid();
    const notPrevented = await fireEvent.keyDown(grid(), { key: "ArrowDown" });
    expect(notPrevented).toBe(false);
  });

  it("makes a clicked cell the active one", async () => {
    renderGrid();
    await fireEvent.click(cells()[6]);
    expect(activeIndex()).toBe(6);
  });

  it("drops aria-activedescendant when the active cell is not rendered", async () => {
    renderGrid();
    await viewport.scrollTo(grid(), 100_000);
    expect(grid()).not.toHaveAttribute("aria-activedescendant");
  });

  it("brings the active cell back when the grid takes the focus", async () => {
    renderGrid();
    await viewport.scrollTo(grid(), 100_000);
    await fireEvent.focus(grid());
    expect(grid().scrollTop).toBe(0);
    expect(activeIndex()).toBe(0);
  });

  it("does nothing without images", async () => {
    renderGrid({ count: 0 });
    const notPrevented = await fireEvent.keyDown(grid(), { key: "ArrowDown" });
    expect(notPrevented).toBe(true);
    expect(grid()).not.toHaveAttribute("aria-activedescendant");
  });
});

describe("selection", () => {
  const press = async (key: string) => fireEvent.keyDown(grid(), { key });

  it("selects the clicked cell", async () => {
    const { onSelect } = renderGrid();
    await fireEvent.click(cells()[6]);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(6);
  });

  it("selects the active cell with Space, without opening it", async () => {
    const { onSelect, onOpen } = renderGrid();
    await press("ArrowRight");
    expect(onSelect).not.toHaveBeenCalled(); // moving alone selects nothing
    const notPrevented = await press(" ");
    expect(notPrevented).toBe(false);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(1);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("opens the active cell with Enter, without selecting it by itself", async () => {
    const { onSelect, onOpen } = renderGrid();
    await press("ArrowRight");
    const notPrevented = await press("Enter");
    expect(notPrevented).toBe(false);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("ignores the repeats of a held Enter or Space", async () => {
    const { onSelect, onOpen } = renderGrid();
    await fireEvent.keyDown(grid(), { key: "Enter", repeat: true });
    await fireEvent.keyDown(grid(), { key: " ", repeat: true });
    expect(onOpen).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("opens the cell that is double-clicked, after the clicks selected it", async () => {
    const { onSelect, onOpen } = renderGrid();
    const target = cells()[6];
    await fireEvent.click(target);
    await fireEvent.click(target, { detail: 2 });
    await fireEvent.dblClick(target);
    expect(onSelect.mock.calls).toEqual([[6], [6]]);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(6);
    expect(grid().getAttribute("aria-activedescendant")).toBe(target.id);
  });

  it("ignores a double click outside the cells", async () => {
    const { onOpen } = renderGrid();
    await fireEvent.dblClick(grid());
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("does not open anything when it has no images", async () => {
    const { onOpen } = renderGrid({ count: 0 });
    await press("Enter");
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("selects the cell it moves to while an image is selected", async () => {
    const { onSelect, rerender } = renderGrid({ selected: 0 });
    // The owner of the selection follows what the grid reports.
    await press("ArrowRight");
    await rerender({ selected: 1 });
    await press("ArrowDown");
    await rerender({ selected: 5 });
    await press("End");
    expect(onSelect.mock.calls).toEqual([[1], [5], [COUNT - 1]]);
  });

  it("moves from the selected image, wherever it is now, not from where the cursor was", async () => {
    const { onSelect, rerender } = renderGrid({ selected: 2 });
    // Images were inserted before the selected one: it is the cell 7 now.
    await rerender({ selected: 7 });
    await press("ArrowRight");
    expect(onSelect).toHaveBeenLastCalledWith(8);
    await rerender({ selected: 7 });
    await press("ArrowLeft");
    expect(onSelect).toHaveBeenLastCalledWith(6);
    await press("ArrowDown");
    expect(onSelect).toHaveBeenLastCalledWith(11);
  });

  it("does not scroll when the selected image only moves in the list", async () => {
    const { rerender } = renderGrid({ selected: 2 });
    await viewport.scrollTo(grid(), 400);
    const top = grid().scrollTop;
    // Far from the screen, or on it: a refresh that shifts the image never scrolls.
    await rerender({ selected: 1200 });
    expect(grid().scrollTop).toBe(top);
    await rerender({ selected: 20 });
    expect(grid().scrollTop).toBe(top);
    expect(cells().map(indexOf)).not.toContain(1200);
  });

  it("keeps the keyboard cursor on the selected image when it moves", async () => {
    const { rerender } = renderGrid({ selected: 2 });
    await rerender({ selected: 9 });
    const cell = cells().find((candidate) => indexOf(candidate) === 9)!;
    expect(grid().getAttribute("aria-activedescendant")).toBe(cell.id);
    expect(cell).toHaveClass("selected");
    expect(
      cells()
        .filter(
          (candidate) => candidate.getAttribute("aria-selected") === "true",
        )
        .map(indexOf),
    ).toEqual([9]);
  });

  it("marks the selected cell, and only it, for assistive technology", () => {
    renderGrid({ selected: 2 });
    const marked = cells().filter(
      (cell) => cell.getAttribute("aria-selected") === "true",
    );
    expect(marked.map(indexOf)).toEqual([2]);
    expect(marked[0]).toHaveClass("selected");
  });

  it("keeps the selected cell in view when a resize changes the columns", async () => {
    renderGrid({ selected: 400 });
    await viewport.scrollTo(grid(), 0);
    expect(cells().map(indexOf)).not.toContain(400);
    // The panel opens: the grid gets narrower, so it has fewer columns and more rows.
    await viewport.resize(400, 600);
    const layout = computeLayout(DEFAULT_GRID_CONFIG, 400, COUNT);
    expect(layout.columns).toBe(2);
    expect(grid().scrollTop).toBeGreaterThan(0);
    expect(cells().map(indexOf)).toContain(400);
  });

  it("follows a selection made elsewhere: the keyboard cursor goes to it and it is brought into view", async () => {
    const { rerender } = renderGrid({ selected: 0 });
    await rerender({ selected: 400, revealKey: 1 });
    expect(grid().scrollTop).toBeGreaterThan(0);
    expect(cells().map(indexOf)).toContain(400);
    expect(grid().getAttribute("aria-activedescendant")).toBe(
      cells().find((cell) => indexOf(cell) === 400)!.id,
    );
  });

  it("does not move the scroll position on a resize without selection", async () => {
    renderGrid();
    await viewport.scrollTo(grid(), 20_000);
    await viewport.resize(400, 600);
    expect(grid().scrollTop).toBe(20_000);
  });

  it("gives the focus to the grid", () => {
    const { component } = renderGrid();
    (component as unknown as { focus: () => void }).focus();
    expect(grid()).toHaveFocus();
  });
});

describe("rows and cells", () => {
  it("lays the cells out in rows with their aria indexes", () => {
    renderGrid({ count: 10 });
    const rows = screen.getAllByRole("row");
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveAttribute("aria-rowindex", "1");
    expect(rows[2]).toHaveAttribute("aria-rowindex", "3");
    const second = cells()[5];
    expect(second).toHaveAttribute("aria-colindex", "2");
    expect(second.parentElement).toBe(rows[1]);
  });
});
