<script lang="ts">
  import { t, tn } from "#lib/i18n/index.ts";
  import type { AppError } from "#lib/session.ts";
  import ErrorAlert from "./ErrorAlert.svelte";

  let {
    removal,
    undone,
    failure,
    busy,
    onUndo,
    onDismiss,
  }: {
    /** The last removal, while it can be undone from here. */
    removal: { count: number } | null;
    /** What the last undo did (`restored` 0: nothing could be restored). */
    undone: { restored: number } | null;
    /** What failed (a removal or an undo), shown by its code. */
    failure: { action: "remove" | "restore"; error: AppError } | null;
    /** A command is running: Undo waits. */
    busy: boolean;
    onUndo: () => void;
    onDismiss: () => void;
  } = $props();

  const text = $derived(
    removal
      ? tn("remove.done", removal.count)
      : undone
        ? undone.restored > 0
          ? tn("remove.undone", undone.restored)
          : t("remove.undone.nothing")
        : "",
  );
  const shown = $derived(text !== "" || failure !== null);
</script>

<div class="notice" class:shown>
  <!-- Always in the page, so that what is put in it is announced. -->
  <p class="text" role="status" aria-live="polite">{text}</p>
  {#if removal}
    <button type="button" class="undo" disabled={busy} onclick={onUndo}>
      {t("remove.undo")}
    </button>
  {/if}
  {#if shown}
    <button type="button" class="dismiss" onclick={onDismiss}>
      {t("remove.dismiss")}
    </button>
  {/if}
  {#if failure}
    <ErrorAlert
      error={failure.error}
      title={t(
        failure.action === "remove"
          ? "remove.error.remove"
          : "remove.error.restore",
      )}
    />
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

  .notice :global(.alert) {
    flex: 1 0 100%;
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
