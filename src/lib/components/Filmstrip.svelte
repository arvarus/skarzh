<script lang="ts">
  import { onMount, untrack } from "svelte";
  import { t } from "#lib/i18n/index.ts";
  import type { ImageRecord } from "#lib/library.ts";
  import {
    computeStripLayout,
    DEFAULT_STRIP_CONFIG,
    isStripNavigationKey,
    itemLeft,
    scrollLeftToCenter,
    scrollLeftToReveal,
    stripNavigate,
    stripPageItems,
    visibleStripRange,
    wheelScrollDelta,
    type StripConfig,
  } from "#lib/virtual-strip.ts";
  import ThumbnailCell from "./ThumbnailCell.svelte";

  let {
    count,
    getItem,
    onRange,
    resetKey = 0,
    selected = null,
    revealKey = 0,
    onSelect,
    config = DEFAULT_STRIP_CONFIG,
  }: {
    /** Number of images: the strip is exactly as wide as they need. */
    count: number;
    /** The record at an index, `undefined` while it is not loaded (read reactively). */
    getItem: (index: number) => ImageRecord | undefined;
    /** The items rendered (`start` inclusive, `end` exclusive) changed: load their records. */
    onRange: (start: number, end: number) => void;
    /** A new value sends the strip back to the first image (a change of sort order). */
    resetKey?: number;
    /**
     * The selected image (`null` without one). Moving with the keyboard selects the image the
     * move lands on, starting from it. The keyboard cursor follows it silently: when the image
     * moves (images inserted before it) the strip neither scrolls nor loses its cursor.
     */
    selected?: number | null;
    /**
     * A new value says the selection was made by an action (a click, a key, the previous and next
     * buttons): the strip brings the selected image on screen. The first time (the strip was just
     * opened) it puts it in the middle. A change of `selected` alone does not scroll.
     */
    revealKey?: number;
    /** An image was chosen: clicked, or Enter or Space on the active item, or a move. */
    onSelect?: (index: number) => void;
    config?: StripConfig;
  } = $props();

  const stripId = $props.id();
  const itemId = (index: number): string => `${stripId}-item-${index}`;

  let scroller = $state<HTMLDivElement>();
  let width = $state(0);
  let scrollLeft = $state(0);
  let activeRaw = $state(0);

  const layout = $derived(computeStripLayout(config, count));
  const range = $derived(
    visibleStripRange(layout, width, scrollLeft, config.overscan),
  );
  // Primitives: they only change when the rendered items do, not at every scroll event.
  const start = $derived(range.start);
  const end = $derived(range.end);
  const indices = $derived(
    Array.from({ length: end - start }, (_, i) => start + i),
  );

  /** The item the keyboard acts on (`-1` without images). */
  const active = $derived(count === 0 ? -1 : Math.min(activeRaw, count - 1));
  const activeRendered = $derived(active >= start && active < end);

  onMount(() => {
    const element = scroller;
    if (!element) return;
    const measure = (): void => {
      width = element.clientWidth;
    };
    measure();
    // A wheel that turns vertically scrolls the row sideways. Not a passive listener: it has to
    // cancel the browser's own (vertical) scrolling.
    const onwheel = (event: WheelEvent): void => {
      const delta = wheelScrollDelta(event, element.clientWidth);
      if (delta === 0) return;
      event.preventDefault();
      element.scrollLeft += delta;
    };
    element.addEventListener("wheel", onwheel, { passive: false });
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(measure);
      observer.observe(element);
    }
    return () => {
      element.removeEventListener("wheel", onwheel);
      observer?.disconnect();
    };
  });

  // Tell the owner of the data which items are on screen.
  $effect(() => {
    const [from, to] = [start, end];
    untrack(() => onRange(from, to));
  });

  // A new order starts again from the left (only a different key does).
  let seenResetKey: number | undefined;
  $effect(() => {
    const key = resetKey;
    untrack(() => {
      if (key === seenResetKey) return;
      seenResetKey = key;
      activeRaw = 0;
      scrollLeft = 0;
      if (scroller) scroller.scrollLeft = 0;
    });
  });

  /** Gives the keyboard focus to the strip. */
  export function focus(): void {
    scroller?.focus();
  }

  // A selection made by an action brings the image on screen; the first one centres it.
  let seenRevealKey: number | undefined;
  $effect(() => {
    const key = revealKey;
    untrack(() => {
      if (key === seenRevealKey) return;
      const first = seenRevealKey === undefined;
      seenRevealKey = key;
      if (selected === null || selected >= count) return;
      activeRaw = selected;
      scrollTo(selected, first);
    });
  });

  // The keyboard cursor stays on the selected image wherever it moves to, without scrolling.
  $effect(() => {
    const index = selected;
    untrack(() => {
      if (index !== null && index < count) activeRaw = index;
    });
  });

  function setScroll(next: number): void {
    if (!scroller || next === scrollLeft) return;
    scroller.scrollLeft = next;
    scrollLeft = next;
  }

  function scrollTo(index: number, center: boolean): void {
    setScroll(
      center
        ? scrollLeftToCenter(layout, index, width)
        : scrollLeftToReveal(layout, index, scrollLeft, width),
    );
  }

  function onscroll(): void {
    if (scroller) scrollLeft = scroller.scrollLeft;
  }

  function onkeydown(event: KeyboardEvent): void {
    if (event.altKey || event.metaKey || event.ctrlKey || count === 0) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      // A held key repeats: the first press acts, the repeats must not select again.
      if (!event.repeat) onSelect?.(active);
      return;
    }
    if (!isStripNavigationKey(event.key)) return;
    event.preventDefault();
    // With a selection the move starts from the selected image, wherever it is now.
    const from = selected !== null && selected < count ? selected : active;
    const target = stripNavigate(
      layout,
      from,
      event.key,
      stripPageItems(layout, width),
    );
    activeRaw = target;
    scrollTo(target, false);
    if (target !== from || selected === null) onSelect?.(target);
  }

  function onfocus(): void {
    if (active >= 0) scrollTo(active, false);
  }

  function onclick(event: MouseEvent): void {
    const item = (event.target as Element).closest<HTMLElement>("[data-index]");
    if (!item) return;
    const index = Number(item.dataset.index);
    activeRaw = index;
    onSelect?.(index);
  }
