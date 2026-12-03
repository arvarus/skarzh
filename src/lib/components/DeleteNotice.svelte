<script lang="ts">
  import { errorMessage } from "#lib/errors.ts";
  import { t, tn } from "#lib/i18n/index.ts";
  import type { DeleteOutcome } from "#lib/library-view.svelte.ts";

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
  const failedTotal = $derived(
    outcome?.failed.reduce((sum, reason) => sum + reason.count, 0) ?? 0,
  );
  const missingFiles = $derived(
    outcome?.failed.some((reason) => reason.code === "file_not_found") ?? false,
  );
  const hasProblem = $derived(failedTotal > 0 || outcome?.error != null);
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
  {#if outcome && hasProblem}
    <div class="alert" role="alert">
      {#if outcome.error}
        <strong>{t("delete.error.title")}</strong>
        <span>{errorMessage(outcome.error)}</span>
        {#if outcome.notTried > 0}
          <span>{tn("delete.notProcessed", outcome.notTried)}</span>
        {/if}
      {/if}
      {#if failedTotal > 0}
        <strong>{tn("delete.failed.title", failedTotal)}</strong>
        <ul>
          {#each outcome.failed as reason (reason.code)}
            <li>
              {tn("delete.failed.reason", reason.count, {
                reason: errorMessage({ code: reason.code, message: "" }),
              })}
            </li>
          {/each}
        </ul>
        {#if missingFiles}
          <span>{t("delete.failed.rescan")}</span>
        {/if}
      {/if}
    </div>
  {/if}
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

  .alert {
    flex: 1 0 100%;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 10px 12px;
    border: 1px solid var(--danger);
    border-left-width: 4px;
    border-radius: var(--radius);
    background: var(--danger-bg);
    color: var(--text);
  }

  strong {
    color: var(--danger);
  }

  ul {
    margin: 0;
    padding-left: 20px;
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
