<script lang="ts">
  import { errorMessage } from "#lib/errors.ts";
  import type { AppError } from "#lib/session.ts";

  let { error, title, id }: { error: AppError; title?: string; id?: string } =
    $props();
</script>

<div class="alert" role="alert" {id}>
  {#if title}<strong>{title}</strong>{/if}
  <span>{errorMessage(error)}</span>
</div>

<style>
  .alert {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 10px 12px;
    border: 1px solid var(--danger);
    border-left-width: 4px;
    border-radius: var(--radius);
    background: var(--danger-bg);
    color: var(--text);
  }

  strong {
    color: var(--danger);
  }
</style>
