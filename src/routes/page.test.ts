// @vitest-environment jsdom
import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
const openMock = vi.hoisted(() => vi.fn());
const listenMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
  convertFileSrc: (path: string) => `asset://${path}`,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: listenMock }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openMock }));

import {
  backendError,
  routeEvents,
  routeInvoke,
  session,
  summary,
} from "../test/backend";
import type { ScanStatus } from "#lib/library.ts";
import { stubGridViewport } from "../test/grid";
import Page from "./+page.svelte";

const templateHandlers = {
  validate_path_template: (args: Record<string, unknown> | undefined) => {
    const template = String(args?.template);
    if (!template.includes("{filename}")) {
      throw backendError("template_missing_filename");
    }
    return template;
  },
  preview_path_template: (args: Record<string, unknown> | undefined) => {
    const template = String(args?.template);
    if (!template.includes("{filename}")) {
      throw backendError("template_missing_filename");
    }
    return template
      .replace("{year}", "2024")
      .replace("{month}", "07")
      .replace("{filename}", "IMG_0042.jpg");
  },
};

let bus: ReturnType<typeof routeEvents>;
let scanStatus: ScanStatus = { state: "idle" };
let indexed = 0;

/** The scan and library commands of the screen that follows a ready session. */
const libraryHandlers = {
  scan_status: () => scanStatus,
  scan_start: () => undefined,
  scan_cancel: () => undefined,
  library_stats: () => ({ total: indexed, failed: 0, hashed: indexed }),
  library_list: (args: Record<string, unknown> | undefined) => {
    const { offset, limit } = args as { offset: number; limit: number };
    return Array.from(
      { length: Math.max(0, Math.min(limit, indexed - offset)) },
      (_, i) => ({
        id: offset + i,
        path: `C:\\photos\\img-${offset + i}.jpg`,
        thumbnailPath: `C:\\thumbs\\${offset + i}.jpg`,
        error: null,
      }),
    );
  },
};

const commands = () => invokeMock.mock.calls.map(([c]) => c as string);

beforeEach(() => {
  bus = routeEvents(listenMock);
  scanStatus = { state: "idle" };
  indexed = 0;
  openMock.mockReset();
  routeInvoke(invokeMock, {});
});

