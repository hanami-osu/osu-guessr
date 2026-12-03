"use server";

import { actionResult, type ActionResult } from "@/lib/action-result";
import { setGuestDailySessionAccess } from "@/lib/game/guest-daily-access";
import { getActorId, getRunActorId } from "./server";
import { GUEST_USER_ID, type GameRunType, type GameVariant } from "@/lib/game/config";
import type { ScorePpResolution, ScorePpRoundLoad, ScorePpRunEndResult, ScorePpRunState } from "@/lib/score-pp/types";
import {
    endScorePpRunForUser,
    getScorePpRoundForUser,
    resumeScorePpRunForUser,
    startScorePpRunForUser,
    submitScorePpGuessForUser,
} from "@/lib/score-pp/server";

export async function startScorePpRunAction(variant: GameVariant, runType: GameRunType = "standard"): Promise<ActionResult<string>> {
    return actionResult(async () => {
        const userId = await getActorId(runType === "daily");
        const sessionId = await startScorePpRunForUser(userId, variant, undefined, runType);
        if (userId === GUEST_USER_ID) await setGuestDailySessionAccess(sessionId);
        return sessionId;
    });
}

export async function getScorePpRoundAction(sessionId: string, round: number): Promise<ActionResult<ScorePpRoundLoad>> {
    return actionResult(async () => getScorePpRoundForUser(await getRunActorId(sessionId), sessionId, round));
}

export async function resumeScorePpRunAction(sessionId: string): Promise<ActionResult<ScorePpRunState>> {
    return actionResult(async () => resumeScorePpRunForUser(await getRunActorId(sessionId), sessionId));
}

export async function endScorePpRunAction(sessionId: string): Promise<ActionResult<ScorePpRunEndResult>> {
    return actionResult(async () => endScorePpRunForUser(await getRunActorId(sessionId), sessionId));
}

export async function submitScorePpGuessAction(
    sessionId: string,
    pairId: number,
    selectedScoreId: string | null,
    submissionType: "guess" | "skip" | "timeout",
): Promise<ActionResult<ScorePpResolution | null>> {
    return actionResult(async () =>
        submitScorePpGuessForUser(await getRunActorId(sessionId), sessionId, pairId, selectedScoreId, submissionType),
    );
}
