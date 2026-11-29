<script lang="ts">
  import { focusOnMount } from "#lib/actions.ts";
  import { t } from "#lib/i18n/index.ts";
  import type { AppError } from "#lib/session.ts";
  import ErrorAlert from "./ErrorAlert.svelte";

  let { error, onRetry }: { error: AppError; onRetry: () => void } = $props();
</script>

<div class="screen">
  <h1 tabindex="-1" use:focusOnMount>{t("statusError.title")}</h1>
  <ErrorAlert {error} />
  <p class="muted">{t("statusError.hint")}</p>
  <div>
    <button type="button" class="primary" onclick={onRetry}>
      {t("common.retry")}
    </button>
  </div>
</div>
