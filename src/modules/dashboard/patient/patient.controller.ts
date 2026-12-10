import type express from "express";

import { validate } from "@/core/security/validate";
import {
	DashboardPatientResponse,
	DashboardPatientSchema,
	DashboardPatientListQuerySchema,
	DashboardPatientListResponse,
	DashboardPatientUpdateSchema,
	DashboardPatientFindOneQuerySchema,
	DashboardPatientFindOneResponse,
} from "./types/patient.schema";
import { dashboardPatientService as service } from "./patient.service";
import { RequireAuth } from "@/core/http/decorators/require-auth";
import { Throttle } from "@/core/http/decorators/throttle";
import { AccountRole } from "@/database/types/accounts.types";

class DashboardPatientController {
	@RequireAuth({ roles: [AccountRole.ADMIN] })
	@Throttle({ limit: 10, windowMs: 1000, identifier: "dashboard.patient.findOne" })
	async findOne(req: express.Request, res: express.Response<DashboardPatientFindOneResponse>) {
		const { id } = validate(DashboardPatientFindOneQuerySchema, req.query);

		const patient = await service.findOne(id);
		res.json(patient);
	}

	@RequireAuth({ roles: [AccountRole.ADMIN] })
	@Throttle({ limit: 10, windowMs: 1000, identifier: "dashboard.patient.list" })
	async list(req: express.Request, res: express.Response<DashboardPatientListResponse>) {
		const { email, name, phoneNumber, pesel, page, limit } = validate(DashboardPatientListQuerySchema, req.query);

		const result = await service.list({ filters: { email, name, phoneNumber, pesel }, page, limit });
		res.json({
			data: result.data,
			pagination: {
				total: result.total,
				page: result.page,
				limit: result.limit,
				totalPages: result.totalPages,
				hasNextPage: result.hasNextPage,
			},
		});
	}

	@RequireAuth({ roles: [AccountRole.ADMIN] })
	@Throttle({ limit: 10, windowMs: 1000, identifier: "dashboard.patient.create" })
	async create(req: express.Request, res: express.Response<DashboardPatientResponse>) {
		const patient = await service.create(validate(DashboardPatientSchema, req.body));
		res.status(201).json(patient);
	}

	@RequireAuth({ roles: [AccountRole.ADMIN] })
	@Throttle({ limit: 10, windowMs: 1000, identifier: "dashboard.patient.update" })
	async update(req: express.Request, res: express.Response) {
		const { id, firstName, lastName, email, phoneNumber, dateOfBirth, pesel } = validate(
			DashboardPatientUpdateSchema,
			req.body,
		);

		const updatedPatient = await service.update({
			id,
			update: { firstName, lastName, email, phoneNumber, dateOfBirth, pesel },
		});
		res.json(updatedPatient);
	}
}
export const dashboardPatientController = new DashboardPatientController();
