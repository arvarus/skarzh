import { describe, expect, it } from "vitest";
import type { Catalogue, PartialCatalogue } from "./catalogue";
import { en } from "./locales/en";
import { createTranslator, interpolate } from "./translate";

// A fake second language, partially translated: the missing messages must come from English.
const fr: PartialCatalogue = {
  "common.retry": "Réessayer",
  "wizard.inputs.count": {
    one: "{count} dossier d'entrée",
    other: "{count} dossiers d'entrée",
  },
  "summary.createdAt": "Créée le",
};

const translator = createTranslator(en as Catalogue, { en, fr });

describe("t", () => {
  it("reads a message of the locale", () => {
    expect(translator.t("fr", "common.retry")).toBe("Réessayer");
    expect(translator.t("en", "common.retry")).toBe("Try again");
  });

  it("falls back to English for a message the locale does not translate", () => {
    expect(translator.t("fr", "common.cancel")).toBe("Cancel");
  });

  it("falls back to English for an unknown locale", () => {
    expect(translator.t("xx", "common.retry")).toBe("Try again");
  });

  it("substitutes the {name} placeholders", () => {
    expect(
      translator.t("en", "wizard.inputs.removeLabel", { path: "C:\\photos" }),
    ).toBe("Remove the folder C:\\photos");
  });

  it("leaves a placeholder without parameter untouched", () => {
    expect(translator.t("en", "error.template_missing_filename")).toBe(
      "The template must contain {filename}.",
    );
    expect(translator.t("en", "wizard.template.preview", { other: "x" })).toBe(
      "Preview: {path}",
    );
  });

  it("does not interpret inherited property names as parameters", () => {
    expect(interpolate("{toString} {x}", { x: "1" })).toBe("{toString} 1");
  });
});

describe("tn", () => {
  it("picks the plural form that fits the count", () => {
    expect(translator.tn("en", "wizard.inputs.count", 1)).toBe(
      "1 input folder selected",
    );
    expect(translator.tn("en", "wizard.inputs.count", 3)).toBe(
      "3 input folders selected",
    );
    expect(translator.tn("en", "wizard.inputs.count", 0)).toBe(
      "0 input folders selected",
    );
  });

  it("formats big counts for the locale", () => {
    expect(translator.tn("en", "wizard.inputs.count", 1200)).toBe(
      "1,200 input folders selected",
    );
  });

  it("uses the plural rules of the locale (French treats 0 and 1 as singular)", () => {
    expect(translator.tn("fr", "wizard.inputs.count", 0)).toBe(
      "0 dossier d'entrée",
    );
    expect(translator.tn("fr", "wizard.inputs.count", 2)).toBe(
      "2 dossiers d'entrée",
    );
  });

  it("falls back to English plural forms and to `other` for a missing category", () => {
    expect(translator.tn("fr", "summary.inputFolders", 1)).toBe("Input folder");
    const onlyOther = createTranslator(en as Catalogue, {
      en,
      xx: { "summary.inputFolders": { other: "Dossiers" } },
    });
    expect(onlyOther.tn("xx", "summary.inputFolders", 1)).toBe("Dossiers");
  });
});

describe("formatDateTime", () => {
  it("formats an RFC 3339 date with Intl for the locale", () => {
    expect(
      translator.formatDateTime("en", "2024-07-14T09:05:00Z", "UTC"),
    ).toMatch(/^Jul 14, 2024, 9:05\sAM$/);
    expect(
      translator.formatDateTime("fr", "2024-07-14T09:05:00Z", "UTC"),
    ).toMatch(/14 juil\.? 2024/);
  });

  it("accepts a Date and a timestamp", () => {
    const date = new Date("2024-07-14T09:05:00Z");
    expect(translator.formatDateTime("en", date, "UTC")).toBe(
      translator.formatDateTime("en", date.getTime(), "UTC"),
    );
  });

  it("returns the input when it is not a date", () => {
    expect(translator.formatDateTime("en", "yesterday-ish")).toBe(
      "yesterday-ish",
    );
  });
});

describe("the English catalogue", () => {
  it("has no empty message and gives every plural message an `other` form", () => {
    for (const [key, message] of Object.entries(en)) {
      const forms =
        typeof message === "string" ? [message] : Object.values(message);
      expect(forms.length, key).toBeGreaterThan(0);
      for (const form of forms) {
        expect(form.trim(), key).not.toBe("");
      }
      if (typeof message !== "string") {
        expect(message.other, key).toBeTruthy();
      }
    }
  });
});
