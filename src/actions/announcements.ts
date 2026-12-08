"use server";

import { unstable_cache, updateTag } from "next/cache";
import { prisma } from "@/lib/database/prisma";
import { requireAdmin } from "./require-admin";

export interface Announcement {
    id: number;
    title: string;
    content: string;
    created_at: string;
}

const fetchAllAnnouncements = unstable_cache(
    async (): Promise<Announcement[]> => {
        const results = await prisma.announcement.findMany({ orderBy: { createdAt: "desc" } });
        return results.map(({ createdAt, ...announcement }) => ({ ...announcement, created_at: createdAt.toISOString() }));
    },
    ["announcements", "all"],
    { tags: ["announcements"], revalidate: 60 },
);

const fetchRecentAnnouncements = unstable_cache(
    async (limit: number): Promise<Announcement[]> => {
        const results = await prisma.announcement.findMany({ orderBy: { createdAt: "desc" }, take: limit });
        return results.map(({ createdAt, ...announcement }) => ({ ...announcement, created_at: createdAt.toISOString() }));
    },
    ["announcements", "recent"],
    { tags: ["announcements"], revalidate: 60 },
);

export async function listAnnouncements(): Promise<Announcement[]> {
    try {
        return await fetchAllAnnouncements();
    } catch (error) {
        console.error("Error listing announcements:", error);
        return [];
    }
}

export async function listRecentAnnouncements(limit: number = 6): Promise<Announcement[]> {
    try {
        if (limit < 0 || !Number.isSafeInteger(limit)) throw new Error("Invalid announcement limit");
        return await fetchRecentAnnouncements(limit);
    } catch (error) {
        console.error("Error listing recent announcements:", error);
        return [];
    }
}

export async function addAnnouncement(title: string, content: string): Promise<void> {
    try {
        await requireAdmin();
        await prisma.announcement.create({ data: { title, content } });
        updateTag("announcements");
    } catch (error) {
        console.error("Error adding announcement:", error);
        throw error;
    }
}

export async function removeAnnouncement(id: number): Promise<void> {
    try {
        await requireAdmin();
        await prisma.announcement.deleteMany({ where: { id } });
        updateTag("announcements");
    } catch (error) {
        console.error(`Error removing announcement ${id}:`, error);
        throw error;
    }
}
