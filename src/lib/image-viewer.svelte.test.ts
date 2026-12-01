import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  convertFileSrc: (path: string) => `asset://${path}`,
}));

import { imageRecord } from "../test/records";
import type { PreviewState } from "./image-preview.svelte";
import { ImageViewer } from "./image-viewer.svelte";
import type { ImageRecord } from "./library";

/** A library of `total` images; `loaded` tells which positions have a record. */
function setup(
  options: {
    total?: number;
    loaded?: (index: number) => boolean;
    error?: (index: number) => boolean;
  } = {},
) {
  const state = {
    total: options.total ?? 10,
    selected: null as number | null,
    preview: { kind: "idle" } as PreviewState,
  };
  const record = (index: number): ImageRecord | undefined =>
    (options.loaded ?? (() => true))(index)
      ? imageRecord(100 + index, {
          error: options.error?.(index) ? "decode: x" : null,
        })
      : undefined;
  const select = vi.fn((index: number) => {
    state.selected =
      Number.isInteger(index) && index >= 0 && index < state.total
        ? index
        : null;
  });
  const requests: number[] = [];
  const viewer = new ImageViewer(
    {
      total: () => state.total,
      selectedIndex: () => state.selected,
      select,
      record,
      previewState: () => state.preview,
    },
    {
      fetchPreview: (id) => {
        requests.push(id);
        return new Promise(() => {});
      },
      warm: () => {},
    },
  );
  return { viewer, state, select, requests };
}

describe("ImageViewer opening and closing", () => {
  it("starts closed", () => {
    const { viewer } = setup();
    expect(viewer.open).toBe(false);
    expect(viewer.index).toBeNull();
  });

  it("opens on the image even when a refresh has moved it away from the position asked", () => {
    const { viewer, state, select } = setup();
    // The cell shown at 3 came from an outdated page: the selected image is at 7 now.
    select.mockImplementation(() => {
      state.selected = 7;
    });
    viewer.openAt(3);
    expect(viewer.open).toBe(true);
    expect(viewer.index).toBe(7);
  });

  it("does not open when nothing got selected", () => {
    const { viewer, select } = setup();
    select.mockImplementation(() => {});
    viewer.openAt(3);
    expect(viewer.open).toBe(false);
  });

  it("opens on an image and selects it", () => {
    const { viewer, select, state } = setup();
    viewer.openAt(3);
    expect(select).toHaveBeenCalledExactlyOnceWith(3);
    expect(state.selected).toBe(3);
    expect(viewer.open).toBe(true);
    expect(viewer.index).toBe(3);
    expect(viewer.position).toBe(4);
    expect(viewer.total).toBe(10);
  });

  it("does not open on a position that is not an image", () => {
    const { viewer } = setup();
    viewer.openAt(10);
    expect(viewer.open).toBe(false);
    viewer.openAt(-1);
    expect(viewer.open).toBe(false);
  });

  it("closes and keeps the selection", () => {
    const { viewer, state } = setup();
    viewer.openAt(3);
    viewer.close();
    expect(viewer.open).toBe(false);
    expect(state.selected).toBe(3);
  });

  it("is closed when the selection goes, and does not come back with a new one", () => {
    const { viewer, state } = setup();
    viewer.openAt(3);
    state.selected = null;
    expect(viewer.open).toBe(false);
    viewer.close(); // what the owner does when it drops the selection
    state.selected = 5;
    expect(viewer.open).toBe(false);
  });

  it("is closed when the library shrinks under the image", () => {
    const { viewer, state } = setup();
    viewer.openAt(8);
    state.total = 5;
    expect(viewer.open).toBe(false);
  });
});

