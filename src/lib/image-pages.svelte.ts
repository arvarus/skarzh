/* eslint-disable svelte/prefer-svelte-reactivity -- the maps and sets are internal bookkeeping: readers depend on `version`, not on them */
import {
  DEFAULT_MAX_DISTANCE,
  isEmptyFilter,
  listImages,
  sameFilter,
  type ImageFilter,
  type ImageRecord,
  type ImageSort,
} from "./library";
import { toAppError, type AppError } from "./session";

/**
 * One request of {@link ImagePages}: `limit` images after the first `offset`, in `sort` order.
 * `similarityDistance` is only set for the `similarity` sort, `filter` is the applied filter
 * (`offset` and `limit` count the images that pass it).
 */
export interface PageRequest {
  sort: ImageSort;
  offset: number;
  limit: number;
  similarityDistance?: number;
  filter?: ImageFilter;
}

export type PageFetcher = (request: PageRequest) => Promise<ImageRecord[]>;

export interface ImagePagesOptions {
  /** Images per request (the backend caps a page at 1000). */
  pageSize?: number;
  /** Pages kept in memory; the least recently needed one goes first. */
  maxPages?: number;
  /** Requests in flight at the same time. */
  maxConcurrent?: number;
  /** Where the pages come from (the backend by default). */
  fetchPage?: PageFetcher;
}

export const DEFAULT_PAGE_SIZE = 250;
export const DEFAULT_MAX_PAGES = 12;
export const DEFAULT_MAX_CONCURRENT = 3;

interface CachedPage {
  records: ImageRecord[];
  /** Value of the invalidation counter when the request was made. */
  epoch: number;
  /** Last time the page was in the wanted window (LRU order). */
  lastUsed: number;
}

/** Marks one request, so that the answer of a superseded one is recognised and dropped. */
interface Token {
  /** Invalidation counter when the request was made: an older request does not satisfy a newer need. */
  epoch: number;
}

const defaultFetchPage: PageFetcher = (request) => listImages(request);

/**
 * The records of the grid, loaded on demand in pages and kept in a bounded cache. The grid says
 * which items it shows (`setWindow`), the cache fetches the pages those items live in (and the
 * next and previous ones) and serves them through `get(index)`, reactively.
 *
 * - Only the pages the window needs are requested, nearest to the window first, with a few
 *   requests at a time: a page the window left before it was requested is never requested.
 * - A request in flight is never duplicated; the answer of a request superseded by a sort change
 *   or a newer request of the same page is ignored.
 * - At most `maxPages` pages stay in memory (least recently wanted first out, never a page of the
 *   window).
 * - `invalidate()` (the library grew) keeps the pages it has and serves them until the fresh ones
 *   arrive, so the visible cells do not flash. `setSort`, `setSimilarityDistance` (while the
 *   sort is `similarity`), `setFilter` and `reset` drop everything; the answers still in flight
 *   are ignored.
 * - A page can come back shorter than asked while the library changes (the `similarity` order is
 *   up to a second old and skips the images that vanished since). It is stored as it is: the
 *   missing cells stay empty, nothing is requested again by itself (no loop), and the next
 *   `invalidate()` (the library screen does one at least once a second while a scan runs, and at
 *   its end) fetches it again.
 * - A failed request is not retried by itself (`loadError` tells it); `retry()` or `invalidate()`
 *   tries again.
 */
export class ImagePages {
  readonly pageSize: number;
  readonly maxPages: number;
  readonly maxConcurrent: number;

  /** Order of the images; changing it with `setSort` starts from scratch. */
  sort = $state<ImageSort>("path");
  /** Largest Hamming distance of a group of the `similarity` sort (ignored by the other sorts). */
  similarityDistance = $state(DEFAULT_MAX_DISTANCE);
  /** The filter the pages are of (empty: every image); changing it with `setFilter` starts from scratch. */
  filter = $state.raw<ImageFilter>({});
  /** Number of images of the order shown (the filtered library): the size of the grid. */
  total = $state(0);
  /** Changes whenever the records changed: reading it makes `get` reactive. */
  version = $state(0);
  /** The error of the last failed request, until a retry or an invalidation. */
  loadError = $state.raw<AppError | null>(null);

  readonly #fetchPage: PageFetcher;
  readonly #pages = new Map<number, CachedPage>();
  readonly #inflight = new Map<number, Token>();
  readonly #failed = new Set<number>();
  #idleWaiters: (() => void)[] = [];
  #epoch = 0;
  #tick = 0;
  #windowStart = 0;
  #windowEnd = 0;

