import { z } from "zod";
import { isUniqueConstraintError } from "@/lib/database/errors";
import { prisma } from "@/lib/database/prisma";
import { UserFacingError } from "@/lib/errors";
import { env } from "@/lib/infra/env";
import { isCurrentLobbyMatch, joinLobbyMatch, syncLobbyRun, withLobbyUserLock } from "@/lib/multiplayer/lobby-runs";
import { calculateArcadeScore } from "./arcade-score";
import { canPersistGameResult } from "./completion";
import {
    AUTO_ADVANCE_DELAY_MS,
    GAME_VARIANTS,
    GameMode,
    GUEST_USER_ID,
    getGameRoundLimit,
    getRoundTime,
    getVariantLives,
    isContinuousVariant,
    type GameEndReason,
    type GameRoundResult,
    type GameRunType,
    type GameVariant,
} from "./config";
import { DAILY_CHALLENGE_ALREADY_PLAYED, DAILY_ROUNDS, getDailyChallengeDay, getDailyDate } from "./daily";
import { getOrCreateDailyChallenge } from "./daily-challenges";
import { calculateRunResultPp, saveRunResult } from "./run-results";
import { itemAnswer, itemId, itemSnapshot, loadRoundItem } from "./run-content";
import { deleteRun, readRun, writeRun, type GameRun, type LoadedItem } from "./run-state";
import type { PersistedGameRound } from "./types";
import { CURRENT_PP_VERSION, CURRENT_RULESET_VERSION } from "./versioning";

/** A submission this late after the round's timer is counted as a skip. */
const LATE_SUBMISSION_GRACE_MS = 1000;

const gameModeSchema = z.enum([GameMode.Background, GameMode.Audio, GameMode.Skin, GameMode.ScorePp]);
const variantSchema = z.enum(GAME_VARIANTS);
const runTypeSchema = z.enum(["standard", "daily"]);
export const runIdSchema = z.string().uuid();

/** Guessing modes and score pp share runs but not their APIs, so each only accepts its own runs. */
export type RunFamily = "guess" | "score_pp";

export interface StartRunRequest {
    userId: number;
    gameMode: GameMode;
    variant: GameVariant;
    runType: GameRunType;
    lobbyCode?: string;
}

export interface StartRunHooks<T> {
    /** Resumes an existing run. Unless `evenIfOver`, returns null when that run cannot be played any further. */
    resume(runId: string, evenIfOver: boolean): Promise<T | null>;
    /** Guessing dailies hold their clock until the client has preloaded the day's media. */
    dailyClockWaitsForMedia: boolean;
    /** Runs before the new run is saved; failing here leaves nothing behind. */
    beforeSave?(run: GameRun): Promise<void>;
}

export interface RoundTiming {
    answeredAt: number;
    elapsedMs: number;
}

export interface RoundAnswer {
    resultType: GameRoundResult;
    correct: boolean;
    submittedGuess: string | null;
    contentSnapshot: Record<string, unknown>;
}

export function sessionExpiredError(): UserFacingError {
    return new UserFacingError("Game session not found or expired", "session_expired");
}

function dailyAlreadyPlayedError(): UserFacingError {
    return new UserFacingError(DAILY_CHALLENGE_ALREADY_PLAYED, "daily_already_played");
}

/** A run the user owns and may act on: of the right family, and from the lobby's current match. */
export async function loadRun(runId: string, userId: number, family?: RunFamily): Promise<GameRun> {
    const run = await readRun(runIdSchema.parse(runId));
    if (!run || run.userId !== userId || (userId === GUEST_USER_ID && run.runType !== "daily")) throw sessionExpiredError();
    if (family && (run.gameMode === GameMode.ScorePp) !== (family === "score_pp")) throw sessionExpiredError();
    if (run.lobby && !(await isCurrentLobbyMatch(run.lobby))) {
        throw new UserFacingError("Game session belongs to a previous match", "session_expired");
    }
    return run;
}

export function roundLimit(run: GameRun): number {
    return getGameRoundLimit(run.runType, run.variant);
}

