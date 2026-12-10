import { Worker, UnrecoverableError } from "bullmq";
import { workerRedis } from "@/core/infrastructure/mq";

import { AppointmentStatus } from "@/database/types";
import { appointmentRepository } from "@/database/repositories";
import { workerLogger } from "@/core/infrastructure/logger/worker.logger";

import { sendAppointmentCreatedEmail, sendAppointmentReminderEmail } from "@/core/infrastructure/mail/appointment.mail";

import { QUEUE_NAME, APPOINTMENT_CREATED_JOB, APPOINTMENT_REMINDER_JOB } from "./reminder.types";

import type { AppointmentNotificationJobData } from "./reminder.types";

class AppointmentReminderWorker {
	private readonly worker: Worker<AppointmentNotificationJobData>;

	constructor() {
		this.worker = new Worker<AppointmentNotificationJobData>(
			QUEUE_NAME,
			(job) => this.processJob(job.name, job.data),
			{
				connection: workerRedis,
				concurrency: 5,
			},
		);

		this.worker.on("error", () => {
			workerLogger.error("Appointment notification worker error");
		});

		this.worker.on("failed", (job) => {
			workerLogger.error(`Appointment notification job ${job?.id ?? "unknown"} failed`);
		});

		workerLogger.info("Appointment notification worker started");
	}

	private async processJob(name: string, data: AppointmentNotificationJobData): Promise<void> {
		const isCreatedJob = name === APPOINTMENT_CREATED_JOB && "kind" in data && data.kind === "created";

		const isReminderJob = name === APPOINTMENT_REMINDER_JOB && "reminderTime" in data;

		if (!isCreatedJob && !isReminderJob) {
			throw new UnrecoverableError("Unknown appointment notification job");
		}

		const appointment = await appointmentRepository.findDetailedById({
			id: data.appointmentId,
		});

		if (!appointment) {
			workerLogger.warn(`Appointment ${data.appointmentId} no longer exists`);

			return;
		}

		const allowedStatuses = [AppointmentStatus.SCHEDULED, AppointmentStatus.CONFIRMED];

		if (!allowedStatuses.includes(appointment.status)) return;

		const startAt = new Date(appointment.startAt);

		if (startAt.getTime() <= Date.now()) {
			workerLogger.info(`Skipping expired notification for appointment ${appointment.id}`);

			return;
		}

		const emailData = {
			firstName: appointment.patient.firstName,
			lastName: appointment.patient.lastName,
			email: appointment.patient.email,
			date: startAt,
			serviceName: appointment.service.name,
			duration: appointment.service.duration,
			doctorName: `${appointment.doctor.firstName} ${appointment.doctor.lastName}`,
		};

		if (isCreatedJob) {
			await sendAppointmentCreatedEmail({
				...emailData,
				idempotencyKey: `appointment-created/${appointment.id}`,
			});

			return;
		}

		if (isReminderJob && "reminderTime" in data) {
			await sendAppointmentReminderEmail({
				...emailData,
				idempotencyKey: `appointment-reminder/${appointment.id}/${data.reminderTime}`,
			});
		}
	}

	close(): Promise<void> {
		return this.worker.close();
	}
}

export { AppointmentReminderWorker };
