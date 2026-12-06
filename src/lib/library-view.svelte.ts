import { untrack } from "svelte";
import { DEFAULT_DISPLAY_MODE, type DisplayMode } from "./display-mode";
import { ImagePages, type ImagePagesOptions } from "./image-pages.svelte";
import {
  IdenticalImages,
  type IdenticalImagesOptions,
} from "./identical-images.svelte";
import { ImagePreview, type ImagePreviewOptions } from "./image-preview.svelte";
import { ImageSelection, type SelectedImages } from "./image-selection.svelte";
import { ImageViewer, type ImageViewerOptions } from "./image-viewer.svelte";
import { countCriteria, FilterForm } from "./library-filter.svelte";
import {
  createCluster,
  DEFAULT_SIMILARITY_LEVEL,
  deleteImages,
  dissolveCluster,
  getClusterMembers,
  getImage,
  getImagePosition,
  getLibraryStats,
  getTransferPlan,
  isEmptyFilter,
  listExtensions,
  listImageIds,
  MAX_CLUSTER_IMAGES,
  MAX_DELETED_IMAGES,
  MAX_IDS_PAGE,
  MAX_REMOVED_IMAGES,
  MAX_TRANSFERRED_IMAGES,
  removeImages,
  renameCluster,
  normaliseFilter,
  restoreRemoval,
  sameFilter,
  SIMILARITY_DISTANCES,
  SIMILARITY_LEVELS,
  transferImages,
  type Cluster,
  type ClusterMembers,
  type ConflictChoice,
  type DeleteResult,
  type ExtensionCount,
  type ImageFilter,
  type ImageRecord,
  type ImageRef,
  type ImageSort,
  type LibraryStats,
  type SimilarityLevel,
  type TransferOperation,
  type TransferResult,
} from "./library";
import { ScanState } from "./scan-state.svelte";
import { toAppError, type AppError } from "./session";
import { throttle } from "./throttle";
import {
  actionableCount,
  addPlanned,
  allChoices,
  countCode,
  defaultChoices,
  emptySummary,
  sendList,
  withChoice,
  type TransferChoices,
  type TransferOutcome,
  type TransferPlan,
} from "./transfer";

/** How often the number of images is read while a scan runs. */
export const STATS_REFRESH_MS = 1000;

/**
 * The longest range of images that `selectRange` takes from loaded records when it can; a longer
 * one is read from the backend (which does not need the pages).
 */
export const MAX_LOCAL_RANGE = 1000;

/**
 * What the last move to the Recycle Bin did (`LibraryView.deleteOutcome`), until it is dismissed
 * or another one replaces it.
 */
export interface DeleteOutcome {
  /** How many images were asked about. */
  requested: number;
  /** How many files went to the Recycle Bin (and so left the library). */
  moved: number;
  /** The images left untouched, counted by reason, in the order the reasons first came. */
  failed: { code: string; count: number }[];
  /** The failure of a call that ended the run (no image of that call was touched), if any. */
  error: AppError | null;
  /** The run was stopped by the user between two calls. */
  stopped: boolean;
  /** How many images were never tried because the run ended early (an error or a stop). */
  notTried: number;
}

/** Whether a deletion left something to explain: images that could not be moved, or a failed call. */
export function deleteOutcomeHasProblem(
  outcome: DeleteOutcome | null,
): outcome is DeleteOutcome {
  return (
    outcome !== null && (outcome.failed.length > 0 || outcome.error !== null)
  );
}

/** The image the full screen view moves on to when the one shown goes to the Recycle Bin. */
interface ViewedNeighbour {
  /** Its position in the order once the shown image is gone. */
  position: number;
  record: ImageRecord;
}

/** How many times a read of a range of ids is repeated when its answer does not hold. */
const MAX_READ_ATTEMPTS = 3;

/** The answer of a read of a range of the order: the images, or why they cannot be trusted. */
type RangeRead =
  | { status: "ok"; images: ImageRef[] }
  // The selection changed (or the screen went away) while the ids were being read.
  | { status: "stale" }
  // Incomplete, shifted or from another state of the library: must not be applied.
  | { status: "unreliable" };

export interface LibraryViewOptions {
  pages?: ImagePagesOptions;
  preview?: ImagePreviewOptions;
  identical?: IdenticalImagesOptions;
  viewer?: ImageViewerOptions;
  /** Minimum time between two readings of the number of images while a scan runs. */
  statsRefreshMs?: number;
  /** The pause after the last keystroke of a filter text field before it is applied. */
  filterDebounceMs?: number;
  /** How the screen starts: the grid unless told otherwise. */
  displayMode?: DisplayMode;
  /** Called with the new mode whenever `setDisplayMode` changes it (to remember it). */
  onDisplayModeChange?: (mode: DisplayMode) => void;
}

/**
 * Whether the answer of `cluster_members` can be made the selection: it is the cluster asked for,
 * it has images, as many as it says, and none comes twice.
 */
function isCompleteCluster(id: number, found: ClusterMembers): boolean {
  const { cluster, images } = found;
  if (cluster.id !== id || images.length === 0) return false;
  if (images.length !== cluster.size) return false;
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local, not state
  const seen = new Set<number>();
  for (const image of images) {
    if (!Number.isSafeInteger(image.id) || seen.has(image.id)) return false;
    seen.add(image.id);
  }
  return true;
}

/** Whether two lists of extensions are the same (so an unchanged answer redraws nothing). */
function sameExtensions(
  a: readonly ExtensionCount[],
  b: readonly ExtensionCount[],
): boolean {
  return (
    a.length === b.length &&
    a.every(
      (one, i) =>
        one.extension === b[i]!.extension && one.count === b[i]!.count,
    )
  );
}

/** What a selection keeps of an image. */
function refOf(record: ImageRecord): ImageRef {
  return { id: record.id, size: record.size };
}

