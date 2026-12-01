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

  it("changes its revision when the set changes, and only then", () => {
    const selection = new ImageSelection();
    const start = selection.revision;
    selection.clear(); // nothing to clear
    selection.remove(1); // nothing to remove
    selection.retain([]); // nothing to drop
    expect(selection.revision).toBe(start);
    selection.add(image(1));
    const afterAdd = selection.revision;
    expect(afterAdd).toBeGreaterThan(start);
    selection.retain([image(1)]);
    expect(selection.revision).toBe(afterAdd);
    selection.remove(1);
    expect(selection.revision).toBeGreaterThan(afterAdd);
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
