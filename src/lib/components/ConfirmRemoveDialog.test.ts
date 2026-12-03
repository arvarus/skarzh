// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import ConfirmRemoveDialog from "./ConfirmRemoveDialog.svelte";

afterEach(cleanup);

function renderDialog(
  props: Partial<{ count: number; pending: boolean }> = {},
) {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  render(ConfirmRemoveDialog, {
    count: 3,
    pending: false,
    onConfirm,
    onCancel,
    ...props,
  });
  return { onConfirm, onCancel };
}

describe("ConfirmRemoveDialog", () => {
  it("opens as a modal alert dialog that says how many images and that the files stay", () => {
    renderDialog({ count: 3 });

    const dialog = screen.getByRole("alertdialog", {
      name: "Remove these 3 images from the session?",
    });
    expect(dialog).toHaveAttribute("open");
    expect(dialog).toHaveAccessibleDescription(
      /3 images will disappear from the library/,
    );
    expect(dialog).toHaveAccessibleDescription(
      /The files stay on disk: nothing is deleted or moved/,
    );
    expect(dialog).toHaveAccessibleDescription(/You can undo this right after/);
  });

  it("uses the singular for one image", () => {
    renderDialog({ count: 1 });
    expect(
      screen.getByRole("alertdialog", {
        name: "Remove this image from the session?",
      }),
    ).toHaveAccessibleDescription(/1 image will disappear/);
  });

  it("puts the focus on Cancel, the harmless choice", () => {
    renderDialog();
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  });

  it("cancels with the button and with the cancel request, without confirming", async () => {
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

  it("cancels on Escape and keeps the key from the screen behind (it would clear the selection)", async () => {
    const { onConfirm, onCancel } = renderDialog();
    const behind = vi.fn();
    window.addEventListener("keydown", behind);

    await fireEvent.keyDown(screen.getByRole("button", { name: "Cancel" }), {
      key: "Escape",
    });
    window.removeEventListener("keydown", behind);

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(behind).not.toHaveBeenCalled();
  });

  it("confirms only with the explicit button", async () => {
    const user = userEvent.setup();
    const { onConfirm, onCancel } = renderDialog();

    await user.click(
      screen.getByRole("button", { name: "Remove from the session" }),
    );

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("ignores Escape and disables both buttons while removing", async () => {
    const { onCancel } = renderDialog({ pending: true });

    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Removing…" })).toBeDisabled();

    const cancel = new Event("cancel", { cancelable: true });
    screen.getByRole("alertdialog").dispatchEvent(cancel);
    expect(cancel.defaultPrevented).toBe(true);
    await fireEvent.keyDown(screen.getByRole("alertdialog"), {
      key: "Escape",
    });
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("gives the focus back to the opener when it goes away", () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const { unmount } = render(ConfirmRemoveDialog, {
      count: 2,
      pending: false,
      onConfirm: vi.fn(),
      onCancel: vi.fn(),
    });
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    unmount();
    expect(opener).toHaveFocus();
    opener.remove();
  });
});
