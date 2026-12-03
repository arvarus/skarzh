// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeleteOutcome } from "#lib/library-view.svelte.ts";
import DeleteNotice from "./DeleteNotice.svelte";

afterEach(cleanup);

function outcome(extra: Partial<DeleteOutcome> = {}): DeleteOutcome {
  return {
    requested: 3,
    moved: 3,
    failed: [],
    error: null,
    stopped: false,
    notTried: 0,
    ...extra,
  };
}

function renderNotice(value: DeleteOutcome | null) {
  const onDismiss = vi.fn();
  render(DeleteNotice, { outcome: value, onDismiss });
  return { onDismiss };
}

describe("DeleteNotice", () => {
  it("keeps an empty live region in the page and nothing else", () => {
    renderNotice(null);
    expect(screen.getByRole("status").textContent).toBe("");
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says how many images went to the Recycle Bin and can be dismissed", async () => {
    const { onDismiss } = renderNotice(outcome({ moved: 3 }));
    expect(screen.getByRole("status")).toHaveTextContent(
      "3 images moved to the Recycle Bin.",
    );
    expect(screen.queryByRole("alert")).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it("uses the singular for one image", () => {
    renderNotice(outcome({ moved: 1 }));
    expect(screen.getByRole("status")).toHaveTextContent(
      "1 image moved to the Recycle Bin.",
    );
  });

  it("lists the images that could not be moved by reason, from the catalogue", () => {
    renderNotice(
      outcome({
        moved: 1,
        failed: [
          { code: "file_in_use", count: 2 },
          { code: "permission_denied", count: 1 },
        ],
      }),
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "1 image moved to the Recycle Bin.",
    );
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("3 images could not be moved");
    expect(alert).toHaveTextContent(
      "2 images: Another program is using this file. Close it, then try again.",
    );
    expect(alert).toHaveTextContent(
      "1 image: Windows does not allow moving this file to the Recycle Bin.",
    );
    // No file is missing: nothing about a rescan.
    expect(alert).not.toHaveTextContent("scan again");
  });

  it("suggests a new scan when files were not where the library said", () => {
    renderNotice(
      outcome({ moved: 0, failed: [{ code: "file_not_found", count: 1 }] }),
    );
    // Nothing moved: nothing to announce as done, only the problem.
    expect(screen.getByRole("status").textContent).toBe("");
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("1 image could not be moved");
    expect(alert).toHaveTextContent("The file is not at its place any more.");
    expect(alert).toHaveTextContent("scan again to update it");
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeInTheDocument();
  });

  it("shows the failure of a whole call by its code, with what was not handled", () => {
    renderNotice(
      outcome({
        moved: 10_000,
        error: { code: "delete_cancelled", message: "raw backend text" },
        notTried: 15_000,
      }),
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "10,000 images moved to the Recycle Bin.",
    );
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(
      "The images could not be moved to the Recycle Bin",
    );
    expect(alert).toHaveTextContent("The session was reset while the files");
    expect(alert).toHaveTextContent("15,000 images were not handled.");
    expect(alert).not.toHaveTextContent("raw backend text");
  });

  it("says that a run was stopped", () => {
    renderNotice(outcome({ moved: 10_000, stopped: true, notTried: 15_000 }));
    expect(screen.getByRole("status")).toHaveTextContent(
      "10,000 images moved to the Recycle Bin. Stopped: 15,000 images were left untouched.",
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows an unknown reason as the generic message, never a raw code", () => {
    renderNotice(
      outcome({ moved: 0, failed: [{ code: "something_new", count: 1 }] }),
    );
    expect(screen.getByRole("alert")).not.toHaveTextContent("something_new");
  });
});
