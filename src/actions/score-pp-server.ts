"use server";

import { setGuestDailySessionAccess } from "@/lib/game/guest-daily-access";
import { getActorId, getRunActorId } from "./server";
import { GUEST_USER_ID, type GameRunType, type GameVariant } from "@/lib/game/config";
import type { ScorePpRoundLoad, ScorePpRunEndResult, ScorePpRunState } from "@/lib/score-pp/types";
import {
    endScorePpRunForUser,
    getScorePpRoundForUser,
    resumeScorePpRunForUser,
    startScorePpRunForUser,
    submitScorePpGuessForUser,
} from "@/lib/score-pp/server";

export async function startScorePpRunAction(variant: GameVariant, runType: GameRunType = "standard"): Promise<string> {
    const userId = await getActorId(runType === "daily");
    const sessionId = await startScorePpRunForUser(userId, variant, undefined, runType);
    if (userId === GUEST_USER_ID) await setGuestDailySessionAccess(sessionId);
    return sessionId;
}

export async function getScorePpRoundAction(
    sessionId: string,
    round: number,
    exclusions: { scoreIds: string[]; userIds: number[]; beatmapIds: number[] },
): Promise<ScorePpRoundLoad> {
    return getScorePpRoundForUser(await getRunActorId(sessionId), sessionId, round, exclusions);
}

export async function resumeScorePpRunAction(sessionId: string): Promise<ScorePpRunState> {
    return resumeScorePpRunForUser(await getRunActorId(sessionId), sessionId);
}

export async function endScorePpRunAction(sessionId: string): Promise<ScorePpRunEndResult> {
    return endScorePpRunForUser(await getRunActorId(sessionId), sessionId);
}

export async function submitScorePpGuessAction(
    sessionId: string,
    pairId: number,
    selectedScoreId: string | null,
    submissionType: "guess" | "skip" | "timeout",
) {
    return submitScorePpGuessForUser(await getRunActorId(sessionId), sessionId, pairId, selectedScoreId, submissionType);
}
