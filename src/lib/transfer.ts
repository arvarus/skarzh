import type {
  ConflictChoice,
  PlannedImage,
  TransferOperation,
} from "./library";
import type { AppError } from "./session";

/**
 * The plan of a transfer, what `LibraryView.planTransfer` reads and the confirmation shows (pure
 * data and functions, tested without a component).
 */

/** How many conflicts the question lists one by one; the others follow the choice for all. */
export const MAX_LISTED_CONFLICTS = 100;

/** An image whose target holds another file, as the question lists it. */
export interface ConflictLine {
  id: number;
  /** The path where it would go: the file that is there has this name. */
  target: string;
}

/**
 * What the plan found, summed up. It is **built in place** while the calls come in (a selection of
 * a million images is a thousand calls: copying the lists every time would cost a million per
 * call) and only read once the plan is `ready`.
 */
export interface PlanSummary {
  /** Images that would be written (nothing at their target). */
  ready: number;
  /** Images whose very same file is already at the target: nothing would be written. */
  alreadyThere: number;
  /** Images whose target holds another file. */
  conflicts: number;
  /** Images that cannot be sent, counted by code in the order the codes first came. */
  errors: { code: string; count: number }[];
  /** Images (not in error) whose path uses the modification date of the file. */
  dateFallback: number;
  /** A path as an example of where files go: the first one that would be written, else any. */
  example: string | null;
  /** `example` is the path of an image that would be written (a better example than another). */
  exampleReady: boolean;
  /** The first `MAX_LISTED_CONFLICTS` conflicts, in the order of the selection. */
  listed: ConflictLine[];
  /** Every image that is not in error, in the order of the selection: what a run may send. */
  sendIds: number[];
  /** The images that conflict, in the order of the selection (`listed` is the start of it). */
  conflictIds: number[];
}

export function emptySummary(): PlanSummary {
  return {
    ready: 0,
    alreadyThere: 0,
    conflicts: 0,
    errors: [],
    dateFallback: 0,
    example: null,
    exampleReady: false,
    listed: [],
    sendIds: [],
    conflictIds: [],
  };
}

/** Adds the lines of one answer of the plan to the summary (in place). */
export function addPlanned(
  summary: PlanSummary,
  planned: readonly PlannedImage[],
): void {
  for (const image of planned) {
    if (image.status === "error") {
      const code = image.code ?? "internal_error";
      const found = summary.errors.find((error) => error.code === code);
      if (found) found.count++;
      else summary.errors.push({ code, count: 1 });
      continue;
    }
    summary.sendIds.push(image.id);
    if (image.dateFallback) summary.dateFallback++;
    if (image.status === "ready") {
      summary.ready++;
      // A path that will be written is the best example of where the files go.
      if (!summary.exampleReady && image.target !== null) {
        summary.example = image.target;
        summary.exampleReady = true;
      }
    } else {
      if (summary.example === null && image.target !== null) {
        summary.example = image.target;
      }
      if (image.status === "alreadyThere") {
        summary.alreadyThere++;
      } else {
        summary.conflicts++;
        summary.conflictIds.push(image.id);
        if (summary.listed.length < MAX_LISTED_CONFLICTS) {
          summary.listed.push({ id: image.id, target: image.target ?? "" });
        }
      }
    }
  }
}

/** The state of the plan of the selection the user is asked about. */
export interface TransferPlan {
  operation: TransferOperation;
  /** The selection when the plan was asked for (what is planned, and all a run may send). */
  ids: readonly number[];
  state: "loading" | "ready" | "failed";
  /** How many of `ids` the calls answered so far. */
  checked: number;
  /** Why the plan could not be read (`state` is `failed`). */
  error: AppError | null;
  summary: PlanSummary;
}

/** What to do with the conflicts: one choice for all, and the ones the user changed one by one. */
export interface TransferChoices {
  all: ConflictChoice;
  overrides: ReadonlyMap<number, ConflictChoice>;
}

/** The default is the safe choice: leave the image alone. */
export function defaultChoices(): TransferChoices {
  return { all: "skip", overrides: new Map() };
}

/** The choices with one conflict set to `choice` (the others as they were). */
export function withChoice(
  choices: TransferChoices,
  id: number,
  choice: ConflictChoice,
): TransferChoices {
  const overrides = new Map(choices.overrides);
  overrides.set(id, choice);
  return { all: choices.all, overrides };
}

