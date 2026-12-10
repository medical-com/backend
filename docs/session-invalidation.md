# Session Invalidation (`auth_version`)

Authenticated HTTP sessions and Socket.IO connections are bound to the account's authoritative `auth_version` column in PostgreSQL rather than relying solely on Redis session deletion.

## How It Works

1. **Session creation ([session.store.ts](../src/core/security/session.store.ts))**
   - `createSession(userId, authVersion)` stores `{ userId, authVersion }` in Redis using `account.auth_version` from the authoritative PostgreSQL record.
   - `getSession` rejects and deletes legacy or malformed sessions that lack a valid integer `authVersion`, and throws `AppError(503)` if Redis fails.

2. **Central HTTP & Socket.IO validation ([session-auth.ts](../src/core/security/session-auth.ts))**
   - `resolveSessionAccount(sessionId)` loads the Redis session and the current account from PostgreSQL (`accountRepository.findById`).
   - If `account.auth_version !== session.authVersion`, the session is deleted on a best-effort basis and `undefined` is returned.
   - [attachUser](../src/core/http/middleware/attach-user.ts) and [registerSocketAuth](../src/core/socket/socket-auth.ts) both fail closed on Redis or database errors instead of silently accepting unverified sessions.

3. **Password changes & post-transaction cleanup ([auth.service.ts](../src/modules/auth/auth.service.ts))**
   - `accountRepository.updatePassword` atomically increments `auth_version = auth_version + 1` inside the PostgreSQL transaction (`FOR UPDATE`).
   - Both `resetPassword` and `changePassword` run post-commit cleanup (`invalidateResetToken`, `destroyAllSessions`, `disconnectAccount`) via `Promise.allSettled` so cleanup failures are independent, logged without sensitive data, and never report a committed password change as failed.

4. **Active Socket.IO connections ([socket/index.ts](../src/core/socket/index.ts), [socket-session.service.ts](../src/core/socket/socket-session.service.ts))**
   - Connected sockets validate `auth_version` on every incoming packet (`socket.use`) as well as periodically (`30s`), disconnecting immediately on mismatch or verification errors.
   - `socketSessionService.emitToAccount` verifies each socket's `auth_version` against the authoritative `authVersion` before emitting protected events and disconnects stale sockets.

## Testing

Run all unit and integration tests in [src/tests](../src/tests):

```bash
npm test
```
