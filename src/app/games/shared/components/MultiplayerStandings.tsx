"use client";

import Image from "next/image";
import Link from "next/link";
import { Check, SkipForward, Users, X } from "lucide-react";
import { useTranslationsContext } from "@/context/translations-provider";
import type { Translations } from "@/lib/i18n/translations";
import type { MultiplayerLobby, MultiplayerPlayer } from "@/lib/multiplayer/multiplayer";
import { roundsSurvived } from "@/lib/multiplayer/battle-royale";

/** Score pp guesses are stored as "Score A" or "Score B"; any other guess is what the player typed. */
export function guessLabel(t: Translations, guess: string): string {
    return guess === "Score A" || guess === "Score B" ? t.game.scorePp.results.scoreSide.replace("{side}", guess.slice(-1)) : guess;
}

export function roundGuessLabel(t: Translations, player: MultiplayerPlayer, round: number | undefined) {
    if (!round) return null;
    if (player.playAlongGuess?.round === round) return guessLabel(t, player.playAlongGuess.guess);
    if (player.resultRound !== round) return null;
    if (player.resultSkipped) return t.multiplayer.outcomes.skipped;
    return player.resultGuess === null ? t.multiplayer.outcomes.timedOut : player.resultGuess && guessLabel(t, player.resultGuess);
}

export default function MultiplayerStandings({
    lobby,
    presenceUserIds,
    currentUserId,
    currentRound,
}: {
    lobby?: MultiplayerLobby | null;
    presenceUserIds?: Set<number> | null;
    currentUserId?: number | null;
    currentRound?: number;
}) {
    const { t } = useTranslationsContext();
    if (!lobby || lobby.players.length === 0) return null;

    const roundParticipants = currentRound
        ? lobby.players.filter((player) => !player.finished || player.submittedRound >= currentRound)
        : [];
    const roundComplete = Boolean(
        currentRound && roundParticipants.length > 0 && roundParticipants.every((player) => player.submittedRound >= currentRound),
    );
    const visiblePoints = (player: MultiplayerLobby["players"][number]) =>
        !roundComplete && currentRound && player.resultRound === currentRound ? player.points - player.resultPoints : player.points;
    const players = [...lobby.players].sort(
        (a, b) =>
            (lobby.battleRoyale
                ? Number(a.finished) - Number(b.finished) || roundsSurvived(b) - roundsSurvived(a)
                : visiblePoints(b) - visiblePoints(a)) ||
            b.round - a.round ||
            a.joinedAt.localeCompare(b.joinedAt),
    );

    return (
        <section className="border-y border-border/60 py-3">
            <div className="mb-3 flex items-center justify-between gap-3">
                <span className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.14em] text-muted-foreground">
                    <Users className="size-3.5 text-primary" />
                    {roundComplete
                        ? t.multiplayer.standings.roundGuesses.replace("{round}", String(currentRound))
                        : t.multiplayer.standings.players}
                </span>
                <span className="text-xs text-muted-foreground">
                    {lobby.battleRoyale
                        ? t.multiplayer.standings.alive
                              .replace("{alive}", String(players.filter((player) => !player.finished).length))
                              .replace("{total}", String(players.length))
                        : players.length}
                </span>
            </div>

            <div className="space-y-3">
                {players.map((player) => {
                    const offline = presenceUserIds ? !presenceUserIds.has(player.userId) : false;
                    const revealResult = Boolean(
                        roundComplete && currentRound && player.resultRound === currentRound && player.resultCorrect !== null,
                    );
                    const shownGuess = roundComplete ? roundGuessLabel(t, player, currentRound) : null;
                    const status =
                        lobby.battleRoyale && player.finished
                            ? t.multiplayer.player.out.replace("{round}", String(player.round))
                            : revealResult
                              ? player.resultSkipped
                                  ? t.multiplayer.outcomes.skipped
                                  : player.resultCorrect
                                    ? t.multiplayer.outcomes.correct
                                    : t.multiplayer.outcomes.incorrect
                              : offline
                                ? t.multiplayer.player.offline
                                : player.finished
                                  ? t.multiplayer.player.finished
                                  : currentRound && player.submittedRound >= currentRound
                                    ? t.multiplayer.standings.answered.replace("{round}", String(currentRound))
                                    : t.multiplayer.round.replace("{round}", String(Math.max(player.round, 1)));

                    return (
                        <div key={player.userId} className="flex items-center gap-2.5">
                            <div className="relative size-8 shrink-0 overflow-hidden rounded-full bg-muted">
                                <Image
                                    src={player.avatarUrl || "/default-avatar.svg"}
                                    alt=""
                                    fill
                                    unoptimized
                                    sizes="32px"
                                    className="object-cover"
                                />
                            </div>
                            <div className="min-w-0 flex-1">
                                <div className="truncate text-sm font-medium">
                                    <Link
                                        href={`/user/${player.userId}`}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="hover:text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
                                    >
                                        {player.username}
                                    </Link>
                                    {player.userId === currentUserId && (
                                        <span className="ml-1.5 text-[10px] font-normal text-muted-foreground">
                                            {t.multiplayer.player.you}
                                        </span>
                                    )}
                                </div>
                                <div
                                    className={`flex items-baseline gap-1 text-xs ${revealResult ? (player.resultSkipped ? "text-warning" : player.resultCorrect ? "text-success" : "text-destructive") : "text-muted-foreground"}`}
                                >
                                    {revealResult &&
                                        (player.resultSkipped ? (
                                            <SkipForward className="size-3 shrink-0 self-start mt-0.5" />
                                        ) : player.resultCorrect ? (
                                            <Check className="size-3 shrink-0 self-start mt-0.5" />
                                        ) : (
                                            <X className="size-3 shrink-0 self-start mt-0.5" />
                                        ))}
                                    <span className="min-w-0 break-words">{shownGuess ?? status}</span>
                                </div>
                                {shownGuess && player.finished && lobby.battleRoyale && (
                                    <div className="text-[11px] text-muted-foreground">
                                        {player.playAlongGuess?.round === currentRound ? t.multiplayer.standings.playAlong : status}
                                    </div>
                                )}
                            </div>
                            <div className="shrink-0 text-right">
                                <div className="font-mono text-xs tabular-nums">{visiblePoints(player).toLocaleString()}</div>
                                <div className="text-[10px] text-muted-foreground">{t.multiplayer.pts}</div>
                            </div>
                        </div>
                    );
                })}
            </div>
        </section>
    );
}
