import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
const listenMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
  convertFileSrc: (path: string) => path,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: listenMock }));

import { routeEvents, routeInvoke } from "../test/backend";
import { imageRecord } from "../test/records";
import { MAX_IDS_PAGE } from "./library";
import { LibraryView } from "./library-view.svelte";

/**
 * Several images selected. The library of these tests is a list of ids in the current order
 * (what a sort gives): a test changes it, as a scan does, then asks the view to refresh. The size
 * of an image is `sizeOf(id)` wherever it is read (a record or `library_ids`).
 */
let order: number[] = [];
let idsAnswer: ((offset: number, limit: number) => unknown) | null = null;
/** Answers of `library_ids` the test holds back. */
let heldIds: { release: () => void }[] = [];
let holdIds = false;
let positionFails = false;

const sizeOf = (id: number) => 1000 + id;
const range = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => from + i);
const calls = (command: string) =>
  invokeMock.mock.calls.filter(([c]) => c === command);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  routeEvents(listenMock);
  order = range(0, 100);
  idsAnswer = null;
  heldIds = [];
  holdIds = false;
  positionFails = false;
  routeInvoke(invokeMock, {
    scan_status: () => ({ state: "idle" }),
    scan_start: () => undefined,
    library_stats: () => ({
      total: order.length,
      failed: 0,
      hashed: order.length,
    }),
    library_list: (args) => {
      const { offset, limit } = args as { offset: number; limit: number };
      return order
        .slice(offset, offset + limit)
        .map((id) => imageRecord(id, { size: sizeOf(id) }));
    },
    library_get: (args) => {
      const { id } = args as { id: number };
      return order.includes(id) ? imageRecord(id, { size: sizeOf(id) }) : null;
    },
    library_position: (args) => {
      if (positionFails) throw { code: "internal_error", message: "boom" };
      const { id } = args as { id: number };
      const index = order.indexOf(id);
      return index < 0 ? null : index;
    },
    library_ids: (args) => {
      const { offset, limit } = args as { offset: number; limit: number };
      const answer = () =>
        idsAnswer
          ? idsAnswer(offset, limit)
          : order
              .slice(offset, offset + Math.min(limit, MAX_IDS_PAGE))
              .map((id) => ({ id, size: sizeOf(id) }));
      if (!holdIds) return answer();
      return new Promise((resolve) =>
        heldIds.push({ release: () => resolve(answer()) }),
      );
    },
  });
});
afterEach(() => vi.useRealTimers());

const settle = () => vi.advanceTimersByTimeAsync(0);

async function opened(options: { maxPages?: number } = {}) {
  const view = new LibraryView({
    pages: { pageSize: 20, ...options },
    preview: { debounceMs: 0 },
    viewer: { fetchPreview: () => new Promise(() => {}), warm: () => {} },
  });
  await view.open();
  view.pages.setWindow(0, 20);
  await settle();
  return view;
}

const ids = (view: LibraryView) =>
  [...view.selection.ids()].sort((a, b) => a - b);

describe("a plain selection is a selection of one image", () => {
  it("holds the image in the set and behaves as it always did", async () => {
    const view = await opened();
    expect(view.hasSelection).toBe(false);
    expect(view.selection.count).toBe(0);

    view.select(3);
    expect(view.hasSelection).toBe(true);
    expect(view.isMultiple).toBe(false);
    expect(ids(view)).toEqual([3]);
    expect(view.selection.totalBytes).toBe(sizeOf(3));
    expect(view.selectedIndex).toBe(3);
    expect(view.selectedRecord?.id).toBe(3);
    expect(view.previewTarget).toBe(3);
    expect(view.isSelected(3)).toBe(true);
    expect(view.isSelected(4)).toBe(false);

    view.select(4);
    expect(ids(view)).toEqual([4]);
    expect(view.previewTarget).toBe(4);
    view.clearSelection();
    expect(view.hasSelection).toBe(false);
    expect(view.selection.count).toBe(0);
    view.destroy();
  });

  it("holds the image of a position whose page was not loaded once it is tied", async () => {
    const view = await opened({ maxPages: 2 });
    view.pages.setWindow(60, 80);
    await settle();
    view.select(5); // page 0 is gone: only a position
    expect(view.hasSelection).toBe(true);
    expect(view.selection.count).toBe(0);
    view.pages.setWindow(0, 20);
    await settle();
    await view.refreshStats(false);
    expect(ids(view)).toEqual([5]);
    expect(view.previewTarget).toBe(5);
    view.destroy();
  });

  it("a selection out of range clears everything", async () => {
    const view = await opened();
    view.select(3);
    view.toggle(5);
    view.select(1000);
    expect(view.hasSelection).toBe(false);
    expect(view.selection.count).toBe(0);
    view.destroy();
  });
});

