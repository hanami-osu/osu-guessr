import { z } from "zod";
import { Prisma } from "@/generated/prisma/client";
import { isUniqueConstraintError } from "@/lib/database/errors";
import { prisma } from "@/lib/database/prisma";
import { UserFacingError } from "@/lib/errors";
import { env } from "@/lib/infra/env";
import { withRedisLock } from "@/lib/infra/redis-lock";
import { getStoredScorePpPairsByIds, selectStoredScorePpPair } from "@/lib/score-pp/store";
import type { ScorePpPairSnapshot } from "@/lib/score-pp/types";
import { GameMode, type GameItemType } from "./config";
import { NoGameContentError } from "./content-errors";
import { getItemDifficulty, getStoredDifficulties } from "./content-stats";
import {
    DAILY_CHALLENGE_OVERWRITE_CONFIRMATION_REQUIRED,
    DAILY_ROUNDS,
    DAILY_ROUND_TIME,
    getDailyChallengeDay,
    getDailyItemId,
} from "./daily";
import { normalizeString as normalizeSongTitle } from "./guess-checker";
import { getMapsetWithTags, mapsetMediaColumn, toMapsetTags, toSkinData } from "./mapsets";
import type { LoadedItem } from "./run-state";
import type { MapsetTags } from "./types";
import { CURRENT_PP_VERSION, CURRENT_RULESET_VERSION } from "./versioning";

const DAY_MS = 86_400_000;
const RECENT_DAYS = 7;
const BUILD_LOCK_TTL_MS = 60_000;
/** About five seconds of waiting for another request that is building the same challenge. */
const BUILD_LOCK_ATTEMPTS = 100;

interface ChallengeRound {
    itemType: GameItemType;
    itemId: number;
    answerSnapshot: string;
    difficultySnapshot: number;
    contentSnapshot: Prisma.InputJsonObject;
}

interface DailyBuild {
    rounds: ChallengeRound[];
    config: Prisma.InputJsonObject;
}

function dateKey(date: Date): string {
    return date.toISOString().slice(0, 10);
}

function challengeKey(dailyDate: Date, gameMode: GameMode): Prisma.GameChallengeWhereUniqueInput {
    return { dailyDate_gameMode_variant: { dailyDate, gameMode, variant: "classic" } };
}

function toJson(value: unknown): Prisma.InputJsonObject {
    return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonObject;
}

/** The day's challenge for a mode, built from the content pool the first time anyone plays it. */
export async function getOrCreateDailyChallenge(gameMode: GameMode, dailyDate: Date): Promise<{ id: string }> {
    const existing = await prisma.gameChallenge.findUnique({ where: challengeKey(dailyDate, gameMode), select: { id: true } });
    if (existing) return existing;

    return withRedisLock(
        `daily_challenge:${dateKey(dailyDate)}:${gameMode}`,
        {
            ttlMs: BUILD_LOCK_TTL_MS,
            attempts: BUILD_LOCK_ATTEMPTS,
            busyMessage: "Today's daily challenge is still being prepared, try again in a moment",
        },
        async () => {
            const ready = await prisma.gameChallenge.findUnique({ where: challengeKey(dailyDate, gameMode), select: { id: true } });
            if (ready) return ready;
            const { rounds, config } = await buildDailyRounds(gameMode, dailyDate);
            return saveDailyChallenge(dailyDate, gameMode, rounds, config, false);
        },
    );
}

