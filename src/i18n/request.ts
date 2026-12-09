import { getRequestConfig } from "next-intl/server";
import { cookies } from "next/headers";
import cs from "@/messages/cs";
import en from "@/messages/en";
import es from "@/messages/es";
import pl from "@/messages/pl";
import ru from "@/messages/ru";
import tr from "@/messages/tr";
import type { PartialMessages } from "@/messages/en";
import { defaultLocale, isLocale, type Locale } from "./locales";

const localeMessages: Record<Locale, PartialMessages> = { en, tr, cs, es, pl, ru };

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/* Merges a locale's messages over the English source of truth so untranslated
   keys fall back to English instead of rendering a missing-message error. */
function withEnglishFallback(messages: object, fallback: object): object {
    const fallbackRecord = fallback as Record<string, unknown>;
    const merged: Record<string, unknown> = { ...fallbackRecord };
    for (const [key, value] of Object.entries(messages as Record<string, unknown>)) {
        const fallbackValue = fallbackRecord[key];
        merged[key] = isPlainObject(value) && isPlainObject(fallbackValue) ? withEnglishFallback(value, fallbackValue) : value;
    }
    return merged;
}

export default getRequestConfig(async () => {
    const localeCookie = (await cookies()).get("locale")?.value;
    const locale: Locale = isLocale(localeCookie) ? localeCookie : defaultLocale;

    return {
        locale,
        messages: withEnglishFallback(localeMessages[locale], en) as typeof en,
    };
});
