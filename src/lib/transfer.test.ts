import { describe, expect, it } from "vitest";
import type { PlannedImage } from "./library";
import {
  actionableCount,
  addPlanned,
  allChoices,
  choiceFor,
  countCode,
  defaultChoices,
  emptySummary,
  keepBothCount,
  MAX_LISTED_CONFLICTS,
  sendList,
  transferOutcomeHasProblem,
  withChoice,
  type TransferOutcome,
} from "./transfer";

const line = (
  id: number,
  status: PlannedImage["status"],
  extra: Partial<PlannedImage> = {},
): PlannedImage => ({
  id,
  status,
  code: status === "error" ? "file_not_found" : null,
  target: status === "error" ? null : `E:\\sorted\\img-${id}.jpg`,
  dateFallback: false,
  ...extra,
});

function summaryOf(lines: PlannedImage[]) {
  const summary = emptySummary();
  addPlanned(summary, lines);
  return summary;
}

describe("summing up a plan", () => {
  it("counts every status, keeps the ids that can be sent and the conflicts", () => {
    const summary = summaryOf([
      line(1, "ready"),
      line(2, "alreadyThere"),
      line(3, "conflict"),
      line(4, "error", { code: "file_in_use" }),
      line(5, "error", { code: "file_in_use" }),
      line(6, "error", { code: "outside_input_folders" }),
      line(7, "ready", { dateFallback: true }),
    ]);
    expect(summary).toMatchObject({
      ready: 2,
      alreadyThere: 1,
      conflicts: 1,
      dateFallback: 1,
      sendIds: [1, 2, 3, 7],
      conflictIds: [3],
    });
    expect(summary.errors).toEqual([
      { code: "file_in_use", count: 2 },
      { code: "outside_input_folders", count: 1 },
    ]);
    expect(summary.listed).toEqual([
      { id: 3, target: "E:\\sorted\\img-3.jpg" },
    ]);
  });

  it("can be built call after call, in place", () => {
    const summary = emptySummary();
    addPlanned(summary, [line(1, "ready")]);
    addPlanned(summary, [line(2, "conflict"), line(3, "ready")]);
    expect(summary.sendIds).toEqual([1, 2, 3]);
    expect(summary.ready).toBe(2);
  });

  it("takes the path of an image that would be written as the example", () => {
    // The conflict comes first, but a path that will be written says better where files go.
    expect(
      summaryOf([line(1, "conflict"), line(2, "ready")]).example,
    ).toContain("img-2.jpg");
    // The first ready one stays the example.
    expect(summaryOf([line(1, "ready"), line(2, "ready")]).example).toContain(
      "img-1.jpg",
    );
    // Without any: the first path known.
    expect(
      summaryOf([line(1, "error"), line(2, "alreadyThere")]).example,
    ).toContain("img-2.jpg");
    expect(summaryOf([line(1, "error")]).example).toBeNull();
  });

  it("lists only the first conflicts one by one but counts them all", () => {
    const many = Array.from({ length: MAX_LISTED_CONFLICTS + 20 }, (_, i) =>
      line(i, "conflict"),
    );
    const summary = summaryOf(many);
    expect(summary.conflicts).toBe(MAX_LISTED_CONFLICTS + 20);
    expect(summary.listed).toHaveLength(MAX_LISTED_CONFLICTS);
    expect(summary.conflictIds).toHaveLength(MAX_LISTED_CONFLICTS + 20);
  });

  it("gives an error without a code a generic one", () => {
    const summary = summaryOf([line(1, "error", { code: null })]);
    expect(summary.errors).toEqual([{ code: "internal_error", count: 1 }]);
  });
});

