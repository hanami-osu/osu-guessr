import { describe, expect, test } from "bun:test";
import { detectAudioExtension } from "@/lib/media/importer-validation";
import { parseSkinApiResponse } from "@/lib/media/skin-import";

const validSkinResponse = {
    status: "success",
    message: {
        _nsfw: false,
        id: 42,
        name: "Example Skin",
        gamemodes: [0],
        screenshots: [
            {
                category: 6,
                gamemode: 0,
                large: "https://example.com/large.png",
                medium: "https://example.com/medium.png",
                small: "https://example.com/small.png",
            },
        ],
        link_to_skin: "https://example.com/skin.osk",
    },
} as const;

describe("importer file validation", () => {
    test("detects the audio container from content instead of trusting the file name", () => {
        expect(detectAudioExtension(new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00]))).toBe(".ogg");
        expect(detectAudioExtension(new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]))).toBe(".mp3");
        expect(detectAudioExtension(new Uint8Array([0xff, 0xfb, 0x90, 0x64]))).toBe(".mp3");
        expect(detectAudioExtension(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45]))).toBe(null);
        expect(detectAudioExtension(new Uint8Array())).toBe(null);
    });

    test("validates skin API data and rejects NSFW or malformed metadata", () => {
        expect(parseSkinApiResponse(validSkinResponse, 42).name).toBe("Example Skin");
        expect(() => parseSkinApiResponse({ ...validSkinResponse, message: { ...validSkinResponse.message, _nsfw: true } }, 42)).toThrow(
            "NSFW skins are not allowed",
        );
        expect(() =>
            parseSkinApiResponse({ ...validSkinResponse, message: { ...validSkinResponse.message, screenshots: [] } }, 42),
        ).toThrow();
        expect(() => parseSkinApiResponse(validSkinResponse, 7)).toThrow("unexpected skin ID");
    });
});
