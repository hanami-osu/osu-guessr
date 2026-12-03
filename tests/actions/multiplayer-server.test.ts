import { afterEach, beforeEach, describe, expect, mock, setSystemTime, test } from "bun:test";
import { unwrap, type ActionResult } from "@/lib/action-result";
import { UserFacingError } from "@/lib/errors";
import { GameMode } from "@/lib/game/config";
import type { MultiplayerLobby, MultiplayerPlayer } from "@/lib/multiplayer/multiplayer";

type AuthSession = {
    expires: string;
    user: { banchoId: number; name: string; image: string | null };
};

const lobbyCode = "ABC23456";
const now = new Date("2026-01-01T00:00:00.000Z");
const redisValues = new Map<string, string>();
const redisSets = new Map<string, Set<string>>();
const presence = new Map<string, Set<number>>();

const authSessionMock = mock(async (): Promise<AuthSession> => sessionFor(1));
const getPresentMultiplayerUsersMock = mock(async (code: string) => [...(presence.get(code.trim().toUpperCase()) ?? [])]);
const publishMultiplayerLobbyMock = mock(async () => {});
const publishMultiplayerLobbyDeletedMock = mock(async () => {});
const publishMultiplayerBrowserChangedMock = mock(async () => {});
const revokeMultiplayerSocketTokensMock = mock(async () => {});

const redisClientMock = {
    get: mock(async (key: string) => redisValues.get(key) ?? null),
    set: mock(async (key: string, value: string, options?: { condition?: string }) => {
        if (options?.condition === "NX" && redisValues.has(key)) return null;
        redisValues.set(key, value);
        return "OK";
    }),
    eval: mock(async (_script: string, options: { keys: string[]; arguments?: string[] }) => {
        const key = options.keys[0];
        const expected = options.arguments?.[0];
        if (expected === undefined || redisValues.get(key) !== expected) return 0;
        redisValues.delete(key);
        return 1;
    }),
    sAdd: mock(async (key: string, members: string | string[]) => {
        const set = redisSets.get(key) ?? new Set<string>();
        for (const member of Array.isArray(members) ? members : [members]) set.add(member);
        redisSets.set(key, set);
        return Array.isArray(members) ? members.length : 1;
    }),
    sRem: mock(async (key: string, members: string | string[]) => {
        const set = redisSets.get(key);
        if (!set) return 0;
        let removed = 0;
        for (const member of Array.isArray(members) ? members : [members]) if (set.delete(member)) removed += 1;
        return removed;
    }),
    sMembers: mock(async (key: string) => [...(redisSets.get(key) ?? [])]),
    del: mock(async (...keys: string[]) => {
        let deleted = 0;
        for (const key of keys) if (redisValues.delete(key)) deleted += 1;
        return deleted;
    }),
    publish: mock(async () => 1),
};

mock.module("server-only", () => ({}));
mock.module("@/actions/server", () => ({ getAuthSession: authSessionMock }));
mock.module("@/lib/infra/redis", () => ({ default: redisClientMock }));
mock.module("@/lib/multiplayer/multiplayer-realtime", () => ({
    createMultiplayerSocketToken: mock(async () => "socket-token"),
    getPresentMultiplayerUsers: getPresentMultiplayerUsersMock,
    publishMultiplayerBrowserChanged: publishMultiplayerBrowserChangedMock,
    publishMultiplayerLobby: publishMultiplayerLobbyMock,
    publishMultiplayerLobbyDeleted: publishMultiplayerLobbyDeletedMock,
    revokeMultiplayerSocketTokens: revokeMultiplayerSocketTokensMock,
}));

/** Calls an action the way clients do, turning a failed result into a thrown ActionError. */
function unwrapped<A extends unknown[], T>(action: (...args: A) => Promise<ActionResult<T>>): (...args: A) => Promise<T> {
    return (...args) => unwrap(action(...args));
}

