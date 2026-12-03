import { z } from "zod";
import { UserFacingError } from "@/lib/errors";
import { GameMode, isContinuousVariant, type GameRunType, type GameVariant } from "@/lib/game/config";
import { isNoGameContentError } from "@/lib/game/content-errors";
import { higherScore, itemSnapshot, loadRoundItem, scoreLabel } from "@/lib/game/run-content";
import {
    advanceRun,
    answeredRound,
    catchUpDaily,
    correctCount,
    finishRun,
    isOutOfLives,
    loadRun,
    mistakeCount,
    recordAnswer,
    resultTypeFor,
    roundDeadline,
    roundLimit,
    roundTiming,
    runIdSchema,
    sessionExpiredError,
    startRun,
} from "@/lib/game/run-lifecycle";
import { tryWithRunLock, withRunLock, writeRun, type GameRun, type LoadedItem } from "@/lib/game/run-state";
import { getLobbyRoundState, getLobbyRunIds, syncLobbyRun } from "@/lib/multiplayer/lobby-runs";
import { getBeatmapMaxCombo } from "./beatmap-max-combo";
import type {
    ScorePpPairSnapshot,
    ScorePpPublicPair,
    ScorePpPublicScore,
    ScorePpResolution,
    ScorePpRoundLoad,
    ScorePpRunEndResult,
    ScorePpRunState,
    ScorePpScoreSnapshot,
} from "./types";

const roundSchema = z.number().int().positive();
const pairIdSchema = z.number().int().positive();
const scoreIdSchema = z.string().min(1).max(64).nullable();
const submissionTypeSchema = z.enum(["guess", "skip", "timeout"]);

async function hidePp(score: ScorePpScoreSnapshot): Promise<ScorePpPublicScore> {
    const beatmap = score.beatmap.maxCombo
        ? score.beatmap
        : { ...score.beatmap, maxCombo: await getBeatmapMaxCombo(score.beatmap.beatmapId) };

    return {
        sourceScoreId: score.sourceScoreId,
        player: score.player,
        beatmap,
        mods: score.mods,
        score: score.score,
        accuracy: score.accuracy,
        maxCombo: score.maxCombo,
        statistics: score.statistics,
        endedAt: score.endedAt,
    };
}

export async function toPublicPair(pair: ScorePpPairSnapshot): Promise<ScorePpPublicPair> {
    const [left, right] = await Promise.all([hidePp(pair.left), hidePp(pair.right)]);
    return { id: pair.id, left, right };
}

function currentPair(run: GameRun): ScorePpPairSnapshot {
    if (run.current.item.type !== "score_pair") throw sessionExpiredError();
    return run.current.item.pair;
}

/** Classic ends on its last round, survival and death once the lives are gone. */
function isTerminal(run: GameRun): boolean {
    return (run.variant === "classic" && run.round >= roundLimit(run)) || isOutOfLives(run);
}

/** In a lobby, a round's answer stays hidden until every remaining player has submitted. */
async function isRoundRevealed(run: GameRun): Promise<boolean> {
    if (!run.lobby || !run.answered) return true;
    return (await getLobbyRoundState(run.lobby, run.userId, run.round)).allSubmitted;
}

function endReasonFor(run: GameRun) {
    return isContinuousVariant(run.variant) && isTerminal(run) ? "failed" : (run.endReason ?? undefined);
}

async function readActiveRun(runId: string, userId: number): Promise<GameRun> {
    const run = await catchUpDaily(await loadRun(runId, userId, "score_pp"));
    if (run.status !== "active") throw sessionExpiredError();
    return run;
}

function resolution(run: GameRun): ScorePpResolution | null {
    const answered = answeredRound(run);
    if (!answered) return null;
    const pair = currentPair(run);
    const selected = answered.content_snapshot?.selectedScoreId;
    return {
        correct: answered.correct,
        resultType: answered.result_type,
        selectedScoreId: typeof selected === "string" ? selected : null,
        higherScoreId: higherScore(pair).sourceScoreId,
        scorePp: { [pair.left.sourceScoreId]: pair.left.pp, [pair.right.sourceScoreId]: pair.right.pp },
        ppGap: pair.ppGap,
        pointsEarned: answered.points_earned,
        totalPoints: run.points,
        streak: run.streak,
        maxStreak: run.highestStreak,
        correctAnswers: correctCount(run),
        mistakes: mistakeCount(run),
        responseTimeMs: answered.response_time_ms,
        terminal: isTerminal(run),
        ...(run.pp !== null ? { runPp: run.pp } : {}),
    };
}

