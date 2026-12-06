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
import {
  MAX_IDS_PAGE,
  MAX_TRANSFERRED_IMAGES,
  type PlannedImage,
  type TransferResult,
} from "./library";
import { LibraryView } from "./library-view.svelte";

/**
 * Sending images to the destination, against a small fake of the backend: images 0 to
 * `all - 1` by path, each with a target `E:\sorted\img-<id>.jpg`. The ones a test says have another
 * file at their place conflict, the ones said to be there already are, the ones said to be
 * impossible fail; a move hides the images whose original went to the bin from every read.
 */
let all = 100;
/** The ids that left the library (moved to the Recycle Bin). */
let hidden = new Set<number>();
/** Images whose target holds another file. */
let conflicting = new Set<number>();
/** Images whose very same file is at the target. */
let there = new Set<number>();
/** Images that cannot be sent, with the code the plan gives. */
let impossible = new Map<number, string>();
/** Images that fail when sent (the plan says nothing), with the code. */
let failsToSend = new Map<number, string>();
/** Moves whose original cannot go to the bin, with the code. */
let sourceErrors = new Map<number, string>();
/** Images with no date taken. */
let undated = new Set<number>();
/** Images whose reply is `cancelled` (a session reset began). */
let cancelledIds = new Set<number>();
/** The arguments of every call, by command. */
let planCalls: { ids: number[]; operation: string }[] = [];
let transferCalls: {
  ids: number[];
  operation: string;
  conflictChoices: Record<string, string>;
}[] = [];
/** The calls in flight at once (never more than one). */
let inFlight = 0;
let maxInFlight = 0;
/** The answers the test holds back, by command. */
let held: Record<string, (() => void)[]> = {};
let holding = new Set<string>();
/** What a command fails with, by command. */
let failing: Record<string, unknown> = {};
/** The call (0-based) of `library_transfer` that fails as a whole. */
let failCall: { index: number; code: string } | null = null;

const sizeOf = (id: number) => 1000 + id;
const targetOf = (id: number) => `E:\\sorted\\img-${id}.jpg`;
const visible = () => {
  const ids: number[] = [];
  for (let id = 0; id < all; id++) if (!hidden.has(id)) ids.push(id);
  return ids;
};
const calls = (command: string) =>
  invokeMock.mock.calls.filter(([c]) => c === command);

