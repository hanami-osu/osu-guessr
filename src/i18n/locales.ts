export const languages = {
    en: "English",
    tr: "Türkçe",
    cs: "Čeština",
    es: "Español",
    pl: "Polski",
    ru: "Русский",
} as const;

export type Locale = keyof typeof languages;

export const defaultLocale: Locale = "en";

export function isLocale(value: unknown): value is Locale {
    return typeof value === "string" && Object.hasOwn(languages, value);
}
