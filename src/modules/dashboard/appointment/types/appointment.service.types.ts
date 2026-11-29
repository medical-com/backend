import type { Account, AppointmentStatus } from "@/database/types";
import type {
	DashboardAppointmentMedicalRecordCreate,
	DashboardAppointmentMedicalRecordFindOneQuery,
	DashboardAppointmentMedicalRecordListQuery,
	DashboardAppointmentMedicalRecordUpdate,
} from "./appointment.schema";

type WithAccount = { account: Account };

type PaginationInput = { page?: number; limit?: number };

export interface NewAppointmentPatientInput {
	firstName: string;
	lastName: string;
	email: string;
	phoneNumber: string;
	dateOfBirth: Date;
	pesel: string;
}

export interface CreateAppointmentInput extends WithAccount {
	serviceId: string;
	doctorId: string | null;
	patientId: string | null;
	newPatient?: NewAppointmentPatientInput;
	date: Date;
	time: string;
	notes?: string | null;
	notification: boolean;
}

export interface FindAppointmentInput extends WithAccount {
	id: string;
}

export interface AppointmentFilters {
	doctorId?: string;
	serviceId?: string;
	from?: Date;
	to?: Date;
	patientName?: string;
	patientEmail?: string;
	patientPhone?: string;
	patientPesel?: string;
	status?: AppointmentStatus;
}

export interface ListAppointmentsInput extends WithAccount, PaginationInput {
	filters?: AppointmentFilters;
}

export interface UpdateAppointmentStatusInput extends FindAppointmentInput {
	status: AppointmentStatus;
}

export interface ListAvailableDatesInput {
	serviceId: string;
	doctorId: string | null;
	from?: Date;
	to?: Date;
}

export interface ListAvailableDatesForDoctorInput extends ListAvailableDatesInput {
	doctorId: string;
}

export type CreateMedicalRecordInput = DashboardAppointmentMedicalRecordCreate & WithAccount;
export type UpdateMedicalRecordInput = DashboardAppointmentMedicalRecordUpdate & WithAccount;
export type FindMedicalRecordInput = DashboardAppointmentMedicalRecordFindOneQuery & WithAccount;
export type ListMedicalRecordsInput = DashboardAppointmentMedicalRecordListQuery & WithAccount;
