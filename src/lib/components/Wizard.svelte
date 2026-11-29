<script lang="ts">
  import { onDestroy } from "svelte";
  import { focusOnMount } from "#lib/actions.ts";
  import { t } from "#lib/i18n/index.ts";
  import type { Session } from "#lib/session.ts";
  import { WizardState, type MissingField } from "#lib/wizard.svelte.ts";
  import ErrorAlert from "./ErrorAlert.svelte";
  import InputFolders from "./InputFolders.svelte";
  import OutputFolder from "./OutputFolder.svelte";
  import TemplateField from "./TemplateField.svelte";

  let { onCreated }: { onCreated: (session: Session) => void } = $props();

  const wizard = new WizardState();
  onDestroy(() => wizard.dispose());

  const missingKeys = {
    inputs: "wizard.missing.inputs",
    output: "wizard.missing.output",
    template: "wizard.missing.template",
  } as const satisfies Record<MissingField, string>;

  const formError = $derived(
    wizard.submitErrorField === "form" ? wizard.submitError : null,
  );

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const session = await wizard.submit();
    if (session) onCreated(session);
  }
</script>

<form class="screen" onsubmit={submit} novalidate>
  <header>
    <h1 tabindex="-1" use:focusOnMount>{t("wizard.title")}</h1>
    <p class="muted">{t("wizard.intro")}</p>
  </header>

  <InputFolders {wizard} />
  <OutputFolder {wizard} />
  <TemplateField {wizard} />

  <div class="actions">
    {#if formError}
      <ErrorAlert error={formError} title={t("wizard.failed")} />
    {/if}
    <div class="bar">
      <ul id="submit-hint" class="hints muted">
        {#each wizard.missing as field (field)}
          <li>{t(missingKeys[field])}</li>
        {/each}
      </ul>
      <button
        type="submit"
        class="primary"
        disabled={!wizard.canSubmit}
        aria-describedby="submit-hint"
      >
        {wizard.submitting ? t("wizard.submitting") : t("wizard.submit")}
      </button>
    </div>
  </div>
</form>

<style>
  header {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .actions {
    position: sticky;
    bottom: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0 -24px -40px;
    padding: 12px 24px 16px;
    border-top: 1px solid var(--border);
    background: var(--bg);
  }

  .bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
  }

  .hints {
    margin: 0;
    padding: 0;
    list-style: none;
    font-size: 0.9em;
  }

  .bar button {
    flex: none;
  }
</style>