export function roundSeconds(run: GameRun): number {
    return getRoundTime(run.runType);
}

export function correctCount(run: GameRun): number {
    return run.history.filter((round) => round.correct).length;
}

export function mistakeCount(run: GameRun): number {
    return run.history.filter((round) => !round.correct).length;
}

export function isOutOfLives(run: GameRun): boolean {
    return isContinuousVariant(run.variant) && mistakeCount(run) >= getVariantLives(run.variant);
}

/** The current round's result, once it has been answered. */
export function answeredRound(run: GameRun): PersistedGameRound | undefined {
    const last = run.history.at(-1);
    return run.answered && last?.round_number === run.round ? last : undefined;
}

/** When the current round's timer runs out. */
export function roundDeadline(run: GameRun): number {
    return Date.parse(run.roundStartedAt) + roundSeconds(run) * 1000;
}

/** Whole seconds left in the current round, frozen once it is answered and zero once the run is over. */
export function secondsLeft(run: GameRun, now = Date.now()): number {
    if (run.status !== "active") return 0;
    const answered = answeredRound(run);
    const total = roundSeconds(run);
    if (answered) return Math.max(0, total - Math.floor(answered.response_time_ms / 1000));
    if (run.daily?.clockStartedAt === null) return total;
    return Math.max(0, total - Math.floor(Math.max(0, now - Date.parse(run.roundStartedAt)) / 1000));
}

/** Starts a run, or resumes the one the player already has in this lobby match or daily challenge. */
export async function startRun<T>(request: StartRunRequest, hooks: StartRunHooks<T>): Promise<{ run: GameRun } | { resumed: T }> {
    const gameMode = gameModeSchema.parse(request.gameMode);
    const variant = variantSchema.parse(request.variant);
    const runType = runTypeSchema.parse(request.runType);
    if (runType === "daily" && (variant !== "classic" || request.lobbyCode)) {
        throw new UserFacingError("Daily challenges are available in single-player Classic mode only");
    }

    const parsed = { ...request, gameMode, variant, runType };
    return request.lobbyCode ? withLobbyUserLock(request.userId, () => startRunNow(parsed, hooks)) : startRunNow(parsed, hooks);
}

async function startRunNow<T>(request: StartRunRequest, hooks: StartRunHooks<T>): Promise<{ run: GameRun } | { resumed: T }> {
    const { userId, gameMode, variant, runType, lobbyCode } = request;
    const match = lobbyCode ? await joinLobbyMatch(lobbyCode, userId, gameMode, variant) : null;
    if (match?.runId) {
        // Eliminated Battle Royale players stay on their run to follow the survivors.
        const resumed = await hooks.resume(match.runId, match.lobby.battleRoyale);
        if (resumed !== null) return { resumed };
    }
    if (match?.finished) throw new UserFacingError("You have already finished this match");

    const now = new Date();
    const dailyDate = runType === "daily" ? getDailyDate(now, env.DEBUG_DAILY_DAY_OFFSET) : null;
    if (dailyDate && userId !== GUEST_USER_ID && !env.DEBUG_DAILY_UNLIMITED_ATTEMPTS) {
        const attempt = await prisma.dailyGameAttempt.findUnique({ where: { userId_dailyDate_gameMode: { userId, dailyDate, gameMode } } });
        if (attempt) {
            const resumed = await hooks.resume(attempt.sessionId, false);
            if (resumed !== null) return { resumed };
            throw dailyAlreadyPlayedError();
        }
    }

    const dateKey = dailyDate?.toISOString().slice(0, 10);
    const daily = dailyDate
        ? {
              date: dailyDate.toISOString(),
              day: getDailyChallengeDay(dailyDate),
              challengeId: (await getOrCreateDailyChallenge(gameMode, dailyDate)).id,
              clockStartedAt: hooks.dailyClockWaitsForMedia ? null : now.toISOString(),
          }
        : null;
    const lobby = match?.lobby ?? null;
    const startedAt = new Date(match?.startAt ?? now.getTime()).toISOString();
    const content = {
        gameMode,
        variant,
        lobby,
        daily,
        history: [],
        scorePpBatchId: null,
        rulesetVersion: CURRENT_RULESET_VERSION,
        ppVersion: CURRENT_PP_VERSION,
    };
    const current = await loadRoundItem(content, 1);
    const run: GameRun = {
        ...content,
        id: crypto.randomUUID(),
        userId,
        runType,
        ranked: runType !== "daily" && !lobby?.battleRoyale,
        seed: dateKey ? `daily:${dateKey}:${gameMode}` : null,
        configSnapshot: daily
            ? { dailyDay: daily.day, dailyDate: dateKey, debugUnlimitedAttempts: env.DEBUG_DAILY_UNLIMITED_ATTEMPTS }
            : lobby
              ? { multiplayer: { matchId: lobby.matchId }, ...(lobby.battleRoyale && { battleRoyale: true }) }
              : null,
        startedAt,
        scorePpBatchId: current.item.type === "score_pair" ? current.item.pair.batchId : null,
        round: 1,
        current,
        roundStartedAt: startedAt,
        answered: false,
        points: 0,
        streak: 0,
        highestStreak: 0,
        status: "active",
        endReason: null,
        pp: null,
    };

    await hooks.beforeSave?.(run);
    await writeRun(run);
    if (dailyDate && userId !== GUEST_USER_ID) await claimDailyAttempt(run, dailyDate);
    await syncLobbyRun(run, { type: "started" });
    return { run };
}

