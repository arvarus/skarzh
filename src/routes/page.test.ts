// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
const openMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openMock }));

import { backendError, routeInvoke, session, summary } from "../test/backend";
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

const commands = () => invokeMock.mock.calls.map(([c]) => c as string);

beforeEach(() => {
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
      session_get: () => session,
      session_resume: () => session,
    });
    render(Page);

    expect(
      await screen.findByRole("heading", { name: "Welcome back" }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Continue session" }));

    expect(
      await screen.findByRole("heading", { name: "Session ready" }),
    ).toBeInTheDocument();
    expect(screen.getByText("E:\\sorted")).toBeInTheDocument();
    expect(commands()).toContain("session_resume");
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
      session_get: () => session,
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
      await screen.findByRole("heading", { name: "Session ready" }),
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
});
