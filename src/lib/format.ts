import { getLocale } from "#lib/i18n/index.ts";

const UNITS = ["byte", "kilobyte", "megabyte", "gigabyte", "terabyte"] as const;

/**
 * A file size for people: 1024-based steps (like Windows Explorer), one decimal from the
 * kilobytes up, in the unit names and number format of the current language (`1.5 MB`).
 */
export function formatBytes(bytes: number): string {
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  return new Intl.NumberFormat(getLocale(), {
    style: "unit",
    unit: UNITS[unit],
    unitDisplay: "short",
    maximumFractionDigits: unit === 0 ? 0 : 1,
  }).format(value);
}

/** An exact number of bytes with its unit and digit grouping (`12,345 bytes`). */
export function formatExactBytes(bytes: number): string {
  return new Intl.NumberFormat(getLocale(), {
    style: "unit",
    unit: "byte",
    unitDisplay: "long",
    maximumFractionDigits: 0,
  }).format(bytes);
}
