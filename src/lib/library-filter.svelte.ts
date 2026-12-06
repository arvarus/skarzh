import {
  MAX_FILTER_EXTENSIONS,
  MAX_FILTER_NAME_LENGTH,
  normaliseFilter,
  type DateTakenFilter,
  type ImageFilter,
} from "./library";

/** The units of the size fields. */
export type SizeUnit = "KB" | "MB";

/** The units, from the smallest (the order of the selector). */
export const SIZE_UNITS: readonly SizeUnit[] = ["KB", "MB"];

/**
 * Bytes in a unit of the size fields: 1024-based like the sizes the application shows
 * (`formatBytes`, Windows Explorer), so the size seen in the panel is the size filtered on.
 */
export const BYTES_PER_UNIT: Readonly<Record<SizeUnit, number>> = {
  KB: 1024,
  MB: 1024 * 1024,
};

/** The unit a size field starts with. */
export const DEFAULT_SIZE_UNIT: SizeUnit = "MB";

/** The pause after the last keystroke of a text field before it is applied. */
export const FILTER_DEBOUNCE_MS = 300;

/** The date taken options, in the order of the radio group. */
export const DATE_TAKEN_OPTIONS: readonly DateTakenFilter[] = [
  "any",
  "present",
  "absent",
];

/** The fields of the form an error can be about. */
export type FilterField =
  "takenFrom" | "takenTo" | "minSize" | "maxSize" | "name" | "extensions";

/**
 * Why a field is not valid (a code: the screen shows the catalogue message of
 * `filterErrorKey`).
 * - `date`: not a real day; `dateIncomplete`: the field is partly filled; `dateOrder`: the end is
 *   before the start;
 * - `size`: not a number the size can be made of; `sizeOrder`: the maximum is under the minimum;
 * - `nameTooLong`, `nameControl`: the pattern is over 255 characters or holds a control character;
 * - `tooManyExtensions`: over 64 extensions.
 */
export type FilterErrorCode =
  | "date"
  | "dateIncomplete"
  | "dateOrder"
  | "size"
  | "sizeOrder"
  | "nameTooLong"
  | "nameControl"
  | "tooManyExtensions";

/** The errors of the form, by field; a field that is not there is valid. */
export type FilterErrors = Partial<Record<FilterField, FilterErrorCode>>;

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Whether `text` is a real calendar day written `YYYY-MM-DD` (year 0001 to 9999, ASCII digits):
 * what the backend accepts for `takenFrom` and `takenTo`.
 */
export function isValidDay(text: string): boolean {
  const match = DAY.exec(text);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= days[month - 1]!;
}

const SIZE_TEXT = /^(\d+\.?\d*|\.\d+)$/;

/**
 * A size field as bytes: `null` for an empty field (no bound), `"invalid"` for text that is not
 * a non-negative number (`1.5`, `1,5` and `.5` are, `-1`, `1e3`, `abc` and `1 000` are not) or
 * that does not fit a safe integer of bytes. The value is rounded to a whole number of bytes.
 */
export function parseSize(
  text: string,
  unit: SizeUnit,
): number | null | "invalid" {
  const trimmed = text.trim().replace(",", ".");
  if (trimmed === "") return null;
  if (!SIZE_TEXT.test(trimmed)) return "invalid";
  const bytes = Math.round(Number(trimmed) * BYTES_PER_UNIT[unit]);
  return Number.isSafeInteger(bytes) ? bytes : "invalid";
}

/** How many of the four criteria (date, size, name, extension) a filter uses. */
export function countCriteria(filter: ImageFilter): number {
  const wire = normaliseFilter(filter);
  if (!wire) return 0;
  return (
    (wire.dateTaken || wire.takenFrom || wire.takenTo ? 1 : 0) +
    (wire.minSize !== undefined || wire.maxSize !== undefined ? 1 : 0) +
    (wire.name ? 1 : 0) +
    (wire.extensions ? 1 : 0)
  );
}

export interface FilterFormOptions {
  /** Called with the filter (as the backend takes it) whenever the form holds a valid, new one. */
  onApply: (filter: ImageFilter) => void;
  /** The pause after the last keystroke of a text field (`FILTER_DEBOUNCE_MS` by default). */
  debounceMs?: number;
}