describe("startup", () => {
  it("shows the loading state, then the wizard when there is no session", async () => {
    routeInvoke(invokeMock, {
      session_status: () => ({ state: "none" }),
      ...templateHandlers,
    });

    render(Page);

    expect(screen.getByText("Looking for a previous session…")).toBeVisible();
    expect(
      await screen.findByRole("heading", { name: "Set up a session" }),
    ).toBeInTheDocument();
    expect(commands()[0]).toBe("session_status");
  });

  it("shows an error with a retry button when session_status fails", async () => {
    const user = userEvent.setup();
    routeInvoke(invokeMock, {
      session_status: () => {
        throw backendError("io", "disk exploded: C:\\secret");
      },
    });
    render(Page);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("A file system error occurred.");
    expect(alert).not.toHaveTextContent("secret");

    routeInvoke(invokeMock, {
      session_status: () => ({ state: "none" }),
      ...templateHandlers,
    });
    await user.click(screen.getByRole("button", { name: "Try again" }));

    expect(
      await screen.findByRole("heading", { name: "Set up a session" }),
    ).toBeInTheDocument();
  });

  it("continues the previous session", async () => {
    const user = userEvent.setup();
    routeInvoke(invokeMock, {
      session_status: () => ({ state: "existing", summary }),
      session_resume: () => session,
      ...libraryHandlers,
    });
    render(Page);

    expect(
      await screen.findByRole("heading", { name: "Welcome back" }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Continue session" }));

    expect(
      await screen.findByRole("heading", { name: "Library" }),
    ).toBeInTheDocument();
    expect(screen.getByText("E:\\sorted")).toBeInTheDocument();
    expect(commands()).toContain("session_resume");
  });

  it("shows the template of the previous session without reading the session", async () => {
    routeInvoke(invokeMock, {
      session_status: () => ({ state: "existing", summary }),
    });
    render(Page);

    expect(
      await screen.findByRole("heading", { name: "Welcome back" }),
    ).toBeInTheDocument();
    expect(screen.getByText("{year}/{month}/{filename}")).toBeInTheDocument();
    expect(commands()).toEqual(["session_status"]);
  });

  it("explains an unreadable session and only offers a new one", async () => {
    routeInvoke(invokeMock, {
      session_status: () => ({
        state: "unreadable",
        reason: backendError("session_corrupted"),
      }),
    });
    render(Page);

    expect(
      await screen.findByRole("heading", {
        name: "The previous session cannot be resumed",
      }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Continue/ })).toBeNull();
  });
});

describe("new session", () => {
  function existingSession() {
    routeInvoke(invokeMock, {
      session_status: () => ({ state: "existing", summary }),
      session_reset: () => undefined,
      ...templateHandlers,
    });
  }

  it("keeps the session when the confirmation is cancelled", async () => {
    const user = userEvent.setup();
    existingSession();
    render(Page);

    await user.click(
      await screen.findByRole("button", { name: "New session…" }),
    );
    const dialog = screen.getByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(
      screen.getByRole("heading", { name: "Welcome back" }),
    ).toBeInTheDocument();
    expect(commands()).not.toContain("session_reset");
    // The focus is back on the button that opened the dialog.
    expect(screen.getByRole("button", { name: "New session…" })).toHaveFocus();
  });

  it("resets, then shows the wizard, when the confirmation is accepted", async () => {
    const user = userEvent.setup();
    existingSession();
    render(Page);

    await user.click(
      await screen.findByRole("button", { name: "New session…" }),
    );
    expect(commands()).not.toContain("session_reset");
    await user.click(
      screen.getByRole("button", { name: "Delete and start a new session" }),
    );

    expect(
      await screen.findByRole("heading", { name: "Set up a session" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(commands()).toContain("session_reset");
  });

  it("stays on the dialog with the reason when the reset fails", async () => {
    const user = userEvent.setup();
    existingSession();
    render(Page);
    await user.click(
      await screen.findByRole("button", { name: "New session…" }),
    );
    routeInvoke(invokeMock, {
      session_reset: () => {
        throw backendError("reset_unsafe");
      },
    });

    await user.click(
      screen.getByRole("button", { name: "Delete and start a new session" }),
    );

    const dialog = await screen.findByRole("alertdialog");
    expect(
      await within(dialog).findByText(/Nothing was deleted/),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "Set up a session" }),
    ).toBeNull();
  });
});

describe("wizard", () => {
  async function openWizard() {
    const user = userEvent.setup();
    routeInvoke(invokeMock, {
      session_status: () => ({ state: "none" }),
      session_create: () => session,
      ...libraryHandlers,
      ...templateHandlers,
    });
    render(Page);
    await screen.findByRole("heading", { name: "Set up a session" });
    return user;
  }

  const submitButton = () =>
    screen.getByRole("button", { name: "Create session" });

  it("suggests the default template with a live preview and blocks the submit", async () => {
    await openWizard();

    expect(screen.getByLabelText("Path template")).toHaveValue(
      "{year}/{month}/{filename}",
    );
    expect(
      await screen.findByText("Preview: 2024/07/IMG_0042.jpg"),
    ).toBeInTheDocument();
    expect(submitButton()).toBeDisabled();
    expect(screen.getByText("Add at least one input folder.")).toBeVisible();
    expect(screen.getByText("Choose the output folder.")).toBeVisible();
  });

  it("builds the setup with the folder picker and creates the session", async () => {
    const user = await openWizard();

    openMock.mockResolvedValueOnce(["C:\\photos", "D:\\camera"]);
    await user.click(screen.getByRole("button", { name: "Add folders…" }));
    expect(await screen.findByText("C:\\photos")).toBeInTheDocument();
    expect(screen.getByText("2 input folders selected")).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: "Remove the folder D:\\camera" }),
    );
    expect(screen.queryByText("D:\\camera")).toBeNull();
    expect(screen.getByText("1 input folder selected")).toBeInTheDocument();

    openMock.mockResolvedValueOnce("E:\\sorted");
    await user.click(screen.getByRole("button", { name: "Choose folder…" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Output folder")).toHaveValue("E:\\sorted"),
    );

    await waitFor(() => expect(submitButton()).toBeEnabled());
    await user.click(submitButton());

    expect(
      await screen.findByRole("heading", { name: "Library" }),
    ).toBeInTheDocument();
    expect(invokeMock).toHaveBeenCalledWith("session_create", {
      config: {
        inputFolders: ["C:\\photos"],
        outputFolder: "E:\\sorted",
        pathTemplate: "{year}/{month}/{filename}",
      },
    });
    expect(openMock).toHaveBeenCalledWith(
      expect.objectContaining({ directory: true, multiple: true }),
    );
  });

  it("shows the error of the current template and inserts tokens", async () => {
    const user = await openWizard();
    const template = screen.getByLabelText("Path template");

    await user.clear(template);
    await user.type(template, "{{year}");

    expect(
      await screen.findByText("The template must contain {filename}."),
    ).toBeInTheDocument();
    expect(template).toHaveAttribute("aria-invalid", "true");

    await user.click(screen.getByRole("button", { name: "Insert {filename}" }));
    expect(template).toHaveValue("{year}{filename}");
    expect(
      await screen.findByText("Preview: 2024IMG_0042.jpg"),
    ).toBeInTheDocument();
    expect(template).toHaveAttribute("aria-invalid", "false");
  });

  it("shows a backend create error next to the field it is about", async () => {
    const user = await openWizard();
    openMock.mockResolvedValueOnce(["C:\\photos"]);
    await user.click(screen.getByRole("button", { name: "Add folders…" }));
    openMock.mockResolvedValueOnce("C:\\photos\\out");
    await user.click(screen.getByRole("button", { name: "Choose folder…" }));
    await waitFor(() => expect(submitButton()).toBeEnabled());
    routeInvoke(invokeMock, {
      session_create: () => {
        throw backendError("output_inside_input", "raw: C:\\photos\\out");
      },
      ...templateHandlers,
    });

    await user.click(submitButton());

    const outputSection = screen
      .getByLabelText("Output folder")
      .closest<HTMLElement>(".field")!;
    expect(await within(outputSection).findByRole("alert")).toHaveTextContent(
      "The output folder is inside an input folder",
    );
    expect(screen.queryByText(/raw:/)).toBeNull();
    expect(submitButton()).toBeEnabled();
  });

  it("names the folders of a create error", async () => {
    const user = await openWizard();
    openMock.mockResolvedValueOnce(["C:\\photos", "C:\\photos\\2023"]);
    await user.click(screen.getByRole("button", { name: "Add folders…" }));
    openMock.mockResolvedValueOnce("E:\\sorted");
    await user.click(screen.getByRole("button", { name: "Choose folder…" }));
    await waitFor(() => expect(submitButton()).toBeEnabled());
    routeInvoke(invokeMock, {
      session_create: () => {
        throw backendError("nested_inputs", "raw: C:\\photos", {
          path: "C:\\photos\\2023",
          otherPath: "C:\\photos",
        });
      },
      ...templateHandlers,
    });

    await user.click(submitButton());

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "The input folder C:\\photos\\2023 is inside the input folder C:\\photos.",
    );
    expect(screen.queryByText(/raw:/)).toBeNull();
  });
});

