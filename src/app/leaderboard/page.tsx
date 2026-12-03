import { Metadata } from "next";
import LeaderboardClient from "./client";
import { getDailyTopPlayersAction, getTopPlayersAction } from "@/actions/user-server";
import { GAME_VARIANTS, GameMode } from "@/lib/game/config";
import { createPageMetadata } from "@/lib/seo/social-metadata";

export const dynamic = "force-dynamic";

export const metadata: Metadata = createPageMetadata({
    title: "Leaderboard",
    description: "Compare Daily Challenge streaks and completions, or see the top players by pp in each game mode.",
    path: "/leaderboard",
});

export default async function LeaderboardPage({
    searchParams,
}: {
    searchParams: Promise<{ mode?: string | string[]; variant?: string | string[]; dailySort?: string | string[] }>;
}) {
    const { mode, variant, dailySort } = await searchParams;
    const initialMode =
        typeof mode === "string" && Object.values(GameMode).includes(mode as GameMode) ? (mode as GameMode) : GameMode.Background;
    const initialVariant = variant === "daily" ? "daily" : (GAME_VARIANTS.find((value) => value === variant) ?? "daily");

    const initialDailySort = dailySort === "played" ? "played" : "streak";
    try {
        const initialData =
            initialVariant === "daily"
                ? await getDailyTopPlayersAction(initialMode, 10, 0, initialDailySort)
                : await getTopPlayersAction(initialMode, initialVariant, 10, 0);
        return (
            <LeaderboardClient
                initialData={initialData}
                initialMode={initialMode}
                initialVariant={initialVariant}
                initialDailySort={initialDailySort}
            />
        );
    } catch (error) {
        console.error("Failed to fetch initial leaderboard:", error);
        return (
            <LeaderboardClient
                initialData={[]}
                initialMode={initialMode}
                initialVariant={initialVariant}
                initialDailySort={initialDailySort}
                initialError={error instanceof Error ? error.message : "Failed to load leaderboard"}
            />
        );
    }
}
