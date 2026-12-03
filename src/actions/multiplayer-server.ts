"use server";

import { z } from "zod";
import { GameMode, MULTIPLAYER_VARIANTS, type MultiplayerVariant } from "@/lib/game/config";
import { UserFacingError } from "@/lib/errors";
import { actionResult, type ActionResult } from "@/lib/action-result";
import { getAuthSession, type AuthenticatedSession } from "./server";
import {
    appendLobbyMessage,
    createMultiplayerLobby,
    cleanupDisconnectedMultiplayerPlayer,
    cancelMultiplayerCountdown,
    clearMultiplayerUserLobby,
    isMultiplayerLobbyHost,
    leaveCurrentMultiplayerLobby,
    listMultiplayerLobbies,
    newLobbyPlayer,
    normalizeLobbyCode,
    readMultiplayerLobby,
    removeMultiplayerUserFromLobby,
    resetPlayerForMatch,
    setMultiplayerUserLobby,
    toPublicMultiplayerLobby,
    type MultiplayerLobby,
    type MultiplayerLobbySummary,
    type MultiplayerPlayer,
    withMultiplayerLobbyLock,
    withMultiplayerUserLock,
    writeMultiplayerLobby,
} from "@/lib/multiplayer/multiplayer";
import { createMultiplayerSocketToken, getPresentMultiplayerUsers } from "@/lib/multiplayer/multiplayer-realtime";

const gameModeSchema = z.enum([GameMode.Background, GameMode.Audio, GameMode.Skin, GameMode.ScorePp]);
const variantSchema = z.enum(MULTIPLAYER_VARIANTS);
const lobbyCodeSchema = z
    .string()
    .trim()
    .min(6)
    .max(8)
    .regex(/^[A-Z0-9]+$/);
const lobbySettingsSchema = z.object({
    name: z.string().trim().min(1).max(40),
    maxPlayers: z.number().int().min(2).max(16),
    private: z.boolean(),
    gameMode: gameModeSchema,
    variant: variantSchema,
});
const LOBBY_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const JOIN_CONNECT_TIMEOUT_MS = 15_000;
const START_COUNTDOWN_MS = 3_000;

function scheduleUnconnectedPlayerCleanup(code: string, userId: number, joinedAt: string): void {
    const timer = setTimeout(() => {
        void cleanupDisconnectedMultiplayerPlayer(code, userId, joinedAt).catch((error) =>
            console.error("Failed to clean up unconnected multiplayer player:", error),
        );
    }, JOIN_CONNECT_TIMEOUT_MS);
    timer.unref();
}

function newLobbyCode(): string {
    return Array.from({ length: 8 }, () => LOBBY_CODE_ALPHABET[Math.floor(Math.random() * LOBBY_CODE_ALPHABET.length)]).join("");
}

function parseLobbyCode(code: string): string {
    return lobbyCodeSchema.parse(normalizeLobbyCode(code));
}

/** Battle Royale is played as Death, with the lobby marking the match as Battle Royale. */
function lobbySetup(variant: MultiplayerVariant): Pick<MultiplayerLobby, "variant" | "battleRoyale"> {
    return variant === "battle_royale" ? { variant: "death", battleRoyale: true } : { variant, battleRoyale: false };
}

function playerFromSession(session: AuthenticatedSession): MultiplayerPlayer {
    return newLobbyPlayer({
        userId: session.user.banchoId,
        username: session.user.name ?? `User ${session.user.banchoId}`,
        avatarUrl: session.user.image ?? null,
    });
}

/** Locks the lobby, checks that the caller hosts it, applies `change` and saves the result. */
async function changeLobbyAsHost(
    code: string,
    notHostMessage: string,
    change: (lobby: MultiplayerLobby, session: AuthenticatedSession) => void | Promise<void>,
): Promise<MultiplayerLobby> {
    const normalizedCode = parseLobbyCode(code);
    const session = await getAuthSession();
    return withMultiplayerLobbyLock(normalizedCode, async () => {
        const lobby = await readMultiplayerLobby(normalizedCode);
        if (!lobby) throw new UserFacingError("Lobby not found");
        if (!isMultiplayerLobbyHost(lobby, session.user.banchoId)) throw new UserFacingError(notHostMessage);
        await change(lobby, session);
        await writeMultiplayerLobby(lobby);
        return toPublicMultiplayerLobby(lobby);
    });
}

