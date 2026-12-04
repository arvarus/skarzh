<script lang="ts">
  import { t, tn } from "#lib/i18n/index.ts";
  import type { DeleteOutcome } from "#lib/library-view.svelte.ts";
  import DeleteProblem from "./DeleteProblem.svelte";

  let {
    outcome,
    onDismiss,
  }: {
    /** What the last move to the Recycle Bin did, `null` when there is nothing to say. */
    outcome: DeleteOutcome | null;
    onDismiss: () => void;
  } = $props();

  // What went well (and a stop the user asked for) is announced politely; what went wrong is an
  // alert below, made of catalogue texts only: never the text of the backend.
  const text = $derived(
    outcome
      ? [
          outcome.moved > 0 ? tn("delete.done", outcome.moved) : "",
          outcome.stopped && outcome.notTried > 0
            ? tn("delete.stopped", outcome.notTried)
            : "",
        ]
          .filter((part) => part !== "")
          .join(" ")
      : "",
  );
  const shown = $derived(outcome !== null);
</script>

<div class="notice" class:shown>
  <!-- Always in the page, so that what is put in it is announced. -->
  <p class="text" role="status" aria-live="polite">{text}</p>
  {#if shown}
    <button type="button" class="dismiss" onclick={onDismiss}>
      {t("delete.dismiss")}
    </button>
  {/if}
  <DeleteProblem {outcome} />
</div>

<style>
  .notice.shown {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 12px;
    padding: 8px 16px;
    border-bottom: 1px solid var(--border);
    background: var(--surface);
  }

  .text {
    margin: 0;
    font-weight: 600;
  }

  /* Empty, it takes no room but stays in the page: a live region must exist before its text. */
  .text:empty {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }
</style>
