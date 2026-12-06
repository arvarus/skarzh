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
import { MAX_IDS_PAGE } from "./library";
import { LibraryView } from "./library-view.svelte";

/**
 * The image display (one large image and a strip of all the images) against a small fake of the
 * backend: images 0 to `all - 1` by path, the ones removed or moved to the bin hidden from every
 * read.
 */
let all = 100;
let hidden = new Set<number>();
let removals = new Map<number, number[]>();
let nextRemoval = 1;
/** The cluster of an image (by id), as the fake backend reports it. */
let clustered = new Map<number, number>();
/** The ids of every `library_delete` call. */
let deleteCalls: number[][] = [];
/** The answers the test holds back, by command. */
let held: Record<string, (() => void)[]> = {};
let holding = new Set<string>();

const sizeOf = (id: number) => 1000 + id;
const recordOf = (id: number) =>
  imageRecord(id, { size: sizeOf(id), clusterId: clustered.get(id) ?? null });
const visible = () => {
  const ids: number[] = [];
  for (let id = 0; id < all; id++) if (!hidden.has(id)) ids.push(id);
  return ids;
};
const calls = (command: string) =>
  invokeMock.mock.calls.filter(([c]) => c === command);

function maybeHeld<T>(command: string, answer: () => T): T | Promise<T> {
  if (!holding.has(command)) return answer();
  return new Promise((resolve) => {
    (held[command] ??= []).push(() => resolve(answer()));
  });
}

