import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
const openMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openMock }));

import {
  AppFailure,
  createSession,
  getSession,
  getSessionStatus,
  pickFolders,
  previewPathTemplate,
  resetSession,
  resumeSession,
  toAppError,
  validatePathTemplate,
  type SessionConfig,
} from "./session";

const config: SessionConfig = {
  inputFolders: ["C:\\photos"],
  outputFolder: "C:\\sorted",
  pathTemplate: "{year}/{filename}",
};

beforeEach(() => {
  invokeMock.mockReset();
  openMock.mockReset();
});

describe("toAppError", () => {
  it("keeps a backend error as it is", () => {
    expect(toAppError({ code: "io", message: "disk", extra: 1 })).toEqual({
      code: "io",
      message: "disk",
    });
  });

  it("turns anything else into the unknown code", () => {
    expect(toAppError(new Error("boom"))).toEqual({
      code: "unknown",
      message: "boom",
    });
    expect(toAppError("plain text")).toEqual({
      code: "unknown",
      message: "plain text",
    });
    expect(toAppError(undefined).code).toBe("unknown");
    expect(toAppError({ code: 3, message: "x" }).code).toBe("unknown");
  });
});

describe("command wrappers", () => {
  it.each([
    ["getSessionStatus", () => getSessionStatus(), "session_status", undefined],
    ["getSession", () => getSession(), "session_get", undefined],
    ["resumeSession", () => resumeSession(), "session_resume", undefined],
    ["resetSession", () => resetSession(), "session_reset", undefined],
    [
      "createSession",
      () => createSession(config),
      "session_create",
      { config },
    ],
    [
      "validatePathTemplate",
      () => validatePathTemplate("{filename}"),
      "validate_path_template",
      { template: "{filename}" },
    ],
    [
      "previewPathTemplate",
      () => previewPathTemplate("{filename}"),
      "preview_path_template",
      { template: "{filename}" },
    ],
  ])("%s calls its command", async (_name, run, command, args) => {
    invokeMock.mockResolvedValue("result");

    await expect(run()).resolves.toBe("result");
    expect(invokeMock).toHaveBeenCalledWith(command, args);
  });

  it("rejects with an AppFailure carrying the backend code", async () => {
    invokeMock.mockRejectedValue({
      code: "nested_inputs",
      message: "a is inside b",
    });

    const error = await createSession(config).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AppFailure);
    expect(toAppError(error)).toEqual({
      code: "nested_inputs",
      message: "a is inside b",
    });
  });

  it("normalises an IPC failure to the unknown code", async () => {
    invokeMock.mockRejectedValue(new Error("ipc down"));

    const error = await getSessionStatus().catch((e: unknown) => e);

    expect(toAppError(error).code).toBe("unknown");
  });
});

describe("pickFolders", () => {
  it("opens a directory-only picker and returns several paths", async () => {
    openMock.mockResolvedValue(["C:\\a", "C:\\b"]);

    await expect(
      pickFolders({ multiple: true, title: "Pick" }),
    ).resolves.toEqual(["C:\\a", "C:\\b"]);
    expect(openMock).toHaveBeenCalledWith({
      directory: true,
      multiple: true,
      title: "Pick",
    });
  });

  it("wraps a single path in an array", async () => {
    openMock.mockResolvedValue("C:\\a");

    await expect(pickFolders({ multiple: false })).resolves.toEqual(["C:\\a"]);
  });

  it("returns an empty array when the user cancels", async () => {
    openMock.mockResolvedValue(null);

    await expect(pickFolders({ multiple: true })).resolves.toEqual([]);
  });

  it("rejects with an AppFailure when the dialog fails", async () => {
    openMock.mockRejectedValue("not allowed");

    const error = await pickFolders({ multiple: true }).catch(
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(AppFailure);
    expect(toAppError(error).message).toBe("not allowed");
  });
});
