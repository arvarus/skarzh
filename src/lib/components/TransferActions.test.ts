// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlannedImage, TransferOperation } from "#lib/library.ts";
import {
  addPlanned,
  defaultChoices,
  emptySummary,
  type TransferPlan,
} from "#lib/transfer.ts";
import TransferActions from "./TransferActions.svelte";

afterEach(cleanup);

function readyPlan(
  count: number,
  operation: TransferOperation = "copy",
): TransferPlan {
  const lines: PlannedImage[] = Array.from({ length: count }, (_, id) => ({
    id,
    status: "ready",
    code: null,
    target: `E:\\sorted\\img-${id}.jpg`,
    dateFallback: false,
  }));
  const summary = emptySummary();
  addPlanned(summary, lines);
  return {
    operation,
    ids: lines.map((l) => l.id),
    state: "ready",
    checked: count,
    error: null,
    summary,
  };
}

function renderActions(
  props: Partial<{
    count: number;
    steps: number;
    operation: TransferOperation;
    plan: TransferPlan | null;
    busy: boolean;
    onPlan: () => Promise<boolean>;
    onSend: () => Promise<boolean>;
  }> = {},
) {
  const count = props.count ?? 3;
  const operation = props.operation ?? "copy";
  const onOperation = vi.fn();
  const onDiscardPlan = vi.fn();
  const onChoose = vi.fn();
  const onChooseAll = vi.fn();
  const onStop = vi.fn();
  const onPlan = props.onPlan ?? vi.fn(async () => true);
  const onSend = props.onSend ?? vi.fn(async () => true);
  const result = render(TransferActions, {
    count,
    steps: 1,
    operation,
    plan: "plan" in props ? (props.plan ?? null) : readyPlan(count, operation),
    choices: defaultChoices(),
    actionable: count,
    progress: null,
    busy: false,
    ...props,
    onOperation,
    onPlan,
    onDiscardPlan,
    onChoose,
    onChooseAll,
    onSend,
    onStop,
  });
  return {
    ...result,
    onOperation,
    onPlan,
    onDiscardPlan,
    onSend,
    onStop,
  };
}

const openButton = (name: string | RegExp) =>
  screen.getByRole("button", { name });

describe("TransferActions", () => {
  it("is a labelled section with the choice of copy or move, copy first", () => {
    renderActions({ count: 3 });
    expect(
      screen.getByRole("region", { name: "Send to the destination" }),
    ).toBeInTheDocument();
    const group = screen.getByRole("group", {
      name: "What to do with the files",
    });
    expect(group).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Copy" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Move" })).not.toBeChecked();
    expect(
      screen.getByRole("radio", { name: "Copy" }),
    ).toHaveAccessibleDescription("The originals stay where they are.");
  });

  it("tells that a move sends the originals to the Recycle Bin", () => {
    renderActions({ operation: "move" });
    expect(screen.getByRole("radio", { name: "Move" })).toBeChecked();
    expect(
      screen.getByRole("radio", { name: "Move" }),
    ).toHaveAccessibleDescription(
      /The originals go to the Windows Recycle Bin, from where you can restore them/,
    );
  });

  it("reports the operation chosen", async () => {
    const { onOperation } = renderActions();
    await fireEvent.click(screen.getByRole("radio", { name: "Move" }));
    expect(onOperation).toHaveBeenCalledWith("move");
  });

  it("names the button after the operation and the number of images", () => {
    renderActions({ count: 3 });
    expect(
      openButton("Copy these 3 images to the destination"),
    ).toBeInTheDocument();
    cleanup();
    renderActions({ count: 1, operation: "move" });
    expect(
      openButton("Move this image to the destination"),
    ).toBeInTheDocument();
  });

  it("mentions the steps only for a selection that takes several calls", () => {
    renderActions({ count: 2500, steps: 3 });
    expect(openButton(/^Copy these/)).toHaveAccessibleDescription(
      "This is done in 3 steps of at most 1,000 images.",
    );
    cleanup();
    renderActions({ count: 3, steps: 1 });
    expect(screen.queryByText(/steps of at most/)).toBeNull();
  });

  it("asks first: the button reads the plan and opens the question, with the focus on Cancel, and sends nothing", async () => {
    const { onPlan, onSend } = renderActions({ count: 3 });
    expect(screen.queryByRole("alertdialog")).toBeNull();

    await fireEvent.click(openButton(/^Copy these/));

    expect(onPlan).toHaveBeenCalledOnce();
    expect(
      await screen.findByRole("alertdialog", {
        name: "Copy these 3 images to the destination?",
      }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("Cancel drops the plan and sends nothing, the focus goes back to the button", async () => {
    const { onSend, onDiscardPlan } = renderActions();
    const button = openButton(/^Copy these/);
    button.focus();
    await fireEvent.click(button);

    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(onDiscardPlan).toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
    expect(button).toHaveFocus();
  });

  it("Escape in the question only closes the question", async () => {
    const { onSend } = renderActions();
    await fireEvent.click(openButton(/^Copy these/));
    const behind = vi.fn();
    window.addEventListener("keydown", behind);

    await fireEvent.keyDown(screen.getByRole("button", { name: "Cancel" }), {
      key: "Escape",
    });
    window.removeEventListener("keydown", behind);

    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(behind).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("sends only when the question is confirmed, then closes it", async () => {
    let finish: (left: boolean) => void = () => {};
    const onSend = vi.fn(
      () => new Promise<boolean>((resolve) => (finish = resolve)),
    );
    renderActions({ onSend });
    await fireEvent.click(openButton(/^Copy these/));

    await fireEvent.click(
      screen.getByRole("button", { name: "Copy to the destination" }),
    );
    expect(onSend).toHaveBeenCalledOnce();
    // The question stays while it runs, the buttons wait.
    expect(screen.getByRole("button", { name: "Sending…" })).toBeDisabled();

    finish(false);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("asks the question for the operation it was opened with", async () => {
    renderActions({ operation: "move", plan: readyPlan(2, "move"), count: 2 });
    await fireEvent.click(openButton(/^Move these/));
    expect(
      await screen.findByRole("alertdialog", {
        name: "Move these 2 images to the destination?",
      }),
    ).toBeInTheDocument();
  });

  it("closes the question when nothing could be planned", async () => {
    const onPlan = vi.fn(async () => false);
    renderActions({ onPlan, plan: null });
    await fireEvent.click(openButton(/^Copy these/));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("waits while a command runs: the button and the choice are disabled", () => {
    renderActions({ busy: true });
    expect(openButton(/^Copy these/)).toBeDisabled();
    expect(screen.getByRole("radio", { name: "Copy" })).toBeDisabled();
    expect(screen.getByRole("radio", { name: "Move" })).toBeDisabled();
  });

  it("drops the plan when the panel goes away", () => {
    const { unmount, onDiscardPlan } = renderActions();
    expect(onDiscardPlan).not.toHaveBeenCalled();
    unmount();
    expect(onDiscardPlan).toHaveBeenCalled();
  });
});
