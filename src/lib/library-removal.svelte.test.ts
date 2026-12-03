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
import { MAX_IDS_PAGE, MAX_REMOVED_IMAGES } from "./library";
import { LibraryView } from "./library-view.svelte";

/**
 * Removing images from the session and undoing it, against a small fake of the backend: images 0
 * to 99 by path, those a test (or a command) removed hidden from every read, and the last
 * removal undoable like the real one.
 */
let all = 100;
/** The ids that are removed (hidden from every read). */
let removed = new Set<number>();
/** The removals by number: only the last one can be restored. */
let removals = new Map<number, number[]>();
let lastRemovalNumber = 0;
let nextRemoval = 1;
/** The answers the test holds back, by command (each answer is worked out when it is asked). */
let held: Record<string, (() => void)[]> = {};
let holding = new Set<string>();
/** What a command fails with, by command (`null`: works). */
let failing: Record<string, unknown> = {};
let clusterOfImage = new Map<number, number>();

const sizeOf = (id: number) => 1000 + id;
const visible = () =>
  Array.from({ length: all }, (_, i) => i).filter((id) => !removed.has(id));
const calls = (command: string) =>
  invokeMock.mock.calls.filter(([c]) => c === command);
const lastArgs = (command: string) =>
  calls(command).at(-1)?.[1] as Record<string, unknown>;

function recordOf(id: number) {
  return imageRecord(id, {
    size: sizeOf(id),
    clusterId: clusterOfImage.get(id) ?? null,
  });
}

