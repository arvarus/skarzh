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
import { MAX_IDS_PAGE, type ImageFilter, type ImageRecord } from "./library";
import { LibraryView } from "./library-view.svelte";

/**
 * The filter of the library screen against a small fake of the backend: images 0 to `all - 1` by
 * path, of size `1000 + id`, with the extension `png` for the odd ids and `jpg` for the even ones,
 * and no date taken from id 90 up. The fake filters like the backend does (every read), counts
 * `libraryTotal` over the whole library, and hides the images removed or moved to the bin.
 */
let all = 100;
let hidden = new Set<number>();
let removals = new Map<number, number[]>();
let nextRemoval = 1;
let clustered = new Map<number, number>();
let events: ReturnType<typeof routeEvents>;
let status: { state: string } = { state: "idle" };
let extensionsFail = false;
/** The answers the test holds back, by command. */
let held: Record<string, (() => void)[]> = {};
let holding = new Set<string>();

const sizeOf = (id: number) => 1000 + id;
const extOf = (id: number) => (id % 2 === 0 ? "jpg" : "png");
const nameOf = (id: number) => `img-${id}.${extOf(id)}`;
const dated = (id: number) => id < 90;
const recordOf = (id: number): ImageRecord =>
  imageRecord(id, {
    path: `C:\\photos\\2024\\${nameOf(id)}`,
    size: sizeOf(id),
    dateTaken: dated(id) ? "2024-07-14T10:30:00" : null,
    clusterId: clustered.get(id) ?? null,
  });

function glob(pattern: string): RegExp {
  const source = [...pattern]
    .map((c) =>
      c === "*"
        ? ".*"
        : c === "?"
          ? "."
          : c.replace(/[.+^${}()|[\]\\]/g, "\\$&"),
    )
    .join("");
  return new RegExp(`^${source}$`, "i");
}

function passes(id: number, filter: ImageFilter | undefined): boolean {
  if (!filter) return true;
  if (filter.minSize !== undefined && sizeOf(id) < filter.minSize) return false;
  if (filter.maxSize !== undefined && sizeOf(id) > filter.maxSize) return false;
  if (filter.dateTaken === "present" && !dated(id)) return false;
  if (filter.dateTaken === "absent" && dated(id)) return false;
  if (filter.extensions && !filter.extensions.includes(extOf(id))) return false;
  if (filter.name && !glob(filter.name).test(nameOf(id))) return false;
  return true;
}

const visible = () => {
  const ids: number[] = [];
  for (let id = 0; id < all; id++) if (!hidden.has(id)) ids.push(id);
  return ids;
};
const shown = (filter: ImageFilter | undefined) =>
  visible().filter((id) => passes(id, filter));
const filterOf = (args: unknown) =>
  (args as { filter?: ImageFilter } | undefined)?.filter;

const calls = (command: string) =>
  invokeMock.mock.calls.filter(([c]) => c === command);

function maybeHeld<T>(command: string, answer: () => T): T | Promise<T> {
  if (!holding.has(command)) return answer();
  return new Promise((resolve) => {
    (held[command] ??= []).push(() => resolve(answer()));
  });
}

