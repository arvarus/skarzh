<script lang="ts">
  import { t, tn } from "#lib/i18n/index.ts";
  import { MAX_DELETED_IMAGES } from "#lib/library.ts";
  import ConfirmDeleteDialog from "./ConfirmDeleteDialog.svelte";

  let {
    count,
    steps,
    progress,
    busy,
    onDelete,
    onStop,
  }: {
    /** Number of selected images: what would go to the Recycle Bin. */
    count: number;
    /** How many calls the selection takes (more than one over `MAX_DELETED_IMAGES`). */
    steps: number;
    /** While a move runs: how many images were handled out of how many. */
    progress: { done: number; total: number } | null;
    /** A command on the selection is running: the button waits. */
    busy: boolean;
    /** Moves the selection to the Recycle Bin; resolves with `true` when a file was moved. */
    onDelete: () => Promise<boolean>;
    /** Ends a run of several steps after the one in progress. */
    onStop: () => void;
  } = $props();

  const uid = $props.id();
  const hintId = `${uid}-hint`;

  let confirming = $state(false);
  let pending = $state(false);
  /** The numbers the question was asked about (the selection changes while the move runs). */
  let asked = $state({ count: 0, steps: 1 });

  function ask(): void {
    asked = { count, steps };
    confirming = true;
  }

  async function confirm(): Promise<void> {
    pending = true;
    try {
      await onDelete();
    } finally {
      // Done or failed, the question is over: the screen shows what happened (the panel is
      // gone or changed once files were moved; a failure is shown by the notice and the
      // selection stays).
      pending = false;
      confirming = false;
    }
  }
</script>

<section class="delete" aria-label={t("delete.section")}>
  <button
    type="button"
    class="open"
    disabled={busy}
    aria-describedby={hintId}
    onclick={ask}
  >
    {tn("delete.action", count)}
  </button>
  <p id={hintId} class="muted hint">
    {steps > 1
      ? t("delete.hint.steps", { steps, max: MAX_DELETED_IMAGES })
      : t("delete.hint")}
  </p>
  {#if confirming}
    <ConfirmDeleteDialog
      count={asked.count}
      steps={asked.steps}
      {progress}
      {pending}
      onConfirm={confirm}
      onCancel={() => (confirming = false)}
      {onStop}
    />
  {/if}
</section>

<style>
  .delete {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 8px;
    padding-top: 10px;
    border-top: 1px solid var(--border);
  }

  p {
    margin: 0;
  }

  .hint {
    font-size: 0.85rem;
  }

  /* The question that follows is the danger: the button that opens it only warns. */
  .open:not(:disabled) {
    border-color: var(--danger);
    color: var(--danger);
  }
</style>
