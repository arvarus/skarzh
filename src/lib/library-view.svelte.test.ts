import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
const listenMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
  convertFileSrc: (path: string) => path,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: listenMock }));

import { backendError, routeEvents, routeInvoke } from "../test/backend";
import type { ImageRecord, ScanSummary } from "./library";
import { LibraryView } from "./library-view.svelte";

function record(id: number): ImageRecord {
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
    clusterId: null,
    clusterName: null,
  };
}

const summary: ScanSummary = {
  found: 10,
  new: 10,
  updated: 0,
  unchanged: 0,
  removed: 0,
  failed: 0,
  cancelled: false,
  thumbnailsWritten: 10,
  warnings: [],
};

let bus: ReturnType<typeof routeEvents>;
let total = 0;
const commands = () => invokeMock.mock.calls.map(([c]) => c as string);
const count = (command: string) =>
  commands().filter((c) => c === command).length;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  total = 0;
  bus = routeEvents(listenMock);
  routeInvoke(invokeMock, {
    scan_status: () => ({ state: "idle" }),
    scan_start: () => undefined,
    library_stats: () => ({ total, failed: 0, hashed: total }),
    library_list: (args) => {
      const { offset, limit } = args as { offset: number; limit: number };
      return Array.from(
        { length: Math.max(0, Math.min(limit, total - offset)) },
        (_, i) => record(offset + i),
      );
    },
  });
});
afterEach(() => vi.useRealTimers());

const settle = () => vi.advanceTimersByTimeAsync(0);

describe("opening", () => {
  it("reads the stats, starts the scan and fills the grid", async () => {
    total = 40;
    const view = new LibraryView({ pages: { pageSize: 20 } });

    await view.open();

    expect(count("library_stats")).toBe(1);
    expect(count("scan_start")).toBe(1);
    expect(view.total).toBe(40);
    expect(view.pages.total).toBe(40);

    view.pages.setWindow(0, 10);
    await settle();
    expect(view.pages.get(5)?.id).toBe(5);
    view.destroy();
  });

  it("shows the index of a previous run while the scan checks the folders", async () => {
    total = 5000;
    routeInvoke(invokeMock, {
      scan_status: () => ({
        state: "running",
        progress: { phase: "scanning", done: 0, total: null },
        cancelling: false,
      }),
      library_stats: () => ({ total, failed: 0, hashed: total }),
    });
    const view = new LibraryView();
    await view.open();
    expect(view.total).toBe(5000);
    expect(count("scan_start")).toBe(0);
    view.destroy();
  });

  it("shows the failure to read the stats", async () => {
    routeInvoke(invokeMock, {
      scan_status: () => ({ state: "idle" }),
      scan_start: () => undefined,
      library_stats: () => {
        throw backendError("index_database");
      },
    });
    const view = new LibraryView();
    await view.open();
    expect(view.statsError?.code).toBe("index_database");
    expect(view.total).toBe(0);
    view.destroy();
  });
});

