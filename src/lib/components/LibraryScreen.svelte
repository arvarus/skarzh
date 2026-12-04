<script lang="ts">
  import { onMount, tick } from "svelte";
  import { focusOnMount } from "#lib/actions.ts";
  import { t, tn } from "#lib/i18n/index.ts";
  import { LibraryView } from "#lib/library-view.svelte.ts";
  import {
    SIMILARITY_LEVELS,
    type ImageSort,
    type SimilarityLevel,
  } from "#lib/library.ts";
  import { clusterOf } from "#lib/library-messages.ts";
  import type { Session } from "#lib/session.ts";
  import ClusterActions from "./ClusterActions.svelte";
  import DeleteActions from "./DeleteActions.svelte";
  import DeleteNotice from "./DeleteNotice.svelte";
  import ErrorAlert from "./ErrorAlert.svelte";
  import IdenticalImages from "./IdenticalImages.svelte";
  import PreviewPanel from "./PreviewPanel.svelte";
  import RemovalNotice from "./RemovalNotice.svelte";
  import RemoveActions from "./RemoveActions.svelte";
  import SelectionPanel from "./SelectionPanel.svelte";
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
  let heading = $state<HTMLElement>();

  /** The keyboard goes to the grid, or to the title while there is no grid (an empty library). */
  async function focusLibrary(): Promise<void> {
    await tick();
    if (grid) grid.focus();
    else heading?.focus();
  }

  // The panel that held the Remove button is gone once the images are removed: the keyboard goes
  // back to the library. Not to Undo: a held Enter would press it at once.
  async function removeSelected(): Promise<boolean> {
    const done = await view.removeSelection();
    if (done) await focusLibrary();
    return done;
  }

  async function undoRemoval(): Promise<void> {
    if (await view.undoRemoval()) await focusLibrary();
  }

  function dismissNotice(): void {
    view.dismissRemovalNotice();
    void focusLibrary();
  }

  // Once files went to the Recycle Bin the panel is gone (or shows the images that stayed): the
  // keyboard goes back to the library. When nothing moved the selection is as it was and the
  // dialog gives the focus back to the button that opened it.
  async function deleteSelected(): Promise<boolean> {
    const moved = await view.deleteSelection();
    if (moved) await focusLibrary();
    return moved;
  }

  // From the full screen view: it moves on to the next image by itself. Only when it closed (the
  // last image, or one that could not be followed) the keyboard goes to the library.
  async function deleteViewed(id: number): Promise<boolean> {
    const moved = await view.deleteViewedImage(id);
    if (moved && !viewer.open) await focusLibrary();
    return moved;
  }

  function dismissDeleteNotice(): void {
    view.dismissDeleteNotice();
    void focusLibrary();
  }

  // The large preview follows the selected image (once its record is loaded).
  $effect(() => view.preview.follow(view.previewTarget));

  // So do the images that are byte for byte the same file (single selection only).
  $effect(() => view.identical.follow(view.identicalTarget));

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

  // Escape closes the panel (and clears the selection, whatever its size); the focus only moves
  // when it was inside it (a select or a button elsewhere keeps it). The full screen view takes
  // its own Escape: it closes alone and leaves the panel open.
  function onwindowkeydown(event: KeyboardEvent): void {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    if (viewer.open) return;
    if (!view.hasSelection) return;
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

  const sorts: ImageSort[] = ["path", "dateTaken", "similarity", "cluster"];
  const sortLabels = {
    path: "library.sort.path",
    dateTaken: "library.sort.dateTaken",
    similarity: "library.sort.similarity",
    cluster: "library.sort.cluster",
  } as const;
  const levelLabels = {
    strict: "library.similarity.strict",
    standard: "library.similarity.standard",
    wide: "library.similarity.wide",
  } as const;
  const levelHints = {
    strict: "library.similarity.strict.hint",
    standard: "library.similarity.standard.hint",
    wide: "library.similarity.wide.hint",
  } as const;

  const total = $derived(view.total);
  const ended = $derived(
    scan.kind === "finished" ||
      scan.kind === "cancelled" ||
      scan.kind === "failed",
  );
</script>

<svelte:window onkeydown={onwindowkeydown} />

<!-- What the side panels offer about clusters: the one the images are in, and making a new one. -->
{#snippet clusterActions(
  cluster: { id: number; name: string | null } | null,
  showSelect: boolean,
)}
  <ClusterActions
    {cluster}
    count={view.selection.count}
    showSelect={showSelect && view.selectionCluster === null}
    canCreate={view.selection.count > 0 && view.selectionCluster === null}
    tooLarge={view.selectionTooLargeForCluster}
    busy={view.commandBusy}
    error={view.clusterError}
    onCreate={() => view.createCluster()}
    onSelect={() =>
      cluster ? view.selectCluster(cluster.id) : Promise.resolve(false)}
    onRename={(name) =>
      cluster ? view.renameCluster(cluster.id, name) : Promise.resolve(false)}
    onDissolve={() =>
      cluster ? view.dissolveCluster(cluster.id) : Promise.resolve(false)}
    onFocusLost={() => grid?.focus()}
  />
{/snippet}

