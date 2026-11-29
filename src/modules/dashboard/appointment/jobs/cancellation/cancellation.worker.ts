import db from "@/database";
import { subHours } from "date-fns";
import { workerLogger } from "@/core/logger/worker.logger";
import { auditService } from "@/core/audit/audit.service";
import { appointmentRepository } from "@/database/repositories";
import { AppointmentStatus, AuditAction, AuditActorType, AuditEntityType } from "@/database/types";
import { APPOINTMENT_EXPIRATION_GRACE_HOURS } from "../../appointment.constants";

const CANCELLATION_INTERVAL_MS = 60 * 1000;

export class AppointmentCancellationWorker {
	private readonly interval: NodeJS.Timeout;
	private currentRun: Promise<void> | null = null;
	private closed = false;

	constructor() {
		this.interval = setInterval(() => void this.process(), CANCELLATION_INTERVAL_MS);

		workerLogger.info("Appointment cancellation worker started");

		void this.process();
	}

	process(): Promise<void> {
		if (this.closed) return Promise.resolve();

		if (this.currentRun) return this.currentRun;

		this.currentRun = this.cancelAppointments().finally(() => {
			this.currentRun = null;
		});

		return this.currentRun;
	}

	private async cancelAppointments(): Promise<void> {
		try {
			const count = await db.transaction(async (trx) => {
				const appointments = await appointmentRepository.cancelPastAppointments(
					{
						pastAt: subHours(new Date(), APPOINTMENT_EXPIRATION_GRACE_HOURS),
					},
					trx,
				);

				for (const appointment of appointments) {
					await auditService.record(
						{
							action: AuditAction.APPOINTMENT_CANCELLED,
							actorType: AuditActorType.SYSTEM,
							entityType: AuditEntityType.APPOINTMENT,
							entityId: appointment.id,
							changes: {
								status: {
									old: AppointmentStatus.SCHEDULED,
									new: AppointmentStatus.CANCELLED,
								},
							},
							metadata: {
								reason: "appointment_expired",
							},
						},
						trx,
					);
				}

				return appointments.length;
			});

			if (count > 0) workerLogger.info(`Cancelled ${count} past appointment(s)`);
		} catch (error) {
			workerLogger.error("Failed to cancel past appointments:", error);
		}
	}

	async close(): Promise<void> {
		this.closed = true;
		clearInterval(this.interval);

		if (this.currentRun) await this.currentRun;
	}
}
