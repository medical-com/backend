import type { Knex } from "knex";

export async function up(knex: Knex): Promise<void> {
	await knex.schema.alterTable("accounts", (table) => {
		table.integer("auth_version").notNullable().defaultTo(1);
	});
}

export async function down(knex: Knex): Promise<void> {
	await knex.schema.alterTable("accounts", (table) => {
		table.dropColumn("auth_version");
	});
}
