import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, it } from "node:test";
import express from "express";
import type { Knex } from "knex";
import { setDefaultRateLimitRedisClient } from "@/core/http/decorators/throttle";
import { errorHandler } from "@/core/http/middleware/error-handler";
import { attachRequestContext } from "@/core/http/middleware/request-context";
import {
	CONSUME_PASSWORD_RESET_TOKEN_LUA,
	CREATE_PASSWORD_RESET_TOKEN_LUA,
	hashPasswordResetToken,
	INVALIDATE_PASSWORD_RESET_TOKEN_LUA,
	PASSWORD_RESET_ACCOUNT_KEY_PREFIX,
	PASSWORD_RESET_TOKEN_KEY_PREFIX,
	PASSWORD_RESET_TOKEN_TTL_SECONDS,
	setDefaultPasswordResetRedisClient,
	type PasswordResetRedisClient,
} from "@/core/security/password-reset-token.store";
import { configureTrustProxy } from "@/core/security/trust-proxy";
import { AccountRole, AccountStatus, type Account } from "@/database/types";
import AuthController from "@/modules/auth/auth.controller";
import AuthService from "@/modules/auth/auth.service";
import { InMemoryRateLimitRedis } from "@/tests/helpers/in-memory-redis";

interface StoredEntry {
	value: string;
	expiresAt: number;
}

/**
 * Atomic in-memory Redis simulator for password reset token Lua scripts
 * with controllable clock and optional async yield before eval.
 */
class InMemoryPasswordResetRedis implements PasswordResetRedisClient {
	readonly store = new Map<string, StoredEntry>();
	nowSeconds = 1_700_000_000;
	private readonly yieldBeforeEval: boolean;

	constructor({ yieldBeforeEval = false }: { yieldBeforeEval?: boolean } = {}) {
		this.yieldBeforeEval = yieldBeforeEval;
	}

	advanceSeconds(seconds: number): void {
		this.nowSeconds += seconds;
	}

	private getRaw(key: string): string | undefined {
		const entry = this.store.get(key);
		if (!entry) return undefined;
		if (this.nowSeconds >= entry.expiresAt) {
			this.store.delete(key);
			return undefined;
		}
		return entry.value;
	}

	private pruneExpired(): void {
		for (const [key, entry] of this.store.entries()) {
			if (this.nowSeconds >= entry.expiresAt) {
				this.store.delete(key);
			}
		}
	}

	activeTokenKeys(): string[] {
		this.pruneExpired();
		return [...this.store.keys()].filter((k) => k.startsWith(PASSWORD_RESET_TOKEN_KEY_PREFIX));
	}

	async eval(script: string, _numkeys: number, ...args: (string | number)[]): Promise<unknown> {
		if (this.yieldBeforeEval) {
			await Promise.resolve();
		}

		if (script === CREATE_PASSWORD_RESET_TOKEN_LUA) {
			const accountKey = String(args[0]);
			const tokenKey = String(args[1]);
			const tokenHash = String(args[2]);
			const payload = String(args[3]);
			const ttlSeconds = Number(args[4]);

			const previousHash = this.getRaw(accountKey);
			if (previousHash) {
				this.store.delete(`${PASSWORD_RESET_TOKEN_KEY_PREFIX}${previousHash}`);
			}

			this.store.set(tokenKey, { value: payload, expiresAt: this.nowSeconds + ttlSeconds });
			this.store.set(accountKey, { value: tokenHash, expiresAt: this.nowSeconds + ttlSeconds });
			return 1;
		}

		if (script === CONSUME_PASSWORD_RESET_TOKEN_LUA) {
			const tokenKey = String(args[0]);
			const tokenHash = String(args[1]);

			const payload = this.getRaw(tokenKey);
			if (!payload) return null;

			this.store.delete(tokenKey);
			const parsed = JSON.parse(payload) as { accountId?: string };
			if (parsed.accountId) {
				const accountKey = `${PASSWORD_RESET_ACCOUNT_KEY_PREFIX}${parsed.accountId}`;
				if (this.getRaw(accountKey) === tokenHash) {
					this.store.delete(accountKey);
				}
			}
			return payload;
		}

		if (script === INVALIDATE_PASSWORD_RESET_TOKEN_LUA) {
			const accountKey = String(args[0]);
			const activeHash = this.getRaw(accountKey);
			if (activeHash) {
				this.store.delete(`${PASSWORD_RESET_TOKEN_KEY_PREFIX}${activeHash}`);
			}
			this.store.delete(accountKey);
			return 1;
		}

		throw new Error("Unexpected Lua script");
	}
}