describe("toggling an image", () => {
  it("adds and removes images, and several make a selection without preview", async () => {
    const view = await opened();
    view.select(2);
    view.toggle(5);
    expect(ids(view)).toEqual([2, 5]);
    expect(view.isMultiple).toBe(true);
    expect(view.selection.totalBytes).toBe(sizeOf(2) + sizeOf(5));
    expect(view.previewTarget).toBeNull();
    expect(view.isSelected(2)).toBe(true);
    expect(view.isSelected(5)).toBe(true);
    expect(view.isSelected(3)).toBe(false);
    // The focus (the anchor) is the last one clicked.
    expect(view.selectedIndex).toBe(5);

    view.toggle(8);
    expect(ids(view)).toEqual([2, 5, 8]);
    view.toggle(5);
    expect(ids(view)).toEqual([2, 8]);
    expect(view.isSelected(5)).toBe(false);
    expect(view.selection.totalBytes).toBe(sizeOf(2) + sizeOf(8));
    // The removed image is still where the next range starts from.
    expect(view.selectedIndex).toBe(5);
    view.destroy();
  });

  it("starts a selection from nothing", async () => {
    const view = await opened();
    view.toggle(4);
    expect(ids(view)).toEqual([4]);
    expect(view.hasSelection).toBe(true);
    expect(view.selectedIndex).toBe(4);
    expect(view.previewTarget).toBe(4);
    view.destroy();
  });

  it("going down to one image makes it the plain selection", async () => {
    const view = await opened();
    view.select(2);
    view.toggle(5);
    view.toggle(5);
    expect(ids(view)).toEqual([2]);
    expect(view.isMultiple).toBe(false);
    expect(view.selectedIndex).toBe(2);
    expect(view.selectedRecord?.id).toBe(2);
    expect(view.previewTarget).toBe(2);
    view.destroy();
  });

  it("finds the one image left when it is in no loaded page", async () => {
    const view = await opened({ maxPages: 2 });
    view.select(2);
    // The pages move away: image 2 is in none of them.
    view.pages.setWindow(60, 80);
    await settle();
    expect(view.pages.hasPage(0)).toBe(false);
    view.toggle(65); // page 3, loaded
    expect(ids(view)).toEqual([2, 65]);
    view.toggle(65); // 2 is left
    expect(ids(view)).toEqual([2]);
    expect(view.isMultiple).toBe(false);
    await settle();
    expect(view.selectedIndex).toBe(2);
    expect(view.selectedRecord?.id).toBe(2);
    expect(view.previewTarget).toBe(2);
    expect(calls("library_position").at(-1)?.[1]).toMatchObject({ id: 2 });
    view.destroy();
  });

  it("marks no cell and shows the last record while the position of the image left is looked for", async () => {
    const view = await opened({ maxPages: 2 });
    view.select(2);
    view.pages.setWindow(60, 80);
    await settle();
    view.toggle(65);
    view.toggle(65); // 2 is left, in no loaded page: right now, before the backend answers
    expect(ids(view)).toEqual([2]);
    // Neither the cell just deselected nor the old position is marked or used.
    expect(view.selectedIndex).toBeNull();
    expect(view.isSelected(65)).toBe(false);
    expect(range(60, 20).some((index) => view.isSelected(index))).toBe(false);
    // The panel keeps the image it was showing for it.
    expect(view.hasSelection).toBe(true);
    expect(view.selectedRecord?.id).toBe(2);
    expect(view.previewTarget).toBe(2);
    await settle();
    expect(view.selectedIndex).toBe(2);
    expect(view.isSelected(2)).toBe(true);
    view.destroy();
  });

  it("keeps the image left selected, without a position, when the lookup fails, and asks again at the next refresh", async () => {
    const view = await opened({ maxPages: 2 });
    view.select(2);
    view.pages.setWindow(60, 80);
    await settle();
    view.toggle(65);
    positionFails = true;
    view.toggle(65);
    await settle();
    expect(ids(view)).toEqual([2]);
    expect(view.selectedIndex).toBeNull();
    expect(view.selectedRecord?.id).toBe(2);
    expect(range(0, 100).some((index) => view.isSelected(index))).toBe(false);

    positionFails = false;
    await view.refreshStats(false);
    await settle();
    expect(view.selectedIndex).toBe(2);
    expect(view.isSelected(2)).toBe(true);
    view.destroy();
  });

  it("removing the last image closes the panel and the full screen view", async () => {
    const view = await opened();
    view.viewer.openAt(4);
    expect(view.viewer.open).toBe(true);
    view.toggle(4);
    expect(view.selection.count).toBe(0);
    expect(view.hasSelection).toBe(false);
    expect(view.viewer.open).toBe(false);
    view.destroy();
  });

  it("ignores an image whose record is not loaded and an index out of range", async () => {
    const view = await opened();
    view.select(2);
    view.toggle(80); // page not loaded
    view.toggle(-1);
    view.toggle(100);
    view.toggle(1.5);
    expect(ids(view)).toEqual([2]);
    view.destroy();
  });

  it("moves the focus with an action, so that the grid scrolls to it", async () => {
    const view = await opened();
    view.select(2);
    const key = view.revealKey;
    view.toggle(6);
    expect(view.revealKey).toBeGreaterThan(key);
    view.destroy();
  });
});