/**
 * What the library screen shows: the scan, the number of images and the grid's records. It wires
 * them together: the number of images is read when the screen opens, while the scan runs (at most
 * once per `statsRefreshMs`) and when it ends; every reading that finds a different number, and
 * the end of the scan, make the loaded pages refresh, so the grid grows with the index without
 * flashing the cells it already shows.
 *
 * It also holds the selection: the **image** the side panel shows (`select`, `clearSelection`),
 * its record, its position in the sorted list, and the large preview of that image (`preview`,
 * which the screen keeps pointed at `previewTarget`). The selection is the image, not a place of
 * the grid: `select(index)` takes the image that is there, and from then on the selection is
 * that image's id plus its last known record and position. While a scan inserts or reorders
 * images (every refresh of the pages), the panel and the viewer keep showing the same image, and
 * its position (`selectedIndex`) is found again: in a loaded page that is up to date
 * (`ImagePages.locate`; an outdated page only says where the image was), otherwise with
 * `library_position`, asked (one request at a time, once the pages caught up) after a refresh
 * that invalidated the pages. An image the library no longer has (`library_position` finds nothing and
 * `library_get` confirms it) drops the selection. Otherwise only the sort, the similarity level
 * (under the `similarity` sort) and a library that shrinks under a selection not yet tied to an
 * image drop it. An image selected before its page was loaded stays a position until the page
 * is there; it is tied to its image at the next refresh at the latest.
 *
 * **Several images** can be selected (`selection`: the set of their ids, their number and total
 * size). `select` is a plain selection (one image), `toggle` adds or removes one, `selectRange`
 * selects everything between the focused image (the anchor: the one of the last `select` or
 * `toggle`) and another one in the current order, `selectAll` the whole library. The ids of a
 * range come from the backend (`library_ids`), so none of them needs a loaded page. The set is
 * made of ids, so it follows the images when the order changes; after a refresh that may have
 * removed images (the end of a scan, a library that shrinks) the ids the library no longer has
 * leave it (checked only for two images or more; a single image is dropped by the lookup of its
 * position). An answer of the backend that is incomplete or shifted never replaces the selection.
 * With one image selected everything above applies as it always did; with two or more
 * the side panel shows a summary and no preview is asked for (`previewTarget` is `null`). The
 * focused image (`selectedIndex`, `selectedRecord`) is then the anchor of the ranges and what the
 * keyboard cursor sits on: it may be outside the set (it was removed with Ctrl+click) or missing
 * (it vanished); the set is the selection.
 *
 * `revealKey` changes whenever the focus is moved by an action (a click, a key, the viewer
 * moving on), never by a refresh that only moves the focused image, nor by a range that leaves
 * the anchor where it is: the grid scrolls to the focused image on the former only.
 *
 * The full screen view (`viewer`) shows the selected image: opening it selects the image, moving
 * in it moves the selection (to the previous or next image of the current order), closing it
 * keeps the selection (the panel stays); dropping the selection closes it.
 *
 * **Clusters** (groups of images made by hand, stored by the backend): `createCluster()` makes
 * one of the selected images, `selectCluster(id)` replaces the selection by the images of a
 * cluster, `renameCluster(id, name)` and `dissolveCluster(id)` change it. A cluster action always
 * ends as a plain selection of ids (what the later actions on `selection` work with): the set
 * is replaced only by a complete answer of the backend (`cluster_members`: the cluster asked for,
 * as many images as it says, none twice) and only when the selection did not change meanwhile.
 * After every command the loaded pages are refreshed (the records carry `clusterId` and
 * `clusterName`, and the `cluster` sort moves images), and the position of the focused image is
 * looked up like after a scan; the selection stays on the same images. One command at a time
 * (`clusterBusy`); a failure keeps everything as it was and is kept in `clusterError` (an
 * `AppError`: show it through its code, never its text) until the next action on the selection.
 * `selectionCluster` is the cluster whose images are exactly the selection (just made, or just
 * selected), `null` as soon as the selection changes.
 *
 * **Removing from the session**: `removeSelection()` hides the selected images (the backend
 * keeps the files; `removeImages`), `undoRemoval()` brings the last removal back
 * (`restoreRemoval`). Both are commands on the selection like the cluster ones: one at a time
 * (`commandBusy`, also true while a cluster command runs), a failure keeps everything and is
 * kept in `removalFailure` (an `AppError`: show it by its code) until the next action on the
 * selection or `dismissRemovalNotice()`. The images that were removed leave the selection (the
 * focused one too: `clearSelection()` when nothing is left, so the panel and the full screen
 * view close; otherwise the others stay selected, without an anchor if it was removed), the
 * pages and the number of images are read again. `lastRemoval` (`{ removalId, count }`) is what
 * the Undo notice shows: it lives until another removal replaces it, `dismissRemovalNotice()`
 * or the screen goes away (a sort change keeps it: the ids do not change); `lastUndo` is the
 * outcome of the last undo (`restored: 0` for a removal that can no longer be undone). The
 * restored images are **not** selected again.
 *
 * **Moving to the Recycle Bin**: `deleteSelection()` sends the selected images' files to the
 * Windows Recycle Bin (`deleteImages`), in calls of at most `MAX_DELETED_IMAGES` images made one
 * after the other (never in parallel). It is a command like the others (`commandBusy`, also true
 * while it runs: `deleteBusy`, with `deleteProgress` for a long run, and `stopDeleting()` to end
 * a run between two calls). After **each** call the images the backend moved leave the selection
 * exactly as a removal does (`#dropRemoved`) and the library is read again; the images that
 * stayed (`failed`) stay selected and are counted by code in `deleteOutcome`, which also holds the
 * failure of a call that failed as a whole (the run stops there, nothing of that call is
 * touched). Unlike `removalFailure`, `deleteOutcome` is not forgotten by the next action on the
 * selection (the user clicks the images that could not be moved to look at them): it stays until
 * `dismissDeleteNotice()` or the next deletion. The Undo of a removal is not touched: the backend
 * simply restores fewer images when some were deleted since.
 *
 * **Sending to the destination folder**: `planTransfer()` reads, without writing anything, what a
 * copy or a move of the selected images would do (`transferPlan`: the state of the target of every
 * image, in calls of at most `MAX_TRANSFERRED_IMAGES`), `setTransferChoice` /
 * `setAllTransferChoices` say what to do with the images whose target holds another file (skip,
 * the default, or keep both: nothing is ever overwritten), and `transferSelection()` sends **the
 * images the plan was made for** (never the selection as it is by then), in calls of at most
 * `MAX_TRANSFERRED_IMAGES` made one after the other. It is a command like the others
 * (`commandBusy`, also true while it runs: `transferBusy`, with `transferProgress` and
 * `stopTransfer()`). A copy leaves the library and the selection as they are; after each call of a
 * move the images whose original went to the Recycle Bin leave the selection exactly as a
 * deletion does (`#dropRemoved`, or the neighbour in the image display) and the library is read
 * again. `transferOutcome` says what happened, by reason, until `dismissTransferNotice()` or the
 * next run (the next action on the selection does not clear it).
 *
 * **Identical images**: `identical` (`IdenticalImages`, which the screen keeps pointed at
 * `identicalTarget`, the single selected image) holds the other images with exactly the same
 * bytes. It is read again whenever the library is (`refreshStats` with a changed count or
 * `force`: the end of a scan, which fills the hashes, a removal, a deletion, an undo), so a
 * removed copy leaves the list and a restored one comes back.
 *
 * **Display modes** (`displayMode`, `setDisplayMode`): the same selection is shown by the grid
 * (`"grid"`, the default) or by the image display (`"image"`: the selected image large, with a
 * strip of every image under it). Nothing is reloaded when the mode changes: the pages, the scan,
 * the selection and the preview belong to this class. The image display is **single selection
 * only**: switching to it keeps the focused image and drops the others (and selects the first
 * image, or the one the selection was last on, when nothing is selected), `toggle`, `selectRange`,
 * `selectAll` and `selectCluster` do nothing there, and it **never ends without an image** while
 * the library has some: `ensureImageSelected()` (the screen calls it from an effect, like
 * `viewer.syncPreload()`) selects one again after the selection was cleared (the position the
 * selection was last on, the first image after a change of order), once no command runs. The
 * image that goes (removal, move to the Recycle Bin) is replaced by its neighbour exactly as in the
 * full screen view (`#neighbourOf`, `#dropViewed`); when that cannot be told, the selection is
 * emptied and `ensureImageSelected()` takes the image that is at the same position afterwards.
 * `stepImage(step)` moves to the previous or next image (Left and Right from the large image).
 * Switching back to the grid keeps the selected image selected (the grid scrolls to it).
 *
 * The order is the sort and, for the `similarity` sort, its level (strict, standard or wide); the
 * level is kept for the life of the screen. Changing the sort, or the level while the sort is
 * `similarity`, drops the pages, the selection and the scroll position.
 *
 * **Filter** (`filter`, `filterForm`, `setFilter`, `clearFilter`): which images of the library
 * the screen is about, by date taken, size, file name and extension. It lives for the screen only
 * and is never stored. `filterForm` holds what the user types (debounced, validated: an invalid
 * form applies nothing, the last valid filter stays) and calls `setFilter` with a filter the
 * backend takes. A new filter behaves like a change of sort: the pages, the selection (and so the
 * full screen view) are dropped and `generation` goes up, then the number of images is read
 * under it. Everything that asks the backend for the order sends the filter: the pages, the
 * ranges of ids (Shift+click, Ctrl+A, the prune), the position lookups and the stats, so the
 * order, `total` (the images that pass) and `libraryTotal` (the whole library, "N of M") agree;
 * selecting, clustering, removing and moving to the Recycle Bin work on the images shown.
 * `extensions` is the list of the library's extensions (the checkboxes), read when the screen
 * opens and again whenever the library is read again after a change.
 */
export class LibraryView {
  readonly scan: ScanState;
  readonly pages: ImagePages;
  readonly preview: ImagePreview;
  readonly identical: IdenticalImages;
  readonly viewer: ImageViewer;

  stats = $state.raw<LibraryStats | null>(null);
  /** The last failure to read the number of images. */
  statsError = $state.raw<AppError | null>(null);
  /** Changes with the sort: the grid goes back to its top when it does. */
  generation = $state(0);

  /** How the images are shown, see `setDisplayMode`. */
  displayMode = $state<DisplayMode>(DEFAULT_DISPLAY_MODE);
  readonly #onDisplayModeChange: ((mode: DisplayMode) => void) | undefined;
  /**
   * Where the selection was when it was emptied in the image display: the position the next
   * `ensureImageSelected()` selects (clamped); `null` for the first image.
   */
  #reselectAt: number | null = null;

  /** Level of the `similarity` sort; only used while that sort is active. */
  similarityLevel = $state<SimilarityLevel>(DEFAULT_SIMILARITY_LEVEL);

  /** What the user types in the filter bar; it applies itself to the library (`setFilter`). */
  readonly filterForm: FilterForm;
  /** The extensions of the library with their number of images, for the filter's checkboxes. */
  extensions = $state.raw<readonly ExtensionCount[]>([]);
  /** The last list of the extensions could not be read (the previous list is kept). */
  extensionsError = $state.raw<AppError | null>(null);
  /** The filter was changed at least once on this screen (the count is announced from then on). */
  filterUsed = $state(false);
  /**
   * The counts the live region of the filter says: what the library last said when no scan ran
   * (or right after the filter changed), so the progress of a scan does not make it talk.
   */
  settledCounts = $state.raw<{
    total: number;
    libraryTotal: number;
    /** The count was read under a filter that keeps some images out. */
    filtered: boolean;
  } | null>(null);
  /** Readings of the extensions are numbered so that a late answer cannot override a newer one. */
  #extensionsRequest = 0;

  /** Changes at every move of the focus made by an action: the grid scrolls to it then. */
  revealKey = $state(0);

  /** A cluster command is running (the buttons wait). */
  clusterBusy = $state(false);
  /** The failure of the last cluster command, until the next action on the selection. */
  clusterError = $state.raw<AppError | null>(null);
  /** A removal or an undo is running (the buttons of the selection wait). */
  removalBusy = $state(false);
  /** The last removal, while it can be undone from the notice; `null` otherwise. */
  lastRemoval = $state.raw<{ removalId: number; count: number } | null>(null);
  /** What the last undo did (`restored` can be 0: nothing could be restored), until dismissed. */
  lastUndo = $state.raw<{ restored: number } | null>(null);
  /** The failure of the last removal or undo, until the next action on the selection. */
  removalFailure = $state.raw<{
    action: "remove" | "restore";
    error: AppError;
  } | null>(null);
  /** Images are being moved to the Recycle Bin (the buttons of the selection wait). */
  deleteBusy = $state(false);
  /** While a deletion runs: how many images were handled out of how many, `null` otherwise. */
  deleteProgress = $state.raw<{ done: number; total: number } | null>(null);
  /** What the last deletion did, until dismissed or replaced by the next one. */
  deleteOutcome = $state.raw<DeleteOutcome | null>(null);
  /** The user asked to end the running deletion after the call in progress. */
  #stopDelete = false;
  /**
   * The outcome of the last deletion when it was started from the full screen view, with the
   * image the view showed when it ended (the one it is about).
   */
  #viewerOutcome: { outcome: DeleteOutcome; id: number | null } | null =
    $state.raw(null);
  /** What a transfer does with the files; chosen in the panel, kept for the life of the screen. */
  transferOperation = $state<TransferOperation>("copy");
  /** The plan of the images the question is about, `null` when no question is open. */
  transferPlan = $state.raw<TransferPlan | null>(null);
  /** What to do with the conflicts of the plan. */
  transferChoices = $state.raw<TransferChoices>(defaultChoices());
  /** A transfer is running (the buttons of the selection wait). */
  transferBusy = $state(false);
  /** While a transfer runs: how many images were handled out of how many, `null` otherwise. */
  transferProgress = $state.raw<{ done: number; total: number } | null>(null);
  /** What the last transfer did, until dismissed or replaced by the next one. */
  transferOutcome = $state.raw<TransferOutcome | null>(null);
  /** The user asked to end the running transfer after the call in progress. */
  #stopTransfer = false;
  /** Numbers the plans: a late answer for a plan that was closed or replaced is ignored. */
  #planRequest = 0;
  /** The cluster whose images are exactly the selection, `null` when the selection is another. */
  #wholeCluster = $state.raw<Cluster | null>(null);
  /** The clusters read to tell whether the selection is one (by id), forgotten at every change. */
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- bookkeeping, not read by a view
  readonly #clusterReads = new Map<number, Promise<ClusterMembers | null>>();
  /** Numbers the changes of the clusters: a read from before one is not used. */
  #clusterEpoch = 0;
  /** The clusters this screen dissolved: an id is never reused, so none can come back. */
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- bookkeeping, not read by a view
  readonly #dissolved = new Set<number>();
  /** The record of the focused image could not be read again after a change: try at next refresh. */
  #recordStale = false;

