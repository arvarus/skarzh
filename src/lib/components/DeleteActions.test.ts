// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import DeleteActions from "./DeleteActions.svelte";

afterEach(cleanup);

function renderActions(
  props: Partial<{
    count: number;
    steps: number;
    progress: { done: number; total: number } | null;
    busy: boolean;
    onDelete: () => Promise<boolean>;
  }> = {},
) {
  const onDelete = props.onDelete ?? vi.fn(async () => true);
  const onStop = vi.fn();
  render(DeleteActions, {
    count: 3,
    steps: 1,
    progress: null,
    busy: false,
    ...props,
    onDelete,
    onStop,
  });
  return { onDelete, onStop };
}

const openButton = (name: string | RegExp) =>
  screen.getByRole("button", { name });

describe("DeleteActions", () => {
  it("is a labelled section whose button says how many images and where the files go", () => {
    renderActions({ count: 3 });
    expect(
      screen.getByRole("region", { name: "Move to the Recycle Bin" }),
    ).toBeInTheDocument();
    const button = openButton("Move these 3 images to the Recycle Bin");
    expect(button).toHaveAccessibleDescription(
      "The files go to the Windows Recycle Bin, from where you can restore them.",
    );
  });

  it("uses the singular for one image", () => {
    renderActions({ count: 1 });
    expect(
      openButton("Move this image to the Recycle Bin"),
    ).toBeInTheDocument();
  });

  it("asks first: the button only opens the confirmation, with the focus on Cancel", async () => {
    const { onDelete } = renderActions({ count: 3 });
    expect(screen.queryByRole("alertdialog")).toBeNull();

    await fireEvent.click(openButton(/^Move these/));

    expect(
      screen.getByRole("alertdialog", {
        name: "Move these 3 images to the Recycle Bin?",
      }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(onDelete).not.toHaveBeenCalled();
  });

  it("Cancel closes the question and moves nothing, the focus goes back to the button", async () => {
    const { onDelete } = renderActions();
    const button = openButton(/^Move these/);
    button.focus();
    await fireEvent.click(button);

    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(onDelete).not.toHaveBeenCalled();
    expect(button).toHaveFocus();
  });

  it("Escape in the question closes only the question", async () => {
    const { onDelete } = renderActions();
    await fireEvent.click(openButton(/^Move these/));
    await fireEvent.keyDown(screen.getByRole("button", { name: "Cancel" }), {
      key: "Escape",
    });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(onDelete).not.toHaveBeenCalled();
  });

  it("Confirm moves, and the dialog closes once it is done", async () => {
    let finish: (done: boolean) => void = () => {};
    const onDelete = vi.fn(
      () => new Promise<boolean>((resolve) => (finish = resolve)),
    );
    renderActions({ onDelete });
    await fireEvent.click(openButton(/^Move these/));

    await fireEvent.click(
      screen.getByRole("button", { name: "Move to the Recycle Bin" }),
    );
    expect(onDelete).toHaveBeenCalledOnce();
    // Running: the dialog stays, with both choices out of reach.
    expect(screen.getByRole("button", { name: "Moving…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();

    finish(true);
    await vi.waitFor(() =>
      expect(screen.queryByRole("alertdialog")).toBeNull(),
    );
  });

  it("asks about the number it was opened with, not the one of a selection that changed", async () => {
    const { rerender } = render(DeleteActions, {
      count: 4,
      steps: 1,
      progress: null,
      busy: false,
      onDelete: vi.fn(async () => true),
      onStop: vi.fn(),
    });
    await fireEvent.click(openButton(/^Move these 4/));
    await rerender({ count: 0 });
    expect(
      screen.getByRole("alertdialog", {
        name: "Move these 4 images to the Recycle Bin?",
      }),
    ).toBeInTheDocument();
  });

  it("closes the question after a failure too, and gives the focus back to the button", async () => {
    const { onDelete } = renderActions({ onDelete: vi.fn(async () => false) });
    const button = openButton(/^Move these/);
    button.focus();
    await fireEvent.click(button);
    await fireEvent.click(
      screen.getByRole("button", { name: "Move to the Recycle Bin" }),
    );
    await vi.waitFor(() =>
      expect(screen.queryByRole("alertdialog")).toBeNull(),
    );
    expect(onDelete).toHaveBeenCalledOnce();
    expect(button).toHaveFocus();
  });

  it("waits while a command runs", () => {
    renderActions({ busy: true });
    expect(openButton(/^Move these/)).toBeDisabled();
  });

  it("says in the hint and in the question how many steps a large selection takes", async () => {
    renderActions({ count: 25_000, steps: 3 });
    const button = openButton(/^Move these 25,000/);
    // Not refused: it is split.
    expect(button).toBeEnabled();
    expect(button).toHaveAccessibleDescription(
      "The files go to the Windows Recycle Bin. This is done in 3 steps of at most 10,000 images.",
    );
    await fireEvent.click(button);
    expect(screen.getByRole("alertdialog")).toHaveAccessibleDescription(
      /in 3 steps/,
    );
  });

  it("lets a run of several steps be stopped from the question", async () => {
    let finish: (done: boolean) => void = () => {};
    const { onStop } = renderActions({
      count: 25_000,
      steps: 3,
      progress: { done: 10_000, total: 25_000 },
      onDelete: vi.fn(
        () => new Promise<boolean>((resolve) => (finish = resolve)),
      ),
    });
    await fireEvent.click(openButton(/^Move these/));
    await fireEvent.click(
      screen.getByRole("button", { name: "Move to the Recycle Bin" }),
    );
    await fireEvent.click(
      screen.getByRole("button", { name: "Stop after this step" }),
    );
    expect(onStop).toHaveBeenCalledOnce();
    finish(true);
    await vi.waitFor(() =>
      expect(screen.queryByRole("alertdialog")).toBeNull(),
    );
  });
});
