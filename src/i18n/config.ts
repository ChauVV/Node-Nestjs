// Dùng chung cho server, client và proxy -> không import gì phía server ở đây.
export const locales = ["vi", "en"] as const;
export type Locale = (typeof locales)[number];
export const defaultLocale: Locale = "vi";

export const hasLocale = (value: string): value is Locale => (locales as readonly string[]).includes(value);
