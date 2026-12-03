# Direct UI workflows

HiveXUI uses the same bearer-authorized product API as native clients. Browser
contracts are owned by HiveMem and exported in `docs/openapi.json`; no dashboard
cookie or administrator credential proxy is required.

`npm run export:browser-contract -- --revision FULL_REVIEWED_REVISION --output
NEW_DIRECTORY` exports the committed OpenAPI bytes, SHA-256/revision provenance,
license and notice. It never reads a sibling checkout or includes runtime state.
Consumers pin that artifact and regenerate their browser validators with drift
checks. The contract includes memory CRUD/search, statistics, agent summaries,
worker/queue state and non-streamed session context/chat. Native SSE remains
available to independent clients. Browse pagination uses `offset` and `limit`;
`next_cursor` is a returned offset hint, not a separate accepted query parameter.

| Workflow | Direct routes | Permission |
| --- | --- | --- |
| Session lifecycle and current memory history | `/v1/sessions`, `/v1/sessions/{id}`, `/v1/sessions/{id}/memories` | `sessions:read` or `sessions:write` |
| Session context and source-cited chat | `/v1/sessions/{id}/context`, `/v1/sessions/{id}/chat` | `sessions:write`, current source access |
| Webhook endpoints | `/v1/webhooks`, `/v1/webhooks/{id}` | `webhooks:read` or `webhooks:write` |
| Webhook tests and delivery history | `/v1/webhooks/test`, `/v1/webhooks/deliveries`, `/v1/webhooks/deliveries/{id}` | `webhooks:write` to emit, `webhooks:read` for history |
| Graph and source evidence | `/v1/graph/entities`, `/v1/graph/relations`, `/v1/graph/neighborhood`, `/v1/graph/entities/{id}` | `memories:read` |
| Conflict review | `/v1/conflicts`, `/v1/conflicts/{memoryId}/resolve` | `memories:read` or `memories:write` |
| Consolidation status/history | `/v1/consolidation/status`, `/v1/consolidation/logs`, `/v1/consolidation/logs/{id}` | `memories:read` |
| Durable consolidation | `/v1/memories/consolidate`, `/v1/queue/operations/{id}` | `memories:write`, `queue:read` for receipt lookup |
| Queue inspection and administration | `/v1/queue/status`, `/v1/queue/jobs/{id}`, `/run`, `/retry`, `/v1/queue/run-next` | `queue:read`, `admin:queue` for execution/retry/cancellation |

Every receiving route also checks the resource's current workspace and ownership
rules. A token's administrator role does not bypass its explicit workspace restriction.
Session IDs, including archived IDs, cannot be replaced by creation. Session archival
retains underlying memory records. Webhook archival preserves delivery history;
private signing secrets are excluded from endpoint responses. A webhook test queues
all enabled caller-owned endpoints in the requested workspace; actual network delivery
is recorded separately. No test bypasses HTTPS destination policy.

Conflict acknowledgement/dismissal changes its review state and requires a writable
memory plus visibility of all sources. Consolidation remains deterministic local
reasoning with its existing native compatibility behavior. The operation ID protects
retries from duplicate enqueueing; incompatible payload reuse fails. Started work
cannot be cancelled, and unknown outcomes require reconciliation in the owning backend.
Existing dashboard compatibility paths remain until replacement and recovery gates pass.


## Actor credential coordination

Oathweave coordinates identities; HiveMem retains ownership of its native credentials.
`POST /v1/actor-credentials/{operationId}` accepts a reviewed explicit enroll, rotate,
renew or disable policy, requiring `admin:agents` and current workspace/scope authority.
The SHA-256 operation ID binds an exact owner and request policy. The mutation and
AES-GCM encrypted recovery receipt enter the same durable snapshot before success.
An identical retry returns the original credential for at most fifteen minutes;
it does not create another account or rotate its generation. Credentials retain
their original absolute deadline across rotation. Rotation/disable invalidates
older credential generations and recovery receipts at once.

Rotate, renew and disable reach only an agent the operator already ran a credential
operation for through this API: it enrolled the agent, or rotated, renewed or disabled
it before. The stored operation records, which are kept for the life of the store, are
the evidence. Workspace membership gives no such authority, because a workspace
administrator can add any agent as a member. A HiveMem administrator (`admin:all` or
the admin role) may act on any agent, and an operation it runs is recorded under its
own identity. The administrator identity a Hive installation provisions is never a
target, for any caller. `disable` keeps the agent's display name and description; the
values in the request are ignored.

`enroll` creates the agent, and with it the authority to rotate and disable that ID
later, so it refuses an ID that is already an identity even when no agent record
exists for it yet (`403`): the local ID of a configured account or service link
(`HIVEMEM_OATHWEAVE_IDENTITIES_JSON`, `HIVEMEM_OATHWEAVE_SERVICES_JSON`), the caller's
own ID, and the owner (or a member with the owner role) of any workspace. An ID that
already has an agent record still answers `409`. A retry of a recorded enrollment is
answered from its receipt as before.

