import { isIP } from "node:net";
import type express from "express";

export type TrustProxySetting = boolean | number | string | string[];

const IPV4_MAPPED_PREFIX = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;

/**
 * Parses a TRUST_PROXY environment value into a safe Express `trust proxy` setting.
 * Explicitly rejects `"true"` because trusting an unbounded proxy chain allows
 * trivial `X-Forwarded-For` header spoofing.
 */
export function parseTrustProxy(raw: string | undefined): TrustProxySetting {
	if (raw === undefined || raw.trim() === "") {
		return 1;
	}

	const trimmed = raw.trim();
	const lower = trimmed.toLowerCase();

	if (lower === "true") {
		throw new Error(
			'TRUST_PROXY cannot be "true"; specify a hop count (e.g. "1") or trusted proxy addresses (e.g. "loopback")',
		);
	}

	if (lower === "false") {
		return false;
	}

	if (/^\d+$/.test(trimmed)) {
		const hops = Number(trimmed);
		if (!Number.isSafeInteger(hops) || hops < 0) {
			throw new Error(`Invalid TRUST_PROXY hop count: "${trimmed}"`);
		}
		return hops;
	}

	if (trimmed.includes(",")) {
		const entries = trimmed
			.split(",")
			.map((part) => part.trim())
			.filter((part) => part.length > 0);
		if (entries.length === 0) {
			throw new Error("TRUST_PROXY list must contain at least one trusted proxy entry");
		}
		return entries;
	}

	return trimmed;
}

/**
 * Applies the validated `trust proxy` configuration to an Express application.
 */
export function configureTrustProxy(app: express.Application, setting: TrustProxySetting): void {
	if (setting === true) {
		throw new Error('Express "trust proxy" must not be set to boolean true');
	}
	app.set("trust proxy", setting);
}

/**
 * Normalizes client IP addresses so IPv4-mapped IPv6 addresses (`::ffff:127.0.0.1`)
 * and mixed-case IPv6 addresses map consistently to the same rate-limit bucket.
 */
export function normalizeClientIp(ip: string | undefined): string {
	if (!ip) return "unknown";

	const trimmed = ip.trim();
	if (!trimmed) return "unknown";

	const mappedMatch = IPV4_MAPPED_PREFIX.exec(trimmed);
	const candidate = mappedMatch?.[1] ?? trimmed;

	if (isIP(candidate) === 0) {
		return "unknown";
	}

	return candidate.toLowerCase();
}
