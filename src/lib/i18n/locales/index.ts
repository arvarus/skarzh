import type { PartialCatalogue } from "../catalogue";
import { en } from "./en";

/**
 * Registry of the languages. To add one, create `<code>.ts` next to `en.ts` (a
 * `PartialCatalogue`, typed so that a wrong key is a type error), then register it here.
 */
export const catalogues = { en } satisfies Record<string, PartialCatalogue>;

export type Locale = keyof typeof catalogues;

/** The reference language: complete, and used for every missing message. */
export const DEFAULT_LOCALE: Locale = "en";
