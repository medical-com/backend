export const QUEUE_NAME = "appointment-reminder-queue";

export const APPOINTMENT_REMINDER_JOB = "appointment-reminder-job";
export const APPOINTMENT_CREATED_JOB = "appointment-created-job";

export type AppointmentReminderJobData = {
	appointmentId: string;
	reminderTime: number;
};

export type AppointmentCreatedJobData = {
	appointmentId: string;
	kind: "created";
};

export type AppointmentNotificationJobData = AppointmentReminderJobData | AppointmentCreatedJobData;
