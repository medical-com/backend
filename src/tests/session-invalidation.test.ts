import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import type { Socket as NetSocket } from "node:net";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, it } from "node:test";
import cookieParser from "cookie-parser";
import express from "express";
import type { Knex } from "knex";
import type { Server as SocketServer, Socket } from "socket.io";
import { RequireAuth } from "@/core/http/decorators/require-auth";
import { attachUser } from "@/core/http/middleware/attach-user";
import { errorHandler } from "@/core/http/middleware/error-handler";
import { hashPassword } from "@/core/security/password";
import {
	createSession,
	destroyAllSessionsForUser,
	destroySession,
	getSession,
	SESSION_COOKIE_NAME,
	setDefaultSessionRedisClient,
	type SessionRedisClient,
} from "@/core/security/session.store";
import { resolveSessionAccount } from "@/core/security/session-auth";
import { attachSocketSessionGuards } from "@/core/socket";
import { registerSocketAuth } from "@/core/socket/socket-auth";
import { socketSessionService } from "@/core/socket/socket-session.service";
import { socketManager } from "@/core/socket/socket-manager";
import { AccountRole, AccountStatus, type Account, type Person } from "@/database/types";
import AuthService from "@/modules/auth/auth.service";

class InMemorySessionRedis implements SessionRedisClient {
	readonly store = new Map<string, string>();
	failGet = false;
	failDel = false;
	failKeys = false;

	async set(key: string, value: string, _mode: "EX", _duration: number): Promise<unknown> {
		this.store.set(key, value);
		return "OK";
	}

	async get(key: string): Promise<string | null> {
		if (this.failGet) throw new Error("Redis GET connection error");
		return this.store.get(key) ?? null;
	}

	async del(...keys: string[]): Promise<number> {
		if (this.failDel) throw new Error("Redis DEL connection error");
		let deleted = 0;
		for (const key of keys) {
			if (this.store.delete(key)) deleted += 1;
		}
		return deleted;
	}

	async keys(pattern: string): Promise<string[]> {
		if (this.failKeys) throw new Error("Redis KEYS connection error");
		const prefix = pattern.replace(/\*$/, "");
		return [...this.store.keys()].filter((k) => k.startsWith(prefix));
	}

	pipeline() {
		const toDelete: string[] = [];
		return {
			del: (key: string) => {
				toDelete.push(key);
			},
			exec: async () => {
				for (const key of toDelete) {
					this.store.delete(key);
				}
				return toDelete.map(() => [null, 1]);
			},
		};
	}
}

async function createAccountWithPerson(overrides: Partial<Account> = {}): Promise<Account & { person: Person }> {
	const passwordHash = await hashPassword("CurrentPassword1!");
	const now = new Date("2026-01-01T00:00:00.000Z");
	const person: Person = {
		id: "22222222-2222-4222-8222-222222222222",
		first_name: "Jan",
		last_name: "Kowalski",
		email: "jan.kowalski@example.com",
		phone: "+48500600701",
		pesel: "90010112345",
		date_of_birth: new Date("1990-01-01"),
		created_at: now,
		updated_at: now,
	};
	return {
		id: "11111111-1111-4111-8111-111111111111",
		person_id: person.id,
		email: "jan.kowalski@example.com",
		email_verified: true,
		password_hash: passwordHash,
		auth_version: 1,
		role: AccountRole.PATIENT,
		status: AccountStatus.ACTIVE,
		last_login_at: null,
		created_at: now,
		updated_at: now,
		person,
		...overrides,
	};
}

async function dispatchGet(
	app: express.Express,
	path: string,
	cookie?: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
	const socket = new PassThrough() as unknown as NetSocket;
	Object.defineProperty(socket, "remoteAddress", { value: "127.0.0.1", writable: true, configurable: true });
	const req = new IncomingMessage(socket);
	req.method = "GET";
	req.url = path;
	req.headers = cookie ? { cookie } : {};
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
			const raw = Buffer.concat(chunks).toString("utf8");
			resolve({
				status: res.statusCode,
				body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
			});
			return res;
		}) as typeof res.end;
		app(req as unknown as express.Request, res as unknown as express.Response, (err: unknown) => {
			if (err) reject(err);
		});
	});
}

