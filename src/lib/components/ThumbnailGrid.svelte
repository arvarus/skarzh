<script lang="ts">
  import { onMount, tick, untrack } from "svelte";
  import { t, tn } from "#lib/i18n/index.ts";
  import type { ImageRecord } from "#lib/library.ts";
  import {
    anchorItem,
    computeLayout,
    DEFAULT_GRID_CONFIG,
    isNavigationKey,
    type NavigationKey,
    navigate,
    pageRows,
    rowItems,
    rowTop,
    scrollTopToKeepAnchor,
    scrollTopToReveal,
    visibleRange,
    type GridConfig,
  } from "#lib/virtual-grid.ts";
  import ThumbnailCell from "./ThumbnailCell.svelte";

  let {
    count,
    getItem,
    onRange,
    resetKey = 0,
    selected = null,
    revealKey = 0,
    isSelected,
    selectedCount = 0,
    onSelect,
    onToggle,
    onExtend,
    onSelectAll,
    onOpen,
    config = DEFAULT_GRID_CONFIG,
  }: {
    /** Number of images: the grid is exactly as tall as they need. */
    count: number;
    /** The record at an index, `undefined` while it is not loaded (read reactively). */
    getItem: (index: number) => ImageRecord | undefined;
    /** The items rendered (`start` inclusive, `end` exclusive) changed: load their records. */
    onRange: (start: number, end: number) => void;
    /** A new value sends the grid back to the first image (a change of sort order). */
    resetKey?: number;
    /**
     * The image the side panel shows (`null` without panel). While there is one, moving with the
     * keyboard selects the image the move lands on, starting from it, and it is the anchor of a
     * resize that changes the columns (the panel opening or closing) while it is on screen. The
     * keyboard cursor follows it, silently: when the image moves (images inserted before it, a new
     * order) the grid neither scrolls nor loses its cursor.
     */
    selected?: number | null;
    /**
     * A new value says the selection was made by an action (the full screen view moving on, a
     * click...): the grid brings the selected image on screen. A change of `selected` alone, the
     * image moving in a refreshed list, does not scroll.
     */
    revealKey?: number;
    /**
     * Whether the image at an index is part of the selection (read reactively). Without it only
     * `selected` is marked. With several images selected `selected` is the anchor of the ranges
     * (the cursor follows it), the marked cells are the ones this tells.
     */
    isSelected?: (index: number) => boolean;
    /** Number of selected images: a live region announces it when several are selected. */
    selectedCount?: number;
    /** An image was chosen alone: clicked, or Space on the active cell, or a move while `selected`. */
    onSelect?: (index: number) => void;
    /** Ctrl+click, or Ctrl+Space on the active cell: add the image to the selection or remove it. */
    onToggle?: (index: number) => void;
    /** Shift+click, or Shift+arrows: select the range from the anchor to the image. */
    onExtend?: (index: number) => void;
    /** Ctrl+A: select every image. */
    onSelectAll?: () => void;
    /** An image was asked to be opened full screen: double-clicked, or Enter on the active cell. */
    onOpen?: (index: number) => void;
    config?: GridConfig;
  } = $props();

  const gridId = $props.id();
  const cellId = (index: number): string => `${gridId}-cell-${index}`;

  let scroller = $state<HTMLDivElement>();
  let width = $state(0);
  let height = $state(0);
  let scrollTop = $state(0);
  let activeRaw = $state(0);

  const layout = $derived(computeLayout(config, width, count));
  const range = $derived(
    visibleRange(layout, height, scrollTop, config.overscanRows),
  );
  // Primitives: they only change when the rendered rows do, not at every scroll event.
  const firstRow = $derived(range.firstRow);
  const endRow = $derived(range.endRow);
  const start = $derived(range.start);
  const end = $derived(range.end);
  const rows = $derived(
    Array.from({ length: endRow - firstRow }, (_, i) => firstRow + i),
  );

  /** The cell the keyboard acts on (`-1` without images). */
  const active = $derived(count === 0 ? -1 : Math.min(activeRaw, count - 1));
  const activeRendered = $derived(active >= start && active < end);

  onMount(() => {
    const element = scroller;
    if (!element) return;
    const measure = (): void => {
      const nextWidth = element.clientWidth;
      const nextHeight = element.clientHeight;
      keepAnchor(nextWidth, nextHeight, element);
      width = nextWidth;
      height = nextHeight;
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  });

  // Tell the owner of the data which items are on screen.
  $effect(() => {
    const [from, to] = [start, end];
    untrack(() => onRange(from, to));
  });

  // A new order starts again from the top (only a different key does: an update that carries the
  // same one does nothing).
  let seenResetKey: number | undefined;
  $effect(() => {
    const key = resetKey;
    untrack(() => {
      if (key === seenResetKey) return;
      seenResetKey = key;
      activeRaw = 0;
      scrollTop = 0;
      if (scroller) scroller.scrollTop = 0;
    });
  });

  /** Gives the keyboard focus to the grid. */
  export function focus(): void {
    scroller?.focus();
  }

  // A selection made elsewhere (the full screen view going to the next image) brings the image
  // on screen.
  let seenRevealKey: number | undefined;
  $effect(() => {
    const key = revealKey;
    untrack(() => {
      if (key === seenRevealKey) return;
      seenRevealKey = key;
      if (selected === null || selected >= count) return;
      activeRaw = selected;
      reveal(selected);
    });
  });

  // The keyboard cursor stays on the selected image wherever it moves to, without scrolling.
  $effect(() => {
    const index = selected;
    untrack(() => {
      if (index !== null && index < count) activeRaw = index;
    });
  });

  // The panel opening or closing resizes the grid and changes the number of columns, which
  // reflows the rows: the image the user is looking at (the selected one when it is on screen,
  // else the first of the first visible row) stays where it is on screen. This runs before the new
  // width is taken into account, with the layout and the scroll position of the moment. The first
  // measure (no width yet) and a resize that keeps the columns change nothing.
  function keepAnchor(
    nextWidth: number,
    nextHeight: number,
    element: HTMLDivElement,
  ): void {
    if (width <= 0 || nextWidth <= 0) return;
    const next = computeLayout(config, nextWidth, count);
    if (next.columns === layout.columns) return;
    const anchor = anchorItem(layout, scrollTop, height, selected);
    if (anchor === null) return;
    const top = scrollTopToKeepAnchor(
      layout,
      next,
      scrollTop,
      nextHeight,
      anchor,
    );
    scrollTop = top;
    // The scroll height only changes once the rows are rendered: until then the browser would
    // clamp the position to the old content.
    void tick().then(() => {
      if (scroller === element) element.scrollTop = top;
    });
  }

  function indicesOf(items: { start: number; end: number }): number[] {
    return Array.from(
      { length: items.end - items.start },
      (_, offset) => items.start + offset,
    );
  }

  function reveal(index: number): void {
    if (!scroller) return;
    const next = scrollTopToReveal(layout, index, scrollTop, height);
    if (next !== scrollTop) {
      scroller.scrollTop = next;
      scrollTop = next;
    }
  }

  function onscroll(): void {
    if (scroller) scrollTop = scroller.scrollTop;
  }

  function moveCursor(key: NavigationKey, from: number): number {
    const target = navigate(layout, from, key, pageRows(layout, height));
    activeRaw = target;
    reveal(target);
    return target;
  }

  function onkeydown(event: KeyboardEvent): void {
    if (event.altKey || event.metaKey) return;
    if (event.ctrlKey) {
      onctrlkeydown(event);
      return;
    }
    if ((event.key === "Enter" || event.key === " ") && count > 0) {
      event.preventDefault();
      // A held key repeats: the first press acts, the repeats must not select or open again.
      if (event.repeat) return;
      if (event.key === "Enter") onOpen?.(active);
      else onSelect?.(active);
      return;
    }
    if (!isNavigationKey(event.key) || count === 0) return;
    event.preventDefault();
    if (event.shiftKey && selected !== null && selected < count) {
      // Extends the range from the anchor (the selected image, which stays) to the cursor.
      onExtend?.(moveCursor(event.key, active));
      return;
    }
    // With a selection the move starts from the selected image, wherever it is now.
    const from = selected !== null && selected < count ? selected : active;
    const target = moveCursor(event.key, from);
    if (selected !== null) onSelect?.(target);
  }

  // Ctrl+A selects everything, Ctrl+Space toggles the cell with the cursor, Ctrl+arrows move the
  // cursor without changing the selection (so that Ctrl+Space can build a selection by keyboard).
  function onctrlkeydown(event: KeyboardEvent): void {
    if (count === 0) return;
    if (event.key === "a" || event.key === "A") {
      event.preventDefault();
      if (!event.repeat) onSelectAll?.();
    } else if (event.key === " ") {
      event.preventDefault();
      if (!event.repeat) onToggle?.(active);
    } else if (isNavigationKey(event.key) && !event.shiftKey) {
      event.preventDefault();
      moveCursor(event.key, active);
    }
  }

  // A press on a cell gives the grid the focus (it is the one tab stop) before the click happens.
  // The cursor is only brought back into view when the keyboard (or a script) gives the focus: a
  // pointer press is on something already on screen, and scrolling to the cursor (the first image
  // until a cell was chosen) would send the grid back to the top under the pointer. The flag only
  // lives for the task of the press, so a press that took no focus (the grid had it already)
  // cannot swallow a later keyboard focus.
  let pointerPress = false;

  function onpointerdown(): void {
    pointerPress = true;
    setTimeout(() => (pointerPress = false), 0);
  }

  function onfocus(): void {
    if (pointerPress) return;
    if (active >= 0) reveal(active);
  }

  function cellIndexOf(event: MouseEvent): number | null {
    const cell = (event.target as Element).closest<HTMLElement>("[data-index]");
    return cell ? Number(cell.dataset.index) : null;
  }

  function onclick(event: MouseEvent): void {
    const index = cellIndexOf(event);
    if (index === null) return;
    activeRaw = index;
    if (event.ctrlKey) onToggle?.(index);
    else if (event.shiftKey && selected !== null) onExtend?.(index);
    else onSelect?.(index);
  }

  // A double click is two clicks first: the image is already selected when it opens.
  function ondblclick(event: MouseEvent): void {
    const index = cellIndexOf(event);
    if (index === null) return;
    activeRaw = index;
    onOpen?.(index);
  }
</script>

<div
  bind:this={scroller}
  class="grid"
  role="grid"
  aria-multiselectable="true"
  tabindex="0"
  aria-label={t("grid.label")}
  aria-rowcount={layout.rows}
  aria-colcount={layout.columns}
  aria-activedescendant={activeRendered ? cellId(active) : undefined}
  style:--cell-size="{config.cellSize}px"
  {onscroll}
  {onkeydown}
  {onpointerdown}
  {onfocus}
  {onclick}
  {ondblclick}
>
  <div class="sizer" style:height="{layout.totalHeight}px">
    {#each rows as row (row)}
      {@const items = rowItems(layout, row)}
      <div
        class="row"
        role="row"
        aria-rowindex={row + 1}
        style:top="{rowTop(layout, row)}px"
        style:left="{layout.offsetX}px"
        style:gap="{layout.gap}px"
      >
        {#each indicesOf(items) as index (index)}
          <ThumbnailCell
            id={cellId(index)}
            {index}
            colIndex={(index % layout.columns) + 1}
            record={getItem(index)}
            active={index === active}
            selected={isSelected ? isSelected(index) : index === selected}
          />
        {/each}
      </div>
    {/each}
  </div>
</div>

<div class="visually-hidden" role="status" aria-live="polite">
  {#if selectedCount >= 2}{tn("selection.count", selectedCount)}{/if}
</div>

<style>
  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }

  .grid {
    user-select: none;
    flex: 1;
    min-height: 0;
    min-width: 0;
    overflow-x: hidden;
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  .sizer {
    position: relative;
    width: 100%;
  }

  .row {
    position: absolute;
    display: flex;
  }

  .grid:focus {
    outline: none;
  }

  .grid:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }

  .grid:focus-visible :global(.cell.active) {
    outline: 3px solid var(--focus);
    outline-offset: 2px;
  }

  .grid:focus-visible :global(.cell.active .caption) {
    opacity: 1;
  }
</style>
