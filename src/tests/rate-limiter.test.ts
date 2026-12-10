import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AppError } from "@/core/errors/app-error";
import {
	ATOMIC_RATE_LIMIT_LUA_SCRIPT,
	buildRateLimitKey,
	consumeRateLimit,
	hashAccountIdentifier,
	normalizeEmail,
	RateLimitStoreError,
	type RateLimitRedisClient,
} from "@/core/security/rate-limit/rate-limiter";
import { InMemoryRateLimitRedis } from "./helpers/in-memory-redis";

void describe("consumeRateLimit (atomic Redis Lua rate limiter)", async () => {
	await it("executes a single atomic Lua eval and attaches expiration on first request", async () => {
		const redis = new InMemoryRateLimitRedis();

		const first = await consumeRateLimit({
			redisClient: redis,
			key: "throttle:auth.login:ip:127.0.0.1",
			limit: 3,
			windowMs: 5000,
		});

		assert.deepEqual(first, { allowed: true, count: 1, ttlMs: 5000 });
		assert.equal(redis.evalCalls.length, 1);
		assert.equal(redis.evalCalls[0]?.script, ATOMIC_RATE_LIMIT_LUA_SCRIPT);

		const entry = redis.getEntry("throttle:auth.login:ip:127.0.0.1");
		assert.ok(entry);
		assert.equal(entry.count, 1);
		assert.equal(entry.expiresAt, redis.nowMs + 5000);
	});

	await it("ensures every rate limit key has an expiration even if pre-existing key lacked TTL", async () => {
		const redis = new InMemoryRateLimitRedis();

		redis.seedKeyWithoutTtl("throttle:legacy.under:ip:127.0.0.1", 1);
		const underResult = await consumeRateLimit({
			redisClient: redis,
			key: "throttle:legacy.under:ip:127.0.0.1",
			limit: 3,
			windowMs: 2000,
		});
		assert.deepEqual(underResult, { allowed: true, count: 2, ttlMs: 2000 });
		assert.equal(redis.getEntry("throttle:legacy.under:ip:127.0.0.1")?.expiresAt, redis.nowMs + 2000);

		redis.seedKeyWithoutTtl("throttle:legacy.over:ip:127.0.0.1", 3);
		const overResult = await consumeRateLimit({
			redisClient: redis,
			key: "throttle:legacy.over:ip:127.0.0.1",
			limit: 3,
			windowMs: 2000,
		});
		assert.deepEqual(overResult, { allowed: false, count: 3, ttlMs: 2000 });
		assert.equal(redis.getEntry("throttle:legacy.over:ip:127.0.0.1")?.expiresAt, redis.nowMs + 2000);
	});

	await it("preserves fixed-window TTL across requests and resets after expiration", async () => {
		const redis = new InMemoryRateLimitRedis();
		const key = "throttle:dashboard.doctor.list:ip:10.0.0.5";

		const r1 = await consumeRateLimit({ redisClient: redis, key, limit: 2, windowMs: 1000 });
		assert.deepEqual(r1, { allowed: true, count: 1, ttlMs: 1000 });

		redis.advanceTime(400);
		const r2 = await consumeRateLimit({ redisClient: redis, key, limit: 2, windowMs: 1000 });
		assert.deepEqual(r2, { allowed: true, count: 2, ttlMs: 600 });

		redis.advanceTime(200);
		const blocked = await consumeRateLimit({ redisClient: redis, key, limit: 2, windowMs: 1000 });
		assert.deepEqual(blocked, { allowed: false, count: 2, ttlMs: 400 });

		// Blocked requests must never extend expiration (prevent permanent lockouts)
		redis.advanceTime(399);
		const stillBlocked = await consumeRateLimit({ redisClient: redis, key, limit: 2, windowMs: 1000 });
		assert.deepEqual(stillBlocked, { allowed: false, count: 2, ttlMs: 1 });

		redis.advanceTime(1);
		assert.equal(redis.getEntry(key), undefined);

		const afterExpiry = await consumeRateLimit({ redisClient: redis, key, limit: 2, windowMs: 1000 });
		assert.deepEqual(afterExpiry, { allowed: true, count: 1, ttlMs: 1000 });
		assert.equal(redis.getEntry(key)?.expiresAt, redis.nowMs + 1000);
	});

	await it("enforces exact limit under concurrent requests and assigns finite expiration", async () => {
		const redis = new InMemoryRateLimitRedis({ yieldBeforeEval: true });
		const key = "throttle:auth.register:ip:192.168.1.10";
		const limit = 5;
		const windowMs = 3000;

		const results = await Promise.all(
			Array.from({ length: 30 }, () =>
				consumeRateLimit({
					redisClient: redis,
					key,
					limit,
					windowMs,
				}),
			),
		);

		const allowed = results.filter((r) => r.allowed);
		const blocked = results.filter((r) => !r.allowed);

		assert.equal(allowed.length, limit);
		assert.equal(blocked.length, 25);
		assert.deepEqual(
			allowed.map((r) => r.count).sort((a, b) => a - b),
			[1, 2, 3, 4, 5],
		);
		for (const item of blocked) {
			assert.equal(item.count, limit);
			assert.equal(item.ttlMs, windowMs);
		}

		const stored = redis.getEntry(key);
		assert.ok(stored);
		assert.equal(stored.count, limit);
		assert.equal(stored.expiresAt, redis.nowMs + windowMs);
	});

	await it("isolates concurrent requests across different keys", async () => {
		const redis = new InMemoryRateLimitRedis({ yieldBeforeEval: true });
		const keys = ["throttle:ep1:ip:10.0.0.1", "throttle:ep1:ip:10.0.0.2", "throttle:ep2:ip:10.0.0.1"];

		const allResults = await Promise.all(
			keys.flatMap((key) =>
				Array.from({ length: 5 }, () =>
					consumeRateLimit({
						redisClient: redis,
						key,
						limit: 3,
						windowMs: 1000,
					}).then((res) => ({ key, res })),
				),
			),
		);

		for (const key of keys) {
			const forKey = allResults.filter((item) => item.key === key).map((item) => item.res);
			assert.equal(forKey.filter((r) => r.allowed).length, 3);
			assert.equal(forKey.filter((r) => !r.allowed).length, 2);
		}
	});

	await it("normalizes emails consistently for account and ip_account keys", () => {
		const a = normalizeEmail("  User.Name@Example.COM ");
		const b = normalizeEmail("user.name@example.com");
		assert.equal(a, "user.name@example.com");
		assert.equal(a, b);

		const hashA = hashAccountIdentifier(a);
		const hashB = hashAccountIdentifier(b);
		assert.equal(hashA, hashB);

		assert.equal(
			buildRateLimitKey({ endpointId: "auth.login", strategy: "account", ip: "127.0.0.1", accountHash: hashA }),
			`throttle:auth.login:account:${hashA}`,
		);
		assert.equal(
			buildRateLimitKey({
				endpointId: "auth.login",
				strategy: "ip_account",
				ip: "127.0.0.1",
				accountHash: hashA,
			}),
			`throttle:auth.login:ip_account:127.0.0.1:${hashA}`,
		);
		assert.equal(
			buildRateLimitKey({ endpointId: "auth.login", strategy: "account", ip: "127.0.0.1" }),
			undefined,
		);
	});

	await it("wraps Redis command errors explicitly in RateLimitStoreError (503 AppError)", async () => {
		const failingRedis: RateLimitRedisClient = {
			async eval() {
				throw new Error("ECONNREFUSED 127.0.0.1:6379");
			},
		};

		await assert.rejects(
			() =>
				consumeRateLimit({
					redisClient: failingRedis,
					key: "throttle:auth.login:ip:127.0.0.1",
					limit: 5,
					windowMs: 1000,
				}),
			(err: unknown) => {
				assert.ok(err instanceof RateLimitStoreError);
				assert.ok(err instanceof AppError);
				assert.equal(err.statusCode, 503);
				assert.equal(err.isOperational, true);
				assert.ok(err.cause instanceof Error);
				assert.match(err.cause.message, /ECONNREFUSED/);
				return true;
			},
		);
	});

	await it("rejects malformed Redis Lua responses explicitly with RateLimitStoreError", async () => {
		const malformedPayloads: unknown[] = [null, "OK", [1, 2], [2, 1, 1000], [1, "bad", 1000], [1, 1, -1]];

		for (const payload of malformedPayloads) {
			const weirdRedis: RateLimitRedisClient = {
				async eval() {
					return payload;
				},
			};

			await assert.rejects(
				() =>
					consumeRateLimit({
						redisClient: weirdRedis,
						key: "throttle:auth.login:ip:127.0.0.1",
						limit: 5,
						windowMs: 1000,
					}),
				(err: unknown) => err instanceof RateLimitStoreError && err.statusCode === 503,
			);
		}
	});
});