describe("selecting a range", () => {
  it("takes the loaded records between the anchor and the image, in both directions", async () => {
    const view = await opened();
    view.select(4);
    view.selectRange(8);
    expect(ids(view)).toEqual([4, 5, 6, 7, 8]);
    expect(view.selection.totalBytes).toBe(
      [4, 5, 6, 7, 8].reduce((sum, id) => sum + sizeOf(id), 0),
    );
    // The anchor stays: the next range starts from it, and replaces the previous one.
    expect(view.selectedIndex).toBe(4);
    view.selectRange(2);
    expect(ids(view)).toEqual([2, 3, 4]);
    view.selectRange(4);
    expect(ids(view)).toEqual([4]);
    expect(view.isMultiple).toBe(false);
    expect(calls("library_ids")).toHaveLength(0);
    view.destroy();
  });

  it("does not move the focus nor scroll the grid", async () => {
    const view = await opened();
    view.select(4);
    const key = view.revealKey;
    view.selectRange(9);
    expect(view.revealKey).toBe(key);
    expect(view.selectedIndex).toBe(4);
    expect(view.selectedRecord?.id).toBe(4);
    view.destroy();
  });

  it("starts from the toggled image", async () => {
    const view = await opened();
    view.select(1);
    view.toggle(6);
    view.selectRange(8);
    expect(ids(view)).toEqual([6, 7, 8]);
    view.destroy();
  });

  it("is a plain selection without a focused image", async () => {
    const view = await opened();
    view.selectRange(3);
    expect(ids(view)).toEqual([3]);
    expect(view.selectedIndex).toBe(3);
    view.destroy();
  });

  it("asks the backend for the ids when the records are not loaded", async () => {
    const view = await opened();
    view.select(2);
    view.selectRange(90);
    expect(view.selection.count).toBe(1); // not there yet
    await settle();
    expect(calls("library_ids")).toHaveLength(1);
    expect(calls("library_ids")[0][1]).toEqual({
      sort: "path",
      offset: 2,
      limit: 89,
      similarityDistance: undefined,
    });
    expect(ids(view)).toEqual(range(2, 89));
    expect(view.selection.totalBytes).toBe(
      range(2, 89).reduce((sum, id) => sum + sizeOf(id), 0),
    );
    expect(view.previewTarget).toBeNull();
    expect(view.selectedIndex).toBe(2); // the anchor stayed
    view.destroy();
  });

  it("asks for a long range even when every record is loaded", async () => {
    order = range(0, 3000);
    const view = new LibraryView({
      pages: { pageSize: 1500, maxPages: 4 },
      preview: { debounceMs: 0 },
    });
    await view.open();
    view.pages.setWindow(0, 3000);
    await settle();
    view.select(0);
    view.selectRange(2500);
    await settle();
    expect(calls("library_ids")).toHaveLength(1);
    expect(view.selection.count).toBe(2501);
    view.destroy();
  });

  it("sends the similarity distance for that sort only", async () => {
    const view = await opened();
    view.setSort("similarity");
    view.pages.setWindow(0, 20);
    await settle();
    view.select(1);
    view.selectRange(70);
    await settle();
    expect(calls("library_ids")[0][1]).toMatchObject({
      sort: "similarity",
      similarityDistance: 5,
    });
    view.destroy();
  });

  it("drops the answer when the selection changed meanwhile", async () => {
    const view = await opened();
    view.select(2);
    holdIds = true;
    view.selectRange(90);
    view.select(7);
    for (const held of heldIds) held.release();
    await settle();
    expect(ids(view)).toEqual([7]);

    // Also when it was cleared.
    heldIds = [];
    view.select(2);
    view.selectRange(90);
    view.clearSelection();
    for (const held of heldIds) held.release();
    await settle();
    expect(view.selection.count).toBe(0);
    expect(view.hasSelection).toBe(false);
    view.destroy();
  });

  it("keeps the selection when the backend fails", async () => {
    const view = await opened();
    view.select(2);
    idsAnswer = () => {
      throw { code: "internal_error", message: "boom" };
    };
    view.selectRange(90);
    await settle();
    expect(ids(view)).toEqual([2]);
    expect(view.hasSelection).toBe(true);
    view.destroy();
  });
});