/** The scheduled item for one round of a daily challenge. */
export async function getDailyRoundItem(challengeId: string, gameMode: GameMode, round: number): Promise<LoadedItem> {
    const row = await prisma.gameChallengeRound.findUnique({ where: { challengeId_roundNumber: { challengeId, roundNumber: round } } });
    if (!row) throw new NoGameContentError("Daily round is unavailable");
    const difficulty = row.difficultySnapshot === null ? 1 : Number(row.difficultySnapshot);

    if (gameMode === GameMode.ScorePp) {
        const content = row.contentSnapshot;
        const pair =
            content && typeof content === "object" && !Array.isArray(content)
                ? (content as { pair?: Partial<ScorePpPairSnapshot> }).pair
                : null;
        if (row.itemType !== "score_pair" || !pair || pair.id !== row.itemId || !pair.left || !pair.right || !pair.batchId) {
            throw new NoGameContentError("Scheduled Score pp daily round is unavailable");
        }
        return { item: { type: "score_pair", pair: pair as ScorePpPairSnapshot }, difficulty };
    }

    if (gameMode === GameMode.Skin) {
        const skin =
            row.itemType === "skin" ? await prisma.skin.findUnique({ where: { id: row.itemId, imageFilename: { not: "" } } }) : null;
        if (!skin) throw new NoGameContentError("Daily skin is unavailable");
        return { item: { type: "skin", skin: { ...toSkinData(skin), name: row.answerSnapshot } }, difficulty };
    }

    const tags =
        row.itemType === "mapset"
            ? await prisma.mapsetTag.findUnique({ where: { mapsetId: row.itemId, [mapsetMediaColumn(gameMode)]: { not: "" } } })
            : null;
    const mapset = tags ? await getMapsetWithTags(toMapsetTags(tags)) : null;
    if (!mapset) throw new NoGameContentError("Daily mapset is unavailable");
    return { item: { type: "mapset", mapset: { ...mapset, title: row.answerSnapshot } }, difficulty };
}

/** Schedules the five items an admin picked for a future day. */
export async function createManualDailyChallenge(
    dailyDate: Date,
    gameMode: GameMode,
    ignoreRepetitionChecks: boolean,
    selectedItemIds: number[],
    overwrite = false,
): Promise<void> {
    const itemIds = z.array(z.number().int().positive()).length(DAILY_ROUNDS).parse(selectedItemIds);
    if (new Set(itemIds).size !== DAILY_ROUNDS) throw new UserFacingError("Choose a different item for each round");
    if (!overwrite && (await prisma.gameChallenge.findUnique({ where: challengeKey(dailyDate, gameMode), select: { id: true } }))) {
        throw new UserFacingError(DAILY_CHALLENGE_OVERWRITE_CONFIRMATION_REQUIRED, "daily_exists");
    }

    const build =
        gameMode === GameMode.ScorePp
            ? await manualScorePpRounds(itemIds)
            : gameMode === GameMode.Skin
              ? await manualSkinRounds(itemIds, ignoreRepetitionChecks)
              : await manualMapsetRounds(gameMode, dailyDate, itemIds, ignoreRepetitionChecks);
    await saveDailyChallenge(dailyDate, gameMode, build.rounds, build.config, overwrite);
}

function buildDailyRounds(gameMode: GameMode, dailyDate: Date): Promise<DailyBuild> {
    if (gameMode === GameMode.ScorePp) return buildScorePpRounds(dailyDate);
    if (gameMode === GameMode.Skin) return buildSkinRounds(dailyDate);
    return buildMapsetRounds(gameMode, dailyDate);
}

/** Picks the day's items from the middle 60% of the pool by difficulty, in a fixed order seeded by the day. */
function pickMiddleBand(ids: number[], difficulty: Map<number, number>, dailyDate: Date, gameMode: GameMode): number[] {
    const byDifficulty = [...ids].sort((left, right) => (difficulty.get(left) ?? 1) - (difficulty.get(right) ?? 1) || left - right);
    const bandSize = Math.max(DAILY_ROUNDS, Math.ceil(byDifficulty.length * 0.6));
    const start = Math.max(0, Math.min(Math.floor(byDifficulty.length * 0.2), byDifficulty.length - bandSize));
    const band = byDifficulty.slice(start, start + bandSize);
    const day = getDailyChallengeDay(dailyDate);
    const selected = Array.from({ length: DAILY_ROUNDS }, (_, index) => getDailyItemId(band, day, gameMode, index + 1));
    if (selected.some((id) => id === undefined)) throw new NoGameContentError("Not enough content for today's Daily Challenge");
    return selected as number[];
}

