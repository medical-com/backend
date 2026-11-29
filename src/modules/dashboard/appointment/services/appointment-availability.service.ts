import { AppError } from "@/core/errors/app-error";
import { calendarDate, dayEnd, dayStart, isoDayOfWeek, isBefore, plusDays, withTime } from "@/core/date";
import {
	appointmentRepository,
	doctorRepository,
	doctorScheduleExceptionRepository,
	doctorScheduleRepository,
	serviceRepository,
} from "@/database/repositories";
import { DoctorScheduleExceptionType } from "@/database/types";
import type { ClientAvailableDate } from "@/types/client/appointment.type";
import {
	appointmentToTimeIntervals,
	exceptionToTimeIntervals,
	blocksAvailability,
	listAvailableSlots,
	scheduleToTimeIntervals,
} from "../appointment.utils";
import type { ListAvailableDatesForDoctorInput, ListAvailableDatesInput } from "../types/appointment.service.types";
import { APPOINTMENT_QUERY_LIMIT, MAX_DAYS_IN_ADVANCE } from "../appointment.constants";

const resolveDateRange = (from?: Date, to?: Date) => {
	const now = new Date();
	const rangeFrom = from && !isBefore(from, now) ? from : now;
	const rangeTo = dayEnd(to ?? plusDays(rangeFrom, MAX_DAYS_IN_ADVANCE));
	if (isBefore(rangeTo, rangeFrom)) throw new AppError("Invalid date range", 400);
	return { rangeFrom, rangeTo };
};

class AppointmentAvailabilityService {
	async listAvailableDates(data: ListAvailableDatesInput): Promise<ClientAvailableDate[]> {
		const service = await serviceRepository.findById({ id: data.serviceId });
		if (!service) throw new AppError("Service not found", 404);

		const doctorIds = data.doctorId ? [data.doctorId] : service.doctor_ids;
		if (data.doctorId && !service.doctor_ids.includes(data.doctorId))
			throw new AppError("Doctor cannot perform this service", 400);

		const { rangeFrom, rangeTo } = resolveDateRange(data.from, data.to);
		const doctors = await Promise.all(doctorIds.map((doctorId) => doctorRepository.findWithPerson({ doctorId })));

		const availableDates: ClientAvailableDate[] = [];
		for (const doctor of doctors) {
			if (!doctor) continue;

			const dates = await this.listAvailableDatesForDoctor({
				serviceId: data.serviceId,
				doctorId: doctor.id,
				from: rangeFrom,
				to: rangeTo,
			});
			availableDates.push(...dates);
		}

		return availableDates;
	}

	async listAvailableDatesForDoctor(data: ListAvailableDatesForDoctorInput): Promise<ClientAvailableDate[]> {
		const doctor = await doctorRepository.findWithPerson({ doctorId: data.doctorId });
		if (!doctor) throw new AppError("Doctor not found", 404);
		const service = await serviceRepository.findById({ id: data.serviceId });
		if (!service) throw new AppError("Doctor has no services", 404);

		if (!service.doctor_ids.includes(data.doctorId)) throw new AppError("Doctor cannot perform this service", 400);

		const { rangeFrom, rangeTo } = resolveDateRange(data.from, data.to);

		const [schedules, exceptions, appointments] = await Promise.all([
			doctorScheduleRepository.findByDoctorAndDateRange({
				doctorId: doctor.id,
				from: rangeFrom,
				to: rangeTo,
			}),
			doctorScheduleExceptionRepository.findByDoctorAndDateRange({
				doctorId: doctor.id,
				from: rangeFrom,
				to: rangeTo,
			}),
			appointmentRepository.list({
				filters: {
					doctorId: doctor.id,
					from: rangeFrom,
					to: rangeTo,
				},
				limit: APPOINTMENT_QUERY_LIMIT,
			}),
		]);

		const availableDates: ClientAvailableDate[] = [];
		for (let date = dayStart(rangeFrom); !isBefore(rangeTo, date); date = plusDays(date, 1)) {
			const schedule = schedules.find(
				(item) =>
					item.day_of_week === isoDayOfWeek(date) &&
					!isBefore(date, dayStart(item.valid_from)) &&
					(!item.valid_to || !isBefore(dayStart(item.valid_to), date)),
			);
			const dateKey = calendarDate(date);
			const dayExceptions = exceptions.filter(
				(item) => calendarDate(item.start_at) <= dateKey && calendarDate(item.end_at) >= dateKey,
			);

			const slots = listAvailableSlots(
				schedule ? [scheduleToTimeIntervals(schedule)] : [],
				dayExceptions
					.filter((exception) => exception.type === DoctorScheduleExceptionType.AVAILABLE)
					.map((exception) => exceptionToTimeIntervals(exception, date)),
				dayExceptions
					.filter((exception) => exception.type === DoctorScheduleExceptionType.UNAVAILABLE)
					.map((exception) => exceptionToTimeIntervals(exception, date)),
				appointments.data
					.filter(blocksAvailability)
					.filter(
						(appointment) =>
							isBefore(appointment.start_at, dayEnd(date)) &&
							isBefore(dayStart(date), appointment.end_at),
					)
					.map((appointment) => appointmentToTimeIntervals(appointment, date)),
				service.duration,
			).filter((slot) => !isBefore(withTime(date, slot), rangeFrom));

			if (slots.length > 0) {
				availableDates.push({
					id: `${doctor.id}-${dateKey}`,
					date: dateKey,
					doctor: {
						id: doctor.id,
						firstName: doctor.person.first_name,
						lastName: doctor.person.last_name,
					},
					serviceId: data.serviceId,
					slots,
				});
			}
		}

		return availableDates;
	}
}

export const appointmentAvailabilityService = new AppointmentAvailabilityService();
