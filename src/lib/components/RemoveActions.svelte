<script lang="ts">
  import { t, tn } from "#lib/i18n/index.ts";
  import { MAX_REMOVED_IMAGES } from "#lib/library.ts";
  import ConfirmRemoveDialog from "./ConfirmRemoveDialog.svelte";

  let {
    count,
    tooLarge,
    busy,
    onRemove,
  }: {
    /** Number of selected images: what would be removed. */
    count: number;
    /** The selection is more images than one removal takes: the button waits, and says why. */
    tooLarge: boolean;
    /** A command on the selection is running: the button waits. */
    busy: boolean;
    /** Removes the selection; resolves with `true` when it was done. */
    onRemove: () => Promise<boolean>;
  } = $props();

  const uid = $props.id();
  const hintId = `${uid}-hint`;

  let confirming = $state(false);
  let pending = $state(false);
  /** The number the question was asked about (the selection is gone when the removal ends). */
  let asked = $state(0);

  function ask(): void {
    asked = count;
    confirming = true;
  }

  async function confirm(): Promise<void> {
    pending = true;
    try {
      await onRemove();
    } finally {
      // Done or failed, the question is over: the screen shows what happened (the panel is
      // gone after a removal; a failure is shown by the notice and the selection stays).
      pending = false;
      confirming = false;
    }
  }
</script>

<section class="remove" aria-label={t("remove.section")}>
  <button
    type="button"
    disabled={busy || tooLarge}
    aria-describedby={hintId}
    onclick={ask}
  >
    {tn("remove.action", count)}
  </button>
  <p id={hintId} class="muted hint">
    {tooLarge
      ? t("remove.tooMany", { max: MAX_REMOVED_IMAGES })
      : t("remove.hint")}
  </p>
  {#if confirming}
    <ConfirmRemoveDialog
      count={asked}
      {pending}
      onConfirm={confirm}
      onCancel={() => (confirming = false)}
    />
  {/if}
</section>

<style>
  .remove {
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
</style>
