import type { Knex } from "knex";
import { auditService } from "@/core/services/audit.service";
import { AppError } from "@/core/errors/app-error";
import { calendarDate, plusMinutes, withTime } from "@/core/utils/date";
import { createPerson } from "@/core/services/person.service";
import db from "@/database";
import { appointmentRepository, patientRepository, serviceRepository } from "@/database/repositories";
import { AppointmentStatus, AuditAction, AuditEntityType } from "@/database/types";
import type { Appointment } from "@/database/types";
import type { ClientAppointment } from "@/types/client/appointment.type";
import type { WithPagination } from "@/types/pagination.type";
import type {
	CreateAppointmentInput,
	FindAppointmentInput,
	ListAppointmentsInput,
	UpdateAppointmentStatusInput,
} from "../types/appointment.service.types";
import { appointmentAccessService } from "./appointment-access.service";
import { appointmentAvailabilityService } from "./appointment-availability.service";
import { appointmentNotificationService } from "./appointment-notification.service";
import { appointmentStatusService } from "./appointment.status.service";

class DashboardAppointmentService {
	async create(data: CreateAppointmentInput): Promise<Appointment> {
		const service = await serviceRepository.findById({ id: data.serviceId });
		if (!service) throw new AppError("Service not found", 404);

		const startAt = withTime(data.date, data.time);
		const endAt = plusMinutes(startAt, service.duration);
		const availableDates = await appointmentAvailabilityService.listAvailableDates({
			serviceId: data.serviceId,
			doctorId: data.doctorId,
			from: data.date,
			to: data.date,
		});
		const dateKey = calendarDate(data.date);
		const availableDate = availableDates.find((item) => item.date === dateKey && item.slots.includes(data.time));
		if (!availableDate) throw new AppError("The selected time is no longer available", 409);

		const appointment = await db.transaction(async (trx) => {
			const doctorId = availableDate.doctor.id;
			await this.ensureTimeAvailable(doctorId, startAt, endAt, trx);

			const patientId = await this.resolvePatientId(data, trx);
			const appointment = await appointmentRepository.insert(
				{
					doctor_id: doctorId,
					patient_id: patientId,
					service_id: data.serviceId,
					start_at: startAt,
					end_at: endAt,
					status: AppointmentStatus.SCHEDULED,
					notes: data.notes || null,
				},
				trx,
			);

			await auditService.recordForAccount(
				data.account,
				{
					action: AuditAction.APPOINTMENT_CREATED,
					entityType: AuditEntityType.APPOINTMENT,
					entityId: appointment.id,
				},
				trx,
			);

			return appointment;
		});

		await appointmentNotificationService.onCreated(appointment, data.notification);

		return appointment;
	}

	async findOne(data: FindAppointmentInput): Promise<ClientAppointment> {
		const appointment = await appointmentRepository.findDetailedById({ id: data.id });
		if (!appointment) throw new AppError("Appointment not found", 404);

		await appointmentAccessService.ensureDoctorAccess(appointment.doctor.id, data.account);
		return appointment;
	}

	async list(data: ListAppointmentsInput): Promise<WithPagination<ClientAppointment>> {
		const doctorId = await appointmentAccessService.resolveDoctorId(data.account);

		return db.transaction(async (trx) => {
			const result = await appointmentRepository.listDetailed(
				{
					...data,
					filters: doctorId === undefined ? data.filters : { ...data.filters, doctorId },
				},
				trx,
			);

			await auditService.recordManyForAccount(
				data.account,
				result.data.map((appointment) => ({
					action: AuditAction.APPOINTMENT_VIEWED,
					entityType: AuditEntityType.APPOINTMENT,
					entityId: appointment.id,
					metadata: {
						source: "list",
					},
				})),
				trx,
			);

			return result;
		});
	}

	async updateStatus(data: UpdateAppointmentStatusInput): Promise<ClientAppointment> {
		const { appointment, updatedAppointment } = await db.transaction(async (trx) => {
			const appointment = await appointmentRepository.findByIdForUpdate({ id: data.id }, trx);

			if (!appointment) throw new AppError("Appointment not found", 404);

			await appointmentAccessService.ensureDoctorAccess(appointment.doctor_id, data.account, trx);

			appointmentStatusService.ensureTransition(appointment, data.status, data.account);

			if (appointment.status !== data.status) {
				if (data.status === AppointmentStatus.CANCELLED || data.status === AppointmentStatus.NO_SHOW) {
					const record = await appointmentRepository.findMedicalRecordByAppointmentId(
						{ appointmentId: appointment.id },
						trx,
					);

					if (record)
						throw new AppError(
							"Cannot cancel or mark an appointment as no-show when a medical record exists",
							409,
						);
				}

				await appointmentRepository.updateStatus(
					{
						id: data.id,
						status: data.status,
					},
					trx,
				);

				await auditService.recordForAccount(
					data.account,
					{
						action:
							data.status === AppointmentStatus.CANCELLED
								? AuditAction.APPOINTMENT_CANCELLED
								: AuditAction.APPOINTMENT_STATUS_CHANGED,
						entityType: AuditEntityType.APPOINTMENT,
						entityId: appointment.id,
						changes: {
							status: {
								old: appointment.status,
								new: data.status,
							},
						},
					},
					trx,
				);
			}

			const updatedAppointment = await appointmentRepository.findDetailedById({ id: data.id }, trx);

			if (!updatedAppointment) throw new AppError("Appointment not found after update", 404);

			return { appointment, updatedAppointment };
		});

		if (appointment.status !== updatedAppointment.status) {
			await appointmentNotificationService.onStatusChanged(appointment, updatedAppointment, data.status);
		}

		return updatedAppointment;
	}

	private async ensureTimeAvailable(doctorId: string, from: Date, to: Date, trx: Knex.Transaction): Promise<void> {
		const hasConflict = await appointmentRepository.hasConflictingAppointment({ doctorId, from, to }, trx);

		if (hasConflict) throw new AppError("The selected time is no longer available", 409);
	}

	private async resolvePatientId(data: CreateAppointmentInput, trx: Knex.Transaction): Promise<string> {
		let patientId = data.patientId;

		if (data.newPatient) {
			const person = await createPerson({ ...data.newPatient, phone: data.newPatient.phoneNumber }, trx);
			const patient = await patientRepository.insert({ person_id: person.id }, trx);
			patientId = patient.id;

			await auditService.recordForAccount(
				data.account,
				{
					action: AuditAction.PATIENT_CREATED,
					entityType: AuditEntityType.PATIENT,
					entityId: patient.id,
				},
				trx,
			);
		}

		const patient = await patientRepository.findWithPerson({ id: patientId }, trx);
		if (!patient) throw new AppError("Patient not found after creation", 500);

		return patient.id;
	}
}

export const dashboardAppointmentService = new DashboardAppointmentService();
