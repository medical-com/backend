import { subDays } from "date-fns";
import type { Knex } from "knex";
import { AppError } from "@/core/errors/app-error";
import { sendAppointmentCreatedEmail } from "@/core/mail/appointment.mail";
import { accountRepository, appointmentRepository, doctorRepository } from "@/database/repositories";
import { AppointmentStatus } from "@/database/types";
import type { Appointment } from "@/database/types";
import type { ClientAppointment } from "@/types/client/appointment.type";
import { REMINDER_DAYS_BEFORE } from "../appointment.constants";
import { dashboardAppointmentsGateway } from "../appointment.gateway";
import { appointmentReminderQueue } from "../jobs/reminder/reminder.queue";

class AppointmentNotificationService {
	async onCreated(appointment: Appointment, trx?: Knex.Transaction): Promise<void> {
		await this.sendAppointmentCreatedEmail(appointment.id, trx);
		await this.setReminder(appointment);
	}

	async onStatusChanged(
		appointment: Appointment,
		updatedAppointment: ClientAppointment,
		requestedStatus: AppointmentStatus,
	): Promise<void> {
		if (requestedStatus === AppointmentStatus.CANCELLED)
			await appointmentReminderQueue.cancel({ appointmentId: appointment.id });

		const doctor = await doctorRepository.findById({ doctorId: appointment.doctor_id });
		const doctorAccount = doctor
			? await accountRepository.findByPersonId({ personId: doctor.person_id })
			: undefined;

		if (doctorAccount) {
			dashboardAppointmentsGateway.statusChanged({
				accountId: doctorAccount.id,
				appointmentId: appointment.id,
				status: updatedAppointment.status,
			});
		}
	}

	private async sendAppointmentCreatedEmail(id: string, trx?: Knex.Transaction): Promise<void> {
		const appointment = await appointmentRepository.findDetailedById({ id }, trx);
		if (!appointment) throw new AppError("Appointment not found", 404);

		await sendAppointmentCreatedEmail({
			firstName: appointment.patient.firstName,
			lastName: appointment.patient.lastName,
			email: appointment.patient.email,
			date: new Date(appointment.startAt),
			serviceName: appointment.service.name,
			duration: appointment.service.duration,
			doctorName: `${appointment.doctor.firstName} ${appointment.doctor.lastName}`,
		});
	}

	private async setReminder(appointment: Appointment): Promise<void> {
		const now = new Date();

		for (const daysBefore of REMINDER_DAYS_BEFORE) {
			const reminderTime = subDays(appointment.start_at, daysBefore);
			if (reminderTime <= now) continue;

			await appointmentReminderQueue.add({ appointmentId: appointment.id, reminderTime });
		}
	}
}

export const appointmentNotificationService = new AppointmentNotificationService();
