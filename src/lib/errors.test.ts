import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CONTEXT_MESSAGES,
  ERROR_MESSAGE_KEYS,
  errorField,
  errorMessage,
  errorMessageKey,
} from "./errors";
import { en } from "./i18n/locales/en";

/**
 * The error codes documented in the README: the first cell of each row of the three code tables
 * ("Error codes", "Path template" and "Library error codes"), where the codes are in backticks.
 */
function readmeErrorCodes(): string[] {
  const readme = readFileSync(
    new URL("../../README.md", import.meta.url),
    "utf8",
  );
  const sections: [string, string][] = [
    ["`session_create` validates", "Applying a template"],
    ["### Library error codes", "\n##"],
  ];

  const codes = new Set<string>();
  for (const [from, until] of sections) {
    const start = readme.indexOf(from);
    expect(start, from).toBeGreaterThan(-1);
    const end = readme.indexOf(until, start + from.length);
    expect(end, until).toBeGreaterThan(start);
    for (const line of readme.slice(start, end).split("\n")) {
      const firstCell = /^\|([^|]*)\|/.exec(line)?.[1] ?? "";
      for (const [, token] of firstCell.matchAll(/`([^`]+)`/g)) {
        if (/^[a-z][a-z_]*$/.test(token) && token !== "template_*") {
          codes.add(token);
        }
      }
    }
  }
  return [...codes];
}

describe("error messages", () => {
  const documented = readmeErrorCodes();

  it("finds the documented codes (sanity check of the README parser)", () => {
    expect(documented.length).toBeGreaterThanOrEqual(40);
    expect(documented).toContain("input_not_found");
    expect(documented).toContain("template_too_long");
    expect(documented).toContain("scan_already_running");
    expect(documented).toContain("index_schema_too_new");
    // The codes of `library_preview`.
    for (const code of [
      "image_not_found",
      "preview_cancelled",
      "unsupported_format",
      "too_large",
      "decode",
    ]) {
      expect(documented).toContain(code);
    }
  });

  it("has a message key for every error code listed in the README", () => {
    for (const code of documented) {
      expect(ERROR_MESSAGE_KEYS, code).toHaveProperty(code);
    }
  });

  it("does not map a code the README does not document", () => {
    for (const code of Object.keys(ERROR_MESSAGE_KEYS)) {
      expect(documented, code).toContain(code);
    }
  });

  it("maps every code to an existing, non-generic message", () => {
    for (const [code, key] of Object.entries(ERROR_MESSAGE_KEYS)) {
      expect(en, code).toHaveProperty([key]);
      expect(key, code).not.toBe("error.generic");
    }
  });

  it("shows the localised message, never the raw backend one", () => {
    const shown = errorMessage({
      code: "input_not_found",
      message: "input folder not found: C:\\secret\\path",
    });
    expect(shown).toBe(en["error.input_not_found"]);
    expect(shown).not.toContain("secret");
  });

  it("names the folder of the error context", () => {
    expect(
      errorMessage({
        code: "input_not_found",
        message: "raw",
        context: { path: "C:\\photos\\2023" },
      }),
    ).toBe(
      "Input folder not found: C:\\photos\\2023. Remove it from the list or choose another one.",
    );
  });

  it("names both folders of a conflict and never the raw message", () => {
    const shown = errorMessage({
      code: "nested_inputs",
      message: "raw",
      context: { path: "C:\\a\\b", otherPath: "C:\\a" },
    });
    expect(shown).toBe(
      "The input folder C:\\a\\b is inside the input folder C:\\a. Keep only the outer one.",
    );
  });

  it("falls back to the plain message when the context is missing or incomplete", () => {
    const plain = en["error.nested_inputs"];
    expect(errorMessage({ code: "nested_inputs", message: "x" })).toBe(plain);
    expect(
      errorMessage({
        code: "nested_inputs",
        message: "x",
        context: { path: "C:\\a\\b" },
      }),
    ).toBe(plain);
  });

  it("ignores a context on a code that has no named message", () => {
    expect(
      errorMessage({ code: "io", message: "x", context: { path: "C:\\a" } }),
    ).toBe(en["error.io"]);
  });

  it("has a named message whose placeholders are the context keys it needs", () => {
    for (const [code, named] of Object.entries(CONTEXT_MESSAGES)) {
      expect(ERROR_MESSAGE_KEYS, code).toHaveProperty(code);
      const placeholders = [...en[named.key].matchAll(/\{(\w+)\}/g)].map(
        (match) => match[1],
      );
      expect(new Set(placeholders), code).toEqual(new Set(named.params));
    }
  });

  it("falls back to the generic message for an unknown code", () => {
    expect(errorMessageKey({ code: "brand_new", message: "x" })).toBe(
      "error.generic",
    );
    expect(errorMessageKey({ code: "unknown", message: "x" })).toBe(
      "error.generic",
    );
    expect(errorMessageKey({ code: "toString", message: "x" })).toBe(
      "error.generic",
    );
  });

  it("falls back to a template message for an unknown template code", () => {
    expect(errorMessageKey({ code: "template_new_rule", message: "x" })).toBe(
      "error.template_invalid",
    );
  });
});

describe("errorField", () => {
  it.each([
    ["no_input_folders", "inputs"],
    ["input_not_found", "inputs"],
    ["input_not_a_directory", "inputs"],
    ["duplicate_input", "inputs"],
    ["nested_inputs", "inputs"],
    ["output_inside_input", "output"],
    ["input_inside_output", "output"],
    ["output_not_a_directory", "output"],
    ["output_create_failed", "output"],
    ["template_missing_filename", "template"],
    ["template_too_long", "template"],
    ["session_already_exists", "form"],
    ["session_dir_conflict", "form"],
    ["path_not_absolute", "form"],
    ["io", "form"],
    ["unknown", "form"],
  ])("%s is shown next to the %s field", (code, field) => {
    expect(errorField({ code, message: "" })).toBe(field);
  });
});