<!-- What both side panels offer for the selection: the clusters, removing it, deleting its files. -->
{#snippet selectionActions(
  cluster: { id: number; name: string | null } | null,
  showSelect: boolean,
)}
  {@render clusterActions(cluster, showSelect)}
  <RemoveActions
    count={view.selection.count}
    tooLarge={view.selectionTooLargeToRemove}
    busy={view.commandBusy}
    onRemove={removeSelected}
  />
  <DeleteActions
    count={view.selection.count}
    steps={view.deleteSteps}
    progress={view.deleteProgress}
    busy={view.commandBusy}
    onDelete={deleteSelected}
    onStop={() => view.stopDeleting()}
  />
{/snippet}

<div class="library">
  <header>
    <div class="bar">
      <h1 tabindex="-1" use:focusOnMount bind:this={heading}>
        {t("library.title")}
      </h1>
      <span class="count muted">{tn("library.count", total)}</span>
      <div class="sorting">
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
        {#if view.sort === "similarity"}
          <label class="sort">
            <span class="muted">{t("library.similarity.label")}</span>
            <select
              value={view.similarityLevel}
              aria-describedby="similarity-hint"
              title={t(levelHints[view.similarityLevel])}
              onchange={(event) =>
                view.setSimilarityLevel(
                  event.currentTarget.value as SimilarityLevel,
                )}
            >
              {#each SIMILARITY_LEVELS as level (level)}
                <option value={level}>{t(levelLabels[level])}</option>
              {/each}
            </select>
          </label>
          <span id="similarity-hint" class="visually-hidden">
            {t(levelHints[view.similarityLevel])}
          </span>
        {/if}
      </div>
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

  <RemovalNotice
    removal={view.lastRemoval}
    undone={view.lastUndo}
    failure={view.removalFailure}
    busy={view.commandBusy}
    onUndo={() => void undoRemoval()}
    onDismiss={dismissNotice}
  />

  <DeleteNotice outcome={view.deleteOutcome} onDismiss={dismissDeleteNotice} />

  {#if total > 0}
    <div class="main">
      <ThumbnailGrid
        bind:this={grid}
        count={total}
        getItem={(index) => pages.get(index)}
        onRange={(start, end) => pages.setWindow(start, end)}
        resetKey={view.generation}
        selected={view.selectedIndex}
        revealKey={view.revealKey}
        isSelected={(index) => view.isSelected(index)}
        selectedCount={view.selection.count}
        onSelect={(index) => view.select(index)}
        onToggle={(index) => view.toggle(index)}
        onExtend={(index) => view.selectRange(index)}
        onSelectAll={() => view.selectAll()}
        onOpen={(index) => viewer.openAt(index)}
      />
      {#if view.isMultiple}
        <SelectionPanel
          count={view.selection.count}
          totalBytes={view.selection.totalBytes}
          onClose={closePanel}
        >
          {@render selectionActions(view.selectionCluster, false)}
        </SelectionPanel>
      {:else if view.hasSelection}
        <PreviewPanel
          record={view.selectedRecord}
          preview={view.preview.state}
          onClose={closePanel}
          onRetry={() => view.preview.retry()}
        >
          {#if view.selectedRecord}
            <IdenticalImages identical={view.identical.state} />
            {@render selectionActions(clusterOf(view.selectedRecord), true)}
          {/if}
        </PreviewPanel>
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
    canDelete={!view.commandBusy && view.viewedImageId !== null}
    deleteOutcome={view.viewerDeleteOutcome}
    onDelete={deleteViewed}
    onDismissDelete={() => view.dismissDeleteNotice()}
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

  .sorting {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: 8px 16px;
    margin-left: auto;
  }

  .sort {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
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
