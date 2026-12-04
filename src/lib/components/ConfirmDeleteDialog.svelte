<script lang="ts">
  import { t, tn } from "#lib/i18n/index.ts";
  import { MAX_DELETED_IMAGES } from "#lib/library.ts";

  let {
    count,
    steps,
    progress,
    pending,
    onConfirm,
    onCancel,
    onStop,
    initialFocus = "cancel",
  }: {
    /** Number of images whose files would go to the Recycle Bin. */
    count: number;
    /** How many calls it takes (more than one for a very large selection). */
    steps: number;
    /** While it runs: how many images were handled out of how many. */
    progress: { done: number; total: number } | null;
    /** The move is running: the dialog cannot be dismissed. */
    pending: boolean;
    onConfirm: () => void;
    onCancel: () => void;
    /** Ends a run of several steps after the one in progress. */
    onStop: () => void;
    /**
     * Where the focus starts: on Cancel (the default, the harmless choice), or on the confirm
     * button when the question was asked by a key whose owner wants Enter to answer it.
     */
    initialFocus?: "cancel" | "confirm";
  } = $props();

  const uid = $props.id();
  const titleId = `${uid}-title`;
  const descriptionId = `${uid}-description`;

  let dialog: HTMLDialogElement;
  let cancelButton: HTMLButtonElement;
  let confirmButton: HTMLButtonElement;
  let stopping = $state(false);

  // A run of several steps can be stopped between two of them; a single step cannot be cancelled.
  const stoppable = $derived(pending && steps > 1);

  // A native modal dialog: the rest of the page is inert and Tab stays inside. The focus starts on
  // the harmless choice (Cancel) and goes back to the button that opened the dialog.
  $effect(() => {
    const opener = document.activeElement;
    dialog.showModal();
    (initialFocus === "confirm" ? confirmButton : cancelButton).focus();
    return () => {
      if (dialog.open) dialog.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  });

  function handleCancel(event: Event): void {
    // Never close by ourselves, the state decides (a running move cannot be cancelled).
    event.preventDefault();
    if (!pending) onCancel();
  }

  function onkeydown(event: KeyboardEvent): void {
    // The repeats of a key held down (the one that opened the question, or Enter) never press
    // the focused button: an answer is one deliberate key press.
    if (event.repeat && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      return;
    }
    if (event.key !== "Escape") return;
    // Escape only cancels the question: the screen's own Escape (it clears the selection) must
    // not see it.
    event.preventDefault();
    event.stopPropagation();
    if (!pending) onCancel();
  }

  function cancelOrStop(): void {
    if (!pending) {
      onCancel();
    } else if (stoppable && !stopping) {
      stopping = true;
      onStop();
    }
  }
</script>

<dialog
  bind:this={dialog}
  role="alertdialog"
  aria-labelledby={titleId}
  aria-describedby={descriptionId}
  oncancel={handleCancel}
  {onkeydown}
>
  <h2 id={titleId}>{tn("delete.confirm.title", count)}</h2>
  <div id={descriptionId} class="body">
    <p>{tn("delete.confirm.body", count)}</p>
    <p class="restore">{tn("delete.confirm.restore", count)}</p>
    <p class="muted">{t("delete.confirm.noUndo")}</p>
    {#if steps > 1}
      <p class="muted">
        {t("delete.confirm.steps", { steps, max: MAX_DELETED_IMAGES })}
      </p>
    {/if}
  </div>
  {#if pending && progress && steps > 1}
    <p class="muted" role="status">
      {t("delete.confirm.progress", {
        done: progress.done,
        total: progress.total,
      })}
    </p>
  {/if}

  <div class="actions">
    <button
      type="button"
      bind:this={cancelButton}
      disabled={pending && (!stoppable || stopping)}
      onclick={cancelOrStop}
    >
      {stoppable
        ? stopping
          ? t("delete.confirm.stopping")
          : t("delete.confirm.stop")
        : t("common.cancel")}
    </button>
    <button
      type="button"
      class="danger"
      bind:this={confirmButton}
      disabled={pending}
      onclick={onConfirm}
    >
      {pending ? t("delete.confirm.pending") : t("delete.confirm.submit")}
    </button>
  </div>
</dialog>

<style>
  dialog {
    width: min(480px, calc(100vw - 32px));
    max-height: calc(100vh - 32px);
    overflow-y: auto;
    padding: 20px 24px;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--text);
    box-shadow: 0 12px 40px rgb(0 0 0 / 35%);
  }

  dialog[open] {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  dialog::backdrop {
    background: rgb(0 0 0 / 50%);
  }

  h2 {
    font-size: 1.1rem;
  }

  .body {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  p {
    margin: 0;
  }

  .restore {
    font-weight: 600;
  }

  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 10px;
  }
</style>
