import { afterEach, beforeEach, describe, expect, mock, setSystemTime, test } from "bun:test";
import { unwrap, type ActionResult } from "@/lib/action-result";
import { GameMode } from "@/lib/game/config";
import type { GameRun, LoadedItem } from "@/lib/game/run-state";
import type { MapsetDataWithTags, PersistedGameRound } from "@/lib/game/types";
import { MediaUnavailableError } from "@/lib/media/media-format";
import type { MultiplayerLobby } from "@/lib/multiplayer/multiplayer";
import { createGuestDailyAccessToken, getGuestDailyCookieName } from "@/lib/game/guest-daily-access";

const sessionId = "00000000-0000-4000-8000-000000000000";
const userId = 123;
const answer = "Test Map";

function mapset(mapsetId: number, title: string, filename: string): MapsetDataWithTags {
    return {
        mapset_id: mapsetId,
        title,
        artist: "Artist",
        mapper: "Mapper",
        image_filename: `${filename}.webp`,
        audio_filename: `${filename}.mp3`,
    };
}

function mapsetItem(mapsetId: number, title: string, filename: string, difficulty = 1): LoadedItem {
    return { item: { type: "mapset", mapset: mapset(mapsetId, title, filename) }, difficulty };
}

const contentStatFindManyMock = mock(
    async () => [] as Array<{ itemType: string; itemId: number; appearances: bigint; correctCount: bigint; totalResponseTimeMs: bigint }>,
);
const contentStatFindUniqueMock = mock(
    async () => null as { appearances: bigint; correctCount: bigint; totalResponseTimeMs: bigint; fastestCorrectMs: number | null } | null,
);
const contentStatUpsertMock = mock(async () => ({}));
const contentStatContributionCreateManyMock = mock(
    async (args: {
        data: Array<{
            userId: number;
            gameMode: GameMode;
            itemType: "mapset" | "skin";
            itemId: number;
            rulesetVersion: number;
            ppVersion: number;
            correct: boolean;
            resultType: "guess" | "skip" | "timeout";
            responseTimeMs: number;
        }>;
        skipDuplicates: boolean;
    }) => {
        void args;
        return { count: 1 };
    },
);
const gameFindUniqueMock = mock(
    async () => null as { id: bigint; runType?: string; endReason?: string | null; roundsPlayed?: number } | null,
);
const dailyGameAttemptCreateMock = mock(async (args: { data: Record<string, unknown> }) => args.data);
const dailyGameAttemptUpsertMock = mock(async (args: { create: Record<string, unknown> }) => args.create);
const dailyGameAttemptFindUniqueMock = mock(async () => null as { sessionId: string } | null);
const gameCreateMock = mock(async (args: { data: { pp: number; [key: string]: unknown } }) => ({
    id: 1n,
    endedAt: new Date(),
    ...args.data,
}));
const gameFindManyMock = mock(async () => [{ pp: 50 }]);
const gameRoundCreateManyMock = mock(
    async (args: {
        data: Array<{ difficultySnapshot: number | null; answeredAt: Date | null; resultType: string; [key: string]: unknown }>;
    }) => {
        void args;
        return { count: 1 };
    },
);
const userAchievementFindUniqueMock = mock(async () => null as { highestStreak: number; highestScore: number; bestRunPp: number } | null);
const userAchievementUpsertMock = mock(async (args: { create: { profilePp: number; [key: string]: unknown }; [key: string]: unknown }) => {
    void args;
    return {};
});
const txMock = {
    contentStat: { findUnique: contentStatFindUniqueMock, upsert: contentStatUpsertMock },
    contentStatContribution: { createMany: contentStatContributionCreateManyMock },
    game: { findUnique: gameFindUniqueMock, create: gameCreateMock, findMany: gameFindManyMock },
    gameRound: { createMany: gameRoundCreateManyMock },
    dailyGameAttempt: {
        create: dailyGameAttemptCreateMock,
        upsert: dailyGameAttemptUpsertMock,
        findUnique: dailyGameAttemptFindUniqueMock,
    },
    userAchievement: { findUnique: userAchievementFindUniqueMock, upsert: userAchievementUpsertMock },
};
const transactionMock = mock(async (operation: (tx: typeof txMock) => Promise<unknown>) => operation(txMock));
const prismaMock = {
    contentStat: { findMany: contentStatFindManyMock, findUnique: contentStatFindUniqueMock },
    game: { findUnique: gameFindUniqueMock },
    dailyGameAttempt: {
        create: dailyGameAttemptCreateMock,
        upsert: dailyGameAttemptUpsertMock,
        findUnique: dailyGameAttemptFindUniqueMock,
    },
    $transaction: transactionMock,
};
const pickRandomMapsetMock = mock(async (_gameMode: GameMode, _excludedIds: number[]): Promise<MapsetDataWithTags | null> => {
    void _gameMode;
    void _excludedIds;
    return mapset(2, "Next Map", "next");
});
const getMediaUrlMock = mock(async (_gameMode: GameMode, filename: string | null) =>
    filename === "next.webp" ? "/mapsets/backgrounds/next.webp" : "/mapsets/backgrounds/current.webp",
);
const authMock = mock(async (): Promise<{ user: { banchoId: number } } | null> => ({ user: { banchoId: userId } }));

