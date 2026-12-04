# Changelog

## [Unreleased]

## [1.15.2] - 2026-12-04

### Fixed

- Recover large Qdrant collections without passing their records as a single JavaScript argument
  list. Worker health and consolidation status can report the oldest job in large queues.

## [1.15.1] - 2026-12-04

A fix to the `rename-agent` command: merging into an agent that already exists keeps that
agent's record and credentials. The command also gains `--move-workspace`. No migration, no
configuration change and no API change; a running server behaves as 1.15.0.

### Fixed

- `hivemem-server rename-agent --allow-existing-target` no longer replaces the agent record of
  a `--to` that already has one. The source's record used to overwrite it, which discarded the
  target's display name, description and credential state: its token generation, renewal
  grace, credential deadline and scopes. Tokens in use for the target then no longer matched
  its generation, and a renewal by its operator could be refused for lack of recorded
  permissions. The target now keeps its record and notes the merge in `metadata.merged_from`
  and `merged_at`; the source becomes a disabled record as before.
- In such a merge the credential operations recorded for the source (enroll, rotate, renew,
  disable, assign) stay with the source's disabled record. Re-pointing them at the existing
  target made the source's operators operators of record for the target, so they could have
  rotated, renewed or disabled it.

### Added

- `rename-agent --move-workspace FROM:TO` (repeatable) changes the workspace of the records
  that move: the source's memories, sessions, episodes, messages and conclusions in `FROM`
  arrive in `TO`, in the same journaled write. It is refused, without a write, when `TO` is
  neither `default` nor a workspace with a record, or when the target would not belong to it.
- `rename-agent --dry-run` prints whether the target's record is kept (with its generation,
  deadline and scopes) and what each ID owns per workspace before and after. The JSON report
  carries the same as `plan.targetRecordKept`, `plan.targetCredential`, `plan.workspaces`,
  `plan.workspaceMoves`, `plan.problems` and `plan.credentialOperationsKept`.

### Upgrade notes

- Migrations: none. The storage format is unchanged (`managed-format-1` is still the latest),
  so a Hive suite upgrade does not need `--allow-migrations` for HiveMem.
- Nothing changes for a running server: no migration, no setting, no API change. Only the
  `rename-agent` command behaves differently, and only when `--to` already has an agent
  record. Renaming to an ID without a record moves the record and its credential state as
  before.
- A `--to` whose record a token merely created (no credential state yet) now also keeps that
  record. The source's token generation and credential deadline no longer carry over to it,
  and operators of record for the source need an administrator's `assign` to manage the
  target. See "Merging into an agent that is in use" in `ts-core/README.md`.

## [1.15.0] - 2026-12-03

One addition for administrators: the credential action `assign`, which hands the renewal of an
existing agent to a named operator. `GET /v1/capabilities` reports
`actor_credential_assignment: assign-v1`, and `GET /v1/auth/me` returns the caller's
`credential_operator`. No migration and no configuration change.

### Added

- `assign`, a fifth action of `POST /v1/actor-credentials/{operationId}`, for HiveMem
  administrators only: it names an operator of record for an existing agent, so that this
  operator (for example a fleet manager's linked service identity) can renew the agent's
  credential from then on. The body is `{"action":"assign","agent_id":"...","operator":
  "<issuer>:<local id>","workspace_id":"..."}`. It issues no credential and changes no
  permission, scope, deadline or generation; it is recorded, replays by its operation ID like
  the other actions, and appears in `/v1/admin/audit` (`actor-credential.assign`) and in the
  audit export (`actor_credential.assign`, with `operator` in `details`). It is refused for a
  caller without the admin role or `admin:all`, for a missing or disabled agent, for the
  administrator identity a Hive installation provisions, and for an agent that has no
  credential issued through this route (a renewal would have no bound). `GET /v1/capabilities`
  reports `actor_credential_assignment: assign-v1`.
- The assigned operator may renew the agent in the `default` workspace while that workspace has
  no record, when the assignment names `default`. Until now every credential operation there
  needed the admin role. The renewal keeps its bounds: it never adds a permission to what the
  agent's last credential held, and the operator must hold the scopes itself. `enroll`,
  `rotate` and `disable` in a `default` workspace without a record still need the admin role.
- `GET /v1/agents/{agent_id}` and `GET /v1/agents` answer an administrator with
  `credential_operators`: the operators of record for the agent's credential (who enrolled,
  rotated, renewed or disabled it, and who was assigned, with the workspaces assigned), as
  the exact strings `assign` takes. `GET /v1/auth/me` returns `credential_operator`, the
  caller's own operator string.

### Upgrade notes

- Migrations: none. The storage format is unchanged (`managed-format-1` is still the latest),
  so a Hive suite upgrade does not need `--allow-migrations` for HiveMem. No setting is new,
  renamed or given another default.
- Nothing changes until an administrator assigns an operator. The four existing actions keep
  their request format, their operation IDs and their receipts; no migration, no new setting.
- An assignment makes the named operator an operator of record for the agent, like the
  operator that enrolled it. In a workspace that has a record and that the operator
  administers, it can therefore also rotate and disable the agent, as before for any operator
  of record. Assign only operators you would let manage the agent's credential.
- An operator string is matched exactly and includes the issuer of the operator's credential
  (`native` for a HiveMem token without an issuer). An operator that changes how it signs in,
  for example from a static token to an Oathweave service link, is a different operator and
  needs its own assignment. There is no route to withdraw an assignment yet; disable or rotate
  the agent as an administrator to contain it.
- Downgrade: an older server ignores assignment records (they stay in the store) and refuses
  `assign` as an invalid request, so the assigned operator's renewals in the `default`
  workspace answer `403` again.

## [1.14.0] - 2026-12-03

