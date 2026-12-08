import path from "path";
import fs from "fs/promises";
import { createHmac } from "crypto";
import { GameMode } from "@/lib/game/config";
import { env } from "@/lib/infra/env";
import redisClient from "@/lib/infra/redis";
import { getMediaMimeType, MediaUnavailableError } from "@/lib/media/media-format";

const MEDIA_TOKEN_TTL_SECONDS = 604_800;

export type MediaKind = "audio" | "backgrounds" | "skins";

const MEDIA_CATEGORIES: Partial<Record<GameMode, MediaKind>> = {
    [GameMode.Background]: "backgrounds",
    [GameMode.Audio]: "audio",
    [GameMode.Skin]: "skins",
};

export const MEDIA_URL_PREFIX = "/mapsets";

// Opaque and stable so media URLs do not expose the mapset or skin id.
export function mediaFilename(kind: MediaKind, id: number, extension: string): string {
    const token = createHmac("sha256", env.AUTH_SECRET).update(`${kind}:${id}`).digest("base64url").slice(0, 22);
    return `${token}${extension}`;
}

export function mediaFilePath(gameMode: GameMode, filename: string): string {
    const category = MEDIA_CATEGORIES[gameMode];
    if (!category || !filename || filename.includes("\\") || filename.includes("\0") || path.basename(filename) !== filename) {
        throw new MediaUnavailableError();
    }
    getMediaMimeType(gameMode, filename);
    return path.join(process.cwd(), "mapsets", category, filename);
}

export async function getMediaUrl(gameMode: GameMode, filename: string | null, scope: string): Promise<string> {
    const category = MEDIA_CATEGORIES[gameMode];
    if (!category || !filename) throw new MediaUnavailableError();

    try {
        const filePath = mediaFilePath(gameMode, filename);
        const stats = await fs.stat(filePath);
        if (!stats.isFile()) throw new MediaUnavailableError();

        // Per-session tokens keep recorded links from matching across sessions.
        const token = createHmac("sha256", env.AUTH_SECRET).update(`${scope}:${filename}`).digest("base64url").slice(0, 22);
        await redisClient.set(`media:${token}`, filename, { EX: MEDIA_TOKEN_TTL_SECONDS });
        return `${MEDIA_URL_PREFIX}/${category}/${token}`;
    } catch (error) {
        console.error(`Failed to resolve media URL for ${gameMode} with filename ${filename}:`, error);
        throw new MediaUnavailableError();
    }
}
