import { convertFileSrc } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  AppFailure,
  invokeCommand,
  toAppError,
  type AppError,
} from "./session";

/** Step of a scan: walking the folders, then decoding, thumbnails, hashes and index updates. */
export type ScanPhase = "scanning" | "indexing";

/**
 * Progress of a scan (`scan://progress`, and `progress` of a running {@link ScanStatus}).
 * `total` is `null` while it is not known yet (the `scanning` phase).
 */
export interface ScanProgress {
  phase: ScanPhase;
  done: number;
  total: number | null;
}

/** Something the scan could not read; the folder or file it is about is in `path`. */
export type ScanWarning =
  | { code: "input_missing"; path: string }
  | { code: "input_not_a_directory"; path: string }
  | { code: "unreadable"; path: string; reason: string }
  | { code: "non_unicode_path"; path: string };

/** What a scan did (`scan://finished`; `cancelled` is set when it was stopped). */
export interface ScanSummary {
  /** Supported image files found in the input folders. */
  found: number;
  /** Files that were not in the index and were processed. */
  new: number;
  /** Files whose row was recomputed. */
  updated: number;
  /** Files whose row was reused as is. */
  unchanged: number;
  /** Rows deleted because their file is gone. */
  removed: number;
  /** Files processed in this run that ended with an error recorded. */
  failed: number;
  cancelled: boolean;
  thumbnailsWritten: number;
  warnings: ScanWarning[];
}

/** State of the scan job (`scan_status`). */
export type ScanStatus =
  | { state: "idle" }
  | {
      state: "running";
      /** Latest report (not throttled); `null` before the first one. */
      progress: ScanProgress | null;
      /** A cancel was requested and the job has not stopped yet. */
      cancelling: boolean;
    }
  | { state: "finished"; summary: ScanSummary }
  | { state: "failed"; error: AppError }
  | { state: "cancelled"; summary: ScanSummary };

/**
 * Row counts of the index (`library_stats`). Under a filter `total`, `failed` and `hashed` count
 * the images that pass it (`total` is the length of the order the screen shows).
 */
export interface LibraryStats {
  total: number;
  /** Images that could not be processed (`error` is set). */
  failed: number;
  /** Images with a perceptual hash. */
  hashed: number;
  /** Images of the whole library, whatever the filter (the "M" of "N of M"). */
  libraryTotal: number;
}

/** Which images a filter keeps by their date taken: all, only the dated ones, or the undated ones. */
export type DateTakenFilter = "any" | "present" | "absent";

/**
 * Which images of the library the lists, ranges, positions and counts take into account
 * (`filter` of `library_list`, `library_ids`, `library_position` and `library_stats`). Every field
 * is optional and the criteria combine with AND; see "Filters" in the README. The wrappers send it
 * through {@link normaliseFilter}: the backend takes a filter with empty values as no criterion,
 * but a request without one is cheaper.
 */
export interface ImageFilter {
  /** `present` and `absent` keep the images with and without a date taken (default `any`). */
  dateTaken?: DateTakenFilter;
  /** First day kept, `YYYY-MM-DD`, inclusive; an image without a date is out. */
  takenFrom?: string;
  /** Last day kept, `YYYY-MM-DD`, inclusive; an image without a date is out. */
  takenTo?: string;
  /** Smallest file size kept, in bytes, inclusive. */
  minSize?: number;
  /** Largest file size kept, in bytes, inclusive. */
  maxSize?: number;
  /** Pattern for the whole file name: `*` any run of characters, `?` one character. */
  name?: string;
  /** Extensions kept, lower case, without the dot. */
  extensions?: string[];
}

/** The longest name pattern, in characters (the backend refuses a longer one). */
export const MAX_FILTER_NAME_LENGTH = 255;

/** The most extensions a filter lists (the backend refuses more). */
export const MAX_FILTER_EXTENSIONS = 64;

/**
 * The filter as it goes on the wire, or `undefined` when it keeps every image: no `any`, no empty
 * name, no empty list; extensions sorted and each once (so that two filters that keep the same
 * images compare equal). Never changes `filter`.
 */