### Upgrade notes

- Migrations: none. The storage format is unchanged (`managed-format-1` is still the latest),
  so a Hive suite upgrade does not need `--allow-migrations` for HiveMem.

- `POST /v1/actor-credentials/{operationId}`: a caller that holds `admin:agents` without the
  admin role can rotate, renew or disable only an agent it already ran a credential operation
  for under the same identity: it enrolled the agent, or rotated or renewed it before this
  release. Those operation records are kept for the life of the store, so agents a fleet
  manager enrolled stay manageable and nothing needs to be re-enrolled. Workspace membership
  no longer counts, and `renew` still needs the agent to be a member of the named workspace.
  Two cases now answer `403` for a non-administrator: an agent that was registered another way
  (for example `POST /v1/agents/register`) and only added to the operator's workspace, and an
  agent enrolled under a different operator identity (a fleet manager moved from a static
  token to an Oathweave service link, or to another local account, and has not rotated or
  renewed the agent since). For those, an administrator runs the operation, or the operator's
  credential is given `admin:all` for one rotation or renewal, which puts it on record.
- `enroll` on `POST /v1/actor-credentials/{operationId}` answers `403` for an ID that is
  already an identity without an agent record: the local ID of a configured account or
  service link, the caller's own ID, and the owner (or an owner-role member) of any workspace.
  Agent IDs a fleet manager generates for its agents are unaffected, and a retried enrollment
  still replays its receipt.
- `/dashboard/api/memory-options`, `/dashboard/api/command-palette` and
  `/dashboard/api/search/explain` now need `memories:read`, like the searches under `/v1`.
  A cookie token without that scope gets `403` there. No suite client calls these routes;
  HiveXUI uses `/v1`.

- `GET /v1/agents` and `GET /v1/agents/{id}` answer a non-administrator with the public
  fields only: `agent_id`, `display_name`, `description`, `created_at`, `updated_at`, `active`
  and `memory_counts`. The stored `metadata` object is no longer included, and the counts for
  another agent cover only shared memories in workspaces the caller can read (its `private_*`
  counts are 0). An agent still sees all of its own counts. Administrators (`admin:all` or
  the admin role) get the same records as before. A non-administrator client that read
  `metadata` from these routes must use an administrator credential.

- Memory metadata: `content_kind`, `instruction_authority` and `publication_origin` are
  written by the server only. `POST /v1/memories` and `POST /v1/memories/batch` answer `422`
  when the request supplies one, and `PUT /v1/memories/{id}` answers `422` when a replacement
  sets or changes one (repeating the stored value, or leaving the key out, is still accepted).
  Knowledge source sync is unchanged and no suite client sends these keys; a custom client
  that did must stop sending them. Memories already stored are not rewritten.
- Hermes plugin: each line of the injected `<hivemem-context>` block now also carries
  `publisher=<agent id>` and `own`, `foreign` or `unverified`, and the block's first lines
  explain the marks. Redeploy the plugin on agent hosts to get it; older plugins keep working.

- New limits per account, both with defaults that leave ordinary use alone:
  `HIVEMEM_MULTIMODAL_REFERENCES_PER_PRINCIPAL` (default `1000` stored references) and
  `HIVEMEM_OPEN_NEGOTIATIONS_PER_PRINCIPAL` (default `20` pending or running jobs). A request
  beyond one answers `429`; `0` turns a limit off. The `metadata` of one multimodal reference
  may serialize to at most 16384 bytes (`422` beyond). References already stored stay; an
  account already over the limit cannot add more until the limit is raised.

- The server builds on `@hivemagnus/hive-common` 0.12.1 (was 0.7.0). Besides the key set
  limit under Security, two things can be noticed: `details` in the audit export
  (`GET /v1/audit/export`) masks more, because a `name=value` or `name: value` pair whose
  name ends in a secret word (`node_token=...`) now shows `[REDACTED]` in a string value, and
  an Oathweave token whose `act` (delegation) claim is malformed is refused with `401`, which
  Oathweave never issues. No setting, route or stored data changes.

### Security

- `POST /v1/memories/multimodal` and `POST /v1/memories/negotiations` are bounded per
  account. Before, one credential could add stored references and queued scans without limit.
- Every token the server signs carries an issuer, an audience and a `jti`, and signing fails
  if a caller of the signing function blanks one out. Tokens issued before these claims
  existed are still accepted.
- A writer can no longer label its own memory as a synced project source or give it an
  instruction authority: the metadata keys that say which server pipeline produced a record
  are reserved for the server. This also stops another account from claiming a knowledge
  source before its publisher syncs it.
- The Hermes plugin shows who really published each recalled memory and whether it is the
  agent's own, from the server's record instead of the memory's own labels.
- The agent directory no longer shows every agent the stored record of every other agent.
  That record carries credential bookkeeping (generation, deadline, granted scopes, the
  identity link of a provisioned administrator) and the number of private memories.
- The `/dashboard/api/*` compatibility routes no longer skip permission checks or the audit
  trail. A route with no `/v1` route of the same path was served to any valid token, so a
  token without `memories:read` could search through `/dashboard/api/search/explain`; each
  now needs a scope and a route none covers is refused. Changes made through these routes
  are written to the audit trail and the audit export like their `/v1` counterparts.
- Agent credential operations check the target, not only the workspace named in the request.
  Before, any `admin:agents` holder that administered one workspace could rotate or disable
  every agent on the server. Authority now rests on the operator's own earlier credential
  operation for that agent, which it cannot grant itself, and not on workspace membership.
  Enrollment can no longer be used to take over an ID that is in use as an identity but has
  no agent record (a linked service or account, a workspace owner) and then rotate or disable
  it. The administrator identity a Hive installation provisions can no
  longer be rotated, renewed or disabled through this route by anyone, and `disable` no longer
  overwrites the agent's display name and description.
