// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string) => `asset://${encodeURIComponent(path)}`,
}));

import type { ImageRecord } from "#lib/library.ts";
import {
  computeStripLayout,
  DEFAULT_STRIP_CONFIG,
} from "#lib/virtual-strip.ts";
import { stubGridViewport } from "../../test/grid";
import { imageRecord } from "../../test/records";
import Filmstrip from "./Filmstrip.svelte";

const COUNT = 100_000;
let viewport: ReturnType<typeof stubGridViewport>;

beforeEach(() => {
  viewport = stubGridViewport({ width: 800, height: 120 });
});
afterEach(() => {
  cleanup();
  viewport.restore();
});

const strip = () => screen.getByRole("listbox");
const options = () => screen.queryAllByRole("option");
const indexOf = (option: HTMLElement) => Number(option.dataset.index);

function renderStrip(
  props: {
    count?: number;
    getItem?: (index: number) => ImageRecord | undefined;
    selected?: number | null;
    revealKey?: number;
    resetKey?: number;
  } = {},
) {
  const onRange = vi.fn();
  const onSelect = vi.fn();
  const result = render(Filmstrip, {
    count: props.count ?? COUNT,
    getItem: props.getItem ?? ((index: number) => imageRecord(index)),
    onRange,
    resetKey: props.resetKey ?? 0,
    selected: props.selected ?? null,
    revealKey: props.revealKey ?? 0,
    onSelect,
  });
  return { ...result, onRange, onSelect };
}

describe("rendering", () => {
  it("renders a bounded number of items for 100,000 images", () => {
    renderStrip();
    const rendered = options().length;
    // 800 px: about 9 items visible, plus the overscan after them.
    expect(rendered).toBeGreaterThan(0);
    expect(rendered).toBeLessThanOrEqual(40);
    expect(document.querySelectorAll("*").length).toBeLessThan(500);
  });

  it("is a labelled horizontal listbox with one tab stop", () => {
    renderStrip();
    expect(strip()).toHaveAccessibleName("Image strip");
    expect(strip()).toHaveAttribute("aria-orientation", "horizontal");
    expect(strip()).toHaveAttribute("tabindex", "0");
    expect(screen.queryAllByRole("button")).toEqual([]);
  });

  it("gives the content its exact width", () => {
    renderStrip();
    const layout = computeStripLayout(DEFAULT_STRIP_CONFIG, COUNT);
    const sizer = strip().firstElementChild as HTMLElement;
    expect(sizer.style.width).toBe(`${layout.totalWidth}px`);
  });

  it("describes each item as part of the whole library, not of what is rendered", () => {
    renderStrip();
    const first = options()[0]!;
    expect(first).toHaveAttribute("aria-setsize", String(COUNT));
    expect(first).toHaveAttribute("aria-posinset", "1");
    expect(first).not.toHaveAttribute("aria-colindex");
  });

  it("shows thumbnails through <img> only, with the name as alternative text", () => {
    renderStrip({ count: 5 });
    const image = screen.getByAltText("img-2.jpg");
    expect(image.tagName).toBe("IMG");
    expect(image).toHaveAttribute(
      "src",
      `asset://${encodeURIComponent("C:\\thumbs\\2.jpg")}`,
    );
  });

  it("shows the cluster badge like the grid", () => {
    renderStrip({
      count: 3,
      getItem: (index) =>
        imageRecord(
          index,
          index === 1 ? { clusterId: 7, clusterName: "Trip" } : {},
        ),
    });
    expect(screen.getByText("Trip")).toBeInTheDocument();
    expect(screen.queryAllByText(/^Cluster \d+$/)).toHaveLength(0);
  });

  it("shows skeletons while records are not loaded", () => {
    renderStrip({ count: 5, getItem: () => undefined });
    expect(options()).toHaveLength(5);
    expect(options()[0]).toHaveAttribute("aria-busy", "true");
    expect(options()[0]).toHaveAccessibleName("Loading");
  });

  it("renders nothing for an empty strip", () => {
    renderStrip({ count: 0 });
    expect(options()).toHaveLength(0);
    expect(strip()).not.toHaveAttribute("aria-activedescendant");
  });

  it("marks the selected image, and only it", () => {
    renderStrip({ selected: 3 });
    const selected = options().filter(
      (o) => o.getAttribute("aria-selected") === "true",
    );
    expect(selected.map(indexOf)).toEqual([3]);
  });
});

