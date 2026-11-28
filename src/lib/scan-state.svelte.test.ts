import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
const listenMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
  convertFileSrc: (path: string) => path,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: listenMock }));

import { backendError, routeEvents, routeInvoke } from "../test/backend";
import type { ScanProgress, ScanStatus, ScanSummary } from "./library";
import { ScanState } from "./scan-state.svelte";

const summary: ScanSummary = {
  found: 12,
  new: 10,
  updated: 0,
  unchanged: 2,
  removed: 0,
  failed: 1,
  cancelled: false,
  thumbnailsWritten: 9,
  warnings: [{ code: "input_missing", path: "D:\\gone" }],
};

let bus: ReturnType<typeof routeEvents>;
const commands = () => invokeMock.mock.calls.map(([c]) => c as string);

function backend(status: ScanStatus) {
  routeInvoke(invokeMock, {
    scan_status: () => status,
    scan_start: () => undefined,
    scan_cancel: () => undefined,
  });
}

beforeEach(() => {
  bus = routeEvents(listenMock);
  backend({ state: "idle" });
});

describe("attaching", () => {
  it("starts a scan when the job is idle", async () => {
    const scan = new ScanState();
    expect(scan.kind).toBe("loading");

    await scan.attach();

    expect(commands()).toEqual(["scan_status", "scan_start"]);
    expect(scan.kind).toBe("running");
    expect(scan.running).toBe(true);
  });

  it("listens before it reads the status", async () => {
    const order: string[] = [];
    listenMock.mockImplementation(async (name: string) => {
      order.push(`listen ${name}`);
      return () => {};
    });
    routeInvoke(invokeMock, {
      scan_status: () => {
        order.push("scan_status");
        return { state: "running", progress: null, cancelling: false };
      },
    });
    await new ScanState().attach();
    expect(order).toEqual([
      "listen scan://progress",
      "listen scan://finished",
      "listen scan://failed",
      "scan_status",
    ]);
  });

  it("only follows a job that is already running", async () => {
    const progress: ScanProgress = {
      phase: "indexing",
      done: 40,
      total: 100,
    };
    backend({ state: "running", progress, cancelling: false });
    const scan = new ScanState();

    await scan.attach();

    expect(commands()).toEqual(["scan_status"]);
    expect(scan.kind).toBe("running");
    expect(scan.progress).toEqual(progress);
    expect(scan.cancelling).toBe(false);
  });

  it("shows a job that is being cancelled as such", async () => {
    backend({ state: "running", progress: null, cancelling: true });
    const scan = new ScanState();
    await scan.attach();
    expect(scan.cancelling).toBe(true);
  });

  it.each([
    ["finished", { state: "finished", summary }, "finished"],
    [
      "cancelled",
      { state: "cancelled", summary: { ...summary, cancelled: true } },
      "cancelled",
    ],
  ] as const)(
    "shows a %s status as it is, without starting again",
    async (_name, status, kind) => {
      backend(status);
      const scan = new ScanState();
      await scan.attach();
      expect(commands()).toEqual(["scan_status"]);
      expect(scan.kind).toBe(kind);
      expect(scan.summary).toEqual(status.summary);
    },
  );

  it("shows a failed status with its error", async () => {
    backend({ state: "failed", error: backendError("index_database") });
    const scan = new ScanState();
    await scan.attach();
    expect(scan.kind).toBe("failed");
    expect(scan.error?.code).toBe("index_database");
  });

  it("fails when the status cannot be read", async () => {
    routeInvoke(invokeMock, {
      scan_status: () => {
        throw backendError("no_session");
      },
    });
    const scan = new ScanState();
    await scan.attach();
    expect(scan.kind).toBe("failed");
    expect(scan.error?.code).toBe("no_session");
  });

  it("fails when the events cannot be followed", async () => {
    listenMock.mockRejectedValue(new Error("no event system"));
    const scan = new ScanState();
    await scan.attach();
    expect(scan.kind).toBe("failed");
    expect(commands()).toEqual([]);
  });

  it("attaches only once", async () => {
    const scan = new ScanState();
    await scan.attach();
    await scan.attach();
    expect(commands().filter((c) => c === "scan_start")).toHaveLength(1);
    expect(bus.listenerCount("scan://progress")).toBe(1);
  });

  it("stops listening when destroyed", async () => {
    const scan = new ScanState();
    await scan.attach();
    scan.destroy();
    for (const name of [
      "scan://progress",
      "scan://finished",
      "scan://failed",
    ]) {
      expect(bus.listenerCount(name)).toBe(0);
    }
  });

  it("stops listening at once when destroyed before the subscriptions are ready", async () => {
    const scan = new ScanState();
    const attaching = scan.attach();
    scan.destroy();
    await attaching;
    expect(bus.listenerCount("scan://progress")).toBe(0);
    expect(commands()).toEqual([]);
  });
});

