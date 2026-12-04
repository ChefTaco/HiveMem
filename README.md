# HiveMem

HiveMem stores, retrieves and consolidates long-term memory for agents, with workspaces, sessions, a knowledge graph and per-account permissions.

It is one product in the [Hive:Magnus](https://github.com/ChefTaco/hive) suite, and it also runs on its own. The [Hive installer](https://github.com/ChefTaco/hive#readme) deploys tested combinations of the suite's products.

This project was extracted from Hive with its migration history and client protocols intact. `provenance.json` records the source revision and original file hashes.

```text
                    ___
                ___/   \___
            ___/   \___/   \___
           /   \___/   \___/   \
           \___/   \___/   \___/   HiveMem
           /   \___/   \___/   \
           \___/   \___/   \___/
               \___/   \___/
                   \___/
```

HiveMem is the shared long-term memory layer for autonomous agents, IDE tools, CLIs, and runtime integrations. Instead of making every client reinvent embeddings, retrieval, deduplication, provenance, and access control, HiveMem gives them one secure, server-side system for remembering facts, preferences, incidents, and derived conclusions.

The production runtime is the strict TypeScript core in [`ts-core/`](ts-core), backed by Qdrant — it stores, retrieves, and deduplicates episodic, semantic, and procedural memories, plus an agent's self-knowledge and developmental records, across agents with provenance tracking, scope isolation, and server-side embedding. The old FastAPI/Python service has been removed; Python remains only for SDK/plugin tooling.

**Read next:** [API reference](HIVEMEM_API.md) · [Architecture](APP_ARCHITECTURE.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md)

## Features

- **No model required.** Clients send plain text. By default HiveMem retrieves with deterministic lexical search over a token-hash embedding (`hivemem-token-hash-v1`, 768 dimensions); an optional OpenAI-compatible embeddings endpoint adds a semantic shadow index.
- **Per-agent scoping and scoped tokens.** `shared_*` collections are visible only within an authorized workspace; `{agent_id}_private_*` collections (an encoded name for agent IDs Qdrant cannot store, see [APP_ARCHITECTURE.md](APP_ARCHITECTURE.md#data-model)) are visible only to their owner, while admin tokens can read every collection. Agent identity is derived from the JWT `sub` claim. The TypeScript core supports bounded scoped tokens and persistent `jti` revocation.
- **Workspaces, sessions, and episodes.** Lightweight `workspace_id` and `session_id` filters group memories; optional episodes/messages preserve raw chronology and can asynchronously produce ordinary memories. Workspace records carry policies, members, and effective settings cascades while preserving the indexed Option A storage model.
- **Semantic, text, and hybrid search.** Vector, full-text, and hybrid endpoints share a structured filter DSL with logical operators, `metadata.*` paths, valid-time `as_of` filtering, explainability, and optional MMR diversity controls.
- **Source-cited chat & context.** `POST /v1/chat` and `/v1/context` return deterministic, source-cited answers and token-budgeted prompt packages without calling an external LLM.
- **Async reasoning queue.** Memory writes enqueue summary, peer-card, representation, conflict-scan, consolidation, dream, sleep, and forgetting-review jobs to a Qdrant-backed queue with token-threshold batching, cooldown awareness, worker heartbeats, stale-lock recovery, and retention/archive summaries.
- **Operational telemetry and governance.** Consolidation cron runs and cursors persist separately from queue jobs; `/metrics` exposes request, embedding, Qdrant, queue, consolidation, and webhook metrics; health (no credentials needed) reports versions and subsystem readiness; admin audit APIs query memory write history, workspace export produces a portable bundle without webhook secrets, and workspace import loads one into another installation.
- **Webhooks.** REST-managed endpoints with timestamped HMAC signatures and delivery nonces cover `memory.created`, `session.created`, `summary.updated`, `peer_card.updated`, `conflict.detected`, `queue.empty`, and `webhook.test`.
- **Operator and agent surfaces.** Python/TypeScript SDKs, REST helper scripts, the Hermes Agent memory-provider plugin, and the memory pages of [HiveXUI](https://github.com/ChefTaco/HiveXUI), the suite UI, all use the REST API.
- **Compatibility tests.** The TypeScript core uses deterministic node:test coverage for REST compatibility, Qdrant hydration, reasoning, dashboard compatibility routes, and the Hermes plugin contract.

## Install

Since 1.3, HiveMem ships only as a container image, `ghcr.io/cheftaco/hivemem`, for `linux/amd64`
and `linux/arm64`. Each release is tagged with its exact version (for example `1.15.2`; there
is no `latest` tag), and its [GitHub release](https://github.com/ChefTaco/HiveMem/releases)
records the image digest.

**With the Hive suite.** HiveMem is normally installed by `hive.sh`, the
[Hive suite controller](https://github.com/ChefTaco/hive#install-the-suite), in both the
`core` and `full` profiles. The controller pins the image by digest from a signed release
manifest, writes its configuration and secrets, and runs its private Qdrant. The HiveMem version
a suite release installs is the one in its signed release manifest; see the
[current Hive release](https://github.com/ChefTaco/hive/releases).

**Legacy npm packages.** HiveMem 1.3 and later are not published on npm. The npm package
`@hivemagnus/hivemem-server` (the name the server source still uses) and the image
`ghcr.io/cheftaco/hivemem-server` are the legacy 1.x line from the Hive repository:
`npm install` and `npx` resolve that package to 1.2.2, not to this release. The
[Hive README](https://github.com/ChefTaco/hive#the-retired-npm-packages) describes that line.
The TypeScript client, [`@hivemagnus/hivemem-sdk`](sdks/typescript), is published on npm.
The Python client, [`hivemem-sdk`](sdks/python), is installed from a `python-sdk-vX.Y.Z` tag of
this repository; it is not on PyPI.

**On its own.** Run the image with a Qdrant it can reach. This example keeps Qdrant on a
private Docker network and publishes HiveMem on loopback only:

```bash
umask 077
cat > hivemem.env <<EOF
HIVEMEM_JWT_SECRET=$(openssl rand -hex 32)
HIVEMEM_QDRANT_URL=http://hivemem-qdrant:6333
HIVE_AUTO_MIGRATE=true
HIVE_HEALTH_URL=http://localhost:18790/v1/health/ready
EOF

docker network create hivemem
docker run -d --name hivemem-qdrant --network hivemem -v hivemem-qdrant:/qdrant/storage \
  ghcr.io/cheftaco/hive-qdrant:1.18.3-3

docker run --rm --network hivemem --env-file hivemem.env ghcr.io/cheftaco/hivemem:1.15.2 check
docker run -d --name hivemem --network hivemem -p 127.0.0.1:18790:18790 \
  -v hivemem-data:/data --env-file hivemem.env ghcr.io/cheftaco/hivemem:1.15.2

# Once it reports healthy
curl http://127.0.0.1:18790/v1/health/ready
docker run --rm --env-file hivemem.env ghcr.io/cheftaco/hivemem:1.15.2 \
  issue-token --subject operator --role admin
```

The image's entry point is the server CLI, so its commands (`check`, `migrate`,
`issue-token`, `env-schema`) follow the image name. The image sets `HIVEMEM_TS_CORE_HOST=0.0.0.0`,
so the server listens on every interface inside the container; publish the port on loopback or
a private address, as above, and set `HIVEMEM_TS_CORE_HOST` to override it. This serves plain
HTTP; for anything beyond loopback, mount a certificate and key under `/config`, set
`HIVEMEM_TLS_CERT_FILE` and `HIVEMEM_TLS_KEY_FILE`, and drop the `HIVE_HEALTH_URL` override
so the health check uses its HTTPS default. `HIVE_AUTO_MIGRATE=true` lets the first start
initialize storage; later migrations need a verified backup. See
[ts-core/README.md](ts-core/README.md) for configuration and token issuance.

## Quick Start (development)

```bash
# 1. Start Qdrant (bound to localhost)
docker compose -f docker/docker-compose.yml up -d qdrant

# 2. Install dependencies and hooks, then build and test the TypeScript core
npm run bootstrap
npm run build
npm run test:ts-core

# 3. Configure: HIVEMEM_JWT_SECRET is required (at least 32 bytes)
umask 077
cp .env.example .env
sed -i -e '/^HIVEMEM_JWT_SECRET=$/d' \
  -e "s|^HIVEMEM_STORAGE_PATH=.*|HIVEMEM_STORAGE_PATH=$PWD/.hive-dev/memory|" \
  -e 's|^HIVE_AUTO_MIGRATE=.*|HIVE_AUTO_MIGRATE=true|' .env
printf 'HIVEMEM_JWT_SECRET=%s\n' "$(openssl rand -hex 32)" >> .env

# 4. Run the TypeScript core over plain HTTP on 127.0.0.1:18790
npm --prefix ts-core start -- --env-file "$PWD/.env"

# 5. Health checks
curl http://localhost:18790/v1/health
curl http://localhost:18790/v1/health/ready
```

To run the release image from this checkout instead of step 4, add the `full` profile:
`docker compose -f docker/docker-compose.yml --profile full up -d --build` (it reads `.env`
from step 3 and overrides its storage path and Qdrant URL for the container).

The default development URL is `http://localhost:18790`. Production deployments typically expose HTTPS on `HIVEMEM_WEB_PORT` (commonly `443`) behind a hostname of your choice; refer to clients through `HIVEMEM_API_URL` rather than a hard-coded host.

## Architecture

```text
Agent clients (SDKs, Hermes provider, custom integrations)
  └─ Plain text over HTTPS to HiveMem API ($HIVEMEM_API_URL)
       └─ Deterministic token-hash retrieval, optional semantic shadow index
       └─ Qdrant :6333/:6334 (bound to localhost by default)
       └─ Local state under $HIVEMEM_STORAGE_PATH (/data/memory in the container image, /var/opt/hivemem in the systemd unit, otherwise ~/.hive/memory)
```

See [APP_ARCHITECTURE.md](APP_ARCHITECTURE.md) for internals, request flow, data model, and operational behavior, and [HIVEMEM_API.md](HIVEMEM_API.md) for the REST contract.

## Security

Security hardening notes, including webhook destination policy, token handling, and reporting guidance, live in [SECURITY.md](SECURITY.md).

The optional `test:agent-rename` drill (Docker and a completed build) runs
`hivemem-server rename-agent` against a disposable Qdrant container and the native CLI:
`HIVEMEM_RENAME_TEST_CONFIRM=isolated-synthetic-installation npm run test:agent-rename`. It
checks that the rename is refused while HiveMem runs and while the target owns data, moves
private memories with their vectors, is idempotent, and leaves the old subject refused. It then
merges an old identity into an agent a fleet manager enrolled and renewed, with a workspace
move, and checks that the agent's tokens and its renewal still work. CI runs it.

The optional `test:webhook-worker` drill requires Docker, OpenSSL, the locally
available `ghcr.io/cheftaco/hive-qdrant:1.18.3-3` image and a completed build. Run it with
`HIVEMEM_WEBHOOK_TEST_CONFIRM=isolated-synthetic-installation npm run test:webhook-worker`.
It creates its own temporary native CLI profile, scoped API identity, Qdrant
container and HTTPS receiver. Only that isolated profile allows the exact
`localhost` receiver and trusts its generated certificate; ordinary SSRF and TLS
rules remain unchanged. The real background worker emits a test and memory-created
event, exposes delivery history after a process restart, records a receiver's
HTTP failure, and stops queuing disabled endpoints. All resources created by the
drill are removed. Existing profiles, services and webhook endpoints are never
selected.

## Audit export

`GET /v1/audit/export` serves HiveMem's audit records as suite HiveAuditRecord v1, oldest
first and keyset-paged, for a security collector. It accepts administrators and Oathweave
service tokens holding the permission **`hivemem:audit:read`** (link the service with the
`audit:read` scope). See [HIVEMEM_API.md](HIVEMEM_API.md#suite-audit-export) and
[docs/OATHWEAVE.md](docs/OATHWEAVE.md#audit-export-collectors).

## Contributing

If you'd like to improve HiveMem, start with [CONTRIBUTING.md](CONTRIBUTING.md) for local setup, test commands, and pull request guidance.

## Changelog

Release notes and noteworthy project changes live in [CHANGELOG.md](CHANGELOG.md).

## License

Apache License 2.0. See [LICENSE](LICENSE).

## Testing

```bash
npm --prefix ts-core run typecheck
npm --prefix ts-core test
npm run test:dual-stack
npm run test:hermes-dual-stack
npm --prefix sdks/typescript run typecheck
npm --prefix sdks/typescript test
```

The TypeScript core tests are the production gate.

No test needs an embedding model: retrieval uses the deterministic token-hash embedding, and the semantic index tests use a local fake endpoint. `test:hermes-dual-stack` needs a Python virtualenv at `.venv` with the plugin's test dependencies. The Docker Compose Qdrant service sets a higher `nofile` ulimit so Qdrant can reopen many collections and payload indexes reliably after restarts.

For remote integration testing against a separate host, do not expose Qdrant directly. Run the tests on the HiveMem host, use an SSH tunnel or VPN/firewall rule that restricts Qdrant access to trusted clients, or point tests at the HiveMem API where applicable.

## SDKs, UI, and Integrations

HiveMem ships several first-party integration surfaces, all backed by the same REST API:

- `sdks/python` — sync/async REST client with context-format helpers and typed errors.
- `sdks/typescript` — fetch-based TypeScript client for Node and browser-compatible runtimes.
- `ts-core` — production strict TypeScript core for the REST API, dashboard compatibility routes, queue worker, reasoning, and Qdrant persistence.
- `scripts/` — small REST helper scripts for registration, backup, pruning, and local seed data.
- `hermes-plugin/` — Hermes Agent `MemoryProvider` implementation, deploy script, and tests.

For direct REST smoke checks:

```bash
curl "$HIVEMEM_API_URL/v1/health/ready"
curl "$HIVEMEM_API_URL/v1/memories/search" \
  -H "Authorization: Bearer $HIVEMEM_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"query":"what do we know about qdrant backups?","workspace_id":"default","limit":5}'
```

HiveMem has no dashboard of its own. In the Hive:Magnus suite, [HiveXUI](https://github.com/ChefTaco/HiveXUI) is the browser UI for memories, workspaces and operations such as sessions, webhooks, the graph, conflicts, consolidation and the queue. It is deployed by the [Hive installer](https://github.com/ChefTaco/hive). HiveMem keeps its own API and still runs on its own, through that API. `GET /dashboard` now returns only a placeholder page; the `/dashboard/login` and `/dashboard/api/*` compatibility routes remain for existing callers.

## Register an Agent

```bash
# Requires an admin JWT in $HIVEMEM_ADMIN_TOKEN or --token
python scripts/register_agent.py --agent-id agent-alpha --display-name "Agent Alpha"
```

Admin JWTs are HS256 bearer tokens signed with `HIVEMEM_JWT_SECRET` and `"role":"admin"`. `HIVEMEM_ADMIN_TOKEN` is a deploy/tooling convention for carrying one of those JWTs; it is not a separate server-side auth mechanism. Agent JWTs are shown **once** - store them in the consuming project's secret manager (for example, an OS keyring, a sealed secret, or a per-host `~/.hivemem/credentials/<agent>.json`). Use admin-only `POST /v1/auth/tokens`, bounded `/v1/auth/refresh`, and persistent `/v1/auth/revoke` for the TypeScript token flow; rotate `HIVEMEM_JWT_SECRET` to invalidate every token at once.

## Hermes Agent Memory Provider

The `hermes-plugin/` directory contains a Python Hermes Agent memory-provider plugin named `hivemem`. The deploy script installs it into a Hermes profile as `$HERMES_HOME/plugins/hivemem`, selects `memory.provider: hivemem`, and calls the HiveMem REST API for long-term recall and CRUD-style memory tools. The plugin stays Python while Hermes Agent is Python; the TypeScript migration target is the HiveMem service core and shared contracts behind this REST boundary.

```bash
HERMES_HIVEMEM_TOKEN="$HERMES_HIVEMEM_TOKEN" bash hermes-plugin/scripts/deploy_hermes_plugin.sh \
  --hermes-home "$HOME/.hermes" \
  --api-url "$HIVEMEM_API_URL" \
  --set-active

hermes hivemem status
hermes hivemem test --write-check
```

Non-secret provider configuration is written to `$HERMES_HOME/hivemem.json`; `HERMES_HIVEMEM_TOKEN` is stored in the mode-`0600` Hermes profile `.env`. Non-loopback endpoints require HTTPS with hostname verification against system trust or a PEM supplied through `--ca-file`/`HERMES_HIVEMEM_CA_FILE`; the provider does not follow credentialed redirects.

Plugin tests run independently of Qdrant using a fake HiveMem HTTP server:

```bash
pytest hermes-plugin/tests -v
```

Real-Hermes contract tests are marked `hermes` and run when Hermes Agent is importable.

Container probes use a loopback `HIVE_HEALTH_URL`. Override its port/protocol for
the selected deployment. When the service certificate uses a DNS name, set
`HIVE_HEALTH_TLS_NAME` to that name and `NODE_EXTRA_CA_CERTS` to the approved CA
bundle when needed. Probes retain certificate verification. Runtime state belongs
in `/data`; mount only product-owned protected configuration in `/config`.

## Fresh suite initialization

Fresh suite initialization may set `HIVEMEM_INITIAL_ACCOUNT_FILE` to a protected,
server-owned mode-0600 JSON file: `{"schema":1,"id":"synthetic-new-memory-account","displayName":"Operator"}`.
It enrolls that exact identity only in an empty store, issues no bearer token,
and records completion after durable persistence. Restarts preserve its ID and
credential generation; changed inputs, unrelated existing accounts or a missing
persisted identity require reviewed enrollment or recovery. Rehearsals skip this
initializer. Oathweave issuer/subject mappings remain explicit product configuration.

## Native deployment runtime checks

Source deployment checks the Node.js used by npm and `/usr/bin/node`, which the
installed systemd service uses, against the current package `engines.node` policy.
An unsupported runtime stops deployment before remote writes or service restarts.
Update the system interpreter as well as any shell-specific Node.js installation.
