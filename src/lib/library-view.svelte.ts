import { ImagePages, type ImagePagesOptions } from "./image-pages.svelte";
import { ImagePreview, type ImagePreviewOptions } from "./image-preview.svelte";
import { ImageSelection, type SelectedImages } from "./image-selection.svelte";
import { ImageViewer, type ImageViewerOptions } from "./image-viewer.svelte";
import {
  DEFAULT_SIMILARITY_LEVEL,
  getImage,
  getImagePosition,
  getLibraryStats,
  listImageIds,
  MAX_IDS_PAGE,
  SIMILARITY_DISTANCES,
  SIMILARITY_LEVELS,
  type ImageRecord,
  type ImageRef,
  type ImageSort,
  type LibraryStats,
  type SimilarityLevel,
} from "./library";
import { ScanState } from "./scan-state.svelte";
import { toAppError, type AppError } from "./session";
import { throttle } from "./throttle";

/** How often the number of images is read while a scan runs. */
export const STATS_REFRESH_MS = 1000;

/**
 * The longest range of images that `selectRange` takes from loaded records when it can; a longer
 * one is read from the backend (which does not need the pages).
 */
export const MAX_LOCAL_RANGE = 1000;

/** How many times the check of the selected images is repeated when its answer does not hold. */
const MAX_PRUNE_ATTEMPTS = 3;

export interface LibraryViewOptions {
  pages?: ImagePagesOptions;
  preview?: ImagePreviewOptions;
  viewer?: ImageViewerOptions;
  /** Minimum time between two readings of the number of images while a scan runs. */
  statsRefreshMs?: number;
}

