<script lang="ts">
  import { onMount, tick } from "svelte";
  import { focusOnMount } from "#lib/actions.ts";
  import {
    DISPLAY_MODES,
    rememberDisplayMode,
    rememberedDisplayMode,
  } from "#lib/display-mode.ts";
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
  import FilterBar from "./FilterBar.svelte";
  import Filmstrip from "./Filmstrip.svelte";
  import IdenticalImages from "./IdenticalImages.svelte";
  import ImageStage from "./ImageStage.svelte";
  import PreviewPanel from "./PreviewPanel.svelte";
  import RemovalNotice from "./RemovalNotice.svelte";
  import RemoveActions from "./RemoveActions.svelte";
  import SelectionPanel from "./SelectionPanel.svelte";
  import ScanHeader from "./ScanHeader.svelte";
  import SessionDetails from "./SessionDetails.svelte";
  import ThumbnailGrid from "./ThumbnailGrid.svelte";
  import TransferActions from "./TransferActions.svelte";
  import TransferNotice from "./TransferNotice.svelte";
  import ViewerDialog from "./ViewerDialog.svelte";

  let { session }: { session: Session } = $props();

  // The mode chosen last stays for the run of the application (in memory only).
  const view = new LibraryView({
    displayMode: rememberedDisplayMode(),
    onDisplayModeChange: rememberDisplayMode,
  });
  const scan = view.scan;
  const pages = view.pages;
  const viewer = view.viewer;

  let grid = $state<ThumbnailGrid | null>();
  let filmstrip = $state<Filmstrip | null>();
  let heading = $state<HTMLElement>();
  let filterBar = $state<FilterBar | null>();
  /** Whether the fields of the filter bar are shown (the screen's own state, not the filter's). */
  let filterExpanded = $state(false);
  let imageDisplay = $state<HTMLElement>();

  /** Gives the keyboard to the images: the grid, or the strip in the image display. */
  function focusImages(): void {
    if (view.displayMode === "image") filmstrip?.focus();
    else grid?.focus();
  }

  /** The keyboard goes to the images, or to the title while there are none (an empty library). */
  async function focusLibrary(): Promise<void> {
    await tick();
    if (grid || filmstrip) focusImages();
    else heading?.focus();
  }

  // The panel that held the Remove button is gone once the images are removed: the keyboard goes
  // back to the library. Not to Undo: a held Enter would press it at once.
  async function removeSelected(): Promise<boolean> {
    const done = await view.removeSelection();
    if (done) {
      await focusLibrary();
      focusImagesAfterQuestion();
    }
    return done;
  }

  // In the image display the panel stays after a removal or a move to the Recycle Bin (it shows the
  // next image), so the button that opened the question still exists and the question gives the
  // focus back to it once it closes, after the code above ran: the keyboard goes to the strip then.
  function focusImagesAfterQuestion(): void {
    if (view.displayMode === "image") setTimeout(focusImages, 0);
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
    if (moved) {
      await focusLibrary();
      focusImagesAfterQuestion();
    }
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

  // A copy leaves the panel as it is (the dialog gives the focus back to the button that opened
  // it). A move that took images out of the library is like a deletion: the panel is gone (or
  // shows the next image), the keyboard goes back to the library, never to a button.
  async function sendSelected(): Promise<boolean> {
    const left = await view.transferSelection();
    if (left) {
      await focusLibrary();
      focusImagesAfterQuestion();
    }
    return left;
  }

  function dismissTransferNotice(): void {
    view.dismissTransferNotice();
    void focusLibrary();
  }

  // The large preview follows the selected image (once its record is loaded).
  $effect(() => view.preview.follow(view.previewTarget));

  // So do the images that are byte for byte the same file (single selection only).
  $effect(() => view.identical.follow(view.identicalTarget));

  // The neighbours of the image in the full screen view are preloaded (the viewer decides which).
  $effect(() => viewer.syncPreload());

  // The image display always shows an image while the library has some.
  $effect(() => view.ensureImageSelected());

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
    if (event.defaultPrevented) return;
    // The filter bar is typed in: its keys (Escape included) are its own, never the library's.
    if (
      event.target instanceof Element &&
      event.target.closest("[data-filter-bar]")
    ) {
      return;
    }
    if (view.displayMode === "image") {
      stepFromImage(event);
      return;
    }
    if (event.key !== "Escape") return;
    if (viewer.open) return;
    if (!view.hasSelection) return;
    if (panelHasFocus()) closePanel();
    else view.clearSelection();
  }

  // In the image display Left and Right change the image from anywhere in the display (the large
  // image, its buttons), not from the panel (fields, buttons of the actions), the header or an open
  // dialog. The strip handles its own keys and cancels them, so they are not seen here. Escape
  // does nothing there: the display always has an image, there is no panel to close.
  function stepFromImage(event: KeyboardEvent): void {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
      return;
    if (!(event.target instanceof Element)) return;
    const target = event.target;
    const inDisplay =
      target === document.body || imageDisplay?.contains(target) === true;
    if (!inDisplay || target.closest("[data-side-panel], dialog") !== null) {
      return;
    }
    event.preventDefault();
    view.stepImage(event.key === "ArrowLeft" ? -1 : 1);
  }

  const modeLabels = {
    grid: "library.display.grid",
    image: "library.display.image",
  } as const;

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

  /** The filter bar is there while the library has images, or while a filter is to be cleared. */
  const showFilterBar = $derived(
    view.libraryTotal > 0 || view.filterActive || view.filterForm.dirty,
  );

  /** What the live region says of the count: only a value that settled, once a filter was used. */
  const countAnnouncement = $derived.by(() => {
    const counts = view.settledCounts;
    if (!view.filterUsed || counts === null) return "";
    if (!counts.filtered) {
      return tn("library.filter.announce.all", counts.libraryTotal);
    }
    if (counts.total === 0) return t("library.filter.announce.none");
    return tn("library.filter.announce.some", counts.total, {
      libraryTotal: counts.libraryTotal,
    });
  });

  // "Clear filters" of the no-match message: the button goes with the message, the keyboard goes
  // to the bar (the filter bar does the same for its own button).
  async function clearFilterFromMessage(): Promise<void> {
    view.clearFilter();
    await tick();
    filterBar?.focus();
  }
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
    onFocusLost={focusImages}
  />
{/snippet}

