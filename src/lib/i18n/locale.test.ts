import { afterEach, describe, expect, it } from "vitest";
import {
  availableLocales,
  formatDateTime,
  getLocale,
  setLocale,
  t,
  tn,
} from "./index";

afterEach(() => setLocale("en"));

describe("locale state", () => {
  it("defaults to English and lists the registered languages", () => {
    expect(getLocale()).toBe("en");
    expect(availableLocales()).toContain("en");
  });

  it("translates with the current locale", () => {
    expect(t("common.cancel")).toBe("Cancel");
    expect(tn("summary.inputFolders", 2)).toBe("Input folders");
    expect(formatDateTime("2024-07-14T09:05:00Z")).toContain("2024");
  });
});
