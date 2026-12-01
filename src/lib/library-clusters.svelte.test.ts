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
import { MAX_CLUSTER_IMAGES, MAX_IDS_PAGE } from "./library";
import { LibraryView } from "./library-view.svelte";

/**
 * The cluster actions of the library view, against a small fake of the backend: images 0 to 99 by
 * path, the clusters the test (or a command) made, and the order of the `cluster` sort (clusters
 * first, by creation order, then the others).
 */
let total = 100;
/** Cluster of each image (absent: none). */
let clusterOfImage = new Map<number, number>();
/** Name of each cluster (`null`: automatic). */
let clusterNames = new Map<number, string | null>();
let nextCluster = 1;
/** The answers the test holds back, by command. */
let held: Record<string, (() => void)[]> = {};
let holding = new Set<string>();
/** What a command fails with, by command (`null`: works). */
let failing: Record<string, unknown> = {};
/** Overrides the members answer of a cluster. */
let membersAnswer:
  ((id: number) => { cluster: unknown; images: unknown[] }) | null = null;

const sizeOf = (id: number) => 1000 + id;
const range = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => from + i);
const calls = (command: string) =>
  invokeMock.mock.calls.filter(([c]) => c === command);
const lastArgs = (command: string) =>
  calls(command).at(-1)?.[1] as Record<string, unknown>;

function orderOf(sort: string | undefined): number[] {
  const all = range(0, total);
  if (sort !== "cluster") return all;
  const clustered = all
    .filter((id) => clusterOfImage.has(id))
    .sort(
      (a, b) =>
        (clusterOfImage.get(a) as number) - (clusterOfImage.get(b) as number) ||
        a - b,
    );
  return [...clustered, ...all.filter((id) => !clusterOfImage.has(id))];
}

function recordOf(id: number) {
  const cluster = clusterOfImage.get(id) ?? null;
  return imageRecord(id, {
    size: sizeOf(id),
    clusterId: cluster,
    clusterName: cluster === null ? null : (clusterNames.get(cluster) ?? null),
  });
}

function clusterInfo(id: number) {
  const size = [...clusterOfImage.values()].filter((c) => c === id).length;
  return { id, name: clusterNames.get(id) ?? null, size };
}

/** An answer a test may hold back until `release`d. */
function maybeHeld<T>(command: string, answer: () => T): T | Promise<T> {
  if (!holding.has(command)) return answer();
  return new Promise((resolve) => {
    (held[command] ??= []).push(() => resolve(answer()));
  });
}

function release(command: string): void {
  for (const resolve of held[command] ?? []) resolve();
  held[command] = [];
}

function failIfAsked(command: string): void {
  if (failing[command]) throw failing[command];
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  routeEvents(listenMock);
  total = 100;
  clusterOfImage = new Map();
  clusterNames = new Map();
  nextCluster = 1;
  held = {};
  holding = new Set();
  failing = {};
  membersAnswer = null;
  routeInvoke(invokeMock, {
    scan_status: () => ({ state: "idle" }),
    scan_start: () => undefined,
    library_stats: () => ({ total, failed: 0, hashed: total }),
    library_list: (args) => {
      const { sort, offset, limit } = args as {
        sort?: string;
        offset: number;
        limit: number;
      };
      return orderOf(sort)
        .slice(offset, offset + limit)
        .map(recordOf);
    },
    library_get: (args) => {
      const { id } = args as { id: number };
      return id >= 0 && id < total ? recordOf(id) : null;
    },
    library_position: (args) => {
      const { id, sort } = args as { id: number; sort?: string };
      const index = orderOf(sort).indexOf(id);
      return index < 0 ? null : index;
    },
    library_ids: (args) => {
      const { sort, offset, limit } = args as {
        sort?: string;
        offset: number;
        limit: number;
      };
      return orderOf(sort)
        .slice(offset, offset + Math.min(limit, MAX_IDS_PAGE))
        .map((id) => ({ id, size: sizeOf(id) }));
    },
    cluster_create: (args) =>
      maybeHeld("cluster_create", () => {
        failIfAsked("cluster_create");
        const { ids } = args as { ids: number[] };
        const id = nextCluster++;
        for (const image of ids) clusterOfImage.set(image, id);
        clusterNames.set(id, null);
        return clusterInfo(id);
      }),
    cluster_rename: (args) =>
      maybeHeld("cluster_rename", () => {
        failIfAsked("cluster_rename");
        const { id, name } = args as { id: number; name: string | null };
        clusterNames.set(id, name === null ? null : name.trim());
        return clusterInfo(id);
      }),
    cluster_dissolve: (args) =>
      maybeHeld("cluster_dissolve", () => {
        failIfAsked("cluster_dissolve");
        const { id } = args as { id: number };
        for (const [image, cluster] of [...clusterOfImage]) {
          if (cluster === id) clusterOfImage.delete(image);
        }
        clusterNames.delete(id);
      }),
    cluster_members: (args) =>
      maybeHeld("cluster_members", () => {
        failIfAsked("cluster_members");
        const { id } = args as { id: number };
        if (membersAnswer) return membersAnswer(id);
        const images = range(0, total)
          .filter((image) => clusterOfImage.get(image) === id)
          .map((image) => ({ id: image, size: sizeOf(image) }));
        return { cluster: clusterInfo(id), images };
      }),
  });
});
afterEach(() => vi.useRealTimers());

