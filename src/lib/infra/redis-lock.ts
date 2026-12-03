import crypto from "node:crypto";
import { UserFacingError } from "@/lib/errors";
import redisClient from "./redis";

const DELETE_IF_VALUE_SCRIPT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
end
return 0
`;
const RETRY_DELAY_MS = 50;

export interface RedisLock {
    key: string;
    token: string;
}

export async function acquireRedisLock(key: string, ttlMs: number): Promise<RedisLock | null> {
    const token = crypto.randomUUID();
    const result = await redisClient.set(key, token, {
        condition: "NX",
        expiration: { type: "PX", value: ttlMs },
    });

    return result === "OK" ? { key, token } : null;
}

export async function releaseRedisLock(lock: RedisLock): Promise<void> {
    await deleteIfValue(lock.key, lock.token);
}

/** Deletes `key` only while it still holds `value`, so a stale owner cannot remove someone else's entry. */
export async function deleteIfValue(key: string, value: string): Promise<void> {
    await redisClient.eval(DELETE_IF_VALUE_SCRIPT, { keys: [key], arguments: [value] });
}

/**
 * Runs `action` while holding the lock at `key`. Retries every 50 ms, `attempts` times in all, then fails with
 * `busyMessage`.
 */
export async function withRedisLock<T>(
    key: string,
    { ttlMs, attempts = 1, busyMessage }: { ttlMs: number; attempts?: number; busyMessage: string },
    action: () => Promise<T>,
): Promise<T> {
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
        const lock = await acquireRedisLock(key, ttlMs);
        if (lock) {
            try {
                return await action();
            } finally {
                await releaseRedisLock(lock);
            }
        }
        if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    }
    throw new UserFacingError(busyMessage, "busy");
}