</script>

<div
  bind:this={scroller}
  class="strip"
  role="listbox"
  aria-orientation="horizontal"
  tabindex="0"
  aria-label={t("filmstrip.label")}
  aria-activedescendant={activeRendered ? itemId(active) : undefined}
  style:--cell-size="{config.itemSize}px"
  {onscroll}
  {onkeydown}
  {onfocus}
  {onclick}
>
  <div
    class="sizer"
    style:width="{layout.totalWidth}px"
    style:height="{config.itemSize + 2 * config.padding}px"
  >
    {#if count > 0}
      <div
        class="items"
        style:left="{itemLeft(layout, start)}px"
        style:top="{config.padding}px"
        style:gap="{layout.gap}px"
      >
        {#each indices as index (index)}
          <ThumbnailCell
            id={itemId(index)}
            role="option"
            setSize={count}
            {index}
            record={getItem(index)}
            active={index === active}
            selected={index === selected}
          />
        {/each}
      </div>
    {/if}
  </div>
</div>

<style>
  .strip {
    flex: none;
    min-width: 0;
    user-select: none;
    overflow-x: auto;
    overflow-y: hidden;
    overscroll-behavior: contain;
    border-top: 1px solid var(--border);
    background: var(--surface);
  }

  .sizer {
    position: relative;
  }

  .items {
    position: absolute;
    display: flex;
  }

  .strip:focus {
    outline: none;
  }

  .strip:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }

  .strip:focus-visible :global(.cell.active) {
    outline: 3px solid var(--focus);
    outline-offset: 2px;
  }

  .strip:focus-visible :global(.cell.active .caption) {
    opacity: 1;
  }
</style>
