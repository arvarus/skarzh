/** Plural forms of a message, keyed by the `Intl.PluralRules` categories. `other` is required. */
export type PluralMessage = { other: string } & Partial<
  Record<Exclude<Intl.LDMLPluralRule, "other">, string>
>;

/** A catalogue entry: a plain string, or the plural forms of a string. */
export type Message = string | PluralMessage;

/** Values substituted for the `{name}` placeholders of a message. */
export type MessageParams = Record<string, string | number>;
