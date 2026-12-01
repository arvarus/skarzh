import type { ImageRecord } from "#lib/library.ts";

/** An indexed image as the backend returns it, with every field filled; `extra` overrides. */
export function imageRecord(
  id: number,
  extra: Partial<ImageRecord> = {},
): ImageRecord {
  return {
    id,
    path: `C:\\photos\\2024\\img-${id}.jpg`,
    size: 2_345_678,
    width: 4000,
    height: 3000,
    format: "jpeg",
    dateTaken: "2024-07-14T10:30:00",
    cameraMake: "Canon",
    cameraModel: "EOS R5",
    orientation: 6,
    thumbnail: `${id}.jpg`,
    thumbnailPath: `C:\\thumbs\\${id}.jpg`,
    dhash: null,
    error: null,
    scannedAt: "2024-07-15T10:00:00Z",
    modifiedMs: 1_720_951_200_000,
    clusterId: null,
    clusterName: null,
    ...extra,
  };
}
