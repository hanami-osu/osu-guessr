"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createMultiplayerSocketTokenAction } from "@/actions/multiplayer-server";
import { useTranslationsContext } from "@/context/translations-provider";
import { ActionError, serverMessage, unwrap } from "@/lib/action-result";
import type { Translations } from "@/lib/i18n/translations";
import type { MultiplayerLobby, MultiplayerRoundState } from "./multiplayer";
import {
    parseMultiplayerMessage,
    stringifyMultiplayerMessage,
    type MultiplayerRpcAction,
    type MultiplayerRpcError,
    type MultiplayerRpcResult,
} from "./multiplayer-protocol";

type LobbyEvent = { type: "lobby"; lobby: MultiplayerLobby };
type DeletedEvent = { type: "deleted"; code: string };
type PresenceEvent = { type: "presence"; code: string; userIds: number[] };
type ErrorEvent = { type: "error"; message: string };
type SocketEvent = LobbyEvent | DeletedEvent | PresenceEvent | ErrorEvent | MultiplayerRpcResult | MultiplayerRpcError;

/** A connection problem the client words in its reader's language; anything the server said is shown as sent. */
type SocketError = { problem: keyof Translations["multiplayer"]["connection"] } | { message: string };

type PendingRequest = {
    message: string;
    sent: boolean;
    resolve(value: unknown): void;
    reject(reason: Error): void;
};

// The server closes with 1008 when the lobby is gone or the user is not a member, so retrying cannot succeed.
const SOCKET_REJECTED_CODE = 1008;
const LOBBY_UNAVAILABLE_MESSAGE = "This lobby is no longer available";

function getRoundState(lobby: MultiplayerLobby | null, userId: number | null, round: number | undefined): MultiplayerRoundState | null {
    if (!lobby || !userId || round === undefined) return null;
    const player = lobby.players.find((item) => item.userId === userId);
    if (!player) return null;

    const participants = lobby.players.filter((item) => !item.finished || item.submittedRound >= round);
    const submitted = player.submittedRound >= round;
    const submittedCount = participants.filter((item) => item.submittedRound >= round).length;
    const readyCount = participants.filter((item) => item.finished || item.readyRound >= round).length;
    const allSubmitted = participants.length > 0 && submittedCount === participants.length;
    const ready = player.finished || player.readyRound >= round;
    const allReady = allSubmitted && readyCount === participants.length;
    return { submitted, allSubmitted, ready, allReady, submittedCount, readyCount, participantCount: participants.length };
}

