import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, it } from "node:test";
import express from "express";
import { setDefaultRateLimitRedisClient } from "@/core/http/decorators/throttle";
import { AppError } from "@/core/errors/app-error";
import { errorHandler } from "@/core/http/middleware/error-handler";
import { attachRequestContext } from "@/core/http/middleware/request-context";
import { configureTrustProxy, parseTrustProxy, type TrustProxySetting } from "@/core/security/trust-proxy";
import { AccountRole } from "@/database/types";
import AuthController from "@/modules/auth/auth.controller";
import type AuthService from "@/modules/auth/auth.service";
import { InMemoryRateLimitRedis } from "@/tests/helpers/in-memory-redis";

interface DispatchResult {
	status: number;
	headers: Record<string, string>;
	body: Record<string, unknown>;
}

function createClientAccount(email: string) {
	return {
		id: "acc-1",
		firstName: "Jan",
		lastName: "Kowalski",
		pesel: "90010112345",
		email,
		emailVerified: true,
		phone: "+48500600701",
		dateOfBirth: new Date("1990-01-01"),
		role: AccountRole.PATIENT,
		createdAt: new Date("2026-01-01T00:00:00.000Z"),
	};
}

function createFakeAuthService(overrides: Partial<AuthService> = {}): AuthService {
	return {
		async register() {
			return true;
		},
		async login({ email }: { email: string; password: string }) {
			return {
				clientAccount: createClientAccount(email),
				sessionId: "sess-1",
			};
		},
		async confirmEmail() {
			return true;
		},
		async forgotPassword() {
			return true;
		},
		async resetPassword() {
			return true;
		},
		...overrides,
	} as unknown as AuthService;
}

function createAuthTestApp({
	trustProxy = 1,
	authService = createFakeAuthService(),
}: {
	trustProxy?: TrustProxySetting;
	authService?: AuthService;
} = {}): express.Express {
	const app = express();
	configureTrustProxy(app, trustProxy);
	app.use(attachRequestContext);
	app.use(express.json());

	const controller = new AuthController(authService);
	const router = express.Router();
	router.post("/auth/register", (req, res) => controller.onRegister(req, res));
	router.post("/auth/login", (req, res) => controller.onLogin(req, res));
	router.post("/auth/confirm-email", (req, res) => controller.onConfirmEmail(req, res));
	router.post("/auth/forgot-password", (req, res) => controller.onForgotPassword(req, res));
	router.post("/auth/reset-password", (req, res) => controller.onResetPassword(req, res));

	app.use(router);
	app.use(errorHandler);
	return app;
}

