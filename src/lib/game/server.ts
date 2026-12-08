import { z } from "zod";
import { prisma } from "@/lib/database/prisma";
import { isUniqueConstraintError } from "@/lib/database/errors";
import { UserFacingError } from "@/lib/errors";
import { env } from "@/lib/infra/env";
import { getLobbyRoundState, syncLobbyRun } from "@/lib/multiplayer/lobby-runs";
import { GameMode, GUEST_USER_ID, isContinuousVariant, type GameRunType, type GameVariant } from "./config";
import { isNoGameContentError } from "./content-errors";
import { DAILY_ROUNDS, getDailyChallengeDay, getDailyDate, getNextDailyReset } from "./daily";
import { checkGuess } from "./guess-checker";
import { itemAnswer, itemId, itemSnapshot, loadItemMedia, loadRoundItem } from "./run-content";
import {
    advanceRun,
    answeredRound,
    catchUpDaily,
    correctCount,
    dailyAlreadyPlayedError,
    finishRun,
    isOutOfLives,
    loadRun,
    mistakeCount,
    recordAnswer,
    resultTypeFor,
    roundLimit,
    roundTiming,
    runIdSchema,
    secondsLeft,
    sessionExpiredError,
    startRun,
} from "./run-lifecycle";
import { readRun, withRunLock, writeRun, type GameRun } from "./run-state";
import type { GameRoundAction, GameState } from "./types";

const GUESS_SIMILARITY = 0.5;

const roundActionSchema = z.discriminatedUnion("type", [
    z.object({ type: z.literal("guess"), guess: z.string().max(200).trim() }),
    z.object({ type: z.literal("skip") }),
    z.object({ type: z.literal("timeout") }),
    z.object({ type: z.literal("advance") }),
]);
const guessModeSchema = z.enum([GameMode.Background, GameMode.Audio, GameMode.Skin]);
const dailyGameModeSchema = z.enum([GameMode.Background, GameMode.Audio, GameMode.Skin, GameMode.ScorePp]);
const savedDailySelect = { id: true, runType: true, endReason: true, roundsPlayed: true } as const;

/** Daily media is preloaded by the client, so only other runs send the current round's image or audio. */
async function roundMedia(run: GameRun): Promise<string | undefined> {
    return run.daily ? undefined : loadItemMedia(run.gameMode, run.current.item, run.id);
}

async function loadDailyMedia(run: GameRun): Promise<string[]> {
    return Promise.all(
        Array.from({ length: DAILY_ROUNDS }, async (_, index) =>
            loadItemMedia(run.gameMode, index + 1 === run.round ? run.current.item : (await loadRoundItem(run, index + 1)).item, run.id),
        ),
    );
}

function presentGame(run: GameRun, media: string | undefined, nextMedia?: string): GameState {
    const answered = answeredRound(run);
    const item = run.current.item;
    const over = run.status !== "active";
    return {
        sessionId: run.id,
        pp: run.pp ?? undefined,
        nextMedia,
        currentBeatmap: {
            imageUrl: run.gameMode === GameMode.Audio ? undefined : media,
            audioUrl: run.gameMode === GameMode.Audio ? media : undefined,
            revealed: Boolean(answered),
            title: answered ? itemAnswer(item) : undefined,
            artist: answered && item.type === "mapset" ? item.mapset.artist : undefined,
            mapper: answered && item.type === "mapset" ? item.mapset.mapper : undefined,
            mapsetId: answered ? itemId(item) : undefined,
        },
        score: {
            total: run.points,
            current: answered?.points_earned ?? 0,
            streak: run.streak,
            highestStreak: run.highestStreak,
        },
        rounds: {
            current: run.round,
            total: over && isContinuousVariant(run.variant) ? run.round : roundLimit(run),
            correctGuesses: correctCount(run),
            mistakes: mistakeCount(run),
        },
        timeLeft: secondsLeft(run),
        gameStatus: over ? "finished" : "active",
        variant: run.variant,
        runType: run.runType,
        dailyDay: run.daily?.day,
        lastGuess: answered ? { correct: answered.correct, answer: answered.answer_snapshot, type: answered.result_type } : undefined,
    };
}

async function reloadRun(run: GameRun): Promise<GameRun> {
    return (await readRun(run.id)) ?? run;
}

