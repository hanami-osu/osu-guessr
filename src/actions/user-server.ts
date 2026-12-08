"use server";

import { unstable_cache } from "next/cache";
import { GAME_VARIANTS, type GameVariant, GameMode } from "@/lib/game/config";
import type {
    Game,
    HighestStats,
    TopPlayer,
    User,
    UserAchievement,
    UserBadge,
    UserDailyStats,
    UserLifetimeModeStats,
    UserRankHistoryPoint,
    UserWithStats,
} from "@/lib/users/types";
import { prisma } from "@/lib/database/prisma";
import { CURRENT_PP_VERSION, CURRENT_RULESET_VERSION } from "@/lib/game/versioning";
import { calculateProfilePp } from "@/lib/game/performance-points";
import { hasPlayedGame } from "@/lib/users/user-stats";
import { getHiddenUserIds, isUserVisible, visibleUserWhere } from "@/lib/users/user-visibility";
import { SUPPORTER_BADGE } from "@/lib/users/supporter";
import { authenticatedAction } from "./server";
import { z } from "zod";
import { DAILY_ROUNDS, getDailyDate, getDailyStreaks } from "@/lib/game/daily";
import { env } from "@/lib/infra/env";

const gameModeSchema = z.nativeEnum(GameMode);
const gameVariantSchema = z.enum(GAME_VARIANTS);
const searchSchema = z.object({
    term: z.string().min(2).max(250),
    limit: z.number().min(1).max(100).default(10),
    offset: z.number().int().min(0).default(0),
});
const profileBannerSchema = z
    .string()
    .trim()
    .max(2048)
    .refine((value) => {
        if (value.length === 0) return true;

        try {
            const url = new URL(value);
            return url.protocol === "https:" && !url.username && !url.password;
        } catch {
            return false;
        }
    }, "Banner must be a valid HTTPS image URL");

type UserRow = Awaited<ReturnType<typeof prisma.user.findFirstOrThrow>>;
type AchievementRow = Awaited<ReturnType<typeof prisma.userAchievement.findFirstOrThrow>>;
type GameRow = Awaited<ReturnType<typeof prisma.game.findFirstOrThrow>>;

function mapUser(user: Pick<UserRow, "banchoId" | "username" | "avatarUrl" | "bannerUrl" | "createdAt">, badges: UserBadge[] = []): User {
    return {
        bancho_id: user.banchoId,
        username: user.username,
        avatar_url: user.avatarUrl,
        banner_url: user.bannerUrl,
        created_at: user.createdAt,
        badges,
    };
}

export async function getProfileBannerAction(): Promise<string | null> {
    return authenticatedAction(async (session) => {
        const user = await prisma.user.findUnique({
            where: { banchoId: session.user.banchoId },
            select: { bannerUrl: true },
        });

        return user?.bannerUrl ?? null;
    });
}

export async function updateProfileBannerAction(value: string): Promise<string | null> {
    return authenticatedAction(async (session) => {
        const validated = profileBannerSchema.parse(value);
        const bannerUrl = validated.length > 0 ? validated : null;

        await prisma.user.update({
            where: { banchoId: session.user.banchoId },
            data: { bannerUrl },
        });

        return bannerUrl;
    });
}

function mapAchievement(achievement: AchievementRow): UserAchievement {
    return {
        user_id: achievement.userId,
        game_mode: achievement.gameMode,
        variant: achievement.variant,
        ruleset_version: achievement.rulesetVersion,
        pp_version: achievement.ppVersion,
        total_score: achievement.totalScore,
        games_played: achievement.gamesPlayed,
        rounds_played: achievement.roundsPlayed,
        total_correct: achievement.totalCorrect,
        total_skips: achievement.totalSkips,
        total_timeouts: achievement.totalTimeouts,
        total_response_time_ms: achievement.totalResponseTimeMs,
        highest_streak: achievement.highestStreak,
        highest_score: achievement.highestScore,
        best_run_pp: Number(achievement.bestRunPp),
        profile_pp: Number(achievement.profilePp),
        last_played: achievement.lastPlayed,
    };
}

