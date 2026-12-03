import path from "path";
import { UserFacingError } from "@/lib/errors";
import { GameMode } from "@/lib/game/config";

const MIME_TYPES: Record<string, string> = {
    ".webp": "image/webp",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".wav": "audio/wav",
};

const MODE_EXTENSIONS: Partial<Record<GameMode, Set<string>>> = {
    [GameMode.Background]: new Set([".webp", ".jpg", ".jpeg", ".png"]),
    [GameMode.Audio]: new Set([".mp3", ".ogg", ".wav"]),
    [GameMode.Skin]: new Set([".webp", ".jpg", ".jpeg", ".png"]),
};

export class MediaUnavailableError extends UserFacingError {
    constructor() {
        super("The selected media file is unavailable or invalid.");
        this.name = "MediaUnavailableError";
    }
}

export function getMediaMimeType(gameMode: GameMode, filename: string): string {
    const extension = path.extname(filename).toLowerCase();
    if (!MODE_EXTENSIONS[gameMode]?.has(extension) || !MIME_TYPES[extension]) {
        throw new MediaUnavailableError();
    }

    return MIME_TYPES[extension];
}
