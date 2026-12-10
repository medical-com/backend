import db from "..";

import { DatabaseError } from "@/core/errors/database-error";
import type { Knex } from "knex";
import { AppointmentStatus } from "../types";
import type { Appointment, AppointmentMedicalRecord } from "../types";
import type { ClientAppointment } from "@/types/client/appointment.type";
import type { WithPagination } from "@/types/pagination.type";
import { getPaginationParams, withPagination } from "@/core/utils/pagination";

type AppointmentOverlapQuery = {
	doctorId: string;
	from: Date;
	to: Date;
};
export class AppointmentRepository {
	async findMedicalRecordById(
		data: { id: string },
		trx?: Knex.Transaction,
	): Promise<AppointmentMedicalRecord | undefined> {
		try {
			return await (trx ?? db)<AppointmentMedicalRecord>("public.appointment_medical_records")
				.where("id", data.id)
				.first();
		} catch (err) {
			throw new DatabaseError(err);
		}
	}

	async findMedicalRecordByAppointmentId(
		data: { appointmentId: string },
		trx?: Knex.Transaction,
	): Promise<AppointmentMedicalRecord | undefined> {
		try {
			return await (trx ?? db)<AppointmentMedicalRecord>("public.appointment_medical_records")
				.where("appointment_id", data.appointmentId)
				.first();
		} catch (err) {
			throw new DatabaseError(err);
		}
	}

	async listMedicalRecords(
		data: { doctorId?: string; page?: number; limit?: number },
		trx?: Knex.Transaction,
	): Promise<WithPagination<AppointmentMedicalRecord>> {
		const pagination = getPaginationParams(data, 100);

		try {
			const query = (trx ?? db)<AppointmentMedicalRecord>(
				"public.appointment_medical_records as medical_records",
			).select("medical_records.*");

			if (data.doctorId) {
				query
					.join("public.appointments as appointments", "appointments.id", "medical_records.appointment_id")
					.where("appointments.doctor_id", data.doctorId);
			}

			const [records, countResult] = await Promise.all([
				query
					.clone()
					.orderBy("medical_records.created_at", "desc")
					.offset(pagination.offset)
					.limit(pagination.limit),
				query.clone().clearSelect().clearOrder().countDistinct("medical_records.id as total"),
			]);
			const total = Number((countResult[0] as { total?: string | number } | undefined)?.total ?? 0);
			return withPagination(records, total, pagination);
		} catch (err) {
			throw new DatabaseError(err);
		}
	}

	async insertMedicalRecord(
		data: Omit<AppointmentMedicalRecord, "id" | "created_at" | "updated_at">,
		trx?: Knex.Transaction,
	): Promise<AppointmentMedicalRecord> {
		try {
			const [record] = await (trx ?? db)<AppointmentMedicalRecord>("public.appointment_medical_records")
				.insert(data)
				.returning("*");
			if (!record) throw new DatabaseError("Failed to insert appointment medical record");
			return record;
		} catch (err) {
			throw new DatabaseError(err);
		}
	}

	async updateMedicalRecord(
		data: {
			id: string;
			update: Partial<Pick<AppointmentMedicalRecord, "diagnosis" | "prescription">>;
		},
		trx?: Knex.Transaction,
	): Promise<AppointmentMedicalRecord> {
		try {
			const [record] = await (trx ?? db)<AppointmentMedicalRecord>("public.appointment_medical_records")
				.where("id", data.id)
				.update({ ...data.update, updated_at: new Date() })
				.returning("*");
			if (!record) throw new DatabaseError("Failed to update appointment medical record");
			return record;
		} catch (err) {
			throw new DatabaseError(err);
		}
	}

	async findById(data: { id: string }, trx?: Knex.Transaction): Promise<Appointment | undefined> {
		try {
			return await (trx ?? db)<Appointment>("public.appointments").where("id", data.id).first();
		} catch (err) {
			throw new DatabaseError(err);
		}
	}

	async findDetailedById(data: { id: string }, trx?: Knex.Transaction): Promise<ClientAppointment | undefined> {
		try {
			const row = await this.detailedQuery(trx).where("appointments.id", data.id).first();
			return row ? this.toClientAppointment(row) : undefined;
		} catch (err) {
			throw new DatabaseError(err);
		}
	}