async function buildMapsetRounds(gameMode: GameMode, dailyDate: Date): Promise<DailyBuild> {
    const checkRepetition = env.DEBUG_DAILY_REUSE_CHECK;
    const available = (
        await prisma.mapsetTag.findMany({ where: { [mapsetMediaColumn(gameMode)]: { not: "" } }, orderBy: { mapsetId: "asc" } })
    ).map(toMapsetTags);
    const pool = checkRepetition ? await excludeRecentDailyMapsets(available, dailyDate, gameMode) : available;
    if (pool.length < DAILY_ROUNDS) throw new NoGameContentError("Not enough unused mapsets for today's Daily Challenge");

    const ids = pool.map(({ mapset_id }) => mapset_id);
    const difficulty = await getStoredDifficulties(gameMode, "mapset", ids);
    const tagsById = new Map(pool.map((tags) => [tags.mapset_id, tags]));
    return {
        rounds: await mapsetRounds(
            pickMiddleBand(ids, difficulty, dailyDate, gameMode).map((id) => tagsById.get(id)!),
            difficulty,
        ),
        config: {
            difficultyBand: "middle-60-percent",
            excludedRecentDays: checkRepetition ? RECENT_DAYS : 0,
            manuallySet: false,
            ignoreRepetitionChecks: !checkRepetition,
        },
    };
}

async function buildSkinRounds(dailyDate: Date): Promise<DailyBuild> {
    const recent = env.DEBUG_DAILY_REUSE_CHECK
        ? await prisma.gameChallengeRound.groupBy({
              by: ["itemId"],
              where: {
                  challenge: {
                      challengeType: "daily",
                      gameMode: GameMode.Skin,
                      dailyDate: { gte: new Date(dailyDate.getTime() - RECENT_DAYS * DAY_MS), lt: dailyDate },
                  },
              },
          })
        : [];
    const skins = await prisma.skin.findMany({
        where: { imageFilename: { not: "" }, id: { notIn: recent.map(({ itemId }) => itemId) } },
        orderBy: { id: "asc" },
        select: { id: true },
    });
    const difficulty = await getStoredDifficulties(GameMode.Skin, "skin");
    const selected = pickMiddleBand(
        skins.map(({ id }) => id),
        difficulty,
        dailyDate,
        GameMode.Skin,
    );
    return { rounds: await skinRounds(selected, difficulty), config: { manuallySet: false } };
}

async function buildScorePpRounds(dailyDate: Date): Promise<DailyBuild> {
    const recent = env.DEBUG_DAILY_REUSE_CHECK
        ? await prisma.gameChallenge.findMany({
              where: {
                  challengeType: "daily",
                  gameMode: GameMode.ScorePp,
                  dailyDate: { gte: new Date(dailyDate.getTime() - RECENT_DAYS * DAY_MS), lt: dailyDate },
              },
              select: { id: true },
          })
        : [];
    const used = recent.length
        ? await prisma.gameChallengeRound.findMany({
              where: { challengeId: { in: recent.map(({ id }) => id) }, itemType: "score_pair" },
              select: { itemId: true },
          })
        : [];
    const excluded = {
        pairIds: new Set(used.map(({ itemId }) => itemId)),
        scoreIds: new Set<string>(),
        userIds: new Set<number>(),
        beatmapIds: new Set<number>(),
    };
    const pairs: ScorePpPairSnapshot[] = [];
    for (let round = 1; round <= DAILY_ROUNDS; round++) {
        const pair = await selectStoredScorePpPair(round, excluded, pairs[0]?.batchId);
        if (!pair || excluded.pairIds.has(pair.id)) throw new NoGameContentError("Not enough unused Score pp pairs for today's daily");
        pairs.push(pair);
        excluded.pairIds.add(pair.id);
        for (const score of [pair.left, pair.right]) {
            excluded.scoreIds.add(score.sourceScoreId);
            excluded.userIds.add(score.player.userId);
            excluded.beatmapIds.add(score.beatmap.beatmapId);
        }
    }
    return { rounds: await scorePpRounds(pairs), config: { manuallySet: false, batchId: pairs[0].batchId } };
}

