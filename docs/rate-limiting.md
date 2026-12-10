# Rate Limiting (`@Throttle`)

Backend endpoints use the `@Throttle` method decorator ([throttle.ts](../src/core/http/decorators/throttle.ts)) backed by an atomic Redis Lua fixed-window rate limiter ([rate-limiter.ts](../src/core/security/rate-limit/rate-limiter.ts)).

## How It Works

### 1. Atomic Redis Lua Execution

Each rate-limit check executes `ATOMIC_RATE_LIMIT_LUA_SCRIPT` in a single `redis.eval` call rather than separate `INCR` and `PEXPIRE` commands:

1. Reads the current counter with `GET`.
2. If `current_count >= limit`, reads `PTTL` (setting `PEXPIRE` if `ttl < 0` so no key lacks an expiration) and returns `{ 0, current_count, ttl }` without incrementing further or extending the window.
3. Otherwise increments the counter with `INCR`, reads `PTTL`, sets `PEXPIRE` to `windowMs` when `count == 1` or `ttl < 0`, and returns `{ 1, count, ttl }`.

This guarantees:
- **Atomicity** under concurrent requests.
- **Every key has a finite expiration**, preventing orphaned keys without TTLs.
- **Fixed-window expiration**, so sustained blocked traffic cannot extend a window into a permanent lockout.

### 2. Endpoint Identification & Key Structure

Keys are formatted per strategy:

- `ip`: `throttle:<endpointId>:ip:<normalizedIp>`
- `account`: `throttle:<endpointId>:account:<sha256(normalizedEmail)>`
- `ip_account`: `throttle:<endpointId>:ip_account:<normalizedIp>:<sha256(normalizedEmail)>`

`<endpointId>` resolves in order:
1. Explicit `identifier` option (recommended for all controller endpoints so keys stay stable across refactoring and bundling).
2. `<ControllerClassName>.<methodName>` when invoked on a class instance or static class method.
3. `<HTTP_METHOD>:<baseUrl><routePath>:<methodName>` if Express route metadata is available on unbound calls.
4. Bare `<methodName>` as a last fallback.

Email addresses are normalized with `normalizeEmail` (`email.trim().toLowerCase()`) and hashed with SHA-256 (`hashAccountIdentifier`) so Redis keys do not store plaintext email addresses.

### 3. Multiple Strategies & Lockout Prevention

Endpoints can combine independent rules in a single `@Throttle` decorator:

- **`ip_account`**: limits attempts from a single IP against a single normalized account. Evaluating this before `account` blocks single-IP brute force without exhausting the global `account` quota for legitimate users on other IPs.
- **`ip`**: limits total requests from a single client IP across all accounts.
- **`account`**: limits total requests targeting a single normalized email across distributed IPs.

When `resetOnSuccess` is configured (for example `["account", "ip_account"]` on login, password reset, and email confirmation), successful handler execution clears those buckets via `resetRateLimitKeys` while leaving the `ip` bucket intact.

### 4. Responses & Redis Failure Handling

- **Throttled (`429`)**: sets the `Retry-After` response header to `Math.max(1, Math.ceil(ttlMs / 1000))` seconds and throws `AppError("Too many requests. Please try again later.", 429)`.
- **Redis failure (`503` by default)**: any `redis.eval` rejection or malformed script result is logged and wrapped in `RateLimitStoreError` (an operational `AppError` with HTTP status `503`). Set `failOpen: true` on a decorator if an endpoint should log the failure and allow requests through when Redis is unavailable. Downstream controller/service errors thrown after the rate-limit check are never masked as Redis failures.

### 5. Proxy & Client IP Configuration

Client IPs are resolved by Express using `TRUST_PROXY` (validated in [env.schema.ts](../src/core/config/env.schema.ts) and applied via `configureTrustProxy` in [trust-proxy.ts](../src/core/security/trust-proxy.ts)):

- Defaults to `"1"` (trusts 1 reverse-proxy hop, matching the production host proxy and Vite dev proxy).
- Accepts non-negative hop counts (e.g. `"0"`, `"1"`), `"false"`, or trusted proxy subnets/IPs (e.g. `"loopback, uniquelocal"`).
- Explicitly rejects `"true"` to prevent `X-Forwarded-For` spoofing.
- `normalizeClientIp` normalizes IPv4-mapped IPv6 addresses (`::ffff:127.0.0.1` -> `127.0.0.1`) and lowercases IPv6 addresses.

## Usage

### Single IP Rate Limit

For standard CRUD/dashboard endpoints:

```ts
import { Throttle } from "@/core/http/decorators/throttle";

export default class ExampleController {
	@Throttle({
		limit: 10,
		windowMs: 1000,
		identifier: "dashboard.example.findOne",
	})
	async findOne(req: express.Request, res: express.Response) {
		// ...
	}
}
```

### Multi-Strategy Rate Limit (Auth Endpoints)

Place `@ValidateBody(...)` above `@Throttle(...)` so invalid request bodies fail validation before consuming rate-limit quota and validated emails are normalized:

```ts
import { Throttle } from "@/core/http/decorators/throttle";
import { ValidateBody } from "@/core/http/decorators/validate-body";

export default class AuthController {
	@ValidateBody(LoginRequestSchema)
	@Throttle({
		identifier: "auth.login",
		rules: [
			{ strategy: "ip_account", limit: 5, windowMs: 15 * 60 * 1000 },
			{ strategy: "ip", limit: 20, windowMs: 15 * 60 * 1000 },
			{ strategy: "account", limit: 10, windowMs: 15 * 60 * 1000 },
		],
		resetOnSuccess: ["account", "ip_account"],
	})
	async onLogin(req: express.Request, res: express.Response) {
		// ...
	}
}
```

### Options Reference (`ThrottleOptions`)

| Option | Type | Required | Description |
| --- | --- | --- | --- |
| `identifier` | `string` | Recommended | Unique endpoint identifier used in Redis keys. |
| `limit` | `number` | With `windowMs` (unless `rules` is set) | Positive integer max requests for a single `ip` rule. |
| `windowMs` | `number` | With `limit` (unless `rules` is set) | Positive integer fixed window duration in milliseconds. |
| `rules` | `RateLimitRule[]` | Unless `limit` + `windowMs` are set | Ordered list of `{ strategy: "ip" \| "account" \| "ip_account", limit, windowMs }`. Cannot be combined with top-level `limit`/`windowMs`. |
| `resetOnSuccess` | `RateLimitStrategy[]` | No | Strategies whose keys are deleted after the decorated handler resolves without throwing. |
| `extractEmail` | `(req) => string \| undefined` | No | Custom email extractor; defaults to reading `req.body.email`. Account-scoped rules are skipped if no email is present. |
| `failOpen` | `boolean` | No (`false`) | When `true`, Redis errors are logged and the request proceeds instead of throwing `503`. |
| `redisClient` | `RateLimitRedisClient` | No | Custom Redis client override (primarily for tests); defaults to [redis](../src/core/infrastructure/redis/index.ts). |

## Testing

All rate-limiting unit and integration tests live in [src/tests](../src/tests):

```bash
npm test
```