function mapGame(game: GameRow): Game {
    return {
        id: game.id.toString(),
        user_id: game.userId,
        game_mode: game.gameMode,
        points: game.points,
        streak: game.streak,
        variant: game.variant,
        ruleset_version: game.rulesetVersion,
        pp_version: game.ppVersion,
        pp: Number(game.pp),
        rounds_played: game.roundsPlayed,
        correct_count: game.correctCount,
        ended_at: game.endedAt,
    };
}

async function getBadgesForUsers(userIds: number[]): Promise<Map<number, UserBadge[]>> {
    if (userIds.length === 0) return new Map();

    const assignments = await prisma.userBadge.findMany({ where: { userId: { in: userIds } } });
    const badgeNames = [...new Set(assignments.map((assignment) => assignment.badgeName))];
    const badges = badgeNames.length === 0 ? [] : await prisma.badge.findMany({ where: { name: { in: badgeNames } } });
    const badgeByName = new Map(badges.map((badge) => [badge.name, badge]));
    const result = new Map<number, UserBadge[]>();

    for (const assignment of assignments) {
        const badge = badgeByName.get(assignment.badgeName);
        if (!badge) continue;
        const userBadges = result.get(assignment.userId) ?? [];
        userBadges.push({ name: badge.name, color: badge.color, assigned_at: assignment.assignedAt });
        result.set(assignment.userId, userBadges);
    }

    return result;
}

async function getGlobalRank(userId: number, variant: GameVariant, hiddenUserIds: number[]): Promise<number> {
    const achievements = await prisma.userAchievement.findMany({
        where: {
            userId: { notIn: hiddenUserIds },
            variant,
            rulesetVersion: CURRENT_RULESET_VERSION,
            ppVersion: CURRENT_PP_VERSION,
        },
        select: {
            userId: true,
            profilePp: true,
        },
    });

    const ppByUser = new Map<number, number[]>();
    for (const achievement of achievements) {
        const values = ppByUser.get(achievement.userId) ?? [];
        values.push(Number(achievement.profilePp));
        ppByUser.set(achievement.userId, values);
    }

    const weightedTotals = [...ppByUser.entries()].map(([rankedUserId, values]) => ({
        userId: rankedUserId,
        pp: calculateProfilePp(values),
    }));
    const userPp = weightedTotals.find((entry) => entry.userId === userId)?.pp ?? 0;
    return weightedTotals.filter((entry) => entry.pp > userPp).length + 1;
}

export async function getUserByIdAction(banchoId: number): Promise<UserWithStats | null> {
    const userRow = await prisma.user.findFirst({ where: { banchoId, ...visibleUserWhere } });
    if (!userRow) return null;

    const achievementRows = await prisma.userAchievement.findMany({
        where: {
            userId: banchoId,
            rulesetVersion: CURRENT_RULESET_VERSION,
            ppVersion: CURRENT_PP_VERSION,
        },
    });
    const achievements = achievementRows.map(mapAchievement);
    const badgesByUser = await getBadgesForUsers([banchoId]);
    const hiddenUserIds = await getHiddenUserIds();
    const globalRanks = await Promise.all(GAME_VARIANTS.map((variant) => getGlobalRank(banchoId, variant, hiddenUserIds)));
    const modeRanks: NonNullable<UserWithStats["ranks"]>["modeRanks"] = {
        [GameMode.Background]: {},
        [GameMode.Audio]: {},
        [GameMode.Skin]: {},
        [GameMode.ScorePp]: {},
    };

    await Promise.all(
        (Object.keys(modeRanks) as GameMode[]).flatMap((mode) =>
            GAME_VARIANTS.map(async (variant) => {
                const achievement = achievementRows.find((row) => row.gameMode === mode && row.variant === variant);
                if (!achievement || achievement.gamesPlayed === 0) return;
                const rank = await prisma.userAchievement.count({
                    where: {
                        userId: { notIn: hiddenUserIds },
                        gameMode: mode,
                        variant,
                        rulesetVersion: CURRENT_RULESET_VERSION,
                        ppVersion: CURRENT_PP_VERSION,
                        profilePp: { gt: achievement.profilePp },
                    },
                });
                modeRanks[mode][variant] = rank + 1;
            }),
        ),
    );

    return {
        ...mapUser(userRow, badgesByUser.get(banchoId) ?? []),
        achievements,
        ranks: {
            globalRank: Object.fromEntries(
                GAME_VARIANTS.map((variant, index) => [variant, hasPlayedGame(achievements, variant) ? globalRanks[index] : undefined]),
            ),
            modeRanks,
        },
    };
}

