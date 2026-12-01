// @vitest-environment jsdom
import { flushSync } from "svelte";
import { describe, expect, it } from "vitest";

import { ImageSelection } from "./image-selection.svelte";

const image = (id: number, size = id * 10) => ({ id, size });

describe("ImageSelection", () => {
  it("starts empty", () => {
    const selection = new ImageSelection();
    expect(selection.count).toBe(0);
    expect(selection.totalBytes).toBe(0);
    expect(selection.ids()).toEqual([]);
    expect(selection.has(1)).toBe(false);
    expect(selection.only).toBeNull();
  });

  it("adds images, counts them and sums their sizes", () => {
    const selection = new ImageSelection();
    selection.add(image(3));
    selection.add(image(5));
    expect(selection.count).toBe(2);
    expect(selection.totalBytes).toBe(80);
    expect(selection.has(3)).toBe(true);
    expect(selection.has(4)).toBe(false);
    expect(selection.ids()).toEqual([3, 5]);
    expect(selection.only).toBeNull();
  });

  it("adding an image again updates its size without counting it twice", () => {
    const selection = new ImageSelection();
    selection.add(image(3, 100));
    selection.add(image(3, 40));
    expect(selection.count).toBe(1);
    expect(selection.totalBytes).toBe(40);
    expect(selection.only).toBe(3);
  });

  it("removes an image and says whether it was there", () => {
    const selection = new ImageSelection();
    selection.replace([image(1), image(2)]);
    expect(selection.remove(1)).toBe(true);
    expect(selection.remove(1)).toBe(false);
    expect(selection.ids()).toEqual([2]);
    expect(selection.totalBytes).toBe(20);
  });

  it("replaces the whole set", () => {
    const selection = new ImageSelection();
    selection.replace([image(1), image(2)]);
    selection.replace([image(7), image(7), image(8)]);
    expect(selection.ids()).toEqual([7, 8]);
    expect(selection.totalBytes).toBe(70 + 80);
    selection.replace([]);
    expect(selection.count).toBe(0);
    expect(selection.totalBytes).toBe(0);
  });

  it("retains the images that exist, with their current sizes", () => {
    const selection = new ImageSelection();
    selection.replace([image(1, 10), image(2, 20), image(3, 30)]);
    const dropped = selection.retain([
      image(1, 10),
      image(3, 35),
      image(4, 99),
    ]);
    expect(dropped).toBe(1);
    expect(selection.ids()).toEqual([1, 3]);
    expect(selection.totalBytes).toBe(45);
    expect(selection.has(4)).toBe(false);
  });

  it("clears", () => {
    const selection = new ImageSelection();
    selection.replace([image(1), image(2)]);
    selection.clear();
    expect(selection.count).toBe(0);
    expect(selection.totalBytes).toBe(0);
  });

  it("signals a change only when the set changes", () => {
    const selection = new ImageSelection();
    let runs = 0;
    const stop = $effect.root(() => {
      $effect(() => {
        void selection.count;
        void selection.totalBytes;
        selection.has(1);
        runs++;
      });
    });
    flushSync();
    const start = runs;
    // Nothing changes: nothing is signalled.
    selection.clear();
    selection.remove(1);
    selection.retain([]);
    selection.resize(image(1));
    flushSync();
    expect(runs).toBe(start);

    selection.replace([image(1), image(2)]);
    flushSync();
    expect(runs).toBe(start + 1);
    // The same images again, in any order, are no change.
    selection.replace([image(2), image(1)]);
    selection.retain([image(1), image(2), image(3)]);
    flushSync();
    expect(runs).toBe(start + 1);
    // A different size is one.
    selection.replace([image(1), image(2, 999)]);
    flushSync();
    expect(runs).toBe(start + 2);
    selection.remove(1);
    flushSync();
    expect(runs).toBe(start + 3);
    stop();
  });

  it("resizes an image that is selected, and only that", () => {
    const selection = new ImageSelection();
    selection.replace([image(1, 10), image(2, 20)]);
    selection.resize({ id: 2, size: 25 });
    selection.resize({ id: 9, size: 99 });
    expect(selection.totalBytes).toBe(35);
    expect(selection.ids()).toEqual([1, 2]);
  });

  it("holds a large library without trouble", () => {
    const selection = new ImageSelection();
    const images = Array.from({ length: 200_000 }, (_, id) => image(id, 1));
    selection.replace(images);
    expect(selection.count).toBe(200_000);
    expect(selection.totalBytes).toBe(200_000);
    expect(selection.has(199_999)).toBe(true);
  });
});
