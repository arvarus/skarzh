<script lang="ts">
  import { tick } from "svelte";
  import { t, tn } from "#lib/i18n/index.ts";
  import type { PreviewState } from "#lib/image-preview.svelte.ts";
  import type { ImageRecord } from "#lib/library.ts";
  import {
    deleteOutcomeHasProblem,
    type DeleteOutcome,
  } from "#lib/library-view.svelte.ts";
  import {
    fileName,
    imageErrorKey,
    previewErrorKey,
  } from "#lib/library-messages.ts";
  import { previewDisplay } from "#lib/preview-display.ts";
  import ConfirmDeleteDialog from "./ConfirmDeleteDialog.svelte";
  import DeleteProblem from "./DeleteProblem.svelte";

  let {
    record,
    preview,
    position,
    total,
    hasPrevious,
    hasNext,
    onPrevious,
    onNext,
    onClose,
    onRetry,
    canDelete,
    deleteOutcome,
    onDelete,
    onDismissDelete,
  }: {
    /** The image shown; `undefined` while its page of the grid is not loaded yet. */
    record: ImageRecord | undefined;
    /** The large preview of that image, see {@link ImagePreview}. */
    preview: PreviewState;
    /** 1-based position of the image in the grid, and the number of images. */
    position: number;
    total: number;
    hasPrevious: boolean;
    hasNext: boolean;
    onPrevious: () => void;
    onNext: () => void;
    onClose: () => void;
    onRetry: () => void;
    /** The image shown can be moved to the Recycle Bin now (no command is running). */
    canDelete: boolean;
    /** What the last move started from this view did, `null` when there is nothing to say. */
    deleteOutcome: DeleteOutcome | null;
    /**
     * Moves the file of the image `id`, the one the question was asked about, to the Recycle Bin;
     * resolves with `true` when it was moved (the view then shows another image, or closes).
     */
    onDelete: (id: number) => Promise<boolean>;
    onDismissDelete: () => void;
  } = $props();

  const titleId = $props.id();

  let dialog: HTMLDialogElement;

  // The confirmation of the move to the Recycle Bin, a modal dialog over this one. It is about
  // the image that was shown when it was asked, and only that one is ever sent.
  let confirming = $state(false);
  let deleting = $state(false);
  let askedId = $state(0);
  /** By the key, Enter answers (the focus starts on the confirm button); by the button, Cancel. */
  let askedBy = $state<"key" | "button">("button");

  const name = $derived(record ? fileName(record.path) : "");
  const deleteProblem = $derived(deleteOutcomeHasProblem(deleteOutcome));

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

  // What the status line says: the preview is loading, and the image that was just moved.
  const status = $derived(
    [
      pending ? t("viewer.preview.loading") : "",
      deleteOutcome && deleteOutcome.moved > 0
        ? tn("delete.done", deleteOutcome.moved)
        : "",
    ]
      .filter((part) => part !== "")
      .join(" "),
  );

  // A native modal dialog: the rest of the page is inert and Tab stays inside. The focus starts on
  // the dialog itself (not on a button, so that a key held down to open it does not press one) and
  // goes back to the element that had it, the grid.
  $effect(() => {
    const opener = document.activeElement;
    dialog.showModal();
    dialog.focus();
    return () => {
      if (dialog.open) dialog.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  });

  function onkeydown(event: KeyboardEvent): void {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    // The confirmation has the keyboard (its own Escape stops there, and the keys that bubble up
    // from it, Enter or a repeated Delete, are not for this view).
    if (confirming) return;
    if (event.key === "Delete") {
      // Never repeated (a held key opens the question once at most) and never with Shift, which
      // means a permanent delete in Windows and does not exist here.
      event.preventDefault();
      if (!event.repeat && !event.shiftKey) askDelete("key");
    } else if (event.key === "Escape") {
      // Closing is ours: the browser must not close the dialog by itself, and the screen's own
      // Escape handler (which closes the side panel) must not see this key.
      event.preventDefault();
      event.stopPropagation();
      onClose();
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      previous();
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      next();
    }
  }

  // The browser asks to close by another way than the key handled above: the state decides.
  function oncancel(event: Event): void {
    event.preventDefault();
    if (!confirming) onClose();
  }

  // Asking is all a button or the key does: nothing moves before the answer of the confirmation.
  function askDelete(by: "key" | "button"): void {
    if (!canDelete || confirming || !record) return;
    askedId = record.id;
    askedBy = by;
    confirming = true;
  }

  // The keyboard goes back to this dialog, not to a button (the confirmation's cleanup gives it
  // to the opener, which may be Close or Next): a held Enter must press nothing.
  async function focusDialog(): Promise<void> {
    await tick();
    if (dialog?.isConnected && dialog.open) dialog.focus();
  }

  async function confirmDelete(): Promise<void> {
    if (deleting) return;
    deleting = true;
    try {
      await onDelete(askedId);
    } finally {
      deleting = false;
      confirming = false;
    }
    // Moved (another image is shown) or not (it failed, or was refused): the view stays, and so
    // does its keyboard. When the view closed, the screen moves the focus.
    await focusDialog();
  }

  // The button goes away with the alert: the keyboard stays in the view.
  function dismissDelete(): void {
    onDismissDelete();
    void focusDialog();
  }

  // The ends are marked `aria-disabled`, not `disabled`, so that a button that has the focus keeps it.
  function previous(): void {
    if (hasPrevious) onPrevious();
  }

  function next(): void {
    if (hasNext) onNext();
  }
</script>

<dialog
  bind:this={dialog}
  class="viewer"
  aria-labelledby={titleId}
  tabindex="-1"
  {onkeydown}
  {oncancel}
>
  <header>
    <h2 id={titleId} title={name || undefined}>
      {record ? name : t("viewer.loadingImage")}
    </h2>
    <span class="position">
      {t("viewer.position", { position, total })}
    </span>
    <button
      type="button"
      class="control delete"
      aria-label={t("viewer.delete")}
      title={t("viewer.delete")}
      aria-keyshortcuts="Delete"
      aria-disabled={canDelete ? undefined : "true"}
      onclick={() => askDelete("button")}
    >
      <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
        <path
          d="M4 7h16M10 11v6M14 11v6M6 7l1 12h10l1-12M9 7V4h6v3"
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
      class="control close"
      aria-label={t("viewer.close")}
      title={t("viewer.close")}
      onclick={onClose}
    >
      <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
        <path
          d="M6 6l12 12M18 6L6 18"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
        />
      </svg>
    </button>
  </header>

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
    {#if record && !showThumbnail && !shown}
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
      aria-label={t("viewer.previous")}
      title={t("viewer.previous")}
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
      aria-label={t("viewer.next")}
      title={t("viewer.next")}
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
    <div class="status" role="status" aria-live="polite">
      {#if status}{status}{/if}
    </div>
    {#if deleteProblem}
      <DeleteProblem outcome={deleteOutcome} />
      <button type="button" onclick={dismissDelete}>
        {t("delete.dismiss")}
      </button>
    {/if}
    {#if record?.error}
      <p class="alert" role="alert">{t(imageErrorKey(record.error))}</p>
    {:else if preview.kind === "error"}
      <div class="alert" role="alert">
        <span>{t(previewErrorKey(preview.error))}</span>
        <button type="button" onclick={onRetry}>{t("common.retry")}</button>
      </div>
    {:else if displayFailed}
      <p class="alert" role="alert">{t("viewer.preview.displayFailed")}</p>
    {/if}
  </footer>

  {#if confirming}
    <ConfirmDeleteDialog
      count={1}
      steps={1}
      progress={null}
      pending={deleting}
      initialFocus={askedBy === "key" ? "confirm" : "cancel"}
      onConfirm={confirmDelete}
      onCancel={() => (confirming = false)}
      onStop={() => {}}
    />
  {/if}
</dialog>

<style>
  dialog {
    position: fixed;
    inset: 0;
    width: 100vw;
    height: 100vh;
    height: 100dvh;
    max-width: none;
    max-height: none;
    margin: 0;
    padding: 0;
    border: 0;
    background: var(--viewer-bg);
    color: var(--viewer-text);
  }

  dialog[open] {
    display: flex;
    flex-direction: column;
  }

  dialog:focus-visible {
    outline: none;
  }

  dialog::backdrop {
    background: var(--viewer-bg);
  }

  header {
    flex: none;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 8px 16px;
  }

  h2 {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    font-size: 1.05rem;
  }

  .position {
    flex: none;
    color: var(--viewer-muted);
    font-variant-numeric: tabular-nums;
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

  .close,
  .delete {
    flex: none;
    width: 40px;
    height: 40px;
  }

  .delete[aria-disabled="true"] {
    opacity: 0.4;
    cursor: default;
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

  .nav {
    position: absolute;
    top: 50%;
    width: 48px;
    height: 48px;
    transform: translateY(-50%);
  }

  .previous {
    left: 16px;
  }

  .next {
    right: 16px;
  }

  .nav[aria-disabled="true"] {
    opacity: 0.3;
    cursor: default;
  }

  footer {
    flex: none;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    padding: 8px 16px 12px;
  }

  .status {
    min-height: 1.5em;
    font-size: 0.9rem;
    color: var(--viewer-muted);
  }

  .alert {
    display: flex;
    align-items: center;
    gap: 12px;
    margin: 0;
    padding: 10px 12px;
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
