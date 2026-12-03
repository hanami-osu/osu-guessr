import type { MultiplayerLobby, MultiplayerPlayer } from "./multiplayer";
import type { ScorePpPublicPair } from "@/lib/score-pp/types";

export type PlayAlongRound = { guess?: string | null } & (
    { kind: "media"; media: string; answer?: string } | { kind: "score_pp"; pair: ScorePpPublicPair; answer?: string }
);

export function liveBattleRoyaleRound(lobby: MultiplayerLobby): number {
    return Math.max(1, ...lobby.players.map((player) => player.round));
}

export function roundsSurvived(player: MultiplayerPlayer): number {
    return Math.max(0, player.results?.correct ?? player.submittedRound - Number(player.resultRound > 0 && player.resultCorrect !== true));
}
