import { beforeEach, expect, mock, test } from "bun:test";
import { unwrap, type ActionResult } from "@/lib/action-result";

const sessionId = "00000000-0000-4000-8000-000000000003";
const cookieValues = new Map<string, string>();
const guestResult = mock(async () => ({ sessionId }));
mock.module("next/headers", () => ({
    cookies: async () => ({
        get: (name: string) => (cookieValues.has(name) ? { value: cookieValues.get(name) } : undefined),
        set: (name: string, value: string) => cookieValues.set(name, value),
    }),
}));
mock.module("server-only", () => ({}));
mock.module("@/lib/auth/auth", () => ({ auth: async () => null }));
mock.module("@/lib/infra/lockdown", () => ({ isLockedForUser: async () => false }));
mock.module("@/lib/game/server", () => ({ getGuestDailyResult: guestResult }));
mock.module("@/lib/score-pp/server", () => ({
    startScorePpRunForUser: async () => sessionId,
    getScorePpRoundForUser: async () => ({}),
    resumeScorePpRunForUser: async () => ({}),
    endScorePpRunForUser: async () => null,
    submitScorePpGuessForUser: async () => ({}),
}));
const scorePpActions = await import("@/actions/score-pp-server");
const actions = {
    startScorePpRunAction: unwrapped(scorePpActions.startScorePpRunAction),
    resumeScorePpRunAction: unwrapped(scorePpActions.resumeScorePpRunAction),
};
/** Calls an action the way clients do, turning a failed result into a thrown ActionError. */
function unwrapped<A extends unknown[], T>(action: (...args: A) => Promise<ActionResult<T>>): (...args: A) => Promise<T> {
    return (...args) => unwrap(action(...args));
}

const { hasGuestDailyAccess, getGuestDailyCookieName } = await import("@/lib/game/guest-daily-access");
beforeEach(() => cookieValues.clear());

test("guest Score pp issues the same browser access needed for results", async () => {
    const id = await actions.startScorePpRunAction("classic", "daily");
    expect(hasGuestDailyAccess(id, cookieValues.get(getGuestDailyCookieName(id)))).toBe(true);
});

test("guest Score pp actions require the issuing browser", async () => {
    await expect(actions.resumeScorePpRunAction(sessionId)).rejects.toThrow("Game session not found or expired");
    await actions.startScorePpRunAction("classic", "daily");
    await expect(actions.resumeScorePpRunAction(sessionId)).resolves.toBeDefined();
});
