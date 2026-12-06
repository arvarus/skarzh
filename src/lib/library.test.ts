import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
const listenMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
  convertFileSrc: (path: string) =>
    `http://asset.localhost/${encodeURIComponent(path)}`,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: listenMock }));

import { backendError, routeInvoke } from "../test/backend";
import {
  cancelScan,
  createCluster,
  DEFAULT_MAX_DISTANCE,
  DEFAULT_SIMILARITY_LEVEL,
  deleteImages,
  dissolveCluster,
  getClusterMembers,
  getDuplicateGroups,
  getImage,
  getIdenticalImages,
  getImagePosition,
  getLibraryStats,
  getPreview,
  getScanStatus,
  getTransferPlan,
  isEmptyFilter,
  listExtensions,
  listImageIds,
  listImages,
  MAX_DELETED_IMAGES,
  MAX_IDENTICAL_IMAGES,
  MAX_REMOVED_IMAGES,
  MAX_TRANSFERRED_IMAGES,
  normaliseFilter,
  onScanFailed,
  onScanFinished,
  onScanProgress,
  previewUrl,
  removeImages,
  renameCluster,
  restoreRemoval,
  sameFilter,
  SIMILARITY_DISTANCES,
  SIMILARITY_LEVELS,
  startScan,
  thumbnailUrl,
  transferImages,
  type ImageRecord,
  type ScanProgress,
  type ScanStatus,
  type ScanSummary,
} from "./library";
import { AppFailure } from "./session";

const summary: ScanSummary = {
  found: 3,
  new: 3,
  updated: 0,
  unchanged: 0,
  removed: 0,
  failed: 0,
  cancelled: false,
  thumbnailsWritten: 3,
  warnings: [],
};

const image: ImageRecord = {
  id: 7,
  path: "C:\\photos\\a.jpg",
  size: 1234,
  width: 800,
  height: 600,
  format: "jpeg",
  dateTaken: "2024-07-14T10:30:05",
  cameraMake: "Canon",
  cameraModel: "Canon EOS R6",
  orientation: 1,
  thumbnail: "0123456789abcdef0123456789abcdef.jpg",
  thumbnailPath:
    "C:\\Users\\me\\AppData\\Local\\com.arvarus.skarzh\\session\\thumbnails\\0123456789abcdef0123456789abcdef.jpg",
  dhash: "00000000000000ab",
  error: null,
  scannedAt: "2024-07-15T10:00:00Z",
  modifiedMs: 1_720_951_200_000,
  clusterId: null,
  clusterName: null,
};

beforeEach(() => {
  invokeMock.mockReset();
  listenMock.mockReset();
});