- The Oathweave key set (`OATHWEAVE_JWKS_URL`) is read with a size limit. The checks of
  Oathweave user and service tokens read the endpoint's answer whatever its size, so the
  identity endpoint, or whatever answered in its place, could exhaust the server's memory.
  With `@hivemagnus/hive-common` 0.12.1 at most 256 KiB is read and the answer must be a key
  set; a larger or malformed answer counts as keys unavailable and the token is refused with
  `401`, as when the endpoint is down. Nothing to configure.

## [1.13.1] - 2026-12-02

### Security

- OpenSSL 4.0.4 in the image (CVE-2026-107494, CVE-2026-124709). No behaviour change.

## [1.13.0] - 2026-11-30

### Upgrade notes

- Migrations: none. The storage format is unchanged (`managed-format-1` is still the latest).
  The new memory types reuse the episodic collections, so no collection is created or renamed
  and backups, containment checks and agent rename are unchanged.
- Existing memories and clients are unaffected: the three original types behave as before.
  A client that sends `self_knowledge` or `developmental` to an older server gets `422`.
- Downgrade: a server older than 1.13.0 reads `self_knowledge` and `developmental` memories as
  `episodic` (their payload keeps the real type), and its reasoning jobs may read them again.
- Agent records (`GET /v1/agents`, `GET /v1/agents/{id}`) list `memory_counts` for all five
  types in both scopes, with zeros (new keys such as `private_self_knowledge`).

### Added

