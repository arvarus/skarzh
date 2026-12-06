<script lang="ts">
  import type { Snippet } from "svelte";
  import { t } from "#lib/i18n/index.ts";
  import { imageDetails } from "#lib/image-details.ts";
  import type { PreviewState } from "#lib/image-preview.svelte.ts";
  import type { ImageRecord } from "#lib/library.ts";
  import {
    fileName,
    imageErrorKey,
    previewErrorKey,
  } from "#lib/library-messages.ts";
  import { previewDisplay } from "#lib/preview-display.ts";

  let {
    record,
    preview,
    showPreview = true,
    onClose,
    onRetry,
    children,
  }: {
    /** The selected image; `undefined` while its page of the grid is not loaded yet. */
    record: ImageRecord | undefined;
    /** The large preview of that image, see {@link ImagePreview}. */
    preview: PreviewState;
    /**
     * Whether the panel shows the large preview (the block, its status and its errors). The image
     * display shows the preview itself and leaves the panel with the details and the actions.
     */
    showPreview?: boolean;
    /** Closes the panel; without it the panel has no close button (it is always there). */
    onClose?: () => void;
    onRetry?: () => void;
    /** What goes under the details (the cluster actions). */
    children?: Snippet;
  } = $props();

  const name = $derived(record ? fileName(record.path) : "");
  const details = $derived(record ? imageDetails(record) : []);

  // What the browser did with the URLs: an image shows once loaded, a failed one is given up.
  let loadedUrl = $state<string | null>(null);
  let failedUrl = $state<string | null>(null);
  let failedThumbnail = $state<string | null>(null);
  const display = $derived(
    previewDisplay(record, preview, { loadedUrl, failedUrl, failedThumbnail }),
  );
  const {
    thumbnail,
    previewSrc,
    shown,
    displayFailed,
    showThumbnail,
    pending,
  } = $derived(display);
</script>

<aside class="panel" data-side-panel aria-label={t("panel.label")}>
  <header>
    <h2 tabindex="-1" title={name || undefined}>
      {record ? name : t("panel.loadingDetails")}
    </h2>
    {#if onClose}
      <button
        type="button"
        class="close"
        aria-label={t("panel.close")}
        title={t("panel.close")}
        onclick={onClose}
      >
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
          <path
            d="M6 6l12 12M18 6L6 18"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
          />
        </svg>
      </button>
    {/if}
  </header>

  {#if showPreview}
    <div class="stage" aria-busy={pending ? "true" : undefined}>
      {#if showThumbnail}
        <img
          class="thumb"
          class:blurred={pending}
          src={thumbnail}
          alt=""
          draggable="false"
          onerror={() => (failedThumbnail = thumbnail)}
        />
      {/if}
      {#if previewSrc && !displayFailed}
        <img
          class="large"
          class:shown
          src={previewSrc}
          alt={name}
          draggable="false"
          onload={() => (loadedUrl = previewSrc)}
          onerror={() => (failedUrl = previewSrc)}
        />
      {/if}
      {#if record && !showThumbnail && !shown}
        <div class="placeholder" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="40" height="40">
            <path
              d="M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M9 9.5v.01"
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </div>
      {/if}
    </div>

    <div class="status" role="status" aria-live="polite">
      {#if pending}
        <span class="muted">{t("panel.preview.loading")}</span>
      {/if}
    </div>

    {#if record?.error}
      <p class="alert" role="alert">{t(imageErrorKey(record.error))}</p>
    {:else if preview.kind === "error"}
      <div class="alert" role="alert">
        <span>{t(previewErrorKey(preview.error))}</span>
        <button type="button" onclick={() => onRetry?.()}>
          {t("common.retry")}
        </button>
      </div>
    {:else if displayFailed}
      <p class="alert" role="alert">{t("panel.preview.displayFailed")}</p>
    {/if}
  {/if}

  {#if record}
    <dl aria-label={t("panel.details")}>
      {#each details as detail (detail.id)}
        <div class="row">
          <dt>{t(detail.label)}</dt>
          <dd class:muted={detail.missing}>{detail.value}</dd>
        </div>
      {/each}
    </dl>
  {/if}

  {@render children?.()}
</aside>

<style>
  .panel {
    flex: none;
    display: flex;
    flex-direction: column;
    gap: 10px;
    width: min(380px, 45%);
    min-height: 0;
    padding: 12px 16px;
    overflow-y: auto;
    border-left: 1px solid var(--border);
    background: var(--surface);
  }

  header {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  h2 {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    font-size: 1.05rem;
  }

  .close {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    min-height: 32px;
    padding: 0;
  }

  .stage {
    position: relative;
    flex: none;
    aspect-ratio: 4 / 3;
    overflow: hidden;
    border-radius: var(--radius);
    background: var(--surface-muted);
  }

  .stage img {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: contain;
    user-select: none;
  }

  .thumb.blurred {
    filter: blur(8px);
    transform: scale(1.04);
  }

  .large {
    opacity: 0;
    transition: opacity 0.15s;
  }

  .large.shown {
    opacity: 1;
  }

  .placeholder {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--text-muted);
  }

  .status {
    min-height: 1.5em;
    font-size: 0.85rem;
  }

  .alert {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
    margin: 0;
    padding: 10px 12px;
    border: 1px solid var(--danger);
    border-left-width: 4px;
    border-radius: var(--radius);
    background: var(--danger-bg);
    color: var(--text);
  }

  dl {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0;
  }

  .row {
    display: flex;
    flex-direction: column;
    gap: 0;
  }

  dt {
    font-size: 0.78rem;
    color: var(--text-muted);
  }

  dd {
    margin: 0;
    overflow-wrap: anywhere;
  }

  @media (prefers-reduced-motion: reduce) {
    .large {
      transition: none;
    }
  }
</style>
