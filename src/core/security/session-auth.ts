import { getSession } from "./session.store";
import { AccountStatus } from "@/database/types";
import { accountRepository } from "@/database/repositories";
import type { Account } from "@/database/types";

export async function resolveSessionAccount(sessionId: string): Promise<Account | undefined> {
	const session = await getSession(sessionId);
	if (!session) return undefined;

	const account = await accountRepository.findById({
		id: session.userId,
	});

	if (!account) return undefined;

	if (account.status !== AccountStatus.ACTIVE) return undefined;

	if (!account.email_verified) return undefined;

	return account;
}
