import {
    beginDailyGameAction,
    endGameAction,
    resumeGameAction,
    getSuggestionsAction,
    startGameAction,
    applyGameRoundAction,
} from "@/actions/game-server";
import { GameMode, type GameRunType, type GameVariant } from "@/lib/game/config";
import type { GameState } from "@/lib/game/types";
import { hasErrorCode, isRetryable, unwrap, type ActionResult } from "@/lib/action-result";
import type { MultiplayerRpcAction } from "@/lib/multiplayer/multiplayer-protocol";
import { cancelPreload, preloadDailyMedia } from "./daily-client";
import type { GameRoundAction } from "./types";

interface GameSession {
    id: string;
    state: GameState;
    timer: NodeJS.Timeout | null;
    isActive: boolean;
}

interface GameClientConfig {
    maxRetries: number;
    retryDelay: number;
}

interface GameClientEvents {
    onStateUpdate: (state: GameState) => void;
    onError?: (error: Error) => void;
}

const DEFAULT_CONFIG: GameClientConfig = {
    maxRetries: 3,
    retryDelay: 1000,
};

const ACTION_RELOAD_ATTEMPTED_KEY = "osu-guessr:action-reload-attempted";

type MultiplayerRequest = <T>(action: MultiplayerRpcAction, payload: Record<string, unknown>) => Promise<T>;

export class GameClient {
    private session: GameSession | null = null;
    private dailyMedia: string[] = [];
    private mutationPromise: Promise<void> | null = null;
    private endGamePromise: Promise<number | null> | null = null;
    private preloadedMedia: string | null = null;
    private nextMediaPromise: Promise<void> | null = null;
    private disposed = false;
    private readonly handlePageHide = () => this.abandon();
    private readonly handlePageShow = (event: PageTransitionEvent) => {
        if (event.persisted) window.location.reload();
    };
    private config: GameClientConfig;

    constructor(
        private events: GameClientEvents,
        private gameMode: GameMode = GameMode.Background,
        private gameVariant: GameVariant = "classic",
        config: Partial<GameClientConfig> = {},
        private multiplayerLobbyCode?: string,
        private multiplayerRequest?: MultiplayerRequest,
        private gameRunType: GameRunType = "standard",
    ) {
        this.config = { ...DEFAULT_CONFIG, ...config };
        if (typeof window !== "undefined") {
            window.addEventListener("pagehide", this.handlePageHide);
            window.addEventListener("pageshow", this.handlePageShow);
        }
    }

    private get storageKey(): string {
        const baseKey = `osu-guessr:game-session:${this.gameMode}:${this.gameVariant}${this.gameRunType === "daily" ? ":daily" : ""}`;
        return this.multiplayerLobbyCode ? `${baseKey}:multiplayer:${this.multiplayerLobbyCode}` : baseKey;
    }

    get currentSessionId(): string | null {
        return this.session?.id ?? null;
    }

    private getStorage(): Storage | null {
        if (typeof window === "undefined") return null;
        return this.gameRunType === "daily" ? window.localStorage : window.sessionStorage;
    }

    private persistSessionId(sessionId: string): void {
        try {
            this.getStorage()?.setItem(this.storageKey, sessionId);
        } catch (error) {
            console.warn("Failed to persist game session id:", error);
        }
    }

    private clearStoredSessionId(): void {
        try {
            this.getStorage()?.removeItem(this.storageKey);
        } catch (error) {
            console.warn("Failed to clear stored game session id:", error);
        }
    }

    private reloadForServerActionMismatch(error: Error): boolean {
        if (!error.message.includes("Failed to find Server Action") && !error.message.includes("older or newer deployment")) return false;

        const storage = this.getStorage();
        if (storage && storage.getItem(ACTION_RELOAD_ATTEMPTED_KEY) !== "true") {
            storage.setItem(ACTION_RELOAD_ATTEMPTED_KEY, "true");
            window.location.reload();
        }
        return true;
    }

    /** Lobby games go through the multiplayer socket; everything else through the server action. */
    private request<T>(
        action: MultiplayerRpcAction,
        payload: Record<string, unknown>,
        fallback: () => Promise<ActionResult<T>>,
    ): Promise<T> {
        if (!this.multiplayerLobbyCode) return unwrap(fallback());
        if (!this.multiplayerRequest) return Promise.reject(new Error("Multiplayer connection is unavailable"));
        return this.multiplayerRequest<T>(action, payload);
    }

    private async execute<T>(operation: () => Promise<T>, operationName: string, retryable = true, reportError = true): Promise<T> {
        const maxAttempts = retryable ? this.config.maxRetries : 1;
        for (let attempt = 1; ; attempt++) {
            try {
                return await operation();
            } catch (error) {
                const failure = error instanceof Error ? error : new Error(String(error));
                if (this.reloadForServerActionMismatch(failure)) throw failure;
                if (reportError) this.events.onError?.(failure);
                if (attempt >= maxAttempts || !isRetryable(failure)) throw failure;

                console.warn(`${operationName} failed (attempt ${attempt}/${maxAttempts}):`, failure.message);
                await new Promise((resolve) => setTimeout(resolve, this.config.retryDelay * 2 ** (attempt - 1)));
            }
        }
    }

