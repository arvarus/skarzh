// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it } from "vitest";

import type { IdenticalState } from "#lib/identical-images.svelte.ts";
import type { IdenticalImage } from "#lib/library.ts";
import IdenticalImages from "./IdenticalImages.svelte";

afterEach(cleanup);

const copies = (n: number): IdenticalImage[] =>
  Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    path: `C:\\photos\\folder-${i + 1}\\copy.jpg`,
  }));

const ready = (images: IdenticalImage[]): IdenticalState => ({
  kind: "ready",
  images,
});

const section = () =>
  screen.queryByRole("region", { name: "Identical images" });

describe("IdenticalImages", () => {
  it("says how many other images are identical and lists their paths", () => {
    render(IdenticalImages, { identical: ready(copies(2)) });
    const region = screen.getByRole("region", { name: "Identical images" });
    expect(region).toHaveTextContent("Identical to 2 other images");
    const items = screen.getAllByRole("listitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "C:\\photos\\folder-1\\copy.jpg",
      "C:\\photos\\folder-2\\copy.jpg",
    ]);
  });

  it("uses the singular for one copy", () => {
    render(IdenticalImages, { identical: ready(copies(1)) });
    expect(section()).toHaveTextContent("Identical to 1 other image");
    expect(section()).not.toHaveTextContent("other images");
  });

  it("says 'at least' for a list cut at the maximum", () => {
    render(IdenticalImages, { identical: ready(copies(100)) });
    expect(section()).toHaveTextContent(
      "Identical to at least 100 other images",
    );
    expect(screen.getAllByRole("listitem")).toHaveLength(100);
  });

  it("shows nothing without a copy, while loading, when idle or after a failure", () => {
    const states: IdenticalState[] = [
      ready([]),
      { kind: "loading" },
      { kind: "idle" },
      { kind: "error", error: { code: "index_database", message: "raw" } },
    ];
    for (const identical of states) {
      const { container, unmount } = render(IdenticalImages, { identical });
      expect(section()).toBeNull();
      expect(container).not.toHaveTextContent("Identical");
      unmount();
    }
  });

  it("has no button or link: it is information only", () => {
    render(IdenticalImages, { identical: ready(copies(3)) });
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
  });
});
