// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string) => `asset://${encodeURIComponent(path)}`,
}));

import type { PreviewState } from "#lib/image-preview.svelte.ts";
import type { ImageRecord } from "#lib/library.ts";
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
  } = {},
) {
  const onPrevious = vi.fn();
  const onNext = vi.fn();
  const onClose = vi.fn();
  const onRetry = vi.fn();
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
  });
  return { ...result, onPrevious, onNext, onClose, onRetry };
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