async function manualMapsetRounds(
    gameMode: GameMode,
    dailyDate: Date,
    itemIds: number[],
    ignoreRepetitionChecks: boolean,
): Promise<DailyBuild> {
    const tags = (
        await prisma.mapsetTag.findMany({ where: { mapsetId: { in: itemIds }, [mapsetMediaColumn(gameMode)]: { not: "" } } })
    ).map(toMapsetTags);
    const tagsById = new Map(tags.map((entry) => [entry.mapset_id, entry]));
    const ordered = itemIds.map((id) => tagsById.get(id));
    if (ordered.some((entry) => !entry)) throw new UserFacingError("One or more selected mapsets are unavailable for this mode");
    const selected = ordered as MapsetTags[];
    if (!ignoreRepetitionChecks && (await excludeRecentDailyMapsets(selected, dailyDate, gameMode)).length !== selected.length) {
        throw new UserFacingError("A selected mapset violates the daily repetition checks");
    }
    return {
        rounds: await mapsetRounds(selected, await getStoredDifficulties(gameMode, "mapset", itemIds)),
        config: { ignoreRepetitionChecks, manuallySet: true },
    };
}

async function manualSkinRounds(itemIds: number[], ignoreRepetitionChecks: boolean): Promise<DailyBuild> {
    return {
        rounds: await skinRounds(itemIds, await getStoredDifficulties(GameMode.Skin, "skin", itemIds)),
        config: { ignoreRepetitionChecks, manuallySet: true },
    };
}

async function manualScorePpRounds(itemIds: number[]): Promise<DailyBuild> {
    const batch = await prisma.scorePpBatch.findFirst({
        where: { status: "active" },
        orderBy: { activatedAt: "desc" },
        select: { id: true },
    });
    if (!batch) throw new UserFacingError("No active Score pp pair pool is available");
    const pairs = await getStoredScorePpPairsByIds(batch.id, itemIds);
    if (pairs.length !== DAILY_ROUNDS) throw new UserFacingError("One or more selected score pairs are unavailable in the active pool");
    return { rounds: await scorePpRounds(pairs), config: { manuallySet: true, batchId: batch.id } };
}

async function mapsetRounds(selected: MapsetTags[], difficulty: Map<number, number>): Promise<ChallengeRound[]> {
    const mapsets = await Promise.all(selected.map((tags) => getMapsetWithTags(tags)));
    return mapsets.map((mapset) => {
        if (!mapset) throw new NoGameContentError("Daily mapset metadata is unavailable");
        return {
            itemType: "mapset",
            itemId: mapset.mapset_id,
            answerSnapshot: mapset.title,
            difficultySnapshot: difficulty.get(mapset.mapset_id) ?? 1,
            contentSnapshot: { artist: mapset.artist, mapper: mapset.mapper },
        };
    });
}

async function skinRounds(itemIds: number[], difficulty: Map<number, number>): Promise<ChallengeRound[]> {
    const skins = await prisma.skin.findMany({ where: { id: { in: itemIds }, imageFilename: { not: "" } } });
    const skinById = new Map(skins.map((skin) => [skin.id, toSkinData(skin)]));
    return itemIds.map((id) => {
        const skin = skinById.get(id);
        if (!skin) throw new UserFacingError("One or more selected skins are unavailable");
        return {
            itemType: "skin",
            itemId: skin.id,
            answerSnapshot: skin.name,
            difficultySnapshot: difficulty.get(skin.id) ?? 1,
            contentSnapshot: { imageFilename: skin.image_filename },
        };
    });
}

function scorePpRounds(pairs: ScorePpPairSnapshot[]): Promise<ChallengeRound[]> {
    return Promise.all(
        pairs.map(async (pair, index) => {
            const difficultySnapshot = await getItemDifficulty(GameMode.ScorePp, "score_pair", pair.id);
            return {
                itemType: "score_pair" as const,
                itemId: pair.id,
                answerSnapshot: `Score pp pair ${index + 1}`,
                difficultySnapshot,
                contentSnapshot: toJson({ pair: { ...pair, difficultySnapshot } }),
            };
        }),
    );
}

