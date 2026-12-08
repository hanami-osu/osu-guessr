import { beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { GameMode } from "@/lib/game/config";
import type { GameState } from "@/lib/game/types";

Object.assign(process.env, {
    DATABASE_URL: "mysql://root@localhost:3306/test",
    REDIS_URL: "redis://localhost:6379",
    AUTH_SECRET: "test",
    HANAMI_ISSUER: "https://hanami.example.com/api/auth",
    HANAMI_CLIENT_ID: "test",
    OSU_API_KEY: "test",
});

const initialGameState = {
    sessionId: "mock-session-id",
    timeLeft: 10,
    gameStatus: "active" as const,
    runType: "standard" as const,
    variant: "classic" as const,
    score: { total: 0, current: 0, streak: 0, highestStreak: 0 },
    rounds: { current: 1, total: 10, correctGuesses: 0, mistakes: 0 },
    currentBeatmap: { revealed: false },
};
const startGameActionMock = mock(async (): Promise<GameState> => initialGameState);
const beginDailyGameActionMock = mock(async (): Promise<GameState> => initialGameState);
const preloadDailyMediaMock = mock(async (_urls: string[], _audio: boolean) => {
    void _urls;
    void _audio;
});
const cancelPreloadMock = mock((_url: string) => {
    void _url;
});
mock.module("@/lib/game/daily-client", () => ({ preloadDailyMedia: preloadDailyMediaMock, cancelPreload: cancelPreloadMock }));
const applyGameRoundActionMock = mock(async (): Promise<GameState> => ({
    ...initialGameState,
    score: { total: 100, current: 100, streak: 1, highestStreak: 1 },
    lastGuess: { correct: true, answer: "correct answer", type: "guess" as const },
}));
const resumeGameActionMock = mock(async () => initialGameState);
const endGameActionMock = mock(async () => {});
const storageValues = new Map<string, string>();
type WindowEvent = { type: string; persisted?: boolean };

/** Server actions return their value as a successful result; a rejected mock stands in for an unexpected failure. */
function asAction<T>(implementation: (...args: never[]) => Promise<T>) {
    return async (...args: unknown[]) => ({
        ok: true as const,
        value: await (implementation as (...args: unknown[]) => Promise<T>)(...args),
    });
}

mock.module("@/actions/game-server", () => ({
    beginDailyGameAction: asAction(beginDailyGameActionMock),
    startGameAction: asAction(startGameActionMock),
    applyGameRoundAction: asAction(applyGameRoundActionMock),
    endGameAction: asAction(endGameActionMock),
    resumeGameAction: asAction(resumeGameActionMock),
    getSuggestionsAction: asAction(mock(async () => [])),
}));

let GameClient: typeof import("@/lib/game/client").GameClient;

describe("GameClient", () => {
    let events: { onStateUpdate: ReturnType<typeof mock>; onError: ReturnType<typeof mock> };
    let windowListeners: Map<string, Set<(event: WindowEvent) => void>>;

    beforeAll(async () => {
        ({ GameClient } = await import("@/lib/game/client"));
    });

    beforeEach(() => {
        storageValues.clear();
        windowListeners = new Map();
        Object.defineProperty(globalThis, "window", {
            configurable: true,
            value: {
                location: { reload: mock() },
                addEventListener: (type: string, listener: (event: WindowEvent) => void) => {
                    const listeners = windowListeners.get(type) ?? new Set();
                    listeners.add(listener);
                    windowListeners.set(type, listeners);
                },
                removeEventListener: (type: string, listener: (event: WindowEvent) => void) => {
                    windowListeners.get(type)?.delete(listener);
                },
                dispatchEvent: (event: WindowEvent) => {
                    windowListeners.get(event.type)?.forEach((listener) => listener(event));
                    return true;
                },
                localStorage: {
                    getItem: (key: string) => storageValues.get(key) ?? null,
                    setItem: (key: string, value: string) => storageValues.set(key, value),
                    removeItem: (key: string) => storageValues.delete(key),
                },
                sessionStorage: {
                    getItem: (key: string) => storageValues.get(key) ?? null,
                    removeItem: (key: string) => storageValues.delete(key),
                    setItem: (key: string, value: string) => storageValues.set(key, value),
                },
            },
        });
        startGameActionMock.mockReset().mockResolvedValue(initialGameState);
        applyGameRoundActionMock.mockReset().mockResolvedValue({
            ...initialGameState,
            score: { total: 100, current: 100, streak: 1, highestStreak: 1 },
            lastGuess: { correct: true, answer: "correct answer", type: "guess" as const },
        });
        resumeGameActionMock.mockReset().mockResolvedValue(initialGameState);
        endGameActionMock.mockReset().mockResolvedValue(undefined);
        preloadDailyMediaMock.mockReset().mockImplementation(async () => {});
        events = { onStateUpdate: mock(), onError: mock() };
    });

    test("emits the initial state immediately when starting", async () => {
        const client = new GameClient(events, GameMode.Audio, "classic");
        await client.startGame();

        expect(events.onStateUpdate).toHaveBeenCalledWith(initialGameState);
        client.dispose();
    });

    test("routes multiplayer game mutations through the socket transport", async () => {
        const submittedState: GameState = {
            ...initialGameState,
            score: { total: 100, current: 100, streak: 1, highestStreak: 1 },
            lastGuess: { correct: true, answer: "correct answer", type: "guess" },
        };
        const multiplayerRequest = mock(async (action: string, payload: Record<string, unknown>) => {
            if (action === "game.start") return initialGameState;
            if (action === "game.submit" && payload.guess === "correct answer") return submittedState;
            if (action === "game.submit" && payload.guess === null) return submittedState;
            if (action === "game.submit" && payload.guess === undefined)
                return { ...initialGameState, rounds: { ...initialGameState.rounds, current: 2 } };
            if (action === "game.end") return 50;
            throw new Error(`Unexpected multiplayer action: ${action}`);
        });
        const client = new GameClient(events, GameMode.Audio, "classic", {}, "ABC123", multiplayerRequest as never);

        await client.startGame();
        await client.submitGuess("correct answer");
        await client.goNextRound();
        await client.skipAnswer();
        await client.endGame();

        expect(multiplayerRequest).toHaveBeenCalledTimes(5);
        expect(startGameActionMock).not.toHaveBeenCalled();
        expect(applyGameRoundActionMock).not.toHaveBeenCalled();
        expect(endGameActionMock).not.toHaveBeenCalled();
        client.dispose();
    });

    test("preserves a stored game when resume fails transiently", async () => {
        const client = new GameClient(events, GameMode.Audio, "classic", { maxRetries: 1 });
        storageValues.set("osu-guessr:game-session:audio:classic", "stored-session");
        resumeGameActionMock.mockRejectedValueOnce(new Error("network unavailable"));
        const consoleError = spyOn(console, "error").mockImplementation(() => {});

        try {
            await expect(client.resumeStoredGame()).rejects.toThrow("network unavailable");
            expect(storageValues.get("osu-guessr:game-session:audio:classic")).toBe("stored-session");
        } finally {
            consoleError.mockRestore();
        }
    });

    test("does not retry a mutating guess after an unknown failure", async () => {
        const client = new GameClient(events, GameMode.Audio, "classic", { maxRetries: 3, retryDelay: 0 });
        await client.startGame();
        applyGameRoundActionMock.mockRejectedValueOnce(new Error("temporary failure"));
        const consoleError = spyOn(console, "error").mockImplementation(() => {});

        try {
            await expect(client.submitGuess("guess")).rejects.toThrow("temporary failure");
            expect(applyGameRoundActionMock).toHaveBeenCalledTimes(1);
            expect(resumeGameActionMock).toHaveBeenCalledTimes(1);
        } finally {
            client.dispose();
            consoleError.mockRestore();
        }
    });

    test("accepts recovered state when a mutation succeeded but its response was lost", async () => {
        const client = new GameClient(events, GameMode.Audio, "classic", { maxRetries: 1 });
        const recoveredState = {
            ...initialGameState,
            currentBeatmap: { revealed: true },
            score: { total: 100, current: 100, streak: 1, highestStreak: 1 },
            lastGuess: { correct: true, answer: "correct answer", type: "guess" as const },
        } satisfies GameState;
        await client.startGame();
        applyGameRoundActionMock.mockRejectedValueOnce(new Error("connection closed"));
        resumeGameActionMock.mockResolvedValueOnce(recoveredState);
        const consoleError = spyOn(console, "error").mockImplementation(() => {});

        try {
            await expect(client.submitGuess("correct answer")).resolves.toBeUndefined();
            expect(events.onStateUpdate).toHaveBeenLastCalledWith(recoveredState);
            expect(events.onError).not.toHaveBeenCalled();
        } finally {
            client.dispose();
            consoleError.mockRestore();
        }
    });

    test("restarts the round timer after recovering from a failed mutation", async () => {
        const activeState = { ...initialGameState, timeLeft: 1 };
        const client = new GameClient(events, GameMode.Audio, "classic", { maxRetries: 1 });
        startGameActionMock.mockResolvedValueOnce(activeState);
        resumeGameActionMock.mockResolvedValueOnce(activeState);
        applyGameRoundActionMock.mockRejectedValueOnce(new Error("temporary failure"));
        const consoleError = spyOn(console, "error").mockImplementation(() => {});

        try {
            await client.startGame();
            await expect(client.submitGuess("guess")).rejects.toThrow("temporary failure");
            await new Promise((resolve) => setTimeout(resolve, 1100));

            expect(applyGameRoundActionMock).toHaveBeenCalledTimes(2);
        } finally {
            client.dispose();
            consoleError.mockRestore();
        }
    });

    test("keeps an active session retryable when saving the result fails", async () => {
        const client = new GameClient(events, GameMode.Audio, "classic", { maxRetries: 1 });
        await client.startGame();
        endGameActionMock.mockRejectedValueOnce(new Error("database unavailable"));
        const consoleError = spyOn(console, "error").mockImplementation(() => {});

        try {
            await expect(client.endGame()).rejects.toThrow("database unavailable");
            await client.endGame();

            expect(endGameActionMock).toHaveBeenCalledTimes(2);
        } finally {
            consoleError.mockRestore();
        }
    });

    test("coalesces concurrent next-round actions", async () => {
        const client = new GameClient(events, GameMode.Audio, "classic");
        await client.startGame();

        let resolveSubmit!: (state: GameState) => void;
        const submitPromise = new Promise<GameState>((resolve) => {
            resolveSubmit = resolve;
        });
        applyGameRoundActionMock.mockReturnValueOnce(submitPromise);

        const firstCall = client.goNextRound();
        const secondCall = client.goNextRound();

        await Promise.resolve();
        expect(applyGameRoundActionMock).toHaveBeenCalledTimes(1);

        resolveSubmit(initialGameState);
        await Promise.all([firstCall, secondCall]);
        client.dispose();
    });

    test("holds the next-round advance until the started preload resolves", async () => {
        const client = new GameClient(events, GameMode.Background, "classic");
        await client.startGame();

        let releasePreload!: () => void;
        const preloadPromise = new Promise<void>((resolve) => {
            releasePreload = resolve;
        });
        preloadDailyMediaMock.mockImplementationOnce(() => preloadPromise);
        applyGameRoundActionMock.mockImplementationOnce(async () => ({
            ...initialGameState,
            currentBeatmap: { revealed: true },
            nextMedia: "/mapsets/backgrounds/next-image",
        }));
        await client.submitGuess("song");
        expect(preloadDailyMediaMock).toHaveBeenCalledTimes(1);
        expect(preloadDailyMediaMock).toHaveBeenCalledWith(["/mapsets/backgrounds/next-image"], false);

        applyGameRoundActionMock.mockResolvedValueOnce({ ...initialGameState });
        const nextRound = client.goNextRound();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(applyGameRoundActionMock).toHaveBeenCalledTimes(1);
        expect(preloadDailyMediaMock).toHaveBeenCalledTimes(1);

        releasePreload();
        await nextRound;
        expect(applyGameRoundActionMock).toHaveBeenCalledTimes(2);
        const advanceCall = applyGameRoundActionMock.mock.calls[1] as unknown as [string, { type: string }];
        expect(advanceCall[1]).toEqual({ type: "advance" });
        expect(preloadDailyMediaMock).toHaveBeenCalledTimes(1);
        client.dispose();
    });

    test("retry starts a fresh preload after the started preload fails", async () => {
        const client = new GameClient(events, GameMode.Background, "classic");
        await client.startGame();

        let rejectPreload!: (error: Error) => void;
        const preloadPromise = new Promise<void>((_resolve, reject) => {
            rejectPreload = reject;
        });
        preloadDailyMediaMock.mockImplementationOnce(() => preloadPromise);
        applyGameRoundActionMock.mockImplementationOnce(async () => ({
            ...initialGameState,
            currentBeatmap: { revealed: true },
            nextMedia: "/mapsets/backgrounds/next-image",
        }));
        await client.submitGuess("song");
        resumeGameActionMock.mockResolvedValueOnce({
            ...initialGameState,
            currentBeatmap: { revealed: true },
            nextMedia: "/mapsets/backgrounds/next-image",
        } as unknown as typeof initialGameState);

        const firstAttempt = client.goNextRound();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(applyGameRoundActionMock).toHaveBeenCalledTimes(1);

        rejectPreload(new Error("download failed"));
        await expect(firstAttempt).rejects.toThrow("Could not load the next round's media; try again");

        preloadDailyMediaMock.mockImplementationOnce(async () => {});
        applyGameRoundActionMock.mockResolvedValueOnce({ ...initialGameState });
        await client.goNextRound();
        expect(preloadDailyMediaMock).toHaveBeenCalledTimes(2);
        expect(applyGameRoundActionMock).toHaveBeenCalledTimes(2);
        client.dispose();
    });

    test("clears the stored session when disposed", async () => {
        const client = new GameClient(events, GameMode.Audio, "classic");
        await client.startGame();
        expect(storageValues.get("osu-guessr:game-session:audio:classic")).toBe(initialGameState.sessionId);

        client.dispose();

        expect(storageValues.has("osu-guessr:game-session:audio:classic")).toBe(false);
        const resumedClient = new GameClient(events, GameMode.Audio, "classic");
        await expect(resumedClient.resumeStoredGame()).resolves.toBe(false);
        expect(resumeGameActionMock).not.toHaveBeenCalled();
        resumedClient.dispose();
    });

    test("clears the stored session when the page is hidden", async () => {
        const client = new GameClient(events, GameMode.Audio, "classic");
        await client.startGame();

        window.dispatchEvent(new Event("pagehide"));

        expect(storageValues.has("osu-guessr:game-session:audio:classic")).toBe(false);
        const resumedClient = new GameClient(events, GameMode.Audio, "classic");
        await expect(resumedClient.resumeStoredGame()).resolves.toBe(false);
        expect(resumeGameActionMock).not.toHaveBeenCalled();
        resumedClient.dispose();
    });

    test("waits for an in-flight mutation before ending the game", async () => {
        const client = new GameClient(events, GameMode.Audio, "classic");
        await client.startGame();

        let resolveSubmit!: (state: GameState) => void;
        const submitPromise = new Promise<GameState>((resolve) => {
            resolveSubmit = resolve;
        });
        applyGameRoundActionMock.mockReturnValueOnce(submitPromise);

        const mutationCall = client.goNextRound();
        await Promise.resolve();
        const endCall = client.endGame();

        expect(endGameActionMock).not.toHaveBeenCalled();

        resolveSubmit(initialGameState);
        await Promise.all([mutationCall, endCall]);
        expect(endGameActionMock).toHaveBeenCalledTimes(1);
        client.dispose();
    });

    test("does not persist a session when start resolves after the page is hidden", async () => {
        const client = new GameClient(events, GameMode.Audio, "classic");
        let resolveStart!: (state: typeof initialGameState) => void;
        startGameActionMock.mockReturnValueOnce(
            new Promise((resolve) => {
                resolveStart = resolve;
            }),
        );

        const startCall = client.startGame();
        await Promise.resolve();
        window.dispatchEvent(new Event("pagehide"));

        resolveStart(initialGameState);
        await startCall;

        expect(storageValues.has("osu-guessr:game-session:audio:classic")).toBe(false);
        client.dispose();
    });

    test("reloads when a persisted page is shown again after being hidden", async () => {
        const client = new GameClient(events, GameMode.Audio, "classic");
        await client.startGame();

        window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
        window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));

        expect(window.location.reload).toHaveBeenCalledTimes(1);
        client.dispose();
    });

    test("coalesces concurrent end-game actions", async () => {
        const client = new GameClient(events, GameMode.Audio, "classic");
        await client.startGame();
        let resolveEnd!: () => void;
        endGameActionMock.mockReturnValueOnce(
            new Promise<void>((resolve) => {
                resolveEnd = resolve;
            }),
        );

        const firstCall = client.endGame();
        const secondCall = client.endGame();
        await Promise.resolve();

        resolveEnd();
        await Promise.all([firstCall, secondCall]);

        expect(endGameActionMock).toHaveBeenCalledTimes(1);
        client.dispose();
    });

    test("does not start a mutation after ending begins", async () => {
        const client = new GameClient(events, GameMode.Audio, "classic");
        await client.startGame();
        let resolveEnd!: () => void;
        endGameActionMock.mockReturnValueOnce(
            new Promise<void>((resolve) => {
                resolveEnd = resolve;
            }),
        );

        const endCall = client.endGame();
        const mutationCall = client.goNextRound();
        await Promise.resolve();

        expect(applyGameRoundActionMock).not.toHaveBeenCalled();
        resolveEnd();
        await Promise.all([endCall, mutationCall]);
    });
    test("preloads daily media before acknowledging the first round", async () => {
        let loaded!: () => void;
        preloadDailyMediaMock.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    loaded = resolve;
                }),
        );
        const daily = { ...initialGameState, runType: "daily" as const, timeLeft: 15, dailyMedia: ["one", "two", "three", "four", "five"] };
        startGameActionMock.mockResolvedValueOnce(daily);
        beginDailyGameActionMock.mockResolvedValueOnce(daily);
        const client = new GameClient(events, GameMode.Audio, "classic", {}, undefined, undefined, "daily");
        const starting = client.startGame();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(beginDailyGameActionMock).not.toHaveBeenCalled();
        expect(events.onStateUpdate).not.toHaveBeenCalled();
        loaded();
        await starting;
        expect(preloadDailyMediaMock).toHaveBeenCalledWith(daily.dailyMedia, true);
        expect(events.onStateUpdate.mock.calls.at(-1)?.[0].currentBeatmap.audioUrl).toBe("one");
        client.dispose();
    });
    test("preloads the next round's media as soon as the reveal arrives", async () => {
        applyGameRoundActionMock.mockResolvedValueOnce({ ...initialGameState, nextMedia: "http://localhost/next.webp" });
        const client = new GameClient(events, GameMode.Background, "classic", {});
        await client.startGame();
        await client.submitGuess("x");
        expect(preloadDailyMediaMock.mock.calls).toContainEqual([["http://localhost/next.webp"], false]);
        client.dispose();
    });
});
