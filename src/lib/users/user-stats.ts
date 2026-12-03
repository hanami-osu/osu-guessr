import { GameMode, type GameVariant } from "@/lib/game/config";
import type { UserAchievement } from "@/lib/users/types";

export function hasPlayedGame(achievements: UserAchievement[], variant: GameVariant, mode?: GameMode): boolean {
    return achievements.some(
        (achievement) => achievement.variant === variant && achievement.games_played > 0 && (!mode || achievement.game_mode === mode),
    );
}
