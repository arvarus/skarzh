// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppError } from "#lib/session.ts";
import ClusterActions from "./ClusterActions.svelte";

afterEach(cleanup);

function renderActions(
  props: {
    cluster?: { id: number; name: string | null } | null;
    count?: number;
    showSelect?: boolean;
    canCreate?: boolean;
    busy?: boolean;
    error?: AppError | null;
    onRename?: (name: string) => Promise<boolean>;
  } = {},
) {
  const handlers = {
    onCreate: vi.fn(),
    onSelect: vi.fn(),
    onRename: props.onRename ?? vi.fn(async () => true),
    onDissolve: vi.fn(),
  };
  const result = render(ClusterActions, {
    cluster: null,
    count: 1,
    showSelect: true,
    canCreate: true,
    busy: false,
    error: null,
    ...props,
    ...handlers,
  });
  return { ...result, ...handlers };
}

describe("an image or a selection in no cluster", () => {
  it("only offers to create one, with the number of images in the label", async () => {
    const { onCreate } = renderActions({ count: 4 });
    expect(screen.getByRole("region", { name: "Cluster" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Rename" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Dissolve" })).toBeNull();
    await fireEvent.click(
      screen.getByRole("button", {
        name: "Create a cluster from these 4 images",
      }),
    );
    expect(onCreate).toHaveBeenCalledOnce();
  });

  it("uses the singular for one image", () => {
    renderActions({ count: 1 });
    expect(
      screen.getByRole("button", { name: "Create a cluster from this image" }),
    ).toBeInTheDocument();
  });

  it("offers nothing to create when it is not allowed", () => {
    renderActions({ canCreate: false });
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("an image in a cluster", () => {
  it("names the cluster by its number while it has no name, and offers its actions", async () => {
    const { onSelect, onDissolve } = renderActions({
      cluster: { id: 7, name: null },
    });
    expect(screen.getByText("In Cluster 7")).toBeInTheDocument();
    await fireEvent.click(
      screen.getByRole("button", { name: "Select the cluster" }),
    );
    expect(onSelect).toHaveBeenCalledOnce();
    await fireEvent.click(screen.getByRole("button", { name: "Dissolve" }));
    expect(onDissolve).toHaveBeenCalledOnce();
  });

  it("names the cluster by its name, and does not offer to select what is selected", () => {
    renderActions({
      cluster: { id: 7, name: "Beach" },
      showSelect: false,
      canCreate: false,
    });
    expect(screen.getByText("In Beach")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Select the cluster" }),
    ).toBeNull();
    expect(screen.getByRole("button", { name: "Rename" })).toBeInTheDocument();
  });

  it("waits while a command runs", () => {
    renderActions({ cluster: { id: 1, name: null }, busy: true });
    for (const button of screen.getAllByRole("button")) {
      expect(button).toBeDisabled();
    }
    expect(screen.getByRole("status")).toHaveTextContent("Working");
  });

  it("shows a failure by its code", () => {
    renderActions({
      cluster: { id: 1, name: null },
      error: { code: "cluster_not_found", message: "raw text" },
    });
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("The cluster could not be changed");
    expect(alert).toHaveTextContent("This cluster does not exist any more.");
    expect(alert).not.toHaveTextContent("raw text");
  });
});

describe("renaming", () => {
  it("starts from the current name and saves the typed one", async () => {
    const onRename = vi.fn(async () => true);
    renderActions({ cluster: { id: 2, name: "Beach" }, onRename });
    await fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    const field = screen.getByLabelText<HTMLInputElement>("Cluster name");
    expect(field.value).toBe("Beach");
    expect(field).toHaveAttribute("maxlength", "80");
    expect(field).toHaveAttribute("placeholder", "Cluster 2");
    expect(
      screen.getByText("Leave it empty to use the automatic name (Cluster 2)."),
    ).toBeInTheDocument();

    await fireEvent.input(field, { target: { value: "Mountains" } });
    await fireEvent.submit(field.closest("form")!);
    expect(onRename).toHaveBeenCalledWith("Mountains");
    await vi.waitFor(() =>
      expect(screen.queryByLabelText("Cluster name")).toBeNull(),
    );
  });

  it("starts empty for an unnamed cluster, and sends the empty text for the automatic name", async () => {
    const onRename = vi.fn(async () => true);
    renderActions({ cluster: { id: 2, name: null }, onRename });
    await fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    const field = screen.getByLabelText<HTMLInputElement>("Cluster name");
    expect(field.value).toBe("");
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onRename).toHaveBeenCalledWith("");
  });

  it("stays open when the name could not be saved", async () => {
    const onRename = vi.fn(async () => false);
    renderActions({ cluster: { id: 2, name: null }, onRename });
    await fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    await fireEvent.input(screen.getByLabelText("Cluster name"), {
      target: { value: "x" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onRename).toHaveBeenCalledOnce();
    await Promise.resolve();
    expect(screen.getByLabelText<HTMLInputElement>("Cluster name").value).toBe(
      "x",
    );
  });

  it("is cancelled by the button and by Escape, which does not reach the window", async () => {
    const { onRename } = renderActions({ cluster: { id: 2, name: null } });
    await fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByLabelText("Cluster name")).toBeNull();

    await fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    const notPrevented = await fireEvent.keyDown(
      screen.getByLabelText("Cluster name"),
      { key: "Escape" },
    );
    // `preventDefault`: the screen's window handler leaves the panel open.
    expect(notPrevented).toBe(false);
    expect(screen.queryByLabelText("Cluster name")).toBeNull();
    expect(onRename).not.toHaveBeenCalled();
  });

  it("closes when the panel moves on to another cluster", async () => {
    const view = renderActions({ cluster: { id: 2, name: null } });
    await fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    expect(screen.getByLabelText("Cluster name")).toBeInTheDocument();
    await view.rerender({ cluster: { id: 3, name: null } });
    expect(screen.queryByLabelText("Cluster name")).toBeNull();
  });
});
