// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppError } from "#lib/session.ts";
import RemovalNotice from "./RemovalNotice.svelte";

afterEach(cleanup);

function renderNotice(
  props: Partial<{
    removal: { count: number } | null;
    undone: { restored: number } | null;
    failure: { action: "remove" | "restore"; error: AppError } | null;
    busy: boolean;
  }> = {},
) {
  const onUndo = vi.fn();
  const onDismiss = vi.fn();
  render(RemovalNotice, {
    removal: null,
    undone: null,
    failure: null,
    busy: false,
    ...props,
    onUndo,
    onDismiss,
  });
  return { onUndo, onDismiss };
}

describe("RemovalNotice", () => {
  it("keeps an empty live region in the page and nothing else", () => {
    renderNotice();
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says how many images were removed and offers Undo and Dismiss", async () => {
    const { onUndo, onDismiss } = renderNotice({ removal: { count: 3 } });
    expect(screen.getByRole("status")).toHaveTextContent(
      "3 images removed from the session.",
    );
    await fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(onUndo).toHaveBeenCalledOnce();
    await fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it("uses the singular for one image", () => {
    renderNotice({ removal: { count: 1 } });
    expect(screen.getByRole("status")).toHaveTextContent(
      "1 image removed from the session.",
    );
  });

  it("makes Undo wait while a command runs", () => {
    renderNotice({ removal: { count: 2 }, busy: true });
    expect(screen.getByRole("button", { name: "Undo" })).toBeDisabled();
  });

  it("says what an undo did, without Undo", () => {
    renderNotice({ undone: { restored: 2 } });
    expect(screen.getByRole("status")).toHaveTextContent("2 images restored.");
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeInTheDocument();
  });

  it("says plainly when nothing could be restored", () => {
    renderNotice({ undone: { restored: 0 } });
    expect(screen.getByRole("status")).toHaveTextContent(
      "Nothing was restored: that removal can no longer be undone.",
    );
  });

  it("shows a failure by its code, as an alert, and keeps Undo for a failed undo", () => {
    renderNotice({
      removal: { count: 2 },
      failure: {
        action: "restore",
        error: { code: "image_not_found", message: "raw backend text" },
      },
    });
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("The images could not be restored");
    expect(alert).toHaveTextContent(
      "This image is not in the library any more.",
    );
    expect(alert).not.toHaveTextContent("raw backend text");
    expect(screen.getByRole("button", { name: "Undo" })).toBeInTheDocument();
  });

  it("titles a failed removal", () => {
    renderNotice({
      failure: {
        action: "remove",
        error: { code: "invalid_argument", message: "" },
      },
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The images could not be removed",
    );
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeInTheDocument();
  });
});
