// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import ConfirmDeleteDialog from "./ConfirmDeleteDialog.svelte";

afterEach(cleanup);

function renderDialog(
  props: Partial<{
    count: number;
    steps: number;
    progress: { done: number; total: number } | null;
    pending: boolean;
    initialFocus: "cancel" | "confirm";
  }> = {},
) {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  const onStop = vi.fn();
  render(ConfirmDeleteDialog, {
    count: 3,
    steps: 1,
    progress: null,
    pending: false,
    onConfirm,
    onCancel,
    onStop,
    ...props,
  });
  return { onConfirm, onCancel, onStop };
}

describe("ConfirmDeleteDialog", () => {
  it("opens as a modal alert dialog that says how many files go to the Recycle Bin and that skarzh cannot undo it", () => {
    renderDialog({ count: 3 });

    const dialog = screen.getByRole("alertdialog", {
      name: "Move these 3 images to the Recycle Bin?",
    });
    expect(dialog).toHaveAttribute("open");
    expect(dialog).toHaveAccessibleDescription(
      /The 3 files of these images will be moved to the Windows Recycle Bin/,
    );
    expect(dialog).toHaveAccessibleDescription(
      /restore the files from the Recycle Bin in Windows Explorer/,
    );
    expect(dialog).toHaveAccessibleDescription(/skarzh cannot undo this/);
    expect(
      screen.getByRole("button", { name: "Move to the Recycle Bin" }),
    ).toHaveClass("danger");
  });

  it("uses the singular for one image", () => {
    renderDialog({ count: 1 });
    expect(
      screen.getByRole("alertdialog", {
        name: "Move this image to the Recycle Bin?",
      }),
    ).toHaveAccessibleDescription(/The file of this image will be moved/);
    expect(screen.getByRole("alertdialog")).toHaveAccessibleDescription(
      /restore the file from the Recycle Bin/,
    );
  });

  it("only mentions steps for a selection that takes several calls", () => {
    renderDialog({ count: 25_000, steps: 3 });
    expect(screen.getByRole("alertdialog")).toHaveAccessibleDescription(
      /in 3 steps of at most 10,000 images, one after the other. You can stop between two steps/,
    );
  });

  it("does not mention steps for a single call", () => {
    renderDialog({ count: 3, steps: 1 });
    expect(screen.getByRole("alertdialog")).not.toHaveAccessibleDescription(
      /steps/,
    );
  });

  it("puts the focus on Cancel, the harmless choice", () => {
    renderDialog();
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  });

  it("puts the focus on the confirm button when the owner asks for it", () => {
    renderDialog({ initialFocus: "confirm" });
    expect(
      screen.getByRole("button", { name: "Move to the Recycle Bin" }),
    ).toHaveFocus();
  });

  it("still cancels on Escape and with Cancel when the focus starts on confirm", async () => {
    const user = userEvent.setup();
    const { onConfirm, onCancel } = renderDialog({ initialFocus: "confirm" });
    const behind = vi.fn();
    window.addEventListener("keydown", behind);

    await fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    window.removeEventListener("keydown", behind);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(behind).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(2);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("confirms with Enter on the confirm button, and ignores the repeats of a held Enter or Space", async () => {
    const user = userEvent.setup();
    const { onConfirm } = renderDialog({ initialFocus: "confirm" });
    const confirm = screen.getByRole("button", {
      name: "Move to the Recycle Bin",
    });

    // The browser would press the button for these: the dialog cancels them.
    expect(
      await fireEvent.keyDown(confirm, { key: "Enter", repeat: true }),
    ).toBe(false);
    expect(await fireEvent.keyDown(confirm, { key: " ", repeat: true })).toBe(
      false,
    );
    expect(onConfirm).not.toHaveBeenCalled();

    // One deliberate press answers.
    await user.keyboard("{Enter}");
    expect(onConfirm).toHaveBeenCalledTimes(1);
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
      screen.getByRole("button", { name: "Move to the Recycle Bin" }),
    );

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("ignores Escape and disables both buttons while moving a single call", async () => {
    const { onCancel } = renderDialog({ pending: true });

    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Moving…" })).toBeDisabled();
    expect(screen.queryByRole("status")).toBeNull();

    const cancel = new Event("cancel", { cancelable: true });
    screen.getByRole("alertdialog").dispatchEvent(cancel);
    expect(cancel.defaultPrevented).toBe(true);
    await fireEvent.keyDown(screen.getByRole("alertdialog"), {
      key: "Escape",
    });
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("shows the progress of a run of several steps and lets it be stopped once", async () => {
    const { onStop, onCancel } = renderDialog({
      count: 25_000,
      steps: 3,
      pending: true,
      progress: { done: 10_000, total: 25_000 },
    });
    expect(screen.getByRole("status")).toHaveTextContent(
      "10,000 of 25,000 images handled…",
    );
    expect(screen.getByRole("button", { name: "Moving…" })).toBeDisabled();

    await fireEvent.click(
      screen.getByRole("button", { name: "Stop after this step" }),
    );
    expect(onStop).toHaveBeenCalledOnce();
    // The stop is asked once: the button says so and waits.
    const stopping = screen.getByRole("button", { name: "Stopping…" });
    expect(stopping).toBeDisabled();
    await fireEvent.click(stopping);
    expect(onStop).toHaveBeenCalledOnce();
    // It is a stop, not the cancel of the question.
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("gives the focus back to the opener when it goes away", () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const { unmount } = render(ConfirmDeleteDialog, {
      count: 2,
      steps: 1,
      progress: null,
      pending: false,
      onConfirm: vi.fn(),
      onCancel: vi.fn(),
      onStop: vi.fn(),
    });
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    unmount();
    expect(opener).toHaveFocus();
    opener.remove();
  });
});
