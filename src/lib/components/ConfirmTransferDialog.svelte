<script lang="ts">
  import { errorMessage } from "#lib/errors.ts";
  import { t, tn } from "#lib/i18n/index.ts";
  import {
    MAX_TRANSFERRED_IMAGES,
    type ConflictChoice,
    type TransferOperation,
  } from "#lib/library.ts";
  import type { TransferChoices, TransferPlan } from "#lib/transfer.ts";
  import TransferConflictList from "./TransferConflictList.svelte";

  let {
    operation,
    count,
    steps,
    plan,
    choices,
    actionable,
    progress,
    pending,
    onConfirm,
    onCancel,
    onStop,
    onRetry,
    onChoose,
    onChooseAll,
  }: {
    operation: TransferOperation;
    /** Number of images the question is about (the ones of the plan). */
    count: number;
    /** How many calls it takes (more than one for a very large selection). */
    steps: number;
    /** What the destination holds for those images; `null` once the run is over. */
    plan: TransferPlan | null;
    choices: TransferChoices;
    /** How many images the send would act on with these choices (0: nothing to send). */
    actionable: number;
    /** While it runs: how many images were handled out of how many. */
    progress: { done: number; total: number } | null;
    /** The send is running: the dialog cannot be dismissed. */
    pending: boolean;
    onConfirm: () => void;
    onCancel: () => void;
    /** Ends a run of several steps after the one in progress. */
    onStop: () => void;
    /** Reads the plan again (it failed). */
    onRetry: () => void;
    onChoose: (id: number, choice: ConflictChoice) => void;
    onChooseAll: (choice: ConflictChoice) => void;
  } = $props();

  const uid = $props.id();
  const titleId = `${uid}-title`;
  const descriptionId = `${uid}-description`;

  let dialog: HTMLDialogElement;
  let cancelButton: HTMLButtonElement;
  let stopping = $state(false);

  // A run of several steps can be stopped between two of them; a single step cannot be cancelled.
  const stoppable = $derived(pending && steps > 1);
  const ready = $derived(plan?.state === "ready");
  const summary = $derived(plan?.summary);
  const errorTotal = $derived(
    summary?.errors.reduce((sum, reason) => sum + reason.count, 0) ?? 0,
  );

  // What the polite status says: how far the check is, the end of it, or how far the run is.
  const status = $derived.by(() => {
    if (pending) {
      return progress && steps > 1
        ? t("transfer.confirm.progress", {
            done: progress.done,
            total: progress.total,
          })
        : "";
    }
    if (plan === null || plan.state === "loading") {
      return t("transfer.confirm.checking", {
        done: plan?.checked ?? 0,
        total: count,
      });
    }
    return plan.state === "ready" ? t("transfer.confirm.checked") : "";
  });

  // A native modal dialog: the rest of the page is inert and Tab stays inside. The focus starts on
  // the harmless choice (Cancel) and goes back to the button that opened the dialog.
  $effect(() => {
    const opener = document.activeElement;
    dialog.showModal();
    cancelButton.focus();
    return () => {
      if (dialog.open) dialog.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  });

  function handleCancel(event: Event): void {
    // Never close by ourselves, the state decides (a running send cannot be cancelled).
    event.preventDefault();
    if (!pending) onCancel();
  }

  function onkeydown(event: KeyboardEvent): void {
    // The repeats of a key held down never press the focused button: an answer is one
    // deliberate key press.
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
  <h2 id={titleId}>
    {tn(
      operation === "move"
        ? "transfer.confirm.title.move"
        : "transfer.confirm.title.copy",
      count,
    )}
  </h2>
  <div id={descriptionId} class="body">
    {#if plan?.state === "failed"}
      <div class="alert" role="alert">
        <strong>{t("transfer.confirm.planError")}</strong>
        {#if plan.error}<span>{errorMessage(plan.error)}</span>{/if}
        <button type="button" class="retry" onclick={onRetry}>
          {t("transfer.confirm.retry")}
        </button>
      </div>
    {:else if ready && summary}
      <ul class="summary">
        {#if summary.ready > 0}
          <li>{tn("transfer.confirm.summary.ready", summary.ready)}</li>
        {/if}
        {#if summary.alreadyThere > 0}
          <li>
            {tn(
              operation === "move"
                ? "transfer.confirm.summary.alreadyThere.move"
                : "transfer.confirm.summary.alreadyThere.copy",
              summary.alreadyThere,
            )}
          </li>
        {/if}
        {#if summary.conflicts > 0}
          <li>{tn("transfer.confirm.summary.conflicts", summary.conflicts)}</li>
        {/if}
        {#if errorTotal > 0}
          <li>
            {tn("transfer.confirm.summary.errors", errorTotal)}
            <ul>
              {#each summary.errors as reason (reason.code)}
                <li>
                  {tn("transfer.reason", reason.count, {
                    reason: errorMessage({ code: reason.code, message: "" }),
                  })}
                </li>
              {/each}
            </ul>
          </li>
        {/if}
      </ul>
      {#if summary.example}
        <p class="example">
          {t("transfer.confirm.example", { path: summary.example })}
        </p>
      {/if}
      {#if summary.dateFallback > 0}
        <p class="warning">
          {tn("transfer.confirm.dateFallback", summary.dateFallback)}
        </p>
      {/if}
      {#if summary.conflicts > 0}
        <TransferConflictList
          conflicts={summary.listed}
          total={summary.conflicts}
          {choices}
          disabled={pending}
          {onChoose}
          {onChooseAll}
        />
      {/if}
      {#if actionable === 0}
        <p class="warning">{t("transfer.confirm.nothing")}</p>
      {/if}
      <p class="muted">{t("transfer.confirm.noOverwrite")}</p>
      {#if operation === "move"}
        <p class="restore">{tn("transfer.confirm.move", count)}</p>
        <p class="muted">{t("transfer.confirm.noUndo")}</p>
      {:else}
        <p class="muted">{t("transfer.confirm.copy")}</p>
      {/if}
      {#if steps > 1}
        <p class="muted">
          {t("transfer.confirm.steps", {
            steps,
            max: MAX_TRANSFERRED_IMAGES,
          })}
        </p>
      {/if}
    {/if}
  </div>
  <!-- Always in the page, so that what is put in it is announced. -->
  <p class="muted status" role="status">{status}</p>

  <div class="actions">
    <button
      type="button"
      bind:this={cancelButton}
      disabled={pending && (!stoppable || stopping)}
      onclick={cancelOrStop}
    >
      {stoppable
        ? stopping
          ? t("transfer.confirm.stopping")
          : t("transfer.confirm.stop")
        : t("common.cancel")}
    </button>
    <button
      type="button"
      class={operation === "move" ? "danger" : "primary"}
      disabled={pending || !ready || actionable === 0}
      onclick={onConfirm}
    >
      {pending
        ? t("transfer.confirm.pending")
        : t(
            operation === "move"
              ? "transfer.confirm.submit.move"
              : "transfer.confirm.submit.copy",
          )}
    </button>
  </div>
</dialog>

<style>
  dialog {
    width: min(560px, calc(100vw - 32px));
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

  .summary,
  .summary ul {
    margin: 0;
    padding-left: 20px;
  }

  .example {
    overflow-wrap: anywhere;
    font-size: 0.9rem;
  }

  .warning {
    font-weight: 600;
  }

  .restore {
    font-weight: 600;
  }

  /* Empty, it takes no room but stays in the page: a live region must exist before its text. */
  .status:empty {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }

  .alert {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
    padding: 10px 12px;
    border: 1px solid var(--danger);
    border-left-width: 4px;
    border-radius: var(--radius);
    background: var(--danger-bg);
  }

  .alert strong {
    color: var(--danger);
  }

  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 10px;
  }
</style>
