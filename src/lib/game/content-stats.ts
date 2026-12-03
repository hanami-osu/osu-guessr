import { prisma } from "@/lib/database/prisma";
import type { GameItemType, GameMode } from "./config";
import { calculateEmpiricalDifficulty, type ContentPerformanceStats } from "./performance-points";
import { CURRENT_PP_VERSION, CURRENT_RULESET_VERSION } from "./versioning";

const statsSelect = { itemType: true, itemId: true, appearances: true, correctCount: true, totalResponseTimeMs: true } as const;

function toPerformanceStats(row: { appearances: bigint; correctCount: bigint; totalResponseTimeMs: bigint }): ContentPerformanceStats {
    return {
        appearances: Number(row.appearances),
        correct_count: Number(row.correctCount),
        total_response_time_ms: Number(row.totalResponseTimeMs),
    };
}

/** How hard players have found an item so far; 1 until it has been played. */
export async function getItemDifficulty(
    gameMode: GameMode,
    itemType: GameItemType,
    itemId: number,
    rulesetVersion = CURRENT_RULESET_VERSION,
    ppVersion = CURRENT_PP_VERSION,
): Promise<number> {
    const stats = await prisma.contentStat.findUnique({
        where: { gameMode_itemType_itemId_rulesetVersion_ppVersion: { gameMode, itemType, itemId, rulesetVersion, ppVersion } },
        select: statsSelect,
    });
    return calculateEmpiricalDifficulty(stats ? toPerformanceStats(stats) : undefined);
}

/** Play stats for many items at once, keyed by `${itemType}:${itemId}`. */
export async function getItemStats(
    gameMode: GameMode,
    rulesetVersion: number,
    ppVersion: number,
    itemIds: number[],
): Promise<Map<string, ContentPerformanceStats>> {
    if (itemIds.length === 0) return new Map();
    const rows = await prisma.contentStat.findMany({
        where: { gameMode, rulesetVersion, ppVersion, itemId: { in: [...new Set(itemIds)] } },
        select: statsSelect,
    });
    return new Map(rows.map((row) => [`${row.itemType}:${row.itemId}`, toPerformanceStats(row)]));
}

/** The stored difficulty of each item, for picking daily challenges from the middle of the range. */
export async function getStoredDifficulties(gameMode: GameMode, itemType: GameItemType, itemIds?: number[]): Promise<Map<number, number>> {
    const rows = await prisma.contentStat.findMany({
        where: {
            gameMode,
            itemType,
            rulesetVersion: CURRENT_RULESET_VERSION,
            ppVersion: CURRENT_PP_VERSION,
            ...(itemIds && { itemId: { in: itemIds } }),
        },
        select: { itemId: true, empiricalDifficulty: true },
    });
    return new Map(rows.map((row) => [row.itemId, row.empiricalDifficulty === null ? 1 : Number(row.empiricalDifficulty)]));
}
