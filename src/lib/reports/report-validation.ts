import { z } from "zod";

const reportTypeSchema = z.enum(["incorrect_title", "inappropriate_content", "wrong_audio", "wrong_background", "other"]);
const reportStatusSchema = z.enum(["pending", "investigating", "resolved", "rejected"]);

export const reportSchema = z.object({
    mapsetId: z.number().int().positive(),
    reportType: reportTypeSchema,
    description: z.string().trim().min(10).max(1000),
});

export const reportStatusUpdateSchema = z.object({
    reportId: z.number().int().positive(),
    status: reportStatusSchema,
});

export type ReportType = z.infer<typeof reportTypeSchema>;
export type ReportStatus = z.infer<typeof reportStatusSchema>;

export interface Report {
    id: number;
    user_id: number;
    mapset_id: number;
    report_type: ReportType;
    description: string | null;
    status: ReportStatus;
    created_at: Date;
    updated_at: Date;
}
