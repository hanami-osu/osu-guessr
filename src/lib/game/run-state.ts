import redisClient from "@/lib/infra/redis";
import { acquireRedisLock, releaseRedisLock, withRedisLock } from "@/lib/infra/redis-lock";
import type { ScorePpPairSnapshot } from "@/lib/score-pp/types";
import type { GameEndReason, GameMode, GameRunType, GameVariant } from "./config";
import type { MapsetDataWithTags, PersistedGameRound, SkinData } from "./types";

const RUN_KEY_PREFIX = "game_run:";
const RUN_LOCK_KEY_PREFIX = "game_run_lock:";
const RUN_LOCK_TTL_MS = 30_000;
const ACTIVE_RUN_TTL_SECONDS = 60 * 60;
const DAILY_RUN_TTL_SECONDS = 24 * 60 * 60;
/** Finished dailies stay readable for the result page and a guest's later claim. */
const FINISHED_DAILY_TTL_SECONDS = 7 * 24 * 60 * 60;
/** Long enough for the client to read the final state of a finished run. */
const FINISHED_RUN_TTL_SECONDS = 120;

/** What the player is shown in a round. */
export type RoundItem =
    { type: "mapset"; mapset: MapsetDataWithTags } | { type: "skin"; skin: SkinData } | { type: "score_pair"; pair: ScorePpPairSnapshot };

/** A round's item with the difficulty it is scored at, fixed when the item is chosen. */
export interface LoadedItem {
    item: RoundItem;
    difficulty: number;
}

export interface RunLobby {
    code: string;
    matchId: string;
    battleRoyale: boolean;
}

export interface RunDaily {
    /** ISO time of the UTC day the challenge belongs to. */
    date: string;
    day: number;
    challengeId: string;
    /** Null until the client has preloaded the day's media and the round timer may start. */
    clockStartedAt: string | null;
}

/** Everything about one play-through while it is in progress, kept in Redis until it is saved. */
export interface GameRun {
    id: string;
    userId: number;
    gameMode: GameMode;
    variant: GameVariant;
    runType: GameRunType;
    ranked: boolean;
    rulesetVersion: number;
    ppVersion: number;
    seed: string | null;
    configSnapshot: Record<string, unknown> | null;
    startedAt: string;
    lobby: RunLobby | null;
    daily: RunDaily | null;
    /** The score pp pair pool the run draws from, fixed by its first pair. */
    scorePpBatchId: string | null;

    round: number;
    current: LoadedItem;
    /** The next round's item, picked when the current one is answered so its media can be preloaded. */
    next?: LoadedItem;
    roundStartedAt: string;
    answered: boolean;
    history: PersistedGameRound[];
    points: number;
    streak: number;
    highestStreak: number;

    /** "ending" means the run is over but not yet saved; finishing it again is safe. */
    status: "active" | "ending" | "ended";
    endReason: GameEndReason | null;
    pp: number | null;
}

function runKey(runId: string): string {
    return `${RUN_KEY_PREFIX}${runId}`;
}

function runTtlSeconds(run: GameRun): number {
    if (run.status === "ended") return run.runType === "daily" ? FINISHED_DAILY_TTL_SECONDS : FINISHED_RUN_TTL_SECONDS;
    return run.runType === "daily" ? DAILY_RUN_TTL_SECONDS : ACTIVE_RUN_TTL_SECONDS;
}

export async function readRun(runId: string): Promise<GameRun | null> {
    const stored = await redisClient.get(runKey(runId));
    return stored ? (JSON.parse(stored) as GameRun) : null;
}

export async function writeRun(run: GameRun): Promise<void> {
    await redisClient.set(runKey(run.id), JSON.stringify(run), { EX: runTtlSeconds(run) });
}

export async function deleteRun(runId: string): Promise<void> {
    await redisClient.del(runKey(runId));
}

/** Serializes changes to one run; a second request while one is in flight is told to wait. */
export function withRunLock<T>(runId: string, action: () => Promise<T>): Promise<T> {
    return withRedisLock(
        `${RUN_LOCK_KEY_PREFIX}${runId}`,
        { ttlMs: RUN_LOCK_TTL_MS, busyMessage: "Action in progress, please wait" },
        action,
    );
}

/** Like `withRunLock`, but skips the action instead of failing when the run is busy. */
export async function tryWithRunLock(runId: string, action: () => Promise<void>): Promise<void> {
    const lock = await acquireRedisLock(`${RUN_LOCK_KEY_PREFIX}${runId}`, RUN_LOCK_TTL_MS);
    if (!lock) return;
    try {
        await action();
    } finally {
        await releaseRedisLock(lock);
    }
}
