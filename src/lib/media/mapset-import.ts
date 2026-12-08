import { isUniqueConstraintError, isWriteConflictError } from "@/lib/database/errors";
import { prisma } from "@/lib/database/prisma";
import fs from "fs/promises";
import path from "path";
import sharp from "sharp";
import { env } from "@/lib/infra/env";
import { detectAudioExtension } from "@/lib/media/importer-validation";
import { mediaFilename } from "@/lib/media/media-data";

export const MAPSET_DIRECTORIES = {
    audio: path.join(process.cwd(), "mapsets", "audio"),
    backgrounds: path.join(process.cwd(), "mapsets", "backgrounds"),
} as const;

const OSU_API_KEY = env.OSU_API_KEY;
const OSU_PREVIEW_BASE_URL = "https://b.ppy.sh/preview";
const OSU_COVERS_BASE_URL = "https://assets.ppy.sh/beatmaps";
const OSU_API_BASE_URL = "https://osu.ppy.sh/api/get_beatmaps";

export interface ImportMapsetResult {
    success: boolean;
    note?: "already_exists";
    error?: string;
}

interface BeatmapData {
    title: string;
    artist: string;
    creator: string;
    rankedAt: Date | null;
    starRatingMin: number | null;
    starRatingMax: number | null;
}

interface OsuApiResponse {
    title: string;
    artist: string;
    creator: string;
    approved_date?: string | null;
    difficultyrating?: string | null;
}

export function resolveMediaPath(baseDirectory: string, filename: string): string {
    if (!filename || filename.includes("\0") || filename.includes("\\") || path.basename(filename) !== filename) {
        throw new Error("Invalid filename");
    }

    const baseDir = path.resolve(baseDirectory);
    const resolved = path.resolve(baseDir, filename);

    if (!resolved.startsWith(baseDir + path.sep)) {
        throw new Error("Invalid filename");
    }

    return resolved;
}

async function ensureDirectories(): Promise<void> {
    const directories = Object.values(MAPSET_DIRECTORIES);
    await Promise.all(directories.map((dir) => fs.mkdir(dir, { recursive: true })));
}

async function getBeatmapData(mapsetId: number): Promise<BeatmapData | null> {
    if (!OSU_API_KEY) {
        throw new Error("OSU_API_KEY environment variable is not set");
    }

    try {
        const url = `${OSU_API_BASE_URL}?k=${OSU_API_KEY}&s=${mapsetId}`;
        const response = await fetch(url);

        if (!response.ok) {
            throw new Error(`API request failed: ${response.status}`);
        }

        const data = (await response.json()) as OsuApiResponse[];

        if (!data || data.length === 0) {
            return null;
        }

        const starRatings = data.map((beatmap) => Number(beatmap.difficultyrating)).filter(Number.isFinite);

        return {
            title: data[0].title,
            artist: data[0].artist,
            creator: data[0].creator,
            rankedAt: data[0].approved_date ? new Date(data[0].approved_date) : null,
            starRatingMin: starRatings.length > 0 ? Math.min(...starRatings) : null,
            starRatingMax: starRatings.length > 0 ? Math.max(...starRatings) : null,
        };
    } catch (error) {
        console.error(`Failed to fetch beatmap data for ${mapsetId}:`, error);
        return null;
    }
}

