import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, it } from "node:test";
import cookieParser from "cookie-parser";
import express from "express";
import { setDefaultRateLimitRedisClient } from "@/core/http/decorators/throttle";
import { attachUser } from "@/core/http/middleware/attach-user";
import { errorHandler } from "@/core/http/middleware/error-handler";
import { notFoundHandler } from "@/core/http/middleware/not-found-handler";
import {
	createSession,
	SESSION_COOKIE_NAME,
	setDefaultSessionRedisClient,
	type SessionRedisClient,
} from "@/core/security/session.store";
import { resolveSessionAccount } from "@/core/security/session-auth";
import { getPaginationParams, withPagination } from "@/core/utils/pagination";
import {
	AccountRole,
	AccountStatus,
	AuditAction,
	AuditActorType,
	AuditEntityType,
	AuditOutcome,
	type Account,
	type AuditLog,
	type AuditLogInsert,
} from "@/database/types";
import { InMemoryRateLimitRedis } from "@/tests/helpers/in-memory-redis";
import { DashboardAuditLogController } from "../audit-log.controller";
import { REDACTED_VALUE, toAuditLogDetailDto } from "../audit-log.mapper";
import { DashboardAuditLogService } from "../audit-log.service";

class InMemorySessionRedis implements SessionRedisClient {
	readonly store = new Map<string, string>();
	async set(key: string, value: string, _mode: "EX", _duration: number) {
		this.store.set(key, value);
		return "OK";
	}
	async get(key: string) {
		return this.store.get(key) ?? null;
	}
	async del(...keys: string[]) {
		let count = 0;
		for (const k of keys) if (this.store.delete(k)) count += 1;
		return count;
	}
	async keys(pattern: string) {
		const prefix = pattern.replace(/\*$/, "");
		return [...this.store.keys()].filter((k) => k.startsWith(prefix));
	}
	pipeline() {
		return { del() {}, exec: async () => [] };
	}
}

function makeAccount(overrides: Partial<Account> = {}): Account {
	return {
		id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
		person_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
		email: "admin@example.com",
		email_verified: true,
		password_hash: "hashed",
		auth_version: 1,
		role: AccountRole.ADMIN,
		status: AccountStatus.ACTIVE,
		last_login_at: null,
		created_at: new Date("2026-01-01T00:00:00.000Z"),
		updated_at: new Date("2026-01-01T00:00:00.000Z"),
		...overrides,
	};
}

function makeAuditLog(overrides: Partial<AuditLog> = {}): AuditLog {
	return {
		id: "11111111-1111-4111-8111-111111111111",
		actor_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
		actor_type: AuditActorType.ACCOUNT,
		actor_role: AccountRole.ADMIN,
		action: AuditAction.APPOINTMENT_STATUS_CHANGED,
		outcome: AuditOutcome.SUCCESS,
		entity_type: AuditEntityType.APPOINTMENT,
		entity_id: "22222222-2222-4222-8222-222222222222",
		changes: {
			status: { old: "scheduled", new: "confirmed" },
		},
		metadata: { source: "dashboard" },
		ip_address: "198.51.100.1",
		user_agent: "Mozilla/5.0",
		request_id: "33333333-3333-4333-8333-333333333333",
		created_at: new Date("2026-12-01T10:00:00.000Z"),
		...overrides,
	};
}

async function dispatchRequest(
	app: express.Express,
	options: {
		method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
		path: string;
		cookie?: string;
	},
): Promise<{ status: number; headers: Record<string, string>; body: Record<string, unknown> }> {
	const socket = new PassThrough() as unknown as Socket;
	Object.defineProperty(socket, "remoteAddress", { value: "127.0.0.1", writable: true, configurable: true });
	const req = new IncomingMessage(socket);
	req.method = options.method;
	req.url = options.path;
	req.headers = options.cookie ? { cookie: options.cookie } : {};
	req.push(null);

	const res = new ServerResponse(req);
	const chunks: Buffer[] = [];
	const appendChunk = (chunk: unknown) => {
		if (Buffer.isBuffer(chunk)) chunks.push(chunk);
		else if (typeof chunk === "string") chunks.push(Buffer.from(chunk));
		else if (chunk instanceof Uint8Array) chunks.push(Buffer.from(chunk));
	};

	return await new Promise((resolve, reject) => {
		res.write = ((chunk: unknown) => {
			appendChunk(chunk);
			return true;
		}) as typeof res.write;
		res.end = ((chunk?: unknown) => {
			appendChunk(chunk);
			const headers: Record<string, string> = {};
			for (const [k, v] of Object.entries(res.getHeaders())) {
				if (v !== undefined) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
			}
			const raw = Buffer.concat(chunks).toString("utf8");
			resolve({
				status: res.statusCode,
				headers,
				body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
			});
			return res;
		}) as typeof res.end;
		app(req as unknown as express.Request, res as unknown as express.Response, (err: unknown) => {
			if (err) reject(err);
		});
	});
}

