import path from "path";
import { writeFileSync } from "fs";
import prettier from "prettier";
import cs from "../src/messages/cs";
import en from "../src/messages/en";
import es from "../src/messages/es";
import pl from "../src/messages/pl";
import ru from "../src/messages/ru";
import tr from "../src/messages/tr";
import type { PartialMessages } from "../src/messages/en";

type MessageTree = Record<string, unknown>;

const localeMessages: Record<string, PartialMessages> = { cs, es, pl, ru, tr };

/* Arrays are leaf values, so an array-valued key is copied whole instead of per index. */
function getAllKeys(obj: MessageTree, prefix = ""): string[] {
    const keys: string[] = [];
    for (const key in obj) {
        const value = obj[key];
        const newKey = prefix ? `${prefix}.${key}` : key;
        if (typeof value === "object" && value !== null && !Array.isArray(value)) {
            keys.push(...getAllKeys(value as MessageTree, newKey));
        } else {
            keys.push(newKey);
        }
    }
    return keys;
}

function getValueByPath(obj: MessageTree, keyPath: string): unknown {
    return keyPath.split(".").reduce<unknown>((acc, part) => {
        if (typeof acc === "object" && acc !== null && !Array.isArray(acc)) {
            return (acc as MessageTree)[part];
        }
        return undefined;
    }, obj);
}

function setValueByPath(obj: MessageTree, keyPath: string, value: unknown): void {
    const parts = keyPath.split(".");
    const last = parts.pop()!;
    const target = parts.reduce((acc, part) => {
        if (!(part in acc)) acc[part] = {};
        return acc[part] as MessageTree;
    }, obj);
    target[last] = value;
}

function removeKeyByPath(obj: MessageTree, keyPath: string): void {
    const parts = keyPath.split(".");
    const last = parts.pop()!;

    const target = parts.reduce<unknown>((acc, part) => (acc ? (acc as MessageTree)[part] : undefined), obj);
    if (!target || typeof target !== "object") return;

    delete (target as MessageTree)[last];

    for (let i = parts.length - 1; i >= 0; i--) {
        const parent = parts.slice(0, i + 1).reduce<unknown>((acc, part) => (acc ? (acc as MessageTree)[part] : undefined), obj);
        if (parent && typeof parent === "object" && Object.keys(parent).length === 0) {
            const parentTarget =
                i === 0
                    ? obj
                    : (parts
                          .slice(0, i)
                          .reduce<unknown>((acc, part) => (acc ? (acc as MessageTree)[part] : undefined), obj) as MessageTree);
            delete parentTarget[parts[i]];
        } else {
            break;
        }
    }
}

/* Serializes to plain JSON in a TS module skeleton, then runs prettier with the
   repo's config so the file matches the formatting checks exactly. */
async function formatModule(messages: MessageTree, filePath: string): Promise<string> {
    const body = JSON.stringify(messages, null, 4);
    const code = `import type { PartialMessages } from "./en";\n\nconst messages: PartialMessages = ${body};\n\nexport default messages;\n`;
    const config = (await prettier.resolveConfig(filePath)) ?? {};
    return prettier.format(code, { ...config, parser: "typescript" });
}

async function syncTranslations(): Promise<void> {
    const enKeys = getAllKeys(en);

    for (const [lang, messages] of Object.entries(localeMessages)) {
        const filePath = path.join(process.cwd(), "src/messages", `${lang}.ts`);
        const target = structuredClone(messages) as MessageTree;
        const targetKeys = getAllKeys(target);
        const missingKeys = enKeys.filter((key) => !targetKeys.includes(key));
        const extraKeys = targetKeys.filter((key) => !enKeys.includes(key));

        console.log(`\n${lang.toUpperCase()}:`);
        console.log(`  Missing keys: ${missingKeys.length}`);
        console.log(`  Extra keys: ${extraKeys.length}`);

        if (missingKeys.length === 0 && extraKeys.length === 0) {
            console.log("  No changes");
            continue;
        }

        for (const key of missingKeys) {
            const value = getValueByPath(en, key);
            if (value !== undefined) setValueByPath(target, key, value);
        }
        for (const key of extraKeys) removeKeyByPath(target, key);

        writeFileSync(filePath, await formatModule(target, filePath));
        console.log(`  Filled ${missingKeys.length} with English, removed ${extraKeys.length} extra`);
    }

    console.log("\nTranslation sync complete.");
}

syncTranslations().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
