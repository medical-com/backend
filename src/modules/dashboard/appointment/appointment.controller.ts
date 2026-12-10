import type express from "express";

import { RequireAuth } from "@/core/http/decorators/require-auth";
import { Throttle } from "@/core/http/decorators/throttle";
import { validate } from "@/core/security/validate";
import { AccountRole } from "@/database/types/accounts.types";
import {
	DashboardAppointmentSchema,
	DashboardAppointmentFindOneQuerySchema,
	DashboardAppointmentListQuerySchema,
	type DashboardAppointmentFindOneResponse,
	type DashboardAppointmentListResponse,
	DashboardAppointmentListAvailableDatesQuerySchema,
	type DashboardAppointmentListAvailableDatesResponse,
	DashboardAppointmentUpdateStatusSchema,
	type DashboardAppointmentUpdateStatusResponse,
	DashboardAppointmentMedicalRecordCreateSchema,
	DashboardAppointmentMedicalRecordUpdateSchema,
	DashboardAppointmentMedicalRecordFindOneQuerySchema,
	type DashboardAppointmentMedicalRecordResponse,
	DashboardAppointmentMedicalRecordListQuerySchema,
	type DashboardAppointmentMedicalRecordListResponse,
} from "./types/appointment.schema";
import { dashboardAppointmentService as service } from "./services/appointment.service";
import { appointmentAvailabilityService as availabilityService } from "./services/appointment-availability.service";
import { appointmentMedicalRecordService as medicalRecordService } from "./services/appointment-medical-record.service";

class DashboardAppointmentController {
	@RequireAuth({ roles: [AccountRole.ADMIN, AccountRole.RECEPTIONIST, AccountRole.DOCTOR] })
	@Throttle({ limit: 30, windowMs: 1000, identifier: "dashboard.appointment.listAvailableDates" })
	async listAvailableDates(
		req: express.Request,
		res: express.Response<DashboardAppointmentListAvailableDatesResponse>,
	) {
		const data = validate(DashboardAppointmentListAvailableDatesQuerySchema, req.query);
		const dates = await availabilityService.listAvailableDates(data);
		res.json({ data: dates });
	}

	@RequireAuth({ roles: [AccountRole.ADMIN, AccountRole.RECEPTIONIST] })
	@Throttle({ limit: 30, windowMs: 1000, identifier: "dashboard.appointment.create" })
	async create(req: express.Request, res: express.Response) {
		const data = validate(DashboardAppointmentSchema, req.body);
		const appointment = await service.create({ ...data, account: req.account! });
		res.status(201).json({ data: appointment });
	}

	@RequireAuth({ roles: [AccountRole.ADMIN, AccountRole.RECEPTIONIST, AccountRole.DOCTOR] })
	@Throttle({ limit: 30, windowMs: 1000, identifier: "dashboard.appointment.list" })
	async list(req: express.Request, res: express.Response<DashboardAppointmentListResponse>) {
		const { page, limit, ...filters } = validate(DashboardAppointmentListQuerySchema, req.query);
		const result = await service.list({ account: req.account!, filters, page, limit });
		const { data: appointments, ...pagination } = result;
		res.json({ data: appointments, pagination });
	}

	@RequireAuth({ roles: [AccountRole.ADMIN, AccountRole.RECEPTIONIST, AccountRole.DOCTOR] })
	@Throttle({ limit: 30, windowMs: 1000, identifier: "dashboard.appointment.findOne" })
	async findOne(req: express.Request, res: express.Response<DashboardAppointmentFindOneResponse>) {
		const { id } = validate(DashboardAppointmentFindOneQuerySchema, req.query);
		res.json(await service.findOne({ id, account: req.account! }));
	}

	@RequireAuth({ roles: [AccountRole.ADMIN, AccountRole.RECEPTIONIST, AccountRole.DOCTOR] })
	@Throttle({ limit: 30, windowMs: 1000, identifier: "dashboard.appointment.updateStatus" })
	async updateStatus(req: express.Request, res: express.Response<DashboardAppointmentUpdateStatusResponse>) {
		const { id, status } = validate(DashboardAppointmentUpdateStatusSchema, req.body);
		const appointment = await service.updateStatus({ id, status, account: req.account! });
		return res.json({ status: appointment.status });
	}

	@RequireAuth({ roles: [AccountRole.ADMIN, AccountRole.DOCTOR] })
	@Throttle({ limit: 30, windowMs: 1000, identifier: "dashboard.appointment.createMedicalRecord" })
	async createMedicalRecord(req: express.Request, res: express.Response<DashboardAppointmentMedicalRecordResponse>) {
		const data = validate(DashboardAppointmentMedicalRecordCreateSchema, req.body);
		res.status(201).json(await medicalRecordService.create({ ...data, account: req.account! }));
	}

	@RequireAuth({ roles: [AccountRole.ADMIN, AccountRole.DOCTOR] })
	@Throttle({ limit: 30, windowMs: 1000, identifier: "dashboard.appointment.updateMedicalRecord" })
	async updateMedicalRecord(req: express.Request, res: express.Response<DashboardAppointmentMedicalRecordResponse>) {
		const data = validate(DashboardAppointmentMedicalRecordUpdateSchema, req.body);
		res.json(await medicalRecordService.update({ ...data, account: req.account! }));
	}

	@RequireAuth({ roles: [AccountRole.ADMIN, AccountRole.DOCTOR] })
	@Throttle({ limit: 30, windowMs: 1000, identifier: "dashboard.appointment.findOneMedicalRecord" })
	async findOneMedicalRecord(req: express.Request, res: express.Response<DashboardAppointmentMedicalRecordResponse>) {
		const data = validate(DashboardAppointmentMedicalRecordFindOneQuerySchema, req.query);
		res.json(await medicalRecordService.findOne({ ...data, account: req.account! }));
	}

	@RequireAuth({ roles: [AccountRole.ADMIN, AccountRole.DOCTOR] })
	@Throttle({ limit: 30, windowMs: 1000, identifier: "dashboard.appointment.listMedicalRecords" })
	async listMedicalRecords(
		req: express.Request,
		res: express.Response<DashboardAppointmentMedicalRecordListResponse>,
	) {
		const data = validate(DashboardAppointmentMedicalRecordListQuerySchema, req.query);
		const result = await medicalRecordService.list({ ...data, account: req.account! });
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
}

export const dashboardAppointmentController = new DashboardAppointmentController();
