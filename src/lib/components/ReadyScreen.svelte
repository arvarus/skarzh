<script lang="ts">
  import { focusOnMount } from "$lib/actions";
  import { t } from "$lib/i18n";
  import type { Session } from "$lib/session";
  import SessionDetails from "./SessionDetails.svelte";

  let { session }: { session: Session } = $props();
</script>

<div class="screen">
  <header>
    <h1 tabindex="-1" use:focusOnMount>{t("ready.title")}</h1>
    <p class="muted">{t("ready.intro")}</p>
  </header>

  <SessionDetails
    inputFolders={session.config.inputFolders}
    outputFolder={session.config.outputFolder}
    pathTemplate={session.config.pathTemplate}
    createdAt={session.createdAt}
  />

  <p class="muted">{t("ready.restartHint")}</p>
</div>

<style>
  header {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
</style>