/** Lets the held answers of `command` through, in the order they were asked. */
function release(command: string): void {
  const waiting = held[command] ?? [];
  held[command] = [];
  for (const resolve of waiting) resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  events = routeEvents(listenMock);
  all = 100;
  hidden = new Set();
  removals = new Map();
  nextRemoval = 1;
  clustered = new Map();
  status = { state: "idle" };
  extensionsFail = false;
  held = {};
  holding = new Set();
  routeInvoke(invokeMock, {
    scan_status: () => status,
    scan_start: () => undefined,
    library_stats: (args) => {
      const filter = filterOf(args);
      return maybeHeld("library_stats", () => ({
        total: shown(filter).length,
        failed: 0,
        hashed: shown(filter).length,
        libraryTotal: visible().length,
      }));
    },
    library_extensions: () => {
      if (extensionsFail) throw backendError("index_database");
      const counts = new Map<string, number>();
      for (const id of visible()) {
        counts.set(extOf(id), (counts.get(extOf(id)) ?? 0) + 1);
      }
      return [...counts]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([extension, count]) => ({ extension, count }));
    },
    library_list: (args) => {
      const { offset, limit } = args as { offset: number; limit: number };
      return shown(filterOf(args))
        .slice(offset, offset + limit)
        .map((id) => recordOf(id));
    },
    library_get: (args) => {
      const { id } = args as { id: number };
      return visible().includes(id) ? recordOf(id) : null;
    },
    library_position: (args) => {
      const { id } = args as { id: number };
      const index = shown(filterOf(args)).indexOf(id);
      return index < 0 ? null : index;
    },
    library_ids: (args) => {
      const { offset, limit } = args as { offset: number; limit: number };
      return maybeHeld("library_ids", () =>
        shown(filterOf(args))
          .slice(offset, offset + Math.min(limit, MAX_IDS_PAGE))
          .map((id) => ({ id, size: sizeOf(id) })),
      );
    },
    library_remove: (args) => {
      const { ids } = args as { ids: number[] };
      const fresh = ids.filter((id) => !hidden.has(id));
      for (const id of fresh) hidden.add(id);
      const removalId = nextRemoval++;
      removals.set(removalId, fresh);
      return { removalId, removed: fresh.length };
    },
    library_restore: (args) => {
      const { removalId } = args as { removalId: number };
      const ids = removals.get(removalId) ?? [];
      for (const id of ids) hidden.delete(id);
      return { restored: ids.length };
    },
    library_delete: (args) => {
      const { ids } = args as { ids: number[] };
      for (const id of ids) hidden.add(id);
      return { deleted: ids, failed: [] };
    },
    cluster_members: (args) => {
      const { id } = args as { id: number };
      const images = visible()
        .filter((image) => clustered.get(image) === id)
        .map((image) => ({ id: image, size: sizeOf(image) }));
      if (images.length === 0) throw backendError("cluster_not_found");
      return { cluster: { id, name: null, size: images.length }, images };
    },
  });
});
afterEach(() => vi.useRealTimers());

const settle = () => vi.advanceTimersByTimeAsync(0);

const selected = (view: LibraryView) =>
  [...view.selection.ids()].sort((a, b) => a - b);

async function opened(
  options: ConstructorParameters<typeof LibraryView>[0] = {},
) {
  const view = new LibraryView({
    pages: { pageSize: 20 },
    preview: { debounceMs: 0 },
    viewer: { fetchPreview: () => new Promise(() => {}), warm: () => {} },
    filterDebounceMs: 100,
    ...options,
  });
  await view.open();
  view.pages.setWindow(0, 20);
  await settle();
  return view;
}

/** The ids the pages of the window hold, in order. */
function loaded(view: LibraryView, count: number): (number | undefined)[] {
  return Array.from({ length: count }, (_, i) => view.pages.get(i)?.id);
}

const range = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => from + i);

describe("reading without a filter", () => {
  it("asks for the stats and the extensions, and sends no filter anywhere", async () => {
    const view = await opened();
    expect(view.filterActive).toBe(false);
    expect(view.filter).toEqual({});
    expect(view.total).toBe(100);
    expect(view.libraryTotal).toBe(100);
    expect(view.noMatch).toBe(false);
    expect(view.extensions).toEqual([
      { extension: "jpg", count: 50 },
      { extension: "png", count: 50 },
    ]);
    expect(calls("library_stats")[0]).toEqual(["library_stats", undefined]);
    for (const [, args] of calls("library_list")) {
      expect((args as { filter?: unknown }).filter).toBeUndefined();
    }
    view.destroy();
  });
});

