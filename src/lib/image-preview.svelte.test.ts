import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  convertFileSrc: (path: string) => `asset://${path}`,
}));

import { backendError } from "../test/backend";
import { ImagePreview } from "./image-preview.svelte";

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
  return { requests, fetchPreview };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const settle = () => vi.advanceTimersByTimeAsync(0);

describe("ImagePreview", () => {
  it("starts idle and does nothing for no image", async () => {
    const { fetchPreview } = manualBackend();
    const preview = new ImagePreview({ fetchPreview });
    expect(preview.state).toEqual({ kind: "idle" });
    preview.follow(null);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchPreview).not.toHaveBeenCalled();
    expect(preview.state).toEqual({ kind: "idle" });
  });

  it("loads the preview of the followed image after the pause", async () => {
    const { requests, fetchPreview } = manualBackend();
    const preview = new ImagePreview({ fetchPreview, debounceMs: 100 });

    preview.follow(5);
    expect(preview.state).toEqual({ kind: "loading" });
    expect(preview.target).toBe(5);
    await vi.advanceTimersByTimeAsync(99);
    expect(fetchPreview).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchPreview).toHaveBeenCalledExactlyOnceWith(5);

    requests[0].resolve("C:\\previews\\5.jpg");
    await settle();
    expect(preview.state).toEqual({
      kind: "ready",
      url: "asset://C:\\previews\\5.jpg",
    });
  });

  it("only asks for the image the user stops on", async () => {
    const { requests, fetchPreview } = manualBackend();
    const preview = new ImagePreview({ fetchPreview, debounceMs: 100 });
    for (const id of [1, 2, 3, 4]) {
      preview.follow(id);
      await vi.advanceTimersByTimeAsync(50);
    }
    await vi.advanceTimersByTimeAsync(100);
    expect(fetchPreview).toHaveBeenCalledExactlyOnceWith(4);
    expect(requests).toHaveLength(1);
  });

  it("follows the id it already follows without reloading", async () => {
    const { requests, fetchPreview } = manualBackend();
    const preview = new ImagePreview({ fetchPreview, debounceMs: 0 });
    preview.follow(1);
    requests[0].resolve("a.jpg");
    await settle();
    preview.follow(1);
    await settle();
    expect(fetchPreview).toHaveBeenCalledTimes(1);
    expect(preview.state.kind).toBe("ready");
  });

  it("ignores the answer for an image the user left", async () => {
    const { requests, fetchPreview } = manualBackend();
    const preview = new ImagePreview({ fetchPreview, debounceMs: 0 });
    preview.follow(1);
    preview.follow(2);
    expect(requests.map((r) => r.id)).toEqual([1, 2]);

    // The first answer comes last: it must not replace the second one.
    requests[1].resolve("two.jpg");
    await settle();
    requests[0].resolve("one.jpg");
    await settle();
    expect(preview.state).toEqual({ kind: "ready", url: "asset://two.jpg" });
  });

  it("ignores a late failure of an image the user left", async () => {
    const { requests, fetchPreview } = manualBackend();
    const preview = new ImagePreview({ fetchPreview, debounceMs: 0 });
    preview.follow(1);
    preview.follow(2);
    requests[1].resolve("two.jpg");
    await settle();
    requests[0].reject(backendError("decode"));
    await settle();
    expect(preview.state).toEqual({ kind: "ready", url: "asset://two.jpg" });
  });

  it("goes idle when the selection goes, and drops the late answer", async () => {
    const { requests, fetchPreview } = manualBackend();
    const preview = new ImagePreview({ fetchPreview, debounceMs: 0 });
    preview.follow(1);
    preview.follow(null);
    expect(preview.state).toEqual({ kind: "idle" });
    requests[0].resolve("one.jpg");
    await settle();
    expect(preview.state).toEqual({ kind: "idle" });
  });

  it("requests nothing when the target goes before the pause ends", async () => {
    const { fetchPreview } = manualBackend();
    const preview = new ImagePreview({ fetchPreview, debounceMs: 100 });
    preview.follow(1);
    await vi.advanceTimersByTimeAsync(50);
    preview.follow(null);
    await vi.advanceTimersByTimeAsync(500);
    expect(fetchPreview).not.toHaveBeenCalled();
  });

  it("keeps the backend error and retries on demand", async () => {
    const { requests, fetchPreview } = manualBackend();
    const preview = new ImagePreview({ fetchPreview, debounceMs: 100 });
    preview.follow(9);
    await vi.advanceTimersByTimeAsync(100);
    requests[0].reject(backendError("too_large", "raw text"));
    await settle();
    expect(preview.state).toEqual({
      kind: "error",
      error: { code: "too_large", message: "raw text" },
    });

    preview.retry();
    // A retry is immediate and shows the loading state again.
    expect(preview.state).toEqual({ kind: "loading" });
    expect(requests).toHaveLength(2);
    requests[1].resolve("nine.jpg");
    await settle();
    expect(preview.state.kind).toBe("ready");
  });

  it("turns an unexpected failure into an error state", async () => {
    const preview = new ImagePreview({
      fetchPreview: () => Promise.reject(new Error("boom")),
      debounceMs: 0,
    });
    preview.follow(1);
    await settle();
    expect(preview.state.kind).toBe("error");
  });

  it("does nothing when retrying without a target", () => {
    const { fetchPreview } = manualBackend();
    const preview = new ImagePreview({ fetchPreview });
    preview.retry();
    expect(fetchPreview).not.toHaveBeenCalled();
    expect(preview.state).toEqual({ kind: "idle" });
  });

  it("stops everything when destroyed", async () => {
    const { requests, fetchPreview } = manualBackend();
    const preview = new ImagePreview({ fetchPreview, debounceMs: 0 });
    preview.follow(1);
    preview.destroy();
    requests[0].resolve("one.jpg");
    await settle();
    expect(preview.state).toEqual({ kind: "idle" });
    expect(preview.target).toBeNull();
  });
});
