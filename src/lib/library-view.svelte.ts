import { ImagePages, type ImagePagesOptions } from "./image-pages.svelte";
import { getLibraryStats, type ImageSort, type LibraryStats } from "./library";
import { ScanState } from "./scan-state.svelte";
import { toAppError, type AppError } from "./session";
import { throttle } from "./throttle";

/** How often the number of images is read while a scan runs. */
export const STATS_REFRESH_MS = 1000;

export interface LibraryViewOptions {
  pages?: ImagePagesOptions;
  /** Minimum time between two readings of the number of images while a scan runs. */
  statsRefreshMs?: number;
}

/**
 * What the library screen shows: the scan, the number of images and the grid's records. It wires
 * them together: the number of images is read when the screen opens, while the scan runs (at most
 * once per `statsRefreshMs`) and when it ends; every reading that finds a different number, and
 * the end of the scan, make the loaded pages refresh, so the grid grows with the index without
 * flashing the cells it already shows.
 */
export class LibraryView {
  readonly scan: ScanState;
  readonly pages: ImagePages;

  stats = $state.raw<LibraryStats | null>(null);
  /** The last failure to read the number of images. */
  statsError = $state.raw<AppError | null>(null);
  /** Changes with the sort: the grid goes back to its top when it does. */
  generation = $state(0);

  readonly #refreshStatsThrottled: ReturnType<typeof throttle>;
  #destroyed = false;
  /** Readings of the stats are numbered so that a late answer cannot override a newer one. */
  #statsRequest = 0;

  constructor(options: LibraryViewOptions = {}) {
    this.pages = new ImagePages(options.pages);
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
    this.generation++;
  }
}
