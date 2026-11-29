import { socketManager } from "./socket-manager";

class SocketSessionService {
	disconnectSession(sessionId: string): void {
		socketManager.server.in(`session:${sessionId}`).disconnectSockets(true);
	}

	disconnectAccount(accountId: string): void {
		socketManager.server.in(`account:${accountId}`).disconnectSockets(true);
	}
}

export const socketSessionService = new SocketSessionService();
