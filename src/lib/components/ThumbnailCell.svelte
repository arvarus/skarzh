<script lang="ts">
  import { t } from "#lib/i18n/index.ts";
  import { thumbnailUrl, type ImageRecord } from "#lib/library.ts";
  import {
    clusterDisplayName,
    clusterOf,
    fileName,
    imageErrorKey,
  } from "#lib/library-messages.ts";

  let {
    id,
    role = "gridcell",
    colIndex,
    setSize,
    index,
    record,
    active,
    selected = false,
  }: {
    /** DOM id, for `aria-activedescendant` of the grid. */
    id: string;
    /**
     * `gridcell` in the thumbnail grid; `option` in the filmstrip, a listbox (which also gives
     * `setSize`, as the options are virtualised, and has no columns).
     */
    role?: "gridcell" | "option";
    /** 1-based column, for `aria-colindex` of a grid cell. */
    colIndex?: number;
    /** Number of options of the listbox, for `aria-setsize`/`aria-posinset` (an option only). */
    setSize?: number;
    /** Position in the grid, read back by the grid on click. */
    index: number;
    /** `undefined` while the page of this image is not loaded: a skeleton is shown. */
    record: ImageRecord | undefined;
    /** The cell the keyboard acts on: the grid draws its ring (and caption) while it has the focus. */
    active: boolean;
    /** The image the side panel shows: marked with its own outline, whatever the focus. */
    selected?: boolean;
  } = $props();

  const name = $derived(record ? fileName(record.path) : "");
  const url = $derived(record ? thumbnailUrl(record) : null);
  // The URL the browser could not load: shown as a placeholder instead of a broken image.
  let brokenUrl = $state<string | null>(null);
  const unavailable = $derived(
    record !== undefined && (url === null || url === brokenUrl),
  );
  const reason = $derived(
    record === undefined
      ? null
      : record.error
        ? t(imageErrorKey(record.error))
        : unavailable
          ? t("image.noThumbnail")
          : null,
  );
  const label = $derived(
    reason === null ? name : t("image.label", { name, reason }),
  );
  // The cluster of the image, named as the user sees it ("Cluster 3" while it has no name).
  const cluster = $derived.by(() => {
    const found = clusterOf(record);
    return found ? clusterDisplayName(found) : null;
  });
</script>

<div
  {id}
  class="cell"
  class:active
  class:selected
  class:skeleton={record === undefined}
  {role}
  aria-colindex={role === "gridcell" ? colIndex : undefined}
  aria-setsize={role === "option" ? setSize : undefined}
  aria-posinset={role === "option" && setSize !== undefined
    ? index + 1
    : undefined}
  aria-selected={selected ? "true" : "false"}
  aria-busy={record === undefined ? "true" : undefined}
  aria-label={record === undefined ? t("grid.cell.loading") : undefined}
  data-index={index}
  title={record ? label : undefined}
>
  {#if record !== undefined}
    {#if record.error || unavailable}
      <div class="placeholder" role="img" aria-label={label}>
        <svg viewBox="0 0 24 24" width="32" height="32" aria-hidden="true">
          <path
            d="M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M9 9.5v.01"
            fill="none"
            stroke="currentColor"
            stroke-width="1.6"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
          <path
            d="M3 3l18 18"
            fill="none"
            stroke="currentColor"
            stroke-width="1.6"
            stroke-linecap="round"
          />
        </svg>
        {#if record.error}<span>{t("image.unreadable")}</span>{/if}
      </div>
    {:else}
      <img
        src={url}
        alt={name}
        loading="lazy"
        decoding="async"
        draggable="false"
        onerror={() => (brokenUrl = url)}
      />
    {/if}
    {#if cluster !== null}
      <span class="badge" title={t("cluster.badge.label", { name: cluster })}>
        {cluster}
      </span>
    {/if}
    <span class="caption" aria-hidden="true">{name}</span>
  {/if}
</div>

<style>
  .cell {
    position: relative;
    flex: none;
    width: var(--cell-size);
    height: var(--cell-size);
    overflow: hidden;
    border-radius: 6px;
    background: var(--surface-muted);
    contain: strict;
  }

  img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
    user-select: none;
  }

  .placeholder {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 4px;
    width: 100%;
    height: 100%;
    padding: 8px;
    color: var(--text-muted);
    text-align: center;
    font-size: 0.8rem;
  }

  .badge {
    position: absolute;
    inset: 6px auto auto 6px;
    max-width: calc(100% - 12px);
    padding: 1px 6px;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    border-radius: 999px;
    font-size: 0.72rem;
    line-height: 1.4;
    color: #fff;
    background: rgb(0 0 0 / 0.65);
  }

  .caption {
    position: absolute;
    inset: auto 0 0 0;
    padding: 18px 8px 6px;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    font-size: 0.78rem;
    color: #fff;
    background: linear-gradient(to top, rgb(0 0 0 / 0.7), transparent);
    opacity: 0;
    transition: opacity 0.12s;
    pointer-events: none;
  }

  .cell.selected {
    outline: 3px solid var(--accent);
    outline-offset: -3px;
  }

  .cell:hover .caption {
    opacity: 1;
  }

  @media (prefers-reduced-motion: reduce) {
    .caption {
      transition: none;
    }
  }
</style>
