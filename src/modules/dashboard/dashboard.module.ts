import Modules from "..";
import DashboardDoctorModule from "./doctor/doctor.module";
import DashboardPatientModule from "./patient/patient.module";
import DashboardServiceModule from "./service/service.module";
import DashboardAppointmentModule from "./appointment/appointment.module";
import DashboardAuditLogModule from "./audit-log/audit-log.module";

import type { TypedRouter } from "@/types/api-paths.type";

export default class DashboardModule {
	readonly doctor: DashboardDoctorModule;
	readonly patient: DashboardPatientModule;
	readonly service: DashboardServiceModule;
	readonly appointment: DashboardAppointmentModule;
	readonly auditLog: DashboardAuditLogModule;

	constructor(readonly modules: Modules) {
		this.doctor = new DashboardDoctorModule(this);
		this.patient = new DashboardPatientModule(this);
		this.service = new DashboardServiceModule(this);
		this.appointment = new DashboardAppointmentModule(this);
		this.auditLog = new DashboardAuditLogModule(this);
	}

	useRouter(router: TypedRouter<any>) {
		this.modules.useRouter(router);
	}
}
