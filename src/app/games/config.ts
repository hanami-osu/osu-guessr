import { GameMode, type GameVariant, type MultiplayerVariant } from "@/lib/game/config";

/** English variant names for the places that are not translated yet (multiplayer). */
const VARIANT_LABELS: Record<GameVariant, string> = { classic: "Classic", survival: "Survival", death: "Death" };
export const MULTIPLAYER_VARIANT_LABELS: Record<MultiplayerVariant, string> = { ...VARIANT_LABELS, battle_royale: "Battle Royale" };

export const GAME_MODES = [
    { id: GameMode.Background, label: "Background Guessr", image: "/ghostrule.webp", url: "/games/background" },
    { id: GameMode.Audio, label: "Audio Guessr", image: "/audio-mode.webp", url: "/games/audio" },
    { id: GameMode.Skin, label: "Skin Guessr", image: "/skin-mode.webp", url: "/games/skin" },
    { id: GameMode.ScorePp, label: "Score pp", image: "/main_bg.webp", url: "/games/score-pp" },
] as const;