describe("events", () => {
  it("follows the progress, then the end", async () => {
    const onProgress = vi.fn();
    const onEnd = vi.fn();
    const scan = new ScanState({ onProgress, onEnd });
    await scan.attach();

    bus.emit("scan://progress", { phase: "scanning", done: 200, total: null });
    expect(scan.progress).toEqual({
      phase: "scanning",
      done: 200,
      total: null,
    });
    bus.emit("scan://progress", { phase: "indexing", done: 5, total: 12 });
    expect(scan.progress?.phase).toBe("indexing");
    expect(onProgress).toHaveBeenCalledTimes(2);

    bus.emit("scan://finished", summary);
    expect(scan.kind).toBe("finished");
    expect(scan.summary).toEqual(summary);
    expect(scan.progress).toBeNull();
    expect(scan.warnings).toEqual(summary.warnings);
    expect(onEnd).toHaveBeenCalledWith("finished");
  });

  it("goes to cancelled when the summary says so", async () => {
    const onEnd = vi.fn();
    const scan = new ScanState({ onEnd });
    await scan.attach();
    bus.emit("scan://finished", { ...summary, cancelled: true });
    expect(scan.kind).toBe("cancelled");
    expect(onEnd).toHaveBeenCalledWith("cancelled");
  });

  it("goes to failed on scan://failed", async () => {
    const onEnd = vi.fn();
    const scan = new ScanState({ onEnd });
    await scan.attach();
    bus.emit("scan://failed", { code: "io", message: "secret path" });
    expect(scan.kind).toBe("failed");
    expect(scan.error).toEqual({ code: "io", message: "secret path" });
    expect(onEnd).toHaveBeenCalledWith("failed");
  });

  it("ignores a progress report that comes after the end", async () => {
    const scan = new ScanState();
    await scan.attach();
    bus.emit("scan://finished", summary);
    bus.emit("scan://progress", { phase: "indexing", done: 1, total: 2 });
    expect(scan.kind).toBe("finished");
    expect(scan.progress).toBeNull();
  });

  it("takes the end that came while the status was being read", async () => {
    let answerStatus: (status: ScanStatus) => void = () => {};
    routeInvoke(invokeMock, {
      scan_status: () =>
        new Promise<ScanStatus>((resolve) => (answerStatus = resolve)),
    });
    const scan = new ScanState();
    const attaching = scan.attach();
    await vi.waitFor(() => expect(commands()).toContain("scan_status"));

    bus.emit("scan://finished", summary);
    answerStatus({ state: "running", progress: null, cancelling: false });
    await attaching;

    expect(scan.kind).toBe("finished");
  });

  it("does not react to events once destroyed", async () => {
    const scan = new ScanState();
    await scan.attach();
    scan.destroy();
    bus.emit("scan://finished", summary);
    expect(scan.kind).toBe("running");
  });
});

describe("start, retry and scan again", () => {
  it("scans again after the end, clearing the previous result", async () => {
    backend({ state: "finished", summary });
    const scan = new ScanState();
    await scan.attach();
    expect(scan.kind).toBe("finished");

    const starting = scan.start();
    expect(scan.kind).toBe("starting");
    expect(scan.summary).toBeNull();
    await starting;

    expect(scan.kind).toBe("running");
    expect(commands()).toEqual(["scan_status", "scan_start"]);
  });

  it("does not leave the finished state when a very short scan ends first", async () => {
    backend({ state: "finished", summary });
    const scan = new ScanState();
    await scan.attach();
    routeInvoke(invokeMock, {
      scan_start: () => {
        // The events can arrive before the command returns.
        bus.emit("scan://progress", {
          phase: "scanning",
          done: 1,
          total: null,
        });
        bus.emit("scan://finished", summary);
      },
    });
    await scan.start();
    expect(scan.kind).toBe("finished");
  });

  it("retries after a failure", async () => {
    backend({ state: "failed", error: backendError("io") });
    const scan = new ScanState();
    await scan.attach();
    expect(scan.kind).toBe("failed");

    backend({ state: "idle" });
    await scan.start();

    expect(scan.kind).toBe("running");
    expect(scan.error).toBeNull();
  });

  it("fails when scan_start fails", async () => {
    routeInvoke(invokeMock, {
      scan_status: () => ({ state: "idle" }),
      scan_start: () => {
        throw backendError("no_session");
      },
    });
    const scan = new ScanState();
    await scan.attach();
    expect(scan.kind).toBe("failed");
    expect(scan.error?.code).toBe("no_session");
  });

  it("follows the job when it was started elsewhere (scan_already_running)", async () => {
    const progress: ScanProgress = { phase: "scanning", done: 3, total: null };
    let status: ScanStatus = { state: "idle" };
    routeInvoke(invokeMock, {
      scan_status: () => status,
      scan_start: () => {
        status = { state: "running", progress, cancelling: false };
        throw backendError("scan_already_running");
      },
    });
    const scan = new ScanState();
    await scan.attach();
    expect(scan.kind).toBe("running");
    expect(scan.progress).toEqual(progress);
  });

  it("ignores start while a scan runs", async () => {
    const scan = new ScanState();
    await scan.attach();
    await scan.start();
    expect(commands().filter((c) => c === "scan_start")).toHaveLength(1);
  });
});

describe("cancel", () => {
  it("requests the cancel, then ends as cancelled", async () => {
    const scan = new ScanState();
    await scan.attach();

    await scan.cancel();
    expect(commands()).toContain("scan_cancel");
    expect(scan.cancelling).toBe(true);
    expect(scan.kind).toBe("running");

    bus.emit("scan://finished", { ...summary, cancelled: true });
    expect(scan.kind).toBe("cancelled");
    expect(scan.cancelling).toBe(false);
  });

  it("asks only once", async () => {
    const scan = new ScanState();
    await scan.attach();
    await scan.cancel();
    await scan.cancel();
    expect(commands().filter((c) => c === "scan_cancel")).toHaveLength(1);
  });

  it("keeps running and shows the error when the cancel fails", async () => {
    const scan = new ScanState();
    await scan.attach();
    routeInvoke(invokeMock, {
      scan_cancel: () => {
        throw backendError("internal_error");
      },
    });
    await scan.cancel();
    expect(scan.kind).toBe("running");
    expect(scan.cancelling).toBe(false);
    expect(scan.actionError?.code).toBe("internal_error");
  });

  it("does nothing without a running scan", async () => {
    backend({ state: "finished", summary });
    const scan = new ScanState();
    await scan.attach();
    await scan.cancel();
    expect(commands()).not.toContain("scan_cancel");
  });
});
