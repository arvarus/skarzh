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
import { MAX_DELETED_IMAGES, MAX_IDS_PAGE } from "./library";
import { LibraryView } from "./library-view.svelte";

/**
 * Moving images to the Recycle Bin, against a small fake of the backend: images 0 to `all - 1`
 * by path, the ones that went to the bin hidden from every read, `library_delete` answering like
 * the real one (the ids in order, `failed` for the images a test says cannot be moved, a limit of
 * `MAX_DELETED_IMAGES` ids per call).
 */
let all = 100;
/** The ids that left the library (hidden from every read): removed from the session or deleted. */
let hidden = new Set<number>();
/** The ids that went to the Recycle Bin (never restorable by an Undo of the session). */
let purged = new Set<number>();
/** Ids that are reported as deleted although their row stays (the index write failed). */
let rowsStay = new Set<number>();
/** Ids whose file cannot be moved, with the code the backend gives. */
let cannotMove = new Map<number, string>();
/** The ids of every `library_delete` call, in order. */
let deleteCalls: number[][] = [];
/** The answers the test holds back, by command (each answer is worked out when it is asked). */
let held: Record<string, (() => void)[]> = {};
let holding = new Set<string>();
/** What a command fails with, by command (`null`: works). */
let failing: Record<string, unknown> = {};
/** The call (0-based) of `library_delete` that fails as a whole, after moving `movedBefore` files. */
let failCall: { index: number; code: string; movedBefore: number } | null =
  null;
/** The removals of the session by number, as the backend keeps them for the Undo. */
let removals = new Map<number, number[]>();
let nextRemoval = 1;
/** The cluster of an image (by id), as the fake backend reports it. */
let clustered = new Map<number, number>();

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

