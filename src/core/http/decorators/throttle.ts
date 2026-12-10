import type express from "express";
import { AppError } from "@/core/errors/app-error";
import {
	buildRateLimitKey,
	consumeRateLimit,
	hashAccountIdentifier,
	normalizeEmail,
	RateLimitStoreError,
	resetRateLimitKeys,
	type RateLimitRedisClient,
	type RateLimitRule,
	type RateLimitStrategy,
} from "@/core/security/rate-limit/rate-limiter";
import { normalizeClientIp } from "@/core/security/trust-proxy";

type HandlerMethod = (req: express.Request, res: express.Response, ...args: any[]) => any;

export interface ThrottleOptions {
	identifier?: string;
	limit?: number;
	windowMs?: number;
	rules?: readonly RateLimitRule[];
	resetOnSuccess?: readonly RateLimitStrategy[];
	extractEmail?: (req: express.Request) => string | undefined;
	failOpen?: boolean;
	redisClient?: RateLimitRedisClient;
}

let cachedDefaultRedis: RateLimitRedisClient | undefined;
let overrideDefaultRedis: RateLimitRedisClient | undefined;

/**
 * Overrides the default Redis client used by `@Throttle` when `redisClient` is
 * not explicitly passed (primarily for integration tests). Pass `undefined` to restore.
 */
export function setDefaultRateLimitRedisClient(client: RateLimitRedisClient | undefined): void {
	overrideDefaultRedis = client;
}

async function getDefaultRedisClient(): Promise<RateLimitRedisClient> {
	if (overrideDefaultRedis) {
		return overrideDefaultRedis;
	}
	if (!cachedDefaultRedis) {
		const module = await import("@/core/infrastructure/redis");
		cachedDefaultRedis = module.default;
	}
	return cachedDefaultRedis;
}

function getControllerName(instance: unknown): string | undefined {
	if (typeof instance === "function") {
		return instance.name || undefined;
	}
	if (instance !== null && typeof instance === "object") {
		const ctorName = instance.constructor?.name;
		if (ctorName && ctorName !== "Object") {
			return ctorName;
		}
	}
	return undefined;
}

function resolveEndpointIdentifier(
	explicitIdentifier: string | undefined,
	instance: unknown,
	methodName: string,
	req: express.Request,
): string {
	if (explicitIdentifier !== undefined) {
		return explicitIdentifier.trim();
	}

	const controllerName = getControllerName(instance);
	if (controllerName) {
		return `${controllerName}.${methodName}`;
	}

	const routePath = typeof req.route?.path === "string" ? req.route.path : undefined;
	if (routePath) {
		return `${req.method}:${req.baseUrl ?? ""}${routePath}:${methodName}`;
	}

	return methodName;
}

function defaultExtractEmail(req: express.Request): string | undefined {
	const body = req.body as Record<string, unknown> | undefined;
	if (body && typeof body.email === "string") {
		const normalized = normalizeEmail(body.email);
		return normalized.length > 0 ? normalized : undefined;
	}
	return undefined;
}

function resolveRules(options: ThrottleOptions): readonly RateLimitRule[] {
	if (options.rules !== undefined) {
		if (options.limit !== undefined || options.windowMs !== undefined) {
			throw new Error("Throttle cannot combine rules with top-level limit/windowMs");
		}
		if (options.rules.length === 0) {
			throw new Error("Throttle rules must contain at least one rule");
		}
		for (const rule of options.rules) {
			if (!Number.isInteger(rule.limit) || rule.limit < 1) {
				throw new Error("Throttle limit must be a positive integer");
			}
			if (!Number.isInteger(rule.windowMs) || rule.windowMs < 1) {
				throw new Error("Throttle windowMs must be a positive integer");
			}
		}
		return options.rules;
	}

	if (options.limit === undefined || options.windowMs === undefined) {
		throw new Error("Throttle requires either rules or both limit and windowMs");
	}
	if (!Number.isInteger(options.limit) || options.limit < 1) {
		throw new Error("Throttle limit must be a positive integer");
	}
	if (!Number.isInteger(options.windowMs) || options.windowMs < 1) {
		throw new Error("Throttle windowMs must be a positive integer");
	}

	return [{ strategy: "ip", limit: options.limit, windowMs: options.windowMs }];
}

export function Throttle(options: ThrottleOptions) {
	const { identifier, resetOnSuccess, extractEmail = defaultExtractEmail, failOpen = false, redisClient } = options;

	if (identifier !== undefined && identifier.trim().length === 0) {
		throw new Error("Throttle identifier must be a non-empty string");
	}

	const rules = resolveRules(options);

	return (target: HandlerMethod, context: ClassMethodDecoratorContext) => {
		const method = String(context.name);

		return async function (this: unknown, req: express.Request, res: express.Response, ...args: any[]) {
			const ip = normalizeClientIp(req.ip);
			const endpointId = resolveEndpointIdentifier(identifier, this, method, req);

			const rawEmail = extractEmail(req);
			const normalizedEmail = rawEmail ? normalizeEmail(rawEmail) : undefined;
			const accountHash =
				normalizedEmail && normalizedEmail.length > 0 ? hashAccountIdentifier(normalizedEmail) : undefined;

			const evaluatedTargets: Array<{ strategy: RateLimitStrategy; key: string; rule: RateLimitRule }> = [];
			for (const rule of rules) {
				const key = buildRateLimitKey({ endpointId, strategy: rule.strategy, ip, accountHash });
				if (key) {
					evaluatedTargets.push({ strategy: rule.strategy, key, rule });
				}
			}

			let blockedTtlMs: number | undefined;
			let activeClient: RateLimitRedisClient | undefined;
			let redisFailed = false;

			try {
				activeClient = redisClient ?? (await getDefaultRedisClient());

				for (const entry of evaluatedTargets) {
					const checkResult = await consumeRateLimit({
						redisClient: activeClient,
						key: entry.key,
						limit: entry.rule.limit,
						windowMs: entry.rule.windowMs,
					});

					if (!checkResult.allowed) {
						blockedTtlMs = checkResult.ttlMs;
						break;
					}
				}
			} catch (error) {
				redisFailed = true;
				const cause = error instanceof RateLimitStoreError ? error.cause : error;
				console.error("Rate limiter Redis failure:", { endpointId, ip, error: cause });

				if (!failOpen) {
					if (error instanceof RateLimitStoreError) {
						throw error;
					}
					throw new RateLimitStoreError("Rate limiting service unavailable", error);
				}
			}

			if (!redisFailed && blockedTtlMs !== undefined) {
				const retryAfter = Math.max(1, Math.ceil(blockedTtlMs / 1000));

				res.setHeader("Retry-After", retryAfter);

				throw new AppError("Too many requests. Please try again later.", 429);
			}

			const response = await target.call(this, req, res, ...args);

			if (!redisFailed && activeClient && resetOnSuccess && resetOnSuccess.length > 0) {
				const keysToReset = resetOnSuccess
					.map((strategy) => buildRateLimitKey({ endpointId, strategy, ip, accountHash }))
					.filter((key): key is string => key !== undefined);

				await resetRateLimitKeys(activeClient, keysToReset);
			}

			return response;
		};
	};
}
