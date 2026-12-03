import { Prisma } from "@/generated/prisma/client";
import { isWriteConflictError } from "@/lib/database/errors";
import { prisma } from "@/lib/database/prisma";
import type { GameEndReason } from "./config";
import { getItemStats } from "./content-stats";
import { calculateEmpiricalDifficulty, calculateProfilePp, calculateRunPp } from "./performance-points";
import type { GameRun } from "./run-state";

const TRANSACTION_RETRY_LIMIT = 4;
const PROFILE_RUN_LIMIT = 100;

function toPrismaJson(value: Record<string, unknown> | null): Prisma.InputJsonValue | undefined {
    return value ? (JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue) : undefined;
}

async function withTransactionRetry<T>(operation: () => Promise<T>, attempt = 0): Promise<T> {
    try {
        return await operation();
    } catch (error) {
        if (!isWriteConflictError(error) || attempt >= TRANSACTION_RETRY_LIMIT) throw error;
        await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
        return withTransactionRetry(operation, attempt + 1);
    }
}

/** The run's pp; unranked runs are worth nothing. Classic weighs each item by how players do on it now. */
export async function calculateRunResultPp(run: GameRun): Promise<number> {
    if (!run.ranked) return 0;
    if (run.variant !== "classic") return calculateRunPp(run.history, run.variant);
    const stats = await getItemStats(
        run.gameMode,
        run.rulesetVersion,
        run.ppVersion,
        run.history.map((round) => round.item_id),
    );
    return calculateRunPp(
        run.history.map((round) => ({ ...round, item_stats: stats.get(`${round.item_type}:${round.item_id}`) })),
        run.variant,
    );
}

/**
 * Saves a finished run with its rounds, adds them to the content stats and updates the player's totals. Saving twice is
 * safe: the second save returns the first one's pp.
 */
