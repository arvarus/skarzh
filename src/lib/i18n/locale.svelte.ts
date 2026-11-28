import type { MessageParams } from "./types";
import type { PluralKey, SimpleKey } from "./catalogue";
import { catalogues, DEFAULT_LOCALE, type Locale } from "./locales";
import { en } from "./locales/en";
import { createTranslator } from "./translate";

const translator = createTranslator(en, catalogues);

/** The language of the interface. Reading it in a component makes the text reactive. */
class LocaleState {
  current = $state<Locale>(DEFAULT_LOCALE);
}

const state = new LocaleState();

export function getLocale(): Locale {
  return state.current;
}

export function setLocale(locale: Locale): void {
  state.current = locale;
}

/** Languages the interface is available in. */
export function availableLocales(): Locale[] {
  return Object.keys(catalogues) as Locale[];
}

/** Translates a plain message into the current language. */
export function t(key: SimpleKey, params?: MessageParams): string {
  return translator.t(state.current, key, params);
}

/** Translates a message with plural forms for `count`; `{count}` is available in the text. */
export function tn(
  key: PluralKey,
  count: number,
  params?: MessageParams,
): string {
  return translator.tn(state.current, key, count, params);
}

/** Formats a date and time in the current language, in the local time zone. */
export function formatDateTime(value: Date | number | string): string {
  return translator.formatDateTime(state.current, value);
}