function maybeHeld<T>(command: string, answer: () => T): T | Promise<T> {
  inFlight++;
  maxInFlight = Math.max(maxInFlight, inFlight);
  const done = <R>(value: R): R => {
    inFlight--;
    return value;
  };
  if (!holding.has(command)) {
    try {
      return done(answer());
    } catch (error) {
      inFlight--;
      throw error;
    }
  }
  return new Promise((resolve, reject) => {
    (held[command] ??= []).push(() => {
      try {
        resolve(done(answer()));
      } catch (error) {
        inFlight--;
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

function planOf(id: number): PlannedImage {
  const code = impossible.get(id);
  if (code) {
    return {
      id,
      status: "error",
      code,
      target: null,
      dateFallback: false,
    };
  }
  return {
    id,
    status: there.has(id)
      ? "alreadyThere"
      : conflicting.has(id)
        ? "conflict"
        : "ready",
    code: null,
    target: targetOf(id),
    dateFallback: undated.has(id),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  routeEvents(listenMock);
  all = 100;
  hidden = new Set();
  conflicting = new Set();
  there = new Set();
  impossible = new Map();
  failsToSend = new Map();
  sourceErrors = new Map();
  undated = new Set();
  cancelledIds = new Set();
  planCalls = [];
  transferCalls = [];
  inFlight = 0;
  maxInFlight = 0;
  held = {};
  holding = new Set();
  failing = {};
  failCall = null;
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
        .map((id) => imageRecord(id, { size: sizeOf(id) }));
    },
    library_get: (args) => {
      const { id } = args as { id: number };
      return visible().includes(id)
        ? imageRecord(id, { size: sizeOf(id) })
        : null;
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
      for (const id of ids) hidden.add(id);
      return { removalId: 1, removed: ids.length };
    },
    library_transfer_plan: (args) => {
      const { ids, operation } = args as { ids: number[]; operation: string };
      planCalls.push({ ids: [...ids], operation });
      return maybeHeld("library_transfer_plan", () => {
        if (failing.library_transfer_plan) throw failing.library_transfer_plan;
        if (ids.length === 0 || ids.length > MAX_TRANSFERRED_IMAGES) {
          throw backendError("invalid_argument");
        }
        return ids.map(planOf);
      });
    },
    library_transfer: (args) => {
      const { ids, operation, conflictChoices } = args as {
        ids: number[];
        operation: "copy" | "move";
        conflictChoices: Record<string, string>;
      };
      const index = transferCalls.length;
      transferCalls.push({ ids: [...ids], operation, conflictChoices });
      return maybeHeld("library_transfer", () => {
        if (failing.library_transfer) throw failing.library_transfer;
        if (failCall?.index === index) throw backendError(failCall.code);
        if (ids.length === 0 || ids.length > MAX_TRANSFERRED_IMAGES) {
          throw backendError("invalid_argument");
        }
        const result: TransferResult = {
          transferred: [],
          skipped: [],
          failed: [],
        };
        for (const id of ids) {
          if (cancelledIds.has(id)) {
            result.skipped.push({ id, reason: "cancelled" });
            continue;
          }
          const code = failsToSend.get(id) ?? impossible.get(id);
          if (code) {
            result.failed.push({ id, code });
            continue;
          }
          const isConflict = conflicting.has(id);
          const choice = conflictChoices[String(id)];
          if (isConflict && !choice) {
            result.skipped.push({ id, reason: "conflict" });
            continue;
          }
          if (isConflict && choice === "skip") {
            result.skipped.push({ id, reason: "skip" });
            continue;
          }
          const sourceError =
            operation === "move" ? (sourceErrors.get(id) ?? null) : null;
          result.transferred.push({
            id,
            target: isConflict ? `E:\\sorted\\img-${id} (1).jpg` : targetOf(id),
            existing: there.has(id),
            sourceError,
          });
          if (operation === "move" && sourceError === null) hidden.add(id);
        }
        return result;
      });
    },
    cluster_create: () => ({ id: 1, name: null, size: 2 }),
  });
});
afterEach(() => vi.useRealTimers());

const settle = () => vi.advanceTimersByTimeAsync(0);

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

/** A view with images 2, 3 and 4 selected (a range from 2 to 4). */
async function withThree(
  options: ConstructorParameters<typeof LibraryView>[0] = {},
) {
  const view = await opened(options);
  view.select(2);
  view.selectRange(4);
  await settle();
  expect(ids(view)).toEqual([2, 3, 4]);
  return view;
}

const ids = (view: LibraryView) =>
  [...view.selection.ids()].sort((a, b) => a - b);

/** A plan read for the three selected images. */
async function planned(view: LibraryView) {
  expect(await view.planTransfer()).toBe(true);
  expect(view.transferPlan?.state).toBe("ready");
}

describe("reading the plan", () => {
  it("copies the selection, asks for the plan in one call and writes nothing", async () => {
    const view = await withThree();
    undated.add(3);
    conflicting.add(4);

    const done = view.planTransfer();
    expect(view.transferPlan).toMatchObject({
      state: "loading",
      operation: "copy",
      checked: 0,
    });
    expect(await done).toBe(true);

    expect(planCalls).toHaveLength(1);
    expect([...planCalls[0]!.ids].sort()).toEqual([2, 3, 4]);
    expect(planCalls[0]!.operation).toBe("copy");
    const plan = view.transferPlan!;
    expect(plan).toMatchObject({ state: "ready", checked: 3, error: null });
    expect(plan.summary).toMatchObject({
      ready: 2,
      conflicts: 1,
      alreadyThere: 0,
      dateFallback: 1,
    });
    expect(plan.summary.example).toBe(targetOf(2));
    expect(plan.summary.listed).toEqual([{ id: 4, target: targetOf(4) }]);
    // Reading the plan is not a command: nothing is sent, nothing is busy.
    expect(transferCalls).toHaveLength(0);
    expect(view.transferBusy).toBe(false);
    expect(view.commandBusy).toBe(false);
    expect(view.transferActionable).toBe(2);
    view.destroy();
  });

  it("plans the operation chosen, copy unless the move was chosen", async () => {
    const view = await withThree();
    expect(view.transferOperation).toBe("copy");
    view.setTransferOperation("move");
    expect(view.transferOperation).toBe("move");
    await view.planTransfer();
    expect(planCalls[0]!.operation).toBe("move");
    expect(view.transferPlan?.operation).toBe("move");
    // Anything but the two operations is ignored.
    view.setTransferOperation("delete" as never);
    expect(view.transferOperation).toBe("move");
    view.destroy();
  });

  it("counts the images that cannot be sent by code and the ones already there", async () => {
    const view = await withThree();
    impossible.set(2, "file_in_use");
    there.add(3);
    await view.planTransfer();

    const { summary } = view.transferPlan!;
    expect(summary.errors).toEqual([{ code: "file_in_use", count: 1 }]);
    expect(summary.alreadyThere).toBe(1);
    expect(summary.sendIds.sort()).toEqual([3, 4]);
    view.destroy();
  });

  it("asks in calls of at most the maximum, one after the other", async () => {
    all = 2500;
    const view = await opened();
    view.select(0);
    view.selectAll();
    await settle();
    expect(view.selection.count).toBe(2500);
    expect(view.transferSteps).toBe(3);

    holding.add("library_transfer_plan");
    const done = view.planTransfer();
    await settle();
    expect(planCalls.map((c) => c.ids.length)).toEqual([1000]);
    expect(view.transferPlan).toMatchObject({ state: "loading", checked: 0 });
    release("library_transfer_plan");
    await settle();
    expect(planCalls.map((c) => c.ids.length)).toEqual([1000, 1000]);
    expect(view.transferPlan).toMatchObject({
      state: "loading",
      checked: 1000,
    });
    holding.clear();
    release("library_transfer_plan");
    expect(await done).toBe(true);

    expect(planCalls.map((c) => c.ids.length)).toEqual([1000, 1000, 500]);
    expect(maxInFlight).toBe(1);
    expect(view.transferPlan).toMatchObject({ state: "ready", checked: 2500 });
    expect(view.transferPlan?.summary.ready).toBe(2500);
    expect(view.transferPlan?.summary.sendIds).toHaveLength(2500);
    view.destroy();
  });

  it("fails by code when a call fails, and can be asked again", async () => {
    const view = await withThree();
    failing.library_transfer_plan = backendError("no_session", "raw text");
    expect(await view.planTransfer()).toBe(false);
    expect(view.transferPlan).toMatchObject({
      state: "failed",
      error: { code: "no_session" },
    });
    expect(view.transferActionable).toBe(0);
    // Nothing can be sent from a failed plan.
    expect(await view.transferSelection()).toBe(false);
    expect(transferCalls).toHaveLength(0);

    failing = {};
    expect(await view.planTransfer()).toBe(true);
    expect(view.transferPlan?.state).toBe("ready");
    view.destroy();
  });

  it("does not trust an answer that does not match the images asked", async () => {
    const view = await withThree();
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "library_transfer_plan") return [planOf(2)];
      return base(command, args);
    });
    expect(await view.planTransfer()).toBe(false);
    expect(view.transferPlan).toMatchObject({
      state: "failed",
      error: { code: "internal_error" },
    });
    view.destroy();
  });

  it("ignores the answer of a plan that was closed", async () => {
    const view = await withThree();
    holding.add("library_transfer_plan");
    const done = view.planTransfer();
    await settle();
    view.discardTransferPlan();
    expect(view.transferPlan).toBeNull();
    release("library_transfer_plan");
    expect(await done).toBe(false);
    expect(view.transferPlan).toBeNull();
    view.destroy();
  });

  it("ignores the answer of a plan replaced by a newer one", async () => {
    const view = await withThree();
    holding.add("library_transfer_plan");
    const first = view.planTransfer();
    await settle();
    view.select(7);
    const second = view.planTransfer();
    await settle();
    release("library_transfer_plan");
    expect(await first).toBe(false);
    expect(await second).toBe(true);
    expect(view.transferPlan?.ids).toEqual([7]);
    view.destroy();
  });

  it("plans nothing without a selection or while a command runs", async () => {
    const view = await opened();
    expect(await view.planTransfer()).toBe(false);
    expect(view.transferPlan).toBeNull();
    view.select(2);
    view.removalBusy = true;
    expect(await view.planTransfer()).toBe(false);
    view.removalBusy = false;
    view.deleteBusy = true;
    expect(await view.planTransfer()).toBe(false);
    view.deleteBusy = false;
    expect(planCalls).toHaveLength(0);
    view.destroy();
  });
});

