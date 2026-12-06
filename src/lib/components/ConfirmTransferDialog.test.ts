// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ConflictChoice,
  PlannedImage,
  TransferOperation,
} from "#lib/library.ts";
import {
  actionableCount,
  addPlanned,
  allChoices,
  defaultChoices,
  emptySummary,
  type TransferChoices,
  type TransferPlan,
} from "#lib/transfer.ts";
import ConfirmTransferDialog from "./ConfirmTransferDialog.svelte";

afterEach(cleanup);

const line = (
  id: number,
  status: PlannedImage["status"],
  extra: Partial<PlannedImage> = {},
): PlannedImage => ({
  id,
  status,
  code: status === "error" ? "file_not_found" : null,
  target: status === "error" ? null : `E:\\sorted\\2024\\07\\img-${id}.jpg`,
  dateFallback: false,
  ...extra,
});

function planOf(
  lines: PlannedImage[],
  extra: Partial<TransferPlan> = {},
): TransferPlan {
  const summary = emptySummary();
  addPlanned(summary, lines);
  return {
    operation: "copy",
    ids: lines.map((l) => l.id),
    state: "ready",
    checked: lines.length,
    error: null,
    summary,
    ...extra,
  };
}

function renderDialog(
  props: Partial<{
    operation: TransferOperation;
    count: number;
    steps: number;
    plan: TransferPlan | null;
    choices: TransferChoices;
    progress: { done: number; total: number } | null;
    pending: boolean;
  }> = {},
) {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  const onStop = vi.fn();
  const onRetry = vi.fn();
  const onChoose = vi.fn<(id: number, choice: ConflictChoice) => void>();
  const onChooseAll = vi.fn<(choice: ConflictChoice) => void>();
  const plan =
    "plan" in props
      ? (props.plan ?? null)
      : planOf([line(1, "ready"), line(2, "ready"), line(3, "ready")]);
  const choices = props.choices ?? defaultChoices();
  const operation = props.operation ?? plan?.operation ?? "copy";
  render(ConfirmTransferDialog, {
    operation,
    count: props.count ?? plan?.ids.length ?? 3,
    steps: props.steps ?? 1,
    plan,
    choices,
    actionable: plan
      ? actionableCount({ operation, summary: plan.summary }, choices)
      : 0,
    progress: props.progress ?? null,
    pending: props.pending ?? false,
    onConfirm,
    onCancel,
    onStop,
    onRetry,
    onChoose,
    onChooseAll,
  });
  return { onConfirm, onCancel, onStop, onRetry, onChoose, onChooseAll };
}

const dialog = () => screen.getByRole("alertdialog");

