import { randomInt } from "node:crypto";
import type { Knex } from "knex";

import db from "@/database";

import { AppError } from "@/core/errors/app-error";
import { hashPassword, verifyPassword } from "@/core/security/password";
import { createSession, getSession, destroyAllSessionsForUser, destroySession } from "@/core/security/session.store";

import {
	AccountRole,
	AccountStatus,
	AuditAction,
	AuditActorType,
	AuditEntityType,
	AuditOutcome,
} from "@/database/types";

import type { Account } from "@/database/types";
import type { ClientAccount } from "@/types/client/account.type";
import { accountRepository, patientRepository } from "@/database/repositories";

import redis from "@/core/infrastructure/redis";
import { mailService } from "@/core/infrastructure/mail";
import { createPerson } from "../../core/services/person.service";
import { auditService } from "@/core/services/audit.service";
import { socketSessionService } from "@/core/socket/socket-session.service";
import {
	consumePasswordResetToken,
	invalidatePasswordResetTokenForAccount,
	issuePasswordResetToken,
} from "@/core/security/password-reset-token.store";

export interface AuthServiceDeps {
	db: { transaction: <T>(callback: (trx: Knex.Transaction) => Promise<T>) => Promise<T> };
	accountRepo: Pick<
		typeof accountRepository,
		"findById" | "findByEmail" | "findWithPerson" | "updateLastLoginAt" | "updatePassword"
	>;
	audit: Pick<typeof auditService, "record">;
	mail: Pick<typeof mailService, "sendPasswordReset">;
	createSession: typeof createSession;
	getSession: typeof getSession;
	destroySession: typeof destroySession;
	destroyAllSessions: typeof destroyAllSessionsForUser;
	disconnectAccount: typeof socketSessionService.disconnectAccount;
	disconnectSession: typeof socketSessionService.disconnectSession;
	invalidateResetToken: typeof invalidatePasswordResetTokenForAccount;
}

export default class AuthService {
	private readonly deps: AuthServiceDeps;

	constructor(deps: Partial<AuthServiceDeps> = {}) {
		this.deps = {
			db,
			accountRepo: accountRepository,
			audit: auditService,
			mail: mailService,
			createSession,
			getSession,
			destroySession,
			destroyAllSessions: destroyAllSessionsForUser,
			disconnectAccount: (accountId: string) => socketSessionService.disconnectAccount(accountId),
			disconnectSession: (sessionId: string) => socketSessionService.disconnectSession(sessionId),
			invalidateResetToken: invalidatePasswordResetTokenForAccount,
			...deps,
		};
	}

	async register(data: {
		firstName: string;
		lastName: string;
		email: string;
		pesel: string;
		dateOfBirth: string;
		phoneNumber: string;
		password: string;
	}): Promise<boolean> {
		const passwordHash = await hashPassword(data.password);

		const account = await db
			.transaction(async (trx) => {
				const person = await createPerson(
					{
						...data,
						phone: data.phoneNumber,
					},
					trx,
				);

				await patientRepository.insert({ person_id: person.id }, trx);

				const account = await accountRepository.insert(
					{
						person_id: person.id,
						email: data.email,
						email_verified: false,
						password_hash: passwordHash,
						role: AccountRole.PATIENT,
						status: AccountStatus.ACTIVE,
					},
					trx,
				);

				await auditService.record(
					{
						action: AuditAction.ACCOUNT_CREATED,
						actorType: AuditActorType.ANONYMOUS,
						entityType: AuditEntityType.ACCOUNT,
						entityId: account.id,
						metadata: {
							source: "self_registration",
						},
					},
					trx,
				);

				return account;
			})
			.catch(async (error) => {
				await this.recordFailure(AuditAction.ACCOUNT_CREATED, "registration_failed");

				throw error;
			});

		const token = await this.createEmailVerificationToken({
			accountId: account.id,
		});

		await mailService.sendEmailVerification({
			email: account.email,
			token,
		});

		return true;
	}

