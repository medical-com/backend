import { randomUUID } from "node:crypto";
import type { CookieOptions } from "express";
import { config } from "@/core/config";
import { AppError } from "@/core/errors/app-error";

const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;
const SESSION_KEY_PREFIX = "session:";

export const SESSION_COOKIE_NAME = "sid";

export const SESSION_COOKIE_OPTIONS: CookieOptions = {
	httpOnly: true,
	sameSite: "lax",
	secure: config.env === "production",
	maxAge: SESSION_TTL_SECONDS * 1000,
};

export type Session = {
	userId: string;
	authVersion: number;
};

export interface SessionRedisClient {
	set(key: string, value: string, mode: "EX", duration: number): Promise<unknown>;
	get(key: string): Promise<string | null>;
	del(...keys: string[]): Promise<number>;
	keys(pattern: string): Promise<string[]>;
	pipeline(): {
		del(key: string): unknown;
		exec(): Promise<unknown>;
	};
}

let cachedDefaultRedis: SessionRedisClient | undefined;
let overrideDefaultRedis: SessionRedisClient | undefined;

/**
 * Overrides the default Redis client used by the session store (primarily for tests).
 * Pass `undefined` to restore the default Redis client.
 */
export function setDefaultSessionRedisClient(client: SessionRedisClient | undefined): void {
	overrideDefaultRedis = client;
}

async function getRedisClient(explicit?: SessionRedisClient): Promise<SessionRedisClient> {
	if (explicit) return explicit;
	if (overrideDefaultRedis) return overrideDefaultRedis;
	if (!cachedDefaultRedis) {
		const module = await import("@/core/infrastructure/redis");
		cachedDefaultRedis = module.default;
	}
	return cachedDefaultRedis;
}

function isValidSessionPayload(value: unknown): value is Session {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Record<string, unknown>;
	return (
		typeof candidate.userId === "string" &&
		candidate.userId.length > 0 &&
		typeof candidate.authVersion === "number" &&
		Number.isInteger(candidate.authVersion) &&
		candidate.authVersion >= 1
	);
}

/**
 * Creates a new Redis-backed session bound to the authoritative `authVersion`
 * of the user's account.
 */
export async function createSession(
	userId: string,
	authVersion: number,
	redisClient?: SessionRedisClient,
): Promise<string> {
	if (!Number.isInteger(authVersion) || authVersion < 1) {
		throw new Error("Session authVersion must be a positive integer");
	}

	const sessionId = randomUUID();
	const session: Session = { userId, authVersion };
	const client = await getRedisClient(redisClient);

	await client.set(`${SESSION_KEY_PREFIX}${sessionId}`, JSON.stringify(session), "EX", SESSION_TTL_SECONDS);

	return sessionId;
}

/**
 * Retrieves a session from Redis. Legacy or malformed sessions lacking a valid
 * `authVersion` are rejected and deleted on a best-effort basis.
 * Throws `AppError(503)` on Redis infrastructure failures so callers fail closed.
 */
export async function getSession(sessionId: string, redisClient?: SessionRedisClient): Promise<Session | undefined> {
	const client = await getRedisClient(redisClient);
	const key = `${SESSION_KEY_PREFIX}${sessionId}`;

	let raw: string | null;
	try {
		raw = await client.get(key);
	} catch {
		throw new AppError("Authentication service unavailable", 503, true);
	}

	if (!raw) return undefined;

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		await bestEffortDeleteKey(client, key);
		return undefined;
	}

	if (!isValidSessionPayload(parsed)) {
		await bestEffortDeleteKey(client, key);
		return undefined;
	}

	return parsed;
}

export async function destroySession(sessionId: string, redisClient?: SessionRedisClient): Promise<void> {
	const client = await getRedisClient(redisClient);
	await client.del(`${SESSION_KEY_PREFIX}${sessionId}`);
}

export async function destroyAllSessionsForUser(userId: string, redisClient?: SessionRedisClient): Promise<void> {
	const client = await getRedisClient(redisClient);
	const keys = await client.keys(`${SESSION_KEY_PREFIX}*`);
	const pipeline = client.pipeline();
	let deletions = 0;

	for (const key of keys) {
		const raw = await client.get(key);
		if (!raw) continue;

		try {
			const parsed = JSON.parse(raw) as Partial<Session>;
			if (parsed.userId === userId) {
				pipeline.del(key);
				deletions += 1;
			}
		} catch {
			// Skip corrupted session payloads without aborting cleanup of valid sessions
		}
	}

	if (deletions > 0) {
		await pipeline.exec();
	}
}

async function bestEffortDeleteKey(client: SessionRedisClient, key: string): Promise<void> {
	try {
		await client.del(key);
	} catch {
		console.error("Failed to delete invalid or outdated session");
	}
}
