import type { PreviewState } from "./image-preview.svelte";
import { thumbnailUrl, type ImageRecord } from "./library";

/** What the browser did with the images shown so far (it only tells through events). */
export interface ImageOutcomes {
  /** The preview URL that finished loading. */
  loadedUrl: string | null;
  /** The preview URL the browser could not display. */
  failedUrl: string | null;
  /** The thumbnail URL the browser could not display. */
  failedThumbnail: string | null;
}

/** What to draw for the large preview of an image: the side panel and the full screen view share it. */
export interface PreviewDisplay {
  /** The thumbnail URL, `null` when the image has none. */
  thumbnail: string | null;
  /** The preview URL once the backend made it, `null` before. */
  previewSrc: string | null;
  /** The preview is loaded and visible. */
  shown: boolean;
  /** The browser could not display the preview. */
  displayFailed: boolean;
  /** The thumbnail is drawn (under the preview, blurred while it loads). */
  showThumbnail: boolean;
  /** Something is still on its way: the preview is being made or loaded. */
  pending: boolean;
}

/**
 * Works out what to draw for the preview of `record` from the state the backend reports and
 * from what the browser did with the URLs. `record` is `undefined` while its page of the grid is
 * not loaded yet.
 */
export function previewDisplay(
  record: ImageRecord | undefined,
  preview: PreviewState,
  outcomes: ImageOutcomes,
): PreviewDisplay {
  const thumbnail = record ? thumbnailUrl(record) : null;
  const previewSrc = preview.kind === "ready" ? preview.url : null;
  const shown = previewSrc !== null && outcomes.loadedUrl === previewSrc;
  const displayFailed =
    previewSrc !== null && outcomes.failedUrl === previewSrc;
  const showThumbnail =
    thumbnail !== null && thumbnail !== outcomes.failedThumbnail && !shown;
  const pending =
    record !== undefined &&
    !record.error &&
    !displayFailed &&
    preview.kind !== "error" &&
    !shown;
  return {
    thumbnail,
    previewSrc,
    shown,
    displayFailed,
    showThumbnail,
    pending,
  };
}