describe("the choices for the conflicts", () => {
  it("skip everything until the user chooses, one by one or for all", async () => {
    const view = await withThree();
    conflicting = new Set([2, 3, 4]);
    await planned(view);
    expect(view.transferChoices.all).toBe("skip");
    expect(view.transferActionable).toBe(0);

    view.setTransferChoice(3, "keepBoth");
    expect(view.transferActionable).toBe(1);
    view.setAllTransferChoices("keepBoth");
    expect(view.transferActionable).toBe(3);
    // A choice for all forgets what was chosen one by one.
    view.setTransferChoice(3, "skip");
    expect(view.transferActionable).toBe(2);
    view.setAllTransferChoices("skip");
    expect(view.transferActionable).toBe(0);
    view.destroy();
  });

  it("are forgotten with the plan and ignored without a ready one", async () => {
    const view = await withThree();
    conflicting.add(3);
    view.setTransferChoice(3, "keepBoth");
    view.setAllTransferChoices("keepBoth");
    expect(view.transferChoices.all).toBe("skip");

    await planned(view);
    view.setAllTransferChoices("keepBoth");
    expect(view.transferChoices.all).toBe("keepBoth");
    view.discardTransferPlan();
    expect(view.transferChoices.all).toBe("skip");
    await planned(view);
    expect(view.transferChoices.all).toBe("skip");
    view.destroy();
  });
});