function createTestHarness({ yieldBeforeEval = false }: { yieldBeforeEval?: boolean } = {}) {
	const account: Account = {
		id: "11111111-1111-4111-8111-111111111111",
		person_id: "22222222-2222-4222-8222-222222222222",
		email: "patient@example.com",
		email_verified: true,
		password_hash: "initial-hash",
		auth_version: 1,
		role: AccountRole.PATIENT,
		status: AccountStatus.ACTIVE,
		last_login_at: null,
		created_at: new Date("2026-01-01T00:00:00.000Z"),
		updated_at: new Date("2026-01-01T00:00:00.000Z"),
	};

	const issuedTokens: string[] = [];
	let passwordUpdates = 0;
	let sessionsDestroyed = 0;
	let socketsDisconnected = 0;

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

	const fakeDb = {
		async transaction<T>(callback: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
			return await callback(fakeTrx);
		},
	};

	const authService = new AuthService({
		db: fakeDb,
		accountRepo: {
			async findById({ id }) {
				return id === account.id ? { ...account } : undefined;
			},
			async findByEmail({ email }) {
				return email === account.email ? { ...account } : undefined;
			},
			async findWithPerson() {
				throw new Error("Unused in password reset test");
			},
			async updateLastLoginAt() {
				return { ...account };
			},
			async updatePassword({ id, passwordHash }) {
				assert.equal(id, account.id);
				account.password_hash = passwordHash;
				account.auth_version += 1;
				passwordUpdates += 1;
				return { ...account };
			},
		},
		audit: {
			async record() {
				return {} as never;
			},
		},
		mail: {
			async sendPasswordReset({ token }) {
				issuedTokens.push(token);
			},
		},
		destroyAllSessions: async () => {
			sessionsDestroyed += 1;
		},
		disconnectAccount: () => {
			socketsDisconnected += 1;
		},
	});

	const app = express();
	configureTrustProxy(app, 1);
	app.use(attachRequestContext);
	app.use(express.json());

	const controller = new AuthController(authService);
	const router = express.Router();
	router.post("/auth/forgot-password", (req, res) => controller.onForgotPassword(req, res));
	router.post("/auth/reset-password", (req, res) => controller.onResetPassword(req, res));
	app.use(router);
	app.use(errorHandler);

	const tokenRedis = new InMemoryPasswordResetRedis({ yieldBeforeEval });
	setDefaultPasswordResetRedisClient(tokenRedis);

	return {
		app,
		account,
		tokenRedis,
		issuedTokens,
		getPasswordUpdates: () => passwordUpdates,
		getSessionsDestroyed: () => sessionsDestroyed,
		getSocketsDisconnected: () => socketsDisconnected,
	};
}

