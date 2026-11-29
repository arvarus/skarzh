<script lang="ts">
  import { formatDateTime, t, tn } from "#lib/i18n/index.ts";

  let {
    inputFolders,
    outputFolder,
    pathTemplate,
    createdAt,
  }: {
    inputFolders: string[];
    outputFolder: string;
    pathTemplate: string;
    createdAt: string;
  } = $props();
</script>

<dl class="card details">
  <dt>{tn("summary.inputFolders", inputFolders.length)}</dt>
  <dd>
    <ul>
      {#each inputFolders as folder (folder)}
        <li class="path">{folder}</li>
      {/each}
    </ul>
  </dd>

  <dt>{t("summary.outputFolder")}</dt>
  <dd class="path">{outputFolder}</dd>

  <dt>{t("summary.pathTemplate")}</dt>
  <dd class="path">{pathTemplate}</dd>

  <dt>{t("summary.createdAt")}</dt>
  <dd>{formatDateTime(createdAt)}</dd>
</dl>

<style>
  .details {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: 8px 16px;
    margin: 0;
  }

  dt {
    font-weight: 600;
    color: var(--text-muted);
  }

  dd {
    margin: 0;
    min-width: 0;
  }

  ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .path {
    font-family: Consolas, "Cascadia Mono", monospace;
    font-size: 0.9em;
    overflow-wrap: anywhere;
  }
</style>
