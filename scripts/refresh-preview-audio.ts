import { prisma } from "@/lib/database/prisma";
import fs from "fs/promises";
import { MAPSET_DIRECTORIES, downloadPreviewAudio, resolveMediaPath } from "@/lib/media/mapset-import";

async function main(): Promise<void> {
    const mapsets = await prisma.mapsetTag.findMany({
        select: { mapsetId: true, audioFilename: true },
        orderBy: { mapsetId: "asc" },
    });

    if (mapsets.length === 0) {
        console.log("No mapsets found.");
        return;
    }

    const failed: number[] = [];
    for (const [index, { mapsetId, audioFilename }] of mapsets.entries()) {
        try {
            const previewFilename = await downloadPreviewAudio(mapsetId);
            await prisma.mapsetTag.update({ where: { mapsetId }, data: { audioFilename: previewFilename } });
            if (audioFilename && audioFilename !== previewFilename) {
                await fs.unlink(resolveMediaPath(MAPSET_DIRECTORIES.audio, audioFilename)).catch(() => {});
            }
            console.log(`[${index + 1}/${mapsets.length}] ${mapsetId} -> ${previewFilename}`);
        } catch (error) {
            failed.push(mapsetId);
            console.error(`[${index + 1}/${mapsets.length}] ${mapsetId} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    console.log(
        `Done: ${mapsets.length - failed.length} replaced, ${failed.length} failed${failed.length ? ` (${failed.join(", ")})` : ""}.`,
    );
    if (failed.length) process.exitCode = 1;
}

try {
    await main();
} finally {
    await prisma.$disconnect();
}
