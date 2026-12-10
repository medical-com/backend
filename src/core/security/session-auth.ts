import { destroySession, getSession } from "./session.store";
import { AccountStatus } from "@/database/types";
import { accountRepository } from "@/database/repositories";
import type { Account } from "@/database/types";

export interface SessionAuthDeps {
	getSession: typeof getSession;
	destroySession: typeof destroySession;
	findAccountById: typeof accountRepository.findById;
}

const defaultDeps: SessionAuthDeps = {
	getSession,
	destroySession,
	findAccountById: (data) => accountRepository.findById(data),
};

async function bestEffortDestroySession(sessionId: string, destroyFn: typeof destroySession): Promise<void> {
	try {
		await destroyFn(sessionId);
	} catch {
		console.error("Failed to invalidate outdated session");
	}
}

/**
 * Resolves the authoritative account for `sessionId` by verifying both the
 * Redis session payload (including `authVersion`) and the current `auth_version`
 * in PostgreSQL. Fails closed if Redis or PostgreSQL cannot be queried.
 */
export async function resolveSessionAccount(
	sessionId: string,
	deps: Partial<SessionAuthDeps> = {},
): Promise<Account | undefined> {
	const activeDeps = { ...defaultDeps, ...deps };

	const session = await activeDeps.getSession(sessionId);
	if (!session) return undefined;

	const account = await activeDeps.findAccountById({
		id: session.userId,
	});

	if (!account) {
		await bestEffortDestroySession(sessionId, activeDeps.destroySession);
		return undefined;
	}

	if (account.auth_version !== session.authVersion) {
		await bestEffortDestroySession(sessionId, activeDeps.destroySession);
		return undefined;
	}

	if (account.status !== AccountStatus.ACTIVE) return undefined;

	if (!account.email_verified) return undefined;

	return account;
}