<!-- What both side panels offer for the selection: the clusters, removing it, deleting its files,
     sending them to the destination. -->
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
  <TransferActions
    count={view.selection.count}
    steps={view.transferSteps}
    operation={view.transferOperation}
    plan={view.transferPlan}
    choices={view.transferChoices}
    actionable={view.transferActionable}
    progress={view.transferProgress}
    busy={view.commandBusy}
    onOperation={(operation) => view.setTransferOperation(operation)}
    onPlan={() => view.planTransfer()}
    onDiscardPlan={() => view.discardTransferPlan()}
    onChoose={(id, choice) => view.setTransferChoice(id, choice)}
    onChooseAll={(choice) => view.setAllTransferChoices(choice)}
    onSend={sendSelected}
    onStop={() => view.stopTransfer()}
  />
{/snippet}

<div class="library">
  <header>
    <div class="bar">
      <h1 tabindex="-1" use:focusOnMount bind:this={heading}>
        {t("library.title")}
      </h1>
      <span class="count muted">
        {#if view.filterActive}
          {tn("library.count.filtered", total, {
            libraryTotal: view.libraryTotal,
          })}
        {:else}
          {tn("library.count", total)}
        {/if}
      </span>
      <div class="visually-hidden" role="status" aria-live="polite">
        {countAnnouncement}
      </div>
      <div class="sorting">
        <div class="modes" role="group" aria-label={t("library.display.label")}>
          {#each DISPLAY_MODES as mode (mode)}
            <button
              type="button"
              class="mode"
              aria-pressed={view.displayMode === mode}
              onclick={() => view.setDisplayMode(mode)}
            >
              {t(modeLabels[mode])}
            </button>
          {/each}
        </div>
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

    {#if showFilterBar}
      <FilterBar
        bind:this={filterBar}
        bind:expanded={filterExpanded}
        form={view.filterForm}
        extensions={view.extensions}
        extensionsFailed={view.extensionsError !== null}
        criteria={view.filterCriteria}
        canClear={view.filterActive || view.filterForm.dirty}
        onClear={() => view.clearFilter()}
      />
    {/if}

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

  <TransferNotice
    outcome={view.transferOutcome}
    onDismiss={dismissTransferNotice}
  />

  {#if total > 0 && view.displayMode === "image"}
    <div class="main" bind:this={imageDisplay}>
      <div class="center">
        <ImageStage
          record={view.selectedRecord}
          preview={view.preview.state}
          position={view.selectedIndex === null ? 0 : view.selectedIndex + 1}
          {total}
          hasPrevious={view.hasPreviousImage}
          hasNext={view.hasNextImage}
          onPrevious={() => view.stepImage(-1)}
          onNext={() => view.stepImage(1)}
          onRetry={() => view.preview.retry()}
        />
        <Filmstrip
          bind:this={filmstrip}
          count={total}
          getItem={(index) => pages.get(index)}
          onRange={(start, end) => pages.setWindow(start, end)}
          resetKey={view.generation}
          selected={view.selectedIndex}
          revealKey={view.revealKey}
          onSelect={(index) => view.select(index)}
        />
      </div>
      <PreviewPanel
        record={view.selectedRecord}
        preview={view.preview.state}
        showPreview={false}
      >
        {#if view.selectedRecord}
          <IdenticalImages identical={view.identical.state} />
          {@render selectionActions(clusterOf(view.selectedRecord), false)}
        {/if}
      </PreviewPanel>
    </div>
  {:else if total > 0}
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
  {:else if view.noMatch}
    <div class="empty">
      <h2>{t("library.filter.empty.title")}</h2>
      <p class="muted">{t("library.filter.empty.hint")}</p>
      <button type="button" onclick={() => void clearFilterFromMessage()}>
        {t("library.filter.clear")}
      </button>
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

  .modes {
    display: flex;
  }

  .mode {
    min-height: 32px;
    padding: 4px 12px;
    border-radius: 0;
  }

  .mode:first-child {
    border-radius: var(--radius) 0 0 var(--radius);
  }

  .mode:last-child {
    margin-left: -1px;
    border-radius: 0 var(--radius) var(--radius) 0;
  }

  .mode[aria-pressed="true"] {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-text);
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

  .center {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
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
