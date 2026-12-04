import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { backendError } from "../test/backend";
import { IdenticalImages } from "./identical-images.svelte";
import type { IdenticalImage } from "./library";

interface Pending {
  id: number;
  resolve: (images: IdenticalImage[]) => void;
  reject: (error: unknown) => void;
}

/** A backend whose answers the test controls. */
function manualBackend() {
  const requests: Pending[] = [];
  const fetchIdentical = vi.fn(
    (id: number) =>
      new Promise<IdenticalImage[]>((resolve, reject) => {
        requests.push({ id, resolve, reject });
      }),
  );
  return { requests, fetchIdentical };
}

const copy = (id: number): IdenticalImage => ({
  id,
  path: `C:\\photos\\copy-${id}.jpg`,
});

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const settle = () => vi.advanceTimersByTimeAsync(0);

describe("IdenticalImages", () => {
  it("starts idle and asks for nothing without an image", async () => {
    const { fetchIdentical } = manualBackend();
    const identical = new IdenticalImages({ fetchIdentical });
    expect(identical.state).toEqual({ kind: "idle" });
    identical.follow(null);
    identical.refresh();
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchIdentical).not.toHaveBeenCalled();
    expect(identical.state).toEqual({ kind: "idle" });
  });

  it("reads the copies of the followed image after the pause", async () => {
    const { requests, fetchIdentical } = manualBackend();
    const identical = new IdenticalImages({ fetchIdentical, debounceMs: 100 });

    identical.follow(5);
    expect(identical.state).toEqual({ kind: "loading" });
    expect(identical.target).toBe(5);
    await vi.advanceTimersByTimeAsync(99);
    expect(fetchIdentical).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchIdentical).toHaveBeenCalledExactlyOnceWith(5);

    requests[0].resolve([copy(6), copy(7)]);
    await settle();
    expect(identical.state).toEqual({
      kind: "ready",
      images: [copy(6), copy(7)],
    });
  });

  it("is ready with an empty list when there is no copy", async () => {
    const { requests, fetchIdentical } = manualBackend();
    const identical = new IdenticalImages({ fetchIdentical, debounceMs: 0 });
    identical.follow(5);
    requests[0].resolve([]);
    await settle();
    expect(identical.state).toEqual({ kind: "ready", images: [] });
  });

  it("does not pile up requests while the target keeps changing", async () => {
    const { requests, fetchIdentical } = manualBackend();
    const identical = new IdenticalImages({ fetchIdentical, debounceMs: 100 });
    for (let id = 1; id <= 10; id++) {
      identical.follow(id);
      await vi.advanceTimersByTimeAsync(50);
    }
    expect(fetchIdentical).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(fetchIdentical).toHaveBeenCalledExactlyOnceWith(10);
    expect(requests).toHaveLength(1);
  });

  it("following the image it already follows does nothing", async () => {
    const { requests, fetchIdentical } = manualBackend();
    const identical = new IdenticalImages({ fetchIdentical, debounceMs: 0 });
    identical.follow(5);
    requests[0].resolve([copy(6)]);
    await settle();
    identical.follow(5);
    await settle();
    expect(fetchIdentical).toHaveBeenCalledTimes(1);
    expect(identical.state.kind).toBe("ready");
  });

  it("ignores the answer for an image the user left", async () => {
    const { requests, fetchIdentical } = manualBackend();
    const identical = new IdenticalImages({ fetchIdentical, debounceMs: 0 });
    identical.follow(1);
    identical.follow(2);
    expect(requests.map((r) => r.id)).toEqual([1, 2]);

    requests[1].resolve([copy(20)]);
    await settle();
    requests[0].resolve([copy(10)]);
    await settle();
    expect(identical.state).toEqual({ kind: "ready", images: [copy(20)] });

    // The same for a failure that comes late.
    identical.follow(3);
    identical.follow(null);
    requests[2].reject(backendError("index_database"));
    await settle();
    expect(identical.state).toEqual({ kind: "idle" });
  });

  it("refresh reads again now, keeps the list shown meanwhile and only replaces it when it differs", async () => {
    const { requests, fetchIdentical } = manualBackend();
    const identical = new IdenticalImages({ fetchIdentical, debounceMs: 100 });
    identical.follow(5);
    await vi.advanceTimersByTimeAsync(100);
    requests[0].resolve([copy(6), copy(7)]);
    await settle();
    const first = identical.state;

    identical.refresh();
    expect(fetchIdentical).toHaveBeenCalledTimes(2);
    expect(identical.state).toBe(first);

    requests[1].resolve([copy(6), copy(7)]);
    await settle();
    expect(identical.state).toBe(first);

    identical.refresh();
    requests[2].resolve([copy(7)]);
    await settle();
    expect(identical.state).toEqual({ kind: "ready", images: [copy(7)] });
  });

  it("a refresh supersedes the request in flight and waits for a pause not yet over", async () => {
    const { requests, fetchIdentical } = manualBackend();
    const identical = new IdenticalImages({ fetchIdentical, debounceMs: 100 });

    identical.follow(5);
    identical.refresh();
    expect(fetchIdentical).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(fetchIdentical).toHaveBeenCalledTimes(1);

    identical.refresh();
    expect(fetchIdentical).toHaveBeenCalledTimes(2);
    requests[1].resolve([]);
    await settle();
    requests[0].resolve([copy(6)]);
    await settle();
    expect(identical.state).toEqual({ kind: "ready", images: [] });
  });

  it("keeps the failure as a state, and a refresh recovers from it", async () => {
    const { requests, fetchIdentical } = manualBackend();
    const identical = new IdenticalImages({ fetchIdentical, debounceMs: 0 });
    identical.follow(5);
    requests[0].reject(backendError("index_database", "raw text"));
    await settle();
    expect(identical.state).toEqual({
      kind: "error",
      error: { code: "index_database", message: "raw text" },
    });

    identical.refresh();
    requests[1].resolve([copy(6)]);
    await settle();
    expect(identical.state).toEqual({ kind: "ready", images: [copy(6)] });
  });

  it("destroy forgets the target and drops what comes later", async () => {
    const { requests, fetchIdentical } = manualBackend();
    const identical = new IdenticalImages({ fetchIdentical, debounceMs: 0 });
    identical.follow(5);
    identical.destroy();
    requests[0].resolve([copy(6)]);
    await settle();
    expect(identical.state).toEqual({ kind: "idle" });
    expect(identical.target).toBeNull();
    identical.refresh();
    expect(fetchIdentical).toHaveBeenCalledTimes(1);
  });
});
