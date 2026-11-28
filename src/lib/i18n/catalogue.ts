import type { en } from "./locales/en";
import type { PluralMessage } from "./types";

type English = typeof en;

/** Every message key; the `en` catalogue is the source of truth. */
export type MessageKey = keyof English;

/** Keys of the messages that have plural forms (read them with `tn`). */
export type PluralKey = {
  [K in MessageKey]: English[K] extends string ? never : K;
}[MessageKey];

/** Keys of the plain messages (read them with `t`). */
export type SimpleKey = Exclude<MessageKey, PluralKey>;

/** Shape of a complete catalogue: the English one, or any other language once finished. */
export type Catalogue = {
  [K in MessageKey]: English[K] extends string ? string : PluralMessage;
};

/** A catalogue of another language: it may leave messages out, English is used for those. */
export type PartialCatalogue = Partial<Catalogue>;
