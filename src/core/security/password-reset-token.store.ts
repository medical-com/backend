import { createHash, randomUUID } from "node:crypto";

export const PASSWORD_RESET_TOKEN_TTL_SECONDS = 15 * 60;
export const PASSWORD_RESET_TOKEN_KEY_PREFIX = "password_reset_token:";
export const PASSWORD_RESET_ACCOUNT_KEY_PREFIX = "password_reset_account:";

export interface PasswordResetRedisClient {
	eval(script: string, numkeys: number, ...args: (string | number)[]): Promise<unknown>;
}

export interface PasswordResetTokenPayload {
	accountId: string;
	authVersion: number;
}

export const CREATE_PASSWORD_RESET_TOKEN_LUA = `
local account_key = KEYS[1]
local token_key = KEYS[2]
local token_hash = ARGV[1]
local payload = ARGV[2]
local ttl_seconds = tonumber(ARGV[3])

if not ttl_seconds or ttl_seconds < 1 then
	return redis.error_reply("ERR invalid ttl_seconds")
end

local previous_hash = redis.call("GET", account_key)
if previous_hash and previous_hash ~= "" then
	redis.call("DEL", "${PASSWORD_RESET_TOKEN_KEY_PREFIX}" .. previous_hash)
end

redis.call("SET", token_key, payload, "EX", ttl_seconds)
redis.call("SET", account_key, token_hash, "EX", ttl_seconds)

return 1
`.trim();

export const CONSUME_PASSWORD_RESET_TOKEN_LUA = `
local token_key = KEYS[1]
local token_hash = ARGV[1]

local payload = redis.call("GET", token_key)
if not payload then
	return nil
end

redis.call("DEL", token_key)

local decoded = cjson.decode(payload)
if decoded and decoded.accountId then
	local account_key = "${PASSWORD_RESET_ACCOUNT_KEY_PREFIX}" .. tostring(decoded.accountId)
	local active_hash = redis.call("GET", account_key)
	if active_hash == token_hash then
		redis.call("DEL", account_key)
	end
end

return payload
`.trim();

export const INVALIDATE_PASSWORD_RESET_TOKEN_LUA = `
local account_key = KEYS[1]

local active_hash = redis.call("GET", account_key)
if active_hash and active_hash ~= "" then
	redis.call("DEL", "${PASSWORD_RESET_TOKEN_KEY_PREFIX}" .. active_hash)
end

redis.call("DEL", account_key)

return 1
`.trim();

let cachedDefaultRedis: PasswordResetRedisClient | undefined;
let overrideDefaultRedis: PasswordResetRedisClient | undefined;

/**
 * Overrides the default Redis client used by the password reset token store
 * (primarily for tests). Pass `undefined` to restore the default client.
 */
export function setDefaultPasswordResetRedisClient(client: PasswordResetRedisClient | undefined): void {
	overrideDefaultRedis = client;
}

async function getRedisClient(explicit?: PasswordResetRedisClient): Promise<PasswordResetRedisClient> {
	if (explicit) return explicit;
	if (overrideDefaultRedis) return overrideDefaultRedis;
	if (!cachedDefaultRedis) {
		const module = await import("@/core/infrastructure/redis");
		cachedDefaultRedis = module.default;
	}
	return cachedDefaultRedis;
}

/**
 * Hashes a plaintext password reset token using SHA-256 so raw tokens are
 * never persisted in Redis.
 */
export function hashPasswordResetToken(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

/**
 * Issues a new single-use password reset token bound to `accountId` and
 * `authVersion`, atomically revoking any previously active token for the account.
 */
export async function issuePasswordResetToken(
	data: { accountId: string; authVersion: number; ttlSeconds?: number },
	redisClient?: PasswordResetRedisClient,
): Promise<string> {
	const ttlSeconds = data.ttlSeconds ?? PASSWORD_RESET_TOKEN_TTL_SECONDS;
	const token = randomUUID();
	const tokenHash = hashPasswordResetToken(token);
	const payload: PasswordResetTokenPayload = {
		accountId: data.accountId,
		authVersion: data.authVersion,
	};

	const client = await getRedisClient(redisClient);
	await client.eval(
		CREATE_PASSWORD_RESET_TOKEN_LUA,
		2,
		`${PASSWORD_RESET_ACCOUNT_KEY_PREFIX}${data.accountId}`,
		`${PASSWORD_RESET_TOKEN_KEY_PREFIX}${tokenHash}`,
		tokenHash,
		JSON.stringify(payload),
		ttlSeconds,
	);

	return token;
}

/**
 * Atomically consumes a password reset token by its SHA-256 hash and returns
 * its bound `{ accountId, authVersion }` payload, or `undefined` if missing/expired.
 */
export async function consumePasswordResetToken(
	token: string,
	redisClient?: PasswordResetRedisClient,
): Promise<PasswordResetTokenPayload | undefined> {
	const tokenHash = hashPasswordResetToken(token);
	const client = await getRedisClient(redisClient);

	const raw = await client.eval(
		CONSUME_PASSWORD_RESET_TOKEN_LUA,
		1,
		`${PASSWORD_RESET_TOKEN_KEY_PREFIX}${tokenHash}`,
		tokenHash,
	);

	if (typeof raw !== "string" || raw.length === 0) {
		return undefined;
	}

	try {
		const parsed = JSON.parse(raw) as Partial<PasswordResetTokenPayload>;
		if (
			typeof parsed.accountId !== "string" ||
			parsed.accountId.length === 0 ||
			typeof parsed.authVersion !== "number" ||
			!Number.isInteger(parsed.authVersion)
		) {
			return undefined;
		}
		return {
			accountId: parsed.accountId,
			authVersion: parsed.authVersion,
		};
	} catch {
		return undefined;
	}
}

/**
 * Revokes any active password reset token for the given account.
 */
export async function invalidatePasswordResetTokenForAccount(
	accountId: string,
	redisClient?: PasswordResetRedisClient,
): Promise<void> {
	const client = await getRedisClient(redisClient);
	await client.eval(INVALIDATE_PASSWORD_RESET_TOKEN_LUA, 1, `${PASSWORD_RESET_ACCOUNT_KEY_PREFIX}${accountId}`);
}