function createAuditApp({
	logs,
	accounts,
	failAuditRecorder = false,
}: {
	logs: AuditLog[];
	accounts: Map<string, Account>;
	failAuditRecorder?: boolean;
}) {
	const recordedAccessEvents: AuditLogInsert[] = [];
	const service = new DashboardAuditLogService({
		auditLogRepo: {
			async findById({ id }) {
				return logs.find((l) => l.id === id);
			},
			async list(data) {
				const f = data.filters ?? {};
				const filtered = logs
					.filter((log) => {
						if (f.id && log.id !== f.id) return false;
						if (f.actorId && log.actor_id !== f.actorId) return false;
						if (f.actorType && log.actor_type !== f.actorType) return false;
						if (f.actorRole && log.actor_role !== f.actorRole) return false;
						if (f.action && log.action !== f.action) return false;
						if (f.actions && f.actions.length > 0 && !f.actions.includes(log.action)) return false;
						if (f.outcome && log.outcome !== f.outcome) return false;
						if (f.entityType && log.entity_type !== f.entityType) return false;
						if (f.entityId && log.entity_id !== f.entityId) return false;
						if (f.requestId && log.request_id !== f.requestId) return false;
						if (f.from && log.created_at < f.from) return false;
						if (f.to && log.created_at > f.to) return false;
						return true;
					})
					.sort((a, b) => {
						const diff = b.created_at.getTime() - a.created_at.getTime();
						return diff !== 0 ? diff : b.id.localeCompare(a.id);
					});

				const pagination = getPaginationParams(data, 25, 100);
				const pageSlice = filtered.slice(pagination.offset, pagination.offset + pagination.limit);
				return withPagination(pageSlice, filtered.length, pagination);
			},
		},
		auditRecorder: {
			async recordForAccount(account, entry) {
				if (failAuditRecorder) throw new Error("Audit DB write failed");
				recordedAccessEvents.push({
					action: entry.action,
					actor_id: account.id,
					actor_type: AuditActorType.ACCOUNT,
					actor_role: account.role,
					entity_type: entry.entityType,
					entity_id: entry.entityId,
					metadata: entry.metadata,
					outcome: AuditOutcome.SUCCESS,
				});
				return {} as AuditLog;
			},
		},
	});

	const controller = new DashboardAuditLogController(service);
	const app = express();
	app.use(cookieParser());
	app.use(async (req, res, next) => {
		const sid = req.cookies?.[SESSION_COOKIE_NAME];
		if (typeof sid === "string" && sid) {
			req.account = await resolveSessionAccount(sid, {
				findAccountById: async ({ id }) => accounts.get(id),
			});
		}
		next();
	});
	// Keep attachUser import verified as well
	void attachUser;

	const router = express.Router();
	router.get("/dashboard/audit-logs", async (req, res) => await controller.list(req, res));
	router.get("/dashboard/audit-logs/:id", async (req, res) => await controller.findOne(req, res));
	app.use("/api", router);
	app.use(notFoundHandler);
	app.use(errorHandler);

	return { app, recordedAccessEvents };
}

