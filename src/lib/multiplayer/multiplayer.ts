import { GameMode, type GameVariant } from "@/lib/game/config";
import redisClient from "@/lib/infra/redis";
import { UserFacingError } from "@/lib/errors";
import { deleteIfValue, withRedisLock } from "@/lib/infra/redis-lock";
import {
    getPresentMultiplayerUsers,
    publishMultiplayerBrowserChanged,
    publishMultiplayerLobby,
    publishMultiplayerLobbyDeleted,
    revokeMultiplayerSocketTokens,
} from "./multiplayer-realtime";

const LOBBY_TTL_SECONDS = 4 * 60 * 60;
const LOBBY_LOCK_TTL_MS = 5_000;
const USER_LOCK_TTL_MS = 5_000;
const ROUND_LOCK_TTL_MS = 15_000;
const LOBBY_INDEX_KEY = "multiplayer_lobbies";
const LOCK_ATTEMPTS = 20;
const ROUND_LOCK_ATTEMPTS = 30;
const MESSAGE_HISTORY_LIMIT = 100;

export type MultiplayerLobbyStatus = "waiting" | "starting" | "playing" | "finished";

export interface MultiplayerPlayer {
    userId: number;
    username: string;
    avatarUrl: string | null;
    joinedAt: string;
    hasConnected?: boolean;
    points: number;
    round: number;
    submittedRound: number;
    readyRound: number;
    resultRound: number;
    resultCorrect: boolean | null;
    resultGuess?: string | null;
    playAlongGuess?: { round: number; guess: string };
    resultSkipped: boolean;
    resultPoints: number;
    scoreSessionId: string | null;
    results?: { correct: number; incorrect: number; skipped: number; timedOut: number } | null;
    finished: boolean;
    completedMatch: boolean;
    ready: boolean;
}

export interface MultiplayerRoundState {
    submitted: boolean;
    allSubmitted: boolean;
    ready: boolean;
    allReady: boolean;
    submittedCount: number;
    readyCount: number;
    participantCount: number;
}

/** Something that happened in the lobby. Each client words it in its reader's language; `username` is who it is about. */
export type LobbyEventKind = "join" | "leave" | "setup_changed" | "host_disconnected";

interface LobbyMessageBase {
    id: string;
    userId: number;
    username: string;
    sentAt: string;
}

export type LobbyChatMessage = LobbyMessageBase & { kind?: "chat"; message: string };
export type LobbyEventMessage = LobbyMessageBase & { kind: LobbyEventKind };
export type MultiplayerMessage = LobbyChatMessage | LobbyEventMessage;

export function isLobbyEvent(message: MultiplayerMessage): message is LobbyEventMessage {
    return message.kind !== undefined && message.kind !== "chat";
}

/** Why a start was cancelled, or what the lobby asks of its players. Each client words it in its reader's language. */
export interface LobbyNotice {
    kind: "player_left" | "player_not_ready" | "players_unavailable" | "host_changed" | "start_cancelled" | "next_match";
    username?: string;
}

export interface MultiplayerLobby {
    code: string;
    name: string;
    maxPlayers: number;
    private: boolean;
    hostId: number;
    gameMode: GameMode;
    variant: GameVariant;
    battleRoyale?: boolean;
    status: MultiplayerLobbyStatus;
    createdAt: string;
    matchId: string;
    startAt: number | null;
    setupVersion: number;
    notice: LobbyNotice | null;
    players: MultiplayerPlayer[];
    messages: MultiplayerMessage[];
}

export interface MultiplayerLobbySummary {
    code: string;
    name: string;
    hostId: number;
    hostUsername: string;
    gameMode: GameMode;
    variant: GameVariant;
    battleRoyale?: boolean;
    status: Exclude<MultiplayerLobbyStatus, "finished">;
    playerCount: number;
    maxPlayers: number;
    createdAt: string;
}

