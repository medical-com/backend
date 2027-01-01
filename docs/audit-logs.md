# Audit Logs Dashboard

The Audit Logs feature provides administrators with a strictly read-only view of security, authentication, and clinical-operation audit events recorded in `public.audit_logs`.

## Architecture

### Write Path vs. Read Path

- **Write Service ([audit.service.ts](../src/core/services/audit.service.ts))**: Remains the single append-only producer used across modules (`auth`, `appointment`, workers) to insert audit records into `public.audit_logs` via `AuditLogRepository.insert()` and `insertMany()`.
- **Read Module (`src/modules/dashboard/audit-log/`)**: Responsible exclusively for querying, validating, sanitizing, and returning audit events to authenticated administrators:
  - [audit-log.module.ts](../src/modules/dashboard/audit-log/audit-log.module.ts) — Registers `GET` routes only (no `POST`, `PUT`, `PATCH`, or `DELETE`).
  - [audit-log.controller.ts](../src/modules/dashboard/audit-log/audit-log.controller.ts) — Enforces `@RequireAuth({ roles: [AccountRole.ADMIN] })`, rate limiting (`30 req/s`), Zod validation, and `Cache-Control: no-store`.
  - [audit-log.service.ts](../src/modules/dashboard/audit-log/audit-log.service.ts) — Maps category filters, delegates to `AuditLogRepository`, and records dashboard access events.
  - [audit-log.mapper.ts](../src/modules/dashboard/audit-log/audit-log.mapper.ts) — Maps rows to `AuditLogSummaryDto` / `AuditLogDetailDto` and applies allowlist-first sanitization.

## API Endpoints

All routes are mounted under `/api`:

- `GET /api/dashboard/audit-logs` — Returns paginated `AuditLogSummaryDto[]` under `{ data, pagination }`.
- `GET /api/dashboard/audit-logs/:id` — Returns sanitized `AuditLogDetailDto` for a single event (`404` if not found).

### Query Parameters (`GET /api/dashboard/audit-logs`)

| Parameter | Type | Description |
| --- | --- | --- |
| `page` | `number` (>= 1, default `1`) | Page number. |
| `limit` | `number` (1–100, default `25`) | Page size. |
| `id` | `UUID` | Exact audit event ID. |
| `actorId` | `UUID` | Actor account ID. |
| `actorType` | `account \| anonymous \| system` | Actor type. |
| `actorRole` | `admin \| receptionist \| doctor \| patient` | Historical role recorded at event time. |
| `action` | `AuditAction` | Specific action identifier. |
| `category` | `auth \| appointment \| patient \| doctor \| medical_record \| account \| service \| audit_log` | Server-side action group filter. |
| `outcome` | `success \| failure` | Event outcome. |
| `entityType` | `AuditEntityType` | Target entity type. |
| `entityId` | `UUID` | Target entity ID. |
| `requestId` | `UUID` | Correlation request ID. |
| `from`, `to` | `YYYY-MM-DD` or ISO 8601 datetime | Inclusive date/time range (`from <= to`). |

### Response DTOs

- **`AuditLogSummaryDto`**: `id`, `createdAt`, `action`, `outcome`, `actorId`, `actorType`, `actorRole`, `entityType`, `entityId`.
- **`AuditLogDetailDto`**: Extends `AuditLogSummaryDto` with sanitized `changes`, sanitized `metadata`, `ipAddress`, `userAgent`, and `requestId`.

## Security, Sanitization, and Access Auditing

- **Authorization**: Protected by `@RequireAuth({ roles: [AccountRole.ADMIN] })`, backed by central session `auth_version` verification (`attachUser` / `resolveSessionAccount`). Inactive, revoked, unauthenticated (`401`), and non-admin (`403`) requests are rejected.
- **Allowlist-first sanitization**:
  - `changes`: Only explicit allowlisted fields (`status`, `start_at`, `end_at`, `role`, `email_verified`, `active`, `duration_minutes`, `price`, `specialization`, `name`, `category`) expose values; all other fields are replaced with `"[REDACTED]"`.
  - `medical_record.*` events: `changes` is always `null`; only `appointmentId`, `source`, and `changedFields` (field names only, never clinical values) are permitted in `metadata`.
  - `metadata`: Only allowlisted keys (`source`, `reason`, `appointmentId`, `changedFields`, `count`, `page`, `limit`, `filterKeys`) are returned; unknown keys are omitted.
- **Access Auditing**:
  - `audit_log.list_viewed` records `{ page, limit, filterKeys }` (never filter values or returned rows) with a 30-second per-admin/query-signature deduplication window to avoid noisy refreshes.
  - `audit_log.detail_viewed` records `entityType: "audit_log"` and `entityId`.
  - Recording failures are logged without failing the administrator's read request.

## Pagination & Database Indexes

- Deterministic ordering: `created_at DESC, id DESC`.
- Existing indexes on `public.audit_logs`: `(created_at)`, `(actor_id, created_at)`, `(action, created_at)`, `(entity_type, entity_id, created_at)`, `(request_id)`.
- Added composite indexes in [20261210191500_add_audit_logs_role_and_outcome_indexes.ts](../src/database/migrations/20261210191500_add_audit_logs_role_and_outcome_indexes.ts) for `(actor_role, created_at)` and `(outcome, created_at)` to support role and outcome filtering.

## Frontend Architecture

Located under `client/src/pages/dashboard/admin/audit-log/`:

- Route `/dashboard/admin/audit-logs` inside the admin-only `RequireAuth` route group (`client/src/index.tsx`), plus `"Audit Logs"` in `ADMIN_NAVIGATION` and `AdminDashboard` quick actions.
- TanStack Query hooks (`useListAuditLogsQuery`, `useFindOneAuditLogQuery`) fetch detail records only when the right-side `Sheet` is opened, keep pagination smooth (`keepPreviousData`), avoid `localStorage` persistence, and clear `["dashboard"]` cache entries on logout.

## Known Limitations

- Identifier search matches exact UUIDs (`actorId`, `entityId`, `requestId`, `id`); partial substring search on UUIDs is not supported.
- List-view deduplication is per-process in-memory (`30s` window), so multiple backend replicas each deduplicate independently.
- No CSV export, real-time WebSocket streaming, or retention pruning is included in this read-only release.
