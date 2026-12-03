// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import RemoveActions from "./RemoveActions.svelte";

afterEach(cleanup);

function renderActions(
  props: Partial<{
    count: number;
    tooLarge: boolean;
    busy: boolean;
    onRemove: () => Promise<boolean>;
  }> = {},
) {
  const onRemove = props.onRemove ?? vi.fn(async () => true);
  render(RemoveActions, {
    count: 3,
    tooLarge: false,
    busy: false,
    ...props,
    onRemove,
  });
  return { onRemove };
}

const openButton = (name: string | RegExp) =>
  screen.getByRole("button", { name });

describe("RemoveActions", () => {
  it("is a labelled section whose button says how many images and that the files stay", () => {
    renderActions({ count: 3 });
    expect(
      screen.getByRole("region", { name: "Remove from the session" }),
    ).toBeInTheDocument();
    const button = openButton("Remove these 3 images from the session");
    expect(button).toHaveAccessibleDescription(
      "The files stay on disk. You can undo it right after.",
    );
  });

  it("uses the singular for one image", () => {
    renderActions({ count: 1 });
    expect(
      openButton("Remove this image from the session"),
    ).toBeInTheDocument();
  });

  it("asks first: the button only opens the confirmation, with the focus on Cancel", async () => {
    const { onRemove } = renderActions({ count: 3 });
    expect(screen.queryByRole("alertdialog")).toBeNull();

    await fireEvent.click(openButton(/^Remove these/));

    expect(
      screen.getByRole("alertdialog", {
        name: "Remove these 3 images from the session?",
      }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(onRemove).not.toHaveBeenCalled();
  });

  it("Cancel closes the question and removes nothing, the focus goes back to the button", async () => {
    const { onRemove } = renderActions();
    const button = openButton(/^Remove these/);
    button.focus();
    await fireEvent.click(button);

    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(onRemove).not.toHaveBeenCalled();
    expect(button).toHaveFocus();
  });

  it("Escape in the question closes only the question", async () => {
    const { onRemove } = renderActions();
    await fireEvent.click(openButton(/^Remove these/));
    await fireEvent.keyDown(screen.getByRole("button", { name: "Cancel" }), {
      key: "Escape",
    });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(onRemove).not.toHaveBeenCalled();
  });

  it("Confirm removes, and the dialog closes once it is done", async () => {
    let finish: (done: boolean) => void = () => {};
    const onRemove = vi.fn(
      () => new Promise<boolean>((resolve) => (finish = resolve)),
    );
    renderActions({ onRemove });
    await fireEvent.click(openButton(/^Remove these/));

    await fireEvent.click(
      screen.getByRole("button", { name: "Remove from the session" }),
    );
    expect(onRemove).toHaveBeenCalledOnce();
    // Running: the dialog stays, with both choices out of reach.
    expect(screen.getByRole("button", { name: "Removing…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();

    finish(true);
    await vi.waitFor(() =>
      expect(screen.queryByRole("alertdialog")).toBeNull(),
    );
  });

  it("asks about the number it was opened with, not the one of a selection that went away", async () => {
    const { rerender } = render(RemoveActions, {
      count: 4,
      tooLarge: false,
      busy: false,
      onRemove: vi.fn(async () => true),
    });
    await fireEvent.click(openButton(/^Remove these 4/));
    await rerender({ count: 0 });
    expect(
      screen.getByRole("alertdialog", {
        name: "Remove these 4 images from the session?",
      }),
    ).toBeInTheDocument();
  });

  it("closes the question after a failure too, and gives the focus back to the button", async () => {
    const { onRemove } = renderActions({ onRemove: vi.fn(async () => false) });
    const button = openButton(/^Remove these/);
    button.focus();
    await fireEvent.click(button);
    await fireEvent.click(
      screen.getByRole("button", { name: "Remove from the session" }),
    );
    await vi.waitFor(() =>
      expect(screen.queryByRole("alertdialog")).toBeNull(),
    );
    expect(onRemove).toHaveBeenCalledOnce();
    expect(button).toHaveFocus();
  });

  it("waits while a command runs", () => {
    renderActions({ busy: true });
    expect(openButton(/^Remove these/)).toBeDisabled();
  });

  it("is disabled for a selection too large to remove at once, and says why", () => {
    renderActions({ count: 100_001, tooLarge: true });
    const button = openButton(/^Remove these 100,001/);
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(
      "At most 100,000 images can be removed at once: select fewer images.",
    );
  });
});