`renew` is the one action that sets a new deadline, again at most 720 hours ahead.
It applies only to an existing, active agent and never adds a permission: the
requested scopes must be held by the agent's workspace membership (when the
workspace has a record) and by its last issued credential, as well as by the
operator. It issues a new credential generation. The previous generations keep
working for `grace_seconds` (default 3600, at most 86400, 0 for none) so the agent
can switch over, then stop; the response's `previous_credential_valid_until` says
when. A token refreshed from a previous credential keeps that generation, so it
stops at the same time. A rotation or disable during the grace period ends it.
Every enroll, rotate, renew and disable is recorded in `/v1/admin/audit` as
`actor-credential.<action>` with the agent, workspace, generation and deadline,
never the token. `GET /v1/capabilities` reports `actor_credential_renewal:
renew-grace-v1` when renewal is available.

### Handing an agent's renewal to another operator

An agent that an administrator enrolled, or that a fleet manager enrolled under an identity
it no longer uses, has no operator of record that can renew it. A HiveMem administrator
(`admin:all` or the admin role) hands it over with the action `assign` on the same route.
`GET /v1/capabilities` reports `actor_credential_assignment: assign-v1` when it is available.

1. Read the operator string. The operator calls `GET /v1/auth/me` with the credential it
   will renew with and reads `credential_operator`, for example
   `https://identity.example.com:example-fleet` for a linked Oathweave service or
   `native:example-fleet` for a HiveMem token without an issuer. It is the issuer of the
   credential, a colon and the local ID, and it is matched exactly. An administrator can also
   read the operators already on record for an agent from `GET /v1/agents/{agent_id}` or
   `GET /v1/agents` (`credential_operators`, administrators only): each entry has the `operator` string, the
   `operations` on record for it (`enroll`, `rotate`, `renew`, `disable`, `assign`), the
   `assigned_workspace_ids` and `last_recorded_at`.
2. Assign, as an administrator, with a new SHA-256 operation ID:

   ```http
   POST /v1/actor-credentials/{operationId}
   ```

   ```json
   { "action": "assign", "agent_id": "example-agent", "operator": "https://identity.example.com:example-fleet", "workspace_id": "default" }
   ```

   The answer repeats the assignment and carries no credential:

   ```json
   { "ok": true, "agent_id": "example-agent", "operation_id": "<operationId>", "operator": "https://identity.example.com:example-fleet", "workspace_id": "default" }
   ```

3. The operator renews as usual (`"action": "renew"`), with `admin:agents` and the scopes
   it renews.

`assign` takes exactly these four fields. It issues no credential and changes no
permission, scope, deadline or generation, and earlier receipts stay valid. It answers
`403` for a caller that is not an administrator, `404` for an agent that does not exist or
a workspace without a record other than `default`, `409` for a disabled agent, `403` for
the administrator identity a Hive installation provisions and for an agent without a
credential issued through this route (enroll or rotate it first, so that a renewal has a
bound), and `422` for an operator that is not `<issuer>:<local id>` in printable ASCII
without spaces (at most 256 characters) or for any other field. An identical retry answers
the same for as long as the record exists; the operation ID stays bound to its
administrator and its exact request (`409` otherwise). It is recorded in `/v1/admin/audit`
as `actor-credential.assign` with the agent, workspace and operator.

What the assignment gives:

- The operator is an operator of record for the agent, as if it had enrolled it. `rotate`,
  `renew` and `disable` no longer answer "no credential operation on record" for it.
- `workspace_id` names the workspace the renewal is handed over for. In the `default`
  workspace without a record, where every credential operation otherwise needs the admin
  role, an assignment that names `default` lets that operator `renew` that agent. Nothing
  else opens there: `enroll`, `rotate` and `disable` still need the admin role, also for the
  assigned operator, and a token restricted to other workspaces is still refused.
- A workspace with a record keeps its rules: the operator must administer the workspace
  and the agent must be a member to be renewed there. An operator of record that
  administers such a workspace can also rotate and disable the agent, as before.
- The bounds of a renewal do not move: it never adds a permission to what the agent's
  last credential (and its workspace membership, where there is a record) holds, and the
  operator must hold the scopes it renews.

An operator that changes how it signs in is a different operator and needs its own
assignment. An assignment is not withdrawn by a route; an administrator contains the agent
by rotating or disabling it.

`DELETE /v1/actor-credentials/{operationId}/receipt` acknowledges the caller-owned
receipt. An expired or acknowledged receipt cannot be replayed: reconcile the
original outcome rather than creating replacement work. Secret-bearing responses
use `Cache-Control: no-store`. Product backup and restore preserve encrypted
receipts and signing state; operator evidence remains outside Git.