describe("copying", () => {
  it("sends the ids of the plan, keeps the selection and the library as they are", async () => {
    const view = await withThree();
    await planned(view);
    const lists = calls("library_list").length;
    const stats = calls("library_stats").length;

    const done = view.transferSelection();
    expect(view.transferBusy).toBe(true);
    expect(view.commandBusy).toBe(true);
    expect(view.transferOutcome).toBeNull();
    expect(await done).toBe(false);
    await settle();

    expect(transferCalls).toHaveLength(1);
    expect(transferCalls[0]).toMatchObject({
      operation: "copy",
      conflictChoices: {},
    });
    expect([...transferCalls[0]!.ids].sort()).toEqual([2, 3, 4]);
    expect(view.transferOutcome).toEqual({
      operation: "copy",
      requested: 3,
      done: 3,
      existing: 0,
      sourceKept: [],
      skipped: 0,
      cancelled: 0,
      failed: [],
      error: null,
      stopped: false,
      notTried: 0,
    });
    // The images are still selected and the library was not read again.
    expect(ids(view)).toEqual([2, 3, 4]);
    expect(view.total).toBe(100);
    expect(calls("library_list")).toHaveLength(lists);
    expect(calls("library_stats")).toHaveLength(stats);
    // The question is over.
    expect(view.transferBusy).toBe(false);
    expect(view.commandBusy).toBe(false);
    expect(view.transferProgress).toBeNull();
    expect(view.transferPlan).toBeNull();
    view.destroy();
  });

  it("sends only the images the plan was made for, whatever the selection became", async () => {
    const view = await withThree();
    await planned(view);
    // The user clicks another image while the question is open.
    view.select(7);
    await settle();
    expect(ids(view)).toEqual([7]);

    await view.transferSelection();

    expect([...transferCalls[0]!.ids].sort()).toEqual([2, 3, 4]);
    expect(ids(view)).toEqual([7]);
    expect(view.transferOutcome).toMatchObject({ requested: 3, done: 3 });
    view.destroy();
  });

  it("sends the conflicts that are kept with their choice and counts the ones left alone", async () => {
    const view = await withThree();
    conflicting = new Set([3, 4]);
    await planned(view);
    view.setTransferChoice(4, "keepBoth");

    await view.transferSelection();

    // Image 3 is skipped by the user: it is not even sent.
    expect([...transferCalls[0]!.ids].sort()).toEqual([2, 4]);
    expect(transferCalls[0]!.conflictChoices).toEqual({ 4: "keepBoth" });
    expect(view.transferOutcome).toMatchObject({
      requested: 3,
      done: 2,
      skipped: 1,
    });
    view.destroy();
  });

  it("skips a file that appeared after the plan, never overwrites it", async () => {
    const view = await withThree();
    await planned(view);
    // The plan said ready; by the time of the send another file sits at the target.
    conflicting.add(3);

    await view.transferSelection();

    expect(transferCalls[0]!.conflictChoices).toEqual({});
    expect(view.transferOutcome).toMatchObject({ done: 2, skipped: 1 });
    view.destroy();
  });

  it("counts the images already there apart, and reports the ones the plan found impossible", async () => {
    const view = await withThree();
    there.add(2);
    impossible.set(4, "file_not_found");
    await planned(view);

    await view.transferSelection();

    // The impossible image is not sent again.
    expect([...transferCalls[0]!.ids].sort()).toEqual([2, 3]);
    expect(view.transferOutcome).toMatchObject({
      requested: 3,
      done: 1,
      existing: 1,
      failed: [{ code: "file_not_found", count: 1 }],
    });
    view.destroy();
  });

  it("counts the images that failed by reason, those of the plan first", async () => {
    const view = await withThree();
    impossible.set(4, "outside_output_folder");
    failsToSend.set(2, "disk_full");
    failsToSend.set(3, "disk_full");
    await planned(view);

    await view.transferSelection();

    expect(view.transferOutcome).toMatchObject({
      done: 0,
      failed: [
        { code: "outside_output_folder", count: 1 },
        { code: "disk_full", count: 2 },
      ],
    });
    // Everything stays selected.
    expect(ids(view)).toEqual([2, 3, 4]);
    view.destroy();
  });

  it("counts the images not started because a reset began", async () => {
    const view = await withThree();
    cancelledIds.add(3);
    cancelledIds.add(4);
    await planned(view);
    await view.transferSelection();
    expect(view.transferOutcome).toMatchObject({ done: 1, cancelled: 2 });
    view.destroy();
  });

  it("sends nothing when there is nothing to do, and says so by refusing", async () => {
    const view = await withThree();
    conflicting = new Set([2, 3, 4]);
    await planned(view);
    expect(view.transferActionable).toBe(0);
    expect(await view.transferSelection()).toBe(false);
    expect(transferCalls).toHaveLength(0);
    expect(view.transferOutcome).toBeNull();
    // The plan stays for the question to say so.
    expect(view.transferPlan?.state).toBe("ready");
    view.destroy();
  });

  it("sends nothing without a ready plan", async () => {
    const view = await withThree();
    expect(await view.transferSelection()).toBe(false);
    holding.add("library_transfer_plan");
    const planning = view.planTransfer();
    await settle();
    expect(await view.transferSelection()).toBe(false);
    holding.clear();
    release("library_transfer_plan");
    await planning;
    expect(transferCalls).toHaveLength(0);
    view.destroy();
  });

  it("fails as a whole by code, keeps everything and says what was not tried", async () => {
    const view = await withThree();
    await planned(view);
    failing.library_transfer = backendError("transfer_cancelled", "raw text");
    const lists = calls("library_list").length;

    expect(await view.transferSelection()).toBe(false);

    expect(view.transferOutcome).toMatchObject({
      requested: 3,
      done: 0,
      error: { code: "transfer_cancelled" },
      notTried: 3,
    });
    expect(ids(view)).toEqual([2, 3, 4]);
    // A copy changed nothing in the library: it is not read again.
    expect(calls("library_list")).toHaveLength(lists);
    expect(view.commandBusy).toBe(false);
    view.destroy();
  });

  it("is refused while another command runs, and refuses the others while it runs", async () => {
    const view = await withThree();
    await planned(view);
    view.removalBusy = true;
    expect(await view.transferSelection()).toBe(false);
    view.removalBusy = false;
    view.clusterBusy = true;
    expect(await view.transferSelection()).toBe(false);
    view.clusterBusy = false;
    view.deleteBusy = true;
    expect(await view.transferSelection()).toBe(false);
    view.deleteBusy = false;
    expect(transferCalls).toHaveLength(0);

    holding.add("library_transfer");
    const first = view.transferSelection();
    await settle();
    expect(await view.transferSelection()).toBe(false);
    expect(await view.removeSelection()).toBe(false);
    expect(await view.deleteSelection()).toBe(false);
    expect(await view.createCluster()).toBe(false);
    expect(await view.undoRemoval()).toBe(false);
    expect(await view.planTransfer()).toBe(false);
    release("library_transfer");
    await first;
    expect(transferCalls).toHaveLength(1);
    expect(calls("library_remove")).toHaveLength(0);
    expect(calls("cluster_create")).toHaveLength(0);
    view.destroy();
  });

  it("keeps the outcome when the selection changes, until it is dismissed or replaced", async () => {
    const view = await withThree();
    await planned(view);
    await view.transferSelection();
    const first = view.transferOutcome;
    expect(first).toMatchObject({ done: 3 });

    view.select(8);
    view.clearSelection();
    expect(view.transferOutcome).toBe(first);
    view.setSort("dateTaken");
    expect(view.transferOutcome).toBe(first);

    // The new order has to load before an image of it can be selected.
    view.pages.setWindow(0, 20);
    await settle();
    view.select(5);
    await settle();
    await planned(view);
    await view.transferSelection();
    expect(view.transferOutcome).not.toBe(first);
    expect(view.transferOutcome).toMatchObject({ requested: 1, done: 1 });

    view.dismissTransferNotice();
    expect(view.transferOutcome).toBeNull();
    view.destroy();
  });

  it("leaves the Undo of a removal and the other notices alone", async () => {
    const view = await withThree();
    await view.removeSelection();
    const removal = view.lastRemoval;
    expect(removal).not.toBeNull();
    view.select(5);
    await settle();
    await planned(view);
    await view.transferSelection();
    expect(view.lastRemoval).toBe(removal);
    expect(view.deleteOutcome).toBeNull();
    view.destroy();
  });
});