async function claimDailyAttempt(run: GameRun, dailyDate: Date): Promise<void> {
    const key = { userId: run.userId, dailyDate, gameMode: run.gameMode };
    try {
        if (env.DEBUG_DAILY_UNLIMITED_ATTEMPTS) {
            await prisma.dailyGameAttempt.upsert({
                where: { userId_dailyDate_gameMode: key },
                create: { ...key, sessionId: run.id },
                update: { sessionId: run.id, startedAt: new Date() },
            });
        } else {
            await prisma.dailyGameAttempt.create({ data: { ...key, sessionId: run.id } });
        }
    } catch (error) {
        await deleteRun(run.id);
        if (isUniqueConstraintError(error)) throw dailyAlreadyPlayedError();
        throw error;
    }
}

export function roundTiming(run: GameRun, now = Date.now()): RoundTiming {
    return { answeredAt: now, elapsedMs: Math.max(0, now - Date.parse(run.roundStartedAt)) };
}

/** What a submission counts as: a guess sent after the timer and its grace period is a skip. */
export function resultTypeFor(run: GameRun, requested: GameRoundResult, timing: RoundTiming): GameRoundResult {
    if (requested === "timeout") return "timeout";
    if (requested === "skip" || timing.elapsedMs >= roundSeconds(run) * 1000 + LATE_SUBMISSION_GRACE_MS) return "skip";
    return "guess";
}

/** Scores the current round and adds it to the run's history. Does not save the run. */
export function recordAnswer(run: GameRun, answer: RoundAnswer, timing: RoundTiming): GameRun {
    const limitMs = roundSeconds(run) * 1000;
    const correct = answer.resultType === "guess" && answer.correct;
    const timeLeft = Math.max(0, roundSeconds(run) - Math.floor(timing.elapsedMs / 1000));
    const points = calculateArcadeScore(correct, timeLeft, run.streak);
    const streak = correct ? run.streak + 1 : 0;
    const round: PersistedGameRound = {
        round_number: run.round,
        item_type: run.current.item.type,
        item_id: itemId(run.current.item),
        submitted_guess: answer.resultType === "guess" ? answer.submittedGuess : null,
        answer_snapshot: itemAnswer(run.current.item),
        result_type: answer.resultType,
        correct,
        response_time_ms: Math.min(timing.elapsedMs, limitMs),
        time_limit_ms: limitMs,
        answered_at: new Date(timing.answeredAt).toISOString(),
        points_earned: points,
        streak_before: run.streak,
        streak_after: streak,
        difficulty_snapshot: run.current.difficulty,
        content_snapshot: answer.contentSnapshot,
    };
    return {
        ...run,
        answered: true,
        history: [...run.history, round],
        points: run.points + points,
        streak,
        highestStreak: Math.max(run.highestStreak, streak),
    };
}