const redisValues = new Map<string, string>();
const cookieValues = new Map<string, string>();
const cookiesMock = mock(async () => ({
    get: (name: string) => {
        const value = cookieValues.get(name);
        return value ? { value } : undefined;
    },
    set: (name: string, value: string) => cookieValues.set(name, value),
}));
const redisSetMock = mock(async (key: string, value: string, options?: { condition?: string }) => {
    if (options?.condition === "NX" && redisValues.has(key)) return null;
    redisValues.set(key, value);
    return "OK";
});
const redisClientMock = {
    get: mock(async (key: string) => redisValues.get(key) ?? null),
    set: redisSetMock,
    eval: mock(async (_script: string, options: { keys: string[] }) => (redisValues.delete(options.keys[0]) ? 1 : 0)),
    del: mock(async (...keys: string[]) => keys.filter((key) => redisValues.delete(key)).length),
    sRem: mock(async () => 0),
    publish: mock(async () => 0),
};

mock.module("@/lib/auth/auth", () => ({ auth: authMock }));
mock.module("@/lib/infra/lockdown", () => ({ isLockedForUser: async () => false }));
mock.module("next/headers", () => ({ cookies: cookiesMock }));
mock.module("@/lib/game/mapsets", () => ({ pickRandomMapset: pickRandomMapsetMock, pickRandomSkin: mock(async () => null) }));
mock.module("@/lib/game/daily-challenges", () => ({
    getOrCreateDailyChallenge: async () => ({ id: "daily-challenge" }),
    getDailyRoundItem: async (_challengeId: string, _gameMode: GameMode, round: number) =>
        mapsetItem(100 + round, `Daily ${round}`, `daily-${round}`),
}));
mock.module("@/lib/media/media-data", () => ({ getMediaUrl: getMediaUrlMock }));
mock.module("@/lib/database/prisma", () => ({ prisma: prismaMock }));
mock.module("@/lib/infra/redis", () => ({ default: redisClientMock }));
mock.module("server-only", () => ({}));

/** Calls an action the way clients do, turning a failed result into a thrown ActionError. */
function unwrapped<A extends unknown[], T>(action: (...args: A) => Promise<ActionResult<T>>): (...args: A) => Promise<T> {
    return (...args) => unwrap(action(...args));
}

const gameActions = await import("@/actions/game-server");
const { getGuestDailyResultAction } = gameActions;
const beginDailyGameAction = unwrapped(gameActions.beginDailyGameAction);
const claimGuestDailyResultAction = unwrapped(gameActions.claimGuestDailyResultAction);
const endGameAction = unwrapped(gameActions.endGameAction);
const resumeGameAction = unwrapped(gameActions.resumeGameAction);
const startGameAction = unwrapped(gameActions.startGameAction);
const applyGameRoundAction = unwrapped(gameActions.applyGameRoundAction);
const { applyGameRoundForUser, startGameForUser } = await import("@/lib/game/server");
const { markMultiplayerRoundReady, newLobbyPlayer, readMultiplayerLobby, writeMultiplayerLobby } =
    await import("@/lib/multiplayer/multiplayer");

async function seedPlayingLobby(playerIds = [userId]): Promise<MultiplayerLobby> {
    const lobby: MultiplayerLobby = {
        code: "ROOM123",
        name: "Test lobby",
        maxPlayers: 2,
        private: true,
        hostId: userId,
        gameMode: GameMode.Background,
        variant: "classic",
        status: "playing",
        createdAt: new Date().toISOString(),
        matchId: "match-1",
        startAt: Date.parse("2026-01-01T00:00:05.000Z"),
        setupVersion: 0,
        notice: null,
        players: playerIds.map((id) => newLobbyPlayer({ userId: id, username: `Player ${id}`, avatarUrl: null })),
        messages: [],
    };
    await writeMultiplayerLobby(lobby);
    return lobby;
}

function makeRun(overrides: Partial<GameRun> = {}): GameRun {
    return {
        id: sessionId,
        userId,
        gameMode: GameMode.Background,
        variant: "classic",
        runType: "standard",
        ranked: true,
        rulesetVersion: 1,
        ppVersion: 1,
        seed: null,
        configSnapshot: null,
        startedAt: new Date().toISOString(),
        lobby: null,
        daily: null,
        scorePpBatchId: null,
        round: 1,
        current: mapsetItem(1, answer, "current"),
        roundStartedAt: new Date().toISOString(),
        answered: false,
        history: [],
        points: 100,
        streak: 0,
        highestStreak: 0,
        status: "active",
        endReason: null,
        pp: null,
        ...overrides,
    };
}

