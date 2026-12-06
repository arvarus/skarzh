<script lang="ts">
  import { errorMessage } from "#lib/errors.ts";
  import { t, tn } from "#lib/i18n/index.ts";
  import {
    transferOutcomeHasProblem,
    type TransferOutcome,
  } from "#lib/transfer.ts";

  let {
    outcome,
    onDismiss,
  }: {
    /** What the last transfer did, `null` when there is nothing to say. */
    outcome: TransferOutcome | null;
    onDismiss: () => void;
  } = $props();

  // What went well, what was left alone on purpose and a stop the user asked for are announced
  // politely; what went wrong is an alert below, made of catalogue texts only: never the text of
  // the backend.
  const text = $derived(
    outcome
      ? [
          outcome.done > 0
            ? tn(
                outcome.operation === "move"
                  ? "transfer.done.move"
                  : "transfer.done.copy",
                outcome.done,
              )
            : "",
          outcome.existing > 0 ? tn("transfer.existing", outcome.existing) : "",
          outcome.skipped > 0 ? tn("transfer.skipped", outcome.skipped) : "",
          outcome.cancelled > 0
            ? tn("transfer.cancelled", outcome.cancelled)
            : "",
          outcome.stopped && outcome.notTried > 0
            ? tn("transfer.stopped", outcome.notTried)
            : "",
        ]
          .filter((part) => part !== "")
          .join(" ")
      : "",
  );
  const failedTotal = $derived(
    outcome?.failed.reduce((sum, reason) => sum + reason.count, 0) ?? 0,
  );
  const keptTotal = $derived(
    outcome?.sourceKept.reduce((sum, reason) => sum + reason.count, 0) ?? 0,
  );
  const missingFiles = $derived(
    outcome?.failed.some((reason) => reason.code === "file_not_found") ?? false,
  );
  const shown = $derived(outcome !== null);

  /** Why an original stayed: the message of its code, apart from a changed file, which says so. */
  function keptReason(code: string): string {
    return code === "copy_verification_failed"
      ? t("transfer.sourceKept.changed")
      : errorMessage({ code, message: "" });
  }
</script>

<div class="notice" class:shown>
  <!-- Always in the page, so that what is put in it is announced. -->
  <p class="text" role="status" aria-live="polite">{text}</p>
  {#if shown}
    <button type="button" class="dismiss" onclick={onDismiss}>
      {t("transfer.dismiss")}
    </button>
  {/if}
  {#if transferOutcomeHasProblem(outcome)}
    <div class="alert" role="alert">
      {#if outcome.error}
        <strong>{t("transfer.error.title")}</strong>
        <span>{errorMessage(outcome.error)}</span>
        {#if outcome.notTried > 0}
          <span>{tn("transfer.notProcessed", outcome.notTried)}</span>
        {/if}
      {/if}
      {#if failedTotal > 0}
        <strong>{tn("transfer.failed.title", failedTotal)}</strong>
        <ul>
          {#each outcome.failed as reason (reason.code)}
            <li>
              {tn("transfer.reason", reason.count, {
                reason: errorMessage({ code: reason.code, message: "" }),
              })}
            </li>
          {/each}
        </ul>
        {#if missingFiles}
          <span>{t("transfer.failed.rescan")}</span>
        {/if}
      {/if}
      {#if keptTotal > 0}
        <strong>{tn("transfer.sourceKept.title", keptTotal)}</strong>
        <ul>
          {#each outcome.sourceKept as reason (reason.code)}
            <li>
              {tn("transfer.reason", reason.count, {
                reason: keptReason(reason.code),
              })}
            </li>
          {/each}
        </ul>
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
