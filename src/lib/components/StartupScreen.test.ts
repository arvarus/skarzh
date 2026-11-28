// @vitest-environment jsdom
import { render, screen, within } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { summary } from "../../test/backend";
import StartupScreen from "./StartupScreen.svelte";
import UnreadableScreen from "./UnreadableScreen.svelte";

function renderStartup(
  props: Partial<{
    resuming: boolean;
    resumeError: { code: string; message: string } | null;
  }> = {},
) {
  const onResume = vi.fn();
  const onNewSession = vi.fn();
  render(StartupScreen, {
    summary,
    pathTemplate: "{year}/{month}/{filename}",
    resuming: false,
    resumeError: null,
    onResume,
    onNewSession,
    ...props,
  });
  return { onResume, onNewSession };
}

describe("StartupScreen", () => {
  it("summarises the previous session before the two choices", () => {
    renderStartup();

    expect(
      screen.getByRole("heading", { level: 1, name: "Welcome back" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Input folders")).toBeInTheDocument();
    expect(screen.getByText("C:\\photos\\2023")).toBeInTheDocument();
    expect(screen.getByText("D:\\camera")).toBeInTheDocument();
    expect(screen.getByText("E:\\sorted")).toBeInTheDocument();
    expect(screen.getByText("{year}/{month}/{filename}")).toBeInTheDocument();
    expect(screen.getByText("Created")).toBeInTheDocument();
    expect(screen.getByText(/2024/)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Continue session" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "New session…" }),
    ).toBeInTheDocument();
  });

  it("uses the singular heading for a single input folder", () => {
    render(StartupScreen, {
      summary: { ...summary, inputFolders: ["C:\\photos"] },
      pathTemplate: "{filename}",
      resuming: false,
      resumeError: null,
      onResume: vi.fn(),
      onNewSession: vi.fn(),
    });

    expect(screen.getByText("Input folder")).toBeInTheDocument();
  });

  it("calls back for each choice", async () => {
    const user = userEvent.setup();
    const { onResume, onNewSession } = renderStartup();

    await user.click(screen.getByRole("button", { name: "Continue session" }));
    await user.click(screen.getByRole("button", { name: "New session…" }));

    expect(onResume).toHaveBeenCalledTimes(1);
    expect(onNewSession).toHaveBeenCalledTimes(1);
  });

  it("can be used with the keyboard", async () => {
    const user = userEvent.setup();
    const { onResume } = renderStartup();

    await user.tab();
    expect(
      screen.getByRole("button", { name: "Continue session" }),
    ).toHaveFocus();
    await user.keyboard("{Enter}");

    expect(onResume).toHaveBeenCalledTimes(1);
  });

  it("moves the focus to the heading when it appears", () => {
    renderStartup();

    expect(screen.getByRole("heading", { level: 1 })).toHaveFocus();
  });

  it("disables the choices while the session is opening", () => {
    renderStartup({ resuming: true });

    expect(screen.getByRole("button", { name: "Opening…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "New session…" })).toBeDisabled();
  });

  it("shows a readable message, not the backend one, when resuming failed", () => {
    renderStartup({
      resumeError: {
        code: "session_corrupted",
        message: "session.json is corrupted: expected value at line 1",
      },
    });

    const alert = screen.getByRole("alert");
    expect(
      within(alert).getByText("The previous session could not be opened."),
    ).toBeInTheDocument();
    expect(
      within(alert).getByText("The saved session data is damaged."),
    ).toBeInTheDocument();
    expect(alert).not.toHaveTextContent("expected value");
  });
});

describe("UnreadableScreen", () => {
  it("explains the problem and only offers a new session", async () => {
    const user = userEvent.setup();
    const onNewSession = vi.fn();
    render(UnreadableScreen, {
      reason: { code: "session_schema_too_new", message: "schema 9" },
      onNewSession,
    });

    expect(
      screen.getByRole("heading", {
        name: "The previous session cannot be resumed",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/The saved session was created by a newer version/),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Continue/ })).toBeNull();
    expect(screen.getAllByRole("button")).toHaveLength(1);

    await user.click(screen.getByRole("button", { name: "New session…" }));
    expect(onNewSession).toHaveBeenCalledTimes(1);
  });
});