describe("changing the filter", () => {
  it("reads the count and the pages under it, once, and keeps the whole library's count", async () => {
    const view = await opened();
    const listsBefore = calls("library_list").length;
    const generation = view.generation;

    view.setFilter({ minSize: 1050 });
    await settle();

    expect(view.filterActive).toBe(true);
    expect(view.filterCriteria).toBe(1);
    expect(view.total).toBe(50);
    expect(view.libraryTotal).toBe(100);
    expect(view.generation).toBe(generation + 1);
    expect(loaded(view, 3)).toEqual([50, 51, 52]);
    expect(calls("library_stats").at(-1)![1]).toEqual({
      filter: { minSize: 1050 },
    });
    // The window and its neighbour, asked for once each: the count that arrived did not make the
    // pages that were just asked for be asked for again.
    const filtered = calls("library_list")
      .slice(listsBefore)
      .map(([, args]) => args as { offset: number; filter?: ImageFilter });
    expect(filtered.map((request) => request.offset)).toEqual([0, 20]);
    expect(filtered.every((r) => r.filter?.minSize === 1050)).toBe(true);
    view.destroy();
  });

  it("combines the criteria", async () => {
    const view = await opened();
    view.setFilter({
      minSize: 1010,
      maxSize: 1059,
      extensions: ["png"],
      dateTaken: "present",
      name: "img-*",
    });
    await settle();
    expect(view.filterCriteria).toBe(4);
    expect(view.total).toBe(25);
    expect(loaded(view, 3)).toEqual([11, 13, 15]);
    view.destroy();
  });

  it("does nothing for the same filter, however it is written", async () => {
    const view = await opened();
    view.setFilter({ minSize: 1050 });
    await settle();
    const before = invokeMock.mock.calls.length;
    const generation = view.generation;

    view.setFilter({ minSize: 1050 });
    view.setFilter({
      minSize: 1050,
      dateTaken: "any",
      name: "",
      extensions: [],
    });
    await settle();

    expect(invokeMock.mock.calls.length).toBe(before);
    expect(view.generation).toBe(generation);

    // And the empty filter on a library with none.
    const other = await opened();
    const calls0 = invokeMock.mock.calls.length;
    other.setFilter({});
    other.setFilter({ dateTaken: "any" });
    await settle();
    expect(invokeMock.mock.calls.length).toBe(calls0);
    expect(other.filterUsed).toBe(false);
    view.destroy();
    other.destroy();
  });

  it("clearFilter brings every image back, with no filter in the requests", async () => {
    const view = await opened();
    view.setFilter({ extensions: ["png"] });
    await settle();
    expect(view.total).toBe(50);

    view.filterForm.setExtension("png", true);
    view.clearFilter();
    await settle();

    expect(view.filterActive).toBe(false);
    expect(view.total).toBe(100);
    expect(view.filterForm.dirty).toBe(false);
    expect(calls("library_stats").at(-1)![1]).toBeUndefined();
    expect(
      (calls("library_list").at(-1)![1] as { filter?: ImageFilter }).filter,
    ).toBeUndefined();
    expect(loaded(view, 2)).toEqual([0, 1]);
    view.destroy();
  });

  it("is driven by the form: debounced text, immediate boxes", async () => {
    const view = await opened();
    view.filterForm.setMinSize("1");
    view.filterForm.setMinUnit("KB");
    await settle();
    // The unit applies at once, and carries the number that waited with it.
    expect(view.filter).toEqual({ minSize: 1024 });
    expect(view.total).toBe(76);

    view.filterForm.setName("img-1*");
    await vi.advanceTimersByTimeAsync(99);
    expect(view.filter).toEqual({ minSize: 1024 });
    await vi.advanceTimersByTimeAsync(1);
    expect(view.filter).toEqual({ minSize: 1024, name: "img-1*" });
    expect(view.total).toBe(
      range(24, 100).filter((id) => /^img-1/.test(nameOf(id))).length,
    );
    view.destroy();
  });

  it("an invalid form sends nothing and keeps the filter in force", async () => {
    const view = await opened();
    view.filterForm.setExtension("png", true);
    await settle();
    const before = invokeMock.mock.calls.length;

    view.filterForm.setMinSize("abc");
    view.filterForm.setMaxSize("1");
    await vi.advanceTimersByTimeAsync(1000);

    expect(view.filterForm.invalid).toBe(true);
    expect(view.filter).toEqual({ extensions: ["png"] });
    expect(invokeMock.mock.calls.length).toBe(before);
    expect(view.total).toBe(50);
    view.destroy();
  });

  it("empties the selection and closes the full screen view, like a change of sort", async () => {
    const view = await opened();
    view.select(3);
    view.toggle(5);
    view.viewer.openAt(4);
    await settle();
    expect(view.hasSelection).toBe(true);
    expect(view.viewer.open).toBe(true);

    view.setFilter({ extensions: ["jpg"] });
    await settle();

    expect(view.hasSelection).toBe(false);
    expect(view.selection.count).toBe(0);
    expect(view.selectedIndex).toBeNull();
    expect(view.viewer.open).toBe(false);
    expect(view.previewTarget).toBeNull();
    view.destroy();
  });

  it("drops a selection that was only a position", async () => {
    const view = await opened();
    view.pages.setWindow(60, 80);
    view.select(70);
    view.setFilter({ extensions: ["jpg"] });
    await settle();
    expect(view.hasSelection).toBe(false);
    view.destroy();
  });

  it("keeps the Undo of a removal (ids do not change with a filter)", async () => {
    const view = await opened();
    view.select(3);
    await view.removeSelection();
    expect(view.lastRemoval).not.toBeNull();
    view.setFilter({ extensions: ["jpg"] });
    await settle();
    expect(view.lastRemoval).not.toBeNull();
    view.destroy();
  });

  it("starts the grid again from its top: the generation changes with every new filter", async () => {
    const view = await opened();
    const generations = [view.generation];
    view.setFilter({ extensions: ["jpg"] });
    generations.push(view.generation);
    view.setFilter({ extensions: ["png"] });
    generations.push(view.generation);
    view.clearFilter();
    generations.push(view.generation);
    expect(generations).toEqual([
      generations[0],
      generations[0]! + 1,
      generations[0]! + 2,
      generations[0]! + 3,
    ]);
    view.destroy();
  });

  it("ignores the count of a filter that was replaced meanwhile", async () => {
    const view = await opened();
    holding.add("library_stats");
    view.setFilter({ extensions: ["jpg"] });
    view.setFilter({ extensions: ["png"], minSize: 1090 });
    await settle();
    expect(held["library_stats"]).toHaveLength(2);
    // The answers come in the order they were asked: the first one is the old filter's.
    release("library_stats");
    await settle();
    expect(view.filter).toEqual({ extensions: ["png"], minSize: 1090 });
    expect(view.total).toBe(5);
    expect(loaded(view, 5)).toEqual([91, 93, 95, 97, 99]);
    view.destroy();
  });

  it("shows a count that fails by its code, and keeps working", async () => {
    const view = await opened();
    invokeMock.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "library_stats" && filterOf(args)) {
        throw backendError("invalid_argument", "minSize");
      }
      return [];
    });
    view.setFilter({ minSize: 5 });
    await settle();
    expect(view.statsError?.code).toBe("invalid_argument");
    view.destroy();
  });
});

