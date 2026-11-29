// @vitest-environment jsdom
import { render, screen, within } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import type { ScanSummary } from "#lib/library.ts";
import type { ScanView } from "#lib/scan-state.svelte.ts";
import ScanHeader from "./ScanHeader.svelte";

const summary: ScanSummary = {
  found: 120,
  new: 100,
  updated: 0,
  unchanged: 20,
  removed: 0,
  failed: 3,
  cancelled: false,
  thumbnailsWritten: 97,
  warnings: [],
};

function view(partial: Partial<ScanView>): ScanView {
  return {
    kind: "running",
    progress: null,
    summary: null,
    error: null,
    actionError: null,
    cancelling: false,
    warnings: partial.summary?.warnings ?? [],
    ...partial,
  };
}

function setup(scan: ScanView) {
  const callbacks = {
    onCancel: vi.fn(),
    onRetry: vi.fn(),
    onScanAgain: vi.fn(),
  };
  render(ScanHeader, { scan, ...callbacks });
  return { ...callbacks, user: userEvent.setup() };
}

describe("scanning", () => {
  it("shows an indeterminate bar while the total is unknown", () => {
    setup(view({ progress: { phase: "scanning", done: 1234, total: null } }));
    expect(screen.getByRole("status")).toHaveTextContent("Looking for images…");
    const bar = screen.getByRole("progressbar");
    expect(bar).not.toHaveAttribute("value");
    expect(screen.getByText("1,234 images found so far")).toBeInTheDocument();
  });

  it("shows an indeterminate bar before the first report", () => {
    setup(view({ kind: "starting", progress: null }));
    expect(screen.getByRole("status")).toHaveTextContent("Starting the scan…");
    expect(screen.getByRole("progressbar")).not.toHaveAttribute("value");
  });

  it("shows the progress with done and total while indexing", () => {
    setup(view({ progress: { phase: "indexing", done: 40, total: 160 } }));
    expect(screen.getByRole("status")).toHaveTextContent("Reading the images…");
    const bar = screen.getByRole("progressbar");
    expect(bar).toHaveAttribute("value", "40");
    expect(bar).toHaveAttribute("max", "160");
    expect(bar).toHaveAccessibleName("Scan progress");
    expect(screen.getByText("40 of 160")).toBeInTheDocument();
  });

  it("cancels on click", async () => {
    const { user, onCancel } = setup(
      view({ progress: { phase: "indexing", done: 1, total: 2 } }),
    );
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("disables the button while the cancel is being processed", () => {
    setup(
      view({
        cancelling: true,
        progress: { phase: "indexing", done: 1, total: 2 },
      }),
    );
    expect(screen.getByRole("status")).toHaveTextContent("Stopping the scan…");
    expect(screen.getByRole("button", { name: "Stopping…" })).toBeDisabled();
  });

  it("cannot be cancelled before the job is running", () => {
    setup(view({ kind: "starting" }));
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
  });

  it("shows no action while the status is read", () => {
    setup(view({ kind: "loading" }));
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("result", () => {
  it("shows the counts, with plurals, and offers to scan again", async () => {
    const { user, onScanAgain } = setup(
      view({ kind: "finished", summary, progress: null }),
    );
    expect(screen.getByRole("status")).toHaveTextContent("Scan finished");
    expect(screen.getByText("120 images found")).toBeInTheDocument();
    expect(screen.getByText("100 new")).toBeInTheDocument();
    expect(screen.getByText("3 could not be read")).toBeInTheDocument();
    expect(screen.queryByRole("progressbar")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Scan again" }));
    expect(onScanAgain).toHaveBeenCalledOnce();
  });

  it("uses the singular and hides the counts that are zero", () => {
    setup(
      view({
        kind: "finished",
        summary: { ...summary, found: 1, new: 1, failed: 0, removed: 0 },
      }),
    );
    expect(screen.getByText("1 image found")).toBeInTheDocument();
    expect(screen.queryByText(/could not be read/)).toBeNull();
    expect(screen.queryByText(/removed/)).toBeNull();
  });

  it("mentions the files that disappeared", () => {
    setup(view({ kind: "finished", summary: { ...summary, removed: 2 } }));
    expect(screen.getByText("2 removed (files gone)")).toBeInTheDocument();
  });

  it("shows a cancelled scan as such", () => {
    setup(
      view({ kind: "cancelled", summary: { ...summary, cancelled: true } }),
    );
    expect(screen.getByRole("status")).toHaveTextContent("Scan cancelled");
    expect(
      screen.getByText("The images found so far are kept."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Scan again" })).toBeEnabled();
  });
});

describe("failure", () => {
  it("shows the localised message, never the raw one, and retries", async () => {
    const { user, onRetry } = setup(
      view({
        kind: "failed",
        error: { code: "index_database", message: "C:\\Users\\raw\\index.db" },
      }),
    );
    expect(screen.getByRole("status")).toHaveTextContent("The scan failed");
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("The photo index could not be read");
    expect(alert).not.toHaveTextContent("raw");

    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "Scan again" })).toBeNull();
  });

  it("shows a failure to cancel next to the running scan", () => {
    setup(
      view({
        progress: { phase: "indexing", done: 1, total: 2 },
        actionError: { code: "internal_error", message: "x" },
      }),
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The scan could not be stopped.",
    );
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
  });
});

describe("warnings", () => {
  const warnings = [
    { code: "input_missing", path: "D:\\gone" },
    { code: "unreadable", path: "C:\\locked", reason: "access denied" },
  ] as const;

  it("lists them in a collapsible, with a message per code", () => {
    setup(
      view({
        kind: "finished",
        summary: { ...summary, warnings: [...warnings] },
      }),
    );
    const details = screen.getByText("2 warnings").closest("details")!;
    expect(details).not.toHaveAttribute("open");
    const list = within(details);
    expect(list.getByText("D:\\gone")).toBeInTheDocument();
    expect(
      list.getByText("This input folder does not exist (any more)."),
    ).toBeInTheDocument();
    expect(list.getByText("C:\\locked")).toBeInTheDocument();
    expect(list.queryByText(/access denied/)).toBeNull();
  });

  it("shows nothing without warnings", () => {
    setup(view({ kind: "finished", summary }));
    expect(screen.queryByText(/warning/)).toBeNull();
  });
});