export async function getUserStatsAction(banchoId: number, variant?: GameVariant): Promise<Array<UserAchievement>> {
    const validatedVariant = variant ? gameVariantSchema.parse(variant) : undefined;
    if (!(await isUserVisible(banchoId))) return [];
    const rows = await prisma.userAchievement.findMany({
        where: {
            userId: banchoId,
            rulesetVersion: CURRENT_RULESET_VERSION,
            ppVersion: CURRENT_PP_VERSION,
            ...(validatedVariant ? { variant: validatedVariant } : {}),
        },
    });
    return rows.map(mapAchievement);
}

export async function getUserLatestGamesAction(
    banchoId: number,
    gameMode?: GameMode,
    variant: GameVariant = "classic",
    limit?: number,
    offset: number = 0,
): Promise<Array<Game>> {
    const validatedMode = gameMode ? gameModeSchema.parse(gameMode) : undefined;
    const validatedVariant = gameVariantSchema.parse(variant);
    const pagination = z
        .object({
            limit: z.number().int().min(1).max(100).optional(),
            offset: z.number().int().min(0).default(0),
        })
        .parse({ limit, offset });
    if (!(await isUserVisible(banchoId))) return [];
    const rows = await prisma.game.findMany({
        where: {
            userId: banchoId,
            variant: validatedVariant,
            ranked: true,
            ...(validatedMode ? { gameMode: validatedMode } : {}),
        },
        orderBy: { endedAt: "desc" },
        ...(pagination.limit ? { take: pagination.limit, skip: pagination.offset } : {}),
    });
    return rows.map(mapGame);
}

export async function getUserGamesCountAction(banchoId: number, gameMode?: GameMode, variant: GameVariant = "classic"): Promise<number> {
    const validatedMode = gameMode ? gameModeSchema.parse(gameMode) : undefined;
    const validatedVariant = gameVariantSchema.parse(variant);
    if (!(await isUserVisible(banchoId))) return 0;
    return prisma.game.count({
        where: {
            userId: banchoId,
            variant: validatedVariant,
            ranked: true,
            ...(validatedMode ? { gameMode: validatedMode } : {}),
        },
    });
}

export async function getUserLifetimeModeStatsAction(
    banchoId: number,
    gameMode: GameMode,
    variant: GameVariant = "classic",
): Promise<UserLifetimeModeStats> {
    const validatedMode = gameModeSchema.parse(gameMode);
    const validatedVariant = gameVariantSchema.parse(variant);
    if (!(await isUserVisible(banchoId))) {
        return { games_played: 0, total_score: BigInt(0), highest_score: 0, highest_streak: 0, average_streak: 0, last_played: null };
    }
    const stats = await prisma.game.aggregate({
        where: {
            userId: banchoId,
            gameMode: validatedMode,
            variant: validatedVariant,
            ranked: true,
        },
        _count: { _all: true },
        _sum: { points: true },
        _avg: { streak: true },
        _max: {
            points: true,
            streak: true,
            endedAt: true,
        },
    });

    return {
        games_played: stats._count._all,
        total_score: BigInt(stats._sum.points ?? 0),
        highest_score: stats._max.points ?? 0,
        highest_streak: stats._max.streak ?? 0,
        average_streak: stats._avg.streak ?? 0,
        last_played: stats._max.endedAt,
    };
}

