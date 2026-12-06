import { t, type SimpleKey } from "#lib/i18n/index.ts";
import { errorMessageKey } from "./errors";
import type { ImageRecord, ScanWarning } from "./library";
import type { FilterErrorCode } from "./library-filter.svelte";
import type { AppError } from "./session";

/**
 * Codes the backend gives to an image it could not process (the part before the colon of the
 * `error` column, see "Index" in the README). Adding one to the backend means adding it here.
 */
export type KnownImageErrorCode =
  "io" | "unsupported_format" | "too_large" | "decode" | "thumbnail";

/** Message of each code of an image error. */
export const IMAGE_ERROR_KEYS: Record<KnownImageErrorCode, SimpleKey> = {
  io: "image.error.io",
  unsupported_format: "image.error.unsupported_format",
  too_large: "image.error.too_large",
  decode: "image.error.decode",
  thumbnail: "image.error.thumbnail",
};

function isKnownImageError(code: string): code is KnownImageErrorCode {
  return Object.hasOwn(IMAGE_ERROR_KEYS, code);
}

/**
 * The code of the `error` of an image record (`"<code>: <message>"`): `null` when the text does
 * not have that shape. The message after the colon is a developer text, never shown.
 */
export function parseImageError(error: string): string | null {
  const match = /^([a-z][a-z_]*):/.exec(error);
  return match ? match[1] : null;
}

/** Message key of an image error: its code's, the generic one for a code that is not known. */
export function imageErrorKey(error: string): SimpleKey {
  const code = parseImageError(error);
  return code !== null && isKnownImageError(code)
    ? IMAGE_ERROR_KEYS[code]
    : "image.error.unknown";
}

/**
 * Message key of the failure of `library_preview`: its error code's message, except for `io`
 * (the original could not be read, or the preview could not be saved), which gets a text that
 * says so instead of the one about the application data folder.
 */
export function previewErrorKey(error: AppError): SimpleKey {
  return error.code === "io" ? "preview.error.io" : errorMessageKey(error);
}

/** Message key of each kind of scan warning. */
export const SCAN_WARNING_KEYS: Record<ScanWarning["code"], SimpleKey> = {
  input_missing: "scan.warning.input_missing",
  input_not_a_directory: "scan.warning.input_not_a_directory",
  unreadable: "scan.warning.unreadable",
  non_unicode_path: "scan.warning.non_unicode_path",
};

/** Message key of a scan warning (the generic one for a code a newer backend may add). */
export function scanWarningKey(warning: { code: string }): SimpleKey {
  return Object.hasOwn(SCAN_WARNING_KEYS, warning.code)
    ? SCAN_WARNING_KEYS[warning.code as ScanWarning["code"]]
    : "scan.warning.unknown";
}

/** The name of a file, from its Windows (or POSIX) path. */
export function fileName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/** The folder of a file, from its Windows (or POSIX) path: everything before the last separator. */
export function folderOf(path: string): string {
  const cut = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  if (cut < 0) return "";
  // Keep the separator of a root ("C:\"): "C:" alone is the current folder of the drive.
  return /^[A-Za-z]:$/.test(path.slice(0, cut))
    ? path.slice(0, cut + 1)
    : path.slice(0, cut);
}

/**
 * What to call a cluster: the name the user gave it, or "Cluster {number}" while it has none (the
 * id is the number: it is never reused within a session).
 */
export function clusterDisplayName(cluster: {
  id: number;
  name: string | null;
}): string {
  return cluster.name ?? t("cluster.auto", { n: cluster.id });
}

/** The cluster an image is in, `null` when it is in none. */
export function clusterOf(
  record: Pick<ImageRecord, "clusterId" | "clusterName"> | undefined,
): { id: number; name: string | null } | null {
  return record && record.clusterId !== null
    ? { id: record.clusterId, name: record.clusterName }
    : null;
}

/** Message key of each way a field of the filter can be wrong. */
export const FILTER_ERROR_KEYS: Record<FilterErrorCode, SimpleKey> = {
  date: "library.filter.error.date",
  dateIncomplete: "library.filter.error.dateIncomplete",
  dateOrder: "library.filter.error.dateOrder",
  size: "library.filter.error.size",
  sizeOrder: "library.filter.error.sizeOrder",
  nameTooLong: "library.filter.error.nameTooLong",
  nameControl: "library.filter.error.nameControl",
  tooManyExtensions: "library.filter.error.tooManyExtensions",
};
