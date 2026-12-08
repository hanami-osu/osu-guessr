import { getMediaUrl } from "@/lib/media/media-data";
import { getOrCreateLobbyRound } from "@/lib/multiplayer/lobby-runs";
import { selectStoredScorePpPair } from "@/lib/score-pp/store";
import type { ScorePpPairSnapshot, ScorePpScoreSnapshot } from "@/lib/score-pp/types";
import { GameMode, isContinuousVariant } from "./config";
import { NoGameContentError } from "./content-errors";
import { getItemDifficulty } from "./content-stats";
import { getDailyRoundItem } from "./daily-challenges";
import { pickRandomMapset, pickRandomSkin } from "./mapsets";
import type { GameRun, LoadedItem, RoundItem } from "./run-state";

/** The parts of a run that decide which item it gets next. */
export type RunContent = Pick<
    GameRun,
    "gameMode" | "variant" | "lobby" | "daily" | "history" | "scorePpBatchId" | "rulesetVersion" | "ppVersion"
> & {
    current?: LoadedItem;
};

interface SeenContent {
    itemIds: number[];
    scoreIds: string[];
    userIds: number[];
    beatmapIds: number[];
}

export function itemId(item: RoundItem): number {
    if (item.type === "mapset") return item.mapset.mapset_id;
    if (item.type === "skin") return item.skin.id;
    return item.pair.id;
}

export function higherScore(pair: ScorePpPairSnapshot): ScorePpScoreSnapshot {
    return pair.left.pp > pair.right.pp ? pair.left : pair.right;
}

export function scoreLabel(score: ScorePpScoreSnapshot): string {
    return `${score.player.username} - ${score.beatmap.artist} - ${score.beatmap.title} [${score.beatmap.difficultyName}]`.slice(0, 500);
}

/** The answer a round is graded against. */
export function itemAnswer(item: RoundItem): string {
    if (item.type === "mapset") return item.mapset.title;
    if (item.type === "skin") return item.skin.name;
    return scoreLabel(higherScore(item.pair));
}

/** The item as it was when played, saved with the round. */
export function itemSnapshot(item: RoundItem): Record<string, unknown> {
    if (item.type === "mapset") {
        const { title, artist, mapper, ranked_at, star_rating_min, star_rating_max } = item.mapset;
        return {
            title,
            artist,
            mapper,
            rankedAt: ranked_at ?? null,
            starRatingMin: star_rating_min ?? null,
            starRatingMax: star_rating_max ?? null,
        };
    }
    if (item.type === "skin") return { name: item.skin.name };
    const { pair } = item;
    return { pairId: pair.id, left: pair.left, right: pair.right, selectedScoreId: null, higherScoreId: higherScore(pair).sourceScoreId };
}

/** The URL of the image or audio a guessing round shows, scoped to the session or lobby that plays it. */
export function loadItemMedia(gameMode: GameMode, item: RoundItem, scope: string): Promise<string> {
    if (item.type === "skin") return getMediaUrl(gameMode, item.skin.image_filename, scope);
    if (item.type === "mapset")
        return getMediaUrl(gameMode, gameMode === GameMode.Audio ? item.mapset.audio_filename : item.mapset.image_filename, scope);
    throw new Error("Score pp rounds have no media");
}

/** The item for `round`: the daily's scheduled one, the lobby's shared one, or a random one the run has not seen. */
export function loadRoundItem(run: RunContent, round: number): Promise<LoadedItem> {
    if (run.daily) return getDailyRoundItem(run.daily.challengeId, run.gameMode, round);
    const lobby = run.lobby;
    if (lobby) return getOrCreateLobbyRound(lobby, round, () => pickItem(run, round, lobby.battleRoyale));
    return pickItem(run, round, false);
}

/** Battle Royale reshuffles the pool once every item has been shown, since the match only ends when one player is left. */
async function pickItem(run: RunContent, round: number, reshuffleWhenEmpty: boolean): Promise<LoadedItem> {
    let item = await pickRandomItem(run, round, seenContent(run));
    if (!item && reshuffleWhenEmpty) {
        item =
            (await pickRandomItem(run, round, { ...noContent(), itemIds: run.current ? [itemId(run.current.item)] : [] })) ??
            (await pickRandomItem(run, 1, noContent()));
    }
    if (!item) throw new NoGameContentError("No unplayed content is left");
    return { item, difficulty: await getItemDifficulty(run.gameMode, item.type, itemId(item), run.rulesetVersion, run.ppVersion) };
}

function noContent(): SeenContent {
    return { itemIds: [], scoreIds: [], userIds: [], beatmapIds: [] };
}

/**
 * What a new pick must avoid. Solo survival and death put missed guessing items back in the pool; score pp pairs also
 * avoid repeating any player or beatmap.
 */
function seenContent(run: RunContent): SeenContent {
    const returnsMisses = run.gameMode !== GameMode.ScorePp && !run.lobby && isContinuousVariant(run.variant);
    const rounds = returnsMisses ? run.history.filter((round) => round.correct) : run.history;
    const seen = noContent();
    for (const round of rounds) {
        seen.itemIds.push(round.item_id);
        for (const side of ["left", "right"] as const) {
            const score = round.content_snapshot?.[side] as ScorePpScoreSnapshot | undefined;
            if (!score) continue;
            seen.scoreIds.push(score.sourceScoreId);
            seen.userIds.push(score.player.userId);
            seen.beatmapIds.push(score.beatmap.beatmapId);
        }
    }
    return seen;
}

async function pickRandomItem(run: RunContent, round: number, seen: SeenContent): Promise<RoundItem | null> {
    if (run.gameMode === GameMode.ScorePp) {
        const pair = await selectStoredScorePpPair(
            round,
            {
                pairIds: new Set(seen.itemIds),
                scoreIds: new Set(seen.scoreIds),
                userIds: new Set(seen.userIds),
                beatmapIds: new Set(seen.beatmapIds),
            },
            run.scorePpBatchId,
        );
        return pair && { type: "score_pair", pair };
    }
    if (run.gameMode === GameMode.Skin) {
        const skin = await pickRandomSkin(seen.itemIds);
        return skin && { type: "skin", skin };
    }
    const mapset = await pickRandomMapset(run.gameMode, seen.itemIds);
    return mapset && { type: "mapset", mapset };
}
