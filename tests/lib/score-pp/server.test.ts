import { beforeEach, describe, expect, mock, test } from "bun:test";
import { GameMode } from "@/lib/game/config";
import type { GameRun, LoadedItem } from "@/lib/game/run-state";
import type { PersistedGameRound } from "@/lib/game/types";
import type { LobbyRunUpdate } from "@/lib/multiplayer/lobby-runs";
import type { ScorePpPairSnapshot } from "@/lib/score-pp/types";

const sessionId = "00000000-0000-4000-8000-000000000001";
const peerSessionId = "00000000-0000-4000-8000-000000000002";
const runs = new Map<string, GameRun>();
const heldLocks = new Set<string>();
const savedWhileHolding: { id: string; held: string[] }[] = [];
let lobbyPlayers: { userId: number; runId: string }[] = [];
let lobbyFinished = false;
let allSubmitted = false;

const pair: ScorePpPairSnapshot = {
    id: 102,
    batchId: "batch-1",
    left: {
        sourceScoreId: "score-left",
        player: { userId: 1, username: "Left", avatarUrl: "", globalRank: null },
        beatmap: {
            beatmapId: 1,
            beatmapsetId: 11,
            artist: "Artist",
            title: "Track",
            difficultyName: "Hard",
            starRating: 5,
            maxCombo: 100,
            backgroundUrl: "",
            beatmapUrl: "",
        },
        mods: [],
        score: "1000000",
        accuracy: 1,
        maxCombo: 100,
        statistics: { great: 100, ok: 0, meh: 0, miss: 0 },
        pp: 120,
        endedAt: "2026-01-01T00:00:00.000Z",
    },
    right: {
        sourceScoreId: "score-right",
        player: { userId: 2, username: "Right", avatarUrl: "", globalRank: null },
        beatmap: {
            beatmapId: 2,
            beatmapsetId: 22,
            artist: "Artist",
            title: "Track",
            difficultyName: "Hard",
            starRating: 5,
            maxCombo: 100,
            backgroundUrl: "",
            beatmapUrl: "",
        },
        mods: [],
        score: "900000",
        accuracy: 0.99,
        maxCombo: 90,
        statistics: { great: 90, ok: 10, meh: 0, miss: 0 },
        pp: 100,
        endedAt: "2026-01-01T00:00:00.000Z",
    },
    ppGap: 20,
};

function pairItem(snapshot = pair, difficulty = 1.37): LoadedItem {
    return { item: { type: "score_pair", pair: snapshot }, difficulty };
}

const lobbyRoundState = () => ({
    allSubmitted,
    submitted: true,
    ready: false,
    allReady: false,
    submittedCount: 1,
    readyCount: 0,
    participantCount: 2,
});
const getLobbyRoundStateMock = mock(async () => lobbyRoundState());
const syncLobbyRunMock = mock(async (run: GameRun, update: LobbyRunUpdate) => void [run, update]);
const saveRunResultMock = mock(async (run: GameRun) => {
    savedWhileHolding.push({ id: run.id, held: [...heldLocks] });
    return 37;
});
const selectStoredScorePpPairMock = mock(async (round?: number) => (void round, pair as ScorePpPairSnapshot | null));
const getDailyRoundItemMock = mock(async (_challengeId: string, _gameMode: GameMode, round: number) =>
    pairItem({ ...pair, id: 200 + round }),
);
const dailyAttemptCreateMock = mock(async (args: { data: Record<string, unknown> }) => args.data);
const dailyAttemptFindUniqueMock = mock(async () => null as { sessionId: string } | null);

async function withHeldLock<T>(runId: string, action: () => Promise<T>): Promise<T> {
    heldLocks.add(runId);
    try {
        return await action();
    } finally {
        heldLocks.delete(runId);
    }
}

