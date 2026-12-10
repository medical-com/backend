import { socketManager } from "./socket-manager";

class SocketSessionService {
	disconnectSession(sessionId: string): void {
		socketManager.server.in(`session:${sessionId}`).disconnectSockets(true);
	}

	disconnectAccount(accountId: string): void {
		socketManager.server.in(`account:${accountId}`).disconnectSockets(true);
	}

	/**
	 * Emits a protected event to an account's connected sockets only if their
	 * authenticated `auth_version` matches `authoritativeAuthVersion`.
	 * Stale sockets are disconnected immediately before emitting.
	 */
	async emitToAccount(
		accountId: string,
		authoritativeAuthVersion: number,
		event: string,
		payload: unknown,
	): Promise<void> {
		const sockets = await socketManager.server.in(`account:${accountId}`).fetchSockets();

		for (const socket of sockets) {
			if (socket.data.account?.auth_version !== authoritativeAuthVersion) {
				socket.disconnect(true);
				continue;
			}
			socket.emit(event, payload);
		}
	}
}

export const socketSessionService = new SocketSessionService();
