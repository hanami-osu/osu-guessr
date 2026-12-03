import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import redisClient from "@/lib/infra/redis";
import { GameMode, type GameVariant } from "@/lib/game/config";
import { applyGameRoundForUser, endGameForUser, getSuggestions, resumeGameForUser, startGameForUser } from "@/lib/game/server";
import type { ActionErrorCode } from "@/lib/action-result";
import { UserFacingError } from "@/lib/errors";
import type { GameRoundAction } from "@/lib/game/types";
import { readRun } from "@/lib/game/run-state";
import {
    endScorePpRunForUser,
    getScorePpRoundForUser,
    resumeScorePpRunForUser,
    startScorePpRunForUser,
    submitScorePpGuessForUser,
} from "@/lib/score-pp/server";
import { getPlayAlongRound, submitPlayAlongGuess } from "./play-along";
import { parseMultiplayerMessage, stringifyMultiplayerMessage, type MultiplayerRpcRequest } from "./multiplayer-protocol";
import {
    addMultiplayerMessage,
    cleanupDisconnectedMultiplayerPlayer,
    finishMultiplayerCountdown,
    markMultiplayerPlayerConnected,
    markMultiplayerRoundReady,
    normalizeLobbyCode,
    readMultiplayerLobby,
    toPublicMultiplayerLobby,
    type MultiplayerLobby,
} from "./multiplayer";
import {
    consumeMultiplayerSocketToken,
    getPresentMultiplayerUsers,
    MULTIPLAYER_BROWSER_CHANNEL,
    MULTIPLAYER_CHANNEL_PREFIX,
    publishMultiplayerRealtimeEvent,
    PRESENCE_TTL_MS,
    type MultiplayerRealtimeEvent,
} from "./multiplayer-realtime";

type UpgradeHandler = (request: IncomingMessage, socket: Duplex, head: Buffer) => unknown;

const SOCKET_PATH = "/multiplayer-ws";
const HEARTBEAT_MS = 10_000;
const DISCONNECT_GRACE_MS = 5_000;

type SocketContext = {
    code: string;
    userId: number;
    connectionId: string;
    alive: boolean;
};

type ClientMessage =
    | {
          type: "ready";
          round: number;
          matchId: string;
      }
    | {
          type: "chat";
          message: string;
      }
    | MultiplayerRpcRequest;

const socketsByLobby = new Map<string, Set<WebSocket>>();
const browserSockets = new Set<WebSocket>();
const socketContexts = new WeakMap<WebSocket, SocketContext>();
const countdowns = new Map<string, ReturnType<typeof setTimeout>>();
const disconnectCleanups = new Map<string, ReturnType<typeof setTimeout>>();

function scheduleCountdown(lobby: MultiplayerLobby): void {
    const previous = countdowns.get(lobby.code);
    if (previous) clearTimeout(previous);
    countdowns.delete(lobby.code);
    if (lobby.status !== "starting" || !lobby.startAt) return;
    const timer = setTimeout(
        () => {
            countdowns.delete(lobby.code);
            void finishMultiplayerCountdown(lobby.code).catch((error) => console.error("Failed to start multiplayer match:", error));
        },
        Math.max(0, lobby.startAt - Date.now()),
    );
    countdowns.set(lobby.code, timer);
    timer.unref();
}

function presenceKey(code: string): string {
    return `multiplayer_presence:${code}`;
}

function presenceMember(userId: number, connectionId: string): string {
    return `${userId}:${connectionId}`;
}

async function touchPresence(context: SocketContext): Promise<void> {
    await redisClient.zAdd(presenceKey(context.code), [
        {
            score: Date.now(),
            value: presenceMember(context.userId, context.connectionId),
        },
    ]);
    await redisClient.expire(presenceKey(context.code), Math.ceil(PRESENCE_TTL_MS / 1000) * 2);
}

async function removePresence(context: SocketContext): Promise<void> {
    await redisClient.zRem(presenceKey(context.code), presenceMember(context.userId, context.connectionId));
}

