"use client";

import { useCallback, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { useTranslationsContext } from "@/context/translations-provider";
import { liveBattleRoyaleRound } from "@/lib/multiplayer/battle-royale";
import { useMultiplayerSocket } from "@/lib/multiplayer/multiplayer-socket";

export function lobbyUrl(code: string): string {
    return `/multiplayer/${encodeURIComponent(code)}`;
}

interface LobbyRoundOptions {
    lobbyCode?: string;
    round: number | undefined;
    /** The player has submitted this round, as far as the client knows. The lobby's own record counts too. */
    answered: boolean;
    /** The client already holds this round's result, which the server only sends once it may be shown. */
    resultReceived: boolean;
    /** The player's run ends with this round. */
    runOver: boolean;
    /** The run is stuck on an error, as an eliminated Battle Royale player's is once the survivors move on. */
    failed: boolean;
}

/**
 * How a round plays out in a lobby: everyone submits, results are shown together, then everyone readies up before anyone
 * moves on. Outside a lobby nothing waits.
 */
export function useLobbyRound({ lobbyCode, round, answered: answeredLocally, resultReceived, runOver, failed }: LobbyRoundOptions) {
    const { t } = useTranslationsContext();
    const router = useRouter();
    const socket = useMultiplayerSocket(lobbyCode, round);
    const { lobby, userId, roundState, sendReady } = socket;
    const inLobby = Boolean(lobbyCode);
    const answered = answeredLocally || Boolean(roundState?.submitted);

    const eliminated = Boolean(lobby?.battleRoyale && lobby.players.find((player) => player.userId === userId)?.finished);
    // An eliminated Battle Royale player follows the survivors from the lobby page once they move past this round.
    const followSurvivors = eliminated && lobby !== null && (failed || liveBattleRoyaleRound(lobby) > (round ?? 1));
    useEffect(() => {
        if (followSurvivors && lobbyCode) router.replace(lobbyUrl(lobbyCode));
    }, [followSurvivors, lobbyCode, router]);

    const resultVisible = !inLobby || resultReceived || Boolean(roundState?.allSubmitted);
    const waitingForGuesses = inLobby && answered && !resultVisible;
    const waitingForReady = !eliminated && Boolean(roundState?.ready && !roundState.allReady);
    const participants = roundState?.participantCount ?? lobby?.players.length ?? 0;

    /** Whether the player may leave the round now. In a lobby, the first press only marks them ready. */
    const readyToAdvance = useCallback((): boolean => {
        if (!inLobby || (eliminated && runOver)) return true;
        if (!roundState?.allSubmitted) return false;
        if (!roundState.ready) {
            if (round !== undefined) sendReady(round);
            return false;
        }
        return roundState.allReady;
    }, [eliminated, inLobby, round, roundState, runOver, sendReady]);

    const nextRoundLabel = (countdownSeconds: number): string => {
        if (eliminated && runOver) return lobby?.status === "finished" ? t.game.actions.viewResults : t.game.actions.playAlong;
        if (waitingForGuesses) {
            return t.game.status.waitingForPlayers
                .replace("{submitted}", String(roundState?.submittedCount ?? 0))
                .replace("{total}", String(participants));
        }
        const action = runOver ? t.game.actions.viewResults : t.game.actions.nextRound;
        if (inLobby && answered) {
            const ready = t.game.status.readyPlayers
                .replace("{ready}", String(roundState?.readyCount ?? 0))
                .replace("{total}", String(participants));
            return `${action} · ${ready}`;
        }
        return runOver ? action : t.game.actions.nextRoundTime.replace("{seconds}", String(countdownSeconds));
    };

    return {
        ...socket,
        inLobby,
        answered,
        eliminated,
        resultVisible,
        waitingForGuesses,
        waitingForReady,
        canAdvance: !inLobby || Boolean(roundState?.allSubmitted),
        everyoneReady: Boolean(roundState?.ready && roundState.allReady),
        /** A finished Battle Royale has nothing left to count down to. */
        matchOver: Boolean(lobby?.battleRoyale && lobby.status === "finished"),
        readyToAdvance,
        nextRoundLabel,
    };
}

/**
 * The last value seen before the round was revealed. A lobby shows it while others are still answering, so the header
 * does not give away whether this player got the round right.
 */
export function useHeldUntilRevealed<T>(value: T, revealed: boolean): T {
    const held = useRef(value);
    useEffect(() => {
        if (!revealed) held.current = value;
    }, [revealed, value]);
    return held.current;
}
