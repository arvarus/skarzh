import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
const listenMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
  convertFileSrc: (path: string) => path,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: listenMock }));

import { backendError, routeEvents, routeInvoke } from "../test/backend";
import { imageRecord } from "../test/records";
import { LibraryView } from "./library-view.svelte";

/**
 * The selection follows the image, not its place in the list. The library of these tests is a
 * list of ids in the current order (what a sort gives): a test changes it, as a scan inserting or
 * re-ordering images does, then asks the view to refresh.
 */
let order: number[] = [];
/** Answers of `library_position` that the test holds back, in the order they were asked. */
let heldPositions: { id: number; answer: (position: number | null) => void }[];
let holdPositions = false;

const calls = (command: string) =>
  invokeMock.mock.calls.filter(([c]) => c === command);

const range = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => from + i);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  routeEvents(listenMock);
  order = range(0, 100);
  heldPositions = [];
  holdPositions = false;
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
      return order.slice(offset, offset + limit).map((id) => imageRecord(id));
    },
    library_get: (args) => {
      const { id } = args as { id: number };
      return order.includes(id) ? imageRecord(id) : null;
    },
    library_position: (args) => {
      const { id } = args as { id: number };
      const find = (): number | null => {
        const index = order.indexOf(id);
        return index < 0 ? null : index;
      };
      if (!holdPositions) return find();
      return new Promise((resolve) =>
        heldPositions.push({ id, answer: (position) => resolve(position) }),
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

/** The pages hold the records of the window around `start` only. */
async function scrollAway(view: LibraryView, start: number) {
  view.pages.setWindow(start, start + 20);
  await settle();
}

/** Inserts `count` images (new ids) at `position`, then reads the library again. */
async function insert(view: LibraryView, position: number, count: number) {
  order = [
    ...order.slice(0, position),
    ...range(1000 + order.length, count),
    ...order.slice(position),
  ];
  await view.refreshStats(false);
  await settle();
}

describe("the selected image stays when images are inserted before it", () => {
  it("keeps the panel on the same image and moves the selected position", async () => {
    const view = await opened();
    view.select(5);
    expect(view.selectedRecord?.id).toBe(5);

    order = [...range(1000, 3), ...order];
    await view.refreshStats(false);
    // The new pages are not there yet: nothing swaps to another image meanwhile.
    expect(view.selectedRecord?.id).toBe(5);
    expect(view.previewTarget).toBe(5);

    await settle();
    expect(view.selectedRecord?.id).toBe(5);
    expect(view.selectedIndex).toBe(8);
    expect(view.pages.get(8)?.id).toBe(5);
    expect(view.hasSelection).toBe(true);
    expect(calls("library_position")).toHaveLength(0);
    view.destroy();
  });

  it("keeps showing it while its page is not loaded, and finds its position with the backend", async () => {
    const view = await opened({ maxPages: 2 });
    view.select(5);
    await scrollAway(view, 80);
    expect(view.pages.hasPage(0)).toBe(false);
    expect(view.selectedRecord?.id).toBe(5);
    expect(view.selectedIndex).toBe(5);

    await insert(view, 0, 4);

    expect(calls("library_position")).toHaveLength(1);
    expect(calls("library_position")[0][1]).toEqual({
      id: 5,
      sort: "path",
      similarityDistance: undefined,
    });
    expect(view.selectedIndex).toBe(9);
    expect(view.selectedRecord?.id).toBe(5);
    expect(view.previewTarget).toBe(5);
    view.destroy();
  });

  it("does not make the grid scroll: only an action changes the reveal key", async () => {
    const view = await opened();
    const key = view.revealKey;
    view.select(5);
    expect(view.revealKey).toBe(key + 1);

    await insert(view, 0, 3);
    await insert(view, 2, 3);
    expect(view.selectedIndex).toBe(11);
    expect(view.revealKey).toBe(key + 1);

    view.select(12);
    expect(view.revealKey).toBe(key + 2);
    view.destroy();
  });

  it("moves to the neighbours of the image in the current order", async () => {
    const view = await opened();
    view.select(5);
    await insert(view, 0, 3);
    const here = view.selectedIndex!;

    // What the keyboard of the grid does: from the selected image, one cell on.
    view.select(here + 1);
    expect(view.selectedRecord?.id).toBe(6);
    view.select(view.selectedIndex! - 2);
    expect(view.selectedRecord?.id).toBe(4);
    view.destroy();
  });

  it("is not moved by images inserted after it", async () => {
    const view = await opened();
    view.select(5);
    await insert(view, 50, 10);
    expect(view.selectedIndex).toBe(5);
    expect(view.selectedRecord?.id).toBe(5);
    view.destroy();
  });

  it("is tied to the image once its record is loaded, whatever happens to the order after", async () => {
    const view = await opened();
    view.select(45); // its page is not loaded: a position, for now
    expect(view.selectedRecord).toBeUndefined();
    await scrollAway(view, 40);
    expect(view.selectedRecord?.id).toBe(45);
    expect(calls("library_position")).toHaveLength(0);

    await insert(view, 0, 5);

    expect(view.selectedRecord?.id).toBe(45);
    expect(view.selectedIndex).toBe(50);
    view.destroy();
  });

  it("keeps a selection that is only a position, and has no image to look for", async () => {
    const view = await opened();
    view.select(45);
    await insert(view, 0, 5);
    expect(calls("library_position")).toHaveLength(0);
    expect(view.selectedIndex).toBe(45);
    view.destroy();
  });
});

describe("the selected image under the similarity order", () => {
  it("stays the same image when the whole list is reordered", async () => {
    const view = await opened();
    view.setSort("similarity");
    view.pages.setWindow(0, 20);
    await settle();
    view.select(3);
    expect(view.selectedRecord?.id).toBe(3);

    order = [...order].reverse();
    await view.refreshStats(true);
    expect(view.selectedRecord?.id).toBe(3);
    await settle();

    expect(view.selectedRecord?.id).toBe(3);
    expect(view.selectedIndex).toBe(96);
    // The backend was asked with the order of the grid.
    expect(calls("library_position")[0][1]).toEqual({
      id: 3,
      sort: "similarity",
      similarityDistance: 5,
    });
    view.destroy();
  });

  it("asks with the level of the similarity sort", async () => {
    const view = await opened();
    view.setSort("similarity");
    view.setSimilarityLevel("wide");
    view.pages.setWindow(0, 20);
    await settle();
    view.select(3);
    await scrollAway(view, 60);
    view.pages.reset();
    await settle();

    await insert(view, 0, 2);
    expect(calls("library_position")[0][1]).toEqual({
      id: 3,
      sort: "similarity",
      similarityDistance: 10,
    });
    expect(view.selectedIndex).toBe(5);
    view.destroy();
  });
});

describe("the selected image leaves the library", () => {
  it("drops the selection and the full screen view when a rescan removed it", async () => {
    const view = await opened();
    view.viewer.openAt(5);
    expect(view.viewer.open).toBe(true);

    order = order.filter((id) => id !== 5);
    await view.refreshStats(true);
    await settle();

    expect(view.hasSelection).toBe(false);
    expect(view.selectedIndex).toBeNull();
    expect(view.selectedRecord).toBeUndefined();
    expect(view.viewer.open).toBe(false);
    view.destroy();
  });

  it("only drops it after the backend confirms the image is gone", async () => {
    const view = await opened();
    view.select(5);
    // The position lookup finds nothing (a library changing under a similarity request does so)
    // but the image is still there: the selection stays.
    invokeMock.mockImplementation(async (command: string) => {
      if (command === "library_position") return null;
      if (command === "library_stats") {
        return { total: order.length, failed: 0, hashed: 0 };
      }
      if (command === "library_get") return imageRecord(5);
      return [];
    });
    await view.refreshStats(true);
    await settle();
    expect(view.hasSelection).toBe(true);
    expect(view.selectedRecord?.id).toBe(5);
    view.destroy();
  });

  it("drops it when the library becomes empty", async () => {
    const view = await opened();
    view.select(5);
    order = [];
    await view.refreshStats(false);
    expect(view.hasSelection).toBe(false);
    view.destroy();
  });

  it("keeps the selection when the lookup fails", async () => {
    const view = await opened({ maxPages: 2 });
    view.select(5);
    await scrollAway(view, 80);
    invokeMock.mockImplementation(async (command: string) => {
      if (command === "library_position") throw backendError("index_database");
      if (command === "library_stats") {
        return { total: order.length + 3, failed: 0, hashed: 0 };
      }
      return [];
    });
    await view.refreshStats(false);
    await settle();
    expect(view.hasSelection).toBe(true);
    expect(view.selectedIndex).toBe(5);
    expect(view.selectedRecord?.id).toBe(5);
    view.destroy();
  });
});

describe("answers of the position lookup that come too late", () => {
  async function heldLookup() {
    const view = await opened({ maxPages: 2 });
    view.select(5);
    await scrollAway(view, 80);
    holdPositions = true;
    return view;
  }

  it("runs one lookup at a time and asks again, with the latest state, when it ends", async () => {
    const view = await heldLookup();
    await insert(view, 0, 3);
    await insert(view, 0, 4);
    // The second refresh did not start another request (and did not discard the first).
    expect(heldPositions).toHaveLength(1);

    heldPositions[0].answer(8);
    await settle();
    expect(view.selectedIndex).toBe(8);
    // What was wanted meanwhile runs now.
    expect(heldPositions).toHaveLength(2);
    heldPositions[1].answer(12);
    await settle();
    expect(view.selectedIndex).toBe(12);
    // Nothing more was wanted.
    expect(heldPositions).toHaveLength(2);
    view.destroy();
  });

  it("does not pile up requests when the answers are slower than the refreshes", async () => {
    const view = await heldLookup();
    for (let i = 0; i < 5; i++) await insert(view, 0, 1);
    expect(heldPositions).toHaveLength(1);
    view.destroy();
  });

  it("ignores an answer for an order that is gone", async () => {
    const view = await heldLookup();
    order = order.filter((id) => id !== 5);
    await insert(view, 0, 3);
    expect(heldPositions).toHaveLength(1);

    // The order changes and another image is selected before the answer: "gone" is for the
    // old selection and the old order.
    view.setSort("dateTaken");
    view.pages.setWindow(0, 20);
    await settle();
    view.select(2);
    heldPositions[0].answer(null);
    await settle();

    expect(view.hasSelection).toBe(true);
    expect(view.selectedRecord?.id).toBe(order[2]);
    expect(calls("library_get")).toHaveLength(0);
    view.destroy();
  });

  it("ignores an answer for an image that is not selected any more", async () => {
    const view = await heldLookup();
    await insert(view, 0, 3);
    // Another image, in a page that is not loaded: only a position, which a stray answer for the
    // first image would move.
    view.select(30);
    expect(view.selectedIndex).toBe(30);
    heldPositions[0].answer(8);
    await settle();
    expect(view.selectedIndex).toBe(30);
    view.destroy();
  });

  it("ignores a late answer for an image that is gone after the selection was closed", async () => {
    const view = await heldLookup();
    await insert(view, 0, 3);
    view.clearSelection();
    order = order.filter((id) => id !== 5);
    heldPositions[0].answer(null);
    await settle();
    expect(calls("library_get")).toHaveLength(0);
    view.select(2);
    expect(view.hasSelection).toBe(true);
    view.destroy();
  });

  it("ignores everything after the screen is gone", async () => {
    const view = await heldLookup();
    await insert(view, 0, 3);
    view.destroy();
    heldPositions[0].answer(null);
    await settle();
    expect(calls("library_get")).toHaveLength(0);
  });
});

describe("an outdated page does not tell where the image is", () => {
  // Default page cache: the page of the image stays in memory after the window left it, with
  // the records of before the refresh.
  async function scrolledAway() {
    const view = await opened();
    view.select(5);
    await scrollAway(view, 80);
    expect(view.pages.hasPage(0)).toBe(true);
    return view;
  }

  it("takes the position from the backend, not from the outdated page", async () => {
    const view = await scrolledAway();

    await insert(view, 0, 30);

    expect(view.pages.hasPage(0)).toBe(true);
    expect(view.pages.locate(5)?.index).toBe(5); // where it was
    expect(view.pages.locate(5)?.fresh).toBe(false);
    expect(calls("library_position")).toHaveLength(1);
    expect(view.selectedIndex).toBe(35);
    expect(view.selectedRecord?.id).toBe(5);
    view.destroy();
  });

  it("never copies the outdated position over what the backend said", async () => {
    const view = await scrolledAway();
    await insert(view, 0, 30);
    // A refresh that changes nothing for the image reads the pages again before asking: the
    // answer of that one is still on its way, what is known must not go back to the old place.
    holdPositions = true;
    await view.refreshStats(true);
    await settle();
    expect(heldPositions).toHaveLength(1);
    expect(view.selectedIndex).toBe(35);
    heldPositions[0].answer(35);
    await settle();
    expect(view.selectedIndex).toBe(35);
    view.destroy();
  });

  it("moves on from the real position, in the viewer and in the grid", async () => {
    const view = await scrolledAway();
    await insert(view, 0, 30);

    view.viewer.openAt(view.selectedIndex!);
    expect(view.viewer.open).toBe(true);
    // The page of the next position is outdated too (it still holds the old order).
    view.viewer.next();
    await scrollAway(view, 30);
    expect(view.selectedIndex).toBe(36);
    expect(view.selectedRecord?.id).toBe(6);
    view.viewer.previous();
    expect(view.selectedIndex).toBe(35);
    view.destroy();
  });

  it("asks the backend only when no up to date page holds the image", async () => {
    const view = await opened();
    view.select(5);
    await insert(view, 0, 30);
    // Its page was refreshed (the window is still there): no request needed.
    expect(calls("library_position")).toHaveLength(0);
    expect(view.selectedIndex).toBe(35);
    view.destroy();
  });
});

describe("the sort and the level still close the selection", () => {
  it("closes on a sort change and on a level change under the similarity sort", async () => {
    const view = await opened();
    view.select(5);
    view.setSort("dateTaken");
    expect(view.hasSelection).toBe(false);

    view.setSort("similarity");
    view.pages.setWindow(0, 20);
    await settle();
    view.select(5);
    view.setSimilarityLevel("strict");
    expect(view.hasSelection).toBe(false);
    view.destroy();
  });
});

describe("the full screen view follows the image", () => {
  it("keeps showing it, then goes to its neighbours in the current order", async () => {
    const view = await opened();
    view.viewer.openAt(5);
    expect(view.viewer.position).toBe(6);

    await insert(view, 0, 3);

    expect(view.viewer.open).toBe(true);
    expect(view.selectedRecord?.id).toBe(5);
    expect(view.viewer.index).toBe(8);
    expect(view.viewer.position).toBe(9);
    expect(view.viewer.total).toBe(103);

    view.viewer.next();
    expect(view.selectedRecord?.id).toBe(6);
    expect(view.viewer.index).toBe(9);
    view.viewer.previous();
    view.viewer.previous();
    expect(view.selectedRecord?.id).toBe(4);
    expect(view.viewer.index).toBe(7);
    view.destroy();
  });

  it("reaches an image inserted right before the one it shows", async () => {
    const view = await opened();
    view.viewer.openAt(5);
    order = [...order.slice(0, 5), 2000, ...order.slice(5)];
    await view.refreshStats(false);
    await settle();

    view.viewer.previous();
    expect(view.selectedRecord?.id).toBe(2000);
    view.viewer.next();
    expect(view.selectedRecord?.id).toBe(5);
    view.destroy();
  });

  it("keeps the neighbours it preloads in the current order", async () => {
    const view = await opened();
    view.viewer.openAt(5);
    await insert(view, 0, 3);
    expect(view.viewer.neighbourIds).toEqual([6, 4]);
    view.destroy();
  });

  it("closes when the image is removed", async () => {
    const view = await opened();
    view.viewer.openAt(5);
    order = order.filter((id) => id !== 5);
    await view.refreshStats(true);
    await settle();
    expect(view.viewer.open).toBe(false);
    view.destroy();
  });
});
