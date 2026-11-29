import type { Knex } from "knex";
import { AppError } from "@/core/errors/app-error";
import { accountRepository, appointmentRepository, doctorRepository } from "@/database/repositories";
import { AccountRole } from "@/database/types";
import type { Account, Appointment } from "@/database/types";

class AppointmentAccessService {
	async resolveDoctorId(account: Account, trx?: Knex.Transaction): Promise<string | undefined> {
		if (account.role !== AccountRole.DOCTOR) return undefined;

		const accountRow = await accountRepository.findById({ id: account.id }, trx);
		if (!accountRow) throw new AppError("Account not found", 404);

		const doctor = await doctorRepository.findByPersonId({ personId: accountRow.person_id }, trx);
		if (!doctor) throw new AppError("Doctor not found", 404);

		return doctor.id;
	}

	async ensureDoctorAccess(doctorId: string, account: Account, trx?: Knex.Transaction): Promise<void> {
		const accountDoctorId = await this.resolveDoctorId(account, trx);
		if (accountDoctorId !== undefined && accountDoctorId !== doctorId)
			throw new AppError("Appointment not found", 404);
	}

	async ensureAppointmentAccess(
		appointmentId: string,
		account: Account,
		trx?: Knex.Transaction,
	): Promise<Appointment> {
		const appointment = await appointmentRepository.findById({ id: appointmentId }, trx);
		if (!appointment) throw new AppError("Appointment not found", 404);

		await this.ensureDoctorAccess(appointment.doctor_id, account, trx);
		return appointment;
	}
}

export const appointmentAccessService = new AppointmentAccessService();
