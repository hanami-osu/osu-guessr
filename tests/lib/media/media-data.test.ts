import { afterAll, beforeAll, describe, expect, mock, spyOn, test } from "bun:test";
import fs from "fs/promises";
import path from "path";
import { GameMode } from "@/lib/game/config";
import { getMediaUrl, mediaFilename } from "@/lib/media/media-data";
import { MediaUnavailableError } from "@/lib/media/media-format";

const redisSetMock = mock(async () => "OK");
mock.module("@/lib/infra/redis", () => ({ default: { set: redisSetMock, get: async () => null } }));

const testFile = path.join(process.cwd(), "mapsets", "backgrounds", "media-url-test.webp");

describe("mediaFilename", () => {
    test("hides the id behind a stable opaque token", () => {
        const name = mediaFilename("backgrounds", 1056699, ".webp");
        expect(name).not.toContain("1056699");
        expect(mediaFilename("backgrounds", 1056699, ".webp")).toBe(name);
        expect(mediaFilename("audio", 1056699, ".webp")).not.toBe(name);
    });
});

describe("getMediaUrl", () => {
    beforeAll(async () => {
        await fs.writeFile(testFile, "test");
    });

    afterAll(async () => {
        await fs.rm(testFile, { force: true });
    });

    test("returns a per-session URL for an existing media file", async () => {
        const url = await getMediaUrl(GameMode.Background, "media-url-test.webp", "session-a");
        expect(url).toMatch(/^\/mapsets\/backgrounds\/[A-Za-z0-9_-]+$/);
        expect(url).not.toContain("media-url-test");
        expect(redisSetMock).toHaveBeenCalledWith(expect.stringMatching(/^media:/), "media-url-test.webp", { EX: 604_800 });
    });

    test("keeps the URL stable within a session and changes it across sessions", async () => {
        const first = await getMediaUrl(GameMode.Background, "media-url-test.webp", "session-a");
        const again = await getMediaUrl(GameMode.Background, "media-url-test.webp", "session-a");
        const other = await getMediaUrl(GameMode.Background, "media-url-test.webp", "session-b");
        expect(again).toBe(first);
        expect(other).not.toBe(first);
    });

    test("returns a controlled error when selected media is missing", async () => {
        const consoleError = spyOn(console, "error").mockImplementation(() => {});

        try {
            await expect(getMediaUrl(GameMode.Background, "missing-import-test.webp", "session-a")).rejects.toBeInstanceOf(
                MediaUnavailableError,
            );
        } finally {
            consoleError.mockRestore();
        }
    });

    test("rejects filenames that escape the media directory", async () => {
        const consoleError = spyOn(console, "error").mockImplementation(() => {});

        try {
            await expect(getMediaUrl(GameMode.Background, "../../public/main_bg.webp", "session-a")).rejects.toBeInstanceOf(
                MediaUnavailableError,
            );
        } finally {
            consoleError.mockRestore();
        }
    });
});
