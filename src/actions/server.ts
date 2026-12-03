import "server-only";

import { auth } from "@/lib/auth/auth";
import { Session } from "next-auth";
import { UserFacingError } from "@/lib/errors";
import { GUEST_USER_ID } from "@/lib/game/config";
import { requireGuestDailySessionAccess } from "@/lib/game/guest-daily-access";
import { isLockedForUser } from "@/lib/infra/lockdown";

export type AuthenticatedSession = Session & { user: NonNullable<Session["user"]> };

export async function authenticatedAction<T>(action: (session: AuthenticatedSession) => Promise<T>): Promise<T> {
    return action(await getAuthSession());
}

export async function getAuthSession(): Promise<AuthenticatedSession> {
    const session = await auth();
    if (!session?.user?.banchoId) {
        throw new UserFacingError("Unauthorized", "unauthorized");
    }

    const locked = await isLockedForUser(session.user.banchoId);
    if (locked) {
        throw new UserFacingError("Service is in lockdown", "locked");
    }

    return { ...session, user: session.user };
}

/** The signed-in user's id, or the guest id when `allowGuest` lets a signed-out player through. */
export async function getActorId(allowGuest = false): Promise<number> {
    try {
        return (await getAuthSession()).user.banchoId;
    } catch (error) {
        if (allowGuest && error instanceof UserFacingError && error.code === "unauthorized") return GUEST_USER_ID;
        throw error;
    }
}

/** The signed-in user, or a guest whose browser holds the access cookie for this daily run. */
export async function getRunActorId(sessionId: string): Promise<number> {
    const userId = await getActorId(true);
    if (userId === GUEST_USER_ID) await requireGuestDailySessionAccess(sessionId);
    return userId;
}
