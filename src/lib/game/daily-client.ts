import type { GameMode } from "@/lib/game/config";

export interface GuestDailyAttempt {
    status: "started" | "completed";
    sessionId?: string;
}

export function shouldAutoClaimGuestDailyResult(sessionStatus: string, hasAuthenticatedUser: boolean, saveRequested: boolean): boolean {
    return sessionStatus === "authenticated" && hasAuthenticatedUser && saveRequested;
}

export function guestDailyKey(gameMode: GameMode, date = new Date()): string {
    const dateKey = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())).toISOString().slice(0, 10);
    return `osu-guessr:guest-daily:${dateKey}:${gameMode}`;
}

export function readGuestDailyAttempt(gameMode: GameMode): GuestDailyAttempt | null {
    try {
        const value = window.localStorage.getItem(guestDailyKey(gameMode));
        if (!value) return null;
        const attempt = JSON.parse(value) as GuestDailyAttempt;
        return attempt.status === "started" || attempt.status === "completed" ? attempt : null;
    } catch {
        return null;
    }
}

export function writeGuestDailyAttempt(gameMode: GameMode, attempt: GuestDailyAttempt): void {
    try {
        window.localStorage.setItem(guestDailyKey(gameMode), JSON.stringify(attempt));
    } catch (error) {
        console.warn("Could not save this browser's daily challenge status:", error);
    }
}

// Unreferenced media elements can be garbage collected mid-download, which cancels the fetch on slow links.
const preloadingMedia = new Set<HTMLImageElement | HTMLAudioElement>();
const pendingPreloads = new Map<string, Preload>();

interface Preload {
    /** Resolves when the download finishes and rejects when it fails. */
    promise: Promise<void>;
    /** Gives up on a stalled download so the next call for this URL starts a fresh request. */
    cancel: () => void;
}

/** Shares one in-flight download per URL so repeated preload calls reuse the same request. */
function preloadUrl(url: string, audio: boolean): Preload {
    const inFlight = pendingPreloads.get(url);
    if (inFlight) return inFlight;

    let media: HTMLImageElement | HTMLAudioElement;
    const detach = () => {
        media.onload = null;
        media.onerror = null;
        media.oncanplaythrough = null;
        preloadingMedia.delete(media);
    };
    const promise = new Promise<void>((resolve, reject) => {
        if (audio) {
            media = document.createElement("audio");
            preloadingMedia.add(media);
            media.preload = "auto";
            media.oncanplaythrough = () => {
                detach();
                resolve();
            };
            media.onerror = () => {
                detach();
                reject(new Error("Daily audio could not be loaded"));
            };
            media.src = url;
            media.load();
        } else {
            media = new Image();
            preloadingMedia.add(media);
            media.fetchPriority = "low";
            media.onload = () => {
                detach();
                resolve();
            };
            media.onerror = () => {
                detach();
                reject(new Error("Daily image could not be loaded"));
            };
            media.src = url;
        }
    });

    const entry: Preload = {
        promise,
        // A stalled download never fires its handlers; drop the element and the entry so a retry starts fresh.
        cancel: () => {
            detach();
            media.src = "";
            if (pendingPreloads.get(url) === entry) pendingPreloads.delete(url);
        },
    };
    pendingPreloads.set(url, entry);
    const forget = () => {
        if (pendingPreloads.get(url) === entry) pendingPreloads.delete(url);
    };
    void promise.then(forget, forget);
    return entry;
}

export async function preloadDailyMedia(urls: string[], audio: boolean): Promise<void> {
    await Promise.all(urls.map((url) => preloadUrl(url, audio).promise));
}

/** Gives up on a stalled preload so the next call for the same URL creates a new request. */
export function cancelPreload(url: string): void {
    pendingPreloads.get(url)?.cancel();
}