	async listDetailed(
		data: {
			filters?: {
				doctorId?: string;
				serviceId?: string;
				serviceName?: string;
				from?: Date;
				to?: Date;
				patientId?: string;
				patientName?: string;
				patientEmail?: string;
				patientPhone?: string;
				patientPesel?: string;
				status?: AppointmentStatus;
			};
			page?: number;
			limit?: number;
		},
		trx?: Knex.Transaction,
	): Promise<WithPagination<ClientAppointment>> {
		const { filters } = data;
		const pagination = getPaginationParams(data, 100);

		try {
			const query = this.detailedQuery(trx);
			if (filters?.doctorId) query.where("appointments.doctor_id", filters.doctorId);
			if (filters?.serviceId) query.where("appointments.service_id", filters.serviceId);
			if (filters?.serviceName) query.where("services.name", "ilike", `%${filters.serviceName}%`);
			if (filters?.from) query.where("appointments.start_at", ">=", filters.from);
			if (filters?.to) query.where("appointments.start_at", "<", filters.to);
			if (filters?.status) query.where("appointments.status", filters.status);
			if (filters?.patientId) query.where("appointments.patient_id", filters.patientId);
			if (filters?.patientName) {
				query.whereRaw("concat_ws(' ', patient_person.first_name, patient_person.last_name) ilike ?", [
					`%${filters.patientName}%`,
				]);
			}
			if (filters?.patientEmail) query.where("patient_person.email", "ilike", `%${filters.patientEmail}%`);
			if (filters?.patientPhone) query.where("patient_person.phone", "ilike", `%${filters.patientPhone}%`);
			if (filters?.patientPesel) query.where("patient_person.pesel", "ilike", `%${filters.patientPesel}%`);

			const [rows, countResult] = await Promise.all([
				query.clone().orderBy("appointments.start_at", "asc").offset(pagination.offset).limit(pagination.limit),
				query.clone().clearSelect().clearOrder().countDistinct("appointments.id as total"),
			]);
			const total = Number(countResult[0]?.total ?? 0);
			return withPagination(
				rows.map((row) => this.toClientAppointment(row)),
				total,
				pagination,
			);
		} catch (err) {
			throw new DatabaseError(err);
		}
	}

	async insert(
		data: Omit<Appointment, "id" | "created_at" | "updated_at">,
		trx?: Knex.Transaction,
	): Promise<Appointment> {
		try {
			const [appointment] = await (trx ?? db)<Appointment>("public.appointments").insert(data).returning("*");
			if (!appointment) throw new DatabaseError("Failed to insert appointment");
			return appointment;
		} catch (err) {
			throw new DatabaseError(err);
		}
	}

	async list(
		data: {
			filters: { doctorId?: string; serviceId?: string; status?: AppointmentStatus; from: Date; to: Date };
			page?: number;
			limit?: number;
		},
		trx?: Knex.Transaction,
	): Promise<WithPagination<Appointment>> {
		const { filters } = data;
		const pagination = getPaginationParams(data);

		try {
			const query = (trx ?? db)<Appointment>("public.appointments").where((builder) => {
				if (filters.doctorId) builder.where("doctor_id", filters.doctorId);
				if (filters.serviceId) builder.where("service_id", filters.serviceId);
				if (filters.status) builder.where("status", filters.status);
				builder.where("start_at", "<", filters.to).where("end_at", ">", filters.from);
			});

			const [appointments, countResult] = await Promise.all([
				query.clone().orderBy("start_at", "asc").offset(pagination.offset).limit(pagination.limit),
				query.clone().clearSelect().count("id as total"),
			]);
			const total = Number((countResult[0] as { total?: string | number } | undefined)?.total ?? 0);
			return withPagination(appointments, total, pagination);
		} catch (err) {
			throw new DatabaseError(err);
		}
	}

	async updateStatus(
		data: { id: string; status: AppointmentStatus; notes?: string },
		trx?: Knex.Transaction,
	): Promise<void> {
		try {
			const updatedRows = await (trx ?? db)<Appointment>("public.appointments")
				.where("id", data.id)
				.update({ status: data.status, updated_at: new Date(), notes: data.notes });
			if (updatedRows === 0) throw new DatabaseError("No appointment found to update");
		} catch (err) {
			throw new DatabaseError(err);
		}
	}

