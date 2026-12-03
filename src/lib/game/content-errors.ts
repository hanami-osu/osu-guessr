import { UserFacingError } from "@/lib/errors";

/** The pool has nothing left to show, which ends survival and death runs. */
export class NoGameContentError extends UserFacingError {
    constructor(message: string) {
        super(message);
        this.name = "NoGameContentError";
    }
}

export function isNoGameContentError(error: unknown): error is NoGameContentError {
    return error instanceof NoGameContentError;
}
