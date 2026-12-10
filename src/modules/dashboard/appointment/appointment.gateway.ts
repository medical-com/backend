import { socketSessionService } from "@/core/socket/socket-session.service";
import type { AppointmentStatus } from "@/database/types";

class DashboardAppointmentsGateway {
	async statusChanged(data: {
		accountId: string;
		authVersion: number;
		appointmentId: string;
		status: AppointmentStatus;
	}): Promise<void> {
		await socketSessionService.emitToAccount(data.accountId, data.authVersion, "appointment:statusChanged", {
			appointmentId: data.appointmentId,
			status: data.status,
		});
	}
}
export const dashboardAppointmentsGateway = new DashboardAppointmentsGateway();
