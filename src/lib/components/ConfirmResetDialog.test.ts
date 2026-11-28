// @vitest-environment jsdom
import { render, screen } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import ConfirmResetDialog from "./ConfirmResetDialog.svelte";

function renderDialog(
  props: Partial<{
    pending: boolean;
    error: { code: string; message: string } | null;
  }> = {},
) {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  render(ConfirmResetDialog, {
    pending: false,
    error: null,
    onConfirm,
    onCancel,
    ...props,
  });
  return { onConfirm, onCancel };
}

describe("ConfirmResetDialog", () => {
  it("opens as a modal alert dialog with an accessible name and description", () => {
    renderDialog();

    const dialog = screen.getByRole("alertdialog", {
      name: "Start a new session?",
    });
    expect(dialog).toHaveAttribute("open");
    expect(dialog).toHaveAccessibleDescription(
      /permanently deletes what skarzh keeps/,
    );
  });

  it("states exactly what is deleted and that the photos are never touched", () => {
    renderDialog();

    for (const text of [
      "the settings (input folders, output folder, path template)",
      "the thumbnails cache",
      "the computed hashes",
      "the scan data",
    ]) {
      expect(screen.getByText(text)).toBeInTheDocument();
    }
    expect(
      screen.getByText(
        "Your photos are never touched: nothing is deleted or modified in the input and output folders.",
      ),
    ).toBeInTheDocument();
  });

  it("puts the focus on Cancel, the harmless choice", () => {
    renderDialog();

    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  });

  it("cancels with the button and with Escape, without confirming", async () => {
    const user = userEvent.setup();
    const { onConfirm, onCancel } = renderDialog();

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(1);

    screen
      .getByRole("alertdialog")
      .dispatchEvent(new Event("cancel", { cancelable: true }));
    expect(onCancel).toHaveBeenCalledTimes(2);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("confirms only with the explicit destructive button", async () => {
    const user = userEvent.setup();
    const { onConfirm, onCancel } = renderDialog();

    await user.click(
      screen.getByRole("button", { name: "Delete and start a new session" }),
    );

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("ignores Escape and disables both buttons while deleting", () => {
    const { onCancel } = renderDialog({ pending: true });

    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Deleting…" })).toBeDisabled();

    const escape = new Event("cancel", { cancelable: true });
    screen.getByRole("alertdialog").dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(true);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("shows why the deletion failed and stays open", () => {
    renderDialog({
      error: { code: "reset_unsafe", message: "refusing to delete C:\\x" },
    });

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(
      "The previous session could not be deleted.",
    );
    expect(alert).toHaveTextContent("Nothing was deleted.");
    expect(alert).not.toHaveTextContent("C:\\x");
  });

  it("gives the focus back to the button that opened it", () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();

    const { unmount } = render(ConfirmResetDialog, {
      pending: false,
      error: null,
      onConfirm: vi.fn(),
      onCancel: vi.fn(),
    });
    expect(opener).not.toHaveFocus();

    unmount();
    expect(opener).toHaveFocus();
    opener.remove();
  });
});
