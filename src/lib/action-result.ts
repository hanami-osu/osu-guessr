import { UserFacingError, type UserFacingErrorCode } from "./errors";

/** "internal" marks a failure the server did not expect, whose details stay on the server. */
export type ActionErrorCode = UserFacingErrorCode | "internal";

/**
 * What a server action returns when it can fail in an expected way. Production builds strip the message from errors
 * thrown across the server action boundary, so expected failures travel as values instead.
 */
export type ActionResult<T> = { ok: true; value: T } | { ok: false; message: string; code: ActionErrorCode };

/** A failed action or multiplayer request on the client, with the server's message and a code to branch on. */
export class ActionError extends Error {
    constructor(
        message: string,
        readonly code: ActionErrorCode,
    ) {
        super(message);
        this.name = "ActionError";
    }
}

export async function unwrap<T>(result: ActionResult<T> | Promise<ActionResult<T>>): Promise<T> {
    const settled = await result;
    if (settled.ok) return settled.value;
    throw new ActionError(settled.message, settled.code);
}

export function hasErrorCode(error: unknown, code: ActionErrorCode): boolean {
    return error instanceof ActionError && error.code === code;
}

/** The server's message for an expected failure, or null for anything else, such as a dropped connection. */
export function serverMessage(error: unknown): string | null {
    return error instanceof ActionError && error.code !== "internal" ? error.message : null;
}

/** The server's message for expected failures; `fallback` for anything else, such as a dropped connection. */
export function errorMessage(error: unknown, fallback: string): string {
    return serverMessage(error) ?? fallback;
}

/** Retrying cannot change the server's answer to a rejected request, but may get past a busy lock or a network blip. */
export function isRetryable(error: unknown): boolean {
    return !(error instanceof ActionError) || error.code === "busy" || error.code === "internal";
}

/** Runs a server action's body, returning expected failures as values so their messages reach the client. */
export async function actionResult<T>(run: () => Promise<T>): Promise<ActionResult<T>> {
    try {
        return { ok: true, value: await run() };
    } catch (error) {
        if (error instanceof UserFacingError) return { ok: false, message: error.message, code: error.code };
        throw error;
    }
}