describe("ImageViewer navigation", () => {
  it("goes to the next and the previous image, selecting them", () => {
    const { viewer, state, select } = setup();
    viewer.openAt(3);
    viewer.next();
    expect(state.selected).toBe(4);
    expect(select).toHaveBeenLastCalledWith(4);
    viewer.previous();
    viewer.previous();
    expect(state.selected).toBe(2);
    expect(viewer.position).toBe(3);
    expect(viewer.open).toBe(true);
  });

  it("stops at the first image", () => {
    const { viewer, state, select } = setup();
    viewer.openAt(0);
    expect(viewer.hasPrevious).toBe(false);
    expect(viewer.hasNext).toBe(true);
    select.mockClear();
    viewer.previous();
    expect(select).not.toHaveBeenCalled();
    expect(state.selected).toBe(0);
  });

  it("stops at the last image", () => {
    const { viewer, state, select } = setup();
    viewer.openAt(9);
    expect(viewer.hasNext).toBe(false);
    expect(viewer.hasPrevious).toBe(true);
    select.mockClear();
    viewer.next();
    expect(select).not.toHaveBeenCalled();
    expect(state.selected).toBe(9);
  });

  it("has no neighbour in a library of one image", () => {
    const { viewer } = setup({ total: 1 });
    viewer.openAt(0);
    expect(viewer.hasPrevious).toBe(false);
    expect(viewer.hasNext).toBe(false);
  });

  it("does not move while it is closed", () => {
    const { viewer, state } = setup();
    state.selected = 3;
    viewer.next();
    viewer.previous();
    expect(state.selected).toBe(3);
  });
});

describe("ImageViewer neighbours", () => {
  it("lists the next and the previous image, then follows the direction of the move", () => {
    const { viewer } = setup();
    viewer.openAt(3);
    expect(viewer.neighbourIds).toEqual([104, 102]);
    viewer.previous();
    expect(viewer.neighbourIds).toEqual([101, 103]);
  });

  it("lists only what exists", () => {
    const { viewer } = setup();
    viewer.openAt(0);
    expect(viewer.neighbourIds).toEqual([101]);
    viewer.openAt(9);
    expect(viewer.neighbourIds).toEqual([108]);
  });

  it("leaves out the images that are not loaded and the ones that failed the scan", () => {
    const { viewer } = setup({
      loaded: (index) => index !== 4,
      error: (index) => index === 2,
    });
    viewer.openAt(3);
    expect(viewer.neighbourIds).toEqual([]);
  });

  it("lists nothing while closed", () => {
    const { viewer, state } = setup();
    state.selected = 3;
    expect(viewer.neighbourIds).toEqual([]);
  });
});

describe("ImageViewer preloading", () => {
  it("asks for the two neighbours once the current preview is there", () => {
    const { viewer, state, requests } = setup();
    viewer.openAt(3);
    state.preview = { kind: "loading" };
    viewer.syncPreload();
    expect(requests).toEqual([]);

    state.preview = { kind: "ready", url: "asset://x.jpg" };
    viewer.syncPreload();
    expect(requests).toEqual([104, 102]);
  });

  it("also preloads when the current image has no preview to wait for", () => {
    const { viewer, state, requests } = setup();
    viewer.openAt(3);
    state.preview = { kind: "idle" };
    viewer.syncPreload();
    expect(requests).toEqual([104, 102]);

    const failing = setup();
    failing.viewer.openAt(3);
    failing.state.preview = {
      kind: "error",
      error: { code: "decode", message: "x" },
    };
    failing.viewer.syncPreload();
    expect(failing.requests).toEqual([104, 102]);
  });

  it("asks for nothing while closed, and stops when it closes", () => {
    const { viewer, state, requests } = setup();
    state.selected = 3;
    viewer.syncPreload();
    expect(requests).toEqual([]);
    viewer.openAt(3);
    viewer.close();
    viewer.syncPreload();
    expect(requests).toEqual([]);
  });

  it("never asks for more than the two neighbours of an image, whatever the moves", () => {
    const { viewer, state, requests } = setup({ total: 100 });
    viewer.openAt(10);
    state.preview = { kind: "ready", url: "asset://x.jpg" };
    viewer.syncPreload();
    for (let i = 0; i < 50; i++) {
      viewer.next();
      viewer.syncPreload();
    }
    // The two first requests never answered: the slots stay taken, nothing is queued.
    expect(requests).toEqual([111, 109]);
  });

  it("stops asking once destroyed", () => {
    const { viewer, state, requests } = setup();
    viewer.openAt(3);
    viewer.destroy();
    expect(viewer.open).toBe(false);
    state.selected = 3;
    viewer.syncPreload();
    expect(requests).toEqual([]);
  });
});