  constructor(options: ImagePagesOptions = {}) {
    this.pageSize = Math.max(1, options.pageSize ?? DEFAULT_PAGE_SIZE);
    this.maxPages = Math.max(1, options.maxPages ?? DEFAULT_MAX_PAGES);
    this.maxConcurrent = Math.max(
      1,
      options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT,
    );
    this.#fetchPage = options.fetchPage ?? defaultFetchPage;
  }

  /** The loaded record at `index`, or `undefined` while its page is not loaded. */
  get(index: number): ImageRecord | undefined {
    void this.version;
    const page = this.#pages.get(Math.floor(index / this.pageSize));
    return page?.records[index % this.pageSize];
  }

  /**
   * The record at `index` when its page is up to date, `undefined` while it is not loaded or
   * outdated (served by `get` until the fresh one arrives, but not to be trusted to tell which
   * image is at a position).
   */
  getFresh(index: number): ImageRecord | undefined {
    void this.version;
    const page = this.#pages.get(Math.floor(index / this.pageSize));
    return page && page.epoch === this.#epoch
      ? page.records[index % this.pageSize]
      : undefined;
  }

  /**
   * Where a loaded image is: its index and its record, `undefined` when no page in memory holds
   * it (it may be in a page that is not loaded, or gone). Reactive like `get`. While the pages
   * are being refreshed an image can be in an outdated page and in a fresher one: the fresher
   * wins. `fresh` tells whether the page is up to date: the index of an image found in an
   * outdated page (one the window left before the library changed stays cached) is where the
   * image was, not where it is.
   */
  locate(
    id: number,
  ): { index: number; record: ImageRecord; fresh: boolean } | undefined {
    void this.version;
    let found:
      { index: number; record: ImageRecord; epoch: number } | undefined;
    for (const [page, cached] of this.#pages) {
      if (found && found.epoch >= cached.epoch) continue;
      const offset = cached.records.findIndex((record) => record.id === id);
      if (offset >= 0) {
        found = {
          index: page * this.pageSize + offset,
          record: cached.records[offset],
          epoch: cached.epoch,
        };
      }
    }
    return (
      found && {
        index: found.index,
        record: found.record,
        fresh: found.epoch === this.#epoch,
      }
    );
  }

  /**
   * Resolves once no request is in flight: the pages of the window (and their neighbours) have
   * caught up with the last invalidation, or failed to. Not reactive, one-shot.
   */
  whenIdle(): Promise<void> {
    if (this.#inflight.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.#idleWaiters.push(resolve));
  }

  /** Pages in memory (for tests and diagnostics). */
  get cachedPageCount(): number {
    return this.#pages.size;
  }

  /** Requests in flight (for tests and diagnostics). */
  get pendingRequests(): number {
    return this.#inflight.size;
  }

  /** Whether a page is in memory, whatever its age. */
  hasPage(page: number): boolean {
    return this.#pages.has(page);
  }

  /** Sets the size of the grid; an unchanged value does nothing. */
  setTotal(total: number): void {
    const next = Math.max(0, Math.floor(total));
    if (next === this.total) return;
    this.total = next;
    this.#pump();
  }

  /**
   * Tells which items the grid shows (`start` inclusive, `end` exclusive, in item indices): the
   * pages they live in, and the next and previous ones, are loaded; the others may be evicted.
   */
  setWindow(start: number, end: number): void {
    this.#windowStart = Math.max(0, start);
    this.#windowEnd = Math.max(this.#windowStart, end);
    const tick = ++this.#tick;
    for (const page of this.#wantedPages()) {
      const cached = this.#pages.get(page);
      if (cached) cached.lastUsed = tick;
    }
    this.#pump();
  }

  /**
   * The library changed: every page in memory is outdated. They keep being served, and the ones
   * of the window are fetched again (the others when they come back into it).
   */
  invalidate(): void {
    this.#epoch++;
    this.#failed.clear();
    this.loadError = null;
    this.#pump();
  }

  /** Same order, same images, fetched again after a failure. */
  retry(): void {
    this.#failed.clear();
    this.loadError = null;
    this.#pump();
  }

  /** Changes the order: everything loaded is dropped and the window is loaded again. */
  setSort(sort: ImageSort): void {
    if (sort === this.sort) return;
    this.sort = sort;
    this.reset();
  }

  /**
   * Changes how close two images must be to be grouped by the `similarity` sort. While another
   * sort is active it is only remembered: nothing is dropped (those pages do not depend on it).
   */
  setSimilarityDistance(distance: number): void {
    if (distance === this.similarityDistance) return;
    this.similarityDistance = distance;
    if (this.sort === "similarity") this.reset();
  }

  /**
   * Changes which images the pages are of: everything loaded is dropped and the window is loaded
   * again (with the size the grid still has until `setTotal` brings the new one). An equivalent
   * filter does nothing.
   */
  setFilter(filter: ImageFilter): void {
    if (sameFilter(filter, this.filter)) return;
    this.filter = filter;
    this.reset();
  }

  /** Drops the pages and ignores every request in flight. */
  reset(): void {
    this.#epoch++;
    this.#pages.clear();
    this.#inflight.clear();
    this.#failed.clear();
    this.loadError = null;
    this.version++;
    this.#pump();
  }

  #pageCount(): number {
    return Math.ceil(this.total / this.pageSize);
  }