async function postJson(
	app: express.Express,
	path: string,
	body: Record<string, unknown>,
	ip = "198.51.100.1",
): Promise<{ status: number; body: Record<string, unknown> }> {
	const payload = JSON.stringify(body);
	const socket = new PassThrough() as unknown as Socket;
	Object.defineProperty(socket, "remoteAddress", { value: "127.0.0.1", writable: true, configurable: true });

	const req = new IncomingMessage(socket);
	req.method = "POST";
	req.url = path;
	req.headers = {
		"content-type": "application/json",
		"content-length": String(Buffer.byteLength(payload)),
		"x-forwarded-for": ip,
	};
	req.push(payload);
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

void describe("Password reset token lifecycle integration tests", async () => {
	let rateLimitRedis: InMemoryRateLimitRedis;

	beforeEach(() => {
		rateLimitRedis = new InMemoryRateLimitRedis();
		setDefaultRateLimitRedisClient(rateLimitRedis);
	});

	afterEach(() => {
		setDefaultRateLimitRedisClient(undefined);
		setDefaultPasswordResetRedisClient(undefined);
	});

	await it("stores SHA-256 hashed tokens in Redis (never plaintext) with 15-minute TTL", async () => {
		const { app, account, tokenRedis, issuedTokens } = createTestHarness();

		const res = await postJson(app, "/auth/forgot-password", { email: account.email });
		assert.equal(res.status, 200);
		assert.equal(issuedTokens.length, 1);

		const plaintextToken = issuedTokens[0]!;
		const expectedHash = hashPasswordResetToken(plaintextToken);

		// Verify 15-minute TTL (within 15-30 minutes requirement)
		assert.equal(PASSWORD_RESET_TOKEN_TTL_SECONDS, 15 * 60);

		const tokenEntry = tokenRedis.store.get(`${PASSWORD_RESET_TOKEN_KEY_PREFIX}${expectedHash}`);
		const accountEntry = tokenRedis.store.get(`${PASSWORD_RESET_ACCOUNT_KEY_PREFIX}${account.id}`);
		assert.ok(tokenEntry);
		assert.ok(accountEntry);
		assert.equal(tokenEntry.expiresAt, tokenRedis.nowSeconds + 900);
		assert.equal(accountEntry.value, expectedHash);

		// Ensure plaintext token never appears in any Redis key or value
		for (const [key, entry] of tokenRedis.store.entries()) {
			assert.equal(key.includes(plaintextToken), false);
			assert.equal(entry.value.includes(plaintextToken), false);
		}
	});

	await it("allows only one active password reset token per account", async () => {
		const { app, account, tokenRedis, issuedTokens } = createTestHarness();

		assert.equal(
			(await postJson(app, "/auth/forgot-password", { email: account.email }, "198.51.100.1")).status,
			200,
		);
		assert.equal(
			(await postJson(app, "/auth/forgot-password", { email: account.email }, "198.51.100.2")).status,
			200,
		);
		assert.equal(issuedTokens.length, 2);

		const [firstToken, secondToken] = issuedTokens as [string, string];
		assert.notEqual(firstToken, secondToken);
		assert.equal(tokenRedis.activeTokenKeys().length, 1);

		// First token was revoked when the second was issued
		const firstAttempt = await postJson(app, "/auth/reset-password", {
			token: firstToken,
			password: "NewPassword1!",
		});
		assert.equal(firstAttempt.status, 400);

		// Second (latest) token succeeds
		const secondAttempt = await postJson(app, "/auth/reset-password", {
			token: secondToken,
			password: "NewPassword1!",
		});
		assert.equal(secondAttempt.status, 200);
		assert.equal(account.auth_version, 2);
	});

	await it("rejects expired tokens after 15 minutes", async () => {
		const { app, account, tokenRedis, issuedTokens, getPasswordUpdates } = createTestHarness();

		await postJson(app, "/auth/forgot-password", { email: account.email });
		const token = issuedTokens[0]!;

		// Advance past 15-minute TTL
		tokenRedis.advanceSeconds(15 * 60);

		const res = await postJson(app, "/auth/reset-password", {
			token,
			password: "NewPassword1!",
		});
		assert.equal(res.status, 400);
		assert.equal(getPasswordUpdates(), 0);
		assert.equal(account.auth_version, 1);
	});

	await it("rejects reused tokens after a successful password reset", async () => {
		const { app, account, issuedTokens, getPasswordUpdates, getSessionsDestroyed, getSocketsDisconnected } =
			createTestHarness();

		await postJson(app, "/auth/forgot-password", { email: account.email });
		const token = issuedTokens[0]!;

		const firstUse = await postJson(app, "/auth/reset-password", {
			token,
			password: "NewPassword1!",
		});
		assert.equal(firstUse.status, 200);
		assert.equal(getPasswordUpdates(), 1);
		assert.equal(getSessionsDestroyed(), 1);
		assert.equal(getSocketsDisconnected(), 1);

		const secondUse = await postJson(
			app,
			"/auth/reset-password",
			{
				token,
				password: "AnotherPassword1!",
			},
			"198.51.100.2",
		);
		assert.equal(secondUse.status, 400);
		assert.equal(getPasswordUpdates(), 1);
		assert.equal(account.auth_version, 2);
	});

	await it("invalidates tokens bound to an older auth_version after password change", async () => {
		const { app, account, tokenRedis, issuedTokens, getPasswordUpdates } = createTestHarness();

		await postJson(app, "/auth/forgot-password", { email: account.email });
		const staleToken = issuedTokens[0]!;
		const staleHash = hashPasswordResetToken(staleToken);

		// Simulate password change incrementing auth_version outside the token's own reset flow
		account.auth_version = 2;
		// Even if the Redis entry had not been deleted yet, auth_version mismatch must reject it
		assert.ok(tokenRedis.store.has(`${PASSWORD_RESET_TOKEN_KEY_PREFIX}${staleHash}`));

		const res = await postJson(app, "/auth/reset-password", {
			token: staleToken,
			password: "UnauthorizedChange1!",
		});
		assert.equal(res.status, 400);
		assert.equal(getPasswordUpdates(), 0);
		assert.equal(account.auth_version, 2);
	});

	await it("allows at most one winner when the same reset token is submitted concurrently", async () => {
		const { app, account, issuedTokens, getPasswordUpdates } = createTestHarness({ yieldBeforeEval: true });

		await postJson(app, "/auth/forgot-password", { email: account.email });
		const token = issuedTokens[0]!;

		// Submit 10 concurrent requests across different IPs to bypass IP throttle and test token atomicity
		const responses = await Promise.all(
			Array.from({ length: 10 }, (_, idx) =>
				postJson(
					app,
					"/auth/reset-password",
					{ token, password: `ConcurrentPass${idx}!` },
					`203.0.113.${idx + 1}`,
				),
			),
		);

		const successes = responses.filter((r) => r.status === 200);
		const failures = responses.filter((r) => r.status === 400);

		assert.equal(successes.length, 1);
		assert.equal(failures.length, 9);
		assert.equal(getPasswordUpdates(), 1);
		assert.equal(account.auth_version, 2);
	});
});
