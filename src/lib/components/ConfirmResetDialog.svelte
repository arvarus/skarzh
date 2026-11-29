<script lang="ts">
  import { t } from "#lib/i18n/index.ts";
  import type { AppError } from "#lib/session.ts";
  import ErrorAlert from "./ErrorAlert.svelte";

  let {
    pending,
    error,
    onConfirm,
    onCancel,
  }: {
    pending: boolean;
    error: AppError | null;
    onConfirm: () => void;
    onCancel: () => void;
  } = $props();

  let dialog: HTMLDialogElement;
  let cancelButton: HTMLButtonElement;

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
    // Escape: never close by ourselves, the state decides (a running reset cannot be cancelled).
    event.preventDefault();
    if (!pending) onCancel();
  }
</script>

<dialog
  bind:this={dialog}
  role="alertdialog"
  aria-labelledby="reset-title"
  aria-describedby="reset-description"
  oncancel={handleCancel}
>
  <h2 id="reset-title">{t("reset.title")}</h2>
  <div id="reset-description" class="body">
    <p>{t("reset.intro")}</p>
    <ul>
      <li>{t("reset.item.settings")}</li>
      <li>{t("reset.item.thumbnails")}</li>
      <li>{t("reset.item.hashes")}</li>
      <li>{t("reset.item.scan")}</li>
    </ul>
    <p class="safe">{t("reset.safe")}</p>
  </div>

  {#if error}
    <ErrorAlert {error} title={t("reset.failed")} />
  {/if}

  <div class="actions">
    <button
      type="button"
      bind:this={cancelButton}
      disabled={pending}
      onclick={onCancel}
    >
      {t("common.cancel")}
    </button>
    <button type="button" class="danger" disabled={pending} onclick={onConfirm}>
      {pending ? t("reset.pending") : t("reset.confirm")}
    </button>
  </div>
</dialog>

<style>
  dialog {
    width: min(520px, calc(100vw - 32px));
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

  .body {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  ul {
    margin: 0;
    padding-left: 1.25em;
  }

  .safe {
    color: var(--success);
    font-weight: 600;
  }

  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 10px;
  }
</style>