export async function createMultiplayerLobbyAction(settings: z.input<typeof lobbySettingsSchema>): Promise<ActionResult<string>> {
    return actionResult(async () => {
        const parsedSettings = lobbySettingsSchema.parse(settings);
        const session = await getAuthSession();
        const userId = session.user.banchoId;

        return withMultiplayerUserLock(userId, async () => {
            await leaveCurrentMultiplayerLobby(userId);

            for (let attempt = 0; attempt < 10; attempt += 1) {
                const code = newLobbyCode();
                const hostPlayer = playerFromSession(session);
                const lobby: MultiplayerLobby = {
                    code,
                    name: parsedSettings.name,
                    maxPlayers: parsedSettings.maxPlayers,
                    private: parsedSettings.private,
                    hostId: userId,
                    gameMode: parsedSettings.gameMode,
                    ...lobbySetup(parsedSettings.variant),
                    status: "waiting",
                    createdAt: new Date().toISOString(),
                    matchId: crypto.randomUUID(),
                    startAt: null,
                    setupVersion: 0,
                    notice: null,
                    players: [hostPlayer],
                    messages: [],
                };
                if (await createMultiplayerLobby(lobby)) {
                    await setMultiplayerUserLobby(userId, code);
                    scheduleUnconnectedPlayerCleanup(code, userId, hostPlayer.joinedAt);
                    return code;
                }
            }

            throw new UserFacingError("Could not create a multiplayer lobby, please try again");
        });
    });
}

export async function listMultiplayerLobbiesAction(): Promise<MultiplayerLobbySummary[]> {
    return listMultiplayerLobbies();
}

export async function createMultiplayerSocketTokenAction(): Promise<ActionResult<{ token: string; userId: number }>> {
    return actionResult(async () => {
        const session = await getAuthSession();
        return {
            token: await createMultiplayerSocketToken(session.user.banchoId),
            userId: session.user.banchoId,
        };
    });
}

export async function joinMultiplayerLobbyAction(code: string): Promise<ActionResult<MultiplayerLobby>> {
    return actionResult(async () => {
        const parsedCode = lobbyCodeSchema.safeParse(normalizeLobbyCode(code));
        if (!parsedCode.success) throw new UserFacingError("Invalid lobby code");
        const normalizedCode = parsedCode.data;
        const session = await getAuthSession();
        const userId = session.user.banchoId;

        return withMultiplayerUserLock(userId, async () => {
            let joinedAt: string | null = null;
            const joinedLobby = await withMultiplayerLobbyLock(normalizedCode, async () => {
                const lobby = await readMultiplayerLobby(normalizedCode);
                if (!lobby) throw new UserFacingError("Lobby not found");
                if (lobby.players.some((player) => player.userId === userId)) return lobby;
                if (lobby.status !== "waiting") throw new UserFacingError("This lobby has already started");
                if (lobby.players.length >= lobby.maxPlayers) throw new UserFacingError("This lobby is full");
                const joinedPlayer = playerFromSession(session);
                lobby.players.push(joinedPlayer);
                joinedAt = joinedPlayer.joinedAt;
                appendLobbyMessage(lobby, {
                    userId,
                    username: joinedPlayer.username,
                    message: "joined the lobby.",
                    sentAt: joinedPlayer.joinedAt,
                    kind: "join",
                });
                await writeMultiplayerLobby(lobby);
                return lobby;
            });

            try {
                await leaveCurrentMultiplayerLobby(userId, normalizedCode);
            } catch (error) {
                if (joinedAt) await removeMultiplayerUserFromLobby(normalizedCode, userId).catch(() => undefined);
                throw error;
            }
            await setMultiplayerUserLobby(userId, normalizedCode);
            if (joinedAt) scheduleUnconnectedPlayerCleanup(normalizedCode, userId, joinedAt);
            return toPublicMultiplayerLobby(joinedLobby);
        });
    });
}

export async function updateMultiplayerLobbyAction(
    code: string,
    settings: z.input<typeof lobbySettingsSchema>,
): Promise<ActionResult<MultiplayerLobby>> {
    return actionResult(async () => {
        const parsedSettings = lobbySettingsSchema.parse(settings);
        const setup = lobbySetup(parsedSettings.variant);

        return changeLobbyAsHost(code, "Only a host can change lobby settings", (lobby, session) => {
            if (lobby.status !== "waiting") throw new UserFacingError("Lobby settings cannot be changed after the game starts");
            if (parsedSettings.maxPlayers < lobby.players.length) {
                throw new UserFacingError("Max players cannot be lower than the current player count");
            }

            if (
                lobby.gameMode !== parsedSettings.gameMode ||
                lobby.variant !== setup.variant ||
                Boolean(lobby.battleRoyale) !== setup.battleRoyale
            ) {
                lobby.setupVersion += 1;
                for (const player of lobby.players) player.ready = false;
                lobby.notice = null;
                appendLobbyMessage(lobby, {
                    userId: session.user.banchoId,
                    username: session.user.name ?? "Host",
                    message: "Setup changed. Ready up again.",
                    kind: "system",
                });
            }
            Object.assign(lobby, {
                name: parsedSettings.name,
                maxPlayers: parsedSettings.maxPlayers,
                private: parsedSettings.private,
                gameMode: parsedSettings.gameMode,
                ...setup,
            });
        });
    });
}

export async function kickMultiplayerPlayerAction(code: string, targetUserId: number): Promise<ActionResult<MultiplayerLobby>> {
    return actionResult(async () => {
        const parsedTargetUserId = z.number().int().positive().parse(targetUserId);

        return changeLobbyAsHost(code, "Only a host can kick players", async (lobby) => {
            if (lobby.status !== "waiting") throw new UserFacingError("Players cannot be kicked after the game starts");
            if (isMultiplayerLobbyHost(lobby, parsedTargetUserId)) throw new UserFacingError("The host cannot be kicked");

            lobby.players = lobby.players.filter((player) => player.userId !== parsedTargetUserId);
            await clearMultiplayerUserLobby(parsedTargetUserId, lobby.code);
        });
    });
}

