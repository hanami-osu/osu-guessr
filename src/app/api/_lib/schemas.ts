import { GAME_VARIANTS, GameMode } from "@/lib/game/config";
import { z } from "zod";

export const apiGameModeSchema = z.nativeEnum(GameMode);
export const apiVariantSchema = z.enum(GAME_VARIANTS);
export const apiUserIdSchema = z.coerce.number().int().positive();