export function normaliseFilter(
  filter: ImageFilter | null | undefined,
): ImageFilter | undefined {
  if (!filter) return undefined;
  const wire: ImageFilter = {};
  if (filter.dateTaken === "present" || filter.dateTaken === "absent") {
    wire.dateTaken = filter.dateTaken;
  }
  if (filter.takenFrom) wire.takenFrom = filter.takenFrom;
  if (filter.takenTo) wire.takenTo = filter.takenTo;
  if (typeof filter.minSize === "number") wire.minSize = filter.minSize;
  if (typeof filter.maxSize === "number") wire.maxSize = filter.maxSize;
  if (filter.name) wire.name = filter.name;
  if (filter.extensions && filter.extensions.length > 0) {
    wire.extensions = [...new Set(filter.extensions)].sort();
  }
  return Object.keys(wire).length > 0 ? wire : undefined;
}

/** Whether the filter keeps every image (nothing set, or only values that are no criterion). */
export function isEmptyFilter(filter: ImageFilter | null | undefined): boolean {
  return normaliseFilter(filter) === undefined;
}

/** Whether two filters keep the same images (after {@link normaliseFilter}). */
export function sameFilter(
  a: ImageFilter | null | undefined,
  b: ImageFilter | null | undefined,
): boolean {
  return (
    JSON.stringify(normaliseFilter(a) ?? {}) ===
    JSON.stringify(normaliseFilter(b) ?? {})
  );
}

/** An extension of the library with its number of images (`library_extensions`). */
export interface ExtensionCount {
  /** Lower case, without the dot. */
  extension: string;
  /** Visible images of the library with that extension. */
  count: number;
}

/** An indexed image (`library_list`, `library_get`). */
export interface ImageRecord {
  id: number;
  /** Absolute path of the photo. */
  path: string;
  /** Size in bytes. */
  size: number;
  /** Pixel size after the EXIF orientation is applied. */
  width: number | null;
  height: number | null;
  /** `jpeg`, `png`, `webp` or `tiff`. */
  format: string | null;
  /** `YYYY-MM-DDTHH:MM:SS`, followed by the UTC offset when the file has one. */
  dateTaken: string | null;
  cameraMake: string | null;
  cameraModel: string | null;
  /** EXIF orientation, 1 to 8. */
  orientation: number | null;
  /** File name of the thumbnail in the session thumbnails folder. */
  thumbnail: string | null;
  /** Absolute path of the thumbnail file, for {@link thumbnailUrl}; `null` without thumbnail. */
  thumbnailPath: string | null;
  /** Perceptual hash, 16 hexadecimal digits. */
  dhash: string | null;
  /** `<code>: <message>` when the image could not be processed. */
  error: string | null;
  /** RFC 3339 UTC. */
  scannedAt: string;
  /** Modification time of the file when it was indexed, in milliseconds since the Unix epoch. */
  modifiedMs: number;
  /**
   * The cluster the image is in (an image is in at most one), `null` when in none. The id is also
   * the number of the cluster: it is never reused within a session.
   */
  clusterId: number | null;
  /** The name the user gave to that cluster, `null` while it has none (and without a cluster). */
  clusterName: string | null;
}

/** A cluster, as the cluster commands return it. */
export interface Cluster {
  /** Creation order, never reused within a session; shown as the number of an unnamed cluster. */
  id: number;
  /** The name the user gave, `null` while the cluster has none. */
  name: string | null;
  /** Number of images of the cluster. */
  size: number;
}

/** The most images a cluster can be made of at once (`cluster_create`). */
export const MAX_CLUSTER_IMAGES = 100_000;

/** The longest name of a cluster, in characters (after trimming). */
export const MAX_CLUSTER_NAME_LENGTH = 80;

/** The most images that can be removed from the session at once (`library_remove`). */
export const MAX_REMOVED_IMAGES = 100_000;

/**
 * The most images one `library_delete` call takes (each file is a trip to the shell): a bigger
 * selection is sent in several calls, one after the other (`LibraryView.deleteSelection`).
 */
export const MAX_DELETED_IMAGES = 10_000;

/**
 * Order of {@link listImages}: by path, by date taken (oldest first, undated last), by
 * similarity (near-duplicate images next to each other, see {@link SimilarityLevel}), or by
 * cluster (the clusters in the order they were made, their images by path, then the images that
 * are in none, by path).
 */
export type ImageSort = "path" | "dateTaken" | "similarity" | "cluster";

