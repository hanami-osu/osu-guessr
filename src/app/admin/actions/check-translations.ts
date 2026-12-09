/* eslint-disable  @typescript-eslint/no-explicit-any */
"use server";

import cs from "@/messages/cs";
import en from "@/messages/en";
import es from "@/messages/es";
import pl from "@/messages/pl";
import ru from "@/messages/ru";
import tr from "@/messages/tr";
import type { PartialMessages } from "@/messages/en";
import { isLocale } from "@/i18n/locales";
import { requireAdmin } from "@/actions/require-admin";

const localeMessages: Record<string, PartialMessages> = { cs, es, pl, ru, tr };

function getAllKeys(obj: any, prefix: string = ""): string[] {
    let keys: string[] = [];
    for (const key in obj) {
        const newPrefix = prefix ? `${prefix}.${key}` : key;
        if (typeof obj[key] === "object" && obj[key] !== null) {
            keys = [...keys, ...getAllKeys(obj[key], newPrefix)];
        } else {
            keys.push(newPrefix);
        }
    }
    return keys;
}

function findExtraKeys(enKeys: string[], targetKeys: string[]): string[] {
    return targetKeys.filter((key) => !enKeys.includes(key));
}

function findMissingKeys(enKeys: string[], targetKeys: string[]): string[] {
    return enKeys.filter((key) => !targetKeys.includes(key));
}

function requireLocale(languageCode: string) {
    if (!isLocale(languageCode) || languageCode === "en") {
        throw new Error("Invalid language code");
    }
    return languageCode;
}

export async function getAllLanguages() {
    await requireAdmin();
    return Object.keys(localeMessages);
}

/* Read-only report. Fixes run locally with `bun scripts/sync-translations`,
   because deployed builds bundle the messages and don't ship src/messages. */
export async function checkTranslation(languageCode: string) {
    try {
        await requireAdmin();
        requireLocale(languageCode);

        const enKeys = getAllKeys(en);
        const targetKeys = getAllKeys(localeMessages[languageCode]);

        const missingKeys = findMissingKeys(enKeys, targetKeys);
        const extraKeys = findExtraKeys(enKeys, targetKeys);

        return {
            success: true,
            missingKeys,
            extraKeys,
            totalKeys: enKeys.length,
            completedKeys: enKeys.length - missingKeys.length,
            languageCode,
        };
    } catch (error) {
        return {
            success: false,
            error: error instanceof Error ? error.message : "Unknown error occurred",
            languageCode,
        };
    }
}
