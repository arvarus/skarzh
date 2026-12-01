import type { PreviewState } from "./image-preview.svelte";
import type { ImageRecord } from "./library";
import {
  PreviewPreloader,
  type PreviewPreloaderOptions,
} from "./preview-preloader";

/** What the full screen view needs from the library screen's state. */
export interface ViewerHost {
  /** Number of images. */
  total(): number;
  /**
   * Position of the selected image in the sorted list, `null` without selection. It follows the
   * image when the order changes under it.
   */
  selectedIndex(): number | null;
  /** Selects the image at a position (the side panel and the grid follow, the grid scrolls to it). */
  select(index: number): void;
  /** The record at a position, `undefined` while its page is not loaded. */
  record(index: number): ImageRecord | undefined;
  /** The state of the large preview of the selected image. */
  previewState(): PreviewState;
}

export type ImageViewerOptions = PreviewPreloaderOptions;

/**
 * The full screen view of an image. It adds an "open" flag to the selection of the library
 * screen: the viewer shows the selected image, and going to the previous or next image selects
 * it, so the side panel behind and the grid are up to date when it closes. Previous and next are
 * the neighbours, in the current order of the grid (the sorted list), of the image shown, wherever
 * it is now (the selection is the image, see `LibraryView`), with no wrap-around.
 *
 * It also preloads the neighbours (see {@link PreviewPreloader}): `syncPreload()` is called from
 * an effect and tells the preloader which of the two neighbours it may ask the backend for.
 */
export class ImageViewer {
  readonly #host: ViewerHost;
  readonly #preloader: PreviewPreloader;
  #isOpen = $state(false);
  /** Where the last move went (1 forward, -1 back): that neighbour is preloaded first. */
  #direction: 1 | -1 = 1;

  constructor(host: ViewerHost, options: ImageViewerOptions = {}) {
    this.#host = host;
    this.#preloader = new PreviewPreloader(options);
  }

  /** The viewer is showing (it needs a selected image). */
  get open(): boolean {
    return this.#isOpen && this.index !== null;
  }

  /** Position of the image shown, `null` when closed. */
  get index(): number | null {
    const index = this.#host.selectedIndex();
    return index !== null && index < this.#host.total() ? index : null;
  }

  /** 1-based position of the image shown, for "n / total". */
  get position(): number {
    return (this.index ?? 0) + 1;
  }

  get total(): number {
    return this.#host.total();
  }

  get hasPrevious(): boolean {
    return this.index !== null && this.index > 0;
  }

  get hasNext(): boolean {
    return this.index !== null && this.index < this.#host.total() - 1;
  }

  /** Opens the viewer on the image at `index`, which becomes the selection (out of range: nothing). */
  openAt(index: number): void {
    this.#host.select(index);
    // The position of the image may not be `index` (a refresh moved it): what counts is that an
    // image is selected.
    this.#isOpen = this.#host.selectedIndex() !== null;
  }

  /** Closes the viewer; the selection (and so the side panel) stays. */
  close(): void {
    this.#isOpen = false;
    this.#preloader.update([], false);
  }

  /** Goes to the previous image of the grid; does nothing on the first one. */
  previous(): void {
    this.#move(-1);
  }

  /** Goes to the next image of the grid; does nothing on the last one. */
  next(): void {
    this.#move(1);
  }

  /**
   * The ids of the neighbours worth preloading, the one in the direction of the last move first:
   * only those whose record is loaded and that the scan could read.
   */
  get neighbourIds(): number[] {
    const index = this.index;
    if (!this.open || index === null) return [];
    const ids: number[] = [];
    for (const step of [this.#direction, -this.#direction]) {
      const neighbour = index + step;
      if (neighbour < 0 || neighbour >= this.#host.total()) continue;
      const record = this.#host.record(neighbour);
      if (record && !record.error) ids.push(record.id);
    }
    return ids;
  }

  /**
   * Tells the preloader what to ask for. Reads the open flag, the selection, the loaded records
   * and the state of the current preview, so the screen calls it from an effect. The neighbours
   * wait until the current image has its preview (or has none to wait for).
   */
  syncPreload(): void {
    const allowed = this.#host.previewState().kind !== "loading";
    this.#preloader.update(this.neighbourIds, this.open && allowed);
  }

  /** Stops the preloader. The screen calls it when it goes away. */
  destroy(): void {
    this.#isOpen = false;
    this.#preloader.destroy();
  }

  #move(step: 1 | -1): void {
    const index = this.index;
    if (!this.open || index === null) return;
    const target = index + step;
    if (target < 0 || target >= this.#host.total()) return;
    this.#direction = step;
    this.#host.select(target);
  }
}