/** Largest page the backend returns; a bigger `limit` is lowered to it. */
export const MAX_PAGE_SIZE = 1000;

/** Largest range of {@link listImageIds} the backend returns in one call. */
export const MAX_IDS_PAGE = 50_000;

/** Default Hamming distance under which two images are duplicates. */
export const DEFAULT_MAX_DISTANCE = 5;

/**
 * How close two images must be to sit in the same group of the `similarity` sort, as a Hamming
 * distance between their perceptual hashes (0 to 64): `strict` keeps only the almost identical
 * copies, `standard` also groups a resized or recompressed one, `wide` also lightly edited or
 * cropped ones, at the price of some false groups. These are the only values the front end sends.
 */
export const SIMILARITY_DISTANCES = {
  strict: 2,
  standard: DEFAULT_MAX_DISTANCE,
  wide: 10,
} as const;

/** A level of the similarity sort. */
export type SimilarityLevel = keyof typeof SIMILARITY_DISTANCES;

/** The levels, from the tightest to the loosest (the order of the selector). */
export const SIMILARITY_LEVELS: readonly SimilarityLevel[] = [
  "strict",
  "standard",
  "wide",
];

/** The level selected when the similarity sort is first chosen. */
export const DEFAULT_SIMILARITY_LEVEL: SimilarityLevel = "standard";

/** Names of the events a scan emits. */
export const SCAN_EVENTS = {
  progress: "scan://progress",
  finished: "scan://finished",
  failed: "scan://failed",
} as const;

/**
 * Starts the scan of the current session and resolves at once: follow it with the `onScan*`
 * helpers or {@link getScanStatus}. Fails with `no_session` or `scan_already_running`.
 */
export function startScan(): Promise<void> {
  return invokeCommand<void>("scan_start");
}

/** Asks the running scan to stop; it ends with `scan://finished` (`cancelled: true`). */
export function cancelScan(): Promise<void> {
  return invokeCommand<void>("scan_cancel");
}

/** The state of the scan job, with the latest progress while it runs. */
export function getScanStatus(): Promise<ScanStatus> {
  return invokeCommand<ScanStatus>("scan_status");
}

/**
 * Number of images in the index (all zero before the first scan). With a `filter` that keeps some
 * images out, `total`, `failed` and `hashed` count the images that pass it and `libraryTotal`
 * still counts the whole library.
 */
export function getLibraryStats(filter?: ImageFilter): Promise<LibraryStats> {
  const wire = normaliseFilter(filter);
  return invokeCommand<LibraryStats>(
    "library_stats",
    wire ? { filter: wire } : undefined,
  );
}

/**
 * The extensions of the images of the whole library (not of a filtered set: the checkboxes of the
 * filter list what exists), lower case without the dot, with their number of images, by
 * extension. Images without an extension are not listed; empty before the first scan.
 */
export function listExtensions(): Promise<ExtensionCount[]> {
  return invokeCommand<ExtensionCount[]>("library_extensions");
}

/**
 * A page of images: `limit` of them (at most {@link MAX_PAGE_SIZE}) after the first `offset`.
 * Empty before the first scan. Defaults: sorted by path, from the start, one full page.
 * `similarityDistance` (0 to 64, see {@link SIMILARITY_DISTANCES}) is only sent for the
 * `similarity` sort, which uses the backend default (5) without it; a value out of range fails
 * with `invalid_argument`. While a scan runs a `similarity` page can hold fewer than `limit`
 * images. With a `filter` (sent only when it keeps some images out, see {@link normaliseFilter})
 * `offset` and `limit` count the images that pass it; an invalid one fails with
 * `invalid_argument`.
 */
export function listImages(
  options: {
    sort?: ImageSort;
    offset?: number;
    limit?: number;
    similarityDistance?: number;
    filter?: ImageFilter;
  } = {},
): Promise<ImageRecord[]> {
  const { sort, offset, limit, similarityDistance, filter } = options;
  return invokeCommand<ImageRecord[]>("library_list", {
    sort,
    offset,
    limit,
    similarityDistance: sort === "similarity" ? similarityDistance : undefined,
    filter: normaliseFilter(filter),
  });
}

/** An image reduced to what a selection needs (`library_ids`). */
export interface ImageRef {
  id: number;
  /** Size of the file in bytes. */
  size: number;
}