describe("selecting everything", () => {
  it("takes the whole library in one call, wherever the pages are", async () => {
    const view = await opened();
    view.pages.setWindow(40, 60);
    await settle();
    view.select(45);
    view.selectAll();
    await settle();
    expect(calls("library_ids")).toHaveLength(1);
    expect(calls("library_ids")[0][1]).toMatchObject({ offset: 0, limit: 100 });
    expect(view.selection.count).toBe(100);
    expect(view.isMultiple).toBe(true);
    expect(view.previewTarget).toBeNull();
    expect(view.selection.has(0)).toBe(true);
    expect(view.selection.has(99)).toBe(true);
    expect(view.selection.totalBytes).toBe(
      order.reduce((sum, id) => sum + sizeOf(id), 0),
    );
    // The anchor stays where it was.
    expect(view.selectedRecord?.id).toBe(45);
    view.destroy();
  });

  it("works from nothing, and a library of one image selects it as a plain selection", async () => {
    order = [7];
    const view = await opened();
    view.selectAll();
    await settle();
    expect(ids(view)).toEqual([7]);
    expect(view.isMultiple).toBe(false);
    expect(view.selectedIndex).toBe(0);
    expect(view.selectedRecord?.id).toBe(7);
    expect(view.previewTarget).toBe(7);
    view.destroy();
  });

  it("asks again for each block of a big library", async () => {
    order = range(0, MAX_IDS_PAGE * 2 + 10);
    const view = await opened();
    view.selectAll();
    await settle();
    const asked = (offset: number, limit: number) => ({
      sort: "path",
      offset,
      limit,
      similarityDistance: undefined,
    });
    expect(calls("library_ids").map(([, args]) => args)).toEqual([
      asked(0, MAX_IDS_PAGE),
      asked(MAX_IDS_PAGE, MAX_IDS_PAGE),
      asked(MAX_IDS_PAGE * 2, 10),
    ]);
    expect(view.selection.count).toBe(MAX_IDS_PAGE * 2 + 10);
    view.destroy();
  });

  it("does nothing without images", async () => {
    order = [];
    const view = await opened();
    view.selectAll();
    await settle();
    expect(calls("library_ids")).toHaveLength(0);
    expect(view.hasSelection).toBe(false);
    view.destroy();
  });

  it("is dropped when the selection changed while it was read", async () => {
    const view = await opened();
    holdIds = true;
    view.selectAll();
    view.select(3);
    for (const held of heldIds) held.release();
    await settle();
    expect(ids(view)).toEqual([3]);
    view.destroy();
  });
});

