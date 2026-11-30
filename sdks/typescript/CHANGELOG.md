# Changelog

All notable changes to `@hivemagnus/hivemem-sdk`.

## [Unreleased]

### Added

- `MemoryType` includes `self_knowledge` and `developmental` (HiveMem 1.13.0 or later).
- `MemoryRelationship` and `MemoryRelationshipType`, and `MemoryRecord.relationships` and
  `confidence_provenance`, typing fields the server already returns.

## [1.4.0] - 2026-11-26

### Fixed

- A POST to `/v1/auth/*`, `/v1/agents/register` or `/v1/actor-credentials/*`, which ignore
  `Idempotency-Key`, is no longer retried after a 5xx.

### Added

- `WebhookEndpoint.all_members`, the workspace-level webhook flag.

## [1.3.0] - 2026-11-26

### Upgrade notes

- POSTs now carry a generated `Idempotency-Key` and are retried after a 5xx. HiveMem 1.10.0 and
  later replay the first result; an older server ignores the key, so a retried POST there can
  write twice. Against a server older than 1.10.0 pass `idempotencyKeys: false`.

### Added

- Options `retryBaseDelayMs`, `retryMaxDelayMs` and `idempotencyKeys` (see below).

### Fixed

- A POST is no longer retried blindly after a 5xx. Every POST now carries an `Idempotency-Key`
  (generated, the same on every attempt, unless the caller supplies one) and is retried only
  with it, so a HiveMem server with idempotency support replays the first result instead of
  creating a duplicate memory, webhook or job. `idempotencyKeys: false` sends no key and never
  retries a POST. GET, HEAD, OPTIONS, PUT and DELETE are retried as before; 501 is not retried.
- Retries wait with exponential backoff and jitter (`retryBaseDelayMs`, default 200;
  `retryMaxDelayMs`, default 2000) and honour `Retry-After` up to that cap. They were immediate.

## [1.2.1] - 2026-11-13

### Fixed

- A 5xx response that is retried has its body cancelled, releasing the connection instead of
  holding it until garbage collection.

## [1.2.0] - 2026-11-12

### Added

- `exportAudit({ after, limit })` reads one page of `GET /v1/audit/export` and returns a
  `HiveAuditPage` of `HiveAuditRecord` v1 records. New `HiveAuditRecord` and `HiveAuditPage`
  types.

## [1.1.1] - 2026-11-12

### Fixed

- An error response whose body is not JSON, such as a proxy's HTML 502, is reported with its
  status and text. The body was read twice, and the second read failed with "Body is unusable".
  An empty error body is reported as "HiveMem answered HTTP <status>".

## [1.1.0] - 2026-11-12

### Added

- `createWorkspace(workspaceId, options)` calls `POST /v1/workspaces` and returns the
  `WorkspaceRecord`. It is idempotent: an existing workspace the caller can read is returned
  unchanged. New `WorkspaceRecord`, `WorkspaceMember`, `WorkspacePolicy` and
  `WorkspaceCreateOptions` types.
- `tokenProvider` option for short-lived credentials such as Oathweave service tokens. It is
  called before each request and, after a 401, called again with `forceRefresh: true` and the
  request retried once. A static `token` keeps working unchanged.
- `headers` option: extra headers on every request, static or from a function called per
  request, for example to propagate `x-request-id` and `traceparent`. They cannot replace
  `Accept`, `Content-Type` or `Authorization`.

### Security

- Every request is sent with `redirect: "error"`, so a redirect can no longer carry the bearer
  token to another origin.

## [1.0.3]

- Earlier releases are described in the HiveMem repository changelog.