/**
 * The ids and sizes of the images at the positions `offset` to `offset + limit` of the order of
 * {@link listImages} (same `sort` and `similarityDistance` rules), without their records: the
 * way to select a range of images, or all of them, whether their pages are loaded or not. `limit`
 * is capped at {@link MAX_IDS_PAGE} per call (ask again from `offset + limit` for the rest). Empty
 * past the end of the order; for the `similarity` sort the answer can be shorter than `limit`
 * while a scan runs. With a `filter` the range counts the images that pass it, like
 * {@link listImages}.
 */
export function listImageIds(
  options: {
    sort?: ImageSort;
    offset?: number;
    limit?: number;
    similarityDistance?: number;
    filter?: ImageFilter;
  } = {},
): Promise<ImageRef[]> {
  const { sort, offset, limit, similarityDistance, filter } = options;
  return invokeCommand<ImageRef[]>("library_ids", {
    sort,
    offset,
    limit,
    similarityDistance: sort === "similarity" ? similarityDistance : undefined,
    filter: normaliseFilter(filter),
  });
}

/** One image by id, or `null` when there is none. */
export function getImage(id: number): Promise<ImageRecord | null> {
  return invokeCommand<ImageRecord | null>("library_get", { id });
}

/**
 * Where an image is in the order of {@link listImages} for the same `sort`, `similarityDistance`
 * and `filter`: the `offset` at which a page returns it, or `null` when it is not in the library
 * or does not pass the filter. For the `similarity` sort `null` is also what a library that
 * changes under the request gives, so ask {@link getImage} (which has no filter) before
 * concluding that the image is gone.
 */
export function getImagePosition(
  id: number,
  options: {
    sort?: ImageSort;
    similarityDistance?: number;
    filter?: ImageFilter;
  } = {},
): Promise<number | null> {
  const { sort, similarityDistance, filter } = options;
  return invokeCommand<number | null>("library_position", {
    id,
    sort,
    similarityDistance: sort === "similarity" ? similarityDistance : undefined,
    filter: normaliseFilter(filter),
  });
}

/** The most images `library_identical` lists: the backend cuts the answer there, silently. */
export const MAX_IDENTICAL_IMAGES = 100;

/** An image that is byte for byte the same file content as another (`library_identical`). */
export interface IdenticalImage {
  id: number;
  /** Path of the file. */
  path: string;
}

/**
 * The other images of the library whose file holds exactly the same bytes as image `id`, ordered
 * by path (at most {@link MAX_IDENTICAL_IMAGES}, cut without a sign). Empty when there is none,
 * when the image is unknown or removed, and while its content has not been hashed yet (the scan
 * does it, an index from an older version gets its hashes at the next scan).
 */
export function getIdenticalImages(id: number): Promise<IdenticalImage[]> {
  return invokeCommand<IdenticalImage[]>("library_identical", { id });
}

/**
 * Makes one new cluster of the images with these ids (`MAX_CLUSTER_IMAGES` at most): images that
 * were in another cluster move, and a cluster left without images disappears. Ids the library no
 * longer has are skipped. Fails with `invalid_argument` (none, or too many) and `image_not_found`
 * (none of them is in the library).
 */
export function createCluster(ids: number[]): Promise<Cluster> {
  return invokeCommand<Cluster>("cluster_create", { ids });
}

/**
 * Gives a cluster a name (trimmed, 1 to {@link MAX_CLUSTER_NAME_LENGTH} characters, `invalid_argument`
 * otherwise), or back its automatic name when `name` is `null` or empty. Fails with
 * `cluster_not_found`.
 */
export function renameCluster(
  id: number,
  name: string | null,
): Promise<Cluster> {
  return invokeCommand<Cluster>("cluster_rename", { id, name });
}

/** Dissolves a cluster: its images stay in the library. Fails with `cluster_not_found`. */
export function dissolveCluster(id: number): Promise<void> {
  return invokeCommand<void>("cluster_dissolve", { id });
}

/** A cluster with its images (`cluster_members`). */
export interface ClusterMembers {
  cluster: Cluster;
  /** The images by path, with their sizes: `cluster.size` of them (read in one snapshot). */
  images: ImageRef[];
}

/**
 * A cluster and the ids and sizes of its images, by path (what a selection needs). Fails with
 * `cluster_not_found`.
 */
