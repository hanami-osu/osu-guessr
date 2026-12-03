function hasPrismaCode(error: unknown, code: string): boolean {
    return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

/** Prisma's error for a write that would duplicate a unique key. */
export function isUniqueConstraintError(error: unknown): boolean {
    return hasPrismaCode(error, "P2002");
}

/** Prisma's error when a serializable transaction conflicts with a concurrent write. */
export function isWriteConflictError(error: unknown): boolean {
    return hasPrismaCode(error, "P2034");
}
