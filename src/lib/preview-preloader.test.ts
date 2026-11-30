import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  convertFileSrc: (path: string) => `asset://${path}`,
}));

import { PreviewPreloader } from "./preview-preloader";

interface Pending {
  id: number;
  resolve: (path: string) => void;
  reject: (error: unknown) => void;
}

/** A backend whose answers the test controls. */
function manualBackend() {
  const requests: Pending[] = [];
  const fetchPreview = vi.fn(
    (id: number) =>
      new Promise<string>((resolve, reject) => {
        requests.push({ id, resolve, reject });
      }),
  );
  const warm = vi.fn();
  return { requests, fetchPreview, warm };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const asked = (fetchPreview: { mock: { calls: unknown[][] } }) =>
  fetchPreview.mock.calls.map(([id]) => id);

describe("PreviewPreloader", () => {
  it("asks for the wanted images at once, without a pause", () => {
    const { fetchPreview, warm } = manualBackend();
    const preloader = new PreviewPreloader({ fetchPreview, warm });
    preloader.update([4, 2], true);
    expect(asked(fetchPreview)).toEqual([4, 2]);
    expect(preloader.inFlight).toBe(2);
  });

  it("asks for nothing while it is not allowed, then when it is", () => {
    const { fetchPreview, warm } = manualBackend();
    const preloader = new PreviewPreloader({ fetchPreview, warm });
    preloader.update([4, 2], false);
    expect(fetchPreview).not.toHaveBeenCalled();
    preloader.update([4, 2], true);
    expect(asked(fetchPreview)).toEqual([4, 2]);
  });

  it("never asks for more than two images, nor more than the slots allow", () => {
    const { fetchPreview, warm } = manualBackend();
    const preloader = new PreviewPreloader({ fetchPreview, warm });
    preloader.update([1, 2, 3, 4], true);
    expect(asked(fetchPreview)).toEqual([1, 2]);
    expect(preloader.inFlight).toBe(2);
  });

  it("does not queue the images the owner left: a stale one is dropped before it starts", async () => {
    const { requests, fetchPreview, warm } = manualBackend();
    const preloader = new PreviewPreloader({ fetchPreview, warm });
    preloader.update([11, 9], true);
    // Moving on quickly: every move changes the wish, the two slots stay taken.
    for (let id = 12; id < 40; id++) preloader.update([id + 1, id - 1], true);
    expect(asked(fetchPreview)).toEqual([11, 9]);

    requests[0].resolve("C:\\previews\\11.jpg");
    await settle();
    // One slot is free: only the latest wish is asked for, in its order, nothing in between.
    expect(asked(fetchPreview)).toEqual([11, 9, 40]);
    requests[1].resolve("C:\\previews\\9.jpg");
    await settle();
    expect(asked(fetchPreview)).toEqual([11, 9, 40, 38]);
    expect(preloader.inFlight).toBe(2);
  });

  it("does not ask twice for an image it already asked for", async () => {
    const { requests, fetchPreview, warm } = manualBackend();
    const preloader = new PreviewPreloader({ fetchPreview, warm });
    preloader.update([1, 2], true);
    requests[0].resolve("C:\\previews\\1.jpg");
    requests[1].resolve("C:\\previews\\2.jpg");
    await settle();
    preloader.update([2, 3], true);
    expect(asked(fetchPreview)).toEqual([1, 2, 3]);
  });

  it("remembers a bounded number of images, then asks again", async () => {
    const { requests, fetchPreview, warm } = manualBackend();
    const preloader = new PreviewPreloader({ fetchPreview, warm, remember: 2 });
    for (const id of [1, 2, 3]) {
      preloader.update([id], true);
      requests.at(-1)!.resolve(`C:\\previews\\${id}.jpg`);
      await settle();
    }
    preloader.update([1], true);
    expect(asked(fetchPreview)).toEqual([1, 2, 3, 1]);
  });

  it("warms the browser with the preview URL of an image that is still wanted", async () => {
    const { requests, fetchPreview, warm } = manualBackend();
    const preloader = new PreviewPreloader({ fetchPreview, warm });
    preloader.update([1], true);
    requests[0].resolve("C:\\previews\\1.jpg");
    await settle();
    expect(warm).toHaveBeenCalledExactlyOnceWith("asset://C:\\previews\\1.jpg");
  });

  it("ignores the answer for an image that is not wanted any more", async () => {
    const { requests, fetchPreview, warm } = manualBackend();
    const preloader = new PreviewPreloader({ fetchPreview, warm });
    preloader.update([1], true);
    preloader.update([5], true);
    requests[0].resolve("C:\\previews\\1.jpg");
    await settle();
    expect(warm).not.toHaveBeenCalled();
  });

  it("ignores failures silently and does not retry the image in a loop", async () => {
    const { requests, fetchPreview, warm } = manualBackend();
    const preloader = new PreviewPreloader({ fetchPreview, warm });
    preloader.update([1, 2], true);
    requests[0].reject({ code: "decode", message: "raw" });
    await settle();
    preloader.update([1, 2], true);
    expect(asked(fetchPreview)).toEqual([1, 2]);
    expect(preloader.inFlight).toBe(1);
    expect(warm).not.toHaveBeenCalled();
  });

  it("survives a warm function that throws", async () => {
    const { requests, fetchPreview } = manualBackend();
    const warm = vi.fn(() => {
      throw new Error("no image");
    });
    const preloader = new PreviewPreloader({ fetchPreview, warm });
    preloader.update([1, 2], true);
    requests[0].resolve("a");
    await settle();
    expect(warm).toHaveBeenCalledOnce();
    expect(preloader.inFlight).toBe(1);
  });

  it("stops asking and ignores late answers once destroyed", async () => {
    const { requests, fetchPreview, warm } = manualBackend();
    const preloader = new PreviewPreloader({ fetchPreview, warm });
    preloader.update([1], true);
    preloader.destroy();
    requests[0].resolve("C:\\previews\\1.jpg");
    await settle();
    preloader.update([2], true);
    expect(asked(fetchPreview)).toEqual([1]);
    expect(warm).not.toHaveBeenCalled();
  });

  it("works without the DOM, where there is no Image to warm", () => {
    const { fetchPreview } = manualBackend();
    const preloader = new PreviewPreloader({ fetchPreview });
    expect(() => preloader.update([1], true)).not.toThrow();
  });
});
