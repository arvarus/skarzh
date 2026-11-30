// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/svelte";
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
});

const grid = () => screen.getByRole("grid");
const panel = () => screen.queryByRole("complementary");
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

  it("opens on Enter for the cell with the focus ring", async () => {
    await openLibrary();
    await fireEvent.keyDown(grid(), { key: "ArrowRight" });
    await fireEvent.keyDown(grid(), { key: "Enter" });
    expect(await screen.findByRole("heading", { name: "img-1.jpg" })).toBe(
      screen.getByRole("heading", { level: 2 }),
    );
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
    expect(cell(0)).not.toHaveAttribute("aria-selected");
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
    expect(cell(0)).not.toHaveAttribute("aria-selected");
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
