import type { Knex } from "knex";

export async function up(knex: Knex): Promise<void> {
	await knex.schema.alterTable("audit_logs", (table) => {
		table.index(["actor_role", "created_at"]);
		table.index(["outcome", "created_at"]);
	});
}

export async function down(knex: Knex): Promise<void> {
	await knex.schema.alterTable("audit_logs", (table) => {
		table.dropIndex(["actor_role", "created_at"]);
		table.dropIndex(["outcome", "created_at"]);
	});
}
