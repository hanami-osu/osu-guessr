import type { GameItemType, GameRoundResult, GameRunType, GameVariant } from "./config";

export type GameRoundAction = { type: "guess"; guess: string } | { type: "skip" } | { type: "timeout" } | { type: "advance" };

export interface MapsetTags {
    mapset_id: number;
    image_filename: string;
    audio_filename: string;
}

export interface MapsetData {
    mapset_id: number;
    title: string;
    artist: string;
    mapper: string;
    ranked_at?: Date | null;
    star_rating_min?: number | null;
    star_rating_max?: number | null;
}

export interface MapsetDataWithTags extends MapsetData, MapsetTags {}

export interface SkinData {
    id: number;
    name: string;
    image_filename: string;
    created_at: Date;
    updated_at: Date;
}

type GuessResult = {
    correct: boolean;
    answer: string;
    type: GameRoundResult;
};

export interface GameState {
    sessionId: string;
    pp?: number;
    nextMedia?: string;
    currentBeatmap: {
        imageUrl?: string;
        audioUrl?: string;
        revealed: boolean;
        title?: string;
        artist?: string;
        mapper?: string;
        mapsetId?: number;
    };
    score: {
        total: number;
        current: number;
        streak: number;
        highestStreak: number;
    };
    rounds: {
        current: number;
        total: number;
        correctGuesses: number;
        mistakes: number;
    };
    timeLeft: number;
    gameStatus: "active" | "finished";
    lastGuess?: GuessResult;
    variant: GameVariant;
    runType: GameRunType;
    dailyDay?: number;
    dailyMedia?: string[];
}

export interface PersistedGameRound {
    round_number: number;
    item_type: GameItemType;
    item_id: number;
    submitted_guess: string | null;
    answer_snapshot: string;
    result_type: GameRoundResult;
    correct: boolean;
    response_time_ms: number;
    time_limit_ms: number;
    /** ISO time the answer, skip or timeout was received. */
    answered_at: string;
    points_earned: number;
    streak_before: number;
    streak_after: number;
    difficulty_snapshot: number;
    content_snapshot: Record<string, unknown> | null;
}

export interface GameMediaProps {
    mediaUrl?: string;
    isRevealed: boolean;
    result?: GuessResult;
    songInfo?: {
        title?: string;
        artist?: string;
        mapper?: string;
        mapsetId?: number;
    };
}
