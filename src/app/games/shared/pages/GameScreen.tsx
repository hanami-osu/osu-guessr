"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";

import { GameClient } from "@/lib/game/client";
import {
    GameMode,
    type GameRunType,
    AUTO_ADVANCE_DELAY_MS,
    type GameVariant,
    getGameRoundLimit,
    getRoundTime,
    isContinuousVariant,
} from "@/lib/game/config";

import GuessInput from "@/app/games/shared/components/GuessInput";
import LoadingScreen from "@/app/games/shared/components/LoadingScreen";
import GameHeader from "@/app/games/shared/components/Header";
import { ReportDialog } from "@/components/ReportDialog";
import { LeaveGameDialog } from "@/components/LeaveGameDialog";
import { useTranslations } from "next-intl";
import type { GameMediaProps, GameState } from "@/lib/game/types";
import { canPersistGameResult, isClassicGameIncomplete } from "@/lib/game/completion";
import { errorMessage, hasErrorCode } from "@/lib/action-result";
import { getDailyStatusAction } from "@/actions/game-server";
import GameActionButton from "@/app/games/shared/components/GameActionButton";
import GameErrorAlert from "@/app/games/shared/components/GameErrorAlert";
import GameShortcuts from "@/app/games/shared/components/GameShortcuts";
import GameStartError from "@/app/games/shared/components/GameStartError";
import LobbySidebar from "@/app/games/shared/components/LobbySidebar";
import { useRoundAdvanceCountdown } from "@/app/games/shared/hooks/useRoundAdvanceCountdown";
import { useGameKeyboardShortcuts } from "@/app/games/shared/hooks/useGameKeyboardShortcuts";
import { useHoverPause } from "@/app/games/shared/hooks/useHoverPause";
import { useHeldUntilRevealed, useLobbyRound } from "@/app/games/shared/hooks/useLobbyRound";
import { usePreventUnload } from "@/app/games/shared/hooks/usePreventUnload";
import { useShowResults } from "@/app/games/shared/hooks/useShowResults";
import { useLeaveConfirmation } from "@/hooks/useLeaveGameGuard";
import { readGuestDailyAttempt, writeGuestDailyAttempt } from "@/lib/game/daily-client";

interface GameScreenProps {
    onExit(): void;
    gameVariant: GameVariant;
    gameRunType: GameRunType;
    isGuestDaily?: boolean;
    gameMode: GameMode;
    GameMedia: React.ComponentType<GameMediaProps>;
    multiplayerLobbyCode?: string;
}