const lobbyActions = await import("@/actions/multiplayer-server");
const createMultiplayerLobbyAction = unwrapped(lobbyActions.createMultiplayerLobbyAction);
const joinMultiplayerLobbyAction = unwrapped(lobbyActions.joinMultiplayerLobbyAction);
const resetMultiplayerLobbyAction = unwrapped(lobbyActions.resetMultiplayerLobbyAction);
const setMultiplayerReadyAction = unwrapped(lobbyActions.setMultiplayerReadyAction);
const startMultiplayerLobbyAction = unwrapped(lobbyActions.startMultiplayerLobbyAction);
const updateMultiplayerLobbyAction = unwrapped(lobbyActions.updateMultiplayerLobbyAction);
const leaveMultiplayerLobbyAction = unwrapped(lobbyActions.leaveMultiplayerLobbyAction);
const {
    addMultiplayerMessage,
    cleanupDisconnectedMultiplayerPlayer,
    disconnectMultiplayerPlayer,
    finishMultiplayerCountdown,
    getMultiplayerRoundState,
    getOrCreateMultiplayerRound,
    markMultiplayerPlayerConnected,
    readMultiplayerLobby,
    removeMultiplayerUser,
    updateMultiplayerProgress,
} = await import("@/lib/multiplayer/multiplayer");

function sessionFor(userId: number): AuthSession {
    return {
        expires: "2099-01-01T00:00:00.000Z",
        user: { banchoId: userId, name: userId === 1 ? "Host" : `Player ${userId}`, image: null },
    };
}

function lobbyKey(code: string): string {
    return `multiplayer_lobby:${code}`;
}

function player(userId: number, overrides: Partial<MultiplayerPlayer> = {}): MultiplayerPlayer {
    return {
        userId,
        username: userId === 1 ? "Host" : `Player ${userId}`,
        avatarUrl: null,
        joinedAt: new Date(now.getTime() + userId * 1000).toISOString(),
        points: 0,
        round: 0,
        submittedRound: 0,
        readyRound: 0,
        resultRound: 0,
        resultCorrect: null,
        resultSkipped: false,
        resultPoints: 0,
        scoreSessionId: null,
        finished: false,
        completedMatch: false,
        ready: false,
        ...overrides,
    };
}

function putLobby(lobby: MultiplayerLobby): void {
    redisValues.set(lobbyKey(lobby.code), JSON.stringify(lobby));
}

function seedLobby(overrides: Partial<MultiplayerLobby> = {}): MultiplayerLobby {
    const lobby: MultiplayerLobby = {
        code: lobbyCode,
        name: "Test lobby",
        maxPlayers: 4,
        private: false,
        hostId: 1,
        gameMode: GameMode.Audio,
        variant: "classic",
        status: "waiting",
        createdAt: now.toISOString(),
        matchId: "match-old",
        startAt: null,
        setupVersion: 0,
        notice: null,
        players: [player(1), player(2)],
        messages: [],
        ...overrides,
    };
    putLobby(lobby);
    return lobby;
}

function loginAs(userId: number): void {
    authSessionMock.mockImplementation(async () => sessionFor(userId));
}

function setPresent(userIds: number[]): void {
    presence.set(lobbyCode, new Set(userIds));
}

async function storedLobby(): Promise<MultiplayerLobby> {
    return (await readMultiplayerLobby(lobbyCode))!;
}

async function startReadyLobby(): Promise<MultiplayerLobby> {
    seedLobby({ players: [player(1), player(2, { ready: true })] });
    setPresent([1, 2]);
    loginAs(1);
    return startMultiplayerLobbyAction(lobbyCode);
}