/**
 * Picks the next round's item with the answered round in the history and saves it once; resume and advance reuse it.
 * Classic excludes every played item, and survival and death exclude only correct ones, because this runs after the
 * current answer is recorded.
 */
async function pickNextRound(run: GameRun): Promise<GameRun> {
    const next = await loadRoundItem(run, run.round + 1).catch(() => null);
    return next ? { ...run, next } : run;
}

export async function startGameForUser(
    userId: number,
    gameMode: GameMode,
    variant: GameVariant = "classic",
    multiplayerLobbyCode?: string,
    runType: GameRunType = "standard",
): Promise<GameState> {
    let media: string | undefined;
    const started = await startRun(
        { userId, gameMode: guessModeSchema.parse(gameMode), variant, runType, lobbyCode: multiplayerLobbyCode },
        {
            resume: async (runId, evenIfOver) => {
                if (evenIfOver) return resumeGameForUser(userId, runId);
                const state = await resumeGameForUser(userId, runId).catch(() => null);
                return state?.gameStatus === "active" ? state : null;
            },
            dailyClockWaitsForMedia: true,
            beforeSave: async (run) => {
                media = await roundMedia(run);
            },
        },
    );
    if ("resumed" in started) return started.resumed;
    const { run } = started;
    return { ...presentGame(run, media), dailyMedia: run.daily ? await loadDailyMedia(run) : undefined };
}

export async function applyGameRoundForUser(userId: number, sessionId: string, action: GameRoundAction): Promise<GameState> {
    const runId = runIdSchema.parse(sessionId);
    const roundAction = roundActionSchema.parse(action);
    return withRunLock(runId, async () => {
        const loaded = await loadRun(runId, userId, "guess");
        if (loaded.status !== "active") throw sessionExpiredError();
        const run = await catchUpDaily(loaded);
        if (run.status !== "active") throw new UserFacingError("Daily challenge is complete");
        if (run.daily?.clockStartedAt === null) throw new UserFacingError("Daily media has not finished loading");
        if (roundAction.type !== "advance" && run.answered) throw new UserFacingError("Already submitted a guess for this round");
        if (roundAction.type === "advance" && !run.answered) {
            throw new UserFacingError("You must make a guess, skip, or let the timer run out before advancing to the next round");
        }

        return roundAction.type === "advance" ? advanceGuessRun(run) : answerGuessRound(run, roundAction);
    });
}

async function answerGuessRound(run: GameRun, action: Exclude<GameRoundAction, { type: "advance" }>): Promise<GameState> {
    const timing = roundTiming(run);
    const guess = action.type === "guess" ? action.guess : "";
    // An empty guess is what the client sends when its timer runs out before anything is typed.
    const resultType = resultTypeFor(run, action.type === "guess" && !guess ? "timeout" : action.type, timing);
    const answered = recordAnswer(
        run,
        {
            resultType,
            correct: checkGuess(guess, itemAnswer(run.current.item), GUESS_SIMILARITY),
            submittedGuess: guess,
            contentSnapshot: itemSnapshot(run.current.item),
        },
        timing,
    );
    const failed = isOutOfLives(answered);
    // Solo runs pick at reveal. Lobbies pick a shared item once everyone is ready to advance.
    const revealed = failed || run.lobby || run.daily || run.round >= roundLimit(run) ? answered : await pickNextRound(answered);
    await writeRun(revealed);
    await syncLobbyRun(revealed, { type: "answered", guess: answeredRound(revealed)!.submitted_guess, finished: failed });

    // Keep the saved next round's media URL on the reveal so the client can preload it before advancing.
    const nextMedia =
        !revealed.lobby && revealed.next && revealed.status === "active"
            ? await loadItemMedia(revealed.gameMode, revealed.next.item, revealed.id).catch(() => undefined)
            : undefined;

    if (!failed) return presentGame(revealed, await roundMedia(revealed), nextMedia);
    await finishRun(run.id, run.userId, "failed");
    return presentGame(await reloadRun(revealed), await roundMedia(revealed), nextMedia);
}

