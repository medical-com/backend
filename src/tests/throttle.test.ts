import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type express from "express";
import { Throttle } from "@/core/http/decorators/throttle";
import { AppError } from "@/core/errors/app-error";
import { RateLimitStoreError, type RateLimitRedisClient } from "@/core/security/rate-limit/rate-limiter";
import { InMemoryRateLimitRedis } from "./helpers/in-memory-redis";

function createMockRequest(overrides: Partial<express.Request> = {}): express.Request {
	return {
		ip: "127.0.0.1",
		method: "GET",
		baseUrl: "",
		...overrides,
	} as express.Request;
}

function createMockResponse() {
	const headers = new Map<string, string | number | readonly string[]>();
	const res = {
		setHeader(name: string, value: string | number | readonly string[]) {
			headers.set(name.toLowerCase(), value);
			return res;
		},
		getHeader(name: string) {
			return headers.get(name.toLowerCase());
		},
	};
	return res as unknown as express.Response & {
		getHeader(name: string): string | number | readonly string[] | undefined;
	};
}

function collectControllerFiles(dir: string): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const fullPath = join(dir, entry.name);
		if (entry.isDirectory()) {
			files.push(...collectControllerFiles(fullPath));
		} else if (entry.name.endsWith(".controller.ts")) {
			files.push(fullPath);
		}
	}
	return files;
}

