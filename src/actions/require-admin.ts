import "server-only";

import { UserFacingError } from "@/lib/errors";
import { getAuthSession } from "./server";

export async function requireAdmin() {
    const session = await getAuthSession();

    if (!session.user.isAdmin) {
        throw new UserFacingError("Forbidden");
    }

    return session;
}