/** The same choice for every conflict, the ones set one by one included. */
export function allChoices(choice: ConflictChoice): TransferChoices {
  return { all: choice, overrides: new Map() };
}

export function choiceFor(
  choices: TransferChoices,
  id: number,
): ConflictChoice {
  return choices.overrides.get(id) ?? choices.all;
}

/** How many conflicts the choices write next to the other file. */
export function keepBothCount(
  summary: PlanSummary,
  choices: TransferChoices,
): number {
  let overridden = 0;
  let kept = 0;
  for (const choice of choices.overrides.values()) {
    overridden++;
    if (choice === "keepBoth") kept++;
  }
  // The overrides are only ever for conflicts of the plan (the screen lists those).
  return choices.all === "keepBoth"
    ? summary.conflicts - (overridden - kept)
    : kept;
}

/**
 * The images a run sends and the choices it sends with them: everything the plan found that is
 * not in error and that is not a conflict left alone. A conflict the user keeps (`keepBoth`) goes
 * with its choice; one left alone (`skip`) is not sent at all (it costs nothing: it is counted as
 * skipped by the run), and an image that was not a conflict has no choice. Pure.
 */
export function sendList(
  summary: PlanSummary,
  choices: TransferChoices,
): { ids: number[]; choices: Record<number, ConflictChoice>; skipped: number } {
  const conflicting = new Set(summary.conflictIds);
  const keep: Record<number, ConflictChoice> = {};
  const ids: number[] = [];
  let skipped = 0;
  for (const id of summary.sendIds) {
    if (!conflicting.has(id)) {
      ids.push(id);
    } else if (choiceFor(choices, id) === "keepBoth") {
      ids.push(id);
      keep[id] = "keepBoth";
    } else {
      skipped++;
    }
  }
  return { ids, choices: keep, skipped };
}

/**
 * How many images a run would act on: those that would be written, the conflicts kept, and, for
 * a move, the images whose file is already there (their original still goes to the bin).
 * Nothing to act on means nothing to send.
 */
export function actionableCount(
  plan: Pick<TransferPlan, "operation" | "summary">,
  choices: TransferChoices,
): number {
  const { summary } = plan;
  return (
    summary.ready +
    keepBothCount(summary, choices) +
    (plan.operation === "move" ? summary.alreadyThere : 0)
  );
}

/**
 * What the last run did (`LibraryView.transferOutcome`), until it is dismissed or another run
 * replaces it. Every image of the plan is in exactly one place: `done`, `existing`, `sourceKept`,
 * `skipped`, `cancelled`, `failed` or `notTried`.
 */
export interface TransferOutcome {
  operation: TransferOperation;
  /** How many images the user was asked about. */
  requested: number;
  /** Images written at the destination (a move: and their original went to the Recycle Bin). */
  done: number;
  /** Images whose very same file was already there (a move: their original went to the bin). */
  existing: number;
  /**
   * A move whose copy is at the destination but whose original could not go to the bin (so the
   * image stays in the library), counted by the code of the reason.
   */
  sourceKept: { code: string; count: number }[];
  /** Conflicts left alone (the choice, or another file that appeared after the plan). */
  skipped: number;
  /** Images not started because a session reset began. */
  cancelled: number;
  /** Images that could not be sent, counted by code (those the plan found included). */
  failed: { code: string; count: number }[];
  /** The failure of a call that ended the run (nothing of that call was done), if any. */
  error: AppError | null;
  /** The run was stopped by the user between two calls. */
  stopped: boolean;
  /** Images never tried because the run ended early (an error or a stop). */
  notTried: number;
}

/** Whether a run left something to explain: images that failed, a copy whose original stayed, a failed call. */
export function transferOutcomeHasProblem(
  outcome: TransferOutcome | null,
): outcome is TransferOutcome {
  return (
    outcome !== null &&
    (outcome.failed.length > 0 ||
      outcome.sourceKept.length > 0 ||
      outcome.error !== null)
  );
}

/** Adds one to the count of `code` in a list that keeps the order the codes first came in. */
export function countCode(
  list: { code: string; count: number }[],
  code: string,
): void {
  const found = list.find((entry) => entry.code === code);
  if (found) found.count++;
  else list.push({ code, count: 1 });
}