describe("while the scan runs", () => {
  it("refreshes the stats at a modest rate, and grows the grid", async () => {
    const view = new LibraryView({ pages: { pageSize: 20 } });
    await view.open();
    view.pages.setWindow(0, 10);
    await settle();
    expect(view.pages.get(0)).toBeUndefined();
    const statsCalls = count("library_stats");

    // 10 progress events per second for 3 seconds, the index grows meanwhile.
    for (let i = 1; i <= 30; i++) {
      total = i * 10;
      bus.emit("scan://progress", {
        phase: "indexing",
        done: i * 10,
        total: 300,
      });
      await vi.advanceTimersByTimeAsync(100);
    }

    const refreshes = count("library_stats") - statsCalls;
    expect(refreshes).toBeGreaterThanOrEqual(3);
    expect(refreshes).toBeLessThanOrEqual(5);
    expect(view.total).toBeGreaterThan(200);
    // The visible cells got their records as the index grew.
    expect(view.pages.get(0)?.id).toBe(0);
    view.destroy();
  });

  it("does not drop the records the grid shows when the library grows", async () => {
    total = 100;
    const view = new LibraryView({ pages: { pageSize: 50 } });
    await view.open();
    view.pages.setWindow(0, 20);
    await settle();
    const shown = view.pages.get(3);
    expect(shown).toBeDefined();

    total = 150;
    bus.emit("scan://progress", { phase: "indexing", done: 150, total: 300 });
    await vi.advanceTimersByTimeAsync(1100);
    bus.emit("scan://progress", { phase: "indexing", done: 150, total: 300 });
    await vi.advanceTimersByTimeAsync(10);

    expect(view.total).toBe(150);
    expect(view.pages.get(3)).toBe(shown);
    view.destroy();
  });

  it("refreshes for good when the scan ends, even with the same count", async () => {
    total = 10;
    const view = new LibraryView({ pages: { pageSize: 20 } });
    await view.open();
    view.pages.setWindow(0, 10);
    await settle();
    const listCalls = count("library_list");

    bus.emit("scan://finished", summary);
    await settle();

    expect(count("library_list")).toBeGreaterThan(listCalls);
    view.destroy();
  });

  it("reads the stats once when the scan ends, not through the throttle", async () => {
    const view = new LibraryView();
    await view.open();
    const statsCalls = count("library_stats");
    bus.emit("scan://finished", summary);
    await settle();
    expect(count("library_stats")).toBe(statsCalls + 1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(count("library_stats")).toBe(statsCalls + 1);
    view.destroy();
  });

  it("stops reading after destroy", async () => {
    const view = new LibraryView();
    await view.open();
    bus.emit("scan://progress", { phase: "scanning", done: 1, total: null });
    view.destroy();
    const statsCalls = count("library_stats");
    await vi.advanceTimersByTimeAsync(5000);
    expect(count("library_stats")).toBe(statsCalls);
  });
});

describe("sort", () => {
  it("drops the pages, goes back to the top and loads the new order", async () => {
    total = 60;
    const view = new LibraryView({ pages: { pageSize: 20 } });
    await view.open();
    view.pages.setWindow(0, 10);
    await settle();
    const generation = view.generation;

    view.setSort("dateTaken");

    expect(view.sort).toBe("dateTaken");
    expect(view.generation).toBe(generation + 1);
    expect(view.pages.get(0)).toBeUndefined();
    await settle();
    expect(invokeMock).toHaveBeenLastCalledWith(
      "library_list",
      expect.objectContaining({ sort: "dateTaken" }),
    );
    view.destroy();
  });

  it("ignores the sort that is already active", async () => {
    const view = new LibraryView();
    await view.open();
    const generation = view.generation;
    view.setSort("path");
    expect(view.generation).toBe(generation);
    view.destroy();
  });
});

describe("similarity level", () => {
  const lists = () =>
    invokeMock.mock.calls.filter(([c]) => c === "library_list");
  const lastList = () => lists().at(-1)?.[1];

  it("starts at standard, and loads the similarity order with its distance", async () => {
    total = 60;
    const view = new LibraryView({ pages: { pageSize: 20 } });
    await view.open();
    view.pages.setWindow(0, 10);
    await settle();

    expect(view.similarityLevel).toBe("standard");
    view.setSort("similarity");
    await settle();

    expect(view.sort).toBe("similarity");
    expect(lastList()).toEqual(
      expect.objectContaining({ sort: "similarity", similarityDistance: 5 }),
    );
    view.destroy();
  });

  it("acts like a sort change: pages dropped, grid back to its top, selection closed", async () => {
    total = 60;
    const view = new LibraryView({ pages: { pageSize: 20 } });
    await view.open();
    view.setSort("similarity");
    view.pages.setWindow(0, 10);
    await settle();
    view.select(4);
    const generation = view.generation;

    view.setSimilarityLevel("wide");

    expect(view.similarityLevel).toBe("wide");
    expect(view.generation).toBe(generation + 1);
    expect(view.selectedIndex).toBeNull();
    expect(view.pages.get(0)).toBeUndefined();
    await settle();
    expect(lastList()).toEqual(
      expect.objectContaining({ sort: "similarity", similarityDistance: 10 }),
    );
    expect(view.pages.get(0)?.id).toBe(0);
    view.destroy();
  });

  it("ignores the level that is already selected", async () => {
    total = 60;
    const view = new LibraryView({ pages: { pageSize: 20 } });
    await view.open();
    view.setSort("similarity");
    view.select(1);
    const generation = view.generation;
    view.setSimilarityLevel("standard");
    expect(view.generation).toBe(generation);
    expect(view.selectedIndex).toBe(1);
    view.destroy();
  });

  it("is only remembered under another sort", async () => {
    total = 60;
    const view = new LibraryView({ pages: { pageSize: 20 } });
    await view.open();
    view.pages.setWindow(0, 10);
    await settle();
    view.select(2);
    const generation = view.generation;

    view.setSimilarityLevel("strict");

    expect(view.generation).toBe(generation);
    expect(view.selectedIndex).toBe(2);
    expect(view.pages.get(0)).toBeDefined();
    view.setSort("similarity");
    await settle();
    expect(lastList()).toEqual(
      expect.objectContaining({ sort: "similarity", similarityDistance: 2 }),
    );
    view.destroy();
  });

  it("keeps the level while the library grows during a scan", async () => {
    total = 40;
    const view = new LibraryView({ pages: { pageSize: 20 } });
    await view.open();
    view.setSort("similarity");
    view.setSimilarityLevel("strict");
    view.pages.setWindow(0, 10);
    await settle();

    const before = lists().length;
    total = 60;
    bus.emit("scan://progress", { phase: "indexing", done: 5, total: 60 });
    await vi.advanceTimersByTimeAsync(1100);

    expect(view.total).toBe(60);
    // The pages were reloaded because of the progress, with the same order.
    expect(lists().length).toBeGreaterThan(before);
    expect(lastList()).toEqual(
      expect.objectContaining({ sort: "similarity", similarityDistance: 2 }),
    );
    view.destroy();
  });

  it("ignores a level that is not one of the three", async () => {
    total = 60;
    const view = new LibraryView({ pages: { pageSize: 20 } });
    await view.open();
    view.setSort("similarity");
    view.pages.setWindow(0, 10);
    await settle();
    const generation = view.generation;
    const calls = lists().length;

    view.setSimilarityLevel("huge" as never);

    expect(view.similarityLevel).toBe("standard");
    expect(view.pages.similarityDistance).toBe(5);
    expect(view.generation).toBe(generation);
    await settle();
    expect(lists().length).toBe(calls);
    view.destroy();
  });

  it("reports a refused distance through loadError", async () => {
    total = 20;
    routeInvoke(invokeMock, {
      scan_status: () => ({ state: "idle" }),
      scan_start: () => undefined,
      library_stats: () => ({ total, failed: 0, hashed: total }),
      library_list: (args) => {
        if ((args as { sort: string }).sort === "similarity") {
          throw backendError("invalid_argument", "similarityDistance");
        }
        return [];
      },
    });
    const view = new LibraryView({ pages: { pageSize: 20 } });
    await view.open();
    view.setSort("similarity");
    view.pages.setWindow(0, 10);
    await settle();
    expect(view.pages.loadError?.code).toBe("invalid_argument");
    view.destroy();
  });
});

describe("selection", () => {
  async function opened(count = 60) {
    total = count;
    const view = new LibraryView({
      pages: { pageSize: 20 },
      preview: { debounceMs: 0 },
    });
    await view.open();
    view.pages.setWindow(0, 20);
    await settle();
    return view;
  }

  it("starts with nothing selected", async () => {
    const view = await opened();
    expect(view.selectedIndex).toBeNull();
    expect(view.selectedRecord).toBeUndefined();
    expect(view.previewTarget).toBeNull();
    view.destroy();
  });

  it("selects an image and gives its record and preview target", async () => {
    const view = await opened();
    view.select(7);
    expect(view.selectedIndex).toBe(7);
    expect(view.selectedRecord?.id).toBe(7);
    expect(view.previewTarget).toBe(7);
    view.select(8);
    expect(view.selectedRecord?.id).toBe(8);
    view.clearSelection();
    expect(view.selectedIndex).toBeNull();
    expect(view.selectedRecord).toBeUndefined();
    view.destroy();
  });

  it("ignores a position outside the library", async () => {
    const view = await opened();
    view.select(3);
    view.select(60);
    expect(view.selectedIndex).toBeNull();
    view.select(-1);
    expect(view.selectedIndex).toBeNull();
    view.select(1.5);
    expect(view.selectedIndex).toBeNull();
    view.destroy();
  });

  it("has a selection without a record while its page is not loaded", async () => {
    const view = await opened();
    view.select(45);
    expect(view.selectedIndex).toBe(45);
    expect(view.selectedRecord).toBeUndefined();
    expect(view.previewTarget).toBeNull();
    view.pages.setWindow(40, 60);
    await settle();
    expect(view.selectedRecord?.id).toBe(45);
    expect(view.previewTarget).toBe(45);
    view.destroy();
  });

  it("asks for no preview of an image the scan could not read", async () => {
    total = 10;
    routeInvoke(invokeMock, {
      scan_status: () => ({ state: "idle" }),
      scan_start: () => undefined,
      library_stats: () => ({ total, failed: 1, hashed: 9 }),
      library_list: () =>
        Array.from({ length: 10 }, (_, i) =>
          i === 4
            ? { ...record(i), error: "decode: broken", thumbnail: null }
            : record(i),
        ),
    });
    const view = new LibraryView({ preview: { debounceMs: 0 } });
    await view.open();
    view.pages.setWindow(0, 10);
    await settle();
    view.select(4);
    expect(view.selectedRecord?.error).toBe("decode: broken");
    expect(view.previewTarget).toBeNull();
    view.destroy();
  });

  it("closes when the sort changes", async () => {
    const view = await opened();
    view.select(5);
    view.setSort("dateTaken");
    expect(view.selectedIndex).toBeNull();
    view.destroy();
  });

  it("closes when the library shrinks under it, and stays closed when it grows back", async () => {
    const view = await opened(60);
    view.select(50);
    total = 30;
    await view.refreshStats(false);
    expect(view.selectedIndex).toBeNull();
    total = 60;
    await view.refreshStats(false);
    expect(view.selectedIndex).toBeNull();
    view.destroy();
  });

  it("keeps the selection when the library grows", async () => {
    const view = await opened(60);
    view.select(50);
    total = 80;
    await view.refreshStats(false);
    expect(view.selectedIndex).toBe(50);
    view.destroy();
  });

  it("stops the preview when destroyed", async () => {
    const view = await opened();
    view.preview.follow(3);
    view.destroy();
    expect(view.preview.state).toEqual({ kind: "idle" });
  });
});

describe("full screen view", () => {
  async function opened(count = 60) {
    total = count;
    const view = new LibraryView({
      pages: { pageSize: 20 },
      preview: { debounceMs: 0 },
      viewer: { fetchPreview: () => new Promise(() => {}), warm: () => {} },
    });
    await view.open();
    view.pages.setWindow(0, 20);
    await settle();
    return view;
  }

  it("opens on an image, which becomes the selection and the preview target", async () => {
    const view = await opened();
    view.viewer.openAt(7);
    expect(view.viewer.open).toBe(true);
    expect(view.selectedIndex).toBe(7);
    expect(view.previewTarget).toBe(7);
    view.destroy();
  });

  it("moves the selection with the navigation", async () => {
    const view = await opened();
    view.viewer.openAt(7);
    view.viewer.next();
    expect(view.selectedIndex).toBe(8);
    expect(view.selectedRecord?.id).toBe(8);
    view.viewer.previous();
    view.viewer.previous();
    expect(view.selectedIndex).toBe(6);
    view.destroy();
  });

  it("keeps the selection when it closes", async () => {
    const view = await opened();
    view.viewer.openAt(7);
    view.viewer.close();
    expect(view.viewer.open).toBe(false);
    expect(view.selectedIndex).toBe(7);
    view.destroy();
  });

  it("closes with the selection, and does not reopen with the next one", async () => {
    const view = await opened();
    view.viewer.openAt(7);
    view.clearSelection();
    expect(view.viewer.open).toBe(false);
    view.select(9);
    expect(view.viewer.open).toBe(false);
    view.destroy();
  });

  it("closes when the similarity level changes under the similarity sort, and goes back to the top", async () => {
    const view = await opened();
    view.setSort("similarity");
    view.pages.setWindow(0, 20);
    await settle();
    view.viewer.openAt(7);
    const generation = view.generation;

    view.setSimilarityLevel("wide");

    expect(view.viewer.open).toBe(false);
    expect(view.selectedIndex).toBeNull();
    expect(view.generation).toBe(generation + 1);
    view.destroy();
  });

  it("is not touched by a level that only matters later", async () => {
    const view = await opened();
    view.viewer.openAt(7);
    const generation = view.generation;

    view.setSimilarityLevel("wide");

    expect(view.viewer.open).toBe(true);
    expect(view.selectedIndex).toBe(7);
    expect(view.generation).toBe(generation);
    view.destroy();
  });

  it("closes when the sort changes and when the library shrinks under the image", async () => {
    const view = await opened();
    view.viewer.openAt(7);
    view.setSort("dateTaken");
    expect(view.viewer.open).toBe(false);

    view.pages.setWindow(0, 20);
    await settle();
    view.viewer.openAt(50);
    total = 30;
    await view.refreshStats(false);
    expect(view.viewer.open).toBe(false);
    total = 60;
    await view.refreshStats(false);
    expect(view.viewer.open).toBe(false);
    view.destroy();
  });

  it("does not open on a position outside the library", async () => {
    const view = await opened();
    view.viewer.openAt(60);
    expect(view.viewer.open).toBe(false);
    expect(view.selectedIndex).toBeNull();
    view.destroy();
  });
});
