import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { InMemoryHiveMemStore, QdrantHiveMemPersistence, type AuthPrincipal, type JsonObject } from "../src/index.js";
import { applyAgentRename, parseWorkspaceMoves, planAgentRename } from "../src/agent-rename.js";

interface StoredPoint {
  id: string;
  vector: number[];
  payload: JsonObject;
}

it('normalizes long trailing slash sequences before Qdrant requests', { timeout: 2000 }, async () => {
  let requested = '';
  const persistence = new QdrantHiveMemPersistence({
    url: 'http://127.0.0.1:6333' + '/'.repeat(100_000),
    fetchImpl: async (input) => {
      requested = String(input);
      return new Response(JSON.stringify({ result: { collections: [] } }));
    },
  });
  await persistence.probe();
  assert.equal(requested, 'http://127.0.0.1:6333/collections');
});

it("recovers a Qdrant collection larger than the JavaScript argument limit", async () => {
  const total = 130_000;
  const collection = "shared_episodic";
  let fetched = 0;
  const persistence = new QdrantHiveMemPersistence({
    url: "http://127.0.0.1:6333",
    fetchImpl: async (input, init) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname === "/collections") return Response.json({ result: { collections: [{ name: collection }] } });
      assert.equal(pathname, `/collections/${collection}/points/scroll`);
      const { offset = 0, limit, with_vector } = JSON.parse(String(init?.body)) as {
        offset?: number; limit: number; with_vector: boolean;
      };
      assert.equal(offset, fetched);
      assert.equal(limit, 256);
      assert.equal(with_vector, true);
      const end = Math.min(offset + limit, total);
      const points = Array.from({ length: end - offset }, (_, index) => ({
        id: offset + index,
        payload: { id: `memory-${offset + index}`, content: "Synthetic memory" },
      }));
      fetched = end;
      return Response.json({ result: { points, next_page_offset: end < total ? end : null } });
    },
  });

  const { memories } = await persistence.load();
  assert.equal(memories.length, total);
  assert.ok(memories.every((memory, index) => memory.id === `memory-${index}`));
});

function principal(agentId = "agent-a", role?: string): AuthPrincipal {
  return { agentId, scopes: ["*"], rawClaims: role ? { role } : {} };
}

async function readJson(request: IncomingMessage): Promise<JsonObject> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonObject;
}

function send(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
  response.end(payload);
}

function pathParts(request: IncomingMessage): string[] {
  return (request.url ?? "/").split("?")[0]!.split("/").filter(Boolean).map(decodeURIComponent);
}

interface FakeQdrant {
  baseUrl: string;
  server: Server;
  collections: Set<string>;
  points: Map<string, Map<string, StoredPoint>>;
}

