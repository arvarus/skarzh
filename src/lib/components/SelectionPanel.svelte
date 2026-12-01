<script lang="ts">
  import type { Snippet } from "svelte";
  import { t, tn } from "#lib/i18n/index.ts";
  import { formatBytes } from "#lib/format.ts";

  let {
    count,
    totalBytes,
    onClose,
    children,
  }: {
    /** Number of selected images. */
    count: number;
    /** Sum of their sizes, in bytes. */
    totalBytes: number;
    onClose: () => void;
    /** What goes under the summary (the cluster actions). */
    children?: Snippet;
  } = $props();
</script>

<aside class="panel" data-side-panel aria-label={t("selection.panelLabel")}>
  <header>
    <h2 tabindex="-1">{tn("selection.count", count)}</h2>
    <button
      type="button"
      class="close"
      aria-label={t("selection.clear")}
      title={t("selection.clear")}
      onclick={onClose}
    >
      <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
        <path
          d="M6 6l12 12M18 6L6 18"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
        />
      </svg>
    </button>
  </header>

  <p class="total">
    {t("selection.totalSize", { size: formatBytes(totalBytes) })}
  </p>
  <p class="muted hint">{t("selection.hint")}</p>

  {@render children?.()}
</aside>

<style>
  .panel {
    flex: none;
    display: flex;
    flex-direction: column;
    gap: 10px;
    width: min(380px, 45%);
    min-height: 0;
    padding: 12px 16px;
    overflow-y: auto;
    border-left: 1px solid var(--border);
    background: var(--surface);
  }

  header {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  h2 {
    flex: 1;
    min-width: 0;
    font-size: 1.05rem;
  }

  .close {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    min-height: 32px;
    padding: 0;
  }

  p {
    margin: 0;
  }

  .hint {
    font-size: 0.85rem;
  }
</style>
