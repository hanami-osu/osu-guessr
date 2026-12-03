"use server";

import { getActorId, getAuthSession, getRunActorId } from "./server";
import { GameMode, GUEST_USER_ID, type GameRunType, type GameVariant } from "@/lib/game/config";
import type { GameRoundAction, GameState } from "@/lib/game/types";
import {
    beginDailyGameForUser,
    claimGuestDailyResult,
    endGameForUser,
    getDailyChallengeInfo,
    getDailyStatusForUser,
    resumeGameForUser,
    getGuestDailyResult,
    getSuggestions,
    startGameForUser,
    applyGameRoundForUser,
} from "@/lib/game/server";
import { requireGuestDailySessionAccess, setGuestDailySessionAccess } from "@/lib/game/guest-daily-access";

export async function startGameAction(
    gameMode: GameMode,
    variant: GameVariant = "classic",
    runType: GameRunType = "standard",
): Promise<GameState> {
    const userId = await getActorId(runType === "daily");
    const gameState = await startGameForUser(userId, gameMode, variant, undefined, runType);
    if (userId === GUEST_USER_ID) await setGuestDailySessionAccess(gameState.sessionId);
    return gameState;
}

export async function getDailyChallengeInfoAction() {
    return getDailyChallengeInfo();
}

export async function getDailyStatusAction(gameMode: GameMode) {
    const session = await getAuthSession();
    return getDailyStatusForUser(session.user.banchoId, gameMode);
}

export async function getGuestDailyResultAction(sessionId: string) {
    await requireGuestDailySessionAccess(sessionId);
    return getGuestDailyResult(sessionId);
}

export async function claimGuestDailyResultAction(sessionId: string) {
    const userId = await getActorId();
    await requireGuestDailySessionAccess(sessionId);
    return claimGuestDailyResult(userId, sessionId);
}

export async function applyGameRoundAction(sessionId: string, action: GameRoundAction): Promise<GameState> {
    return applyGameRoundForUser(await getRunActorId(sessionId), sessionId, action);
}

export async function resumeGameAction(sessionId: string): Promise<GameState> {
    return resumeGameForUser(await getRunActorId(sessionId), sessionId);
}

export async function endGameAction(sessionId: string) {
    return endGameForUser(await getRunActorId(sessionId), sessionId);
}

/** Open to signed-out players, whose daily runs need the same autocompletion. */
export async function getSuggestionsAction(str: string, gamemode: GameMode) {
    return getSuggestions(str, gamemode);
}

export async function beginDailyGameAction(sessionId: string): Promise<GameState> {
    return beginDailyGameForUser(await getRunActorId(sessionId), sessionId);
}