describe("splitting a big selection", () => {
  async function withMany(count: number) {
    all = count;
    const view = await opened();
    view.select(0);
    view.selectAll();
    await settle();
    expect(view.selection.count).toBe(count);
    await planned(view);
    return view;
  }

  it("sends calls of at most the maximum, one after the other, and counts them all", async () => {
    const view = await withMany(2500);
    conflicting = new Set([10, 1500]);
    failsToSend.set(2400, "copy_failed");
    // The plan was read before: the conflicts are new, skipped by the backend.
    await view.transferSelection();

    expect(transferCalls.map((c) => c.ids.length)).toEqual([1000, 1000, 500]);
    expect(maxInFlight).toBe(1);
    // No image is sent twice.
    const sent = transferCalls.flatMap((c) => c.ids);
    expect(new Set(sent).size).toBe(2500);
    expect(view.transferOutcome).toMatchObject({
      requested: 2500,
      done: 2497,
      skipped: 2,
      failed: [{ code: "copy_failed", count: 1 }],
      stopped: false,
      notTried: 0,
    });
    view.destroy();
  });

  it("shows how far it is between two calls", async () => {
    const view = await withMany(2500);
    holding.add("library_transfer");
    const done = view.transferSelection();
    await settle();
    expect(view.transferProgress).toEqual({ done: 0, total: 2500 });
    release("library_transfer");
    await settle();
    expect(view.transferProgress).toEqual({ done: 1000, total: 2500 });
    holding.clear();
    release("library_transfer");
    await done;
    expect(view.transferProgress).toBeNull();
    view.destroy();
  });

  it("stops after the call in progress, reporting what was not tried", async () => {
    const view = await withMany(2500);
    holding.add("library_transfer");
    const done = view.transferSelection();
    await settle();
    view.stopTransfer();
    release("library_transfer");
    await done;

    expect(transferCalls).toHaveLength(1);
    expect(view.transferOutcome).toMatchObject({
      requested: 2500,
      done: 1000,
      stopped: true,
      notTried: 1500,
    });
    // Stopping does nothing when nothing runs.
    view.stopTransfer();
    expect(view.commandBusy).toBe(false);
    view.destroy();
  });

  it("keeps what an earlier call did when a later call fails as a whole", async () => {
    const view = await withMany(2500);
    failCall = { index: 1, code: "transfer_cancelled" };
    await view.transferSelection();

    expect(transferCalls).toHaveLength(2);
    expect(view.transferOutcome).toMatchObject({
      requested: 2500,
      done: 1000,
      error: { code: "transfer_cancelled" },
      notTried: 1500,
    });
    view.destroy();
  });

  it("does not stop a run of one call", async () => {
    const view = await withThree();
    await planned(view);
    holding.add("library_transfer");
    const done = view.transferSelection();
    await settle();
    view.stopTransfer();
    release("library_transfer");
    await done;
    expect(view.transferOutcome).toMatchObject({ done: 3, stopped: false });
    view.destroy();
  });
});

