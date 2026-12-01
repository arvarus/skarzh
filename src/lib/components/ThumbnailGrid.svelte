<script lang="ts">
  import { onMount, untrack } from "svelte";
  import { t } from "#lib/i18n/index.ts";
  import type { ImageRecord } from "#lib/library.ts";
  import {
    computeLayout,
    DEFAULT_GRID_CONFIG,
    isNavigationKey,
    navigate,
    pageRows,
    rowItems,
    rowTop,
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
    onSelect,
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
     * keyboard selects the image the move lands on, starting from it, and it is kept in view when
     * the grid is resized (the panel opening or closing changes the width). The keyboard cursor
     * follows it, silently: when the image moves (images inserted before it, a new order) the
     * grid neither scrolls nor loses its cursor.
     */
    selected?: number | null;
    /**
     * A new value says the selection was made by an action (the full screen view moving on, a
     * click...): the grid brings the selected image on screen. A change of `selected` alone, the
     * image moving in a refreshed list, does not scroll.
     */
    revealKey?: number;
    /** An image was chosen: clicked, or Space on the active cell, or a move while `selected`. */
    onSelect?: (index: number) => void;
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
  const columns = $derived(layout.columns);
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
      width = element.clientWidth;
      height = element.clientHeight;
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

  // The panel opening or closing resizes the grid: keep the selected image on screen when the
  // number of columns changes.
  $effect(() => {
    void columns;
    untrack(() => {
      if (selected !== null && selected < count) reveal(selected);
    });
  });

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

  function onkeydown(event: KeyboardEvent): void {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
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
    // With a selection the move starts from the selected image, wherever it is now.
    const from = selected !== null && selected < count ? selected : active;
    const target = navigate(layout, from, event.key, pageRows(layout, height));
    activeRaw = target;
    reveal(target);
    if (selected !== null) onSelect?.(target);
  }

  function onfocus(): void {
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
    onSelect?.(index);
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
  tabindex="0"
  aria-label={t("grid.label")}
  aria-rowcount={layout.rows}
  aria-colcount={layout.columns}
  aria-activedescendant={activeRendered ? cellId(active) : undefined}
  style:--cell-size="{config.cellSize}px"
  {onscroll}
  {onkeydown}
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
            selected={index === selected}
          />
        {/each}
      </div>
    {/each}
  </div>
</div>

<style>
  .grid {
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
