"use client";

import { useCallback } from "react";
import { useRouter } from "next/navigation";
import type { GameMode } from "@/lib/game/config";
import { writeGuestDailyAttempt } from "@/lib/game/daily-client";
import { lobbyUrl } from "./useLobbyRound";

/**
 * Leaves a finished run for where its result lives: the guest daily result page, the lobby, or the score page. An unsaved
 * run has no result, so it goes home.
 */
export function useShowResults(gameMode: GameMode, isGuestDaily: boolean, lobbyCode?: string) {
    const router = useRouter();
    return useCallback(
        (sessionId: string, saved = true) => {
            if (isGuestDaily) {
                writeGuestDailyAttempt(gameMode, { status: "completed", sessionId });
                router.replace(`/daily/result/${sessionId}`);
            } else if (!saved) router.replace("/");
            else router.replace(lobbyCode ? lobbyUrl(lobbyCode) : `/scores/${sessionId}`);
        },
        [gameMode, isGuestDaily, lobbyCode, router],
    );
}
