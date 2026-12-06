<script lang="ts">
  import { t, tn } from "#lib/i18n/index.ts";
  import {
    MAX_TRANSFERRED_IMAGES,
    type ConflictChoice,
    type TransferOperation,
  } from "#lib/library.ts";
  import type { TransferChoices, TransferPlan } from "#lib/transfer.ts";
  import ConfirmTransferDialog from "./ConfirmTransferDialog.svelte";

  let {
    count,
    steps,
    operation,
    plan,
    choices,
    actionable,
    progress,
    busy,
    onOperation,
    onPlan,
    onDiscardPlan,
    onChoose,
    onChooseAll,
    onSend,
    onStop,
  }: {
    /** Number of selected images: what would be sent. */
    count: number;
    /** How many calls the selection takes (more than one over `MAX_TRANSFERRED_IMAGES`). */
    steps: number;
    /** Copy or move. */
    operation: TransferOperation;
    /** What the destination holds for the images of the question, `null` when none is open. */
    plan: TransferPlan | null;
    choices: TransferChoices;
    /** How many images a send would act on with the plan and the choices as they are. */
    actionable: number;
    /** While a send runs: how many images were handled out of how many. */
    progress: { done: number; total: number } | null;
    /** A command on the selection is running: the controls wait. */
    busy: boolean;
    onOperation: (operation: TransferOperation) => void;
    /** Reads the plan of the selection (nothing is written); resolves with `true` when ready. */
    onPlan: () => Promise<boolean>;
    /** The question was closed without sending: the plan is dropped. */
    onDiscardPlan: () => void;
    onChoose: (id: number, choice: ConflictChoice) => void;
    onChooseAll: (choice: ConflictChoice) => void;
    /** Sends the images of the plan; resolves with `true` when some left the library. */
    onSend: () => Promise<boolean>;
    /** Ends a run of several steps after the one in progress. */
    onStop: () => void;
  } = $props();

  const uid = $props.id();
  const hintId = `${uid}-hint`;
  const operationHintId = `${uid}-operation-hint`;

  let confirming = $state(false);
  let pending = $state(false);
  /** The numbers the question was asked about (the selection changes while the send runs). */
  let asked = $state({ count: 0 });
  /** The operation the question was asked for: changing it means asking again. */
  let askedOperation = $state<TransferOperation>("copy");

  // The panel can go away while the question is open (the selection was cleared): the plan goes
  // with it. A run that is going on is not touched: it ends the question itself.
  $effect(() => () => onDiscardPlan());

  async function ask(): Promise<void> {
    asked = { count };
    askedOperation = operation;
    confirming = true;
    const ready = await onPlan();
    // Nothing could be planned (a command started meanwhile): there is no question to ask.
    if (!ready && plan === null && confirming && !pending) confirming = false;
  }

  function cancel(): void {
    confirming = false;
    onDiscardPlan();
  }

  async function confirm(): Promise<void> {
    pending = true;
    try {
      await onSend();
    } finally {
      // Done or failed, the question is over: the screen shows what happened (the panel is
      // gone or changed once images left; a failure is shown by the notice and the
      // selection stays).
      pending = false;
      confirming = false;
    }
  }
</script>

<section class="transfer" aria-label={t("transfer.section")}>
  <fieldset class="operation" disabled={busy}>
    <legend>{t("transfer.operation.label")}</legend>
    <label>
      <input
        type="radio"
        name="{uid}-operation"
        value="copy"
        checked={operation === "copy"}
        aria-describedby={operationHintId}
        onchange={() => onOperation("copy")}
      />
      {t("transfer.operation.copy")}
    </label>
    <label>
      <input
        type="radio"
        name="{uid}-operation"
        value="move"
        checked={operation === "move"}
        aria-describedby={operationHintId}
        onchange={() => onOperation("move")}
      />
      {t("transfer.operation.move")}
    </label>
  </fieldset>
  <p id={operationHintId} class="muted hint">
    {operation === "move"
      ? t("transfer.operation.move.hint")
      : t("transfer.operation.copy.hint")}
  </p>
  <button
    type="button"
    class="open"
    disabled={busy}
    aria-describedby={steps > 1 ? hintId : undefined}
    onclick={() => void ask()}
  >
    {tn(
      operation === "move" ? "transfer.action.move" : "transfer.action.copy",
      count,
    )}
  </button>
  {#if steps > 1}
    <p id={hintId} class="muted hint">
      {t("transfer.hint.steps", { steps, max: MAX_TRANSFERRED_IMAGES })}
    </p>
  {/if}
  {#if confirming}
    <ConfirmTransferDialog
      operation={askedOperation}
      count={plan?.ids.length ?? asked.count}
      steps={Math.ceil(
        (plan?.ids.length ?? asked.count) / MAX_TRANSFERRED_IMAGES,
      )}
      {plan}
      {choices}
      {actionable}
      {progress}
      {pending}
      onConfirm={confirm}
      onCancel={cancel}
      {onStop}
      onRetry={() => void onPlan()}
      {onChoose}
      {onChooseAll}
    />
  {/if}
</section>

<style>
  .transfer {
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

  .operation {
    display: flex;
    flex-wrap: wrap;
    gap: 2px 16px;
    margin: 0;
    padding: 0;
    border: 0;
    min-inline-size: 0;
  }

  .operation legend {
    padding: 0;
    margin-bottom: 4px;
    font-size: 0.85rem;
  }

  label {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
</style>
