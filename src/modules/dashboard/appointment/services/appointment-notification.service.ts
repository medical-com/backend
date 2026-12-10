import { workerLogger } from "@/core/infrastructure/logger/worker.logger";

import { accountRepository, doctorRepository } from "@/database/repositories";

import { AppointmentStatus } from "@/database/types";
import type { Appointment } from "@/database/types";

import type { ClientAppointment } from "@/types/client/appointment.type";

import { dashboardAppointmentsGateway } from "../appointment.gateway";
import { appointmentReminderQueue } from "../jobs/reminder/reminder.queue";

class AppointmentNotificationService {
	async onCreated(appointment: Appointment, notification: boolean): Promise<void> {
		try {
			await appointmentReminderQueue.schedule(appointment, notification);
		} catch {
			workerLogger.error(`Failed to schedule notifications for appointment ${appointment.id}`);
		}
	}

	async onStatusChanged(
		appointment: Appointment,
		updatedAppointment: ClientAppointment,
		requestedStatus: AppointmentStatus,
	): Promise<void> {
		const terminalStatuses = [AppointmentStatus.CANCELLED, AppointmentStatus.COMPLETED, AppointmentStatus.NO_SHOW];

		const tasks = [this.notifyDoctor(appointment, updatedAppointment)];

		if (terminalStatuses.includes(requestedStatus)) {
			tasks.push(
				appointmentReminderQueue.cancel({
					appointmentId: appointment.id,
				}),
			);
		}

		const results = await Promise.allSettled(tasks);

		for (const result of results) {
			if (result.status === "rejected") {
				workerLogger.error(`Appointment status notification failed for ${appointment.id}`);
			}
		}
	}

	private async notifyDoctor(appointment: Appointment, updatedAppointment: ClientAppointment): Promise<void> {
		const doctor = await doctorRepository.findById({
			doctorId: appointment.doctor_id,
		});

		if (!doctor) return;

		const doctorAccount = await accountRepository.findByPersonId({
			personId: doctor.person_id,
		});

		if (!doctorAccount) return;

		await dashboardAppointmentsGateway.statusChanged({
			accountId: doctorAccount.id,
			authVersion: doctorAccount.auth_version,
			appointmentId: appointment.id,
			status: updatedAppointment.status,
		});
	}
}

export const appointmentNotificationService = new AppointmentNotificationService();
