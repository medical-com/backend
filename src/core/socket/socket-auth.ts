import type { Server } from "socket.io";
import { parse } from "cookie";

import { SESSION_COOKIE_NAME } from "@/core/security/session.store";
import { resolveSessionAccount } from "@/core/security/session-auth";

export type SocketAccountResolver = (sessionId: string) => Promise<Awaited<ReturnType<typeof resolveSessionAccount>>>;

export const registerSocketAuth = (io: Server, resolveAccount: SocketAccountResolver = resolveSessionAccount) => {
	io.use(async (socket, next) => {
		try {
			const cookies = parse(socket.handshake.headers.cookie ?? "");

			const sessionId = cookies[SESSION_COOKIE_NAME];

			if (!sessionId) return next(new Error("Authentication required"));

			const account = await resolveAccount(sessionId);

			if (!account) return next(new Error("Invalid session"));

			socket.data.account = account;
			socket.data.sessionId = sessionId;

			next();
		} catch (error) {
			console.error("Socket authentication verification failed", {
				errorName: error instanceof Error ? error.name : "UnknownError",
			});
			next(new Error("Authentication failed"));
		}
	});
};
