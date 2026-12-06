// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { createRawSnippet } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string) => `asset://${encodeURIComponent(path)}`,
}));

import type { PreviewState } from "#lib/image-preview.svelte.ts";
import type { ImageRecord } from "#lib/library.ts";
import { imageRecord } from "../../test/records";
import PreviewPanel from "./PreviewPanel.svelte";

afterEach(cleanup);

function renderPanel(
  props: {
    record?: ImageRecord | undefined;
    preview?: PreviewState;
  } = {},
) {
  const onClose = vi.fn();
  const onRetry = vi.fn();
  const result = render(PreviewPanel, {
    record: "record" in props ? props.record : imageRecord(3),
    preview: props.preview ?? { kind: "idle" },
    onClose,
    onRetry,
  });
  return { ...result, onClose, onRetry };
}

const thumbnailUrl = `asset://${encodeURIComponent("C:\\thumbs\\3.jpg")}`;
const previewSrc = `asset://${encodeURIComponent("C:\\session\\previews\\3.jpg")}`;

describe("landmark and heading", () => {
  it("is a labelled complementary region with the file name as heading", () => {
    renderPanel();
    expect(
      screen.getByRole("complementary", { name: "Selected image" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 2, name: "img-3.jpg" }),
    ).toBeInTheDocument();
  });

  it("has a close button that tells its owner", async () => {
    const { onClose } = renderPanel();
    await fireEvent.click(
      screen.getByRole("button", { name: "Close the panel" }),
    );
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("says it is loading while the record is not there yet", () => {
    renderPanel({ record: undefined });
    expect(
      screen.getByRole("heading", { name: "Loading the image…" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("term")).toBeNull();
  });
});

describe("loading", () => {
  it("shows the thumbnail, blurred, and announces the loading", () => {
    renderPanel({ preview: { kind: "loading" } });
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
    expect(document.querySelector("img.large")).toBeNull();
  });

  it("shows a placeholder when there is no thumbnail either", () => {
    renderPanel({
      record: imageRecord(3, { thumbnail: null, thumbnailPath: null }),
      preview: { kind: "loading" },
    });
    expect(document.querySelector("img.thumb")).toBeNull();
    expect(document.querySelector(".placeholder")).not.toBeNull();
  });
});

describe("ready", () => {
  it("shows the preview through an img named after the file, over the thumbnail until it loaded", async () => {
    renderPanel({ preview: { kind: "ready", url: previewSrc } });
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

  it("tells when the browser cannot display the preview, and keeps the thumbnail", async () => {
    renderPanel({ preview: { kind: "ready", url: previewSrc } });
    await fireEvent.error(screen.getByAltText("img-3.jpg"));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The preview could not be displayed.",
    );
    expect(screen.queryByAltText("img-3.jpg")).toBeNull();
    expect(document.querySelector("img.thumb")).not.toBeNull();
  });
});

describe("errors", () => {
  it("shows a message for the error code, never the raw text, and retries", async () => {
    const { onRetry } = renderPanel({
      preview: {
        kind: "error",
        error: { code: "too_large", message: "C:\\secret\\raw.jpg 90000x1" },
      },
    });
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("The image is too large to be previewed.");
    expect(alert).not.toHaveTextContent("secret");
    expect(screen.getByRole("status")).toBeEmptyDOMElement();

    await fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("explains an i/o failure as a preview problem", () => {
    renderPanel({
      preview: { kind: "error", error: { code: "io", message: "raw" } },
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The preview could not be created.",
    );
  });

  it("shows the message of an image the scan could not process, and no retry", () => {
    renderPanel({
      record: imageRecord(3, {
        error: "decode: C:\\secret\\img-3.jpg is broken",
        thumbnail: null,
        thumbnailPath: null,
      }),
      preview: { kind: "idle" },
    });
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(
      "The image is damaged and could not be decoded.",
    );
    expect(alert).not.toHaveTextContent("secret");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByText(/secret/)).toBeNull();
    // The details of the index are still there.
    expect(screen.getByText("Location")).toBeInTheDocument();
  });
});

describe("details list", () => {
  it("shows every detail of the index with its label", () => {
    renderPanel();
    const list = document.querySelector("dl")!;
    expect(list).toHaveAccessibleName("Image details");
    const text = list.textContent ?? "";
    for (const expected of [
      "Location",
      "C:\\photos\\2024",
      "2.2 MB (2,345,678 bytes)",
      "4000 × 3000 pixels",
      "JPEG",
      "Canon EOS R5",
      "Rotated 90° clockwise",
      "Modified",
    ]) {
      expect(text).toContain(expected);
    }
    // The file name is the heading, not a row.
    expect(screen.getAllByText("img-3.jpg")).toHaveLength(1);
  });

  it("shows Not available for what the image does not have", () => {
    renderPanel({
      record: imageRecord(3, { cameraMake: null, cameraModel: null }),
    });
    expect(screen.getByText("Not available")).toBeInTheDocument();
  });
});

describe("without the preview (the image display shows it itself)", () => {
  function renderDetailsOnly(
    props: { preview?: PreviewState; record?: ImageRecord } = {},
  ) {
    return render(PreviewPanel, {
      record: props.record ?? imageRecord(3),
      preview: props.preview ?? { kind: "loading" },
      showPreview: false,
    });
  }

  it("keeps the heading and the details but no preview block, status or close button", () => {
    renderDetailsOnly();
    expect(
      screen.getByRole("heading", { level: 2, name: "img-3.jpg" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Canon EOS R5")).toBeInTheDocument();
    expect(document.querySelector(".stage")).toBeNull();
    expect(document.querySelector("img")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Close the panel" }),
    ).toBeNull();
  });

  it("leaves the errors of the preview to the display", () => {
    renderDetailsOnly({
      preview: { kind: "error", error: { code: "decode", message: "raw" } },
      record: imageRecord(3, { error: "decode: raw" }),
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("still shows what its owner puts under the details", () => {
    render(PreviewPanel, {
      record: imageRecord(3),
      preview: { kind: "idle" },
      showPreview: false,
      children: createRawSnippet(() => ({ render: () => "<p>actions</p>" })),
    });
    expect(screen.getByText("actions")).toBeInTheDocument();
  });
});
