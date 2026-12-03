import type { MultiplayerLobby } from "@/lib/multiplayer/multiplayer";
import MultiplayerChat from "./MultiplayerChat";
import MultiplayerStandings from "./MultiplayerStandings";

/** The lobby's standings and chat beside a multiplayer round. */
export default function LobbySidebar({
    lobby,
    presenceUserIds,
    currentUserId,
    currentRound,
    sendMessage,
    className = "",
}: {
    lobby: MultiplayerLobby;
    presenceUserIds: Set<number> | null;
    currentUserId: number | null;
    currentRound: number | undefined;
    sendMessage(message: string): boolean;
    className?: string;
}) {
    return (
        <aside className={`min-w-0 space-y-5 ${className}`}>
            <MultiplayerStandings
                lobby={lobby}
                presenceUserIds={presenceUserIds}
                currentUserId={currentUserId}
                currentRound={currentRound}
            />
            <MultiplayerChat lobby={lobby} sendMessage={sendMessage} />
        </aside>
    );
}