export default function GameScreen({
    onExit,
    gameVariant,
    gameRunType,
    gameMode,
    GameMedia,
    multiplayerLobbyCode,
    isGuestDaily = false,
}: GameScreenProps) {
    const t = useTranslations();
    const router = useRouter();

    const [gameState, setGameState] = useState<GameState | null>(null);
    const [guess, setGuess] = useState("");
    const [isLoading, setIsLoading] = useState(true);
    const loadingLabel = useMemo(() => {
        if (!isLoading) return undefined;
        const lines = t.raw("game.status.loadingLines");
        return lines[Math.floor(Math.random() * lines.length)];
    }, [isLoading, t]);
    const [countdown, setCountdown] = useState<number>(AUTO_ADVANCE_DELAY_MS / 1000);
    const [isReportDialogOpen, setIsReportDialogOpen] = useState(false);
    const [startupError, setStartupError] = useState<string | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);
    const [advancing, setAdvancing] = useState(false);

    const gameClient = useRef<GameClient | null>(null);
    const navigatingToResults = useRef(false);
    const { pausedRef, pauseHandlers } = useHoverPause();
    const showResults = useShowResults(gameMode, isGuestDaily, multiplayerLobbyCode);

    const revealed = Boolean(gameState?.currentBeatmap.revealed);
    const isFinalRound = Boolean(gameState && (gameState.gameStatus === "finished" || gameState.rounds.current >= gameState.rounds.total));
    const lobbyRound = useLobbyRound({
        lobbyCode: multiplayerLobbyCode,
        round: gameState?.rounds.current,
        answered: revealed,
        resultReceived: false,
        runOver: isFinalRound,
        failed: Boolean(startupError),
    });
    const {
        request: multiplayerRequest,
        readyToAdvance,
        eliminated,
        everyoneReady,
        waitingForGuesses,
        waitingForReady,
        resultVisible,
    } = lobbyRound;

    const liveStats = {
        points: gameState?.score.total ?? 0,
        streak: gameState?.score.streak ?? 0,
        highestStreak: gameState?.score.highestStreak ?? 0,
        mistakes: gameState?.rounds.mistakes ?? 0,
    };
    const heldStats = useHeldUntilRevealed(liveStats, revealed);
    const shownStats = waitingForGuesses ? heldStats : liveStats;

    const handleStartGame = useCallback(async () => {
        try {
            setIsLoading(true);
            setGuess("");
            setGameState(null);
            setStartupError(null);
            setActionError(null);
            gameClient.current?.dispose();

            gameClient.current = new GameClient(
                {
                    onStateUpdate: setGameState,
                    onError: (error) => {
                        console.error("Game error:", error);
                        setActionError(errorMessage(error, t("errors.game.unknown")));
                    },
                },
                gameMode,
                gameVariant,
                {},
                multiplayerLobbyCode,
                multiplayerRequest,
                gameRunType,
            );

            const guestAttempt = isGuestDaily ? readGuestDailyAttempt(gameMode) : null;
            const resumed = await gameClient.current.resumeStoredGame(
                guestAttempt?.status === "started" ? guestAttempt.sessionId : undefined,
            );
            if (!resumed) {
                if (isGuestDaily && guestAttempt?.status === "started" && guestAttempt.sessionId)
                    throw new Error(t("game.daily.guestSessionExpired"));
                await gameClient.current.startGame();
            }

            if (isGuestDaily && gameClient.current.currentSessionId) {
                writeGuestDailyAttempt(gameMode, { status: "started", sessionId: gameClient.current.currentSessionId });
            }

            setCountdown(AUTO_ADVANCE_DELAY_MS / 1000);
            setActionError(null);
        } catch (error) {
            console.error("Failed to restart game:", error);
            const message = errorMessage(error, t("errors.game.unknown"));
            if (gameRunType === "daily" && hasErrorCode(error, "daily_already_played")) {
                try {
                    const status = await getDailyStatusAction(gameMode);
                    if (status.scoreId) {
                        router.replace(`/scores/${status.scoreId}`);
                        return;
                    }
                    setStartupError(t("game.daily.alreadyPlayed"));
                } catch (statusError) {
                    console.error("Failed to recover the daily challenge status:", statusError);
                    setStartupError(message);
                }
            } else {
                setStartupError(message);
            }
        } finally {
            setIsLoading(false);
        }
    }, [
        gameMode,
        gameVariant,
        gameRunType,
        isGuestDaily,
        multiplayerLobbyCode,
        multiplayerRequest,
        router,
        t("errors.game.unknown"),
        t("game.daily.alreadyPlayed"),
        t("game.daily.guestSessionExpired"),
    ]);

    useEffect(() => {
        handleStartGame();

        return () => {
            gameClient.current?.dispose();
        };
    }, [handleStartGame]);

    const handleAction = useCallback(
        async (action: () => Promise<void>) => {
            if (isLoading) return;

            setIsLoading(true);
            setActionError(null);
            try {
                await action();
            } catch (error) {
                console.error("Action failed:", error);
                setActionError(errorMessage(error, t("errors.game.unknown")));
            } finally {
                setIsLoading(false);
            }
        },
        [isLoading, t("errors.game.unknown")],
    );

    const handleGameComplete = useCallback(async () => {
        if (!gameState || !gameClient.current || navigatingToResults.current) return;

        navigatingToResults.current = true;
        setIsLoading(true);
        setActionError(null);
        try {
            await gameClient.current.endGame();
            showResults(gameState.sessionId);
        } catch (error) {
            navigatingToResults.current = false;
            setIsLoading(false);
            console.error("Failed to end game:", error);
            setActionError(errorMessage(error, t("errors.game.unknown")));
        }
    }, [gameState, showResults, t("errors.game.unknown")]);

    const handleGuess = useCallback(() => {
        if (!gameClient.current || !guess.trim() || revealed) return;
        return handleAction(() => gameClient.current!.submitGuess(guess));
    }, [guess, revealed, handleAction]);

    const handleSkip = useCallback(() => {
        if (!gameClient.current || revealed) return;

        return handleAction(async () => {
            await gameClient.current!.skipAnswer();
            setGuess("");
        });
    }, [revealed, handleAction]);

    const handleNextRound = useCallback(async () => {
        if (!revealed || navigatingToResults.current || !readyToAdvance()) return;
        if (isFinalRound) {
            await handleGameComplete();
            return;
        }

        return handleAction(async () => {
            setAdvancing(true);
            try {
                await gameClient.current!.goNextRound();
            } finally {
                setAdvancing(false);
            }
            setGuess("");
            setCountdown(AUTO_ADVANCE_DELAY_MS / 1000);
        });
    }, [handleAction, handleGameComplete, isFinalRound, readyToAdvance, revealed]);

    // Lobby rounds move on for everyone together, as soon as the last player readies up.
    useEffect(() => {
        if (eliminated || !revealed || !everyoneReady || isLoading) return;
        void handleNextRound();
    }, [eliminated, everyoneReady, handleNextRound, isLoading, revealed]);

    const showAdvanceCountdown = revealed && lobbyRound.canAdvance && !lobbyRound.matchOver;
    const gameOver = isContinuousVariant(gameVariant) && revealed && resultVisible && isFinalRound;

    const exitConfirmation = gameState
        ? isContinuousVariant(gameVariant)
            ? t("confirmations.exitGame.death")
            : isClassicGameIncomplete(gameState)
              ? t("confirmations.exitGame.classic")
              : gameState.score.total > 0
                ? t("confirmations.exitGame.classicComplete")
                : null
        : null;

    const runExit = useCallback(
        async (href?: string): Promise<boolean> => {
            if (!gameClient.current || !gameState) return false;

            setIsLoading(true);
            setActionError(null);
            try {
                await gameClient.current.endGame();
                const finishedDaily = gameRunType === "daily" && gameState.rounds.current >= gameState.rounds.total;
                const saved = canPersistGameResult(
                    {
                        variant: gameVariant,
                        currentRound: gameState.rounds.current,
                        hasGuessedCurrentRound: gameState.currentBeatmap.revealed,
                    },
                    getGameRoundLimit(gameRunType, gameVariant),
                );
                if (href) router.push(href);
                else if (finishedDaily || saved) showResults(gameState.sessionId);
                else onExit();
                return true;
            } catch (error) {
                console.error("Failed to end game:", error);
                setActionError(errorMessage(error, t("errors.game.unknown")));
                return false;
            } finally {
                setIsLoading(false);
            }
        },
        [gameState, onExit, gameVariant, gameRunType, router, showResults, t("errors.game.unknown")],
    );

    const leave = useLeaveConfirmation(Boolean(gameState && exitConfirmation && !navigatingToResults.current));
    const requestExit = useCallback(() => {
        if (exitConfirmation) leave.requestExit();
        else void runExit();
    }, [exitConfirmation, leave, runExit]);

    usePreventUnload(Boolean(gameClient.current && gameState && gameVariant === "classic" && isClassicGameIncomplete(gameState)));

    useGameKeyboardShortcuts({
        disabled: isReportDialogOpen,
        onNextRound: revealed && lobbyRound.canAdvance && !waitingForReady ? handleNextRound : undefined,
    });

    useRoundAdvanceCountdown({
        enabled: showAdvanceCountdown && !isReportDialogOpen && !isLoading && !actionError,
        isDaily: gameRunType === "daily",
        multiplayerRoundKey: multiplayerLobbyCode && gameState ? `${gameState.sessionId}:${gameState.rounds.current}` : undefined,
        pausedRef,
        onAdvance: handleNextRound,
        setSeconds: setCountdown,
    });

    if (!gameState && startupError) {
        return <GameStartError message={startupError} onRetry={handleStartGame} />;
    }

    if (!gameState)
        return (
            <div className="game-container py-4 md:py-6">
                <GameHeader
                    streak={0}
                    points={0}
                    timeLeft={getRoundTime(gameRunType)}
                    currentRound={1}
                    totalRounds={getGameRoundLimit(gameRunType, gameVariant)}
                    mode={gameMode}
                    gameVariant={gameVariant}
                    gameRunType={gameRunType}
                    maxStreak={0}
                    mistakes={0}
                    timerDuration={undefined}
                    gameOver={false}
                    battleRoyale={lobbyRound.lobby?.battleRoyale}
                />
                <div className="relative mt-4 min-w-0 bg-muted/30">
                    <div className="flex aspect-video max-h-[52dvh] w-full flex-col items-center justify-center gap-2">
                        <Loader2 className="h-8 w-8 animate-spin text-primary" aria-hidden="true" />
                        <p className="text-sm text-muted-foreground">{t("game.media.imageLoading")}</p>
                    </div>
                </div>
            </div>
        );

    return (
        <div className="game-container py-4 md:py-6">
            <GameHeader
                streak={shownStats.streak}
                points={shownStats.points}
                timeLeft={showAdvanceCountdown ? countdown : gameState.timeLeft}
                currentRound={gameState.rounds.current}
                totalRounds={gameState.rounds.total}
                mode={gameMode}
                gameVariant={gameVariant}
                gameRunType={gameRunType}
                maxStreak={shownStats.highestStreak}
                mistakes={shownStats.mistakes}
                timerDuration={showAdvanceCountdown ? AUTO_ADVANCE_DELAY_MS / 1000 : undefined}
                gameOver={gameOver}
                battleRoyale={lobbyRound.lobby?.battleRoyale}
            />
            <div
                className={`grid items-start gap-5 lg:gap-x-8 ${multiplayerLobbyCode ? "lg:grid-cols-[minmax(0,1fr)_minmax(16rem,22rem)] xl:grid-cols-[minmax(0,1fr)_minmax(17rem,22%)_minmax(14rem,18%)]" : "md:grid-cols-[minmax(0,1fr)_minmax(18rem,30%)]"}`}
            >
                <div className="relative min-w-0 bg-muted/30" {...pauseHandlers}>
                    <GameMedia
                        mediaUrl={
                            advancing
                                ? undefined
                                : gameMode === GameMode.Audio
                                  ? gameState.currentBeatmap.audioUrl
                                  : gameState.currentBeatmap.imageUrl
                        }
                        isRevealed={revealed}
                        result={resultVisible ? gameState.lastGuess : undefined}
                        songInfo={gameState.currentBeatmap}
                    />
                    {isLoading && !revealed && <LoadingScreen />}
                </div>
                <div
                    className={`flex min-w-0 flex-col gap-4 ${multiplayerLobbyCode ? "lg:col-start-1 xl:col-start-2 xl:row-start-1" : ""}`}
                    {...pauseHandlers}
                >
                    {actionError ? (
                        <GameErrorAlert title={t("game.errors.actionFailed")}>{actionError}</GameErrorAlert>
                    ) : (
                        lobbyRound.error && <GameErrorAlert title={t("game.errors.actionFailed")}>{lobbyRound.error}</GameErrorAlert>
                    )}
                    <GuessInput
                        gameMode={gameMode}
                        gameVariant={gameVariant}
                        mistakes={gameState.rounds.mistakes}
                        guess={guess}
                        setGuess={setGuess}
                        isRevealed={revealed}
                        revealedGuess={gameState.lastGuess?.type === "guess" ? guess : ""}
                        isBusy={isLoading || waitingForGuesses || waitingForReady}
                        onGuess={handleGuess}
                        onSkip={handleSkip}
                        onNextRound={handleNextRound}
                        loadingLabel={loadingLabel}
                        nextRoundLabel={lobbyRound.nextRoundLabel(countdown)}
                        gameClient={gameClient.current!}
                    />
                    <GameShortcuts hasSuggestions />
                    <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-4">
                        {!gameOver && (
                            <GameActionButton intent="exit" onClick={requestExit} disabled={isLoading}>
                                {isContinuousVariant(gameVariant) ? t("game.actions.endRun") : t("game.actions.exitGame")}
                            </GameActionButton>
                        )}
                        {gameMode !== GameMode.Skin && revealed && resultVisible && gameState.currentBeatmap.mapsetId && (
                            <ReportDialog
                                mapsetId={gameState.currentBeatmap.mapsetId}
                                mapsetTitle={gameState.currentBeatmap.title || t("game.media.unknown")}
                                onOpenChange={setIsReportDialogOpen}
                            />
                        )}
                    </div>
                </div>
                {lobbyRound.lobby && (
                    <LobbySidebar
                        lobby={lobbyRound.lobby}
                        presenceUserIds={lobbyRound.presenceUserIds}
                        currentUserId={lobbyRound.userId}
                        currentRound={gameState.rounds.current}
                        sendMessage={lobbyRound.sendChat}
                        className="lg:col-start-2 lg:row-start-1 lg:row-span-2 xl:col-start-3 xl:row-span-1"
                    />
                )}
            </div>

            <LeaveGameDialog
                open={leave.open}
                onCancel={leave.close}
                description={exitConfirmation ?? t("confirmations.exitGame.classicComplete")}
                onConfirm={() => void runExit(leave.pendingHref ?? undefined)}
                disabled={isLoading}
            />
        </div>
    );
}