describe("what the filter does not say", () => {
  it("is no match, not an empty library, when nothing passes", async () => {
    const view = await opened();
    view.setFilter({ minSize: 99999 });
    await settle();
    expect(view.total).toBe(0);
    expect(view.libraryTotal).toBe(100);
    expect(view.noMatch).toBe(true);
    expect(view.hasSelection).toBe(false);

    view.clearFilter();
    await settle();
    expect(view.noMatch).toBe(false);
    expect(view.total).toBe(100);
    view.destroy();
  });

  it("is not a no match while the library itself is empty", async () => {
    all = 0;
    const view = await opened();
    expect(view.noMatch).toBe(false);
    view.setFilter({ minSize: 5 });
    await settle();
    expect(view.filterActive).toBe(true);
    expect(view.libraryTotal).toBe(0);
    expect(view.noMatch).toBe(false);
    view.destroy();
  });

  it("is not a no match before the first count", () => {
    const view = new LibraryView();
    view.filterForm.setExtension("png", true);
    expect(view.noMatch).toBe(false);
    view.destroy();
  });

  it("the whole library's count follows the library (a removal, an undo)", async () => {
    const view = await opened();
    view.setFilter({ extensions: ["png"] });
    await settle();
    view.select(0);
    await view.removeSelection();
    await settle();
    expect(view.total).toBe(49);
    expect(view.libraryTotal).toBe(99);
    await view.undoRemoval();
    await settle();
    expect(view.total).toBe(50);
    expect(view.libraryTotal).toBe(100);
    view.destroy();
  });

  it("the count of a library that grows under a filter keeps both numbers", async () => {
    const view = await opened();
    view.setFilter({ extensions: ["png"] });
    await settle();
    all = 110;
    await view.refreshStats(false);
    await settle();
    expect(view.total).toBe(55);
    expect(view.libraryTotal).toBe(110);
    expect(loaded(view, 2)).toEqual([1, 3]);
    view.destroy();
  });
});