describe("moving", () => {
  async function planMove(view: LibraryView) {
    view.setTransferOperation("move");
    await planned(view);
  }

  it("takes the moved images out of the selection and the library, and reads it again", async () => {
    const view = await withThree();
    await planMove(view);
    const lists = calls("library_list").length;

    expect(await view.transferSelection()).toBe(true);
    await settle();

    expect(transferCalls[0]!.operation).toBe("move");
    expect(view.transferOutcome).toMatchObject({
      operation: "move",
      requested: 3,
      done: 3,
      failed: [],
    });
    expect(view.selection.count).toBe(0);
    expect(view.hasSelection).toBe(false);
    expect(view.selectedRecord).toBeUndefined();
    expect(view.total).toBe(97);
    expect(calls("library_list").length).toBeGreaterThan(lists);
    expect(view.pages.get(2)?.id).toBe(5);
    view.destroy();
  });

  it("closes the full screen view with the single image it shows", async () => {
    const view = await opened();
    view.viewer.openAt(6);
    expect(view.viewer.open).toBe(true);
    await planMove(view);

    expect(await view.transferSelection()).toBe(true);
    await settle();

    expect(view.viewer.open).toBe(false);
    expect(view.hasSelection).toBe(false);
    expect(view.total).toBe(99);
    view.destroy();
  });

  it("keeps the images that failed selected and counts them by reason", async () => {
    const view = await withThree();
    failsToSend.set(3, "file_in_use");
    failsToSend.set(4, "file_in_use");
    await planMove(view);

    expect(await view.transferSelection()).toBe(true);
    await settle();

    expect(view.transferOutcome).toMatchObject({
      done: 1,
      failed: [{ code: "file_in_use", count: 2 }],
    });
    expect(ids(view)).toEqual([3, 4]);
    expect(view.total).toBe(99);
    view.destroy();
  });

  it("keeps an image whose original could not go to the bin: copied, still in the library and selected", async () => {
    const view = await withThree();
    sourceErrors.set(3, "file_in_use");
    sourceErrors.set(4, "copy_verification_failed");
    await planMove(view);

    expect(await view.transferSelection()).toBe(true);
    await settle();

    expect(view.transferOutcome).toMatchObject({
      done: 1,
      sourceKept: [
        { code: "file_in_use", count: 1 },
        { code: "copy_verification_failed", count: 1 },
      ],
      failed: [],
    });
    // Only image 2 left: the other two are still in the library and selected.
    expect(ids(view)).toEqual([3, 4]);
    expect(view.total).toBe(99);
    view.destroy();
  });

  it("counts an image already there as done: its original goes to the bin", async () => {
    const view = await withThree();
    there.add(3);
    await planMove(view);
    expect(view.transferActionable).toBe(3);

    expect(await view.transferSelection()).toBe(true);
    await settle();

    expect(view.transferOutcome).toMatchObject({ done: 2, existing: 1 });
    expect(view.selection.count).toBe(0);
    expect(view.total).toBe(97);
    view.destroy();
  });

  it("moves an image already there even when nothing else is to be written", async () => {
    const view = await opened();
    view.select(2);
    there.add(2);
    await planMove(view);
    expect(view.transferActionable).toBe(1);
    expect(await view.transferSelection()).toBe(true);
    await settle();
    expect(view.total).toBe(99);
    view.destroy();
  });

  it("leaves a conflict that is skipped in the library and selected", async () => {
    const view = await withThree();
    conflicting.add(3);
    await planMove(view);

    expect(await view.transferSelection()).toBe(true);
    await settle();

    expect(view.transferOutcome).toMatchObject({ done: 2, skipped: 1 });
    expect(ids(view)).toEqual([3]);
    expect(view.total).toBe(98);
    view.destroy();
  });

  it("a whole failure keeps everything and reads the library again", async () => {
    const view = await withThree();
    await planMove(view);
    failing.library_transfer = backendError("transfer_cancelled");
    const stats = calls("library_stats").length;

    expect(await view.transferSelection()).toBe(false);
    await settle();

    expect(view.transferOutcome).toMatchObject({
      error: { code: "transfer_cancelled" },
      notTried: 3,
    });
    expect(ids(view)).toEqual([2, 3, 4]);
    expect(calls("library_stats").length).toBeGreaterThan(stats);
    view.destroy();
  });

  it("drops the images of each call as soon as it is done, whatever happens next", async () => {
    all = 2500;
    const view = await opened();
    view.select(0);
    view.selectAll();
    await settle();
    await planMove(view);
    failCall = { index: 1, code: "transfer_cancelled" };

    expect(await view.transferSelection()).toBe(true);
    await settle();

    expect(transferCalls).toHaveLength(2);
    expect(view.total).toBe(1500);
    // The first call's images left the selection; the others are still selected.
    expect(view.selection.count).toBe(1500);
    expect(view.transferOutcome).toMatchObject({
      done: 1000,
      error: { code: "transfer_cancelled" },
      notTried: 1500,
    });
    view.destroy();
  });

  it("keeps another image selected meanwhile", async () => {
    const view = await withThree();
    await planMove(view);
    view.select(9);
    await settle();

    await view.transferSelection();
    await settle();

    expect(ids(view)).toEqual([9]);
    expect(view.total).toBe(97);
    view.destroy();
  });

  it("does not let a range read asked before it bring the images back", async () => {
    const view = await opened();
    view.select(2);
    await settle();
    await planMove(view);
    view.selectRange(6);
    await view.transferSelection();
    await settle();
    // The range was dropped (the selection changed after it was asked).
    expect(ids(view)).not.toContain(2);
    expect(view.total).toBe(99);
    view.destroy();
  });

  it("has no Undo of its own", async () => {
    const view = await withThree();
    await planMove(view);
    await view.transferSelection();
    expect(view.lastRemoval).toBeNull();
    view.destroy();
  });
});

