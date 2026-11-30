<script lang="ts">
  import { onMount } from "svelte";
  import { focusOnMount } from "#lib/actions.ts";
  import { t, tn } from "#lib/i18n/index.ts";
  import { LibraryView } from "#lib/library-view.svelte.ts";
  import type { ImageSort } from "#lib/library.ts";
  import type { Session } from "#lib/session.ts";
  import ErrorAlert from "./ErrorAlert.svelte";
  import PreviewPanel from "./PreviewPanel.svelte";
  import ScanHeader from "./ScanHeader.svelte";
  import SessionDetails from "./SessionDetails.svelte";
  import ThumbnailGrid from "./ThumbnailGrid.svelte";
  import ViewerDialog from "./ViewerDialog.svelte";

  let { session }: { session: Session } = $props();

  const view = new LibraryView();
  const scan = view.scan;
  const pages = view.pages;
  const viewer = view.viewer;

  let grid = $state<ThumbnailGrid>();

  // The large preview follows the selected image (once its record is loaded).
  $effect(() => view.preview.follow(view.previewTarget));

  // The neighbours of the image in the full screen view are preloaded (the viewer decides which).
  $effect(() => viewer.syncPreload());

  // However the full screen view ends (button, Escape, a library that shrank), the keyboard goes
  // back to the grid, on the image the view stopped on.
  let viewerWasOpen = false;
  $effect(() => {
    const open = viewer.open;
    if (viewerWasOpen && !open) grid?.focus();
    viewerWasOpen = open;
  });

  /** Closes the side panel and gives the keyboard back to the grid. */
  function closePanel(): void {
    grid?.focus();
    view.clearSelection();
  }

  // Escape closes the panel; the focus only moves when it was inside it (a select or a button
  // elsewhere keeps it). The full screen view takes its own Escape: it closes alone and leaves
  // the panel open.
  function onwindowkeydown(event: KeyboardEvent): void {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    if (viewer.open) return;
    if (view.selectedIndex === null) return;
    if (panelHasFocus()) closePanel();
    else view.clearSelection();
  }

  function panelHasFocus(): boolean {
    return document.activeElement?.closest("[data-side-panel]") != null;
  }

  onMount(() => {
    void view.open();
    return () => view.destroy();
  });

  const sorts: ImageSort[] = ["path", "dateTaken"];
  const sortLabels = {
    path: "library.sort.path",
    dateTaken: "library.sort.dateTaken",
  } as const;

  const total = $derived(view.total);
  const ended = $derived(
    scan.kind === "finished" ||
      scan.kind === "cancelled" ||
      scan.kind === "failed",
  );
</script>

<svelte:window onkeydown={onwindowkeydown} />

<div class="library">
  <header>
    <div class="bar">
      <h1 tabindex="-1" use:focusOnMount>{t("library.title")}</h1>
      <span class="count muted">{tn("library.count", total)}</span>
      <label class="sort">
        <span class="muted">{t("library.sort.label")}</span>
        <select
          value={view.sort}
          onchange={(event) =>
            view.setSort(event.currentTarget.value as ImageSort)}
        >
          {#each sorts as sort (sort)}
            <option value={sort}>{t(sortLabels[sort])}</option>
          {/each}
        </select>
      </label>
    </div>

    <ScanHeader
      {scan}
      onCancel={() => void scan.cancel()}
      onRetry={() => void scan.start()}
      onScanAgain={() => void scan.start()}
    />

    {#if view.statsError}
      <ErrorAlert error={view.statsError} title={t("library.statsError")} />
    {/if}
    {#if pages.loadError}
      <div class="load-error">
        <ErrorAlert error={pages.loadError} title={t("library.pagesError")} />
        <button type="button" onclick={() => pages.retry()}>
          {t("common.retry")}
        </button>
      </div>
    {/if}

    <details class="session">
      <summary>{t("library.session.details")}</summary>
      <SessionDetails
        inputFolders={session.config.inputFolders}
        outputFolder={session.config.outputFolder}
        pathTemplate={session.config.pathTemplate}
        createdAt={session.createdAt}
      />
      <p class="muted">{t("library.session.restartHint")}</p>
    </details>
  </header>

  {#if total > 0}
    <div class="main">
      <ThumbnailGrid
        bind:this={grid}
        count={total}
        getItem={(index) => pages.get(index)}
        onRange={(start, end) => pages.setWindow(start, end)}
        resetKey={view.generation}
        selected={view.selectedIndex}
        onSelect={(index) => view.select(index)}
        onOpen={(index) => viewer.openAt(index)}
      />
      {#if view.selectedIndex !== null}
        <PreviewPanel
          record={view.selectedRecord}
          preview={view.preview.state}
          onClose={closePanel}
          onRetry={() => view.preview.retry()}
        />
      {/if}
    </div>
  {:else if ended && scan.kind !== "failed"}
    <div class="empty" role="status">
      <h2>{t("library.empty.title")}</h2>
      <p class="muted">{t("library.empty.hint")}</p>
    </div>
  {:else if scan.kind === "failed"}
    <div class="empty"><p class="muted">{t("library.empty.failed")}</p></div>
  {:else}
    <div class="empty"><p class="muted">{t("library.empty.loading")}</p></div>
  {/if}
</div>

{#if viewer.open}
  <ViewerDialog
    record={view.selectedRecord}
    preview={view.preview.state}
    position={viewer.position}
    total={viewer.total}
    hasPrevious={viewer.hasPrevious}
    hasNext={viewer.hasNext}
    onPrevious={() => viewer.previous()}
    onNext={() => viewer.next()}
    onClose={() => viewer.close()}
    onRetry={() => view.preview.retry()}
  />
{/if}

<style>
  .library {
    display: flex;
    flex-direction: column;
    height: 100vh;
    height: 100dvh;
  }

  header {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px 16px;
    border-bottom: 1px solid var(--border);
    background: var(--surface);
    max-height: 50vh;
    overflow-y: auto;
  }

  .bar {
    display: flex;
    align-items: baseline;
    gap: 12px;
  }

  h1 {
    font-size: 1.25rem;
  }

  .sort {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-left: auto;
  }

  select {
    min-height: 32px;
    padding: 4px 8px;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    font: inherit;
    color: inherit;
  }

  .load-error {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  .load-error :global(.alert) {
    flex: 1;
  }

  .session summary {
    cursor: pointer;
  }

  .session :global(.details) {
    margin: 8px 0;
  }

  .main {
    flex: 1;
    min-height: 0;
    display: flex;
  }

  .empty {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 24px;
    text-align: center;
  }

  .empty p {
    max-width: 52ch;
  }
</style>