function dailyRun(overrides: Partial<GameRun> = {}): GameRun {
    return makeRun({
        runType: "daily",
        ranked: false,
        daily: { date: "2026-01-01T00:00:00.000Z", day: 1, challengeId: "daily-challenge", clockStartedAt: new Date().toISOString() },
        current: mapsetItem(101, "Daily 1", "daily-1"),
        ...overrides,
    });
}

function answeredRound(round: number, overrides: Partial<PersistedGameRound> = {}): PersistedGameRound {
    return {
        round_number: round,
        item_type: "mapset",
        item_id: 100 + round,
        submitted_guess: `Daily ${round}`,
        answer_snapshot: `Daily ${round}`,
        result_type: "guess",
        correct: true,
        response_time_ms: 5000,
        time_limit_ms: 30000,
        answered_at: new Date().toISOString(),
        points_earned: 150,
        streak_before: round - 1,
        streak_after: round,
        difficulty_snapshot: 1,
        content_snapshot: null,
        ...overrides,
    };
}

function putRun(run: GameRun): void {
    redisValues.set(`game_run:${run.id}`, JSON.stringify(run));
}

function storedRun(id = sessionId): GameRun {
    return JSON.parse(redisValues.get(`game_run:${id}`)!) as GameRun;
}

beforeEach(() => {
    redisValues.clear();
    cookieValues.clear();
    contentStatFindManyMock.mockReset().mockResolvedValue([]);
    contentStatFindUniqueMock.mockReset().mockResolvedValue(null);
    contentStatUpsertMock.mockReset().mockResolvedValue({});
    contentStatContributionCreateManyMock.mockReset().mockResolvedValue({ count: 1 });
    gameFindUniqueMock.mockReset().mockResolvedValue(null);
    dailyGameAttemptCreateMock.mockReset().mockImplementation(async (args) => args.data);
    dailyGameAttemptUpsertMock.mockReset().mockImplementation(async (args) => args.create);
    dailyGameAttemptFindUniqueMock.mockReset().mockResolvedValue(null);
    gameCreateMock.mockReset().mockImplementation(async (args) => ({ id: 1n, endedAt: new Date(), ...args.data }));
    gameFindManyMock.mockReset().mockResolvedValue([{ pp: 50 }]);
    gameRoundCreateManyMock.mockReset().mockImplementation(async () => ({ count: 1 }));
    userAchievementFindUniqueMock.mockReset().mockResolvedValue(null);
    userAchievementUpsertMock.mockReset().mockImplementation(async () => ({}));
    transactionMock.mockReset().mockImplementation(async (operation) => operation(txMock));
    pickRandomMapsetMock.mockReset().mockResolvedValue(mapset(2, "Next Map", "next"));
    getMediaUrlMock
        .mockReset()
        .mockImplementation(async (_gameMode, filename) =>
            filename === "next.webp" ? "/mapsets/backgrounds/next.webp" : "/mapsets/backgrounds/current.webp",
        );
    authMock.mockReset().mockResolvedValue({ user: { banchoId: userId } });
    redisSetMock.mockClear();
    setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
});

afterEach(() => setSystemTime());