/** The run as the player may see it: while others are still answering, their own result for the round stays hidden. */
async function toRunState(run: GameRun, allSubmitted: boolean): Promise<ScorePpRunState> {
    const withholding = run.answered && !allSubmitted;
    const shownRounds = withholding ? run.history.filter((round) => round.round_number < run.round) : run.history;
    const terminal = !withholding && run.status === "ended";
    const pair = run.status === "active" || run.answered ? await toPublicPair(currentPair(run)) : null;

    return {
        active: withholding || run.status === "active",
        terminal,
        saved: terminal && run.pp !== null,
        submitted: run.answered,
        round: run.round,
        runType: run.runType,
        pair,
        deadlineAt: run.status === "active" && !run.answered && pair ? roundDeadline(run) : null,
        resolution: withholding ? null : resolution(run),
        points: shownRounds.reduce((total, round) => total + round.points_earned, 0),
        streak: shownRounds.at(-1)?.streak_after ?? 0,
        maxStreak: Math.max(0, ...shownRounds.map((round) => round.streak_after)),
        mistakes: shownRounds.filter((round) => !round.correct).length,
        ...(!withholding && run.pp !== null ? { runPp: run.pp } : {}),
    };
}

/** Once a lobby round is revealed, saves every player whose run ended on it, including runs whose owners stopped polling. */
async function finishTerminalLobbyRuns(run: GameRun | null): Promise<void> {
    if (!run?.lobby || !run.answered) return;
    try {
        if (!(await isRoundRevealed(run))) return;
        for (const peer of await getLobbyRunIds(run.lobby)) {
            await tryWithRunLock(peer.runId, async () => {
                try {
                    const peerRun = await loadRun(peer.runId, peer.userId, "score_pp");
                    if (peerRun.status === "ended" || !peerRun.answered || !isTerminal(peerRun) || !(await isRoundRevealed(peerRun)))
                        return;
                    await finishRun(peerRun.id, peer.userId, endReasonFor(peerRun));
                } catch (error) {
                    console.error("Failed to finalize multiplayer Score PP session:", error);
                }
            });
        }
    } catch (error) {
        console.error("Failed to finalize multiplayer Score PP sessions:", error);
    }
}

export async function startScorePpRunForUser(
    userId: number,
    variant: GameVariant,
    multiplayerLobbyCode?: string,
    runType: GameRunType = "standard",
): Promise<string> {
    const started = await startRun(
        { userId, gameMode: GameMode.ScorePp, variant, runType, lobbyCode: multiplayerLobbyCode },
        {
            resume: async (runId, evenIfOver) => {
                if (evenIfOver) return runId;
                const state = await resumeScorePpRunForUser(userId, runId).catch(() => null);
                return state?.active ? runId : null;
            },
            dailyClockWaitsForMedia: false,
        },
    );
    return "resumed" in started ? started.resumed : started.run.id;
}

/** Shows round `round`: the current one while it is unanswered, otherwise the next one once the lobby is ready. */
export async function getScorePpRoundForUser(userId: number, sessionId: string, round: number): Promise<ScorePpRoundLoad> {
    const runId = runIdSchema.parse(sessionId);
    const requestedRound = roundSchema.parse(round);
    return withRunLock(runId, async () => {
        const run = await readActiveRun(runId, userId);
        if (requestedRound !== run.history.length + 1) throw new UserFacingError("Unexpected Score PP round");
        if (!run.answered)
            return { pair: await toPublicPair(currentPair(run)), deadlineAt: roundDeadline(run), terminal: false, saved: false };

        if (run.lobby?.battleRoyale && isTerminal(run)) throw new UserFacingError("Your competitive run has ended");
        if (run.lobby && !(await getLobbyRoundState(run.lobby, userId, run.round)).allReady) {
            throw new UserFacingError("Waiting for other players");
        }
        if (run.round >= roundLimit(run)) throw new UserFacingError("Game is complete");

        let next: LoadedItem;
        try {
            next = await loadRoundItem(run, run.round + 1);
        } catch (error) {
            if (!isNoGameContentError(error)) throw error;
            if (!isContinuousVariant(run.variant)) return { pair: null, deadlineAt: null, terminal: false, saved: false };
            const runPp = await finishRun(runId, userId, "content_exhausted");
            return { pair: null, deadlineAt: null, terminal: true, saved: runPp !== null, runPp: runPp ?? undefined };
        }
        const advanced = await advanceRun(run, next);
        return { pair: await toPublicPair(currentPair(advanced)), deadlineAt: roundDeadline(advanced), terminal: false, saved: false };
    });
}