describe("command wrappers", () => {
  it.each([
    ["startScan", () => startScan(), "scan_start", undefined],
    ["cancelScan", () => cancelScan(), "scan_cancel", undefined],
    ["getScanStatus", () => getScanStatus(), "scan_status", undefined],
    ["getLibraryStats", () => getLibraryStats(), "library_stats", undefined],
    ["getImage", () => getImage(7), "library_get", { id: 7 }],
    [
      "getDuplicateGroups",
      () => getDuplicateGroups(3),
      "duplicate_groups",
      { maxDistance: 3 },
    ],
  ])("%s calls %s", async (_name, call, command, args) => {
    invokeMock.mockResolvedValue(null);
    await call();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith(command, args);
  });

  it("returns what the backend returns", async () => {
    const status: ScanStatus = {
      state: "running",
      progress: { phase: "indexing", done: 2, total: 10 },
      cancelling: false,
    };
    routeInvoke(invokeMock, {
      scan_status: () => status,
      library_stats: () => ({
        total: 10,
        failed: 1,
        hashed: 9,
        libraryTotal: 12,
      }),
      library_get: (args) => (args?.id === 7 ? image : null),
      duplicate_groups: () => [
        [1, 2],
        [3, 4, 5],
      ],
    });
    expect(await getScanStatus()).toEqual(status);
    expect(await getLibraryStats()).toEqual({
      total: 10,
      failed: 1,
      hashed: 9,
      libraryTotal: 12,
    });
    expect(await getImage(7)).toEqual(image);
    expect(await getImage(8)).toBeNull();
    expect(await getDuplicateGroups()).toEqual([
      [1, 2],
      [3, 4, 5],
    ]);
  });

  it("listImages sends the options it was given, and nothing else", async () => {
    invokeMock.mockResolvedValue([image]);
    expect(await listImages()).toEqual([image]);
    expect(invokeMock).toHaveBeenLastCalledWith("library_list", {
      sort: undefined,
      offset: undefined,
      limit: undefined,
    });
    await listImages({ sort: "dateTaken", offset: 100, limit: 50 });
    expect(invokeMock).toHaveBeenLastCalledWith("library_list", {
      sort: "dateTaken",
      offset: 100,
      limit: 50,
    });
  });

  it("listImages sends similarityDistance only for the similarity sort", async () => {
    invokeMock.mockResolvedValue([image]);
    await listImages({
      sort: "similarity",
      offset: 0,
      limit: 10,
      similarityDistance: 2,
    });
    expect(invokeMock).toHaveBeenLastCalledWith("library_list", {
      sort: "similarity",
      offset: 0,
      limit: 10,
      similarityDistance: 2,
    });
    for (const sort of ["path", "dateTaken", undefined] as const) {
      await listImages({ sort, similarityDistance: 2 });
      const [, args] = invokeMock.mock.lastCall as [
        string,
        { similarityDistance?: number },
      ];
      expect(args.similarityDistance).toBeUndefined();
    }
  });

  it("getImagePosition asks where an image is in the order of the list", async () => {
    invokeMock.mockResolvedValue(12);
    expect(await getImagePosition(7)).toBe(12);
    expect(invokeMock).toHaveBeenLastCalledWith("library_position", {
      id: 7,
      sort: undefined,
      similarityDistance: undefined,
    });
    await getImagePosition(7, { sort: "dateTaken", similarityDistance: 2 });
    expect(invokeMock).toHaveBeenLastCalledWith("library_position", {
      id: 7,
      sort: "dateTaken",
      similarityDistance: undefined,
    });
    await getImagePosition(7, { sort: "similarity", similarityDistance: 2 });
    expect(invokeMock).toHaveBeenLastCalledWith("library_position", {
      id: 7,
      sort: "similarity",
      similarityDistance: 2,
    });
    invokeMock.mockResolvedValue(null);
    expect(await getImagePosition(8)).toBeNull();
  });

  it("getIdenticalImages asks for the other images with the same bytes", async () => {
    const copies = [{ id: 8, path: "C:\\photos\\copy.jpg" }];
    invokeMock.mockResolvedValue(copies);
    expect(await getIdenticalImages(7)).toEqual(copies);
    expect(invokeMock).toHaveBeenLastCalledWith("library_identical", { id: 7 });
    invokeMock.mockResolvedValue([]);
    expect(await getIdenticalImages(9)).toEqual([]);
    expect(MAX_IDENTICAL_IMAGES).toBe(100);
  });

  it("getIdenticalImages throws the failure of the backend as an AppFailure", async () => {
    invokeMock.mockRejectedValue({ code: "index_database", message: "raw" });
    await expect(getIdenticalImages(7)).rejects.toMatchObject({
      code: "index_database",
    });
  });

  it("listImageIds asks for a range of the order, with the distance for the similarity sort only", async () => {
    invokeMock.mockResolvedValue([{ id: 3, size: 10 }]);
    expect(await listImageIds()).toEqual([{ id: 3, size: 10 }]);
    expect(invokeMock).toHaveBeenLastCalledWith("library_ids", {
      sort: undefined,
      offset: undefined,
      limit: undefined,
      similarityDistance: undefined,
    });
    await listImageIds({
      sort: "dateTaken",
      offset: 5,
      limit: 7,
      similarityDistance: 2,
    });
    expect(invokeMock).toHaveBeenLastCalledWith("library_ids", {
      sort: "dateTaken",
      offset: 5,
      limit: 7,
      similarityDistance: undefined,
    });
    await listImageIds({ sort: "similarity", similarityDistance: 10 });
    expect(invokeMock).toHaveBeenLastCalledWith("library_ids", {
      sort: "similarity",
      offset: undefined,
      limit: undefined,
      similarityDistance: 10,
    });
  });

  it("sends the cluster sort like any other, without a distance", async () => {
    invokeMock.mockResolvedValue([]);
    await listImages({ sort: "cluster", offset: 2, limit: 5 });
    expect(invokeMock).toHaveBeenLastCalledWith("library_list", {
      sort: "cluster",
      offset: 2,
      limit: 5,
      similarityDistance: undefined,
    });
    await listImageIds({ sort: "cluster", similarityDistance: 10 });
    expect(invokeMock).toHaveBeenLastCalledWith("library_ids", {
      sort: "cluster",
      offset: undefined,
      limit: undefined,
      similarityDistance: undefined,
    });
    await getImagePosition(4, { sort: "cluster", similarityDistance: 10 });
    expect(invokeMock).toHaveBeenLastCalledWith("library_position", {
      id: 4,
      sort: "cluster",
      similarityDistance: undefined,
    });
  });

  it("the cluster wrappers call the cluster commands with the ids, never a path", async () => {
    invokeMock.mockResolvedValue({ id: 1, name: null, size: 2 });
    expect(await createCluster([4, 5])).toEqual({ id: 1, name: null, size: 2 });
    expect(invokeMock).toHaveBeenLastCalledWith("cluster_create", {
      ids: [4, 5],
    });
    await renameCluster(1, "Beach");
    expect(invokeMock).toHaveBeenLastCalledWith("cluster_rename", {
      id: 1,
      name: "Beach",
    });
    await renameCluster(1, null);
    expect(invokeMock).toHaveBeenLastCalledWith("cluster_rename", {
      id: 1,
      name: null,
    });
    await dissolveCluster(1);
    expect(invokeMock).toHaveBeenLastCalledWith("cluster_dissolve", { id: 1 });
    await getClusterMembers(1);
    expect(invokeMock).toHaveBeenLastCalledWith("cluster_members", { id: 1 });
  });

  it("throws the failure of a cluster command as AppFailure with its code", async () => {
    invokeMock.mockRejectedValue(backendError("cluster_not_found"));
    const error = await dissolveCluster(9).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppFailure);
    expect((error as AppFailure).code).toBe("cluster_not_found");
  });

  it("the removal wrappers call the removal commands with ids only", async () => {
    invokeMock.mockResolvedValue({ removalId: 3, removed: 2 });
    expect(await removeImages([4, 5])).toEqual({ removalId: 3, removed: 2 });
    expect(invokeMock).toHaveBeenLastCalledWith("library_remove", {
      ids: [4, 5],
    });
    invokeMock.mockResolvedValue({ restored: 2 });
    expect(await restoreRemoval(3)).toEqual({ restored: 2 });
    expect(invokeMock).toHaveBeenLastCalledWith("library_restore", {
      removalId: 3,
    });
    expect(MAX_REMOVED_IMAGES).toBe(100_000);
  });

  it("throws the failure of a removal command as AppFailure with its code", async () => {
    invokeMock.mockRejectedValue(backendError("image_not_found"));
    const error = await removeImages([9]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppFailure);
    expect((error as AppFailure).code).toBe("image_not_found");
    invokeMock.mockRejectedValue(backendError("invalid_argument"));
    const other = await restoreRemoval(0).catch((e: unknown) => e);
    expect((other as AppFailure).code).toBe("invalid_argument");
  });

  it("the delete wrapper calls library_delete with ids only and gives the result as it is", async () => {
    const result = {
      deleted: [4],
      failed: [{ id: 5, code: "file_in_use" }],
    };
    invokeMock.mockResolvedValue(result);
    expect(await deleteImages([4, 5])).toEqual(result);
    expect(invokeMock).toHaveBeenLastCalledWith("library_delete", {
      ids: [4, 5],
    });
    expect(MAX_DELETED_IMAGES).toBe(10_000);
  });

  it("throws the failure of a delete call as AppFailure with its code", async () => {
    invokeMock.mockRejectedValue(backendError("delete_cancelled"));
    const error = await deleteImages([9]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppFailure);
    expect((error as AppFailure).code).toBe("delete_cancelled");
  });

  it("asks for the plan of a transfer by ids and operation, nothing else", async () => {
    const plan = [
      {
        id: 4,
        status: "ready",
        code: null,
        target: "E:\\sorted\\2024\\img.jpg",
        dateFallback: false,
      },
      {
        id: 5,
        status: "error",
        code: "file_not_found",
        target: null,
        dateFallback: false,
      },
    ];
    invokeMock.mockResolvedValue(plan);
    expect(await getTransferPlan([4, 5], "copy")).toEqual(plan);
    expect(invokeMock).toHaveBeenLastCalledWith("library_transfer_plan", {
      ids: [4, 5],
      operation: "copy",
    });
    expect(MAX_TRANSFERRED_IMAGES).toBe(1000);
  });

  it("sends the ids, the operation and the choices of the conflicts (an object by id)", async () => {
    const result = {
      transferred: [
        { id: 4, target: "E:\\a.jpg", existing: false, sourceError: null },
        {
          id: 5,
          target: "E:\\b (1).jpg",
          existing: false,
          sourceError: "file_in_use",
        },
      ],
      skipped: [{ id: 6, reason: "skip" }],
      failed: [{ id: 7, code: "disk_full" }],
    };
    invokeMock.mockResolvedValue(result);
    expect(
      await transferImages([4, 5, 6, 7], "move", { 5: "keepBoth" }),
    ).toEqual(result);
    expect(invokeMock).toHaveBeenLastCalledWith("library_transfer", {
      ids: [4, 5, 6, 7],
      operation: "move",
      conflictChoices: { 5: "keepBoth" },
    });
    // Without a choice an empty object goes: a conflict is then skipped, never overwritten.
    await transferImages([4], "copy");
    expect(invokeMock).toHaveBeenLastCalledWith("library_transfer", {
      ids: [4],
      operation: "copy",
      conflictChoices: {},
    });
  });

  it("throws the failure of a transfer call as AppFailure with its code", async () => {
    invokeMock.mockRejectedValue(backendError("transfer_cancelled"));
    const error = await transferImages([9], "copy").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppFailure);
    expect((error as AppFailure).code).toBe("transfer_cancelled");
    invokeMock.mockRejectedValue(backendError("invalid_argument"));
    const plan = await getTransferPlan([], "move").catch((e: unknown) => e);
    expect((plan as AppFailure).code).toBe("invalid_argument");
  });

  it("the similarity levels are the documented Hamming distances", () => {
    expect(SIMILARITY_DISTANCES).toEqual({ strict: 2, standard: 5, wide: 10 });
    expect(SIMILARITY_LEVELS).toEqual(["strict", "standard", "wide"]);
    expect(SIMILARITY_DISTANCES[DEFAULT_SIMILARITY_LEVEL]).toBe(
      DEFAULT_MAX_DISTANCE,
    );
  });

  it("never sends a path to the backend", async () => {
    invokeMock.mockResolvedValue(null);
    await startScan();
    await listImages({ sort: "path", offset: 0, limit: 10 });
    for (const [, args] of invokeMock.mock.calls) {
      expect(JSON.stringify(args ?? {})).not.toMatch(/[\\/]/);
    }
  });

  it("throws backend errors as AppFailure with their code", async () => {
    routeInvoke(invokeMock, {
      scan_start: () => {
        throw backendError("scan_already_running", "a scan is already running");
      },
      library_list: () => {
        throw backendError("index_schema_too_new");
      },
      duplicate_groups: () => {
        throw backendError("invalid_argument");
      },
    });
    const failure = await startScan().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AppFailure);
    expect((failure as AppFailure).code).toBe("scan_already_running");
    await expect(listImages()).rejects.toMatchObject({
      code: "index_schema_too_new",
    });
    await expect(getDuplicateGroups(65)).rejects.toMatchObject({
      code: "invalid_argument",
    });
  });

  it("turns anything else that fails into the unknown code", async () => {
    invokeMock.mockRejectedValue(new Error("ipc down"));
    await expect(getLibraryStats()).rejects.toMatchObject({
      code: "unknown",
      message: "ipc down",
    });
  });
});

