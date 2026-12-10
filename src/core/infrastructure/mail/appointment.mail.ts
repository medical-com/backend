import { mailService } from ".";
import { calendarDate, timeString } from "@/core/utils/date";

interface AppointmentEmailData {
	firstName: string;
	lastName: string;
	email: string;
	date: Date;
	serviceName: string;
	duration: number;
	doctorName: string;
	idempotencyKey?: string;
}

const escapeHtml = (value: string): string =>
	value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");

const createAppointmentEmailHtml = (data: AppointmentEmailData, message: string): string => {
	return `
		<p>
			Dear ${escapeHtml(data.firstName)}
			${escapeHtml(data.lastName)},
		</p>

		<p>${escapeHtml(message)}</p>

		<p><strong>Appointment Details:</strong></p>

		<ul>
			<li>Date: ${calendarDate(data.date)}</li>
			<li>Time: ${timeString(data.date)}</li>
			<li>Doctor: ${escapeHtml(data.doctorName)}</li>
			<li>Service: ${escapeHtml(data.serviceName)}</li>
			<li>Duration: ${data.duration} minutes</li>
		</ul>

		<p>
			Please make sure to arrive 10 minutes
			before your scheduled time.
		</p>

		<p>Thank you for choosing our services.</p>
	`;
};

export const sendAppointmentCreatedEmail = async (data: AppointmentEmailData): Promise<void> => {
	await mailService.sendEmail({
		to: data.email,
		subject: "Appointment Created",
		html: createAppointmentEmailHtml(data, "Your appointment has been successfully created."),
		idempotencyKey: data.idempotencyKey,
	});
};

export const sendAppointmentReminderEmail = async (data: AppointmentEmailData): Promise<void> => {
	await mailService.sendEmail({
		to: data.email,
		subject: "Appointment Reminder",
		html: createAppointmentEmailHtml(data, "This is a reminder about your upcoming appointment."),
		idempotencyKey: data.idempotencyKey,
	});
};
