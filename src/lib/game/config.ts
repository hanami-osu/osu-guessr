import { DAILY_ROUNDS, DAILY_ROUND_TIME } from "./daily";

/** Signed-out players can only play the daily challenge; their runs belong to this id. */
export const GUEST_USER_ID = 0;

/** The same values as the database enum, so rows and app code share one type. */
export const GameMode = {
    Background: "background",
    Audio: "audio",
    Skin: "skin",
    ScorePp: "score_pp",
} as const;
export type GameMode = (typeof GameMode)[keyof typeof GameMode];
export type GuessGameMode = Exclude<GameMode, typeof GameMode.ScorePp>;

export const GAME_VARIANTS = ["classic", "survival", "death"] as const;
export type GameVariant = (typeof GAME_VARIANTS)[number];

/** Lobby setups: the solo variants plus Battle Royale. */
export const MULTIPLAYER_VARIANTS = [...GAME_VARIANTS, "battle_royale"] as const;
export type MultiplayerVariant = (typeof MULTIPLAYER_VARIANTS)[number];

export type GameRunType = "standard" | "daily";
export type GameEndReason = "completed" | "failed" | "quit" | "content_exhausted";
export type GameRoundResult = "guess" | "skip" | "timeout";
export type GameItemType = "mapset" | "skin" | "score_pair";

export const ROUND_TIME = 30;
export const SKIP_PENALTY = 50;
export const BASE_POINTS = 100;
export const STREAK_BONUS = 25;
export const TIME_BONUS_MULTIPLIER = 2;
export const MAX_ROUNDS = 15;
export const AUTO_ADVANCE_DELAY_MS = 8000;

export const SURVIVAL_LIVES = 3;
const DEATH_LIVES = 1;

/** Survival and death run until the player is out of lives; classic has a fixed round count. */
export function isContinuousVariant(variant: GameVariant): boolean {
    return variant !== "classic";
}

export function getVariantLives(variant: GameVariant): number {
    return variant === "death" ? DEATH_LIVES : SURVIVAL_LIVES;
}

export function getRoundTime(runType: GameRunType = "standard"): number {
    return runType === "daily" ? DAILY_ROUND_TIME : ROUND_TIME;
}

export function getGameRoundLimit(runType: GameRunType, variant: GameVariant): number {
    if (runType === "daily") return DAILY_ROUNDS;
    return variant === "classic" ? MAX_ROUNDS : Infinity;
}

/** True when one more mistake ends a survival or death run. */
export function isOnLastLife(variant: GameVariant, mistakes: number): boolean {
    return isContinuousVariant(variant) && getVariantLives(variant) - mistakes <= 1;
}
