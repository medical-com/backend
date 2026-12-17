import { z } from "zod";
import { AccountRole, AuditAction, AuditActorType, AuditEntityType, AuditOutcome } from "@/database/types";
import type { AuditActionCategory } from "./audit-log.types";

const AUDIT_ACTION_CATEGORIES: readonly AuditActionCategory[] = [
	"auth",
	"appointment",
	"patient",
	"doctor",
	"medical_record",
	"account",
	"service",
	"audit_log",
] as const;

const dateOrIsoDateTimeSchema = z
	.string()
	.trim()
	.min(1)
	.refine(
		(value) => {
			if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
				return !Number.isNaN(Date.parse(`${value}T00:00:00.000Z`));
			}
			const parsed = z.iso.datetime({ offset: true }).safeParse(value);
			return parsed.success;
		},
		{ message: "Invalid date format; expected ISO 8601 date or datetime with timezone offset" },
	)
	.transform((value) => {
		if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
			return new Date(`${value}T00:00:00.000Z`);
		}
		return new Date(value);
	});

const dateOrIsoEndDateTimeSchema = z
	.string()
	.trim()
	.min(1)
	.refine(
		(value) => {
			if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
				return !Number.isNaN(Date.parse(`${value}T23:59:59.999Z`));
			}
			const parsed = z.iso.datetime({ offset: true }).safeParse(value);
			return parsed.success;
		},
		{ message: "Invalid date format; expected ISO 8601 date or datetime with timezone offset" },
	)
	.transform((value) => {
		if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
			return new Date(`${value}T23:59:59.999Z`);
		}
		return new Date(value);
	});

export const AuditLogListQuerySchema = z
	.strictObject({
		page: z.coerce.number().int().min(1).default(1),
		limit: z.coerce.number().int().min(1).max(100).default(25),

		id: z.uuid().optional(),
		actorId: z.uuid().optional(),
		actorType: z.enum(AuditActorType).optional(),
		actorRole: z.enum(AccountRole).optional(),

		action: z.enum(AuditAction).optional(),
		category: z.enum(AUDIT_ACTION_CATEGORIES as [AuditActionCategory, ...AuditActionCategory[]]).optional(),
		outcome: z.enum(AuditOutcome).optional(),

		entityType: z.enum(AuditEntityType).optional(),
		entityId: z.uuid().optional(),

		requestId: z.uuid().optional(),

		from: dateOrIsoDateTimeSchema.optional(),
		to: dateOrIsoEndDateTimeSchema.optional(),
	})
	.refine((data) => !(data.from && data.to && data.from > data.to), {
		message: "'from' date must not be after 'to' date",
		path: ["from"],
	});

export type AuditLogListQuery = z.infer<typeof AuditLogListQuerySchema>;

export const AuditLogFindOneParamsSchema = z.strictObject({
	id: z.uuid(),
});

export type AuditLogFindOneParams = z.infer<typeof AuditLogFindOneParamsSchema>;
