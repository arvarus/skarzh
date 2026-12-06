// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
const listenMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
  convertFileSrc: (path: string) => `asset://${encodeURIComponent(path)}`,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: listenMock }));

import type { ImageRecord } from "#lib/library.ts";
import {
  backendError,
  routeEvents,
  routeInvoke,
  session,
} from "../../test/backend";
import { forgetDisplayMode } from "#lib/display-mode.ts";
import { stubGridViewport } from "../../test/grid";
import { imageRecord } from "../../test/records";
import LibraryScreen from "./LibraryScreen.svelte";

const TOTAL = 50;
let viewport: ReturnType<typeof stubGridViewport>;
let records: (index: number) => ImageRecord;
let previewAnswer: (id: number) => string;

const previewCalls = () =>
  invokeMock.mock.calls
    .filter(([command]) => command === "library_preview")
    .map(([, args]) => (args as { id: number }).id);

beforeEach(() => {
  viewport = stubGridViewport({ width: 800, height: 600 });
  routeEvents(listenMock);
  records = (index) => imageRecord(index);
  previewAnswer = (id) => `C:\\session\\previews\\${id}.jpg`;
  routeInvoke(invokeMock, {
    scan_status: () => ({ state: "idle" }),
    scan_start: () => undefined,
    library_stats: () => ({ total: TOTAL, failed: 0, hashed: TOTAL }),
    library_list: (args) => {
      const { offset, limit } = args as { offset: number; limit: number };
      return Array.from(
        { length: Math.max(0, Math.min(limit, TOTAL - offset)) },
        (_, i) => records(offset + i),
      );
    },
    library_ids: (args) => {
      const { offset, limit } = args as { offset: number; limit: number };
      return Array.from(
        { length: Math.max(0, Math.min(limit, TOTAL - offset)) },
        (_, i) => ({ id: offset + i, size: records(offset + i).size }),
      );
    },
    library_preview: (args) => {
      const id = (args as { id: number }).id;
      if (id === 99) throw backendError("decode", "raw");
      return previewAnswer(id);
    },
  });
});
afterEach(() => {
  cleanup();
  viewport.restore();
  forgetDisplayMode();
});

const grid = () => screen.getByRole("grid");
const panel = () => screen.queryByRole("complementary");
const viewer = () => screen.queryByRole("dialog");
const full = () => document.querySelector<HTMLImageElement>("img.full");
const cell = (index: number) =>
  document.querySelector<HTMLElement>(`[data-index="${index}"]`)!;

async function openLibrary(firstName = "img-0.jpg") {
  render(LibraryScreen, { session });
  // The first cells show their thumbnails once the records are loaded.
  await screen.findByAltText(firstName);
}

/** The large preview of the panel (not the thumbnail of the grid, which has the same alt text). */
async function large(name: string): Promise<HTMLElement> {
  return waitFor(() => {
    const image = document.querySelector<HTMLElement>("img.large");
    expect(image).not.toBeNull();
    expect(image).toHaveAttribute("alt", name);
    return image!;
  });
}

describe("opening the panel", () => {
  it("is closed at first, and moving the focus ring does not open it", async () => {
    await openLibrary();
    expect(panel()).toBeNull();
    await fireEvent.keyDown(grid(), { key: "ArrowRight" });
    expect(panel()).toBeNull();
    expect(previewCalls()).toEqual([]);
  });

  it("opens on a click with the details and asks for the large preview", async () => {
    await openLibrary();
    await fireEvent.click(cell(2));

    const complementary = await screen.findByRole("complementary", {
      name: "Selected image",
    });
    expect(complementary).toHaveTextContent("img-2.jpg");
    expect(complementary).toHaveTextContent("C:\\photos\\2024");
    expect(complementary).toHaveTextContent("Canon EOS R5");
    expect(cell(2)).toHaveAttribute("aria-selected", "true");

    // The preview comes through an <img>, from the previews folder.
    const preview = await large("img-2.jpg");
    expect(preview).toHaveAttribute(
      "src",
      `asset://${encodeURIComponent("C:\\session\\previews\\2.jpg")}`,
    );
    expect(previewCalls()).toEqual([2]);
  });

  it("opens on Space for the cell with the focus ring, without the full screen view", async () => {
    await openLibrary();
    await fireEvent.keyDown(grid(), { key: "ArrowRight" });
    await fireEvent.keyDown(grid(), { key: " " });
    expect(await screen.findByRole("heading", { name: "img-1.jpg" })).toBe(
      screen.getByRole("heading", { level: 2 }),
    );
    expect(viewer()).toBeNull();
  });

  it("makes the grid narrower, so it has fewer columns", async () => {
    await openLibrary();
    expect(grid()).toHaveAttribute("aria-colcount", "4");
    await fireEvent.click(cell(0));
    await screen.findByRole("complementary");
    // The test environment does no layout: the grid is resized the way the browser would.
    await viewport.resize(420, 600);
    expect(grid()).toHaveAttribute("aria-colcount", "2");
    expect(grid().getAttribute("aria-activedescendant")).toBe(cell(0).id);
  });
});

describe("following the keyboard", () => {
  it("changes the selection with the arrows, and the panel follows", async () => {
    await openLibrary();
    await fireEvent.click(cell(0));
    await large("img-0.jpg");

    await fireEvent.keyDown(grid(), { key: "ArrowRight" });
    expect(
      await screen.findByRole("heading", { level: 2, name: "img-1.jpg" }),
    ).toBeInTheDocument();
    expect(cell(1)).toHaveAttribute("aria-selected", "true");
    expect(cell(0)).toHaveAttribute("aria-selected", "false");
    await large("img-1.jpg");

    await fireEvent.keyDown(grid(), { key: "ArrowDown" });
    expect(
      await screen.findByRole("heading", { level: 2, name: "img-5.jpg" }),
    ).toBeInTheDocument();
  });

  it("only asks for the preview of the image it stops on", async () => {
    await openLibrary();
    await fireEvent.click(cell(0));
    await large("img-0.jpg");

    for (let i = 0; i < 3; i++) {
      await fireEvent.keyDown(grid(), { key: "ArrowRight" });
    }
    await large("img-3.jpg");
    expect(previewCalls()).toEqual([0, 3]);
  });

  it("shows the thumbnail, blurred, while the preview is loading", async () => {
    let release: (() => void) | undefined;
    invokeMock.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "library_preview") {
        await new Promise<void>((resolve) => (release = resolve));
        return previewAnswer((args as { id: number }).id);
      }
      return routeFallback(command, args);
    });
    await openLibrary();
    await fireEvent.click(cell(4));

    const status = await screen.findByText("Loading the preview…");
    expect(status.closest("[role=status]")).not.toBeNull();
    const blurred = document.querySelector("img.thumb.blurred");
    expect(blurred).toHaveAttribute(
      "src",
      `asset://${encodeURIComponent("C:\\thumbs\\4.jpg")}`,
    );

    await waitFor(() => expect(release).toBeDefined());
    release!();
    await large("img-4.jpg");
  });
});

/** The answers of the screen's other commands, for a test that replaces `invoke`. */
function routeFallback(command: string, args?: unknown): unknown {
  switch (command) {
    case "scan_status":
      return { state: "idle" };
    case "scan_start":
      return undefined;
    case "library_stats":
      return { total: TOTAL, failed: 0, hashed: TOTAL };
    case "library_list": {
      const { offset, limit } = args as { offset: number; limit: number };
      return Array.from(
        { length: Math.max(0, Math.min(limit, TOTAL - offset)) },
        (_, i) => records(offset + i),
      );
    }
    default:
      throw new Error(`unexpected command: ${command}`);
  }
}

describe("closing the panel", () => {
  it("closes with the button and gives the focus back to the grid", async () => {
    await openLibrary();
    await fireEvent.click(cell(0));
    await screen.findByRole("complementary");

    await fireEvent.click(
      screen.getByRole("button", { name: "Close the panel" }),
    );

    expect(panel()).toBeNull();
    expect(grid()).toHaveFocus();
    expect(cell(0)).toHaveAttribute("aria-selected", "false");
    // The keyboard moves again without opening anything.
    await fireEvent.keyDown(grid(), { key: "ArrowRight" });
    expect(panel()).toBeNull();
  });

  it("closes with Escape, from the grid and from the panel", async () => {
    await openLibrary();
    await fireEvent.click(cell(0));
    await screen.findByRole("complementary");
    await fireEvent.keyDown(grid(), { key: "Escape" });
    expect(panel()).toBeNull();

    await fireEvent.click(cell(1));
    await screen.findByRole("complementary");
    screen.getByRole("button", { name: "Close the panel" }).focus();
    await fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(panel()).toBeNull();
    expect(grid()).toHaveFocus();
  });

  it("ignores Escape when no panel is open", async () => {
    await openLibrary();
    const notPrevented = await fireEvent.keyDown(grid(), { key: "Escape" });
    expect(notPrevented).toBe(true);
    expect(panel()).toBeNull();
  });

  it("closes when the sort order changes", async () => {
    await openLibrary();
    await fireEvent.click(cell(0));
    await screen.findByRole("complementary");
    await fireEvent.change(screen.getByLabelText("Sort by"), {
      target: { value: "dateTaken" },
    });
    expect(panel()).toBeNull();
  });

  it("drops a preview that arrives after the panel was closed", async () => {
    let release: (() => void) | undefined;
    invokeMock.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "library_preview") {
        await new Promise<void>((resolve) => (release = resolve));
        return previewAnswer((args as { id: number }).id);
      }
      return routeFallback(command, args);
    });
    await openLibrary();
    await fireEvent.click(cell(0));
    await waitFor(() => expect(release).toBeDefined());
    await fireEvent.keyDown(grid(), { key: "Escape" });
    release!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(panel()).toBeNull();
    expect(document.querySelector("img.large")).toBeNull();
  });
});

