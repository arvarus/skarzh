<script lang="ts">
  import { tick } from "svelte";
  import { errorMessage } from "#lib/errors.ts";
  import { t } from "#lib/i18n/index.ts";
  import {
    TEMPLATE_TOKENS,
    type TemplateToken,
    type WizardState,
  } from "#lib/wizard.svelte.ts";
  import ErrorAlert from "./ErrorAlert.svelte";

  let { wizard }: { wizard: WizardState } = $props();

  let input: HTMLInputElement;

  const check = $derived(wizard.templateCheck);
  // A template error returned by `session_create` is shown here too.
  const createError = $derived(
    wizard.submitErrorField === "template" ? wizard.submitError : null,
  );
  const invalid = $derived(check.status === "invalid" || createError !== null);

  async function insert(token: TemplateToken): Promise<void> {
    const caret = wizard.insertToken(
      token,
      input.selectionStart ?? undefined,
      input.selectionEnd ?? undefined,
    );
    await tick();
    input.focus();
    input.setSelectionRange(caret, caret);
  }
</script>

<div class="field">
  <h2>
    <label for="path-template">{t("wizard.template.label")}</label>
  </h2>
  <p id="template-help" class="muted">{t("wizard.template.help")}</p>

  <input
    id="path-template"
    type="text"
    spellcheck="false"
    autocomplete="off"
    value={wizard.pathTemplate}
    aria-invalid={invalid}
    aria-describedby="template-help template-status"
    bind:this={input}
    oninput={(event) => wizard.setTemplate(event.currentTarget.value)}
  />

  <div id="template-status" class="status" aria-live="polite">
    {#if check.status === "checking"}
      <span class="muted">{t("wizard.template.checking")}</span>
    {:else if check.status === "invalid"}
      <span class="error">{errorMessage(check.error)}</span>
    {:else}
      <span class="preview">
        {t("wizard.template.preview", { path: check.preview })}
      </span>
      <span class="muted sample">{t("wizard.template.sample")}</span>
    {/if}
  </div>

  {#if createError}
    <ErrorAlert error={createError} />
  {/if}

  <ul class="tokens" aria-label={t("wizard.template.tokens")}>
    {#each TEMPLATE_TOKENS as token (token)}
      <li>
        <button
          type="button"
          class="token"
          aria-label={t("wizard.template.insertLabel", { token: `{${token}}` })}
          onclick={() => insert(token)}
        >
          {`{${token}}`}
        </button>
        <span class="muted">{t(`token.${token}`)}</span>
      </li>
    {/each}
  </ul>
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

  input {
    font-family: Consolas, "Cascadia Mono", monospace;
  }

  .status {
    display: flex;
    flex-direction: column;
    min-height: 3em;
  }

  .preview {
    font-family: Consolas, "Cascadia Mono", monospace;
    color: var(--success);
    overflow-wrap: anywhere;
  }

  .sample {
    font-size: 0.85em;
  }

  .error {
    color: var(--danger);
    font-weight: 600;
  }

  .tokens {
    list-style: none;
    margin: 4px 0 0;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
    gap: 6px 16px;
  }

  .tokens li {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 0.9em;
  }

  .token {
    flex: none;
    min-width: 9.5em;
    min-height: 28px;
    padding: 2px 10px;
    font-family: Consolas, "Cascadia Mono", monospace;
    font-size: 0.95em;
  }
</style>