export function useMultiplayerSocket(code?: string, round?: number, enabled: boolean = true) {
    const [lobby, setLobby] = useState<MultiplayerLobby | null>(null);
    const [userId, setUserId] = useState<number | null>(null);
    const [connected, setConnected] = useState(false);
    const [presenceUserIds, setPresenceUserIds] = useState<Set<number> | null>(null);
    const { t } = useTranslationsContext();
    const [error, setError] = useState<SocketError | null>(null);
    const [unavailable, setUnavailable] = useState(false);
    const socketRef = useRef<WebSocket | null>(null);
    const pendingRequestsRef = useRef(new Map<string, PendingRequest>());
    const unavailableRef = useRef(false);

    useEffect(() => {
        if (!code || !enabled) {
            setConnected(false);
            setLobby(null);
            setPresenceUserIds(null);
            setUnavailable(false);
            return;
        }

        let active = true;
        let reconnectTimer: number | null = null;
        unavailableRef.current = false;

        const connect = async () => {
            try {
                const credentials = await unwrap(createMultiplayerSocketTokenAction());
                if (!active) return;
                setUserId(credentials.userId);

                const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
                const url = new URL(`${protocol}//${window.location.host}/multiplayer-ws`);
                url.searchParams.set("code", code);
                url.searchParams.set("token", credentials.token);

                const socket = new WebSocket(url);
                socketRef.current = socket;
                socket.onopen = () => {
                    if (!active) return;
                    setConnected(true);
                    setError(null);
                    for (const request of pendingRequestsRef.current.values()) {
                        if (request.sent) continue;
                        request.sent = true;
                        socket.send(request.message);
                    }
                };
                socket.onmessage = (event) => {
                    if (!active) return;
                    try {
                        const message = parseMultiplayerMessage<SocketEvent>(String(event.data));
                        if (message.type === "lobby") {
                            setLobby(message.lobby);
                            setUnavailable(false);
                        } else if (message.type === "deleted") {
                            setLobby(null);
                            setUnavailable(true);
                        } else if (message.type === "presence") setPresenceUserIds(new Set(message.userIds));
                        else if (message.type === "rpc_result") {
                            const pending = pendingRequestsRef.current.get(message.id);
                            if (pending) {
                                pendingRequestsRef.current.delete(message.id);
                                pending.resolve(message.result);
                            }
                        } else if (message.type === "rpc_error") {
                            const pending = pendingRequestsRef.current.get(message.id);
                            if (pending) {
                                pendingRequestsRef.current.delete(message.id);
                                pending.reject(new ActionError(message.message, message.code));
                            }
                        } else if (message.type === "error") setError({ message: message.message });
                    } catch {
                        setError({ problem: "invalidUpdate" });
                    }
                };
                socket.onclose = (event) => {
                    if (!active) return;
                    setConnected(false);
                    if (socketRef.current === socket) socketRef.current = null;
                    const rejected = event.code === SOCKET_REJECTED_CODE;
                    for (const [id, request] of pendingRequestsRef.current) {
                        if (!request.sent && !rejected) continue;
                        pendingRequestsRef.current.delete(id);
                        request.reject(new Error(rejected ? LOBBY_UNAVAILABLE_MESSAGE : "Connection closed"));
                    }
                    if (rejected) {
                        unavailableRef.current = true;
                        setUnavailable(true);
                        setError({ problem: "lobbyUnavailable" });
                        return;
                    }
                    reconnectTimer = window.setTimeout(() => void connect(), 1000);
                };
                socket.onerror = () => {
                    if (active) setConnected(false);
                };
            } catch (cause) {
                if (!active) return;
                setConnected(false);
                const message = serverMessage(cause);
                setError(message ? { message } : { problem: "connectFailed" });
                reconnectTimer = window.setTimeout(() => void connect(), 1500);
            }
        };

        void connect();
        return () => {
            active = false;
            if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
            socketRef.current?.close();
            socketRef.current = null;
        };
    }, [code, enabled]);

    const request = useCallback(
        function request<T>(action: MultiplayerRpcAction, payload: Record<string, unknown>): Promise<T> {
            if (!code || !enabled) return Promise.reject(new Error("Multiplayer connection is unavailable"));
            if (unavailableRef.current) return Promise.reject(new Error(LOBBY_UNAVAILABLE_MESSAGE));

            const id = crypto.randomUUID();
            const message = stringifyMultiplayerMessage({ type: "rpc", id, action, payload });
            return new Promise<T>((resolve, reject) => {
                const pending: PendingRequest = {
                    message,
                    sent: false,
                    resolve: (value) => resolve(value as T),
                    reject,
                };
                pendingRequestsRef.current.set(id, pending);

                const socket = socketRef.current;
                if (socket?.readyState === WebSocket.OPEN) {
                    pending.sent = true;
                    socket.send(message);
                }
            });
        },
        [code, enabled],
    );

    const sendReady = useCallback(
        (readyRound: number): boolean => {
            const socket = socketRef.current;
            if (!socket || socket.readyState !== WebSocket.OPEN) {
                setError({ problem: "reconnecting" });
                return false;
            }
            if (!lobby) return false;
            socket.send(JSON.stringify({ type: "ready", round: readyRound, matchId: lobby.matchId }));
            return true;
        },
        [lobby],
    );

    const sendChat = useCallback((message: string): boolean => {
        const socket = socketRef.current;
        if (!socket || socket.readyState !== WebSocket.OPEN) {
            setError({ problem: "reconnecting" });
            return false;
        }
        socket.send(JSON.stringify({ type: "chat", message }));
        return true;
    }, []);

    const getSocketRoundState = useCallback((targetRound: number) => getRoundState(lobby, userId, targetRound), [lobby, userId]);
    const roundState = useMemo(() => (round === undefined ? null : getSocketRoundState(round)), [getSocketRoundState, round]);

    return {
        lobby,
        userId,
        connected,
        presenceUserIds,
        roundState,
        getRoundState: getSocketRoundState,
        error: error && ("message" in error ? error.message : t.multiplayer.connection[error.problem]),
        unavailable,
        request,
        sendReady,
        sendChat,
    };
}