export function getClusterMembers(id: number): Promise<ClusterMembers> {
  return invokeCommand<ClusterMembers>("cluster_members", { id });
}

/** What `library_remove` answers: the number of the removal (for the undo) and its size. */
export interface Removal {
  /** Never reused within a session; `restoreRemoval` takes it. */
  removalId: number;
  /** How many images were hidden (ids unknown or already removed are skipped). */
  removed: number;
}

/**
 * Removes the images with these ids from the session (`MAX_REMOVED_IMAGES` at most, distinct):
 * they leave every list, count and cluster until the session is reset or the removal is undone;
 * no file is touched. Fails with `invalid_argument` (none, or too many) and `image_not_found`
 * (none of them is in the library). Only the last removal can be undone.
 */
export function removeImages(ids: number[]): Promise<Removal> {
  return invokeCommand<Removal>("library_remove", { ids });
}

/**
 * Undoes a removal: its images are in the library again (same ids, same clusters). Resolves with
 * how many came back, `0` for a removal that can no longer be undone (a newer one was made, it
 * was undone already, or the session was reset): not an error.
 */
export function restoreRemoval(
  removalId: number,
): Promise<{ restored: number }> {
  return invokeCommand<{ restored: number }>("library_restore", {
    removalId,
  });
}

/** An image `library_delete` left untouched, and why (an error code of the README). */
export interface DeleteFailure {
  id: number;
  /** `image_not_found`, `file_not_found`, `outside_input_folders`, `not_a_regular_file`, ... */
  code: string;
}

/** What `library_delete` answers, both lists in the order of the ids given (each id once). */
export interface DeleteResult {
  /** The images whose file is in the Recycle Bin: they are no longer in the library. */
  deleted: number[];
  /** The images that stayed exactly as they were. */
  failed: DeleteFailure[];
}

/**
 * Moves the files of these images to the **Windows Recycle Bin** (`MAX_DELETED_IMAGES` at most
 * per call, none or more fails with `invalid_argument`) and removes the images from the library.
 * Never a permanent delete, and the only call that changes a user file. An image that could not
 * be moved is in `failed` and untouched; the call itself fails only as a whole (`no_session`, an
 * index code, `delete_cancelled` when a session reset began meanwhile: the files already moved
 * are in the bin). It takes a while (one trip to the shell per file).
 */
export function deleteImages(ids: number[]): Promise<DeleteResult> {
  return invokeCommand<DeleteResult>("library_delete", { ids });
}

/**
 * The most images one `library_transfer_plan` or `library_transfer` call takes (each file is
 * copied, read back and possibly hashed again): a bigger selection is sent in several calls, one
 * after the other (`LibraryView.planTransfer`, `transferSelection`).
 */
export const MAX_TRANSFERRED_IMAGES = 1000;

/** What a transfer does with the files: copy them, or copy them and send the originals to the bin. */
export type TransferOperation = "copy" | "move";

/** What to do with an image whose destination already holds another file (never overwrite). */
export type ConflictChoice = "skip" | "keepBoth";

/** What the plan found at the target of an image. */
export type PlanStatus = "ready" | "alreadyThere" | "conflict" | "error";

/** One line of the plan of `library_transfer_plan`, in the order of the ids asked. */
export interface PlannedImage {
  id: number;
  status: PlanStatus;
  /** The error code of an `error` status, `null` otherwise. */
  code: string | null;
  /** The path the file would get, `null` when it could not be worked out. */
  target: string | null;
  /** The path uses the modification date of the file: the image has no date taken. */
  dateFallback: boolean;
}

/** An image that is at the destination. */
export interface TransferredImage {
  id: number;
  /** Where the file is (with `keepBoth`, the name it got). */
  target: string;
  /** The very same file was already there: nothing was written. */
  existing: boolean;
  /**
   * `move` only: the copy is there but the original could not go to the Recycle Bin (an error
   * code): the image stays in the library.
   */
  sourceError: string | null;
}

/** An image the call did not handle, without it being a failure. */
export interface SkippedImage {
  id: number;
  /** `conflict` (another file there and no choice), `skip` (the choice) or `cancelled` (a reset began). */
  reason: "conflict" | "skip" | "cancelled";
}

/** An image that could not be sent: nothing was written for it and its original is untouched. */
export interface TransferFailure {
  id: number;
  code: string;
}