const settle = () => vi.advanceTimersByTimeAsync(0);

async function opened() {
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

/** A view with images 2, 3 and 4 selected (a range from 2 to 4). */
async function withThree() {
  const view = await opened();
  view.select(2);
  view.selectRange(4);
  await settle();
  expect([...view.selection.ids()].sort()).toEqual([2, 3, 4]);
  return view;
}

const ids = (view: LibraryView) =>
  [...view.selection.ids()].sort((a, b) => a - b);

describe("creating a cluster from the selection", () => {
  it("sends the selected ids, refreshes the pages and keeps the selection", async () => {
    const view = await withThree();
    const lists = calls("library_list").length;

    const done = view.createCluster();
    expect(view.clusterBusy).toBe(true);
    expect(await done).toBe(true);
    await settle();

    expect(view.clusterBusy).toBe(false);
    expect(view.clusterError).toBeNull();
    expect((lastArgs("cluster_create").ids as number[]).sort()).toEqual([
      2, 3, 4,
    ]);
    // The loaded pages were asked again: their records carry the cluster.
    expect(calls("library_list").length).toBeGreaterThan(lists);
    expect(view.pages.get(3)?.clusterId).toBe(1);
    expect(view.pages.get(5)?.clusterId).toBeNull();
    // Same images selected, and they are exactly the cluster.
    expect(ids(view)).toEqual([2, 3, 4]);
    expect(view.selectionCluster).toEqual({ id: 1, name: null, size: 3 });
    view.destroy();
  });

  it("works for one selected image", async () => {
    const view = await opened();
    view.select(7);
    expect(await view.createCluster()).toBe(true);
    await settle();
    expect(lastArgs("cluster_create").ids).toEqual([7]);
    expect(ids(view)).toEqual([7]);
    expect(view.selectedRecord?.clusterId).toBe(1);
    view.destroy();
  });

  it("does nothing without a selection", async () => {
    const view = await opened();
    expect(await view.createCluster()).toBe(false);
    expect(calls("cluster_create")).toHaveLength(0);
    view.destroy();
  });

  it("refuses a selection the backend would refuse, without asking it", async () => {
    total = MAX_CLUSTER_IMAGES + 1;
    const view = await opened();
    view.selectAll();
    await vi.advanceTimersByTimeAsync(10);
    expect(view.selection.count).toBe(MAX_CLUSTER_IMAGES + 1);
    expect(await view.createCluster()).toBe(false);
    expect(calls("cluster_create")).toHaveLength(0);
    expect(view.clusterError?.code).toBe("invalid_argument");
    view.destroy();
  });

  it("waits for the running command before taking another", async () => {
    const view = await withThree();
    holding.add("cluster_create");
    const first = view.createCluster();
    expect(await view.createCluster()).toBe(false);
    expect(await view.selectCluster(1)).toBe(false);
    expect(await view.dissolveCluster(1)).toBe(false);
    expect(await view.renameCluster(1, "x")).toBe(false);
    release("cluster_create");
    expect(await first).toBe(true);
    expect(calls("cluster_create")).toHaveLength(1);
    expect(calls("cluster_members")).toHaveLength(0);
    view.destroy();
  });

  it("is not a whole cluster when the selection changed while the backend worked", async () => {
    const view = await withThree();
    holding.add("cluster_create");
    const done = view.createCluster();
    view.select(10);
    release("cluster_create");
    expect(await done).toBe(true);
    await settle();
    // The cluster exists, the selection is the one the user made since.
    expect(clusterOfImage.get(3)).toBe(1);
    expect(ids(view)).toEqual([10]);
    expect(view.selectionCluster).toBeNull();
    view.destroy();
  });

  it("moves the images out of their cluster and the selection follows nothing else", async () => {
    clusterOfImage = new Map([
      [2, 1],
      [3, 1],
      [4, 1],
    ]);
    clusterNames.set(1, "Old");
    nextCluster = 2;
    const view = await withThree();
    view.toggle(3); // 2 and 4 stay selected
    expect(await view.createCluster()).toBe(true);
    await settle();
    expect(clusterOfImage.get(2)).toBe(2);
    expect(clusterOfImage.get(3)).toBe(1);
    expect(ids(view)).toEqual([2, 4]);
    expect(view.selectionCluster?.id).toBe(2);
    view.destroy();
  });

  it("keeps everything and says why when the backend refuses", async () => {
    const view = await withThree();
    failing.cluster_create = backendError("image_not_found", "no such image");
    const lists = calls("library_list").length;
    expect(await view.createCluster()).toBe(false);
    await settle();
    expect(view.clusterBusy).toBe(false);
    expect(view.clusterError?.code).toBe("image_not_found");
    expect(ids(view)).toEqual([2, 3, 4]);
    expect(view.selectionCluster).toBeNull();
    // Some image is gone: the pages are asked again to show it.
    expect(calls("library_list").length).toBeGreaterThan(lists);

    failing.cluster_create = backendError("index_database");
    const lists2 = calls("library_list").length;
    expect(await view.createCluster()).toBe(false);
    await settle();
    expect(view.clusterError?.code).toBe("index_database");
    expect(calls("library_list").length).toBe(lists2);

    // The next action on the selection forgets the failure; a retry works.
    failing = {};
    view.select(3);
    expect(view.clusterError).toBeNull();
    view.destroy();
  });

  it("keeps the failure of a command that is not a selection action until the next one", async () => {
    const view = await withThree();
    failing.cluster_create = backendError("index_database");
    await view.createCluster();
    expect(view.clusterError?.code).toBe("index_database");
    failing = {};
    expect(await view.createCluster()).toBe(true);
    expect(view.clusterError).toBeNull();
    view.destroy();
  });
});

describe("selecting a cluster", () => {
  beforeEach(() => {
    clusterOfImage = new Map([
      [5, 1],
      [8, 1],
      [30, 1],
      [9, 2],
    ]);
    clusterNames = new Map<number, string | null>([
      [1, null],
      [2, "Pair"],
    ]);
    nextCluster = 3;
  });

  it("replaces the selection by the images of the cluster, from an image of it", async () => {
    const view = await opened();
    view.select(8);
    expect(await view.selectCluster(1)).toBe(true);
    await settle();
    expect(lastArgs("cluster_members")).toEqual({ id: 1 });
    expect(ids(view)).toEqual([5, 8, 30]);
    expect(view.isMultiple).toBe(true);
    expect(view.selection.totalBytes).toBe(sizeOf(5) + sizeOf(8) + sizeOf(30));
    expect(view.selectionCluster).toEqual({ id: 1, name: null, size: 3 });
    // The image the user was on stays the focused one.
    expect(view.selectedRecord?.id).toBe(8);
    expect(view.previewTarget).toBeNull();
    view.destroy();
  });

  it("is a plain selection when the cluster has one image", async () => {
    clusterOfImage = new Map([[9, 2]]);
    const view = await opened();
    view.select(1);
    expect(await view.selectCluster(2)).toBe(true);
    await settle();
    expect(ids(view)).toEqual([9]);
    expect(view.isMultiple).toBe(false);
    expect(view.selectedRecord?.id).toBe(9);
    view.destroy();
  });

  it("works from a selection of other images, and a later action on the selection ends it", async () => {
    const view = await opened();
    view.select(0);
    view.toggle(1);
    expect(await view.selectCluster(1)).toBe(true);
    await settle();
    expect(ids(view)).toEqual([5, 8, 30]);
    view.toggle(6);
    expect(view.selectionCluster).toBeNull();
    expect(ids(view)).toEqual([5, 6, 8, 30]);
    view.destroy();
  });

  it("ignores an answer that arrives after the selection changed", async () => {
    const view = await opened();
    view.select(8);
    holding.add("cluster_members");
    const done = view.selectCluster(1);
    view.select(3);
    release("cluster_members");
    expect(await done).toBe(false);
    expect(ids(view)).toEqual([3]);
    expect(view.selectionCluster).toBeNull();
    expect(view.clusterError).toBeNull();
    view.destroy();
  });

  it.each([
    [
      "fewer images than the cluster says",
      () => ({
        cluster: { id: 1, name: null, size: 3 },
        images: [
          { id: 5, size: sizeOf(5) },
          { id: 8, size: sizeOf(8) },
        ],
      }),
    ],
    [
      "an image twice",
      () => ({
        cluster: { id: 1, name: null, size: 3 },
        images: [
          { id: 5, size: sizeOf(5) },
          { id: 8, size: sizeOf(8) },
          { id: 5, size: sizeOf(5) },
        ],
      }),
    ],
    [
      "another cluster",
      () => ({
        cluster: { id: 2, name: null, size: 1 },
        images: [{ id: 9, size: sizeOf(9) }],
      }),
    ],
    [
      "no image",
      () => ({ cluster: { id: 1, name: null, size: 0 }, images: [] }),
    ],
    [
      "an id that is not an integer",
      () => ({
        cluster: { id: 1, name: null, size: 1 },
        images: [{ id: 1.5, size: 1 }],
      }),
    ],
  ])("never applies an answer with %s", async (_name, answer) => {
    const view = await opened();
    view.select(8);
    membersAnswer = answer;
    expect(await view.selectCluster(1)).toBe(false);
    await settle();
    expect(ids(view)).toEqual([8]);
    expect(view.selectionCluster).toBeNull();
    expect(view.clusterError).not.toBeNull();
    expect(view.clusterBusy).toBe(false);
    view.destroy();
  });

  it("keeps the selection when the cluster is gone and refreshes the pages", async () => {
    const view = await opened();
    view.select(8);
    failing.cluster_members = backendError("cluster_not_found");
    const lists = calls("library_list").length;
    expect(await view.selectCluster(7)).toBe(false);
    await settle();
    expect(view.clusterError?.code).toBe("cluster_not_found");
    expect(ids(view)).toEqual([8]);
    expect(calls("library_list").length).toBeGreaterThan(lists);
    view.destroy();
  });
});

describe("renaming and dissolving", () => {
  beforeEach(() => {
    clusterOfImage = new Map([
      [2, 1],
      [3, 1],
    ]);
    clusterNames = new Map<number, string | null>([[1, null]]);
    nextCluster = 2;
  });

  it("renames the cluster, refreshes the records and the cluster of the selection", async () => {
    const view = await opened();
    view.select(2);
    await view.selectCluster(1);
    await settle();
    expect(view.pages.get(2)?.clusterName).toBeNull();

    expect(await view.renameCluster(1, "  Beach  ")).toBe(true);
    await settle();
    expect(lastArgs("cluster_rename")).toEqual({ id: 1, name: "  Beach  " });
    expect(view.pages.get(2)?.clusterName).toBe("Beach");
    expect(view.pages.get(3)?.clusterName).toBe("Beach");
    expect(view.selectionCluster?.name).toBe("Beach");
    expect(ids(view)).toEqual([2, 3]);
    view.destroy();
  });

  it("sends nothing for a blank name: the automatic one comes back", async () => {
    clusterNames.set(1, "Beach");
    const view = await opened();
    view.select(2);
    expect(await view.renameCluster(1, "   ")).toBe(true);
    await settle();
    expect(lastArgs("cluster_rename")).toEqual({ id: 1, name: null });
    expect(view.selectedRecord?.clusterName).toBeNull();
    view.destroy();
  });

  it("keeps the name and says why when the backend refuses it", async () => {
    clusterNames.set(1, "Beach");
    const view = await opened();
    view.select(2);
    failing.cluster_rename = backendError("invalid_argument");
    const lists = calls("library_list").length;
    expect(await view.renameCluster(1, "x".repeat(81))).toBe(false);
    await settle();
    expect(view.clusterError?.code).toBe("invalid_argument");
    expect(view.selectedRecord?.clusterName).toBe("Beach");
    expect(calls("library_list").length).toBe(lists);
    view.destroy();
  });

  it("dissolves the cluster: the images stay and stay selected", async () => {
    const view = await opened();
    view.select(2);
    await view.selectCluster(1);
    await settle();

    expect(await view.dissolveCluster(1)).toBe(true);
    await settle();
    expect(lastArgs("cluster_dissolve")).toEqual({ id: 1 });
    expect(view.pages.get(2)?.clusterId).toBeNull();
    expect(view.pages.get(3)?.clusterId).toBeNull();
    expect(ids(view)).toEqual([2, 3]);
    expect(view.selectionCluster).toBeNull();
    expect(view.total).toBe(100);
    view.destroy();
  });

  it("shows the panel the new state of a single selected image whose page is not loaded", async () => {
    const view = await opened();
    view.select(2);
    view.pages.setWindow(60, 80); // 2 is now in a page that is no longer asked for
    await settle();
    expect(await view.dissolveCluster(1)).toBe(true);
    await settle();
    expect(view.selectedRecord?.clusterId).toBeNull();
    view.destroy();
  });

  it("refreshes the pages when the cluster is already gone", async () => {
    const view = await opened();
    view.select(2);
    failing.cluster_dissolve = backendError("cluster_not_found");
    const lists = calls("library_list").length;
    expect(await view.dissolveCluster(1)).toBe(false);
    await settle();
    expect(view.clusterError?.code).toBe("cluster_not_found");
    expect(calls("library_list").length).toBeGreaterThan(lists);
    view.destroy();
  });
});

describe("under the cluster sort", () => {
  it("asks for the pages of that order and keeps the selection on the same images", async () => {
    const view = await opened();
    view.setSort("cluster");
    await settle();
    view.pages.setWindow(0, 20);
    await settle();
    expect(lastArgs("library_list").sort).toBe("cluster");
    view.select(10);
    view.toggle(11);
    expect(ids(view)).toEqual([10, 11]);

    expect(await view.createCluster()).toBe(true);
    await settle();
    await view.pages.whenIdle();
    await settle();

    // The two images now come first, and are still the selection.
    expect(view.pages.get(0)?.id).toBe(10);
    expect(view.pages.get(1)?.id).toBe(11);
    expect(ids(view)).toEqual([10, 11]);
    expect(view.isSelected(0)).toBe(true);
    expect(view.isSelected(1)).toBe(true);
    expect(view.isSelected(10)).toBe(false);
    // The focused image (11) is found again at its new position.
    expect(view.selectedIndex).toBe(1);
    view.destroy();
  });

  it("follows a single selected image to its new position", async () => {
    const view = await opened();
    view.setSort("cluster");
    view.pages.setWindow(0, 20);
    await settle();
    view.select(15);
    expect(view.selectedIndex).toBe(15);
    await view.createCluster();
    await settle();
    expect(view.selectedIndex).toBe(0);
    expect(view.selectedRecord?.id).toBe(15);
    expect(view.selectedRecord?.clusterId).toBe(1);
    view.destroy();
  });
});
