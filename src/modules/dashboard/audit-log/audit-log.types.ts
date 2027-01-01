import type { AccountRole, AuditAction, AuditActorType, AuditEntityType, AuditOutcome } from "@/database/types";
import type { Flatten } from "@/types/api-paths.type";

export const paths = {
	list: "/dashboard/audit-logs",
	findOne: "/dashboard/audit-logs/:id",
} as const;

export type DashboardAuditLogPaths = Flatten<typeof paths>;

export type AuditActionCategory =
	| "auth"
	| "appointment"
	| "patient"
	| "doctor"
	| "medical_record"
	| "account"
	| "service"
	| "audit_log";

export type SanitizedPrimitive = string | number | boolean | null;

export type SanitizedAuditValue =
	| SanitizedPrimitive
	| SanitizedPrimitive[]
	| Record<string, SanitizedPrimitive | SanitizedPrimitive[]>;

export type SanitizedAuditChanges = Record<
	string,
	{
		old: SanitizedAuditValue;
		new: SanitizedAuditValue;
	}
>;

export type SanitizedAuditMetadata = Record<string, SanitizedAuditValue>;

export interface AuditLogSummaryDto {
	id: string;
	createdAt: string;

	action: AuditAction;
	outcome: AuditOutcome;

	actorId: string | null;
	actorType: AuditActorType;
	actorRole: AccountRole | null;

	entityType: AuditEntityType | null;
	entityId: string | null;
}

export interface AuditLogDetailDto extends AuditLogSummaryDto {
	changes: SanitizedAuditChanges | null;
	metadata: SanitizedAuditMetadata | null;

	ipAddress: string | null;
	userAgent: string | null;
	requestId: string | null;
}
