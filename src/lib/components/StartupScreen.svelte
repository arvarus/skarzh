<script lang="ts">
  import { focusOnMount } from "#lib/actions.ts";
  import { t } from "#lib/i18n/index.ts";
  import type { AppError, SessionSummary } from "#lib/session.ts";
  import ErrorAlert from "./ErrorAlert.svelte";
  import SessionDetails from "./SessionDetails.svelte";

  let {
    summary,
    pathTemplate,
    resuming,
    resumeError,
    onResume,
    onNewSession,
  }: {
    summary: SessionSummary;
    pathTemplate: string;
    resuming: boolean;
    resumeError: AppError | null;
    onResume: () => void;
    onNewSession: () => void;
  } = $props();
</script>

<div class="screen">
  <header>
    <h1 tabindex="-1" use:focusOnMount>{t("startup.title")}</h1>
    <p class="muted">{t("startup.intro")}</p>
  </header>

  <SessionDetails
    inputFolders={summary.inputFolders}
    outputFolder={summary.outputFolder}
    {pathTemplate}
    createdAt={summary.createdAt}
  />

  {#if resumeError}
    <ErrorAlert error={resumeError} title={t("startup.continue.failed")} />
  {/if}

  <div class="choices">
    <section class="card">
      <h2>{t("startup.continue.title")}</h2>
      <p class="muted">{t("startup.continue.description")}</p>
      <button
        type="button"
        class="primary"
        disabled={resuming}
        onclick={onResume}
      >
        {resuming
          ? t("startup.continue.pending")
          : t("startup.continue.button")}
      </button>
    </section>

    <section class="card">
      <h2>{t("startup.new.title")}</h2>
      <p class="muted">{t("startup.new.description")}</p>
      <button type="button" disabled={resuming} onclick={onNewSession}>
        {t("startup.new.button")}
      </button>
    </section>
  </div>
</div>

<style>
  header {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .choices {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
    gap: var(--gap);
  }

  section {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 10px;
  }

  section button {
    margin-top: auto;
  }
</style>
