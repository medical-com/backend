import type { Knex } from "knex";
import { auditService } from "@/core/services/audit.service";
import { AppError } from "@/core/errors/app-error";
import { isBefore } from "@/core/utils/date";
import db from "@/database";
import { appointmentRepository } from "@/database/repositories";
import { AppointmentStatus, AuditAction, AuditEntityType } from "@/database/types";
import type { Account, AppointmentMedicalRecord } from "@/database/types";
import type { WithPagination } from "@/types/pagination.type";
import { appointmentAccessService } from "./appointment-access.service";
import type {
	CreateMedicalRecordInput,
	FindMedicalRecordInput,
	ListMedicalRecordsInput,
	UpdateMedicalRecordInput,
} from "../types/appointment.service.types";

class AppointmentMedicalRecordService {
	async create(data: CreateMedicalRecordInput): Promise<AppointmentMedicalRecord> {
		return db.transaction(async (trx) => {
			const appointment = await appointmentRepository.findByIdForUpdate({ id: data.appointmentId }, trx);

			if (!appointment) throw new AppError("Appointment not found", 404);

			await appointmentAccessService.ensureDoctorAccess(appointment.doctor_id, data.account, trx);

			const existing = await appointmentRepository.findMedicalRecordByAppointmentId(
				{ appointmentId: data.appointmentId },
				trx,
			);

			if (existing) throw new AppError("Medical record already exists for this appointment", 409);

			if (isBefore(new Date(), appointment.start_at))
				throw new AppError("Cannot create medical record for an appointment that has not started", 409);

			const allowedStatuses = [AppointmentStatus.CONFIRMED, AppointmentStatus.COMPLETED];

			if (!allowedStatuses.includes(appointment.status))
				throw new AppError("Medical records require a confirmed or completed appointment", 409);

			const record = await appointmentRepository.insertMedicalRecord(
				{
					appointment_id: data.appointmentId,
					diagnosis: data.diagnosis,
					prescription: data.prescription,
				},
				trx,
			);

			await auditService.recordForAccount(
				data.account,
				{
					action: AuditAction.MEDICAL_RECORD_CREATED,
					entityType: AuditEntityType.MEDICAL_RECORD,
					entityId: record.id,
					metadata: {
						appointmentId: record.appointment_id,
					},
				},
				trx,
			);

			return record;
		});
	}

	async update(data: UpdateMedicalRecordInput): Promise<AppointmentMedicalRecord> {
		return db.transaction(async (trx) => {
			const record = await appointmentRepository.findMedicalRecordByIdForUpdate({ id: data.id }, trx);
			if (!record) throw new AppError("Medical record not found", 404);

			await appointmentAccessService.ensureAppointmentAccess(record.appointment_id, data.account, trx);

			const update: Partial<Pick<AppointmentMedicalRecord, "diagnosis" | "prescription">> = {};
			if (data.diagnosis !== undefined) update.diagnosis = data.diagnosis;
			if (data.prescription !== undefined) update.prescription = data.prescription;

			const updatedRecord = await appointmentRepository.updateMedicalRecord({ id: record.id, update }, trx);

			const changedFields: string[] = [];
			if (record.diagnosis !== updatedRecord.diagnosis) changedFields.push("diagnosis");
			if (record.prescription !== updatedRecord.prescription) changedFields.push("prescription");

			if (changedFields.length > 0) {
				await auditService.recordForAccount(
					data.account,
					{
						action: AuditAction.MEDICAL_RECORD_UPDATED,
						entityType: AuditEntityType.MEDICAL_RECORD,
						entityId: record.id,
						metadata: { appointmentId: record.appointment_id, changedFields },
					},
					trx,
				);
			}

			return updatedRecord;
		});
	}

	async findOne(data: FindMedicalRecordInput): Promise<AppointmentMedicalRecord | null> {
		await appointmentAccessService.ensureAppointmentAccess(data.appointmentId, data.account);

		const record = await appointmentRepository.findMedicalRecordByAppointmentId({
			appointmentId: data.appointmentId,
		});

		if (record) await this.recordViewed(data.account, record);

		return record ?? null;
	}

	async list(data: ListMedicalRecordsInput): Promise<WithPagination<AppointmentMedicalRecord>> {
		const doctorId = await appointmentAccessService.resolveDoctorId(data.account);

		return db.transaction(async (trx) => {
			const result = await appointmentRepository.listMedicalRecords(
				{
					doctorId,
					page: data.page,
					limit: data.limit,
				},
				trx,
			);

			await auditService.recordManyForAccount(
				data.account,
				result.data.map((record) => ({
					action: AuditAction.MEDICAL_RECORD_VIEWED,
					entityType: AuditEntityType.MEDICAL_RECORD,
					entityId: record.id,
					metadata: {
						appointmentId: record.appointment_id,
						source: "list",
					},
				})),
				trx,
			);

			return result;
		});
	}

	private async recordViewed(
		account: Account,
		record: AppointmentMedicalRecord,
		trx?: Knex.Transaction,
		source?: "list",
	): Promise<void> {
		await auditService.recordForAccount(
			account,
			{
				action: AuditAction.MEDICAL_RECORD_VIEWED,
				entityType: AuditEntityType.MEDICAL_RECORD,
				entityId: record.id,
				metadata: {
					appointmentId: record.appointment_id,
					...(source ? { source } : {}),
				},
			},
			trx,
		);
	}
}

export const appointmentMedicalRecordService = new AppointmentMedicalRecordService();
