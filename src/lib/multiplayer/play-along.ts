import { GameMode, type MapsetDataWithTags, type SkinData } from "@/actions/types";
import { getMediaData } from "@/actions/media";
import type { ScorePpPairSnapshot } from "@/lib/score-pp/types";
import { toPublicPair } from "@/lib/score-pp/server";
import { liveBattleRoyaleRound, type PlayAlongRound } from "./battle-royale";
import { multiplayerRoundState, readMultiplayerLobby, readMultiplayerRound } from "./multiplayer";

export async function getPlayAlongRound(code: string, userId: number, matchId: unknown, round: unknown): Promise<PlayAlongRound> {
    const lobby = await readMultiplayerLobby(code);
    const player = lobby?.players.find((item) => item.userId === userId);
    if (!lobby?.battleRoyale || lobby.matchId !== matchId || !player?.finished || (lobby.status !== "playing" && lobby.status !== "finished")) {
        throw new Error("Play-along is unavailable");
    }
    if (typeof round !== "number" || round !== liveBattleRoyaleRound(lobby) || round <= player.round) throw new Error("The round has changed");
    const namespace = `${code}:${matchId}`;
    const revealed = lobby.status === "finished" || multiplayerRoundState(lobby, userId, round).allSubmitted;
    if (lobby.gameMode === GameMode.ScorePp) {
        const pair = await readMultiplayerRound<ScorePpPairSnapshot>(namespace, round);
        if (!pair) throw new Error("Score pair unavailable");
        const higher = pair.left.pp > pair.right.pp ? pair.left : pair.right;
        return { kind: "score_pp", pair: await toPublicPair(pair), answer: revealed ? higher.sourceScoreId : undefined };
    }
    const item = await readMultiplayerRound<MapsetDataWithTags | SkinData>(namespace, round);
    if (!item) throw new Error("Round media unavailable");
    const filename = lobby.gameMode === GameMode.Audio && "audio_filename" in item ? item.audio_filename : item.image_filename;
    return { kind: "media", media: await getMediaData(lobby.gameMode, filename), answer: revealed ? ("title" in item ? item.title : item.name) : undefined };
}
