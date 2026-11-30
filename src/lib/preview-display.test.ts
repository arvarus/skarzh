import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  convertFileSrc: (path: string) => `asset://${path}`,
}));

import { backendError } from "../test/backend";
import { imageRecord } from "../test/records";
import { previewDisplay, type ImageOutcomes } from "./preview-display";

const none: ImageOutcomes = {
  loadedUrl: null,
  failedUrl: null,
  failedThumbnail: null,
};
const ready = { kind: "ready", url: "asset://p.jpg" } as const;

describe("previewDisplay", () => {
  it("has nothing pending without a record", () => {
    const display = previewDisplay(undefined, { kind: "idle" }, none);
    expect(display).toMatchObject({
      thumbnail: null,
      previewSrc: null,
      showThumbnail: false,
      pending: false,
    });
  });

  it("shows the thumbnail and waits while the preview is loading", () => {
    const display = previewDisplay(imageRecord(1), { kind: "loading" }, none);
    expect(display.thumbnail).toBe("asset://C:\\thumbs\\1.jpg");
    expect(display).toMatchObject({ showThumbnail: true, pending: true });
  });

  it("waits for the browser once the backend answered", () => {
    const display = previewDisplay(imageRecord(1), ready, none);
    expect(display).toMatchObject({
      previewSrc: "asset://p.jpg",
      shown: false,
      showThumbnail: true,
      pending: true,
    });
  });

  it("hides the thumbnail once the preview is loaded", () => {
    const display = previewDisplay(imageRecord(1), ready, {
      ...none,
      loadedUrl: "asset://p.jpg",
    });
    expect(display).toMatchObject({
      shown: true,
      showThumbnail: false,
      pending: false,
    });
  });

  it("does not take the load of another URL for this preview", () => {
    const display = previewDisplay(imageRecord(1), ready, {
      ...none,
      loadedUrl: "asset://other.jpg",
    });
    expect(display.shown).toBe(false);
  });

  it("gives up on a preview the browser could not display", () => {
    const display = previewDisplay(imageRecord(1), ready, {
      ...none,
      failedUrl: "asset://p.jpg",
    });
    expect(display).toMatchObject({ displayFailed: true, pending: false });
  });

  it("gives up on a thumbnail the browser could not display", () => {
    const display = previewDisplay(
      imageRecord(1),
      { kind: "loading" },
      { ...none, failedThumbnail: "asset://C:\\thumbs\\1.jpg" },
    );
    expect(display.showThumbnail).toBe(false);
  });

  it("is not pending for a backend error nor for an image the scan could not read", () => {
    expect(
      previewDisplay(
        imageRecord(1),
        { kind: "error", error: backendError("decode") },
        none,
      ).pending,
    ).toBe(false);
    expect(
      previewDisplay(
        imageRecord(1, { error: "decode: x", thumbnailPath: null }),
        { kind: "idle" },
        none,
      ),
    ).toMatchObject({ pending: false, thumbnail: null });
  });
});
