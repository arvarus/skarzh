import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

import { backendError, routeInvoke, session, summary } from "../test/backend";
import { SessionFlow } from "./session-flow.svelte";

function commandsCalled(): string[] {
  return invokeMock.mock.calls.map(([command]) => command as string);
}

describe("startup routing", () => {
  beforeEach(() => routeInvoke(invokeMock, {}));

  it("starts on the loading screen", () => {
    expect(new SessionFlow().screen).toEqual({ kind: "loading" });
  });

  it("goes to the wizard when there is no session", async () => {
    routeInvoke(invokeMock, { session_status: () => ({ state: "none" }) });
    const flow = new SessionFlow();

    await flow.start();

    expect(flow.screen).toEqual({ kind: "wizard" });
  });

  it("goes to the startup screen, with the template, when a session exists", async () => {
    routeInvoke(invokeMock, {
      session_status: () => ({ state: "existing", summary }),
      session_get: () => session,
    });
    const flow = new SessionFlow();

    await flow.start();

    expect(flow.screen).toEqual({
      kind: "startup",
      summary,
      pathTemplate: "{year}/{month}/{filename}",
    });
    expect(commandsCalled()).toEqual(["session_status", "session_get"]);
  });

  it("goes to the unreadable screen, with the reason, for a corrupted session", async () => {
    const reason = backendError("session_corrupted");
    routeInvoke(invokeMock, {
      session_status: () => ({ state: "unreadable", reason }),
    });
    const flow = new SessionFlow();

    await flow.start();

    expect(flow.screen).toEqual({ kind: "unreadable", reason });
  });

  it("shows an error screen when session_status fails, and retries", async () => {
    routeInvoke(invokeMock, {
      session_status: () => {
        throw backendError("io");
      },
    });
    const flow = new SessionFlow();

    await flow.start();
    expect(flow.screen).toEqual({
      kind: "error",
      error: { code: "io", message: "io" },
    });

    routeInvoke(invokeMock, { session_status: () => ({ state: "none" }) });
    const retrying = flow.retry();
    expect(flow.screen).toEqual({ kind: "loading" });
    await retrying;
    expect(flow.screen).toEqual({ kind: "wizard" });
  });

  it("shows an error screen when the IPC itself fails", async () => {
    invokeMock.mockReset();
    invokeMock.mockRejectedValue(new Error("ipc down"));
    const flow = new SessionFlow();

    await flow.start();

    expect(flow.screen).toMatchObject({
      kind: "error",
      error: { code: "unknown" },
    });
  });

  it("shows an error screen when the session behind an existing status cannot be read", async () => {
    routeInvoke(invokeMock, {
      session_status: () => ({ state: "existing", summary }),
      session_get: () => {
        throw backendError("session_corrupted");
      },
    });
    const flow = new SessionFlow();

    await flow.start();

    expect(flow.screen).toMatchObject({
      kind: "error",
      error: { code: "session_corrupted" },
    });
  });
});

describe("continue the previous session", () => {
  async function startupFlow(): Promise<SessionFlow> {
    routeInvoke(invokeMock, {
      session_status: () => ({ state: "existing", summary }),
      session_get: () => session,
      session_resume: () => session,
    });
    const flow = new SessionFlow();
    await flow.start();
    return flow;
  }

  it("resumes and goes to the ready screen", async () => {
    const flow = await startupFlow();

    await flow.resume();

    expect(flow.screen).toEqual({ kind: "ready", session });
    expect(commandsCalled()).toContain("session_resume");
  });

  it("stays on the startup screen with the error when resuming fails", async () => {
    const flow = await startupFlow();
    routeInvoke(invokeMock, {
      session_resume: () => {
        throw backendError("session_corrupted");
      },
    });

    await flow.resume();

    expect(flow.screen.kind).toBe("startup");
    expect(flow.resumeError?.code).toBe("session_corrupted");
    expect(flow.resuming).toBe(false);
  });

  it("ignores a resume outside the startup screen", async () => {
    const flow = new SessionFlow();

    await flow.resume();

    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("does not resume twice at once", async () => {
    const flow = await startupFlow();

    await Promise.all([flow.resume(), flow.resume()]);

    expect(commandsCalled().filter((c) => c === "session_resume")).toHaveLength(
      1,
    );
  });

  it("goes to the ready screen after the wizard created the session", () => {
    const flow = new SessionFlow();

    flow.sessionCreated(session);

    expect(flow.screen).toEqual({ kind: "ready", session });
  });
});

describe("reset confirmation", () => {
  async function flowOn(
    state: "existing" | "unreadable",
  ): Promise<SessionFlow> {
    routeInvoke(invokeMock, {
      session_status: () =>
        state === "existing"
          ? { state, summary }
          : { state, reason: backendError("session_schema_too_new") },
      session_get: () => session,
      session_reset: () => undefined,
    });
    const flow = new SessionFlow();
    await flow.start();
    invokeMock.mockClear();
    return flow;
  }

  it("opens the confirmation without deleting anything", async () => {
    const flow = await flowOn("existing");

    flow.requestReset();

    expect(flow.confirmingReset).toBe(true);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("keeps the session when the user cancels", async () => {
    const flow = await flowOn("existing");
    flow.requestReset();

    flow.cancelReset();

    expect(flow.confirmingReset).toBe(false);
    expect(flow.screen.kind).toBe("startup");
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("resets, then goes to the wizard, when the user confirms", async () => {
    const flow = await flowOn("existing");
    flow.requestReset();

    await flow.confirmReset();

    expect(commandsCalled()).toEqual(["session_reset"]);
    expect(flow.confirmingReset).toBe(false);
    expect(flow.screen).toEqual({ kind: "wizard" });
  });

  it("works the same from the unreadable screen", async () => {
    const flow = await flowOn("unreadable");
    flow.requestReset();

    await flow.confirmReset();

    expect(commandsCalled()).toEqual(["session_reset"]);
    expect(flow.screen).toEqual({ kind: "wizard" });
  });

  it("keeps the dialog open with the error when the reset fails", async () => {
    const flow = await flowOn("existing");
    routeInvoke(invokeMock, {
      session_reset: () => {
        throw backendError("reset_unsafe");
      },
    });
    flow.requestReset();

    await flow.confirmReset();

    expect(flow.confirmingReset).toBe(true);
    expect(flow.resetError?.code).toBe("reset_unsafe");
    expect(flow.screen.kind).toBe("startup");
    expect(flow.resetting).toBe(false);

    flow.cancelReset();
    expect(flow.resetError).toBeNull();
  });

  it("cannot be cancelled while the reset runs, nor confirmed twice", async () => {
    const flow = await flowOn("existing");
    let finish: () => void = () => {};
    routeInvoke(invokeMock, {
      session_reset: () => new Promise<void>((resolve) => (finish = resolve)),
    });
    flow.requestReset();

    const confirming = flow.confirmReset();
    flow.cancelReset();
    void flow.confirmReset();
    expect(flow.confirmingReset).toBe(true);
    expect(flow.resetting).toBe(true);

    finish();
    await confirming;
    expect(commandsCalled()).toEqual(["session_reset"]);
    expect(flow.screen).toEqual({ kind: "wizard" });
  });

  it("only opens from the startup and unreadable screens", () => {
    const flow = new SessionFlow();

    flow.requestReset();

    expect(flow.confirmingReset).toBe(false);
  });
});