export function toPublicMultiplayerLobby(lobby: MultiplayerLobby): MultiplayerLobby {
    return {
        ...lobby,
        players: lobby.players.map((player) => {
            const playAlong = player.playAlongGuess;
            const visible =
                playAlong && !multiplayerRoundState(lobby, player.userId, playAlong.round).allSubmitted
                    ? { ...player, playAlongGuess: undefined }
                    : player;
            if (!player.resultRound || multiplayerRoundState(lobby, player.userId, player.resultRound).allSubmitted) return visible;
            if (!lobby.battleRoyale && lobby.gameMode !== GameMode.ScorePp) return { ...visible, resultGuess: undefined };
            return {
                ...visible,
                resultGuess: undefined,
                points: player.points - player.resultPoints,
                resultCorrect: null,
                resultSkipped: false,
                resultPoints: 0,
                results: null,
                finished: false,
                completedMatch: false,
                scoreSessionId: null,
            };
        }),
    };
}

function lobbyKey(code: string): string {
    return `multiplayer_lobby:${code}`;
}

function lobbyLockKey(code: string): string {
    return `multiplayer_lobby_lock:${code}`;
}

function userLobbyKey(userId: number): string {
    return `multiplayer_user_lobby:${userId}`;
}

function userLockKey(userId: number): string {
    return `multiplayer_user_lock:${userId}`;
}

function roundKey(code: string, round: number): string {
    return `multiplayer_round:${code}:${round}`;
}

function roundLockKey(code: string, round: number): string {
    return `multiplayer_round_lock:${code}:${round}`;
}

export function normalizeLobbyCode(code: string): string {
    return code.trim().toUpperCase();
}

export async function readMultiplayerLobby(code: string): Promise<MultiplayerLobby | null> {
    const value = await redisClient.get(lobbyKey(normalizeLobbyCode(code)));
    if (!value) return null;
    return JSON.parse(value) as MultiplayerLobby;
}

/** A player's progress at the start of a match, or before their first one. */
function freshMatchProgress(round: number) {
    return {
        points: 0,
        round,
        submittedRound: 0,
        readyRound: 0,
        resultRound: 0,
        resultGuess: undefined,
        playAlongGuess: undefined,
        resultCorrect: null,
        resultSkipped: false,
        resultPoints: 0,
        scoreSessionId: null,
        results: null,
        finished: false,
        completedMatch: false,
    };
}

export function newLobbyPlayer(user: Pick<MultiplayerPlayer, "userId" | "username" | "avatarUrl">): MultiplayerPlayer {
    return { ...user, joinedAt: new Date().toISOString(), ready: false, ...freshMatchProgress(0) };
}

export function resetPlayerForMatch(player: MultiplayerPlayer, round: number): MultiplayerPlayer {
    return { ...player, ...freshMatchProgress(round) };
}

export function appendLobbyMessage(
    lobby: MultiplayerLobby,
    message: Pick<LobbyMessageBase, "userId" | "username"> & { sentAt?: string } & (
            Pick<LobbyChatMessage, "message"> | Pick<LobbyEventMessage, "kind">
        ),
): void {
    lobby.messages.push({ id: crypto.randomUUID(), sentAt: new Date().toISOString(), ...message });
    lobby.messages = lobby.messages.slice(-MESSAGE_HISTORY_LIMIT);
}

function finishLobbyWhenEveryoneIsDone(lobby: MultiplayerLobby): void {
    if (lobby.status === "playing" && lobby.players.length > 0 && lobby.players.every((player) => player.finished)) {
        lobby.status = "finished";
    }
}

/** Removes a player who left, handing host to `nextHost` and deleting the lobby once nobody is left. */
async function removeLeavingPlayer(
    lobby: MultiplayerLobby,
    player: MultiplayerPlayer,
    nextHost: (remaining: MultiplayerPlayer[]) => MultiplayerPlayer,
): Promise<void> {
    cancelMultiplayerCountdown(lobby, { kind: "player_left", username: player.username });
    appendLobbyMessage(lobby, { userId: player.userId, username: player.username, kind: "leave" });
    lobby.players = lobby.players.filter((item) => item.userId !== player.userId);
    if (lobby.players.length === 0) {
        await deleteMultiplayerLobby(lobby.code);
    } else {
        if (lobby.hostId === player.userId) lobby.hostId = nextHost(lobby.players).userId;
        finishLobbyWhenEveryoneIsDone(lobby);
        await writeMultiplayerLobby(lobby);
    }
    await clearMultiplayerUserLobby(player.userId, lobby.code);
}