describe("thumbnailUrl", () => {
  it("goes through the asset protocol", () => {
    const url = thumbnailUrl(image);
    expect(url).toBe(
      `http://asset.localhost/${encodeURIComponent(image.thumbnailPath!)}`,
    );
  });

  it("is null without a thumbnail", () => {
    expect(thumbnailUrl({ ...image, thumbnailPath: null })).toBeNull();
  });
});

describe("previews", () => {
  beforeEach(() => {
    routeInvoke(invokeMock, {
      library_preview: (args) => {
        if (args?.id === 404) throw backendError("image_not_found");
        return `C:\\session\\previews\\${String(args?.id)}.jpg`;
      },
    });
  });

  it("getPreview asks the backend for the preview of an image id", async () => {
    expect(await getPreview(7)).toBe("C:\\session\\previews\\7.jpg");
    expect(invokeMock).toHaveBeenCalledWith("library_preview", { id: 7 });
  });

  it("throws the backend error as AppFailure with its code", async () => {
    const failure = await getPreview(404).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AppFailure);
    expect((failure as AppFailure).code).toBe("image_not_found");
  });

  it("previewUrl goes through the asset protocol", () => {
    const path = "C:\\session\\previews\\7.jpg";
    expect(previewUrl(path)).toBe(
      `http://asset.localhost/${encodeURIComponent(path)}`,
    );
  });
});

