"use server";

import { z } from "zod";
import { prisma } from "@/lib/database/prisma";
import { isUniqueConstraintError } from "@/lib/database/errors";
import { requireAdmin } from "@/actions/require-admin";
import { actionResult, type ActionResult } from "@/lib/action-result";
import { UserFacingError } from "@/lib/errors";

export interface UserBadge {
    user_id: number;
    username: string;
    badge_name: string;
    color: string;
    assigned_at: Date;
}

const badgeSchema = z.object({
    name: z.string().min(1),
    color: z.string().regex(/^#[0-9A-F]{6}$/i, "Must be a valid hex color"),
});

function capitalizeWords(str: string): string {
    return str
        .split(" ")
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
        .join(" ");
}

export async function getBadges() {
    await requireAdmin();
    const badges = await prisma.badge.findMany({ orderBy: { name: "asc" } });
    return badges.map(({ createdAt, ...badge }) => ({ ...badge, created_at: createdAt }));
}

export async function addBadge(name: string, color: string): Promise<ActionResult<string>> {
    return actionResult(async () => {
        await requireAdmin();
        const parsed = badgeSchema.safeParse({ name, color });
        if (!parsed.success) throw new UserFacingError(parsed.error.issues.map((issue) => issue.message).join(", "));
        const formattedName = capitalizeWords(parsed.data.name);

        try {
            await prisma.badge.create({ data: { name: formattedName, color: parsed.data.color } });
        } catch (error) {
            if (isUniqueConstraintError(error)) throw new UserFacingError(`A badge named "${formattedName}" already exists`);
            throw error;
        }
        return `Added badge "${formattedName}" with color ${parsed.data.color}`;
    });
}

export async function removeBadge(name: string) {
    await requireAdmin();
    const formattedName = capitalizeWords(name);
    await prisma.badge.deleteMany({ where: { name: formattedName } });
    return `Removed badge "${formattedName}"`;
}

export async function assignBadgeToUser(userId: number, badgeName: string): Promise<ActionResult<string>> {
    return actionResult(async () => {
        await requireAdmin();
        const formattedName = capitalizeWords(badgeName);

        try {
            await prisma.userBadge.create({ data: { userId, badgeName: formattedName } });
        } catch (error) {
            if (isUniqueConstraintError(error)) throw new UserFacingError(`User ${userId} already has the "${formattedName}" badge`);
            throw error;
        }
        return `Assigned badge "${formattedName}" to user ${userId}`;
    });
}

export async function removeBadgeFromUser(userId: number, badgeName: string) {
    await requireAdmin();
    const formattedName = capitalizeWords(badgeName);
    await prisma.userBadge.deleteMany({ where: { userId, badgeName: formattedName } });
    return `Removed badge "${formattedName}" from user ${userId}`;
}

export async function listBadges(): Promise<UserBadge[]> {
    await requireAdmin();
    const badges = await prisma.badge.findMany({ select: { name: true, color: true } });
    const assignments = await Promise.all(
        badges.map(async (badge) => ({
            badge,
            users: await prisma.userBadge.findMany({ where: { badgeName: badge.name }, select: { userId: true, assignedAt: true } }),
        })),
    );
    const userIds = [...new Set(assignments.flatMap(({ users }) => users.map(({ userId }) => userId)))];
    const users = await prisma.user.findMany({ where: { banchoId: { in: userIds } }, select: { banchoId: true, username: true } });
    const usernames = new Map(users.map(({ banchoId, username }) => [banchoId, username]));
    const results = assignments.flatMap(({ badge, users }) =>
        users.flatMap(({ userId, assignedAt }) => {
            const username = usernames.get(userId);
            return username === undefined
                ? []
                : [{ user_id: userId, username, badge_name: badge.name, color: badge.color, assigned_at: assignedAt }];
        }),
    );
    return results.sort((a, b) => b.assigned_at.getTime() - a.assigned_at.getTime());
}
