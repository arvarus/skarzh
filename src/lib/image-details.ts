import { formatDateTime, t, type SimpleKey } from "#lib/i18n/index.ts";
import { formatBytes, formatExactBytes } from "./format";
import type { ImageRecord } from "./library";
import { folderOf } from "./library-messages";

/** One line of the details of the side panel: a catalogue label and the value to show. */
export interface DetailRow {
  /** Stable identifier of the row (also used as the key in lists). */
  id: string;
  label: SimpleKey;
  /** The text to show, already localised. */
  value: string;
  /** The image has no such information: `value` is the "not available" text. */
  missing: boolean;
}

const ORIENTATION_KEYS = {
  1: "details.orientation.1",
  2: "details.orientation.2",
  3: "details.orientation.3",
  4: "details.orientation.4",
  5: "details.orientation.5",
  6: "details.orientation.6",
  7: "details.orientation.7",
  8: "details.orientation.8",
} as const satisfies Record<number, SimpleKey>;

function orientationText(orientation: number): string {
  return Object.hasOwn(ORIENTATION_KEYS, orientation)
    ? t(ORIENTATION_KEYS[orientation as keyof typeof ORIENTATION_KEYS])
    : String(orientation);
}

/** Make and model on one line, without repeating the make when the model starts with it. */
export function cameraText(
  make: string | null,
  model: string | null,
): string | null {
  const parts = [make?.trim(), model?.trim()].filter(
    (part): part is string => !!part,
  );
  if (
    parts.length === 2 &&
    parts[1].toLowerCase().startsWith(parts[0].toLowerCase())
  ) {
    return parts[1];
  }
  return parts.length > 0 ? parts.join(" ") : null;
}

/**
 * The details of an image that the index holds, in display order: location (the folder), size,
 * pixel dimensions, format, date taken, camera, orientation and modification date. The file name
 * is the heading of the panel, not a row. Anything the index does not know is marked `missing`.
 */
export function imageDetails(record: ImageRecord): DetailRow[] {
  const unknown = t("details.unknown");
  const row = (
    id: string,
    label: SimpleKey,
    value: string | null,
  ): DetailRow => ({
    id,
    label,
    value: value ?? unknown,
    missing: value === null,
  });
  const hasSize = record.width !== null && record.height !== null;
  return [
    row("location", "details.location", folderOf(record.path) || null),
    row(
      "size",
      "details.size",
      t("details.size.value", {
        size: formatBytes(record.size),
        bytes: formatExactBytes(record.size),
      }),
    ),
    row(
      "dimensions",
      "details.dimensions",
      hasSize
        ? t("details.dimensions.value", {
            width: String(record.width),
            height: String(record.height),
          })
        : null,
    ),
    row("format", "details.format", record.format?.toUpperCase() ?? null),
    row(
      "dateTaken",
      "details.dateTaken",
      record.dateTaken ? formatDateTime(record.dateTaken) : null,
    ),
    row(
      "camera",
      "details.camera",
      cameraText(record.cameraMake, record.cameraModel),
    ),
    row(
      "orientation",
      "details.orientation",
      record.orientation === null ? null : orientationText(record.orientation),
    ),
    row(
      "modified",
      "details.modified",
      record.modifiedMs > 0 ? formatDateTime(record.modifiedMs) : null,
    ),
  ];
}