  /** Whether there is a focused image (the anchor; with one image selected, that image). */
  #hasFocus = $state(false);
  /** Id of the focused image; `null` while the focus is only a position (page not loaded). */
  #selectedId = $state<number | null>(null);
  /** The last record seen of the focused image, shown while its page is not loaded. */
  #knownRecord = $state.raw<ImageRecord | undefined>(undefined);
  /** The last position seen of the focused image (the wanted one while it has no id yet). */
  #knownPosition = $state(0);
  /** Numbers the lookups of the position: a late answer of an older one is ignored. */
  #lookup = 0;
  /** A lookup of the position is running / another one is wanted once it ends. */
  #lookupRunning = false;
  #lookupWanted = false;

  /** The selected images (ids and sizes). */
  readonly #selection = new ImageSelection();
  /** Numbers the changes of the selection: the answer of a range asked before one is dropped. */
  #op = 0;
  /** A check that the selected images still exist is running / wanted once it ends. */
  #pruneRunning = false;
  #pruneWanted = false;
  /** The last check could not be done (unreliable answer, failure): to do again when stable. */
  #pruneGaveUp = false;
  /**
   * The position of the focused image is not known: it is in no up to date page and the backend
   * is being asked (or failed to answer). Nothing is marked as selected meanwhile.
   */
  #positionUnknown = $state(false);
  /** The records of the images selected one by one, so that the one left can still be shown. */
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- read once, when the focus moves
  readonly #seen = new Map<number, ImageRecord>();
  /** Position of the focused image, computed once whatever the number of cells that ask. */
  readonly #focusedIndex = $derived.by((): number | null => {
    if (!this.#hasFocus || this.total === 0) return null;
    // Only a page that is up to date tells where the image is: an outdated one (kept in memory
    // after the window left it) tells where it was.
    const located = this.#locate();
    if (located?.fresh) return Math.min(located.index, this.total - 1);
    if (this.#positionUnknown) return null;
    return Math.min(this.#knownPosition, this.total - 1);
  });

  readonly #refreshStatsThrottled: ReturnType<typeof throttle>;
  #destroyed = false;
  /** Readings of the stats are numbered so that a late answer cannot override a newer one. */
  #statsRequest = 0;

  constructor(options: LibraryViewOptions = {}) {
    this.displayMode = options.displayMode ?? DEFAULT_DISPLAY_MODE;
    this.#onDisplayModeChange = options.onDisplayModeChange;
    this.pages = new ImagePages(options.pages);
    this.filterForm = new FilterForm({
      onApply: (filter) => this.setFilter(filter),
      debounceMs: options.filterDebounceMs,
    });
    this.preview = new ImagePreview(options.preview);
    this.identical = new IdenticalImages(options.identical);
    this.viewer = new ImageViewer(
      {
        total: () => this.total,
        selectedIndex: () => this.selectedIndex,
        select: (index) => this.select(index),
        record: (index) => this.pages.getFresh(index),
        previewState: () => this.preview.state,
      },
      options.viewer,
    );
    this.scan = new ScanState({
      onProgress: () => this.#refreshStatsThrottled(),
      onEnd: () => {
        this.#refreshStatsThrottled.cancel();
        void this.refreshStats(true);
      },
    });
    this.#refreshStatsThrottled = throttle(
      () => void this.refreshStats(false),
      options.statsRefreshMs ?? STATS_REFRESH_MS,
    );
  }

  /** The images of the order shown: those of the library that pass the filter. */
  get total(): number {
    return this.stats?.total ?? 0;
  }

  /** The images of the whole library, whatever the filter (the total again before it is known). */
  get libraryTotal(): number {
    return this.stats?.libraryTotal ?? this.total;
  }

  /** The filter in force (empty: every image); change it with `filterForm` or `setFilter`. */
  get filter(): ImageFilter {
    return this.pages.filter;
  }

  /** Whether the filter keeps some images out. */
  get filterActive(): boolean {
    return !isEmptyFilter(this.pages.filter);
  }

  /** How many of the four criteria (date, size, name, extension) the filter in force uses. */
  get filterCriteria(): number {
    return countCriteria(this.pages.filter);
  }

  /**
   * The filter keeps nothing while the library has images: the screen says "no image matches"
   * (and not "the library is empty"), with a way to clear the filter.
   */
  get noMatch(): boolean {
    return (
      this.filterActive &&
      this.stats !== null &&
      this.total === 0 &&
      this.libraryTotal > 0
    );
  }

  get sort(): ImageSort {
    return this.pages.sort;
  }

  /** The selected images: their ids, their number and their total size. */
  get selection(): SelectedImages {
    return this.#selection;
  }

  /** The cluster whose images are exactly the selection, `null` when the selection is another. */
  get selectionCluster(): Cluster | null {
    return this.#wholeCluster;
  }

  /** The selection is more images than a cluster can hold: it cannot be made one. */
  get selectionTooLargeForCluster(): boolean {
    return this.#selection.count > MAX_CLUSTER_IMAGES;
  }

  /**
   * A command on the selection (a cluster command, a removal, an undo, a move to the Recycle Bin
   * or a transfer to the destination) is running.
   */
  get commandBusy(): boolean {
    return (
      this.clusterBusy ||
      this.removalBusy ||
      this.deleteBusy ||
      this.transferBusy
    );
  }

