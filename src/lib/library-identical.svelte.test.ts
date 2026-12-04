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
 * The identical copies of the selected image, as the view wires them, against a small fake of the
 * backend: images 0 to 29 by path; the content of the first ten is shared in pairs (0 and 5, 1
 * and 6, ...), every other image is alone. Images a test hides (removed or deleted) leave every
 * read, and `hashesReady` says whether the scan has filled the hashes yet.
 */
const ALL = 30;
let hidden = new Set<number>();
let removals = new Map<number, number[]>();
let nextRemoval = 1;
let hashesReady = true;
let identicalFailure: unknown = null;
let bus: ReturnType<typeof routeEvents>;

const contentOf = (id: number) => (id < 10 ? id % 5 : 1000 + id);
const pathOf = (id: number) => `C:\\photos\\2024\\img-${id}.jpg`;
const visible = () =>
  Array.from({ length: ALL }, (_, i) => i).filter((id) => !hidden.has(id));
const calls = (command: string) =>
  invokeMock.mock.calls.filter(([c]) => c === command);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  bus = routeEvents(listenMock);
  hidden = new Set();
  removals = new Map();
  nextRemoval = 1;
  hashesReady = true;
  identicalFailure = null;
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
        .map((id) => imageRecord(id));
    },
    library_get: (args) => {
      const { id } = args as { id: number };
      return visible().includes(id) ? imageRecord(id) : null;
    },
    library_position: (args) => {
      const index = visible().indexOf((args as { id: number }).id);
      return index < 0 ? null : index;
    },
    library_identical: (args) => {
      if (identicalFailure) throw identicalFailure;
      const { id } = args as { id: number };
      if (!hashesReady || !visible().includes(id)) return [];
      return visible()
        .filter((other) => other !== id && contentOf(other) === contentOf(id))
        .map((other) => ({ id: other, path: pathOf(other) }));
    },
    library_remove: (args) => {
      const { ids } = args as { ids: number[] };
      const removalId = nextRemoval++;
      removals.set(removalId, ids);
      for (const id of ids) hidden.add(id);
      return { removalId, removed: ids.length };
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
  });
});
afterEach(() => vi.useRealTimers());

const settle = () => vi.advanceTimersByTimeAsync(0);

async function openView(): Promise<LibraryView> {
  const view = new LibraryView({
    pages: { pageSize: 30 },
    preview: { debounceMs: 0 },
    identical: { debounceMs: 0 },
  });
  await view.open();
  view.pages.setWindow(0, ALL - 1);
  await settle();
  return view;
}

/** What the screen does: its effect keeps the section pointed at the selected image. */
async function look(view: LibraryView): Promise<void> {
  view.identical.follow(view.identicalTarget);
  await settle();
}

async function selectId(view: LibraryView, id: number): Promise<void> {
  view.select(visible().indexOf(id));
  await look(view);
}

const shownIds = (view: LibraryView): number[] =>
  view.identical.state.kind === "ready"
    ? view.identical.state.images.map((image) => image.id)
    : [];

describe("what is looked at", () => {
  it("is the single selected image, and nothing for no image or several", async () => {
    const view = await openView();
    expect(view.identicalTarget).toBeNull();

    await selectId(view, 0);
    expect(view.identicalTarget).toBe(0);
    expect(view.identical.state).toEqual({
      kind: "ready",
      images: [{ id: 5, path: pathOf(5) }],
    });

    // Two images: a summary, no copies of either.
    view.toggle(visible().indexOf(5));
    await look(view);
    expect(view.isMultiple).toBe(true);
    expect(view.identicalTarget).toBeNull();
    expect(view.identical.state).toEqual({ kind: "idle" });

    view.clearSelection();
    await look(view);
    expect(view.identical.state).toEqual({ kind: "idle" });
    view.destroy();
  });

  it("is nothing while the record of a selected position is not loaded", async () => {
    const view = new LibraryView({ identical: { debounceMs: 0 } });
    await view.open();
    // No page was asked for: the selection is only a position.
    view.select(3);
    expect(view.hasSelection).toBe(true);
    expect(view.identicalTarget).toBeNull();
    view.destroy();
  });

  it("gives an image without copies an empty list", async () => {
    const view = await openView();
    await selectId(view, 20);
    expect(view.identical.state).toEqual({ kind: "ready", images: [] });
    view.destroy();
  });

  it("follows the selection from image to image", async () => {
    const view = await openView();
    await selectId(view, 1);
    expect(shownIds(view)).toEqual([6]);
    await selectId(view, 6);
    expect(shownIds(view)).toEqual([1]);
    expect(calls("library_identical").map(([, args]) => args)).toEqual([
      { id: 1 },
      { id: 6 },
    ]);
    view.destroy();
  });
});