function release(command: string): void {
  const waiting = held[command] ?? [];
  held[command] = [];
  for (const resolve of waiting) resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  routeEvents(listenMock);
  all = 100;
  hidden = new Set();
  removals = new Map();
  nextRemoval = 1;
  clustered = new Map();
  deleteCalls = [];
  held = {};
  holding = new Set();
  routeInvoke(invokeMock, {
    scan_status: () => ({ state: "idle" }),
    scan_start: () => undefined,
    library_stats: () => ({
      total: visible().length,
      failed: 0,
      hashed: visible().length,
    }),
    library_list: (args) => {
      const { offset, limit } = args as { offset: number; limit: number };
      return visible()
        .slice(offset, offset + limit)
        .map((id) => recordOf(id));
    },
    library_get: (args) => {
      const { id } = args as { id: number };
      return visible().includes(id) ? recordOf(id) : null;
    },
    library_position: (args) => {
      const { id } = args as { id: number };
      const index = visible().indexOf(id);
      return index < 0 ? null : index;
    },
    library_ids: (args) => {
      const { offset, limit } = args as { offset: number; limit: number };
      return visible()
        .slice(offset, offset + Math.min(limit, MAX_IDS_PAGE))
        .map((id) => ({ id, size: sizeOf(id) }));
    },
    library_remove: (args) => {
      const { ids } = args as { ids: number[] };
      return maybeHeld("library_remove", () => {
        const fresh = ids.filter((id) => !hidden.has(id));
        for (const id of fresh) hidden.add(id);
        const removalId = nextRemoval++;
        removals.set(removalId, fresh);
        return { removalId, removed: fresh.length };
      });
    },
    library_restore: (args) => {
      const { removalId } = args as { removalId: number };
      const ids = removals.get(removalId) ?? [];
      for (const id of ids) hidden.delete(id);
      return { restored: ids.length };
    },
    library_delete: (args) => {
      const { ids } = args as { ids: number[] };
      deleteCalls.push([...ids]);
      return maybeHeld("library_delete", () => {
        for (const id of ids) hidden.add(id);
        return { deleted: ids, failed: [] };
      });
    },
    cluster_create: () => ({ id: 1, name: null, size: 1 }),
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

const ids = (view: LibraryView) =>
  [...view.selection.ids()].sort((a, b) => a - b);

async function opened(
  options: ConstructorParameters<typeof LibraryView>[0] = {},
) {
  const view = new LibraryView({
    pages: { pageSize: 20 },
    preview: { debounceMs: 0 },
    viewer: { fetchPreview: () => new Promise(() => {}), warm: () => {} },
    ...options,
  });
  await view.open();
  view.pages.setWindow(0, 20);
  await settle();
  return view;
}

/** The image display on the image at `index` (the window around it loaded). */
async function showing(index: number) {
  const view = await opened();
  view.pages.setWindow(Math.max(0, index - 10), Math.min(all, index + 10));
  await settle();
  view.select(index);
  view.setDisplayMode("image");
  await settle();
  expect(view.displayMode).toBe("image");
  expect(view.selectedRecord?.id).toBe(index);
  return view;
}

describe("the display mode", () => {
  it("is the grid unless told otherwise", async () => {
    const view = await opened();
    expect(view.displayMode).toBe("grid");
    view.destroy();
    const other = await opened({ displayMode: "image" });
    expect(other.displayMode).toBe("image");
    other.destroy();
  });

  it("tells the owner when it changes, and only then", async () => {
    const changes: string[] = [];
    const view = await opened({
      onDisplayModeChange: (mode) => changes.push(mode),
    });
    view.setDisplayMode("grid");
    expect(changes).toEqual([]);
    view.setDisplayMode("image");
    view.setDisplayMode("image");
    view.setDisplayMode("grid");
    expect(changes).toEqual(["image", "grid"]);
    view.destroy();
  });

  it("does not read the library again when it changes", async () => {
    const view = await opened();
    view.select(5);
    await settle();
    const before = [
      calls("library_stats").length,
      calls("library_list").length,
      calls("library_position").length,
    ];

    view.setDisplayMode("image");
    await settle();
    view.setDisplayMode("grid");
    await settle();

    expect([
      calls("library_stats").length,
      calls("library_list").length,
      calls("library_position").length,
    ]).toEqual(before);
    view.destroy();
  });
});

describe("switching to the image display", () => {
  it("selects the first image when nothing is selected", async () => {
    const view = await opened();
    expect(view.hasSelection).toBe(false);

    view.setDisplayMode("image");
    await settle();

    expect(ids(view)).toEqual([0]);
    expect(view.selectedIndex).toBe(0);
    expect(view.selectedRecord?.id).toBe(0);
    // The preview follows it, like for any selected image.
    expect(view.previewTarget).toBe(0);
    view.destroy();
  });

  it("keeps the selected image, wherever it is", async () => {
    const view = await opened();
    view.select(7);
    await settle();

    view.setDisplayMode("image");
    await settle();

    expect(ids(view)).toEqual([7]);
    expect(view.selectedIndex).toBe(7);
    expect(view.selectedRecord?.id).toBe(7);
    view.destroy();
  });

  it("keeps the focused image alone when several are selected", async () => {
    const view = await opened();
    view.select(2);
    view.selectRange(4);
    await settle();
    expect(ids(view)).toEqual([2, 3, 4]);
    expect(view.isMultiple).toBe(true);

    view.setDisplayMode("image");
    await settle();

    expect(ids(view)).toEqual([2]);
    expect(view.isMultiple).toBe(false);
    expect(view.selectedIndex).toBe(2);
    expect(view.previewTarget).toBe(2);
    expect(view.identicalTarget).toBe(2);
    view.destroy();
  });

  it("keeps the image the cursor is on when it was taken out of the set", async () => {
    const view = await opened();
    view.select(2);
    view.toggle(3);
    view.toggle(4);
    view.toggle(4);
    await settle();
    expect(ids(view)).toEqual([2, 3]);
    expect(view.selectedRecord?.id).toBe(4);

    view.setDisplayMode("image");
    await settle();

    expect(ids(view)).toEqual([4]);
    expect(view.selectedIndex).toBe(4);
    view.destroy();
  });

  it("selects the first image when several are selected without a focused one", async () => {
    const view = await opened();
    view.select(2);
    view.selectRange(4);
    await settle();
    // Removing the focused image leaves the others selected without an anchor.
    expect(await view.removeSelection()).toBe(true);
    view.select(5);
    view.toggle(6);
    view.toggle(7);
    await settle();
    expect(view.isMultiple).toBe(true);

    view.setDisplayMode("image");
    await settle();

    expect(view.selection.count).toBe(1);
    expect(view.hasSelection).toBe(true);
    view.destroy();
  });

  it("closes the full screen view", async () => {
    const view = await opened();
    view.viewer.openAt(3);
    expect(view.viewer.open).toBe(true);

    view.setDisplayMode("image");

    expect(view.viewer.open).toBe(false);
    expect(ids(view)).toEqual([3]);
    view.destroy();
  });

  it("does nothing for an empty library", async () => {
    all = 0;
    const view = await opened();
    view.setDisplayMode("image");
    await settle();
    expect(view.displayMode).toBe("image");
    expect(view.hasSelection).toBe(false);
    view.ensureImageSelected();
    expect(view.hasSelection).toBe(false);
    view.destroy();
  });

  it("takes the first image as soon as the library has some", async () => {
    all = 0;
    const view = await opened();
    view.setDisplayMode("image");
    all = 30;
    await view.refreshStats(true);
    await settle();
    view.ensureImageSelected();
    await settle();
    expect(ids(view)).toEqual([0]);
    view.destroy();
  });
});

describe("going back to the grid", () => {
  it("keeps the selected image selected", async () => {
    const view = await showing(12);
    view.setDisplayMode("grid");
    await settle();

    expect(view.displayMode).toBe("grid");
    expect(ids(view)).toEqual([12]);
    expect(view.selectedIndex).toBe(12);
    expect(view.selectedRecord?.id).toBe(12);
    view.destroy();
  });

  it("does not select anything by itself, and ensureImageSelected does nothing in the grid", async () => {
    const view = await opened();
    view.ensureImageSelected();
    await settle();
    expect(view.hasSelection).toBe(false);
    view.destroy();
  });

  it("brings several images back with the grid only through the grid's own actions", async () => {
    const view = await showing(3);
    view.setDisplayMode("grid");
    view.toggle(4);
    await settle();
    expect(ids(view)).toEqual([3, 4]);
    view.destroy();
  });
});

describe("a single selection only in the image display", () => {
  it("ignores toggle, range and select all", async () => {
    const view = await showing(3);

    view.toggle(4);
    view.selectRange(9);
    view.selectAll();
    await settle();

    expect(ids(view)).toEqual([3]);
    expect(calls("library_ids")).toHaveLength(0);
    view.destroy();
  });

  it("does not select a cluster", async () => {
    clustered = new Map([
      [3, 1],
      [4, 1],
    ]);
    const view = await showing(3);
    await settle();
    const reads = calls("cluster_members").length;
    expect(await view.selectCluster(1)).toBe(false);
    expect(calls("cluster_members")).toHaveLength(reads);
    expect(ids(view)).toEqual([3]);
    view.destroy();
  });

  it("selects the image it is told to, replacing the previous one", async () => {
    const view = await showing(3);
    view.select(8);
    await settle();
    expect(ids(view)).toEqual([8]);
    expect(view.selectedRecord?.id).toBe(8);
    view.destroy();
  });
});

describe("stepping from one image to the next", () => {
  it("moves the selection one image at a time and stops at the ends", async () => {
    const view = await showing(1);
    expect(view.hasPreviousImage).toBe(true);
    expect(view.hasNextImage).toBe(true);

    view.stepImage(1);
    expect(ids(view)).toEqual([2]);
    view.stepImage(-1);
    view.stepImage(-1);
    expect(ids(view)).toEqual([0]);
    expect(view.hasPreviousImage).toBe(false);
    view.stepImage(-1);
    expect(ids(view)).toEqual([0]);
    await settle();
    expect(view.selectedIndex).toBe(0);
    view.destroy();
  });

  it("asks the screen to scroll the strip to the image (revealKey) and points the preview at it", async () => {
    const view = await showing(4);
    const key = view.revealKey;
    view.stepImage(1);
    expect(view.revealKey).toBe(key + 1);
    await settle();
    expect(view.previewTarget).toBe(5);
    view.destroy();
  });

  it("stops at the last image", async () => {
    const view = await showing(98);
    view.stepImage(1);
    expect(view.selectedIndex).toBe(99);
    expect(view.hasNextImage).toBe(false);
    view.stepImage(1);
    expect(view.selectedIndex).toBe(99);
    view.destroy();
  });

  it("does nothing in the grid", async () => {
    const view = await opened();
    view.select(3);
    view.stepImage(1);
    expect(ids(view)).toEqual([3]);
    view.destroy();
  });
});

describe("the image display never ends without an image", () => {
  it("selects the image at the same position again after the selection was cleared", async () => {
    const view = await showing(6);
    view.clearSelection();
    expect(view.hasSelection).toBe(false);

    view.ensureImageSelected();
    await settle();

    expect(ids(view)).toEqual([6]);
    expect(view.selectedIndex).toBe(6);
    view.destroy();
  });

  it("goes back to the first image after a change of order", async () => {
    const view = await showing(6);
    view.setSort("dateTaken");
    expect(view.hasSelection).toBe(false);

    view.ensureImageSelected();
    // The position is selected at once; its image comes with its page.
    expect(view.hasSelection).toBe(true);
    expect(view.selectedIndex).toBe(0);
    expect(view.selectedRecord).toBeUndefined();
    view.pages.setWindow(0, 20);
    await settle();
    view.ensureImageSelected();

    expect(view.selectedRecord?.id).toBe(0);
    expect(ids(view)).toEqual([0]);
    view.destroy();
  });

  it("does the same after a change of the similarity level under that sort", async () => {
    const view = await showing(6);
    view.setSort("similarity");
    view.pages.setWindow(0, 20);
    await settle();
    view.ensureImageSelected();
    await settle();
    expect(ids(view)).toEqual([0]);

    view.stepImage(1);
    view.stepImage(1);
    view.setSimilarityLevel("strict");
    view.ensureImageSelected();
    expect(view.selectedIndex).toBe(0);
    view.destroy();
  });

  it("waits while a command runs, so that it never selects the image being removed", async () => {
    const view = await showing(6);
    holding.add("library_remove");
    const removing = view.removeSelection();
    await settle();
    expect(view.commandBusy).toBe(true);

    view.ensureImageSelected();
    expect(ids(view)).toEqual([6]);

    release("library_remove");
    expect(await removing).toBe(true);
    await settle();
    view.destroy();
  });

  it("is checked again when the library comes back from empty", async () => {
    const view = await showing(2);
    all = 0;
    hidden = new Set();
    await view.refreshStats(true);
    await settle();
    expect(view.hasSelection).toBe(false);

    all = 10;
    await view.refreshStats(true);
    await settle();
    view.ensureImageSelected();
    await settle();
    // The position it was on, clamped to the library.
    expect(ids(view)).toEqual([2]);
    view.destroy();
  });
});

describe("removing the image shown", () => {
  it("shows the next image, selected in the same step, and keeps the Undo", async () => {
    const view = await showing(6);
    const seen: boolean[] = [];
    const stop = $effect.root(() => {
      $effect(() => {
        seen.push(view.hasSelection);
      });
    });

    expect(await view.removeSelection()).toBe(true);
    await settle();
    stop();

    expect(seen.every(Boolean)).toBe(true);
    expect(ids(view)).toEqual([7]);
    expect(view.selectedRecord?.id).toBe(7);
    expect(view.selectedIndex).toBe(6);
    expect(view.total).toBe(99);
    expect(view.pages.get(6)?.id).toBe(7);
    expect(view.previewTarget).toBe(7);
    expect(view.lastRemoval).toMatchObject({ count: 1 });
    // Nothing is left for the screen to do.
    view.ensureImageSelected();
    expect(ids(view)).toEqual([7]);
    view.destroy();
  });

  it("shows the previous image when it was the last one", async () => {
    const view = await showing(99);
    expect(await view.removeSelection()).toBe(true);
    await settle();
    expect(ids(view)).toEqual([98]);
    expect(view.selectedIndex).toBe(98);
    expect(view.total).toBe(99);
    view.destroy();
  });

  it("keeps the image it moved on to when the removal is undone", async () => {
    const view = await showing(6);
    await view.removeSelection();
    await settle();
    expect(await view.undoRemoval()).toBe(true);
    await settle();

    // Image 6 is back before it; the selection follows image 7.
    expect(ids(view)).toEqual([7]);
    expect(view.selectedRecord?.id).toBe(7);
    expect(view.selectedIndex).toBe(7);
    expect(view.total).toBe(100);
    view.destroy();
  });

  it("is selected again at the same position when the neighbour cannot be told", async () => {
    const view = await showing(6);
    view.pages.setWindow(60, 80);
    await settle();
    view.pages.invalidate();
    await settle();
    expect(view.pages.getFresh(7)).toBeUndefined();

    expect(await view.removeSelection()).toBe(true);
    await settle();
    expect(view.hasSelection).toBe(false);

    view.ensureImageSelected();
    expect(view.hasSelection).toBe(true);
    expect(view.selectedIndex).toBe(6);
    view.pages.setWindow(0, 20);
    await settle();
    view.ensureImageSelected();
    expect(view.selectedRecord?.id).toBe(7);
    expect(ids(view)).toEqual([7]);
    view.destroy();
  });

  it("leaves the library empty when it was the only image", async () => {
    all = 1;
    const view = await opened();
    view.setDisplayMode("image");
    await settle();
    expect(ids(view)).toEqual([0]);

    expect(await view.removeSelection()).toBe(true);
    await settle();
    view.ensureImageSelected();
    expect(view.total).toBe(0);
    expect(view.hasSelection).toBe(false);
    view.destroy();
  });

  it("marks the image it moved on to as a whole cluster when it is one", async () => {
    clustered = new Map([[7, 4]]);
    const view = await showing(6);
    await view.removeSelection();
    await settle();
    expect(ids(view)).toEqual([7]);
    expect(view.selectionCluster).toMatchObject({ id: 4 });
    view.destroy();
  });
});

describe("moving the image shown to the Recycle Bin", () => {
  it("shows the next image and says what happened", async () => {
    const view = await showing(6);

    expect(await view.deleteSelection()).toBe(true);
    await settle();

    expect(deleteCalls).toEqual([[6]]);
    expect(ids(view)).toEqual([7]);
    expect(view.selectedRecord?.id).toBe(7);
    expect(view.selectedIndex).toBe(6);
    expect(view.total).toBe(99);
    expect(view.deleteOutcome).toMatchObject({ requested: 1, moved: 1 });
    // This is the panel's deletion: the full screen view has nothing to say about it.
    expect(view.viewerDeleteOutcome).toBeNull();
    view.destroy();
  });

  it("shows the previous image when it was the last one", async () => {
    const view = await showing(99);
    expect(await view.deleteSelection()).toBe(true);
    await settle();
    expect(ids(view)).toEqual([98]);
    expect(view.selectedIndex).toBe(98);
    view.destroy();
  });

  it("is selected again at the same position when the neighbour cannot be told", async () => {
    const view = await showing(6);
    view.pages.setWindow(60, 80);
    await settle();
    view.pages.invalidate();
    await settle();

    expect(await view.deleteSelection()).toBe(true);
    await settle();
    view.ensureImageSelected();
    view.pages.setWindow(0, 20);
    await settle();
    view.ensureImageSelected();
    expect(view.selectedIndex).toBe(6);
    expect(view.selectedRecord?.id).toBe(7);
    view.destroy();
  });

  it("keeps working in the grid exactly as before", async () => {
    const view = await opened();
    view.select(6);
    await settle();
    expect(await view.deleteSelection()).toBe(true);
    await settle();
    // Nothing follows the image in the grid: the selection is simply empty.
    expect(view.hasSelection).toBe(false);
    expect(view.total).toBe(99);
    view.destroy();
  });
});

describe("while the library changes under the image display", () => {
  it("keeps the image shown when images are inserted before it", async () => {
    const view = await showing(6);
    all = 103;
    // Three new images sort first: every id shifts by three.
    const shifted = (id: number) => id + 3;
    invokeMock.mockImplementation(async (command: string, args?: unknown) => {
      const a = args as { offset?: number; limit?: number; id?: number };
      if (command === "library_stats")
        return { total: 103, failed: 0, hashed: 103 };
      if (command === "library_list") {
        const order = Array.from({ length: 103 }, (_, i) => i);
        return order
          .slice(a.offset ?? 0, (a.offset ?? 0) + (a.limit ?? 0))
          .map((id) => imageRecord(id < 3 ? 1000 + id : id - 3));
      }
      if (command === "library_position") return shifted(a.id ?? 0);
      if (command === "scan_status") return { state: "idle" };
      throw new Error(`unexpected command: ${command}`);
    });
    await view.refreshStats(false);
    await settle();

    expect(view.selectedRecord?.id).toBe(6);
    expect(view.selectedIndex).toBe(9);
    expect(ids(view)).toEqual([6]);
    view.destroy();
  });
});