/** The answer is worked out now and given when the test releases the command. */
function maybeHeld<T>(command: string, answer: T): T | Promise<T> {
  if (!holding.has(command)) return answer;
  return new Promise((resolve) => {
    (held[command] ??= []).push(() => resolve(answer));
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
  all = 100;
  removed = new Set();
  removals = new Map();
  lastRemovalNumber = 0;
  nextRemoval = 1;
  held = {};
  holding = new Set();
  failing = {};
  clusterOfImage = new Map();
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
        .map(recordOf);
    },
    library_get: (args) => {
      const { id } = args as { id: number };
      return visible().includes(id) ? recordOf(id) : null;
    },
    library_position: (args) => {
      const { id } = args as { id: number };
      const index = visible().indexOf(id);
      return maybeHeld("library_position", index < 0 ? null : index);
    },
    library_ids: (args) => {
      const { offset, limit } = args as { offset: number; limit: number };
      return maybeHeld(
        "library_ids",
        visible()
          .slice(offset, offset + Math.min(limit, MAX_IDS_PAGE))
          .map((id) => ({ id, size: sizeOf(id) })),
      );
    },
    library_remove: (args) => {
      const { ids } = args as { ids: number[] };
      const answer = (): { removalId: number; removed: number } => {
        failIfAsked("library_remove");
        const fresh = [...new Set(ids)].filter(
          (id) => id >= 0 && id < all && !removed.has(id),
        );
        if (fresh.length === 0) throw backendError("image_not_found");
        for (const id of fresh) removed.add(id);
        const removalId = nextRemoval++;
        removals.set(removalId, fresh);
        lastRemovalNumber = removalId;
        return { removalId, removed: fresh.length };
      };
      if (!holding.has("library_remove")) return answer();
      return new Promise((resolve, reject) => {
        (held.library_remove ??= []).push(() => {
          try {
            resolve(answer());
          } catch (error) {
            reject(error);
          }
        });
      });
    },
    library_restore: (args) => {
      failIfAsked("library_restore");
      const { removalId } = args as { removalId: number };
      const ids = removals.get(removalId);
      if (ids === undefined || removalId !== lastRemovalNumber) {
        return { restored: 0 };
      }
      removals.delete(removalId);
      for (const id of ids) removed.delete(id);
      return { restored: ids.length };
    },
    cluster_create: (args) =>
      maybeHeld(
        "cluster_create",
        (() => {
          const { ids } = args as { ids: number[] };
          for (const id of ids) clusterOfImage.set(id, 1);
          return { id: 1, name: null, size: ids.length };
        })(),
      ),
    cluster_members: () => {
      throw backendError("cluster_not_found");
    },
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
  expect(ids(view)).toEqual([2, 3, 4]);
  return view;
}

const ids = (view: LibraryView) =>
  [...view.selection.ids()].sort((a, b) => a - b);

describe("removing the selection", () => {
  it("sends the selected ids, empties the selection and reads the library again", async () => {
    const view = await withThree();
    const lists = calls("library_list").length;

    const done = view.removeSelection();
    expect(view.removalBusy).toBe(true);
    expect(view.commandBusy).toBe(true);
    expect(await done).toBe(true);
    await settle();

    expect(view.removalBusy).toBe(false);
    expect(view.removalFailure).toBeNull();
    expect((lastArgs("library_remove").ids as number[]).sort()).toEqual([
      2, 3, 4,
    ]);
    // Nothing is selected any more: the panel has nothing to show.
    expect(view.hasSelection).toBe(false);
    expect(view.selection.count).toBe(0);
    expect(view.selectedRecord).toBeUndefined();
    expect(view.selectedIndex).toBeNull();
    // The number of images and the pages follow.
    expect(view.total).toBe(97);
    expect(calls("library_list").length).toBeGreaterThan(lists);
    expect(view.pages.get(2)?.id).toBe(5);
    expect(view.lastRemoval).toEqual({ removalId: 1, count: 3 });
    expect(view.lastUndo).toBeNull();
    view.destroy();
  });

  it("closes the full screen view with the single image it shows", async () => {
    const view = await opened();
    view.viewer.openAt(6);
    expect(view.viewer.open).toBe(true);
    expect(view.selectedRecord?.id).toBe(6);

    expect(await view.removeSelection()).toBe(true);
    await settle();

    expect(view.viewer.open).toBe(false);
    expect(view.hasSelection).toBe(false);
    expect(view.selectedRecord).toBeUndefined();
    // The preview is not asked for an image that is gone.
    expect(view.previewTarget).toBeNull();
    expect(view.total).toBe(99);
    view.destroy();
  });

  it("does nothing without a selection", async () => {
    const view = await opened();
    expect(await view.removeSelection()).toBe(false);
    expect(calls("library_remove")).toHaveLength(0);
    expect(view.lastRemoval).toBeNull();
    view.destroy();
  });

  it("does nothing for more images than one removal takes, and says so for the screen", async () => {
    all = MAX_REMOVED_IMAGES + 1;
    const view = await opened();
    expect(view.selectionTooLargeToRemove).toBe(false);
    view.selectAll();
    await vi.advanceTimersByTimeAsync(10);
    expect(view.selection.count).toBe(MAX_REMOVED_IMAGES + 1);
    expect(view.selectionTooLargeToRemove).toBe(true);
    expect(await view.removeSelection()).toBe(false);
    expect(calls("library_remove")).toHaveLength(0);
    // Not a failure of the backend: the screen shows its own message.
    expect(view.removalFailure).toBeNull();
    view.select(0);
    expect(view.selectionTooLargeToRemove).toBe(false);
    view.destroy();
  });

  it("takes one command at a time, with the cluster commands too", async () => {
    const view = await withThree();
    holding.add("library_remove");
    const first = view.removeSelection();
    expect(await view.removeSelection()).toBe(false);
    expect(await view.createCluster()).toBe(false);
    expect(await view.selectCluster(1)).toBe(false);
    expect(await view.renameCluster(1, "x")).toBe(false);
    expect(await view.dissolveCluster(1)).toBe(false);
    expect(await view.undoRemoval()).toBe(false);
    release("library_remove");
    expect(await first).toBe(true);
    expect(calls("library_remove")).toHaveLength(1);
    expect(calls("cluster_create")).toHaveLength(0);
    view.destroy();
  });

  it("is refused while a cluster command runs", async () => {
    const view = await withThree();
    holding.add("cluster_create");
    const creating = view.createCluster();
    expect(await view.removeSelection()).toBe(false);
    expect(calls("library_remove")).toHaveLength(0);
    release("cluster_create");
    expect(await creating).toBe(true);
    view.destroy();
  });

  it("keeps everything and says why when the backend refuses", async () => {
    const view = await withThree();
    failing.library_remove = backendError("index_database");
    const lists = calls("library_list").length;
    expect(await view.removeSelection()).toBe(false);
    await settle();
    expect(view.removalBusy).toBe(false);
    expect(view.removalFailure?.action).toBe("remove");
    expect(view.removalFailure?.error.code).toBe("index_database");
    expect(ids(view)).toEqual([2, 3, 4]);
    expect(view.lastRemoval).toBeNull();
    expect(view.total).toBe(100);
    // Nothing changed: the pages are not read again.
    expect(calls("library_list").length).toBe(lists);

    // The next action on the selection forgets the failure.
    view.select(8);
    expect(view.removalFailure).toBeNull();
    view.destroy();
  });

  it("refreshes the library when the images are gone already", async () => {
    const view = await withThree();
    // A scan took them out of the index behind the screen's back.
    for (const id of [2, 3, 4]) removed.add(id);
    const lists = calls("library_list").length;
    expect(await view.removeSelection()).toBe(false);
    expect(view.removalFailure?.error.code).toBe("image_not_found");
    await settle();
    expect(calls("library_list").length).toBeGreaterThan(lists);
    expect(view.total).toBe(97);
    // The selection is checked against the library: nothing of it is left (and the failure,
    // which was about it, goes with it).
    expect(view.selection.count).toBe(0);
    expect(view.hasSelection).toBe(false);
    view.destroy();
  });

  it("is not brought back by a position lookup that was asked before", async () => {
    const view = await opened();
    view.select(3);
    // The window moves away, so that no fresh page holds the image after a refresh: the position
    // is asked to the backend, and the answer (3) is held back.
    view.pages.setWindow(60, 80);
    await settle();
    holding.add("library_position");
    void view.refreshStats(true);
    await settle();
    expect(calls("library_position").length).toBeGreaterThan(0);

    holding.delete("library_position");
    expect(await view.removeSelection()).toBe(true);
    await settle();
    release("library_position");
    await settle();

    expect(view.hasSelection).toBe(false);
    expect(view.selection.count).toBe(0);
    expect(view.selectedIndex).toBeNull();
    expect(view.selectedRecord).toBeUndefined();
    view.destroy();
  });

  it("is not undone by a range read asked before it", async () => {
    const view = await opened();
    view.select(1);
    holding.add("library_ids");
    view.selectAll();
    await settle();
    expect(calls("library_ids")).toHaveLength(1);

    holding.delete("library_ids");
    expect(await view.removeSelection()).toBe(true);
    await settle();
    release("library_ids");
    await settle();

    // The read held 100 images, image 1 among them: it must not become the selection.
    expect(view.selection.count).toBe(0);
    expect(view.hasSelection).toBe(false);
    view.destroy();
  });

  it("keeps the images that were selected meanwhile (the selection follows the image)", async () => {
    const view = await withThree();
    holding.add("library_remove");
    const done = view.removeSelection();
    // While the backend works the user (or the API) adds another image.
    view.toggle(7);
    expect(ids(view)).toEqual([2, 3, 4, 7]);
    release("library_remove");
    expect(await done).toBe(true);
    await settle();

    expect(ids(view)).toEqual([7]);
    expect(view.hasSelection).toBe(true);
    // One image left behaves as a plain selection: it is the focused one, at its new place.
    expect(view.isMultiple).toBe(false);
    expect(view.selectedRecord?.id).toBe(7);
    expect(view.selectedIndex).toBe(4);
    expect(view.isSelected(4)).toBe(true);
    expect(view.previewTarget).toBe(7);
    view.destroy();
  });

  it("leaves the others without an anchor when the focused image was removed", async () => {
    const view = await withThree();
    holding.add("library_remove");
    const done = view.removeSelection();
    // The range now reaches further: 5 and 6 were not part of what is removed.
    view.selectRange(6);
    expect(ids(view)).toEqual([2, 3, 4, 5, 6]);
    release("library_remove");
    expect(await done).toBe(true);
    await settle();

    // 2 (the anchor) is gone, 5 and 6 stay selected.
    expect(ids(view)).toEqual([5, 6]);
    expect(view.hasSelection).toBe(true);
    expect(view.isMultiple).toBe(true);
    expect(view.selectedIndex).toBeNull();
    expect(view.viewer.open).toBe(false);
    view.destroy();
  });
});

describe("undoing the last removal", () => {
  it("restores the images, reads the library again and offers nothing more to undo", async () => {
    const view = await withThree();
    await view.removeSelection();
    await settle();
    expect(view.total).toBe(97);
    const lists = calls("library_list").length;

    const done = view.undoRemoval();
    expect(view.removalBusy).toBe(true);
    expect(await done).toBe(true);
    await settle();

    expect(lastArgs("library_restore")).toEqual({ removalId: 1 });
    expect(view.removalBusy).toBe(false);
    expect(view.lastRemoval).toBeNull();
    expect(view.lastUndo).toEqual({ restored: 3 });
    expect(view.removalFailure).toBeNull();
    expect(view.total).toBe(100);
    expect(calls("library_list").length).toBeGreaterThan(lists);
    expect(view.pages.get(2)?.id).toBe(2);
    // The restored images are not selected again.
    expect(view.hasSelection).toBe(false);
    view.destroy();
  });

  it("does nothing when there is no removal to undo", async () => {
    const view = await opened();
    expect(await view.undoRemoval()).toBe(false);
    expect(calls("library_restore")).toHaveLength(0);
    view.destroy();
  });

  it("says nothing was restored for a removal that can no longer be undone", async () => {
    const view = await opened();
    view.select(1);
    await view.removeSelection();
    await settle();
    // The backend made the removal final (another client, or a reset-like event).
    lastRemovalNumber = 99;
    expect(await view.undoRemoval()).toBe(true);
    await settle();
    expect(view.lastUndo).toEqual({ restored: 0 });
    expect(view.lastRemoval).toBeNull();
    // Not a failure.
    expect(view.removalFailure).toBeNull();
    expect(view.total).toBe(99);
    view.destroy();
  });

  it("keeps the removal to try again when the undo fails", async () => {
    const view = await opened();
    view.select(1);
    await view.removeSelection();
    await settle();
    failing.library_restore = backendError("index_database");
    expect(await view.undoRemoval()).toBe(false);
    expect(view.removalBusy).toBe(false);
    expect(view.removalFailure?.action).toBe("restore");
    expect(view.removalFailure?.error.code).toBe("index_database");
    expect(view.lastRemoval).toEqual({ removalId: 1, count: 1 });
    expect(view.lastUndo).toBeNull();

    failing.library_restore = null;
    expect(await view.undoRemoval()).toBe(true);
    expect(view.removalFailure).toBeNull();
    expect(view.lastUndo).toEqual({ restored: 1 });
    view.destroy();
  });

  it("only offers the last removal: a new one replaces the previous", async () => {
    const view = await opened();
    view.select(1);
    await view.removeSelection();
    await settle();
    view.select(2);
    await view.removeSelection();
    await settle();
    expect(view.lastRemoval).toEqual({ removalId: 2, count: 1 });

    expect(await view.undoRemoval()).toBe(true);
    await settle();
    expect(lastArgs("library_restore")).toEqual({ removalId: 2 });
    expect(view.lastUndo).toEqual({ restored: 1 });
    // Image 1 stays removed: its removal is final.
    expect(view.total).toBe(99);
    expect(view.pages.get(1)?.id).toBe(2);
    view.destroy();
  });

  it("forgets a previous undo when something is removed again", async () => {
    const view = await opened();
    view.select(1);
    await view.removeSelection();
    await view.undoRemoval();
    await settle();
    expect(view.lastUndo).toEqual({ restored: 1 });
    view.select(1);
    await view.removeSelection();
    await settle();
    expect(view.lastUndo).toBeNull();
    expect(view.lastRemoval?.removalId).toBe(2);
    view.destroy();
  });
});

describe("the notice", () => {
  it("is dismissed with everything it says", async () => {
    const view = await opened();
    view.select(1);
    await view.removeSelection();
    await settle();
    failing.library_restore = backendError("index_database");
    await view.undoRemoval();
    expect(view.lastRemoval).not.toBeNull();
    expect(view.removalFailure).not.toBeNull();

    view.dismissRemovalNotice();
    expect(view.lastRemoval).toBeNull();
    expect(view.lastUndo).toBeNull();
    expect(view.removalFailure).toBeNull();
    view.destroy();
  });

  it("survives a change of the sort: the ids do not change", async () => {
    const view = await opened();
    view.select(1);
    await view.removeSelection();
    await settle();
    view.setSort("dateTaken");
    expect(view.lastRemoval).toEqual({ removalId: 1, count: 1 });
    expect(await view.undoRemoval()).toBe(true);
    view.destroy();
  });
});