describe("the requests that follow the filter", () => {
  const FILTER = { minSize: 1050 } as const;

  it("sends it for the range of Shift+click, which is not loaded", async () => {
    const view = await opened();
    view.setFilter(FILTER);
    await settle();
    view.select(0);
    view.selectRange(45);
    await settle();
    const ids = calls("library_ids");
    expect(ids).toHaveLength(1);
    expect((ids[0]![1] as { filter: ImageFilter }).filter).toEqual(FILTER);
    expect(selected(view)).toEqual(range(50, 96));
    view.destroy();
  });

  it("sends it for Ctrl+A, and selects only what is shown", async () => {
    const view = await opened();
    view.setFilter(FILTER);
    await settle();
    view.selectAll();
    await settle();
    expect(
      (calls("library_ids")[0]![1] as { filter: ImageFilter }).filter,
    ).toEqual(FILTER);
    expect(selected(view)).toEqual(range(50, 100));
    expect(view.selection.count).toBe(50);
    expect(view.selection.totalBytes).toBe(
      range(50, 100).reduce((sum, id) => sum + sizeOf(id), 0),
    );
    view.destroy();
  });

  it("checks the count under the same filter when a range takes several blocks", async () => {
    all = MAX_IDS_PAGE + 20;
    const view = await opened({ pages: { pageSize: 1000 } });
    view.setFilter({ extensions: ["jpg"] });
    await settle();
    expect(view.total).toBe(Math.ceil(all / 2));
    view.selectAll();
    await settle();
    expect(view.selection.count).toBe(view.total);
    const stats = calls("library_stats");
    expect(stats.at(-1)![1]).toEqual({ filter: { extensions: ["jpg"] } });
    view.destroy();
  });

  it("looks the focused image up under it, and follows its new position", async () => {
    const view = await opened({ pages: { pageSize: 20, maxPages: 2 } });
    view.setFilter({ minSize: 1010 });
    await settle();
    view.select(2);
    await settle();
    expect(view.selectedRecord?.id).toBe(12);
    // Far away: the pages around the image leave memory.
    view.pages.setWindow(60, 80);
    await settle();
    expect(view.pages.hasPage(0)).toBe(false);

    // Ten images land before it; its position changes under the same filter.
    all = 110;
    const positions = calls("library_position").length;
    await view.refreshStats(true);
    await settle();

    const asked = calls("library_position").slice(positions);
    expect(asked).toHaveLength(1);
    expect(asked[0]![1]).toEqual({
      id: 12,
      sort: "path",
      similarityDistance: undefined,
      filter: { minSize: 1010 },
    });
    expect(view.selectedIndex).toBe(2);
    expect(view.selectedRecord?.id).toBe(12);
    view.destroy();
  });

  it("drops the images the filter's order no longer has when the selection is checked", async () => {
    const view = await opened();
    view.setFilter(FILTER);
    await settle();
    view.select(0);
    view.toggle(1);
    view.toggle(2);
    expect(selected(view)).toEqual([50, 51, 52]);

    hidden.add(51);
    await view.refreshStats(true);
    await settle();

    const ids = calls("library_ids");
    expect(ids.length).toBeGreaterThan(0);
    expect(
      ids.every(
        ([, args]) =>
          (args as { filter?: ImageFilter }).filter?.minSize === 1050,
      ),
    ).toBe(true);
    expect(selected(view)).toEqual([50, 52]);
    view.destroy();
  });

  it("is sent with the similarity distance", async () => {
    const view = await opened();
    view.setSort("similarity");
    view.setFilter(FILTER);
    await settle();
    const last = calls("library_list").at(-1)![1] as {
      sort: string;
      similarityDistance: number;
      filter: ImageFilter;
    };
    expect(last.sort).toBe("similarity");
    expect(last.similarityDistance).toBe(5);
    expect(last.filter).toEqual(FILTER);

    view.setSimilarityLevel("wide");
    await settle();
    const wide = calls("library_list").at(-1)![1] as typeof last;
    expect(wide.similarityDistance).toBe(10);
    expect(wide.filter).toEqual(FILTER);
    // A change of sort keeps the filter.
    view.setSort("dateTaken");
    await settle();
    const dated = calls("library_list").at(-1)![1] as typeof last;
    expect(dated.sort).toBe("dateTaken");
    expect(dated.filter).toEqual(FILTER);
    expect(view.total).toBe(50);
    view.destroy();
  });

  it("a range read that was asked before the filter changed is dropped", async () => {
    const view = await opened();
    holding.add("library_ids");
    view.selectAll();
    await settle();
    expect(held["library_ids"]).toHaveLength(1);

    view.setFilter({ extensions: ["jpg"] });
    await settle();
    release("library_ids");
    await settle();

    expect(view.selection.count).toBe(0);
    view.destroy();
  });
});

