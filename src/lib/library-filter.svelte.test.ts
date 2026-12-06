import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ImageFilter } from "./library";
import {
  BYTES_PER_UNIT,
  countCriteria,
  FILTER_DEBOUNCE_MS,
  FilterForm,
  isValidDay,
  parseSize,
} from "./library-filter.svelte";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function setup(debounceMs?: number) {
  const applied: ImageFilter[] = [];
  const form = new FilterForm({
    onApply: (filter) => applied.push(filter),
    debounceMs,
  });
  return { form, applied };
}

describe("isValidDay", () => {
  it.each([
    "2024-02-29",
    "0001-01-01",
    "9999-12-31",
    "2000-02-29",
    "2023-04-30",
  ])("accepts %s", (day) => expect(isValidDay(day)).toBe(true));

  it.each([
    "",
    "2024-2-3",
    "2024-02-30",
    "2023-02-29",
    "1900-02-29",
    "2024-13-01",
    "2024-00-10",
    "2024-01-00",
    "0000-01-01",
    "12024-01-01",
    "2024/01/01",
    "٢٠٢٤-٠١-٠١",
    "2024-01-01T10:00",
  ])("refuses %j", (day) => expect(isValidDay(day)).toBe(false));
});

describe("parseSize", () => {
  it("is empty for an empty field", () => {
    expect(parseSize("", "KB")).toBeNull();
    expect(parseSize("   ", "MB")).toBeNull();
  });

  it("counts a KB as 1024 bytes and an MB as 1024 KB", () => {
    expect(BYTES_PER_UNIT).toEqual({ KB: 1024, MB: 1_048_576 });
    expect(parseSize("1", "KB")).toBe(1024);
    expect(parseSize("2", "MB")).toBe(2_097_152);
    expect(parseSize("0", "KB")).toBe(0);
  });

  it("takes decimals with a point or a comma, rounded to a byte", () => {
    expect(parseSize("1.5", "KB")).toBe(1536);
    expect(parseSize("1,5", "MB")).toBe(1_572_864);
    expect(parseSize(".5", "KB")).toBe(512);
    expect(parseSize("5.", "KB")).toBe(5120);
    expect(parseSize(" 0.0001 ", "KB")).toBe(0);
    expect(parseSize("0.001", "KB")).toBe(1);
  });

  it.each([
    "-1",
    "abc",
    "1e3",
    "1 000",
    "1.2.3",
    "1,2,3",
    "+5",
    ".",
    "1 KB",
    "NaN",
  ])("refuses %j", (text) => expect(parseSize(text, "KB")).toBe("invalid"));

  it("refuses a size that is not a safe number of bytes", () => {
    expect(parseSize("9".repeat(30), "MB")).toBe("invalid");
  });
});

describe("countCriteria", () => {
  it("counts date, size, name and extension once each", () => {
    expect(countCriteria({})).toBe(0);
    expect(countCriteria({ dateTaken: "any", name: "", extensions: [] })).toBe(
      0,
    );
    expect(countCriteria({ dateTaken: "present" })).toBe(1);
    expect(
      countCriteria({ takenFrom: "2024-01-01", takenTo: "2024-02-01" }),
    ).toBe(1);
    expect(countCriteria({ minSize: 0, maxSize: 10 })).toBe(1);
    expect(
      countCriteria({
        dateTaken: "absent",
        maxSize: 10,
        name: "a*",
        extensions: ["jpg"],
      }),
    ).toBe(4);
  });
});

