<script lang="ts">
  import { t } from "#lib/i18n/index.ts";
  import type { WizardState } from "#lib/wizard.svelte.ts";
  import ErrorAlert from "./ErrorAlert.svelte";

  let { wizard }: { wizard: WizardState } = $props();

  const error = $derived(
    wizard.submitErrorField === "output" ? wizard.submitError : null,
  );
</script>

<div class="field">
  <h2>
    <label for="output-folder">{t("wizard.output.label")}</label>
  </h2>
  <p id="output-help" class="muted">{t("wizard.output.help")}</p>

  <div class="row">
    <!-- Read only: the folder is chosen with the picker, so it is always a real, absolute path. -->
    <input
      id="output-folder"
      type="text"
      readonly
      value={wizard.outputFolder}
      placeholder={t("wizard.output.empty")}
      aria-describedby="output-help"
      aria-invalid={error !== null}
    />
    <button
      type="button"
      onclick={() => wizard.pickOutput(t("wizard.output.picker"))}
    >
      {wizard.outputFolder === ""
        ? t("wizard.output.choose")
        : t("wizard.output.change")}
    </button>
  </div>

  {#if error}
    <ErrorAlert {error} />
  {/if}
</div>

<style>
  .field {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  h2 label {
    font: inherit;
  }

  .row {
    display: flex;
    gap: 10px;
  }

  input {
    flex: 1;
    min-width: 0;
    font-family: Consolas, "Cascadia Mono", monospace;
    font-size: 0.9em;
  }

  .row button {
    flex: none;
  }
</style>
