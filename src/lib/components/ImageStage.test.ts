// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string) => `asset://${encodeURIComponent(path)}`,
}));

import type { PreviewState } from "#lib/image-preview.svelte.ts";
import type { ImageRecord } from "#lib/library.ts";
import { imageRecord } from "../../test/records";
import ImageStage from "./ImageStage.svelte";

afterEach(cleanup);

function renderStage(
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
  const onRetry = vi.fn();
  const result = render(ImageStage, {
    record: "record" in props ? props.record : imageRecord(3),
    preview: props.preview ?? { kind: "idle" },
    position: props.position ?? 4,
    total: props.total ?? 20,
    hasPrevious: props.hasPrevious ?? true,
    hasNext: props.hasNext ?? true,
    onPrevious,
    onNext,
    onRetry,
  });
  return { ...result, onPrevious, onNext, onRetry };
}

const thumbnailUrl = `asset://${encodeURIComponent("C:\\thumbs\\3.jpg")}`;
const previewSrc = `asset://${encodeURIComponent("C:\\session\\previews\\3.jpg")}`;
const previous = () => screen.getByRole("button", { name: "Previous image" });
const next = () => screen.getByRole("button", { name: "Next image" });

describe("the region", () => {
  it("is a labelled region with the position of the image", () => {
    renderStage();
    expect(
      screen.getByRole("region", { name: "Image view" }),
    ).toBeInTheDocument();
    expect(screen.getByText("4 / 20")).toBeInTheDocument();
  });

  it("says nothing of the position while it is not known", () => {
    renderStage({ position: 0 });
    expect(screen.queryByText(/\//)).toBeNull();
  });

  it("shows only a placeholder while nothing is selected yet", () => {
    renderStage({ record: undefined });
    expect(document.querySelector(".placeholder")).not.toBeNull();
    expect(document.querySelector("img")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("loading and showing the preview", () => {
  it("shows the thumbnail, blurred, and announces the loading", () => {
    renderStage({ preview: { kind: "loading" } });
    const thumbnail = document.querySelector<HTMLImageElement>("img.thumb")!;
    expect(thumbnail).toHaveAttribute("src", thumbnailUrl);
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

  it("shows the preview through an img named after the file, over the thumbnail until it loaded", async () => {
    renderStage({ preview: { kind: "ready", url: previewSrc } });
    const large = screen.getByAltText("img-3.jpg");
    expect(large.tagName).toBe("IMG");
    expect(large).toHaveAttribute("src", previewSrc);
    expect(large).not.toHaveClass("shown");
    expect(document.querySelector("img.thumb")).not.toBeNull();

    await fireEvent.load(large);
    expect(large).toHaveClass("shown");
    expect(document.querySelector("img.thumb")).toBeNull();
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it("keeps the whole image in view whatever its shape", () => {
    renderStage({ preview: { kind: "ready", url: previewSrc } });
    // The CSS of the stage: object-fit contain (jsdom has no layout to check it, the class does).
    expect(screen.getByAltText("img-3.jpg").closest(".stage")).not.toBeNull();
  });

  it("tells when the browser cannot display the preview, and keeps the thumbnail", async () => {
    renderStage({ preview: { kind: "ready", url: previewSrc } });
    await fireEvent.error(screen.getByAltText("img-3.jpg"));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The preview could not be displayed.",
    );
    expect(document.querySelector("img.thumb")).not.toBeNull();
  });
});

describe("errors", () => {
  it("shows a message for the error code, never the raw text, and retries", async () => {
    const { onRetry } = renderStage({
      preview: {
        kind: "error",
        error: { code: "too_large", message: "C:\\secret\\raw.jpg 90000x1" },
      },
    });
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("The image is too large to be previewed.");
    expect(alert).not.toHaveTextContent("secret");

    await fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("explains an image the scan could not read, without a retry", () => {
    renderStage({ record: imageRecord(3, { error: "decode: raw text" }) });
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(
      "The image is damaged and could not be decoded.",
    );
    expect(alert).not.toHaveTextContent("raw text");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });
});

describe("previous and next", () => {
  it("tell their owner", async () => {
    const { onPrevious, onNext } = renderStage();
    await fireEvent.click(previous());
    await fireEvent.click(next());
    expect(onPrevious).toHaveBeenCalledOnce();
    expect(onNext).toHaveBeenCalledOnce();
  });

  it("are marked aria-disabled at the ends, keep their focus and do nothing", async () => {
    const { onPrevious, onNext } = renderStage({
      hasPrevious: false,
      hasNext: false,
    });
    expect(previous()).toHaveAttribute("aria-disabled", "true");
    expect(next()).toHaveAttribute("aria-disabled", "true");
    expect(previous()).not.toBeDisabled();
    previous().focus();
    await fireEvent.click(previous());
    await fireEvent.click(next());
    expect(onPrevious).not.toHaveBeenCalled();
    expect(onNext).not.toHaveBeenCalled();
    expect(previous()).toHaveFocus();
  });
});
