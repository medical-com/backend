import { Server } from "socket.io";
import { Server as HttpServer } from "http";
import { config } from "@/core/config";
import { registerSocketAuth } from "@/core/socket/socket-auth";
import { FileLogger } from "@/core/infrastructure/logger";
import { resolveSessionAccount } from "../security/session-auth";

const SESSION_CHECK_INTERVAL_MS = 30_000;

const logger = new FileLogger("socket.log");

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

		let checking = false;

		const validateSession = async () => {
			if (checking || !socket.connected) return;

			checking = true;

			try {
				const currentAccount = await resolveSessionAccount(sessionId);
				if (!currentAccount) socket.disconnect(true);
			} catch {
				socket.disconnect(true);
			} finally {
				checking = false;
			}
		};

		const interval = setInterval(() => void validateSession(), SESSION_CHECK_INTERVAL_MS);

		socket.on("disconnect", () => {
			clearInterval(interval);

			logger.info(`Account ${account.id} disconnected`);
		});

		try {
			await socket.join(`session:${sessionId}`);
			await validateSession();

			if (!socket.connected) return;

			await socket.join(`account:${account.id}`);
			await validateSession();

			if (!socket.connected) return;

			logger.info(`Account ${account.id} connected`);
		} catch {
			socket.disconnect(true);
		}
	});

	logger.info("Socket server created and authentication middleware registered");

	return io;
};