describe("game server lifecycle", () => {
    test("rejects regular game actions for Score PP runs", async () => {
        putRun(makeRun({ gameMode: GameMode.ScorePp }));

        await expect(applyGameRoundAction(sessionId, { type: "guess", guess: answer })).rejects.toThrow(
            "Game session not found or expired",
        );
        await expect(resumeGameAction(sessionId)).rejects.toThrow("Game session not found or expired");
        await expect(endGameAction(sessionId)).rejects.toThrow("Game session not found or expired");
    });

    test("penalizes skips, timeouts, and expired guesses even when the answer normalizes to empty", async () => {
        for (const [action, elapsedMs, type] of [
            [{ type: "skip" }, 1000, "skip"],
            [{ type: "guess", guess: "wrong answer" }, 40_000, "skip"],
            [{ type: "timeout" }, 40_000, "timeout"],
        ] as const) {
            putRun(
                makeRun({
                    points: 0,
                    current: mapsetItem(1, "!!!", "current"),
                    roundStartedAt: new Date(Date.now() - elapsedMs).toISOString(),
                }),
            );

            const result = await applyGameRoundAction(sessionId, action);
            expect(result.lastGuess).toMatchObject({ correct: false, type });
            expect(result.score.total).toBe(-50);
            expect(result.rounds.correctGuesses).toBe(0);
        }
    });

    test("freezes each round's difficulty when its item is chosen and keeps it through finalization", async () => {
        contentStatFindUniqueMock.mockResolvedValue({
            appearances: 100n,
            correctCount: 20n,
            totalResponseTimeMs: 2_400_000n,
            fastestCorrectMs: null,
        });
        pickRandomMapsetMock.mockResolvedValueOnce(mapset(1, answer, "current"));
        const started = await startGameAction(GameMode.Background, "survival");

        contentStatFindUniqueMock.mockResolvedValue({
            appearances: 100n,
            correctCount: 95n,
            totalResponseTimeMs: 400_000n,
            fastestCorrectMs: null,
        });
        await applyGameRoundAction(started.sessionId, { type: "guess", guess: answer });
        await applyGameRoundAction(started.sessionId, { type: "advance" });
        contentStatFindUniqueMock.mockResolvedValue({
            appearances: 100n,
            correctCount: 20n,
            totalResponseTimeMs: 2_400_000n,
            fastestCorrectMs: null,
        });
        await applyGameRoundAction(started.sessionId, { type: "guess", guess: "Next Map" });
        await endGameAction(started.sessionId);

        expect(gameRoundCreateManyMock.mock.calls[0]?.[0].data.map((round) => round.difficultySnapshot)).toEqual([1.456, 0.75]);
    });

    test("rejects invalid game settings before creating a session", async () => {
        await expect(startGameAction("invalid" as GameMode, "classic")).rejects.toThrow();
        expect(pickRandomMapsetMock).not.toHaveBeenCalled();
    });

    test("starts a five-round daily run and claims the user-mode attempt", async () => {
        const started = await startGameAction(GameMode.Background, "classic", "daily");
        const stored = storedRun(started.sessionId);

        expect(started.rounds.total).toBe(5);
        expect(started.runType).toBe("daily");
        expect(stored.runType).toBe("daily");
        expect(stored.ranked).toBe(false);
        expect(stored.daily).toMatchObject({ challengeId: "daily-challenge", clockStartedAt: null });
        expect(dailyGameAttemptCreateMock.mock.calls[0]?.[0].data).toMatchObject({
            userId,
            gameMode: GameMode.Background,
            sessionId: started.sessionId,
        });
    });

    test("issues a browser-bound cookie for an unauthenticated daily run", async () => {
        authMock.mockResolvedValueOnce(null);

        const started = await startGameAction(GameMode.Background, "classic", "daily");

        expect(cookieValues.has(getGuestDailyCookieName(started.sessionId))).toBe(true);
        expect(dailyGameAttemptCreateMock).not.toHaveBeenCalled();
    });

    test("denies guest daily result access without its browser cookie", async () => {
        await expect(getGuestDailyResultAction(sessionId)).rejects.toThrow("Game session not found or expired");
    });

    test("resumes an existing active daily session instead of claiming another attempt", async () => {
        putRun(dailyRun({ round: 3, current: mapsetItem(103, "Daily 3", "daily-3"), history: [answeredRound(1), answeredRound(2)] }));
        dailyGameAttemptFindUniqueMock.mockResolvedValue({ sessionId });

        const resumed = await startGameAction(GameMode.Background, "classic", "daily");

        expect(resumed.sessionId).toBe(sessionId);
        expect(resumed.rounds.current).toBe(3);
        expect(dailyGameAttemptCreateMock).not.toHaveBeenCalled();
    });

    test("returns the existing completed daily score when a guest claim conflicts", async () => {
        putRun(
            dailyRun({
                userId: 0,
                status: "ended",
                round: 5,
                answered: true,
                history: [1, 2, 3, 4, 5].map((round) => answeredRound(round)),
            }),
        );
        cookieValues.set(getGuestDailyCookieName(sessionId), createGuestDailyAccessToken(sessionId));
        dailyGameAttemptCreateMock.mockRejectedValueOnce({ code: "P2002" });
        dailyGameAttemptFindUniqueMock.mockResolvedValueOnce({ sessionId: "previous-daily-session" });
        gameFindUniqueMock.mockResolvedValueOnce({ id: 42n, runType: "daily", endReason: "completed", roundsPlayed: 5 });

        await expect(claimGuestDailyResultAction(sessionId)).resolves.toBe("42");
    });

    test("does not redirect a conflicting guest claim to an incomplete daily attempt", async () => {
        putRun(
            dailyRun({
                userId: 0,
                status: "ended",
                round: 5,
                answered: true,
                history: [1, 2, 3, 4, 5].map((round) => answeredRound(round)),
            }),
        );
        cookieValues.set(getGuestDailyCookieName(sessionId), createGuestDailyAccessToken(sessionId));
        dailyGameAttemptCreateMock.mockRejectedValueOnce({ code: "P2002" });
        dailyGameAttemptFindUniqueMock.mockResolvedValueOnce({ sessionId: "incomplete-daily-session" });
        gameFindUniqueMock.mockResolvedValueOnce({ id: 42n, runType: "daily", endReason: "completed", roundsPlayed: 4 });

        await expect(claimGuestDailyResultAction(sessionId)).rejects.toMatchObject({ code: "daily_already_played" });
    });

    test("counts unplayed daily rounds as timeouts when leaving", async () => {
        putRun(
            dailyRun({
                points: 0,
                daily: { date: "2026-01-01T00:00:00.000Z", day: 1, challengeId: "daily-challenge", clockStartedAt: null },
            }),
        );

        const result = await endGameAction(sessionId);
        const ended = storedRun();

        expect(result).toBe(0);
        expect(ended.status).toBe("ended");
        expect(ended.round).toBe(5);
        expect(ended.history).toHaveLength(5);
        expect(ended.history[0]).toMatchObject({ result_type: "timeout", correct: false, round_number: 1, response_time_ms: 30000 });
    });

    test("shares the lobby's first-round start time and resumes the active run", async () => {
        const lobby = await seedPlayingLobby();
        setSystemTime(new Date("2026-01-01T00:00:10.000Z"));

        const first = await startGameForUser(userId, GameMode.Background, "classic", "room123");
        setSystemTime(new Date("2026-01-01T00:00:15.000Z"));
        const second = await startGameForUser(userId, GameMode.Background, "classic", "room123");

        const run = storedRun(first.sessionId);
        const sharedStartedAt = new Date("2026-01-01T00:00:05.000Z").toISOString();

        expect(second.sessionId).toBe(first.sessionId);
        expect(first.timeLeft).toBe(25);
        expect(second.timeLeft).toBe(20);
        expect(run.startedAt).toBe(sharedStartedAt);
        expect(run.roundStartedAt).toBe(sharedStartedAt);
        expect(run.ranked).toBe(true);
        expect(run.lobby).toEqual({ code: "ROOM123", matchId: "match-1", battleRoyale: false });
        expect((await readMultiplayerLobby(lobby.code))?.players[0]?.scoreSessionId).toBe(first.sessionId);
    });

    test("shares a different map in round two of a two-player Classic lobby", async () => {
        const otherUserId = userId + 1;
        const lobby = await seedPlayingLobby([userId, otherUserId]);
        const pool = [mapset(1, answer, "current"), mapset(2, "Next Map", "next")];
        pickRandomMapsetMock.mockImplementation(
            async (_gameMode, excludedIds) => pool.find((candidate) => !excludedIds.includes(candidate.mapset_id)) ?? null,
        );

        setSystemTime(new Date("2026-01-01T00:00:10.000Z"));
        const first = await startGameForUser(userId, lobby.gameMode, lobby.variant, lobby.code);
        const second = await startGameForUser(otherUserId, lobby.gameMode, lobby.variant, lobby.code);
        const firstReveal = await applyGameRoundForUser(userId, first.sessionId, { type: "skip" });
        const secondReveal = await applyGameRoundForUser(otherUserId, second.sessionId, { type: "skip" });
        expect(firstReveal.currentBeatmap.mapsetId).toBe(1);
        expect(secondReveal.currentBeatmap.mapsetId).toBe(1);

        // Simulate a player run saved with an eager preview.
        const secondRun = storedRun(second.sessionId);
        putRun({ ...secondRun, next: secondRun.current });

        await markMultiplayerRoundReady(lobby.code, userId, 1, lobby.matchId);
        await expect(applyGameRoundForUser(userId, first.sessionId, { type: "advance" })).rejects.toThrow("Waiting for other players");
        const picksBeforeEveryoneWasReady = pickRandomMapsetMock.mock.calls.length;
        await markMultiplayerRoundReady(lobby.code, otherUserId, 1, lobby.matchId);

        const firstNext = await applyGameRoundForUser(userId, first.sessionId, { type: "advance" });
        const secondNext = await applyGameRoundForUser(otherUserId, second.sessionId, { type: "advance" });
        expect(firstNext.rounds.current).toBe(2);
        expect(secondNext.rounds.current).toBe(2);
        expect(firstNext.currentBeatmap.imageUrl).toBe("/mapsets/backgrounds/next.webp");
        expect(secondNext.currentBeatmap.imageUrl).toBe(firstNext.currentBeatmap.imageUrl);
        expect(picksBeforeEveryoneWasReady).toBe(1);
        expect(pickRandomMapsetMock).toHaveBeenCalledTimes(2);
    });

    test("rejects a run from a previous multiplayer match", async () => {
        await seedPlayingLobby();
        putRun(makeRun({ lobby: { code: "ROOM123", matchId: "old-match", battleRoyale: false } }));

        await expect(resumeGameAction(sessionId)).rejects.toThrow("Game session belongs to a previous match");
        await expect(applyGameRoundAction(sessionId, { type: "guess", guess: answer })).rejects.toThrow(
            "Game session belongs to a previous match",
        );
    });

    test("keeps a survival result retryable on media failure and saves it on content exhaustion", async () => {
        putRun(makeRun({ variant: "survival" }));

        const answered = await applyGameRoundAction(sessionId, { type: "guess", guess: answer });
        expect(answered.lastGuess?.correct).toBe(true);
        expect(pickRandomMapsetMock.mock.calls.map(([, excludedIds]) => excludedIds)).toEqual([[1]]);
        expect(storedRun()).toMatchObject({ answered: true, round: 1 });

        getMediaUrlMock.mockRejectedValueOnce(new MediaUnavailableError());
        await expect(applyGameRoundAction(sessionId, { type: "advance" })).rejects.toThrow(new MediaUnavailableError().message);
        const recovered = await resumeGameAction(sessionId);
        expect(recovered.gameStatus).toBe("active");
        expect(recovered.rounds.current).toBe(1);
        expect(recovered.currentBeatmap.revealed).toBe(true);
        expect(recovered.score.total).toBe(answered.score.total);
        expect(gameCreateMock).not.toHaveBeenCalled();

        pickRandomMapsetMock.mockResolvedValueOnce(null);
        const finished = await applyGameRoundAction(sessionId, { type: "advance" });

        expect(finished.gameStatus).toBe("finished");
        expect(transactionMock).toHaveBeenCalledTimes(1);
        expect(gameCreateMock).toHaveBeenCalledTimes(1);
        expect(gameCreateMock.mock.calls[0]?.[0].data.endReason).toBe("content_exhausted");
        expect(Number(gameCreateMock.mock.calls[0]?.[0].data.pp)).toBeGreaterThan(0);
        expect(gameRoundCreateManyMock).toHaveBeenCalledTimes(1);
        expect(gameRoundCreateManyMock.mock.calls[0]?.[0].data[0]?.difficultySnapshot).toBe(1);
        expect(contentStatContributionCreateManyMock).toHaveBeenCalledTimes(1);
        expect(contentStatUpsertMock).toHaveBeenCalledTimes(1);
        expect(userAchievementUpsertMock).toHaveBeenCalledTimes(1);
        expect(Number(userAchievementUpsertMock.mock.calls[0]?.[0].create.profilePp)).toBeGreaterThan(0);
        expect(storedRun().status).toBe("ended");
    });

    test("survival puts missed items back in the pool and ends on the third miss", async () => {
        putRun(makeRun({ variant: "survival" }));

        for (let mistakes = 1; mistakes <= 2; mistakes++) {
            const failedGuess = await applyGameRoundAction(sessionId, { type: "guess", guess: "wrong answer" });
            expect(failedGuess.gameStatus).toBe("active");
            expect(failedGuess.rounds.mistakes).toBe(mistakes);
            await applyGameRoundAction(sessionId, { type: "advance" });
        }

        const thirdMistake = await applyGameRoundAction(sessionId, { type: "guess", guess: "wrong answer" });
        expect(thirdMistake.gameStatus).toBe("finished");
        expect(thirdMistake.rounds.mistakes).toBe(3);
        expect(pickRandomMapsetMock.mock.calls.map(([, excludedIds]) => excludedIds)).toEqual([[], []]);
        expect(transactionMock).toHaveBeenCalledTimes(1);
        expect(gameCreateMock).toHaveBeenCalledTimes(1);
    });

    test("classic keeps every played item out of the pool", async () => {
        putRun(makeRun());

        await applyGameRoundAction(sessionId, { type: "guess", guess: "wrong answer" });
        await applyGameRoundAction(sessionId, { type: "advance" });

        expect(pickRandomMapsetMock.mock.calls[0]?.[1]).toEqual([1]);
    });

    test("picks the next classic map after the answer and excludes the current one", async () => {
        // The picker takes the first pool item that is not excluded, so a pick made before the current map is in
        // the history would repeat it.
        const pool = [mapset(1, answer, "current"), mapset(2, "Next Map", "next")];
        pickRandomMapsetMock.mockImplementation(async (_gameMode: GameMode, excludedIds: number[]) => {
            void _gameMode;
            return pool.find((candidate) => !excludedIds.includes(candidate.mapset_id)) ?? null;
        });

        const started = await startGameAction(GameMode.Background, "classic");
        expect(storedRun(started.sessionId).current.item).toMatchObject({ type: "mapset", mapset: { mapset_id: 1 } });
        expect(storedRun(started.sessionId).next).toBeUndefined();

        const revealed = await applyGameRoundAction(started.sessionId, { type: "guess", guess: answer });
        expect(pickRandomMapsetMock.mock.calls.at(-1)?.[1]).toEqual([1]);
        expect(storedRun(started.sessionId).next?.item).toMatchObject({ type: "mapset", mapset: { mapset_id: 2 } });
        expect(revealed.nextMedia).toBe("/mapsets/backgrounds/next.webp");

        const resumed = await resumeGameAction(started.sessionId);
        expect(resumed.nextMedia).toBe("/mapsets/backgrounds/next.webp");
        expect(pickRandomMapsetMock).toHaveBeenCalledTimes(2);

        const next = await applyGameRoundAction(started.sessionId, { type: "advance" });
        expect(next.rounds.current).toBe(2);
        expect(storedRun(started.sessionId).current.item).toMatchObject({ type: "mapset", mapset: { mapset_id: 2 } });
        expect(pickRandomMapsetMock).toHaveBeenCalledTimes(2);
    });

    test("counts only the first difficulty sample from a user for an item", async () => {
        contentStatContributionCreateManyMock.mockResolvedValueOnce({ count: 0 });
        putRun(makeRun({ variant: "survival" }));

        await applyGameRoundAction(sessionId, { type: "guess", guess: answer });
        await endGameAction(sessionId);

        expect(contentStatContributionCreateManyMock).toHaveBeenCalledTimes(1);
        expect(contentStatContributionCreateManyMock.mock.calls[0]?.[0]).toMatchObject({
            data: [
                {
                    userId,
                    gameMode: GameMode.Background,
                    itemType: "mapset",
                    itemId: 1,
                    rulesetVersion: 1,
                    ppVersion: 1,
                    correct: true,
                },
            ],
            skipDuplicates: true,
        });
        // The reveal pick samples the next item's difficulty once; the save still skips this user's sample.
        expect(contentStatFindUniqueMock).toHaveBeenCalledTimes(1);
        expect(contentStatUpsertMock).not.toHaveBeenCalled();
    });

    test("keeps arcade score separate from pp in survival mode", async () => {
        putRun(makeRun({ variant: "survival", points: 0 }));

        const correct = await applyGameRoundAction(sessionId, { type: "guess", guess: answer });
        expect(correct.score.total).toBe(160);
        expect(correct.pp).toBeUndefined();

        await applyGameRoundAction(sessionId, { type: "advance" });
        const afterMistake = await applyGameRoundAction(sessionId, { type: "guess", guess: "wrong answer" });
        const pp = await endGameAction(sessionId);

        expect(afterMistake.score.total).toBe(110);
        expect(pp).toBeGreaterThan(0);
        expect(gameCreateMock.mock.calls[0]?.[0].data.points).toBe(110);
    });

    test("advances after a skip and shows the next round's media", async () => {
        putRun(makeRun());

        const skipped = await applyGameRoundAction(sessionId, { type: "skip" });

        expect(skipped.currentBeatmap).toMatchObject({ revealed: true, title: answer, artist: "Artist", mapper: "Mapper", mapsetId: 1 });
        expect(skipped.lastGuess?.type).toBe("skip");
        expect(storedRun().answered).toBe(true);

        const next = await applyGameRoundAction(sessionId, { type: "advance" });
        expect(next.rounds.current).toBe(2);
        expect(next.currentBeatmap.revealed).toBe(false);
        expect(next.currentBeatmap.title).toBeUndefined();
        expect(next.currentBeatmap.imageUrl).toBe("/mapsets/backgrounds/next.webp");
    });

    test("rejects advancing before a reveal and awards each round only once", async () => {
        putRun(makeRun({ points: 0 }));
        await expect(applyGameRoundAction(sessionId, { type: "advance" })).rejects.toThrow("before advancing");

        const answered = await applyGameRoundAction(sessionId, { type: "guess", guess: answer });
        expect(answered.currentBeatmap.revealed).toBe(true);
        expect(answered.rounds.correctGuesses).toBe(1);
        await expect(applyGameRoundAction(sessionId, { type: "guess", guess: answer })).rejects.toThrow("Already submitted");

        const next = await applyGameRoundAction(sessionId, { type: "advance" });
        expect(next.rounds.current).toBe(2);
        expect(next.rounds.correctGuesses).toBe(1);
        expect(next.score.total).toBe(answered.score.total);
        expect(next.currentBeatmap.revealed).toBe(false);
    });

    test("does not advance a classic run past its last round", async () => {
        putRun(makeRun({ round: 15, answered: true, history: [answeredRound(15)] }));

        await expect(applyGameRoundAction(sessionId, { type: "advance" })).rejects.toThrow("Game is complete");
        expect(pickRandomMapsetMock).not.toHaveBeenCalled();
    });

    test("charges recovered timer time once after answering", async () => {
        setSystemTime(new Date("2026-01-01T00:00:05.000Z"));
        putRun(makeRun({ roundStartedAt: new Date("2026-01-01T00:00:00.000Z").toISOString() }));

        const recovered = await resumeGameAction(sessionId);
        expect(recovered.timeLeft).toBe(25);

        const answered = await applyGameRoundAction(sessionId, { type: "guess", guess: answer });
        expect(answered.timeLeft).toBe(25);

        const savedRound = storedRun().history[0];
        expect(savedRound.response_time_ms).toBe(5000);
        expect(savedRound.result_type).toBe("guess");
        expect(savedRound.answer_snapshot).toBe(answer);
        expect(savedRound.answered_at).toBe("2026-01-01T00:00:05.000Z");

        setSystemTime(new Date("2026-01-01T00:00:20.000Z"));
        expect((await resumeGameAction(sessionId)).timeLeft).toBe(25);
    });

    test("does not rewrite a run while reading its current state", async () => {
        putRun(makeRun());

        await resumeGameAction(sessionId);

        expect(redisSetMock).not.toHaveBeenCalled();
    });

    test("does not save an unanswered classic final round", async () => {
        putRun(makeRun({ round: 15 }));

        await endGameAction(sessionId);

        expect(transactionMock).not.toHaveBeenCalled();
        expect(storedRun().status).toBe("ended");
    });

    test("keeps a failed save pending and retries it safely", async () => {
        putRun(makeRun({ variant: "survival", round: 2, highestStreak: 1 }));
        transactionMock.mockRejectedValueOnce(new Error("database unavailable"));

        await expect(endGameAction(sessionId)).rejects.toThrow("database unavailable");
        expect(storedRun().status).toBe("ending");

        await endGameAction(sessionId);

        expect(transactionMock).toHaveBeenCalledTimes(2);
        expect(gameCreateMock).toHaveBeenCalledTimes(1);
        expect(storedRun().status).toBe("ended");
    });

    test("retries a serializable transaction write conflict while saving", async () => {
        putRun(makeRun({ variant: "survival", round: 2, highestStreak: 1 }));
        transactionMock.mockRejectedValueOnce(Object.assign(new Error("write conflict"), { code: "P2034" }));

        await endGameAction(sessionId);

        expect(transactionMock).toHaveBeenCalledTimes(2);
        expect(gameCreateMock).toHaveBeenCalledTimes(1);
        expect(storedRun().status).toBe("ended");
    });

    test("recovers an ambiguously committed save without counting it twice", async () => {
        putRun(makeRun({ variant: "survival", round: 2, status: "ending", highestStreak: 1 }));
        gameFindUniqueMock.mockResolvedValueOnce({ id: 1n });

        const recovered = await resumeGameAction(sessionId);

        expect(recovered.gameStatus).toBe("finished");
        expect(transactionMock).toHaveBeenCalledTimes(1);
        expect(gameCreateMock).not.toHaveBeenCalled();
        expect(gameRoundCreateManyMock).not.toHaveBeenCalled();
        expect(userAchievementUpsertMock).not.toHaveBeenCalled();
        expect(storedRun().status).toBe("ended");
    });

    test("keeps a frozen difficulty snapshot while retrying a save", async () => {
        putRun(
            makeRun({
                variant: "survival",
                status: "ending",
                answered: true,
                highestStreak: 1,
                history: [answeredRound(1, { item_id: 1, answer_snapshot: answer, difficulty_snapshot: 1.234, points_earned: 0 })],
            }),
        );
        contentStatFindManyMock.mockResolvedValueOnce([
            { itemType: "mapset", itemId: 1, appearances: 100n, correctCount: 0n, totalResponseTimeMs: 3_000_000n },
        ]);

        await resumeGameAction(sessionId);

        expect(gameRoundCreateManyMock.mock.calls[0]?.[0].data[0]?.difficultySnapshot).toBe(1.234);
    });

    test("saves an ended run only once", async () => {
        putRun(makeRun({ variant: "survival", round: 2, highestStreak: 1 }));

        await Promise.allSettled([endGameAction(sessionId), endGameAction(sessionId)]);

        expect(transactionMock).toHaveBeenCalledTimes(1);
        expect(gameCreateMock).toHaveBeenCalledTimes(1);
    });

    test("expires the remaining daily rounds after time offline", async () => {
        putRun(dailyRun());
        setSystemTime(new Date("2026-01-01T00:10:00Z"));

        const resumed = await resumeGameAction(sessionId);

        expect(resumed.gameStatus).toBe("finished");
        expect(resumed.rounds.current).toBe(5);
        const rounds = gameRoundCreateManyMock.mock.calls.at(-1)?.[0].data;
        expect(rounds).toHaveLength(5);
        expect(rounds?.map(({ answeredAt, resultType }) => [answeredAt?.toISOString(), resultType])).toEqual([
            ["2026-01-01T00:00:30.000Z", "timeout"],
            ["2026-01-01T00:01:08.000Z", "timeout"],
            ["2026-01-01T00:01:46.000Z", "timeout"],
            ["2026-01-01T00:02:24.000Z", "timeout"],
            ["2026-01-01T00:03:02.000Z", "timeout"],
        ]);
    });

    test("starts daily time after preloading and never resets an acknowledged timer", async () => {
        const state = await startGameAction(GameMode.Background, "classic", "daily");
        expect(state.dailyMedia).toHaveLength(5);
        setSystemTime(new Date("2026-01-01T00:01:00Z"));
        const ready = await beginDailyGameAction(state.sessionId);
        expect(ready.timeLeft).toBe(30);
        setSystemTime(new Date("2026-01-01T00:01:05Z"));
        expect((await beginDailyGameAction(state.sessionId)).timeLeft).toBe(25);
    });
});
