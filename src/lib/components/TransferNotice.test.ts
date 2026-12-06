// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TransferOutcome } from "#lib/transfer.ts";
import TransferNotice from "./TransferNotice.svelte";

afterEach(cleanup);

function outcome(extra: Partial<TransferOutcome> = {}): TransferOutcome {
  return {
    operation: "copy",
    requested: 3,
    done: 3,
    existing: 0,
    sourceKept: [],
    skipped: 0,
    cancelled: 0,
    failed: [],
    error: null,
    stopped: false,
    notTried: 0,
    ...extra,
  };
}

function renderNotice(value: TransferOutcome | null) {
  const onDismiss = vi.fn();
  render(TransferNotice, { outcome: value, onDismiss });
  return { onDismiss };
}

describe("TransferNotice", () => {
  it("keeps an empty live region in the page and nothing else", () => {
    renderNotice(null);
    expect(screen.getByRole("status").textContent).toBe("");
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says how many images were copied and can be dismissed", async () => {
    const { onDismiss } = renderNotice(outcome({ done: 3 }));
    expect(screen.getByRole("status")).toHaveTextContent(
      "3 images copied to the destination.",
    );
    expect(screen.queryByRole("alert")).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it("says moved for a move, and uses the singular for one image", () => {
    renderNotice(outcome({ operation: "move", done: 1 }));
    expect(screen.getByRole("status")).toHaveTextContent(
      "1 image moved to the destination.",
    );
  });

  it("counts what was already there, skipped, not handled and stopped, politely", () => {
    renderNotice(
      outcome({
        done: 2,
        existing: 1,
        skipped: 3,
        cancelled: 1,
        stopped: true,
        notTried: 4,
      }),
    );
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("2 images copied to the destination.");
    expect(status).toHaveTextContent("1 image was already at the destination.");
    expect(status).toHaveTextContent(
      "3 images skipped: another file is at their place.",
    );
    expect(status).toHaveTextContent(
      "1 image was not handled: the session was reset.",
    );
    expect(status).toHaveTextContent("Stopped: 4 images were left untouched.");
    // Nothing of that is an alert.
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("lists the images that failed by reason, from the catalogue, never the backend text", () => {
    renderNotice(
      outcome({
        done: 1,
        failed: [
          { code: "disk_full", count: 2 },
          { code: "file_not_found", count: 1 },
        ],
      }),
    );
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("3 images could not be sent");
    expect(alert).toHaveTextContent(
      "2 images: There is no space left in the destination folder.",
    );
    expect(alert).toHaveTextContent(
      "1 image: The file is not at its place any more.",
    );
    expect(alert).toHaveTextContent("scan again to update it");
  });

  it("says apart which originals stayed after a move, and why", () => {
    renderNotice(
      outcome({
        operation: "move",
        done: 1,
        sourceKept: [
          { code: "file_in_use", count: 1 },
          { code: "copy_verification_failed", count: 1 },
        ],
      }),
    );
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(
      "2 images were copied, but their originals could not go to the Recycle Bin",
    );
    expect(alert).toHaveTextContent(
      "Another program is using this file. Close it, then try again.",
    );
    // A changed original has a message of its own (the generic one talks of the copy).
    expect(alert).toHaveTextContent(
      "The original changed after it was copied, so it was kept.",
    );
  });

  it("shows a call that failed as a whole by its code with what was not handled", () => {
    renderNotice(
      outcome({
        done: 0,
        error: { code: "transfer_cancelled", message: "raw backend text" },
        notTried: 3,
      }),
    );
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("The images could not be sent");
    expect(alert).toHaveTextContent("The session was reset before the files");
    expect(alert).toHaveTextContent("3 images were not handled.");
    expect(alert).not.toHaveTextContent("raw backend text");
  });
});