describe("failures", () => {
  it("shows a message for the error code and retries", async () => {
    records = (index) => imageRecord(index === 0 ? 99 : index);
    await openLibrary("img-99.jpg");
    await fireEvent.click(cell(0));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "The image is damaged and could not be decoded.",
    );
    expect(alert).not.toHaveTextContent("raw");

    previewAnswer = () => "C:\\session\\previews\\99.jpg";
    invokeMock.mockClear();
    routeInvoke(invokeMock, {
      library_preview: () => "C:\\session\\previews\\99.jpg",
    });
    await fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await large("img-99.jpg");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("asks for no preview of an image the scan could not read, and says why", async () => {
    records = (index) =>
      index === 1
        ? imageRecord(1, {
            error: "too_large: 20000x20000 pixels is over the limit",
            thumbnail: null,
            thumbnailPath: null,
          })
        : imageRecord(index);
    await openLibrary();
    await fireEvent.click(cell(1));

    const alert = await screen.findByRole("alert", {
      name: "",
    });
    expect(alert).toHaveTextContent("The image is too large to be processed.");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(previewCalls()).toEqual([]);
  });
});

/** The preview of the full screen view, once it has loaded. */
async function fullPreview(name: string): Promise<HTMLElement> {
  return waitFor(() => {
    const image = full();
    expect(image).not.toBeNull();
    expect(image).toHaveAttribute("alt", name);
    return image!;
  });
}

describe("full screen view", () => {
  it("opens on Enter for the cell with the focus ring, and selects the image", async () => {
    await openLibrary();
    await fireEvent.keyDown(grid(), { key: "ArrowRight" });
    await fireEvent.keyDown(grid(), { key: "Enter" });

    const dialog = await screen.findByRole("dialog", { name: "img-1.jpg" });
    expect(dialog).toHaveAttribute("open");
    expect(dialog).toHaveFocus();
    expect(dialog).toHaveTextContent("2 / 50");
    // The panel is up behind it, on the same image.
    expect(panel()).toHaveTextContent("img-1.jpg");
    expect(cell(1)).toHaveAttribute("aria-selected", "true");
  });

  it("opens on a double click", async () => {
    await openLibrary();
    await fireEvent.click(cell(2));
    await fireEvent.click(cell(2), { detail: 2 });
    expect(viewer()).toBeNull();
    await fireEvent.dblClick(cell(2));
    expect(
      await screen.findByRole("dialog", { name: "img-2.jpg" }),
    ).toBeInTheDocument();
  });

  it("shows the preview fitted to the window, through an img, from the previews folder", async () => {
    await openLibrary();
    await fireEvent.keyDown(grid(), { key: "Enter" });
    const image = await fullPreview("img-0.jpg");
    expect(image).toHaveAttribute(
      "src",
      `asset://${encodeURIComponent("C:\\session\\previews\\0.jpg")}`,
    );
    expect(document.querySelectorAll("dialog img")).toHaveLength(2);
  });

  it("goes to the next and the previous image, and the selection follows", async () => {
    await openLibrary();
    await fireEvent.keyDown(grid(), { key: "Enter" });
    const dialog = await screen.findByRole("dialog");

    await fireEvent.keyDown(dialog, { key: "ArrowRight" });
    expect(
      await screen.findByRole("dialog", { name: "img-1.jpg" }),
    ).toHaveTextContent("2 / 50");
    expect(cell(1)).toHaveAttribute("aria-selected", "true");
    expect(cell(0)).toHaveAttribute("aria-selected", "false");
    expect(panel()).toHaveTextContent("img-1.jpg");
    await fullPreview("img-1.jpg");

    await fireEvent.click(screen.getByRole("button", { name: "Next image" }));
    expect(
      await screen.findByRole("dialog", { name: "img-2.jpg" }),
    ).toBeInTheDocument();
    await fireEvent.click(
      screen.getByRole("button", { name: "Previous image" }),
    );
    await fireEvent.keyDown(dialog, { key: "ArrowLeft" });
    expect(
      await screen.findByRole("dialog", { name: "img-0.jpg" }),
    ).toHaveTextContent("1 / 50");
  });

  it("does not go past the first and the last image", async () => {
    await openLibrary();
    await fireEvent.keyDown(grid(), { key: "Enter" });
    const dialog = await screen.findByRole("dialog");
    expect(
      screen.getByRole("button", { name: "Previous image" }),
    ).toHaveAttribute("aria-disabled", "true");
    await fireEvent.keyDown(dialog, { key: "ArrowLeft" });
    expect(dialog).toHaveAccessibleName("img-0.jpg");

    await fireEvent.keyDown(dialog, { key: "Escape" });
    await fireEvent.keyDown(grid(), { key: "End" });
    await fireEvent.keyDown(grid(), { key: "Enter" });
    const last = await screen.findByRole("dialog", { name: "img-49.jpg" });
    expect(last).toHaveTextContent("50 / 50");
    expect(screen.getByRole("button", { name: "Next image" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await fireEvent.keyDown(last, { key: "ArrowRight" });
    expect(last).toHaveAccessibleName("img-49.jpg");
    expect(cell(49)).toHaveAttribute("aria-selected", "true");
  });

  it("scrolls the grid to the image it lands on", async () => {
    await openLibrary();
    await fireEvent.keyDown(grid(), { key: "Enter" });
    const dialog = await screen.findByRole("dialog");
    expect(grid().scrollTop).toBe(0);
    for (let i = 0; i < 24; i++) {
      await fireEvent.keyDown(dialog, { key: "ArrowRight" });
    }
    await screen.findByRole("dialog", { name: "img-24.jpg" });
    expect(grid().scrollTop).toBeGreaterThan(0);
    expect(cell(24)).toBeInTheDocument();
  });

  it("closes with Escape, leaves the panel open and gives the focus back to the grid", async () => {
    await openLibrary();
    await fireEvent.click(cell(3));
    await screen.findByRole("complementary");
    await fireEvent.keyDown(grid(), { key: "Enter" });
    const dialog = await screen.findByRole("dialog");

    await fireEvent.keyDown(dialog, { key: "Escape" });

    expect(viewer()).toBeNull();
    expect(panel()).toHaveTextContent("img-3.jpg");
    expect(cell(3)).toHaveAttribute("aria-selected", "true");
    expect(grid()).toHaveFocus();
    expect(grid().getAttribute("aria-activedescendant")).toBe(cell(3).id);
  });

  it("closes when the browser asks for it, and also leaves the panel open", async () => {
    await openLibrary();
    await fireEvent.keyDown(grid(), { key: "Enter" });
    const dialog = await screen.findByRole("dialog");
    await fireEvent(dialog, new Event("cancel", { cancelable: true }));
    expect(viewer()).toBeNull();
    expect(panel()).not.toBeNull();
  });

  it("closes with the button", async () => {
    await openLibrary();
    await fireEvent.keyDown(grid(), { key: "Enter" });
    await fireEvent.click(
      await screen.findByRole("button", { name: "Close the full screen view" }),
    );
    expect(viewer()).toBeNull();
    expect(panel()).not.toBeNull();
    expect(grid()).toHaveFocus();
  });

  it("closes the panel on the next Escape, once the view is closed", async () => {
    await openLibrary();
    await fireEvent.keyDown(grid(), { key: "Enter" });
    await fireEvent.keyDown(await screen.findByRole("dialog"), {
      key: "Escape",
    });
    await fireEvent.keyDown(grid(), { key: "Escape" });
    expect(panel()).toBeNull();
  });

  it("leaves the keyboard of the grid working after it closes", async () => {
    await openLibrary();
    await fireEvent.keyDown(grid(), { key: "Enter" });
    await fireEvent.keyDown(await screen.findByRole("dialog"), {
      key: "ArrowRight",
    });
    await fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    // The cursor of the grid is where the view stopped: the panel follows the arrows.
    await fireEvent.keyDown(grid(), { key: "ArrowRight" });
    expect(
      await screen.findByRole("heading", { level: 2, name: "img-2.jpg" }),
    ).toBeInTheDocument();
  });

  it("closes when the sort changes behind it", async () => {
    await openLibrary();
    await fireEvent.keyDown(grid(), { key: "Enter" });
    await screen.findByRole("dialog");
    // Not reachable by the user (the page is inert), but the state must not keep a ghost.
    await fireEvent.change(screen.getByLabelText("Sort by"), {
      target: { value: "dateTaken" },
    });
    expect(viewer()).toBeNull();
    expect(panel()).toBeNull();
  });
});

describe("full screen view: previews", () => {
  it("preloads the two neighbours once the preview of the image is there", async () => {
    await openLibrary();
    await fireEvent.click(cell(5));
    await large("img-5.jpg");
    await fireEvent.keyDown(grid(), { key: "Enter" });
    await fullPreview("img-5.jpg");
    await waitFor(() => expect(previewCalls()).toEqual([5, 6, 4]));
  });

  it("preloads nothing before the view is open", async () => {
    await openLibrary();
    await fireEvent.click(cell(5));
    await large("img-5.jpg");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(previewCalls()).toEqual([5]);
  });

  it("does not decode the images it crosses while a key is held down", async () => {
    await openLibrary();
    await fireEvent.keyDown(grid(), { key: "Enter" });
    const dialog = await screen.findByRole("dialog");
    await fullPreview("img-0.jpg");
    await waitFor(() => expect(previewCalls()).toEqual([0, 1]));

    for (let i = 0; i < 20; i++) {
      await fireEvent.keyDown(dialog, { key: "ArrowRight" });
    }
    await screen.findByRole("dialog", { name: "img-20.jpg" });
    await fullPreview("img-20.jpg");
    await waitFor(() => expect(previewCalls()).toContain(21));
    const calls = previewCalls();
    // Only the image it stopped on and its neighbours, none of the 19 images on the way.
    for (let id = 2; id < 19; id++) expect(calls).not.toContain(id);
    expect(calls.length).toBeLessThanOrEqual(6);
  });

  it("does not preload the neighbour the scan could not read", async () => {
    records = (index) =>
      index === 6
        ? imageRecord(6, {
            error: "decode: broken",
            thumbnail: null,
            thumbnailPath: null,
          })
        : imageRecord(index);
    await openLibrary();
    await fireEvent.click(cell(5));
    await large("img-5.jpg");
    await fireEvent.keyDown(grid(), { key: "Enter" });
    await waitFor(() => expect(previewCalls()).toEqual([5, 4]));
  });

  it("ignores a neighbour whose preview fails, and shows the error only when it is reached", async () => {
    records = (index) => imageRecord(index === 6 ? 99 : index);
    await openLibrary();
    await fireEvent.click(cell(5));
    await large("img-5.jpg");
    await fireEvent.keyDown(grid(), { key: "Enter" });
    await waitFor(() => expect(previewCalls()).toContain(99));
    expect(screen.queryByRole("alert")).toBeNull();

    await fireEvent.keyDown(screen.getByRole("dialog"), { key: "ArrowRight" });
    const alert = await within(screen.getByRole("dialog")).findByRole("alert");
    expect(alert).toHaveTextContent(
      "The image is damaged and could not be decoded.",
    );
    expect(alert).not.toHaveTextContent("raw");
  });
});

describe("full screen view: failures", () => {
  it("shows the error with the thumbnail and retries", async () => {
    records = (index) => imageRecord(index === 0 ? 99 : index);
    await openLibrary("img-99.jpg");
    await fireEvent.keyDown(grid(), { key: "Enter" });
    const dialog = await screen.findByRole("dialog");

    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent(
      "The image is damaged and could not be decoded.",
    );
    expect(within(dialog).getByRole("status")).toBeEmptyDOMElement();
    expect(dialog.querySelector("img.thumb")).not.toBeNull();

    routeInvoke(invokeMock, {
      library_preview: () => "C:\\session\\previews\\99.jpg",
    });
    await fireEvent.click(
      within(dialog).getByRole("button", { name: "Try again" }),
    );
    await fullPreview("img-99.jpg");
    expect(within(dialog).queryByRole("alert")).toBeNull();
  });

  it("says why an image the scan could not read has no preview, without asking for one", async () => {
    records = (index) =>
      index === 0
        ? imageRecord(0, {
            error: "too_large: 20000x20000 pixels is over the limit",
            thumbnail: null,
            thumbnailPath: null,
          })
        : imageRecord(index);
    render(LibraryScreen, { session });
    await screen.findByRole("img", { name: /img-0\.jpg/ });
    await fireEvent.keyDown(grid(), { key: "Enter" });
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "The image is too large to be processed.",
    );
    expect(
      within(dialog).queryByRole("button", { name: "Try again" }),
    ).toBeNull();
    // The neighbour is preloaded, and reachable.
    await waitFor(() => expect(previewCalls()).toEqual([1]));
    await fireEvent.keyDown(dialog, { key: "ArrowRight" });
    await fullPreview("img-1.jpg");
    expect(within(dialog).queryByRole("alert")).toBeNull();
  });
});

describe("similarity sort", () => {
  const listCalls = () =>
    invokeMock.mock.calls
      .filter(([command]) => command === "library_list")
      .map(
        ([, args]) =>
          args as { sort: string; offset: number; similarityDistance?: number },
      );
  const sortSelect = () => screen.getByLabelText("Sort by");
  const levelSelect = () => screen.queryByLabelText("Similarity level");

  it("offers the similarity sort, and shows the level selector only with it", async () => {
    await openLibrary();
    expect(
      within(sortSelect()).getByRole("option", { name: "Similarity" }),
    ).toBeInTheDocument();
    expect(levelSelect()).toBeNull();

    await fireEvent.change(sortSelect(), { target: { value: "similarity" } });
    const level = levelSelect()!;
    expect(level).toBeInTheDocument();
    expect(level).toHaveValue("standard");
    expect(
      within(level)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["Strict", "Standard", "Wide"]);

    await fireEvent.change(sortSelect(), { target: { value: "dateTaken" } });
    expect(levelSelect()).toBeNull();
  });

  it("asks for the similarity order with the standard distance, then the chosen level", async () => {
    await openLibrary();
    await fireEvent.change(sortSelect(), { target: { value: "similarity" } });
    await waitFor(() =>
      expect(listCalls().at(-1)).toEqual(
        expect.objectContaining({ sort: "similarity", similarityDistance: 5 }),
      ),
    );

    await fireEvent.change(levelSelect()!, { target: { value: "wide" } });
    await waitFor(() =>
      expect(listCalls().at(-1)).toEqual(
        expect.objectContaining({ sort: "similarity", similarityDistance: 10 }),
      ),
    );
    expect(levelSelect()).toHaveValue("wide");

    await fireEvent.change(levelSelect()!, { target: { value: "strict" } });
    await waitFor(() =>
      expect(listCalls().at(-1)).toEqual(
        expect.objectContaining({ sort: "similarity", similarityDistance: 2 }),
      ),
    );
  });

  it("closes the panel when the level changes, like a sort change", async () => {
    await openLibrary();
    await fireEvent.change(sortSelect(), { target: { value: "similarity" } });
    await fireEvent.click(cell(0));
    await screen.findByRole("complementary");

    await fireEvent.change(levelSelect()!, { target: { value: "strict" } });
    expect(panel()).toBeNull();
  });

  it("closes the full screen view and the panel when the level changes, and goes back to the top", async () => {
    await openLibrary();
    await fireEvent.change(sortSelect(), { target: { value: "similarity" } });
    await fireEvent.keyDown(grid(), { key: "Enter" });
    const dialog = await screen.findByRole("dialog");
    for (let i = 0; i < 24; i++) {
      await fireEvent.keyDown(dialog, { key: "ArrowRight" });
    }
    await screen.findByRole("dialog", { name: "img-24.jpg" });
    expect(grid().scrollTop).toBeGreaterThan(0);

    await fireEvent.change(levelSelect()!, { target: { value: "strict" } });

    expect(viewer()).toBeNull();
    expect(panel()).toBeNull();
    expect(grid().scrollTop).toBe(0);
    await waitFor(() =>
      expect(listCalls().at(-1)).toEqual(
        expect.objectContaining({ sort: "similarity", similarityDistance: 2 }),
      ),
    );
  });

  it("describes the level, without moving the focus", async () => {
    await openLibrary();
    sortSelect().focus();
    await fireEvent.change(sortSelect(), { target: { value: "similarity" } });
    expect(sortSelect()).toHaveFocus();

    const level = levelSelect()!;
    expect(level).toHaveAccessibleDescription(
      "Also groups resized or recompressed copies of the same picture.",
    );
    await fireEvent.change(level, { target: { value: "strict" } });
    expect(level).toHaveAccessibleDescription(
      "Groups only images that are almost identical.",
    );
  });

  it("sends no distance to the other sorts", async () => {
    await openLibrary();
    await fireEvent.change(sortSelect(), { target: { value: "dateTaken" } });
    await waitFor(() => expect(listCalls().at(-1)?.sort).toBe("dateTaken"));
    expect(listCalls().at(-1)?.similarityDistance).toBeUndefined();
  });
});

describe("several images", () => {
  const selected = () =>
    [...document.querySelectorAll<HTMLElement>('[aria-selected="true"]')].map(
      (element) => Number(element.dataset.index),
    );
  const summary = () =>
    screen.queryByRole("complementary", { name: "Selected images" });

  it("a Ctrl+click adds an image and the panel becomes a summary without preview", async () => {
    await openLibrary();
    await fireEvent.click(cell(1));
    await large("img-1.jpg");
    expect(previewCalls()).toEqual([1]);

    await fireEvent.click(cell(4), { ctrlKey: true });
    await waitFor(() => expect(summary()).not.toBeNull());
    expect(selected()).toEqual([1, 4]);
    expect(
      screen.getByRole("heading", { name: "2 images selected" }),
    ).toBeInTheDocument();
    // Two files of 2,345,678 bytes.
    expect(summary()).toHaveTextContent("Total size: 4.5 MB");
    expect(
      screen.queryByRole("complementary", { name: "Selected image" }),
    ).toBeNull();
    expect(document.querySelector("img.large")).toBeNull();
    expect(previewCalls()).toEqual([1]); // nothing more was decoded
    // A screen reader hears the count.
    expect(
      within(document.body)
        .getAllByRole("status")
        .map((e) => e.textContent),
    ).toContain("2 images selected");
  });

  it("a Ctrl+click on a selected image removes it, and one image left is shown as before", async () => {
    await openLibrary();
    await fireEvent.click(cell(1));
    await fireEvent.click(cell(4), { ctrlKey: true });
    await waitFor(() => expect(summary()).not.toBeNull());
    await fireEvent.click(cell(4), { ctrlKey: true });
    const complementary = await screen.findByRole("complementary", {
      name: "Selected image",
    });
    expect(complementary).toHaveTextContent("img-1.jpg");
    expect(selected()).toEqual([1]);
    await large("img-1.jpg");
  });

  it("a Shift+click selects the range from the clicked image, in both directions", async () => {
    await openLibrary();
    await fireEvent.click(cell(2));
    await fireEvent.click(cell(5), { shiftKey: true });
    await waitFor(() => expect(selected()).toEqual([2, 3, 4, 5]));
    expect(summary()).toHaveTextContent("4 images selected");
    await fireEvent.click(cell(0), { shiftKey: true });
    await waitFor(() => expect(selected()).toEqual([0, 1, 2]));
  });

  it("Shift+arrows extend the range and Ctrl+Space adds the cell with the cursor", async () => {
    await openLibrary();
    await fireEvent.click(cell(1));
    await fireEvent.keyDown(grid(), { key: "ArrowRight", shiftKey: true });
    await fireEvent.keyDown(grid(), { key: "ArrowRight", shiftKey: true });
    await waitFor(() => expect(selected()).toEqual([1, 2, 3]));
    // A move of the cursor alone changes nothing; the next Ctrl+Space adds the cell.
    await fireEvent.keyDown(grid(), { key: "ArrowDown", ctrlKey: true });
    expect(selected()).toEqual([1, 2, 3]);
    await fireEvent.keyDown(grid(), { key: " ", ctrlKey: true });
    await waitFor(() => expect(selected()).toEqual([1, 2, 3, 7]));
    expect(summary()).toHaveTextContent("4 images selected");
  });

  it("Ctrl+A selects the whole library, even the images that are not loaded", async () => {
    await openLibrary();
    await fireEvent.keyDown(grid(), { key: "a", ctrlKey: true });
    await waitFor(() =>
      expect(summary()).toHaveTextContent("50 images selected"),
    );
    // 50 images of 2,345,678 bytes.
    expect(summary()).toHaveTextContent("Total size: 111.9 MB");
    expect(previewCalls()).toEqual([]);
  });

  it("Escape clears the selection, the summary closes", async () => {
    await openLibrary();
    await fireEvent.keyDown(grid(), { key: "a", ctrlKey: true });
    await waitFor(() => expect(summary()).not.toBeNull());
    await fireEvent.keyDown(grid(), { key: "Escape" });
    expect(summary()).toBeNull();
    expect(panel()).toBeNull();
    expect(selected()).toEqual([]);
  });

  it("the button of the summary clears it and gives the focus back to the grid", async () => {
    await openLibrary();
    await fireEvent.click(cell(1));
    await fireEvent.click(cell(2), { ctrlKey: true });
    await waitFor(() => expect(summary()).not.toBeNull());
    await fireEvent.click(
      screen.getByRole("button", { name: "Clear the selection" }),
    );
    expect(panel()).toBeNull();
    expect(grid()).toHaveFocus();
  });

  it("a plain click goes back to one image and its preview", async () => {
    await openLibrary();
    await fireEvent.keyDown(grid(), { key: "a", ctrlKey: true });
    await waitFor(() => expect(summary()).not.toBeNull());
    await fireEvent.click(cell(3));
    await screen.findByRole("complementary", { name: "Selected image" });
    expect(selected()).toEqual([3]);
    await large("img-3.jpg");
  });

  it("Enter opens the full screen view on one image, Escape closes the view first, then the selection", async () => {
    await openLibrary();
    await fireEvent.click(cell(1));
    await fireEvent.click(cell(2), { ctrlKey: true });
    await waitFor(() => expect(summary()).not.toBeNull());
    await fireEvent.keyDown(grid(), { key: "Enter" });
    const dialog = await screen.findByRole("dialog", { name: "img-2.jpg" });
    expect(selected()).toEqual([2]);

    await fireEvent.keyDown(dialog, { key: "Escape" });
    expect(viewer()).toBeNull();
    expect(panel()).not.toBeNull();
    await fireEvent.keyDown(grid(), { key: "Escape" });
    expect(panel()).toBeNull();
  });

  it("changing the sort clears it", async () => {
    await openLibrary();
    await fireEvent.keyDown(grid(), { key: "a", ctrlKey: true });
    await waitFor(() => expect(summary()).not.toBeNull());
    await fireEvent.change(screen.getByLabelText("Sort by"), {
      target: { value: "dateTaken" },
    });
    expect(panel()).toBeNull();
    expect(selected()).toEqual([]);
  });
});

describe("while the scan adds images", () => {
  /** The library as a list of ids in the current order; the scan changes it. */
  let order: number[];
  let bus: ReturnType<typeof routeEvents>;

  beforeEach(() => {
    order = Array.from({ length: TOTAL }, (_, i) => i);
    bus = routeEvents(listenMock);
    routeInvoke(invokeMock, {
      scan_status: () => ({ state: "idle" }),
      scan_start: () => undefined,
      library_stats: () => ({
        total: order.length,
        failed: 0,
        hashed: order.length,
      }),
      library_list: (args) => {
        const { offset, limit } = args as { offset: number; limit: number };
        return order.slice(offset, offset + limit).map((id) => imageRecord(id));
      },
      library_get: (args) => {
        const id = (args as { id: number }).id;
        return order.includes(id) ? imageRecord(id) : null;
      },
      library_position: (args) => {
        const index = order.indexOf((args as { id: number }).id);
        return index < 0 ? null : index;
      },
      library_preview: (args) =>
        `C:\\session\\previews\\${(args as { id: number }).id}.jpg`,
    });
  });

  const scanEnds = () =>
    bus.emit("scan://finished", {
      found: order.length,
      new: 0,
      updated: 0,
      unchanged: order.length,
      removed: 0,
      failed: 0,
      cancelled: false,
      thumbnailsWritten: 0,
      warnings: [],
    });

  it("keeps the panel on the same image and moves the selection to where it went", async () => {
    await openLibrary();
    await fireEvent.click(cell(2));
    await large("img-2.jpg");

    order = [100, 101, 102, ...order];
    scanEnds();

    await waitFor(() =>
      expect(cell(5)).toHaveAttribute("aria-selected", "true"),
    );
    expect(cell(2)).toHaveAttribute("aria-selected", "false");
    expect(cell(5)).toHaveAccessibleName("img-2.jpg");
    expect(panel()).toHaveTextContent("img-2.jpg");
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent(
      "img-2.jpg",
    );
    // No other preview was asked for on the way.
    expect(previewCalls()).toEqual([2]);
  });

  it("keeps the grid where it is when the first click, which takes the focus, opens the panel", async () => {
    const user = userEvent.setup();
    await openLibrary();
    await viewport.scrollTo(grid(), 100);
    // Distance between the top of the clicked image and the top of the viewport.
    const offset = (): number =>
      parseFloat((cell(10).parentElement as HTMLElement).style.top) -
      grid().scrollTop;
    const before = offset();
    expect(grid()).not.toHaveFocus();

    await user.click(cell(10));
    await screen.findByRole("complementary");
    // The panel narrows the grid, as the browser does.
    await viewport.resize(400, 600);

    expect(grid()).toHaveFocus();
    expect(cell(10)).toHaveAttribute("aria-selected", "true");
    expect(grid().scrollTop).toBeGreaterThan(0);
    expect(offset()).toBe(before);
  });

  it("neither scrolls the grid nor jumps the keyboard cursor, and the arrows go on from the image", async () => {
    await openLibrary();
    await viewport.scrollTo(grid(), 100);
    await fireEvent.click(cell(10));
    await screen.findByRole("complementary");
    const top = grid().scrollTop;

    order = [100, 101, 102, 103, 104, 105, 106, ...order];
    scanEnds();
    await waitFor(() =>
      expect(cell(17)).toHaveAttribute("aria-selected", "true"),
    );

    expect(grid().scrollTop).toBe(top);
    expect(grid().getAttribute("aria-activedescendant")).toBe(cell(17).id);
    // The next image of the new order, not the one at the place of the old cursor.
    await fireEvent.keyDown(grid(), { key: "ArrowRight" });
    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent(
        "img-11.jpg",
      ),
    );
    expect(cell(18)).toHaveAttribute("aria-selected", "true");
  });

  it("keeps the full screen view on the same image and moves on from it", async () => {
    await openLibrary();
    await fireEvent.keyDown(grid(), { key: "ArrowRight" });
    await fireEvent.keyDown(grid(), { key: "Enter" });
    const dialog = await screen.findByRole("dialog", { name: "img-1.jpg" });

    order = [100, 101, ...order];
    scanEnds();
    await waitFor(() =>
      expect(cell(3)).toHaveAttribute("aria-selected", "true"),
    );
    expect(viewer()).toBe(dialog);
    expect(dialog).toHaveAccessibleName("img-1.jpg");

    await fireEvent.keyDown(dialog, { key: "ArrowRight" });
    await screen.findByRole("dialog", { name: "img-2.jpg" });
    await fireEvent.keyDown(dialog, { key: "ArrowLeft" });
    await fireEvent.keyDown(dialog, { key: "ArrowLeft" });
    await screen.findByRole("dialog", { name: "img-0.jpg" });
  });

  it("closes the panel and the full screen view when the image is gone", async () => {
    await openLibrary();
    await fireEvent.click(cell(2));
    await fireEvent.keyDown(grid(), { key: "Enter" });
    await screen.findByRole("dialog");

    order = order.filter((id) => id !== 2);
    scanEnds();

    await waitFor(() => expect(panel()).toBeNull());
    expect(viewer()).toBeNull();
  });
});

describe("clusters", () => {
  /** The cluster of each image and the name of each cluster, as the fake backend keeps them. */
  let clusterOfImage: Map<number, number>;
  let clusterNames: Map<number, string | null>;
  let nextCluster: number;
  let clusterFailure: unknown;
  const clusterCalls = (command: string) =>
    invokeMock.mock.calls.filter(([c]) => c === command);

  const members = (id: number) =>
    [...clusterOfImage]
      .filter(([, cluster]) => cluster === id)
      .map(([image]) => ({ id: image, size: imageRecord(image).size }));
  const info = (id: number) => ({
    id,
    name: clusterNames.get(id) ?? null,
    size: members(id).length,
  });

  beforeEach(() => {
    clusterOfImage = new Map();
    clusterNames = new Map();
    nextCluster = 1;
    clusterFailure = null;
    records = (index) => {
      const cluster = clusterOfImage.get(index) ?? null;
      return imageRecord(index, {
        clusterId: cluster,
        clusterName:
          cluster === null ? null : (clusterNames.get(cluster) ?? null),
      });
    };
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(
      async (command: string, args?: Record<string, unknown>) => {
        if (command.startsWith("cluster_") && clusterFailure) {
          throw clusterFailure;
        }
        switch (command) {
          case "cluster_create": {
            const id = nextCluster++;
            for (const image of args!.ids as number[]) {
              clusterOfImage.set(image, id);
            }
            clusterNames.set(id, null);
            return info(id);
          }
          case "cluster_rename": {
            const { id, name } = args as { id: number; name: string | null };
            clusterNames.set(id, name);
            return info(id);
          }
          case "cluster_dissolve": {
            const { id } = args as { id: number };
            for (const [image, cluster] of [...clusterOfImage]) {
              if (cluster === id) clusterOfImage.delete(image);
            }
            return undefined;
          }
          case "cluster_members": {
            const { id } = args as { id: number };
            return { cluster: info(id), images: members(id) };
          }
          case "library_get":
            return records((args as { id: number }).id);
          case "library_position":
            return (args as { id: number }).id;
          default:
            return base(command, args);
        }
      },
    );
  });

  const button = (name: string | RegExp) =>
    screen.getByRole("button", { name });

  it("offers the cluster sort and asks the backend for that order", async () => {
    await openLibrary();
    const select = screen.getByLabelText("Sort by");
    expect(
      within(select)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["Path", "Date taken", "Similarity", "Cluster"]);
    await fireEvent.change(select, { target: { value: "cluster" } });
    await screen.findByAltText("img-0.jpg");
    const lists = invokeMock.mock.calls.filter(([c]) => c === "library_list");
    expect((lists.at(-1)?.[1] as { sort: string }).sort).toBe("cluster");
  });

  it("marks the images of a cluster with its name or its number, and the others with nothing", async () => {
    clusterOfImage = new Map([
      [0, 3],
      [1, 3],
      [2, 4],
    ]);
    clusterNames.set(4, "Holiday");
    await openLibrary();
    expect(cell(0)).toHaveTextContent("Cluster 3");
    expect(cell(1)).toHaveTextContent("Cluster 3");
    expect(cell(2)).toHaveTextContent("Holiday");
    expect(cell(2)).not.toHaveTextContent("Cluster 4");
    expect(cell(3)).not.toHaveTextContent("Cluster");
    expect(within(cell(2)).getByTitle("In Holiday")).toBeInTheDocument();
  });

  it("makes a cluster of the one image shown in the panel, which then shows it", async () => {
    await openLibrary();
    await fireEvent.click(cell(5));
    await screen.findByRole("complementary", { name: "Selected image" });
    expect(screen.queryByRole("button", { name: "Rename" })).toBeNull();

    await fireEvent.click(button("Create a cluster from this image"));
    await waitFor(() => expect(cell(5)).toHaveTextContent("Cluster 1"));
    expect(clusterCalls("cluster_create")[0][1]).toEqual({ ids: [5] });
    const shown = screen.getByRole("complementary", {
      name: "Selected image",
    });
    expect(shown).toHaveTextContent("In Cluster 1");
    // The only image of its cluster: the selection already is the cluster.
    await waitFor(() =>
      expect(
        within(shown).queryByRole("button", {
          name: /Create a cluster|Select the cluster/,
        }),
      ).toBeNull(),
    );
    expect(
      within(shown).getByRole("button", { name: "Rename" }),
    ).toBeInTheDocument();
    expect(cell(5)).toHaveAttribute("aria-selected", "true");
  });

  it("makes a cluster of several images, which stay selected and can be renamed or dissolved", async () => {
    await openLibrary();
    await fireEvent.click(cell(1));
    await fireEvent.click(cell(4), { ctrlKey: true });
    await fireEvent.click(cell(6), { ctrlKey: true });
    await screen.findByRole("heading", { name: "3 images selected" });

    await fireEvent.click(button("Create a cluster from these 3 images"));
    await waitFor(() => expect(cell(4)).toHaveTextContent("Cluster 1"));
    expect(clusterCalls("cluster_create")[0][1]).toEqual({ ids: [1, 4, 6] });
    // Still the same three images, now exactly one cluster: nothing to create or select.
    expect(
      screen.getByRole("heading", { name: "3 images selected" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("complementary")).toHaveTextContent("In Cluster 1");
    expect(
      screen.queryByRole("button", { name: /Create a cluster/ }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Select the cluster" }),
    ).toBeNull();
    for (const index of [1, 4, 6]) {
      expect(cell(index)).toHaveAttribute("aria-selected", "true");
    }

    await fireEvent.click(button("Rename"));
    const field = screen.getByLabelText("Cluster name");
    await fireEvent.input(field, { target: { value: "  Beach  " } });
    await fireEvent.click(button("Save"));
    await waitFor(() => expect(cell(4)).toHaveTextContent("Beach"));
    expect(clusterCalls("cluster_rename")[0][1]).toEqual({
      id: 1,
      name: "  Beach  ",
    });
    expect(screen.getByRole("complementary")).toHaveTextContent("In Beach");
    await waitFor(() =>
      expect(screen.queryByLabelText("Cluster name")).toBeNull(),
    );

    await fireEvent.click(button("Dissolve"));
    await waitFor(() => expect(cell(4)).not.toHaveTextContent("Beach"));
    expect(clusterCalls("cluster_dissolve")[0][1]).toEqual({ id: 1 });
    // The images stay, selected, and can be grouped again.
    expect(
      screen.getByRole("heading", { name: "3 images selected" }),
    ).toBeInTheDocument();
    expect(button("Create a cluster from these 3 images")).toBeInTheDocument();
  });

  it("selects the whole cluster from the panel of one of its images", async () => {
    clusterOfImage = new Map([
      [2, 1],
      [7, 1],
      [9, 1],
    ]);
    nextCluster = 2;
    await openLibrary();
    await fireEvent.click(cell(7));
    await screen.findByRole("complementary", { name: "Selected image" });
    await fireEvent.click(button("Select the cluster"));

    await screen.findByRole("heading", { name: "3 images selected" });
    for (const index of [2, 7, 9]) {
      expect(cell(index)).toHaveAttribute("aria-selected", "true");
    }
    expect(cell(3)).toHaveAttribute("aria-selected", "false");
  });

  it("cancels a rename with Escape without closing the panel", async () => {
    clusterOfImage = new Map([[3, 1]]);
    nextCluster = 2;
    await openLibrary();
    await fireEvent.click(cell(3));
    await screen.findByRole("complementary");
    await fireEvent.click(button("Rename"));
    const field = screen.getByLabelText("Cluster name");
    expect(field).toHaveAttribute("maxlength", "80");
    expect(field).toHaveAttribute("placeholder", "Cluster 1");

    await fireEvent.keyDown(field, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByLabelText("Cluster name")).toBeNull(),
    );
    expect(panel()).not.toBeNull();
    expect(clusterCalls("cluster_rename")).toHaveLength(0);
    // A second Escape closes the panel as it always did.
    await fireEvent.keyDown(grid(), { key: "Escape" });
    expect(panel()).toBeNull();
  });

  it("says what went wrong from the code, never the text of the backend", async () => {
    await openLibrary();
    await fireEvent.click(cell(5));
    await screen.findByRole("complementary");
    clusterFailure = backendError("image_not_found", "raw backend text");
    await fireEvent.click(button("Create a cluster from this image"));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The cluster could not be changed");
    expect(alert).toHaveTextContent(
      "This image is not in the library any more.",
    );
    expect(document.body).not.toHaveTextContent("raw backend text");
    expect(cell(5)).not.toHaveTextContent("Cluster");
    expect(cell(5)).toHaveAttribute("aria-selected", "true");
  });
});

describe("clusters: whole clusters and focus", () => {
  let clusterOfImage: Map<number, number>;
  const calls = (command: string) =>
    invokeMock.mock.calls.filter(([c]) => c === command);

  beforeEach(() => {
    clusterOfImage = new Map([
      [2, 1],
      [3, 1],
      [4, 1],
    ]);
    records = (index) => {
      const cluster = clusterOfImage.get(index) ?? null;
      return imageRecord(index, { clusterId: cluster, clusterName: null });
    };
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(
      async (command: string, args?: Record<string, unknown>) => {
        switch (command) {
          case "cluster_members": {
            const { id } = args as { id: number };
            const images = [...clusterOfImage]
              .filter(([, cluster]) => cluster === id)
              .map(([image]) => ({ id: image, size: records(image).size }));
            return {
              cluster: { id, name: null, size: images.length },
              images,
            };
          }
          case "cluster_dissolve":
            clusterOfImage.clear();
            return undefined;
          case "library_get":
            return records((args as { id: number }).id);
          case "library_position":
            return (args as { id: number }).id;
          default:
            return base(command, args);
        }
      },
    );
  });

  it("does not offer to create a cluster of exactly the images of one", async () => {
    await openLibrary();
    await fireEvent.click(cell(2));
    await screen.findByRole("complementary", { name: "Selected image" });
    // One of three: it can be moved to a cluster of its own.
    expect(
      screen.getByRole("button", { name: "Create a cluster from this image" }),
    ).toBeInTheDocument();

    await fireEvent.click(cell(4), { shiftKey: true });
    await screen.findByRole("heading", { name: "3 images selected" });
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /Create a cluster/ }),
      ).toBeNull(),
    );
    expect(screen.getByRole("complementary")).toHaveTextContent("In Cluster 1");
    expect(calls("cluster_create")).toHaveLength(0);

    // Add an image of none: a different set, it can be grouped.
    await fireEvent.click(cell(6), { ctrlKey: true });
    await screen.findByRole("button", {
      name: "Create a cluster from these 4 images",
    });
  });

  it("gives the focus to the heading of the panel when Dissolve removes its button", async () => {
    await openLibrary();
    await fireEvent.click(cell(3));
    await screen.findByRole("complementary", { name: "Selected image" });
    const dissolve = screen.getByRole("button", { name: "Dissolve" });
    dissolve.focus();
    await fireEvent.click(dissolve);
    await waitFor(() => expect(cell(3)).not.toHaveTextContent("Cluster 1"));
    const heading = screen.getByRole("heading", { level: 2 });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(screen.getByRole("complementary")).not.toHaveTextContent(
      "In Cluster",
    );
    expect(
      within(screen.getByRole("complementary"))
        .getAllByRole("status")
        .map((region) => region.textContent),
    ).toContain("Cluster dissolved. The images stay in the library.");
  });
});