    async startGame(): Promise<void> {
        if (this.disposed) return;
        let initialState = await this.execute(
            () =>
                this.request("game.start", { gameMode: this.gameMode, variant: this.gameVariant, runType: this.gameRunType }, () =>
                    startGameAction(this.gameMode, this.gameVariant, this.gameRunType),
                ),
            "startGame",
            false,
        );
        initialState = await this.prepareDaily(initialState);
        if (this.disposed) return;
        this.session = { id: initialState.sessionId, state: initialState, timer: null, isActive: true };
        this.persistSessionId(initialState.sessionId);
        this.preloadNextMedia(initialState);
        this.events.onStateUpdate(initialState);
        this.startTimer();
    }

    async resumeStoredGame(sessionIdOverride?: string): Promise<boolean> {
        if (this.disposed) return false;
        const sessionId = sessionIdOverride ?? this.getStorage()?.getItem(this.storageKey);
        if (!sessionId) return false;

        try {
            let state = await this.execute(
                () => this.request("game.state", { sessionId }, () => resumeGameAction(sessionId)),
                "resumeStoredGame",
            );
            state = await this.prepareDaily(state);
            if (this.disposed) return false;
            if (state.gameStatus !== "active" && this.gameRunType !== "daily") {
                this.clearStoredSessionId();
                return false;
            }

            this.session = { id: state.sessionId, state, timer: null, isActive: state.gameStatus === "active" };
            this.getStorage()?.removeItem(ACTION_RELOAD_ATTEMPTED_KEY);
            this.persistSessionId(state.sessionId);
            this.preloadNextMedia(state);
            this.events.onStateUpdate(state);
            if (!state.currentBeatmap.revealed) this.startTimer();
            return true;
        } catch (error) {
            console.error("Failed to resume stored game:", error);
            if (!hasErrorCode(error, "session_expired")) throw error;
            this.clearStoredSessionId();
            return false;
        }
    }

    private async prepareDaily(state: GameState): Promise<GameState> {
        if (this.gameRunType !== "daily") return state;
        if (state.dailyMedia) {
            this.dailyMedia = state.dailyMedia;
            await preloadDailyMedia(state.dailyMedia, this.gameMode === GameMode.Audio);
            state = await unwrap(beginDailyGameAction(state.sessionId));
        }
        return this.withDailyMedia(state);
    }

    private withDailyMedia(state: GameState): GameState {
        const url = this.dailyMedia[state.rounds.current - 1];
        if (!url) return state;
        return {
            ...state,
            currentBeatmap: { ...state.currentBeatmap, ...(this.gameMode === GameMode.Audio ? { audioUrl: url } : { imageUrl: url }) },
        };
    }

    private startTimer(): void {
        if (!this.session?.isActive) return;
        this.stopTimer();

        this.session.timer = setInterval(() => {
            if (!this.session) return;

            const timeLeft = Math.max(0, this.session.state.timeLeft - 1);
            this.updateState({ ...this.session.state, timeLeft });
            if (timeLeft === 0) void this.handleTimeout();
        }, 1000);
    }

    private stopTimer(): void {
        if (!this.session?.timer) return;
        clearInterval(this.session.timer);
        this.session.timer = null;
    }

    private runMutation(action: GameRoundAction): Promise<void> {
        if (!this.session?.isActive) return Promise.resolve();
        if (this.mutationPromise) return this.mutationPromise;

        const advancing = action.type === "advance";
        const mutationPromise = (async () => {
            this.stopTimer();
            const previousState = this.session!.state;
            try {
                const sessionId = this.session!.id;
                if (advancing && !this.multiplayerLobbyCode && !(await this.waitMedia(previousState.nextMedia)))
                    throw new Error("Could not load the next round's media; try again");
                const state = await this.execute(
                    () => this.request("game.submit", { sessionId, action }, () => applyGameRoundAction(sessionId, action)),
                    action.type,
                    false,
                    false,
                );
                this.updateState(state);
                if (advancing && state.gameStatus === "active") this.startTimer();
            } catch (error) {
                const recovered = await this.recoverState();
                const mutationCommitted = Boolean(
                    recovered &&
                    (advancing
                        ? recovered.rounds.current > previousState.rounds.current || recovered.gameStatus === "finished"
                        : recovered.rounds.current > previousState.rounds.current || recovered.currentBeatmap.revealed),
                );
                if (mutationCommitted) {
                    if (advancing && recovered?.gameStatus === "active" && !recovered.currentBeatmap.revealed) this.startTimer();
                    return;
                }
                if (this.session?.isActive && this.session.state.gameStatus === "active" && !this.session.state.currentBeatmap.revealed) {
                    this.startTimer();
                }
                throw error;
            }
        })();

        this.mutationPromise = mutationPromise.finally(() => {
            this.mutationPromise = null;
        });
        return this.mutationPromise;
    }

