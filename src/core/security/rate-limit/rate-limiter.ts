import { createHash } from "node:crypto";
import { AppError } from "@/core/errors/app-error";

export type RateLimitStrategy = "ip" | "account" | "ip_account";

export interface RateLimitRule {
	strategy: RateLimitStrategy;
	limit: number;
	windowMs: number;
}

export interface RateLimitRedisClient {
	eval(script: string, numkeys: number, ...args: (string | number)[]): Promise<unknown>;
	del?(...keys: string[]): Promise<number>;
}

export interface RateLimitCheckOptions {
	redisClient: RateLimitRedisClient;
	key: string;
	limit: number;
	windowMs: number;
}

export interface RateLimitCheckResult {
	allowed: boolean;
	count: number;
	ttlMs: number;
}

/**
 * Error thrown when the Redis backing store fails or returns an invalid
 * response during rate-limit evaluation.
 */
export class RateLimitStoreError extends AppError {
	constructor(message = "Rate limiting service unavailable", cause?: unknown) {
		super(message, 503, true);
		this.name = "RateLimitStoreError";
		this.cause = cause;
	}
}

/**
 * Atomically checks and increments a fixed-window rate-limit counter in Redis
 * while guaranteeing that every key has a finite expiration time.
 *
 * Returns `[allowed (0|1), count, ttlMs]`.
 */
export const ATOMIC_RATE_LIMIT_LUA_SCRIPT = `
local key = KEYS[1]
local limit = tonumber(ARGV[1])
local window_ms = tonumber(ARGV[2])

if not limit or limit < 1 or not window_ms or window_ms < 1 then
	return redis.error_reply("ERR invalid rate limit arguments")
end

local current = redis.call("GET", key)
local current_count = current and tonumber(current) or 0

if current_count >= limit then
	local ttl = redis.call("PTTL", key)
	if ttl < 0 then
		redis.call("PEXPIRE", key, window_ms)
		ttl = window_ms
	end
	return { 0, current_count, ttl }
end

local count = redis.call("INCR", key)
local ttl = redis.call("PTTL", key)
if count == 1 or ttl < 0 then
	redis.call("PEXPIRE", key, window_ms)
	ttl = window_ms
end

return { 1, count, ttl }
`.trim();

/**
 * Normalizes an email address for consistent account-based rate limiting.
 */
export function normalizeEmail(email: string): string {
	return email.trim().toLowerCase();
}

/**
 * Produces a fixed-length, PII-free digest for an already normalized email address.
 */
export function hashAccountIdentifier(normalizedEmail: string): string {
	return createHash("sha256").update(normalizedEmail).digest("hex");
}

/**
 * Builds the Redis key for a specific rate limiting strategy.
 * Returns `undefined` when an account-scoped strategy lacks an account hash.
 */
export function buildRateLimitKey(options: {
	endpointId: string;
	strategy: RateLimitStrategy;
	ip: string;
	accountHash?: string;
}): string | undefined {
	const { endpointId, strategy, ip, accountHash } = options;

	switch (strategy) {
		case "ip":
			return `throttle:${endpointId}:ip:${ip}`;
		case "account":
			return accountHash ? `throttle:${endpointId}:account:${accountHash}` : undefined;
		case "ip_account":
			return accountHash ? `throttle:${endpointId}:ip_account:${ip}:${accountHash}` : undefined;
	}
}

function parseRateLimitEvalResult(raw: unknown): RateLimitCheckResult {
	if (!Array.isArray(raw) || raw.length < 3) {
		throw new Error("Invalid rate limit Lua script response from Redis");
	}

	const allowedFlag = Number(raw[0]);
	const count = Number(raw[1]);
	const ttlMs = Number(raw[2]);

	if (
		(allowedFlag !== 0 && allowedFlag !== 1) ||
		!Number.isFinite(count) ||
		count < 0 ||
		!Number.isFinite(ttlMs) ||
		ttlMs < 0
	) {
		throw new Error("Invalid rate limit Lua script response values from Redis");
	}

	return {
		allowed: allowedFlag === 1,
		count,
		ttlMs,
	};
}

/**
 * Evaluates and consumes one unit against a Redis-backed rate limit window
 * using an atomic Lua script.
 */
export async function consumeRateLimit({
	redisClient,
	key,
	limit,
	windowMs,
}: RateLimitCheckOptions): Promise<RateLimitCheckResult> {
	if (!Number.isInteger(limit) || limit < 1) {
		throw new Error("Rate limit must be a positive integer");
	}
	if (!Number.isInteger(windowMs) || windowMs < 1) {
		throw new Error("Rate limit windowMs must be a positive integer");
	}

	let rawResult: unknown;
	try {
		rawResult = await redisClient.eval(ATOMIC_RATE_LIMIT_LUA_SCRIPT, 1, key, limit, windowMs);
	} catch (error) {
		throw new RateLimitStoreError("Rate limiting service unavailable", error);
	}

	try {
		return parseRateLimitEvalResult(rawResult);
	} catch (error) {
		throw new RateLimitStoreError("Rate limiting service unavailable", error);
	}
}

/**
 * Best-effort cleanup of rate-limit keys (for example after successful login)
 * so legitimate users are not locked out after recovering valid credentials.
 */
export async function resetRateLimitKeys(redisClient: RateLimitRedisClient, keys: readonly string[]): Promise<void> {
	if (keys.length === 0 || !redisClient.del) {
		return;
	}

	try {
		await redisClient.del(...keys);
	} catch (error) {
		console.error("Failed to reset rate limit keys:", { keys, error });
	}
}
