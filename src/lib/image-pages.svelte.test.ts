import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

import { backendError, routeInvoke } from "../test/backend";
import {
  ImagePages,
  type PageFetcher,
  type PageRequest,
} from "./image-pages.svelte";
import type { ImageRecord } from "./library";

function record(id: number, extra: Partial<ImageRecord> = {}): ImageRecord {
  return {
    id,
    path: `C:\\photos\\img-${id}.jpg`,
    size: 1000,
    width: 800,
    height: 600,
    format: "jpeg",
    dateTaken: null,
    cameraMake: null,
    cameraModel: null,
    orientation: 1,
    thumbnail: `${id}.jpg`,
    thumbnailPath: `C:\\thumbs\\${id}.jpg`,
    dhash: null,
    error: null,
    scannedAt: "2024-07-15T10:00:00Z",
    modifiedMs: 1_720_951_200_000,
    clusterId: null,
    clusterName: null,
    ...extra,
  };
}

interface Pending {
  request: PageRequest;
  resolve: (records?: ImageRecord[]) => void;
  reject: (error: unknown) => void;
}

/** A fetcher whose answers the test controls; `total` bounds the records it can return. */
function manualFetcher(total: () => number) {
  const requests: Pending[] = [];
  const fetchPage = vi.fn<PageFetcher>((request) => {
    return new Promise<ImageRecord[]>((resolve, reject) => {
      requests.push({
        request,
        resolve: (records) => resolve(records ?? defaultPage(request, total())),
        reject,
      });
    });
  });
  return { fetchPage, requests };
}