export async function getUserDailyStatsAction(banchoId: number, gameMode: GameMode): Promise<UserDailyStats> {
    gameModeSchema.parse(gameMode);
    if (!(await isUserVisible(banchoId)))
        return { dailies_played: 0, total_points: 0n, best_streak: 0, current_streak: 0, total_response_time_ms: 0n, calendar: [] };
    const attempts = await prisma.dailyGameAttempt.findMany({
        where: { userId: banchoId },
        select: { dailyDate: true, sessionId: true },
        orderBy: { dailyDate: "asc" },
    });
    const games =
        attempts.length === 0
            ? []
            : await prisma.game.findMany({
                  where: {
                      userId: banchoId,
                      runType: "daily",
                      endReason: "completed",
                      roundsPlayed: DAILY_ROUNDS,
                      sessionId: { in: attempts.map(({ sessionId }) => sessionId) },
                  },
                  select: { sessionId: true, points: true, correctCount: true, totalResponseTimeMs: true },
              });
    const gamesBySession = new Map(games.map((game) => [game.sessionId, game]));
    const days = new Map<string, boolean>();
    for (const attempt of attempts) {
        const game = gamesBySession.get(attempt.sessionId);
        if (!game) continue;
        const date = attempt.dailyDate.toISOString().slice(0, 10);
        days.set(date, days.get(date) === true || game.correctCount === DAILY_ROUNDS);
    }
    const today = getDailyDate(new Date(), env.DEBUG_DAILY_DAY_OFFSET);
    const streaks = getDailyStreaks([...days.keys()], today);
    const firstDay = [...days.keys()].sort()[0];
    const calendar: UserDailyStats["calendar"] = [];
    for (let date = firstDay ? Date.parse(firstDay) : today.getTime(); date <= today.getTime(); date += 86_400_000) {
        const key = new Date(date).toISOString().slice(0, 10);
        calendar.push({
            date: key,
            status: days.has(key) ? (days.get(key) ? "perfect" : "played") : date === today.getTime() ? "today" : "missed",
        });
    }
    return {
        dailies_played: games.length,
        total_points: BigInt(games.reduce((total, game) => total + game.points, 0)),
        best_streak: streaks.best,
        current_streak: streaks.current,
        total_response_time_ms: games.reduce((total, game) => total + game.totalResponseTimeMs, 0n),
        calendar,
    };
}