async function dispatchJsonRequest(
	app: express.Express,
	options: {
		method: "POST";
		path: string;
		body: Record<string, unknown>;
		remoteAddress?: string;
		headers?: Record<string, string>;
	},
): Promise<DispatchResult> {
	const payload = JSON.stringify(options.body);
	const socket = new PassThrough() as unknown as Socket;
	Object.defineProperty(socket, "remoteAddress", {
		value: options.remoteAddress ?? "127.0.0.1",
		writable: true,
		configurable: true,
	});

	const req = new IncomingMessage(socket);
	req.method = options.method;
	req.url = options.path;
	req.headers = {
		"content-type": "application/json",
		"content-length": String(Buffer.byteLength(payload)),
		...options.headers,
	};
	req.push(payload);
	req.push(null);

	const res = new ServerResponse(req);
	const chunks: Buffer[] = [];

	const appendChunk = (chunk: unknown) => {
		if (Buffer.isBuffer(chunk)) {
			chunks.push(chunk);
		} else if (typeof chunk === "string") {
			chunks.push(Buffer.from(chunk));
		} else if (chunk instanceof Uint8Array) {
			chunks.push(Buffer.from(chunk));
		}
	};

	return await new Promise<DispatchResult>((resolve, reject) => {
		res.write = ((chunk: unknown) => {
			appendChunk(chunk);
			return true;
		}) as typeof res.write;

		res.end = ((chunk?: unknown) => {
			appendChunk(chunk);

			const rawHeaders = res.getHeaders();
			const headers: Record<string, string> = {};
			for (const [key, value] of Object.entries(rawHeaders)) {
				if (value !== undefined) {
					headers[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
				}
			}

			const rawBody = Buffer.concat(chunks).toString("utf8");
			let parsedBody: Record<string, unknown> = {};
			if (rawBody.length > 0) {
				try {
					parsedBody = JSON.parse(rawBody) as Record<string, unknown>;
				} catch (error) {
					reject(error);
					return res;
				}
			}

			resolve({
				status: res.statusCode,
				headers,
				body: parsedBody,
			});
			return res;
		}) as typeof res.end;

		app(req as unknown as express.Request, res as unknown as express.Response, (err: unknown) => {
			if (err) reject(err);
		});
	});
}

void describe("Auth multi-strategy rate limiting integration tests", async () => {
	let redis: InMemoryRateLimitRedis;

	beforeEach(() => {
		redis = new InMemoryRateLimitRedis();
		setDefaultRateLimitRedisClient(redis);
	});

	afterEach(() => {
		setDefaultRateLimitRedisClient(undefined);
	});

	await it("enforces IP-based rate limiting across distinct accounts on login", async () => {
		const app = createAuthTestApp({
			authService: createFakeAuthService({
				async login() {
					throw new AppError("Invalid email or password", 401);
				},
			}),
		});

		for (let i = 0; i < 20; i += 1) {
			const res = await dispatchJsonRequest(app, {
				method: "POST",
				path: "/auth/login",
				body: { email: `user${i}@example.com`, password: "wrong-password" },
				headers: { "x-forwarded-for": "198.51.100.10" },
			});
			assert.equal(res.status, 401);
		}

		const blocked = await dispatchJsonRequest(app, {
			method: "POST",
			path: "/auth/login",
			body: { email: "fresh.user@example.com", password: "wrong-password" },
			headers: { "x-forwarded-for": "198.51.100.10" },
		});
		assert.equal(blocked.status, 429);
		assert.ok(Number(blocked.headers["retry-after"]) >= 1);

		// Different IP is unaffected
		const otherIpApp = createAuthTestApp();
		const allowedFromOtherIp = await dispatchJsonRequest(otherIpApp, {
			method: "POST",
			path: "/auth/login",
			body: { email: "fresh.user@example.com", password: "ValidPassword1!" },
			headers: { "x-forwarded-for": "198.51.100.11" },
		});
		assert.equal(allowedFromOtherIp.status, 200);
	});

	await it("enforces account-based rate limiting with normalized emails across distributed IPs", async () => {
		const app = createAuthTestApp({
			authService: createFakeAuthService({
				async login() {
					throw new AppError("Invalid email or password", 401);
				},
			}),
		});

		const emailVariants = [
			"Victim.User@Example.COM",
			"  victim.user@example.com  ",
			"VICTIM.USER@example.com",
			"victim.user@EXAMPLE.COM",
			"Victim.user@example.Com",
		];

		for (let i = 0; i < 10; i += 1) {
			const res = await dispatchJsonRequest(app, {
				method: "POST",
				path: "/auth/login",
				body: { email: emailVariants[i % emailVariants.length]!, password: "wrong-password" },
				headers: { "x-forwarded-for": `203.0.113.${i + 1}` },
			});
			assert.equal(res.status, 401);
		}

		// 11th attempt from a brand-new IP is blocked by account-based limit
		const blocked = await dispatchJsonRequest(app, {
			method: "POST",
			path: "/auth/login",
			body: { email: "victim.user@example.com", password: "wrong-password" },
			headers: { "x-forwarded-for": "203.0.113.99" },
		});
		assert.equal(blocked.status, 429);
		assert.ok(Number(blocked.headers["retry-after"]) >= 1);
	});

	await it("enforces combined IP + account limit without locking out legitimate users on another IP", async () => {
		let shouldFail = true;
		const app = createAuthTestApp({
			authService: createFakeAuthService({
				async login({ email }) {
					if (shouldFail) {
						throw new AppError("Invalid email or password", 401);
					}
					return {
						clientAccount: createClientAccount(email),
						sessionId: "sess-1",
					};
				},
			}),
		});

		// Attacker on IP .50 sends 5 bad attempts -> hits ip_account limit (5), not account limit (10)
		for (let i = 0; i < 5; i += 1) {
			const res = await dispatchJsonRequest(app, {
				method: "POST",
				path: "/auth/login",
				body: { email: "alice@example.com", password: "bad" },
				headers: { "x-forwarded-for": "192.0.2.50" },
			});
			assert.equal(res.status, 401);
		}

		// Repeated attempts from attacker IP .50 are blocked by ip_account without exhausting account limit
		for (let i = 0; i < 10; i += 1) {
			const blocked = await dispatchJsonRequest(app, {
				method: "POST",
				path: "/auth/login",
				body: { email: "alice@example.com", password: "bad" },
				headers: { "x-forwarded-for": "192.0.2.50" },
			});
			assert.equal(blocked.status, 429);
		}

		// Different account from same attacker IP .50 still works (IP limit is 20)
		shouldFail = false;
		const otherAccountRes = await dispatchJsonRequest(app, {
			method: "POST",
			path: "/auth/login",
			body: { email: "bob@example.com", password: "GoodPassword1!" },
			headers: { "x-forwarded-for": "192.0.2.50" },
		});
		assert.equal(otherAccountRes.status, 200);

		// Legitimate Alice from a different IP .51 can still log in!
		const legitimateAliceRes = await dispatchJsonRequest(app, {
			method: "POST",
			path: "/auth/login",
			body: { email: "alice@example.com", password: "GoodPassword1!" },
			headers: { "x-forwarded-for": "192.0.2.51" },
		});
		assert.equal(legitimateAliceRes.status, 200);
	});

	await it("prevents permanent account lockouts via fixed-window expiration and success reset", async () => {
		let shouldFail = true;
		const app = createAuthTestApp({
			authService: createFakeAuthService({
				async login({ email }) {
					if (shouldFail) {
						throw new AppError("Invalid email or password", 401);
					}
					return {
						clientAccount: createClientAccount(email),
						sessionId: "sess-1",
					};
				},
			}),
		});

		// Exhaust global account limit (10) from distributed IPs
		for (let i = 0; i < 10; i += 1) {
			const res = await dispatchJsonRequest(app, {
				method: "POST",
				path: "/auth/login",
				body: { email: "locktest@example.com", password: "bad" },
				headers: { "x-forwarded-for": `198.51.100.${i + 1}` },
			});
			assert.equal(res.status, 401);
		}

		// Sustained attacker traffic at 14 minutes must NOT extend the 15-minute window
		redis.advanceTime(14 * 60 * 1000);
		const stillBlocked = await dispatchJsonRequest(app, {
			method: "POST",
			path: "/auth/login",
			body: { email: "locktest@example.com", password: "bad" },
			headers: { "x-forwarded-for": "198.51.100.200" },
		});
		assert.equal(stillBlocked.status, 429);

		// At 15 minutes total, the window expires (never permanent lockout)
		redis.advanceTime(60 * 1000);
		shouldFail = false;

		// User has 4 failed attempts, then succeeds on 5th -> clears account + ip_account counters
		shouldFail = true;
		for (let i = 0; i < 4; i += 1) {
			const res = await dispatchJsonRequest(app, {
				method: "POST",
				path: "/auth/login",
				body: { email: "locktest@example.com", password: "bad" },
				headers: { "x-forwarded-for": "198.51.100.201" },
			});
			assert.equal(res.status, 401);
		}

		shouldFail = false;
		const success = await dispatchJsonRequest(app, {
			method: "POST",
			path: "/auth/login",
			body: { email: "locktest@example.com", password: "CorrectPassword1!" },
			headers: { "x-forwarded-for": "198.51.100.201" },
		});
		assert.equal(success.status, 200);

		// Because successful login reset account and ip_account counters, user can log in again immediately
		for (let i = 0; i < 3; i += 1) {
			const nextLogin = await dispatchJsonRequest(app, {
				method: "POST",
				path: "/auth/login",
				body: { email: "locktest@example.com", password: "CorrectPassword1!" },
				headers: { "x-forwarded-for": "198.51.100.201" },
			});
			assert.equal(nextLogin.status, 200);
		}
	});

	await it("applies multi-strategy rate limits to password reset endpoints", async () => {
		const app = createAuthTestApp();

		// /auth/forgot-password: ip_account=3, account=5, ip=10
		for (let i = 0; i < 3; i += 1) {
			const res = await dispatchJsonRequest(app, {
				method: "POST",
				path: "/auth/forgot-password",
				body: { email: "Reset.Target@Example.com" },
				headers: { "x-forwarded-for": "192.0.2.10" },
			});
			assert.equal(res.status, 200);
		}
		const ipAccountBlocked = await dispatchJsonRequest(app, {
			method: "POST",
			path: "/auth/forgot-password",
			body: { email: "reset.target@example.com" },
			headers: { "x-forwarded-for": "192.0.2.10" },
		});
		assert.equal(ipAccountBlocked.status, 429);
		assert.ok(Number(ipAccountBlocked.headers["retry-after"]) >= 1);

		// Two more distributed IPs reach account limit (5)
		for (let i = 0; i < 2; i += 1) {
			const res = await dispatchJsonRequest(app, {
				method: "POST",
				path: "/auth/forgot-password",
				body: { email: "reset.target@example.com" },
				headers: { "x-forwarded-for": `192.0.2.${20 + i}` },
			});
			assert.equal(res.status, 200);
		}
		const accountBlocked = await dispatchJsonRequest(app, {
			method: "POST",
			path: "/auth/forgot-password",
			body: { email: "reset.target@example.com" },
			headers: { "x-forwarded-for": "192.0.2.99" },
		});
		assert.equal(accountBlocked.status, 429);

		// /auth/reset-password: backwards-compatible without email (IP limit 5) and supports optional email
		const failingResetApp = createAuthTestApp({
			authService: createFakeAuthService({
				async resetPassword() {
					throw new AppError("Invalid or expired reset token", 400);
				},
			}),
		});
		for (let i = 0; i < 5; i += 1) {
			const res = await dispatchJsonRequest(failingResetApp, {
				method: "POST",
				path: "/auth/reset-password",
				body: {
					token: "550e8400-e29b-41d4-a716-446655440000",
					password: "NewPassword1!",
				},
				headers: { "x-forwarded-for": "198.51.100.77" },
			});
			assert.equal(res.status, 400);
		}
		const resetIpBlocked = await dispatchJsonRequest(failingResetApp, {
			method: "POST",
			path: "/auth/reset-password",
			body: {
				token: "550e8400-e29b-41d4-a716-446655440000",
				password: "NewPassword1!",
			},
			headers: { "x-forwarded-for": "198.51.100.77" },
		});
		assert.equal(resetIpBlocked.status, 429);
		assert.ok(Number(resetIpBlocked.headers["retry-after"]) >= 1);
	});

	await it("applies rate limits to email verification and registration endpoints", async () => {
		const failingConfirmApp = createAuthTestApp({
			authService: createFakeAuthService({
				async confirmEmail() {
					throw new AppError("Invalid or expired verification token", 400);
				},
			}),
		});

		// /auth/confirm-email enforces IP limit (5) even without email field
		for (let i = 0; i < 5; i += 1) {
			const res = await dispatchJsonRequest(failingConfirmApp, {
				method: "POST",
				path: "/auth/confirm-email",
				body: { token: "123456" },
				headers: { "x-forwarded-for": "203.0.113.44" },
			});
			assert.equal(res.status, 400);
		}
		const confirmBlocked = await dispatchJsonRequest(failingConfirmApp, {
			method: "POST",
			path: "/auth/confirm-email",
			body: { token: "123456" },
			headers: { "x-forwarded-for": "203.0.113.44" },
		});
		assert.equal(confirmBlocked.status, 429);
		assert.ok(Number(confirmBlocked.headers["retry-after"]) >= 1);

		// /auth/register enforces account-based limit (5) across distributed IPs for normalized email
		const registerApp = createAuthTestApp();
		const registerPayload = {
			firstName: "Jan",
			lastName: "Kowalski",
			pesel: "90010112345",
			dateOfBirth: "1990-01-01",
			phoneNumber: "+48500600701",
			password: "StrongPassword1!",
		};

		for (let i = 0; i < 5; i += 1) {
			const res = await dispatchJsonRequest(registerApp, {
				method: "POST",
				path: "/auth/register",
				body: { ...registerPayload, email: i % 2 === 0 ? "NewUser@Example.COM" : "newuser@example.com" },
				headers: { "x-forwarded-for": `203.0.113.${120 + i}` },
			});
			assert.equal(res.status, 201);
		}

		const registerAccountBlocked = await dispatchJsonRequest(registerApp, {
			method: "POST",
			path: "/auth/register",
			body: { ...registerPayload, email: "newuser@example.com" },
			headers: { "x-forwarded-for": "203.0.113.250" },
		});
		assert.equal(registerAccountBlocked.status, 429);
	});

	await it("verifies Express trust proxy prevents X-Forwarded-For spoofing and normalizes IPv4-mapped IPv6", async () => {
		assert.throws(() => parseTrustProxy("true"), /cannot be "true"/);
		assert.equal(parseTrustProxy(undefined), 1);
		assert.equal(parseTrustProxy("false"), false);
		assert.equal(parseTrustProxy("2"), 2);
		assert.deepEqual(parseTrustProxy("loopback, uniquelocal"), ["loopback", "uniquelocal"]);

		// With trust proxy = 1 (behind 1 reverse proxy), rightmost proxy-appended IP is trusted,
		// so changing leftmost spoofed X-Forwarded-For values does not bypass the rate limit.
		const singleProxyApp = createAuthTestApp({ trustProxy: 1 });
		for (let i = 0; i < 5; i += 1) {
			const res = await dispatchJsonRequest(singleProxyApp, {
				method: "POST",
				path: "/auth/login",
				body: { email: "spoof-check@example.com", password: "ValidPassword1!" },
				remoteAddress: "::ffff:127.0.0.1",
				headers: { "x-forwarded-for": `198.51.100.${i + 1}, 203.0.113.88` },
			});
			// 5 succeed because login succeeds and resets account/ip_account; test with failing service below
			assert.equal(res.status, 200);
		}

		const failingProxyApp = createAuthTestApp({
			trustProxy: 1,
			authService: createFakeAuthService({
				async login() {
					throw new AppError("Invalid email or password", 401);
				},
			}),
		});

		for (let i = 0; i < 5; i += 1) {
			const res = await dispatchJsonRequest(failingProxyApp, {
				method: "POST",
				path: "/auth/login",
				body: { email: "proxytest@example.com", password: "wrong" },
				remoteAddress: "::ffff:127.0.0.1",
				headers: { "x-forwarded-for": `10.9.9.${i + 1}, 203.0.113.77` },
			});
			assert.equal(res.status, 401);
		}

		const spoofAttempt = await dispatchJsonRequest(failingProxyApp, {
			method: "POST",
			path: "/auth/login",
			body: { email: "proxytest@example.com", password: "wrong" },
			remoteAddress: "127.0.0.1",
			headers: { "x-forwarded-for": "10.9.9.250, ::ffff:203.0.113.77" },
		});
		assert.equal(spoofAttempt.status, 429);

		// With trust proxy = false, X-Forwarded-For is ignored completely (direct connection IP is used)
		const directApp = createAuthTestApp({
			trustProxy: false,
			authService: createFakeAuthService({
				async login() {
					throw new AppError("Invalid email or password", 401);
				},
			}),
		});

		for (let i = 0; i < 5; i += 1) {
			const res = await dispatchJsonRequest(directApp, {
				method: "POST",
				path: "/auth/login",
				body: { email: "direct@example.com", password: "wrong" },
				remoteAddress: "::ffff:192.0.2.15",
				headers: { "x-forwarded-for": `198.51.100.${i + 1}` },
			});
			assert.equal(res.status, 401);
		}

		const directBlocked = await dispatchJsonRequest(directApp, {
			method: "POST",
			path: "/auth/login",
			body: { email: "direct@example.com", password: "wrong" },
			remoteAddress: "192.0.2.15",
			headers: { "x-forwarded-for": "198.51.100.200" },
		});
		assert.equal(directBlocked.status, 429);
	});
});
