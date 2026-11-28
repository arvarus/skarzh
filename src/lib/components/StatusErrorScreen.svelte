<script lang="ts">
  import { focusOnMount } from "$lib/actions";
  import { t } from "$lib/i18n";
  import type { AppError } from "$lib/session";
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