describe("library screen", () => {
  let viewport: ReturnType<typeof stubGridViewport>;
  beforeEach(() => {
    viewport = stubGridViewport({ width: 800, height: 400 });
  });
  afterEach(() => viewport.restore());

  async function openLibrary() {
    const user = userEvent.setup();
    routeInvoke(invokeMock, {
      session_status: () => ({ state: "existing", summary }),
      session_resume: () => session,
      ...libraryHandlers,
    });
    render(Page);
    await user.click(
      await screen.findByRole("button", { name: "Continue session" }),
    );
    await screen.findByRole("heading", { name: "Library" });
    return user;
  }

  it("starts a scan by itself when none is running, and follows it", async () => {
    await openLibrary();

    await waitFor(() => expect(commands()).toContain("scan_start"));
    expect(commands().indexOf("scan_status")).toBeLessThan(
      commands().indexOf("scan_start"),
    );
    expect(await screen.findByRole("button", { name: "Cancel" })).toBeEnabled();

    indexed = 3;
    bus.emit("scan://progress", { phase: "indexing", done: 1, total: 3 });
    expect(await screen.findByText("1 of 3")).toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toHaveAttribute("value", "1");
    await waitFor(() =>
      expect(screen.getByText("3 images")).toBeInTheDocument(),
    );
    expect(await screen.findAllByRole("gridcell")).toHaveLength(3);
  });

  it("attaches to a scan that is already running without starting another", async () => {
    scanStatus = {
      state: "running",
      progress: { phase: "scanning", done: 12, total: null },
      cancelling: false,
    };
    indexed = 5;
    await openLibrary();

    expect(await screen.findByText("12 images found so far")).toBeVisible();
    expect(commands()).not.toContain("scan_start");
    expect(await screen.findByText("5 images")).toBeVisible();
  });

  it("shows the result of the scan and what could not be read", async () => {
    await openLibrary();
    await waitFor(() => expect(commands()).toContain("scan_start"));

    bus.emit("scan://finished", {
      found: 0,
      new: 0,
      updated: 0,
      unchanged: 0,
      removed: 0,
      failed: 0,
      cancelled: false,
      thumbnailsWritten: 0,
      warnings: [{ code: "input_missing", path: "D:\\gone" }],
    });

    expect(await screen.findByText("Scan finished")).toBeVisible();
    expect(screen.getByText("No image found")).toBeVisible();
    expect(screen.getByText("1 warning")).toBeVisible();
    expect(screen.getByText("D:\\gone")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Scan again" }),
    ).toBeInTheDocument();
  });

  it("cancels the scan and offers to scan again", async () => {
    const user = await openLibrary();
    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(commands()).toContain("scan_cancel");

    bus.emit("scan://finished", {
      found: 4,
      new: 4,
      updated: 0,
      unchanged: 0,
      removed: 0,
      failed: 0,
      cancelled: true,
      thumbnailsWritten: 4,
      warnings: [],
    });
    expect(await screen.findByText("Scan cancelled")).toBeVisible();
  });

  it("shows a failed scan with a localised message and retries", async () => {
    const user = await openLibrary();
    await waitFor(() => expect(commands()).toContain("scan_start"));

    bus.emit("scan://failed", { code: "index_database", message: "C:\\raw" });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The photo index could not be read");
    expect(alert).not.toHaveTextContent("raw");

    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(commands().filter((c) => c === "scan_start")).toHaveLength(2);
  });

  it("keeps the session summary reachable", async () => {
    await openLibrary();
    expect(screen.getByText("Session details")).toBeInTheDocument();
    expect(screen.getByText("E:\\sorted")).toBeInTheDocument();
  });

  it("stops listening to the scan when the screen goes away", async () => {
    const { unmount } = render(Page);
    unmount();
    cleanup();
    expect(bus.listenerCount("scan://progress")).toBe(0);
  });
});
