import { AuditAction, type AuditChanges, type AuditLog } from "@/database/types";
import type {
	AuditLogDetailDto,
	AuditLogSummaryDto,
	SanitizedAuditChanges,
	SanitizedAuditMetadata,
	SanitizedAuditValue,
	SanitizedPrimitive,
} from "./audit-log.types";

export const REDACTED_VALUE = "[REDACTED]";

const MEDICAL_RECORD_ACTIONS = new Set<AuditAction>([
	AuditAction.MEDICAL_RECORD_CREATED,
	AuditAction.MEDICAL_RECORD_UPDATED,
	AuditAction.MEDICAL_RECORD_VIEWED,
]);

/**
 * Explicit allowlist of change fields whose values may be surfaced in the
 * administrator audit log detail panel. Any other field is redacted by default.
 */
const ALLOWED_CHANGE_FIELDS = new Set<string>([
	"status",
	"start_at",
	"end_at",
	"role",
	"email_verified",
	"active",
	"duration_minutes",
	"price",
	"specialization",
	"name",
	"category",
]);

/**
 * Explicit allowlist of metadata keys that are safe to display to administrators.
 * Unknown or sensitive keys are omitted by default.
 */
const ALLOWED_METADATA_KEYS = new Set<string>([
	"source",
	"reason",
	"appointmentId",
	"changedFields",
	"count",
	"page",
	"limit",
	"filterKeys",
]);

/**
 * Explicit allowlist of safe nested keys inside allowed objects/arrays.
 */
const ALLOWED_NESTED_OBJECT_KEYS = new Set<string>(["status", "source", "reason", "appointmentId", "field", "code"]);

function toSanitizedPrimitive(value: unknown): SanitizedPrimitive {
	if (value === null || value === undefined) return null;
	if (typeof value === "boolean" || typeof value === "number") {
		return Number.isFinite(value as number) || typeof value === "boolean" ? value : REDACTED_VALUE;
	}
	if (value instanceof Date) {
		return value.toISOString();
	}
	if (typeof value === "string") {
		return value;
	}
	return REDACTED_VALUE;
}

function sanitizeAllowedValue(value: unknown, depth = 0): SanitizedAuditValue {
	if (value === null || value === undefined) return null;
	if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value instanceof Date) {
		return toSanitizedPrimitive(value);
	}

	if (depth >= 1) {
		return REDACTED_VALUE;
	}

	if (Array.isArray(value)) {
		return value.slice(0, 25).map((item) => toSanitizedPrimitive(item));
	}

	if (typeof value === "object") {
		const sanitizedObj: Record<string, SanitizedPrimitive | SanitizedPrimitive[]> = {};
		for (const [key, nestedVal] of Object.entries(value as Record<string, unknown>)) {
			if (!ALLOWED_NESTED_OBJECT_KEYS.has(key)) {
				continue;
			}
			if (Array.isArray(nestedVal)) {
				sanitizedObj[key] = nestedVal.slice(0, 25).map((item) => toSanitizedPrimitive(item));
			} else {
				sanitizedObj[key] = toSanitizedPrimitive(nestedVal);
			}
		}
		return Object.keys(sanitizedObj).length > 0 ? sanitizedObj : REDACTED_VALUE;
	}

	return REDACTED_VALUE;
}

export function sanitizeAuditChanges(action: AuditAction, changes: AuditChanges | null): SanitizedAuditChanges | null {
	if (!changes || typeof changes !== "object" || Array.isArray(changes)) {
		return null;
	}

	// Never expose clinical/medical record field diffs
	if (MEDICAL_RECORD_ACTIONS.has(action)) {
		return null;
	}

	const entries = Object.entries(changes);
	if (entries.length === 0) return null;

	const sanitized: SanitizedAuditChanges = {};
	for (const [field, diff] of entries) {
		if (!diff || typeof diff !== "object") {
			sanitized[field] = { old: REDACTED_VALUE, new: REDACTED_VALUE };
			continue;
		}

		if (ALLOWED_CHANGE_FIELDS.has(field)) {
			sanitized[field] = {
				old: sanitizeAllowedValue(diff.old),
				new: sanitizeAllowedValue(diff.new),
			};
		} else {
			sanitized[field] = {
				old: REDACTED_VALUE,
				new: REDACTED_VALUE,
			};
		}
	}

	return sanitized;
}

export function sanitizeAuditMetadata(metadata: Record<string, unknown> | null): SanitizedAuditMetadata | null {
	if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
		return null;
	}

	const sanitized: SanitizedAuditMetadata = {};
	for (const [key, value] of Object.entries(metadata)) {
		if (!ALLOWED_METADATA_KEYS.has(key)) {
			continue;
		}
		sanitized[key] = sanitizeAllowedValue(value);
	}

	return Object.keys(sanitized).length > 0 ? sanitized : null;
}

export function toAuditLogSummaryDto(log: AuditLog): AuditLogSummaryDto {
	return {
		id: log.id,
		createdAt: log.created_at instanceof Date ? log.created_at.toISOString() : String(log.created_at),
		action: log.action,
		outcome: log.outcome,
		actorId: log.actor_id,
		actorType: log.actor_type,
		actorRole: log.actor_role,
		entityType: log.entity_type,
		entityId: log.entity_id,
	};
}

export function toAuditLogDetailDto(log: AuditLog): AuditLogDetailDto {
	return {
		...toAuditLogSummaryDto(log),
		changes: sanitizeAuditChanges(log.action, log.changes),
		metadata: sanitizeAuditMetadata(log.metadata),
		ipAddress: log.ip_address,
		userAgent: log.user_agent,
		requestId: log.request_id,
	};
}
