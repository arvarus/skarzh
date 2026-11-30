import { getPreview, previewUrl } from "./library";
import { toAppError, type AppError } from "./session";

/** What the side panel shows for the large preview. */
export type PreviewState =
  /** Nothing is wanted (no selection, or an image that has no preview). */
  | { kind: "idle" }
  /** The backend is making the preview (or it is about to be asked). */
  | { kind: "loading" }
  /** `url` is ready for an `<img>`. */
  | { kind: "ready"; url: string }
  | { kind: "error"; error: AppError };

export interface ImagePreviewOptions {
  /**
   * How long a new target has to stay the target before the backend is asked for its preview:
   * holding an arrow key crosses many images and only the one it stops on needs decoding.
   */
  debounceMs?: number;
  /** Where the previews come from: path of the JPEG for an image id (the backend by default). */
  fetchPreview?: (id: number) => Promise<string>;
}

export const DEFAULT_PREVIEW_DEBOUNCE_MS = 120;

/**
 * Loads the large preview of the image the side panel shows. The owner says which image it is
 * (`follow(id)`, or `null` for none) every time the selection changes; the preview of the latest
 * one is asked from the backend after a short pause, and an answer that arrives for an image that
 * is not the target any more (the user moved on, or closed the panel) is ignored.
 */
export class ImagePreview {
  state = $state.raw<PreviewState>({ kind: "idle" });

  readonly #debounceMs: number;
  readonly #fetchPreview: (id: number) => Promise<string>;
  #target: number | null = null;
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** Numbers the requests: an answer is used only when it is still the latest one. */
  #request = 0;

  constructor(options: ImagePreviewOptions = {}) {
    this.#debounceMs = options.debounceMs ?? DEFAULT_PREVIEW_DEBOUNCE_MS;
    this.#fetchPreview = options.fetchPreview ?? getPreview;
  }

  /** The id whose preview is shown or loading, `null` when none. */
  get target(): number | null {
    return this.#target;
  }

  /**
   * Makes `id` the image to preview (`null`: none). Following the id it already follows does
   * nothing, so it can be called from an effect.
   */
  follow(id: number | null): void {
    if (id === this.#target) return;
    this.#target = id;
    this.#schedule();
  }

  /** Asks again for the preview of the current target, after a failure. */
  retry(): void {
    if (this.#target === null) return;
    this.#schedule(true);
  }

  /** Forgets everything: nothing will be shown or requested any more. */
  destroy(): void {
    this.#target = null;
    this.#cancel();
    this.state = { kind: "idle" };
  }

  #cancel(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#request++;
  }

  #schedule(immediate = false): void {
    this.#cancel();
    const id = this.#target;
    if (id === null) {
      this.state = { kind: "idle" };
      return;
    }
    this.state = { kind: "loading" };
    const request = this.#request;
    const run = (): void => {
      this.#timer = undefined;
      void this.#load(id, request);
    };
    if (immediate || this.#debounceMs <= 0) run();
    else this.#timer = setTimeout(run, this.#debounceMs);
  }

  async #load(id: number, request: number): Promise<void> {
    try {
      const path = await this.#fetchPreview(id);
      if (request !== this.#request) return;
      this.state = { kind: "ready", url: previewUrl(path) };
    } catch (error) {
      if (request !== this.#request) return;
      this.state = { kind: "error", error: toAppError(error) };
    }
  }
}