export async function getUserRankHistoryAction(
    banchoId: number,
    gameMode: GameMode,
    variant: GameVariant = "classic",
    days: number = 60,
): Promise<UserRankHistoryPoint[]> {
    const validatedMode = gameModeSchema.parse(gameMode);
    const validated = z.object({ variant: gameVariantSchema, days: z.number().int().min(1).max(60) }).parse({ variant, days });
    const now = new Date();
    const todayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const windowStart = new Date(todayStart - (validated.days - 1) * 86_400_000);
    if (!(await isUserVisible(banchoId))) return [];
    const hiddenUserIds = await getHiddenUserIds();

    const targetHasPlayedBeforeWindow =
        (await prisma.game.count({
            where: {
                userId: banchoId,
                gameMode: validatedMode,
                variant: validated.variant,
                rulesetVersion: CURRENT_RULESET_VERSION,
                ppVersion: CURRENT_PP_VERSION,
                ranked: true,
                endedAt: { lt: windowStart },
            },
        })) > 0;

    const topRunsByUser = new Map<number, number[]>();
    function addRankedRun(userId: number, pp: number): number[] {
        const runs = topRunsByUser.get(userId) ?? [];
        if (runs.length < 100 || pp > runs[runs.length - 1]) {
            runs.push(pp);
            runs.sort((a, b) => b - a);
            if (runs.length > 100) runs.length = 100;
            topRunsByUser.set(userId, runs);
        }
        return runs;
    }

    let after: bigint | undefined;
    const batchSize = 1000;
    do {
        const baselineRuns = await prisma.game.findMany({
            where: {
                userId: { notIn: hiddenUserIds },
                gameMode: validatedMode,
                variant: validated.variant,
                rulesetVersion: CURRENT_RULESET_VERSION,
                ppVersion: CURRENT_PP_VERSION,
                ranked: true,
                pp: { gt: 0 },
                endedAt: { lt: windowStart },
                ...(after === undefined ? {} : { id: { gt: after } }),
            },
            select: { id: true, userId: true, pp: true },
            orderBy: { id: "asc" },
            take: batchSize,
        });
        for (const run of baselineRuns) addRankedRun(run.userId, Number(run.pp));
        after = baselineRuns.length === batchSize ? baselineRuns[baselineRuns.length - 1].id : undefined;
    } while (after !== undefined);

    const profilePpByUser = new Map<number, number>();
    for (const [userId, runs] of topRunsByUser) {
        profilePpByUser.set(userId, calculateProfilePp(runs, validated.variant));
    }

    const events = await prisma.game.findMany({
        where: {
            userId: { notIn: hiddenUserIds },
            gameMode: validatedMode,
            variant: validated.variant,
            rulesetVersion: CURRENT_RULESET_VERSION,
            ppVersion: CURRENT_PP_VERSION,
            ranked: true,
            endedAt: { gte: windowStart, lte: now },
        },
        select: { userId: true, pp: true, endedAt: true },
        orderBy: [{ endedAt: "asc" }, { id: "asc" }],
    });

    const history: UserRankHistoryPoint[] = [];
    let eventIndex = 0;
    let targetHasPlayed = targetHasPlayedBeforeWindow;

    for (let day = 0; day < validated.days; day += 1) {
        const dayStart = todayStart - (validated.days - 1 - day) * 86_400_000;
        const nextDayStart = dayStart + 86_400_000;
        const dayCutoff = Math.min(nextDayStart - 1, now.getTime());

        while (eventIndex < events.length && events[eventIndex].endedAt.getTime() <= dayCutoff) {
            const event = events[eventIndex];
            const runPp = Number(event.pp);

            if (event.userId === banchoId) targetHasPlayed = true;

            if (runPp > 0) {
                const runs = addRankedRun(event.userId, runPp);
                profilePpByUser.set(event.userId, calculateProfilePp(runs, validated.variant));
            }

            eventIndex += 1;
        }

        if (!targetHasPlayed) continue;

        const targetPp = profilePpByUser.get(banchoId) ?? 0;
        let rank = 1;
        for (const profilePp of profilePpByUser.values()) {
            if (profilePp > targetPp) rank += 1;
        }

        history.push({ rank, recorded_at: new Date(dayCutoff) });
    }

    return history;
}

export async function getUserTopGamesAction(
    banchoId: number,
    gameMode?: GameMode,
    variant: GameVariant = "classic",
    limit: number = 5,
): Promise<Array<Game>> {
    const validatedMode = gameMode ? gameModeSchema.parse(gameMode) : undefined;
    const validated = z.object({ variant: gameVariantSchema, limit: z.number().int().min(1).max(100) }).parse({ variant, limit });
    if (!(await isUserVisible(banchoId))) return [];
    const rows = await prisma.game.findMany({
        where: {
            userId: banchoId,
            variant: validated.variant,
            ranked: true,
            ...(validatedMode ? { gameMode: validatedMode } : {}),
        },
        orderBy: [{ pp: "desc" }, { streak: "desc" }, { endedAt: "desc" }],
        take: validated.limit,
    });
    return rows.map(mapGame);
}

