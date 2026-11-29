import { AppError } from "@/core/errors/app-error";
import { AccountRole, AppointmentStatus } from "@/database/types";
import type { Account, Appointment } from "@/database/types";
import { APPOINTMENT_STATUS_TRANSITIONS } from "../appointment.constants";

class AppointmentStatusService {
	ensureTransition(
		appointment: Appointment,
		nextStatus: AppointmentStatus,
		account: Account,
		now = new Date(),
	): void {
		const currentStatus = appointment.status;

		if (currentStatus === nextStatus) return;

		const allowedTransitions = APPOINTMENT_STATUS_TRANSITIONS[currentStatus];

		if (!allowedTransitions.includes(nextStatus))
			throw new AppError(`Cannot change appointment status from ${currentStatus} to ${nextStatus}`, 409);

		this.ensureRoleAccess(nextStatus, account);
		this.ensureTimeConstraints(appointment, nextStatus, now);
	}

	private ensureRoleAccess(nextStatus: AppointmentStatus, account: Account): void {
		if (
			nextStatus === AppointmentStatus.COMPLETED &&
			account.role !== AccountRole.DOCTOR &&
			account.role !== AccountRole.ADMIN
		) {
			throw new AppError("Only doctors and administrators can complete appointments", 403);
		}
	}

	private ensureTimeConstraints(appointment: Appointment, nextStatus: AppointmentStatus, now: Date): void {
		if (nextStatus === AppointmentStatus.COMPLETED && now < appointment.start_at)
			throw new AppError("Cannot complete an appointment that has not started", 409);

		if (nextStatus === AppointmentStatus.NO_SHOW && now < appointment.end_at)
			throw new AppError("Cannot mark an appointment as no-show before its end", 409);

		if (
			(nextStatus === AppointmentStatus.CONFIRMED || nextStatus === AppointmentStatus.CANCELLED) &&
			now >= appointment.end_at
		) {
			throw new AppError("Cannot confirm or cancel a past appointment", 409);
		}
	}
}

export const appointmentStatusService = new AppointmentStatusService();