async function advanceGuessRun(run: GameRun): Promise<GameState> {
    if (run.lobby && !(await getLobbyRoundState(run.lobby, run.userId, run.round)).allReady) {
        throw new UserFacingError("Waiting for other players");
    }
    if (isOutOfLives(run)) {
        await finishRun(run.id, run.userId, "failed");
        return presentGame(await reloadRun(run), await roundMedia(run));
    }
    if (run.round >= roundLimit(run)) throw new UserFacingError("Game is complete");

    let next = run.lobby ? undefined : run.next;
    if (!next) {
        try {
            next = await loadRoundItem(run, run.round + 1);
        } catch (error) {
            if (!isContinuousVariant(run.variant) || !isNoGameContentError(error)) throw error;
            await finishRun(run.id, run.userId, "content_exhausted");
            return presentGame(await reloadRun(run), await roundMedia(run));
        }
    }
    // Loading the media before saving means a missing file leaves the run on its revealed round, ready to retry.
    let media: string | undefined;
    if (!run.daily) {
        try {
            media = await loadItemMedia(run.gameMode, next.item, run.id);
        } catch (error) {
            // Drop a broken preview so the retry picks fresh content instead of failing on the same file.
            if (!run.lobby && run.next) await writeRun({ ...run, next: undefined });
            throw error;
        }
    }
    const advanced = await advanceRun({ ...run, next: undefined }, next);
    return presentGame(advanced, media);
}

export async function resumeGameForUser(userId: number, sessionId: string, includeDailyMedia = true): Promise<GameState> {
    const runId = runIdSchema.parse(sessionId);
    let run = await loadRun(runId, userId, "guess");
    if (run.daily && run.status === "active" && run.daily.clockStartedAt !== null) {
        run = await withRunLock(runId, async () => catchUpDaily(await loadRun(runId, userId, "guess")));
    }
    if (run.status === "ending") {
        run = await withRunLock(runId, async () => {
            await finishRun(runId, userId);
            return loadRun(runId, userId, "guess");
        });
    }

    const dailyMedia = includeDailyMedia && run.daily && run.status === "active" ? await loadDailyMedia(run) : undefined;
    const nextMedia =
        !run.lobby && run.next && run.status === "active"
            ? await loadItemMedia(run.gameMode, run.next.item, run.id).catch(() => undefined)
            : undefined;
    return { ...presentGame(run, await roundMedia(run), nextMedia), dailyMedia };
}

/** Starts a daily's clock once the client has preloaded its media. Later calls change nothing. */
export async function beginDailyGameForUser(userId: number, sessionId: string): Promise<GameState> {
    const runId = runIdSchema.parse(sessionId);
    await withRunLock(runId, async () => {
        const run = await loadRun(runId, userId, "guess");
        if (run.status !== "active") throw sessionExpiredError();
        if (!run.daily) throw new UserFacingError("Not a daily session");
        if (run.daily.clockStartedAt !== null) return;
        const now = new Date().toISOString();
        await writeRun({ ...run, startedAt: now, roundStartedAt: now, daily: { ...run.daily, clockStartedAt: now } });
    });
    return resumeGameForUser(userId, runId, false);
}

export async function endGameForUser(userId: number, sessionId: string): Promise<number | null> {
    const runId = runIdSchema.parse(sessionId);
    return withRunLock(runId, async () => {
        const run = await loadRun(runId, userId, "guess");
        if (!run.daily || run.status !== "active") return finishRun(runId, userId, "quit");
        // Leaving a daily early times out its remaining rounds, so the attempt still counts.
        const clockStartedAt = run.daily.clockStartedAt ?? new Date().toISOString();
        return (await catchUpDaily({ ...run, daily: { ...run.daily, clockStartedAt } }, true)).pp;
    });
}

async function readFinishedGuestDaily(sessionId: string): Promise<GameRun> {
    const run = await loadRun(sessionId, GUEST_USER_ID);
    if (!run.daily || run.status !== "ended" || run.round < DAILY_ROUNDS || !run.answered) {
        throw new UserFacingError("Daily result is unavailable");
    }
    return run;
}

export async function getGuestDailyResult(sessionId: string) {
    const run = await readFinishedGuestDaily(runIdSchema.parse(sessionId));
    return {
        sessionId,
        gameMode: run.gameMode,
        day: run.daily!.day,
        points: run.points,
        correct: correctCount(run),
        highestStreak: run.highestStreak,
        totalResponseTimeMs: run.history.reduce((total, round) => total + round.response_time_ms, 0),
        endedAt: run.history.at(-1)!.answered_at,
        outcomes: run.history.map((round) => ({
            correct: round.correct,
            resultType: round.result_type,
            answer: round.answer_snapshot,
            guess: round.submitted_guess,
        })),
    };
}

