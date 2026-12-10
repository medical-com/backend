import assert from "node:assert/strict";
import type { RateLimitRedisClient } from "@/core/security/rate-limit/rate-limiter";

export interface StoredRateLimitEntry {
	count: number;
	expiresAt: number | null;
}

/**
 * Deterministic in-memory Redis Lua simulator that executes the atomic
 * rate-limit script semantics in single-threaded order while supporting
 * controllable time progression, key deletion, and optional async yields.
 */
export class InMemoryRateLimitRedis implements RateLimitRedisClient {
	readonly store = new Map<string, StoredRateLimitEntry>();
	readonly evalCalls: Array<{ script: string; numkeys: number; key: string; limit: number; windowMs: number }> = [];
	readonly keysSeen: string[] = [];
	nowMs = 1_000_000;
	private readonly yieldBeforeEval: boolean;

	constructor({ yieldBeforeEval = false }: { yieldBeforeEval?: boolean } = {}) {
		this.yieldBeforeEval = yieldBeforeEval;
	}

	advanceTime(ms: number): void {
		this.nowMs += ms;
	}

	seedKeyWithoutTtl(key: string, count: number): void {
		this.store.set(key, { count, expiresAt: null });
	}

	getEntry(key: string): StoredRateLimitEntry | undefined {
		const entry = this.store.get(key);
		if (!entry) return undefined;
		if (entry.expiresAt !== null && this.nowMs >= entry.expiresAt) {
			this.store.delete(key);
			return undefined;
		}
		return entry;
	}

	async del(...keys: string[]): Promise<number> {
		let deleted = 0;
		for (const key of keys) {
			if (this.store.delete(key)) {
				deleted += 1;
			}
		}
		return deleted;
	}

	async eval(script: string, numkeys: number, ...args: (string | number)[]): Promise<unknown> {
		if (this.yieldBeforeEval) {
			await Promise.resolve();
		}

		assert.equal(numkeys, 1);
		const key = String(args[0]);
		const limit = Number(args[1]);
		const windowMs = Number(args[2]);

		this.keysSeen.push(key);
		this.evalCalls.push({ script, numkeys, key, limit, windowMs });

		if (!Number.isFinite(limit) || limit < 1 || !Number.isFinite(windowMs) || windowMs < 1) {
			throw new Error("ERR invalid rate limit arguments");
		}

		const existing = this.getEntry(key);
		const currentCount = existing ? existing.count : 0;

		if (currentCount >= limit) {
			let ttl = existing!.expiresAt === null ? -1 : Math.max(0, existing!.expiresAt - this.nowMs);
			if (ttl < 0) {
				existing!.expiresAt = this.nowMs + windowMs;
				ttl = windowMs;
			}
			return [0, currentCount, ttl];
		}

		const nextCount = currentCount + 1;
		const entry: StoredRateLimitEntry = existing ?? { count: 0, expiresAt: null };
		entry.count = nextCount;
		this.store.set(key, entry);

		let ttl = entry.expiresAt === null ? -1 : Math.max(0, entry.expiresAt - this.nowMs);
		if (nextCount === 1 || ttl < 0) {
			entry.expiresAt = this.nowMs + windowMs;
			ttl = windowMs;
		}

		return [1, nextCount, ttl];
	}
}