	async login(data: {
		email: string;
		password: string;
	}): Promise<{ clientAccount: ClientAccount; sessionId: string }> {
		const exist = await this.deps.accountRepo.findByEmail({
			email: data.email,
		});

		if (!exist || !(await verifyPassword(data.password, exist.password_hash))) {
			await this.recordFailure(AuditAction.LOGIN, "invalid_credentials", exist?.id);

			throw new AppError("Invalid email or password", 401);
		}

		if (exist.status !== AccountStatus.ACTIVE) {
			await this.recordFailure(AuditAction.LOGIN, "account_inactive", exist.id);

			throw new AppError("Account is not active", 403);
		}

		if (!exist.email_verified) {
			await this.recordFailure(AuditAction.LOGIN, "email_not_verified", exist.id);

			throw new AppError("Please verify your email before logging in", 403);
		}

		const account = await this.deps.accountRepo.findWithPerson({
			accountId: exist.id,
		});

		if (!account) {
			await this.recordFailure(AuditAction.LOGIN, "account_not_found", exist.id);

			throw new AppError("Account not found", 404);
		}

		const sessionId = await this.deps.createSession(account.id, account.auth_version);

		try {
			await this.deps.db.transaction(async (trx) => {
				await this.deps.accountRepo.updateLastLoginAt({ id: account.id }, trx);

				await this.deps.audit.record(
					{
						action: AuditAction.LOGIN,
						actorType: AuditActorType.ACCOUNT,
						actorId: account.id,
						actorRole: account.role,
						entityType: AuditEntityType.ACCOUNT,
						entityId: account.id,
					},
					trx,
				);
			});
		} catch (error) {
			try {
				await this.deps.destroySession(sessionId);
			} catch {
				console.error("Failed to destroy session after login rollback");
			}

			await this.recordFailure(AuditAction.LOGIN, "login_transaction_failed", account.id);

			throw error;
		}

		const clientAccount: ClientAccount = {
			id: account.id,
			firstName: account.person.first_name,
			lastName: account.person.last_name,
			pesel: account.person.pesel,
			email: account.email,
			emailVerified: account.email_verified,
			phone: account.person.phone,
			dateOfBirth: account.person.date_of_birth,
			role: account.role,
			createdAt: account.person.created_at,
		};

		return { clientAccount, sessionId };
	}

	async logout(data: { sessionId: string }): Promise<boolean> {
		const session = await this.deps.getSession(data.sessionId);

		await this.deps.destroySession(data.sessionId);
		this.deps.disconnectSession(data.sessionId);

		if (!session) {
			await this.recordFailure(AuditAction.LOGOUT, "session_not_found");

			return true;
		}

		const account = await this.deps.accountRepo.findById({
			id: session.userId,
		});

		await this.deps.audit.record({
			action: AuditAction.LOGOUT,
			actorType: AuditActorType.ACCOUNT,
			actorId: session.userId,
			actorRole: account?.role,
			entityType: AuditEntityType.ACCOUNT,
			entityId: session.userId,
		});

		return true;
	}

	async me(data: { accountId: string }): Promise<ClientAccount | null> {
		const account = await accountRepository.findWithPerson({
			accountId: data.accountId,
		});

		if (!account) return null;

		return {
			id: account.id,
			firstName: account.person.first_name,
			lastName: account.person.last_name,
			pesel: account.person.pesel,
			email: account.email,
			emailVerified: account.email_verified,
			phone: account.person.phone,
			dateOfBirth: account.person.date_of_birth,
			role: account.role,
			createdAt: account.person.created_at,
		};
	}

	async createEmailVerificationToken(data: { accountId: string }): Promise<string> {
		const account = await accountRepository.findById({
			id: data.accountId,
		});

		if (!account) throw new AppError("Account not found", 404);

		if (account.email_verified) throw new AppError("Email is already verified", 400);

		for (let attempt = 0; attempt < 10; attempt++) {
			const token = randomInt(100000, 1000000).toString();

			const result = await redis.set(`email_verification_token:${token}`, account.id, "EX", 60 * 60, "NX");

			if (result === "OK") return token;
		}

		throw new Error("Failed to create email verification token");
	}

	async confirmEmail(data: { token: string }): Promise<boolean> {
		const accountId = await redis.getdel(`email_verification_token:${data.token}`);

		if (!accountId) {
			await this.recordFailure(AuditAction.EMAIL_VERIFIED, "invalid_or_expired_token");

			throw new AppError("Invalid or expired verification token", 400);
		}

		const result = await db.transaction(async (trx) => {
			const account = await trx<Account>("public.accounts").where("id", accountId).forUpdate().first();

			if (!account) return "account_not_found";

			if (account.email_verified) return "email_already_verified";

			await accountRepository.updateEmailVerified(
				{
					id: account.id,
					emailVerified: true,
				},
				trx,
			);

			await auditService.record(
				{
					action: AuditAction.EMAIL_VERIFIED,
					actorType: AuditActorType.ANONYMOUS,
					entityType: AuditEntityType.ACCOUNT,
					entityId: account.id,
					changes: {
						email_verified: {
							old: false,
							new: true,
						},
					},
				},
				trx,
			);

			return "success";
		});

		if (result !== "success") {
			await this.recordFailure(AuditAction.EMAIL_VERIFIED, result, accountId);

			if (result === "account_not_found") throw new AppError("Account not found", 404);

			throw new AppError("Email is already verified", 400);
		}

		return true;
	}

	async createPasswordResetToken(data: { accountId: string }): Promise<string> {
		const account = await this.deps.accountRepo.findById({
			id: data.accountId,
		});

		if (!account) throw new AppError("Account not found", 404);

		return await issuePasswordResetToken({
			accountId: account.id,
			authVersion: account.auth_version,
		});
	}