describe("ConfirmTransferDialog", () => {
  it("opens as a modal alert dialog for a copy, the numbers and an example target before the question is answered", () => {
    renderDialog();

    expect(
      screen.getByRole("alertdialog", {
        name: "Copy these 3 images to the destination?",
      }),
    ).toHaveAttribute("open");
    expect(dialog()).toHaveAccessibleDescription(
      /3 images will be written to the destination/,
    );
    expect(dialog()).toHaveAccessibleDescription(
      /For example: E:\\sorted\\2024\\07\\img-1\.jpg/,
    );
    expect(dialog()).toHaveAccessibleDescription(
      /The originals are not touched/,
    );
    expect(dialog()).toHaveAccessibleDescription(
      /Nothing in the destination is ever overwritten, replaced or deleted/,
    );
    expect(
      screen.getByRole("button", { name: "Copy to the destination" }),
    ).toHaveClass("primary");
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  });

  it("uses the singular for one image", () => {
    renderDialog({ plan: planOf([line(1, "ready")]) });
    expect(
      screen.getByRole("alertdialog", {
        name: "Copy this image to the destination?",
      }),
    ).toBeInTheDocument();
    expect(dialog()).toHaveAccessibleDescription(
      /1 image will be written to the destination/,
    );
  });

  it("says for a move that the originals go to the Recycle Bin, can be restored there and cannot be undone", () => {
    renderDialog({
      plan: planOf([line(1, "ready"), line(2, "ready")], {
        operation: "move",
      }),
    });
    expect(
      screen.getByRole("alertdialog", {
        name: "Move these 2 images to the destination?",
      }),
    ).toBeInTheDocument();
    expect(dialog()).toHaveAccessibleDescription(
      /The originals go to the Windows Recycle Bin once their copies are verified/,
    );
    expect(dialog()).toHaveAccessibleDescription(
      /restore the files from the Recycle Bin in Windows Explorer/,
    );
    expect(dialog()).toHaveAccessibleDescription(/skarzh cannot undo this/);
    expect(
      screen.getByRole("button", { name: "Move to the destination" }),
    ).toHaveClass("danger");
  });

  it("says how many images have no date taken and which date is used", () => {
    renderDialog({
      plan: planOf([
        line(1, "ready", { dateFallback: true }),
        line(2, "ready", { dateFallback: true }),
        line(3, "ready"),
      ]),
    });
    expect(dialog()).toHaveAccessibleDescription(
      /2 images have no date taken: the modification date of their files \(in UTC\)/,
    );
  });

  it("says nothing of dates when every image has one", () => {
    renderDialog();
    expect(dialog()).not.toHaveAccessibleDescription(/no date taken/);
  });

  it("counts the images already there, by operation", () => {
    renderDialog({ plan: planOf([line(1, "ready"), line(2, "alreadyThere")]) });
    expect(dialog()).toHaveAccessibleDescription(
      /1 image is already there \(the very same file\): nothing will be written for it\./,
    );
    cleanup();
    renderDialog({
      plan: planOf([line(1, "ready"), line(2, "alreadyThere")], {
        operation: "move",
      }),
    });
    expect(dialog()).toHaveAccessibleDescription(
      /its original goes to the Recycle Bin/,
    );
  });

  it("counts the images that cannot be sent by reason, from the catalogue", () => {
    renderDialog({
      plan: planOf([
        line(1, "ready"),
        line(2, "error", { code: "file_in_use" }),
        line(3, "error", { code: "file_in_use" }),
        line(4, "error", { code: "outside_output_folder" }),
      ]),
    });
    expect(dialog()).toHaveAccessibleDescription(
      /3 images cannot be sent. They will be left as they are/,
    );
    expect(dialog()).toHaveAccessibleDescription(
      /2 images: Another program is using this file/,
    );
    expect(dialog()).toHaveAccessibleDescription(
      /1 image: The destination of this file is not inside the output folder/,
    );
  });

  it("lists the conflicts with a choice each and reports them, apply to all included", async () => {
    const user = userEvent.setup();
    const { onChoose, onChooseAll } = renderDialog({
      plan: planOf([
        line(1, "ready"),
        line(2, "conflict"),
        line(3, "conflict"),
      ]),
    });
    expect(dialog()).toHaveAccessibleDescription(
      /2 images have another file at their place/,
    );
    expect(
      screen.getByRole("region", {
        name: "Images with another file at their place (2)",
      }),
    ).toBeInTheDocument();

    await user.click(screen.getAllByRole("radio", { name: "Keep both" })[0]!);
    expect(onChoose).toHaveBeenCalledWith(2, "keepBoth");
    await user.click(screen.getByRole("button", { name: "Keep both for all" }));
    expect(onChooseAll).toHaveBeenCalledWith("keepBoth");
  });

  it("has no list of conflicts when there are none", () => {
    renderDialog();
    expect(screen.queryByRole("region")).toBeNull();
  });

  it("says there is nothing to send and disables the confirm button when every image is skipped or in error", () => {
    renderDialog({
      plan: planOf([line(1, "conflict"), line(2, "error")]),
    });
    expect(dialog()).toHaveAccessibleDescription(
      /There is nothing to send with these choices/,
    );
    expect(
      screen.getByRole("button", { name: "Copy to the destination" }),
    ).toBeDisabled();
  });

  it("enables the confirm button once a conflict is kept", () => {
    renderDialog({
      plan: planOf([line(1, "conflict")]),
      choices: allChoices("keepBoth"),
    });
    expect(dialog()).not.toHaveAccessibleDescription(/nothing to send/);
    expect(
      screen.getByRole("button", { name: "Copy to the destination" }),
    ).toBeEnabled();
  });

  it("checks first: a status with the progress, nothing to confirm yet", () => {
    renderDialog({
      plan: planOf([line(1, "ready")], { state: "loading", checked: 400 }),
      count: 2500,
    });
    expect(screen.getByRole("status")).toHaveTextContent(
      "Checking the destination: 400 of 2,500 images…",
    );
    expect(
      screen.getByRole("button", { name: "Copy to the destination" }),
    ).toBeDisabled();
    // Cancel works while the destination is being checked.
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
    expect(dialog()).not.toHaveAccessibleDescription(/will be written/);
  });

  it("announces that the destination was checked", () => {
    renderDialog();
    expect(screen.getByRole("status")).toHaveTextContent(
      "The destination was checked.",
    );
  });

  it("shows a plan that failed by its code, with a way to ask again", async () => {
    const { onRetry } = renderDialog({
      plan: planOf([line(1, "ready")], {
        state: "failed",
        error: { code: "no_session", message: "raw text" },
      }),
    });
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("The destination could not be checked");
    expect(alert).toHaveTextContent("There is no saved session.");
    expect(alert).not.toHaveTextContent("raw text");
    expect(
      screen.getByRole("button", { name: "Copy to the destination" }),
    ).toBeDisabled();

    await fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("only mentions steps for a selection that takes several calls", () => {
    renderDialog({ steps: 3 });
    expect(dialog()).toHaveAccessibleDescription(
      /in 3 steps of at most 1,000 images, one after the other. You can stop between two steps/,
    );
    cleanup();
    renderDialog({ steps: 1 });
    expect(dialog()).not.toHaveAccessibleDescription(/steps/);
  });

  it("cancels with the button, the cancel request and Escape, keeping Escape from the screen behind", async () => {
    const user = userEvent.setup();
    const { onConfirm, onCancel } = renderDialog();
    const behind = vi.fn();
    window.addEventListener("keydown", behind);

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    dialog().dispatchEvent(new Event("cancel", { cancelable: true }));
    expect(onCancel).toHaveBeenCalledTimes(2);
    await fireEvent.keyDown(screen.getByRole("button", { name: "Cancel" }), {
      key: "Escape",
    });
    window.removeEventListener("keydown", behind);

    expect(onCancel).toHaveBeenCalledTimes(3);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(behind).not.toHaveBeenCalled();
  });

  it("confirms only with the explicit button, and ignores the repeats of a held Enter or Space", async () => {
    const user = userEvent.setup();
    const { onConfirm, onCancel } = renderDialog();
    const confirm = screen.getByRole("button", {
      name: "Copy to the destination",
    });

    expect(
      await fireEvent.keyDown(confirm, { key: "Enter", repeat: true }),
    ).toBe(false);
    expect(await fireEvent.keyDown(confirm, { key: " ", repeat: true })).toBe(
      false,
    );
    expect(onConfirm).not.toHaveBeenCalled();

    await user.click(confirm);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("ignores Escape and disables both buttons and the choices while sending a single call", async () => {
    const { onCancel } = renderDialog({
      pending: true,
      plan: planOf([line(1, "ready"), line(2, "conflict")]),
    });

    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Sending…" })).toBeDisabled();
    for (const radio of screen.getAllByRole("radio")) {
      expect(radio).toBeDisabled();
    }
    const cancel = new Event("cancel", { cancelable: true });
    dialog().dispatchEvent(cancel);
    expect(cancel.defaultPrevented).toBe(true);
    await fireEvent.keyDown(dialog(), { key: "Escape" });
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("shows the progress of a run of several steps and lets it be stopped once", async () => {
    const { onStop, onCancel } = renderDialog({
      pending: true,
      steps: 3,
      count: 2500,
      progress: { done: 1000, total: 2500 },
    });
    expect(screen.getByRole("status")).toHaveTextContent(
      "1,000 of 2,500 images handled…",
    );
    await fireEvent.click(
      screen.getByRole("button", { name: "Stop after this step" }),
    );
    expect(onStop).toHaveBeenCalledOnce();
    const stopping = screen.getByRole("button", { name: "Stopping…" });
    expect(stopping).toBeDisabled();
    await fireEvent.click(stopping);
    expect(onStop).toHaveBeenCalledOnce();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("gives the focus back to the opener when it goes away", () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const { unmount } = render(ConfirmTransferDialog, {
      operation: "copy",
      count: 2,
      steps: 1,
      plan: null,
      choices: defaultChoices(),
      actionable: 0,
      progress: null,
      pending: false,
      onConfirm: vi.fn(),
      onCancel: vi.fn(),
      onStop: vi.fn(),
      onRetry: vi.fn(),
      onChoose: vi.fn(),
      onChooseAll: vi.fn(),
    });
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    unmount();
    expect(opener).toHaveFocus();
    opener.remove();
  });
});
