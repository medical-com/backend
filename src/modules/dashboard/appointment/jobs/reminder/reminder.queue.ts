import Redis from "ioredis";
import { Queue } from "bullmq";
import type { JobsOptions } from "bullmq";

import { config } from "@/core/config";
import { queueDefaultOpts } from "@/core/infrastructure/mq";
import { plusDays } from "@/core/utils/date";
import { workerLogger } from "@/core/infrastructure/logger/worker.logger";
import type { Appointment } from "@/database/types";

import { REMINDER_DAYS_BEFORE } from "../../appointment.constants";
import { QUEUE_NAME, APPOINTMENT_CREATED_JOB, APPOINTMENT_REMINDER_JOB } from "./reminder.types";
import type { AppointmentNotificationJobData } from "./reminder.types";

const producerRedis = new Redis(config.redis.url, {
	maxRetriesPerRequest: 1,
	enableOfflineQueue: false,
});

producerRedis.on("error", () => {
	workerLogger.error("Appointment producer Redis connection error");
});

class AppointmentReminderQueue {
	private readonly queue = new Queue<AppointmentNotificationJobData>(QUEUE_NAME, {
		...queueDefaultOpts,
		connection: producerRedis,
		defaultJobOptions: {
			...queueDefaultOpts.defaultJobOptions,
			attempts: 5,
			backoff: {
				type: "exponential",
				delay: 30_000,
			},
			removeOnComplete: {
				age: 7 * 24 * 60 * 60,
			},
			removeOnFail: {
				age: 30 * 24 * 60 * 60,
			},
		},
	});

	private getReminderJobId(appointmentId: string, daysBefore: number): string {
		return `appointment-reminder-${appointmentId}-${daysBefore}d`;
	}

	private getCreatedJobId(appointmentId: string): string {
		return `appointment-created-${appointmentId}`;
	}

	async schedule(appointment: Appointment, notification: boolean): Promise<void> {
		const now = Date.now();

		const jobs: {
			name: string;
			data: AppointmentNotificationJobData;
			opts: JobsOptions;
		}[] = [];

		if (notification) {
			jobs.push({
				name: APPOINTMENT_CREATED_JOB,
				data: {
					appointmentId: appointment.id,
					kind: "created",
				},
				opts: {
					jobId: this.getCreatedJobId(appointment.id),
				},
			});
		}

		for (const daysBefore of REMINDER_DAYS_BEFORE) {
			const reminderTime = plusDays(appointment.start_at, -daysBefore).getTime();

			if (reminderTime <= now) continue;

			jobs.push({
				name: APPOINTMENT_REMINDER_JOB,
				data: {
					appointmentId: appointment.id,
					reminderTime,
				},
				opts: {
					jobId: this.getReminderJobId(appointment.id, daysBefore),
					delay: Math.max(0, reminderTime - now),
				},
			});
		}

		if (jobs.length === 0) return;

		await this.queue.addBulk(jobs);

		workerLogger.info(`Scheduled ${jobs.length} notification job(s) for appointment ${appointment.id}`);
	}

	async cancel(data: { appointmentId: string }): Promise<void> {
		const jobIds = [
			this.getCreatedJobId(data.appointmentId),

			...REMINDER_DAYS_BEFORE.map((daysBefore) => this.getReminderJobId(data.appointmentId, daysBefore)),

			// Compatibility with legacy reminder jobs.
			`appointment-reminder-${encodeURIComponent(data.appointmentId)}`,
		];

		const results = await Promise.allSettled(jobIds.map((jobId) => this.queue.remove(jobId)));

		const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));

		if (errors.length > 0) {
			throw new AggregateError(errors, "Failed to remove appointment notification jobs");
		}
	}

	getQueue() {
		return this.queue;
	}

	async close(): Promise<void> {
		try {
			await this.queue.close();
		} finally {
			producerRedis.disconnect();
		}
	}
}

export const appointmentReminderQueue = new AppointmentReminderQueue();