  /** How many calls sending the selection takes (`MAX_TRANSFERRED_IMAGES` each). */
  get transferSteps(): number {
    return Math.ceil(this.#selection.count / MAX_TRANSFERRED_IMAGES);
  }

  /**
   * How many images a send would act on with the plan and the choices as they are (`0`: there is
   * nothing to send, the confirmation says so).
   */
  get transferActionable(): number {
    const plan = this.transferPlan;
    return plan?.state === "ready"
      ? actionableCount(plan, this.transferChoices)
      : 0;
  }

  /** How many calls moving the selection to the Recycle Bin takes (`MAX_DELETED_IMAGES` each). */
  get deleteSteps(): number {
    return Math.ceil(this.#selection.count / MAX_DELETED_IMAGES);
  }

  /** The selection is more images than one removal takes: it cannot be removed at once. */
  get selectionTooLargeToRemove(): boolean {
    return this.#selection.count > MAX_REMOVED_IMAGES;
  }

  /** Whether something is selected (the side panel is open). */
  get hasSelection(): boolean {
    return this.#hasFocus || this.#selection.count > 0;
  }

  /** Whether several images are selected (the panel shows a summary, not a preview). */
  get isMultiple(): boolean {
    return this.#selection.count >= 2;
  }

  /**
   * Whether the image at `index` is selected, for the grid: the image of a loaded record that is
   * in the set, or, with at most one image selected, the focused one (also while its record is
   * not loaded).
   */
  isSelected(index: number): boolean {
    if (this.#selection.count >= 2) {
      const record = this.pages.get(index);
      return record !== undefined && this.#selection.has(record.id);
    }
    return this.#hasFocus && index === this.#focusedIndex;
  }

  /**
   * Position of the focused image in the sorted list, `null` when none. With a single selection
   * it is the selected image (the side panel is open). It follows the image when the order
   * changes; it is the last known one while the image is in no loaded page, and `null` while it
   * is not known at all (the image left of a selection, being looked for).
   */
  get selectedIndex(): number | null {
    return this.#focusedIndex;
  }

  /**
   * The focused image, with its last known record while its page is not loaded; `undefined`
   * when none (or when the focus is a position whose page is not loaded yet).
   */
  get selectedRecord(): ImageRecord | undefined {
    if (!this.#hasFocus) return undefined;
    if (this.#selectedId === null) return this.pages.get(this.#knownPosition);
    // A page that is not up to date may hold an older record than the one last read: the record
    // that was read again after a change (`#afterClusterChange`) must not lose to it.
    const found = this.#locate();
    return found?.fresh ? found.record : (this.#knownRecord ?? found?.record);
  }

  /**
   * The id of the image whose large preview is wanted: the selected one, unless several images
   * are selected, it could not be processed by the scan (it has no preview to ask for) or it is
   * not loaded yet.
   */
  get previewTarget(): number | null {
    if (this.isMultiple) return null;
    const record = this.selectedRecord;
    return record && !record.error ? record.id : null;
  }

  /**
   * The id of the image whose identical copies are wanted: the selected one, unless several
   * images are selected or its record is not loaded yet. Unlike `previewTarget` an image the scan
   * could not process counts: the copies are found by the bytes of the file.
   */
  get identicalTarget(): number | null {
    if (this.isMultiple) return null;
    return this.selectedRecord?.id ?? null;
  }

  /**
   * Selects only the image at `index` (out of range: nothing is selected): a click, Space, a
   * move of the keyboard while something is selected. The image is the one in the loaded record
   * at that position; when its page is not loaded the selection waits for it.
   */
  select(index: number): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.total) {
      this.clearSelection();
      return;
    }
    this.#touch();
    const record = this.pages.getFresh(index);
    this.#setFocus(index, record);
    this.#seen.clear();
    if (record) this.#seen.set(record.id, record);
    // A focus that is still only a position has no image to hold yet: `#syncFocus` adds it.
    this.#selection.replace(record ? [refOf(record)] : []);
    this.#probeWhole();
  }

  /**
   * Adds the image at `index` to the selection, or removes it when it is selected (Ctrl+click,
   * Ctrl+Space): it becomes the focused image, the anchor of the next range. Does nothing out of
   * range or while the record of that position is not loaded (there is no image to add).
   * Removing the last image clears the selection; going down to one image makes that image the
   * focused one, as a plain selection would.
   */
  toggle(index: number): void {
    if (this.displayMode === "image") return;
    if (!Number.isInteger(index) || index < 0 || index >= this.total) return;
    const record = this.pages.getFresh(index);
    if (!record) return;
    this.#syncFocus();
    this.#touch();
    if (this.#selection.remove(record.id)) {
      this.#seen.delete(record.id);
    } else {
      this.#selection.add(refOf(record));
      this.#seen.set(record.id, record);
    }
    this.#setFocus(index, record);
    this.#reconcile();
    this.#probeWhole();
  }

  /**
   * Selects the images from the focused one (the anchor, which stays) to the one at `index`, in
   * the current order (Shift+click, Shift+arrows), replacing what was selected. Without a
   * focused image it is a plain `select(index)`. A range of loaded records is selected at once,
   * any other is read from the backend (`library_ids`) and applied when it arrives, unless the
   * selection changed meanwhile.
   */
  selectRange(index: number): void {
    if (this.displayMode === "image") return;
    if (!Number.isInteger(index) || index < 0 || index >= this.total) return;
    const anchor = this.selectedIndex;
    if (anchor === null) {
      this.select(index);
      return;
    }
    const first = Math.min(anchor, index);
    const last = Math.max(anchor, index);
    const op = this.#touch();
    const loaded = this.#loadedRange(first, last);
    if (loaded) {
      this.#selection.replace(loaded);
      this.#reconcile();
      this.#probeWhole();
      return;
    }
    void this.#applyRange(op, first, last);
  }

  /**
   * Selects every image of the library (Ctrl+A). The ids come from the backend in as many calls
   * as `ceil(total / MAX_IDS_PAGE)`; the focused image, if any, stays the anchor.
   */
  selectAll(): void {
    if (this.total === 0 || this.displayMode === "image") return;
    void this.#applyRange(this.#touch(), 0, this.total - 1);
  }

  /**
   * Makes one new cluster of the selected images (they leave the cluster they were in; a
   * cluster left empty disappears). `true` when it was made. The selection is unchanged and,
   * when it is still those images once the backend answered, is now exactly that cluster
   * (`selectionCluster`). Selecting exactly the images of a cluster and creating one gives that
   * cluster back (the backend does not replace it). Does nothing for more images than a cluster
   * holds (`selectionTooLargeForCluster`: the screen says so).
   */
  async createCluster(): Promise<boolean> {
    if (this.commandBusy) return false;
    const ids = this.#selection.ids();
    if (ids.length === 0 || ids.length > MAX_CLUSTER_IMAGES) return false;
    this.clusterError = null;
    return this.#clusterCommand(async () => {
      const cluster = await createCluster(ids);
      if (this.#destroyed) return false;
      await this.#afterClusterChange();
      // Compared with the set itself, not with a counter: any way of replacing the selection
      // while the backend worked must leave this "cluster of the selection" unset.
      if (cluster.size === ids.length && this.#selectionIs(ids)) {
        this.#wholeCluster = cluster;
      }
      return true;
    });
  }

  /**
   * Replaces the selection by the images of a cluster (a complete answer only, see above); the
   * focused image stays where it was when it is one of them. `true` when it was done.
   */
  async selectCluster(id: number): Promise<boolean> {
    if (this.displayMode === "image") return false;
    if (this.commandBusy || this.#dissolved.has(id)) return false;
    const op = this.#touch();
    return this.#clusterCommand(async () => {
      const found = await getClusterMembers(id);
      if (this.#destroyed || op !== this.#op) return false;
      if (!isCompleteCluster(id, found)) {
        this.clusterError = { code: "internal_error", message: "" };
        return false;
      }
      // Under a filter only the images shown can be selected: the cluster's images that pass it
      // (the whole order is read, checked like any range, to tell which).
      let images = found.images;
      if (this.filterActive) {
        if (this.total === 0) return false;
        const read = await this.#readReliably(op, 0, this.total - 1);
        if (this.#destroyed || read.status === "stale") return false;
        if (read.status === "unreliable") {
          this.clusterError = { code: "internal_error", message: "" };
          return false;
        }
        // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local, not state
        const shown = new Set(read.images.map((image) => image.id));
        images = found.images.filter((image) => shown.has(image.id));
        if (images.length === 0) return false;
      }
      this.#selection.replace(images);
      this.#reconcile();
      this.#wholeCluster =
        images.length === found.images.length ? found.cluster : null;
      return true;
    });
  }

  /** Gives a cluster a name, or its automatic name back when `name` is blank. */
  async renameCluster(id: number, name: string): Promise<boolean> {
    if (this.commandBusy || this.#dissolved.has(id)) return false;
    this.clusterError = null;
    return this.#clusterCommand(async () => {
      const cluster = await renameCluster(id, name.trim() === "" ? null : name);
      if (this.#destroyed) return false;
      await this.#afterClusterChange();
      if (this.#wholeCluster?.id === id) this.#wholeCluster = cluster;
      return true;
    });
  }

  /** Dissolves a cluster: its images stay in the library and stay selected. */
  async dissolveCluster(id: number): Promise<boolean> {
    // A cluster that was dissolved here is gone for good (its id is never reused): asking again
    // would only fail.
    if (this.commandBusy || this.#dissolved.has(id)) return false;
    this.clusterError = null;
    return this.#clusterCommand(async () => {
      await dissolveCluster(id);
      if (this.#destroyed) return false;
      this.#dissolved.add(id);
      if (this.#wholeCluster?.id === id) this.#wholeCluster = null;
      await this.#afterClusterChange();
      return true;
    });
  }

  /**
   * Removes the selected images from the session (nothing is deleted on disk). `true` when the
   * backend removed them. They leave the selection (and so the side panel and the full screen
   * view) and the lists; `lastRemoval` is what the Undo notice offers. Does nothing for no image
   * or more than the backend takes (`selectionTooLargeToRemove`: the screen says so). A failure
   * keeps the selection as it is and sets `removalFailure`; `image_not_found` (the images are
   * gone already) also refreshes the library.
   */
  async removeSelection(): Promise<boolean> {
    if (this.commandBusy) return false;
    const ids = this.#selection.ids();
    if (ids.length === 0 || ids.length > MAX_REMOVED_IMAGES) return false;
    // Numbers the action: a range read asked before it is not applied after it.
    this.#touch();
    // In the image display the image removed is replaced by its neighbour (see `#followsImage`).
    const following = this.#followsImage(ids);
    const target = following ? this.#neighbourOf(ids[0]!) : null;
    this.removalBusy = true;
    try {
      const removal = await removeImages(ids);
      if (this.#destroyed) return false;
      this.lastRemoval = {
        removalId: removal.removalId,
        count: removal.removed,
      };
      this.lastUndo = null;
      if (following) this.#dropViewed(ids[0]!, target, ids);
      else this.#dropRemoved(ids);
      this.#forgetClusters();
      // Forced: the pages are asked again even when a scan hid the change in the count.
      await this.refreshStats(true);
      if (following && !this.#destroyed) this.#probeWhole();
      return true;
    } catch (error) {
      if (this.#destroyed) return false;
      const failure = toAppError(error);
      // The images are gone already: the library is read again (which may drop the selection and
      // so forget a failure), then the failure is shown.
      if (failure.code === "image_not_found") await this.refreshStats(true);
      if (this.#destroyed) return false;
      this.removalFailure = { action: "remove", error: failure };
      return false;
    } finally {
      this.removalBusy = false;
    }
  }

  /**
   * Undoes the last removal (`lastRemoval`): its images are in the library again, with their
   * clusters, and the lists are read again; they are not selected. `true` when the backend
   * answered, even with `restored: 0` (a removal that can no longer be undone, which `lastUndo`
   * says); the notice has no removal to offer then. A failure keeps `lastRemoval` (try again)
   * and sets `removalFailure`.
   */
  async undoRemoval(): Promise<boolean> {
    const last = this.lastRemoval;
    if (last === null || this.commandBusy) return false;
    this.removalFailure = null;
    this.removalBusy = true;
    try {
      const { restored } = await restoreRemoval(last.removalId);
      if (this.#destroyed) return false;
      this.lastRemoval = null;
      this.lastUndo = { restored };
      this.#forgetClusters();
      await this.refreshStats(true);
      return true;
    } catch (error) {
      if (this.#destroyed) return false;
      this.removalFailure = { action: "restore", error: toAppError(error) };
      return false;
    } finally {
      this.removalBusy = false;
    }
  }

  /**
   * Moves the files of the selected images to the Windows Recycle Bin (the confirmation is the
   * screen's job). The ids are copied at the start and sent in calls of at most
   * `MAX_DELETED_IMAGES`, one after the other. After each call the moved images leave the
   * selection and the library (nothing left closes the panel and the full screen view; the
   * others stay selected, without an anchor if it was moved) and the lists are read again; an
   * image that could not be moved stays selected and is counted in `deleteOutcome`. A call that
   * fails as a whole (`delete_cancelled`, an index error...) ends the run: the library is read
   * again (files may have moved) and `deleteOutcome.error` says why, with what was not tried.
   * Resolves with `true` when at least one file was moved (the panel may be gone then: the screen
   * moves the keyboard), `false` otherwise. Does nothing without a selection or while a command
   * runs.
   */
  deleteSelection(): Promise<boolean> {
    if (this.commandBusy) return Promise.resolve(false);
    const ids = this.#selection.ids();
    if (ids.length === 0) return Promise.resolve(false);
    // In the image display the image moved is replaced by its neighbour, as in the full screen view.
    if (this.#followsImage(ids)) {
      const id = ids[0]!;
      const target = this.#neighbourOf(id);
      return this.#deleteIds(ids, {
        drop: (deleted) => this.#dropViewed(id, target, deleted),
        settled: () => this.#probeWhole(),
      });
    }
    return this.#deleteIds(ids, {
      drop: (deleted) => this.#dropRemoved(deleted),
    });
  }

  /**
   * The id of the image the full screen view shows when a deletion from it is possible: the view
   * is open, exactly that one image is selected and its record is known. `null` otherwise.
   */
  get viewedImageId(): number | null {
    return this.viewer.open ? this.#singleImageId() : null;
  }

  /**
   * The id of the one image that is selected and focused, when its record is known; `null`
   * otherwise (nothing, several images, or an image not loaded yet).
   */
  #singleImageId(): number | null {
    if (this.#selection.count !== 1) return null;
    const id = this.#selectedId;
    return id !== null && this.#selection.has(id) && this.selectedRecord
      ? id
      : null;
  }

  /**
   * Whether the removal or deletion of `ids` is the one of the image the image display shows (it
   * is then replaced by its neighbour, like in the full screen view).
   */
  #followsImage(ids: number[]): boolean {
    return (
      this.displayMode === "image" &&
      ids.length === 1 &&
      this.#singleImageId() === ids[0]
    );
  }

  /**
   * What the last deletion started from the full screen view did, for the view to say (the notice
   * of the screen is hidden behind it): until it is dismissed, another deletion replaces it, or
   * the view moves to another image than the one it ended on.
   */
  get viewerDeleteOutcome(): DeleteOutcome | null {
    const own = this.#viewerOutcome;
    return own !== null &&
      own.outcome === this.deleteOutcome &&
      own.id === this.#selectedId
      ? own.outcome
      : null;
  }

  /**
   * Moves the file of the image shown by the full screen view to the Recycle Bin (the
   * confirmation is the view's job; `id` is the image it asked about). It never moves anything
   * else: it does nothing unless `id` is the image shown and exactly that image is selected
   * (`viewedImageId`), and while a command runs. The neighbour to show next is picked **before**
   * the call (the next image in the order, the previous one when it was the last) from the loaded
   * records, and selected **right after it**, in the same step that takes the moved image out of
   * the selection, so the view never closes in between and never shows a hole. The same rules as
   * `deleteSelection` otherwise (`deleteOutcome`, the library is read again). The view closes
   * (the selection is emptied, as for a panel) when there is no neighbour (the last image of the
   * library), when its record is not loaded, or when the selection changed during the call.
   * Nothing moved (any failure): the view stays on the same image, the selection as it was.
   * Resolves with `true` when the file was moved.
   */
  deleteViewedImage(id: number): Promise<boolean> {
    if (this.commandBusy || this.viewedImageId !== id) {
      return Promise.resolve(false);
    }
    const target = this.#neighbourOf(id);
    return this.#deleteIds([id], {
      drop: (deleted) => this.#dropViewed(id, target, deleted),
      // After the library was read again (which forgot what was read of the clusters): is the
      // image now shown a whole cluster?
      settled: () => this.#probeWhole(),
      fromViewer: true,
    });
  }

  /**
   * What `deleteSelection` and `deleteViewedImage` share: `drop` takes the moved images out of
   * the selection, `settled` (optional) runs once the library was read again after a call that
   * moved something.
   */
  async #deleteIds(
    ids: number[],
    {
      drop,
      settled,
      fromViewer = false,
    }: {
      drop: (deleted: number[]) => void;
      settled?: () => void;
      fromViewer?: boolean;
    },
  ): Promise<boolean> {
    // Numbers the action: a range read asked before it is not applied after it.
    this.#touch();
    this.deleteBusy = true;
    this.deleteOutcome = null;
    this.deleteProgress = { done: 0, total: ids.length };
    this.#stopDelete = false;
    let moved = 0;
    let handled = 0;
    let error: AppError | null = null;
    let stopped = false;
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local, not state
    const reasons = new Map<string, number>();
    try {
      for (let start = 0; start < ids.length; start += MAX_DELETED_IMAGES) {
        if (start > 0 && this.#stopDelete) {
          stopped = true;
          break;
        }
        const chunk = ids.slice(start, start + MAX_DELETED_IMAGES);
        let result: DeleteResult;
        try {
          result = await deleteImages(chunk);
        } catch (failure) {
          if (this.#destroyed) return false;
          error = toAppError(failure);
          // Files may have moved before the call failed (a reset, an index failure): whatever
          // the library says now is read again, and the selection checked against it.
          this.#forgetClusters();
          await this.refreshStats(true);
          break;
        }
        if (this.#destroyed) return false;
        handled = start + chunk.length;
        moved += result.deleted.length;
        for (const { code } of result.failed) {
          reasons.set(code, (reasons.get(code) ?? 0) + 1);
        }
        this.deleteProgress = { done: handled, total: ids.length };
        // The selection follows the image: what went to the Recycle Bin is no longer selected.
        if (result.deleted.length > 0) drop(result.deleted);
        this.#forgetClusters();
        await this.refreshStats(true);
        if (this.#destroyed) return false;
        if (result.deleted.length > 0) settled?.();
      }
      const outcome: DeleteOutcome = {
        requested: ids.length,
        moved,
        failed: [...reasons].map(([code, count]) => ({ code, count })),
        error,
        stopped,
        notTried: ids.length - handled,
      };
      this.deleteOutcome = outcome;
      this.#viewerOutcome = fromViewer
        ? { outcome, id: this.#selectedId }
        : null;
      return moved > 0;
    } finally {
      this.deleteBusy = false;
      this.deleteProgress = null;
    }
  }

  /**
   * Ends the running deletion after the call in progress: what was moved stays moved, the images
   * not yet sent are left alone (`deleteOutcome.stopped`). Only a run of several calls can stop.
   */
  stopDeleting(): void {
    if (this.deleteBusy) this.#stopDelete = true;
  }

  /** Closes the notice of the last deletion. */
  dismissDeleteNotice(): void {
    this.deleteOutcome = null;
  }

  /** Chooses copy or move for the next send (what the choice of the panel sets). */
  setTransferOperation(operation: TransferOperation): void {
    if (operation === "copy" || operation === "move") {
      this.transferOperation = operation;
    }
  }

  /**
   * Reads what sending the selected images (`transferOperation`) would do: the state of the target
   * of each one, an example path, the images that have no date taken and the conflicts, without
   * writing anything. The ids are copied now, asked in calls of at most `MAX_TRANSFERRED_IMAGES`
   * made one after the other, and are the only ones `transferSelection` will send;
   * `transferPlan` follows (`loading` with how many were checked, then `ready` or `failed`). Any
   * choice made for an earlier plan is forgotten. `true` when the plan is ready, `false` when
   * there is nothing to plan, a command runs or the plan failed.
   */
  async planTransfer(): Promise<boolean> {
    if (this.commandBusy || this.#destroyed) return false;
    const ids = this.#selection.ids();
    if (ids.length === 0) return false;
    const operation = this.transferOperation;
    const request = ++this.#planRequest;
    const summary = emptySummary();
    const plan = (
      state: TransferPlan["state"],
      checked: number,
      error: AppError | null = null,
    ): TransferPlan => ({ operation, ids, state, checked, error, summary });
    this.transferChoices = defaultChoices();
    this.transferPlan = plan("loading", 0);
    let checked = 0;
    try {
      for (let start = 0; start < ids.length; start += MAX_TRANSFERRED_IMAGES) {
        const chunk = ids.slice(start, start + MAX_TRANSFERRED_IMAGES);
        const planned = await getTransferPlan(chunk, operation);
        if (this.#destroyed || request !== this.#planRequest) return false;
        // Checked, not trusted: one line per image asked, in the order asked.
        if (
          !Array.isArray(planned) ||
          planned.length !== chunk.length ||
          planned.some((line, i) => line.id !== chunk[i])
        ) {
          this.transferPlan = plan("failed", checked, {
            code: "internal_error",
            message: "",
          });
          return false;
        }
        addPlanned(summary, planned);
        checked += chunk.length;
        this.transferPlan = plan("loading", checked);
      }
      this.transferPlan = plan("ready", ids.length);
      return true;
    } catch (error) {
      if (this.#destroyed || request !== this.#planRequest) return false;
      this.transferPlan = plan("failed", checked, toAppError(error));
      return false;
    }
  }

  /**
   * Drops the plan (the question was closed): an answer still on its way is ignored. Does nothing
   * while a transfer runs (the run takes care of it).
   */
  discardTransferPlan(): void {
    if (this.transferBusy) return;
    this.#planRequest++;
    this.transferPlan = null;
    this.transferChoices = defaultChoices();
  }

  /** Chooses what to do with one conflict of the plan. */
  setTransferChoice(id: number, choice: ConflictChoice): void {
    if (this.transferBusy || this.transferPlan?.state !== "ready") return;
    if (choice !== "skip" && choice !== "keepBoth") return;
    this.transferChoices = withChoice(this.transferChoices, id, choice);
  }

  /** Chooses the same thing for every conflict of the plan (the ones changed one by one too). */
  setAllTransferChoices(choice: ConflictChoice): void {
    if (this.transferBusy || this.transferPlan?.state !== "ready") return;
    if (choice !== "skip" && choice !== "keepBoth") return;
    this.transferChoices = allChoices(choice);
  }

  /**
   * Sends the images of the plan (`planTransfer`, `ready`; the confirmation is the screen's job)
   * in calls of at most `MAX_TRANSFERRED_IMAGES` made one after the other. **Only the images the
   * plan was made for are sent**, whatever the selection became since, and not the ones the plan
   * found impossible nor the conflicts left alone. A conflict gets the user's choice; nothing is
   * ever overwritten, so a file that appeared at a target after the plan is a skipped image, not a
   * replaced file. Nothing to do (`transferActionable` is 0) sends nothing. For a move, after
   * **each** call the images whose original went to the Recycle Bin (no `sourceError`) leave the
   * selection and the library like after a deletion, and the library is read again; a copy
   * changes neither. An image that could not be sent stays selected and is counted by reason in
   * `transferOutcome`, which also holds a call that failed as a whole (the run stops there: the
   * backend only does that when nothing was done) and what was not tried. The outcome is not
   * forgotten by the next action on the selection. Resolves with `true` when at least one image
   * left the library (the panel may be gone: the screen moves the keyboard).
   */
  transferSelection(): Promise<boolean> {
    const plan = this.transferPlan;
    if (this.commandBusy || plan?.state !== "ready") {
      return Promise.resolve(false);
    }
    if (actionableCount(plan, this.transferChoices) === 0) {
      return Promise.resolve(false);
    }
    const send = sendList(plan.summary, this.transferChoices);
    // In the image display the image moved away is replaced by its neighbour, as for a deletion.
    if (plan.operation === "move" && this.#followsImage(send.ids)) {
      const id = send.ids[0]!;
      const target = this.#neighbourOf(id);
      return this.#transferIds(plan, send, {
        drop: (gone) => this.#dropViewed(id, target, gone),
        settled: () => this.#probeWhole(),
      });
    }
    return this.#transferIds(plan, send, {
      drop: (gone) => this.#dropRemoved(gone),
    });
  }

  /** The run of `transferSelection`: `drop` takes the images that left out of the selection. */
  async #transferIds(
    plan: TransferPlan,
    send: ReturnType<typeof sendList>,
    { drop, settled }: { drop: (gone: number[]) => void; settled?: () => void },
  ): Promise<boolean> {
    const { operation } = plan;
    // Numbers the action: a range read asked before it is not applied after it.
    this.#touch();
    this.transferBusy = true;
    this.transferOutcome = null;
    this.transferProgress = { done: 0, total: send.ids.length };
    this.#stopTransfer = false;
    let done = 0;
    let existing = 0;
    let skipped = send.skipped;
    let cancelled = 0;
    let handled = 0;
    let left = 0;
    let error: AppError | null = null;
    let stopped = false;
    const sourceKept: { code: string; count: number }[] = [];
    // What the plan found impossible is reported like what the run failed to do.
    const failed = plan.summary.errors.map((reason) => ({ ...reason }));
    try {
      for (
        let start = 0;
        start < send.ids.length;
        start += MAX_TRANSFERRED_IMAGES
      ) {
        if (start > 0 && this.#stopTransfer) {
          stopped = true;
          break;
        }
        const chunk = send.ids.slice(start, start + MAX_TRANSFERRED_IMAGES);
        const choices: Record<number, ConflictChoice> = {};
        for (const id of chunk) {
          const choice = send.choices[id];
          if (choice) choices[id] = choice;
        }
        let result: TransferResult;
        try {
          result = await transferImages(chunk, operation, choices);
        } catch (failure) {
          if (this.#destroyed) return false;
          error = toAppError(failure);
          // The backend fails as a whole only when nothing was done, but the library is read
          // again after any outcome of a move all the same.
          if (operation === "move") {
            this.#forgetClusters();
            await this.refreshStats(true);
          }
          break;
        }
        if (this.#destroyed) return false;
        handled = start + chunk.length;
        // The images whose original is gone (a copy: none) and so are no longer in the library.
        const gone: number[] = [];
        for (const image of result.transferred) {
          if (image.sourceError !== null) {
            countCode(sourceKept, image.sourceError);
            continue;
          }
          if (image.existing) existing++;
          else done++;
          if (operation === "move") gone.push(image.id);
        }
        for (const image of result.skipped) {
          if (image.reason === "cancelled") cancelled++;
          else skipped++;
        }
        for (const image of result.failed) countCode(failed, image.code);
        this.transferProgress = { done: handled, total: send.ids.length };
        if (operation === "move") {
          // The selection follows the image: what went to the Recycle Bin is no longer selected.
          if (gone.length > 0) {
            left += gone.length;
            drop(gone);
          }
          this.#forgetClusters();
          await this.refreshStats(true);
          if (this.#destroyed) return false;
          if (gone.length > 0) settled?.();
        }
      }
      this.transferOutcome = {
        operation,
        requested: plan.ids.length,
        done,
        existing,
        sourceKept,
        skipped,
        cancelled,
        failed,
        error,
        stopped,
        notTried: send.ids.length - handled,
      };
      return left > 0;
    } finally {
      this.transferBusy = false;
      this.transferProgress = null;
      // The question is over, whatever happened.
      this.#planRequest++;
      this.transferPlan = null;
      this.transferChoices = defaultChoices();
    }
  }

  /**
   * Ends the running transfer after the call in progress: what was sent stays sent, the images
   * not yet sent are left alone (`transferOutcome.stopped`). Only a run of several calls can stop.
   */
  stopTransfer(): void {
    if (this.transferBusy) this.#stopTransfer = true;
  }

  /** Closes the notice of the last transfer. */
  dismissTransferNotice(): void {
    this.transferOutcome = null;
  }

  /** Closes the Undo notice, and what it says of the last undo or failure. */
  dismissRemovalNotice(): void {
    this.lastRemoval = null;
    this.lastUndo = null;
    this.removalFailure = null;
  }

  /**
   * Shows the images as a grid or as one large image with a strip (see the class comment). Only
   * the way they are shown changes: the library is not read again. Going to the image display
   * closes the full screen view, keeps the focused image alone when several were selected, and
   * selects one when nothing is (`ensureImageSelected`).
   */
  setDisplayMode(mode: DisplayMode): void {
    if (mode === this.displayMode) return;
    this.displayMode = mode;
    this.#onDisplayModeChange?.(mode);
    if (mode !== "image") return;
    this.viewer.close();
    if (this.isMultiple) this.#keepFocusedImageOnly();
    this.ensureImageSelected();
  }

  /**
   * The focused image alone stays selected (a selection of several images is not shown by the
   * image display); without a focused image to keep, the selection is emptied.
   */
  #keepFocusedImageOnly(): void {
    const id = this.#selectedId;
    const record = this.selectedRecord;
    if (id === null || !record) {
      this.clearSelection();
      return;
    }
    this.#touch();
    this.#selection.replace([refOf(record)]);
    this.#seen.clear();
    this.#seen.set(id, record);
    this.#probeWhole();
  }

  /**
   * In the image display, makes sure an image is selected while the library has some: the first
   * one, or (after the selection was emptied by a removal that could not be followed) the one at
   * the position it was last on. A selection that is only a position (its page was not loaded)
   * gets its image as soon as that page is. Does nothing in the grid, with an empty library, or
   * while a command runs (the library is about to be read again). The screen calls it from an
   * effect, so it reads what decides it.
   */
  ensureImageSelected(): void {
    if (this.displayMode !== "image" || this.#destroyed) return;
    if (this.total === 0 || this.commandBusy) return;
    if (!this.hasSelection) {
      const at = Math.min(this.#reselectAt ?? 0, this.total - 1);
      untrack(() => {
        this.#reselectAt = null;
        this.select(at);
      });
      return;
    }
    if (
      this.#hasFocus &&
      this.#selectedId === null &&
      this.pages.getFresh(this.#knownPosition)
    ) {
      untrack(() => this.#syncFocus());
    }
  }

  /** There is an image before the selected one (the image display can step back). */
  get hasPreviousImage(): boolean {
    const index = this.selectedIndex;
    return index !== null && index > 0;
  }

  /** There is an image after the selected one. */
  get hasNextImage(): boolean {
    const index = this.selectedIndex;
    return index !== null && index < this.total - 1;
  }

  /** Selects the previous (`-1`) or next (`1`) image of the order, in the image display only. */
  stepImage(step: 1 | -1): void {
    if (this.displayMode !== "image") return;
    const index = this.selectedIndex;
    if (index === null) return;
    const target = index + step;
    if (target < 0 || target >= this.total) return;
    this.select(target);
  }

  /** Empties the selection: closes the side panel (and the full screen view, which needs one). */
  clearSelection(): void {
    // In the image display the screen selects an image again: where the selection was tells which.
    this.#reselectAt =
      this.displayMode === "image" && this.#hasFocus
        ? (this.#focusedIndex ?? this.#knownPosition)
        : null;
    this.#touch();
    this.#lookup++;
    this.#hasFocus = false;
    this.#selectedId = null;
    this.#knownRecord = undefined;
    this.#knownPosition = 0;
    this.#positionUnknown = false;
    this.#seen.clear();
    this.#selection.clear();
    this.viewer.close();
  }

  /** Reads the number of images already indexed, then follows (or starts) the scan. */
  async open(): Promise<void> {
    // The grid shows what a previous run indexed while this one is checked or running.
    // The first count also reads the extensions (the library went from nothing to something).
    const stats = this.refreshStats(false);
    await this.scan.attach();
    await stats;
  }

  /** Stops listening and timers. The screen calls it when it goes away. */
  destroy(): void {
    this.#destroyed = true;
    this.#planRequest++;
    this.filterForm.destroy();
    this.#refreshStatsThrottled.cancel();
    this.scan.destroy();
    this.preview.destroy();
    this.identical.destroy();
    this.viewer.destroy();
  }

  /**
   * Reads the number of images. The loaded pages are refreshed when it changed, or when `force`
   * is set (the end of a scan can change rows without changing the count).
   */
  async refreshStats(force: boolean, filterChanged = false): Promise<void> {
    const request = ++this.#statsRequest;
    // The count is read under the filter in force now; one that changes meanwhile numbers a newer
    // request, which makes this answer stale.
    const filter = this.pages.filter;
    try {
      const stats = await getLibraryStats(filter);
      if (this.#destroyed || request !== this.#statsRequest) return;
      const before = this.total;
      const libraryBefore = this.libraryTotal;
      const changed = stats.total !== before;
      this.stats = stats;
      this.statsError = null;
      // The live region only hears of a count that settled: not the progress of a scan.
      if (filterChanged || !this.scan.running) {
        this.settledCounts = {
          total: stats.total,
          libraryTotal: this.libraryTotal,
          filtered: !isEmptyFilter(filter),
        };
      }
      this.pages.setTotal(stats.total);
      this.#syncFocus();
      if (stats.total === 0) {
        if (this.hasSelection) this.clearSelection();
      } else if (
        this.#hasFocus &&
        this.#selectedId === null &&
        this.#knownPosition >= stats.total
      ) {
        this.#dropFocus();
      }
      // The extensions the library has change with the library, not with the filter.
      if (
        !filterChanged &&
        (changed || force || this.libraryTotal !== libraryBefore)
      ) {
        void this.refreshExtensions();
      }
      if (changed || force) {
        // After a change of filter the pages were just dropped: they are already asked for.
        if (!filterChanged) this.pages.invalidate();
        this.#forgetClusters();
        this.#wantLookup();
        // The copies of the selected image may have come or gone, or just been hashed.
        this.identical.refresh();
        // Images only leave the index at the end of a scan; a smaller library says it too.
        if (force || stats.total < before) this.#wantPrune();
      } else if (this.#pruneGaveUp) {
        // The library is quiet again: the check that could not be done is done now.
        this.#wantPrune();
      }
      // A position that could not be found (a failed request) is asked again.
      if (this.#positionUnknown) this.#wantLookup();
      // The record that could not be read again after a cluster change is asked again.
      if (this.#recordStale) void this.#refreshKnownRecord();
    } catch (error) {
      if (this.#destroyed || request !== this.#statsRequest) return;
      this.statsError = toAppError(error);
    }
  }

  /** Changes the order of the grid: the loaded pages are dropped and the grid goes to its top. */
  setSort(sort: ImageSort): void {
    if (sort === this.pages.sort) return;
    this.pages.setSort(sort);
    this.clearSelection();
    // A new order starts again from its first image.
    this.#reselectAt = null;
    this.generation++;
  }

  /**
   * Changes how close two images must be to be grouped by the `similarity` sort, like a sort
   * change when that sort is active. Under another sort it is only remembered for later.
   */
  setSimilarityLevel(level: SimilarityLevel): void {
    // Whatever the caller types say, the backend only ever gets one of the three distances.
    if (!SIMILARITY_LEVELS.includes(level)) return;
    if (level === this.similarityLevel) return;
    this.similarityLevel = level;
    const active = this.pages.sort === "similarity";
    this.pages.setSimilarityDistance(SIMILARITY_DISTANCES[level]);
    if (active) {
      this.clearSelection();
      this.#reselectAt = null;
      this.generation++;
    }
  }

  /**
   * Changes which images the screen is about, like a change of sort: the loaded pages, the
   * selection (so the full screen view too) and the scroll position are dropped, then the number
   * of images is read under the new filter. `filter` is what the backend takes (the form of
   * `filterForm` builds it: use that for anything the user types); a filter that keeps the same
   * images as the one in force does nothing.
   */
  setFilter(filter: ImageFilter): void {
    const next = normaliseFilter(filter) ?? {};
    if (sameFilter(next, this.pages.filter)) return;
    this.filterUsed = true;
    this.pages.setFilter(next);
    this.clearSelection();
    // A new set of images starts again from its first image.
    this.#reselectAt = null;
    this.generation++;
    void this.refreshStats(false, true);
  }

  /** Empties the filter form and applies the empty filter at once (the "Clear filters" buttons). */
  clearFilter(): void {
    this.filterForm.reset();
  }

  /**
   * Reads the extensions of the library again (the checkboxes of the filter). A failure keeps the
   * list it had and is kept in `extensionsError`; the next refresh of the library asks again.
   */
  async refreshExtensions(): Promise<void> {
    const request = ++this.#extensionsRequest;
    try {
      const found = await listExtensions();
      if (this.#destroyed || request !== this.#extensionsRequest) return;
      this.extensionsError = null;
      if (!sameExtensions(this.extensions, found)) this.extensions = found;
    } catch (error) {
      if (this.#destroyed || request !== this.#extensionsRequest) return;
      this.extensionsError = toAppError(error);
    }
  }

  /**
   * Notes a change of the selection by an action: a read of ids asked before it is dropped, the
   * selection is no longer a cluster as such and the failure of a cluster command is forgotten.
   */
  #touch(): number {
    // What a deletion from the full screen view said belongs to the image shown then.
    this.#viewerOutcome = null;
    this.#wholeCluster = null;
    this.clusterError = null;
    this.removalFailure = null;
    return ++this.#op;
  }

  /**
   * Takes the removed images out of the selection: **the selection follows the image**, so the
   * ones that stay selected keep their selection. Nothing left closes the panel and the full
   * screen view; a focused image that was removed leaves the others without an anchor. A read of
   * ids started before is dropped (`#touch`) and a position lookup in flight is superseded
   * (`clearSelection` and `#dropFocus` number the lookups), so none can bring them back.
   */
  #dropRemoved(ids: number[]): void {
    const focus = this.#selectedId;
    let focusRemoved = false;
    for (const id of ids) {
      this.#selection.remove(id);
      this.#seen.delete(id);
      if (id === focus) focusRemoved = true;
    }
    this.#touch();
    if (this.#selection.count === 0) this.clearSelection();
    else if (focusRemoved) this.#dropFocus();
    else this.#reconcile();
  }

  /**
   * The image to show once `id`, the one shown, is gone: the next one in the order (it takes the
   * position of `id`), the previous one when `id` is the last. Only from fresh loaded records, and
   * only when `id` itself is in a fresh page at the position the view shows; `null` otherwise (no
   * neighbour, or one that cannot be told for sure).
   */
  #neighbourOf(id: number): ViewedNeighbour | null {
    const index = this.selectedIndex;
    if (index === null || this.pages.getFresh(index)?.id !== id) return null;
    const next = index + 1 < this.total;
    const position = next ? index : index - 1;
    if (position < 0) return null;
    const record = this.pages.getFresh(next ? index + 1 : index - 1);
    return record && record.id !== id ? { position, record } : null;
  }

  /**
   * The moved (or removed) image of the full screen view or of the image display leaves the
   * selection and, in the same step, its
   * neighbour becomes the selection and the focus, so the view stays open on it (a refresh then
   * finds where it is, like for any selected image). When that cannot be done (no neighbour, the
   * selection is no longer that image, the view closed) it is a plain removal from the selection.
   */
  #dropViewed(
    id: number,
    target: ViewedNeighbour | null,
    deleted: number[],
  ): void {
    const stillViewed =
      target !== null &&
      deleted.length === 1 &&
      deleted[0] === id &&
      this.#singleImageId() === id;
    if (!stillViewed) {
      this.#dropRemoved(deleted);
      return;
    }
    this.#touch();
    this.#selection.replace([refOf(target.record)]);
    this.#seen.clear();
    this.#seen.set(target.record.id, target.record);
    // The position is the one the neighbour has once `id` is gone; the pages say where it is
    // until they are read again.
    this.#setFocus(target.position, target.record);
    // The pages still hold the list from before the move, in which the neighbour is one place too
    // far (or, for the previous image, right): outdated, they stop telling where it is, so the
    // position it has now (`#knownPosition`) is the one shown at once, and the pages are read
    // again (the old ones keep being served meanwhile: no skeleton).
    this.pages.invalidate();
  }

  /**
   * Runs a cluster command, one at a time. A failure keeps the selection as it is and is kept in
   * `clusterError`; one that says the cluster or an image is gone also refreshes the pages, which
   * show stale clusters.
   */
  async #clusterCommand(work: () => Promise<boolean>): Promise<boolean> {
    this.clusterBusy = true;
    try {
      return await work();
    } catch (error) {
      if (this.#destroyed) return false;
      const failure = toAppError(error);
      this.clusterError = failure;
      if (
        failure.code === "cluster_not_found" ||
        failure.code === "image_not_found"
      ) {
        await this.#afterClusterChange();
      }
      return false;
    } finally {
      this.clusterBusy = false;
    }
  }

  /**
   * The clusters changed: the records of the loaded pages are outdated (and, under the `cluster`
   * sort, so is the order). The pages are fetched again, the position of the focused image is
   * looked up like after a scan, and its record is read again (its page may not be loaded).
   * Resolves once that record is read (or could not be), so that the buttons of the panel are not
   * usable on a record that is still the old one.
   */
  async #afterClusterChange(): Promise<void> {
    this.#syncFocus();
    this.pages.invalidate();
    this.#forgetClusters();
    this.#wantLookup();
    await this.#refreshKnownRecord();
  }

  /**
   * Reads the focused image again (what its page says may be outdated, or not loaded). A failure
   * keeps the record that was known and asks again at the next refresh of the library; nothing
   * of it is shown.
   */
  async #refreshKnownRecord(): Promise<void> {
    const id = this.#selectedId;
    if (id === null) {
      this.#recordStale = false;
      return;
    }
    try {
      const image = await getImage(id);
      if (this.#destroyed || id !== this.#selectedId) return;
      this.#recordStale = false;
      if (image !== null) this.#knownRecord = image;
    } catch {
      if (!this.#destroyed && id === this.#selectedId) this.#recordStale = true;
    }
  }

  /** Whether the selection is exactly these images. */
  #selectionIs(ids: number[]): boolean {
    return (
      this.#selection.count === ids.length &&
      ids.every((id) => this.#selection.has(id))
    );
  }

  /** The cluster `id` with its images, read once until the clusters change; `null` if unusable. */
  #readCluster(id: number): Promise<ClusterMembers | null> {
    let read = this.#clusterReads.get(id);
    if (!read) {
      // Few at a time: a cluster can hold a hundred thousand ids.
      if (this.#clusterReads.size >= 3) this.#clusterReads.clear();
      const epoch = this.#clusterEpoch;
      read = getClusterMembers(id).then(
        (found) => (isCompleteCluster(id, found) ? found : null),
        () => null,
      );
      void read.then((found) => {
        if (found === null && epoch === this.#clusterEpoch) {
          this.#clusterReads.delete(id);
        }
      });
      this.#clusterReads.set(id, read);
    }
    return read;
  }

  /** The clusters changed (or may have): what was read of them is not used any more. */
  #forgetClusters(): void {
    this.#clusterReads.clear();
    this.#clusterEpoch++;
  }

  /** The image whose cluster tells whether the selection is a whole cluster. */
  #probeRecord(): ImageRecord | undefined {
    const focused = this.selectedRecord;
    if (focused && this.#selection.has(focused.id)) return focused;
    for (const record of this.#seen.values()) {
      if (this.#selection.has(record.id)) return record;
    }
    return undefined;
  }

  /**
   * Finds out whether the selection is exactly the images of one cluster (`selectionCluster`):
   * the cluster of the focused image is read once (and kept until the clusters change), and
   * compared with the set. An answer that arrives after the selection or the clusters changed is
   * ignored; when it cannot be told, the selection is simply not marked as a cluster (the backend
   * gives a whole cluster back unchanged anyway).
   */
  #probeWhole(): void {
    const count = this.#selection.count;
    const clusterId = this.#probeRecord()?.clusterId ?? null;
    if (count === 0 || clusterId === null) return;
    const op = this.#op;
    const epoch = this.#clusterEpoch;
    void this.#readCluster(clusterId).then((found) => {
      if (found === null || this.#destroyed) return;
      if (op !== this.#op || epoch !== this.#clusterEpoch) return;
      if (found.images.length !== count) return;
      if (!found.images.every((image) => this.#selection.has(image.id))) return;
      this.#wholeCluster = found.cluster;
    });
  }

  /** Where the loaded pages hold the focused image, `undefined` when they do not (or none). */
  #locate():
    { index: number; record: ImageRecord; fresh: boolean } | undefined {
    const id = this.#selectedId;
    return id === null ? undefined : this.pages.locate(id);
  }

  /** Focuses the image at `index` (whose record is `record` when it is loaded), by an action. */
  #setFocus(index: number, record: ImageRecord | undefined): void {
    this.#lookup++;
    this.#hasFocus = true;
    this.#selectedId = record?.id ?? null;
    this.#knownRecord = record;
    this.#knownPosition = index;
    this.#positionUnknown = false;
    this.revealKey++;
  }

  /**
   * Focuses an image known by its id only (the one left selected when others were removed):
   * where it is and what it looks like is found in the loaded pages, otherwise asked. The grid
   * does not scroll to it.
   */
  #focusOnImage(id: number): void {
    const found = this.pages.locate(id);
    this.#lookup++;
    this.#hasFocus = true;
    this.#selectedId = id;
    // The last record seen of it keeps the panel from going blank while it is looked for.
    this.#knownRecord = found?.record ?? this.#seen.get(id);
    if (found?.fresh) this.#knownPosition = found.index;
    // The old position is the one of the image just left: better none than a wrong one.
    this.#positionUnknown = !found?.fresh;
    this.#wantLookup();
  }

  /**
   * The focused image is gone: the selection goes with it when it was the only one, otherwise
   * the others stay selected and there is no anchor any more.
   */
  #dropFocus(): void {
    if (this.#selection.count === 0) {
      this.clearSelection();
      return;
    }
    this.#lookup++;
    this.#hasFocus = false;
    this.#selectedId = null;
    this.#knownRecord = undefined;
    this.#knownPosition = 0;
    this.#positionUnknown = false;
    this.viewer.close();
    this.#reconcile();
  }

  /**
   * Brings the focus in line with the set after it changed: nothing left closes the panel, and
   * one image left is the focused one (the panel shows it as a plain selection).
   */
  #reconcile(): void {
    const count = this.#selection.count;
    if (count === 0) {
      // A focus that is only a position still waits for its image.
      if (this.#selectedId !== null) this.clearSelection();
      return;
    }
    if (count === 1) {
      const only = this.#selection.only;
      if (only !== null && only !== this.#selectedId) this.#focusOnImage(only);
    }
  }

  /** The records of the positions `first` to `last` when all are loaded and up to date. */
  #loadedRange(first: number, last: number): ImageRef[] | null {
    if (last - first >= MAX_LOCAL_RANGE) return null;
    const images: ImageRef[] = [];
    for (let index = first; index <= last; index++) {
      const record = this.pages.getFresh(index);
      if (!record) return null;
      images.push(refOf(record));
    }
    return images;
  }

  /**
   * The images of the positions `first` to `last` of the current order, read from the backend
   * by ranges of `MAX_IDS_PAGE` and **checked**: every block has the number of images asked, no
   * id comes twice, the number of images of the library did not change during the read (and,
   * when it took several blocks, still is the same when it ended: an image inserted or deleted
   * between two blocks shifts the second one). Anything else is `unreliable`: the order moved
   * under the read, and a range with a hole or a repetition must never become a selection.
   * `stale` when the selection changed (or the screen went away) meanwhile.
   */
  async #readRange(
    op: number,
    first: number,
    last: number,
  ): Promise<RangeRead> {
    const sort = this.pages.sort;
    const similarityDistance = this.pages.similarityDistance;
    const filter = this.pages.filter;
    const total = this.total;
    const images: ImageRef[] = [];
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local, not state
    const seen = new Set<number>();
    let blocks = 0;
    for (let offset = first; offset <= last; offset += MAX_IDS_PAGE) {
      const limit = Math.min(MAX_IDS_PAGE, last - offset + 1);
      const chunk = await listImageIds({
        sort,
        offset,
        limit,
        similarityDistance,
        filter,
      });
      if (this.#destroyed || op !== this.#op) return { status: "stale" };
      blocks++;
      if (chunk.length !== limit) return { status: "unreliable" };
      for (const image of chunk) {
        if (seen.has(image.id)) return { status: "unreliable" };
        seen.add(image.id);
        images.push(image);
      }
    }
    if (this.total !== total || this.pages.filter !== filter) {
      return { status: "unreliable" };
    }
    if (blocks > 1) {
      const stats = await getLibraryStats(filter);
      if (this.#destroyed || op !== this.#op) return { status: "stale" };
      if (stats.total !== total) return { status: "unreliable" };
    }
    return { status: "ok", images };
  }

  /** `#readRange`, repeated while its answer is unreliable (at most `MAX_READ_ATTEMPTS` times). */
  async #readReliably(
    op: number,
    first: number,
    last: number,
  ): Promise<RangeRead> {
    let read: RangeRead = { status: "unreliable" };
    for (let attempt = 0; attempt < MAX_READ_ATTEMPTS; attempt++) {
      read = await this.#readRange(op, first, last);
      if (read.status !== "unreliable") return read;
    }
    return read;
  }

  /**
   * Makes the images of a range of the order the selection, once the backend gave them. An answer
   * that cannot be trusted, or a failure, leaves the selection as it is.
   */
  async #applyRange(op: number, first: number, last: number): Promise<void> {
    try {
      const read = await this.#readReliably(op, first, last);
      if (read.status !== "ok") return;
      this.#selection.replace(read.images);
      // The set changed: what was worked out from the old one (a cluster being made) is out of
      // date, like for any other action on the selection.
      this.#touch();
      this.#reconcile();
      this.#probeWhole();
    } catch {
      // The selection stays as it is.
    }
  }

  /**
   * A refresh may have removed images: the selected ones have to be checked. Only a selection of
   * several images is: with one image the lookup of its position already drops it when it is gone.
   */
  #wantPrune(): void {
    if (this.#selection.count < 2) return;
    this.#pruneGaveUp = false;
    this.#pruneWanted = true;
    if (!this.#pruneRunning) void this.#drainPrunes();
  }

  async #drainPrunes(): Promise<void> {
    this.#pruneRunning = true;
    try {
      while (this.#pruneWanted && !this.#destroyed) {
        this.#pruneWanted = false;
        if (this.#selection.count < 2) break;
        await this.#prune();
      }
    } finally {
      this.#pruneRunning = false;
    }
  }

  /**
   * Drops the selected ids the library no longer has (and refreshes the sizes of the others),
   * from the ids of the whole current order. An answer that cannot be trusted (see `#readRange`,
   * tried `MAX_READ_ATTEMPTS` times), or a failure, drops nothing and makes the next refresh of
   * a quiet library do it again (`#pruneGaveUp`); an answer that comes after the selection
   * changed is not used and the check starts again.
   */
  async #prune(): Promise<void> {
    const total = this.total;
    if (total === 0) return;
    try {
      const read = await this.#readReliably(this.#op, 0, total - 1);
      if (this.#destroyed) return;
      if (read.status === "stale") {
        this.#pruneWanted = true;
        return;
      }
      if (read.status === "unreliable") {
        this.#pruneGaveUp = true;
        return;
      }
      const focus = this.#selectedId;
      // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local, not state
      const alive = new Set(read.images.map((image) => image.id));
      this.#selection.retain(read.images);
      if (focus !== null && !alive.has(focus)) this.#dropFocus();
      else this.#reconcile();
    } catch {
      this.#pruneGaveUp = true;
    }
  }

  /**
   * Takes what the loaded pages know before they are refreshed: a focus that is only a position
   * gets its image when that record is loaded (and, as a plain selection, the image is selected),
   * a focused image keeps its latest record and position.
   */
  #syncFocus(): void {
    if (!this.#hasFocus) return;
    if (this.#selectedId === null) {
      const record = this.pages.getFresh(this.#knownPosition);
      if (record) {
        this.#selectedId = record.id;
        this.#knownRecord = record;
        if (this.#selection.count === 0)
          this.#selection.replace([refOf(record)]);
      }
      return;
    }
    const found = this.#locate();
    if (found) {
      // An outdated page must not overwrite what the backend told (the position, and the record
      // read again after a cluster change): it is only taken when nothing else is known.
      if (found.fresh || this.#knownRecord === undefined) {
        this.#knownRecord = found.record;
      }
      if (found.fresh) {
        this.#knownPosition = found.index;
        this.#positionUnknown = false;
        this.#selection.resize(refOf(found.record));
      }
    }
  }

  /**
   * A refresh changed the list: the position of the focused image has to be checked. One lookup
   * runs at a time (a slow answer is never discarded by the next refresh, and requests do not
   * pile up): what was wanted meanwhile runs once it ends, with the state of that moment.
   */
  #wantLookup(): void {
    if (this.#selectedId === null) return;
    this.#lookupWanted = true;
    if (!this.#lookupRunning) void this.#drainLookups();
  }

  async #drainLookups(): Promise<void> {
    this.#lookupRunning = true;
    try {
      while (this.#lookupWanted && !this.#destroyed) {
        this.#lookupWanted = false;
        await this.#follow();
      }
    } finally {
      this.#lookupRunning = false;
    }
  }

  /**
   * Finds where the focused image is now, once the pages have caught up with the refresh: from
   * an up to date page when one holds it, otherwise by asking the backend. Drops the focus (and
   * the selection when it was the only image) when the library no longer has the image. An answer
   * that arrives after the selection or the order changed is ignored; a failure keeps the
   * selection (the next refresh asks again).
   */
  async #follow(): Promise<void> {
    const request = ++this.#lookup;
    const stale = (): boolean => this.#destroyed || request !== this.#lookup;
    try {
      await this.pages.whenIdle();
      if (stale()) return;
      const id = this.#selectedId;
      if (id === null) return;
      const found = this.#locate();
      if (found?.fresh) {
        this.#knownRecord = found.record;
        this.#knownPosition = found.index;
        this.#positionUnknown = false;
        return;
      }
      const position = await getImagePosition(id, {
        sort: this.pages.sort,
        similarityDistance: this.pages.similarityDistance,
        filter: this.pages.filter,
      });
      if (stale()) return;
      if (position !== null) {
        this.#knownPosition = position;
        this.#positionUnknown = false;
        // An image focused by its id only (the one left of a selection) has no record yet.
        if (this.#knownRecord === undefined) {
          const image = await getImage(id);
          if (stale()) return;
          if (image !== null) this.#knownRecord = image;
        }
        return;
      }
      // "Not found" is also what a library that changes under a `similarity` request answers.
      const image = await getImage(id);
      if (stale()) return;
      if (image === null) {
        this.#selection.remove(id);
        this.#dropFocus();
      }
    } catch {
      // The selection stays as it is.
    }
  }
}