/** Moves a guest's finished daily onto the account they signed in with, unless that account already played the day. */
export async function claimGuestDailyResult(userId: number, sessionId: string): Promise<string> {
    const guestRun = await readFinishedGuestDaily(runIdSchema.parse(sessionId));
    const key = { userId, dailyDate: getDailyDate(new Date(guestRun.daily!.date)), gameMode: guestRun.gameMode };

    try {
        await prisma.dailyGameAttempt.create({ data: { ...key, sessionId } });
    } catch (error) {
        if (!isUniqueConstraintError(error)) throw error;
        const existing = await prisma.dailyGameAttempt.findUnique({ where: { userId_dailyDate_gameMode: key } });
        if (existing?.sessionId === sessionId) return sessionId;
        const saved = existing
            ? await prisma.game.findUnique({ where: { sessionId: existing.sessionId }, select: savedDailySelect })
            : null;
        const scoreId = completedDailyScoreId(saved);
        if (scoreId) return scoreId;
        throw dailyAlreadyPlayedError();
    }

    await writeRun({ ...guestRun, userId, status: "active", endReason: null, pp: null });
    await finishRun(sessionId, userId, "completed");
    return sessionId;
}

/** The score id of a saved daily that was played to the end. */
function completedDailyScoreId(
    game: { id: bigint; runType: string; endReason: string | null; roundsPlayed: number } | null,
): string | null {
    return game?.runType === "daily" && game.endReason === "completed" && game.roundsPlayed === DAILY_ROUNDS ? game.id.toString() : null;
}

export function getDailyChallengeInfo() {
    const now = new Date();
    return {
        day: getDailyChallengeDay(now, env.DEBUG_DAILY_DAY_OFFSET),
        serverNow: now.getTime(),
        resetAt: getNextDailyReset(now).getTime(),
        debugUnlimitedAttempts: env.DEBUG_DAILY_UNLIMITED_ATTEMPTS,
    };
}

export async function getDailyStatusForUser(userId: number, gameMode: GameMode) {
    gameMode = dailyGameModeSchema.parse(gameMode);
    const dailyDate = getDailyDate(new Date(), env.DEBUG_DAILY_DAY_OFFSET);
    const day = getDailyChallengeDay(dailyDate);
    const attempt = await prisma.dailyGameAttempt.findUnique({
        where: { userId_dailyDate_gameMode: { userId, dailyDate, gameMode } },
    });
    if (!attempt) return { attempted: false as const, resumable: false, scoreId: null, day };

    const saved = await prisma.game.findUnique({ where: { sessionId: attempt.sessionId }, select: savedDailySelect });
    const run = saved ? null : await readRun(attempt.sessionId);
    const resumable = run?.userId === userId && run.status === "active" && run.runType === "daily";
    return { attempted: true as const, resumable, scoreId: completedDailyScoreId(saved), day };
}

export async function getSuggestions(str: string, gamemode: GameMode): Promise<string[]> {
    gamemode = guessModeSchema.parse(gamemode);
    if (!str || str.length < 2) return [];

    const needle = str.toLocaleLowerCase();
    const sortSuggestions = (values: string[]) =>
        values
            .sort((a, b) => {
                const normalizedA = a.toLocaleLowerCase();
                const normalizedB = b.toLocaleLowerCase();
                const prefixDifference = Number(!normalizedA.startsWith(needle)) - Number(!normalizedB.startsWith(needle));
                if (prefixDifference !== 0) return prefixDifference;
                const positionDifference = normalizedA.indexOf(needle) - normalizedB.indexOf(needle);
                return positionDifference !== 0 ? positionDifference : normalizedA.localeCompare(normalizedB);
            })
            .slice(0, 5);

    if (gamemode === GameMode.Skin) {
        const results = await prisma.skin.findMany({
            where: { name: { contains: str } },
            select: { name: true },
            distinct: ["name"],
        });
        return sortSuggestions(results.map(({ name }) => name));
    }
    const results = await prisma.mapsetData.findMany({
        where: { title: { contains: str } },
        select: { title: true },
        distinct: ["title"],
    });
    return sortSuggestions(results.flatMap(({ title }) => (title ? [title] : [])));
}
