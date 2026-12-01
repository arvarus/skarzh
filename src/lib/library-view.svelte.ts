import { ImagePages, type ImagePagesOptions } from "./image-pages.svelte";
import { ImagePreview, type ImagePreviewOptions } from "./image-preview.svelte";
import { ImageViewer, type ImageViewerOptions } from "./image-viewer.svelte";
import {
  DEFAULT_SIMILARITY_LEVEL,
  getImage,
  getImagePosition,
  getLibraryStats,
  SIMILARITY_DISTANCES,
  SIMILARITY_LEVELS,
  type ImageRecord,
  type ImageSort,
  type LibraryStats,
  type SimilarityLevel,
} from "./library";
import { ScanState } from "./scan-state.svelte";
import { toAppError, type AppError } from "./session";
import { throttle } from "./throttle";

/** How often the number of images is read while a scan runs. */
export const STATS_REFRESH_MS = 1000;

export interface LibraryViewOptions {
  pages?: ImagePagesOptions;
  preview?: ImagePreviewOptions;
  viewer?: ImageViewerOptions;
  /** Minimum time between two readings of the number of images while a scan runs. */
  statsRefreshMs?: number;
}

/**
 * What the library screen shows: the scan, the number of images and the grid's records. It wires
 * them together: the number of images is read when the screen opens, while the scan runs (at most
 * once per `statsRefreshMs`) and when it ends; every reading that finds a different number, and
 * the end of the scan, make the loaded pages refresh, so the grid grows with the index without
 * flashing the cells it already shows.
 *
 * It also holds the selection: the **image** the side panel shows (`select`, `clearSelection`),
 * its record, its position in the sorted list, and the large preview of that image (`preview`,
 * which the screen keeps pointed at `previewTarget`). The selection is the image, not a place of
 * the grid: `select(index)` takes the image that is there, and from then on the selection is
 * that image's id plus its last known record and position. While a scan inserts or reorders
 * images (every refresh of the pages), the panel and the viewer keep showing the same image, and
 * its position (`selectedIndex`) is found again: in a loaded page that is up to date
 * (`ImagePages.locate`; an outdated page only says where the image was), otherwise with
 * `library_position`, asked (one request at a time, once the pages caught up) after a refresh
 * that invalidated the pages. An image the library no longer has (`library_position` finds nothing and
 * `library_get` confirms it) drops the selection. Otherwise only the sort, the similarity level
 * (under the `similarity` sort) and a library that shrinks under a selection not yet tied to an
 * image drop it. An image selected before its page was loaded stays a position until the page
 * is there; it is tied to its image at the next refresh at the latest.
 *
 * `revealKey` changes whenever the selection is made by an action (a click, a key, the viewer
 * moving on), never by a refresh that only moves the selected image: the grid scrolls to the
 * selection on the former only.
 *
 * The full screen view (`viewer`) shows the selected image: opening it selects the image, moving
 * in it moves the selection (to the previous or next image of the current order), closing it
 * keeps the selection (the panel stays); dropping the selection closes it.
 *
 * The order is the sort and, for the `similarity` sort, its level (strict, standard or wide); the
 * level is kept for the life of the screen. Changing the sort, or the level while the sort is
 * `similarity`, drops the pages, the selection and the scroll position.
 */
export class LibraryView {
  readonly scan: ScanState;
  readonly pages: ImagePages;
  readonly preview: ImagePreview;
  readonly viewer: ImageViewer;

  stats = $state.raw<LibraryStats | null>(null);
  /** The last failure to read the number of images. */
  statsError = $state.raw<AppError | null>(null);
  /** Changes with the sort: the grid goes back to its top when it does. */
  generation = $state(0);

  /** Level of the `similarity` sort; only used while that sort is active. */
  similarityLevel = $state<SimilarityLevel>(DEFAULT_SIMILARITY_LEVEL);

  /** Changes at every selection made by an action: the grid scrolls to the selection then. */
  revealKey = $state(0);

  /** Whether an image is selected (the side panel is open). */
  #hasSelection = $state(false);
  /** Id of the selected image; `null` while the selection is only a position (page not loaded). */
  #selectedId = $state<number | null>(null);
  /** The last record seen of the selected image, shown while its page is not loaded. */
  #knownRecord = $state.raw<ImageRecord | undefined>(undefined);
  /** The last position seen of the selected image (the wanted one while it has no id yet). */
  #knownPosition = $state(0);
  /** Numbers the lookups of the position: a late answer of an older one is ignored. */
  #lookup = 0;
  /** A lookup of the position is running / another one is wanted once it ends. */
  #lookupRunning = false;
  #lookupWanted = false;