beforeEach(() => {
    redisValues.clear();
    redisSets.clear();
    presence.clear();
    authSessionMock.mockReset().mockImplementation(async () => sessionFor(1));
    redisClientMock.set.mockClear();
    getPresentMultiplayerUsersMock.mockClear();
    publishMultiplayerLobbyMock.mockClear();
    publishMultiplayerLobbyDeletedMock.mockClear();
    publishMultiplayerBrowserChangedMock.mockClear();
    revokeMultiplayerSocketTokensMock.mockClear();
    redisClientMock.get.mockClear();
    redisClientMock.set.mockClear();
    redisClientMock.eval.mockClear();
    redisClientMock.sAdd.mockClear();
    redisClientMock.sRem.mockClear();
    redisClientMock.sMembers.mockClear();
    redisClientMock.del.mockClear();
    setSystemTime(now);
});

afterEach(() => setSystemTime());

describe("multiplayer pre-game lifecycle", () => {
    test.each([GameMode.ScorePp, GameMode.Background])("reveals submitted guesses together in %s", async (gameMode) => {
        seedLobby({
            gameMode,
            status: "playing",
            players: [
                player(1, {
                    round: 1,
                    submittedRound: 1,
                    resultRound: 1,
                    resultCorrect: true,
                    resultPoints: 140,
                    resultGuess: "First answer",
                    points: 640,
                }),
                player(2, { round: 1 }),
            ],
        });

        const pending = await joinMultiplayerLobbyAction(lobbyCode);
        expect(pending.players[0].resultGuess).toBeUndefined();
        if (gameMode === GameMode.ScorePp) expect(pending.players[0]).toMatchObject({ points: 500, resultCorrect: null, resultPoints: 0 });

        await updateMultiplayerProgress(
            lobbyCode,
            2,
            {
                round: 1,
                submittedRound: 1,
                resultRound: 1,
                resultCorrect: false,
                resultPoints: -50,
                resultGuess: "Other answer",
                points: -50,
            },
            "match-old",
        );
        const revealed = await joinMultiplayerLobbyAction(lobbyCode);
        expect(revealed.players[0]).toMatchObject({ points: 640, resultCorrect: true, resultPoints: 140, resultGuess: "First answer" });
        expect(revealed.players[1].resultGuess).toBe("Other answer");
    });

    test("switching a Battle Royale room to Death clears readiness even though both use one life", async () => {
        const settings = { name: "One life", maxPlayers: 4, private: true, gameMode: GameMode.Audio };
        const code = await createMultiplayerLobbyAction({ ...settings, variant: "battle_royale" });
        loginAs(2);
        await joinMultiplayerLobbyAction(code);
        presence.set(code, new Set([1, 2]));
        await setMultiplayerReadyAction(code, true, 0);
        loginAs(1);
        const lobby = await updateMultiplayerLobbyAction(code, { ...settings, variant: "death" });
        expect(lobby).toMatchObject({ variant: "death", battleRoyale: false, setupVersion: 1 });
        expect(lobby.players.find((item) => item.userId === 2)?.ready).toBe(false);
    });

    test("eliminated players see the shared round, then its answer only after the survivors submit", async () => {
        const { getPlayAlongRound, submitPlayAlongGuess } = await import("@/lib/multiplayer/play-along");
        const lobby = seedLobby({
            gameMode: GameMode.ScorePp,
            variant: "death",
            battleRoyale: true,
            status: "playing",
            players: [player(1, { finished: true, round: 1, submittedRound: 1 }), player(2, { round: 2 })],
        });
        const left = { sourceScoreId: "A", pp: 200, beatmap: { maxCombo: 100 } };
        const right = { sourceScoreId: "B", pp: 150, beatmap: { maxCombo: 100 } };
        await getOrCreateMultiplayerRound(`${lobbyCode}:${lobby.matchId}`, 2, async () => ({
            item: { type: "score_pair", pair: { id: 42, left, right } },
            difficulty: 1,
        }));
        const pending = await getPlayAlongRound(lobbyCode, 1, lobby.matchId, 2);
        expect(pending.answer).toBeUndefined();
        expect(pending).toMatchObject({ kind: "score_pp", pair: { id: 42, left: { sourceScoreId: "A" }, right: { sourceScoreId: "B" } } });
        if (pending.kind !== "score_pp") throw new Error("Expected Score pp choices");
        expect(pending.pair.left).not.toHaveProperty("pp");
        await expect(getPlayAlongRound(lobbyCode, 2, lobby.matchId, 2)).rejects.toThrow();
        await expect(getPlayAlongRound(lobbyCode, 1, lobby.matchId, 3)).rejects.toThrow();
        await expect(getPlayAlongRound(lobbyCode, 1, "previous-match", 2)).rejects.toThrow();
        await submitPlayAlongGuess(lobbyCode, 1, lobby.matchId, 2, "Score B");
        expect((await getPlayAlongRound(lobbyCode, 1, lobby.matchId, 2)).guess).toBe("Score B");
        expect((await joinMultiplayerLobbyAction(lobbyCode)).players[0].playAlongGuess).toBeUndefined();
        await updateMultiplayerProgress(lobbyCode, 2, { points: 100, round: 2, submittedRound: 2 });
        expect((await getPlayAlongRound(lobbyCode, 1, lobby.matchId, 2)).answer).toBe("A");
        expect((await joinMultiplayerLobbyAction(lobbyCode)).players[0]).toMatchObject({
            ...lobby.players[0],
            playAlongGuess: { round: 2, guess: "Score B" },
        });
        expect(await submitPlayAlongGuess(lobbyCode, 1, lobby.matchId, 2, "Score A")).toBe("Score B");
    });

    test("adds a join event to lobby chat", async () => {
        seedLobby({ players: [player(1)] });
        loginAs(2);

        await joinMultiplayerLobbyAction(lobbyCode);
        await addMultiplayerMessage(lobbyCode, 2, "hey");

        const lobby = await storedLobby();
        expect(lobby.messages).toHaveLength(2);
        expect(lobby.messages[0]).toMatchObject({
            userId: 2,
            username: "Player 2",
            message: "joined the lobby.",
            kind: "join",
        });
        expect(lobby.messages[1]).toMatchObject({
            userId: 2,
            username: "Player 2",
            message: "hey",
        });
    });

    test("rejects guests from starting, changing settings, or resetting a lobby", async () => {
        seedLobby({ status: "finished" });
        authSessionMock.mockRejectedValue(new UserFacingError("Unauthorized", "unauthorized"));

        await expect(startMultiplayerLobbyAction(lobbyCode)).rejects.toThrow("Unauthorized");
        await expect(
            updateMultiplayerLobbyAction(lobbyCode, {
                name: "Changed",
                maxPlayers: 4,
                private: false,
                gameMode: GameMode.Audio,
                variant: "classic",
            }),
        ).rejects.toThrow("Unauthorized");
        await expect(resetMultiplayerLobbyAction(lobbyCode)).rejects.toThrow("Unauthorized");
        expect(redisClientMock.set.mock.calls.some(([key]) => key.startsWith("multiplayer_lobby_lock:"))).toBe(false);
    });

    test.each([
        ["an unready player", [1, 2], false, "Waiting for all players to ready up"],
        ["an offline player", [1], true, "Waiting for all players to connect"],
    ])("blocks start when there is %s", async (_reason, present, ready, message) => {
        seedLobby({ players: [player(1), player(2, { ready })] });
        setPresent(present);
        loginAs(1);

        await expect(startMultiplayerLobbyAction(lobbyCode)).rejects.toThrow(message);
        expect((await storedLobby()).status).toBe("waiting");
    });

    test("requires the current setupVersion before acknowledging readiness", async () => {
        seedLobby({ setupVersion: 2 });
        setPresent([2]);
        loginAs(2);

        await expect(setMultiplayerReadyAction(lobbyCode, true, 1)).rejects.toThrow("Setup changed");
        expect((await storedLobby()).players[1]?.ready).toBe(false);

        const readyLobby = await setMultiplayerReadyAction(lobbyCode, true, 2);
        expect(readyLobby.players[1]?.ready).toBe(true);
    });

    test("resets readiness only for gameplay changes, while renaming preserves it", async () => {
        seedLobby({ setupVersion: 3, players: [player(1, { ready: true }), player(2, { ready: true })] });
        loginAs(1);

        const renamed = await updateMultiplayerLobbyAction(lobbyCode, {
            name: "Renamed lobby",
            maxPlayers: 6,
            private: true,
            gameMode: GameMode.Audio,
            variant: "classic",
        });
        expect(renamed.setupVersion).toBe(3);
        expect(renamed.players.every((item) => item.ready)).toBe(true);

        const changedMode = await updateMultiplayerLobbyAction(lobbyCode, {
            name: "Renamed lobby",
            maxPlayers: 6,
            private: true,
            gameMode: GameMode.Skin,
            variant: "classic",
        });
        expect(changedMode.setupVersion).toBe(4);
        expect(changedMode.players.every((item) => !item.ready)).toBe(true);
        expect(changedMode.notice).toBeNull();
        expect(changedMode.messages.at(-1)).toMatchObject({
            message: "Setup changed. Ready up again.",
            kind: "system",
        });

        putLobby({ ...changedMode, players: changedMode.players.map((item) => ({ ...item, ready: true })) });
        const changedVariant = await updateMultiplayerLobbyAction(lobbyCode, {
            name: "Renamed lobby",
            maxPlayers: 6,
            private: true,
            gameMode: GameMode.Skin,
            variant: "survival",
        });
        expect(changedVariant.setupVersion).toBe(5);
        expect(changedVariant.players.every((item) => !item.ready)).toBe(true);
    });

    test("starts a three-second countdown and enters playing at its deadline", async () => {
        const started = await startReadyLobby();

        expect(started.status).toBe("starting");
        expect(started.startAt).toBe(now.getTime() + 3_000);
        expect(started.matchId).not.toBe("match-old");

        setSystemTime(new Date(started.startAt!));
        await finishMultiplayerCountdown(lobbyCode);

        const playing = await storedLobby();
        expect(playing.status).toBe("playing");
        expect(playing.startAt).toBe(started.startAt);
        expect(
            playing.players.map((item) => ({
                points: item.points,
                round: item.round,
                submittedRound: item.submittedRound,
                readyRound: item.readyRound,
                finished: item.finished,
            })),
        ).toEqual([
            { points: 0, round: 1, submittedRound: 0, readyRound: 0, finished: false },
            { points: 0, round: 1, submittedRound: 0, readyRound: 0, finished: false },
        ]);
    });

    test("cancels a countdown when readiness is withdrawn", async () => {
        const started = await startReadyLobby();
        loginAs(2);

        const cancelled = await setMultiplayerReadyAction(lobbyCode, false, started.setupVersion);

        expect(cancelled.status).toBe("waiting");
        expect(cancelled.startAt).toBeNull();
        expect(cancelled.players[1]?.ready).toBe(false);
    });

    test("removes a user scheduled for deletion from their lobby and revokes their socket tokens", async () => {
        seedLobby();
        redisValues.set("multiplayer_user_lobby:2", lobbyCode);

        await removeMultiplayerUser(2);
        await removeMultiplayerUser(2);

        expect((await storedLobby()).players.map((item) => item.userId)).toEqual([1]);
        expect(redisValues.has("multiplayer_user_lobby:2")).toBe(false);
        expect(revokeMultiplayerSocketTokensMock).toHaveBeenCalledWith(2);
    });

    test("cancels a countdown when a player leaves", async () => {
        await startReadyLobby();
        loginAs(2);

        await leaveMultiplayerLobbyAction(lobbyCode);

        const lobby = await storedLobby();
        expect(lobby.status).toBe("waiting");
        expect(lobby.startAt).toBeNull();
        expect(lobby.players.map((item) => item.userId)).toEqual([1]);
    });

    test("cancels a countdown when a player disconnects", async () => {
        await startReadyLobby();
        setPresent([1]);

        await disconnectMultiplayerPlayer(lobbyCode, 2);

        const lobby = await storedLobby();
        expect(lobby.status).toBe("waiting");
        expect(lobby.startAt).toBeNull();
        expect(lobby.players.map((item) => item.userId)).toEqual([1]);
    });

    test("removes a disconnected player from the pre-game lobby", async () => {
        seedLobby({ players: [player(1), player(2, { ready: true })] });
        setPresent([1]);

        await disconnectMultiplayerPlayer(lobbyCode, 2);

        const lobby = await storedLobby();
        expect(lobby.status).toBe("waiting");
        expect(lobby.players.map((item) => item.userId)).toEqual([1]);
        expect(lobby.messages.at(-1)).toMatchObject({
            userId: 2,
            username: "Player 2",
            message: "left the lobby.",
            kind: "leave",
        });
    });

    test("removes a join that never connected without removing a newer join", async () => {
        seedLobby({ players: [player(1)] });
        loginAs(2);

        const firstJoin = await joinMultiplayerLobbyAction(lobbyCode);
        const firstJoinedAt = firstJoin.players.find((item) => item.userId === 2)!.joinedAt;
        await cleanupDisconnectedMultiplayerPlayer(lobbyCode, 2, firstJoinedAt);
        expect((await storedLobby()).players.map((item) => item.userId)).toEqual([1]);

        setSystemTime(new Date(now.getTime() + 1000));
        await joinMultiplayerLobbyAction(lobbyCode);
        await cleanupDisconnectedMultiplayerPlayer(lobbyCode, 2, firstJoinedAt);
        expect((await storedLobby()).players.map((item) => item.userId)).toEqual([1, 2]);
    });

    test("does not let an initial connection timeout shorten a later disconnect grace period", async () => {
        seedLobby({ players: [player(1)] });
        loginAs(2);

        const joined = await joinMultiplayerLobbyAction(lobbyCode);
        const joinedAt = joined.players.find((item) => item.userId === 2)!.joinedAt;
        await markMultiplayerPlayerConnected(lobbyCode, 2);
        await cleanupDisconnectedMultiplayerPlayer(lobbyCode, 2, joinedAt);
        expect((await storedLobby()).players.map((item) => item.userId)).toEqual([1, 2]);

        await cleanupDisconnectedMultiplayerPlayer(lobbyCode, 2);
        expect((await storedLobby()).players.map((item) => item.userId)).toEqual([1]);
    });

    test("transfers host when the host disconnects", async () => {
        seedLobby({ players: [player(1), player(2, { ready: true })] });
        setPresent([2]);

        await disconnectMultiplayerPlayer(lobbyCode, 1);

        const lobby = await storedLobby();
        expect(lobby.hostId).toBe(2);
        expect(lobby.players.map((item) => item.userId)).toEqual([2]);
    });

    test("preserves a completed host result while transferring host to a connected player", async () => {
        seedLobby({
            status: "finished",
            players: [
                player(1, { points: 500, scoreSessionId: "score-host", finished: true, completedMatch: true }),
                player(2, { points: 300, scoreSessionId: "score-guest", finished: true, completedMatch: true }),
            ],
        });
        setPresent([2]);

        await cleanupDisconnectedMultiplayerPlayer(lobbyCode, 1);

        const lobby = await storedLobby();
        expect(lobby.hostId).toBe(2);
        expect(lobby.players.find((item) => item.userId === 1)).toMatchObject({
            points: 500,
            scoreSessionId: "score-host",
            completedMatch: true,
        });
    });

    test("resets a finished match while preserving lobby identity and messages", async () => {
        const originalPlayers = [
            player(1, {
                points: 120,
                round: 15,
                submittedRound: 15,
                readyRound: 15,
                scoreSessionId: "score-host",
                finished: true,
                completedMatch: true,
                ready: true,
            }),
            player(2, {
                points: 80,
                round: 15,
                submittedRound: 15,
                readyRound: 15,
                scoreSessionId: "score-guest",
                finished: true,
                completedMatch: true,
                ready: true,
            }),
        ];
        const messages = [{ id: "message-1", userId: 2, username: "Player 2", message: "Good game", sentAt: now.toISOString() }];
        seedLobby({
            name: "Finished room",
            maxPlayers: 6,
            private: true,
            gameMode: GameMode.ScorePp,
            variant: "survival",
            status: "finished",
            matchId: "match-finished",
            setupVersion: 4,
            players: originalPlayers,
            messages,
        });
        loginAs(1);

        const reset = await resetMultiplayerLobbyAction(lobbyCode);

        expect(reset).toMatchObject({
            code: lobbyCode,
            name: "Finished room",
            maxPlayers: 6,
            private: true,
            gameMode: GameMode.ScorePp,
            variant: "survival",
            status: "waiting",
            startAt: null,
            setupVersion: 5,
            messages,
        });
        expect(reset.matchId).not.toBe("match-finished");
        expect(reset.players.map((item) => ({ userId: item.userId, username: item.username, joinedAt: item.joinedAt }))).toEqual(
            originalPlayers.map((item) => ({ userId: item.userId, username: item.username, joinedAt: item.joinedAt })),
        );
        expect(
            reset.players.every(
                (item) =>
                    item.points === 0 &&
                    item.round === 0 &&
                    item.submittedRound === 0 &&
                    item.readyRound === 0 &&
                    item.scoreSessionId === null &&
                    !item.finished &&
                    !item.completedMatch &&
                    !item.ready,
            ),
        ).toBe(true);
    });

    test("stops waiting for a player who quit before answering the round", async () => {
        seedLobby({
            status: "playing",
            players: [
                player(1, { round: 3, submittedRound: 3, readyRound: 2 }),
                player(2, { finished: true, round: 3, submittedRound: 2, readyRound: 2 }),
                player(3, { finished: true, round: 3, submittedRound: 3 }),
            ],
        });

        expect(await getMultiplayerRoundState(lobbyCode, 1, 3)).toMatchObject({ allSubmitted: true, participantCount: 2, readyCount: 1 });
    });

    test("ignores progress submitted with an old matchId", async () => {
        seedLobby({
            status: "playing",
            matchId: "match-current",
            players: [player(1), player(2, { points: 20, round: 2 })],
        });

        await updateMultiplayerProgress(
            lobbyCode,
            2,
            {
                points: 999,
                round: 15,
                submittedRound: 15,
                readyRound: 15,
                finished: true,
            },
            "match-old",
        );

        const lobby = await storedLobby();
        expect(lobby.status).toBe("playing");
        expect(lobby.players[1]).toMatchObject({ points: 20, round: 2, submittedRound: 0, readyRound: 0, finished: false });
    });

    test("records completed results after the lobby has already finished", async () => {
        seedLobby({
            status: "finished",
            matchId: "match-current",
            players: [player(1, { finished: true }), player(2, { finished: true })],
        });

        await updateMultiplayerProgress(
            lobbyCode,
            2,
            {
                points: 80,
                round: 15,
                scoreSessionId: "score-guest",
                results: { correct: 8, incorrect: 3, skipped: 2, timedOut: 2 },
                finished: true,
                completedMatch: true,
            },
            "match-current",
        );

        const lobby = await storedLobby();
        expect(lobby.players[1].results).toEqual({ correct: 8, incorrect: 3, skipped: 2, timedOut: 2 });
        expect(lobby.players[1]).toMatchObject({
            points: 80,
            round: 15,
            scoreSessionId: "score-guest",
            finished: true,
            completedMatch: true,
        });
    });
});
