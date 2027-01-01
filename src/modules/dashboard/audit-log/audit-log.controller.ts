import type express from "express";
import { RequireAuth } from "@/core/http/decorators/require-auth";
import { Throttle } from "@/core/http/decorators/throttle";
import { validate } from "@/core/security/validate";
import { AccountRole } from "@/database/types";
import type { WithPagination } from "@/types/pagination.type";
import { AuditLogFindOneParamsSchema, AuditLogListQuerySchema } from "./audit-log.schema";
import { dashboardAuditLogService, type DashboardAuditLogService } from "./audit-log.service";
import type { AuditLogDetailDto, AuditLogSummaryDto } from "./audit-log.types";

export class DashboardAuditLogController {
	constructor(private readonly service: DashboardAuditLogService = dashboardAuditLogService) {}

	@RequireAuth({ roles: [AccountRole.ADMIN] })
	@Throttle({ limit: 30, windowMs: 1000, identifier: "dashboard.auditLog.list" })
	async list(
		req: express.Request,
		res: express.Response<{
			data: AuditLogSummaryDto[];
			pagination: Omit<WithPagination<AuditLogSummaryDto>, "data">;
		}>,
	) {
		const query = validate(AuditLogListQuerySchema, req.query);
		const result = await this.service.list({
			query,
			account: req.account!,
		});

		const { data, ...pagination } = result;
		res.setHeader("Cache-Control", "no-store");
		res.json({ data, pagination });
	}

	@RequireAuth({ roles: [AccountRole.ADMIN] })
	@Throttle({ limit: 30, windowMs: 1000, identifier: "dashboard.auditLog.findOne" })
	async findOne(req: express.Request, res: express.Response<AuditLogDetailDto>) {
		const { id } = validate(AuditLogFindOneParamsSchema, req.params);
		const detail = await this.service.findOne({
			id,
			account: req.account!,
		});

		res.setHeader("Cache-Control", "no-store");
		res.json(detail);
	}
}

export const dashboardAuditLogController = new DashboardAuditLogController();
