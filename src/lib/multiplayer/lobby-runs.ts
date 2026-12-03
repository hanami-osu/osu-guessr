import type { GameMode, GameVariant } from "@/lib/game/config";
import type { GameRun, RunLobby } from "@/lib/game/run-state";
import {
    getMultiplayerRoundState,
    getOrCreateMultiplayerRound,
    normalizeLobbyCode,
    readMultiplayerLobby,
    requireActiveMultiplayerLobby,
    updateMultiplayerProgress,
    withMultiplayerUserLock,
    type MultiplayerRoundState,
} from "./multiplayer";

/** How a game run and the lobby it is played in talk to each other. */

export interface LobbyMatch {
    lobby: RunLobby;
    /** When the countdown ended; every player's first round starts then. */
    startAt: number | null;
    /** The player's run in this match, if they already started one. */
    runId: string | null;
    finished: boolean;
}

export type LobbyRunUpdate =
    | { type: "started" }
    | { type: "answered"; guess: string | null; finished: boolean }
    | { type: "advanced" }
    | { type: "finished"; saved: boolean };

export const withLobbyUserLock = withMultiplayerUserLock;

/** The player's place in the lobby's match, which must be in progress and of this mode and variant. */
export async function joinLobbyMatch(code: string, userId: number, gameMode: GameMode, variant: GameVariant): Promise<LobbyMatch> {
    const lobby = await requireActiveMultiplayerLobby(normalizeLobbyCode(code), userId, gameMode, variant);
    const player = lobby.players.find((item) => item.userId === userId);
    return {
        lobby: { code: lobby.code, matchId: lobby.matchId, battleRoyale: Boolean(lobby.battleRoyale) },
        startAt: lobby.startAt,
        runId: player?.scoreSessionId ?? null,
        finished: Boolean(player?.finished),
    };
}

/** False once the lobby is gone or has moved on to another match. */
export async function isCurrentLobbyMatch(lobby: RunLobby): Promise<boolean> {
    return (await readMultiplayerLobby(lobby.code))?.matchId === lobby.matchId;
}

export function getLobbyRoundState(lobby: RunLobby, userId: number, round: number): Promise<MultiplayerRoundState> {
    return getMultiplayerRoundState(lobby.code, userId, round);
}

/** Where a match's shared round items are kept, so every player gets the same one. */
export function lobbyRoundNamespace(lobby: Pick<RunLobby, "code" | "matchId">): string {
    return `${normalizeLobbyCode(lobby.code)}:${lobby.matchId}`;
}

export function getOrCreateLobbyRound<T>(lobby: RunLobby, round: number, create: () => Promise<T>): Promise<T> {
    return getOrCreateMultiplayerRound(lobbyRoundNamespace(lobby), round, create);
}

export async function getLobbyRunIds(lobby: RunLobby): Promise<Array<{ userId: number; runId: string }>> {
    const current = await readMultiplayerLobby(lobby.code);
    return (current?.players ?? []).flatMap((player) =>
        player.scoreSessionId ? [{ userId: player.userId, runId: player.scoreSessionId }] : [],
    );
}

/** Mirrors a change to the run onto the player's lobby entry. Only a failed start is reported; later updates just log. */
export async function syncLobbyRun(run: GameRun, update: LobbyRunUpdate): Promise<void> {
    if (!run.lobby) return;
    const write = updateMultiplayerProgress(run.lobby.code, run.userId, lobbyProgress(run, update), run.lobby.matchId);
    if (update.type === "started") return write;
    await write.catch((error) => console.error("Failed to update multiplayer progress:", error));
}

function lobbyProgress(run: GameRun, update: LobbyRunUpdate): Parameters<typeof updateMultiplayerProgress>[2] {
    const progress = { points: run.points, round: run.round };
    if (update.type === "started") return { points: 0, round: 1, scoreSessionId: run.id, finished: false };
    if (update.type === "advanced") return { ...progress, finished: false };
    if (update.type === "answered") {
        const answered = run.history.at(-1)!;
        return {
            ...progress,
            submittedRound: run.round,
            resultRound: run.round,
            resultCorrect: answered.correct,
            resultSkipped: answered.result_type === "skip",
            resultGuess: update.guess,
            resultPoints: answered.points_earned,
            finished: update.finished,
        };
    }
    if (!update.saved) return { ...progress, finished: true };
    return {
        ...progress,
        scoreSessionId: run.id,
        results: {
            correct: run.history.filter((round) => round.correct).length,
            incorrect: run.history.filter((round) => !round.correct && round.result_type === "guess").length,
            skipped: run.history.filter((round) => round.result_type === "skip").length,
            timedOut: run.history.filter((round) => round.result_type === "timeout").length,
        },
        finished: true,
        completedMatch: run.endReason !== "quit",
    };
}