function broadcast(code: string, event: MultiplayerRealtimeEvent): void {
    const payload = JSON.stringify(event);
    for (const socket of socketsByLobby.get(code) ?? []) {
        if (socket.readyState === WebSocket.OPEN) socket.send(payload);
    }
}

async function publishPresence(code: string): Promise<void> {
    const userIds = await getPresentMultiplayerUsers(code);
    await publishMultiplayerRealtimeEvent(code, { type: "presence", code, userIds });
}

function scheduleDisconnectedPlayerCleanup(context: Pick<SocketContext, "code" | "userId">): void {
    const key = `${context.code}:${context.userId}`;
    const previous = disconnectCleanups.get(key);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
        if (disconnectCleanups.get(key) !== timer) return;
        disconnectCleanups.delete(key);
        void cleanupDisconnectedMultiplayerPlayer(context.code, context.userId).catch((error) =>
            console.error("Failed to clean up disconnected multiplayer player:", error),
        );
    }, DISCONNECT_GRACE_MS);
    disconnectCleanups.set(key, timer);
    timer.unref();
}

function parseClientMessage(data: RawData): ClientMessage | null {
    try {
        const value = parseMultiplayerMessage<Record<string, unknown>>(data.toString());
        if (value.type === "ready") {
            if (!Number.isInteger(value.round) || Number(value.round) < 1 || typeof value.matchId !== "string") return null;
            return { type: "ready", round: Number(value.round), matchId: value.matchId };
        }
        if (value.type === "chat" && typeof value.message === "string") {
            return { type: "chat", message: value.message };
        }
        if (
            value.type === "rpc" &&
            typeof value.id === "string" &&
            typeof value.action === "string" &&
            value.payload &&
            typeof value.payload === "object"
        ) {
            return value as MultiplayerRpcRequest;
        }
        return null;
    } catch {
        return null;
    }
}

async function requireMultiplayerSession(context: SocketContext, value: unknown): Promise<string> {
    if (typeof value !== "string") throw new UserFacingError("Invalid game session");
    const run = await readRun(value);
    if (!run || run.userId !== context.userId) throw new UserFacingError("Game session not found or expired", "session_expired");
    if (!run.lobby || normalizeLobbyCode(run.lobby.code) !== context.code)
        throw new UserFacingError("Game session does not belong to this lobby");
    const lobby = await readMultiplayerLobby(context.code);
    if (!lobby || lobby.matchId !== run.lobby.matchId || (lobby.status !== "playing" && lobby.status !== "finished")) {
        throw new UserFacingError("Game session belongs to a previous match", "session_expired");
    }
    return value;
}

async function handleRpc(context: SocketContext, message: MultiplayerRpcRequest): Promise<unknown> {
    const payload = message.payload;
    switch (message.action) {
        case "battle_royale.guess":
            return submitPlayAlongGuess(context.code, context.userId, payload.matchId, payload.round, payload.guess);
        case "battle_royale.round":
            return getPlayAlongRound(context.code, context.userId, payload.matchId, payload.round);
        case "game.start":
            return startGameForUser(context.userId, payload.gameMode as GameMode, payload.variant as GameVariant, context.code);
        case "game.state": {
            const sessionId = await requireMultiplayerSession(context, payload.sessionId);
            return resumeGameForUser(context.userId, sessionId);
        }
        case "game.submit": {
            const sessionId = await requireMultiplayerSession(context, payload.sessionId);
            return applyGameRoundForUser(context.userId, sessionId, payload.action as GameRoundAction);
        }
        case "game.end": {
            const sessionId = await requireMultiplayerSession(context, payload.sessionId);
            return endGameForUser(context.userId, sessionId);
        }
        case "game.suggestions":
            return getSuggestions(payload.query as string, payload.gameMode as GameMode);
        case "score_pp.start":
            return startScorePpRunForUser(context.userId, payload.variant as GameVariant, context.code);
        case "score_pp.state": {
            const sessionId = await requireMultiplayerSession(context, payload.sessionId);
            return resumeScorePpRunForUser(context.userId, sessionId);
        }
        case "score_pp.round": {
            const sessionId = await requireMultiplayerSession(context, payload.sessionId);
            return getScorePpRoundForUser(context.userId, sessionId, payload.round as number);
        }
        case "score_pp.submit": {
            const sessionId = await requireMultiplayerSession(context, payload.sessionId);
            return submitScorePpGuessForUser(
                context.userId,
                sessionId,
                payload.pairId as number,
                payload.selectedScoreId as string | null,
                payload.submissionType as "guess" | "skip" | "timeout",
            );
        }
        case "score_pp.end": {
            const sessionId = await requireMultiplayerSession(context, payload.sessionId);
            return endScorePpRunForUser(context.userId, sessionId);
        }
        default:
            throw new UserFacingError("Unknown multiplayer action");
    }
}

