<script lang="ts">
  import { t, tn } from "$lib/i18n";
  import type { WizardState } from "$lib/wizard.svelte";
  import ErrorAlert from "./ErrorAlert.svelte";

  let { wizard }: { wizard: WizardState } = $props();

  const folders = $derived(wizard.inputFolders);
  const error = $derived(
    wizard.submitErrorField === "inputs" ? wizard.submitError : null,
  );
</script>

<section class="field" aria-labelledby="inputs-heading">
  <h2 id="inputs-heading">{t("wizard.inputs.label")}</h2>
  <p id="inputs-help" class="muted">{t("wizard.inputs.help")}</p>

  {#if folders.length === 0}
    <p class="empty muted">{t("wizard.inputs.empty")}</p>
  {:else}
    <ul class="folders" aria-labelledby="inputs-heading">
      {#each folders as folder (folder)}
        <li>
          <span class="path">{folder}</span>
          <button
            type="button"
            aria-label={t("wizard.inputs.removeLabel", { path: folder })}
            onclick={() => wizard.removeInput(folder)}
          >
            {t("wizard.inputs.remove")}
          </button>
        </li>
      {/each}
    </ul>
  {/if}

  <p class="count muted" role="status">
    {#if folders.length > 0}{tn("wizard.inputs.count", folders.length)}{/if}
  </p>

  {#if error}
    <ErrorAlert {error} />
  {/if}
  {#if wizard.pickError}
    <ErrorAlert error={wizard.pickError} title={t("wizard.pickFailed")} />
  {/if}

  <div>
    <button
      type="button"
      aria-describedby="inputs-help"
      onclick={() => wizard.pickInputs(t("wizard.inputs.picker"))}
    >
      {t("wizard.inputs.add")}
    </button>
  </div>
</section>

<style>
  .field {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .folders {
    list-style: none;
    margin: 0;
    padding: 0;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
  }

  li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 6px 6px 6px 12px;
  }

  li + li {
    border-top: 1px solid var(--border);
  }

  .path {
    min-width: 0;
    font-family: Consolas, "Cascadia Mono", monospace;
    font-size: 0.9em;
    overflow-wrap: anywhere;
  }

  .empty {
    padding: 10px 12px;
    border: 1px dashed var(--border);
    border-radius: var(--radius);
  }

  .count {
    font-size: 0.85em;
    min-height: 1.4em;
  }

  li button {
    flex: none;
    min-height: 30px;
  }
</style>