describe("actions on the images shown", () => {
  it("removes the selected images and reads the library again under the filter", async () => {
    const view = await opened();
    view.setFilter({ extensions: ["png"] });
    await settle();
    view.select(0);
    view.toggle(1);
    expect(await view.removeSelection()).toBe(true);
    await settle();

    expect(calls("library_remove")[0]![1]).toEqual({ ids: [1, 3] });
    expect(view.selection.count).toBe(0);
    expect(view.total).toBe(48);
    expect(calls("library_stats").at(-1)![1]).toEqual({
      filter: { extensions: ["png"] },
    });
    expect(loaded(view, 3)).toEqual([5, 7, 9]);
    view.destroy();
  });

  it("moves the selected images to the Recycle Bin under the filter", async () => {
    const view = await opened();
    view.setFilter({ extensions: ["jpg"] });
    await settle();
    view.select(1);
    expect(await view.deleteSelection()).toBe(true);
    await settle();
    expect(calls("library_delete")[0]![1]).toEqual({ ids: [2] });
    expect(view.total).toBe(49);
    expect(loaded(view, 3)).toEqual([0, 4, 6]);
    view.destroy();
  });

  it("selects the images of a cluster that pass the filter, and says it is not the whole cluster", async () => {
    clustered = new Map([
      [10, 1],
      [11, 1],
      [60, 1],
      [61, 1],
    ]);
    const view = await opened();
    view.setFilter({ minSize: 1050 });
    await settle();
    expect(await view.selectCluster(1)).toBe(true);
    expect(selected(view)).toEqual([60, 61]);
    expect(view.selectionCluster).toBeNull();
    expect(
      (calls("library_ids").at(-1)![1] as { filter: ImageFilter }).filter,
    ).toEqual({ minSize: 1050 });
    view.destroy();
  });

  it("selects a whole cluster that is all shown, and knows it", async () => {
    clustered = new Map([
      [60, 1],
      [61, 1],
    ]);
    const view = await opened();
    view.setFilter({ minSize: 1050 });
    await settle();
    expect(await view.selectCluster(1)).toBe(true);
    expect(selected(view)).toEqual([60, 61]);
    expect(view.selectionCluster?.id).toBe(1);
    view.destroy();
  });

  it("selects nothing of a cluster that is all out of the filter", async () => {
    clustered = new Map([
      [10, 1],
      [11, 1],
    ]);
    const view = await opened();
    view.setFilter({ minSize: 1050 });
    await settle();
    expect(await view.selectCluster(1)).toBe(false);
    expect(view.selection.count).toBe(0);
    expect(view.clusterError).toBeNull();
    view.destroy();
  });

  it("selects the whole cluster without a filter, with no read of the order", async () => {
    clustered = new Map([
      [10, 1],
      [60, 1],
    ]);
    const view = await opened();
    expect(await view.selectCluster(1)).toBe(true);
    expect(selected(view)).toEqual([10, 60]);
    expect(view.selectionCluster?.id).toBe(1);
    expect(calls("library_ids")).toHaveLength(0);
    view.destroy();
  });
});