/** Saves the run with its next round's item and starts that round's timer. */
export async function advanceRun(run: GameRun, next: LoadedItem, roundStartedAt = Date.now()): Promise<GameRun> {
    const advanced: GameRun = {
        ...run,
        round: run.round + 1,
        current: next,
        roundStartedAt: new Date(roundStartedAt).toISOString(),
        answered: false,
        scorePpBatchId: run.scorePpBatchId ?? (next.item.type === "score_pair" ? next.item.pair.batchId : null),
    };
    await writeRun(advanced);
    await syncLobbyRun(advanced, { type: "advanced" });
    return advanced;
}

/**
 * Times out the daily rounds whose timers ran out while the player was away, moving on after the usual reveal delay.
 * `force` times out every remaining round now. Finishes the run once its last round is done.
 */
export async function catchUpDaily(run: GameRun, force = false): Promise<GameRun> {
    if (!run.daily || run.status !== "active" || run.daily.clockStartedAt === null) return run;
    const now = Date.now();
    const limitMs = roundSeconds(run) * 1000;
    let caughtUp = run;
    for (let round = run.answered ? run.round + 1 : run.round; round <= DAILY_ROUNDS; round++) {
        if (round > caughtUp.round) {
            const nextAt = Date.parse(caughtUp.history.at(-1)!.answered_at) + AUTO_ADVANCE_DELAY_MS;
            if (!force && now < nextAt) break;
            caughtUp = {
                ...caughtUp,
                round,
                current: await loadRoundItem(caughtUp, round),
                roundStartedAt: new Date(force ? now : nextAt).toISOString(),
                answered: false,
            };
        }
        const deadline = roundDeadline(caughtUp);
        if (!force && now < deadline) break;
        caughtUp = recordAnswer(
            caughtUp,
            { resultType: "timeout", correct: false, submittedGuess: null, contentSnapshot: itemSnapshot(caughtUp.current.item) },
            { answeredAt: force ? now : deadline, elapsedMs: limitMs },
        );
    }

    if (caughtUp !== run) await writeRun(caughtUp);
    if (caughtUp.round < DAILY_ROUNDS || !caughtUp.answered) return caughtUp;
    await finishRun(run.id, run.userId, "completed");
    return (await readRun(run.id)) ?? caughtUp;
}

function resolveEndReason(run: GameRun, requested?: GameEndReason): GameEndReason {
    if (run.endReason) return run.endReason;
    if (requested === "quit" && run.variant === "classic" && run.round === roundLimit(run) && run.answered) return "completed";
    if (requested) return requested;
    return run.variant === "classic" ? "completed" : "quit";
}

/**
 * Ends the run and saves it when it counts. Calling it again on an ended run, or one whose save failed, is safe. Returns
 * the run's pp, or null when nothing was saved.
 */
export async function finishRun(runId: string, userId: number, requestedReason?: GameEndReason): Promise<number | null> {
    const run = await loadRun(runId, userId);
    if (run.status === "ended") return run.pp;

    const endReason = resolveEndReason(run, requestedReason);
    const ending: GameRun = { ...run, status: "ending", endReason };
    await writeRun(ending);

    if (!canPersistGameResult({ variant: run.variant, currentRound: run.round, hasGuessedCurrentRound: run.answered }, roundLimit(run))) {
        const ended: GameRun = { ...ending, status: "ended" };
        await writeRun(ended);
        await syncLobbyRun(ended, { type: "finished", saved: false });
        return null;
    }

    const runPp = await calculateRunResultPp(run);
    // Guest dailies are kept as they are until the player signs in and claims them.
    if (userId === GUEST_USER_ID) {
        await writeRun({ ...ending, status: "ended", pp: runPp });
        return runPp;
    }

    const savedPp = await saveRunResult(ending, endReason, runPp);
    const ended: GameRun = { ...ending, status: "ended", pp: savedPp };
    await writeRun(ended);
    await syncLobbyRun(ended, { type: "finished", saved: true });
    return savedPp;
}
