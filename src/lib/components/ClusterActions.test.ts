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
    tooLarge?: boolean;
    busy?: boolean;
    error?: AppError | null;
    onRename?: (name: string) => Promise<boolean>;
    onDissolve?: () => Promise<boolean>;
    /** Render inside a side panel with a heading, as in the screen. */
    inPanel?: boolean;
  } = {},
) {
  const handlers = {
    onCreate: vi.fn(async () => true),
    onSelect: vi.fn(async () => true),
    onRename: props.onRename ?? vi.fn(async () => true),
    onDissolve: props.onDissolve ?? vi.fn(async () => true),
    onFocusLost: vi.fn(),
  };
  const { inPanel, ...rest } = props;
  let target: HTMLElement | undefined;
  if (inPanel) {
    const aside = document.createElement("aside");
    aside.setAttribute("data-side-panel", "");
    aside.innerHTML = "<h2 tabindex='-1'>Panel</h2><div></div>";
    document.body.append(aside);
    target = aside.querySelector("div")!;
  }
  const result = render(ClusterActions, {
    ...(target ? { target } : {}),
    props: {
      cluster: null,
      count: 1,
      showSelect: true,
      canCreate: true,
      tooLarge: false,
      busy: false,
      error: null,
      ...rest,
      ...handlers,
    },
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

describe("too many images", () => {
  it("disables Create and says why, linked to the button", () => {
    renderActions({ count: 100_001, tooLarge: true });
    const create = screen.getByRole("button", { name: /Create a cluster/ });
    expect(create).toBeDisabled();
    const hint = screen.getByText(/at most 100.000 images/);
    expect(create).toHaveAttribute("aria-describedby", hint.id);
  });

  it("has no hint when the selection fits", () => {
    renderActions({ count: 5 });
    const create = screen.getByRole("button", { name: /Create a cluster/ });
    expect(create).not.toHaveAttribute("aria-describedby");
    expect(create).toBeEnabled();
  });
});

describe("announcements", () => {
  it("has a live region before any message, and fills it when a command worked", async () => {
    renderActions({ count: 3 });
    const region = screen.getByRole("status");
    expect(region).toHaveAttribute("aria-live", "polite");
    expect(region).toHaveTextContent("");
    await fireEvent.click(
      screen.getByRole("button", { name: /Create a cluster/ }),
    );
    await vi.waitFor(() =>
      expect(region).toHaveTextContent("Cluster created from 3 images."),
    );
  });

  it("announces a rename and a dissolve, in the same region", async () => {
    renderActions({ cluster: { id: 1, name: null } });
    const region = screen.getByRole("status");
    await fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await vi.waitFor(() =>
      expect(region).toHaveTextContent("Cluster renamed."),
    );
    await fireEvent.click(screen.getByRole("button", { name: "Dissolve" }));
    await vi.waitFor(() =>
      expect(region).toHaveTextContent(
        "Cluster dissolved. The images stay in the library.",
      ),
    );
  });

  it("says nothing when the command failed", async () => {
    renderActions({
      cluster: { id: 1, name: null },
      onDissolve: vi.fn(async () => false),
    });
    await fireEvent.click(screen.getByRole("button", { name: "Dissolve" }));
    await Promise.resolve();
    expect(screen.getByRole("status")).toHaveTextContent("");
  });
});

describe("focus", () => {
  it("goes to the field when renaming starts, with the text selected", async () => {
    renderActions({ cluster: { id: 1, name: "Beach" } });
    await fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    const field =
      await screen.findByLabelText<HTMLInputElement>("Cluster name");
    await vi.waitFor(() => expect(field).toHaveFocus());
    expect(field.selectionStart).toBe(0);
    expect(field.selectionEnd).toBe(5);
  });

  it("links the hints to the field and to Dissolve", async () => {
    renderActions({ cluster: { id: 1, name: null } });
    const dissolve = screen.getByRole("button", { name: "Dissolve" });
    expect(dissolve).toHaveAccessibleDescription(
      "The images stay in the library; only the grouping goes.",
    );
    await fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    expect(
      await screen.findByLabelText("Cluster name"),
    ).toHaveAccessibleDescription(
      "Leave it empty to use the automatic name (Cluster 1).",
    );
  });

  it("goes back to the Rename button after Save, Cancel and Escape", async () => {
    renderActions({ cluster: { id: 1, name: null } });
    const rename = screen.getByRole("button", { name: "Rename" });
    for (const close of ["save", "cancel", "escape"]) {
      await fireEvent.click(rename);
      const field = await screen.findByLabelText("Cluster name");
      await vi.waitFor(() => expect(field).toHaveFocus());
      if (close === "save") {
        await fireEvent.click(screen.getByRole("button", { name: "Save" }));
      } else if (close === "cancel") {
        await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      } else {
        await fireEvent.keyDown(field, { key: "Escape" });
      }
      await vi.waitFor(() => expect(rename).toHaveFocus());
      expect(screen.queryByLabelText("Cluster name")).toBeNull();
    }
  });

  it("stays in the field when the name could not be saved", async () => {
    renderActions({
      cluster: { id: 1, name: null },
      onRename: vi.fn(async () => false),
    });
    await fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    const field = await screen.findByLabelText("Cluster name");
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await Promise.resolve();
    expect(screen.getByLabelText("Cluster name")).toBe(field);
  });

  it("goes to the heading of the panel after Dissolve and after Create", async () => {
    renderActions({ cluster: { id: 1, name: null }, inPanel: true });
    await fireEvent.click(screen.getByRole("button", { name: "Dissolve" }));
    const heading = screen.getByRole("heading", { name: "Panel" });
    await vi.waitFor(() => expect(heading).toHaveFocus());

    heading.blur();
    await fireEvent.click(
      screen.getByRole("button", { name: /Create a cluster/ }),
    );
    await vi.waitFor(() => expect(heading).toHaveFocus());
  });

  it("goes to the grid when the panel has no heading", async () => {
    const { onFocusLost } = renderActions({ cluster: { id: 1, name: null } });
    await fireEvent.click(screen.getByRole("button", { name: "Dissolve" }));
    await vi.waitFor(() => expect(onFocusLost).toHaveBeenCalledOnce());
  });

  it("keeps the focus where it is when a command failed", async () => {
    const { onFocusLost } = renderActions({
      cluster: { id: 1, name: null },
      inPanel: true,
      onDissolve: vi.fn(async () => false),
    });
    const dissolve = screen.getByRole("button", { name: "Dissolve" });
    dissolve.focus();
    await fireEvent.click(dissolve);
    await Promise.resolve();
    expect(dissolve).toHaveFocus();
    expect(onFocusLost).not.toHaveBeenCalled();
  });
});