/** What `library_transfer` answers, each list in the order of the ids given. */
export interface TransferResult {
  transferred: TransferredImage[];
  skipped: SkippedImage[];
  failed: TransferFailure[];
}

/**
 * Reads what a transfer of these images would do (`MAX_TRANSFERRED_IMAGES` at most per call, none
 * or more fails with `invalid_argument`): one line per image, in the order of the ids, with the
 * state of its target (`ready`, `alreadyThere`, `conflict`, or an `error` with its code), the path
 * it would get and whether that path uses the modification date. Writes nothing, not even the
 * output folder.
 */
export function getTransferPlan(
  ids: number[],
  operation: TransferOperation,
): Promise<PlannedImage[]> {
  return invokeCommand<PlannedImage[]>("library_transfer_plan", {
    ids,
    operation,
  });
}

/**
 * Copies or moves the files of these images to the destination folder (`MAX_TRANSFERRED_IMAGES`
 * at most per call). `conflictChoices` maps an image id to what to do when another file is at its
 * target (`keepBoth` writes the copy next to it); a conflict without a choice is skipped, and
 * nothing is ever overwritten. A `move` sends the originals to the Windows Recycle Bin once their
 * copy is verified. Files already written are always reported: the call fails as a whole only
 * when nothing was done (`invalid_argument`, `no_session`, an index code, `transfer_cancelled`).
 */
export function transferImages(
  ids: number[],
  operation: TransferOperation,
  conflictChoices: Record<number, ConflictChoice> = {},
): Promise<TransferResult> {
  return invokeCommand<TransferResult>("library_transfer", {
    ids,
    operation,
    conflictChoices,
  });
}

/**
 * Groups of duplicate images, as lists of ids (largest group first). Two images are duplicates
 * when their hashes differ by at most `maxDistance` bits (0 to 64, default
 * {@link DEFAULT_MAX_DISTANCE}); a value out of range fails with `invalid_argument`.
 */
export function getDuplicateGroups(maxDistance?: number): Promise<number[][]> {
  return invokeCommand<number[][]>("duplicate_groups", { maxDistance });
}

/**
 * The preview of an image (1600 px at most on the longest side, orientation applied), made by
 * the backend on demand and kept until the session is reset: resolves with the absolute path of
 * the JPEG, to give to {@link previewUrl}. Fails with `image_not_found`, one of the decoding
 * errors of an image (`io`, `unsupported_format`, `too_large`, `decode`) or `preview_cancelled`
 * (the session was reset meanwhile).
 */
export function getPreview(id: number): Promise<string> {
  return invokeCommand<string>("library_preview", { id });
}

/**
 * The URL to give to an `<img>` for a preview path from {@link getPreview} (served by the asset
 * protocol, which only reaches the session thumbnails and previews folders).
 */
export function previewUrl(path: string): string {
  return convertFileSrc(path);
}

/**
 * The URL to give to an `<img>` for the thumbnail of an image (served by the asset protocol,
 * which only reaches the session thumbnails folder), or `null` when it has none.
 */
export function thumbnailUrl(
  image: Pick<ImageRecord, "thumbnailPath">,
): string | null {
  return image.thumbnailPath === null
    ? null
    : convertFileSrc(image.thumbnailPath);
}

async function subscribe<T>(
  event: string,
  handler: (payload: T) => void,
): Promise<UnlistenFn> {
  try {
    return await listen<T>(event, (message) => handler(message.payload));
  } catch (error) {
    throw new AppFailure(toAppError(error));
  }
}

/** Listens to the (throttled) progress of the scan. Resolves with the function that stops it. */
export function onScanProgress(
  handler: (progress: ScanProgress) => void,
): Promise<UnlistenFn> {
  return subscribe(SCAN_EVENTS.progress, handler);
}

/** Listens to the end of a scan, finished or cancelled (`summary.cancelled`). */
export function onScanFinished(
  handler: (summary: ScanSummary) => void,
): Promise<UnlistenFn> {
  return subscribe(SCAN_EVENTS.finished, handler);
}

/** Listens to a scan that failed as a whole (`code` and `message`, see the README). */
export function onScanFailed(
  handler: (error: AppError) => void,
): Promise<UnlistenFn> {
  return subscribe(SCAN_EVENTS.failed, handler);
}