describe("moving in the image display", () => {
  async function showing(index: number) {
    const view = await opened();
    view.pages.setWindow(Math.max(0, index - 10), Math.min(all, index + 10));
    await settle();
    view.select(index);
    view.setDisplayMode("image");
    await settle();
    expect(view.selectedRecord?.id).toBe(index);
    return view;
  }

  it("replaces the image that went by its neighbour", async () => {
    const view = await showing(5);
    view.setTransferOperation("move");
    await planned(view);

    expect(await view.transferSelection()).toBe(true);
    await settle();

    expect(view.selectedRecord?.id).toBe(6);
    expect(view.selectedIndex).toBe(5);
    expect(ids(view)).toEqual([6]);
    expect(view.total).toBe(99);
    expect(view.displayMode).toBe("image");
    view.destroy();
  });

  it("stays on the image when its original could not go to the bin", async () => {
    const view = await showing(5);
    sourceErrors.set(5, "file_in_use");
    view.setTransferOperation("move");
    await planned(view);

    expect(await view.transferSelection()).toBe(false);
    await settle();

    expect(view.selectedRecord?.id).toBe(5);
    expect(ids(view)).toEqual([5]);
    expect(view.total).toBe(100);
    expect(view.transferOutcome?.sourceKept).toEqual([
      { code: "file_in_use", count: 1 },
    ]);
    view.destroy();
  });

  it("a copy leaves the image display as it is", async () => {
    const view = await showing(5);
    await planned(view);
    expect(await view.transferSelection()).toBe(false);
    await settle();
    expect(view.selectedRecord?.id).toBe(5);
    expect(view.total).toBe(100);
    view.destroy();
  });
});

describe("the end of the screen", () => {
  it("drops the plan and ignores a late answer", async () => {
    const view = await withThree();
    holding.add("library_transfer_plan");
    const done = view.planTransfer();
    await settle();
    view.destroy();
    release("library_transfer_plan");
    expect(await done).toBe(false);
    expect(await view.planTransfer()).toBe(false);
  });

  it("ignores the answer of a transfer that ends after it", async () => {
    const view = await withThree();
    await planned(view);
    holding.add("library_transfer");
    const done = view.transferSelection();
    await settle();
    view.destroy();
    release("library_transfer");
    expect(await done).toBe(false);
    expect(view.transferOutcome).toBeNull();
  });
});