/**
 * What the user types in the filter bar, and how it becomes the filter of the library.
 *
 * - **Text fields** (name, sizes) are applied once the user stopped typing for `debounceMs`
 *   (`flush()`, called when the field is left, applies at once); **dates, the date taken
 *   options, the units and the extensions** apply at once.
 * - **Nothing invalid is ever sent**: when any field is not valid (a date that is not a day, a
 *   size that is not a number, a minimum over the maximum, a start after the end, a pattern over
 *   255 characters, over 64 extensions) `errors` says which and why, and **the last valid filter
 *   stays applied** (the screen says that the changes wait). The errors are worked out when a
 *   change is applied, not at every keystroke: a field that is still being typed is not flagged.
 * - **Date taken "without a date" ignores the date range** (an image without a date can never be
 *   in a range, so the backend would answer nothing): the fields keep what was typed, are
 *   disabled by the screen while that option is chosen, and are neither sent nor checked.
 * - Sizes are typed in KB or MB (1024-based, like the sizes shown), `1.5` and `1,5` both work.
 *
 * `reset()` empties the form and applies the empty filter at once.
 */
export class FilterForm {
  dateTaken = $state<DateTakenFilter>("any");
  takenFrom = $state("");
  takenTo = $state("");
  /** The date field is partly filled (the browser gives no value then). */
  takenFromIncomplete = $state(false);
  takenToIncomplete = $state(false);
  minSize = $state("");
  minUnit = $state<SizeUnit>(DEFAULT_SIZE_UNIT);
  maxSize = $state("");
  maxUnit = $state<SizeUnit>(DEFAULT_SIZE_UNIT);
  name = $state("");
  /** The extensions ticked, without the dot (a list of the library may not hold them any more). */
  extensions = $state.raw<readonly string[]>([]);
  /** Goes up at every `reset()`: the date inputs start again empty (a half-typed date is no state). */
  resets = $state(0);
  /** Why the fields are not valid, as of the last change that was applied or checked. */
  errors = $state.raw<FilterErrors>({});

