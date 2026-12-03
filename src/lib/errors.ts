export type UserFacingErrorCode =
    "rejected" | "unauthorized" | "locked" | "busy" | "session_expired" | "daily_already_played" | "daily_exists";

/** An expected failure whose message is safe to show to the player. Callers branch on `code`, never on the message. */
export class UserFacingError extends Error {
    constructor(
        message: string,
        readonly code: UserFacingErrorCode = "rejected",
    ) {
        super(message);
        this.name = "UserFacingError";
    }
}