/**
 * Drops mapsets used by this mode's dailies in the past week, by the other map mode's daily today, or sharing a title with
 * any of those.
 */
async function excludeRecentDailyMapsets(availableTags: MapsetTags[], dailyDate: Date, gameMode: GameMode): Promise<MapsetTags[]> {
    if (availableTags.length === 0) return [];
    const pastWeekStart = new Date(dailyDate.getTime() - RECENT_DAYS * DAY_MS);
    const otherMapMode = gameMode === GameMode.Audio ? GameMode.Background : GameMode.Audio;
    const nextDate = new Date(dailyDate.getTime() + DAY_MS);
    const [scheduled, played] = await Promise.all([
        prisma.gameChallengeRound.groupBy({
            by: ["itemId"],
            where: {
                itemType: "mapset",
                challenge: {
                    challengeType: "daily",
                    OR: [
                        { gameMode, dailyDate: { gte: pastWeekStart, lt: dailyDate } },
                        { gameMode: otherMapMode, dailyDate },
                    ],
                },
            },
        }),
        prisma.gameRound.groupBy({
            by: ["itemId"],
            where: {
                itemType: "mapset",
                game: {
                    runType: "daily",
                    OR: [
                        { gameMode, endedAt: { gte: pastWeekStart, lt: dailyDate } },
                        { gameMode: otherMapMode, endedAt: { gte: dailyDate, lt: nextDate } },
                    ],
                },
            },
        }),
    ]);
    const recentIds = new Set([...scheduled, ...played].map(({ itemId }) => itemId));
    if (!recentIds.size) return availableTags;
    const recent = await prisma.mapsetData.findMany({ where: { mapsetId: { in: [...recentIds] } }, select: { title: true } });
    const recentTitles = new Set(recent.map(({ title }) => normalizeSongTitle(title ?? "")).filter(Boolean));
    const metadata =
        recentTitles.size === 0
            ? []
            : await prisma.mapsetData.findMany({
                  where: { mapsetId: { in: availableTags.map(({ mapset_id }) => mapset_id) } },
                  select: { mapsetId: true, title: true },
              });
    const titles = new Map(metadata.map(({ mapsetId, title }) => [mapsetId, normalizeSongTitle(title ?? "")]));
    return availableTags.filter(({ mapset_id }) => !recentIds.has(mapset_id) && !recentTitles.has(titles.get(mapset_id) ?? ""));
}

async function saveDailyChallenge(
    dailyDate: Date,
    gameMode: GameMode,
    rounds: ChallengeRound[],
    config: Prisma.InputJsonObject,
    overwrite: boolean,
): Promise<{ id: string }> {
    const challengeId = crypto.randomUUID();
    try {
        return await prisma.$transaction(async (transaction) => {
            const existing = overwrite
                ? await transaction.gameChallenge.findUnique({ where: challengeKey(dailyDate, gameMode), select: { id: true } })
                : null;
            if (existing) {
                await transaction.gameChallengeRound.deleteMany({ where: { challengeId: existing.id } });
                await transaction.gameChallenge.delete({ where: { id: existing.id } });
            }
            await transaction.gameChallenge.create({
                data: {
                    id: challengeId,
                    challengeType: "daily",
                    gameMode,
                    variant: "classic",
                    rulesetVersion: CURRENT_RULESET_VERSION,
                    ppVersion: CURRENT_PP_VERSION,
                    seed: `daily:${dateKey(dailyDate)}:${gameMode}`,
                    configSnapshot: config,
                    roundCount: DAILY_ROUNDS,
                    timerMs: DAILY_ROUND_TIME * 1000,
                    ranked: false,
                    dailyDate,
                },
            });
            await transaction.gameChallengeRound.createMany({
                data: rounds.map((round, index) => ({ ...round, challengeId, roundNumber: index + 1 })),
            });
            return { id: challengeId };
        });
    } catch (error) {
        if (overwrite || !isUniqueConstraintError(error)) throw error;
        const created = await prisma.gameChallenge.findUnique({ where: challengeKey(dailyDate, gameMode), select: { id: true } });
        if (!created) throw error;
        return created;
    }
}
