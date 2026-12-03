import type { GameMode, GameVariant } from "@/lib/game/config";

export interface UserBadge {
    name: string;
    color: string;
    assigned_at: Date;
}

export interface User {
    bancho_id: number;
    username: string;
    avatar_url: string;
    banner_url: string | null;
    badges: Array<UserBadge>;
    created_at: Date;
}

export interface UserAchievement {
    user_id: number;
    game_mode: GameMode;
    variant: GameVariant;
    ruleset_version: number;
    pp_version: number;
    total_score: bigint;
    games_played: number;
    rounds_played: number;
    total_correct: number;
    total_skips: number;
    total_timeouts: number;
    total_response_time_ms: bigint;
    highest_streak: number;
    highest_score: number;
    best_run_pp: string | number;
    profile_pp: string | number;
    last_played: Date;
}

interface UserRanks {
    globalRank?: Partial<Record<GameVariant, number>>;
    modeRanks: Record<GameMode, Partial<Record<GameVariant, number>>>;
}

export interface UserWithStats extends User {
    achievements?: UserAchievement[];
    ranks?: UserRanks;
}

export interface Game {
    id: string;
    user_id: number;
    game_mode: GameMode;
    points: number;
    streak: number;
    variant: GameVariant;
    ruleset_version: number;
    pp_version: number;
    pp: string | number;
    rounds_played: number;
    correct_count: number;
    ended_at: Date;
}

export interface UserLifetimeModeStats {
    games_played: number;
    total_score: bigint;
    highest_score: number;
    highest_streak: number;
    average_streak: number;
    last_played: Date | null;
}

export interface UserDailyStats {
    dailies_played: number;
    total_points: bigint;
    best_streak: number;
    current_streak: number;
    total_response_time_ms: bigint;
    calendar: Array<{ date: string; status: "played" | "perfect" | "missed" | "today" }>;
}

export interface UserRankHistoryPoint {
    rank: number;
    recorded_at: Date;
}

export interface TopPlayer extends Omit<User, "badges"> {
    badges: Array<Pick<UserBadge, "name" | "color">>;
    total_score: bigint;
    games_played: number;
    highest_streak: number;
    highest_score: number;
    best_run_pp: string | number;
    profile_pp: string | number;
    last_played: Date;
    best_daily_streak?: number;
}

export interface HighestStats {
    highest_points: number;
    highest_run_pp: number;
    total_games: number;
    total_users: number;
}