describe("event subscriptions", () => {
  it.each([
    ["onScanProgress", onScanProgress, "scan://progress"],
    ["onScanFinished", onScanFinished, "scan://finished"],
    ["onScanFailed", onScanFailed, "scan://failed"],
  ] as const)("%s listens to %s", async (_name, subscribe, eventName) => {
    const unlisten = vi.fn();
    listenMock.mockResolvedValue(unlisten);
    const result = await (subscribe as (h: () => void) => Promise<unknown>)(
      () => {},
    );
    expect(listenMock).toHaveBeenCalledWith(eventName, expect.any(Function));
    expect(result).toBe(unlisten);
  });

  it("gives the handler the payload, not the whole event", async () => {
    const handlers = new Map<string, (event: { payload: unknown }) => void>();
    listenMock.mockImplementation(
      async (name: string, handler: (event: { payload: unknown }) => void) => {
        handlers.set(name, handler);
        return () => handlers.delete(name);
      },
    );
    const progress: ScanProgress[] = [];
    const finished: ScanSummary[] = [];
    const failed: { code: string; message: string }[] = [];
    const stopProgress = await onScanProgress((p) => progress.push(p));
    await onScanFinished((s) => finished.push(s));
    await onScanFailed((e) => failed.push(e));

    handlers.get("scan://progress")!({
      payload: { phase: "scanning", done: 256, total: null },
    });
    handlers.get("scan://finished")!({
      payload: { ...summary, cancelled: true },
    });
    handlers.get("scan://failed")!({
      payload: { code: "io", message: "disk" },
    });
    expect(progress).toEqual([{ phase: "scanning", done: 256, total: null }]);
    expect(finished).toEqual([{ ...summary, cancelled: true }]);
    expect(failed).toEqual([{ code: "io", message: "disk" }]);

    // The returned function stops the listening.
    stopProgress();
    expect(handlers.has("scan://progress")).toBe(false);
  });

  it("throws a failing subscription as AppFailure", async () => {
    listenMock.mockRejectedValue(new Error("no event system"));
    await expect(onScanProgress(() => {})).rejects.toBeInstanceOf(AppFailure);
  });
});

