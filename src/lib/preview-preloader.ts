import { getPreview, previewUrl } from "./library";

export interface PreviewPreloaderOptions {
  /** Where the previews come from: path of the JPEG for an image id (the backend by default). */
  fetchPreview?: (id: number) => Promise<string>;
  /** Warms the browser with a preview URL (an `Image` that loads it by default). */
  warm?: (url: string) => unknown;
  /** Requests in flight at the same time, 2 by default (the two neighbours). */
  maxInFlight?: number;
  /** Images already asked for that are remembered, so that they are not asked for again. */
  remember?: number;
}

export const DEFAULT_MAX_IN_FLIGHT = 2;
export const DEFAULT_REMEMBER = 8;

/** Loads a URL in the browser without showing it. */
function warmWithImage(url: string): HTMLImageElement | undefined {
  if (typeof Image === "undefined") return undefined;
  const image = new Image();
  image.src = url;
  return image;
}

/**
 * Asks the backend for the previews of the images next to the one the full screen view shows, so
 * that going to them is quick. Previews share the decoding memory of the scan, so it is
 * deliberately small:
 *
 * - only the images the owner wants now are requested (`update`), never more than `maxInFlight`
 *   at a time, and a request is only started when a slot is free: the images the owner left in
 *   the meantime (holding an arrow key) are dropped before they are asked for, not queued;
 * - nothing is requested while `allowed` is false (the preview of the current image is still
 *   being made: it comes first, and while an arrow key is held nothing is ever ready);
 * - an image already asked for is not asked for again (a bounded memory of the last `remember`);
 * - a failure is ignored (the preview is asked for again, and the error shown, when the image
 *   becomes the current one), and so is an answer for an image that is not wanted any more.
 */
export class PreviewPreloader {
  readonly #fetchPreview: (id: number) => Promise<string>;
  readonly #warm: (url: string) => unknown;
  readonly #maxInFlight: number;
  readonly #remember: number;

  #wanted: number[] = [];
  #allowed = false;
  #destroyed = false;
  readonly #inFlight = new Set<number>();
  /** Images asked for (successfully or not), oldest first. */
  readonly #done = new Set<number>();
  /** What `warm` returned, kept for the wanted images only (an `Image` must not be collected). */
  readonly #warmed = new Map<number, unknown>();

  constructor(options: PreviewPreloaderOptions = {}) {
    this.#fetchPreview = options.fetchPreview ?? getPreview;
    this.#warm = options.warm ?? warmWithImage;
    this.#maxInFlight = Math.max(
      1,
      options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT,
    );
    this.#remember = Math.max(1, options.remember ?? DEFAULT_REMEMBER);
  }

  /** Requests in flight (for tests and diagnostics). */
  get inFlight(): number {
    return this.#inFlight.size;
  }

  /**
   * Says which images are wanted (nearest first) and whether the backend may be asked now.
   * Replaces the previous wish; starts what the free slots allow.
   */
  update(ids: readonly number[], allowed: boolean): void {
    if (this.#destroyed) return;
    this.#wanted = ids.slice(0, this.#maxInFlight);
    this.#allowed = allowed;
    for (const id of this.#warmed.keys()) {
      if (!this.#wanted.includes(id)) this.#warmed.delete(id);
    }
    this.#pump();
  }

  /** Forgets everything: nothing more is requested and late answers are ignored. */
  destroy(): void {
    this.#destroyed = true;
    this.#wanted = [];
    this.#warmed.clear();
    this.#done.clear();
  }

  #pump(): void {
    if (!this.#allowed) return;
    for (const id of this.#wanted) {
      if (this.#inFlight.size >= this.#maxInFlight) return;
      if (this.#inFlight.has(id) || this.#done.has(id)) continue;
      this.#start(id);
    }
  }

  #start(id: number): void {
    this.#inFlight.add(id);
    this.#done.add(id);
    while (this.#done.size > this.#remember) {
      const oldest = this.#done.values().next().value as number;
      this.#done.delete(oldest);
    }
    this.#fetchPreview(id).then(
      (path) => {
        this.#inFlight.delete(id);
        if (!this.#destroyed && this.#wanted.includes(id)) {
          try {
            this.#warmed.set(id, this.#warm(previewUrl(path)));
          } catch {
            // Only an optimisation.
          }
        }
        this.#pump();
      },
      () => {
        // Silent: the image will ask for its own preview, and show the error, when it is shown.
        this.#inFlight.delete(id);
        this.#pump();
      },
    );
  }
}