export async function transferMultiplayerHostAction(code: string, targetUserId: number): Promise<ActionResult<MultiplayerLobby>> {
    return actionResult(async () => {
        const parsedTargetUserId = z.number().int().positive().parse(targetUserId);

        return changeLobbyAsHost(code, "Only the host can transfer host", async (lobby) => {
            if (lobby.status === "playing") throw new UserFacingError("Host cannot be transferred during a game");
            if (!lobby.players.some((player) => player.userId === parsedTargetUserId))
                throw new UserFacingError("Player not found in lobby");
            if (parsedTargetUserId === lobby.hostId) return;
            if (!(await getPresentMultiplayerUsers(lobby.code)).includes(parsedTargetUserId)) {
                throw new UserFacingError("The new host must be connected");
            }

            cancelMultiplayerCountdown(lobby, "Host changed. Start cancelled.");
            lobby.players.find((player) => player.userId === lobby.hostId)!.ready = false;
            lobby.hostId = parsedTargetUserId;
        });
    });
}

export async function leaveMultiplayerLobbyAction(code: string): Promise<ActionResult<void>> {
    return actionResult(async () => {
        const normalizedCode = parseLobbyCode(code);
        const session = await getAuthSession();

        await withMultiplayerUserLock(session.user.banchoId, async () => {
            await removeMultiplayerUserFromLobby(normalizedCode, session.user.banchoId);
        });
    });
}

export async function startMultiplayerLobbyAction(code: string): Promise<ActionResult<MultiplayerLobby>> {
    return actionResult(async () => {
        return changeLobbyAsHost(code, "Only a host can start the lobby", async (lobby) => {
            if (lobby.status !== "waiting") return;
            if (lobby.players.length < 2) throw new UserFacingError("At least two players are required");
            const present = new Set(await getPresentMultiplayerUsers(lobby.code));
            if (lobby.players.some((player) => !present.has(player.userId)))
                throw new UserFacingError("Waiting for all players to connect");
            if (lobby.players.some((player) => player.userId !== lobby.hostId && !player.ready)) {
                throw new UserFacingError("Waiting for all players to ready up");
            }

            lobby.status = "starting";
            lobby.startAt = Date.now() + START_COUNTDOWN_MS;
            lobby.matchId = crypto.randomUUID();
            lobby.notice = null;
        });
    });
}

export async function setMultiplayerReadyAction(
    code: string,
    ready: boolean,
    setupVersion: number,
): Promise<ActionResult<MultiplayerLobby>> {
    return actionResult(async () => {
        const normalizedCode = parseLobbyCode(code);
        const parsedReady = z.boolean().parse(ready);
        const parsedVersion = z.number().int().nonnegative().parse(setupVersion);
        const session = await getAuthSession();
        return withMultiplayerLobbyLock(normalizedCode, async () => {
            const lobby = await readMultiplayerLobby(normalizedCode);
            const player = lobby?.players.find((item) => item.userId === session.user.banchoId);
            if (!lobby || !player) throw new UserFacingError("Lobby not found");
            if (lobby.status !== "waiting" && !(lobby.status === "starting" && !parsedReady)) {
                throw new UserFacingError("Readiness cannot be changed now");
            }
            if (lobby.setupVersion !== parsedVersion) throw new UserFacingError("Setup changed. Review it and ready up again.");
            if (parsedReady && !(await getPresentMultiplayerUsers(normalizedCode)).includes(player.userId)) {
                throw new UserFacingError("Reconnect before readying up");
            }

            player.ready = parsedReady;
            if (!parsedReady) cancelMultiplayerCountdown(lobby, `${player.username} is not ready. Start cancelled.`);
            await writeMultiplayerLobby(lobby);
            return toPublicMultiplayerLobby(lobby);
        });
    });
}

export async function cancelMultiplayerStartAction(code: string): Promise<ActionResult<MultiplayerLobby>> {
    return actionResult(async () => {
        return changeLobbyAsHost(code, "Only the host can cancel the start", (lobby) => {
            cancelMultiplayerCountdown(lobby, "The host cancelled the start.");
        });
    });
}

export async function resetMultiplayerLobbyAction(code: string): Promise<ActionResult<MultiplayerLobby>> {
    return actionResult(async () => {
        return changeLobbyAsHost(code, "Only the host can prepare the next match", (lobby) => {
            if (lobby.status !== "finished") throw new UserFacingError("Wait for the current match to finish");

            lobby.status = "waiting";
            lobby.startAt = null;
            lobby.matchId = crypto.randomUUID();
            lobby.setupVersion += 1;
            lobby.notice = "Ready for another game? Review the setup and ready up.";
            lobby.players = lobby.players.map((player) => ({ ...resetPlayerForMatch(player, 0), ready: false }));
        });
    });
}
