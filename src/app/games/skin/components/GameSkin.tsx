"use client";

import Image from "next/image";
import { Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ResultMessage } from "@/app/games/shared/components/Result";
import MediaReveal from "@/app/games/shared/components/MediaReveal";
import type { GameMediaProps } from "@/lib/game/types";
import { useTranslationsContext } from "@/context/translations-provider";
import { Button } from "@/components/ui/button";

export default function GameSkin({ mediaUrl, isRevealed, result, songInfo }: GameMediaProps) {
    const { t } = useTranslationsContext();
    const [readyUrl, setReadyUrl] = useState<string | null>(null);
    const [failed, setFailed] = useState(false);
    // Holding the probe element keeps it reachable so GC cannot cancel the load.
    const probeRef = useRef<HTMLImageElement | null>(null);

    useEffect(() => {
        setReadyUrl(null);
        setFailed(false);
        if (!mediaUrl) return;

        const media = document.createElement("img");
        probeRef.current = media;
        let attempts = 0;
        media.onload = () => setReadyUrl(mediaUrl);
        media.onerror = () => {
            attempts += 1;
            if (attempts <= 2) media.src = mediaUrl;
            else setFailed(true);
        };
        media.src = mediaUrl;
        return () => {
            media.onload = null;
            media.onerror = null;
            probeRef.current = null;
        };
    }, [mediaUrl]);

    return (
        <div className="relative aspect-video max-h-[52dvh] w-full overflow-hidden">
            {/* unoptimized keeps this request identical to the preloaded next-round URL so the swap is a cache hit */}
            {readyUrl === mediaUrl ? (
                <Image src={mediaUrl} alt={t.game.media.skinAlt} fill className="object-contain" priority unoptimized />
            ) : failed ? (
                <div className="flex h-full flex-col items-center justify-center gap-2">
                    <p className="text-sm text-muted-foreground">{t.game.media.imageFailed}</p>
                </div>
            ) : (
                <div className="flex h-full flex-col items-center justify-center gap-2">
                    <Loader2 className="h-8 w-8 animate-spin text-primary" aria-hidden="true" />
                    <p className="text-sm text-muted-foreground">{t.game.media.imageLoading}</p>
                </div>
            )}

            {isRevealed && result && songInfo && (
                <MediaReveal>
                    <ResultMessage result={result} />
                    <div className="space-y-2">
                        <p className="font-display text-xl font-semibold">
                            {t.game.media.skinName.replace("{name}", songInfo.title || t.game.media.unknown)}
                        </p>
                        {songInfo.mapsetId && (
                            <Button asChild className="mt-2">
                                <a href={`https://skins.osuck.net/skins/${songInfo.mapsetId}`} target="_blank" rel="noopener noreferrer">
                                    {t.game.media.viewSkin}
                                </a>
                            </Button>
                        )}
                    </div>
                </MediaReveal>
            )}
        </div>
    );
}