/** Expected failures keep their message; anything else is logged here and reported without details. */
function toClientError(error: unknown): { message: string; code: ActionErrorCode } {
    if (error instanceof UserFacingError) return { message: error.message, code: error.code };
    console.error("Multiplayer action failed:", error);
    return { message: "Multiplayer action failed", code: "internal" };
}

async function handleSocketMessage(socket: WebSocket, data: RawData): Promise<void> {
    const context = socketContexts.get(socket);
    if (!context) return;
    const message = parseClientMessage(data);
    if (!message) {
        socket.send(JSON.stringify({ type: "error", message: "Invalid multiplayer message" }));
        return;
    }

    try {
        if (message.type === "ready") {
            await markMultiplayerRoundReady(context.code, context.userId, message.round, message.matchId);
            return;
        }
        if (message.type === "chat") {
            await addMultiplayerMessage(context.code, context.userId, message.message);
            return;
        }
        const result = await handleRpc(context, message);
        socket.send(stringifyMultiplayerMessage({ type: "rpc_result", id: message.id, result }));
    } catch (error) {
        const failure = toClientError(error);
        if (message.type === "rpc") socket.send(stringifyMultiplayerMessage({ type: "rpc_error", id: message.id, ...failure }));
        else socket.send(JSON.stringify({ type: "error", ...failure }));
    }
}

async function registerSocket(socket: WebSocket, requestUrl: URL): Promise<void> {
    if (requestUrl.searchParams.get("mode") === "browser") {
        browserSockets.add(socket);
        socket.on("close", () => browserSockets.delete(socket));
        return;
    }

    const pendingMessages: RawData[] = [];
    let messageHandlerReady = false;
    socket.on("message", (data) => {
        if (!messageHandlerReady) {
            pendingMessages.push(data);
            return;
        }
        void handleSocketMessage(socket, data);
    });

    const token = requestUrl.searchParams.get("token");
    const rawCode = requestUrl.searchParams.get("code");
    if (!token || !rawCode) {
        socket.close(1008, "Missing multiplayer credentials");
        return;
    }

    const code = normalizeLobbyCode(rawCode);
    const userId = await consumeMultiplayerSocketToken(token);
    const lobby = userId ? await readMultiplayerLobby(code) : null;
    if (!userId || !lobby || !lobby.players.some((player) => player.userId === userId)) {
        socket.close(1008, "Multiplayer lobby unavailable");
        return;
    }

    if (socket.readyState !== WebSocket.OPEN) return;

    const context: SocketContext = {
        code,
        userId,
        connectionId: crypto.randomUUID(),
        alive: true,
    };
    const cleanupKey = `${code}:${userId}`;
    const pendingCleanup = disconnectCleanups.get(cleanupKey);
    if (pendingCleanup) clearTimeout(pendingCleanup);
    disconnectCleanups.delete(cleanupKey);
    socketContexts.set(socket, context);
    const room = socketsByLobby.get(code) ?? new Set<WebSocket>();
    room.add(socket);
    socketsByLobby.set(code, room);

    socket.on("pong", () => {
        const current = socketContexts.get(socket);
        if (current) current.alive = true;
    });
    socket.on("close", () => {
        const current = socketContexts.get(socket);
        if (!current) return;
        const currentRoom = socketsByLobby.get(current.code);
        currentRoom?.delete(socket);
        if (currentRoom?.size === 0) socketsByLobby.delete(current.code);
        void removePresence(current)
            .then(async () => {
                await publishPresence(current.code);
                scheduleDisconnectedPlayerCleanup(current);
            })
            .catch(console.error);
    });

    while (pendingMessages.length > 0) {
        const message = pendingMessages.shift();
        if (message) await handleSocketMessage(socket, message);
    }
    messageHandlerReady = true;

    await touchPresence(context);
    if (socket.readyState !== WebSocket.OPEN) {
        await removePresence(context);
        return;
    }
    const currentLobby = await markMultiplayerPlayerConnected(code, userId);
    if (!currentLobby) {
        socket.close(1008, "Multiplayer lobby unavailable");
        return;
    }
    scheduleCountdown(currentLobby);
    socket.send(JSON.stringify({ type: "lobby", lobby: toPublicMultiplayerLobby(currentLobby) } satisfies MultiplayerRealtimeEvent));
    socket.send(
        JSON.stringify({ type: "presence", code, userIds: await getPresentMultiplayerUsers(code) } satisfies MultiplayerRealtimeEvent),
    );
    await publishPresence(code);
}