	async forgotPassword(data: { email: string }): Promise<boolean> {
		const account = await this.deps.accountRepo.findByEmail({
			email: data.email,
		});

		if (!account) {
			await this.recordFailure(AuditAction.PASSWORD_RESET_REQUESTED, "account_not_found");

			throw new AppError("Account not found", 404);
		}

		const token = await this.createPasswordResetToken({
			accountId: account.id,
		});

		await this.deps.mail.sendPasswordReset({
			email: account.email,
			token,
		});

		await this.deps.audit.record({
			action: AuditAction.PASSWORD_RESET_REQUESTED,
			actorType: AuditActorType.ANONYMOUS,
			entityType: AuditEntityType.ACCOUNT,
			entityId: account.id,
		});

		return true;
	}

	async resetPassword(data: { token: string; password: string }): Promise<boolean> {
		const tokenData = await consumePasswordResetToken(data.token);

		if (!tokenData) {
			await this.recordFailure(AuditAction.PASSWORD_RESET, "invalid_or_expired_token");

			throw new AppError("Invalid or expired reset token", 400);
		}

		const passwordHash = await hashPassword(data.password);

		const result = await this.deps.db.transaction(async (trx) => {
			const account = await trx<Account>("public.accounts").where("id", tokenData.accountId).forUpdate().first();

			if (!account) return "account_not_found" as const;

			if (account.auth_version !== tokenData.authVersion) {
				return "auth_version_mismatch" as const;
			}

			await this.deps.accountRepo.updatePassword(
				{
					id: account.id,
					passwordHash,
				},
				trx,
			);

			await this.deps.audit.record(
				{
					action: AuditAction.PASSWORD_RESET,
					actorType: AuditActorType.ANONYMOUS,
					entityType: AuditEntityType.ACCOUNT,
					entityId: account.id,
				},
				trx,
			);

			return "success" as const;
		});

		if (result !== "success") {
			await this.recordFailure(AuditAction.PASSWORD_RESET, result, tokenData.accountId);

			if (result === "account_not_found") {
				throw new AppError("Account not found", 404);
			}

			throw new AppError("Invalid or expired reset token", 400);
		}

		await this.runPostPasswordChangeCleanup(tokenData.accountId);

		return true;
	}

	async changePassword(data: {
		accountId: string;
		currentPassword: string;
		newPassword: string;
	}): Promise<boolean> {
		const newPasswordHash = await hashPassword(data.newPassword);

		const result = await this.deps.db.transaction(async (trx) => {
			const account = await trx<Account>("public.accounts").where("id", data.accountId).forUpdate().first();

			if (!account) return "account_not_found" as const;

			if (account.status !== AccountStatus.ACTIVE) {
				return "account_inactive" as const;
			}

			const passwordMatches = await verifyPassword(data.currentPassword, account.password_hash);
			if (!passwordMatches) {
				return "invalid_current_password" as const;
			}

			await this.deps.accountRepo.updatePassword(
				{
					id: account.id,
					passwordHash: newPasswordHash,
				},
				trx,
			);

			await this.deps.audit.record(
				{
					action: AuditAction.PASSWORD_RESET,
					actorType: AuditActorType.ACCOUNT,
					actorId: account.id,
					actorRole: account.role,
					entityType: AuditEntityType.ACCOUNT,
					entityId: account.id,
					metadata: {
						source: "authenticated_password_change",
					},
				},
				trx,
			);

			return "success" as const;
		});

		if (result !== "success") {
			await this.recordFailure(AuditAction.PASSWORD_RESET, result, data.accountId);

			if (result === "account_not_found") {
				throw new AppError("Account not found", 404);
			}

			if (result === "account_inactive") {
				throw new AppError("Account is not active", 403);
			}

			throw new AppError("Invalid current password", 401);
		}

		await this.runPostPasswordChangeCleanup(data.accountId);

		return true;
	}

	private async runPostPasswordChangeCleanup(accountId: string): Promise<void> {
		const tasks: Array<{ name: string; run: () => Promise<void> | void }> = [
			{
				name: "invalidate_password_reset_token",
				run: () => this.deps.invalidateResetToken(accountId),
			},
			{
				name: "destroy_all_sessions",
				run: () => this.deps.destroyAllSessions(accountId),
			},
			{
				name: "disconnect_account_sockets",
				run: () => this.deps.disconnectAccount(accountId),
			},
		];

		const results = await Promise.allSettled(tasks.map((task) => Promise.resolve().then(task.run)));

		for (let i = 0; i < results.length; i += 1) {
			const result = results[i];
			if (result?.status === "rejected") {
				console.error("Post-password-change cleanup step failed", {
					step: tasks[i]?.name,
					accountId,
				});
			}
		}
	}

	private async recordFailure(action: AuditAction, reason: string, accountId?: string): Promise<void> {
		try {
			await this.deps.audit.record({
				action,
				actorType: AuditActorType.ANONYMOUS,
				outcome: AuditOutcome.FAILURE,
				entityType: AuditEntityType.ACCOUNT,
				entityId: accountId,
				metadata: {
					reason,
				},
			});
		} catch {
			console.error("Failed to record authentication audit log");
		}
	}
}
