import { AppError } from "@/core/errors/app-error";
import { auditService } from "@/core/services/audit.service";
import { getPaginationParams, withPagination } from "@/core/utils/pagination";
import { auditLogRepository } from "@/database/repositories";
import { AuditAction, AuditEntityType, type Account } from "@/database/types";
import type { WithPagination } from "@/types/pagination.type";
import { toAuditLogDetailDto, toAuditLogSummaryDto } from "./audit-log.mapper";
import type { AuditLogListQuery } from "./audit-log.schema";
import type { AuditActionCategory, AuditLogDetailDto, AuditLogSummaryDto } from "./audit-log.types";

const LIST_VIEW_DEDUP_WINDOW_MS = 30_000;

const CATEGORY_ACTIONS: Record<AuditActionCategory, AuditAction[]> = {
	auth: [
		AuditAction.LOGIN,
		AuditAction.LOGOUT,
		AuditAction.PASSWORD_RESET_REQUESTED,
		AuditAction.PASSWORD_RESET,
		AuditAction.EMAIL_VERIFIED,
	],
	appointment: [
		AuditAction.APPOINTMENT_CREATED,
		AuditAction.APPOINTMENT_RESCHEDULED,
		AuditAction.APPOINTMENT_STATUS_CHANGED,
		AuditAction.APPOINTMENT_CANCELLED,
		AuditAction.APPOINTMENT_VIEWED,
	],
	patient: [AuditAction.PATIENT_CREATED, AuditAction.PATIENT_UPDATED],
	doctor: [AuditAction.DOCTOR_CREATED, AuditAction.DOCTOR_UPDATED, AuditAction.DOCTOR_SCHEDULE_UPDATED],
	medical_record: [
		AuditAction.MEDICAL_RECORD_CREATED,
		AuditAction.MEDICAL_RECORD_UPDATED,
		AuditAction.MEDICAL_RECORD_VIEWED,
	],
	account: [AuditAction.ACCOUNT_CREATED, AuditAction.ACCOUNT_ROLE_CHANGED, AuditAction.ACCOUNT_STATUS_CHANGED],
	service: [AuditAction.SERVICE_CREATED, AuditAction.SERVICE_UPDATED, AuditAction.SERVICE_DELETED],
	audit_log: [AuditAction.AUDIT_LOG_LIST_VIEWED, AuditAction.AUDIT_LOG_DETAIL_VIEWED],
};

export interface DashboardAuditLogServiceDeps {
	auditLogRepo: Pick<typeof auditLogRepository, "list" | "findById">;
	auditRecorder: Pick<typeof auditService, "recordForAccount">;
}

export class DashboardAuditLogService {
	private readonly deps: DashboardAuditLogServiceDeps;
	private readonly recentListViews = new Map<string, number>();

	constructor(deps: Partial<DashboardAuditLogServiceDeps> = {}) {
		this.deps = {
			auditLogRepo: auditLogRepository,
			auditRecorder: auditService,
			...deps,
		};
	}

	async list(data: { query: AuditLogListQuery; account: Account }): Promise<WithPagination<AuditLogSummaryDto>> {
		const { query, account } = data;
		let actionsFilter: AuditAction[] | undefined;

		if (query.category) {
			const categoryActions = CATEGORY_ACTIONS[query.category];
			if (query.action && !categoryActions.includes(query.action)) {
				const pagination = getPaginationParams({ page: query.page, limit: query.limit }, 25, 100);
				await this.recordListViewed(account, query);
				return withPagination([], 0, pagination);
			}
			actionsFilter = query.action ? undefined : categoryActions;
		}

		const result = await this.deps.auditLogRepo.list({
			page: query.page,
			limit: query.limit,
			filters: {
				id: query.id,
				actorId: query.actorId,
				actorType: query.actorType,
				actorRole: query.actorRole,
				action: query.action,
				actions: actionsFilter,
				outcome: query.outcome,
				entityType: query.entityType,
				entityId: query.entityId,
				requestId: query.requestId,
				from: query.from,
				to: query.to,
			},
		});

		await this.recordListViewed(account, query);

		return {
			...result,
			data: result.data.map(toAuditLogSummaryDto),
		};
	}

	async findOne(data: { id: string; account: Account }): Promise<AuditLogDetailDto> {
		const log = await this.deps.auditLogRepo.findById({ id: data.id });
		if (!log) {
			throw new AppError("Audit log not found", 404);
		}

		await this.recordDetailViewed(data.account, log.id);

		return toAuditLogDetailDto(log);
	}

	private async recordListViewed(account: Account, query: AuditLogListQuery): Promise<void> {
		const activeFilterKeys = Object.entries(query)
			.filter(([key, value]) => key !== "page" && key !== "limit" && value !== undefined)
			.map(([key]) => key)
			.sort();

		const signature = `${account.id}:${query.page}:${query.limit}:${activeFilterKeys.join(",")}`;
		const now = Date.now();
		const lastRecorded = this.recentListViews.get(signature);

		if (lastRecorded !== undefined && now - lastRecorded < LIST_VIEW_DEDUP_WINDOW_MS) {
			return;
		}

		this.recentListViews.set(signature, now);
		if (this.recentListViews.size > 500) {
			for (const [key, timestamp] of this.recentListViews.entries()) {
				if (now - timestamp >= LIST_VIEW_DEDUP_WINDOW_MS) {
					this.recentListViews.delete(key);
				}
			}
		}

		try {
			await this.deps.auditRecorder.recordForAccount(account, {
				action: AuditAction.AUDIT_LOG_LIST_VIEWED,
				metadata: {
					page: query.page,
					limit: query.limit,
					...(activeFilterKeys.length > 0 ? { filterKeys: activeFilterKeys } : {}),
				},
			});
		} catch {
			console.error("Failed to record audit log list access");
		}
	}

	private async recordDetailViewed(account: Account, auditLogId: string): Promise<void> {
		try {
			await this.deps.auditRecorder.recordForAccount(account, {
				action: AuditAction.AUDIT_LOG_DETAIL_VIEWED,
				entityType: AuditEntityType.AUDIT_LOG,
				entityId: auditLogId,
			});
		} catch {
			console.error("Failed to record audit log detail access");
		}
	}
}

export const dashboardAuditLogService = new DashboardAuditLogService();
