import type { RequestHandler } from "express";
import { SESSION_COOKIE_NAME } from "@/core/security/session.store";
import { resolveSessionAccount } from "@/core/security/session-auth";

// Populates req.account when a valid session cookie is present. Does not reject
// unauthenticated requests - pair with requireAuth on routes that need an account.

export const attachUser: RequestHandler = async (req, _res, next) => {
	const sessionId = req.cookies?.[SESSION_COOKIE_NAME];

	if (typeof sessionId === "string" && sessionId) req.account = await resolveSessionAccount(sessionId);

	next();
};