async function startFakeQdrant(): Promise<FakeQdrant> {
  const collections = new Set<string>();
  const points = new Map<string, Map<string, StoredPoint>>();
  const server = createServer(async (request, response) => {
    try {
      const parts = pathParts(request);
      if (request.method === "GET" && parts.length === 1 && parts[0] === "collections") {
        send(response, 200, { result: { collections: [...collections].sort().map((name) => ({ name })) } });
        return;
      }
      if (request.method === "PUT" && parts.length === 2 && parts[0] === "collections") {
        // Qdrant 1.18.3 answers 422 for these characters and for names over 255 characters.
        if (/[\u0000\u001f"*/:<>?\\|]/u.test(parts[1]!) || parts[1]!.length > 255) {
          send(response, 422, { status: { error: "Validation error in path parameters: [collection_name: collection name cannot contain a reserved char]" } });
          return;
        }
        collections.add(parts[1]!);
        if (!points.has(parts[1]!)) points.set(parts[1]!, new Map());
        send(response, 200, { result: true, status: "ok" });
        return;
      }
      if (request.method === "POST" && parts[3] === "delete") {
        const body = await readJson(request);
        for (const id of body.points as string[]) points.get(parts[1]!)?.delete(id);
        send(response, 200, { result: true });
        return;
      }
      if (request.method === "PUT" && parts.length === 3 && parts[0] === "collections" && parts[2] === "points") {
        const collection = parts[1]!;
        collections.add(collection);
        const body = await readJson(request);
        const rawPoints = Array.isArray(body.points) ? body.points : [];
        const stored = points.get(collection) ?? new Map<string, StoredPoint>();
        for (const raw of rawPoints) {
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
          const point = raw as { id?: unknown; vector?: unknown; payload?: unknown };
          if (typeof point.id !== "string" || !Array.isArray(point.vector) || !point.payload || typeof point.payload !== "object" || Array.isArray(point.payload)) continue;
          stored.set(point.id, { id: point.id, vector: point.vector as number[], payload: point.payload as JsonObject });
        }
        points.set(collection, stored);
        send(response, 200, { result: { operation_id: 1, status: "completed" } });
        return;
      }
      if (request.method === "POST" && parts.length === 4 && parts[0] === "collections" && parts[2] === "points" && parts[3] === "scroll") {
        const collection = parts[1]!;
        const stored = [...(points.get(collection)?.values() ?? [])];
        send(response, 200, { result: { points: stored.map((point) => ({ id: point.id, payload: point.payload, vector: point.vector })), next_page_offset: null } });
        return;
      }
      send(response, 404, { status: "error", result: null });
    } catch {
      send(response, 500, { status: "error", error: "Invalid fake Qdrant request" });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return { baseUrl: "http://127.0.0.1:" + address.port, server, collections, points };
}

describe("Qdrant HiveMem persistence", () => {
  let fake: FakeQdrant;

  before(async () => {
    fake = await startFakeQdrant();
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => fake.server.close((error) => (error ? reject(error) : resolve())));
  });

  it("loads cleanly from an empty Qdrant and round-trips store snapshots", async () => {
    const persistence = new QdrantHiveMemPersistence({ url: fake.baseUrl });
    const empty = await persistence.load();
    assert.equal(empty.memories.length, 0);
    assert.equal(empty.queueJobs.length, 0);

    const store = new InMemoryHiveMemStore({ persistence });
    const agent = principal();
    const memory = store.createMemory(agent, {
      content: "Qdrant persistence keeps TypeScript HiveMem durable.",
      type: "semantic",
      scope: "private",
      workspace_id: "default",
      tags: ["qdrant", "typescript"],
    });
    const shared = store.createMemory(agent, {
      content: "Shared Qdrant memory uses the Python-compatible collection.",
      type: "episodic",
      scope: "shared",
      workspace_id: "default",
    });
    const session = store.createSession(agent, { session_id: "qdrant-session", scope: "private", workspace_id: "default" });
    const webhook = store.createWebhook(agent, { url: "https://example.com/hivemem-ts", workspace_id: "default" });
    const episode = store.createEpisode(agent, { episode_id: "qdrant-episode", session_id: session.session_id, workspace_id: "default" });
    const message = store.appendEpisodeMessage(agent, episode.episode_id, { message_id: "qdrant-message", content: "Persist this message.", role: "user" });
    await store.flushPersistence();

    assert.equal(fake.collections.has("agent-a_private_semantic"), true);
    assert.equal(fake.collections.has("shared_episodic"), true);
    assert.equal(fake.collections.has("_agents"), true);
    assert.equal(fake.collections.has("_sessions"), true);
    assert.equal(fake.collections.has("_webhooks"), true);
    assert.equal(fake.collections.has("_episodes"), true);
    assert.equal(fake.collections.has("_queue"), true);
    assert.equal(fake.points.get("agent-a_private_semantic")?.size, 1);
    assert.equal(fake.points.get("shared_episodic")?.size, 1);
    const storedMemory = [...(fake.points.get("agent-a_private_semantic")?.values() ?? [])][0];
    assert.equal(storedMemory?.vector.length, 768);
    assert.equal(storedMemory?.payload.id, memory.id);

    const loaded = await persistence.load();
    const hydrated = new InMemoryHiveMemStore({ snapshot: loaded });
    assert.equal(hydrated.getMemory(agent, memory.id).content, memory.content);
    assert.equal(hydrated.getMemory(principal("agent-b"), shared.id).id, shared.id);
    assert.equal(hydrated.listSessions(agent, new URLSearchParams()).some((item) => item.session_id === session.session_id), true);
    assert.equal(hydrated.listWebhooks(agent, new URLSearchParams()).some((item) => item.id === webhook.id), true);
    assert.equal(hydrated.getEpisode(agent, episode.episode_id).messages.some((item) => item.id === message.id), true);
    assert.equal(hydrated.queueStatus(agent, new URLSearchParams("task_type=message_extract")).jobs.some((job) => job.id === message.memory_job_id), true);
  });

  it("writes conclusions with the legacy 768-dimensional Qdrant schema", async () => {
    const persistence = new QdrantHiveMemPersistence({ url: fake.baseUrl });
    const snapshot = await persistence.load();
    const timestamp = new Date().toISOString();
    snapshot.conclusions.push({
      id: 'legacy-conclusion', owner_agent_id: 'agent-a', observer_peer_id: 'agent-a',
      observed_peer_id: 'agent-a', session_id: null, workspace_id: 'default',
      source_memory_ids: [], content: 'Compatibility fixture', kind: 'manual',
      confidence: 1, metadata: {}, created_at: timestamp, updated_at: timestamp,
      supersedes: null, superseded_by: null, deleted_at: null,
    });
    await persistence.save(snapshot);
    const conclusion = [...(fake.points.get('_conclusions')?.values() ?? [])].find((point) => point.payload.id === 'legacy-conclusion');
    assert.equal(conclusion?.vector.length, 768);
  });

  it("normalizes legacy Qdrant memory payloads without ids", async () => {
    fake.collections.add("legacy-agent_private_episodic");
    fake.points.set("legacy-agent_private_episodic", new Map([
      ["legacy-point-1", {
        id: "legacy-point-1",
        vector: [1, ...Array<number>(767).fill(0)],
        payload: {
          agent_id: "legacy-agent",
          content: "Legacy memory payloads did not always include ids.",
          type: "episodic",
          scope: "private",
          source: "conversation",
          created_at: "2026-01-01T00:00:00.000Z",
          updated_at: "2026-01-01T00:00:00.000Z",
          tags: ["legacy"],
        },
      }],
      ["legacy-point-2", {
        id: "legacy-point-2",
        vector: [0, 1, ...Array<number>(766).fill(0)],
        payload: {
          agent_id: "legacy-agent",
          content: "A second legacy memory must not overwrite the first one.",
          type: "episodic",
          scope: "private",
          source: "conversation",
          created_at: "2026-01-02T00:00:00.000Z",
          updated_at: "2026-01-02T00:00:00.000Z",
          tags: ["legacy"],
        },
      }],
    ]));

    const loaded = await new QdrantHiveMemPersistence({ url: fake.baseUrl }).load();
    const legacy = loaded.memories.filter((memory) => memory.agent_id === "legacy-agent");

    assert.equal(legacy.length, 2);
    assert.deepEqual(legacy.map((memory) => memory.id).sort(), [
      "legacy-agent_private_episodic:legacy-point-1",
      "legacy-agent_private_episodic:legacy-point-2",
    ]);
    assert.equal(legacy.every((memory) => memory.workspace_id === "default"), true);
  });
});


describe("collection transitions", () => {
  it("removes old shared payloads and preserves vectors across restart", async () => {
    const fake = await startFakeQdrant();
    try {
      const persistence = new QdrantHiveMemPersistence({ url: fake.baseUrl });
      await persistence.load();
      const store = new InMemoryHiveMemStore({ persistence });
      const memory = store.createMemory(principal(), { content: "move fixture", type: "semantic", scope: "shared" });
      await store.flushPersistence();
      const vector = [...fake.points.get("shared_semantic")!.values()][0]!.vector;
      store.privatizeMemory(principal(), { memory_id: memory.id });
      await store.flushPersistence();
      assert.equal(fake.points.get("shared_semantic")!.size, 0);
      const restored = await new QdrantHiveMemPersistence({ url: fake.baseUrl }).load();
      assert.equal(restored.memories.filter((item) => item.id === memory.id).length, 1);
      assert.equal(restored.memories.find((item) => item.id === memory.id)!.scope, "private");
      assert.deepEqual([...fake.points.get("agent-a_private_semantic")!.values()][0]!.vector, vector);
    } finally { await new Promise<void>((resolve) => fake.server.close(() => resolve())); }
  });
});


it("replays a durable move journal after interruption while preserving original vectors", async () => {
  const fake = await startFakeQdrant(); const directory = mkdtempSync(join(tmpdir(), 'hivemem-journal-'));
  try {
    const first = new QdrantHiveMemPersistence({ url: fake.baseUrl }); await first.load();
    const source = new InMemoryHiveMemStore({ persistence: first });
    const record = source.createMemory(principal(), { content: 'journal fixture', type: 'semantic', scope: 'shared' }); await source.flushPersistence();
    const original = [...fake.points.get('shared_semantic')!.values()][0]!; original.vector = Array<number>(768).fill(0.125);
    let fail = true;
    const interrupted = new QdrantHiveMemPersistence({ url: fake.baseUrl, journalPath: join(directory, 'pending.json'), fetchImpl: async (url, init) => { if (fail && String(url).includes('agent-a_private_semantic/points?')) throw new Error('process interruption'); return fetch(url, init); } });
    const store = new InMemoryHiveMemStore({ snapshot: await interrupted.load(), persistence: interrupted });
    store.privatizeMemory(principal(), { memory_id: record.id }); await assert.rejects(store.flushPersistence(), /indeterminate/);
    assert.equal(fake.points.get('shared_semantic')!.size, 0);
    fail = false;
    const recovered = await new QdrantHiveMemPersistence({ url: fake.baseUrl, journalPath: join(directory, 'pending.json') }).load();
    assert.equal(recovered.memories.filter((item) => item.id === record.id).length, 1);
    assert.equal(recovered.memories.find((item) => item.id === record.id)!.scope, 'private');
    assert.deepEqual([...fake.points.get('agent-a_private_semantic')!.values()][0]!.vector, original.vector);
  } finally { await new Promise<void>((resolve) => fake.server.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); }
});

it("resumes an interrupted agent rename from its journal with the original vectors", async () => {
  const fake = await startFakeQdrant(); const directory = mkdtempSync(join(tmpdir(), 'hivemem-rename-journal-'));
  try {
    const first = new QdrantHiveMemPersistence({ url: fake.baseUrl }); await first.load();
    const source = new InMemoryHiveMemStore({ persistence: first });
    const record = source.createMemory(principal('hive-router'), { content: 'rename journal fixture', type: 'semantic', scope: 'private' }); await source.flushPersistence();
    const original = [...fake.points.get('hive-router_private_semantic')!.values()][0]!; original.vector = Array<number>(768).fill(0.25);
    const journalPath = join(directory, 'pending.json');
    const interrupted = new QdrantHiveMemPersistence({ url: fake.baseUrl, journalPath, fetchImpl: async (url, init) => { if (String(url).includes('emberpath_private_semantic/points?')) throw new Error('process interruption'); return fetch(url, init); } });
    const { snapshot } = applyAgentRename(await interrupted.load(), 'hive-router', 'emberpath', new Date().toISOString());
    await assert.rejects(interrupted.save(snapshot), /process interruption/);
    // The old copy is already gone and the new one not yet written: only the journal holds it.
    assert.equal(fake.points.get('hive-router_private_semantic')!.size, 0);
    assert.equal(existsSync(journalPath), true);
    const recovered = await new QdrantHiveMemPersistence({ url: fake.baseUrl, journalPath }).load();
    assert.equal(existsSync(journalPath), false);
    assert.equal(recovered.memories.find((item) => item.id === record.id)!.agent_id, 'emberpath');
    assert.deepEqual([...fake.points.get('emberpath_private_semantic')!.values()][0]!.vector, original.vector);
    assert.equal(planAgentRename(recovered, 'hive-router', 'emberpath').done, true);
  } finally { await new Promise<void>((resolve) => fake.server.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); }
});

it("resumes an interrupted merge into a live agent, with its workspace move, from the journal", async () => {
  const fake = await startFakeQdrant(); const directory = mkdtempSync(join(tmpdir(), 'hivemem-merge-journal-'));
  try {
    const first = new QdrantHiveMemPersistence({ url: fake.baseUrl }); await first.load();
    const source = new InMemoryHiveMemStore({ persistence: first });
    const moved = source.createMemory(principal('old-agent'), { content: 'merge journal fixture', type: 'semantic', scope: 'private' });
    source.createWorkspace(principal('live-agent'), { workspace_id: 'fixture-team', title: 'Fixture team' });
    const own = source.createMemory(principal('live-agent'), { content: 'live fixture', type: 'semantic', scope: 'private', workspace_id: 'fixture-team' });
    const generation = source.rotateAgentCredentials(principal('root', 'admin'), 'live-agent');
    await source.flushPersistence();
    const original = [...fake.points.get('old-agent_private_semantic')!.values()][0]!; original.vector = Array<number>(768).fill(0.5);
    const journalPath = join(directory, 'pending.json');
    const interrupted = new QdrantHiveMemPersistence({ url: fake.baseUrl, journalPath, fetchImpl: async (url, init) => { if (String(url).includes('live-agent_private_semantic/points?')) throw new Error('process interruption'); return fetch(url, init); } });
    const options = { moveWorkspaces: parseWorkspaceMoves(['default:fixture-team']) };
    const { snapshot } = applyAgentRename(await interrupted.load(), 'old-agent', 'live-agent', new Date().toISOString(), options);
    await assert.rejects(interrupted.save(snapshot), /process interruption/);
    assert.equal(existsSync(journalPath), true);
    // Whoever starts next (HiveMem or rename-agent) completes the write from the journal.
    const recovered = await new QdrantHiveMemPersistence({ url: fake.baseUrl, journalPath }).load();
    assert.equal(existsSync(journalPath), false);
    const record = recovered.memories.find((item) => item.id === moved.id)!;
    assert.deepEqual([record.agent_id, record.workspace_id], ['live-agent', 'fixture-team']);
    assert.equal(recovered.memories.find((item) => item.id === own.id)!.workspace_id, 'fixture-team');
    const points = [...fake.points.get('live-agent_private_semantic')!.values()];
    assert.equal(points.length, 2);
    assert.deepEqual(points.find((point) => point.payload.id === moved.id)!.vector, original.vector);
    assert.equal(fake.points.get('old-agent_private_semantic')!.size, 0);
    const target = recovered.agents.find((agent) => agent.agent_id === 'live-agent')!;
    assert.deepEqual([target.metadata.token_generation, target.metadata.merged_from], [generation, ['old-agent']]);
    assert.equal(recovered.agents.find((agent) => agent.agent_id === 'old-agent')!.active, false);
    const plan = planAgentRename(recovered, 'old-agent', 'live-agent', options);
    assert.deepEqual([plan.done, plan.workspaces.target], [true, { 'fixture-team': { memories: 2, sessions: 0, episodes: 0, messages: 0, conclusions: 0 } }]);
  } finally { await new Promise<void>((resolve) => fake.server.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); }
});

describe("agent IDs Qdrant cannot use as a collection name", () => {
  const colonAgent = "svc:router";
  const encoded = "enc-svc-router-" + createHash("sha256").update(colonAgent).digest("hex").slice(0, 32) + "_private_semantic";

  it("stores their private memories without blocking other agents, and restores them", async () => {
    const fake = await startFakeQdrant();
    try {
      const persistence = new QdrantHiveMemPersistence({ url: fake.baseUrl });
      const store = new InMemoryHiveMemStore({ snapshot: await persistence.load(), persistence });
      const ordinary = store.createMemory(principal("table-runtime"), { content: "ordinary agent fixture", type: "semantic", scope: "private" });
      const special = store.createMemory(principal(colonAgent), { content: "colon agent fixture", type: "semantic", scope: "private" });
      await store.flushPersistence();
      store.createMemory(principal("table-runtime"), { content: "a later write still checkpoints", type: "episodic", scope: "private" });
      await store.flushPersistence();

      assert.equal(fake.points.get("table-runtime_private_semantic")?.size, 1);
      assert.equal(fake.points.get(encoded)?.size, 1);
      assert.equal(store.describeMemory(principal(colonAgent), special.id).collection, encoded);
      assert.equal(store.describeMemory(principal("table-runtime"), ordinary.id).collection, "table-runtime_private_semantic");

      const restored = new InMemoryHiveMemStore({ snapshot: await new QdrantHiveMemPersistence({ url: fake.baseUrl }).load() });
      const mine = restored.getMemory(principal(colonAgent), special.id);
      assert.deepEqual([mine.agent_id, mine.scope, mine.content], [colonAgent, "private", "colon agent fixture"]);
      assert.throws(() => restored.getMemory(principal("table-runtime"), special.id));
    } finally { await new Promise<void>((resolve) => fake.server.close(() => resolve())); }
  });

  it("replays the pending journal a refused collection name left behind", async () => {
    const fake = await startFakeQdrant(); const directory = mkdtempSync(join(tmpdir(), "hivemem-journal-"));
    try {
      const journalPath = join(directory, "pending.json");
      // The checkpoint an earlier release could never finish: the owner's ID was the collection name.
      const stuck = new InMemoryHiveMemStore();
      const ordinary = stuck.createMemory(principal("table-runtime"), { content: "ordinary agent fixture", type: "semantic", scope: "private" });
      const special = stuck.createMemory(principal(colonAgent), { content: "colon agent fixture", type: "semantic", scope: "private" });
      writeFileSync(journalPath, JSON.stringify({ snapshot: stuck.snapshot(), vectors: [] }));

      const recovered = await new QdrantHiveMemPersistence({ url: fake.baseUrl, journalPath }).load();
      assert.deepEqual(recovered.memories.map((item) => item.id).sort(), [ordinary.id, special.id].sort());
      assert.equal(existsSync(journalPath), false);
      assert.equal(fake.points.get(encoded)?.size, 1);
      assert.equal([...fake.collections].some((name) => name.includes(":")), false);
    } finally { await new Promise<void>((resolve) => fake.server.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); }
  });

  it("moves memories out of a verbatim collection too long to snapshot", async () => {
    const fake = await startFakeQdrant();
    try {
      const longAgent = "a".repeat(200);
      const legacy = longAgent + "_private_semantic";
      fake.collections.add(legacy);
      fake.points.set(legacy, new Map([["11111111-1111-4111-8111-111111111111", { id: "11111111-1111-4111-8111-111111111111", vector: Array<number>(768).fill(0.25), payload: { id: "long-1", content: "long agent fixture", type: "semantic", scope: "private", agent_id: longAgent, workspace_id: "default", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" } }]]));
      const persistence = new QdrantHiveMemPersistence({ url: fake.baseUrl });
      const store = new InMemoryHiveMemStore({ snapshot: await persistence.load(), persistence });
      store.createMemory(principal("table-runtime"), { content: "any checkpoint", type: "semantic", scope: "private" });
      await store.flushPersistence();

      const target = [...fake.collections].find((name) => name.startsWith("enc-") && name.endsWith("_private_semantic"));
      assert.ok(target);
      assert.equal(fake.points.get(legacy)?.size, 0);
      const moved = [...fake.points.get(target)!.values()];
      assert.deepEqual(moved.map((item) => [item.payload.id, item.payload.agent_id, item.vector[0]]), [["long-1", longAgent, 0.25]]);
      const again = await new QdrantHiveMemPersistence({ url: fake.baseUrl }).load();
      assert.equal(again.memories.filter((item) => item.id === "long-1").length, 1);
    } finally { await new Promise<void>((resolve) => fake.server.close(() => resolve())); }
  });
});

/** Store state with every collection sorted, for comparing two routes to the same data. */
function normalized(snapshot: ReturnType<InMemoryHiveMemStore["snapshot"]>): Record<string, unknown[]> {
  const output: Record<string, unknown[]> = {};
  for (const [key, records] of Object.entries(snapshot)) {
    output[key] = [...(records as Array<Record<string, unknown>>)].map((record) => JSON.parse(JSON.stringify(record)) as Record<string, unknown>)
      .sort((left, right) => String(left.id ?? left.agent_id ?? left.session_id ?? left.workspace_id).localeCompare(String(right.id ?? right.agent_id ?? right.session_id ?? right.workspace_id)));
  }
  return output;
}

/** A fetch that records upserted points and can fail a matching request once. */
function recordingFetch(journalPath?: string) {
  const state = { upserts: [] as Array<{ collection: string; ids: string[] }>, deletes: [] as Array<{ collection: string; ids: string[] }>, journals: [] as unknown[], failOn: null as RegExp | null };
  const fetchImpl: typeof fetch = async (url, init) => {
    const target = String(url);
    const collection = decodeURIComponent(target.split("/collections/")[1]?.split("/")[0]?.split("?")[0] ?? "");
    if (init?.method === "PUT" && target.includes("/points?")) {
      if (journalPath && existsSync(journalPath)) state.journals.push(JSON.parse(readFileSync(journalPath, "utf8")));
      state.upserts.push({ collection, ids: (JSON.parse(String(init.body)) as { points: Array<{ id: string; payload: { id?: string } }> }).points.map((item) => String(item.payload.id ?? item.id)) });
    }
    if (init?.method === "POST" && target.includes("/points/delete")) state.deletes.push({ collection, ids: (JSON.parse(String(init.body)) as { points: string[] }).points });
    if (state.failOn?.test(target)) { state.failOn = null; throw new Error("process interruption"); }
    return fetch(url, init);
  };
  return { state, fetchImpl };
}

describe("incremental checkpoints", () => {
  it("write only the changed records after the first full checkpoint, and journal only them", async () => {
    const fake = await startFakeQdrant(); const directory = mkdtempSync(join(tmpdir(), "hivemem-delta-"));
    try {
      const journalPath = join(directory, "pending.json");
      const { state, fetchImpl } = recordingFetch(journalPath);
      const persistence = new QdrantHiveMemPersistence({ url: fake.baseUrl, journalPath, fetchImpl });
      const store = new InMemoryHiveMemStore({ snapshot: await persistence.load(), persistence });
      const memories = Array.from({ length: 40 }, (_, index) => store.createMemory(principal(), { content: `bulk fixture ${index}`, type: "semantic", scope: "private" }));
      await store.flushPersistence();
      const first = state.journals.at(-1) as { version?: number; snapshot?: { memories: unknown[] } };
      assert.equal(first.version, undefined, "the first checkpoint is full, in the format earlier releases replay");
      assert.equal(first.snapshot?.memories.length, 40);

      state.upserts.length = 0; state.journals.length = 0;
      store.updateMemory(principal(), memories[7]!.id, { content: "one changed memory" });
      await store.flushPersistence();
      const memoryWrites = state.upserts.filter((entry) => entry.collection.endsWith("_semantic")).flatMap((entry) => entry.ids);
      assert.deepEqual(memoryWrites, [memories[7]!.id]);
      const journal = state.journals[0] as { version: number; delta: { memories: { upserts: Array<{ id: string }>; deletes: string[] } }; vectors: unknown[] };
      assert.equal(journal.version, 2);
      assert.deepEqual(journal.delta.memories.upserts.map((item) => item.id), [memories[7]!.id]);
      assert.equal(journal.vectors.length, 1);
      assert.equal(existsSync(journalPath), false);
      assert.equal([...fake.points.get("agent-a_private_semantic")!.values()].find((item) => item.payload.id === memories[7]!.id)?.payload.content, "one changed memory");
    } finally { await new Promise<void>((resolve) => fake.server.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); }
  });

  it("leave Qdrant holding exactly what a full save would, through moves, purges and metadata changes", async () => {
    const fake = await startFakeQdrant();
    try {
      const persistence = new QdrantHiveMemPersistence({ url: fake.baseUrl });
      const store = new InMemoryHiveMemStore({ snapshot: await persistence.load(), persistence });
      const admin = principal("operator", "admin");
      const shared = store.createMemory(principal(), { content: "shared then private", type: "semantic", scope: "shared" });
      const doomed = store.createMemory(principal(), { content: "deleted then purged", type: "episodic", scope: "private" });
      const kept = store.createMemory(principal("agent-b"), { content: "untouched", type: "procedural", scope: "private" });
      await store.flushPersistence();
      const vector = [...fake.points.get("shared_semantic")!.values()][0]!.vector;
      store.privatizeMemory(principal(), { memory_id: shared.id });
      store.deleteMemory(principal(), doomed.id);
      const session = store.createSession(principal(), { session_id: "delta-session", scope: "private", workspace_id: "default" });
      const webhook = store.createWebhook(principal(), { url: "https://example.com/delta-hook", workspace_id: "default" });
      await store.flushPersistence();
      store.purgeMemories(admin, { workspace_id: "default", dry_run: false });
      store.deleteSession(principal(), session.session_id);
      store.deleteWebhook(principal(), webhook.id);
      store.updateMemory(principal("agent-b"), kept.id, { tags: ["changed"] });
      await store.flushPersistence();

      assert.equal(fake.points.get("shared_semantic")!.size, 0, "the moved memory's old copy is gone");
      assert.deepEqual([...fake.points.get("agent-a_private_semantic")!.values()].map((item) => [item.payload.id, item.vector]), [[shared.id, vector]]);
      assert.equal([...(fake.points.get("agent-a_private_episodic")?.values() ?? [])].some((item) => item.payload.id === doomed.id), false, "the purged memory is deleted from Qdrant");
      const reloaded = new InMemoryHiveMemStore({ snapshot: await new QdrantHiveMemPersistence({ url: fake.baseUrl }).load() });
      assert.deepEqual(normalized(reloaded.snapshot()), normalized(store.snapshot()));

      // A full save over the same state changes nothing more.
      const before = JSON.stringify([...fake.points].map(([name, points]) => [name, [...points.keys()].sort()]));
      await new QdrantHiveMemPersistence({ url: fake.baseUrl }).load().then(async () => {
        const full = new QdrantHiveMemPersistence({ url: fake.baseUrl }); await full.load(); await full.save(store.snapshot());
      });
      assert.equal(JSON.stringify([...fake.points].map(([name, points]) => [name, [...points.keys()].sort()])), before);
    } finally { await new Promise<void>((resolve) => fake.server.close(() => resolve())); }
  });

  it("replay an interrupted delta from its journal on the next start, keeping the vector", async () => {
    const fake = await startFakeQdrant(); const directory = mkdtempSync(join(tmpdir(), "hivemem-delta-journal-"));
    try {
      const journalPath = join(directory, "pending.json");
      const { state, fetchImpl } = recordingFetch(journalPath);
      const persistence = new QdrantHiveMemPersistence({ url: fake.baseUrl, journalPath, fetchImpl });
      const store = new InMemoryHiveMemStore({ snapshot: await persistence.load(), persistence });
      const record = store.createMemory(principal(), { content: "delta journal fixture", type: "semantic", scope: "shared" });
      await store.flushPersistence();
      const original = [...fake.points.get("shared_semantic")!.values()][0]!; original.vector = Array<number>(768).fill(0.5);
      // The in-process copy of the vector is what the delta carries; make it match the stored one.
      const restarted = new QdrantHiveMemPersistence({ url: fake.baseUrl, journalPath, fetchImpl });
      const live = new InMemoryHiveMemStore({ snapshot: await restarted.load(), persistence: restarted });
      live.createMemory(principal(), { content: "full checkpoint first", type: "episodic", scope: "private" });
      await live.flushPersistence();
      state.failOn = /agent-a_private_semantic\/points\?/u;
      live.privatizeMemory(principal(), { memory_id: record.id });
      await assert.rejects(live.flushPersistence(), /indeterminate/);
      assert.equal(fake.points.get("shared_semantic")!.size, 0, "the old copy went first");
      const pending = JSON.parse(readFileSync(journalPath, "utf8")) as { version: number };
      assert.equal(pending.version, 2);

      const recovered = await new QdrantHiveMemPersistence({ url: fake.baseUrl, journalPath }).load();
      assert.equal(existsSync(journalPath), false);
      assert.equal(recovered.memories.filter((item) => item.id === record.id).length, 1);
      assert.equal(recovered.memories.find((item) => item.id === record.id)!.scope, "private");
      assert.deepEqual([...fake.points.get("agent-a_private_semantic")!.values()].find((item) => item.payload.id === record.id)!.vector, original.vector);
    } finally { await new Promise<void>((resolve) => fake.server.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); }
  });

  it("refuse a journal format they do not know instead of guessing", async () => {
    const fake = await startFakeQdrant(); const directory = mkdtempSync(join(tmpdir(), "hivemem-delta-format-"));
    try {
      const journalPath = join(directory, "pending.json");
      writeFileSync(journalPath, JSON.stringify({ version: 3, delta: {} }));
      await assert.rejects(new QdrantHiveMemPersistence({ url: fake.baseUrl, journalPath }).load(), /Unsupported pending HiveMem journal format 3/);
      writeFileSync(journalPath, JSON.stringify({ version: 2, delta: { memories: { upserts: [], deletes: [] } } }));
      await assert.rejects(new QdrantHiveMemPersistence({ url: fake.baseUrl, journalPath }).load(), /Invalid pending HiveMem journal/);
      assert.equal(existsSync(journalPath), true, "a refused journal is kept for the operator");
    } finally { await new Promise<void>((resolve) => fake.server.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); }
  });
});

describe("checkpoint selection", () => {
  function spyPersistence(options: { delta?: boolean } = {}) {
    const calls: string[] = [];
    let fail = false;
    const persistence = {
      kind: "qdrant" as const,
      load: async () => new InMemoryHiveMemStore().snapshot(),
      save: async () => { calls.push("full"); if (fail) throw new Error("unavailable"); },
      ...(options.delta === false ? {} : { saveDelta: async () => { calls.push("delta"); if (fail) throw new Error("unavailable"); } }),
    };
    return { persistence, calls, failNext: (value: boolean) => { fail = value; } };
  }

  it("is full first, incremental next, and full again after a failure", async () => {
    const { persistence, calls, failNext } = spyPersistence();
    const store = new InMemoryHiveMemStore({ persistence });
    store.createMemory(principal(), { content: "first", type: "semantic", scope: "private" });
    await store.flushPersistence();
    store.createMemory(principal(), { content: "second", type: "semantic", scope: "private" });
    await store.flushPersistence();
    failNext(true);
    store.createMemory(principal(), { content: "third", type: "semantic", scope: "private" });
    await assert.rejects(store.flushPersistence(), /indeterminate/);
    failNext(false);
    store.retryPersistence();
    await store.flushPersistence();
    store.createMemory(principal(), { content: "fourth", type: "semantic", scope: "private" });
    await store.flushPersistence();
    assert.deepEqual(calls, ["full", "delta", "delta", "full", "delta"]);
  });

  it("always saves the whole snapshot through a persistence without saveDelta", async () => {
    const { persistence, calls } = spyPersistence({ delta: false });
    const store = new InMemoryHiveMemStore({ persistence });
    for (const content of ["one", "two"]) { store.createMemory(principal(), { content, type: "semantic", scope: "private" }); await store.flushPersistence(); }
    assert.deepEqual(calls, ["full", "full"]);
  });

  it("fails the checkpoint when a record was edited in place (HIVEMEM_PERSISTENCE_VERIFY)", async () => {
    assert.equal(process.env.HIVEMEM_PERSISTENCE_VERIFY, "1", "the test script turns verification on");
    const { persistence, calls } = spyPersistence();
    const store = new InMemoryHiveMemStore({ persistence });
    const memory = store.createMemory(principal(), { content: "tracked", type: "semantic", scope: "private" });
    await store.flushPersistence();
    // A change that bypasses the map would be lost by the next incremental checkpoint.
    (store as unknown as { memories: Map<string, { content: string }> }).memories.get(memory.id)!.content = "edited in place";
    store.createMemory(principal(), { content: "another write", type: "semantic", scope: "private" });
    await assert.rejects(store.flushPersistence(), /indeterminate/);
    assert.deepEqual(calls, ["full"]);
  });
});
