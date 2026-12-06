import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { en } from "./i18n/locales/en";
import {
  clusterDisplayName,
  clusterOf,
  FILTER_ERROR_KEYS,
  fileName,
  folderOf,
  IMAGE_ERROR_KEYS,
  imageErrorKey,
  parseImageError,
  previewErrorKey,
  SCAN_WARNING_KEYS,
  scanWarningKey,
} from "./library-messages";

describe("parseImageError", () => {
  it.each([
    ["io: permission denied", "io"],
    ["unsupported_format: gif", "unsupported_format"],
    ["too_large: 20000x20000 pixels is over the limit", "too_large"],
    ["decode: invalid JPEG: marker 0xFF", "decode"],
    ["thumbnail: could not encode", "thumbnail"],
    ["decode:no space", "decode"],
  ])("reads the code of %j", (error, code) => {
    expect(parseImageError(error)).toBe(code);
  });

  it.each(["", "boom", ": no code", "Decode: caps", "1io: digit", " io: x"])(
    "finds no code in %j",
    (error) => {
      expect(parseImageError(error)).toBeNull();
    },
  );
});

describe("imageErrorKey", () => {
  it("maps each code to its message", () => {
    expect(imageErrorKey("io: x")).toBe("image.error.io");
    expect(imageErrorKey("unsupported_format: gif")).toBe(
      "image.error.unsupported_format",
    );
    expect(imageErrorKey("too_large: 1")).toBe("image.error.too_large");
    expect(imageErrorKey("decode: x")).toBe("image.error.decode");
    expect(imageErrorKey("thumbnail: x")).toBe("image.error.thumbnail");
  });

  it("falls back to a generic message for an unknown or malformed error", () => {
    expect(imageErrorKey("brand_new: x")).toBe("image.error.unknown");
    expect(imageErrorKey("garbage")).toBe("image.error.unknown");
    expect(imageErrorKey("toString: x")).toBe("image.error.unknown");
  });

  it("never exposes the backend message", () => {
    const shown = en[imageErrorKey("decode: C:\\secret\\file.jpg is broken")];
    expect(shown).not.toContain("secret");
  });

  it("has every code the README documents, and a message for each", () => {
    const readme = readFileSync(
      new URL("../../README.md", import.meta.url),
      "utf8",
    );
    const start = readme.indexOf("### Image error codes");
    expect(start).toBeGreaterThan(-1);
    const end = readme.indexOf("\n##", start + 5);
    const documented = [
      ...readme.slice(start, end).matchAll(/^\| `([a-z_]+)`/gm),
    ].map((match) => match[1]);
    expect(documented.sort()).toEqual(Object.keys(IMAGE_ERROR_KEYS).sort());
  });
});

describe("scanWarningKey", () => {
  it("maps each warning code to its message", () => {
    expect(scanWarningKey({ code: "input_missing" })).toBe(
      "scan.warning.input_missing",
    );
    expect(scanWarningKey({ code: "input_not_a_directory" })).toBe(
      "scan.warning.input_not_a_directory",
    );
    expect(scanWarningKey({ code: "unreadable" })).toBe(
      "scan.warning.unreadable",
    );
    expect(scanWarningKey({ code: "non_unicode_path" })).toBe(
      "scan.warning.non_unicode_path",
    );
  });

  it("falls back to a generic message for a code it does not know", () => {
    expect(scanWarningKey({ code: "something_new" })).toBe(
      "scan.warning.unknown",
    );
    expect(scanWarningKey({ code: "toString" })).toBe("scan.warning.unknown");
  });
});

