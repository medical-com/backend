import { Server, type Socket } from "socket.io";
import { Server as HttpServer } from "http";
import { config } from "@/core/config";
import { registerSocketAuth, type SocketAccountResolver } from "@/core/socket/socket-auth";
import { FileLogger } from "@/core/infrastructure/logger";
import { resolveSessionAccount } from "../security/session-auth";

const SESSION_CHECK_INTERVAL_MS = 30_000;

const logger = new FileLogger("socket.log");

/**
 * Attaches per-packet and periodic session `auth_version` validation to a
 * connected socket so credential changes or infrastructure failures immediately
 * block further operations on already-connected sockets.
 */
export function attachSocketSessionGuards(
	socket: Socket,
	resolveAccount: SocketAccountResolver = resolveSessionAccount,
) {
	const sessionId = socket.data.sessionId;
	let checking = false;

	const validateSession = async (): Promise<boolean> => {
		if (!sessionId || !socket.connected) return false;
		if (checking) return true;

		checking = true;

		try {
			const currentAccount = await resolveAccount(sessionId);
			if (!currentAccount || currentAccount.auth_version !== socket.data.account?.auth_version) {
				socket.disconnect(true);
				return false;
			}
			socket.data.account = currentAccount;
			return true;
		} catch {
			socket.disconnect(true);
			return false;
		} finally {
			checking = false;
		}
	};

	socket.use(async (_packet, next) => {
		if (!sessionId) {
			socket.disconnect(true);
			return next(new Error("Authentication required"));
		}

		try {
			const currentAccount = await resolveAccount(sessionId);
			if (!currentAccount || currentAccount.auth_version !== socket.data.account?.auth_version) {
				socket.disconnect(true);
				return next(new Error("Session invalidated"));
			}
			socket.data.account = currentAccount;
			next();
		} catch {
			socket.disconnect(true);
			next(new Error("Authentication verification failed"));
		}
	});

	const interval = setInterval(() => void validateSession(), SESSION_CHECK_INTERVAL_MS);

	socket.on("disconnect", () => {
		clearInterval(interval);
	});

	return { validateSession };
}

export const createSocketServer = (httpServer: HttpServer) => {
	logger.info("Creating socket server...");
	const io = new Server(httpServer, {
		cors: {
			origin: config.clientUrl,
			credentials: true,
		},
	});

	registerSocketAuth(io);

	io.on("connection", async (socket) => {
		const { account, sessionId } = socket.data;
		if (!account || !sessionId) {
			socket.disconnect(true);
			return;
		}

		const { validateSession } = attachSocketSessionGuards(socket);

		socket.on("disconnect", () => {
			logger.info(`Account ${account.id} disconnected`);
		});

		try {
			await socket.join(`session:${sessionId}`);
			if (!(await validateSession())) return;

			await socket.join(`account:${account.id}`);
			if (!(await validateSession())) return;

			logger.info(`Account ${account.id} connected`);
		} catch {
			socket.disconnect(true);
		}
	});

	logger.info("Socket server created and authentication middleware registered");

	return io;
};
