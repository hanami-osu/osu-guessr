import { GameMode } from "@/lib/game/config";
import type { MapsetDataWithTags, SkinData } from "@/lib/game/types";
import { getMediaData } from "@/lib/media/media-data";
import type { ScorePpPairSnapshot } from "@/lib/score-pp/types";
import { toPublicPair } from "@/lib/score-pp/server";
import { liveBattleRoyaleRound, type PlayAlongRound } from "./battle-royale";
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
        throw new Error("Play-along is unavailable");
    }
    if (typeof round !== "number" || round !== liveBattleRoyaleRound(lobby) || round < player.round)
        throw new Error("The round has changed");
    return { lobby, player, round, revealed: lobby.status === "finished" || multiplayerRoundState(lobby, userId, round).allSubmitted };
}

export async function submitPlayAlongGuess(
    code: string,
    userId: number,
    matchId: unknown,
    requestedRound: unknown,
    input: unknown,
): Promise<string> {
    if (typeof input !== "string" || !input.trim() || input.length > 200) throw new Error("Invalid guess");
    return withMultiplayerLobbyLock(code, async () => {
        const { lobby, player, round, revealed } = await getSpectatorRound(code, userId, matchId, requestedRound);
        if (round === player.round) throw new Error("You played this round");
        if (player.playAlongGuess?.round === round) return player.playAlongGuess.guess;
        if (revealed) throw new Error("This round has ended");
        const guess = input.trim();
        if (lobby.gameMode === GameMode.ScorePp && guess !== "Score A" && guess !== "Score B") throw new Error("Invalid score choice");
        player.playAlongGuess = { round, guess };
        await writeMultiplayerLobby(lobby);
        return guess;
    });
}

export async function getPlayAlongRound(code: string, userId: number, matchId: unknown, requestedRound: unknown): Promise<PlayAlongRound> {
    const { lobby, player, round, revealed } = await getSpectatorRound(code, userId, matchId, requestedRound);
    const namespace = `${code}:${matchId}`;
    const guess = round === player.round ? player.resultGuess : player.playAlongGuess?.round === round ? player.playAlongGuess.guess : null;
    if (lobby.gameMode === GameMode.ScorePp) {
        const pair = await readMultiplayerRound<ScorePpPairSnapshot>(namespace, round);
        if (!pair) throw new Error("Score pair unavailable");
        const higher = pair.left.pp > pair.right.pp ? pair.left : pair.right;
        return { kind: "score_pp", guess, pair: await toPublicPair(pair), answer: revealed ? higher.sourceScoreId : undefined };
    }
    const item = await readMultiplayerRound<MapsetDataWithTags | SkinData>(namespace, round);
    if (!item) throw new Error("Round media unavailable");
    const filename = lobby.gameMode === GameMode.Audio && "audio_filename" in item ? item.audio_filename : item.image_filename;
    return {
        kind: "media",
        guess,
        media: await getMediaData(lobby.gameMode, filename),
        answer: revealed ? ("title" in item ? item.title : item.name) : undefined,
    };
}