describe("a scan that runs", () => {
  beforeEach(() => {
    status = { state: "running" };
  });

  it("keeps reading the count under the filter, and the live region hears only what settled", async () => {
    const view = await opened({ statsRefreshMs: 1000 });
    view.setFilter({ extensions: ["png"] });
    await settle();
    expect(view.scan.running).toBe(true);
    // Changing the filter is a settled count, whatever the scan does.
    expect(view.settledCounts).toEqual({
      total: 50,
      libraryTotal: 100,
      filtered: true,
    });

    all = 140;
    events.emit("scan://progress", {
      phase: "indexing",
      done: 10,
      total: 200,
    });
    await settle();
    // The screen's count moves with the scan, the announced one does not.
    expect(view.total).toBe(70);
    expect(view.libraryTotal).toBe(140);
    expect(calls("library_stats").at(-1)![1]).toEqual({
      filter: { extensions: ["png"] },
    });
    expect(view.settledCounts).toEqual({
      total: 50,
      libraryTotal: 100,
      filtered: true,
    });
    expect(loaded(view, 2)).toEqual([1, 3]);

    events.emit("scan://finished", {
      found: 140,
      new: 40,
      updated: 0,
      unchanged: 100,
      removed: 0,
      failed: 0,
      cancelled: false,
      thumbnailsWritten: 0,
      warnings: [],
    });
    await settle();
    expect(view.settledCounts).toEqual({
      total: 70,
      libraryTotal: 140,
      filtered: true,
    });
    view.destroy();
  });

  it("keeps the selection of a library that grows under a filter", async () => {
    const view = await opened({ statsRefreshMs: 1000 });
    view.setFilter({ extensions: ["png"] });
    await settle();
    view.select(2);
    expect(view.selectedRecord?.id).toBe(5);
    all = 140;
    await view.refreshStats(false);
    await settle();
    expect(view.selectedRecord?.id).toBe(5);
    expect(view.selectedIndex).toBe(2);
    view.destroy();
  });
});

describe("the image display", () => {
  it("shows no image, and does not loop, while the filter keeps none", async () => {
    const view = await opened({ displayMode: "image" });
    view.ensureImageSelected();
    await settle();
    expect(view.selectedRecord?.id).toBe(0);

    view.setFilter({ minSize: 99999 });
    await settle();
    view.ensureImageSelected();
    await settle();
    expect(view.total).toBe(0);
    expect(view.hasSelection).toBe(false);
    expect(view.noMatch).toBe(true);
    expect(view.displayMode).toBe("image");

    const before = invokeMock.mock.calls.length;
    view.ensureImageSelected();
    view.ensureImageSelected();
    await settle();
    expect(invokeMock.mock.calls.length).toBe(before);

    view.clearFilter();
    await settle();
    view.ensureImageSelected();
    await settle();
    expect(view.selectedRecord?.id).toBe(0);
    view.destroy();
  });

  it("starts again from the first image of the filtered set", async () => {
    const view = await opened({ displayMode: "image" });
    view.ensureImageSelected();
    await settle();
    view.stepImage(1);
    view.stepImage(1);
    expect(view.selectedRecord?.id).toBe(2);

    view.setFilter({ extensions: ["png"] });
    await settle();
    view.ensureImageSelected();
    await settle();
    expect(view.selectedRecord?.id).toBe(1);
    expect(view.selectedIndex).toBe(0);
    view.destroy();
  });

  it("moves on to the neighbour when the image shown is removed, under a filter", async () => {
    const view = await opened({ displayMode: "image" });
    view.setFilter({ extensions: ["png"] });
    await settle();
    view.ensureImageSelected();
    await settle();
    expect(view.selectedRecord?.id).toBe(1);
    await view.removeSelection();
    await settle();
    expect(view.selectedRecord?.id).toBe(3);
    expect(view.selectedIndex).toBe(0);
    view.destroy();
  });
});