export async function saveRunResult(run: GameRun, endReason: GameEndReason, runPp: number): Promise<number> {
    const rounds = run.history;
    const skipCount = rounds.filter((round) => round.result_type === "skip").length;
    const timeoutCount = rounds.filter((round) => round.result_type === "timeout").length;
    const correctCount = rounds.filter((round) => round.correct).length;
    const totalResponseTimeMs = rounds.reduce((total, round) => total + round.response_time_ms, 0);
    const { id: sessionId, userId, gameMode, variant, rulesetVersion, ppVersion, ranked } = run;

    return withTransactionRetry(() =>
        prisma.$transaction(
            async (tx) => {
                const existingGame = await tx.game.findUnique({ where: { sessionId } });
                if (existingGame) return Number(existingGame.pp);

                const savedGame = await tx.game.create({
                    data: {
                        sessionId,
                        userId,
                        gameMode,
                        points: run.points,
                        streak: run.highestStreak,
                        variant,
                        runType: run.runType,
                        challengeId: run.daily?.challengeId ?? null,
                        seed: run.seed,
                        configSnapshot: toPrismaJson(run.configSnapshot),
                        ranked,
                        rulesetVersion,
                        ppVersion,
                        pp: runPp,
                        roundsPlayed: rounds.length,
                        correctCount,
                        skipCount,
                        timeoutCount,
                        totalResponseTimeMs,
                        startedAt: new Date(run.startedAt),
                        endReason,
                    },
                });

                if (rounds.length > 0) {
                    await tx.gameRound.createMany({
                        data: rounds.map((round) => ({
                            gameId: savedGame.id,
                            roundNumber: round.round_number,
                            itemType: round.item_type,
                            itemId: round.item_id,
                            submittedGuess: round.submitted_guess,
                            answerSnapshot: round.answer_snapshot,
                            resultType: round.result_type,
                            correct: round.correct,
                            responseTimeMs: round.response_time_ms,
                            timeLimitMs: round.time_limit_ms,
                            answeredAt: new Date(round.answered_at),
                            pointsEarned: round.points_earned,
                            streakBefore: round.streak_before,
                            streakAfter: round.streak_after,
                            difficultySnapshot: round.difficulty_snapshot,
                            contentSnapshot: toPrismaJson(round.content_snapshot),
                        })),
                    });
                }

                if (!ranked) return runPp;

                for (const round of rounds) {
                    const statKey = { gameMode, itemType: round.item_type, itemId: round.item_id, rulesetVersion, ppVersion };
                    const contribution = await tx.contentStatContribution.createMany({
                        data: [
                            {
                                userId,
                                ...statKey,
                                correct: round.correct,
                                resultType: round.result_type,
                                responseTimeMs: round.response_time_ms,
                            },
                        ],
                        skipDuplicates: true,
                    });
                    // Each player counts once per item, however often they see it.
                    if (contribution.count === 0) continue;

                    const stats = await tx.contentStat.findUnique({
                        where: { gameMode_itemType_itemId_rulesetVersion_ppVersion: statKey },
                        select: { appearances: true, correctCount: true, totalResponseTimeMs: true, fastestCorrectMs: true },
                    });
                    const nextDifficulty = calculateEmpiricalDifficulty({
                        appearances: Number(stats?.appearances ?? 0) + 1,
                        correct_count: Number(stats?.correctCount ?? 0) + (round.correct ? 1 : 0),
                        total_response_time_ms: Number(stats?.totalResponseTimeMs ?? 0) + round.response_time_ms,
                    });
                    const fastestCorrectMs = round.correct
                        ? Math.min(stats?.fastestCorrectMs ?? round.response_time_ms, round.response_time_ms)
                        : undefined;

                    await tx.contentStat.upsert({
                        where: { gameMode_itemType_itemId_rulesetVersion_ppVersion: statKey },
                        create: {
                            ...statKey,
                            appearances: 1,
                            correctCount: round.correct ? 1 : 0,
                            skipCount: round.result_type === "skip" ? 1 : 0,
                            timeoutCount: round.result_type === "timeout" ? 1 : 0,
                            totalResponseTimeMs: round.response_time_ms,
                            fastestCorrectMs: round.correct ? round.response_time_ms : null,
                            empiricalDifficulty: nextDifficulty,
                        },
                        update: {
                            appearances: { increment: 1 },
                            correctCount: { increment: round.correct ? 1 : 0 },
                            skipCount: { increment: round.result_type === "skip" ? 1 : 0 },
                            timeoutCount: { increment: round.result_type === "timeout" ? 1 : 0 },
                            totalResponseTimeMs: { increment: round.response_time_ms },
                            ...(fastestCorrectMs === undefined ? {} : { fastestCorrectMs }),
                            empiricalDifficulty: nextDifficulty,
                        },
                    });
                }

                const achievementKey = { userId, gameMode, variant, rulesetVersion, ppVersion };
                const [existingAchievement, topRuns] = await Promise.all([
                    tx.userAchievement.findUnique({ where: { userId_gameMode_variant_rulesetVersion_ppVersion: achievementKey } }),
                    tx.game.findMany({
                        where: { ...achievementKey, ranked: true, pp: { gt: 0 } },
                        select: { pp: true },
                        orderBy: [{ pp: "desc" }, { endedAt: "asc" }],
                        take: PROFILE_RUN_LIMIT,
                    }),
                ]);
                const profilePp = calculateProfilePp(
                    topRuns.map(({ pp }) => Number(pp)),
                    variant,
                );

                await tx.userAchievement.upsert({
                    where: { userId_gameMode_variant_rulesetVersion_ppVersion: achievementKey },
                    create: {
                        ...achievementKey,
                        totalScore: run.points,
                        gamesPlayed: 1,
                        roundsPlayed: rounds.length,
                        totalCorrect: correctCount,
                        totalSkips: skipCount,
                        totalTimeouts: timeoutCount,
                        totalResponseTimeMs,
                        highestStreak: run.highestStreak,
                        highestScore: run.points,
                        bestRunPp: runPp,
                        profilePp,
                        lastPlayed: savedGame.endedAt,
                    },
                    update: {
                        totalScore: { increment: run.points },
                        gamesPlayed: { increment: 1 },
                        roundsPlayed: { increment: rounds.length },
                        totalCorrect: { increment: correctCount },
                        totalSkips: { increment: skipCount },
                        totalTimeouts: { increment: timeoutCount },
                        totalResponseTimeMs: { increment: totalResponseTimeMs },
                        highestStreak: Math.max(existingAchievement?.highestStreak ?? 0, run.highestStreak),
                        highestScore: Math.max(existingAchievement?.highestScore ?? 0, run.points),
                        bestRunPp: Math.max(Number(existingAchievement?.bestRunPp ?? 0), runPp),
                        profilePp,
                        lastPlayed: savedGame.endedAt,
                    },
                });

                return runPp;
            },
            { isolationLevel: "Serializable" },
        ),
    );
}