export async function downloadPreviewAudio(mapsetId: number): Promise<string> {
    const response = await fetch(`${OSU_PREVIEW_BASE_URL}/${mapsetId}.mp3`, { signal: AbortSignal.timeout(30_000) });

    if (!response.ok) {
        throw response.status === 404
            ? new Error(`No preview audio is available for mapset ${mapsetId}`)
            : new Error(`Preview download failed with status ${response.status}`);
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    const extension = detectAudioExtension(buffer);
    if (!extension) {
        throw new Error(`Preview audio for mapset ${mapsetId} is not valid OGG or MP3 audio`);
    }

    const audioFilename = mediaFilename("audio", mapsetId, extension);
    await fs.writeFile(path.join(MAPSET_DIRECTORIES.audio, audioFilename), buffer);

    return audioFilename;
}

async function extractBackground(mapsetId: number): Promise<string | null> {
    try {
        const imageFilename = mediaFilename("backgrounds", mapsetId, ".webp");
        const destPath = path.join(MAPSET_DIRECTORIES.backgrounds, imageFilename);

        const imageUrl = `${OSU_COVERS_BASE_URL}/${mapsetId}/covers/fullsize.jpg`;
        const response = await fetch(imageUrl);

        if (!response.ok) {
            throw new Error(`Failed to download image: ${response.status}`);
        }

        const buffer = Buffer.from(await response.arrayBuffer());

        await sharp(buffer)
            .resize({
                width: 1920,
                height: 1080,
                fit: "inside",
                withoutEnlargement: true,
            })
            .webp({ quality: 80 })
            .toFile(destPath);

        return imageFilename;
    } catch (error) {
        console.error(`Error downloading background for mapset ${mapsetId}:`, error);
        return null;
    }
}

async function saveMapsetToDatabase(
    mapsetId: number,
    beatmapData: BeatmapData,
    imageFilename: string,
    audioFilename: string,
): Promise<void> {
    const metadata = {
        title: beatmapData.title,
        artist: beatmapData.artist,
        mapper: beatmapData.creator,
        rankedAt: beatmapData.rankedAt,
        starRatingMin: beatmapData.starRatingMin,
        starRatingMax: beatmapData.starRatingMax,
    };
    const media = { imageFilename, audioFilename };
    const where = { mapsetId };
    const save = () =>
        prisma.$transaction([
            prisma.mapsetData.upsert({ where, create: { mapsetId, ...metadata }, update: metadata }),
            prisma.mapsetTag.upsert({ where, create: { mapsetId, ...media }, update: media }),
        ]);
    try {
        await save();
    } catch (error) {
        if (!isUniqueConstraintError(error) && !isWriteConflictError(error)) throw error;
        await save();
    }
}

async function mapsetExists(mapsetId: number): Promise<boolean> {
    const row = await prisma.mapsetTag.findFirst({
        where: { mapsetId, data: { mapsetId } },
        select: { imageFilename: true, audioFilename: true },
    });
    if (!row?.imageFilename || !row.audioFilename) return false;

    try {
        const [image, audio] = await Promise.all([
            fs.stat(resolveMediaPath(MAPSET_DIRECTORIES.backgrounds, row.imageFilename)).catch(() => null),
            fs.stat(resolveMediaPath(MAPSET_DIRECTORIES.audio, row.audioFilename)).catch(() => null),
        ]);
        return Boolean(image?.isFile() && audio?.isFile());
    } catch {
        return false;
    }
}

async function removeMapsetFromDatabase(mapsetId: number): Promise<void> {
    await prisma.$transaction([
        prisma.mapsetTag.deleteMany({ where: { mapsetId } }),
        prisma.mapsetData.deleteMany({ where: { mapsetId } }),
    ]);
}

export async function importMapset(mapsetId: number): Promise<ImportMapsetResult> {
    let audioFilename: string | null = null;
    let imageFilename: string | null = null;
    let saved = false;

    try {
        const existing = await mapsetExists(mapsetId);
        if (existing) {
            saved = true;
            return { success: true, note: "already_exists" };
        }

        await ensureDirectories();

        const beatmapData = await getBeatmapData(mapsetId);
        if (!beatmapData) {
            throw new Error("Could not fetch beatmap data from osu! API");
        }

        [audioFilename, imageFilename] = await Promise.all([downloadPreviewAudio(mapsetId), extractBackground(mapsetId)]);

        if (!audioFilename) {
            throw new Error("Failed to process audio file");
        }

        if (!imageFilename) {
            throw new Error("Failed to download background image");
        }

        await saveMapsetToDatabase(mapsetId, beatmapData, imageFilename, audioFilename);
        saved = true;
        return { success: true };
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error";
        console.error(`Error adding mapset ${mapsetId}:`, errorMessage);
        return { success: false, error: errorMessage };
    } finally {
        if (!saved) {
            await Promise.all([
                audioFilename ? fs.unlink(path.join(MAPSET_DIRECTORIES.audio, audioFilename)).catch(() => {}) : Promise.resolve(),
                imageFilename ? fs.unlink(path.join(MAPSET_DIRECTORIES.backgrounds, imageFilename)).catch(() => {}) : Promise.resolve(),
            ]);
        }
    }
}

export function parseMapsetIds(fileContent: string): number[] {
    return [
        ...new Set(
            fileContent
                .split("\n")
                .map((line) => line.match(/beatmapsets\/(\d+)/)?.[1])
                .filter((id): id is string => id !== undefined)
                .map(Number),
        ),
    ];
}

export async function deleteMapset(mapsetId: number): Promise<void> {
    try {
        const files = await prisma.mapsetTag.findUnique({ where: { mapsetId } });
        const { imageFilename: image_filename, audioFilename: audio_filename } = files ?? {};
        const imagePath = image_filename ? resolveMediaPath(MAPSET_DIRECTORIES.backgrounds, image_filename) : null;
        const audioPath = audio_filename ? resolveMediaPath(MAPSET_DIRECTORIES.audio, audio_filename) : null;

        await removeMapsetFromDatabase(mapsetId);

        await Promise.all([
            imagePath ? fs.unlink(imagePath).catch(() => console.warn(`Background file ${image_filename} not found`)) : Promise.resolve(),
            audioPath ? fs.unlink(audioPath).catch(() => console.warn(`Audio file ${audio_filename} not found`)) : Promise.resolve(),
        ]);

        console.log(`Removed mapset ${mapsetId}`);
    } catch (error) {
        console.error(`Error removing mapset ${mapsetId}:`, error);
        throw error;
    }
}

export async function deleteAllMapsets(): Promise<number> {
    try {
        const tags = await prisma.mapsetTag.findMany({ select: { imageFilename: true, audioFilename: true } });
        if (tags.length === 0) return 0;

        const paths = tags.flatMap(({ imageFilename, audioFilename }) => [
            imageFilename ? resolveMediaPath(MAPSET_DIRECTORIES.backgrounds, imageFilename) : null,
            audioFilename ? resolveMediaPath(MAPSET_DIRECTORIES.audio, audioFilename) : null,
        ]);

        await prisma.$transaction([prisma.mapsetTag.deleteMany({}), prisma.mapsetData.deleteMany({})]);

        await Promise.all(
            paths.map((filePath) =>
                filePath ? fs.unlink(filePath).catch(() => console.warn(`File ${filePath} not found`)) : Promise.resolve(),
            ),
        );

        console.log(`Removed ${tags.length} mapsets`);
        return tags.length;
    } catch (error) {
        console.error("Error removing all mapsets:", error);
        throw error;
    }
}
