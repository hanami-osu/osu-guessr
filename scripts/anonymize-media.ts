import fs from "fs/promises";
import path from "path";
import { prisma } from "@/lib/database/prisma";
import { mediaFilename, type MediaKind } from "@/lib/media/media-data";

const MAPSETS_ROOT = path.join(process.cwd(), "mapsets");

async function renameToToken(directory: string, kind: MediaKind, id: number, oldFilename: string): Promise<string | null> {
    const next = mediaFilename(kind, id, path.extname(oldFilename));
    if (next === oldFilename) return null;

    const exists = await fs
        .stat(path.join(directory, oldFilename))
        .then(() => true)
        .catch(() => false);
    if (!exists) {
        console.warn(`Missing ${path.join(directory, oldFilename)}; keeping the current filename.`);
        return null;
    }
    await fs.rename(path.join(directory, oldFilename), path.join(directory, next));
    return next;
}

async function main(): Promise<void> {
    let renamed = 0;

    const tags = await prisma.mapsetTag.findMany();
    for (const tag of tags) {
        const updates: { imageFilename?: string; audioFilename?: string } = {};
        if (tag.imageFilename) {
            const next = await renameToToken(path.join(MAPSETS_ROOT, "backgrounds"), "backgrounds", tag.mapsetId, tag.imageFilename);
            if (next) updates.imageFilename = next;
        }
        if (tag.audioFilename) {
            const next = await renameToToken(path.join(MAPSETS_ROOT, "audio"), "audio", tag.mapsetId, tag.audioFilename);
            if (next) updates.audioFilename = next;
        }
        if (Object.keys(updates).length) {
            renamed += Object.keys(updates).length;
            await prisma.mapsetTag.update({ where: { mapsetId: tag.mapsetId }, data: updates });
        }
    }

    const skins = await prisma.skin.findMany({ where: { imageFilename: { not: "" } } });
    for (const skin of skins) {
        const next = await renameToToken(path.join(MAPSETS_ROOT, "skins"), "skins", skin.id, skin.imageFilename);
        if (!next) continue;
        renamed += 1;
        await prisma.skin.update({ where: { id: skin.id }, data: { imageFilename: next } });
    }

    console.log(`Renamed ${renamed} media files to opaque names`);
}

main()
    .catch((error) => {
        console.error("Error anonymizing media filenames:", error);
        process.exit(1);
    })
    .finally(() => prisma.$disconnect());
