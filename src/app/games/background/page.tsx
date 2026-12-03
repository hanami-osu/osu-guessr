import { GameMode } from "@/lib/game/config";
import GamePage from "@/app/games/shared/GamePage";
import type { Metadata } from "next";
import { createPageMetadata } from "@/lib/seo/social-metadata";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
    ...createPageMetadata({
        title: "Background Guessr",
        description: "Guess osu! songs from beatmap backgrounds.",
        path: "/games/background",
    }),
    robots: { index: false, follow: false },
};

export default async function BackgroundGuessr({
    searchParams,
}: {
    searchParams: Promise<{ variant?: string | string[]; run?: string | string[]; lobby?: string | string[] }>;
}) {
    const { variant, run, lobby } = await searchParams;
    return <GamePage gameMode={GameMode.Background} gameVariant={variant} gameRunType={run} multiplayerLobbyCode={lobby} />;
}
