import { env } from "@/lib/infra/env";
import { prisma } from "@/lib/database/prisma";
import { type MapsetTag, Prisma, type Skin } from "@/generated/prisma/client";
import { GameMode } from "./config";
import type { MapsetTags, MapsetData, MapsetDataWithTags, SkinData } from "./types";

/** The tag column holding the media a mode shows. */
export function mapsetMediaColumn(gameMode: GameMode): "audioFilename" | "imageFilename" {
    return gameMode === GameMode.Audio ? "audioFilename" : "imageFilename";
}

/** A random mapset with media for the mode, other than `excludedIds`. */
export async function pickRandomMapset(gameMode: GameMode, excludedIds: number[]): Promise<MapsetDataWithTags | null> {
    const column = mapsetMediaColumn(gameMode);
    const tags = await prisma.$transaction(
        async (tx) => {
            const filter: Prisma.MapsetTagWhereInput = {
                [column]: { not: "" },
                mapsetId: { notIn: excludedIds.length ? excludedIds : [0] },
            };
            const count = await tx.mapsetTag.count({ where: filter });
            if (!count) return null;
            return tx.mapsetTag.findFirst({ where: filter, orderBy: { mapsetId: "asc" }, skip: Math.floor(Math.random() * count) });
        },
        { isolationLevel: "RepeatableRead" },
    );
    return tags ? getMapsetWithTags(toMapsetTags(tags)) : null;
}

/** A random skin other than `excludedIds`. */
export async function pickRandomSkin(excludedIds: number[]): Promise<SkinData | null> {
    const where = { imageFilename: { not: "" }, id: { notIn: excludedIds } };
    const skin = await prisma.$transaction(
        async (tx) => {
            const count = await tx.skin.count({ where });
            if (!count) return null;
            return tx.skin.findFirst({ where, orderBy: { id: "asc" }, skip: Math.floor(Math.random() * count) });
        },
        { isolationLevel: "RepeatableRead" },
    );
    return skin ? toSkinData(skin) : null;
}

export function toMapsetTags(tag: MapsetTag): MapsetTags {
    return { mapset_id: tag.mapsetId, image_filename: tag.imageFilename ?? "", audio_filename: tag.audioFilename ?? "" };
}

export function toSkinData(skin: Skin): SkinData {
    return { id: skin.id, name: skin.name, image_filename: skin.imageFilename, created_at: skin.createdAt, updated_at: skin.updatedAt };
}

export async function getMapsetWithTags(tags: MapsetTags): Promise<MapsetDataWithTags | null> {
    let stored = await prisma.mapsetData.findUnique({ where: { mapsetId: tags.mapset_id } });
    if (!stored) {
        const mapset = await getMapsetById(tags.mapset_id);
        if (!mapset) return null;
        await prisma.mapsetData.createMany({
            data: [
                {
                    mapsetId: mapset.mapset_id,
                    title: mapset.title,
                    artist: mapset.artist,
                    mapper: mapset.mapper,
                    rankedAt: mapset.ranked_at,
                    starRatingMin: mapset.star_rating_min,
                    starRatingMax: mapset.star_rating_max,
                },
            ],
            skipDuplicates: true,
        });
        stored = await prisma.mapsetData.findUnique({ where: { mapsetId: mapset.mapset_id } });
        if (!stored) return { ...tags, ...mapset };
    }
    return {
        ...tags,
        mapset_id: stored.mapsetId,
        title: stored.title ?? "",
        artist: stored.artist ?? "",
        mapper: stored.mapper ?? "",
        ranked_at: stored.rankedAt,
        star_rating_min: stored.starRatingMin === null ? null : Number(stored.starRatingMin),
        star_rating_max: stored.starRatingMax === null ? null : Number(stored.starRatingMax),
    };
}

async function getMapsetById(mapsetId: number): Promise<MapsetData | null> {
    const response = await fetch(`https://osu.ppy.sh/api/get_beatmaps?k=${env.OSU_API_KEY}&s=${mapsetId}`, {
        signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;

    const data = (await response.json()) as Array<{
        beatmapset_id: string;
        title: string;
        artist: string;
        creator: string;
        approved_date?: string | null;
        difficultyrating?: string | null;
    }>;
    if (data.length === 0) return null;

    const ratings = data.map((beatmap) => Number(beatmap.difficultyrating)).filter(Number.isFinite);
    return {
        mapset_id: Number(data[0].beatmapset_id),
        title: data[0].title,
        artist: data[0].artist,
        mapper: data[0].creator,
        ranked_at: data[0].approved_date ? new Date(data[0].approved_date) : null,
        star_rating_min: ratings.length > 0 ? Math.min(...ratings) : null,
        star_rating_max: ratings.length > 0 ? Math.max(...ratings) : null,
    };
}