describe("removing images from the session", () => {
  /** The images the fake backend hides, and what it was last asked. */
  let hidden: Set<number>;
  let lastRemoved: number[];
  let removalFailure: unknown;
  const calls = (command: string) =>
    invokeMock.mock.calls.filter(([c]) => c === command);
  const visible = () =>
    Array.from({ length: TOTAL }, (_, i) => i).filter((i) => !hidden.has(i));

  beforeEach(() => {
    hidden = new Set();
    lastRemoved = [];
    removalFailure = null;
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(
      async (command: string, args?: Record<string, unknown>) => {
        switch (command) {
          case "library_stats":
            return {
              total: visible().length,
              failed: 0,
              hashed: visible().length,
            };
          case "library_list": {
            const { offset, limit } = args as { offset: number; limit: number };
            return visible()
              .slice(offset, offset + limit)
              .map((id) => records(id));
          }
          case "library_get": {
            const { id } = args as { id: number };
            return visible().includes(id) ? records(id) : null;
          }
          case "library_position": {
            const index = visible().indexOf((args as { id: number }).id);
            return index < 0 ? null : index;
          }
          case "library_remove": {
            if (removalFailure) throw removalFailure;
            lastRemoved = (args as { ids: number[] }).ids;
            for (const id of lastRemoved) hidden.add(id);
            return { removalId: 7, removed: lastRemoved.length };
          }
          case "library_restore": {
            for (const id of lastRemoved) hidden.delete(id);
            return { restored: lastRemoved.length };
          }
          default:
            return base(command, args);
        }
      },
    );
  });

  const removeButton = (name: string | RegExp) =>
    screen.getByRole("button", { name });
  // The scan header has a Cancel of its own: ask the dialog.
  const inDialog = (name: string) =>
    within(screen.getByRole("alertdialog")).getByRole("button", { name });

  it("asks first: Cancel removes nothing and the panel stays", async () => {
    await openLibrary();
    await fireEvent.click(cell(2));
    await screen.findByRole("complementary", { name: "Selected image" });

    const open = removeButton("Remove this image from the session");
    open.focus();
    await fireEvent.click(open);
    const dialog = await screen.findByRole("alertdialog", {
      name: "Remove this image from the session?",
    });
    expect(dialog).toHaveTextContent("The files stay on disk");
    expect(inDialog("Cancel")).toHaveFocus();

    await fireEvent.click(inDialog("Cancel"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(calls("library_remove")).toHaveLength(0);
    expect(panel()).not.toBeNull();
    expect(open).toHaveFocus();
  });

  it("Escape in the question closes only the question, not the panel", async () => {
    await openLibrary();
    await fireEvent.click(cell(2));
    await screen.findByRole("complementary", { name: "Selected image" });
    await fireEvent.click(removeButton("Remove this image from the session"));
    await screen.findByRole("alertdialog");

    await fireEvent.keyDown(inDialog("Cancel"), { key: "Escape" });

    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(panel()).not.toBeNull();
    expect(cell(2)).toHaveAttribute("aria-selected", "true");
    expect(calls("library_remove")).toHaveLength(0);
  });

  it("removes the image, closes the panel, announces it and gives the keyboard to the grid", async () => {
    await openLibrary();
    await fireEvent.click(cell(2));
    await screen.findByRole("complementary", { name: "Selected image" });

    await fireEvent.click(removeButton("Remove this image from the session"));
    await fireEvent.click(removeButton("Remove from the session"));

    await screen.findByText("1 image removed from the session.");
    expect(calls("library_remove")[0]?.[1]).toEqual({ ids: [2] });
    expect(panel()).toBeNull();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    // The list moved up by one: position 2 shows the next image.
    await waitFor(() => expect(cell(2)).toHaveTextContent(/img-3\.jpg/));
    expect(screen.getByText("49 images")).toBeInTheDocument();
    expect(removeButton("Undo")).not.toHaveFocus();
    await waitFor(() => expect(grid()).toHaveFocus());
  });

  it("removes several images with the count in the question", async () => {
    await openLibrary();
    await fireEvent.click(cell(2));
    await fireEvent.click(cell(4), { ctrlKey: true });
    await screen.findByRole("heading", { name: "2 images selected" });

    await fireEvent.click(
      removeButton("Remove these 2 images from the session"),
    );
    await screen.findByRole("alertdialog", {
      name: "Remove these 2 images from the session?",
    });
    await fireEvent.click(removeButton("Remove from the session"));

    await screen.findByText("2 images removed from the session.");
    expect(
      (calls("library_remove")[0]?.[1] as { ids: number[] }).ids.sort(),
    ).toEqual([2, 4]);
    expect(panel()).toBeNull();
  });

  it("undoes the removal from the notice and gives the keyboard back to the grid", async () => {
    await openLibrary();
    await fireEvent.click(cell(2));
    await screen.findByRole("complementary", { name: "Selected image" });
    await fireEvent.click(removeButton("Remove this image from the session"));
    await fireEvent.click(removeButton("Remove from the session"));
    await screen.findByText("1 image removed from the session.");

    await fireEvent.click(removeButton("Undo"));

    await screen.findByText("1 image restored.");
    expect(calls("library_restore")[0]?.[1]).toEqual({ removalId: 7 });
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    await waitFor(() => expect(cell(2)).toHaveTextContent(/img-2\.jpg/));
    expect(screen.getByText("50 images")).toBeInTheDocument();
    await waitFor(() => expect(grid()).toHaveFocus());
    // The restored image is not selected again: no panel.
    expect(panel()).toBeNull();
  });

  it("dismisses the notice", async () => {
    await openLibrary();
    await fireEvent.click(cell(2));
    await fireEvent.click(removeButton("Remove this image from the session"));
    await fireEvent.click(removeButton("Remove from the session"));
    await screen.findByText("1 image removed from the session.");

    await fireEvent.click(removeButton("Dismiss"));

    await waitFor(() =>
      expect(
        screen.queryByText("1 image removed from the session."),
      ).toBeNull(),
    );
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("keeps the selection and shows the failure by its code when the removal fails", async () => {
    removalFailure = backendError("index_database", "SQLITE raw text");
    await openLibrary();
    await fireEvent.click(cell(2));
    await screen.findByRole("complementary", { name: "Selected image" });
    const open = removeButton("Remove this image from the session");
    open.focus();
    await fireEvent.click(open);
    await fireEvent.click(removeButton("Remove from the session"));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The images could not be removed");
    expect(alert).not.toHaveTextContent("SQLITE raw text");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(panel()).not.toBeNull();
    expect(cell(2)).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    await waitFor(() => expect(open).toHaveFocus());
  });
});

describe("moving images to the Recycle Bin", () => {
  /** The images the fake backend moved to the bin, and what it was last asked. */
  let gone: Set<number>;
  let cannotMove: Map<number, string>;
  let deleteFailure: unknown;
  const calls = (command: string) =>
    invokeMock.mock.calls.filter(([c]) => c === command);
  const visible = () =>
    Array.from({ length: TOTAL }, (_, i) => i).filter((i) => !gone.has(i));

  beforeEach(() => {
    gone = new Set();
    cannotMove = new Map();
    deleteFailure = null;
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(
      async (command: string, args?: Record<string, unknown>) => {
        switch (command) {
          case "library_stats":
            return {
              total: visible().length,
              failed: 0,
              hashed: visible().length,
            };
          case "library_list": {
            const { offset, limit } = args as { offset: number; limit: number };
            return visible()
              .slice(offset, offset + limit)
              .map((id) => records(id));
          }
          case "library_get": {
            const { id } = args as { id: number };
            return visible().includes(id) ? records(id) : null;
          }
          case "library_position": {
            const index = visible().indexOf((args as { id: number }).id);
            return index < 0 ? null : index;
          }
          case "library_remove": {
            const { ids } = args as { ids: number[] };
            for (const id of ids) gone.add(id);
            return { removalId: 7, removed: ids.length };
          }
          case "library_delete": {
            if (deleteFailure) throw deleteFailure;
            const { ids } = args as { ids: number[] };
            const deleted: number[] = [];
            const failed: { id: number; code: string }[] = [];
            for (const id of ids) {
              const code = cannotMove.get(id);
              if (code) {
                failed.push({ id, code });
              } else {
                gone.add(id);
                deleted.push(id);
              }
            }
            return { deleted, failed };
          }
          default:
            return base(command, args);
        }
      },
    );
  });

  const button = (name: string | RegExp) =>
    screen.getByRole("button", { name });
  // The scan header has a Cancel of its own: ask the dialog.
  const inDialog = (name: string) =>
    within(screen.getByRole("alertdialog")).getByRole("button", { name });

  it("asks first: Cancel moves nothing, the panel stays and the focus goes back to the button", async () => {
    await openLibrary();
    await fireEvent.click(cell(2));
    await screen.findByRole("complementary", { name: "Selected image" });

    const open = button("Move this image to the Recycle Bin");
    open.focus();
    await fireEvent.click(open);
    const dialog = await screen.findByRole("alertdialog", {
      name: "Move this image to the Recycle Bin?",
    });
    expect(dialog).toHaveTextContent("Windows Recycle Bin");
    expect(dialog).toHaveTextContent("skarzh cannot undo this");
    expect(inDialog("Cancel")).toHaveFocus();

    await fireEvent.click(inDialog("Cancel"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(calls("library_delete")).toHaveLength(0);
    expect(panel()).not.toBeNull();
    expect(open).toHaveFocus();
  });

  it("Escape in the question closes only the question, not the panel", async () => {
    await openLibrary();
    await fireEvent.click(cell(2));
    await screen.findByRole("complementary", { name: "Selected image" });
    await fireEvent.click(button("Move this image to the Recycle Bin"));
    await screen.findByRole("alertdialog");

    await fireEvent.keyDown(inDialog("Cancel"), { key: "Escape" });

    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(panel()).not.toBeNull();
    expect(cell(2)).toHaveAttribute("aria-selected", "true");
    expect(calls("library_delete")).toHaveLength(0);
  });

  it("moves the image, closes the panel, announces it and gives the keyboard to the grid", async () => {
    await openLibrary();
    await fireEvent.click(cell(2));
    await screen.findByRole("complementary", { name: "Selected image" });

    await fireEvent.click(button("Move this image to the Recycle Bin"));
    await fireEvent.click(inDialog("Move to the Recycle Bin"));

    await screen.findByText("1 image moved to the Recycle Bin.");
    expect(calls("library_delete")[0]?.[1]).toEqual({ ids: [2] });
    expect(panel()).toBeNull();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    // The list moved up by one: position 2 shows the next image.
    await waitFor(() => expect(cell(2)).toHaveTextContent(/img-3\.jpg/));
    expect(screen.getByText("49 images")).toBeInTheDocument();
    await waitFor(() => expect(grid()).toHaveFocus());
    // No Undo for it: the Recycle Bin is the undo.
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("moves several images with the count in the question", async () => {
    await openLibrary();
    await fireEvent.click(cell(2));
    await fireEvent.click(cell(4), { ctrlKey: true });
    await screen.findByRole("heading", { name: "2 images selected" });

    await fireEvent.click(button("Move these 2 images to the Recycle Bin"));
    await screen.findByRole("alertdialog", {
      name: "Move these 2 images to the Recycle Bin?",
    });
    await fireEvent.click(inDialog("Move to the Recycle Bin"));

    await screen.findByText("2 images moved to the Recycle Bin.");
    expect(
      (calls("library_delete")[0]?.[1] as { ids: number[] }).ids.sort(),
    ).toEqual([2, 4]);
    expect(panel()).toBeNull();
  });

  it("keeps the images that could not be moved selected and says why, by reason", async () => {
    cannotMove.set(4, "file_in_use");
    await openLibrary();
    await fireEvent.click(cell(2));
    await fireEvent.click(cell(4), { ctrlKey: true });
    await screen.findByRole("heading", { name: "2 images selected" });

    await fireEvent.click(button("Move these 2 images to the Recycle Bin"));
    await fireEvent.click(inDialog("Move to the Recycle Bin"));

    await screen.findByText("1 image moved to the Recycle Bin.");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("1 image could not be moved");
    expect(alert).toHaveTextContent(
      "Another program is using this file. Close it, then try again.",
    );
    // Image 4 is still in the library and selected: the panel shows it, as a single image.
    const complementary = await screen.findByRole("complementary", {
      name: "Selected image",
    });
    expect(complementary).toHaveTextContent("img-4.jpg");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await waitFor(() => expect(grid()).toHaveFocus());
    expect(screen.getByText("49 images")).toBeInTheDocument();
  });

  it("changes nothing when no file could be moved, and gives the focus back to the button", async () => {
    cannotMove.set(2, "file_not_found");
    await openLibrary();
    await fireEvent.click(cell(2));
    await screen.findByRole("complementary", { name: "Selected image" });
    const open = button("Move this image to the Recycle Bin");
    open.focus();
    await fireEvent.click(open);
    await fireEvent.click(inDialog("Move to the Recycle Bin"));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("1 image could not be moved");
    expect(alert).toHaveTextContent("scan again to update it");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(panel()).not.toBeNull();
    expect(cell(2)).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("50 images")).toBeInTheDocument();
    await waitFor(() => expect(open).toHaveFocus());
  });

  it("shows a failed call by its code and keeps the selection", async () => {
    deleteFailure = backendError("delete_cancelled", "raw text");
    await openLibrary();
    await fireEvent.click(cell(2));
    await screen.findByRole("complementary", { name: "Selected image" });
    const open = button("Move this image to the Recycle Bin");
    open.focus();
    await fireEvent.click(open);
    await fireEvent.click(inDialog("Move to the Recycle Bin"));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "The images could not be moved to the Recycle Bin",
    );
    expect(alert).toHaveTextContent("The session was reset");
    expect(alert).not.toHaveTextContent("raw text");
    expect(panel()).not.toBeNull();
    await waitFor(() => expect(open).toHaveFocus());
  });

  it("dismisses the notice and gives the keyboard to the grid", async () => {
    await openLibrary();
    await fireEvent.click(cell(2));
    await fireEvent.click(button("Move this image to the Recycle Bin"));
    await fireEvent.click(inDialog("Move to the Recycle Bin"));
    await screen.findByText("1 image moved to the Recycle Bin.");

    await fireEvent.click(button("Dismiss"));

    await waitFor(() =>
      expect(
        screen.queryByText("1 image moved to the Recycle Bin."),
      ).toBeNull(),
    );
    await waitFor(() => expect(grid()).toHaveFocus());
  });

  it("does not change the Undo bar of an earlier removal", async () => {
    await openLibrary();
    await fireEvent.click(cell(2));
    await fireEvent.click(button("Remove this image from the session"));
    await fireEvent.click(button("Remove from the session"));
    await screen.findByText("1 image removed from the session.");
    expect(calls("library_delete")).toHaveLength(0);

    await fireEvent.click(cell(5));
    await fireEvent.click(button("Move this image to the Recycle Bin"));
    await fireEvent.click(inDialog("Move to the Recycle Bin"));
    await screen.findByText("1 image moved to the Recycle Bin.");

    expect(
      screen.getByText("1 image removed from the session."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Undo" })).toBeEnabled();
  });

  describe("from the full screen view", () => {
    /** The full screen view, open on the image at `index`. */
    async function openViewer(index: number, name = `img-${index}.jpg`) {
      await openLibrary();
      await fireEvent.click(cell(index));
      await fireEvent.dblClick(cell(index));
      return screen.findByRole("dialog", { name });
    }
    const deleteInViewer = (dialog: HTMLElement) =>
      within(dialog).getByRole("button", {
        name: "Move this image to the Recycle Bin",
      });

    it("moves the image on the Delete key and Enter, and shows the next one, keeping the view and its focus", async () => {
      const dialog = await openViewer(2);

      await fireEvent.keyDown(dialog, { key: "Delete" });
      const question = await screen.findByRole("alertdialog", {
        name: "Move this image to the Recycle Bin?",
      });
      // Enter answers: the focus starts on the confirm button. Nothing moved yet.
      expect(inDialog("Move to the Recycle Bin")).toHaveFocus();
      expect(calls("library_delete")).toHaveLength(0);
      expect(dialog).toContainElement(question);

      await userEvent.keyboard("{Enter}");

      await screen.findByRole("dialog", { name: "img-3.jpg" });
      expect(calls("library_delete")).toHaveLength(1);
      expect(calls("library_delete")[0]?.[1]).toEqual({ ids: [2] });
      expect(screen.queryByRole("alertdialog")).toBeNull();
      expect(viewer()).toBeInTheDocument();
      await waitFor(() => expect(viewer()).toHaveTextContent("3 / 49"));
      expect(within(viewer()!).getByRole("status")).toHaveTextContent(
        "1 image moved to the Recycle Bin.",
      );
      // The view keeps the keyboard (on the dialog, never on a button), and the selection and the
      // panel behind follow the image shown.
      await waitFor(() => expect(viewer()).toHaveFocus());
      expect(panel()).toHaveTextContent("img-3.jpg");
      expect(cell(2)).toHaveAttribute("aria-selected", "true");
      await fireEvent.keyDown(viewer()!, { key: "ArrowRight" });
      await screen.findByRole("dialog", { name: "img-4.jpg" });
    });

    it("moves the image with the button, whose question starts on Cancel", async () => {
      const dialog = await openViewer(2);
      const open = deleteInViewer(dialog);
      open.focus();
      await fireEvent.click(open);
      await screen.findByRole("alertdialog");
      expect(inDialog("Cancel")).toHaveFocus();

      await fireEvent.click(inDialog("Move to the Recycle Bin"));

      await screen.findByRole("dialog", { name: "img-3.jpg" });
      expect(calls("library_delete")[0]?.[1]).toEqual({ ids: [2] });
    });

    it("Escape closes only the question: the view, the selection and the panel stay, nothing moves, and the keys work again", async () => {
      const dialog = await openViewer(2);
      await fireEvent.keyDown(dialog, { key: "Delete" });
      await screen.findByRole("alertdialog");

      await fireEvent.keyDown(inDialog("Cancel"), { key: "Escape" });

      expect(screen.queryByRole("alertdialog")).toBeNull();
      expect(viewer()).toBe(dialog);
      expect(dialog).toHaveFocus();
      expect(panel()).not.toBeNull();
      expect(cell(2)).toHaveAttribute("aria-selected", "true");
      expect(calls("library_delete")).toHaveLength(0);

      await fireEvent.keyDown(dialog, { key: "ArrowRight" });
      await screen.findByRole("dialog", { name: "img-3.jpg" });
      await fireEvent.keyDown(viewer()!, { key: "Escape" });
      await waitFor(() => expect(viewer()).toBeNull());
      await waitFor(() => expect(grid()).toHaveFocus());
      expect(panel()).not.toBeNull();
    });

    it("Cancel gives the focus back to the button in the view, not to the grid", async () => {
      const dialog = await openViewer(2);
      const open = deleteInViewer(dialog);
      open.focus();
      await fireEvent.click(open);
      await fireEvent.click(inDialog("Cancel"));

      expect(screen.queryByRole("alertdialog")).toBeNull();
      expect(viewer()).toBe(dialog);
      expect(open).toHaveFocus();
      expect(calls("library_delete")).toHaveLength(0);
    });

    it("shows the previous image when the last one is moved", async () => {
      const dialog = await openViewer(2);
      // Go to the last image of the library.
      for (let i = 2; i < TOTAL - 1; i++) {
        await fireEvent.keyDown(viewer()!, { key: "ArrowRight" });
      }
      await screen.findByRole("dialog", { name: `img-${TOTAL - 1}.jpg` });
      expect(dialog).toBe(viewer());
      await waitFor(() => expect(previewCalls()).toContain(TOTAL - 1));

      await fireEvent.keyDown(viewer()!, { key: "Delete" });
      await userEvent.keyboard("{Enter}");

      await screen.findByRole("dialog", { name: `img-${TOTAL - 2}.jpg` });
      expect(calls("library_delete")[0]?.[1]).toEqual({ ids: [TOTAL - 1] });
      await waitFor(() =>
        expect(viewer()).toHaveTextContent(`${TOTAL - 1} / ${TOTAL - 1}`),
      );
    });

    it("closes the view when no image is left, and gives the keyboard to the library", async () => {
      // A library of one image.
      for (let i = 1; i < TOTAL; i++) gone.add(i);
      await openLibrary();
      await fireEvent.click(cell(0));
      await fireEvent.dblClick(cell(0));
      const dialog = await screen.findByRole("dialog", { name: "img-0.jpg" });

      await fireEvent.keyDown(dialog, { key: "Delete" });
      await userEvent.keyboard("{Enter}");

      await waitFor(() => expect(viewer()).toBeNull());
      expect(calls("library_delete")[0]?.[1]).toEqual({ ids: [0] });
      expect(panel()).toBeNull();
      expect(screen.queryByRole("alertdialog")).toBeNull();
      // Nothing is left to show: the empty library, the keyboard on its title.
      await screen.findByText("1 image moved to the Recycle Bin.");
      await waitFor(() =>
        expect(screen.getByRole("heading", { name: "Library" })).toHaveFocus(),
      );
    });

    it("keeps the view on the same image and says why when the file cannot be moved", async () => {
      cannotMove.set(2, "file_in_use");
      const dialog = await openViewer(2);
      await fireEvent.keyDown(dialog, { key: "Delete" });
      await userEvent.keyboard("{Enter}");

      const alert = await within(dialog).findByRole("alert");
      expect(alert).toHaveTextContent("1 image could not be moved");
      expect(alert).toHaveTextContent(
        "Another program is using this file. Close it, then try again.",
      );
      expect(viewer()).toBe(dialog);
      expect(dialog).toHaveAccessibleName("img-2.jpg");
      expect(dialog).toHaveTextContent("3 / 50");
      expect(cell(2)).toHaveAttribute("aria-selected", "true");
      expect(screen.queryByRole("alertdialog")).toBeNull();

      await fireEvent.click(
        within(dialog).getByRole("button", { name: "Dismiss" }),
      );
      await waitFor(() =>
        expect(within(dialog).queryByRole("alert")).toBeNull(),
      );
    });

    it("keeps the view on the same image when the call fails", async () => {
      deleteFailure = backendError("delete_cancelled", "raw text");
      const dialog = await openViewer(2);
      await fireEvent.keyDown(dialog, { key: "Delete" });
      await userEvent.keyboard("{Enter}");

      const alert = await within(dialog).findByRole("alert");
      expect(alert).toHaveTextContent("The session was reset");
      expect(alert).not.toHaveTextContent("raw text");
      expect(viewer()).toBe(dialog);
      expect(dialog).toHaveAccessibleName("img-2.jpg");
    });

    it("has no Delete shortcut in the grid or the panel", async () => {
      await openLibrary();
      await fireEvent.click(cell(2));
      const side = await screen.findByRole("complementary", {
        name: "Selected image",
      });
      await fireEvent.keyDown(grid(), { key: "Delete" });
      await fireEvent.keyDown(side, { key: "Delete" });
      await fireEvent.keyDown(window, { key: "Delete" });

      expect(screen.queryByRole("alertdialog")).toBeNull();
      expect(calls("library_delete")).toHaveLength(0);
    });
  });
});

describe("identical images in the panel", () => {
  /** The other images with the same bytes, by id. */
  let copies: Map<number, number[]>;
  let identicalFailure: unknown;
  let bus: ReturnType<typeof routeEvents>;

  beforeEach(() => {
    copies = new Map([
      [2, [7, 9]],
      [7, [2, 9]],
      [3, [4]],
    ]);
    identicalFailure = null;
    bus = routeEvents(listenMock);
    const backend = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(
      (command: string, args?: Record<string, unknown>) => {
        if (command !== "library_identical") return backend(command, args);
        if (identicalFailure) throw identicalFailure;
        const { id } = args as { id: number };
        return (copies.get(id) ?? []).map((other) => ({
          id: other,
          path: `C:\\photos\\2024\\img-${other}.jpg`,
        }));
      },
    );
  });

  const section = () =>
    screen.queryByRole("region", { name: "Identical images" });

  it("lists the identical images of the selected image, and nothing for one without", async () => {
    await openLibrary();
    await fireEvent.click(cell(2));
    const region = await screen.findByRole("region", {
      name: "Identical images",
    });
    expect(region).toHaveTextContent("Identical to 2 other images");
    expect(region).toHaveTextContent("C:\\photos\\2024\\img-7.jpg");
    expect(region).toHaveTextContent("C:\\photos\\2024\\img-9.jpg");
    // It is in the side panel, and offers no action.
    expect(screen.getByRole("complementary")).toContainElement(region);
    expect(within(region).queryByRole("button")).toBeNull();

    await fireEvent.click(cell(5));
    await large("img-5.jpg");
    await waitFor(() => expect(section()).toBeNull());
  });

  it("follows the selection, and shows nothing for several images", async () => {
    await openLibrary();
    await fireEvent.click(cell(3));
    expect(
      await screen.findByRole("region", { name: "Identical images" }),
    ).toHaveTextContent("Identical to 1 other image");

    await fireEvent.click(cell(2));
    await waitFor(() => expect(section()).toHaveTextContent("2 other images"));

    await fireEvent.click(cell(4), { ctrlKey: true });
    await screen.findByRole("complementary", { name: "Selected images" });
    expect(section()).toBeNull();
    expect(
      invokeMock.mock.calls.filter(([c]) => c === "library_identical"),
    ).toHaveLength(2);
  });

  it("reads the copies again when a scan ends", async () => {
    await openLibrary();
    await fireEvent.click(cell(5));
    await large("img-5.jpg");
    expect(section()).toBeNull();

    // The scan filled the hashes: the image has a copy now.
    copies.set(5, [8]);
    bus.emit("scan://finished", {
      found: TOTAL,
      new: 0,
      updated: 0,
      unchanged: TOTAL,
      removed: 0,
      failed: 0,
      cancelled: false,
      thumbnailsWritten: 0,
      warnings: [],
    });
    expect(
      await screen.findByRole("region", { name: "Identical images" }),
    ).toHaveTextContent("Identical to 1 other image");
  });

  it("is quiet when the copies cannot be read: no alert, the panel is as without the feature", async () => {
    identicalFailure = backendError("index_database", "raw text");
    await openLibrary();
    await fireEvent.click(cell(2));
    await large("img-2.jpg");
    await waitFor(() =>
      expect(
        invokeMock.mock.calls.some(([c]) => c === "library_identical"),
      ).toBe(true),
    );
    expect(section()).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("complementary")).not.toHaveTextContent("raw text");
  });
});

describe("the image display", () => {
  /** The images the fake backend hides (removed or moved to the bin). */
  let hidden: Set<number>;
  let total: number;
  let lastDeleted: number[];
  const calls = (command: string) =>
    invokeMock.mock.calls.filter(([c]) => c === command);
  const visible = () =>
    Array.from({ length: total }, (_, i) => i).filter((i) => !hidden.has(i));

  beforeEach(() => {
    hidden = new Set();
    total = TOTAL;
    lastDeleted = [];
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(
      async (command: string, args?: Record<string, unknown>) => {
        switch (command) {
          case "library_stats":
            return {
              total: visible().length,
              failed: 0,
              hashed: visible().length,
            };
          case "library_list": {
            const { offset, limit } = args as { offset: number; limit: number };
            return visible()
              .slice(offset, offset + limit)
              .map((id) => records(id));
          }
          case "library_get": {
            const { id } = args as { id: number };
            return visible().includes(id) ? records(id) : null;
          }
          case "library_position": {
            const index = visible().indexOf((args as { id: number }).id);
            return index < 0 ? null : index;
          }
          case "library_remove": {
            const { ids } = args as { ids: number[] };
            for (const id of ids) hidden.add(id);
            return { removalId: 7, removed: ids.length };
          }
          case "library_restore": {
            hidden.clear();
            return { restored: 1 };
          }
          case "library_delete": {
            const { ids } = args as { ids: number[] };
            lastDeleted = ids;
            for (const id of ids) hidden.add(id);
            return { deleted: ids, failed: [] };
          }
          default:
            return base(command, args);
        }
      },
    );
  });

  const strip = () => screen.getByRole("listbox", { name: "Image strip" });
  const options = () => screen.queryAllByRole("option");
  const option = (index: number) =>
    document.querySelector<HTMLElement>(
      `[role="option"][data-index="${index}"]`,
    )!;
  const stage = () => screen.getByRole("region", { name: "Image view" });
  const modeButton = (name: "Grid" | "Image") =>
    within(screen.getByRole("group", { name: "Display" })).getByRole("button", {
      name,
    });
  const aside = () =>
    screen.getByRole("complementary", { name: "Selected image" });
  /** The large preview of the stage. */
  const shownImage = () => document.querySelector<HTMLImageElement>("img.full");
  const button = (name: string | RegExp) =>
    screen.getByRole("button", { name });
  const inDialog = (name: string) =>
    within(screen.getByRole("alertdialog")).getByRole("button", { name });

  async function openImageDisplay(select?: number) {
    await openLibrary();
    if (select !== undefined) await fireEvent.click(cell(select));
    await fireEvent.click(modeButton("Image"));
    await screen.findByRole("listbox");
  }

  it("offers the two displays in the header, the grid being the default", async () => {
    await openLibrary();
    expect(screen.getByRole("group", { name: "Display" })).toBeInTheDocument();
    expect(modeButton("Grid")).toHaveAttribute("aria-pressed", "true");
    expect(modeButton("Image")).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("shows the first image large, with the strip under it, when nothing was selected", async () => {
    await openLibrary();
    await fireEvent.click(modeButton("Image"));

    await screen.findByRole("listbox");
    expect(screen.queryByRole("grid")).toBeNull();
    expect(modeButton("Image")).toHaveAttribute("aria-pressed", "true");
    expect(stage()).toBeInTheDocument();
    await waitFor(() => expect(shownImage()).not.toBeNull());
    expect(shownImage()).toHaveAttribute("alt", "img-0.jpg");
    expect(shownImage()).toHaveAttribute(
      "src",
      `asset://${encodeURIComponent("C:\\session\\previews\\0.jpg")}`,
    );
    expect(previewCalls()).toEqual([0]);
    expect(option(0)).toHaveAttribute("aria-selected", "true");
    // The panel has the details, no preview of its own and no close button.
    expect(aside()).toHaveTextContent("img-0.jpg");
    expect(aside()).toHaveTextContent("Canon EOS R5");
    expect(aside().querySelector("img")).toBeNull();
    expect(
      within(aside()).queryByRole("button", { name: "Close the panel" }),
    ).toBeNull();
    expect(screen.getByText("1 / 50")).toBeInTheDocument();
  });

  it("keeps the image that was selected in the grid, and goes back to it", async () => {
    await openLibrary();
    await fireEvent.click(cell(5));
    await screen.findByRole("complementary", { name: "Selected image" });

    await fireEvent.click(modeButton("Image"));
    await screen.findByRole("listbox");

    await waitFor(() =>
      expect(shownImage()).toHaveAttribute("alt", "img-5.jpg"),
    );
    expect(option(5)).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("6 / 50")).toBeInTheDocument();

    await fireEvent.click(modeButton("Grid"));
    await screen.findByRole("grid");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(cell(5)).toHaveAttribute("aria-selected", "true");
    expect(aside()).toHaveTextContent("img-5.jpg");
    // The screen did not read the library again from scratch: the pages are the view's.
    expect(calls("library_stats")).toHaveLength(1);
  });

  it("keeps only the focused image when several were selected in the grid", async () => {
    await openLibrary();
    await fireEvent.click(cell(2));
    await fireEvent.click(cell(4), { ctrlKey: true });
    await screen.findByRole("heading", { name: "2 images selected" });

    await fireEvent.click(modeButton("Image"));
    await screen.findByRole("listbox");

    expect(
      screen.queryByRole("heading", { name: "2 images selected" }),
    ).toBeNull();
    expect(aside()).toHaveTextContent("img-4.jpg");
    expect(
      options().filter((o) => o.getAttribute("aria-selected") === "true"),
    ).toHaveLength(1);
  });

  it("is remembered when the screen is opened again, in memory only", async () => {
    await openLibrary();
    await fireEvent.click(modeButton("Image"));
    await screen.findByRole("listbox");
    cleanup();

    render(LibraryScreen, { session });
    await screen.findByRole("listbox");
    expect(modeButton("Image")).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByRole("grid")).toBeNull();
  });

  describe("moving from image to image", () => {
    it("selects the image that is clicked in the strip and shows its preview", async () => {
      await openImageDisplay();
      await fireEvent.click(option(3));

      await waitFor(() =>
        expect(shownImage()).toHaveAttribute("alt", "img-3.jpg"),
      );
      expect(option(3)).toHaveAttribute("aria-selected", "true");
      expect(option(0)).toHaveAttribute("aria-selected", "false");
      expect(aside()).toHaveTextContent("img-3.jpg");
      expect(previewCalls()).toContain(3);
    });

    it("follows the keys of the strip, which has one tab stop", async () => {
      await openImageDisplay();
      strip().focus();

      await fireEvent.keyDown(strip(), { key: "ArrowRight" });
      await fireEvent.keyDown(strip(), { key: "ArrowRight" });
      await waitFor(() =>
        expect(shownImage()).toHaveAttribute("alt", "img-2.jpg"),
      );
      await fireEvent.keyDown(strip(), { key: "End" });
      await waitFor(() =>
        expect(shownImage()).toHaveAttribute("alt", "img-49.jpg"),
      );
      expect(screen.getByText("50 / 50")).toBeInTheDocument();
      await fireEvent.keyDown(strip(), { key: "Home" });
      await waitFor(() =>
        expect(shownImage()).toHaveAttribute("alt", "img-0.jpg"),
      );
      expect(strip()).toHaveFocus();
    });

    it("steps with Left and Right from the large image, once per key", async () => {
      await openImageDisplay(4);
      await waitFor(() => expect(shownImage()).not.toBeNull());

      await fireEvent.keyDown(document.body, { key: "ArrowRight" });
      expect(screen.getByText("6 / 50")).toBeInTheDocument();
      await fireEvent.keyDown(button("Next image"), { key: "ArrowLeft" });
      expect(screen.getByText("5 / 50")).toBeInTheDocument();
      // Not with a modifier, and not from the side panel.
      await fireEvent.keyDown(document.body, {
        key: "ArrowRight",
        ctrlKey: true,
      });
      await fireEvent.keyDown(
        screen.getByRole("heading", { level: 2, name: "img-4.jpg" }),
        { key: "ArrowRight" },
      );
      expect(screen.getByText("5 / 50")).toBeInTheDocument();
    });

    it("does not step from the header, where the arrows belong to the controls", async () => {
      await openImageDisplay(4);
      await fireEvent.keyDown(screen.getByLabelText("Sort by"), {
        key: "ArrowRight",
      });
      await fireEvent.keyDown(modeButton("Image"), { key: "ArrowRight" });
      expect(screen.getByText("5 / 50")).toBeInTheDocument();
    });

    it("has previous and next buttons, disabled at the ends", async () => {
      await openImageDisplay();
      const previous = button("Previous image");
      expect(previous).toHaveAttribute("aria-disabled", "true");
      await fireEvent.click(button("Next image"));
      expect(screen.getByText("2 / 50")).toBeInTheDocument();
      expect(previous).not.toHaveAttribute("aria-disabled");
      await fireEvent.click(previous);
      expect(screen.getByText("1 / 50")).toBeInTheDocument();
    });

    it("does not clear the image on Escape: there is always one", async () => {
      await openImageDisplay(4);
      strip().focus();
      await fireEvent.keyDown(strip(), { key: "Escape" });
      await fireEvent.keyDown(document.body, { key: "Escape" });
      expect(option(4)).toHaveAttribute("aria-selected", "true");
      expect(aside()).toHaveTextContent("img-4.jpg");
    });

    it("has no Delete shortcut", async () => {
      await openImageDisplay(4);
      strip().focus();
      await fireEvent.keyDown(strip(), { key: "Delete" });
      await fireEvent.keyDown(document.body, { key: "Delete" });
      expect(screen.queryByRole("alertdialog")).toBeNull();
      expect(calls("library_delete")).toHaveLength(0);
    });
  });

  describe("on a big library", () => {
    it("keeps a few dozen thumbnails in the page for 100,000 images", async () => {
      total = 100_000;
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation(
        async (command: string, args?: Record<string, unknown>) => {
          if (command === "library_stats") {
            return { total, failed: 0, hashed: total };
          }
          if (command === "library_list") {
            const { offset, limit } = args as { offset: number; limit: number };
            return Array.from({ length: limit }, (_, i) => records(offset + i));
          }
          return base(command, args);
        },
      );
      await openLibrary();
      await fireEvent.click(modeButton("Image"));
      await screen.findByRole("listbox");

      expect(options().length).toBeGreaterThan(0);
      expect(options().length).toBeLessThanOrEqual(40);
      expect(document.querySelectorAll("img").length).toBeLessThanOrEqual(60);
      expect(screen.getByText("1 / 100,000")).toBeInTheDocument();
    });
  });

  describe("changing the order", () => {
    it("shows the first image of the new order", async () => {
      await openImageDisplay(7);
      expect(option(7)).toHaveAttribute("aria-selected", "true");

      await fireEvent.change(screen.getByLabelText("Sort by"), {
        target: { value: "dateTaken" },
      });

      await waitFor(() =>
        expect(option(0)).toHaveAttribute("aria-selected", "true"),
      );
      await waitFor(() =>
        expect(shownImage()).toHaveAttribute("alt", "img-0.jpg"),
      );
      expect(strip().scrollLeft).toBe(0);
    });
  });

  describe("removing and deleting the image shown", () => {
    it("shows the next image once the image is removed, and gives the keyboard to the strip", async () => {
      await openImageDisplay(2);
      await waitFor(() => expect(shownImage()).not.toBeNull());

      await fireEvent.click(button("Remove this image from the session"));
      await fireEvent.click(button("Remove from the session"));

      await screen.findByText("1 image removed from the session.");
      expect(calls("library_remove")[0]?.[1]).toEqual({ ids: [2] });
      await waitFor(() =>
        expect(shownImage()).toHaveAttribute("alt", "img-3.jpg"),
      );
      expect(screen.getByText("49 images")).toBeInTheDocument();
      expect(aside()).toHaveTextContent("img-3.jpg");
      expect(screen.getByText("3 / 49")).toBeInTheDocument();
      await waitFor(() => expect(strip()).toHaveFocus());
    });

    it("keeps the image it moved on to when the removal is undone", async () => {
      await openImageDisplay(2);
      await fireEvent.click(button("Remove this image from the session"));
      await fireEvent.click(button("Remove from the session"));
      await screen.findByText("1 image removed from the session.");

      await fireEvent.click(button("Undo"));
      await screen.findByText("1 image restored.");

      await waitFor(() =>
        expect(screen.getByText("4 / 50")).toBeInTheDocument(),
      );
      expect(aside()).toHaveTextContent("img-3.jpg");
    });

    it("moves the file after the question and shows the next image", async () => {
      await openImageDisplay(2);
      await waitFor(() => expect(shownImage()).not.toBeNull());

      await fireEvent.click(button("Move this image to the Recycle Bin"));
      await screen.findByRole("alertdialog", {
        name: "Move this image to the Recycle Bin?",
      });
      expect(calls("library_delete")).toHaveLength(0);
      expect(inDialog("Cancel")).toHaveFocus();

      await fireEvent.click(inDialog("Move to the Recycle Bin"));

      await screen.findByText("1 image moved to the Recycle Bin.");
      expect(lastDeleted).toEqual([2]);
      await waitFor(() =>
        expect(shownImage()).toHaveAttribute("alt", "img-3.jpg"),
      );
      expect(screen.getByText("3 / 49")).toBeInTheDocument();
      await waitFor(() => expect(strip()).toHaveFocus());
    });

    it("keeps the image when the question is cancelled with Escape, and the display with it", async () => {
      await openImageDisplay(2);
      await fireEvent.click(button("Move this image to the Recycle Bin"));
      await screen.findByRole("alertdialog");

      await fireEvent.keyDown(inDialog("Cancel"), { key: "Escape" });

      expect(screen.queryByRole("alertdialog")).toBeNull();
      expect(calls("library_delete")).toHaveLength(0);
      expect(option(2)).toHaveAttribute("aria-selected", "true");
      expect(screen.getByRole("listbox")).toBeInTheDocument();
    });
  });

  describe("what the panel offers", () => {
    it("has the cluster actions but not the selection of the cluster", async () => {
      records = (index) =>
        imageRecord(
          index,
          index === 2 ? { clusterId: 3, clusterName: "Trip" } : {},
        );
      await openImageDisplay(2);
      await waitFor(() => expect(aside()).toHaveTextContent("In Trip"));
      expect(
        within(aside()).queryByRole("button", { name: "Select the cluster" }),
      ).toBeNull();
      expect(
        within(aside()).getByRole("button", { name: "Rename" }),
      ).toBeInTheDocument();
      expect(
        within(aside()).getByRole("button", {
          name: "Remove this image from the session",
        }),
      ).toBeInTheDocument();
      expect(
        within(aside()).getByRole("button", {
          name: "Move this image to the Recycle Bin",
        }),
      ).toBeInTheDocument();
      expect(option(2)).toHaveTextContent("Trip");
    });

    it("lists the identical images", async () => {
      const base = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation(
        async (command: string, args?: Record<string, unknown>) => {
          if (command === "library_identical") {
            return [{ id: 9, path: "C:\\photos\\copy-of-2.jpg" }];
          }
          return base(command, args);
        },
      );
      await openImageDisplay(2);
      expect(
        await screen.findByText("C:\\photos\\copy-of-2.jpg"),
      ).toBeInTheDocument();
    });
  });

  describe("failures and empty states", () => {
    it("shows the preview error in the display, with Try again, and not in the panel", async () => {
      records = (index) => imageRecord(index === 2 ? 99 : index);
      await openImageDisplay(2);

      const alert = await screen.findByRole("alert");
      expect(stage()).toContainElement(alert);
      expect(screen.getAllByRole("button", { name: "Try again" })).toHaveLength(
        1,
      );
      expect(within(aside()).queryByRole("alert")).toBeNull();
    });

    it("shows neither the strip nor the large image for an empty library", async () => {
      total = 0;
      render(LibraryScreen, { session });
      await fireEvent.click(
        await screen.findByRole("button", { name: "Image" }),
      );
      await waitFor(() => expect(calls("scan_status")).toHaveLength(1));
      expect(screen.queryByRole("listbox")).toBeNull();
      expect(screen.queryByRole("region", { name: "Image view" })).toBeNull();
      expect(screen.queryByRole("complementary")).toBeNull();
    });
  });
});

describe("the filter bar", () => {
  /** The images the fake backend has: ids 0 to `all - 1`, `png` when odd, `jpg` when even. */
  let all: number;
  const extOf = (id: number) => (id % 2 === 0 ? "jpg" : "png");
  const recordOf = (id: number) =>
    imageRecord(id, {
      path: `C:\\photos\\2024\\img-${id}.${extOf(id)}`,
      size: 1000 + id,
    });
  const calls = (command: string) =>
    invokeMock.mock.calls.filter(([c]) => c === command);
  const filterOf = (args: unknown) =>
    (args as { filter?: { name?: string; extensions?: string[] } } | undefined)
      ?.filter;
  const passes = (id: number, filter: ReturnType<typeof filterOf>): boolean => {
    if (!filter) return true;
    if (filter.extensions && !filter.extensions.includes(extOf(id))) {
      return false;
    }
    if (filter.name) {
      const source = filter.name
        .split("*")
        .map((part) => part.replace(/[.+^$(){}|[\]\\?]/g, "\\$&"))
        .join(".*");
      if (!new RegExp(`^${source}$`, "i").test(`img-${id}.${extOf(id)}`)) {
        return false;
      }
    }
    return true;
  };
  const shown = (filter: ReturnType<typeof filterOf>) =>
    Array.from({ length: all }, (_, i) => i).filter((id) => passes(id, filter));

  beforeEach(() => {
    all = TOTAL;
    records = recordOf;
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(
      async (command: string, args?: Record<string, unknown>) => {
        switch (command) {
          case "library_stats":
            return {
              total: shown(filterOf(args)).length,
              failed: 0,
              hashed: 0,
              libraryTotal: all,
            };
          case "library_extensions":
            return all === 0
              ? []
              : [
                  { extension: "jpg", count: Math.ceil(all / 2) },
                  { extension: "png", count: Math.floor(all / 2) },
                ];
          case "library_list": {
            const { offset, limit } = args as { offset: number; limit: number };
            return shown(filterOf(args))
              .slice(offset, offset + limit)
              .map((id) => recordOf(id));
          }
          case "library_ids": {
            const { offset, limit } = args as { offset: number; limit: number };
            return shown(filterOf(args))
              .slice(offset, offset + limit)
              .map((id) => ({ id, size: 1000 + id }));
          }
          case "library_position": {
            const index = shown(filterOf(args)).indexOf(
              (args as { id: number }).id,
            );
            return index < 0 ? null : index;
          }
          default:
            return base(command, args);
        }
      },
    );
  });

  const bar = () => screen.getByRole("region", { name: "Filters" });
  const toggle = () => screen.getByRole("button", { name: /^Filters/ });
  const clearButtons = () =>
    screen.getAllByRole("button", { name: "Clear filters" });
  const nameField = () => screen.getByRole("textbox", { name: "File name" });
  const liveRegion = () =>
    document.querySelector<HTMLElement>(".library header [role=status]")!;
  const count = () => document.querySelector<HTMLElement>(".count")!;
  const imageButton = () =>
    within(screen.getByRole("group", { name: "Display" })).getByRole("button", {
      name: "Image",
    });

  async function expandBar() {
    await fireEvent.click(toggle());
    await screen.findByRole("textbox", { name: "File name" });
  }

  /** Types a name pattern and leaves the field, which applies it at once. */
  async function filterByName(pattern: string) {
    await expandBar();
    await userEvent.type(nameField(), pattern);
    await userEvent.tab();
  }

  it("starts collapsed, with the plain count and a Clear filters button that waits", async () => {
    await openLibrary();
    expect(bar()).toBeInTheDocument();
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("textbox", { name: "File name" })).toBeNull();
    expect(count()).toHaveTextContent("50 images");
    expect(clearButtons()[0]).toBeDisabled();
    expect(liveRegion().textContent?.trim()).toBe("");
    expect(calls("library_extensions")).toHaveLength(1);
  });

  it("offers the extensions of the library as checkboxes", async () => {
    await openLibrary();
    await expandBar();
    expect(
      await screen.findByRole("checkbox", { name: ".jpg (25)" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: ".png (25)" })).toBeVisible();
  });

  it("shows the images that pass, with 'N of M' and an announcement of the settled count", async () => {
    await openLibrary();
    await filterByName("img-1*");

    // 1 and 10 to 19.
    await waitFor(() => expect(count()).toHaveTextContent("11 of 50 images"));
    expect(toggle()).toHaveTextContent("Filters (1 active)");
    expect(grid()).toHaveAttribute("aria-rowcount", "3");
    expect(await screen.findByAltText("img-10.jpg")).toBeInTheDocument();
    expect(screen.queryByAltText("img-2.jpg")).toBeNull();
    expect(liveRegion()).toHaveAttribute("aria-live", "polite");
    expect(liveRegion()).toHaveTextContent("Showing 11 of 50 images");
    expect(clearButtons()[0]).toBeEnabled();
    // The request carries the filter.
    expect(
      (calls("library_list").at(-1)![1] as { filter: unknown }).filter,
    ).toEqual({ name: "img-1*" });
  });

  it("applies an extension tick at once", async () => {
    await openLibrary();
    await expandBar();
    await fireEvent.click(
      await screen.findByRole("checkbox", { name: ".png (25)" }),
    );
    await waitFor(() => expect(count()).toHaveTextContent("25 of 50 images"));
    expect(await screen.findByAltText("img-1.png")).toBeInTheDocument();
    expect(screen.queryByAltText("img-0.jpg")).toBeNull();
  });

  it("closes the side panel and the selection, and brings the grid back to its top", async () => {
    await openLibrary();
    await fireEvent.click(cell(2));
    await screen.findByRole("complementary");
    await filterByName("img-1*");
    await waitFor(() => expect(panel()).toBeNull());
    expect(grid().scrollTop).toBe(0);
  });

  describe("typing in the bar does not drive the library", () => {
    it("keeps Ctrl+A for the text of the field", async () => {
      await openLibrary();
      await expandBar();
      await userEvent.type(nameField(), "abc");
      await userEvent.keyboard("{Control>}a{/Control}");
      expect(panel()).toBeNull();
      expect(calls("library_ids")).toHaveLength(0);
      expect(nameField()).toHaveFocus();
      expect((nameField() as HTMLInputElement).value).toBe("abc");
    });

    it("keeps Escape for the field: the selection stays", async () => {
      await openLibrary();
      await fireEvent.click(cell(2));
      await screen.findByRole("complementary");
      await expandBar();
      nameField().focus();
      await userEvent.keyboard("{Escape}");
      expect(panel()).not.toBeNull();
      expect(cell(2)).toHaveAttribute("aria-selected", "true");
      // On the grid it still closes the panel.
      grid().focus();
      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(panel()).toBeNull());
    });

    it("keeps the arrows, Space and Enter for the fields, in the grid display", async () => {
      await openLibrary();
      await fireEvent.click(cell(2));
      await screen.findByRole("complementary");
      await expandBar();
      nameField().focus();
      await userEvent.keyboard("{ArrowRight}{ArrowDown}{ }{Enter}");
      expect(
        await screen.findByRole("heading", { level: 2, name: "img-2.jpg" }),
      ).toBeInTheDocument();
      expect(viewer()).toBeNull();
    });

    it("keeps Left and Right for the fields in the image display", async () => {
      await openLibrary();
      await fireEvent.click(imageButton());
      await screen.findByRole("listbox");
      await screen.findByRole("heading", { level: 2, name: "img-0.jpg" });
      await expandBar();
      nameField().focus();
      await userEvent.keyboard("{ArrowLeft}{ArrowRight}{ArrowRight}");
      expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent(
        "img-0.jpg",
      );
      // And from the body they still step.
      (document.activeElement as HTMLElement).blur();
      await userEvent.keyboard("{ArrowRight}");
      await screen.findByRole("heading", { level: 2, name: "img-1.png" });
    });

    it("does not move the focus when the filter applies", async () => {
      await openLibrary();
      await expandBar();
      await userEvent.type(nameField(), "img-1*");
      await waitFor(() => expect(count()).toHaveTextContent("11 of 50"));
      expect(nameField()).toHaveFocus();
    });
  });

  describe("when nothing matches", () => {
    async function noMatch() {
      await openLibrary();
      await filterByName("zzz*");
      return screen.findByRole("heading", {
        name: "No image matches the filters",
      });
    }

    it("says so instead of that the library is empty, keeps the bar, and offers to clear", async () => {
      await noMatch();
      expect(screen.queryByText("No image found")).toBeNull();
      expect(screen.queryByRole("grid")).toBeNull();
      expect(count()).toHaveTextContent("0 of 50 images");
      expect(liveRegion()).toHaveTextContent("No image matches the filters.");
      expect(bar()).toBeInTheDocument();
      expect(
        screen.getByText(/Change the filters, or clear them/),
      ).toBeInTheDocument();
      expect(clearButtons()).toHaveLength(2);
    });

    it("brings the images back with the button of the message, the keyboard going to the bar", async () => {
      await noMatch();
      const inMessage = clearButtons().find(
        (button) => !bar().contains(button),
      )!;
      inMessage.focus();
      await userEvent.keyboard("{Enter}");

      await screen.findByRole("grid");
      expect(count()).toHaveTextContent("50 images");
      expect(
        screen.queryByRole("heading", { name: /No image matches/ }),
      ).toBeNull();
      await waitFor(() => expect(toggle()).toHaveFocus());
      expect(liveRegion()).toHaveTextContent(
        "Showing all 50 images of the library",
      );
      expect((nameField() as HTMLInputElement).value).toBe("");
    });

    it("shows it in the image display too, with no strip", async () => {
      await openLibrary();
      await fireEvent.click(imageButton());
      await screen.findByRole("listbox");
      await filterByName("zzz*");
      await screen.findByRole("heading", {
        name: "No image matches the filters",
      });
      expect(screen.queryByRole("listbox")).toBeNull();
      expect(screen.queryByRole("region", { name: "Image view" })).toBeNull();

      await fireEvent.click(clearButtons()[0]!);
      await screen.findByRole("listbox");
      await screen.findByRole("heading", { level: 2, name: "img-0.jpg" });
    });
  });

  describe("Clear filters in the bar", () => {
    it("empties the fields and brings every image back, the keyboard staying on the toggle", async () => {
      await openLibrary();
      await filterByName("img-1*");
      await waitFor(() => expect(count()).toHaveTextContent("11 of 50"));

      clearButtons()[0]!.focus();
      await userEvent.keyboard("{Enter}");

      await waitFor(() => expect(count()).toHaveTextContent("50 images"));
      expect((nameField() as HTMLInputElement).value).toBe("");
      await waitFor(() => expect(toggle()).toHaveFocus());
      expect(clearButtons()[0]).toBeDisabled();
      expect(toggle()).toHaveTextContent(/^Filters$/);
    });

    it("also clears a form that holds a mistake, which applied nothing", async () => {
      await openLibrary();
      await expandBar();
      await userEvent.type(
        screen.getByRole("textbox", { name: "At least" }),
        "abc",
      );
      await userEvent.tab();
      expect(await screen.findByRole("alert")).toBeInTheDocument();
      expect(count()).toHaveTextContent("50 images");
      expect(clearButtons()[0]).toBeEnabled();

      await fireEvent.click(clearButtons()[0]!);
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
      expect(clearButtons()[0]).toBeDisabled();
    });
  });

  it("is not there for a library with no image", async () => {
    all = 0;
    render(LibraryScreen, { session });
    await waitFor(() => expect(calls("library_stats")).toHaveLength(1));
    await waitFor(() => expect(calls("library_extensions")).toHaveLength(0));
    expect(screen.queryByRole("region", { name: "Filters" })).toBeNull();
    expect(screen.queryByRole("grid")).toBeNull();
  });

  it("works on the images shown: select all takes the filtered ones", async () => {
    await openLibrary();
    await filterByName("img-1*");
    await waitFor(() => expect(count()).toHaveTextContent("11 of 50"));
    await fireEvent.click(cell(0));
    grid().focus();
    await userEvent.keyboard("{Control>}a{/Control}");
    await waitFor(() =>
      expect(screen.getByRole("complementary")).toHaveTextContent("11 images"),
    );
    expect(
      (calls("library_ids").at(-1)![1] as { filter: unknown }).filter,
    ).toEqual({ name: "img-1*" });
  });
});

describe("sending images to the destination", () => {
  /** The images the fake backend moved away (hidden from every read). */
  let gone: Set<number>;
  let conflicting: Set<number>;
  let undated: Set<number>;
  let impossible: Map<number, string>;
  let failsToSend: Map<number, string>;
  let planFailure: unknown;
  let transferFailure: unknown;
  /** Images that are in a cluster, by cluster id (for the cluster use case). */
  let clusterOfImage: Map<number, number>;
  const calls = (command: string) =>
    invokeMock.mock.calls.filter(([c]) => c === command);
  const visible = () =>
    Array.from({ length: TOTAL }, (_, i) => i).filter((i) => !gone.has(i));
  const targetOf = (id: number) => `E:\\sorted\\2024\\07\\img-${id}.jpg`;

  beforeEach(() => {
    gone = new Set();
    conflicting = new Set();
    undated = new Set();
    impossible = new Map();
    failsToSend = new Map();
    planFailure = null;
    transferFailure = null;
    clusterOfImage = new Map();
    records = (index) =>
      imageRecord(index, { clusterId: clusterOfImage.get(index) ?? null });
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(
      async (command: string, args?: Record<string, unknown>) => {
        switch (command) {
          case "library_stats":
            return {
              total: visible().length,
              failed: 0,
              hashed: visible().length,
            };
          case "library_list": {
            const { offset, limit } = args as { offset: number; limit: number };
            return visible()
              .slice(offset, offset + limit)
              .map((id) => records(id));
          }
          case "library_get": {
            const { id } = args as { id: number };
            return visible().includes(id) ? records(id) : null;
          }
          case "library_position": {
            const index = visible().indexOf((args as { id: number }).id);
            return index < 0 ? null : index;
          }
          case "cluster_members": {
            const { id } = args as { id: number };
            const images = [...clusterOfImage]
              .filter(([, cluster]) => cluster === id)
              .map(([image]) => ({ id: image, size: records(image).size }));
            return { cluster: { id, name: null, size: images.length }, images };
          }
          case "library_transfer_plan": {
            if (planFailure) throw planFailure;
            const { ids } = args as { ids: number[] };
            return ids.map((id) => {
              const code = impossible.get(id);
              if (code) {
                return {
                  id,
                  status: "error",
                  code,
                  target: null,
                  dateFallback: false,
                };
              }
              return {
                id,
                status: conflicting.has(id) ? "conflict" : "ready",
                code: null,
                target: targetOf(id),
                dateFallback: undated.has(id),
              };
            });
          }
          case "library_transfer": {
            if (transferFailure) throw transferFailure;
            const { ids, operation, conflictChoices } = args as {
              ids: number[];
              operation: string;
              conflictChoices: Record<string, string>;
            };
            const transferred: unknown[] = [];
            const skipped: unknown[] = [];
            const failed: unknown[] = [];
            for (const id of ids) {
              const code = failsToSend.get(id);
              if (code) {
                failed.push({ id, code });
              } else if (conflicting.has(id) && !conflictChoices[id]) {
                skipped.push({ id, reason: "conflict" });
              } else {
                transferred.push({
                  id,
                  target: targetOf(id),
                  existing: false,
                  sourceError: null,
                });
                if (operation === "move") gone.add(id);
              }
            }
            return { transferred, skipped, failed };
          }
          default:
            return base(command, args);
        }
      },
    );
  });

  const button = (name: string | RegExp) =>
    screen.getByRole("button", { name });
  // The scan header has a Cancel of its own: ask the dialog.
  const inDialog = (name: string) =>
    within(screen.getByRole("alertdialog")).getByRole("button", { name });
  /** The question is open and its plan is read: the send button works. */
  const questionReady = (name: string) =>
    waitFor(() => expect(inDialog(name)).toBeEnabled());

  /** The panel of the image at `index`, opened with a click. */
  async function openPanel(index: number) {
    await openLibrary();
    await fireEvent.click(cell(index));
    await screen.findByRole("complementary", { name: "Selected image" });
  }

  it("is a section at the end of the single image panel, after the other actions", async () => {
    await openPanel(2);
    const region = screen.getByRole("region", {
      name: "Send to the destination",
    });
    const panelRegions = within(panel()!)
      .getAllByRole("region")
      .map((r) => r.getAttribute("aria-label"));
    expect(panelRegions.at(-1)).toBe("Send to the destination");
    expect(region).toContainElement(
      screen.getByRole("radio", { name: "Copy" }),
    );
    // Nothing is sent, nothing is read, by just opening the panel.
    expect(calls("library_transfer_plan")).toHaveLength(0);
    expect(calls("library_transfer")).toHaveLength(0);
  });

  it("is also in the panel of several images", async () => {
    await openLibrary();
    await fireEvent.click(cell(2));
    await fireEvent.click(cell(4), { ctrlKey: true });
    await screen.findByRole("heading", { name: "2 images selected" });
    expect(
      button("Copy these 2 images to the destination"),
    ).toBeInTheDocument();
  });

  it("shows the numbers, an example target and the date warning before asking, and sends nothing until confirmed", async () => {
    undated.add(2);
    await openPanel(2);

    const open = button("Copy this image to the destination");
    open.focus();
    await fireEvent.click(open);

    const dialog = await screen.findByRole("alertdialog", {
      name: "Copy this image to the destination?",
    });
    await questionReady("Copy to the destination");
    expect(dialog).toHaveAccessibleDescription(
      /1 image will be written to the destination/,
    );
    expect(dialog).toHaveAccessibleDescription(
      /For example: E:\\sorted\\2024\\07\\img-2\.jpg/,
    );
    expect(dialog).toHaveAccessibleDescription(
      /1 image has no date taken: the modification date of its file/,
    );
    expect(calls("library_transfer_plan")[0]?.[1]).toEqual({
      ids: [2],
      operation: "copy",
    });
    expect(calls("library_transfer")).toHaveLength(0);
    expect(inDialog("Cancel")).toHaveFocus();

    await fireEvent.click(inDialog("Cancel"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(calls("library_transfer")).toHaveLength(0);
    expect(panel()).not.toBeNull();
    expect(open).toHaveFocus();
  });

  it("Escape in the question closes only the question, not the panel", async () => {
    await openPanel(2);
    await fireEvent.click(button("Copy this image to the destination"));
    await screen.findByRole("alertdialog");

    await fireEvent.keyDown(inDialog("Cancel"), { key: "Escape" });

    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(panel()).not.toBeNull();
    expect(cell(2)).toHaveAttribute("aria-selected", "true");
    expect(calls("library_transfer")).toHaveLength(0);
  });

  it("copies the image: the panel, the selection and the library stay, the result is announced and the focus goes back to the button", async () => {
    await openPanel(2);
    const open = button("Copy this image to the destination");
    open.focus();
    await fireEvent.click(open);
    await questionReady("Copy to the destination");

    await fireEvent.click(inDialog("Copy to the destination"));

    await screen.findByText("1 image copied to the destination.");
    expect(calls("library_transfer")[0]?.[1]).toEqual({
      ids: [2],
      operation: "copy",
      conflictChoices: {},
    });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(panel()).not.toBeNull();
    expect(cell(2)).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("50 images")).toBeInTheDocument();
    await waitFor(() => expect(open).toHaveFocus());
  });

  it("moves the image: the question says it goes to the Recycle Bin, the panel closes and the keyboard goes to the grid", async () => {
    await openPanel(2);
    await fireEvent.click(screen.getByRole("radio", { name: "Move" }));
    await fireEvent.click(button("Move this image to the destination"));

    const dialog = await screen.findByRole("alertdialog", {
      name: "Move this image to the destination?",
    });
    await questionReady("Move to the destination");
    expect(dialog).toHaveAccessibleDescription(/Windows Recycle Bin/);
    expect(dialog).toHaveAccessibleDescription(/skarzh cannot undo this/);
    expect(calls("library_transfer")).toHaveLength(0);

    await fireEvent.click(inDialog("Move to the destination"));

    await screen.findByText("1 image moved to the destination.");
    expect(calls("library_transfer")[0]?.[1]).toMatchObject({
      ids: [2],
      operation: "move",
    });
    expect(panel()).toBeNull();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await waitFor(() => expect(cell(2)).toHaveTextContent(/img-3\.jpg/));
    expect(screen.getByText("49 images")).toBeInTheDocument();
    await waitFor(() => expect(grid()).toHaveFocus());
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("sends the images of a cluster: select the cluster, then send", async () => {
    clusterOfImage = new Map([
      [2, 1],
      [7, 1],
      [9, 1],
    ]);
    await openPanel(7);
    await fireEvent.click(button("Select the cluster"));
    await screen.findByRole("heading", { name: "3 images selected" });

    await fireEvent.click(button("Copy these 3 images to the destination"));
    await screen.findByRole("alertdialog", {
      name: "Copy these 3 images to the destination?",
    });
    await questionReady("Copy to the destination");
    await fireEvent.click(inDialog("Copy to the destination"));

    await screen.findByText("3 images copied to the destination.");
    expect(
      (calls("library_transfer")[0]?.[1] as { ids: number[] }).ids.sort(),
    ).toEqual([2, 7, 9]);
  });

  it("lists the conflicts, sends the choices and reports what was left alone", async () => {
    conflicting = new Set([2, 4]);
    await openLibrary();
    await fireEvent.click(cell(2));
    await fireEvent.click(cell(3), { ctrlKey: true });
    await fireEvent.click(cell(4), { ctrlKey: true });
    await screen.findByRole("heading", { name: "3 images selected" });
    await fireEvent.click(button("Copy these 3 images to the destination"));

    const list = await screen.findByRole("region", {
      name: "Images with another file at their place (2)",
    });
    // Skip is the default: nothing is overwritten unless the user asks to keep both.
    expect(
      within(list).getAllByRole("radio", { name: "Skip" })[0],
    ).toBeChecked();
    await fireEvent.click(
      within(list).getAllByRole("radio", { name: "Keep both" })[1]!,
    );
    await fireEvent.click(inDialog("Copy to the destination"));

    await screen.findByText(/2 images copied to the destination\./);
    const args = calls("library_transfer")[0]?.[1] as {
      ids: number[];
      conflictChoices: Record<string, string>;
    };
    // Image 2 is skipped by the choice: it is not sent at all.
    expect([...args.ids].sort()).toEqual([3, 4]);
    expect(args.conflictChoices).toEqual({ 4: "keepBoth" });
    expect(
      screen.getByText(/1 image skipped: another file is at its place\./),
    ).toBeInTheDocument();
  });

  it("applies one choice to all the conflicts", async () => {
    conflicting = new Set([2, 3]);
    await openLibrary();
    await fireEvent.click(cell(2));
    await fireEvent.click(cell(3), { ctrlKey: true });
    await screen.findByRole("heading", { name: "2 images selected" });
    await fireEvent.click(button("Copy these 2 images to the destination"));
    await screen.findByRole("region", {
      name: "Images with another file at their place (2)",
    });
    // Nothing to send while every conflict is skipped.
    expect(inDialog("Copy to the destination")).toBeDisabled();

    await fireEvent.click(inDialog("Keep both for all"));
    expect(inDialog("Copy to the destination")).toBeEnabled();
    await fireEvent.click(inDialog("Copy to the destination"));

    await screen.findByText("2 images copied to the destination.");
    expect(
      (calls("library_transfer")[0]?.[1] as { conflictChoices: object })
        .conflictChoices,
    ).toEqual({ 2: "keepBoth", 3: "keepBoth" });
  });

  it("says there is nothing to send when every image is a conflict left alone or impossible", async () => {
    conflicting = new Set([2]);
    impossible.set(3, "file_not_found");
    await openLibrary();
    await fireEvent.click(cell(2));
    await fireEvent.click(cell(3), { ctrlKey: true });
    await screen.findByRole("heading", { name: "2 images selected" });
    await fireEvent.click(button("Copy these 2 images to the destination"));

    const dialog = await screen.findByRole("alertdialog");
    await waitFor(() =>
      expect(dialog).toHaveAccessibleDescription(/There is nothing to send/),
    );
    expect(dialog).toHaveAccessibleDescription(
      /1 image cannot be sent. It will be left as it is/,
    );
    expect(inDialog("Copy to the destination")).toBeDisabled();
  });

  it("keeps the images that failed selected and says why, by reason, in an alert", async () => {
    failsToSend.set(4, "disk_full");
    await openLibrary();
    await fireEvent.click(cell(2));
    await fireEvent.click(cell(4), { ctrlKey: true });
    await screen.findByRole("heading", { name: "2 images selected" });
    await fireEvent.click(screen.getByRole("radio", { name: "Move" }));
    await fireEvent.click(button("Move these 2 images to the destination"));
    await questionReady("Move to the destination");
    await fireEvent.click(inDialog("Move to the destination"));

    await screen.findByText("1 image moved to the destination.");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("1 image could not be sent");
    expect(alert).toHaveTextContent(
      "There is no space left in the destination folder.",
    );
    // Image 4 is still in the library and selected.
    const complementary = await screen.findByRole("complementary", {
      name: "Selected image",
    });
    expect(complementary).toHaveTextContent("img-4.jpg");
    await waitFor(() => expect(grid()).toHaveFocus());
    expect(screen.getByText("49 images")).toBeInTheDocument();
  });

  it("shows a plan that failed by its code with a way to ask again, and sends nothing", async () => {
    planFailure = backendError("no_session", "raw text");
    await openPanel(2);
    await fireEvent.click(button("Copy this image to the destination"));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The destination could not be checked");
    expect(alert).toHaveTextContent("There is no saved session.");
    expect(alert).not.toHaveTextContent("raw text");
    expect(inDialog("Copy to the destination")).toBeDisabled();

    planFailure = null;
    await fireEvent.click(inDialog("Try again"));
    await questionReady("Copy to the destination");
    expect(calls("library_transfer")).toHaveLength(0);
  });

  it("shows a call that failed as a whole by its code and keeps the selection and the focus on the button", async () => {
    transferFailure = backendError("transfer_cancelled", "raw text");
    await openPanel(2);
    const open = button("Copy this image to the destination");
    open.focus();
    await fireEvent.click(open);
    await questionReady("Copy to the destination");
    await fireEvent.click(inDialog("Copy to the destination"));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The images could not be sent");
    expect(alert).toHaveTextContent("The session was reset before the files");
    expect(alert).not.toHaveTextContent("raw text");
    expect(panel()).not.toBeNull();
    await waitFor(() => expect(open).toHaveFocus());
  });

  it("dismisses the notice and gives the keyboard to the grid", async () => {
    await openPanel(2);
    await fireEvent.click(button("Copy this image to the destination"));
    await questionReady("Copy to the destination");
    await fireEvent.click(inDialog("Copy to the destination"));
    await screen.findByText("1 image copied to the destination.");

    await fireEvent.click(button("Dismiss"));

    await waitFor(() =>
      expect(
        screen.queryByText("1 image copied to the destination."),
      ).toBeNull(),
    );
    await waitFor(() => expect(grid()).toHaveFocus());
  });

  it("has no keyboard shortcut: Delete and Ctrl+C in the grid send nothing", async () => {
    await openPanel(2);
    grid().focus();
    await fireEvent.keyDown(grid(), { key: "Delete" });
    await fireEvent.keyDown(grid(), { key: "c", ctrlKey: true });
    expect(calls("library_transfer_plan")).toHaveLength(0);
    expect(calls("library_transfer")).toHaveLength(0);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  describe("in the image display", () => {
    it("is in the panel, and a move shows the next image and gives the keyboard to the strip", async () => {
      await openLibrary();
      await fireEvent.click(cell(2));
      await fireEvent.click(
        within(screen.getByRole("group", { name: "Display" })).getByRole(
          "button",
          { name: "Image" },
        ),
      );
      await screen.findByRole("listbox");
      const aside = screen.getByRole("complementary", {
        name: "Selected image",
      });
      expect(
        within(aside).getByRole("region", { name: "Send to the destination" }),
      ).toBeInTheDocument();

      await fireEvent.click(screen.getByRole("radio", { name: "Move" }));
      await fireEvent.click(button("Move this image to the destination"));
      await questionReady("Move to the destination");
      await fireEvent.click(inDialog("Move to the destination"));

      await screen.findByText("1 image moved to the destination.");
      await waitFor(() =>
        expect(document.querySelector("img.full")).toHaveAttribute(
          "alt",
          "img-3.jpg",
        ),
      );
      expect(screen.getByText("49 images")).toBeInTheDocument();
      await waitFor(() =>
        expect(
          screen.getByRole("listbox", { name: "Image strip" }),
        ).toHaveFocus(),
      );
    });
  });
});