- Memory types `self_knowledge` (an agent's belief about its own behaviour) and `developmental`
  (an event in how it changed), accepted wherever a memory type is: create, batch create,
  episode messages, search and browse `type` filters, conflict queries, workspace import, the
  browser contract and `docs/openapi.json`. Retrieval returns them with `type`, `confidence` and
  `confidence_provenance`, so they are never mistaken for established fact.
- Consolidation, dream, representation and session-summary reasoning skip both types: they are
  never turned into conclusions, merged, promoted or rescored, and keep the confidence and
  provenance their writer gave them. The scheduled consolidation scan ignores them too.
- A `contradicts` relationship from or to a self-knowledge or developmental memory is kept as a
  relationship and is not opened as a conflict to resolve; the `conflict_scan` result counts it
  as `reflective_contradictions`.
- `GET /v1/memories/{id}/graph?include_history=true` returns a memory's lineage: superseded
  versions as nodes and `supersedes` edges drawn from the `supersedes` field.
- HIVEMEM_API.md documents the flow: create with `Idempotency-Key`, `relationships` (supports,
  contradicts, derived_from, with confidence) and `supersedes`, then read the lineage back.

### Fixed

- `confidence_reason` on create and update is no longer ignored. Every new memory starts its
  `confidence_provenance` with the documented initial event (reason `initial_create` unless
  given), and a `PUT` that changes `confidence` appends `{at, actor_agent_id, old_confidence,
  new_confidence, reason, source}` instead of leaving no trace. Agent rename moves those actor
  IDs to the new agent ID with the rest of its records.

### Python SDK 1.4.0

The Python SDK now has a release version: `pyproject.toml` and `hivemem_sdk.__version__` say
1.4.0 (it said 1.0.0, which was never released). It is not on PyPI. Releases are git tags
`python-sdk-vX.Y.Z`, installed with
`pip install "hivemem-sdk @ git+https://github.com/ChefTaco/HiveMem@python-sdk-v1.4.0#subdirectory=sdks/python"`;
`sdks/python/RELEASING.md` describes the steps. The minor version names the TypeScript SDK
release whose surface it covers (1.4 ⇔ `@hivemagnus/hivemem-sdk` 1.4.x).

#### Added

- `get_queue_operation()`, `list_conclusions_page()`, `get_conclusion()` and
  `get_memory(include_history=True)`, matching the TypeScript SDK's `getQueueOperation`,
  `listConclusionsPage`, `getConclusion` and `getMemory({ includeHistory })`.
- `AsyncHiveMemClient` has every `HiveMemClient` method. It had only a subset (no
  `get_memory`, `list_sessions`, `session_context`, `list_conclusions`, `import_agent_bundle`,
  `list_webhooks`, `webhook_deliveries` and others).
- `headers=` adds headers to every request (a mapping, or a function called per attempt), like
  the TypeScript `headers` option. It never replaces `Accept` or `Authorization`.
- `sign_webhook_body()` and `verify_webhook_signature()` accept a `str` body as well as `bytes`.
- `hivemem_sdk.models.MemoryType`, `MEMORY_TYPES`, `REFLECTIVE_MEMORY_TYPES` and
  `RelationshipType`, including the 1.13.0 `self_knowledge` and `developmental` types; a parity
  test keeps them equal to the TypeScript SDK's unions.
- A parity test fails when a TypeScript SDK method has no Python counterpart, when the sync and
  async clients differ, or when `__version__` and `pyproject.toml` disagree.

#### Fixed

- `ContextPackage.to_openai()` uses the server's `formatted_context` markdown verbatim, as the
  TypeScript SDK does. It used to ignore it and add an empty `Memory:` line for each context
  entry, because entries wrap the memory (`{"memory": {...}}`). `to_anthropic()` now joins those
  messages into one user message for a `{"messages": [...]}` context too (it returned the
  system-role messages unchanged).
- Path IDs are percent-encoded, as in the TypeScript SDK, so an ID containing `/` or `?` can no
  longer reach another route. An ID that is empty, `.` or `..` raises `ValueError` before any
  request: URL normalisation removes dot segments, so `session_chat("..")` used to reach
  `POST /v1/chat` and `delete_memory("..")` `DELETE /v1`.
- Client headers (`Authorization`, `X-Request-ID`, `headers=`) are sent per request instead of
  being merged into the HTTP client's defaults, so a header the `headers` function stops
  returning is no longer sent.
- An error response whose JSON has no `detail` is reported with its HTTP reason (it was the
  text `None`); an empty body gives `HiveMem answered HTTP <status>`.

### Fixed

- The pre-push hook also skips commits the push target already has when the remote branch
  exists, so a branch rebased onto, or merged with, a main that holds an already-published
  flagged commit can be pushed. New commits in the push are still checked. Repository tooling
  only; nothing to do when upgrading.
- The private-data check (`scripts/check-private-data.sh`) fails closed. A commit-message input
  large enough to fill a pipe, such as a new branch's whole history at pre-push, passed even when
  it named a private term: `grep -q` exited early and the resulting SIGPIPE read as "no match". An
  unreadable denylist, message file or staged file, or an invalid pattern, now stops the check
  (exit 2) instead of passing.
- The pre-push hook checks outgoing commits only: a new branch is compared with the push target's
  remote-tracking branches, so a commit that removes an already-published term can be pushed
  without bypassing the hooks.
- The private-data check also checks commit-message lines that start with `#` (git keeps them with
  `-m`), lists files NUL-separated so non-ASCII names are checked, validates each `.private-terms`
  line as a pattern of its own, strips carriage returns from it, exits 2 when it is a directory or
  a dangling link, and reports an unreadable file without its name. The pre-push hook counts only
  the push target's tracking branches as published; a push to a URL rather than a configured
  remote checks the whole history.
- `scripts/privacy-fail-closed.test.sh` (run in CI) covers 50 MB messages, 3000-commit pushes and
  a removal-only push with a test-only term. Repository tooling only; nothing to do when upgrading.

## [1.12.0] - 2026-11-26

### Upgrade notes

- Oathweave tokens now get 5 seconds of clock tolerance on `exp`, `nbf` and `iat` (it was
  none), for browser and service tokens alike. Set `HIVEMEM_OATHWEAVE_CLOCK_TOLERANCE_SEC=0`
  to keep exact checks.
- `HIVEMEM_OATHWEAVE_SESSION_CACHE_MS` now defaults to `3000` (it was `0`), so a signed-out
  browser session can keep working for up to 3 seconds. Set it to `0` to check the session on
  every request again. Existing sign-ins, tokens and account links are unaffected.
- Migrations: none. The storage format is unchanged (`managed-format-1` is still the latest), so
  a suite upgrade does not need `--allow-migrations` for HiveMem. Revocation list entries are now
  kept 60 seconds past their token's expiry; the file format is unchanged, so a downgrade to
  1.11.0 reads it as before.

### Changed

- Oathweave verification allows a bounded clock skew, `HIVEMEM_OATHWEAVE_CLOCK_TOLERANCE_SEC`
  (0-60, default 5), in both the browser and the service verifier.
- The Oathweave userinfo answer is reused for 3 seconds by default
  (`HIVEMEM_OATHWEAVE_SESSION_CACHE_MS`, still 0-5000). HiveXUI's parallel memory requests no
  longer each cost an Oathweave session check.
- A browser token whose `jti` is in the revocation list is refused on every request, cached
  session answer or not, as service tokens already were. Revocations outlive their token's
  expiry by 60 seconds so the clock tolerance cannot readmit a revoked token.
- Both settings are listed by `hivemem-server env-schema`.
- Dependabot now opens one grouped weekly pull request (group `hivemagnus`) for `@hivemagnus/*` package updates, so suite package bumps arrive together. Repository configuration only; nothing to do when upgrading.

### Security

- The repository privacy checks (`scripts/check-private-data.sh` and `scripts/scan-secrets.sh`) now report a finding as `path:line: rule` and never print the matching text or the line around it, so a failing check cannot copy a private term or a credential into a public CI log. A path that itself contains a private term is shown as `(path redacted)`. Exit codes are unchanged, and `scripts/privacy-output.test.sh` (run in CI) plants fake values and checks they stay out of the output. Repository tooling only; nothing to do when upgrading.

## [1.11.0] - 2026-11-26

### Upgrade notes

- Migrations: none. The storage format is unchanged (`managed-format-1` is still the latest), so
  a suite upgrade does not need `--allow-migrations` for HiveMem and `migrate` reports it current.
- TypeScript SDK 1.4.0 ships with this release (see `sdks/typescript/CHANGELOG.md`).
- Administering the implicit `default` workspace (no workspace record) now needs the admin role:
  purge, prune, workspace import, actor-credential enrollment and `all_members` webhooks there.
  Reading and writing it stay open to every agent. To delegate, create the `default` workspace
  record and add the delegate as a workspace admin. An `all_members` webhook needs a workspace
  record.
- The write-recovery journal (`pending-write.json`) has a second format for incremental
  checkpoints, `{"version":2,...}`. This release still replays the original format. A release
  before this one refuses to start on a version 2 journal (it does not guess), so if you
  downgrade, start this release once first so it finishes any interrupted checkpoint. No
  Qdrant data migration is needed: the collections and payloads are unchanged.
- Search, context, chat and conflict-scan requests are limited to 600 per principal per minute
  by default (`429` with `Retry-After`). Raise `HIVEMEM_SEARCH_RATE_LIMIT_PER_MINUTE`, or set
  it to `0`, for a principal that legitimately needs more.

### Added

- Python SDK: `token_provider` (called before each request and once more after a 401, which is
  retried with the fresh token), `export_audit()` and `create_workspace()`, matching the
  TypeScript SDK, in both the sync and async clients. Its README states that the Python SDK is
  installed from this repository, not PyPI.
- Workspace import, `POST /v1/admin/workspaces/{id}/import` (was 501): loads a workspace export
  (`format_version: 1`) into an existing workspace, keeping record IDs, owners and timestamps.
  Dry run by default; identical records are left unchanged and differing IDs are skipped or, with
  `on_conflict: "fail"`, refuse the import. Its body may be up to 64 MiB.
- `GET /v1/hive/events`, a HiveEvent v1 feed for the suite inbox (administrators): memory
  conflicts, failed webhook deliveries, dead-lettered queue jobs and a stale queue worker, with
  14-day retention. Announce it to HiveXUI with the registry capability
  `{"events.v1":{"path":"/v1/hive/events"}}`.
- Workspace-level webhooks: `all_members: true` (workspace owner or admin) also delivers other
  members' `memory.created` and `session.created` events, only for records the endpoint owner
  could read, and without content for sensitive, restricted or redacted memories.
- Error bodies carry the suite envelope `error: { code, message, requestId }` next to the
  unchanged `detail`, so HiveXUI and Cindertrace get stable codes and a request ID.
- A per-principal token bucket on the routes that scan memory in process: memory search
  (text, hybrid, archive), context, chat (including session chat and context), conflict
  detection and their compatibility dashboard routes.
- Oathweave account links (`HIVEMEM_OATHWEAVE_IDENTITIES_JSON`) accept an optional `scopes`
  ceiling. Oathweave permissions outside it are dropped, so a role that gains
  `hivemem:admin:all` no longer makes a capped user an administrator. Links without `scopes`
  behave as before.
- `HIVEMEM_OATHWEAVE_SESSION_CACHE_MS` (0-5000, default 0) lets an operator reuse a userinfo
  answer for a few seconds. The default still checks the session on every request.

### Changed

- `@hivemagnus/hive-common` 0.7.0: the per-principal search limit now uses its `/rate-limit`
  token bucket and suite `rate_limited` error (same budget, `Retry-After` and envelope code).
- Persistence is incremental. Each checkpoint used to rewrite and fsync a journal of the whole
  dataset (every record plus each memory's 768-float vector, about 15 KB per memory) and
  serialize every payload twice to find changes, so write latency grew with total data. The
  store now tracks which records each write changes and checkpoints only those, journaling the
  delta and the vectors of its memories. The first checkpoint after start, and the first after
  a failed one, still save the whole snapshot, which also cleans up stale duplicate copies.
- The health routes share one readiness run (in progress, or finished within the last second)
  instead of probing Qdrant and scanning the queue on every request.
- Qdrant answers are read with a 256 MiB bound, redirects are refused, and a Qdrant error
  message no longer quotes Qdrant's response body, which can echo payload content into logs.
- HiveMem no longer builds its own JWKS resolver: the shared Oathweave verifier fetches
  `OATHWEAVE_JWKS_URL` with its cache-age, key-rotation cooldown, no-redirect and timeout
  rules. User and service verifiers each keep their own cache of that one endpoint.
- The image's build stage runs Node 26.13.1, the major the runtime ships, instead of Node 24, and
  no longer installs a compiler it never used (installs run with `--ignore-scripts`; the SQLite
  binding is an N-API prebuild).
- `docker/docker-compose.yml` runs the release image built from the checkout (profile `full`)
  in place of the retired 1.x `hivemem-server` package example.

### Fixed

- Write POSTs whose path contains a read word in an ID (for example
  `/v1/peers/research-bot/conclusions` or `/v1/admin/workspaces/chat-team/import`) were treated
  as reads: they ignored `Idempotency-Key`, so an SDK retry after a 503 could write twice, and
  they wrote no mutation audit record. Read routes are now matched exactly.
- Any agent could administer the implicit `default` workspace, for example to create an
  `all_members` webhook there and receive every member's activity.
- The TypeScript and Python SDKs no longer retry a POST to the routes that ignore
  `Idempotency-Key` (`/v1/auth/*`, `/v1/agents/register`, `/v1/actor-credentials/*`).

### CI

- `npm run check:doc-versions` (in CI) fails when a document other than the changelog names a
  HiveMem image or SDK version other than the current one, so README examples cannot go stale.
- Tests run on Node 24.22.3 and 26.13.1, audit production dependencies, and run the Python SDK
  and Hermes plugin suites (including the dual-stack contract against the built server).
- Every third-party GitHub Action in CI and the image release is pinned to a commit SHA.

## [1.10.0] - 2026-11-26

### Upgrade notes

- `/v1/health` now reports `release` as `1.10.0` (the package version) instead of the frozen
  `1.2.2`. Update any monitoring or script that compared that field to `1.2.2`.
- Idempotency records live in the server process and expire after 24 hours; a restart forgets
  them.
- TypeScript SDK 1.3.0 and the Python SDK in this repository send an `Idempotency-Key` on every
  POST and retry a POST after a 5xx. A server older than 1.10.0 ignores the key, so a retried
  POST there can write twice: against older servers pass `idempotencyKeys: false` (TypeScript)
  or `idempotency_keys=False` (Python).

### Added

- Side-effecting `POST` routes accept an `Idempotency-Key` header. A repeated key from the same
  principal replays the first 2xx answer (`Idempotent-Replayed: true`) instead of writing again;
  the answer is recorded before persistence is awaited, so a retry after an indeterminate `503`
  replays once persistence recovers. A different request under the same key is `422`, a
  concurrent one `409`. Records are process-local and expire after 24 hours.

### Fixed

- The TypeScript and Python SDKs no longer retry a POST blindly after a 5xx: they send a
  generated `Idempotency-Key` on every POST and retry only with one, back off exponentially with
  jitter (the TypeScript SDK retried immediately), honour `Retry-After` and do not retry 501.
- `/v1/health` reports `release` as this package's version. It reported `1.2.2` from a Hive 1.2.2
  bundle manifest frozen in `ts-core/package.json`, which also listed retired components; the
  manifest is gone, and `migrate` takes HiveMem's storage-format history from the code, with the
  same schema checksum, so existing installations stay current.

### Documentation

- Corrected the architecture summary (workspace import answers 501; prune is retention prune),
  the README's claim that health needs credentials, and a stale suite pin sentence.

## [1.9.1] - 2026-11-18

### Security

- Moves to `@hivemagnus/hive-common` 0.5.1. Every unauthenticated `GET` and `HEAD` request passes
  its path to the shared health resolver, whose trailing-slash trim took quadratic time on a path
  of many slashes followed by another character (`/health//…//x`), so such a request held the
  event loop for a time that grew with the square of the path length. The trim is now one linear
  pass. A regression test sends such a path with 100,000 slashes.

## [1.9.0] - 2026-11-17

### Added

- `hivemem-server rename-agent --from OLD --to NEW` moves everything an agent ID owns to another
  ID: memories (private ones into the new owner's collections with their vectors), endorsements,
  sessions, episodes, conclusions, queue jobs, webhooks, workspace ownership and membership,
  operation receipts, semantic shadow payloads and the agent record with its credential state.
  The old ID keeps a disabled record, so its remaining tokens are refused. `--dry-run` and
  `--verify` are read-only and work while HiveMem runs; the rename itself needs HiveMem stopped,
  is journaled, idempotent and verified from a fresh read, and refuses a target that already owns
  data unless `--allow-existing-target` is given. An `agent.rename` audit record is exported.
  `npm run test:agent-rename` runs it against a real Qdrant.

### Changed

- `scripts/refresh_admin_token.mjs` mints its admin token for the subject `emberpath` instead of
  the retired `hive-router`. An installation whose data belongs to `hive-router` renames it first.

## [1.8.1] - 2026-11-17

### Fixed

- `scripts/deploy_server.sh` no longer creates a model directory or copies a GGUF embedding
  model to the target. The server loads no model file: embeddings are computed in process, or by
  the optional `HIVEMEM_EMBEDDING_ENDPOINT`. `HIVEMEM_EMBEDDING_MODEL_PATH` and
  `HIVEMEM_EMBEDDING_MODEL_SOURCE` are no longer read by the script.
- `scripts/deploy_server.sh` no longer writes `HIVEMEM_CORS_ORIGINS` into the target env file,
  and `HIVEMEM_DEPLOY_CORS_ORIGINS` is gone. The server never read it. Existing lines in a
  target env file are left alone and stay ignored. `.env.example` drops the variable.
- The `hivemem-server --help` and `issue-token` error examples use `--subject emberpath` (the
  static memory proxy token for Emberpath) instead of the retired Hive Router.
- `HIVEMEM_API.md` documents the health report the server returns. The health endpoints need
  no credentials and return the same report for every caller; the old example showed a GGUF
  model path and fields the server does not send.
## [1.8.0] - 2026-11-16

### Added

- A local installer-only administrator provisioning endpoint creates a distinct memory principal
  and durable receipt through the running writer. Exact retries retain the same identity; existing,
  disabled, rotated or changed principals are never adopted or reset. The endpoint is off unless
  the installation owner configures its independent purpose-scoped secret, accepts only socket
  loopback requests and issues no memory credential. Browser identity links remain separately
  controlled by the installation.

## [1.7.1] - 2026-11-15

### Changed

- The server uses `@hivemagnus/hive-common` 0.5.0 (was 0.3.0). What this changes in HiveMem:
  audit export `details` text is scrubbed with the faster redaction, which also masks URL
  credentials that have only a user or only a password; Oathweave verifier settings are read
  once and checked at startup; health check names are checked at startup. Tokens, routes,
  responses and the error bodies are unchanged.

### Fixed

- Request bodies are read with the shared bounded reader. `HIVEMEM_MAX_BODY_BYTES`, the 413 and
  its message, the empty-body rule (`{}`) and the 400 for invalid JSON are unchanged. The rest of
  an upload over the limit is now discarded for up to 5 s after the 413 instead of the
  connection being reset while the client is still sending, and a client that disconnects
  before its body is complete gets a 400 instead of being logged as an internal error (500).
- The `HIVEMEM_METRICS_TOKEN` comparison and the semantic index's 8 MiB response limit use the
  shared helpers (`timingSafeEqualString()`, `readBodyBounded()`). A semantic dependency
  response whose `content-length` is over the limit is now refused before it is read.

## [1.7.0] - 2026-11-13

### Security

- `PUT /v1/memories/{id}` now requires workspace write access where the memory lives and, when
  `workspace_id` changes, in the destination workspace. Before, an agent could move its own
  memory into a workspace it could not write to (or out of the workspaces its token is bound
  to), and a member demoted to viewer could still edit content. Sessions and webhooks already
  applied this rule.
- Only an administrator can create the `default` workspace record. Without a record the default
  workspace is open to every agent; before, any agent holding `workspaces:write` could create
  the record, become its owner and close the workspace to everyone else. An existing `default`
  record is unaffected. `*` is refused as a workspace ID.
- `GET /v1/agents/{id}/profile` for another agent now summarises only the memories the caller
  can read. Before, its counts and top tags included that agent's private memories and closed
  workspaces. The agent itself and administrators still see the full profile.
- `GET /dashboard/api/memory-options` lists agents and tags only from workspaces the caller can
  read.

### Fixed

- A private memory written by an agent whose ID contains a character Qdrant refuses in a
  collection name (`:` for example, which `issue-token --subject` and service links allow; also
  `" * / < > ? \ |`) no longer stops the server. Before, the checkpoint could never complete:
  every later request from every agent answered 503, and the server refused to start again
  until `pending-write.json` was removed by hand. Such agents now use an encoded collection
  name, `enc-<slug>-<hash>_private_<type>`; a pending checkpoint left by an earlier release is
  replayed under the new name on the next start, so nothing has to be cleaned up. Collections of
  all other agents keep their exact names. Agent IDs longer than 178 bytes, whose collections
  could be created but not snapshotted, also move to an encoded name at the next checkpoint.
- `POST /v1/chat` and `POST /v1/sessions/{id}/chat` now wait for the response checkpoint. A
  persistence failure while the answer was being sent was an unhandled rejection, which stops
  the server process; it is now a 503 for that request.
- `POST /v1/memories/batch` validates every item and its workspace before storing any, so a
  rejected batch no longer leaves its first items behind to be duplicated by the retry.
- A request path with malformed percent-encoding answers 400 instead of 500, and an undecodable
  dashboard cookie is treated as no credential (401).
- TypeScript SDK: a 5xx response that is retried has its body cancelled, releasing the
  connection instead of holding it until garbage collection.

## [1.6.0] - 2026-11-12

### Added

- `GET /v1/audit/export`: the suite audit export. Stored audit records (mutations, tombstones,
  conflict resolutions, retention, renewals and agent credential operations) as HiveAuditRecord
  v1, oldest first, keyset-paged on `(created_at, id)` with an opaque `after` cursor and `limit`
  1-200 (default 100). Every page with records carries its last record's cursor; `nextCursor`
  is `null` only on an empty page. Empty `target` and `subject` are omitted. Audit records are
  now timestamped strictly increasingly so a cursor never skips a record written in the same
  millisecond. Allowed for administrators and for Oathweave service tokens with the
  `hivemem:audit:read` permission (service link scope `audit:read`; native-issuer tokens through the link's issuer, as for other
  service routes); others get 403, and a
  request without a token 401. `details` is an allowlist of redacted scalars and never holds
  memory content, bodies or secrets. `HiveAuditRecordSchema` is exported and the record is in
  the OpenAPI document. `GET /v1/admin/audit` is unchanged.
- Audit records now note the actor type (`service`, `user` or `agent`) and, for Oathweave
  callers, the issuer and service client.
- TypeScript SDK: `exportAudit({ after, limit })` with `HiveAuditRecord` and `HiveAuditPage`
  types.

## [1.5.0] - 2026-11-12

### Changed

- Verify Oathweave browser tokens with the shared `@hivemagnus/hive-common` verifier, keeping
  HiveMem's rules: no clock tolerance, an online session check on every request, a required
  `roles` array and `clientId` claim, the `hivemem` audience and explicit account links.
  Service-account tokens use a second shared verifier (`@hivemagnus/hive-common` 0.3.0) on the
  same JWKS cache, with service links' native issuers as `nativeIssuers` and https issuers as
  `issuer`. A service link issuer that is neither a lowercase native identifier nor an https
  URL is now refused at startup. The shared Oathweave conformance vectors, including the
  native-issuer vectors, run in the test suite.
- Mutation audit receipts record the request's `x-request-id` (or `x-hive-request-id`), or a
  generated ID when the caller sent none.

### Added

- `GET /health/live` and `GET /health/ready` in the suite format, with `store` and `worker`
  checks. Every existing `/v1/health*` path is unchanged.
- Every response carries `x-request-id`, echoing a valid inbound `x-request-id`,
  `x-hive-request-id` or `x-correlation-id`, and server error logs name it. W3C `traceparent`
  is read for the request context.
- `GET /v1/memories/browse` accepts an `agent_id` query parameter and `POST /v1/memories/search`
  an optional `agent_id` body field, returning only the caller's readable memories written by
  that agent. `GET /v1/stats` accepts `agent_id` to scope every count to that agent's records;
  only that agent or an administrator may use it.
  The value must match `^[a-z0-9_-]{2,32}$` (otherwise `422`); without it, responses are
  unchanged.

## [1.4.2] - 2026-11-11

- Refuse native deployments and service restarts on Node.js below the package security minimum before changing remote state.
- Require patched Node.js 24.22.3 or 26.13.1, and refresh build and runtime image pins for upstream TLS and HTTP/2 security fixes.

## [1.4.1] - 2026-11-10

### Security

- Run containers on a pinned, maintained Node 26 runtime with patched system libraries.
- Use SQLite 3.54.1 for the packaged recovery engine and verify committed WAL snapshots, permissions and overwrite refusal.

## 1.4.0 - 2026-11-08

### Added

- Actor credential renewal. `POST /v1/actor-credentials/{operationId}` accepts a `renew`
  action that issues an existing, active agent a fresh credential with a new deadline (at
  most 720 hours ahead) without adding any permission: the scopes must already be held by
  its workspace membership and its last credential. The previous credential keeps working
  for `grace_seconds` (default one hour, at most one day), then stops. Until now a
  credential kept its first deadline across every rotation, so an agent lost memory after
  30 days unless it was enrolled again. Capabilities report
  `actor_credential_renewal: renew-grace-v1`.
- `/v1/admin/audit` lists every enroll, rotate, renew and disable as
  `actor-credential.<action>`.

### Security

- `/v1/auth/refresh` and `/v1/auth/renew` keep the credential generation of the token or
  grant presented, so a credential that a renewal is phasing out cannot mint a current one.

## 1.3.2 - 2026-11-06

### Added

- Linked Oathweave service identities. `HIVEMEM_OATHWEAVE_SERVICES_JSON` links an
  Oathweave machine client (issuer and client ID) to a local principal with a scope
  ceiling. HiveMem accepts that client's client credentials tokens when they are signed
  by the configured JWKS, carry the `hivemem` audience, have no user session and live at
  most fifteen minutes. Their `hivemem:` permissions become scopes, limited by the link.
  Another product can then call HiveMem with credentials it renews itself instead of a
  long-lived admin token.

### Fixed

- The container image now sets `HIVEMEM_TS_CORE_HOST=0.0.0.0`, the variable the server reads,
  instead of the unused `HIVEMEM_HOST`. A standalone container listened on `127.0.0.1` only, so a
  published port did not answer unless `HIVEMEM_TS_CORE_HOST` was passed. An explicit
  `HIVEMEM_TS_CORE_HOST` still wins; the suite already sets it.

### Security

- A service principal cannot exchange its token for a HiveMem bearer token at
  `/v1/auth/refresh`, unlinked clients and issuers are refused, and disabling the linked
  local agent contains the service at once.

## 1.3.1 - 2026-11-05

### Security

- Remove npm, npx, corepack and yarn and the apt package tooling (apt,
  libapt-pkg6.0) from the runtime image; the service never invokes a package
  manager at runtime. This drops the bundled npm's brace-expansion 5.0.9
  (CVE-2026-102276, CVE-2026-102278) and undici 6.28.0 (CVE-2026-19534,
  CVE-2026-109383, CVE-2026-109869, CVE-2026-87018) and apt 2.6.1
  (CVE-2026-109518). dpkg and its package database remain so scanners can still
  inventory OS packages. The image has no HIGH or CRITICAL finding with an
  available fix (Trivy 0.70.0).
- HIGH and CRITICAL findings in Debian 12 base packages that have no fix yet:
  zlib1g CVE-2023-45853 (critical) and CVE-2026-76844; util-linux and its
  libraries CVE-2026-53613, CVE-2026-53615 and CVE-2026-78410; ncurses
  CVE-2025-69720; libsystemd0 and libudev1 CVE-2026-16742; gzip CVE-2026-41992;
  libacl1 CVE-2026-54369; perl-base CVE-2026-9538.

## 1.3.0 - 2026-11-05

- Export immutable, attributed browser contracts for memory CRUD/search, native
  offset pagination, queue/worker state, statistics, agents and session results.
  Preserve native and historical text in read contracts, and verify schemas
  against actual store outputs without changing native APIs.

- Verify managed webhook delivery with a disposable native API/worker, real
  Qdrant, a scoped identity and a certificate-verified HMAC receiver, including
  durable history after restart and truthful failed/disabled outcomes.

- Correct the owned memory contract to advertise the existing browse endpoint and
  PUT updates; remove the unsupported collection GET and PATCH declarations.

- Allow the native Hermes plugin to use an explicit canonical HTTPS ingress
  prefix while preserving origin-only endpoints and strict redirect/TLS checks.

- Recheck each session memory source against current workspace access after a
  session moves, so later membership revocation removes that source from history.

- Add product-owned actor credential operations with encrypted, expiring receipts,
  exact owner/policy-bound replay, preserved credential deadlines and generation
  containment. Enrollment requires current workspace authority and explicit scopes.

- Expose scoped conflict review and consolidation history on the direct product API,
  with owned session/webhook/graph browser contracts. Reserve session IDs, enforce
  current workspace permissions on session and webhook mutations/history, and require
  job ownership/workspace authorization for queue retry and cancellation.

- Authorize read-only conflict detection with memory read permission, preserving
  workspace access checks and avoiding false mutation audit receipts.
- Reserve archived workspace IDs, require ownership for restoration or owner grants,
  and preserve token workspace restrictions for administrator listings. Add an owned
  browser profile/workspace API contract without changing native authentication.

- Add protected first-start memory identity enrollment with durable completion,
  stable IDs, explicit existing-store refusal and rehearsal containment.

### Ecosystem extraction

- Export the Hermes memory provider as an allowlisted, attributed plugin artifact
  from an explicit reviewed revision, with archive and runtime checksums.

Rehearsal startup disables background workers and retains interrupted queue claims without recovery or dispatch.

Independent product snapshot, container build and direct Oathweave authorization with explicit product-account links. Existing machine protocols remain available. Suite lifecycle and migration acceptance remain pending.

All notable changes to this project will be documented in this file.

This project follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/).

## [1.0.0]

Initial public release.

- Strict TypeScript HiveMem core backed by Qdrant: episodic, semantic, and procedural memories with provenance, valid-time history, deduplication, and workspace/agent scope isolation.
- Lexical, semantic (optional shadow index), and hybrid search with a structured filter DSL, explainability, and MMR diversity controls.
- Source-cited chat and token-budgeted context packages, sessions, episodes, peer cards, and conclusions.
- Durable reasoning queue (summaries, consolidation, dream, forgetting review) with idempotent operation receipts.
- Bounded HS256 JWT auth, scoped agent tokens, renewal grants, and persistent `jti` revocation.
- HMAC-signed webhooks with SSRF-safe destination policy, metrics, audit log, and an operator dashboard.
- TypeScript (`@hivemagnus/hivemem-sdk`) and Python SDKs, and a Hermes Agent memory-provider plugin.
- `@hivemagnus/hivemem-server` on npm, with a `hivemem-server` command (`start`, `check`, `env-schema`, `issue-token`, `--env-file`). It defaults to Qdrant persistence and refuses to start when Qdrant is unreachable (`HIVEMEM_TS_PERSISTENCE=memory` opts in to volatile storage). Without `HIVEMEM_STORAGE_PATH`, local state goes to `${HIVE_HOME:-~/.hive}/memory`.

Container listeners bind to the container network while native loopback defaults remain available.

Browser account links require an existing active local identity and a reviewed credential-generation pin. Native rotation invalidates stale links without creating replacement identities or changing native credentials.
