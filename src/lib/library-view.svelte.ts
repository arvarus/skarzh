import { ImagePages, type ImagePagesOptions } from "./image-pages.svelte";
import { ImagePreview, type ImagePreviewOptions } from "./image-preview.svelte";
import { ImageViewer, type ImageViewerOptions } from "./image-viewer.svelte";
import {
  DEFAULT_SIMILARITY_LEVEL,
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
 * It also holds the selection: the position of the image the side panel shows (`select`,
 * `clearSelection`), the record at that position, and the large preview of that image
 * (`preview`, which the screen keeps pointed at `previewTarget`). The selection is a position
 * of the grid, so it is dropped when the order changes and when the library shrinks under it.
 * The full screen view (`viewer`) shows the selected image: opening it selects the image, moving
 * in it moves the selection, closing it keeps the selection (the panel stays); dropping the
 * selection closes it.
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

  /** Position (in the sorted list) of the image the side panel shows, `null` without panel. */
  #selected = $state<number | null>(null);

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
        record: (index) => this.pages.get(index),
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

  /** Position of the selected image, `null` when none (the side panel is closed). */
  get selectedIndex(): number | null {
    const index = this.#selected;
    return index !== null && index < this.total ? index : null;
  }

  /** The selected image; `undefined` when none, or while its page is not loaded yet. */
  get selectedRecord(): ImageRecord | undefined {
    const index = this.selectedIndex;
    return index === null ? undefined : this.pages.get(index);
  }

  /**
   * The id of the image whose large preview is wanted: the selected one, unless it could not be
   * processed by the scan (it has no preview to ask for) or is not loaded yet.
   */
  get previewTarget(): number | null {
    const record = this.selectedRecord;
    return record && !record.error ? record.id : null;
  }

  /** Selects the image at `index` (out of range: nothing is selected). */
  select(index: number): void {
    if (Number.isInteger(index) && index >= 0 && index < this.total) {
      this.#selected = index;
    } else {
      this.clearSelection();
    }
  }

  /** Closes the side panel (and the full screen view, which needs a selection). */
  clearSelection(): void {
    this.#selected = null;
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
      if (this.#selected !== null && this.#selected >= stats.total) {
        this.clearSelection();
      }
      if (changed || force) this.pages.invalidate();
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
}