/** What a selection keeps of an image. */
function refOf(record: ImageRecord): ImageRef {
  return { id: record.id, size: record.size };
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
 * **Several images** can be selected (`selection`: the set of their ids, their number and total
 * size). `select` is a plain selection (one image), `toggle` adds or removes one, `selectRange`
 * selects everything between the focused image (the anchor: the one of the last `select` or
 * `toggle`) and another one in the current order, `selectAll` the whole library. The ids of a
 * range come from the backend (`library_ids`), so none of them needs a loaded page. The set is
 * made of ids, so it follows the images when the order changes; after a refresh that may have
 * removed images (the end of a scan, a library that shrinks) the ids the library no longer has
 * leave it. With one image selected everything above applies as it always did; with two or more
 * the side panel shows a summary and no preview is asked for (`previewTarget` is `null`). The
 * focused image (`selectedIndex`, `selectedRecord`) is then the anchor of the ranges and what the
 * keyboard cursor sits on: it may be outside the set (it was removed with Ctrl+click) or missing
 * (it vanished); the set is the selection.
 *
 * `revealKey` changes whenever the focus is moved by an action (a click, a key, the viewer
 * moving on), never by a refresh that only moves the focused image, nor by a range that leaves
 * the anchor where it is: the grid scrolls to the focused image on the former only.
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

  /** Changes at every move of the focus made by an action: the grid scrolls to it then. */
  revealKey = $state(0);

  /** Whether there is a focused image (the anchor; with one image selected, that image). */
  #hasFocus = $state(false);
  /** Id of the focused image; `null` while the focus is only a position (page not loaded). */
  #selectedId = $state<number | null>(null);
  /** The last record seen of the focused image, shown while its page is not loaded. */
  #knownRecord = $state.raw<ImageRecord | undefined>(undefined);
  /** The last position seen of the focused image (the wanted one while it has no id yet). */
  #knownPosition = $state(0);
  /** Numbers the lookups of the position: a late answer of an older one is ignored. */
  #lookup = 0;
  /** A lookup of the position is running / another one is wanted once it ends. */
  #lookupRunning = false;
  #lookupWanted = false;

  /** The selected images (ids and sizes). */
  readonly #selection = new ImageSelection();
  /** Numbers the changes of the selection: the answer of a range asked before one is dropped. */
  #op = 0;
  /** A check that the selected images still exist is running / wanted once it ends. */
  #pruneRunning = false;
  #pruneWanted = false;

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

  /** The selected images: their ids, their number and their total size. */
  get selection(): SelectedImages {
    return this.#selection;
  }

  /** Whether something is selected (the side panel is open). */
  get hasSelection(): boolean {
    return this.#hasFocus || this.#selection.count > 0;
  }

  /** Whether several images are selected (the panel shows a summary, not a preview). */
  get isMultiple(): boolean {
    return this.#selection.count >= 2;
  }

  /**
   * Whether the image at `index` is selected, for the grid: the image of a loaded record that is
   * in the set, or, with at most one image selected, the focused one (also while its record is
   * not loaded).
   */
  isSelected(index: number): boolean {
    if (this.#selection.count >= 2) {
      const record = this.pages.get(index);
      return record !== undefined && this.#selection.has(record.id);
    }
    return this.#hasFocus && index === this.selectedIndex;
  }

  /**
   * Position of the focused image in the sorted list, `null` when none. With a single selection
   * it is the selected image (the side panel is open). It follows the image when the order
   * changes; it is the last known one while the image is in no loaded page.
   */
  get selectedIndex(): number | null {
    if (!this.#hasFocus || this.total === 0) return null;
    // Only a page that is up to date tells where the image is: an outdated one (kept in memory
    // after the window left it) tells where it was.
    const located = this.#locate();
    const position = located?.fresh ? located.index : this.#knownPosition;
    return Math.min(position, this.total - 1);
  }

  /**
   * The focused image, with its last known record while its page is not loaded; `undefined`
   * when none (or when the focus is a position whose page is not loaded yet).
   */
  get selectedRecord(): ImageRecord | undefined {
    if (!this.#hasFocus) return undefined;
    if (this.#selectedId === null) return this.pages.get(this.#knownPosition);
    return this.#locate()?.record ?? this.#knownRecord;
  }

  /**
   * The id of the image whose large preview is wanted: the selected one, unless several images
   * are selected, it could not be processed by the scan (it has no preview to ask for) or it is
   * not loaded yet.
   */
  get previewTarget(): number | null {
    if (this.isMultiple) return null;
    const record = this.selectedRecord;
    return record && !record.error ? record.id : null;
  }

  /**
   * Selects only the image at `index` (out of range: nothing is selected): a click, Space, a
   * move of the keyboard while something is selected. The image is the one in the loaded record
   * at that position; when its page is not loaded the selection waits for it.
   */
  select(index: number): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.total) {
      this.clearSelection();
      return;
    }
    this.#op++;
    const record = this.pages.getFresh(index);
    this.#setFocus(index, record);
    // A focus that is still only a position has no image to hold yet: `#settle` adds it.
    this.#selection.replace(record ? [refOf(record)] : []);
  }

  /**
   * Adds the image at `index` to the selection, or removes it when it is selected (Ctrl+click,
   * Ctrl+Space): it becomes the focused image, the anchor of the next range. Does nothing out of
   * range or while the record of that position is not loaded (there is no image to add).
   * Removing the last image clears the selection; going down to one image makes that image the
   * focused one, as a plain selection would.
   */
  toggle(index: number): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.total) return;
    const record = this.pages.getFresh(index);
    if (!record) return;
    this.#settle();
    this.#op++;
    if (!this.#selection.remove(record.id)) this.#selection.add(refOf(record));
    this.#setFocus(index, record);
    this.#settled();
  }

  /**
   * Selects the images from the focused one (the anchor, which stays) to the one at `index`, in
   * the current order (Shift+click, Shift+arrows), replacing what was selected. Without a
   * focused image it is a plain `select(index)`. A range of loaded records is selected at once,
   * any other is read from the backend (`library_ids`) and applied when it arrives, unless the
   * selection changed meanwhile.
   */
  selectRange(index: number): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.total) return;
    const anchor = this.selectedIndex;
    if (anchor === null) {
      this.select(index);
      return;
    }
    const first = Math.min(anchor, index);
    const last = Math.max(anchor, index);
    const op = ++this.#op;
    const loaded = this.#loadedRange(first, last);
    if (loaded) {
      this.#selection.replace(loaded);
      this.#settled();
      return;
    }
    void this.#applyRange(op, first, last);
  }

  /**
   * Selects every image of the library (Ctrl+A). The ids come from the backend in as many calls
   * as `ceil(total / MAX_IDS_PAGE)`; the focused image, if any, stays the anchor.
   */
  selectAll(): void {
    if (this.total === 0) return;
    void this.#applyRange(++this.#op, 0, this.total - 1);
  }

  /** Empties the selection: closes the side panel (and the full screen view, which needs one). */
  clearSelection(): void {
    this.#op++;
    this.#lookup++;
    this.#hasFocus = false;
    this.#selectedId = null;
    this.#knownRecord = undefined;
    this.#knownPosition = 0;
    this.#selection.clear();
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
      const before = this.total;
      const changed = stats.total !== before;
      this.stats = stats;
      this.statsError = null;
      this.pages.setTotal(stats.total);
      this.#settle();
      if (stats.total === 0) {
        if (this.hasSelection) this.clearSelection();
      } else if (
        this.#hasFocus &&
        this.#selectedId === null &&
        this.#knownPosition >= stats.total
      ) {
        this.#dropFocus();
      }
      if (changed || force) {
        this.pages.invalidate();
        this.#wantLookup();
        // Images only leave the index at the end of a scan; a smaller library says it too.
        if (force || stats.total < before) this.#wantPrune();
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

  /** Where the loaded pages hold the focused image, `undefined` when they do not (or none). */
  #locate():
    { index: number; record: ImageRecord; fresh: boolean } | undefined {
    const id = this.#selectedId;
    return id === null ? undefined : this.pages.locate(id);
  }

  /** Focuses the image at `index` (whose record is `record` when it is loaded), by an action. */
  #setFocus(index: number, record: ImageRecord | undefined): void {
    this.#lookup++;
    this.#hasFocus = true;
    this.#selectedId = record?.id ?? null;
    this.#knownRecord = record;
    this.#knownPosition = index;
    this.revealKey++;
  }

  /**
   * Focuses an image known by its id only (the one left selected when others were removed):
   * where it is and what it looks like is found in the loaded pages, otherwise asked. The grid
   * does not scroll to it.
   */
  #focusOnImage(id: number): void {
    const found = this.pages.locate(id);
    this.#lookup++;
    this.#hasFocus = true;
    this.#selectedId = id;
    this.#knownRecord = found?.record;
    if (found?.fresh) this.#knownPosition = found.index;
    this.#wantLookup();
  }

  /**
   * The focused image is gone: the selection goes with it when it was the only one, otherwise
   * the others stay selected and there is no anchor any more.
   */
  #dropFocus(): void {
    if (this.#selection.count === 0) {
      this.clearSelection();
      return;
    }
    this.#lookup++;
    this.#hasFocus = false;
    this.#selectedId = null;
    this.#knownRecord = undefined;
    this.#knownPosition = 0;
    this.viewer.close();
    this.#settled();
  }

  /**
   * Brings the focus in line with the set after it changed: nothing left closes the panel, and
   * one image left is the focused one (the panel shows it as a plain selection).
   */
  #settled(): void {
    const count = this.#selection.count;
    if (count === 0) {
      // A focus that is only a position still waits for its image.
      if (this.#selectedId !== null) this.clearSelection();
      return;
    }
    if (count === 1) {
      const only = this.#selection.only;
      if (only !== null && only !== this.#selectedId) this.#focusOnImage(only);
    }
  }

  /** The records of the positions `first` to `last` when all are loaded and up to date. */
  #loadedRange(first: number, last: number): ImageRef[] | null {
    if (last - first >= MAX_LOCAL_RANGE) return null;
    const images: ImageRef[] = [];
    for (let index = first; index <= last; index++) {
      const record = this.pages.getFresh(index);
      if (!record) return null;
      images.push(refOf(record));
    }
    return images;
  }

  /**
   * The images of the positions `first` to `last` of the current order, read from the backend
   * by ranges of `MAX_IDS_PAGE`. `null` when the selection changed (or the screen went away)
   * while they were being read: the answer is out of date.
   */
  async #readRange(
    op: number,
    first: number,
    last: number,
  ): Promise<ImageRef[] | null> {
    const sort = this.pages.sort;
    const similarityDistance = this.pages.similarityDistance;
    const images: ImageRef[] = [];
    for (let offset = first; offset <= last; offset += MAX_IDS_PAGE) {
      const limit = Math.min(MAX_IDS_PAGE, last - offset + 1);
      const chunk = await listImageIds({
        sort,
        offset,
        limit,
        similarityDistance,
      });
      if (this.#destroyed || op !== this.#op) return null;
      for (const image of chunk) images.push(image);
    }
    return images;
  }

  /** Makes the images of a range of the order the selection, once the backend gave them. */
  async #applyRange(op: number, first: number, last: number): Promise<void> {
    try {
      const images = await this.#readRange(op, first, last);
      if (images === null) return;
      this.#selection.replace(images);
      this.#settled();
    } catch {
      // The selection stays as it is.
    }
  }

  /** A refresh may have removed images: the selected ones have to be checked. */
  #wantPrune(): void {
    if (this.#selection.count === 0) return;
    this.#pruneWanted = true;
    if (!this.#pruneRunning) void this.#drainPrunes();
  }

  async #drainPrunes(): Promise<void> {
    this.#pruneRunning = true;
    try {
      while (this.#pruneWanted && !this.#destroyed) {
        this.#pruneWanted = false;
        for (
          let attempt = 0;
          attempt < MAX_PRUNE_ATTEMPTS &&
          !this.#destroyed &&
          this.#selection.count > 0;
          attempt++
        ) {
          if (await this.#prune()) break;
        }
      }
    } finally {
      this.#pruneRunning = false;
    }
  }

  /**
   * Drops the selected ids the library no longer has (and refreshes the sizes of the others),
   * from the ids of the whole current order. Returns `false` when it has to be done again: the
   * selection changed meanwhile, or the answer does not hold as many images as the library
   * (it changed again under the request: an incomplete list would drop images that are there).
   * A failure keeps the selection (the next refresh asks again).
   */
  async #prune(): Promise<boolean> {
    const total = this.total;
    if (total === 0) return true;
    try {
      const images = await this.#readRange(this.#op, 0, total - 1);
      if (this.#destroyed) return true;
      if (images === null || images.length !== total || this.total !== total) {
        return false;
      }
      const focus = this.#selectedId;
      // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local, not state
      const alive = new Set(images.map((image) => image.id));
      this.#selection.retain(images);
      if (focus !== null && !alive.has(focus)) this.#dropFocus();
      else this.#settled();
    } catch {
      // The selection stays as it is.
    }
    return true;
  }

  /**
   * Takes what the loaded pages know before they are refreshed: a focus that is only a position
   * gets its image when that record is loaded (and, as a plain selection, the image is selected),
   * a focused image keeps its latest record and position.
   */
  #settle(): void {
    if (!this.#hasFocus) return;
    if (this.#selectedId === null) {
      const record = this.pages.getFresh(this.#knownPosition);
      if (record) {
        this.#selectedId = record.id;
        this.#knownRecord = record;
        if (this.#selection.count === 0)
          this.#selection.replace([refOf(record)]);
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
   * A refresh changed the list: the position of the focused image has to be checked. One lookup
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
   * Finds where the focused image is now, once the pages have caught up with the refresh: from
   * an up to date page when one holds it, otherwise by asking the backend. Drops the focus (and
   * the selection when it was the only image) when the library no longer has the image. An answer
   * that arrives after the selection or the order changed is ignored; a failure keeps the
   * selection (the next refresh asks again).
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
        // An image focused by its id only (the one left of a selection) has no record yet.
        if (this.#knownRecord === undefined) {
          const image = await getImage(id);
          if (stale()) return;
          if (image !== null) this.#knownRecord = image;
        }
        return;
      }
      // "Not found" is also what a library that changes under a `similarity` request answers.
      const image = await getImage(id);
      if (stale()) return;
      if (image === null) {
        this.#selection.remove(id);
        this.#dropFocus();
      }
    } catch {
      // The selection stays as it is.
    }
  }
}