describe("the extensions", () => {
  it("are read when the screen opens", async () => {
    const view = await opened();
    expect(calls("library_extensions")).toHaveLength(1);
    expect(view.extensions.map((one) => one.extension)).toEqual(["jpg", "png"]);
    view.destroy();
  });

  it("are the whole library's, whatever the filter", async () => {
    const view = await opened();
    view.setFilter({ extensions: ["png"], minSize: 1090 });
    await settle();
    expect(view.extensions).toEqual([
      { extension: "jpg", count: 50 },
      { extension: "png", count: 50 },
    ]);
    // A filter alone reads them no more.
    expect(calls("library_extensions")).toHaveLength(1);
    view.destroy();
  });

  it("are read again when the library changes (removal, undo, delete, scan end)", async () => {
    const view = await opened();
    view.select(0);
    await view.removeSelection();
    await settle();
    expect(view.extensions).toEqual([
      { extension: "jpg", count: 49 },
      { extension: "png", count: 50 },
    ]);
    await view.undoRemoval();
    await settle();
    expect(view.extensions[0]).toEqual({ extension: "jpg", count: 50 });

    view.select(1);
    await view.deleteSelection();
    await settle();
    expect(view.extensions[1]).toEqual({ extension: "png", count: 49 });
    view.destroy();
  });

  it("are read again when the library grows, under a filter that hides the growth", async () => {
    const view = await opened();
    view.setFilter({ maxSize: 1010 });
    await settle();
    const before = calls("library_extensions").length;
    all = 120;
    await view.refreshStats(false);
    await settle();
    // The filtered count did not change, the library's did.
    expect(view.total).toBe(11);
    expect(calls("library_extensions").length).toBe(before + 1);
    expect(view.extensions[0]).toEqual({ extension: "jpg", count: 60 });
    view.destroy();
  });

  it("keep the same list object when nothing changed", async () => {
    const view = await opened();
    const list = view.extensions;
    await view.refreshExtensions();
    expect(view.extensions).toBe(list);
    view.destroy();
  });

  it("keep the last list when reading fails, and say so by code", async () => {
    const view = await opened();
    const list = view.extensions;
    extensionsFail = true;
    await view.refreshExtensions();
    expect(view.extensions).toBe(list);
    expect(view.extensionsError?.code).toBe("index_database");
    extensionsFail = false;
    await view.refreshExtensions();
    expect(view.extensionsError).toBeNull();
    view.destroy();
  });

  it("an answer that comes late does not override a newer one", async () => {
    const view = await opened();
    let answers = 0;
    const late: (() => void)[] = [];
    invokeMock.mockImplementation(async (command: string) => {
      if (command !== "library_extensions") return [];
      answers++;
      if (answers === 1) {
        await new Promise<void>((resolve) => late.push(resolve));
        return [{ extension: "old", count: 1 }];
      }
      return [{ extension: "new", count: 1 }];
    });
    const first = view.refreshExtensions();
    await view.refreshExtensions();
    late.forEach((resolve) => resolve());
    await first;
    expect(view.extensions).toEqual([{ extension: "new", count: 1 }]);
    view.destroy();
  });
});

describe("the live region", () => {
  it("says nothing until the filter was used, then the settled counts", async () => {
    const view = await opened();
    expect(view.filterUsed).toBe(false);
    expect(view.settledCounts).toEqual({
      total: 100,
      libraryTotal: 100,
      filtered: false,
    });
    view.setFilter({ extensions: ["png"] });
    expect(view.filterUsed).toBe(true);
    await settle();
    expect(view.settledCounts).toEqual({
      total: 50,
      libraryTotal: 100,
      filtered: true,
    });
    view.clearFilter();
    await settle();
    expect(view.settledCounts).toEqual({
      total: 100,
      libraryTotal: 100,
      filtered: false,
    });
    view.destroy();
  });
});