mock.module("@/lib/game/run-state", () => ({
    readRun: async (id: string) => runs.get(id) ?? null,
    writeRun: async (run: GameRun) => void runs.set(run.id, run),
    deleteRun: async (id: string) => void runs.delete(id),
    withRunLock: async <T>(id: string, action: () => Promise<T>) => {
        if (heldLocks.has(id)) throw new Error("Action in progress, please wait");
        return withHeldLock(id, action);
    },
    tryWithRunLock: async (id: string, action: () => Promise<void>) => {
        if (!heldLocks.has(id)) await withHeldLock(id, action);
    },
}));
mock.module("@/lib/game/run-results", () => ({ calculateRunResultPp: async () => 37, saveRunResult: saveRunResultMock }));
mock.module("@/lib/multiplayer/lobby-runs", () => ({
    withLobbyUserLock: (_userId: number, start: () => Promise<unknown>) => start(),
    joinLobbyMatch: async () => ({
        lobby: { code: "ABC123", matchId: "match-1", battleRoyale: false },
        startAt: null,
        runId: lobbyPlayers[0]?.runId ?? null,
        finished: lobbyFinished,
    }),
    isCurrentLobbyMatch: async () => true,
    getLobbyRoundState: getLobbyRoundStateMock,
    getOrCreateLobbyRound: async <T>(_lobby: unknown, _round: number, create: () => Promise<T>) => create(),
    getLobbyRunIds: async () => lobbyPlayers,
    syncLobbyRun: syncLobbyRunMock,
}));
mock.module("@/lib/score-pp/store", () => ({
    selectStoredScorePpPair: selectStoredScorePpPairMock,
    getStoredScorePpPairsByIds: mock(async () => []),
}));
mock.module("@/lib/game/content-stats", () => ({
    getItemDifficulty: async () => 1.37,
    getItemStats: async () => new Map(),
    getStoredDifficulties: async () => new Map(),
}));
mock.module("@/lib/game/daily-challenges", () => ({
    getOrCreateDailyChallenge: async () => ({ id: "daily-challenge" }),
    getDailyRoundItem: getDailyRoundItemMock,
}));
mock.module("@/lib/game/mapsets", () => ({ pickRandomMapset: async () => null, pickRandomSkin: async () => null }));
mock.module("@/lib/media/media-data", () => ({ getMediaData: async () => "" }));
mock.module("@/lib/infra/env", () => ({
    env: { DEBUG_DAILY_REUSE_CHECK: false, DEBUG_DAILY_DAY_OFFSET: 0, DEBUG_DAILY_UNLIMITED_ATTEMPTS: false },
}));
mock.module("@/lib/database/prisma", () => ({
    prisma: {
        dailyGameAttempt: { create: dailyAttemptCreateMock, upsert: mock(async () => ({})), findUnique: dailyAttemptFindUniqueMock },
    },
}));
mock.module("@/lib/score-pp/beatmap-max-combo", () => ({ getBeatmapMaxCombo: mock(async () => 100) }));

const { endScorePpRunForUser, getScorePpRoundForUser, resumeScorePpRunForUser, startScorePpRunForUser, submitScorePpGuessForUser } =
    await import("@/lib/score-pp/server");

function missedRound(round: number): PersistedGameRound {
    return {
        round_number: round,
        item_type: "score_pair",
        item_id: 100 + round,
        submitted_guess: "Wrong choice",
        answer_snapshot: "Higher score",
        result_type: "guess",
        correct: false,
        response_time_ms: 1000,
        time_limit_ms: 30_000,
        answered_at: new Date().toISOString(),
        points_earned: -20,
        streak_before: 0,
        streak_after: 0,
        difficulty_snapshot: 1,
        content_snapshot: null,
    };
}

/** A survival lobby run on round 3 with two misses, so one more ends it. */
function makeRun(overrides: Partial<GameRun> = {}): GameRun {
    return {
        id: sessionId,
        userId: 1,
        gameMode: GameMode.ScorePp,
        variant: "survival",
        runType: "standard",
        ranked: true,
        rulesetVersion: 1,
        ppVersion: 1,
        seed: null,
        configSnapshot: null,
        startedAt: new Date().toISOString(),
        lobby: { code: "ABC123", matchId: "match-1", battleRoyale: false },
        daily: null,
        scorePpBatchId: "batch-1",
        round: 3,
        current: pairItem(),
        roundStartedAt: new Date().toISOString(),
        answered: false,
        history: [missedRound(1), missedRound(2)],
        points: -40,
        streak: 0,
        highestStreak: 0,
        status: "active",
        endReason: null,
        pp: null,
        ...overrides,
    };
}

