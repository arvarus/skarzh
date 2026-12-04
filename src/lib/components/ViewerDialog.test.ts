// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string) => `asset://${encodeURIComponent(path)}`,
}));

import type { PreviewState } from "#lib/image-preview.svelte.ts";
import type { ImageRecord } from "#lib/library.ts";
import type { DeleteOutcome } from "#lib/library-view.svelte.ts";
import { backendError } from "../../test/backend";
import { imageRecord } from "../../test/records";
import ViewerDialog from "./ViewerDialog.svelte";

afterEach(cleanup);

function renderViewer(
  props: {
    record?: ImageRecord | undefined;
    preview?: PreviewState;
    position?: number;
    total?: number;
    hasPrevious?: boolean;
    hasNext?: boolean;
    canDelete?: boolean;
    deleteOutcome?: DeleteOutcome | null;
    onDelete?: (id: number) => Promise<boolean>;
  } = {},
) {
  const onPrevious = vi.fn();
  const onNext = vi.fn();
  const onClose = vi.fn();
  const onRetry = vi.fn();
  const onDelete = vi.fn(props.onDelete ?? (async () => true));
  const onDismissDelete = vi.fn();
  const result = render(ViewerDialog, {
    record: "record" in props ? props.record : imageRecord(3),
    preview: props.preview ?? { kind: "idle" },
    position: props.position ?? 4,
    total: props.total ?? 20,
    hasPrevious: props.hasPrevious ?? true,
    hasNext: props.hasNext ?? true,
    onPrevious,
    onNext,
    onClose,
    onRetry,
    canDelete: props.canDelete ?? true,
    deleteOutcome: props.deleteOutcome ?? null,
    onDelete,
    onDismissDelete,
  });
  return {
    ...result,
    onPrevious,
    onNext,
    onClose,
    onRetry,
    onDelete,
    onDismissDelete,
  };
}

const dialog = () => document.querySelector("dialog")!;
const thumbnailUrl = `asset://${encodeURIComponent("C:\\thumbs\\3.jpg")}`;
const previewSrc = `asset://${encodeURIComponent("C:\\session\\previews\\3.jpg")}`;
const previous = () => screen.getByRole("button", { name: "Previous image" });
const next = () => screen.getByRole("button", { name: "Next image" });

describe("the dialog", () => {
  it("is a modal dialog named after the image, opened and focused when it appears", () => {
    renderViewer();
    expect(dialog()).toHaveAttribute("open");
    expect(
      screen.getByRole("dialog", { name: "img-3.jpg" }),
    ).toBeInTheDocument();
    expect(dialog()).toHaveFocus();
  });

  it("opens with the focus on the dialog, not on a button a held key could press", () => {
    renderViewer();
    expect(document.activeElement?.tagName).toBe("DIALOG");
  });

  it("shows the position among the images", () => {
    renderViewer({ position: 4, total: 20 });
    expect(dialog()).toHaveTextContent("4 / 20");
  });

  it("says it is loading while the record is not there yet", () => {
    renderViewer({ record: undefined });
    expect(
      screen.getByRole("heading", { name: "Loading the image…" }),
    ).toBeInTheDocument();
    expect(document.querySelector("img")).toBeNull();
  });

  it("gives the focus back to the element that had it when it goes away", () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const { unmount } = renderViewer();
    expect(opener).not.toHaveFocus();
    unmount();
    expect(opener).toHaveFocus();
    opener.remove();
  });
});

