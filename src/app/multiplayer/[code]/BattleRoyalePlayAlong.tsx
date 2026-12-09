"use client";

import Image from "next/image";
import { errorMessage } from "@/lib/action-result";
import { useCallback, useEffect, useState } from "react";
import { GameMode } from "@/lib/game/config";
import GameAudio from "@/app/games/audio/components/GameAudio";
import ScorePpCard from "@/app/games/score-pp/components/ScorePpCard";
import { GuessEntry } from "@/app/games/shared/components/GuessInput";
import { guessLabel } from "@/app/games/shared/components/MultiplayerStandings";
import { Button } from "@/components/ui/button";
import { useTranslations } from "next-intl";
import { checkGuess } from "@/lib/game/guess-checker";
import type { PlayAlongRound } from "@/lib/multiplayer/battle-royale";
import type { useMultiplayerSocket } from "@/lib/multiplayer/multiplayer-socket";

export default function BattleRoyalePlayAlong({
    gameMode,
    round,
    matchId,
    eliminationRound,
    revealed,
    connected,
    request,
    onViewStandings,
}: {
    gameMode: GameMode;
    round: number;
    matchId: string;
    eliminationRound: number;
    revealed: boolean;
    connected: boolean;
    onViewStandings?: () => void;
    request: ReturnType<typeof useMultiplayerSocket>["request"];
}) {
    const t = useTranslations();
    const [content, setContent] = useState<PlayAlongRound | null>(null);
    const [input, setInput] = useState("");
    const [submitted, setSubmitted] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    const [submitError, setSubmitError] = useState("");
    const [loadError, setLoadError] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const getSuggestions = useCallback((query: string) => request<string[]>("game.suggestions", { query, gameMode }), [gameMode, request]);

    useEffect(() => {
        if (!connected) return;
        let active = true;
        setLoadError(false);
        void request<PlayAlongRound>("battle_royale.round", { matchId, round }).then(
            (result) => {
                if (active) setContent(result);
            },
            () => {
                if (active) setLoadError(true);
            },
        );
        return () => {
            active = false;
        };
    }, [attempt, connected, matchId, request, revealed, round]);

    const guess = submitted ?? content?.guess;
    const answer = content?.answer;
    const finishedRound = revealed || answer !== undefined;
    const closed = finishedRound || round === eliminationRound || guess != null;
    // Score pp guesses and answers compare as "Score A" or "Score B", the form the server stores.
    const answerLabel =
        answer !== undefined && content?.kind === "score_pp"
            ? answer === content.pair.left.sourceScoreId
                ? "Score A"
                : "Score B"
            : answer;
    const correct = guess && answerLabel && (content?.kind === "media" ? checkGuess(guess, answerLabel) : guess === answerLabel);

    async function submit(value: string) {
        if (closed || saving || !connected || !value.trim()) return;
        setSaving(true);
        setSubmitError("");
        try {
            setSubmitted(await request<string>("battle_royale.guess", { round, matchId, guess: value }));
        } catch (error) {
            setSubmitError(errorMessage(error, t("multiplayer.playAlong.submitFailed")));
        } finally {
            setSaving(false);
        }
    }

    return (
        <section aria-label={t("game.actions.playAlong")} className="min-w-0 space-y-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="font-display text-xl font-semibold">{t("multiplayer.round", { round: String(round) })}</h2>
                <p role="status" className="text-sm text-muted-foreground">
                    {onViewStandings
                        ? t("multiplayer.lobby.matchComplete")
                        : !connected
                          ? t("multiplayer.playAlong.connecting")
                          : finishedRound
                            ? t("multiplayer.playAlong.waitingForNextRound")
                            : round === eliminationRound || guess
                              ? t("multiplayer.playAlong.waitingForPlayers")
                              : t("multiplayer.playAlong.playing")}
                </p>
            </div>
            {loadError ? (
                <div role="alert" className="flex items-center gap-3 text-sm">
                    {t("multiplayer.playAlong.loadFailed")}
                    <Button variant="outline" size="sm" onClick={() => setAttempt(attempt + 1)}>
                        {t("game.actions.retry")}
                    </Button>
                </div>
            ) : !content ? (
                <p role="status">{t("multiplayer.playAlong.loading")}</p>
            ) : content.kind === "score_pp" ? (
                <div className="grid gap-3 md:grid-cols-2">
                    {([content.pair.left, content.pair.right] as const).map((score, index) => {
                        const side = index === 0 ? "A" : "B";
                        const choice = `Score ${side}`;
                        return (
                            <ScorePpCard
                                key={score.sourceScoreId}
                                score={score}
                                side={side}
                                revealed={answer !== undefined}
                                selected={guess === choice}
                                isHigher={answer === score.sourceScoreId}
                                disabled={closed || saving || !connected}
                                onChoose={() => void submit(choice)}
                            />
                        );
                    })}
                </div>
            ) : (
                <>
                    {gameMode === GameMode.Audio ? (
                        <GameAudio mediaUrl={content.media} isRevealed={finishedRound} />
                    ) : (
                        <div className="relative aspect-video max-h-[44dvh] lg:max-h-[clamp(10rem,calc(100dvh-25rem),46dvh)] w-full overflow-hidden rounded-md bg-muted/30">
                            <Image
                                src={content.media}
                                alt={gameMode === GameMode.Skin ? t("game.media.skinAlt") : t("game.media.backgroundAlt")}
                                fill
                                unoptimized
                                className="object-contain"
                            />
                        </div>
                    )}
                    {!closed && (
                        <GuessEntry
                            gameMode={gameMode}
                            guess={input}
                            setGuess={setInput}
                            isBusy={saving || !connected}
                            getSuggestions={getSuggestions}
                            onGuess={() => void submit(input)}
                        />
                    )}
                </>
            )}
            {answerLabel !== undefined ? (
                <p role="status" className="break-words text-lg font-medium">
                    {guess && (
                        <span className={correct ? "text-success" : "text-destructive"}>
                            {correct ? t("multiplayer.outcomes.correct") : t("multiplayer.outcomes.incorrect")} ·{" "}
                        </span>
                    )}
                    {guessLabel(t, answerLabel)}
                </p>
            ) : (
                guess && (
                    <p role="status" className="break-words text-sm">
                        {t("multiplayer.playAlong.yourGuess")} · {guessLabel(t, guess)}
                    </p>
                )
            )}
            {onViewStandings && <Button onClick={onViewStandings}>{t("multiplayer.playAlong.viewStandings")}</Button>}
            {submitError && !finishedRound && (
                <p role="alert" className="text-sm text-destructive">
                    {submitError}
                </p>
            )}
        </section>
    );
}