export async function getTopPlayersAction(
    gamemode: GameMode,
    variant: GameVariant = "classic",
    limit: number = 10,
    orderMetricOrOffset: "total" | "highest" | number = "highest",
    offset: number = 0,
): Promise<Array<TopPlayer>> {
    const resolvedOffset = typeof orderMetricOrOffset === "number" ? orderMetricOrOffset : offset;
    const validated = z
        .object({
            gamemode: gameModeSchema,
            variant: gameVariantSchema,
            limit: z.number().int().min(1).max(100),
            offset: z.number().int().min(0),
        })
        .parse({ gamemode, variant, limit, offset: resolvedOffset });
    const achievements = await prisma.userAchievement.findMany({
        where: {
            userId: { notIn: await getHiddenUserIds() },
            gameMode: validated.gamemode,
            variant: validated.variant,
            rulesetVersion: CURRENT_RULESET_VERSION,
            ppVersion: CURRENT_PP_VERSION,
        },
        orderBy: [{ profilePp: "desc" }, { bestRunPp: "desc" }, { lastPlayed: "asc" }, { userId: "asc" }],
        take: validated.limit,
        skip: validated.offset,
    });
    const userIds = achievements.map((achievement) => achievement.userId);
    const [users, badgesByUser] = await Promise.all([
        userIds.length === 0 ? [] : prisma.user.findMany({ where: { banchoId: { in: userIds } } }),
        getBadgesForUsers(userIds),
    ]);
    const usersById = new Map(users.map((user) => [user.banchoId, user]));

    return achievements.flatMap((achievement) => {
        const user = usersById.get(achievement.userId);
        if (!user) return [];
        return [
            {
                ...mapUser(user),
                badges: (badgesByUser.get(user.banchoId) ?? []).map(({ name, color }) => ({ name, color })),
                total_score: achievement.totalScore,
                games_played: achievement.gamesPlayed,
                highest_streak: achievement.highestStreak,
                highest_score: achievement.highestScore,
                best_run_pp: Number(achievement.bestRunPp),
                profile_pp: Number(achievement.profilePp),
                last_played: achievement.lastPlayed,
            },
        ];
    });
}

export async function getDailyTopPlayersAction(
    gamemode: GameMode,
    limit: number = 10,
    offset: number = 0,
    sort: "streak" | "played" = "streak",
): Promise<Array<TopPlayer>> {
    const validated = z
        .object({
            gamemode: gameModeSchema,
            limit: z.number().int().min(1).max(100),
            offset: z.number().int().min(0),
            sort: z.enum(["streak", "played"]),
        })
        .parse({ gamemode, limit, offset, sort });
    const [attempts, users] = await Promise.all([
        prisma.dailyGameAttempt.findMany({
            select: { userId: true, dailyDate: true, sessionId: true },
            orderBy: [{ userId: "asc" }, { dailyDate: "asc" }],
        }),
        prisma.user.findMany({
            where: visibleUserWhere,
            select: { banchoId: true, username: true, avatarUrl: true, bannerUrl: true, createdAt: true },
        }),
    ]);
    const sessionIds = attempts.map(({ sessionId }) => sessionId);
    const games =
        sessionIds.length === 0
            ? []
            : await prisma.game.findMany({
                  where: {
                      sessionId: { in: sessionIds },
                      userId: { in: [...new Set(attempts.map(({ userId }) => userId))] },
                      runType: "daily",
                      endReason: "completed",
                      roundsPlayed: DAILY_ROUNDS,
                  },
                  select: { userId: true, sessionId: true, points: true, streak: true, endedAt: true },
              });
    const completedSessions = new Set(games.map(({ sessionId }) => sessionId));
    const datesByUser = new Map<number, string[]>();
    for (const attempt of attempts) {
        if (!completedSessions.has(attempt.sessionId)) continue;
        const dates = datesByUser.get(attempt.userId) ?? [];
        dates.push(attempt.dailyDate.toISOString().slice(0, 10));
        datesByUser.set(attempt.userId, dates);
    }
    const gamesByUser = new Map<number, typeof games>();
    for (const game of games) {
        const userGames = gamesByUser.get(game.userId) ?? [];
        userGames.push(game);
        gamesByUser.set(game.userId, userGames);
    }
    const usersById = new Map(users.map((user) => [user.banchoId, user]));
    const badgesByUser = await getBadgesForUsers([...gamesByUser.keys()]);
    const rows = [...gamesByUser.entries()].flatMap(([userId, userGames]) => {
        const user = usersById.get(userId);
        if (!user) return [];
        const dates = [...new Set(datesByUser.get(userId) ?? [])].sort();
        const bestStreak = getDailyStreaks(dates).best;
        return [
            {
                ...mapUser(user),
                badges: (badgesByUser.get(userId) ?? []).map(({ name, color }) => ({ name, color })),
                total_score: 0n,
                games_played: userGames.length,
                highest_streak: bestStreak,
                highest_score: 0,
                best_run_pp: 0,
                profile_pp: bestStreak,
                last_played: userGames.reduce((latest, game) => (game.endedAt > latest ? game.endedAt : latest), userGames[0].endedAt),
                best_daily_streak: bestStreak,
            },
        ];
    });
    rows.sort(
        (left, right) =>
            (validated.sort === "played"
                ? right.games_played - left.games_played
                : (right.best_daily_streak ?? 0) - (left.best_daily_streak ?? 0)) ||
            right.games_played - left.games_played ||
            left.bancho_id - right.bancho_id,
    );
    return rows.slice(validated.offset, validated.offset + validated.limit);
}