/** The answer is worked out now and given when the test releases the command. */
function maybeHeld<T>(command: string, answer: () => T): T | Promise<T> {
  if (!holding.has(command)) return answer();
  return new Promise((resolve, reject) => {
    (held[command] ??= []).push(() => {
      try {
        resolve(answer());
      } catch (error) {
        reject(error);
      }
    });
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
  purged = new Set();
  cannotMove = new Map();
  rowsStay = new Set();
  deleteCalls = [];
  held = {};
  holding = new Set();
  failing = {};
  failCall = null;
  removals = new Map();
  nextRemoval = 1;
  clustered = new Map();
  routeInvoke(invokeMock, {
    scan_status: () => ({ state: "idle" }),
    scan_start: () => undefined,
    library_stats: () =>
      maybeHeld("library_stats", () => ({
        total: visible().length,
        failed: 0,
        hashed: visible().length,
      })),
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
      return maybeHeld("library_position", () => {
        const index = visible().indexOf(id);
        return index < 0 ? null : index;
      });
    },
    library_ids: (args) => {
      const { offset, limit } = args as { offset: number; limit: number };
      return maybeHeld("library_ids", () =>
        visible()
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
      // A file that went to the bin is never brought back: only what is still found counts.
      const back = ids.filter((id) => !purged.has(id));
      for (const id of back) hidden.delete(id);
      return { restored: back.length };
    },
    library_delete: (args) => {
      const { ids } = args as { ids: number[] };
      deleteCalls.push([...ids]);
      const index = deleteCalls.length - 1;
      return maybeHeld("library_delete", () => {
        if (failing.library_delete) throw failing.library_delete;
        if (ids.length === 0 || ids.length > MAX_DELETED_IMAGES) {
          throw backendError("invalid_argument");
        }
        const deleted: number[] = [];
        const failed: { id: number; code: string }[] = [];
        for (const id of [...new Set(ids)]) {
          if (
            failCall?.index === index &&
            deleted.length >= failCall.movedBefore
          )
            break;
          const code =
            id < 0 || id >= all || hidden.has(id)
              ? "image_not_found"
              : cannotMove.get(id);
          if (code) {
            failed.push({ id, code });
          } else {
            if (!rowsStay.has(id)) hidden.add(id);
            purged.add(id);
            deleted.push(id);
          }
        }
        if (failCall?.index === index) throw backendError(failCall.code);
        return { deleted, failed };
      });
    },
    cluster_create: () => ({ id: 1, name: null, size: 2 }),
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

describe("moving the selection to the Recycle Bin", () => {
  it("sends the selected ids, empties the selection and reads the library again", async () => {
    const view = await withThree();
    const lists = calls("library_list").length;

    const done = view.deleteSelection();
    expect(view.deleteBusy).toBe(true);
    expect(view.commandBusy).toBe(true);
    expect(view.deleteOutcome).toBeNull();
    expect(await done).toBe(true);
    await settle();

    expect(view.deleteBusy).toBe(false);
    expect(view.commandBusy).toBe(false);
    expect(view.deleteProgress).toBeNull();
    expect(deleteCalls).toHaveLength(1);
    expect([...deleteCalls[0]!].sort()).toEqual([2, 3, 4]);
    expect(view.deleteOutcome).toEqual({
      requested: 3,
      moved: 3,
      failed: [],
      error: null,
      stopped: false,
      notTried: 0,
    });
    // Nothing is selected any more: the panel has nothing to show.
    expect(view.hasSelection).toBe(false);
    expect(view.selection.count).toBe(0);
    expect(view.selectedRecord).toBeUndefined();
    expect(view.selectedIndex).toBeNull();
    // The number of images and the pages follow.
    expect(view.total).toBe(97);
    expect(calls("library_list").length).toBeGreaterThan(lists);
    expect(view.pages.get(2)?.id).toBe(5);
    view.destroy();
  });

  it("drops the images reported as deleted even when the library still lists them", async () => {
    // The files moved but the index could not be written: the answer carries the ids, and the
    // rows stay until the next scan. The selection must not keep (nor get back) these images.
    const view = await withThree();
    rowsStay = new Set([2, 3, 4]);

    expect(await view.deleteSelection()).toBe(true);
    await settle();

    expect(view.deleteOutcome).toMatchObject({ requested: 3, moved: 3 });
    expect(view.selection.count).toBe(0);
    expect(view.hasSelection).toBe(false);
    expect(view.selectedRecord).toBeUndefined();
    expect(view.total).toBe(100);
    view.destroy();
  });

  it("closes the full screen view with the single image it shows", async () => {
    const view = await opened();
    view.viewer.openAt(6);
    expect(view.viewer.open).toBe(true);

    expect(await view.deleteSelection()).toBe(true);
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
    expect(await view.deleteSelection()).toBe(false);
    expect(deleteCalls).toHaveLength(0);
    expect(view.deleteOutcome).toBeNull();
    view.destroy();
  });

  it("takes one command at a time, with the cluster and removal commands too", async () => {
    const view = await withThree();
    holding.add("library_delete");
    const first = view.deleteSelection();
    expect(await view.deleteSelection()).toBe(false);
    expect(await view.removeSelection()).toBe(false);
    expect(await view.createCluster()).toBe(false);
    expect(await view.undoRemoval()).toBe(false);
    release("library_delete");
    expect(await first).toBe(true);
    expect(deleteCalls).toHaveLength(1);
    expect(calls("library_remove")).toHaveLength(0);
    expect(calls("cluster_create")).toHaveLength(0);
    view.destroy();
  });

  it("is refused while a removal or a cluster command runs", async () => {
    const view = await withThree();
    // The fake answers at once: the flags are what a command in flight sets.
    view.removalBusy = true;
    expect(await view.deleteSelection()).toBe(false);
    view.removalBusy = false;
    view.clusterBusy = true;
    expect(await view.deleteSelection()).toBe(false);
    view.clusterBusy = false;
    expect(deleteCalls).toHaveLength(0);
    view.destroy();
  });

  it("keeps the images that could not be moved selected and counts them by reason", async () => {
    const view = await withThree();
    cannotMove.set(3, "file_in_use");
    cannotMove.set(4, "file_in_use");
    await view.deleteSelection();
    await settle();

    expect(view.deleteOutcome).toMatchObject({
      requested: 3,
      moved: 1,
      failed: [{ code: "file_in_use", count: 2 }],
      error: null,
    });
    // 2 (the anchor) went to the bin; 3 and 4 stay selected, in the library, untouched.
    expect(ids(view)).toEqual([3, 4]);
    expect(view.hasSelection).toBe(true);
    expect(view.isMultiple).toBe(true);
    expect(view.total).toBe(99);
    expect(view.pages.get(2)?.id).toBe(3);
    expect(view.viewer.open).toBe(false);
    view.destroy();
  });

  it("groups several reasons, in the order they came", async () => {
    const view = await withThree();
    cannotMove.set(2, "file_not_found");
    cannotMove.set(3, "permission_denied");
    cannotMove.set(4, "file_not_found");
    expect(await view.deleteSelection()).toBe(false);
    await settle();
    expect(view.deleteOutcome?.failed).toEqual([
      { code: "file_not_found", count: 2 },
      { code: "permission_denied", count: 1 },
    ]);
    // Nothing moved: the selection is exactly as it was.
    expect(ids(view)).toEqual([2, 3, 4]);
    expect(view.selectedIndex).toBe(2);
    expect(view.total).toBe(100);
    view.destroy();
  });

  it("goes down to one image: the one left is a plain selection again", async () => {
    const view = await withThree();
    cannotMove.set(4, "trash_failed");
    await view.deleteSelection();
    await settle();
    expect(ids(view)).toEqual([4]);
    expect(view.isMultiple).toBe(false);
    expect(view.selectedRecord?.id).toBe(4);
    expect(view.selectedIndex).toBe(2);
    expect(view.previewTarget).toBe(4);
    view.destroy();
  });

  it("keeps everything and says why when a call fails as a whole", async () => {
    const view = await withThree();
    failing.library_delete = backendError("index_database", "SQLITE raw text");
    const stats = calls("library_stats").length;

    expect(await view.deleteSelection()).toBe(false);
    await settle();

    expect(view.deleteBusy).toBe(false);
    expect(view.deleteOutcome?.error?.code).toBe("index_database");
    expect(view.deleteOutcome).toMatchObject({
      moved: 0,
      failed: [],
      stopped: false,
      notTried: 3,
    });
    expect(ids(view)).toEqual([2, 3, 4]);
    expect(view.total).toBe(100);
    // Whatever the outcome, the library is read again.
    expect(calls("library_stats").length).toBeGreaterThan(stats);
    view.destroy();
  });

  it("reads the library again after delete_cancelled, and drops the images that did go", async () => {
    const view = await withThree();
    // The reset began after the first file: 2 is in the bin, the call fails as a whole.
    failCall = { index: 0, code: "delete_cancelled", movedBefore: 1 };

    expect(await view.deleteSelection()).toBe(false);
    await settle();

    expect(view.deleteOutcome?.error?.code).toBe("delete_cancelled");
    expect(view.deleteOutcome?.moved).toBe(0);
    // The files that moved are not in the library any more: the selection is checked against it.
    expect(view.total).toBe(99);
    expect(ids(view)).toEqual([3, 4]);
    expect(view.pages.get(2)?.id).toBe(3);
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
    expect(await view.deleteSelection()).toBe(true);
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
    expect(await view.deleteSelection()).toBe(true);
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
    holding.add("library_delete");
    const done = view.deleteSelection();
    view.toggle(7);
    expect(ids(view)).toEqual([2, 3, 4, 7]);
    release("library_delete");
    expect(await done).toBe(true);
    await settle();

    expect(ids(view)).toEqual([7]);
    expect(view.isMultiple).toBe(false);
    expect(view.selectedRecord?.id).toBe(7);
    expect(view.selectedIndex).toBe(4);
    view.destroy();
  });

  it("forgets nothing on the next action on the selection, only on Dismiss or the next move", async () => {
    const view = await withThree();
    cannotMove.set(3, "file_in_use");
    await view.deleteSelection();
    await settle();
    const outcome = view.deleteOutcome;
    expect(outcome?.failed).toEqual([{ code: "file_in_use", count: 1 }]);

    // Looking at the image that stayed does not make the reason disappear.
    view.select(1);
    view.setSort("dateTaken");
    expect(view.deleteOutcome).toBe(outcome);

    view.dismissDeleteNotice();
    expect(view.deleteOutcome).toBeNull();

    view.pages.setWindow(0, 20);
    await settle();
    view.select(0);
    await view.deleteSelection();
    await settle();
    expect(view.deleteOutcome?.moved).toBe(1);
    view.destroy();
  });

  it("leaves the Undo of an earlier removal as it was", async () => {
    const view = await opened();
    view.select(0);
    view.selectRange(1);
    await settle();
    await view.removeSelection();
    await settle();
    expect(view.lastRemoval).toEqual({ removalId: 1, count: 2 });

    view.select(3);
    await view.deleteSelection();
    await settle();
    expect(view.lastRemoval).toEqual({ removalId: 1, count: 2 });
    expect(view.total).toBe(97);

    expect(await view.undoRemoval()).toBe(true);
    await settle();
    expect(view.lastUndo).toEqual({ restored: 2 });
    expect(view.total).toBe(99);
    view.destroy();
  });

  it("tells how many an Undo restores when some of the removed images were deleted since", async () => {
    const view = await opened();
    view.select(0);
    view.selectRange(1);
    await settle();
    await view.removeSelection();
    await settle();
    // What the backend does when a removed file went to the bin by other means: it counts only
    // what it still finds, and that is not an error.
    purged.add(1);

    expect(await view.undoRemoval()).toBe(true);
    await settle();
    expect(view.lastUndo).toEqual({ restored: 1 });
    expect(view.removalFailure).toBeNull();
    expect(view.lastRemoval).toBeNull();
    view.destroy();
  });
});

describe("a selection of more images than one call takes", () => {
  it("counts the calls it takes", async () => {
    all = 25_000;
    const view = await opened();
    expect(view.deleteSteps).toBe(0);
    view.select(0);
    expect(view.deleteSteps).toBe(1);
    view.selectAll();
    await vi.advanceTimersByTimeAsync(10);
    expect(view.selection.count).toBe(25_000);
    expect(view.deleteSteps).toBe(3);
    view.destroy();
  });

  it("splits the ids in calls of at most 10 000, one after the other", async () => {
    all = 25_000;
    const view = await opened();
    view.selectAll();
    await vi.advanceTimersByTimeAsync(10);
    expect(view.selection.count).toBe(25_000);

    holding.add("library_delete");
    const done = view.deleteSelection();
    await settle();
    // The first call is in flight and nothing else is started.
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0]).toHaveLength(MAX_DELETED_IMAGES);
    expect(view.deleteProgress).toEqual({ done: 0, total: 25_000 });

    release("library_delete");
    await settle();
    expect(deleteCalls).toHaveLength(2);
    expect(view.deleteProgress).toEqual({ done: 10_000, total: 25_000 });
    // What the first call moved already left the selection.
    expect(view.selection.count).toBe(15_000);
    expect(view.total).toBe(15_000);

    release("library_delete");
    await settle();
    expect(deleteCalls).toHaveLength(3);
    expect(deleteCalls[2]).toHaveLength(5000);
    release("library_delete");
    expect(await done).toBe(true);
    await settle();

    // Every id went exactly once.
    const sent = deleteCalls.flat();
    expect(sent).toHaveLength(25_000);
    expect(new Set(sent).size).toBe(25_000);
    expect(view.deleteOutcome).toEqual({
      requested: 25_000,
      moved: 25_000,
      failed: [],
      error: null,
      stopped: false,
      notTried: 0,
    });
    expect(view.selection.count).toBe(0);
    expect(view.hasSelection).toBe(false);
    expect(view.total).toBe(0);
    expect(view.deleteProgress).toBeNull();
    view.destroy();
  });

  it("adds up the failures of every call", async () => {
    all = 12_000;
    const view = await opened();
    cannotMove.set(5, "file_in_use");
    cannotMove.set(11_000, "file_in_use");
    cannotMove.set(11_001, "trash_failed");
    view.selectAll();
    await vi.advanceTimersByTimeAsync(10);

    expect(await view.deleteSelection()).toBe(true);
    await settle();

    expect(view.deleteOutcome).toMatchObject({
      requested: 12_000,
      moved: 11_997,
      failed: [
        { code: "file_in_use", count: 2 },
        { code: "trash_failed", count: 1 },
      ],
      error: null,
    });
    expect(ids(view)).toEqual([5, 11_000, 11_001]);
    view.destroy();
  });

  it("ends the run when a call fails as a whole, and keeps what the earlier calls moved", async () => {
    all = 25_000;
    const view = await opened();
    failCall = { index: 1, code: "index_database", movedBefore: 0 };
    view.selectAll();
    await vi.advanceTimersByTimeAsync(10);

    expect(await view.deleteSelection()).toBe(true);
    await settle();

    expect(deleteCalls).toHaveLength(2);
    expect(view.deleteOutcome).toMatchObject({
      requested: 25_000,
      moved: 10_000,
      error: { code: "index_database" },
      stopped: false,
      // The call that failed and the one that was never sent.
      notTried: 15_000,
    });
    expect(view.selection.count).toBe(15_000);
    expect(view.total).toBe(15_000);
    expect(view.deleteBusy).toBe(false);
    view.destroy();
  });

  it("stops after the call in progress when asked", async () => {
    all = 25_000;
    const view = await opened();
    view.selectAll();
    await vi.advanceTimersByTimeAsync(10);

    holding.add("library_delete");
    const done = view.deleteSelection();
    await settle();
    view.stopDeleting();
    release("library_delete");
    expect(await done).toBe(true);
    await settle();

    expect(deleteCalls).toHaveLength(1);
    expect(view.deleteOutcome).toMatchObject({
      moved: 10_000,
      stopped: true,
      notTried: 15_000,
      error: null,
    });
    expect(view.selection.count).toBe(15_000);
    expect(view.deleteBusy).toBe(false);

    // The next run starts again from what is selected.
    holding.delete("library_delete");
    expect(await view.deleteSelection()).toBe(true);
    await settle();
    expect(deleteCalls).toHaveLength(3);
    expect(view.deleteOutcome).toMatchObject({ moved: 15_000, stopped: false });
    view.destroy();
  });

  it("ignores a stop when nothing runs", async () => {
    all = 25_000;
    const view = await opened();
    view.stopDeleting();
    view.selectAll();
    await vi.advanceTimersByTimeAsync(10);
    expect(await view.deleteSelection()).toBe(true);
    expect(deleteCalls).toHaveLength(3);
    view.destroy();
  });
});

describe("moving the image of the full screen view to the Recycle Bin", () => {
  /** The viewer open on the image at `index` (the window around it loaded). */
  async function viewing(index: number) {
    const view = await opened();
    view.pages.setWindow(Math.max(0, index - 10), Math.min(all, index + 10));
    await settle();
    view.viewer.openAt(index);
    await settle();
    expect(view.viewer.open).toBe(true);
    expect(view.selectedRecord?.id).toBe(index);
    return view;
  }

  it("moves on to the next image, which is selected, without ever closing the view", async () => {
    const view = await viewing(6);
    const seen: boolean[] = [];
    const stop = $effect.root(() => {
      $effect(() => {
        seen.push(view.viewer.open);
      });
    });

    expect(await view.deleteViewedImage(6)).toBe(true);
    await settle();
    stop();

    expect(deleteCalls).toEqual([[6]]);
    expect(seen.every(Boolean)).toBe(true);
    expect(view.viewer.open).toBe(true);
    expect(ids(view)).toEqual([7]);
    expect(view.selectedRecord?.id).toBe(7);
    expect(view.selectedIndex).toBe(6);
    expect(view.viewer.position).toBe(7);
    expect(view.total).toBe(99);
    expect(view.pages.get(6)?.id).toBe(7);
    // The preview follows the image now shown.
    expect(view.previewTarget).toBe(7);
    expect(view.deleteOutcome).toMatchObject({ requested: 1, moved: 1 });
    expect(view.viewerDeleteOutcome).toBe(view.deleteOutcome);
    expect(view.lastRemoval).toBeNull();
    view.destroy();
  });

  it("shows the previous image when the one deleted was the last of the library", async () => {
    const view = await viewing(99);
    expect(view.viewer.hasNext).toBe(false);

    expect(await view.deleteViewedImage(99)).toBe(true);
    await settle();

    expect(view.viewer.open).toBe(true);
    expect(ids(view)).toEqual([98]);
    expect(view.selectedRecord?.id).toBe(98);
    expect(view.selectedIndex).toBe(98);
    expect(view.viewer.position).toBe(99);
    expect(view.viewer.total).toBe(99);
    expect(view.viewer.hasNext).toBe(false);
    view.destroy();
  });

  it("closes the view and empties the selection when no image is left", async () => {
    all = 1;
    const view = await viewing(0);

    expect(await view.deleteViewedImage(0)).toBe(true);
    await settle();

    expect(view.viewer.open).toBe(false);
    expect(view.hasSelection).toBe(false);
    expect(view.selection.count).toBe(0);
    expect(view.total).toBe(0);
    expect(view.deleteOutcome).toMatchObject({ moved: 1 });
    view.destroy();
  });

  it("closes the view, as a panel would, when no fresh page tells where the neighbour is", async () => {
    const view = await viewing(6);
    // The grid scrolled away and the library was read again: the pages around image 6 are
    // outdated, so the neighbour cannot be told for sure.
    view.pages.setWindow(60, 80);
    await settle();
    view.pages.invalidate();
    await settle();
    expect(view.pages.getFresh(7)).toBeUndefined();
    expect(view.viewedImageId).toBe(6);

    expect(await view.deleteViewedImage(6)).toBe(true);
    await settle();

    expect(deleteCalls).toEqual([[6]]);
    expect(view.viewer.open).toBe(false);
    expect(view.hasSelection).toBe(false);
    expect(view.total).toBe(99);
    view.destroy();
  });

  it("keeps the view on the same image, the selection and the order when the file cannot be moved", async () => {
    cannotMove.set(6, "file_in_use");
    const view = await viewing(6);

    expect(await view.deleteViewedImage(6)).toBe(false);
    await settle();

    expect(deleteCalls).toEqual([[6]]);
    expect(view.viewer.open).toBe(true);
    expect(ids(view)).toEqual([6]);
    expect(view.selectedRecord?.id).toBe(6);
    expect(view.selectedIndex).toBe(6);
    expect(view.total).toBe(100);
    expect(view.deleteOutcome).toMatchObject({
      moved: 0,
      failed: [{ code: "file_in_use", count: 1 }],
    });
    expect(view.viewerDeleteOutcome).toBe(view.deleteOutcome);
    expect(view.deleteBusy).toBe(false);
    view.destroy();
  });

  it("keeps the view on the same image when the call fails as a whole", async () => {
    failing.library_delete = backendError("delete_cancelled", "raw");
    const view = await viewing(6);

    expect(await view.deleteViewedImage(6)).toBe(false);
    await settle();

    expect(view.viewer.open).toBe(true);
    expect(ids(view)).toEqual([6]);
    expect(view.deleteOutcome?.error).toMatchObject({
      code: "delete_cancelled",
    });
    expect(view.viewerDeleteOutcome).toBe(view.deleteOutcome);
    view.destroy();
  });

  it("tells about the outcome only on the image it is about: moving on hides it, the notice of the screen stays", async () => {
    cannotMove.set(6, "file_not_found");
    const view = await viewing(6);
    await view.deleteViewedImage(6);
    await settle();
    expect(view.viewerDeleteOutcome).not.toBeNull();

    view.viewer.next();
    await settle();

    expect(view.viewerDeleteOutcome).toBeNull();
    expect(view.deleteOutcome).not.toBeNull();
    view.destroy();
  });

  it("does not show in the view what a deletion from the panel did", async () => {
    const view = await withThree();
    await view.deleteSelection();
    await settle();
    view.viewer.openAt(10);
    await settle();

    expect(view.deleteOutcome).not.toBeNull();
    expect(view.viewerDeleteOutcome).toBeNull();
    view.destroy();
  });

  it("is forgotten on dismiss and replaced by the next deletion", async () => {
    const view = await viewing(6);
    await view.deleteViewedImage(6);
    await settle();
    expect(view.viewerDeleteOutcome).not.toBeNull();
    view.dismissDeleteNotice();
    expect(view.viewerDeleteOutcome).toBeNull();

    await view.deleteViewedImage(7);
    await settle();
    expect(view.viewerDeleteOutcome).toMatchObject({ requested: 1, moved: 1 });
    expect(deleteCalls).toEqual([[6], [7]]);
    expect(view.selectedRecord?.id).toBe(8);
    view.destroy();
  });

  it("never moves anything but the image shown: another id, no view, several images selected", async () => {
    const view = await viewing(6);
    expect(view.viewedImageId).toBe(6);
    expect(await view.deleteViewedImage(7)).toBe(false);
    expect(await view.deleteViewedImage(-1)).toBe(false);

    view.viewer.close();
    expect(view.viewedImageId).toBeNull();
    expect(await view.deleteViewedImage(6)).toBe(false);
    view.destroy();

    const several = await withThree();
    several.viewer.openAt(3);
    await settle();
    several.selectRange(5);
    await settle();
    expect(several.selection.count).toBeGreaterThan(1);
    expect(several.viewedImageId).toBeNull();
    expect(await several.deleteViewedImage(3)).toBe(false);
    expect(deleteCalls).toHaveLength(0);
    several.destroy();
  });

  it("does nothing while another command runs, and blocks the others while it runs", async () => {
    const view = await viewing(6);
    holding.add("library_delete");
    const first = view.deleteViewedImage(6);
    expect(view.deleteBusy).toBe(true);
    expect(view.commandBusy).toBe(true);
    expect(await view.deleteViewedImage(6)).toBe(false);
    expect(await view.deleteSelection()).toBe(false);
    expect(await view.removeSelection()).toBe(false);
    expect(await view.createCluster()).toBe(false);
    release("library_delete");
    expect(await first).toBe(true);
    await settle();

    expect(deleteCalls).toEqual([[6]]);
    expect(calls("library_remove")).toHaveLength(0);
    expect(view.selectedRecord?.id).toBe(7);
    view.destroy();
  });

  it("is refused while a removal runs", async () => {
    const view = await viewing(6);
    const removing = view.removeSelection();
    expect(await view.deleteViewedImage(6)).toBe(false);
    await removing;
    expect(deleteCalls).toHaveLength(0);
    view.destroy();
  });

  it("follows the viewer when it moved on during the call: the image shown stays the one selected", async () => {
    const view = await viewing(6);
    holding.add("library_delete");
    const deleting = view.deleteViewedImage(6);
    // The view is modal on screen, but the state must hold whatever calls it meanwhile.
    view.viewer.next();
    expect(view.selectedRecord?.id).toBe(7);
    release("library_delete");
    expect(await deleting).toBe(true);
    await settle();

    expect(view.viewer.open).toBe(true);
    expect(ids(view)).toEqual([7]);
    expect(view.selectedRecord?.id).toBe(7);
    expect(view.selectedIndex).toBe(6);
    view.destroy();
  });

  it("is not changed by a range read asked before it", async () => {
    const view = await viewing(6);
    holding.add("library_ids");
    // A range that is not loaded: read by the backend, the answer held back.
    view.selectRange(60);
    holding.delete("library_ids");

    expect(await view.deleteViewedImage(6)).toBe(true);
    await settle();
    release("library_ids");
    await settle();

    expect(ids(view)).toEqual([7]);
    expect(view.viewer.open).toBe(true);
    view.destroy();
  });

  it("is not changed by a position lookup of the deleted image that was asked before", async () => {
    const view = await viewing(6);
    // A refresh asks where image 6 is: the answer (6) is held back.
    view.pages.setWindow(60, 80);
    await settle();
    holding.add("library_position");
    void view.refreshStats(true);
    await settle();
    view.pages.setWindow(0, 20);
    await settle();
    holding.delete("library_position");

    expect(await view.deleteViewedImage(6)).toBe(true);
    await settle();
    release("library_position");
    await settle();

    expect(ids(view)).toEqual([7]);
    expect(view.selectedRecord?.id).toBe(7);
    expect(view.selectedIndex).toBe(6);
    expect(view.viewer.open).toBe(true);
    view.destroy();
  });

  it("does not mark the selection as a cluster when the image it moves on to is only part of one", async () => {
    clustered.set(7, 5);
    clustered.set(8, 5);
    const view = await viewing(6);
    expect(view.selectionCluster).toBeNull();

    expect(await view.deleteViewedImage(6)).toBe(true);
    await settle();

    expect(view.selectedRecord?.id).toBe(7);
    // Image 7 is one of the two images of cluster 5: not the whole cluster.
    expect(view.selectionCluster).toBeNull();
  });

  it("marks the selection as a cluster when the image it moves on to is all of one", async () => {
    clustered.set(7, 5);
    const view = await viewing(6);

    expect(await view.deleteViewedImage(6)).toBe(true);
    await settle();

    expect(view.selectedRecord?.id).toBe(7);
    expect(view.selectionCluster).toMatchObject({ id: 5, size: 1 });
    view.destroy();
  });

  it("shows the right position at once, before the library is read again", async () => {
    const view = await viewing(6);
    holding.add("library_stats");
    const deleting = view.deleteViewedImage(6);
    await settle();
    // The files moved, the count is still the old one: the next image is already at 7 of 100.
    expect(view.total).toBe(100);
    expect(view.selectedRecord?.id).toBe(7);
    expect(view.selectedIndex).toBe(6);
    expect(view.viewer.position).toBe(7);
    expect(view.viewer.open).toBe(true);

    release("library_stats");
    expect(await deleting).toBe(true);
    await settle();
    expect(view.selectedIndex).toBe(6);
    expect(view.viewer.position).toBe(7);
    expect(view.total).toBe(99);
    view.destroy();
  });

  it("does not show the outcome again when the view comes back to the image it was about", async () => {
    cannotMove.set(6, "file_not_found");
    const view = await viewing(6);
    await view.deleteViewedImage(6);
    await settle();
    expect(view.viewerDeleteOutcome).not.toBeNull();

    view.viewer.next();
    await settle();
    view.viewer.previous();
    await settle();

    expect(view.selectedRecord?.id).toBe(6);
    expect(view.viewerDeleteOutcome).toBeNull();
    // The screen's notice is unchanged.
    expect(view.deleteOutcome).toMatchObject({ moved: 0 });
    view.destroy();
  });

  it("leaves the Undo of an earlier removal as it was", async () => {
    const view = await viewing(6);
    view.select(2);
    await view.removeSelection();
    await settle();
    const removal = view.lastRemoval;
    expect(removal).not.toBeNull();
    view.viewer.openAt(8);
    await settle();

    await view.deleteViewedImage(8);
    await settle();

    expect(view.lastRemoval).toEqual(removal);
    view.destroy();
  });
});
