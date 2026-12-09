"use client";

import { FormEvent, Fragment, useCallback, useEffect, useState } from "react";
import { errorMessage, unwrap } from "@/lib/action-result";
import { Gamepad2, Plus, RefreshCw, Users } from "lucide-react";
import { useSession } from "next-auth/react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { createMultiplayerLobbyAction, listMultiplayerLobbiesAction } from "@/actions/multiplayer-server";
import { GameMode, MULTIPLAYER_VARIANTS, type MultiplayerVariant } from "@/lib/game/config";
import { GAME_MODES } from "@/app/games/config";
import { useTranslations } from "next-intl";
import type { MultiplayerLobbySummary } from "@/lib/multiplayer/multiplayer";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";

export default function MultiplayerBrowser({ initialLobbies = [] }: { initialLobbies?: MultiplayerLobbySummary[] }) {
    const { data: session } = useSession();
    const router = useRouter();
    const t = useTranslations();
    const loadFailed = t("multiplayer.errors.loadLobbies");
    const defaultName = t("multiplayer.browser.defaultName");
    const [lobbies, setLobbies] = useState<MultiplayerLobbySummary[]>(initialLobbies);
    const [name, setName] = useState("");
    const [maxPlayers, setMaxPlayers] = useState(8);
    const [isPrivate, setIsPrivate] = useState(false);
    const [gameMode, setGameMode] = useState<GameMode>(GameMode.Background);
    const [variant, setVariant] = useState<MultiplayerVariant>("classic");
    const [joinCode, setJoinCode] = useState("");
    const [isCreating, setIsCreating] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const refresh = useCallback(async () => {
        try {
            setLobbies(await listMultiplayerLobbiesAction());
        } catch {
            setError(loadFailed);
        }
    }, [loadFailed]);

    useEffect(() => {
        void refresh();
        let retry: number | undefined;
        let stopped = false;
        let socket: WebSocket | null = null;

        const connect = () => {
            const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
            socket = new WebSocket(`${protocol}//${window.location.host}/multiplayer-ws?mode=browser`);
            socket.addEventListener("message", (event) => {
                try {
                    if ((JSON.parse(event.data) as { type?: string }).type === "lobbies_changed") void refresh();
                } catch {
                    return;
                }
            });
            socket.addEventListener("close", () => {
                if (!stopped) retry = window.setTimeout(connect, 1000);
            });
        };

        connect();
        return () => {
            stopped = true;
            if (retry) window.clearTimeout(retry);
            socket?.close();
        };
    }, [refresh]);

    useEffect(() => {
        const username = session?.user?.name;
        if (username) setName((current) => current || defaultName.replace("{username}", username));
    }, [defaultName, session?.user?.name]);

    const createLobby = async (event: FormEvent) => {
        event.preventDefault();
        if (!session?.user?.banchoId) {
            router.push("/signin?callbackUrl=%2Fmultiplayer");
            return;
        }

        setIsCreating(true);
        setError(null);
        try {
            const code = await unwrap(createMultiplayerLobbyAction({ name, maxPlayers, private: isPrivate, gameMode, variant }));
            router.push(`/multiplayer/${code}`);
        } catch (cause) {
            setError(errorMessage(cause, t("multiplayer.errors.create")));
        } finally {
            setIsCreating(false);
        }
    };

    const joinLobby = (event: FormEvent) => {
        event.preventDefault();
        const code = joinCode.trim().toUpperCase();
        if (code) router.push(`/multiplayer/${code}`);
    };

    return (
        <div className="page-container py-8 md:py-10">
            <div className="mb-8 flex flex-col gap-2">
                <div className="flex items-center gap-2 text-sm font-semibold text-primary">
                    <Users className="size-4" />
                    {t("multiplayer.title")}
                </div>
                <h1 className="font-display text-3xl font-semibold tracking-tight">{t("multiplayer.browser.heading")}</h1>
            </div>

            <div className="grid gap-6 lg:grid-cols-[22rem_minmax(0,1fr)]">
                <div className="flex flex-col gap-5">
                    <form onSubmit={joinLobby} className="rounded-lg border border-border bg-card/60 p-5">
                        <div className="mb-3 text-sm font-semibold">{t("multiplayer.browser.joinByCode")}</div>
                        <div className="flex gap-2">
                            <Input
                                aria-label={t("multiplayer.browser.lobbyCode")}
                                value={joinCode}
                                onChange={(event) => setJoinCode(event.target.value.toUpperCase())}
                                maxLength={8}
                                placeholder="ABCD1234"
                                className="font-mono uppercase"
                            />
                            <Button type="submit" variant="outline" disabled={!joinCode.trim()}>
                                {t("multiplayer.browser.join")}
                            </Button>
                        </div>
                    </form>

                    <form onSubmit={(event) => void createLobby(event)} className="rounded-lg border border-border bg-card/60 p-5">
                        <div className="mb-4 flex items-center gap-2 text-sm font-semibold">
                            <Plus className="size-4 text-primary" />
                            {t("multiplayer.browser.createRoom")}
                        </div>
                        <div className="space-y-4">
                            <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">
                                {t("multiplayer.settings.name")}
                                <Input
                                    value={name}
                                    onChange={(event) => setName(event.target.value)}
                                    maxLength={40}
                                    placeholder={t("multiplayer.browser.namePlaceholder")}
                                    required
                                />
                            </label>
                            <div className="grid grid-cols-2 gap-3">
                                <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">
                                    {t("multiplayer.settings.maxPlayers")}
                                    <Input
                                        type="number"
                                        min={2}
                                        max={16}
                                        value={maxPlayers}
                                        onChange={(event) => setMaxPlayers(Number(event.target.value))}
                                        required
                                    />
                                </label>
                                <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">
                                    {t("multiplayer.settings.variant")}
                                    <Select value={variant} onValueChange={(value) => setVariant(value as MultiplayerVariant)}>
                                        <SelectTrigger>
                                            <SelectValue />
                                        </SelectTrigger>
                                        <SelectContent>
                                            {MULTIPLAYER_VARIANTS.map((value) => (
                                                <SelectItem key={value} value={value}>
                                                    {t(`multiplayer.variants.${value}`)}
                                                </SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                </label>
                            </div>
                            <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">
                                {t("multiplayer.settings.gameMode")}
                                <Select value={gameMode} onValueChange={(value) => setGameMode(value as GameMode)}>
                                    <SelectTrigger>
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        {GAME_MODES.map((mode) => (
                                            <SelectItem key={mode.id} value={mode.id}>
                                                {t(`game.preGame.title.${mode.id}`)}
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                            </label>
                            <div className="flex items-center justify-between gap-4 py-2.5">
                                <div>
                                    <div className="text-sm font-medium text-foreground">{t("multiplayer.settings.private")}</div>
                                    <div className="mt-0.5 text-xs text-muted-foreground">
                                        {t("multiplayer.browser.privateDescription")}
                                    </div>
                                </div>
                                <Switch checked={isPrivate} onCheckedChange={setIsPrivate} aria-label={t("multiplayer.settings.private")} />
                            </div>
                            <Button className="w-full" type="submit" disabled={isCreating || (Boolean(session?.user) && !name.trim())}>
                                {isCreating
                                    ? t("multiplayer.browser.creating")
                                    : session?.user
                                      ? t("multiplayer.browser.create")
                                      : t("multiplayer.browser.signInToCreate")}
                            </Button>
                        </div>
                    </form>
                </div>

                <section className="min-w-0">
                    <div className="mb-3 flex items-center justify-between gap-3">
                        <h2 className="flex items-center gap-2 text-sm font-semibold">
                            <Gamepad2 className="size-4 text-primary" />
                            {t("multiplayer.browser.activeLobbies")}
                        </h2>
                        <Button variant="ghost" size="sm" onClick={() => void refresh()}>
                            <RefreshCw className="size-4" />
                            {t("multiplayer.browser.refresh")}
                        </Button>
                    </div>

                    {error && (
                        <div className="mb-3 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
                            {error}
                        </div>
                    )}

                    {lobbies.length === 0 ? (
                        <div className="px-6 py-14 text-center text-sm text-muted-foreground">{t("multiplayer.browser.empty")}</div>
                    ) : (
                        <div className="space-y-3">
                            {lobbies.map((lobby) => {
                                const full = lobby.playerCount >= lobby.maxPlayers;
                                const joinable = lobby.status === "waiting" && !full;
                                return (
                                    <div
                                        key={lobby.code}
                                        className="flex flex-col gap-4 rounded-xl border border-border/40 bg-card p-4 sm:flex-row sm:items-center sm:justify-between"
                                    >
                                        <div className="min-w-0">
                                            <div className="flex flex-wrap items-center gap-2">
                                                <h3 className="truncate font-semibold">{lobby.name}</h3>
                                                <span
                                                    className={`rounded-full px-2 py-0.5 text-xs font-medium ${lobby.status === "waiting" ? "bg-primary/15 text-primary" : "bg-muted text-muted-foreground"}`}
                                                >
                                                    {t(`multiplayer.browser.status.${lobby.status}`)}
                                                </span>
                                            </div>
                                            <div className="mt-1 text-xs text-muted-foreground">
                                                {t(`game.preGame.title.${lobby.gameMode}`)} ·{" "}
                                                {t(`multiplayer.variants.${lobby.battleRoyale ? "battle_royale" : lobby.variant}`)} ·{" "}
                                                {(t.raw("multiplayer.browser.hostedBy") as string)
                                                    .split("{host}")
                                                    .map((part, index, parts) => (
                                                        <Fragment key={index}>
                                                            {part}
                                                            {index < parts.length - 1 && (
                                                                <Link
                                                                    href={`/user/${lobby.hostId}`}
                                                                    target="_blank"
                                                                    rel="noopener noreferrer"
                                                                    className="hover:text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
                                                                >
                                                                    {lobby.hostUsername}
                                                                </Link>
                                                            )}
                                                        </Fragment>
                                                    ))}
                                            </div>
                                            <div className="mt-2 font-mono text-xs text-muted-foreground">
                                                {t("multiplayer.playerCount", {
                                                    count: String(lobby.playerCount),
                                                    max: String(lobby.maxPlayers),
                                                })}{" "}
                                                · {lobby.code}
                                            </div>
                                        </div>
                                        <Button
                                            variant={joinable ? "default" : "outline"}
                                            disabled={!joinable}
                                            onClick={() => router.push(`/multiplayer/${lobby.code}`)}
                                        >
                                            {lobby.status !== "waiting"
                                                ? t(`multiplayer.browser.status.${lobby.status}`)
                                                : full
                                                  ? t("multiplayer.browser.full")
                                                  : t("multiplayer.browser.join")}
                                        </Button>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </section>
            </div>
        </div>
    );
}