    private async handleTimeout(): Promise<void> {
        try {
            await this.runMutation({ type: "timeout" });
        } catch (error) {
            console.error("Failed to handle timeout:", error);
        }
    }

    async submitGuess(guess: string): Promise<void> {
        await this.runMutation({ type: "guess", guess });
    }

    async skipAnswer(): Promise<void> {
        await this.runMutation({ type: "skip" });
    }

    async goNextRound(): Promise<void> {
        await this.runMutation({ type: "advance" });
    }

    private async recoverState(): Promise<GameState | null> {
        if (!this.session?.id) return null;

        try {
            const sessionId = this.session.id;
            const state = await this.execute(
                () => this.request("game.state", { sessionId }, () => resumeGameAction(sessionId)),
                "recoverState",
                true,
                false,
            );
            this.updateState(state);
            return state;
        } catch (error) {
            console.error("Failed to recover state:", error);
            return null;
        }
    }

    /** Holds solo round advancement until the next round's media is ready, so the server clock starts with the media cached. */
    private waitMedia(url: string | undefined): Promise<boolean> {
        if (!url) return Promise.resolve(true);

        const started = this.preloadedMedia === url ? this.nextMediaPromise : null;
        const promise = started ?? preloadDailyMedia([url], this.gameMode === GameMode.Audio);
        if (!started) {
            this.preloadedMedia = url;
            this.nextMediaPromise = promise;
            void promise.catch(() => {});
        }

        return new Promise<boolean>((resolve) => {
            let settled = false;
            const settle = (ready: boolean) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                // A failed or timed-out wait drops the promise and cancels the stalled loader, so Retry starts a fresh load.
                if (!ready) {
                    if (this.nextMediaPromise === promise) this.nextMediaPromise = null;
                    cancelPreload(url);
                }
                resolve(ready);
            };
            const timeout = setTimeout(() => settle(false), 15_000);
            promise.then(
                () => settle(true),
                () => settle(false),
            );
        });
    }

    private preloadNextMedia(state: GameState): void {
        if (!state.nextMedia || state.nextMedia === this.preloadedMedia) return;
        this.preloadedMedia = state.nextMedia;
        this.nextMediaPromise = preloadDailyMedia([state.nextMedia], this.gameMode === GameMode.Audio);
        void this.nextMediaPromise.catch(() => {});
    }

    private updateState(state: GameState): void {
        if (!this.session) return;
        state = this.withDailyMedia(state);
        this.session.state = state;
        this.preloadNextMedia(state);
        this.events.onStateUpdate(state);

        if (state.gameStatus === "finished") {
            this.stopTimer();
            this.session.isActive = false;
            this.clearStoredSessionId();
        } else {
            this.persistSessionId(state.sessionId);
        }
    }

    endGame(): Promise<number | null> {
        if (this.endGamePromise) return this.endGamePromise;
        if (!this.session?.isActive) return Promise.resolve(this.session?.state.pp ?? null);
        this.session.isActive = false;
        this.endGamePromise = this.finishGame().finally(() => {
            this.endGamePromise = null;
        });
        return this.endGamePromise;
    }

    private async finishGame(): Promise<number | null> {
        await this.mutationPromise?.catch(() => undefined);
        if (!this.session?.id) return null;

        const session = this.session;
        this.stopTimer();
        session.isActive = false;

        try {
            const pp = await this.execute(
                () => this.request("game.end", { sessionId: session.id }, () => endGameAction(session.id)),
                "endGame",
            );
            this.updateState({ ...session.state, pp: pp ?? session.state.pp, gameStatus: "finished" });
            this.cleanup();
            return pp;
        } catch (error) {
            session.isActive = session.state.gameStatus === "active";
            this.persistSessionId(session.id);
            if (session.isActive && !session.state.currentBeatmap.revealed) this.startTimer();
            throw error;
        }
    }

    dispose(): void {
        this.cleanup();
    }

    async getSuggestions(query: string): Promise<string[]> {
        if (!this.session?.isActive || this.session.state.currentBeatmap.revealed) return [];

        try {
            return await this.request("game.suggestions", { query, gameMode: this.gameMode }, () =>
                getSuggestionsAction(query, this.gameMode),
            );
        } catch (error) {
            console.error("Failed to get suggestions:", error);
            return [];
        }
    }

    private cleanup(): void {
        this.abandon();
        if (typeof window !== "undefined") {
            window.removeEventListener("pagehide", this.handlePageHide);
            window.removeEventListener("pageshow", this.handlePageShow);
        }
    }

    private abandon(): void {
        this.disposed = true;
        this.stopTimer();
        if (this.session) this.session.isActive = false;
        this.session = null;
        this.clearStoredSessionId();
    }
}
