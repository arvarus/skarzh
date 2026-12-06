import { tick } from "svelte";
import { vi } from "vitest";

/**
 * jsdom does no layout: this gives the thumbnail grid (the element with `role="grid"`) and the
 * filmstrip (`role="listbox"`) a size, and
 * a `ResizeObserver` whose callbacks the test triggers with `resize()`. Call `restore()` after the
 * test.
 */
export function stubGridViewport(initial: { width: number; height: number }) {
  const size = { ...initial };
  const callbacks = new Set<() => void>();

  // The thumbnail grid and the filmstrip (a listbox) are the scrolling areas of the library.
  const isGrid = (element: Element): boolean =>
    element.getAttribute("role") === "grid" ||
    element.getAttribute("role") === "listbox";
  const widthDescriptor = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "clientWidth",
  );
  const heightDescriptor = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "clientHeight",
  );
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get(this: HTMLElement) {
      return isGrid(this) ? size.width : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return isGrid(this) ? size.height : 0;
    },
  });

  class FakeResizeObserver {
    readonly #callback: () => void;
    constructor(callback: () => void) {
      this.#callback = callback;
    }
    observe(): void {
      callbacks.add(this.#callback);
    }
    unobserve(): void {}
    disconnect(): void {
      callbacks.delete(this.#callback);
    }
  }
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);

  return {
    /** Changes the size of the grid, tells the observers and lets Svelte update the DOM. */
    async resize(width: number, height: number): Promise<void> {
      size.width = width;
      size.height = height;
      callbacks.forEach((callback) => callback());
      await tick();
    },
    /** Moves the scroll position of the grid, fires `scroll` and lets Svelte update the DOM. */
    async scrollTo(grid: HTMLElement, top: number): Promise<void> {
      grid.scrollTop = top;
      grid.dispatchEvent(new Event("scroll"));
      await tick();
    },
    restore(): void {
      if (widthDescriptor)
        Object.defineProperty(
          HTMLElement.prototype,
          "clientWidth",
          widthDescriptor,
        );
      if (heightDescriptor)
        Object.defineProperty(
          HTMLElement.prototype,
          "clientHeight",
          heightDescriptor,
        );
      vi.unstubAllGlobals();
    },
  };
}