export async function resumeScorePpRunForUser(userId: number, sessionId: string): Promise<ScorePpRunState> {
    const runId = runIdSchema.parse(sessionId);
    let recovered: GameRun | null = null;
    try {
        return await withRunLock(runId, async () => {
            let run = await catchUpDaily(await loadRun(runId, userId, "score_pp"));
            recovered = run;
            const allSubmitted = await isRoundRevealed(run);
            if (allSubmitted && (run.status === "ending" || (run.status === "active" && run.answered && isTerminal(run)))) {
                await finishRun(runId, userId, endReasonFor(run));
                run = await loadRun(runId, userId, "score_pp");
            }
            return toRunState(run, allSubmitted);
        });
    } finally {
        await finishTerminalLobbyRuns(recovered);
    }
}

export async function endScorePpRunForUser(userId: number, sessionId: string): Promise<ScorePpRunEndResult> {
    const runId = runIdSchema.parse(sessionId);
    let ending: GameRun | null = null;
    try {
        return await withRunLock(runId, async () => {
            const run = await loadRun(runId, userId, "score_pp");
            ending = run;
            if (!(await isRoundRevealed(run))) return { pending: true };
            if (run.status === "ended") return run.pp;
            if (run.daily) return (await catchUpDaily(run, true)).pp;
            return finishRun(runId, userId, isTerminal(run) && isContinuousVariant(run.variant) ? "failed" : (run.endReason ?? "quit"));
        });
    } finally {
        await finishTerminalLobbyRuns(ending);
    }
}

export async function submitScorePpGuessForUser(
    userId: number,
    sessionId: string,
    pairId: number,
    selectedScoreId: string | null,
    submissionType: "guess" | "skip" | "timeout" = selectedScoreId === null ? "timeout" : "guess",
): Promise<ScorePpResolution | null> {
    const runId = runIdSchema.parse(sessionId);
    const parsedPairId = pairIdSchema.parse(pairId);
    const parsedSelectedScoreId = scoreIdSchema.parse(selectedScoreId);
    const requested = submissionTypeSchema.parse(submissionType);
    if (requested === "guess" && !parsedSelectedScoreId) throw new UserFacingError("A score choice is required");
    if (requested !== "guess" && parsedSelectedScoreId)
        throw new UserFacingError("Skip and timeout submissions cannot include a score choice");

    let submitted: GameRun | null = null;
    try {
        return await withRunLock(runId, async () => {
            const run = await readActiveRun(runId, userId);
            if (run.answered) throw new UserFacingError("Already submitted a choice for this round");
            const pair = currentPair(run);
            if (pair.id !== parsedPairId) throw new UserFacingError("Score pair does not belong to the current round");
            if (
                parsedSelectedScoreId &&
                parsedSelectedScoreId !== pair.left.sourceScoreId &&
                parsedSelectedScoreId !== pair.right.sourceScoreId
            ) {
                throw new UserFacingError("Selected score does not belong to this pair");
            }

            const timing = roundTiming(run);
            const resultType = resultTypeFor(run, requested, timing);
            const chosenId = resultType === "guess" ? parsedSelectedScoreId : null;
            const chosen = chosenId === pair.left.sourceScoreId ? pair.left : chosenId === pair.right.sourceScoreId ? pair.right : null;
            const answered = recordAnswer(
                run,
                {
                    resultType,
                    correct: chosenId === higherScore(pair).sourceScoreId,
                    submittedGuess: chosen ? scoreLabel(chosen) : null,
                    contentSnapshot: { ...itemSnapshot(run.current.item), selectedScoreId: chosenId },
                },
                timing,
            );
            await writeRun(answered);
            submitted = answered;
            const terminal = isTerminal(answered);
            await syncLobbyRun(answered, {
                type: "answered",
                guess: chosen ? (chosen === pair.left ? "Score A" : "Score B") : null,
                finished: terminal,
            });

            if (!(await isRoundRevealed(answered))) return null;
            if (!terminal) return resolution(answered);
            await finishRun(runId, userId, isContinuousVariant(run.variant) ? "failed" : undefined);
            return resolution(await loadRun(runId, userId, "score_pp"));
        });
    } finally {
        await finishTerminalLobbyRuns(submitted);
    }
}