export function isMultiplayerLobbyHost(lobby: MultiplayerLobby, userId: number): boolean {
    return lobby.hostId === userId;
}

export function cancelMultiplayerCountdown(lobby: MultiplayerLobby, reason: LobbyNotice): void {
    if (lobby.status !== "starting") return;
    lobby.status = "waiting";
    lobby.startAt = null;
    lobby.notice = reason;
}

export async function finishMultiplayerCountdown(code: string): Promise<void> {
    await withMultiplayerLobbyLock(code, async () => {
        const lobby = await readMultiplayerLobby(code);
        if (!lobby || lobby.status !== "starting" || !lobby.startAt || lobby.startAt > Date.now()) return;
        const present = new Set(await getPresentMultiplayerUsers(code));
        if (
            lobby.players.length < 2 ||
            lobby.players.some((player) => !present.has(player.userId) || (player.userId !== lobby.hostId && !player.ready))
        ) {
            cancelMultiplayerCountdown(lobby, { kind: "players_unavailable" });
            for (const player of lobby.players) if (!present.has(player.userId)) player.ready = false;
        } else {
            lobby.status = "playing";
            lobby.notice = null;
            lobby.players = lobby.players.map((player) => resetPlayerForMatch(player, 1));
        }
        await writeMultiplayerLobby(lobby);
    });
}

export async function disconnectMultiplayerPlayer(code: string, userId: number): Promise<void> {
    const lobby = await readMultiplayerLobby(code);
    if (!lobby || lobby.status === "playing") return;
    await cleanupDisconnectedMultiplayerPlayer(code, userId);
}

export async function createMultiplayerLobby(lobby: MultiplayerLobby): Promise<boolean> {
    const result = await redisClient.set(lobbyKey(lobby.code), JSON.stringify(lobby), {
        condition: "NX",
        expiration: { type: "EX", value: LOBBY_TTL_SECONDS },
    });
    if (result !== "OK") return false;
    if (!lobby.private) await redisClient.sAdd(LOBBY_INDEX_KEY, lobby.code);
    await publishMultiplayerLobby(lobby);
    await publishMultiplayerBrowserChanged();
    return true;
}

export async function writeMultiplayerLobby(lobby: MultiplayerLobby): Promise<void> {
    await redisClient.set(lobbyKey(lobby.code), JSON.stringify(lobby), { EX: LOBBY_TTL_SECONDS });
    if (lobby.status === "finished" || lobby.private) await redisClient.sRem(LOBBY_INDEX_KEY, lobby.code);
    else await redisClient.sAdd(LOBBY_INDEX_KEY, lobby.code);
    await publishMultiplayerLobby(lobby);
    await publishMultiplayerBrowserChanged();
}

async function deleteMultiplayerLobby(code: string): Promise<void> {
    const normalizedCode = normalizeLobbyCode(code);
    await Promise.all([redisClient.del(lobbyKey(normalizedCode)), redisClient.sRem(LOBBY_INDEX_KEY, normalizedCode)]);
    await publishMultiplayerLobbyDeleted(normalizedCode);
    await publishMultiplayerBrowserChanged();
}

async function getMultiplayerUserLobby(userId: number): Promise<string | null> {
    const code = await redisClient.get(userLobbyKey(userId));
    return code ? normalizeLobbyCode(code) : null;
}

export async function setMultiplayerUserLobby(userId: number, code: string): Promise<void> {
    await redisClient.set(userLobbyKey(userId), normalizeLobbyCode(code));
}

export async function clearMultiplayerUserLobby(userId: number, code: string): Promise<void> {
    await deleteIfValue(userLobbyKey(userId), normalizeLobbyCode(code));
}

