import { getIdenticalImages, type IdenticalImage } from "./library";
import { toAppError, type AppError } from "./session";

/** What the side panel shows about the copies of the selected image. */
export type IdenticalState =
  /** Nothing is wanted (no single selected image). */
  | { kind: "idle" }
  /** The copies of a new image are being read (or about to be). */
  | { kind: "loading" }
  /** The other images with the same bytes, possibly none. */
  | { kind: "ready"; images: IdenticalImage[] }
  /** The read failed: the panel shows nothing, `error` is for whoever wants to look. */
  | { kind: "error"; error: AppError };

export interface IdenticalImagesOptions {
  /**
   * How long a new target has to stay the target before the backend is asked: holding an arrow
   * key crosses many images and only the one it stops on matters.
   */
  debounceMs?: number;
  /** Where the copies come from: the other images with the same bytes (the backend by default). */
  fetchIdentical?: (id: number) => Promise<IdenticalImage[]>;
}

export const DEFAULT_IDENTICAL_DEBOUNCE_MS = 120;

/** Whether two answers list the same images, so that the old one can be kept (no redraw). */
function sameImages(a: IdenticalImage[], b: IdenticalImage[]): boolean {
  return (
    a.length === b.length &&
    a.every((image, i) => image.id === b[i].id && image.path === b[i].path)
  );
}

/**
 * Loads the images that are byte for byte the same file as the one the side panel shows. The
 * owner says which image it is (`follow(id)`, or `null` for none: nothing selected, or several
 * images) every time the selection changes, and calls `refresh()` when the library may have
 * changed under it (the end of a scan, which fills the hashes, a removal, a deletion, an undo).
 * The requests are numbered: an answer that arrives for an image the user left, or from before a
 * newer request, is ignored. A refresh keeps showing the previous answer until the new one comes
 * (no flash), and replaces it only when it differs.
 */
export class IdenticalImages {
  state = $state.raw<IdenticalState>({ kind: "idle" });

  readonly #debounceMs: number;
  readonly #fetchIdentical: (id: number) => Promise<IdenticalImage[]>;
  #target: number | null = null;
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** Numbers the requests: an answer is used only when it is still the latest one. */
  #request = 0;

  constructor(options: IdenticalImagesOptions = {}) {
    this.#debounceMs = options.debounceMs ?? DEFAULT_IDENTICAL_DEBOUNCE_MS;
    this.#fetchIdentical = options.fetchIdentical ?? getIdenticalImages;
  }

  /** The id whose copies are shown or loading, `null` when none. */
  get target(): number | null {
    return this.#target;
  }

  /**
   * Makes `id` the image to look at (`null`: none). Following the id it already follows does
   * nothing, so it can be called from an effect.
   */
  follow(id: number | null): void {
    if (id === this.#target) return;
    this.#target = id;
    this.#cancel();
    if (id === null) {
      this.state = { kind: "idle" };
      return;
    }
    this.state = { kind: "loading" };
    const request = this.#request;
    if (this.#debounceMs <= 0) void this.#load(id, request);
    else {
      this.#timer = setTimeout(() => {
        this.#timer = undefined;
        void this.#load(id, request);
      }, this.#debounceMs);
    }
  }

  /**
   * Reads the copies of the current target again, now: the library may have changed (a copy
   * removed, deleted or restored, the hashes filled by a scan). What is shown stays until the
   * answer comes. Nothing happens without a target, and a target that is still waiting out its
   * pause will read the library as it is then anyway.
   */
  refresh(): void {
    const id = this.#target;
    if (id === null || this.#timer !== undefined) return;
    this.#request++;
    void this.#load(id, this.#request);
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

  async #load(id: number, request: number): Promise<void> {
    try {
      const images = await this.#fetchIdentical(id);
      if (request !== this.#request) return;
      const current = this.state;
      if (current.kind === "ready" && sameImages(current.images, images)) {
        return;
      }
      this.state = { kind: "ready", images };
    } catch (error) {
      if (request !== this.#request) return;
      this.state = { kind: "error", error: toAppError(error) };
    }
  }
}
