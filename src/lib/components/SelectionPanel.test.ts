// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

import SelectionPanel from "./SelectionPanel.svelte";

afterEach(cleanup);

function renderPanel(props: { count?: number; totalBytes?: number } = {}) {
  const onClose = vi.fn();
  const result = render(SelectionPanel, {
    count: props.count ?? 3,
    totalBytes: props.totalBytes ?? 3 * 1024 * 1024,
    onClose,
  });
  return { ...result, onClose };
}

describe("selection summary", () => {
  it("is a labelled side panel that says how many images are selected", () => {
    renderPanel({ count: 3 });
    const panel = screen.getByRole("complementary", {
      name: "Selected images",
    });
    expect(panel).toHaveAttribute("data-side-panel");
    expect(
      screen.getByRole("heading", { level: 2, name: "3 images selected" }),
    ).toBeInTheDocument();
  });

  it("shows the total size in a readable unit", () => {
    renderPanel({ count: 4, totalBytes: 5 * 1024 * 1024 * 1.5 });
    expect(screen.getByText("Total size: 7.5 MB")).toBeInTheDocument();
  });

  it("uses the plural of the language for two images", () => {
    renderPanel({ count: 2, totalBytes: 10 });
    expect(
      screen.getByRole("heading", { name: "2 images selected" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Total size: 10 byte")).toBeInTheDocument();
  });

  it("explains how to change the selection, without any preview or detail", () => {
    renderPanel();
    expect(screen.getByText(/Ctrl\+click adds or removes/)).toBeInTheDocument();
    expect(document.querySelector("img")).toBeNull();
    expect(screen.queryByRole("term")).toBeNull();
  });

  it("has a button that clears the selection", async () => {
    const { onClose } = renderPanel();
    await fireEvent.click(
      screen.getByRole("button", { name: "Clear the selection" }),
    );
    expect(onClose).toHaveBeenCalledOnce();
  });
});
