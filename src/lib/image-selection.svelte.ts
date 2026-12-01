/* eslint-disable svelte/prefer-svelte-reactivity -- the map is internal bookkeeping: readers depend on `#revision`, not on it */
import type { ImageRef } from "./library";

/**
 * What the rest of the application may know about the selected images: which ones (ids), how
 * many, and how many bytes they make. Reading any of it is reactive. The selection is a set of
 * image **ids**, never positions of the grid, so it keeps meaning the same images whatever the
 * order or the loaded pages are.
 */
export interface SelectedImages {
  /** Number of selected images. */
  readonly count: number;
  /** Sum of the sizes of the selected images, in bytes. */
  readonly totalBytes: number;
  /** Changes whenever the set changes (for effects and for guarding asynchronous work). */
  readonly revision: number;
  has(id: number): boolean;
  /** The ids, in the order they were added (a copy: call it when needed, not at every render). */
  ids(): number[];
}

/**
 * The set of selected images, with the size of each (the side panel shows the total). Only
 * `LibraryView` changes it; the screens read it through {@link SelectedImages}.
 */
export class ImageSelection implements SelectedImages {
  // Plain map: readers depend on `#revision`, not on the map.
  readonly #sizes = new Map<number, number>();
  #bytes = 0;
  #revision = $state(0);

  get count(): number {
    void this.#revision;
    return this.#sizes.size;
  }

  get totalBytes(): number {
    void this.#revision;
    return this.#bytes;
  }

  get revision(): number {
    return this.#revision;
  }

  has(id: number): boolean {
    void this.#revision;
    return this.#sizes.has(id);
  }

  ids(): number[] {
    void this.#revision;
    return [...this.#sizes.keys()];
  }

  /** The id of the only selected image, `null` unless exactly one is selected. */
  get only(): number | null {
    void this.#revision;
    if (this.#sizes.size !== 1) return null;
    return this.#sizes.keys().next().value ?? null;
  }

  /** Makes `images` the whole selection. */
  replace(images: Iterable<ImageRef>): void {
    this.#sizes.clear();
    this.#bytes = 0;
    for (const image of images) this.#put(image);
    this.#revision++;
  }

  /** Adds an image (its size is updated when it is already there). */
  add(image: ImageRef): void {
    this.#put(image);
    this.#revision++;
  }

  /** Removes an image; `true` when it was selected. */
  remove(id: number): boolean {
    const size = this.#sizes.get(id);
    if (size === undefined) return false;
    this.#sizes.delete(id);
    this.#bytes -= size;
    this.#revision++;
    return true;
  }

  /**
   * Keeps only the selected images that are in `existing`, taking their sizes from it (the files
   * may have changed). Returns how many were dropped.
   */
  retain(existing: Iterable<ImageRef>): number {
    const alive = new Map<number, number>();
    for (const image of existing) alive.set(image.id, image.size);
    const before = this.#sizes.size;
    let changed = false;
    for (const [id, size] of [...this.#sizes]) {
      const current = alive.get(id);
      if (current === undefined) {
        this.#sizes.delete(id);
        this.#bytes -= size;
        changed = true;
      } else if (current !== size) {
        this.#sizes.set(id, current);
        this.#bytes += current - size;
        changed = true;
      }
    }
    if (changed) this.#revision++;
    return before - this.#sizes.size;
  }

  clear(): void {
    if (this.#sizes.size === 0) return;
    this.#sizes.clear();
    this.#bytes = 0;
    this.#revision++;
  }

  #put(image: ImageRef): void {
    const previous = this.#sizes.get(image.id);
    if (previous !== undefined) this.#bytes -= previous;
    this.#sizes.set(image.id, image.size);
    this.#bytes += image.size;
  }
}
