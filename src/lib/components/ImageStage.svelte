<script lang="ts">
  import { t } from "#lib/i18n/index.ts";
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
    position,
    total,
    hasPrevious,
    hasNext,
    onPrevious,
    onNext,
    onRetry,
  }: {
    /** The image shown; `undefined` while its page is not loaded (or nothing is selected yet). */
    record: ImageRecord | undefined;
    /** The large preview of that image, see {@link ImagePreview}. */
    preview: PreviewState;
    /** 1-based position of the image in the order (0 when unknown), and the number of images. */
    position: number;
    total: number;
    hasPrevious: boolean;
    hasNext: boolean;
    onPrevious: () => void;
    onNext: () => void;
    onRetry: () => void;
  } = $props();

  const name = $derived(record ? fileName(record.path) : "");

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

  // The ends are marked `aria-disabled`, not `disabled`, so that a button that has the focus
  // keeps it.
  function previous(): void {
    if (hasPrevious) onPrevious();
  }

  function next(): void {
    if (hasNext) onNext();
  }
</script>

<section class="display" aria-label={t("imageDisplay.label")}>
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
        class="full"
        class:shown
        src={previewSrc}
        alt={name}
        draggable="false"
        onload={() => (loadedUrl = previewSrc)}
        onerror={() => (failedUrl = previewSrc)}
      />
    {/if}
    {#if !showThumbnail && !shown}
      <div class="placeholder" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="56" height="56">
          <path
            d="M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M9 9.5v.01"
            fill="none"
            stroke="currentColor"
            stroke-width="1.4"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      </div>
    {/if}

    <button
      type="button"
      class="control nav previous"
      aria-label={t("imageDisplay.previous")}
      title={t("imageDisplay.previous")}
      aria-disabled={hasPrevious ? undefined : "true"}
      onclick={previous}
    >
      <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
        <path
          d="M15 5l-7 7 7 7"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
    </button>
    <button
      type="button"
      class="control nav next"
      aria-label={t("imageDisplay.next")}
      title={t("imageDisplay.next")}
      aria-disabled={hasNext ? undefined : "true"}
      onclick={next}
    >
      <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
        <path
          d="M9 5l7 7-7 7"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
    </button>
  </div>

  <footer>
    <span class="position">
      {#if position > 0}{t("imageDisplay.position", { position, total })}{/if}
    </span>
    <div class="status" role="status" aria-live="polite">
      {#if pending}{t("imageDisplay.preview.loading")}{/if}
    </div>
    {#if record?.error}
      <p class="alert" role="alert">{t(imageErrorKey(record.error))}</p>
    {:else if preview.kind === "error"}
      <div class="alert" role="alert">
        <span>{t(previewErrorKey(preview.error))}</span>
        <button type="button" onclick={onRetry}>{t("common.retry")}</button>
      </div>
    {:else if displayFailed}
      <p class="alert" role="alert">
        {t("imageDisplay.preview.displayFailed")}
      </p>
    {/if}
  </footer>
</section>

<style>
  .display {
    flex: 1;
    min-height: 0;
    min-width: 0;
    display: flex;
    flex-direction: column;
    background: var(--viewer-bg);
    color: var(--viewer-text);
  }

  .stage {
    position: relative;
    flex: 1;
    min-height: 0;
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
    filter: blur(12px);
    transform: scale(1.02);
  }

  .full {
    opacity: 0;
    transition: opacity 0.15s;
  }

  .full.shown {
    opacity: 1;
  }

  .placeholder {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--viewer-muted);
  }

  .control {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: var(--viewer-control);
    color: var(--viewer-text);
  }

  .control:hover:not([aria-disabled="true"]) {
    background: var(--viewer-control-hover);
  }

  .control:focus-visible {
    outline-color: var(--viewer-focus);
  }

  .nav {
    position: absolute;
    top: 50%;
    width: 44px;
    height: 44px;
    transform: translateY(-50%);
  }

  .previous {
    left: 12px;
  }

  .next {
    right: 12px;
  }

  .nav[aria-disabled="true"] {
    opacity: 0.3;
    cursor: default;
  }

  footer {
    flex: none;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: center;
    gap: 4px 16px;
    padding: 6px 16px;
    color: var(--viewer-muted);
  }

  .position {
    font-variant-numeric: tabular-nums;
  }

  .status {
    min-height: 1.5em;
    font-size: 0.9rem;
  }

  .alert {
    display: flex;
    align-items: center;
    gap: 12px;
    margin: 0;
    padding: 8px 12px;
    border: 1px solid var(--danger);
    border-left-width: 4px;
    border-radius: var(--radius);
    background: var(--danger-bg);
    color: var(--text);
  }

  @media (prefers-reduced-motion: reduce) {
    .full {
      transition: none;
    }
  }
</style>