	async findByIdForUpdate(data: { id: string }, trx: Knex.Transaction): Promise<Appointment | undefined> {
		try {
			return await trx<Appointment>("public.appointments").where("id", data.id).forUpdate().first();
		} catch (err) {
			throw new DatabaseError(err);
		}
	}

	async findMedicalRecordByIdForUpdate(
		data: { id: string },
		trx: Knex.Transaction,
	): Promise<AppointmentMedicalRecord | undefined> {
		try {
			return await trx<AppointmentMedicalRecord>("public.appointment_medical_records")
				.where("id", data.id)
				.forUpdate()
				.first();
		} catch (err) {
			throw new DatabaseError(err);
		}
	}

	async cancelPastAppointments(data: { pastAt: Date }, trx: Knex.Transaction): Promise<Appointment[]> {
		try {
			return await trx<Appointment>("public.appointments")
				.where("end_at", "<=", data.pastAt)
				.where("status", AppointmentStatus.SCHEDULED)
				.update({
					status: AppointmentStatus.CANCELLED,
					updated_at: new Date(),
				})
				.returning("*");
		} catch (err) {
			throw new DatabaseError(err);
		}
	}

	private detailedQuery(trx?: Knex.Transaction) {
		return (trx ?? db)("public.appointments as appointments")
			.join("public.services as services", "services.id", "appointments.service_id")
			.join("public.doctors as doctors", "doctors.id", "appointments.doctor_id")
			.join("public.persons as doctor_person", "doctor_person.id", "doctors.person_id")
			.join("public.patients as patients", "patients.id", "appointments.patient_id")
			.join("public.persons as patient_person", "patient_person.id", "patients.person_id")
			.select(
				"appointments.id",
				"appointments.start_at",
				"appointments.end_at",
				"appointments.status",
				"appointments.notes",
				"services.id as service_id",
				"services.name as service_name",
				"services.duration as service_duration",
				"doctors.id as doctor_id",
				"doctors.specialization as doctor_specialization",
				"doctor_person.first_name as doctor_first_name",
				"doctor_person.last_name as doctor_last_name",
				"patients.id as patient_id",
				"patient_person.first_name as patient_first_name",
				"patient_person.last_name as patient_last_name",
				"patient_person.pesel as patient_pesel",
				"patient_person.email as patient_email",
				"patient_person.phone as patient_phone",
				"patient_person.date_of_birth as patient_date_of_birth",
			);
	}

	private overlappingAppointmentsQuery(data: AppointmentOverlapQuery, trx?: Knex.Transaction) {
		return (trx ?? db)<Appointment>("public.appointments")
			.where("doctor_id", data.doctorId)
			.where("start_at", "<", data.to)
			.where("end_at", ">", data.from)
			.whereNotIn("status", [AppointmentStatus.CANCELLED, AppointmentStatus.NO_SHOW]);
	}

	async findOverlappingAppointments(data: AppointmentOverlapQuery, trx?: Knex.Transaction): Promise<Appointment[]> {
		try {
			return await this.overlappingAppointmentsQuery(data, trx).orderBy("start_at", "asc");
		} catch (err) {
			throw new DatabaseError(err);
		}
	}

	async hasConflictingAppointment(data: AppointmentOverlapQuery, trx?: Knex.Transaction): Promise<boolean> {
		try {
			const appointment = await this.overlappingAppointmentsQuery(data, trx).select("id").first();

			return appointment !== undefined;
		} catch (err) {
			throw new DatabaseError(err);
		}
	}

	private toClientAppointment(row: any): ClientAppointment {
		return {
			id: row.id,
			startAt: new Date(row.start_at).toISOString(),
			endAt: new Date(row.end_at).toISOString(),
			status: row.status,
			notes: row.notes,
			service: { id: row.service_id, name: row.service_name, duration: row.service_duration },
			doctor: {
				id: row.doctor_id,
				firstName: row.doctor_first_name,
				lastName: row.doctor_last_name,
				specialization: row.doctor_specialization,
			},
			patient: {
				id: row.patient_id,
				firstName: row.patient_first_name,
				lastName: row.patient_last_name,
				pesel: row.patient_pesel,
				email: row.patient_email,
				phone: row.patient_phone,
				dateOfBirth: new Date(row.patient_date_of_birth).toISOString(),
			},
		};
	}
}