describe("the form", () => {
  it("starts empty and valid", () => {
    const { form } = setup();
    expect(form.dirty).toBe(false);
    expect(form.invalid).toBe(false);
    expect(form.evaluate()).toEqual({ filter: {}, errors: {} });
  });

  it("applies the date taken option, the range and the units at once", () => {
    const { form, applied } = setup();
    form.setDateTaken("present");
    expect(applied.at(-1)).toEqual({ dateTaken: "present" });
    form.setTakenFrom("2024-01-02");
    expect(applied.at(-1)).toEqual({
      dateTaken: "present",
      takenFrom: "2024-01-02",
    });
    form.setTakenTo("2024-03-04");
    expect(applied.at(-1)).toEqual({
      dateTaken: "present",
      takenFrom: "2024-01-02",
      takenTo: "2024-03-04",
    });
    form.setDateTaken("any");
    expect(applied.at(-1)).toEqual({
      takenFrom: "2024-01-02",
      takenTo: "2024-03-04",
    });
    expect(applied).toHaveLength(4);
  });

  it("applies an extension tick at once, sorted and each once", () => {
    const { form, applied } = setup();
    form.setExtension("png", true);
    form.setExtension("jpg", true);
    form.setExtension("jpg", true);
    expect(form.extensions).toEqual(["png", "jpg"]);
    expect(applied).toEqual([
      { extensions: ["png"] },
      { extensions: ["jpg", "png"] },
    ]);
    form.setExtension("png", false);
    expect(applied.at(-1)).toEqual({ extensions: ["jpg"] });
    form.setExtension("tif", false);
    expect(applied).toHaveLength(3);
  });

  describe("debounce", () => {
    it("waits for the typing to pause before applying a text field", () => {
      const { form, applied } = setup();
      form.setName("I");
      vi.advanceTimersByTime(FILTER_DEBOUNCE_MS - 1);
      form.setName("IM");
      vi.advanceTimersByTime(FILTER_DEBOUNCE_MS - 1);
      expect(applied).toEqual([]);
      form.setName("IMG*");
      vi.advanceTimersByTime(FILTER_DEBOUNCE_MS);
      expect(applied).toEqual([{ name: "IMG*" }]);
    });

    it("uses the pause it was given", () => {
      const { form, applied } = setup(50);
      form.setMinSize("1");
      vi.advanceTimersByTime(49);
      expect(applied).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(applied).toEqual([{ minSize: 1_048_576 }]);
    });

    it("applies the sizes through the same pause", () => {
      const { form, applied } = setup();
      form.setMinSize("1");
      form.setMaxSize("2");
      vi.advanceTimersByTime(FILTER_DEBOUNCE_MS);
      expect(applied).toEqual([{ minSize: 1_048_576, maxSize: 2_097_152 }]);
    });

    it("flush applies what waits, once, and does nothing otherwise", () => {
      const { form, applied } = setup();
      form.flush();
      expect(applied).toEqual([]);
      form.setName("a");
      form.flush();
      expect(applied).toEqual([{ name: "a" }]);
      vi.advanceTimersByTime(FILTER_DEBOUNCE_MS * 2);
      expect(applied).toHaveLength(1);
    });

    it("an immediate change carries the text that waits with it", () => {
      const { form, applied } = setup();
      form.setName("a");
      form.setDateTaken("present");
      expect(applied).toEqual([{ dateTaken: "present", name: "a" }]);
      vi.advanceTimersByTime(FILTER_DEBOUNCE_MS * 2);
      expect(applied).toHaveLength(1);
    });

    it("destroy drops the pause that is running", () => {
      const { form, applied } = setup();
      form.setName("a");
      form.destroy();
      vi.advanceTimersByTime(FILTER_DEBOUNCE_MS * 2);
      expect(applied).toEqual([]);
    });

    it("trims the name, and an all-blank name is no criterion", () => {
      const { form, applied } = setup();
      form.setName("  IMG*  ");
      form.flush();
      expect(applied.at(-1)).toEqual({ name: "IMG*" });
      form.setName("   ");
      form.flush();
      expect(applied.at(-1)).toEqual({});
    });
  });

  describe("sizes", () => {
    it("converts each bound with its own unit", () => {
      const { form, applied } = setup();
      form.setMinSize("500");
      form.setMinUnit("KB");
      form.setMaxSize("2.5");
      form.setMaxUnit("MB");
      expect(applied.at(-1)).toEqual({
        minSize: 512_000,
        maxSize: 2_621_440,
      });
    });

    it("changing a unit with no number applies the empty filter, nothing else", () => {
      const { form, applied } = setup();
      form.setMinUnit("KB");
      expect(applied).toEqual([{}]);
    });

    it("ignores a unit it does not know", () => {
      const { form, applied } = setup();
      form.setMinUnit("GB" as never);
      expect(form.minUnit).toBe("MB");
      expect(applied).toEqual([]);
    });

    it("accepts a minimum equal to the maximum, and zero", () => {
      const { form, applied } = setup();
      form.setMinSize("0");
      form.setMaxSize("0");
      form.flush();
      expect(applied.at(-1)).toEqual({ minSize: 0, maxSize: 0 });
    });
  });

  describe("invalid input", () => {
    it("applies nothing while a size is not a number, and says which field", () => {
      const { form, applied } = setup();
      form.setName("a");
      form.setMinSize("abc");
      form.flush();
      expect(applied).toEqual([]);
      expect(form.errors).toEqual({ minSize: "size" });
      expect(form.invalid).toBe(true);
    });

    it("only reports at the end of the pause, not at every keystroke", () => {
      const { form } = setup();
      form.setMinSize("1.");
      form.setMinSize("1.x");
      expect(form.errors).toEqual({});
      vi.advanceTimersByTime(FILTER_DEBOUNCE_MS);
      expect(form.errors).toEqual({ minSize: "size" });
    });

    it("applies again, and forgets the error, once corrected", () => {
      const { form, applied } = setup();
      form.setMinSize("-1");
      form.flush();
      expect(applied).toEqual([]);
      form.setMinSize("1");
      form.flush();
      expect(form.errors).toEqual({});
      expect(form.invalid).toBe(false);
      expect(applied).toEqual([{ minSize: 1_048_576 }]);
    });

    it("refuses a minimum over the maximum, on the maximum", () => {
      const { form, applied } = setup();
      form.setMinSize("2");
      form.setMaxSize("1");
      form.flush();
      expect(form.errors).toEqual({ maxSize: "sizeOrder" });
      expect(applied).toEqual([]);
      // Units count: 2 KB under 1 MB is fine.
      form.setMinUnit("KB");
      expect(form.errors).toEqual({});
      expect(applied.at(-1)).toEqual({ minSize: 2048, maxSize: 1_048_576 });
    });

    it("an unreadable size is not also a wrong order", () => {
      const { form } = setup();
      form.setMinSize("5");
      form.setMaxSize("x");
      form.flush();
      expect(form.errors).toEqual({ maxSize: "size" });
    });

    it("refuses a day that does not exist, and a range the wrong way round", () => {
      const { form, applied } = setup();
      form.setTakenFrom("2024-02-30");
      expect(form.errors).toEqual({ takenFrom: "date" });
      form.setTakenFrom("2024-05-01");
      expect(form.errors).toEqual({});
      form.setTakenTo("2024-04-30");
      expect(form.errors).toEqual({ takenTo: "dateOrder" });
      expect(applied).toEqual([{ takenFrom: "2024-05-01" }]);
      form.setTakenTo("2024-05-01");
      expect(form.errors).toEqual({});
      expect(applied.at(-1)).toEqual({
        takenFrom: "2024-05-01",
        takenTo: "2024-05-01",
      });
    });

    it("a date typed in part is an error, not an empty bound", () => {
      const { form, applied } = setup();
      form.setTakenFrom("", true);
      expect(form.errors).toEqual({ takenFrom: "dateIncomplete" });
      expect(form.dirty).toBe(true);
      expect(applied).toEqual([]);
      form.setTakenFrom("2024-01-01");
      expect(form.errors).toEqual({});
      expect(applied).toEqual([{ takenFrom: "2024-01-01" }]);
    });

    it("refuses a pattern over 255 characters (counted as characters) or with a control character", () => {
      const { form, applied } = setup();
      form.setName("a".repeat(255));
      form.flush();
      expect(form.errors).toEqual({});
      form.setName("😀".repeat(255));
      form.flush();
      expect(form.errors).toEqual({});
      form.setName("a".repeat(256));
      form.flush();
      expect(form.errors).toEqual({ name: "nameTooLong" });
      form.setName("a\tb");
      form.flush();
      expect(form.errors).toEqual({ name: "nameControl" });
      expect(applied).toHaveLength(2);
    });

    it("refuses more than 64 extensions", () => {
      const { form, applied } = setup();
      for (let i = 0; i < 64; i++) form.setExtension(`e${i}`, true);
      expect(form.errors).toEqual({});
      expect(applied).toHaveLength(64);
      form.setExtension("one-more", true);
      expect(form.errors).toEqual({ extensions: "tooManyExtensions" });
      expect(applied).toHaveLength(64);
    });

    it("reports every wrong field at once", () => {
      const { form } = setup();
      form.setMinSize("x");
      form.setName("a\u0000");
      form.setTakenTo("nope");
      form.flush();
      expect(form.errors).toEqual({
        minSize: "size",
        name: "nameControl",
        takenTo: "date",
      });
    });
  });

  describe("without a date", () => {
    it("ignores the range: not sent, not checked", () => {
      const { form, applied } = setup();
      form.setTakenFrom("2024-05-01");
      form.setTakenTo("2024-04-01");
      expect(form.errors).toEqual({ takenTo: "dateOrder" });
      form.setDateTaken("absent");
      expect(form.errors).toEqual({});
      expect(applied.at(-1)).toEqual({ dateTaken: "absent" });
    });

    it("keeps what was typed and brings it back with another option", () => {
      const { form, applied } = setup();
      form.setTakenFrom("2024-05-01");
      form.setDateTaken("absent");
      expect(form.takenFrom).toBe("2024-05-01");
      form.setDateTaken("present");
      expect(applied.at(-1)).toEqual({
        dateTaken: "present",
        takenFrom: "2024-05-01",
      });
    });
  });

  describe("reset", () => {
    it("empties every field and applies the empty filter at once", () => {
      const { form, applied } = setup();
      form.setDateTaken("present");
      form.setTakenFrom("2024-01-01");
      form.setMinSize("1");
      form.setMinUnit("KB");
      form.setMaxSize("2");
      form.setName("IMG*");
      form.setExtension("jpg", true);
      form.flush();
      expect(form.dirty).toBe(true);
      const resets = form.resets;

      form.reset();

      expect(applied.at(-1)).toEqual({});
      expect(form.dirty).toBe(false);
      expect(form.dateTaken).toBe("any");
      expect(form.minSize).toBe("");
      expect(form.minUnit).toBe("MB");
      expect(form.name).toBe("");
      expect(form.extensions).toEqual([]);
      expect(form.resets).toBe(resets + 1);
    });

    it("clears an invalid form too, and drops a pause that was running", () => {
      const { form, applied } = setup();
      form.setMinSize("x");
      form.flush();
      expect(form.invalid).toBe(true);
      form.setName("a");
      form.reset();
      expect(form.invalid).toBe(false);
      expect(form.errors).toEqual({});
      expect(applied).toEqual([{}]);
      vi.advanceTimersByTime(FILTER_DEBOUNCE_MS * 2);
      expect(applied).toHaveLength(1);
    });

    it("clears a date typed in part", () => {
      const { form } = setup();
      form.setTakenTo("", true);
      expect(form.dirty).toBe(true);
      form.reset();
      expect(form.dirty).toBe(false);
      expect(form.takenToIncomplete).toBe(false);
    });
  });
});
