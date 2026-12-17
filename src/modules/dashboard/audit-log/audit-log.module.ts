import express from "express";
import type DashboardModule from "../dashboard.module";
import type { TypedRouter } from "@/types/api-paths.type";
import { dashboardAuditLogController as controller } from "./audit-log.controller";
import type { DashboardAuditLogPaths } from "./audit-log.types";

const router = express.Router() as TypedRouter<DashboardAuditLogPaths>;

export default class DashboardAuditLogModule {
	constructor(readonly modules: DashboardModule) {
		router.get("/dashboard/audit-logs", async (req, res) => await controller.list(req, res));
		router.get("/dashboard/audit-logs/:id", async (req, res) => await controller.findOne(req, res));

		this.modules.useRouter(router);
	}
}