function prepareTwoPlayerRound(): void {
    runs.set(sessionId, makeRun());
    runs.set(peerSessionId, makeRun({ id: peerSessionId, userId: 2 }));
    lobbyPlayers = [
        { userId: 1, runId: sessionId },
        { userId: 2, runId: peerSessionId },
    ];
    const submittedUsers = new Set<number>();
    syncLobbyRunMock.mockImplementation(async (run, update) => {
        if (update.type === "answered" && run.round === 3) submittedUsers.add(run.userId);
        allSubmitted = submittedUsers.size === 2;
    });
}

describe("Score PP runs", () => {
    beforeEach(() => {
        runs.clear();
        runs.set(sessionId, makeRun());
        heldLocks.clear();
        savedWhileHolding.length = 0;
        lobbyPlayers = [];
        lobbyFinished = false;
        allSubmitted = false;
        saveRunResultMock.mockClear();
        selectStoredScorePpPairMock.mockReset().mockResolvedValue(pair);
        getDailyRoundItemMock.mockClear();
        dailyAttemptCreateMock.mockReset().mockImplementation(async (args) => args.data);
        dailyAttemptFindUniqueMock.mockReset().mockResolvedValue(null);
        getLobbyRoundStateMock.mockReset().mockImplementation(async () => lobbyRoundState());
        syncLobbyRunMock.mockReset().mockImplementation(async () => {});
    });

    test("refuses to restart a finished lobby run but resumes one still awaiting its reveal", async () => {
        lobbyFinished = true;
        lobbyPlayers = [{ userId: 1, runId: sessionId }];
        runs.set(sessionId, makeRun({ answered: true, history: [missedRound(1), missedRound(2), missedRound(3)] }));
        expect(await startScorePpRunForUser(1, "survival", "ABC123")).toBe(sessionId);

        runs.set(sessionId, makeRun({ status: "ended" }));
        await expect(startScorePpRunForUser(1, "survival", "ABC123")).rejects.toThrow("already finished");
        expect(runs.size).toBe(1);
        expect(syncLobbyRunMock).not.toHaveBeenCalled();
    });

    test("starts a non-ranked five-round daily on its scheduled first pair and claims the attempt", async () => {
        runs.clear();
        const startedId = await startScorePpRunForUser(1, "classic", undefined, "daily");
        const started = runs.get(startedId)!;

        expect(started).toMatchObject({ runType: "daily", ranked: false, round: 1, scorePpBatchId: "batch-1" });
        expect(started.seed).toMatch(/^daily:\d{4}-\d{2}-\d{2}:score_pp$/);
        expect(started.daily).toMatchObject({ challengeId: "daily-challenge" });
        expect(started.daily?.clockStartedAt).not.toBeNull();
        expect(dailyAttemptCreateMock.mock.calls[0]?.[0].data).toMatchObject({
            userId: 1,
            gameMode: GameMode.ScorePp,
            sessionId: startedId,
        });

        const loaded = await getScorePpRoundForUser(1, startedId, 1);
        expect(loaded.pair?.id).toBe(201);
        expect(selectStoredScorePpPairMock).not.toHaveBeenCalled();
    });

    test("times out all unanswered daily rounds on exit", async () => {
        runs.set(
            sessionId,
            makeRun({
                lobby: null,
                variant: "classic",
                runType: "daily",
                ranked: false,
                seed: "daily:2026-01-01:score_pp",
                daily: {
                    date: "2026-01-01T00:00:00.000Z",
                    day: 1,
                    challengeId: "daily-challenge",
                    clockStartedAt: new Date().toISOString(),
                },
                round: 2,
                history: [missedRound(1)],
                points: -20,
            }),
        );

        expect(await endScorePpRunForUser(1, sessionId)).toBe(37);
        const ended = runs.get(sessionId)!;
        expect(ended).toMatchObject({ status: "ended", round: 5, runType: "daily" });
        expect(ended.history).toHaveLength(5);
        expect(ended.history.at(-1)).toMatchObject({ round_number: 5, result_type: "timeout", correct: false });
    });

    test("withholds a terminal answer until everyone submits, then reveals it with the frozen pair difficulty", async () => {
        const loaded = await getScorePpRoundForUser(1, sessionId, 3);
        expect(loaded.pair?.id).toBe(pair.id);

        expect(await submitScorePpGuessForUser(1, sessionId, pair.id, "score-right", "guess")).toBeNull();
        expect(runs.get(sessionId)?.history.at(-1)?.difficulty_snapshot).toBe(1.37);
        expect(saveRunResultMock).not.toHaveBeenCalled();

        const waiting = await resumeScorePpRunForUser(1, sessionId);
        expect(waiting).toMatchObject({
            active: true,
            terminal: false,
            saved: false,
            submitted: true,
            points: -40,
            streak: 0,
            maxStreak: 0,
            mistakes: 2,
            resolution: null,
        });
        expect(waiting.runPp).toBeUndefined();
        expect(await endScorePpRunForUser(1, sessionId)).toEqual({ pending: true });
        expect(saveRunResultMock).not.toHaveBeenCalled();

        allSubmitted = true;
        const revealed = await resumeScorePpRunForUser(1, sessionId);
        expect(saveRunResultMock).toHaveBeenCalledTimes(1);
        expect(revealed).toMatchObject({ active: false, terminal: true, saved: true, runPp: 37 });
        expect(revealed.resolution).toMatchObject({
            correct: false,
            resultType: "guess",
            selectedScoreId: "score-right",
            higherScoreId: "score-left",
            scorePp: { "score-left": 120, "score-right": 100 },
            mistakes: 3,
            terminal: true,
            runPp: 37,
        });
    });

    test("loads the next pair with a fresh difficulty once the round is answered", async () => {
        runs.set(
            sessionId,
            makeRun({ lobby: null, round: 2, answered: true, history: [missedRound(1), { ...missedRound(2), correct: true }] }),
        );

        const loaded = await getScorePpRoundForUser(1, sessionId, 3);

        expect(loaded.pair?.id).toBe(pair.id);
        expect(runs.get(sessionId)).toMatchObject({ round: 3, answered: false, current: { difficulty: 1.37 } });
        expect(selectStoredScorePpPairMock.mock.calls[0]?.[0]).toBe(3);
    });

    test("the last submission saves a terminal peer without holding the submitter's lock", async () => {
        prepareTwoPlayerRound();

        expect(await submitScorePpGuessForUser(1, sessionId, pair.id, "score-right", "guess")).toBeNull();
        expect(saveRunResultMock).not.toHaveBeenCalled();

        const result = await submitScorePpGuessForUser(2, peerSessionId, pair.id, "score-left", "guess");

        expect(result).toMatchObject({ correct: true, terminal: false });
        expect(runs.get(sessionId)).toMatchObject({ status: "ended", pp: 37 });
        expect(runs.get(peerSessionId)?.status).toBe("active");
        expect(savedWhileHolding).toEqual([{ id: sessionId, held: [sessionId] }]);
        expect(heldLocks.size).toBe(0);
    });

    test("an in-flight state request saves its terminal run after the last submitter skips its lock", async () => {
        prepareTwoPlayerRound();
        expect(await submitScorePpGuessForUser(1, sessionId, pair.id, "score-right", "guess")).toBeNull();

        let notifyStateRead!: () => void;
        const stateRead = new Promise<void>((resolve) => {
            notifyStateRead = resolve;
        });
        let releaseState!: () => void;
        const pausedState = new Promise<void>((resolve) => {
            releaseState = resolve;
        });
        let pauseNextState = true;
        getLobbyRoundStateMock.mockImplementation(async () => {
            const state = lobbyRoundState();
            if (pauseNextState) {
                pauseNextState = false;
                notifyStateRead();
                await pausedState;
            }
            return state;
        });

        const inFlightState = resumeScorePpRunForUser(1, sessionId);
        await stateRead;
        try {
            await submitScorePpGuessForUser(2, peerSessionId, pair.id, "score-left", "guess");
            expect(runs.get(sessionId)?.pp).toBeNull();
        } finally {
            releaseState();
            await inFlightState;
        }

        expect((await inFlightState).resolution).toBeNull();
        expect(runs.get(sessionId)?.pp).toBe(37);
        expect(savedWhileHolding).toEqual([{ id: sessionId, held: [sessionId] }]);
        expect(heldLocks.size).toBe(0);
    });
});
