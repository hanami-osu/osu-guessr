"use client";

import Image from "next/image";
import { useEffect, useState } from "react";
import { GameMode } from "@/actions/types";
import GameAudio from "@/app/games/audio/components/GameAudio";
import ScorePpCard from "@/app/games/score-pp/components/ScorePpCard";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { checkGuess } from "@/lib/game/guess-checker";
import type { PlayAlongRound } from "@/lib/multiplayer/battle-royale";
import type { useMultiplayerSocket } from "@/lib/multiplayer/multiplayer-socket";

export default function BattleRoyalePlayAlong({
    gameMode,
    round,
    matchId,
    revealed,
    connected,
    request,
}: {
    gameMode: GameMode;
    round: number;
    matchId: string;
    revealed: boolean;
    connected: boolean;
    request: ReturnType<typeof useMultiplayerSocket>["request"];
}) {
    const [content, setContent] = useState<PlayAlongRound | null>(null);
    const [input, setInput] = useState("");
    const [guess, setGuess] = useState<string | null>(null);
    const [error, setError] = useState(false);
    const [attempt, setAttempt] = useState(0);

    useEffect(() => {
        if (!connected) return;
        let active = true;
        setError(false);
        void request<PlayAlongRound>("battle_royale.round", { matchId, round }).then(
            (result) => {
                if (active) setContent(result);
            },
            () => {
                if (active) setError(true);
            },
        );
        return () => {
            active = false;
        };
    }, [attempt, connected, matchId, request, revealed, round]);

    const closed = revealed || guess !== null;
    const answer = content?.answer;
    const correct = guess !== null && answer !== undefined && (content?.kind === "media" ? checkGuess(guess, answer) : guess === answer);
    const answerLabel = content?.kind === "score_pp" ? (answer === content.pair.left.sourceScoreId ? "Score A" : "Score B") : answer;

    return (
        <section className="mb-6 space-y-3 border-b border-border/60 pb-6" aria-label="Play along">
            <h2 className="text-xl font-semibold">Play along · Round {round}</h2>
            {error ? (
                <div role="alert" className="flex items-center gap-3 text-sm">
                    Couldn’t load this round.{" "}
                    <Button variant="outline" size="sm" onClick={() => setAttempt(attempt + 1)}>
                        Retry
                    </Button>
                </div>
            ) : !content ? (
                <p role="status">Loading round…</p>
            ) : content.kind === "score_pp" ? (
                <div className="grid gap-3 sm:grid-cols-2">
                    {([content.pair.left, content.pair.right] as const).map((score, index) => (
                        <ScorePpCard
                            key={score.sourceScoreId}
                            score={score}
                            side={index === 0 ? "A" : "B"}
                            revealed={answer !== undefined}
                            selected={guess === score.sourceScoreId}
                            isHigher={answer === score.sourceScoreId}
                            disabled={closed}
                            onChoose={() => setGuess(score.sourceScoreId)}
                        />
                    ))}
                </div>
            ) : (
                <>
                    {gameMode === GameMode.Audio ? (
                        <GameAudio mediaUrl={content.media} isRevealed={revealed} />
                    ) : (
                        <div className="relative aspect-video max-h-[38dvh] overflow-hidden rounded-md bg-muted/30">
                            <Image src={content.media} alt={gameMode === GameMode.Skin ? "Skin to guess" : "Beatmap background to guess"} fill unoptimized className="object-contain" />
                        </div>
                    )}
                    <form
                        className="flex gap-2"
                        onSubmit={(event) => {
                            event.preventDefault();
                            if (!closed && input.trim()) setGuess(input.trim());
                        }}
                    >
                        <Input
                            aria-label="Your private guess"
                            placeholder={gameMode === GameMode.Skin ? "Guess the skin" : "Guess the song"}
                            value={input}
                            maxLength={200}
                            disabled={closed}
                            onChange={(event) => setInput(event.target.value)}
                        />
                        <Button type="submit" disabled={closed || !input.trim()}>
                            Guess
                        </Button>
                    </form>
                </>
            )}
            <p role="status" className="text-sm font-medium">
                {answer !== undefined ? `${guess === null ? "Answer" : correct ? "Correct" : "Incorrect"} · ${answerLabel}` : guess !== null ? "Guess locked." : ""}
            </p>
        </section>
    );
}