void describe("@Throttle decorator", async () => {
	await it("prevents key collisions across different controllers sharing the same method name", async () => {
		const redis = new InMemoryRateLimitRedis();

		class FirstController {
			@Throttle({ limit: 1, windowMs: 1000, redisClient: redis })
			async findOne(_req: express.Request, _res: express.Response) {
				return "first";
			}
		}

		class SecondController {
			@Throttle({ limit: 1, windowMs: 1000, redisClient: redis })
			async findOne(_req: express.Request, _res: express.Response) {
				return "second";
			}
		}

		const first = new FirstController();
		const second = new SecondController();

		assert.equal(await first.findOne(createMockRequest(), createMockResponse()), "first");
		assert.equal(await second.findOne(createMockRequest(), createMockResponse()), "second");

		assert.deepEqual(redis.keysSeen, [
			"throttle:FirstController.findOne:ip:127.0.0.1",
			"throttle:SecondController.findOne:ip:127.0.0.1",
		]);

		await assert.rejects(
			() => first.findOne(createMockRequest(), createMockResponse()),
			(err: unknown) => err instanceof AppError && err.statusCode === 429,
		);
	});

	await it("uses explicit unique endpoint identifiers when configured", async () => {
		const redis = new InMemoryRateLimitRedis();

		class EndpointsController {
			@Throttle({ limit: 1, windowMs: 1000, identifier: "custom.endpoint.alpha", redisClient: redis })
			async handle(_req: express.Request, _res: express.Response) {
				return "alpha";
			}

			@Throttle({ limit: 1, windowMs: 1000, identifier: "custom.endpoint.beta", redisClient: redis })
			async handleOther(_req: express.Request, _res: express.Response) {
				return "beta";
			}
		}

		const ctrl = new EndpointsController();
		assert.equal(await ctrl.handle(createMockRequest(), createMockResponse()), "alpha");
		assert.equal(await ctrl.handleOther(createMockRequest(), createMockResponse()), "beta");

		assert.deepEqual(redis.keysSeen, [
			"throttle:custom.endpoint.alpha:ip:127.0.0.1",
			"throttle:custom.endpoint.beta:ip:127.0.0.1",
		]);
	});

	await it("preserves Retry-After header in seconds when rate limit is exceeded", async () => {
		const redis = new InMemoryRateLimitRedis();

		class RetryHeaderController {
			@Throttle({ limit: 1, windowMs: 2500, identifier: "test.retryAfter", redisClient: redis })
			async ping(_req: express.Request, _res: express.Response) {
				return "pong";
			}
		}

		const ctrl = new RetryHeaderController();
		await ctrl.ping(createMockRequest(), createMockResponse());

		redis.advanceTime(100);
		const res1 = createMockResponse();
		await assert.rejects(
			() => ctrl.ping(createMockRequest(), res1),
			(err: unknown) =>
				err instanceof AppError &&
				err.statusCode === 429 &&
				err.message === "Too many requests. Please try again later.",
		);
		assert.equal(res1.getHeader("Retry-After"), 3);

		redis.advanceTime(2250);
		const res2 = createMockResponse();
		await assert.rejects(
			() => ctrl.ping(createMockRequest(), res2),
			(err: unknown) => err instanceof AppError && err.statusCode === 429,
		);
		assert.equal(res2.getHeader("Retry-After"), 1);
	});

	await it("handles concurrent requests atomically and enforces expiration", async () => {
		const redis = new InMemoryRateLimitRedis({ yieldBeforeEval: true });
		let handlerExecutions = 0;

		class ConcurrentController {
			@Throttle({ limit: 4, windowMs: 1500, identifier: "test.concurrent", redisClient: redis })
			async submit(_req: express.Request, _res: express.Response) {
				handlerExecutions += 1;
				return handlerExecutions;
			}
		}

		const ctrl = new ConcurrentController();
		const responses = Array.from({ length: 20 }, () => createMockResponse());

		const settled = await Promise.allSettled(
			responses.map((res) => ctrl.submit(createMockRequest({ ip: "203.0.113.9" }), res)),
		);

		const fulfilled = settled.filter((s) => s.status === "fulfilled");
		const rejected = settled.filter((s): s is PromiseRejectedResult => s.status === "rejected");

		assert.equal(fulfilled.length, 4);
		assert.equal(handlerExecutions, 4);
		assert.equal(rejected.length, 16);

		let blockedWithHeader = 0;
		for (let i = 0; i < settled.length; i += 1) {
			if (settled[i]?.status === "rejected") {
				const reason = (settled[i] as PromiseRejectedResult).reason;
				assert.ok(reason instanceof AppError);
				assert.equal(reason.statusCode, 429);
				assert.equal(responses[i]?.getHeader("Retry-After"), 2);
				blockedWithHeader += 1;
			}
		}
		assert.equal(blockedWithHeader, 16);

		redis.advanceTime(1500);
		const recovered = await ctrl.submit(createMockRequest({ ip: "203.0.113.9" }), createMockResponse());
		assert.equal(recovered, 5);
	});

	await it("handles Redis failures explicitly (fail-closed 503 by default, fail-open when configured)", async () => {
		const brokenRedis: RateLimitRedisClient = {
			async eval() {
				throw new Error("Redis connection timed out");
			},
		};

		let closedHandlerCalled = false;
		let openHandlerCalled = false;

		class FailureController {
			@Throttle({ limit: 5, windowMs: 1000, identifier: "test.failClosed", redisClient: brokenRedis })
			async strictEndpoint(_req: express.Request, _res: express.Response) {
				closedHandlerCalled = true;
				return "ok";
			}

			@Throttle({
				limit: 5,
				windowMs: 1000,
				identifier: "test.failOpen",
				failOpen: true,
				redisClient: brokenRedis,
			})
			async lenientEndpoint(_req: express.Request, _res: express.Response) {
				openHandlerCalled = true;
				return "ok-open";
			}
		}

		const ctrl = new FailureController();
		const originalConsoleError = console.error;
		const loggedErrors: unknown[][] = [];
		console.error = (...args: unknown[]) => {
			loggedErrors.push(args);
		};

		try {
			await assert.rejects(
				() => ctrl.strictEndpoint(createMockRequest(), createMockResponse()),
				(err: unknown) => err instanceof RateLimitStoreError && err.statusCode === 503,
			);
			assert.equal(closedHandlerCalled, false);

			const openResult = await ctrl.lenientEndpoint(createMockRequest(), createMockResponse());
			assert.equal(openResult, "ok-open");
			assert.equal(openHandlerCalled, true);
			assert.equal(loggedErrors.length, 2);
		} finally {
			console.error = originalConsoleError;
		}
	});

	await it("does not mask controller handler errors as Redis failures", async () => {
		const redis = new InMemoryRateLimitRedis();

		class DomainErrorController {
			@Throttle({ limit: 5, windowMs: 1000, identifier: "test.domainError", redisClient: redis })
			async fail(_req: express.Request, _res: express.Response) {
				throw new AppError("Validation failed", 400);
			}
		}

		const ctrl = new DomainErrorController();
		await assert.rejects(
			() => ctrl.fail(createMockRequest(), createMockResponse()),
			(err: unknown) => err instanceof AppError && err.statusCode === 400 && !(err instanceof RateLimitStoreError),
		);
	});

	await it("rejects invalid decorator options at registration time", () => {
		assert.throws(() => Throttle({ limit: 0, windowMs: 1000 }), /positive integer/);
		assert.throws(() => Throttle({ limit: 1, windowMs: 0 }), /positive integer/);
		assert.throws(() => Throttle({ limit: 1, windowMs: 1000, identifier: "   " }), /non-empty string/);
		assert.throws(() => Throttle({ rules: [] }), /at least one rule/);
		assert.throws(() => Throttle({ limit: 1, windowMs: 1000, rules: [{ strategy: "ip", limit: 1, windowMs: 1000 }] }), /cannot combine/);
	});

	await it("ensures all controller @Throttle decorators define unique endpoint identifiers", () => {
		const modulesDir = join(process.cwd(), "src", "modules");
		const controllerFiles = collectControllerFiles(modulesDir);
		assert.ok(controllerFiles.length > 0);

		const seenIdentifiers = new Map<string, string>();
		for (const filePath of controllerFiles) {
			const content = readFileSync(filePath, "utf8");
			const throttleMatches = content.matchAll(/@Throttle\(\{[\s\S]*?\}\)\n\s*(?:async\s+)?[A-Za-z0-9_]+\(/g);
			for (const match of throttleMatches) {
				const idMatch = match[0].match(/identifier:\s*"([^"]+)"/);
				assert.ok(idMatch && idMatch[1], `Missing explicit identifier in ${filePath}: ${match[0]}`);
				const id = idMatch[1];
				assert.equal(
					seenIdentifiers.has(id),
					false,
					`Duplicate @Throttle identifier "${id}" found in ${filePath} (already in ${seenIdentifiers.get(id)})`,
				);
				seenIdentifiers.set(id, filePath);
			}
		}
	});
});