  readonly #refreshStatsThrottled: ReturnType<typeof throttle>;
  #destroyed = false;
  /** Readings of the stats are numbered so that a late answer cannot override a newer one. */
  #statsRequest = 0;

  constructor(options: LibraryViewOptions = {}) {
    this.pages = new ImagePages(options.pages);
    this.preview = new ImagePreview(options.preview);
    this.viewer = new ImageViewer(
      {
        total: () => this.total,
        selectedIndex: () => this.selectedIndex,
        select: (index) => this.select(index),
        record: (index) => this.pages.getFresh(index),
        previewState: () => this.preview.state,
      },
      options.viewer,
    );
    this.scan = new ScanState({
      onProgress: () => this.#refreshStatsThrottled(),
      onEnd: () => {
        this.#refreshStatsThrottled.cancel();
        void this.refreshStats(true);
      },
    });
    this.#refreshStatsThrottled = throttle(
      () => void this.refreshStats(false),
      options.statsRefreshMs ?? STATS_REFRESH_MS,
    );
  }

  get total(): number {
    return this.stats?.total ?? 0;
  }

  get sort(): ImageSort {
    return this.pages.sort;
  }

  /** Whether an image is selected (the side panel is open). */
  get hasSelection(): boolean {
    return this.#hasSelection;
  }

  /**
   * Position of the selected image in the sorted list, `null` when none (the side panel is
   * closed). It follows the image when the order changes; it is the last known one while the
   * image is in no loaded page.
   */
  get selectedIndex(): number | null {
    if (!this.#hasSelection || this.total === 0) return null;
    // Only a page that is up to date tells where the image is: an outdated one (kept in memory
    // after the window left it) tells where it was.
    const located = this.#locate();
    const position = located?.fresh ? located.index : this.#knownPosition;
    return Math.min(position, this.total - 1);
  }

  /**
   * The selected image, with its last known record while its page is not loaded; `undefined`
   * when none (or when the selection is a position whose page is not loaded yet).
   */
  get selectedRecord(): ImageRecord | undefined {
    if (!this.#hasSelection) return undefined;
    if (this.#selectedId === null) return this.pages.get(this.#knownPosition);
    return this.#locate()?.record ?? this.#knownRecord;
  }

  /**
   * The id of the image whose large preview is wanted: the selected one, unless it could not be
   * processed by the scan (it has no preview to ask for) or is not loaded yet.
   */
  get previewTarget(): number | null {
    const record = this.selectedRecord;
    return record && !record.error ? record.id : null;
  }

  /**
   * Selects the image at `index` (out of range: nothing is selected). The image is the one in
   * the loaded record at that position; when its page is not loaded the selection waits for it.
   */
  select(index: number): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.total) {
      this.clearSelection();
      return;
    }
    this.#lookup++;
    const record = this.pages.getFresh(index);
    this.#hasSelection = true;
    this.#selectedId = record?.id ?? null;
    this.#knownRecord = record;
    this.#knownPosition = index;
    this.revealKey++;
  }

  /** Closes the side panel (and the full screen view, which needs a selection). */
  clearSelection(): void {
    this.#lookup++;
    this.#hasSelection = false;
    this.#selectedId = null;
    this.#knownRecord = undefined;
    this.#knownPosition = 0;
    this.viewer.close();
  }

  /** Reads the number of images already indexed, then follows (or starts) the scan. */
  async open(): Promise<void> {
    // The grid shows what a previous run indexed while this one is checked or running.
    const stats = this.refreshStats(false);
    await this.scan.attach();
    await stats;
  }

  /** Stops listening and timers. The screen calls it when it goes away. */
  destroy(): void {
    this.#destroyed = true;
    this.#refreshStatsThrottled.cancel();
    this.scan.destroy();
    this.preview.destroy();
    this.viewer.destroy();
  }

  /**
   * Reads the number of images. The loaded pages are refreshed when it changed, or when `force`
   * is set (the end of a scan can change rows without changing the count).
   */
  async refreshStats(force: boolean): Promise<void> {
    const request = ++this.#statsRequest;
    try {
      const stats = await getLibraryStats();
      if (this.#destroyed || request !== this.#statsRequest) return;
      const changed = stats.total !== this.total;
      this.stats = stats;
      this.statsError = null;
      this.pages.setTotal(stats.total);
      this.#settle();
      if (
        this.#hasSelection &&
        (stats.total === 0 ||
          (this.#selectedId === null && this.#knownPosition >= stats.total))
      ) {
        this.clearSelection();
      }
      if (changed || force) {
        this.pages.invalidate();
        this.#wantLookup();
      }
    } catch (error) {
      if (this.#destroyed || request !== this.#statsRequest) return;
      this.statsError = toAppError(error);
    }
  }

  /** Changes the order of the grid: the loaded pages are dropped and the grid goes to its top. */
  setSort(sort: ImageSort): void {
    if (sort === this.pages.sort) return;
    this.pages.setSort(sort);
    this.clearSelection();
    this.generation++;
  }

  /**
   * Changes how close two images must be to be grouped by the `similarity` sort, like a sort
   * change when that sort is active. Under another sort it is only remembered for later.
   */
  setSimilarityLevel(level: SimilarityLevel): void {
    // Whatever the caller types say, the backend only ever gets one of the three distances.
    if (!SIMILARITY_LEVELS.includes(level)) return;
    if (level === this.similarityLevel) return;
    this.similarityLevel = level;
    const active = this.pages.sort === "similarity";
    this.pages.setSimilarityDistance(SIMILARITY_DISTANCES[level]);
    if (active) {
      this.clearSelection();
      this.generation++;
    }
  }

  /** Where the loaded pages hold the selected image, `undefined` when they do not (or none). */
  #locate():
    { index: number; record: ImageRecord; fresh: boolean } | undefined {
    const id = this.#selectedId;
    return id === null ? undefined : this.pages.locate(id);
  }

  /**
   * Takes what the loaded pages know before they are refreshed: a selection that is only a
   * position gets its image when that record is loaded, a selected image keeps its latest record
   * and position.
   */
  #settle(): void {
    if (!this.#hasSelection) return;
    if (this.#selectedId === null) {
      const record = this.pages.getFresh(this.#knownPosition);
      if (record) {
        this.#selectedId = record.id;
        this.#knownRecord = record;
      }
      return;
    }
    const found = this.#locate();
    if (found) {
      this.#knownRecord = found.record;
      // An outdated page must not overwrite what the backend told.
      if (found.fresh) this.#knownPosition = found.index;
    }
  }

  /**
   * A refresh changed the list: the position of the selected image has to be checked. One lookup
   * runs at a time (a slow answer is never discarded by the next refresh, and requests do not
   * pile up): what was wanted meanwhile runs once it ends, with the state of that moment.
   */
  #wantLookup(): void {
    if (this.#selectedId === null) return;
    this.#lookupWanted = true;
    if (!this.#lookupRunning) void this.#drainLookups();
  }

  async #drainLookups(): Promise<void> {
    this.#lookupRunning = true;
    try {
      while (this.#lookupWanted && !this.#destroyed) {
        this.#lookupWanted = false;
        await this.#follow();
      }
    } finally {
      this.#lookupRunning = false;
    }
  }

  /**
   * Finds where the selected image is now, once the pages have caught up with the refresh: from
   * an up to date page when one holds it, otherwise by asking the backend. Drops the selection
   * when the library no longer has the image. An answer that arrives after the selection or the
   * order changed is ignored; a failure keeps the selection (the next refresh asks again).
   */
  async #follow(): Promise<void> {
    const request = ++this.#lookup;
    const stale = (): boolean => this.#destroyed || request !== this.#lookup;
    try {
      await this.pages.whenIdle();
      if (stale()) return;
      const id = this.#selectedId;
      if (id === null) return;
      const found = this.#locate();
      if (found?.fresh) {
        this.#knownRecord = found.record;
        this.#knownPosition = found.index;
        return;
      }
      const position = await getImagePosition(id, {
        sort: this.pages.sort,
        similarityDistance: this.pages.similarityDistance,
      });
      if (stale()) return;
      if (position !== null) {
        this.#knownPosition = position;
        return;
      }
      // "Not found" is also what a library that changes under a `similarity` request answers.
      const image = await getImage(id);
      if (stale()) return;
      if (image === null) this.clearSelection();
    } catch {
      // The selection stays as it is.
    }
  }
}