export async function searchUsersAction(searchTerm: string, limit: number = 10): Promise<Array<User>> {
    const validated = searchSchema.parse({ term: searchTerm, limit });
    const users = await prisma.user.findMany({
        where: { username: { contains: validated.term }, ...visibleUserWhere },
        orderBy: [{ username: "asc" }, { banchoId: "asc" }],
        take: validated.limit,
    });
    return users.map((user) => mapUser(user));
}

export async function searchUsersPageAction(
    searchTerm: string,
    limit: number = 10,
    offset: number = 0,
): Promise<{ users: Array<User>; total: number }> {
    const validated = searchSchema.parse({ term: searchTerm, limit, offset });
    const where = { username: { contains: validated.term }, ...visibleUserWhere };
    const [users, total] = await Promise.all([
        prisma.user.findMany({
            where,
            orderBy: [{ username: "asc" }, { banchoId: "asc" }],
            take: validated.limit,
            skip: validated.offset,
        }),
        prisma.user.count({ where }),
    ]);

    return { users: users.map((user) => mapUser(user)), total };
}

export interface SupporterListEntry {
    bancho_id: number;
    username: string;
    avatar_url: string;
}

/** Everyone with the supporter badge, oldest first, for the homepage list. */
const cachedSupporters = unstable_cache(
    async (): Promise<SupporterListEntry[]> => {
        const badges = await prisma.userBadge.findMany({
            where: { badgeName: SUPPORTER_BADGE },
            orderBy: { assignedAt: "asc" },
            select: { userId: true },
        });
        if (badges.length === 0) return [];

        const users = await prisma.user.findMany({
            where: { banchoId: { in: badges.map((badge) => badge.userId) }, ...visibleUserWhere },
            select: { banchoId: true, username: true, avatarUrl: true },
        });
        const byId = new Map(users.map((user) => [user.banchoId, user]));
        return badges.flatMap((badge) => {
            const user = byId.get(badge.userId);
            return user ? [{ bancho_id: user.banchoId, username: user.username, avatar_url: user.avatarUrl }] : [];
        });
    },
    ["supporters"],
    { revalidate: 300 },
);

export async function getSupportersAction(): Promise<SupporterListEntry[]> {
    return cachedSupporters();
}

const cachedHighestStats = unstable_cache(
    async (variant: GameVariant): Promise<HighestStats> => {
        const competitiveWhere = {
            variant,
            rulesetVersion: CURRENT_RULESET_VERSION,
            ppVersion: CURRENT_PP_VERSION,
            ranked: true,
        } as const;
        const [totalUsers, totalGames, maxima] = await Promise.all([
            prisma.user.count({ where: visibleUserWhere }),
            prisma.game.count({ where: { variant, ranked: true } }),
            prisma.game.aggregate({ where: competitiveWhere, _max: { points: true, streak: true, pp: true } }),
        ]);

        return {
            total_users: totalUsers,
            total_games: totalGames,
            highest_points: maxima._max.points ?? 0,
            highest_run_pp: Number(maxima._max.pp ?? 0),
        };
    },
    ["highest-stats"],
    { revalidate: 60 },
);

export async function getHighestStatsAction(variant: GameVariant = "classic"): Promise<HighestStats> {
    return cachedHighestStats(gameVariantSchema.parse(variant));
}
