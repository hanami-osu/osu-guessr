import fs from "fs";
import { createHash } from "crypto";
import { Readable } from "stream";
import { GameMode } from "@/lib/game/config";
import redisClient from "@/lib/infra/redis";
import { mediaFilePath } from "@/lib/media/media-data";
import { getMediaMimeType, MediaUnavailableError } from "@/lib/media/media-format";

export const dynamic = "force-dynamic";

const CATEGORY_MODES: Record<string, GameMode> = {
    backgrounds: GameMode.Background,
    audio: GameMode.Audio,
    skins: GameMode.Skin,
};

const CACHE_CONTROL = "public, max-age=604800, stale-while-revalidate=2592000";

type RouteContext = { params: Promise<{ category: string; token: string }> };

export async function GET(request: Request, context: RouteContext): Promise<Response> {
    return serveMedia(request, context, true);
}

export async function HEAD(request: Request, context: RouteContext): Promise<Response> {
    return serveMedia(request, context, false);
}

async function serveMedia(request: Request, context: RouteContext, withBody: boolean): Promise<Response> {
    const { category, token } = await context.params;
    const gameMode = CATEGORY_MODES[category];
    if (!gameMode) return notFound();

    const filename = await redisClient.get(`media:${token}`);
    if (!filename) return notFound();

    let filePath: string;
    try {
        filePath = mediaFilePath(gameMode, filename);
    } catch (error) {
        if (error instanceof MediaUnavailableError) return notFound();
        throw error;
    }

    let stats: fs.Stats;
    try {
        stats = await fs.promises.stat(filePath);
        if (!stats.isFile()) return notFound();
    } catch {
        return notFound();
    }

    // Hashing hides the raw size and mtime, which stay stable across sessions.
    const etag = `W/"${createHash("sha256").update(`${stats.size}:${stats.mtimeMs}:${token}`).digest("base64url").slice(0, 22)}"`;
    const headers: Record<string, string> = {
        "Content-Type": getMediaMimeType(gameMode, filename),
        "Cache-Control": CACHE_CONTROL,
        ETag: etag,
        "Accept-Ranges": "bytes",
    };

    if (request.headers.get("if-none-match") === headers.ETag) {
        return new Response(null, { status: 304, headers });
    }

    const range = parseRange(request.headers.get("range"), stats.size);
    if (range === "unsatisfiable") {
        return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${stats.size}` } });
    }

    if (range) {
        headers["Content-Range"] = `bytes ${range.start}-${range.end}/${stats.size}`;
        headers["Content-Length"] = String(range.end - range.start + 1);
        if (!withBody) return new Response(null, { status: 206, headers });
        const stream = fs.createReadStream(filePath, { start: range.start, end: range.end });
        return new Response(Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>, { status: 206, headers });
    }

    headers["Content-Length"] = String(stats.size);
    if (!withBody) return new Response(null, { status: 200, headers });
    return new Response(Readable.toWeb(fs.createReadStream(filePath)) as unknown as ReadableStream<Uint8Array>, { status: 200, headers });
}

type ByteRange = { start: number; end: number };

// Ranges the handler ignores, such as multiple ranges, return null so the whole file is served.
function parseRange(header: string | null, size: number): ByteRange | "unsatisfiable" | null {
    if (!header) return null;
    const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
    if (!match) return null;
    const [, rawStart, rawEnd] = match;
    if (!rawStart && !rawEnd) return null;

    if (!rawStart) {
        const suffix = Number(rawEnd);
        if (suffix === 0) return "unsatisfiable";
        return { start: Math.max(size - suffix, 0), end: size - 1 };
    }

    const start = Number(rawStart);
    if (start >= size) return "unsatisfiable";
    const end = rawEnd ? Math.min(Number(rawEnd), size - 1) : size - 1;
    if (start > end) return "unsatisfiable";
    return { start, end };
}

function notFound(): Response {
    return new Response(null, { status: 404 });
}
