import { UserFacingError } from "@/lib/errors";
import { GameMode } from "@/lib/game/config";
import { higherScore, itemAnswer, loadItemMedia } from "@/lib/game/run-content";
import type { LoadedItem } from "@/lib/game/run-state";
import { toPublicPair } from "@/lib/score-pp/server";
import { liveBattleRoyaleRound, type PlayAlongRound } from "./battle-royale";
import { lobbyRoundNamespace } from "./lobby-runs";
import {
    multiplayerRoundState,
    readMultiplayerLobby,
    readMultiplayerRound,
    withMultiplayerLobbyLock,
    writeMultiplayerLobby,
} from "./multiplayer";

async function getSpectatorRound(code: string, userId: number, matchId: unknown, round: unknown) {
    const lobby = await readMultiplayerLobby(code);
    const player = lobby?.players.find((item) => item.userId === userId);
    if (
        !lobby?.battleRoyale ||
        lobby.matchId !== matchId ||
        !player?.finished ||
        (lobby.status !== "playing" && lobby.status !== "finished")
    ) {
        throw new UserFacingError("Play-along is unavailable");
    }
    if (typeof round !== "number" || round !== liveBattleRoyaleRound(lobby) || round < player.round) {
        throw new UserFacingError("The round has changed");
    }
    return { lobby, player, round, revealed: lobby.status === "finished" || multiplayerRoundState(lobby, userId, round).allSubmitted };
}

export async function submitPlayAlongGuess(
    code: string,
    userId: number,
    matchId: unknown,
    requestedRound: unknown,
    input: unknown,
): Promise<string> {
    if (typeof input !== "string" || !input.trim() || input.length > 200) throw new UserFacingError("Invalid guess");
    return withMultiplayerLobbyLock(code, async () => {
        const { lobby, player, round, revealed } = await getSpectatorRound(code, userId, matchId, requestedRound);
        if (round === player.round) throw new UserFacingError("You played this round");
        if (player.playAlongGuess?.round === round) return player.playAlongGuess.guess;
        if (revealed) throw new UserFacingError("This round has ended");
        const guess = input.trim();
        if (lobby.gameMode === GameMode.ScorePp && guess !== "Score A" && guess !== "Score B")
            throw new UserFacingError("Invalid score choice");
        player.playAlongGuess = { round, guess };
        await writeMultiplayerLobby(lobby);
        return guess;
    });
}

export async function getPlayAlongRound(code: string, userId: number, matchId: unknown, requestedRound: unknown): Promise<PlayAlongRound> {
    const { lobby, player, round, revealed } = await getSpectatorRound(code, userId, matchId, requestedRound);
    const guess = round === player.round ? player.resultGuess : player.playAlongGuess?.round === round ? player.playAlongGuess.guess : null;
    const shared = await readMultiplayerRound<LoadedItem>(lobbyRoundNamespace(lobby), round);
    if (!shared) throw new UserFacingError("Round content is unavailable");

    const { item } = shared;
    if (item.type === "score_pair") {
        return {
            kind: "score_pp",
            guess,
            pair: await toPublicPair(item.pair),
            answer: revealed ? higherScore(item.pair).sourceScoreId : undefined,
        };
    }
    return {
        kind: "media",
        guess,
        media: await loadItemMedia(lobby.gameMode, item, lobbyRoundNamespace(lobby)),
        answer: revealed ? itemAnswer(item) : undefined,
    };
}
