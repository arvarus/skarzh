<script lang="ts">
  import { focusOnMount } from "#lib/actions.ts";
  import { errorMessage } from "#lib/errors.ts";
  import { t } from "#lib/i18n/index.ts";
  import type { AppError } from "#lib/session.ts";

  let { reason, onNewSession }: { reason: AppError; onNewSession: () => void } =
    $props();
</script>

<div class="screen">
  <h1 tabindex="-1" use:focusOnMount>{t("unreadable.title")}</h1>
  <div class="card" role="alert">
    <p>{t("unreadable.body")}</p>
    <p class="muted reason">
      {t("unreadable.reason", { reason: errorMessage(reason) })}
    </p>
  </div>
  <div>
    <button type="button" class="primary" onclick={onNewSession}>
      {t("startup.new.button")}
    </button>
  </div>
</div>

<style>
  .card {
    display: flex;
    flex-direction: column;
    gap: 8px;
    border-left: 4px solid var(--danger);
  }
</style>
