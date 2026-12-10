import type { RequestHandler } from "express";
import { AppError } from "@/core/errors/app-error";
import { SESSION_COOKIE_NAME } from "@/core/security/session.store";
import { resolveSessionAccount } from "@/core/security/session-auth";

// Populates req.account when a valid session cookie is present. Does not reject
// unauthenticated requests - pair with requireAuth on routes that need an account.
// Fails closed if session or account verification encounters an infrastructure error.

export const attachUser: RequestHandler = async (req, _res, next) => {
	const sessionId = req.cookies?.[SESSION_COOKIE_NAME];

	if (typeof sessionId === "string" && sessionId) {
		try {
			req.account = await resolveSessionAccount(sessionId);
		} catch (error) {
			console.error("Failed to verify session auth state", {
				errorName: error instanceof Error ? error.name : "UnknownError",
			});

			throw error instanceof AppError ? error : new AppError("Authentication service unavailable", 503);
		}
	}

	next();
};