  /** The pages of the window, nearest to its middle first, then their neighbours. */
  #wantedPages(): number[] {
    const count = this.#pageCount();
    if (count === 0 || this.#windowEnd <= this.#windowStart) return [];
    const last = Math.min(
      count - 1,
      Math.floor((this.#windowEnd - 1) / this.pageSize),
    );
    const first = Math.min(last, Math.floor(this.#windowStart / this.pageSize));
    const middle = (first + last) / 2;
    const wanted: number[] = [];
    for (let page = first; page <= last; page++) wanted.push(page);
    wanted.sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle));
    // Prefetch the neighbours, the one in front of the window first.
    for (const page of [last + 1, first - 1]) {
      if (page >= 0 && page < count) wanted.push(page);
    }
    return wanted;
  }

  /** Whether the page has to be fetched: missing, outdated, and not failed or already coming. */
  #needsFetch(page: number): boolean {
    if (this.#failed.has(page)) return false;
    const cached = this.#pages.get(page);
    return cached === undefined || cached.epoch < this.#epoch;
  }

  #pump(): void {
    const wanted = this.#wantedPages();
    for (const page of wanted) {
      if (this.#inflight.size >= this.maxConcurrent) break;
      if (!this.#needsFetch(page)) continue;
      // A request made before the last invalidation does not count: ask again.
      if (this.#inflight.get(page)?.epoch === this.#epoch) continue;
      this.#load(page);
    }
    this.#evict(new Set(wanted));
    if (this.#inflight.size === 0 && this.#idleWaiters.length > 0) {
      const waiters = this.#idleWaiters;
      this.#idleWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  #load(page: number): void {
    const epoch = this.#epoch;
    const token: Token = { epoch };
    this.#inflight.set(page, token);
    // `listImages` only sends the distance for the `similarity` sort.
    const request: PageRequest = {
      sort: this.sort,
      offset: page * this.pageSize,
      limit: this.pageSize,
      similarityDistance: this.similarityDistance,
      filter: isEmptyFilter(this.filter) ? undefined : this.filter,
    };
    // A fetcher that throws synchronously is a failed request like any other.
    let result: Promise<ImageRecord[]>;
    try {
      result = Promise.resolve(this.#fetchPage(request));
    } catch (error) {
      result = Promise.reject(error);
    }
    result.then(
      (records) => {
        if (this.#inflight.get(page) !== token) return;
        this.#inflight.delete(page);
        this.#store(page, records, epoch);
        this.#pump();
      },
      (error: unknown) => {
        if (this.#inflight.get(page) !== token) return;
        this.#inflight.delete(page);
        this.#failed.add(page);
        this.loadError = toAppError(error);
        this.#pump();
      },
    );
  }

  #store(page: number, records: ImageRecord[], epoch: number): void {
    const previous = this.#pages.get(page)?.records;
    this.#pages.set(page, {
      records: previous ? reuseRecords(previous, records) : records,
      epoch,
      lastUsed: this.#tick,
    });
    this.version++;
  }

  /** Drops the least recently wanted pages beyond `maxPages`, never one of `keep`. */
  #evict(keep: ReadonlySet<number>): void {
    while (this.#pages.size > this.maxPages) {
      let victim: number | null = null;
      let oldest = Infinity;
      for (const [page, cached] of this.#pages) {
        if (!keep.has(page) && cached.lastUsed < oldest) {
          victim = page;
          oldest = cached.lastUsed;
        }
      }
      if (victim === null) return;
      this.#pages.delete(victim);
    }
  }
}

/**
 * The fresh records, with the previous object kept for each one that did not change: a cell whose
 * record is the same object has nothing to redraw.
 */
function reuseRecords(
  previous: ImageRecord[],
  fresh: ImageRecord[],
): ImageRecord[] {
  return fresh.map((record, i) => {
    const old = previous[i];
    return old !== undefined && sameRecord(old, record) ? old : record;
  });
}

function sameRecord(a: ImageRecord, b: ImageRecord): boolean {
  return (
    a.id === b.id &&
    a.path === b.path &&
    a.thumbnailPath === b.thumbnailPath &&
    a.error === b.error &&
    a.scannedAt === b.scannedAt &&
    a.clusterId === b.clusterId &&
    a.clusterName === b.clusterName
  );
}
