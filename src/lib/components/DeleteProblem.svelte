<script lang="ts">
  import { errorMessage } from "#lib/errors.ts";
  import { t, tn } from "#lib/i18n/index.ts";
  import {
    deleteOutcomeHasProblem,
    type DeleteOutcome,
  } from "#lib/library-view.svelte.ts";

  let { outcome }: { outcome: DeleteOutcome | null } = $props();

  // What went wrong with a move to the Recycle Bin, made of catalogue texts only: never the text
  // of the backend. Nothing is drawn when everything went well.
  const failedTotal = $derived(
    outcome?.failed.reduce((sum, reason) => sum + reason.count, 0) ?? 0,
  );
  const missingFiles = $derived(
    outcome?.failed.some((reason) => reason.code === "file_not_found") ?? false,
  );
</script>

{#if deleteOutcomeHasProblem(outcome)}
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

<style>
  /* The whole width of its container: a line of its own in the wrapping row of the notice, the
     width of the footer in the column of the full screen view. */
  .alert {
    box-sizing: border-box;
    width: 100%;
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
</style>