describe("filters", () => {
  it("normaliseFilter drops what is no criterion and keeps the rest", () => {
    expect(normaliseFilter(undefined)).toBeUndefined();
    expect(normaliseFilter(null)).toBeUndefined();
    expect(normaliseFilter({})).toBeUndefined();
    expect(
      normaliseFilter({
        dateTaken: "any",
        takenFrom: "",
        takenTo: "",
        name: "",
        extensions: [],
      }),
    ).toBeUndefined();
    expect(
      normaliseFilter({
        dateTaken: "absent",
        takenFrom: "2024-01-02",
        takenTo: "2024-02-03",
        minSize: 0,
        maxSize: 1000,
        name: "IMG*",
        extensions: ["png", "jpg", "png"],
      }),
    ).toEqual({
      dateTaken: "absent",
      takenFrom: "2024-01-02",
      takenTo: "2024-02-03",
      minSize: 0,
      maxSize: 1000,
      name: "IMG*",
      extensions: ["jpg", "png"],
    });
  });

  it("a size of 0 is a criterion", () => {
    expect(isEmptyFilter({ minSize: 0 })).toBe(false);
    expect(isEmptyFilter({ dateTaken: "any" })).toBe(true);
  });

  it("sameFilter compares what the filters keep, not how they are written", () => {
    expect(sameFilter({}, undefined)).toBe(true);
    expect(sameFilter({ dateTaken: "any", name: "" }, {})).toBe(true);
    expect(
      sameFilter(
        { extensions: ["png", "jpg"] },
        { extensions: ["jpg", "png"] },
      ),
    ).toBe(true);
    expect(sameFilter({ name: "a" }, { name: "b" })).toBe(false);
    expect(sameFilter({ minSize: 0 }, {})).toBe(false);
  });

  it("sends the filter to the list, ids and position commands only when it keeps some images out", async () => {
    invokeMock.mockResolvedValue([]);
    await listImages({ filter: {} });
    expect(invokeMock).toHaveBeenLastCalledWith("library_list", {
      sort: undefined,
      offset: undefined,
      limit: undefined,
      similarityDistance: undefined,
      filter: undefined,
    });
    await listImages({
      filter: { dateTaken: "any", name: "", extensions: [] },
    });
    expect(invokeMock.mock.lastCall?.[1]).toHaveProperty("filter", undefined);

    const filter = { minSize: 1024, extensions: ["jpg"] };
    await listImages({ sort: "dateTaken", offset: 5, limit: 10, filter });
    expect(invokeMock).toHaveBeenLastCalledWith("library_list", {
      sort: "dateTaken",
      offset: 5,
      limit: 10,
      similarityDistance: undefined,
      filter,
    });
    await listImageIds({ sort: "path", offset: 0, limit: 7, filter });
    expect(invokeMock).toHaveBeenLastCalledWith("library_ids", {
      sort: "path",
      offset: 0,
      limit: 7,
      similarityDistance: undefined,
      filter,
    });
    invokeMock.mockResolvedValue(3);
    await getImagePosition(9, { sort: "cluster", filter });
    expect(invokeMock).toHaveBeenLastCalledWith("library_position", {
      id: 9,
      sort: "cluster",
      similarityDistance: undefined,
      filter,
    });
  });

  it("sends the filter and the distance together for the similarity sort", async () => {
    invokeMock.mockResolvedValue([]);
    const filter = { name: "IMG*" };
    await listImages({ sort: "similarity", similarityDistance: 2, filter });
    expect(invokeMock).toHaveBeenLastCalledWith("library_list", {
      sort: "similarity",
      offset: undefined,
      limit: undefined,
      similarityDistance: 2,
      filter,
    });
    await listImageIds({ sort: "similarity", similarityDistance: 10, filter });
    expect(invokeMock.mock.lastCall?.[1]).toMatchObject({
      similarityDistance: 10,
      filter,
    });
    invokeMock.mockResolvedValue(null);
    await getImagePosition(1, {
      sort: "similarity",
      similarityDistance: 5,
      filter,
    });
    expect(invokeMock.mock.lastCall?.[1]).toMatchObject({
      similarityDistance: 5,
      filter,
    });
  });

  it("sends a normalised filter: no 'any', no empty name, sorted extensions", async () => {
    invokeMock.mockResolvedValue([]);
    await listImages({
      filter: {
        dateTaken: "any",
        name: "",
        extensions: ["png", "jpg"],
        minSize: 5,
      },
    });
    expect(invokeMock.mock.lastCall?.[1]).toHaveProperty("filter", {
      minSize: 5,
      extensions: ["jpg", "png"],
    });
  });

  it("getLibraryStats sends the filter as the only argument, and nothing without one", async () => {
    invokeMock.mockResolvedValue({
      total: 3,
      failed: 0,
      hashed: 3,
      libraryTotal: 10,
    });
    await getLibraryStats();
    expect(invokeMock).toHaveBeenLastCalledWith("library_stats", undefined);
    await getLibraryStats({});
    expect(invokeMock).toHaveBeenLastCalledWith("library_stats", undefined);
    await getLibraryStats({ dateTaken: "any" });
    expect(invokeMock).toHaveBeenLastCalledWith("library_stats", undefined);
    const stats = await getLibraryStats({ dateTaken: "present" });
    expect(invokeMock).toHaveBeenLastCalledWith("library_stats", {
      filter: { dateTaken: "present" },
    });
    expect(stats.libraryTotal).toBe(10);
  });

  it("listExtensions calls library_extensions without arguments", async () => {
    invokeMock.mockResolvedValue([
      { extension: "jpg", count: 4 },
      { extension: "png", count: 1 },
    ]);
    expect(await listExtensions()).toEqual([
      { extension: "jpg", count: 4 },
      { extension: "png", count: 1 },
    ]);
    expect(invokeMock).toHaveBeenLastCalledWith(
      "library_extensions",
      undefined,
    );
  });

  it("throws a failing filtered read as an AppFailure carrying the code", async () => {
    invokeMock.mockRejectedValue(backendError("invalid_argument", "minSize"));
    await expect(listImages({ filter: { minSize: -1 } })).rejects.toMatchObject(
      {
        code: "invalid_argument",
      },
    );
    await expect(getLibraryStats({ minSize: -1 })).rejects.toMatchObject({
      code: "invalid_argument",
    });
    await expect(listExtensions()).rejects.toMatchObject({
      code: "invalid_argument",
    });
  });
});
