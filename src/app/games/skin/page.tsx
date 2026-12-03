import { GameMode } from "@/lib/game/config";
import GamePage from "@/app/games/shared/GamePage";
import type { Metadata } from "next";
import { createPageMetadata } from "@/lib/seo/social-metadata";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
    ...createPageMetadata({
        title: "Skin Guessr",
        description: "Guess osu! skins from screenshots.",
        path: "/games/skin",
        image: "/skin-mode.webp",
        imageAlt: "osu!guessr skin mode",
        imageWidth: 1920,
        imageHeight: 1080,
        largeImage: true,
    }),
    robots: { index: false, follow: false },
};

export default async function SkinGuessr({
    searchParams,
}: {
    searchParams: Promise<{ variant?: string | string[]; run?: string | string[]; lobby?: string | string[] }>;
}) {
    const { variant, run, lobby } = await searchParams;
    return <GamePage gameMode={GameMode.Skin} gameVariant={variant} gameRunType={run} multiplayerLobbyCode={lobby} />;
}
