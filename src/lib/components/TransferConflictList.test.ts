// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  allChoices,
  defaultChoices,
  withChoice,
  type ConflictLine,
  type TransferChoices,
} from "#lib/transfer.ts";
import TransferConflictList from "./TransferConflictList.svelte";

afterEach(cleanup);

const lines: ConflictLine[] = [
  { id: 4, target: "E:\\sorted\\2024\\07\\img-4.jpg" },
  { id: 9, target: "E:\\sorted\\2024\\07\\img-9.jpg" },
];

function renderList(
  props: Partial<{
    conflicts: ConflictLine[];
    total: number;
    choices: TransferChoices;
    disabled: boolean;
  }> = {},
) {
  const onChoose = vi.fn();
  const onChooseAll = vi.fn();
  render(TransferConflictList, {
    conflicts: lines,
    total: 2,
    choices: defaultChoices(),
    disabled: false,
    ...props,
    onChoose,
    onChooseAll,
  });
  return { onChoose, onChooseAll };
}

describe("TransferConflictList", () => {
  it("is a labelled section with the count and the rule that nothing is overwritten", () => {
    renderList();
    const section = screen.getByRole("region", {
      name: "Images with another file at their place (2)",
    });
    expect(section).toHaveAccessibleDescription(/Nothing is overwritten/);
  });

  it("gives every listed conflict its own Skip / Keep both group, named by its target, Skip by default", () => {
    renderList();
    const first = screen.getByRole("group", {
      name: "E:\\sorted\\2024\\07\\img-4.jpg",
    });
    expect(first.querySelectorAll("input")).toHaveLength(2);
    const radios = screen.getAllByRole("radio", { name: "Skip" });
    expect(radios).toHaveLength(2);
    for (const radio of radios) expect(radio).toBeChecked();
    for (const radio of screen.getAllByRole("radio", { name: "Keep both" })) {
      expect(radio).not.toBeChecked();
    }
  });

  it("reports the choice of one conflict", async () => {
    const { onChoose, onChooseAll } = renderList();
    const keep = screen.getAllByRole("radio", { name: "Keep both" });
    await fireEvent.click(keep[1]!);
    expect(onChoose).toHaveBeenCalledWith(9, "keepBoth");
    expect(onChooseAll).not.toHaveBeenCalled();
  });

  it("shows the choices it was given, the one set for a conflict over the one for all", () => {
    renderList({
      choices: withChoice(allChoices("keepBoth"), 4, "skip"),
    });
    const skip = screen.getAllByRole("radio", { name: "Skip" });
    const keep = screen.getAllByRole("radio", { name: "Keep both" });
    expect(skip[0]).toBeChecked();
    expect(keep[1]).toBeChecked();
  });

  it("has an apply to all pair of buttons that says which one is in force", async () => {
    const { onChooseAll } = renderList();
    const group = screen.getByRole("group", { name: "For all of them" });
    expect(group).toBeInTheDocument();
    const skipAll = screen.getByRole("button", { name: "Skip all" });
    const keepAll = screen.getByRole("button", { name: "Keep both for all" });
    expect(skipAll).toHaveAttribute("aria-pressed", "true");
    expect(keepAll).toHaveAttribute("aria-pressed", "false");

    await fireEvent.click(keepAll);
    expect(onChooseAll).toHaveBeenCalledWith("keepBoth");
    await fireEvent.click(skipAll);
    expect(onChooseAll).toHaveBeenLastCalledWith("skip");
  });

  it("no longer says all are skipped once one was changed by hand", () => {
    renderList({ choices: withChoice(defaultChoices(), 4, "keepBoth") });
    expect(screen.getByRole("button", { name: "Skip all" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });

  it("lists the first conflicts only and says the others follow the choice for all", () => {
    renderList({ total: 250 });
    expect(screen.getAllByRole("group", { name: /img-/ })).toHaveLength(2);
    expect(
      screen.getByText("248 more images follow the choice for all of them."),
    ).toBeInTheDocument();
  });

  it("says nothing more when all are listed", () => {
    renderList({ total: 2 });
    expect(screen.queryByText(/more image/)).toBeNull();
  });

  it("disables every choice while the run is under way", () => {
    renderList({ disabled: true });
    for (const radio of screen.getAllByRole("radio")) {
      expect(radio).toBeDisabled();
    }
    expect(screen.getByRole("button", { name: "Skip all" })).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Keep both for all" }),
    ).toBeDisabled();
  });
});