void describe("Dashboard Audit Logs (read-only, admin-only)", async () => {
	let rateLimitRedis: InMemoryRateLimitRedis;
	let sessionRedis: InMemorySessionRedis;

	beforeEach(() => {
		rateLimitRedis = new InMemoryRateLimitRedis();
		sessionRedis = new InMemorySessionRedis();
		setDefaultRateLimitRedisClient(rateLimitRedis);
		setDefaultSessionRedisClient(sessionRedis);
	});

	afterEach(() => {
		setDefaultRateLimitRedisClient(undefined);
		setDefaultSessionRedisClient(undefined);
	});

	await it("enforces authentication (401) and admin-only authorization (403), including revoked/inactive sessions", async () => {
		const admin = makeAccount({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1", role: AccountRole.ADMIN });
		const receptionist = makeAccount({
			id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
			role: AccountRole.RECEPTIONIST,
		});
		const doctor = makeAccount({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3", role: AccountRole.DOCTOR });
		const patient = makeAccount({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4", role: AccountRole.PATIENT });
		const inactiveAdmin = makeAccount({
			id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5",
			role: AccountRole.ADMIN,
			status: AccountStatus.DISABLED,
		});
		const rotatedAdmin = makeAccount({
			id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa6",
			role: AccountRole.ADMIN,
			auth_version: 2,
		});

		const accounts = new Map(
			[admin, receptionist, doctor, patient, inactiveAdmin, rotatedAdmin].map((a) => [a.id, a]),
		);
		const log = makeAuditLog();
		const { app } = createAuditApp({ logs: [log], accounts });

		// Unauthenticated -> 401
		assert.equal((await dispatchRequest(app, { method: "GET", path: "/api/dashboard/audit-logs" })).status, 401);
		assert.equal(
			(await dispatchRequest(app, { method: "GET", path: `/api/dashboard/audit-logs/${log.id}` })).status,
			401,
		);

		// Non-admin roles -> 403
		for (const nonAdmin of [receptionist, doctor, patient]) {
			const sid = await createSession(nonAdmin.id, nonAdmin.auth_version);
			const res = await dispatchRequest(app, {
				method: "GET",
				path: "/api/dashboard/audit-logs",
				cookie: `${SESSION_COOKIE_NAME}=${sid}`,
			});
			assert.equal(res.status, 403);
		}

		// Inactive admin -> 401
		const inactiveSid = await createSession(inactiveAdmin.id, inactiveAdmin.auth_version);
		assert.equal(
			(
				await dispatchRequest(app, {
					method: "GET",
					path: "/api/dashboard/audit-logs",
					cookie: `${SESSION_COOKIE_NAME}=${inactiveSid}`,
				})
			).status,
			401,
		);

		// Revoked session (old auth_version) -> 401
		const staleSid = await createSession(rotatedAdmin.id, 1);
		assert.equal(
			(
				await dispatchRequest(app, {
					method: "GET",
					path: "/api/dashboard/audit-logs",
					cookie: `${SESSION_COOKIE_NAME}=${staleSid}`,
				})
			).status,
			401,
		);

		// Valid admin -> 200 + Cache-Control: no-store + summary DTO without sensitive detail fields
		const adminSid = await createSession(admin.id, admin.auth_version);
		const ok = await dispatchRequest(app, {
			method: "GET",
			path: "/api/dashboard/audit-logs",
			cookie: `${SESSION_COOKIE_NAME}=${adminSid}`,
		});
		assert.equal(ok.status, 200);
		assert.equal(ok.headers["cache-control"], "no-store");
		const rows = ok.body.data as Record<string, unknown>[];
		assert.equal(rows.length, 1);
		assert.equal(rows[0]?.id, log.id);
		assert.equal("metadata" in rows[0]!, false);
		assert.equal("changes" in rows[0]!, false);
		assert.equal("ipAddress" in rows[0]!, false);
		assert.equal("userAgent" in rows[0]!, false);
	});

	await it("retrieves sanitized audit event details, returns 404/400 appropriately, and records access logs", async () => {
		const admin = makeAccount();
		const accounts = new Map([[admin.id, admin]]);
		const log = makeAuditLog();
		const { app, recordedAccessEvents } = createAuditApp({ logs: [log], accounts });
		const sid = await createSession(admin.id, admin.auth_version);
		const cookie = `${SESSION_COOKIE_NAME}=${sid}`;

		const detail = await dispatchRequest(app, {
			method: "GET",
			path: `/api/dashboard/audit-logs/${log.id}`,
			cookie,
		});
		assert.equal(detail.status, 200);
		assert.equal(detail.headers["cache-control"], "no-store");
		assert.equal(detail.body.id, log.id);
		assert.equal(detail.body.requestId, log.request_id);
		assert.equal(
			recordedAccessEvents.some((e) => e.action === AuditAction.AUDIT_LOG_DETAIL_VIEWED),
			true,
		);

		// Nonexistent ID -> 404
		const missing = await dispatchRequest(app, {
			method: "GET",
			path: "/api/dashboard/audit-logs/99999999-9999-4999-8999-999999999999",
			cookie,
		});
		assert.equal(missing.status, 404);

		// Invalid UUID -> 400
		const badId = await dispatchRequest(app, {
			method: "GET",
			path: "/api/dashboard/audit-logs/not-a-uuid",
			cookie,
		});
		assert.equal(badId.status, 400);
	});

	await it("filters by every supported parameter, combines filters, validates dates/pagination, and preserves stable sort", async () => {
		const admin = makeAccount();
		const accounts = new Map([[admin.id, admin]]);

		const log1 = makeAuditLog({
			id: "11111111-1111-4111-8111-111111111111",
			actor_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
			actor_type: AuditActorType.ACCOUNT,
			actor_role: AccountRole.DOCTOR,
			action: AuditAction.APPOINTMENT_STATUS_CHANGED,
			outcome: AuditOutcome.SUCCESS,
			entity_type: AuditEntityType.APPOINTMENT,
			entity_id: "22222222-2222-4222-8222-222222222221",
			request_id: "33333333-3333-4333-8333-333333333331",
			created_at: new Date("2026-12-01T10:00:00.000Z"),
		});
		const log2 = makeAuditLog({
			id: "11111111-1111-4111-8111-111111111112",
			actor_id: null,
			actor_type: AuditActorType.ANONYMOUS,
			actor_role: null,
			action: AuditAction.LOGIN,
			outcome: AuditOutcome.FAILURE,
			entity_type: AuditEntityType.ACCOUNT,
			entity_id: "22222222-2222-4222-8222-222222222222",
			request_id: "33333333-3333-4333-8333-333333333332",
			created_at: new Date("2026-12-02T10:00:00.000Z"),
		});
		const log3 = makeAuditLog({
			id: "11111111-1111-4111-8111-111111111113",
			actor_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3",
			actor_type: AuditActorType.SYSTEM,
			actor_role: null,
			action: AuditAction.APPOINTMENT_CANCELLED,
			outcome: AuditOutcome.SUCCESS,
			entity_type: AuditEntityType.APPOINTMENT,
			entity_id: "22222222-2222-4222-8222-222222222223",
			request_id: "33333333-3333-4333-8333-333333333333",
			created_at: new Date("2026-12-02T10:00:00.000Z"),
		});

		const { app } = createAuditApp({ logs: [log1, log2, log3], accounts });
		const sid = await createSession(admin.id, admin.auth_version);
		const cookie = `${SESSION_COOKIE_NAME}=${sid}`;

		// Stable ordering: created_at DESC, id DESC -> log3, log2, log1
		const allRes = await dispatchRequest(app, { method: "GET", path: "/api/dashboard/audit-logs", cookie });
		assert.equal(allRes.status, 200);
		assert.deepEqual(
			(allRes.body.data as { id: string }[]).map((r) => r.id),
			[log3.id, log2.id, log1.id],
		);
		assert.equal((allRes.body.pagination as { limit: number }).limit, 25);

		// Individual filters
		const filterCases: Array<[string, string[]]> = [
			[`id=${log1.id}`, [log1.id]],
			[`actorId=${log1.actor_id}`, [log1.id]],
			[`actorType=${AuditActorType.ANONYMOUS}`, [log2.id]],
			[`actorRole=${AccountRole.DOCTOR}`, [log1.id]],
			[`action=${AuditAction.LOGIN}`, [log2.id]],
			[`category=appointment`, [log3.id, log1.id]],
			[`outcome=${AuditOutcome.FAILURE}`, [log2.id]],
			[`entityType=${AuditEntityType.ACCOUNT}`, [log2.id]],
			[`entityId=${log3.entity_id}`, [log3.id]],
			[`requestId=${log2.request_id}`, [log2.id]],
			[`from=2026-12-02&to=2026-12-02`, [log3.id, log2.id]],
			[
				`category=appointment&outcome=${AuditOutcome.SUCCESS}&actorType=${AuditActorType.ACCOUNT}&actorRole=${AccountRole.DOCTOR}`,
				[log1.id],
			],
		];

		for (const [qs, expectedIds] of filterCases) {
			const res = await dispatchRequest(app, { method: "GET", path: `/api/dashboard/audit-logs?${qs}`, cookie });
			assert.equal(res.status, 200, `Expected 200 for query ${qs}`);
			assert.deepEqual(
				(res.body.data as { id: string }[]).map((r) => r.id),
				expectedIds,
				`Mismatch for query ${qs}`,
			);
		}

		// Invalid date range & pagination limits -> 400
		assert.equal(
			(
				await dispatchRequest(app, {
					method: "GET",
					path: "/api/dashboard/audit-logs?from=2026-12-05&to=2026-12-01",
					cookie,
				})
			).status,
			400,
		);
		assert.equal(
			(await dispatchRequest(app, { method: "GET", path: "/api/dashboard/audit-logs?limit=101", cookie })).status,
			400,
		);
		assert.equal(
			(await dispatchRequest(app, { method: "GET", path: "/api/dashboard/audit-logs?page=0", cookie })).status,
			400,
		);
	});

	await it("sanitizes sensitive fields, nested metadata, and protects medical record content", () => {
		const sensitiveLog = makeAuditLog({
			action: AuditAction.ACCOUNT_ROLE_CHANGED,
			changes: {
				role: { old: "patient", new: "doctor" },
				password_hash: { old: "secret-old", new: "secret-new" },
				pesel: { old: "90010112345", new: "90010112346" },
				token: { old: "reset-uuid", new: null },
			},
			metadata: {
				source: "admin_panel",
				apiKey: "sk_live_12345",
				authorization: "Bearer xyz",
				nested: { cookie: "sid=abc", safe: "ignore" },
				changedFields: ["role"],
			},
		});

		const detail = toAuditLogDetailDto(sensitiveLog);
		assert.deepEqual(detail.changes?.role, { old: "patient", new: "doctor" });
		assert.deepEqual(detail.changes?.password_hash, { old: REDACTED_VALUE, new: REDACTED_VALUE });
		assert.deepEqual(detail.changes?.pesel, { old: REDACTED_VALUE, new: REDACTED_VALUE });
		assert.deepEqual(detail.changes?.token, { old: REDACTED_VALUE, new: REDACTED_VALUE });
		assert.deepEqual(detail.metadata, {
			source: "admin_panel",
			changedFields: ["role"],
		});

		const medicalRecordLog = makeAuditLog({
			action: AuditAction.MEDICAL_RECORD_UPDATED,
			entity_type: AuditEntityType.MEDICAL_RECORD,
			changes: {
				diagnosis: { old: "Sensitive diagnosis", new: "Updated diagnosis" },
				prescription: { old: "Med A", new: "Med B" },
			},
			metadata: {
				appointmentId: "appt-1",
				changedFields: ["diagnosis", "prescription"],
				clinicalNotes: "Must never be exposed",
			},
		});

		const medicalDetail = toAuditLogDetailDto(medicalRecordLog);
		assert.equal(medicalDetail.changes, null);
		assert.deepEqual(medicalDetail.metadata, {
			appointmentId: "appt-1",
			changedFields: ["diagnosis", "prescription"],
		});
	});

	await it("enforces rate limiting (429), tolerates audit recorder failures, and exposes no mutation endpoints", async () => {
		const admin = makeAccount();
		const accounts = new Map([[admin.id, admin]]);
		const log = makeAuditLog();
		const { app } = createAuditApp({ logs: [log], accounts, failAuditRecorder: true });
		const sid = await createSession(admin.id, admin.auth_version);
		const cookie = `${SESSION_COOKIE_NAME}=${sid}`;

		// Mutation methods must not exist (404)
		for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
			assert.equal(
				(await dispatchRequest(app, { method, path: "/api/dashboard/audit-logs", cookie })).status,
				404,
			);
			assert.equal(
				(await dispatchRequest(app, { method, path: `/api/dashboard/audit-logs/${log.id}`, cookie })).status,
				404,
			);
		}

		// First 30 requests succeed even when audit access logging fails
		const originalError = console.error;
		console.error = () => {};
		try {
			for (let i = 0; i < 30; i += 1) {
				const res = await dispatchRequest(app, { method: "GET", path: "/api/dashboard/audit-logs", cookie });
				assert.equal(res.status, 200);
			}
			// 31st request within 1s window -> 429 + Retry-After
			const throttled = await dispatchRequest(app, { method: "GET", path: "/api/dashboard/audit-logs", cookie });
			assert.equal(throttled.status, 429);
			assert.ok(Number(throttled.headers["retry-after"]) >= 1);
		} finally {
			console.error = originalError;
		}
	});
});
