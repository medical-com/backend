import { AppointmentStatus } from "@/database/types";

export const MAX_DAYS_IN_ADVANCE = 7;
export const REMINDER_DAYS_BEFORE = [7, 1] as const;

export const APPOINTMENT_EXPIRATION_GRACE_HOURS = 24;

export const APPOINTMENT_STATUS_TRANSITIONS: Record<AppointmentStatus, readonly AppointmentStatus[]> = {
	[AppointmentStatus.SCHEDULED]: [
		AppointmentStatus.CONFIRMED,
		AppointmentStatus.CANCELLED,
		AppointmentStatus.NO_SHOW,
	],
	[AppointmentStatus.CONFIRMED]: [
		AppointmentStatus.COMPLETED,
		AppointmentStatus.CANCELLED,
		AppointmentStatus.NO_SHOW,
	],
	[AppointmentStatus.COMPLETED]: [],
	[AppointmentStatus.CANCELLED]: [],
	[AppointmentStatus.NO_SHOW]: [],
};