export async function listMultiplayerLobbies(): Promise<MultiplayerLobbySummary[]> {
    const codes = await redisClient.sMembers(LOBBY_INDEX_KEY);
    if (codes.length === 0) return [];

    const lobbies = await Promise.all(codes.map((code) => readMultiplayerLobby(code)));
    const staleCodes = codes.filter((_, index) => !lobbies[index] || lobbies[index]?.status === "finished" || lobbies[index]?.private);
    if (staleCodes.length > 0) await redisClient.sRem(LOBBY_INDEX_KEY, staleCodes);

    return lobbies
        .filter((lobby): lobby is MultiplayerLobby => Boolean(lobby && lobby.status !== "finished" && !lobby.private))
        .map((lobby) => ({
            code: lobby.code,
            name: lobby.name,
            hostId: lobby.hostId,
            hostUsername: lobby.players.find((player) => player.userId === lobby.hostId)?.username ?? "Unknown",
            gameMode: lobby.gameMode,
            variant: lobby.variant,
            battleRoyale: lobby.battleRoyale,
            status: lobby.status as MultiplayerLobbySummary["status"],
            playerCount: lobby.players.length,
            maxPlayers: lobby.maxPlayers,
            createdAt: lobby.createdAt,
        }))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function withMultiplayerLobbyLock<T>(code: string, action: () => Promise<T>): Promise<T> {
    return withRedisLock(
        lobbyLockKey(normalizeLobbyCode(code)),
        { ttlMs: LOBBY_LOCK_TTL_MS, attempts: LOCK_ATTEMPTS, busyMessage: "Lobby is busy, please try again" },
        action,
    );
}

export function withMultiplayerUserLock<T>(userId: number, action: () => Promise<T>): Promise<T> {
    return withRedisLock(
        userLockKey(userId),
        { ttlMs: USER_LOCK_TTL_MS, attempts: LOCK_ATTEMPTS, busyMessage: "Multiplayer session is busy, please try again" },
        action,
    );
}

export async function removeMultiplayerUserFromLobby(code: string, userId: number): Promise<void> {
    const normalizedCode = normalizeLobbyCode(code);
    await withMultiplayerLobbyLock(normalizedCode, async () => {
        const lobby = await readMultiplayerLobby(normalizedCode);
        if (!lobby || !lobby.players.some((player) => player.userId === userId)) {
            await clearMultiplayerUserLobby(userId, normalizedCode);
            return;
        }

        const leavingPlayer = lobby.players.find((player) => player.userId === userId)!;
        await removeLeavingPlayer(lobby, leavingPlayer, (remaining) => remaining[0]);
    });
}

export async function markMultiplayerPlayerConnected(code: string, userId: number): Promise<MultiplayerLobby | null> {
    return withMultiplayerLobbyLock(code, async () => {
        const lobby = await readMultiplayerLobby(code);
        const player = lobby?.players.find((item) => item.userId === userId);
        if (!lobby || !player) return null;
        if (!player.hasConnected) {
            player.hasConnected = true;
            await writeMultiplayerLobby(lobby);
        }
        return lobby;
    });
}

export async function cleanupDisconnectedMultiplayerPlayer(code: string, userId: number, expectedJoinedAt?: string): Promise<void> {
    const normalizedCode = normalizeLobbyCode(code);
    await withMultiplayerLobbyLock(normalizedCode, async () => {
        const lobby = await readMultiplayerLobby(normalizedCode);
        const player = lobby?.players.find((item) => item.userId === userId);
        if (!lobby || !player || (expectedJoinedAt && (player.joinedAt !== expectedJoinedAt || player.hasConnected))) return;

        const present = new Set(await getPresentMultiplayerUsers(normalizedCode));
        if (present.has(userId)) return;

        if (player.completedMatch) {
            if (lobby.hostId !== userId) return;
            const nextHost = lobby.players.find((item) => item.userId !== userId && present.has(item.userId));
            if (!nextHost) return;
            lobby.hostId = nextHost.userId;
            appendLobbyMessage(lobby, { userId: nextHost.userId, username: nextHost.username, kind: "host_disconnected" });
            await writeMultiplayerLobby(lobby);
            return;
        }

        await removeLeavingPlayer(lobby, player, (remaining) => remaining.find((item) => present.has(item.userId)) ?? remaining[0]);
    });
}

export async function leaveCurrentMultiplayerLobby(userId: number, exceptCode?: string): Promise<void> {
    const currentCode = await getMultiplayerUserLobby(userId);
    const normalizedExceptCode = exceptCode ? normalizeLobbyCode(exceptCode) : null;
    if (currentCode) {
        if (currentCode !== normalizedExceptCode) await removeMultiplayerUserFromLobby(currentCode, userId);
        return;
    }

    const codes = await redisClient.sMembers(LOBBY_INDEX_KEY);
    for (const code of codes) {
        if (normalizeLobbyCode(code) === normalizedExceptCode) continue;
        const lobby = await readMultiplayerLobby(code);
        if (lobby?.players.some((player) => player.userId === userId)) {
            await removeMultiplayerUserFromLobby(code, userId);
        }
    }
}

export async function removeMultiplayerUser(userId: number): Promise<void> {
    await withMultiplayerUserLock(userId, async () => {
        await leaveCurrentMultiplayerLobby(userId);
        await redisClient.del(userLobbyKey(userId));
    });
    await revokeMultiplayerSocketTokens(userId);
}

async function requireMultiplayerLobbyAccess(
    code: string,
    userId: number,
    gameMode?: GameMode,
    variant?: GameVariant,
): Promise<MultiplayerLobby> {
    const lobby = await readMultiplayerLobby(code);
    if (!lobby || !lobby.players.some((player) => player.userId === userId)) {
        throw new UserFacingError("Multiplayer lobby not found");
    }
    if (gameMode && lobby.gameMode !== gameMode) throw new UserFacingError("Lobby game mode does not match");
    if (variant && lobby.variant !== variant) throw new UserFacingError("Lobby variant does not match");
    return lobby;
}

export async function requireActiveMultiplayerLobby(
    code: string,
    userId: number,
    gameMode: GameMode,
    variant: GameVariant,
): Promise<MultiplayerLobby> {
    const lobby = await requireMultiplayerLobbyAccess(code, userId, gameMode, variant);
    if (lobby.status !== "playing") throw new UserFacingError("Multiplayer game has not started");
    return lobby;
}

export async function readMultiplayerRound<T>(namespace: string, round: number): Promise<T | null> {
    const value = await redisClient.get(roundKey(normalizeLobbyCode(namespace), round));
    return value ? (JSON.parse(value) as T) : null;
}

export async function getOrCreateMultiplayerRound<T>(code: string, round: number, create: () => Promise<T>): Promise<T> {
    const normalizedCode = normalizeLobbyCode(code);
    const key = roundKey(normalizedCode, round);
    const existing = await redisClient.get(key);
    if (existing) return JSON.parse(existing) as T;

    return withRedisLock(
        roundLockKey(normalizedCode, round),
        { ttlMs: ROUND_LOCK_TTL_MS, attempts: ROUND_LOCK_ATTEMPTS, busyMessage: "Multiplayer round is still being prepared" },
        async () => {
            const current = await redisClient.get(key);
            if (current) return JSON.parse(current) as T;
            const value = await create();
            await redisClient.set(key, JSON.stringify(value), { EX: LOBBY_TTL_SECONDS });
            return value;
        },
    );
}

export function multiplayerRoundState(lobby: MultiplayerLobby, userId: number, round: number): MultiplayerRoundState {
    const player = lobby.players.find((item) => item.userId === userId);
    if (!player) throw new UserFacingError("Multiplayer lobby not found");

    const participants = lobby.players.filter((item) => !item.finished || item.submittedRound >= round);
    const submitted = player.submittedRound >= round;
    const submittedCount = participants.filter((item) => item.submittedRound >= round).length;
    const readyCount = participants.filter((item) => item.finished || item.readyRound >= round).length;
    const allSubmitted = participants.length > 0 && submittedCount === participants.length;
    const ready = player.finished || player.readyRound >= round;
    const allReady = allSubmitted && readyCount === participants.length;

    return { submitted, allSubmitted, ready, allReady, submittedCount, readyCount, participantCount: participants.length };
}

export async function getMultiplayerRoundState(code: string, userId: number, round: number): Promise<MultiplayerRoundState> {
    const lobby = await readMultiplayerLobby(code);
    if (!lobby) throw new UserFacingError("Multiplayer lobby not found");
    return multiplayerRoundState(lobby, userId, round);
}

export async function markMultiplayerRoundReady(
    code: string,
    userId: number,
    round: number,
    matchId: string,
): Promise<MultiplayerRoundState> {
    return withMultiplayerLobbyLock(code, async () => {
        const lobby = await readMultiplayerLobby(code);
        if (!lobby) throw new UserFacingError("Multiplayer lobby not found");
        if (lobby.status !== "playing" || lobby.matchId !== matchId) throw new UserFacingError("This match has ended");
        const player = lobby.players.find((item) => item.userId === userId);
        if (!player) throw new UserFacingError("Multiplayer lobby not found");

        const state = multiplayerRoundState(lobby, userId, round);
        if (!state.submitted || !state.allSubmitted) throw new UserFacingError("Waiting for other players to finish");

        player.readyRound = Math.max(player.readyRound, round);
        await writeMultiplayerLobby(lobby);
        return multiplayerRoundState(lobby, userId, round);
    });
}

export async function addMultiplayerMessage(code: string, userId: number, message: string): Promise<void> {
    const parsedMessage = message.trim();
    if (!parsedMessage || parsedMessage.length > 300) throw new UserFacingError("Invalid multiplayer message");

    await withMultiplayerLobbyLock(code, async () => {
        const lobby = await requireMultiplayerLobbyAccess(code, userId);
        const player = lobby.players.find((item) => item.userId === userId);
        if (!player) throw new UserFacingError("Multiplayer lobby not found");

        appendLobbyMessage(lobby, { userId, username: player.username, message: parsedMessage });
        await writeMultiplayerLobby(lobby);
    });
}

export async function updateMultiplayerProgress(
    code: string,
    userId: number,
    progress: {
        points: number;
        round: number;
        submittedRound?: number;
        readyRound?: number;
        resultRound?: number;
        resultCorrect?: boolean;
        resultGuess?: string | null;
        resultSkipped?: boolean;
        resultPoints?: number;
        scoreSessionId?: string | null;
        results?: MultiplayerPlayer["results"];
        finished?: boolean;
        completedMatch?: boolean;
    },
    matchId?: string,
): Promise<void> {
    await withMultiplayerLobbyLock(code, async () => {
        const lobby = await readMultiplayerLobby(code);
        if (!lobby || (matchId && lobby.matchId !== matchId)) return;
        // Saved results can arrive after the last player finishes and the lobby closes the match.
        const savedResult = progress.completedMatch === true || progress.scoreSessionId !== undefined;
        if (lobby.status !== "playing" && !(lobby.status === "finished" && savedResult)) return;
        const player = lobby.players.find((item) => item.userId === userId);
        if (!player) return;
        player.points = progress.points;
        player.round = progress.round;
        if (progress.submittedRound !== undefined) player.submittedRound = Math.max(player.submittedRound, progress.submittedRound);
        if (progress.readyRound !== undefined) player.readyRound = Math.max(player.readyRound, progress.readyRound);
        if (progress.resultRound !== undefined && progress.resultCorrect !== undefined) {
            player.resultRound = progress.resultRound;
            player.resultCorrect = progress.resultCorrect;
            player.resultGuess = progress.resultGuess;
            player.resultSkipped = progress.resultSkipped ?? false;
            player.resultPoints = progress.resultPoints ?? 0;
        }
        if (progress.scoreSessionId !== undefined) player.scoreSessionId = progress.scoreSessionId;
        if (progress.results !== undefined) player.results = progress.results;
        if (progress.finished !== undefined) player.finished = progress.finished;
        if (progress.completedMatch !== undefined) player.completedMatch = progress.completedMatch;
        finishLobbyWhenEveryoneIsDone(lobby);
        await writeMultiplayerLobby(lobby);
    });
}