describe("message catalogue", () => {
  it("has a plain message for every key the mappings use", () => {
    const keys = [
      ...Object.values(IMAGE_ERROR_KEYS),
      ...Object.values(SCAN_WARNING_KEYS),
      "image.error.unknown",
      "scan.warning.unknown",
    ];
    for (const key of keys) {
      expect(en, key).toHaveProperty([key]);
      expect(typeof en[key as keyof typeof en], key).toBe("string");
    }
  });

  it("gives every plural message of the library an `other` form with the {count} placeholder", () => {
    for (const [key, message] of Object.entries(en)) {
      if (
        typeof message === "string" ||
        !/^(library|scan|grid|image)\./.test(key)
      ) {
        continue;
      }
      for (const form of Object.values(message)) {
        expect(form, key).toContain("{count}");
      }
      expect(message.other, key).toBeTruthy();
    }
  });

  it("has the keys of the library screen", () => {
    for (const key of [
      "library.title",
      "library.count",
      "library.sort.path",
      "library.sort.dateTaken",
      "scan.running.scanning",
      "scan.running.indexing",
      "scan.cancel",
      "scan.again",
      "scan.failed",
      "scan.summary.found",
      "scan.warnings",
      "grid.label",
      "image.unreadable",
    ]) {
      expect(en, key).toHaveProperty([key]);
    }
  });
});

describe("fileName", () => {
  it("takes the last part of a path", () => {
    expect(fileName("C:\\photos\\2024\\IMG_0001.jpg")).toBe("IMG_0001.jpg");
    expect(fileName("/home/me/a.png")).toBe("a.png");
    expect(fileName("plain.jpg")).toBe("plain.jpg");
    expect(fileName("C:\\photos\\")).toBe("C:\\photos\\");
  });
});

describe("folderOf", () => {
  it("takes everything before the last separator", () => {
    expect(folderOf("C:\\photos\\2024\\IMG_0001.jpg")).toBe("C:\\photos\\2024");
    expect(folderOf("/home/me/a.png")).toBe("/home/me");
    expect(folderOf("plain.jpg")).toBe("");
  });

  it("keeps the separator of a drive root", () => {
    expect(folderOf("C:\\a.jpg")).toBe("C:\\");
  });
});

describe("previewErrorKey", () => {
  it("has a message for every code `library_preview` can fail with", () => {
    for (const code of [
      "image_not_found",
      "preview_cancelled",
      "unsupported_format",
      "too_large",
      "decode",
      "io",
      "index_database",
      "internal_error",
    ]) {
      const key = previewErrorKey({ code, message: "raw" });
      expect(en, code).toHaveProperty([key]);
      expect(key, code).not.toBe("error.generic");
    }
  });

  it("explains an i/o failure as a preview problem", () => {
    expect(previewErrorKey({ code: "io", message: "x" })).toBe(
      "preview.error.io",
    );
  });

  it("falls back to the generic message for an unknown code", () => {
    expect(previewErrorKey({ code: "brand_new", message: "x" })).toBe(
      "error.generic",
    );
  });
});

describe("clusterDisplayName", () => {
  it("is the name the user gave", () => {
    expect(clusterDisplayName({ id: 3, name: "Beach" })).toBe("Beach");
  });

  it("is the number while the cluster has no name", () => {
    expect(clusterDisplayName({ id: 3, name: null })).toBe("Cluster 3");
  });
});

describe("clusterOf", () => {
  it("is the cluster of a record, or null for an image in none and for no record", () => {
    expect(clusterOf({ clusterId: 4, clusterName: "x" })).toEqual({
      id: 4,
      name: "x",
    });
    expect(clusterOf({ clusterId: 4, clusterName: null })).toEqual({
      id: 4,
      name: null,
    });
    expect(clusterOf({ clusterId: null, clusterName: null })).toBeNull();
    expect(clusterOf(undefined)).toBeNull();
  });
});

describe("FILTER_ERROR_KEYS", () => {
  it("gives every way a filter field can be wrong a message of the catalogue", () => {
    const codes = Object.keys(FILTER_ERROR_KEYS);
    expect(codes).toEqual([
      "date",
      "dateIncomplete",
      "dateOrder",
      "size",
      "sizeOrder",
      "nameTooLong",
      "nameControl",
      "tooManyExtensions",
    ]);
    for (const key of Object.values(FILTER_ERROR_KEYS)) {
      expect(en[key]).toEqual(expect.any(String));
    }
  });
});