  readonly #onApply: (filter: ImageFilter) => void;
  readonly #debounceMs: number;
  #timer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: FilterFormOptions) {
    this.#onApply = options.onApply;
    this.#debounceMs = options.debounceMs ?? FILTER_DEBOUNCE_MS;
  }

  /** Whether any field holds something (the "Clear filters" button is for that, valid or not). */
  get dirty(): boolean {
    return (
      this.dateTaken !== "any" ||
      this.takenFrom !== "" ||
      this.takenTo !== "" ||
      this.takenFromIncomplete ||
      this.takenToIncomplete ||
      this.minSize.trim() !== "" ||
      this.maxSize.trim() !== "" ||
      this.name.trim() !== "" ||
      this.extensions.length > 0
    );
  }

  /** Whether some field is not valid (nothing is applied until they are corrected). */
  get invalid(): boolean {
    return Object.keys(this.errors).length > 0;
  }

  /** The filter the fields make and the errors they have, without applying anything. */
  evaluate(): { filter: ImageFilter; errors: FilterErrors } {
    const errors: FilterErrors = {};
    const filter: ImageFilter = {};

    if (this.dateTaken !== "any") filter.dateTaken = this.dateTaken;
    // A range cannot hold an image without a date: it is ignored for "without a date".
    if (this.dateTaken !== "absent") {
      const from = this.#checkDay(
        "takenFrom",
        this.takenFrom,
        this.takenFromIncomplete,
        errors,
      );
      const to = this.#checkDay(
        "takenTo",
        this.takenTo,
        this.takenToIncomplete,
        errors,
      );
      if (from) filter.takenFrom = from;
      if (to) filter.takenTo = to;
      if (from && to && from > to && !errors.takenTo)
        errors.takenTo = "dateOrder";
    }

    const min = parseSize(this.minSize, this.minUnit);
    const max = parseSize(this.maxSize, this.maxUnit);
    if (min === "invalid") errors.minSize = "size";
    else if (min !== null) filter.minSize = min;
    if (max === "invalid") errors.maxSize = "size";
    else if (max !== null) filter.maxSize = max;
    if (
      typeof min === "number" &&
      typeof max === "number" &&
      min > max &&
      !errors.maxSize
    ) {
      errors.maxSize = "sizeOrder";
    }

    const name = this.name.trim();
    if ([...name].length > MAX_FILTER_NAME_LENGTH) errors.name = "nameTooLong";
    else if (/\p{Cc}/u.test(name)) errors.name = "nameControl";
    else if (name !== "") filter.name = name;

    if (this.extensions.length > MAX_FILTER_EXTENSIONS) {
      errors.extensions = "tooManyExtensions";
    } else if (this.extensions.length > 0) {
      filter.extensions = [...this.extensions];
    }

    return { filter: normaliseFilter(filter) ?? {}, errors };
  }

  #checkDay(
    field: "takenFrom" | "takenTo",
    value: string,
    incomplete: boolean,
    errors: FilterErrors,
  ): string | null {
    if (incomplete) {
      errors[field] = "dateIncomplete";
      return null;
    }
    if (value === "") return null;
    if (!isValidDay(value)) {
      errors[field] = "date";
      return null;
    }
    return value;
  }

  /** The date taken option: applied at once. */
  setDateTaken(mode: DateTakenFilter): void {
    this.dateTaken = mode;
    this.#changed(true);
  }

  /**
   * The start of the date range (`YYYY-MM-DD`, or `""`): applied at once. `incomplete` says the
   * field is partly filled (a date input then gives no value): it is an error, not an empty bound.
   */
  setTakenFrom(value: string, incomplete = false): void {
    this.takenFrom = value;
    this.takenFromIncomplete = incomplete;
    this.#changed(true);
  }

  /** The end of the date range, like `setTakenFrom`. */
  setTakenTo(value: string, incomplete = false): void {
    this.takenTo = value;
    this.takenToIncomplete = incomplete;
    this.#changed(true);
  }

  /** The text of the minimum size: applied once the typing pauses. */
  setMinSize(text: string): void {
    this.minSize = text;
    this.#changed(false);
  }

  setMinUnit(unit: SizeUnit): void {
    if (!SIZE_UNITS.includes(unit)) return;
    this.minUnit = unit;
    this.#changed(true);
  }

  /** The text of the maximum size: applied once the typing pauses. */
  setMaxSize(text: string): void {
    this.maxSize = text;
    this.#changed(false);
  }

  setMaxUnit(unit: SizeUnit): void {
    if (!SIZE_UNITS.includes(unit)) return;
    this.maxUnit = unit;
    this.#changed(true);
  }

  /** The file name pattern: applied once the typing pauses. */
  setName(text: string): void {
    this.name = text;
    this.#changed(false);
  }

  /** Ticks or unticks an extension (without the dot): applied at once. */
  setExtension(extension: string, selected: boolean): void {
    const has = this.extensions.includes(extension);
    if (selected === has) return;
    this.extensions = selected
      ? [...this.extensions, extension]
      : this.extensions.filter((one) => one !== extension);
    this.#changed(true);
  }

  /** Applies what is waiting for the typing to pause, now (a field was left, Enter). */
  flush(): void {
    if (this.#timer === null) return;
    this.#apply();
  }

  /** Empties every field, forgets the errors and applies the empty filter at once. */
  reset(): void {
    this.dateTaken = "any";
    this.takenFrom = "";
    this.takenTo = "";
    this.takenFromIncomplete = false;
    this.takenToIncomplete = false;
    this.minSize = "";
    this.minUnit = DEFAULT_SIZE_UNIT;
    this.maxSize = "";
    this.maxUnit = DEFAULT_SIZE_UNIT;
    this.name = "";
    this.extensions = [];
    this.resets++;
    this.#changed(true);
  }

  /** Stops the pause that is running (the screen goes away). */
  destroy(): void {
    this.#cancel();
  }

  #changed(immediate: boolean): void {
    this.#cancel();
    if (immediate) {
      this.#apply();
      return;
    }
    this.#timer = setTimeout(() => this.#apply(), this.#debounceMs);
  }

  #cancel(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  #apply(): void {
    this.#cancel();
    const { filter, errors } = this.evaluate();
    this.errors = errors;
    // A form with an error applies nothing: the last valid filter stays.
    if (Object.keys(errors).length === 0) this.#onApply(filter);
  }
}
