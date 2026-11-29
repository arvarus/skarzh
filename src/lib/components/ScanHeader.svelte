<script lang="ts">
  import { t, tn } from "#lib/i18n/index.ts";
  import { scanWarningKey } from "#lib/library-messages.ts";
  import type { ScanView } from "#lib/scan-state.svelte.ts";
  import ErrorAlert from "./ErrorAlert.svelte";

  let {
    scan,
    onCancel,
    onRetry,
    onScanAgain,
  }: {
    scan: ScanView;
    onCancel: () => void;
    onRetry: () => void;
    onScanAgain: () => void;
  } = $props();

  const running = $derived(scan.kind === "starting" || scan.kind === "running");
  const progress = $derived(scan.progress);
  const indexing = $derived(progress?.phase === "indexing");
  /** Known total: a determinate bar; otherwise the bar is indeterminate. */
  const determinate = $derived(
    indexing && progress !== null && progress.total !== null,
  );

  const label = $derived.by(() => {
    switch (scan.kind) {
      case "loading":
      case "idle":
        return t("scan.checking");
      case "starting":
        return t("scan.starting");
      case "running":
        if (scan.cancelling) return t("scan.running.cancelling");
        return indexing
          ? t("scan.running.indexing")
          : t("scan.running.scanning");
      case "finished":
        return t("scan.finished");
      case "cancelled":
        return t("scan.cancelled");
      case "failed":
        return t("scan.failed");
    }
  });

  const numbers = $derived.by(() => {
    if (progress === null) return "";
    if (indexing && progress.total !== null) {
      return t("scan.progress.done", {
        done: progress.done,
        total: progress.total,
      });
    }
    return tn("scan.progress.found", progress.done);
  });

  const summary = $derived(scan.summary);
</script>

<section
  class="scan"
  data-state={scan.kind}
  aria-label={t("scan.progress.label")}
>
  <div class="line">
    <p class="label" role="status">{label}</p>
    {#if scan.kind === "running" || scan.kind === "starting"}
      <button
        type="button"
        onclick={onCancel}
        disabled={scan.kind === "starting" || scan.cancelling}
      >
        {scan.cancelling ? t("scan.cancelling") : t("scan.cancel")}
      </button>
    {:else if scan.kind === "failed"}
      <button type="button" class="primary" onclick={onRetry}>
        {t("common.retry")}
      </button>
    {:else if scan.kind !== "loading"}
      <button type="button" onclick={onScanAgain}>{t("scan.again")}</button>
    {/if}
  </div>

  {#if running}
    <div class="progress">
      {#if determinate && progress !== null}
        <progress
          aria-label={t("scan.progress.label")}
          max={progress.total ?? 1}
          value={progress.done}
        ></progress>
      {:else}
        <progress aria-label={t("scan.progress.label")}></progress>
      {/if}
      <span class="numbers" aria-hidden="true">{numbers}</span>
    </div>
  {/if}

  {#if summary && (scan.kind === "finished" || scan.kind === "cancelled")}
    <ul class="summary">
      <li>{tn("scan.summary.found", summary.found)}</li>
      <li>{tn("scan.summary.new", summary.new)}</li>
      {#if summary.failed > 0}
        <li class="problem">{tn("scan.summary.failed", summary.failed)}</li>
      {/if}
      {#if summary.removed > 0}
        <li>{tn("scan.summary.removed", summary.removed)}</li>
      {/if}
      {#if scan.kind === "cancelled"}
        <li>{t("scan.cancelled.hint")}</li>
      {/if}
    </ul>
  {/if}

  {#if scan.kind === "failed" && scan.error}
    <ErrorAlert error={scan.error} />
  {/if}
  {#if scan.actionError}
    <ErrorAlert error={scan.actionError} title={t("scan.cancelFailed")} />
  {/if}

  {#if scan.warnings.length > 0}
    <details class="warnings">
      <summary>{tn("scan.warnings", scan.warnings.length)}</summary>
      <ul>
        {#each scan.warnings as warning, i (i)}
          <li>
            <span class="path">{warning.path}</span>
            <span class="muted">{t(scanWarningKey(warning))}</span>
          </li>
        {/each}
      </ul>
    </details>
  {/if}
</section>

<style>
  .scan {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .line {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  .label {
    font-weight: 600;
  }

  [data-state="failed"] .label {
    color: var(--danger);
  }

  .progress {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  progress {
    flex: 1;
    height: 8px;
    accent-color: var(--accent);
  }

  .numbers {
    min-width: 7ch;
    text-align: right;
    font-variant-numeric: tabular-nums;
    color: var(--text-muted);
  }

  .summary {
    display: flex;
    flex-wrap: wrap;
    gap: 2px 16px;
    margin: 0;
    padding: 0;
    list-style: none;
    color: var(--text-muted);
  }

  .problem {
    color: var(--danger);
  }

  .warnings ul {
    margin: 6px 0 0;
    padding: 0;
    list-style: none;
    max-height: 30vh;
    overflow-y: auto;
  }

  .warnings li {
    display: flex;
    flex-direction: column;
    padding: 4px 0;
  }

  .path {
    font-family: Consolas, "Cascadia Mono", monospace;
    font-size: 0.9em;
    overflow-wrap: anywhere;
  }

  summary {
    cursor: pointer;
  }
</style>
