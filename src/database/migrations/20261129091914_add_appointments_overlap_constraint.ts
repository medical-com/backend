import type { Knex } from "knex";

export async function up(knex: Knex): Promise<void> {
	await knex.raw(`
		CREATE EXTENSION IF NOT EXISTS btree_gist;

		ALTER TABLE public.appointments
		ADD CONSTRAINT appointments_no_overlap
		EXCLUDE USING gist (
			doctor_id WITH =,
			tstzrange(start_at, end_at, '[)') WITH &&
		)
		WHERE (status NOT IN ('cancelled', 'no_show'));
	`);
}

export async function down(knex: Knex): Promise<void> {
	await knex.raw(`
		ALTER TABLE public.appointments
		DROP CONSTRAINT IF EXISTS appointments_no_overlap;
	`);
}