function defaultPage(request: PageRequest, total: number): ImageRecord[] {
  const end = Math.min(total, request.offset + request.limit);
  return Array.from({ length: Math.max(0, end - request.offset) }, (_, i) =>
    record(request.offset + i),
  );
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function setup(total: number, options: { maxPages?: number } = {}) {
  const state = { total };
  const fetcher = manualFetcher(() => state.total);
  const pages = new ImagePages({
    pageSize: 100,
    maxPages: options.maxPages ?? 4,
    maxConcurrent: 3,
    fetchPage: fetcher.fetchPage,
  });
  pages.setTotal(total);
  return { pages, state, ...fetcher };
}

const offsets = (requests: Pending[]) => requests.map((r) => r.request.offset);

describe("loading on demand", () => {
  it("requests only the pages of the window, and the next one", async () => {
    const { pages, requests } = setup(1000);

    pages.setWindow(250, 290); // page 2 (200..299)
    expect(offsets(requests)).toEqual([200, 300, 100]);
    expect(requests[0].request).toEqual({
      sort: "path",
      offset: 200,
      limit: 100,
      similarityDistance: 5,
    });

    requests.forEach((r) => r.resolve());
    await flush();
    expect(pages.get(250)?.id).toBe(250);
    expect(pages.get(299)?.id).toBe(299);
    expect(pages.get(310)?.id).toBe(310); // prefetched
    expect(pages.get(500)).toBeUndefined();
    expect(pages.cachedPageCount).toBe(3);
  });

  it("loads the pages a window spans, the middle one first", () => {
    const { pages, requests } = setup(1000);
    pages.setWindow(150, 450); // pages 1..4
    // Concurrency 3: the ones nearest to the middle (2.5) go first.
    expect(offsets(requests)).toEqual([200, 300, 100]);
  });

  it("does not request the neighbours that do not exist", () => {
    const { pages, requests } = setup(250); // 3 pages
    pages.setWindow(0, 50);
    expect(offsets(requests)).toEqual([0, 100]);
    pages.setWindow(240, 250);
    expect(offsets(requests)).toContain(200);
    expect(offsets(requests).every((offset) => offset < 300)).toBe(true);
  });

  it("requests nothing for an empty library or window", () => {
    const empty = setup(0);
    empty.pages.setWindow(0, 50);
    expect(empty.fetchPage).not.toHaveBeenCalled();

    const { pages, fetchPage } = setup(100);
    pages.setWindow(10, 10);
    expect(fetchPage).not.toHaveBeenCalled();
  });

  it("serves undefined while a page is loading", async () => {
    const { pages, requests } = setup(1000);
    pages.setWindow(0, 10);
    expect(pages.get(0)).toBeUndefined();
    requests[0].resolve();
    await flush();
    expect(pages.get(0)?.id).toBe(0);
  });

  it("starts loading when the total becomes known", () => {
    const state = { total: 0 };
    const { fetchPage, requests } = manualFetcher(() => state.total);
    const pages = new ImagePages({ pageSize: 100, fetchPage });
    pages.setWindow(0, 20);
    expect(fetchPage).not.toHaveBeenCalled();
    state.total = 500;
    pages.setTotal(500);
    expect(offsets(requests)).toEqual([0, 100]);
  });
});

describe("locating an image", () => {
  it("finds a loaded image by id, with its record, and nothing for the others", async () => {
    const { pages, requests } = setup(1000);
    pages.setWindow(250, 290);
    requests.forEach((r) => r.resolve());
    await flush();
    expect(pages.locate(250)).toEqual({
      index: 250,
      record: record(250),
      fresh: true,
    });
    expect(pages.locate(310)?.index).toBe(310);
    expect(pages.locate(500)).toBeUndefined(); // not loaded
    expect(pages.locate(-1)).toBeUndefined();
  });

  it("prefers the fresher page when an image is in an outdated one and in a fresh one", async () => {
    const { pages, requests } = setup(300);
    pages.setWindow(0, 150);
    requests.splice(0).forEach((r) => r.resolve());
    await flush();
    expect(pages.locate(150)?.index).toBe(150);

    // Image 150 moved to the page before, which is refreshed first.
    pages.invalidate();
    const fresh = requests.find((r) => r.request.offset === 100);
    fresh?.resolve(Array.from({ length: 100 }, (_, i) => record(51 + i)));
    await flush();
    expect(pages.locate(150)?.index).toBe(199);
  });

  it("says whether the page that holds the image is up to date", async () => {
    const { pages, requests } = setup(300);
    pages.setWindow(0, 250);
    requests.splice(0).forEach((r) => r.resolve());
    await flush();
    expect(pages.locate(150)?.fresh).toBe(true);
    expect(pages.getFresh(150)?.id).toBe(150);

    // Every page is outdated once the library changed; only a page fetched again is fresh.
    pages.invalidate();
    expect(pages.locate(150)?.fresh).toBe(false);
    expect(pages.get(150)?.id).toBe(150);
    expect(pages.getFresh(150)).toBeUndefined();
    requests.find((r) => r.request.offset === 100)?.resolve();
    await flush();
    expect(pages.locate(150)?.fresh).toBe(true);
    expect(pages.getFresh(150)?.id).toBe(150);
    expect(pages.getFresh(5)).toBeUndefined();
    expect(pages.locate(5)?.fresh).toBe(false);
  });

  it("tells when the requests are over", async () => {
    const { pages, requests } = setup(300);
    await pages.whenIdle(); // nothing asked yet
    pages.setWindow(0, 150);
    let idle = false;
    void pages.whenIdle().then(() => (idle = true));
    await flush();
    expect(idle).toBe(false);
    requests.splice(0).forEach((r) => r.resolve());
    await flush();
    expect(idle).toBe(true);
  });

  it("is reactive: it reads the version like get", async () => {
    const { pages, requests } = setup(100);
    const before = pages.version;
    pages.setWindow(0, 10);
    requests.forEach((r) => r.resolve());
    await flush();
    expect(pages.version).toBeGreaterThan(before);
    expect(pages.locate(3)?.index).toBe(3);
    pages.reset();
    expect(pages.locate(3)).toBeUndefined();
  });
});

describe("de-duplication and stale requests", () => {
  it("does not request a page that is already in flight", () => {
    const { pages, fetchPage } = setup(1000);
    pages.setWindow(0, 50);
    const calls = fetchPage.mock.calls.length;
    pages.setWindow(0, 60);
    pages.setWindow(10, 80);
    expect(fetchPage.mock.calls.length).toBe(calls);
    expect(pages.pendingRequests).toBe(calls);
  });

  it("does not request a page that is loaded", async () => {
    const { pages, requests, fetchPage } = setup(1000);
    pages.setWindow(0, 50);
    requests.forEach((r) => r.resolve());
    await flush();
    const calls = fetchPage.mock.calls.length;
    pages.setWindow(20, 90);
    expect(fetchPage.mock.calls.length).toBe(calls);
  });

  it("never starts a page the window left before a slot was free", async () => {
    const { pages, requests } = setup(10_000);
    pages.setWindow(0, 50); // pages 0 and 1 in flight
    pages.setWindow(5000, 5050); // jump: pages 50, 51 and 49 wanted
    await flush();
    // 2 slots busy with the old window + 1 free: page 50 (the one in the window).
    expect(offsets(requests)).toEqual([0, 100, 5000]);
    requests[0].resolve();
    await flush();
    // A slot is free again: the next wanted page, not page 2 of the old window.
    expect(offsets(requests)).toEqual([0, 100, 5000, 5100]);
  });

  it("ignores the answer of a request made before a sort change", async () => {
    const { pages, requests } = setup(1000);
    pages.setWindow(0, 50);
    const stale = requests[0];

    pages.setSort("dateTaken");
    expect(pages.sort).toBe("dateTaken");
    expect(requests[requests.length - 1].request.sort).toBe("dateTaken");

    // The old answer arrives late: it must not be shown.
    stale.resolve([record(900), record(901)]);
    await flush();
    expect(pages.get(0)).toBeUndefined();

    requests.slice(-2).forEach((r) => r.resolve());
    await flush();
    expect(pages.get(0)?.id).toBe(0);
  });

  it("ignores an error answering a superseded request", async () => {
    const { pages, requests } = setup(1000);
    pages.setWindow(0, 50);
    pages.reset();
    requests[0].reject(backendError("io"));
    await flush();
    expect(pages.loadError).toBeNull();
  });
});

describe("sort change", () => {
  it("drops everything and loads the window in the new order", async () => {
    const { pages, requests } = setup(1000);
    pages.setWindow(0, 50);
    requests.forEach((r) => r.resolve());
    await flush();
    expect(pages.get(0)).toBeDefined();
    const versionBefore = pages.version;

    pages.setSort("dateTaken");

    expect(pages.get(0)).toBeUndefined();
    expect(pages.cachedPageCount).toBe(0);
    expect(pages.version).toBeGreaterThan(versionBefore);
    expect(requests.slice(2).map((r) => r.request.sort)).toEqual([
      "dateTaken",
      "dateTaken",
    ]);
  });

  it("does nothing when the sort does not change", () => {
    const { pages, fetchPage } = setup(1000);
    pages.setWindow(0, 50);
    const calls = fetchPage.mock.calls.length;
    pages.setSort("path");
    expect(fetchPage.mock.calls.length).toBe(calls);
  });
});

describe("filter change", () => {
  it("sends no filter until one is set", () => {
    const { pages, requests } = setup(1000);
    pages.setWindow(0, 50);
    expect(requests[0].request.filter).toBeUndefined();
    expect(pages.filter).toEqual({});
  });

  it("drops everything and loads the window again with the filter", async () => {
    const { pages, requests } = setup(1000);
    pages.setWindow(0, 50);
    requests.forEach((r) => r.resolve());
    await flush();
    expect(pages.get(0)).toBeDefined();
    const versionBefore = pages.version;

    pages.setFilter({ minSize: 10 });

    expect(pages.get(0)).toBeUndefined();
    expect(pages.cachedPageCount).toBe(0);
    expect(pages.version).toBeGreaterThan(versionBefore);
    expect(requests.slice(2).map((r) => r.request.filter)).toEqual([
      { minSize: 10 },
      { minSize: 10 },
    ]);
  });

  it("ignores the answer of a request made before the filter changed", async () => {
    const { pages, requests } = setup(1000);
    pages.setWindow(0, 50);
    pages.setFilter({ name: "IMG*" });
    // The two requests of the old filter answer after the change.
    requests[0].resolve([record(77)]);
    requests[1].resolve([record(78)]);
    await flush();
    expect(pages.get(0)).toBeUndefined();
    requests[2].resolve();
    await flush();
    expect(pages.get(0)?.id).toBe(0);
  });

  it("does nothing for a filter that keeps the same images", () => {
    const { pages, fetchPage } = setup(1000);
    pages.setWindow(0, 50);
    pages.setFilter({ minSize: 10 });
    const calls = fetchPage.mock.calls.length;
    pages.setFilter({ minSize: 10, dateTaken: "any", extensions: [] });
    expect(fetchPage.mock.calls.length).toBe(calls);
    expect(pages.filter).toEqual({ minSize: 10 });
  });

  it("an empty filter after a filter goes back to requests without one", () => {
    const { pages, requests } = setup(1000);
    pages.setWindow(0, 50);
    pages.setFilter({ minSize: 10 });
    pages.setFilter({});
    expect(requests.at(-1)!.request.filter).toBeUndefined();
  });
});

describe("similarity distance", () => {
  it("is given to every request (listImages only sends it for the similarity sort)", () => {
    const { pages, requests } = setup(1000);
    pages.setWindow(0, 50);
    expect(requests[0].request.similarityDistance).toBe(5);

    pages.setSimilarityDistance(2);
    pages.setSort("similarity");
    const request = requests[requests.length - 1].request;
    expect(request.sort).toBe("similarity");
    expect(request.similarityDistance).toBe(2);
  });

  it("drops the pages and loads the window again when it changes", async () => {
    const { pages, requests } = setup(1000);
    pages.setSort("similarity");
    pages.setWindow(0, 50);
    requests.forEach((r) => r.resolve());
    await flush();
    expect(pages.get(0)).toBeDefined();
    const count = requests.length;
    const version = pages.version;

    pages.setSimilarityDistance(10);

    expect(pages.similarityDistance).toBe(10);
    expect(pages.get(0)).toBeUndefined();
    expect(pages.version).toBeGreaterThan(version);
    expect(
      requests.slice(count).map((r) => r.request.similarityDistance),
    ).toEqual([10, 10]);
  });

  it("ignores the answer of a request made for the previous distance", async () => {
    const { pages, requests } = setup(1000);
    pages.setSort("similarity");
    pages.setWindow(0, 50);
    const stale = requests.slice(0, 2);

    pages.setSimilarityDistance(2);
    stale[0].resolve([record(900), record(901)]);
    stale[1].reject(backendError("io"));
    await flush();
    expect(pages.get(0)).toBeUndefined();
    expect(pages.loadError).toBeNull();

    requests.slice(2).forEach((r) => r.resolve());
    await flush();
    expect(pages.get(0)?.id).toBe(0);
  });

  it("is only remembered under another sort", async () => {
    const { pages, requests } = setup(1000);
    pages.setWindow(0, 50);
    requests.forEach((r) => r.resolve());
    await flush();
    const count = requests.length;

    pages.setSimilarityDistance(10);

    expect(pages.get(0)).toBeDefined();
    expect(requests).toHaveLength(count);
    pages.setSort("similarity");
    expect(requests[requests.length - 1].request.similarityDistance).toBe(10);
  });

  it("does nothing when the distance does not change", () => {
    const { pages, requests } = setup(1000);
    pages.setSort("similarity");
    pages.setWindow(0, 50);
    const count = requests.length;
    pages.setSimilarityDistance(5);
    expect(requests).toHaveLength(count);
  });

  it("is kept by an invalidation", async () => {
    const { pages, requests } = setup(1000);
    pages.setSort("similarity");
    pages.setSimilarityDistance(2);
    pages.setWindow(0, 50);
    requests.splice(0).forEach((r) => r.resolve());
    await flush();

    pages.invalidate();

    expect(requests.map((r) => r.request.similarityDistance)).toEqual([2, 2]);
  });
});

describe("short pages", () => {
  it("keeps what it got, leaves the rest empty and does not ask again by itself", async () => {
    const { pages, requests, fetchPage } = setup(300);
    pages.setSort("similarity");
    pages.setWindow(0, 50);
    // 5 images vanished since the order was made: the page has 95 records instead of 100.
    requests[0].resolve(Array.from({ length: 95 }, (_, i) => record(i)));
    requests[1].resolve();
    await flush();

    expect(pages.get(94)?.id).toBe(94);
    expect(pages.get(95)).toBeUndefined();
    expect(pages.get(99)).toBeUndefined();
    expect(pages.loadError).toBeNull();
    await flush();
    expect(fetchPage).toHaveBeenCalledTimes(2);
    expect(pages.pendingRequests).toBe(0);
  });

  it("fills the page at the next invalidation", async () => {
    const { pages, requests } = setup(300);
    pages.setSort("similarity");
    pages.setWindow(0, 50);
    requests[0].resolve(Array.from({ length: 95 }, (_, i) => record(i)));
    requests[1].resolve();
    await flush();
    const before = pages.get(10)!;

    pages.invalidate();
    requests.slice(2).forEach((r) => r.resolve());
    await flush();

    expect(pages.get(99)?.id).toBe(99);
    expect(pages.get(10)).toBe(before);
  });

  it("copes with a page that shrinks, and with an empty one", async () => {
    const { pages, requests } = setup(300);
    pages.setSort("similarity");
    pages.setWindow(0, 50);
    requests.splice(0).forEach((r) => r.resolve());
    await flush();
    expect(pages.get(99)).toBeDefined();

    pages.invalidate();
    requests[0].resolve([record(0), record(1)]);
    requests[1].resolve([]);
    await flush();

    expect(pages.get(1)?.id).toBe(1);
    expect(pages.get(2)).toBeUndefined();
    expect(pages.get(100)).toBeUndefined();
    expect(pages.pendingRequests).toBe(0);
  });
});

describe("eviction", () => {
  it("keeps at most maxPages pages, dropping the least recently wanted", async () => {
    const { pages, requests } = setup(2000, { maxPages: 4 });
    const answer = async () => {
      requests.splice(0).forEach((r) => r.resolve());
      await flush();
    };

    for (const start of [0, 300, 600, 900, 1200]) {
      pages.setWindow(start, start + 10);
      await answer();
    }

    expect(pages.cachedPageCount).toBeLessThanOrEqual(4);
    // The newest window is there, the oldest pages are gone.
    expect(pages.hasPage(12)).toBe(true);
    expect(pages.hasPage(0)).toBe(false);
    expect(pages.hasPage(1)).toBe(false);
  });

  it("never evicts a page of the window", async () => {
    const { pages, requests } = setup(2000, { maxPages: 2 });
    pages.setWindow(0, 250); // pages 0..2 (+3)
    requests.forEach((r) => r.resolve());
    await flush();
    await flush();
    expect(pages.get(0)).toBeDefined();
    expect(pages.get(150)).toBeDefined();
    expect(pages.get(249)).toBeDefined();
  });

  it("loads again a page that was evicted when it comes back", async () => {
    const { pages, requests } = setup(2000, { maxPages: 2 });
    const answer = async () => {
      requests.splice(0).forEach((r) => r.resolve());
      await flush();
    };
    pages.setWindow(0, 10);
    await answer();
    pages.setWindow(1000, 1010);
    await answer();
    pages.setWindow(1500, 1510);
    await answer();
    expect(pages.hasPage(0)).toBe(false);

    pages.setWindow(0, 10);
    expect(offsets(requests)).toContain(0);
  });
});

describe("growth and invalidation", () => {
  it("serves the outdated records while the fresh ones are fetched", async () => {
    const { pages, state, requests } = setup(150);
    pages.setWindow(0, 50);
    requests.splice(0).forEach((r) => r.resolve());
    await flush();
    const before = pages.get(10)!;
    expect(pages.get(120)).toBeDefined();

    // 100 more images are indexed: the page 1 is not complete any more.
    state.total = 250;
    pages.setTotal(250);
    pages.invalidate();

    // Nothing flashes: the old record is still served...
    expect(pages.get(10)).toBe(before);
    // ...and the pages of the window are fetched again.
    expect(offsets(requests)).toEqual([0, 100]);
    requests.splice(0).forEach((r) => r.resolve());
    await flush();
    expect(pages.get(220)).toBeUndefined(); // page 2 is out of the window (0..50, next is 1)
    pages.setWindow(200, 250);
    requests.splice(0).forEach((r) => r.resolve());
    await flush();
    expect(pages.get(220)?.id).toBe(220);
  });

  it("keeps the same object for a record that did not change", async () => {
    const { pages, requests } = setup(100);
    pages.setWindow(0, 10);
    requests.splice(0).forEach((r) => r.resolve());
    await flush();
    const first = pages.get(3)!;
    const versionBefore = pages.version;

    pages.invalidate();
    requests.splice(0).forEach((r) => r.resolve());
    await flush();

    expect(pages.version).toBeGreaterThan(versionBefore);
    expect(pages.get(3)).toBe(first);
  });

  it("replaces a record that changed", async () => {
    const { pages, requests } = setup(100);
    pages.setWindow(0, 10);
    requests.splice(0).forEach((r) => r.resolve());
    await flush();
    const first = pages.get(3)!;

    pages.invalidate();
    requests
      .splice(0)
      .forEach((r) =>
        r.resolve(
          Array.from({ length: 100 }, (_, i) =>
            i === 3 ? record(3, { error: "decode: bad" }) : record(i),
          ),
        ),
      );
    await flush();

    expect(pages.get(3)).not.toBe(first);
    expect(pages.get(3)?.error).toBe("decode: bad");
    expect(pages.get(4)).toBeDefined();
  });

  it("replaces a record whose cluster changed, and only that one", async () => {
    const { pages, requests } = setup(100);
    pages.setWindow(0, 10);
    requests.splice(0).forEach((r) => r.resolve());
    await flush();
    const first = pages.get(3)!;
    const other = pages.get(4)!;

    // The cluster is not part of the row the scan writes: scannedAt does not change with it.
    pages.invalidate();
    requests
      .splice(0)
      .forEach((r) =>
        r.resolve(
          Array.from({ length: 100 }, (_, i) =>
            i === 3
              ? record(3, { clusterId: 2, clusterName: "Beach" })
              : record(i),
          ),
        ),
      );
    await flush();

    expect(pages.get(3)).not.toBe(first);
    expect(pages.get(3)?.clusterId).toBe(2);
    expect(pages.get(3)?.clusterName).toBe("Beach");
    expect(pages.get(4)).toBe(other);

    // Renamed, then dissolved: each change is seen.
    const clustered = pages.get(3)!;
    pages.invalidate();
    requests
      .splice(0)
      .forEach((r) =>
        r.resolve(
          Array.from({ length: 100 }, (_, i) =>
            i === 3
              ? record(3, { clusterId: 2, clusterName: null })
              : record(i),
          ),
        ),
      );
    await flush();
    expect(pages.get(3)).not.toBe(clustered);
    expect(pages.get(3)?.clusterName).toBeNull();
  });

  it("asks again when a request made before the invalidation is in flight", async () => {
    const { pages, requests } = setup(100);
    pages.setWindow(0, 10);
    expect(requests).toHaveLength(1);

    pages.invalidate();
    expect(requests).toHaveLength(2);

    // The first (outdated) answer is dropped, the second one is used.
    requests[0].resolve([record(500)]);
    await flush();
    expect(pages.get(0)).toBeUndefined();
    requests[1].resolve();
    await flush();
    expect(pages.get(0)?.id).toBe(0);
  });

  it("does not fetch outdated pages that are out of the window", async () => {
    const { pages, requests, fetchPage } = setup(1000);
    pages.setWindow(0, 10);
    requests.splice(0).forEach((r) => r.resolve());
    await flush();
    pages.setWindow(800, 810);
    requests.splice(0).forEach((r) => r.resolve());
    await flush();
    fetchPage.mockClear();

    pages.invalidate();
    // Only the pages around the window are requested (8, and 7 and 9), not page 0.
    expect(offsets(requests)).not.toContain(0);
  });

  it("clamps the total and ignores an unchanged one", () => {
    const { pages, fetchPage } = setup(100);
    pages.setWindow(0, 10);
    const calls = fetchPage.mock.calls.length;
    pages.setTotal(100);
    expect(fetchPage.mock.calls.length).toBe(calls);
    pages.setTotal(-5);
    expect(pages.total).toBe(0);
  });
});

describe("failures", () => {
  it("reports the error, does not retry by itself, and retries on demand", async () => {
    const { pages, requests, fetchPage } = setup(1000);
    pages.setWindow(0, 10);
    requests[0].reject(backendError("index_database"));
    await flush();

    expect(pages.loadError).toEqual({
      code: "index_database",
      message: "index_database",
    });
    const calls = fetchPage.mock.calls.length;
    pages.setWindow(0, 20);
    expect(fetchPage.mock.calls.length).toBe(calls);

    pages.retry();
    expect(pages.loadError).toBeNull();
    expect(fetchPage.mock.calls.length).toBeGreaterThan(calls);
  });

  it("counts a fetcher that throws as a failed request", async () => {
    const pages = new ImagePages({
      pageSize: 100,
      fetchPage: () => {
        throw new Error("boom");
      },
    });
    pages.setTotal(10);
    pages.setWindow(0, 10);
    await flush();
    expect(pages.loadError?.message).toBe("boom");
    expect(pages.pendingRequests).toBe(0);
  });

  it("an invalidation clears the error and tries again", async () => {
    const { pages, requests } = setup(100);
    pages.setWindow(0, 10);
    requests[0].reject(backendError("io"));
    await flush();
    pages.invalidate();
    expect(pages.loadError).toBeNull();
    expect(requests).toHaveLength(2);
  });
});

describe("default fetcher", () => {
  beforeEach(() => routeInvoke(invokeMock, {}));

  it("reads the pages through library_list", async () => {
    routeInvoke(invokeMock, {
      library_list: (args) => {
        const { offset, limit } = args as { offset: number; limit: number };
        return Array.from({ length: Math.min(limit, 5 - offset) }, (_, i) =>
          record(offset + i),
        );
      },
    });
    const pages = new ImagePages({ pageSize: 300 });
    pages.setTotal(5);
    pages.setWindow(0, 5);
    await flush();

    expect(invokeMock).toHaveBeenCalledWith("library_list", {
      sort: "path",
      offset: 0,
      limit: 300,
    });
    expect(pages.get(4)?.id).toBe(4);
    expect(pages.get(5)).toBeUndefined();
  });

  it("sends the filter, and nothing when there is none", async () => {
    routeInvoke(invokeMock, { library_list: () => [record(0)] });
    const pages = new ImagePages({ pageSize: 300 });
    pages.setTotal(1);
    pages.setFilter({ extensions: ["png", "jpg"], name: "a*" });
    pages.setWindow(0, 1);
    await flush();
    expect(invokeMock).toHaveBeenLastCalledWith("library_list", {
      sort: "path",
      offset: 0,
      limit: 300,
      filter: { name: "a*", extensions: ["jpg", "png"] },
    });
  });

  it("sends the distance with the similarity sort only", async () => {
    routeInvoke(invokeMock, { library_list: () => [record(0)] });
    const pages = new ImagePages({ pageSize: 300 });
    pages.setTotal(1);
    pages.setSort("similarity");
    pages.setSimilarityDistance(10);
    pages.setWindow(0, 1);
    await flush();

    expect(invokeMock).toHaveBeenLastCalledWith("library_list", {
      sort: "similarity",
      offset: 0,
      limit: 300,
      similarityDistance: 10,
    });
  });
});