describe("when the library is read again", () => {
  it("shows the copies once the scan has filled the hashes", async () => {
    hashesReady = false;
    const view = await openView();
    await selectId(view, 0);
    expect(view.identical.state).toEqual({ kind: "ready", images: [] });

    hashesReady = true;
    bus.emit("scan://finished", {
      found: ALL,
      new: 0,
      updated: 0,
      unchanged: ALL,
      removed: 0,
      failed: 0,
      cancelled: false,
      thumbnailsWritten: 0,
      warnings: [],
    });
    await settle();
    expect(shownIds(view)).toEqual([5]);
    view.destroy();
  });

  it("drops a copy that vanished and keeps the list when nothing changed", async () => {
    const view = await openView();
    await selectId(view, 0);
    const before = view.identical.state;

    // Nothing changed: the same answer keeps the same state object (no redraw).
    await view.refreshStats(true);
    await settle();
    expect(view.identical.state).toBe(before);

    hidden.add(5);
    await view.refreshStats(true);
    await settle();
    expect(view.identical.state).toEqual({ kind: "ready", images: [] });
    view.destroy();
  });

  it("does not ask for a count that did not change, unless forced", async () => {
    const view = await openView();
    await selectId(view, 0);
    const asked = calls("library_identical").length;
    await view.refreshStats(false);
    await settle();
    expect(calls("library_identical")).toHaveLength(asked);
    await view.refreshStats(true);
    await settle();
    expect(calls("library_identical")).toHaveLength(asked + 1);
    view.destroy();
  });

  it("keeps showing the previous list while the new answer is on its way", async () => {
    const view = await openView();
    await selectId(view, 0);
    let release: () => void = () => undefined;
    invokeMock.mockImplementation(async (command: string) => {
      if (command === "library_stats") {
        return { total: ALL, failed: 0, hashed: ALL };
      }
      if (command === "library_identical") {
        await new Promise<void>((resolve) => (release = resolve));
        return [];
      }
      throw new Error(`unexpected command: ${command}`);
    });
    await view.refreshStats(true);
    await settle();
    expect(shownIds(view)).toEqual([5]);
    release();
    await settle();
    expect(shownIds(view)).toEqual([]);
    view.destroy();
  });
});

describe("after a removal, an Undo or a deletion", () => {
  it("shows a removed copy no more, and the Undo brings it back", async () => {
    const view = await openView();
    await selectId(view, 0);
    expect(await view.removeSelection()).toBe(true);
    await look(view);
    expect(view.identical.state).toEqual({ kind: "idle" });

    await selectId(view, 5);
    expect(view.identical.state).toEqual({ kind: "ready", images: [] });

    expect(await view.undoRemoval()).toBe(true);
    await settle();
    // The restored image is not selected, but it is a copy of the one that is.
    expect(view.identicalTarget).toBe(5);
    expect(shownIds(view)).toEqual([0]);
    view.destroy();
  });

  it("shows a copy that went to the Recycle Bin no more", async () => {
    const view = await openView();
    await selectId(view, 0);
    expect(await view.deleteSelection()).toBe(true);
    await look(view);

    await selectId(view, 5);
    expect(view.identical.state).toEqual({ kind: "ready", images: [] });
    view.destroy();
  });
});

describe("answers that come late, and failures", () => {
  it("ignores the answer for an image the user left", async () => {
    const answers = new Map<number, (images: unknown[]) => void>();
    const view = await openView();
    invokeMock.mockImplementation(async (command: string, args?: unknown) => {
      if (command !== "library_identical") {
        throw new Error(`unexpected command: ${command}`);
      }
      const { id } = args as { id: number };
      return new Promise((resolve) => answers.set(id, resolve));
    });

    await selectId(view, 0);
    await selectId(view, 1);
    expect(view.identical.state).toEqual({ kind: "loading" });

    // The first image answers last: its answer must not show for the second.
    answers.get(1)?.([{ id: 6, path: pathOf(6) }]);
    await settle();
    answers.get(0)?.([{ id: 5, path: pathOf(5) }]);
    await settle();
    expect(shownIds(view)).toEqual([6]);
    view.destroy();
  });

  it("ignores the answer of an older request once a refresh asked again", async () => {
    const view = await openView();
    await selectId(view, 0);
    const answers: ((images: unknown[]) => void)[] = [];
    const backend = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(
      (command: string, args?: Record<string, unknown>) =>
        command === "library_identical"
          ? new Promise((resolve) => answers.push(resolve))
          : backend(command, args),
    );
    await view.refreshStats(true);
    await view.refreshStats(true);
    await settle();
    expect(answers).toHaveLength(2);

    // The newer read (after the change) answers first, the older one late: it must not win.
    answers[1]([]);
    await settle();
    answers[0]([{ id: 5, path: pathOf(5) }]);
    await settle();
    expect(shownIds(view)).toEqual([]);
    view.destroy();
  });

  it("shows nothing for a failure, keeps the code, and recovers at the next read", async () => {
    const view = await openView();
    identicalFailure = backendError("index_database", "disk on fire");
    await selectId(view, 0);
    expect(view.identical.state).toEqual({
      kind: "error",
      error: { code: "index_database", message: "disk on fire" },
    });

    identicalFailure = null;
    await view.refreshStats(true);
    await settle();
    expect(shownIds(view)).toEqual([5]);
    view.destroy();
  });

  it("stops everything when the screen goes away", async () => {
    const view = await openView();
    await selectId(view, 0);
    view.destroy();
    expect(view.identical.state).toEqual({ kind: "idle" });
    expect(view.identical.target).toBeNull();
  });
});
