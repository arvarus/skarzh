import type {
  Catalogue,
  PartialCatalogue,
  PluralKey,
  SimpleKey,
} from "./catalogue";
import type { Message, MessageParams } from "./types";

/** Date and time options shared by every date shown in the application. */
const DATE_TIME_FORMAT: Intl.DateTimeFormatOptions = {
  dateStyle: "medium",
  timeStyle: "short",
};

export interface Translator {
  /** Reads a plain message and substitutes its `{name}` placeholders. */
  t(locale: string, key: SimpleKey, params?: MessageParams): string;
  /** Reads the plural form of a message that fits `count` (also available as `{count}`). */
  tn(
    locale: string,
    key: PluralKey,
    count: number,
    params?: MessageParams,
  ): string;
  /** Formats a date (Date, timestamp or RFC 3339 string) for the locale. */
  formatDateTime(
    locale: string,
    value: Date | number | string,
    timeZone?: string,
  ): string;
}

/**
 * Builds the translation functions over a set of catalogues. `fallback` is the complete reference
 * catalogue (English): it is used for every message a locale does not translate, and for an
 * unknown locale.
 */
export function createTranslator(
  fallback: Catalogue,
  catalogues: Record<string, PartialCatalogue>,
): Translator {
  const lookup = (locale: string, key: keyof Catalogue): Message =>
    catalogues[locale]?.[key] ?? fallback[key];

  const intlLocale = (locale: string): string =>
    locale in catalogues ? locale : "en";

  return {
    t(locale, key, params) {
      return interpolate(
        pickForm(lookup(locale, key), "other"),
        params,
        intlLocale(locale),
      );
    },
    tn(locale, key, count, params) {
      const forms = intlLocale(locale);
      const category = new Intl.PluralRules(forms).select(count);
      return interpolate(
        pickForm(lookup(locale, key), category),
        { ...params, count },
        forms,
      );
    },
    formatDateTime(locale, value, timeZone) {
      const date = value instanceof Date ? value : new Date(value);
      if (Number.isNaN(date.getTime())) return String(value);
      return new Intl.DateTimeFormat(intlLocale(locale), {
        ...DATE_TIME_FORMAT,
        timeZone,
      }).format(date);
    },
  };
}

/** Picks the form of a message: the plural category when present, else `other`. */
function pickForm(message: Message, category: Intl.LDMLPluralRule): string {
  if (typeof message === "string") return message;
  return message[category] ?? message.other;
}

/**
 * Replaces `{name}` by the matching parameter (numbers are formatted for the locale). A
 * placeholder without a parameter is left untouched.
 */
export function interpolate(
  text: string,
  params: MessageParams | undefined,
  locale = "en",
): string {
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (placeholder, name: string) => {
    if (!Object.hasOwn(params, name)) return placeholder;
    const value = params[name];
    return typeof value === "number"
      ? new Intl.NumberFormat(locale).format(value)
      : value;
  });
}