describe("the set follows the images", () => {
  async function selectedSet() {
    const view = await opened();
    view.select(2);
    view.toggle(5);
    view.toggle(7);
    return view;
  }

  it("when images are inserted before them", async () => {
    const view = await selectedSet();
    order = [...range(1000, 3), ...order];
    await view.refreshStats(false);
    await settle();
    expect(ids(view)).toEqual([2, 5, 7]);
    expect(view.isSelected(5)).toBe(true); // image 2 is now at 5
    expect(view.isSelected(8)).toBe(true);
    expect(view.isSelected(10)).toBe(true);
    expect(view.isSelected(2)).toBe(false);
    expect(view.selection.totalBytes).toBe(sizeOf(2) + sizeOf(5) + sizeOf(7));
    expect(view.previewTarget).toBeNull();
    view.destroy();
  });

  it("when the whole order changes", async () => {
    const view = await selectedSet();
    order = [...order].reverse();
    await view.refreshStats(true);
    await settle();
    expect(ids(view)).toEqual([2, 5, 7]);
    expect(range(0, 20).filter((index) => view.isSelected(index))).toEqual([]);
    view.pages.setWindow(80, 100);
    await settle();
    expect(range(80, 20).filter((index) => view.isSelected(index))).toEqual([
      92, 94, 97,
    ]);
    view.destroy();
  });

  it("when the pages that hold them are not loaded", async () => {
    const view = await opened({ maxPages: 2 });
    view.select(2);
    view.toggle(5);
    view.pages.setWindow(60, 80);
    await settle();
    order = [...range(1000, 4), ...order];
    await view.refreshStats(false);
    await settle();
    expect(ids(view)).toEqual([2, 5]);
    view.pages.setWindow(0, 20);
    await settle();
    expect(view.isSelected(6)).toBe(true);
    expect(view.isSelected(9)).toBe(true);
    view.destroy();
  });
});

describe("images that vanish", () => {
  it("leave the set when a scan ended without them", async () => {
    const view = await opened();
    view.select(2);
    view.toggle(5);
    view.toggle(7);
    order = order.filter((id) => id !== 5);
    await view.refreshStats(true);
    await settle();
    expect(ids(view)).toEqual([2, 7]);
    expect(view.selection.totalBytes).toBe(sizeOf(2) + sizeOf(7));
    expect(view.selectedRecord?.id).toBe(7);
    view.destroy();
  });

  it("leave the set when the library shrank", async () => {
    const view = await opened();
    view.select(2);
    view.toggle(5);
    order = order.filter((id) => id !== 2);
    await view.refreshStats(false);
    await settle();
    expect(ids(view)).toEqual([5]);
    // One image left: it is the plain selection.
    expect(view.isMultiple).toBe(false);
    expect(view.selectedRecord?.id).toBe(5);
    expect(view.previewTarget).toBe(5);
    view.destroy();
  });

  it("keep the others selected, without an anchor, when the focused image vanished", async () => {
    const view = await opened();
    view.select(2);
    view.toggle(5);
    view.toggle(7);
    order = order.filter((id) => id !== 7);
    await view.refreshStats(true);
    await settle();
    expect(ids(view)).toEqual([2, 5]);
    expect(view.isMultiple).toBe(true);
    expect(view.selectedIndex).toBeNull();
    expect(view.selectedRecord).toBeUndefined();
    expect(view.hasSelection).toBe(true);
    // A range without an anchor is a plain selection.
    view.selectRange(9);
    expect(ids(view)).toEqual([view.pages.get(9)!.id]);
    view.destroy();
  });

  it("empty the selection when none is left", async () => {
    const view = await opened();
    view.select(2);
    view.toggle(5);
    order = order.filter((id) => id !== 2 && id !== 5);
    await view.refreshStats(true);
    await settle();
    expect(view.selection.count).toBe(0);
    expect(view.hasSelection).toBe(false);
    view.destroy();
  });

  it("take the new size of a file that changed", async () => {
    const view = await opened();
    view.select(2);
    view.toggle(5);
    const before = view.selection.totalBytes;
    idsAnswer = (offset, limit) =>
      order
        .slice(offset, offset + limit)
        .map((id) => ({ id, size: id === 5 ? 1 : sizeOf(id) }));
    await view.refreshStats(true);
    await settle();
    expect(view.selection.totalBytes).toBe(before - sizeOf(5) + 1);
    view.destroy();
  });

  it("are not looked for while a scan only adds images", async () => {
    const view = await opened();
    view.select(2);
    view.toggle(5);
    order = [...order, ...range(1000, 5)];
    await view.refreshStats(false);
    await settle();
    expect(calls("library_ids")).toHaveLength(0);
    expect(ids(view)).toEqual([2, 5]);
    view.destroy();
  });

  it("are not dropped on an answer that does not hold the whole library", async () => {
    const view = await opened();
    view.select(2);
    view.toggle(5);
    // The library changes under the request: the list is incomplete.
    idsAnswer = () => [];
    await view.refreshStats(true);
    await settle();
    expect(calls("library_ids").length).toBeGreaterThan(0);
    expect(calls("library_ids").length).toBeLessThanOrEqual(3);
    expect(ids(view)).toEqual([2, 5]);
    view.destroy();
  });

  it("are checked again when the selection changed during the check", async () => {
    const view = await opened();
    view.select(2);
    view.toggle(5);
    holdIds = true;
    order = order.filter((id) => id !== 2);
    await view.refreshStats(true);
    await settle();
    expect(heldIds).toHaveLength(1);
    view.toggle(8); // the selection changes while the ids are read
    holdIds = false;
    for (const held of heldIds) held.release();
    await settle();
    // Image 2 is gone: the image now at 8 is the one that was added.
    expect(ids(view)).toEqual([5, 9]);
    view.destroy();
  });
});