/** Serves multiplayer sockets on SOCKET_PATH and hands every other upgrade (such as Next's dev HMR) to `fallbackUpgrade`. */
export async function attachMultiplayerSocketServer(server: Server, fallbackUpgrade: UpgradeHandler): Promise<void> {
    const wss = new WebSocketServer({ noServer: true });
    const subscriber = redisClient.duplicate();
    await subscriber.connect();
    await subscriber.subscribe(MULTIPLAYER_BROWSER_CHANNEL, () => {
        const payload = JSON.stringify({ type: "lobbies_changed" });
        for (const socket of browserSockets) {
            if (socket.readyState === WebSocket.OPEN) socket.send(payload);
        }
    });
    await subscriber.pSubscribe(`${MULTIPLAYER_CHANNEL_PREFIX}*`, (message) => {
        try {
            const event = JSON.parse(message) as MultiplayerRealtimeEvent;
            const code = event.type === "lobby" ? event.lobby.code : event.code;
            if (event.type === "lobby") scheduleCountdown(event.lobby);
            broadcast(normalizeLobbyCode(code), event);
        } catch (error) {
            console.error("Invalid multiplayer realtime event:", error);
        }
    });

    server.on("upgrade", (request, socket, head) => {
        const requestUrl = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
        if (requestUrl.pathname !== SOCKET_PATH) {
            void fallbackUpgrade(request, socket, head);
            return;
        }

        wss.handleUpgrade(request, socket, head, (webSocket) => {
            wss.emit("connection", webSocket, request);
            void registerSocket(webSocket, requestUrl).catch((error) => {
                console.error("Failed to register multiplayer socket:", error);
                webSocket.close(1011, "Multiplayer connection failed");
            });
        });
    });

    const heartbeat = setInterval(() => {
        for (const socket of wss.clients) {
            const context = socketContexts.get(socket);
            if (!context) continue;
            if (!context.alive) {
                socket.terminate();
                continue;
            }
            context.alive = false;
            socket.ping();
            void touchPresence(context).catch(console.error);
        }

        for (const code of socketsByLobby.keys()) {
            void getPresentMultiplayerUsers(code)
                .then(async (userIds) => {
                    broadcast(code, { type: "presence", code, userIds });
                    const lobby = await readMultiplayerLobby(code);
                    if (lobby?.status === "starting") scheduleCountdown(lobby);
                    if (lobby && lobby.status !== "playing") {
                        for (const player of lobby.players) {
                            if (
                                !userIds.includes(player.userId) &&
                                (!player.completedMatch || lobby.hostId === player.userId) &&
                                Date.now() - Date.parse(player.joinedAt) >= HEARTBEAT_MS
                            ) {
                                const cleanupKey = `${code}:${player.userId}`;
                                if (!disconnectCleanups.has(cleanupKey)) scheduleDisconnectedPlayerCleanup({ code, userId: player.userId });
                            }
                        }
                    }
                })
                .catch(console.error);
        }
    }, HEARTBEAT_MS);
    heartbeat.unref();
}
