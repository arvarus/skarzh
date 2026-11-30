import { describe, expect, it } from "vitest";
import { imageRecord } from "../test/records";
import { formatBytes, formatExactBytes } from "./format";
import { cameraText, imageDetails } from "./image-details";

describe("formatBytes", () => {
  it.each([
    [0, "0 byte"],
    [512, "512 byte"],
    [1024, "1 kB"],
    [1536, "1.5 kB"],
    [2_345_678, "2.2 MB"],
    [5 * 1024 ** 3, "5 GB"],
    [3 * 1024 ** 4, "3 TB"],
    [5000 * 1024 ** 4, "5,000 TB"],
  ])("%d bytes is %s", (bytes, text) => {
    expect(formatBytes(bytes)).toBe(text);
  });

  it("gives the exact number with its grouping", () => {
    expect(formatExactBytes(2_345_678)).toBe("2,345,678 bytes");
    expect(formatExactBytes(1)).toBe("1 byte");
  });
});

describe("cameraText", () => {
  it.each([
    ["Canon", "EOS R5", "Canon EOS R5"],
    ["Canon", "Canon EOS R5", "Canon EOS R5"],
    [null, "Pixel 8", "Pixel 8"],
    ["Sony", null, "Sony"],
    ["  ", "", null],
    [null, null, null],
  ])("%j and %j make %j", (make, model, text) => {
    expect(cameraText(make, model)).toBe(text);
  });
});

describe("imageDetails", () => {
  const byId = (rows: ReturnType<typeof imageDetails>) =>
    Object.fromEntries(rows.map((row) => [row.id, row]));

  it("lists what the index holds, in order", () => {
    const rows = imageDetails(imageRecord(1));
    expect(rows.map((row) => row.id)).toEqual([
      "location",
      "size",
      "dimensions",
      "format",
      "dateTaken",
      "camera",
      "orientation",
      "modified",
    ]);
    const details = byId(rows);
    expect(details.location.value).toBe("C:\\photos\\2024");
    expect(details.size.value).toBe("2.2 MB (2,345,678 bytes)");
    expect(details.dimensions.value).toBe("4000 × 3000 pixels");
    expect(details.format.value).toBe("JPEG");
    expect(details.camera.value).toBe("Canon EOS R5");
    expect(details.orientation.value).toBe("Rotated 90° clockwise");
    expect(rows.every((row) => !row.missing)).toBe(true);
  });

  it("formats the dates with the language of the interface", () => {
    const details = byId(
      imageDetails(
        imageRecord(1, {
          dateTaken: "2024-07-14T10:30:00",
          modifiedMs: Date.UTC(2023, 0, 5, 12, 0, 0),
        }),
      ),
    );
    expect(details.dateTaken.value).toBe(
      new Intl.DateTimeFormat("en", {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(new Date("2024-07-14T10:30:00")),
    );
    expect(details.modified.value).toMatch(/2023/);
  });

  it("marks what is missing instead of leaving it out", () => {
    const details = byId(
      imageDetails(
        imageRecord(1, {
          width: null,
          height: null,
          format: null,
          dateTaken: null,
          cameraMake: null,
          cameraModel: null,
          orientation: null,
          modifiedMs: 0,
        }),
      ),
    );
    for (const id of [
      "dimensions",
      "format",
      "dateTaken",
      "camera",
      "orientation",
      "modified",
    ]) {
      expect(details[id].missing, id).toBe(true);
      expect(details[id].value, id).toBe("Not available");
    }
    expect(details.size.missing).toBe(false);
    expect(details.location.missing).toBe(false);
  });

  it("describes the eight EXIF orientations and shows an unknown one as its number", () => {
    const text = (orientation: number) =>
      byId(imageDetails(imageRecord(1, { orientation }))).orientation.value;
    expect(text(1)).toBe("Normal");
    for (let value = 2; value <= 8; value++) {
      expect(text(value)).not.toBe(String(value));
    }
    expect(text(42)).toBe("42");
  });
});