describe("the choices for the conflicts", () => {
  it("skip by default, one by one or for all", () => {
    let choices = defaultChoices();
    expect(choiceFor(choices, 3)).toBe("skip");
    choices = withChoice(choices, 3, "keepBoth");
    expect(choiceFor(choices, 3)).toBe("keepBoth");
    expect(choiceFor(choices, 4)).toBe("skip");
    // The previous object was not changed.
    expect(choiceFor(defaultChoices(), 3)).toBe("skip");
    choices = allChoices("keepBoth");
    expect(choiceFor(choices, 3)).toBe("keepBoth");
    // A choice for all forgets what was chosen one by one.
    choices = allChoices("skip");
    expect(choiceFor(choices, 3)).toBe("skip");
  });

  it("counts the conflicts that are kept", () => {
    const summary = summaryOf([
      line(1, "conflict"),
      line(2, "conflict"),
      line(3, "conflict"),
    ]);
    expect(keepBothCount(summary, defaultChoices())).toBe(0);
    expect(
      keepBothCount(summary, withChoice(defaultChoices(), 2, "keepBoth")),
    ).toBe(1);
    expect(keepBothCount(summary, allChoices("keepBoth"))).toBe(3);
    expect(
      keepBothCount(summary, withChoice(allChoices("keepBoth"), 1, "skip")),
    ).toBe(2);
  });
});

describe("what a run sends", () => {
  const plan = [
    line(1, "ready"),
    line(2, "conflict"),
    line(3, "alreadyThere"),
    line(4, "conflict"),
    line(5, "error"),
  ];

  it("sends what is ready or already there, and the conflicts that are kept, in order", () => {
    const summary = summaryOf(plan);
    const send = sendList(summary, withChoice(defaultChoices(), 4, "keepBoth"));
    expect(send.ids).toEqual([1, 3, 4]);
    expect(send.choices).toEqual({ 4: "keepBoth" });
    // The conflict that is skipped is not sent: the run counts it.
    expect(send.skipped).toBe(1);
  });

  it("never sends an image the plan found impossible", () => {
    const send = sendList(summaryOf(plan), allChoices("keepBoth"));
    expect(send.ids).toEqual([1, 2, 3, 4]);
    expect(send.ids).not.toContain(5);
    expect(send.skipped).toBe(0);
  });

  it("has nothing to act on when everything is skipped, an error or (for a copy) already there", () => {
    const summary = summaryOf([
      line(2, "conflict"),
      line(3, "alreadyThere"),
      line(5, "error"),
    ]);
    expect(
      actionableCount({ operation: "copy", summary }, defaultChoices()),
    ).toBe(0);
    // A move still sends the original of an image whose copy is there to the bin.
    expect(
      actionableCount({ operation: "move", summary }, defaultChoices()),
    ).toBe(1);
    expect(
      actionableCount({ operation: "copy", summary }, allChoices("keepBoth")),
    ).toBe(1);
    expect(
      actionableCount(
        { operation: "copy", summary: summaryOf([line(1, "ready")]) },
        defaultChoices(),
      ),
    ).toBe(1);
  });
});

describe("the outcome", () => {
  const outcome = (extra: Partial<TransferOutcome> = {}): TransferOutcome => ({
    operation: "copy",
    requested: 1,
    done: 1,
    existing: 0,
    sourceKept: [],
    skipped: 0,
    cancelled: 0,
    failed: [],
    error: null,
    stopped: false,
    notTried: 0,
    ...extra,
  });

  it("has a problem for a failure, an original that stayed or a failed call", () => {
    expect(transferOutcomeHasProblem(null)).toBe(false);
    expect(transferOutcomeHasProblem(outcome())).toBe(false);
    expect(
      transferOutcomeHasProblem(outcome({ skipped: 2, stopped: true })),
    ).toBe(false);
    expect(
      transferOutcomeHasProblem(
        outcome({ failed: [{ code: "disk_full", count: 1 }] }),
      ),
    ).toBe(true);
    expect(
      transferOutcomeHasProblem(
        outcome({ sourceKept: [{ code: "file_in_use", count: 1 }] }),
      ),
    ).toBe(true);
    expect(
      transferOutcomeHasProblem(
        outcome({ error: { code: "transfer_cancelled", message: "" } }),
      ),
    ).toBe(true);
  });

  it("counts codes in the order they first come", () => {
    const list: { code: string; count: number }[] = [];
    countCode(list, "b");
    countCode(list, "a");
    countCode(list, "b");
    expect(list).toEqual([
      { code: "b", count: 2 },
      { code: "a", count: 1 },
    ]);
  });
});