describe("closing", () => {
  it("closes with the button", async () => {
    const { onClose } = renderViewer();
    await fireEvent.click(
      screen.getByRole("button", { name: "Close the full screen view" }),
    );
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("closes with Escape, and keeps the key from the screen behind", async () => {
    const { onClose } = renderViewer();
    const behind = vi.fn();
    window.addEventListener("keydown", behind);
    const notPrevented = await fireEvent.keyDown(dialog(), { key: "Escape" });
    window.removeEventListener("keydown", behind);
    expect(onClose).toHaveBeenCalledOnce();
    expect(notPrevented).toBe(false);
    expect(behind).not.toHaveBeenCalled();
  });

  it("lets its owner decide when the browser asks to close it", async () => {
    const { onClose } = renderViewer();
    const cancel = new Event("cancel", { cancelable: true });
    await fireEvent(dialog(), cancel);
    expect(cancel.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledOnce();
    expect(dialog()).toHaveAttribute("open");
  });
});

describe("navigation", () => {
  it("goes to the previous and the next image with the buttons", async () => {
    const { onPrevious, onNext } = renderViewer();
    await fireEvent.click(previous());
    await fireEvent.click(next());
    expect(onPrevious).toHaveBeenCalledOnce();
    expect(onNext).toHaveBeenCalledOnce();
  });

  it("goes to the previous and the next image with the arrow keys", async () => {
    const { onPrevious, onNext } = renderViewer();
    expect(await fireEvent.keyDown(dialog(), { key: "ArrowLeft" })).toBe(false);
    expect(await fireEvent.keyDown(dialog(), { key: "ArrowRight" })).toBe(
      false,
    );
    expect(onPrevious).toHaveBeenCalledOnce();
    expect(onNext).toHaveBeenCalledOnce();
  });

  it("ignores the arrows with a modifier key", async () => {
    const { onPrevious, onNext } = renderViewer();
    await fireEvent.keyDown(dialog(), { key: "ArrowLeft", altKey: true });
    await fireEvent.keyDown(dialog(), { key: "ArrowRight", ctrlKey: true });
    expect(onPrevious).not.toHaveBeenCalled();
    expect(onNext).not.toHaveBeenCalled();
  });

  it("marks the first image: nothing before it, and the button keeps the focus", async () => {
    const { onPrevious } = renderViewer({ hasPrevious: false });
    expect(previous()).toHaveAttribute("aria-disabled", "true");
    expect(previous()).not.toBeDisabled();
    expect(next()).not.toHaveAttribute("aria-disabled");
    previous().focus();
    await fireEvent.click(previous());
    await fireEvent.keyDown(dialog(), { key: "ArrowLeft" });
    expect(onPrevious).not.toHaveBeenCalled();
    expect(previous()).toHaveFocus();
  });

  it("marks the last image: nothing after it", async () => {
    const { onNext } = renderViewer({ hasNext: false });
    expect(next()).toHaveAttribute("aria-disabled", "true");
    await fireEvent.click(next());
    await fireEvent.keyDown(dialog(), { key: "ArrowRight" });
    expect(onNext).not.toHaveBeenCalled();
  });
});

const outcome = (patch: Partial<DeleteOutcome> = {}): DeleteOutcome => ({
  requested: 1,
  moved: 0,
  failed: [],
  error: null,
  stopped: false,
  notTried: 0,
  ...patch,
});
const deleteButton = () =>
  screen.getByRole("button", { name: "Move this image to the Recycle Bin" });
const question = () => screen.queryByRole("alertdialog");
const confirmButton = () =>
  within(screen.getByRole("alertdialog")).getByRole("button", {
    name: "Move to the Recycle Bin",
  });
const cancelButton = () =>
  within(screen.getByRole("alertdialog")).getByRole("button", {
    name: "Cancel",
  });

describe("moving the image to the Recycle Bin", () => {
  it("has a button in the bar, with its shortcut, that only asks", async () => {
    const { onDelete } = renderViewer();
    expect(deleteButton()).toHaveAttribute("aria-keyshortcuts", "Delete");
    expect(deleteButton()).not.toHaveAttribute("aria-disabled");
    expect(deleteButton().closest("header")).not.toBeNull();

    await fireEvent.click(deleteButton());

    expect(
      screen.getByRole("alertdialog", {
        name: "Move this image to the Recycle Bin?",
      }),
    ).toBeInTheDocument();
    expect(onDelete).not.toHaveBeenCalled();
  });

  it("asks with the Delete key, with the focus on the confirm button, and nothing moves yet", async () => {
    const { onDelete } = renderViewer();
    expect(await fireEvent.keyDown(dialog(), { key: "Delete" })).toBe(false);

    expect(question()).not.toBeNull();
    expect(confirmButton()).toHaveFocus();
    expect(onDelete).not.toHaveBeenCalled();
  });

  it("keeps the focus on Cancel when the question comes from the button", async () => {
    renderViewer();
    await fireEvent.click(deleteButton());
    expect(cancelButton()).toHaveFocus();
  });

  it("asks once: the repeats of a held Delete, Shift+Delete and other modifiers do nothing", async () => {
    renderViewer();
    await fireEvent.keyDown(dialog(), { key: "Delete", repeat: true });
    await fireEvent.keyDown(dialog(), { key: "Delete", shiftKey: true });
    await fireEvent.keyDown(dialog(), { key: "Delete", ctrlKey: true });
    expect(question()).toBeNull();

    await fireEvent.keyDown(dialog(), { key: "Delete" });
    expect(question()).not.toBeNull();
    // The repeats that follow land on the question: they open nothing more and press nothing.
    await fireEvent.keyDown(confirmButton(), { key: "Delete", repeat: true });
    expect(screen.getAllByRole("alertdialog")).toHaveLength(1);
  });

  it("moves the image the question was about when confirmed with Enter", async () => {
    const user = userEvent.setup();
    const { onDelete } = renderViewer({ record: imageRecord(7) });
    await fireEvent.keyDown(dialog(), { key: "Delete" });

    await user.keyboard("{Enter}");

    expect(onDelete).toHaveBeenCalledExactlyOnceWith(7);
    await waitFor(() => expect(question()).toBeNull());
  });

  it("does not move anything on a held Enter, nor on Space repeats", async () => {
    const { onDelete } = renderViewer();
    await fireEvent.keyDown(dialog(), { key: "Delete" });
    await fireEvent.keyDown(confirmButton(), { key: "Enter", repeat: true });
    await fireEvent.keyDown(confirmButton(), { key: " ", repeat: true });
    expect(onDelete).not.toHaveBeenCalled();
    expect(question()).not.toBeNull();
  });

  it("Escape closes only the question: the view stays open and does not hear the key", async () => {
    const { onClose, onDelete } = renderViewer();
    await fireEvent.keyDown(dialog(), { key: "Delete" });
    const behind = vi.fn();
    window.addEventListener("keydown", behind);

    const notPrevented = await fireEvent.keyDown(confirmButton(), {
      key: "Escape",
    });
    window.removeEventListener("keydown", behind);

    expect(notPrevented).toBe(false);
    expect(question()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(onDelete).not.toHaveBeenCalled();
    expect(behind).not.toHaveBeenCalled();
    expect(dialog()).toHaveAttribute("open");
  });

  it("ignores the other keys of the view while the question is open", async () => {
    const { onPrevious, onNext, onClose } = renderViewer();
    await fireEvent.keyDown(dialog(), { key: "Delete" });

    await fireEvent.keyDown(confirmButton(), { key: "ArrowLeft" });
    await fireEvent.keyDown(confirmButton(), { key: "ArrowRight" });
    await fireEvent.keyDown(dialog(), { key: "Escape" });
    const cancel = new Event("cancel", { cancelable: true });
    await fireEvent(dialog(), cancel);

    expect(onPrevious).not.toHaveBeenCalled();
    expect(onNext).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(cancel.defaultPrevented).toBe(true);
  });

  it("gives the focus back to the view when the question is cancelled, and its keys work again", async () => {
    const { onNext, onClose } = renderViewer();
    await fireEvent.keyDown(dialog(), { key: "Delete" });
    await fireEvent.keyDown(confirmButton(), { key: "Escape" });

    expect(dialog()).toHaveFocus();
    await fireEvent.keyDown(dialog(), { key: "ArrowRight" });
    expect(onNext).toHaveBeenCalledOnce();
    await fireEvent.keyDown(dialog(), { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("gives the focus back to the button that asked when Cancel is pressed", async () => {
    renderViewer();
    deleteButton().focus();
    await fireEvent.click(deleteButton());
    await fireEvent.click(cancelButton());
    expect(question()).toBeNull();
    expect(deleteButton()).toHaveFocus();
  });

  it("keeps the focus on the view itself once the image was moved and another one is shown", async () => {
    renderViewer();
    deleteButton().focus();
    await fireEvent.click(deleteButton());
    await fireEvent.click(confirmButton());

    await waitFor(() => expect(question()).toBeNull());
    await waitFor(() => expect(dialog()).toHaveFocus());
  });

  it("puts the focus on the view itself, not on a button, when nothing was moved", async () => {
    renderViewer({ onDelete: async () => false });
    // The opener is a control a held Enter would press.
    const close = screen.getByRole("button", {
      name: "Close the full screen view",
    });
    close.focus();
    await fireEvent.click(deleteButton());
    await fireEvent.click(confirmButton());

    await waitFor(() => expect(question()).toBeNull());
    await waitFor(() => expect(dialog()).toHaveFocus());
    expect(close).not.toHaveFocus();
  });

  it("asks the backend once even when confirmed twice in a row", async () => {
    let finish: (moved: boolean) => void = () => {};
    const { onDelete } = renderViewer({
      onDelete: () => new Promise((resolve) => (finish = resolve)),
    });
    await fireEvent.click(deleteButton());
    const confirm = confirmButton();
    await fireEvent.click(confirm);
    await fireEvent.click(confirm);
    expect(onDelete).toHaveBeenCalledOnce();
    finish(true);
    await waitFor(() => expect(question()).toBeNull());
  });

  it("disables the confirmation while the move runs", async () => {
    let finish: (moved: boolean) => void = () => {};
    const { onDelete } = renderViewer({
      onDelete: () => new Promise((resolve) => (finish = resolve)),
    });
    await fireEvent.click(deleteButton());
    await fireEvent.click(confirmButton());

    expect(screen.getByRole("button", { name: "Moving…" })).toBeDisabled();
    expect(onDelete).toHaveBeenCalledOnce();
    finish(true);
    await waitFor(() => expect(question()).toBeNull());
  });

  it("does nothing while it cannot (a command runs, or no image is known), and keeps the focus where it is", async () => {
    const { onDelete } = renderViewer({ canDelete: false });
    expect(deleteButton()).toHaveAttribute("aria-disabled", "true");
    expect(deleteButton()).not.toBeDisabled();
    deleteButton().focus();

    await fireEvent.click(deleteButton());
    expect(await fireEvent.keyDown(dialog(), { key: "Delete" })).toBe(false);

    expect(question()).toBeNull();
    expect(onDelete).not.toHaveBeenCalled();
    expect(deleteButton()).toHaveFocus();
  });

  it("does nothing while the image is not loaded", async () => {
    renderViewer({ record: undefined });
    await fireEvent.keyDown(dialog(), { key: "Delete" });
    await fireEvent.click(deleteButton());
    expect(question()).toBeNull();
  });

  it("keeps the Tab cycle through the controls (delete, close, previous, next)", () => {
    renderViewer();
    const order = [...dialog().querySelectorAll("button")].map(
      (button) => button.getAttribute("aria-label") ?? button.textContent,
    );
    expect(order).toEqual([
      "Move this image to the Recycle Bin",
      "Close the full screen view",
      "Previous image",
      "Next image",
    ]);
  });

  it("says what was moved in the status line, with no alert", () => {
    renderViewer({ deleteOutcome: outcome({ moved: 1 }) });
    expect(screen.getByRole("status")).toHaveTextContent(
      "1 image moved to the Recycle Bin.",
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
  });

  it("shows why the image could not be moved, by code, and can be dismissed", async () => {
    const { onDismissDelete } = renderViewer({
      deleteOutcome: outcome({ failed: [{ code: "file_in_use", count: 1 }] }),
    });
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("1 image could not be moved");
    expect(alert).toHaveTextContent(
      "Another program is using this file. Close it, then try again.",
    );

    await fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDismissDelete).toHaveBeenCalledOnce();
  });

  it("keeps the keyboard in the view when the alert is dismissed (its button goes away)", async () => {
    const { onDismissDelete, rerender } = renderViewer({
      deleteOutcome: outcome({ failed: [{ code: "file_in_use", count: 1 }] }),
    });
    const dismiss = screen.getByRole("button", { name: "Dismiss" });
    dismiss.focus();

    await fireEvent.click(dismiss);
    expect(onDismissDelete).toHaveBeenCalledOnce();
    // The owner forgets the outcome: the button leaves the page.
    await rerender({ deleteOutcome: null });

    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
    await waitFor(() => expect(dialog()).toHaveFocus());
  });

  it("shows a failed call by its code, never the backend text", () => {
    renderViewer({
      deleteOutcome: outcome({
        error: backendError("delete_cancelled", "raw text"),
        notTried: 1,
      }),
    });
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("The session was reset");
    expect(alert).not.toHaveTextContent("raw text");
  });
});

describe("the image", () => {
  it("shows the thumbnail, blurred, and announces the loading", () => {
    renderViewer({ preview: { kind: "loading" } });
    const thumbnail = document.querySelector<HTMLImageElement>("img.thumb")!;
    expect(thumbnail).toHaveAttribute("src", thumbnailUrl);
    expect(thumbnail).toHaveAttribute("alt", "");
    expect(thumbnail).toHaveClass("blurred");
    expect(screen.getByRole("status")).toHaveTextContent(
      "Loading the preview…",
    );
    expect(document.querySelector(".stage")).toHaveAttribute(
      "aria-busy",
      "true",
    );
    expect(document.querySelector("img.full")).toBeNull();
  });

  it("shows the preview through an img, hidden until it has loaded", async () => {
    renderViewer({ preview: { kind: "ready", url: previewSrc } });
    const image = document.querySelector<HTMLImageElement>("img.full")!;
    expect(image).toHaveAttribute("src", previewSrc);
    expect(image).toHaveAttribute("alt", "img-3.jpg");
    expect(image).not.toHaveClass("shown");
    expect(document.querySelector("img.thumb")).toHaveClass("blurred");

    await fireEvent.load(image);
    expect(image).toHaveClass("shown");
    expect(document.querySelector("img.thumb")).toBeNull();
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("only ever shows images through img elements", () => {
    renderViewer({ preview: { kind: "ready", url: previewSrc } });
    expect(
      dialog().querySelectorAll("canvas, video, object, embed, iframe"),
    ).toHaveLength(0);
    expect(dialog().querySelectorAll("img")).toHaveLength(2);
  });

  it("says the preview could not be displayed when the browser gives up", async () => {
    renderViewer({ preview: { kind: "ready", url: previewSrc } });
    await fireEvent.error(document.querySelector("img.full")!);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The preview could not be displayed.",
    );
    expect(document.querySelector("img.full")).toBeNull();
  });

  it("falls back to a placeholder when the thumbnail cannot be shown either", async () => {
    renderViewer({ preview: { kind: "loading" } });
    await fireEvent.error(document.querySelector("img.thumb")!);
    expect(document.querySelector("img")).toBeNull();
    expect(document.querySelector(".placeholder")).not.toBeNull();
  });
});

describe("failures", () => {
  it("shows a message for the error code, never the raw text, and retries", async () => {
    const { onRetry } = renderViewer({
      preview: {
        kind: "error",
        error: backendError("decode", "raw backend text"),
      },
    });
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(
      "The image is damaged and could not be decoded.",
    );
    expect(alert).not.toHaveTextContent("raw backend text");
    expect(screen.getByRole("status")).toBeEmptyDOMElement();

    await fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("explains an image the scan could not read, with no preview to retry", () => {
    renderViewer({
      record: imageRecord(3, {
        error: "too_large: 20000x20000",
        thumbnail: null,
        thumbnailPath: null,
      }),
      preview: { kind: "idle" },
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The image is too large to be processed.",
    );
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(document.querySelector("img")).toBeNull();
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });
});