describe("loading what is on screen", () => {
  it("tells the owner the items rendered, and again when it scrolls", async () => {
    const { onRange } = renderStrip();
    const [start, end] = onRange.mock.calls.at(-1)!;
    expect(start).toBe(0);
    expect(end).toBeGreaterThan(8);
    expect(end).toBeLessThan(40);

    strip().scrollLeft = 94 * 5_000;
    await fireEvent.scroll(strip());
    const [nextStart, nextEnd] = onRange.mock.calls.at(-1)!;
    expect(nextStart).toBeGreaterThan(4_900);
    expect(nextEnd - nextStart).toBeLessThanOrEqual(40);
    expect(indexOf(options()[0]!)).toBe(nextStart);
  });
});

describe("keyboard", () => {
  it("moves with Left, Right, Home and End and selects where it lands", async () => {
    const { onSelect } = renderStrip({ selected: 5 });
    await fireEvent.keyDown(strip(), { key: "ArrowRight" });
    expect(onSelect).toHaveBeenLastCalledWith(6);
    await fireEvent.keyDown(strip(), { key: "ArrowLeft" });
    expect(onSelect).toHaveBeenLastCalledWith(4);
    await fireEvent.keyDown(strip(), { key: "Home" });
    expect(onSelect).toHaveBeenLastCalledWith(0);
    await fireEvent.keyDown(strip(), { key: "End" });
    expect(onSelect).toHaveBeenLastCalledWith(COUNT - 1);
  });

  it("moves by a page with PageUp and PageDown", async () => {
    const { onSelect } = renderStrip({ selected: 50 });
    await fireEvent.keyDown(strip(), { key: "PageDown" });
    const down = onSelect.mock.calls.at(-1)![0] as number;
    expect(down).toBeGreaterThan(51);
    // The owner has not moved the selection: the move starts from the same image.
    await fireEvent.keyDown(strip(), { key: "PageUp" });
    expect(50 - (onSelect.mock.calls.at(-1)![0] as number)).toBe(down - 50);
  });

  it("does not select again at the ends", async () => {
    const { onSelect } = renderStrip({ selected: 0 });
    await fireEvent.keyDown(strip(), { key: "ArrowLeft" });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("selects the image with the cursor on Enter and Space, once for a held key", async () => {
    const { onSelect } = renderStrip({ selected: 7 });
    await fireEvent.keyDown(strip(), { key: "Enter" });
    expect(onSelect).toHaveBeenLastCalledWith(7);
    await fireEvent.keyDown(strip(), { key: " " });
    expect(onSelect).toHaveBeenCalledTimes(2);
    await fireEvent.keyDown(strip(), { key: "Enter", repeat: true });
    await fireEvent.keyDown(strip(), { key: " ", repeat: true });
    expect(onSelect).toHaveBeenCalledTimes(2);
  });

  it("cancels the keys it uses, so the screen does not see them again", async () => {
    renderStrip({ selected: 5 });
    expect(await fireEvent.keyDown(strip(), { key: "ArrowRight" })).toBe(false);
    expect(await fireEvent.keyDown(strip(), { key: "Home" })).toBe(false);
    expect(await fireEvent.keyDown(strip(), { key: " " })).toBe(false);
    // Another key is none of its business.
    expect(await fireEvent.keyDown(strip(), { key: "ArrowUp" })).toBe(true);
    expect(await fireEvent.keyDown(strip(), { key: "a", ctrlKey: true })).toBe(
      true,
    );
  });

  it("ignores keys with a modifier", async () => {
    const { onSelect } = renderStrip({ selected: 5 });
    await fireEvent.keyDown(strip(), { key: "ArrowRight", ctrlKey: true });
    await fireEvent.keyDown(strip(), { key: "ArrowRight", altKey: true });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("starts from the first image when nothing is selected", async () => {
    const { onSelect } = renderStrip();
    await fireEvent.keyDown(strip(), { key: "ArrowRight" });
    expect(onSelect).toHaveBeenLastCalledWith(1);
  });

  it("points aria-activedescendant at the item the cursor is on, while it is rendered", async () => {
    renderStrip({ selected: 2 });
    const active = options().find(
      (o) => o.id === strip().getAttribute("aria-activedescendant"),
    );
    expect(indexOf(active!)).toBe(2);
    await fireEvent.keyDown(strip(), { key: "ArrowRight" });
    // The owner would select the image and pass it back: the cursor moved by itself already.
    const next = options().find(
      (o) => o.id === strip().getAttribute("aria-activedescendant"),
    );
    expect(indexOf(next!)).toBe(3);
  });
});

describe("pointer", () => {
  it("selects the image that is clicked", async () => {
    const { onSelect } = renderStrip();
    await fireEvent.click(options()[4]!);
    expect(onSelect).toHaveBeenCalledOnce();
    expect(onSelect).toHaveBeenCalledWith(4);
  });

  it("selects it plainly with Ctrl or Shift: there is no multiple selection", async () => {
    const { onSelect } = renderStrip();
    await fireEvent.click(options()[2]!, { ctrlKey: true });
    await fireEvent.click(options()[3]!, { shiftKey: true });
    expect(onSelect.mock.calls).toEqual([[2], [3]]);
  });

  it("turns a vertical wheel into a horizontal scroll", () => {
    renderStrip();
    const event = new WheelEvent("wheel", {
      deltaY: 100,
      cancelable: true,
      bubbles: true,
    });
    strip().dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(strip().scrollLeft).toBe(100);
  });

  it("leaves a horizontal wheel to the browser", () => {
    renderStrip();
    const event = new WheelEvent("wheel", {
      deltaX: 100,
      cancelable: true,
      bubbles: true,
    });
    strip().dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });
});

describe("keeping the selected image in view", () => {
  it("centres it the first time", () => {
    renderStrip({ selected: 500 });
    // item 500 starts at 8 + 500 * 94 = 47008; its middle 47052; half the 800 px viewport.
    expect(strip().scrollLeft).toBe(47_052 - 400);
  });

  it("scrolls to a new selection made by an action, and not to one that only moved", async () => {
    const { rerender } = renderStrip({ selected: 0 });
    expect(strip().scrollLeft).toBe(0);

    // The selected image moves (images inserted before it): no scroll.
    await rerender({ selected: 40 });
    expect(strip().scrollLeft).toBe(0);

    // An action selected it: it is brought on screen, with as little scrolling as it takes.
    await rerender({ selected: 40, revealKey: 1 });
    // item 40: 8 + 3760 = 3768 .. 3856, plus the padding: right edge 3864, viewport 800.
    expect(strip().scrollLeft).toBe(3_864 - 800);
  });

  it("does not scroll when the image is on screen already", async () => {
    const { rerender } = renderStrip({ selected: 0 });
    await rerender({ selected: 3, revealKey: 1 });
    expect(strip().scrollLeft).toBe(0);
  });

  it("goes back to the left for a new order", async () => {
    const { rerender } = renderStrip({ selected: 500 });
    expect(strip().scrollLeft).toBeGreaterThan(0);
    await rerender({ selected: null, resetKey: 1 });
    expect(strip().scrollLeft).toBe(0);
    expect(indexOf(options()[0]!)).toBe(0);
  });

  it("gives the keyboard to the strip on request", () => {
    const { component } = renderStrip({ count: 10 });
    component.focus();
    expect(strip()).toHaveFocus();
  });
});