describe("changing the order clears the selection", () => {
  it("on a new sort", async () => {
    const view = await opened();
    view.select(2);
    view.toggle(5);
    view.viewer.openAt(5);
    view.setSort("dateTaken");
    expect(view.selection.count).toBe(0);
    expect(view.hasSelection).toBe(false);
    expect(view.viewer.open).toBe(false);
    view.destroy();
  });

  it("on a new similarity level, under the similarity sort only", async () => {
    const view = await opened();
    view.select(2);
    view.toggle(5);
    view.setSimilarityLevel("wide");
    expect(ids(view)).toEqual([2, 5]); // not under this sort
    view.setSort("similarity");
    view.pages.setWindow(0, 20);
    await settle();
    view.select(2);
    view.toggle(5);
    view.setSimilarityLevel("strict");
    expect(view.selection.count).toBe(0);
    expect(view.hasSelection).toBe(false);
    view.destroy();
  });

  it("when the library becomes empty", async () => {
    const view = await opened();
    view.select(2);
    view.toggle(5);
    order = [];
    await view.refreshStats(false);
    expect(view.selection.count).toBe(0);
    expect(view.hasSelection).toBe(false);
    view.destroy();
  });

  it("drops a range that arrives after the sort changed", async () => {
    const view = await opened();
    view.select(2);
    holdIds = true;
    view.selectRange(90);
    view.setSort("dateTaken");
    for (const held of heldIds) held.release();
    await settle();
    expect(view.selection.count).toBe(0);
    expect(view.hasSelection).toBe(false);
    view.destroy();
  });
});

describe("the other ways to select leave one image", () => {
  it("opening an image full screen selects only that image", async () => {
    const view = await opened();
    view.select(2);
    view.toggle(5);
    view.toggle(7);
    view.viewer.openAt(5);
    expect(ids(view)).toEqual([5]);
    expect(view.isMultiple).toBe(false);
    expect(view.viewer.open).toBe(true);
    expect(view.previewTarget).toBe(5);
    view.viewer.next();
    expect(ids(view)).toEqual([6]);
    view.destroy();
  });

  it("a plain selection after several images selects only that image", async () => {
    const view = await opened();
    view.selectAll();
    await settle();
    expect(view.selection.count).toBe(100);
    view.select(30);
    expect(ids(view)).toEqual([30]);
    expect(view.previewTarget).toBe(30);
    view.destroy();
  });

  it("clearing empties the set, the anchor and the panel", async () => {
    const view = await opened();
    view.select(2);
    view.toggle(5);
    view.clearSelection();
    expect(view.selection.count).toBe(0);
    expect(view.selectedIndex).toBeNull();
    expect(view.hasSelection).toBe(false);
    expect(view.previewTarget).toBeNull();
    view.destroy();
  });
});