void describe("Session auth_version invalidation & Socket.IO security", async () => {
	let sessionRedis: InMemorySessionRedis;

	beforeEach(() => {
		sessionRedis = new InMemorySessionRedis();
		setDefaultSessionRedisClient(sessionRedis);
	});

	afterEach(() => {
		setDefaultSessionRedisClient(undefined);
	});

	await it("stores authoritative auth_version during session creation and login", async () => {
		const account = await createAccountWithPerson({ auth_version: 3 });

		const authService = new AuthService({
			db: {
				async transaction<T>(cb: (trx: Knex.Transaction) => Promise<T>) {
					return await cb({} as Knex.Transaction);
				},
			},
			accountRepo: {
				async findById() {
					return account;
				},
				async findByEmail() {
					return account;
				},
				async findWithPerson() {
					return account;
				},
				async updateLastLoginAt() {
					return account;
				},
				async updatePassword() {
					return account;
				},
			},
			audit: {
				async record() {
					return {} as never;
				},
			},
		});

		const { sessionId } = await authService.login({
			email: account.email,
			password: "CurrentPassword1!",
		});

		const stored = await getSession(sessionId);
		assert.deepEqual(stored, { userId: account.id, authVersion: 3 });
	});

	await it("accepts matching auth_version and rejects + invalidates outdated or legacy sessions", async () => {
		const account = await createAccountWithPerson({ auth_version: 2 });

		const validSessionId = await createSession(account.id, 2);
		const resolvedValid = await resolveSessionAccount(validSessionId, {
			findAccountById: async () => ({ ...account }),
		});
		assert.equal(resolvedValid?.id, account.id);
		assert.equal(resolvedValid?.auth_version, 2);

		// Outdated auth_version
		const staleSessionId = await createSession(account.id, 1);
		const resolvedStale = await resolveSessionAccount(staleSessionId, {
			findAccountById: async () => ({ ...account }),
		});
		assert.equal(resolvedStale, undefined);
		assert.equal(sessionRedis.store.has(`session:${staleSessionId}`), false);

		// Legacy session without authVersion
		const legacySessionId = "legacy-sid-1";
		sessionRedis.store.set(`session:${legacySessionId}`, JSON.stringify({ userId: account.id }));
		const resolvedLegacy = await resolveSessionAccount(legacySessionId, {
			findAccountById: async () => ({ ...account }),
		});
		assert.equal(resolvedLegacy, undefined);
		assert.equal(sessionRedis.store.has(`session:${legacySessionId}`), false);
	});

	await it("fails closed on HTTP protected routes when session verification encounters infra errors", async () => {
		class ProtectedController {
			@RequireAuth()
			async secret(req: express.Request, res: express.Response) {
				res.json({ accountId: req.account!.id });
			}
		}

		const app = express();
		app.use(cookieParser());
		app.use(attachUser);
		const ctrl = new ProtectedController();
		app.get("/protected", (req, res) => ctrl.secret(req, res));
		app.use(errorHandler);

		sessionRedis.failGet = true;
		const res = await dispatchGet(app, "/protected", `${SESSION_COOKIE_NAME}=some-sid`);
		assert.equal(res.status, 503);
	});

	await it("invalidates all sessions after authenticated password change and tolerates Redis cleanup failures", async () => {
		const account = await createAccountWithPerson({ auth_version: 1 });
		const sid1 = await createSession(account.id, 1);
		const sid2 = await createSession(account.id, 1);

		// Make Redis cleanup fail completely!
		sessionRedis.failKeys = true;

		const fakeTrx = (() => ({
			where(_col: string, val: string) {
				return {
					forUpdate() {
						return {
							async first() {
								return val === account.id ? { ...account } : undefined;
							},
						};
					},
				};
			},
		})) as unknown as Knex.Transaction;

		const cleanupOrder: string[] = [];
		const authService = new AuthService({
			db: {
				async transaction<T>(cb: (trx: Knex.Transaction) => Promise<T>) {
					return await cb(fakeTrx);
				},
			},
			accountRepo: {
				async findById() {
					return { ...account };
				},
				async findByEmail() {
					return { ...account };
				},
				async findWithPerson() {
					return { ...account };
				},
				async updateLastLoginAt() {
					return { ...account };
				},
				async updatePassword({ passwordHash }) {
					account.password_hash = passwordHash;
					account.auth_version += 1;
					return { ...account };
				},
			},
			audit: {
				async record() {
					return {} as never;
				},
			},
			invalidateResetToken: async () => {
				cleanupOrder.push("invalidateResetToken");
				throw new Error("Redis token delete failed");
			},
			destroyAllSessions: async (userId) => {
				cleanupOrder.push("destroyAllSessions");
				await destroyAllSessionsForUser(userId);
			},
			disconnectAccount: () => {
				cleanupOrder.push("disconnectAccount");
			},
		});

		const originalConsoleError = console.error;
		console.error = () => {};
		try {
			// Password change must succeed even when invalidateResetToken AND destroyAllSessions fail
			const ok = await authService.changePassword({
				accountId: account.id,
				currentPassword: "CurrentPassword1!",
				newPassword: "NewStrongPassword1!",
			});
			assert.equal(ok, true);
		} finally {
			console.error = originalConsoleError;
		}

		assert.equal(account.auth_version, 2);
		// Independent cleanup: failure of step 1 did NOT prevent steps 2 and 3
		assert.deepEqual(cleanupOrder, ["invalidateResetToken", "destroyAllSessions", "disconnectAccount"]);

		// Even though Redis KEYS failed and sid1/sid2 remained in Redis, auth_version check rejects both
		sessionRedis.failKeys = false;
		assert.ok(sessionRedis.store.has(`session:${sid1}`));
		assert.ok(sessionRedis.store.has(`session:${sid2}`));

		assert.equal(
			await resolveSessionAccount(sid1, { findAccountById: async () => ({ ...account }) }),
			undefined,
		);
		assert.equal(
			await resolveSessionAccount(sid2, { findAccountById: async () => ({ ...account }) }),
			undefined,
		);
	});

	await it("handles concurrent password changes and concurrent session checks without lost updates", async () => {
		const account = await createAccountWithPerson({ auth_version: 1 });
		const sidBefore = await createSession(account.id, 1);

		let lockQueue: Promise<void> = Promise.resolve();
		const serializedDb = {
			async transaction<T>(cb: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
				const prev = lockQueue;
				let release!: () => void;
				lockQueue = new Promise<void>((resolve) => {
					release = resolve;
				});
				await prev;
				try {
					const trx = (() => ({
						where() {
							return {
								forUpdate() {
									return {
										async first() {
											return { ...account };
										},
									};
								},
							};
						},
					})) as unknown as Knex.Transaction;
					return await cb(trx);
				} finally {
					release();
				}
			},
		};

		const authService = new AuthService({
			db: serializedDb,
			accountRepo: {
				async findById() {
					return { ...account };
				},
				async findByEmail() {
					return { ...account };
				},
				async findWithPerson() {
					return { ...account };
				},
				async updateLastLoginAt() {
					return { ...account };
				},
				async updatePassword({ passwordHash }) {
					account.password_hash = passwordHash;
					account.auth_version += 1;
					return { ...account };
				},
			},
			audit: {
				async record() {
					return {} as never;
				},
			},
			invalidateResetToken: async () => {},
			destroyAllSessions: async () => {},
			disconnectAccount: () => {},
		});

		const results = await Promise.allSettled([
			authService.changePassword({
				accountId: account.id,
				currentPassword: "CurrentPassword1!",
				newPassword: "FirstNewPassword1!",
			}),
			authService.changePassword({
				accountId: account.id,
				currentPassword: "CurrentPassword1!",
				newPassword: "SecondNewPassword1!",
			}),
		]);

		// Exactly one succeeds with CurrentPassword1!, the second sees the updated hash and fails with 401
		assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
		assert.equal(results.filter((r) => r.status === "rejected").length, 1);
		assert.equal(account.auth_version, 2);

		// Old session is rejected immediately
		const resolved = await resolveSessionAccount(sidBefore, {
			findAccountById: async () => ({ ...account }),
		});
		assert.equal(resolved, undefined);
		await destroySession(sidBefore);
	});

	await it("rejects outdated WebSocket handshakes and guards already-connected sockets and emitted events", async () => {
		const account = await createAccountWithPerson({ auth_version: 1 });
		const staleSid = await createSession(account.id, 1);
		const validSid = await createSession(account.id, 2);

		// Bump authoritative auth_version to 2
		account.auth_version = 2;

		// 1. Handshake middleware rejects outdated session
		let middlewareFn!: (socket: Socket, next: (err?: Error) => void) => Promise<void>;
		const fakeIo = {
			use(fn: typeof middlewareFn) {
				middlewareFn = fn;
			},
		} as unknown as SocketServer;

		registerSocketAuth(fakeIo, async (sid) =>
			resolveSessionAccount(sid, { findAccountById: async () => ({ ...account }) }),
		);

		const staleSocket = {
			handshake: { headers: { cookie: `${SESSION_COOKIE_NAME}=${staleSid}` } },
			data: {},
		} as unknown as Socket;
		const handshakeErr = await new Promise<Error | undefined>((resolve) => {
			void middlewareFn(staleSocket, (err) => resolve(err));
		});
		assert.equal(handshakeErr?.message, "Invalid session");

		// 2. Valid handshake succeeds
		const validSocket = {
			handshake: { headers: { cookie: `${SESSION_COOKIE_NAME}=${validSid}` } },
			data: {},
		} as unknown as Socket;
		const validErr = await new Promise<Error | undefined>((resolve) => {
			void middlewareFn(validSocket, (err) => resolve(err));
		});
		assert.equal(validErr, undefined);
		assert.equal(validSocket.data.account?.auth_version, 2);

		// 3. Connected socket per-packet guard disconnects and blocks events once auth_version bumps to 3
		let packetMiddleware!: (packet: unknown, next: (err?: Error) => void) => Promise<void>;
		let disconnectCalls = 0;
		const disconnectListeners: Array<() => void> = [];
		const connectedSocket = {
			connected: true,
			data: { account: { ...account, auth_version: 2 }, sessionId: validSid },
			use(fn: typeof packetMiddleware) {
				packetMiddleware = fn;
			},
			on(event: string, listener: () => void) {
				if (event === "disconnect") disconnectListeners.push(listener);
			},
			disconnect() {
				disconnectCalls += 1;
				connectedSocket.connected = false;
				for (const listener of disconnectListeners) listener();
			},
		} as unknown as Socket;

		const { validateSession } = attachSocketSessionGuards(connectedSocket, async (sid) =>
			resolveSessionAccount(sid, { findAccountById: async () => ({ ...account }) }),
		);

		account.auth_version = 3;
		const packetErr = await new Promise<Error | undefined>((resolve) => {
			void packetMiddleware(["protected:action"], (err) => resolve(err));
		});
		assert.equal(packetErr?.message, "Session invalidated");
		assert.equal(disconnectCalls, 1);
		assert.equal(await validateSession(), false);

		// Clear interval created by attachSocketSessionGuards by invoking disconnect listeners if any
		// 4. Protected event emission disconnects stale sockets and only emits to matching auth_version
		const staleEmits: unknown[] = [];
		const freshEmits: unknown[] = [];
		let staleDisconnected = 0;

		const mockRemoteStale = {
			data: { account: { ...account, auth_version: 2 } },
			disconnect() {
				staleDisconnected += 1;
			},
			emit(event: string, payload: unknown) {
				staleEmits.push({ event, payload });
			},
		};
		const mockRemoteFresh = {
			data: { account: { ...account, auth_version: 3 } },
			disconnect() {},
			emit(event: string, payload: unknown) {
				freshEmits.push({ event, payload });
			},
		};

		// Inject a fake server into a fresh SocketSessionService test via socketManager if not initialized
		let initialized = false;
		try {
			void socketManager.server;
			initialized = true;
		} catch {
			initialized = false;
		}

		if (!initialized) {
			socketManager.initialize({
				in() {
					return {
						async fetchSockets() {
							return [mockRemoteStale, mockRemoteFresh];
						},
						disconnectSockets() {},
					};
				},
			} as unknown as SocketServer);

			await socketSessionService.emitToAccount(account.id, 3, "appointment:statusChanged", {
				appointmentId: "appt-1",
			});

			assert.equal(staleDisconnected, 1);
			assert.equal(staleEmits.length, 0);
			assert.equal(freshEmits.length, 1);
		}
	});
});
