import { afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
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

/** Stands in for the browser Image so tests can hold, stall, or complete downloads by hand. */
class FakeImage {
    static images: FakeImage[] = [];
    src = "";
    fetchPriority: string | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;

    constructor() {
        FakeImage.images.push(this);
    }
}

const initialGameState: GameState = {
    sessionId: "mock-session-id",
    timeLeft: 10,
    gameStatus: "active" as const,
    runType: "standard" as const,
    variant: "classic" as const,
    score: { total: 0, current: 0, streak: 0, highestStreak: 0 },
    rounds: { current: 1, total: 10, correctGuesses: 0, mistakes: 0 },
    currentBeatmap: { revealed: false },
};
const revealedGameState: GameState = {
    ...initialGameState,
    currentBeatmap: { revealed: true },
    nextMedia: "/mapsets/backgrounds/next-image",
    score: { total: 100, current: 100, streak: 1, highestStreak: 1 },
    lastGuess: { correct: true, answer: "correct answer", type: "guess" },
};
const advancedGameState: GameState = {
    ...initialGameState,
    rounds: { ...initialGameState.rounds, current: 2 },
};

const startGameActionMock = mock(async (): Promise<GameState> => initialGameState);
const applyGameRoundActionMock = mock(async (_sessionId: string, _action: { type: string }): Promise<GameState> => {
    void _sessionId;
    void _action;
    return advancedGameState;
});
const resumeGameActionMock = mock(async (): Promise<GameState> => revealedGameState);
const endGameActionMock = mock(async (): Promise<void> => {});
const beginDailyGameActionMock = mock(async (): Promise<GameState> => initialGameState);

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

// The media wait gives up after 15 seconds; capture that timer so tests can trigger it without waiting.
const realSetTimeout = globalThis.setTimeout;
const mediaTimeoutCallbacks: Array<() => void> = [];
const setTimeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void, ms?: number) => {
    if (ms === 15_000) {
        mediaTimeoutCallbacks.push(handler);
        return 1 as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(handler, ms);
}) as typeof globalThis.setTimeout);

const flush = () =>
    new Promise<void>((resolve) => {
        realSetTimeout(resolve, 0);
    });

let GameClient: typeof import("@/lib/game/client").GameClient;

describe("stalled preload retry", () => {
    let client: InstanceType<typeof GameClient>;

    beforeAll(async () => {
        globalThis.Image = FakeImage as unknown as typeof Image;
        ({ GameClient } = await import("@/lib/game/client"));
    });

    beforeEach(() => {
        FakeImage.images.length = 0;
        mediaTimeoutCallbacks.length = 0;
        startGameActionMock.mockReset().mockResolvedValue(initialGameState);
        applyGameRoundActionMock.mockReset().mockResolvedValue(advancedGameState);
        resumeGameActionMock.mockReset().mockResolvedValue(revealedGameState);
        endGameActionMock.mockReset().mockResolvedValue(undefined);
    });

    afterEach(() => {
        client?.dispose();
        setTimeoutSpy.mockRestore();
    });

    test("retry starts a new loader after a timed-out download and holds the advance until it succeeds", async () => {
        client = new GameClient({ onStateUpdate: mock(), onError: mock() }, GameMode.Background, "classic");
        await client.startGame();

        applyGameRoundActionMock.mockResolvedValueOnce(revealedGameState);
        await client.submitGuess("song");
        expect(FakeImage.images).toHaveLength(1); // The reveal preloads the next round's media.
        const stalled = FakeImage.images[0];

        const firstAttempt = client.goNextRound();
        await flush();
        const advanceCalls = () => applyGameRoundActionMock.mock.calls.filter(([, action]) => action.type === "advance");
        expect(advanceCalls()).toHaveLength(0); // The stalled download holds the advance.

        mediaTimeoutCallbacks.at(-1)!();
        await expect(firstAttempt).rejects.toThrow("Could not load the next round's media; try again");
        expect(stalled.onload).toBeNull(); // The stalled loader was cleaned up.
        expect(stalled.src).toBe("");

        const secondAttempt = client.goNextRound();
        await flush();
        expect(FakeImage.images).toHaveLength(2); // Retry created a new loader instead of reusing the stalled one.
        expect(advanceCalls()).toHaveLength(0);

        FakeImage.images[1].onload?.();
        await secondAttempt;
        expect(advanceCalls()).toHaveLength(1);
    });

    test("shares one in-flight download for concurrent preloads of the same URL", async () => {
        const { preloadDailyMedia } = await import("@/lib/game/daily-client");
        const first = preloadDailyMedia(["/shared-image"], false);
        const second = preloadDailyMedia(["/shared-image"], false);
        expect(FakeImage.images.filter((image) => image.src === "/shared-image")).toHaveLength(1);
        FakeImage.images[0].onload?.();
        await Promise.all([first, second]);
    });
});