describe("an answer that cannot be trusted never becomes the selection", () => {
  const BIG = MAX_IDS_PAGE * 2 + 10;
  const idsOf = (from: number, to: number) =>
    order.slice(from, to).map((id) => ({ id, size: sizeOf(id) }));

  it("leaves the selection as it was on an empty answer, after trying three times", async () => {
    const view = await opened();
    view.select(2);
    idsAnswer = () => [];
    view.selectRange(90);
    await settle();
    expect(calls("library_ids")).toHaveLength(3);
    expect(ids(view)).toEqual([2]);
    expect(view.hasSelection).toBe(true);

    view.selectAll();
    await settle();
    expect(ids(view)).toEqual([2]);
    view.destroy();
  });

  it("leaves it as it was on a short answer", async () => {
    const view = await opened();
    view.select(2);
    idsAnswer = (offset, limit) => idsOf(offset, offset + limit - 1);
    view.selectRange(90);
    await settle();
    expect(ids(view)).toEqual([2]);
    view.selectAll();
    await settle();
    expect(ids(view)).toEqual([2]);
    view.destroy();
  });

  it("applies the answer of a second attempt that is complete", async () => {
    const view = await opened();
    view.select(2);
    let attempts = 0;
    idsAnswer = (offset, limit) =>
      ++attempts === 1 ? [] : idsOf(offset, offset + limit);
    view.selectRange(90);
    await settle();
    expect(attempts).toBe(2);
    expect(ids(view)).toEqual(range(2, 89));
    view.destroy();
  });

  it("does not take a second block that is shifted, with a repetition and a missing image", async () => {
    order = range(0, BIG);
    const view = await opened();
    view.select(5);
    // The second block starts one image too early (the last of the first one comes twice) and
    // so misses its own last image: the right number of images, the wrong ones.
    idsAnswer = (offset, limit) =>
      offset === MAX_IDS_PAGE
        ? idsOf(offset - 1, offset - 1 + limit)
        : idsOf(offset, offset + limit);
    view.selectAll();
    await settle();
    expect(ids(view)).toEqual([5]);
    expect(view.isMultiple).toBe(false);
    // Three attempts of two blocks each.
    expect(calls("library_ids")).toHaveLength(6);
    view.destroy();
  });

  it("does not take blocks read while the library changed between them", async () => {
    order = range(0, BIG);
    const view = await opened();
    view.select(0);
    let changed = false;
    // An image is deleted after the first block was read: the next blocks are shifted by one
    // without any repetition nor short block, only the number of images tells.
    idsAnswer = (offset, limit) => {
      const answer = idsOf(offset, offset + limit);
      if (offset === 0 && !changed) {
        changed = true;
        order = order.slice(1);
      }
      return answer;
    };
    view.selectRange(BIG - 5);
    await settle();
    expect(ids(view)).toEqual([0]);
    expect(calls("library_stats").length).toBeGreaterThan(1);
    view.destroy();
  });

  it("takes the blocks of a library that stayed the same", async () => {
    order = range(0, BIG);
    const view = await opened();
    view.selectAll();
    await settle();
    expect(view.selection.count).toBe(BIG);
    expect(calls("library_ids")).toHaveLength(3);
    view.destroy();
  });
});

describe("the check of the selected images", () => {
  it("is not made for a single image: the lookup of its position is enough", async () => {
    const view = await opened();
    view.select(2);
    await view.refreshStats(true);
    await settle();
    expect(calls("library_ids")).toHaveLength(0);
    // Gone: the lookup closes the selection.
    order = order.filter((id) => id !== 2);
    await view.refreshStats(true);
    await settle();
    expect(calls("library_ids")).toHaveLength(0);
    expect(view.hasSelection).toBe(false);
    view.destroy();
  });

  it("gives up on an answer it cannot trust, drops nothing, and is made again when the library is quiet", async () => {
    const view = await opened();
    view.select(2);
    view.toggle(5);
    view.toggle(7);
    order = order.filter((id) => id !== 5);
    idsAnswer = () => [];
    await view.refreshStats(true);
    await settle();
    expect(calls("library_ids")).toHaveLength(3);
    expect(ids(view)).toEqual([2, 5, 7]); // not dropped on a doubtful answer

    // The library changes (a scan running): not asked again meanwhile.
    order = [...order, 1000];
    await view.refreshStats(false);
    await settle();
    expect(calls("library_ids")).toHaveLength(3);

    // Quiet again, and the backend answers: the stale id leaves.
    idsAnswer = null;
    await view.refreshStats(false);
    await settle();
    expect(ids(view)).toEqual([2, 7]);
    expect(calls("library_ids")).toHaveLength(4);

    // Done: nothing more is asked.
    await view.refreshStats(false);
    await settle();
    expect(calls("library_ids")).toHaveLength(4);
    view.destroy();
  });

  it("is made again after a failure", async () => {
    const view = await opened();
    view.select(5);
    view.toggle(2); // the focus is image 2, the one that vanishes is 5
    order = order.filter((id) => id !== 5);
    idsAnswer = () => {
      throw { code: "internal_error", message: "boom" };
    };
    await view.refreshStats(true);
    await settle();
    expect(ids(view)).toEqual([2, 5]);
    idsAnswer = null;
    await view.refreshStats(false);
    await settle();
    expect(ids(view)).toEqual([2]);
    view.destroy();
  });
});
