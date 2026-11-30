import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { InMemoryHiveMemStore } from '../src/store.js';
import { createHiveMemServer } from '../src/server.js';
import { signToken } from '../src/auth.js';
import { memoryCollectionName, privateCollectionNames } from '../src/collection-names.js';
import { memoryRecordFromPayload } from '../src/persistence.js';
import { memoryBrowserSchemas } from '../src/browser-memory-contracts.js';
import type { AuthPrincipal, MemoryRecord } from '../src/types.js';

type Json = Record<string, any>;

async function serve(store: InMemoryHiveMemStore) {
  const secret = randomBytes(32).toString('hex');
  const token = signToken(secret, { sub: 'lab-agent', scope: 'memories:read memories:write', exp: Math.floor(Date.now() / 1000) + 600 });
  const server = createHiveMemServer({ jwtSecret: secret, store });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: (text ? JSON.parse(text) : null) as Json };
  };
  return { call, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const developmentMetadata = (revision: string, task: string) => ({ source_revision: revision, ardent_task_id: task, application: 'ardent-development' });
const owner: AuthPrincipal = { agentId: 'lab-agent', scopes: ['memories:read', 'memories:write'], rawClaims: {} };

test('the development projection flow: typed self-knowledge, contradicts and supersedes, lineage read back', async () => {
  const store = new InMemoryHiveMemStore();
  const server = await serve(store);
  try {
    // 1. First belief, written idempotently with the writer's confidence and reason.
    const firstBody = {
      content: 'I order sources by effective date before reading them.', type: 'self_knowledge', scope: 'private', confidence: 0.7,
      confidence_reason: 'forecast matched 7 of 10 scored tasks', metadata: developmentMetadata('rev-1', 'task-1'),
    };
    const first = await server.call('POST', '/v1/memories', firstBody, { 'idempotency-key': 'dev:rev-1' });
    assert.equal(first.status, 201);
    assert.equal(first.body.type, 'self_knowledge');
    assert.equal(first.body.confidence, 0.7);
    assert.deepEqual(first.body.metadata, developmentMetadata('rev-1', 'task-1'));
    assert.equal(first.body.confidence_provenance.length, 1);
    assert.equal(first.body.confidence_provenance[0].reason, 'forecast matched 7 of 10 scored tasks');
    const replay = await server.call('POST', '/v1/memories', firstBody, { 'idempotency-key': 'dev:rev-1' });
    assert.equal(replay.status, 201);
    assert.equal(replay.headers.get('idempotent-replayed'), 'true');
    assert.equal(replay.body.id, first.body.id);

    // A developmental event about the change, derived from the first belief.
    const event = await server.call('POST', '/v1/memories', {
      content: 'Study study-1 tested source ordering.', type: 'developmental', scope: 'private', confidence: 1,
      metadata: developmentMetadata('rev-1', 'task-2'), relationships: [{ target_id: first.body.id, type: 'derived_from', confidence: 1, metadata: {} }],
    }, { 'idempotency-key': 'dev:event-1' });
    assert.equal(event.status, 201);
    assert.equal(event.body.type, 'developmental');

    // 2. A second belief that contradicts and supersedes the first.
    const second = await server.call('POST', '/v1/memories', {
      content: 'I read sources in the order given, which misses later amendments.', type: 'self_knowledge', scope: 'private', confidence: 0.4,
      metadata: developmentMetadata('rev-2', 'task-3'), supersedes: first.body.id,
    }, { 'idempotency-key': 'dev:rev-2' });
    assert.equal(second.status, 201);
    assert.equal(second.body.supersedes, first.body.id);

    // 3. Relationships to earlier memories added afterwards: PUT replaces the whole list.
    const linked = await server.call('PUT', '/v1/memories/' + second.body.id, {
      relationships: [
        { target_id: first.body.id, type: 'contradicts', confidence: 0.8, metadata: { evidence: 'study-1' } },
        { target_id: event.body.id, type: 'supports', confidence: 0.6, metadata: {} },
      ],
    });
    assert.equal(linked.status, 200);
    assert.deepEqual(linked.body.relationships.map((edge: Json) => [edge.type, edge.target_id, edge.confidence]), [
      ['contradicts', first.body.id, 0.8], ['supports', event.body.id, 0.6],
    ]);

    // A confidence change is appended to the provenance, not written over it.
    const lowered = await server.call('PUT', '/v1/memories/' + second.body.id, { confidence: 0.3, confidence_reason: 'regression set lost 1' });
    assert.equal(lowered.body.confidence, 0.3);
    assert.deepEqual(lowered.body.confidence_provenance.map((entry: Json) => [entry.old_confidence, entry.new_confidence, entry.reason]), [[null, 0.4, 'initial_create'], [0.4, 0.3, 'regression set lost 1']]);

    // 4. Lineage: the old belief is history, not deleted, and points to its successor.
    assert.equal((await server.call('GET', '/v1/memories/' + first.body.id)).status, 404);
    const history = await server.call('GET', '/v1/memories/' + first.body.id + '?include_history=true');
    assert.equal(history.status, 200);
    assert.equal(history.body.superseded_by, second.body.id);
    assert.equal(history.body.type, 'self_knowledge');
    assert.equal(history.body.confidence, 0.7);

    const current = await server.call('GET', '/v1/memories/' + second.body.id + '/graph');
    assert.deepEqual(current.body.edges.map((edge: Json) => edge.type).sort(), ['supports']);
    const graph = await server.call('GET', '/v1/memories/' + second.body.id + '/graph?include_history=true');
    assert.equal(graph.status, 200);
    const edges = graph.body.edges.map((edge: Json) => [edge.type, edge.source, edge.target]).sort();
    assert.deepEqual(edges, [
      ['contradicts', second.body.id, first.body.id],
      ['derived_from', event.body.id, first.body.id],
      ['supersedes', second.body.id, first.body.id],
      ['supports', second.body.id, event.body.id],
    ].sort());
    assert.equal(graph.body.nodes.find((node: Json) => node.id === first.body.id)?.type, 'self_knowledge');

    // Retrieval says what kind of record each result is, with its confidence.
    const found = await server.call('POST', '/v1/memories/search', { query: 'sources order amendments', type: 'self_knowledge' });
    assert.equal(found.status, 200);
    assert.deepEqual(found.body.results.map((result: Json) => [result.memory.id, result.memory.type, result.memory.confidence]), [[second.body.id, 'self_knowledge', 0.3]]);
    const browse = await server.call('GET', '/v1/memories/browse?type=developmental');
    assert.deepEqual(browse.body.memories.map((memory: Json) => memory.id), [event.body.id]);
    for (const result of found.body.results) assert.equal(memoryBrowserSchemas.MemorySearchResult.safeParse(result).success, true);
  } finally { await server.close(); }
});

test('the new types are validated, counted and filtered like the others', async () => {
  const store = new InMemoryHiveMemStore();
  assert.throws(() => store.createMemory(owner, { content: 'x', type: 'self-knowledge', scope: 'private' }), /type/);
  store.createMemory(owner, { content: 'a fact', type: 'semantic', scope: 'private' });
  store.createMemory(owner, { content: 'a belief', type: 'self_knowledge', scope: 'private', confidence: 0.55 });
  const options = store.dashboardMemoryOptions(owner);
  assert.deepEqual([...options.types], ['episodic', 'semantic', 'procedural', 'self_knowledge', 'developmental']);
  const listed = store.browse(owner, new URLSearchParams({ type: 'self_knowledge' }));
  assert.deepEqual(listed.memories.map((memory) => memory.content), ['a belief']);
  const profile = store.agentProfile(owner, 'lab-agent');
  assert.deepEqual(profile.memory_types, { semantic: 1, self_knowledge: 1 });
  // Older clients that send only the three original types are unaffected.
  assert.equal(memoryBrowserSchemas.MemoryWrite.safeParse({ content: 'x', type: 'episodic', scope: 'private' }).success, true);
  assert.equal(memoryBrowserSchemas.MemoryWrite.safeParse({ content: 'x', type: 'developmental', scope: 'private' }).success, true);
});

test('self-knowledge shares the episodic collections and keeps its type through persistence', () => {
  assert.equal(memoryCollectionName({ scope: 'private', type: 'self_knowledge', agent_id: 'lab-agent' }), 'lab-agent_private_episodic');
  assert.equal(memoryCollectionName({ scope: 'shared', type: 'developmental', agent_id: 'lab-agent' }), 'shared_episodic');
  assert.deepEqual(privateCollectionNames('lab-agent'), ['lab-agent_private_episodic', 'lab-agent_private_semantic', 'lab-agent_private_procedural']);
  const restored = memoryRecordFromPayload({ id: 'm1', content: 'a belief', type: 'self_knowledge', scope: 'private', agent_id: 'lab-agent', confidence: 0.4 });
  assert.equal(restored?.type, 'self_knowledge');
  assert.equal(restored?.confidence, 0.4);
  // An unknown payload type still falls back to the collection's type.
  assert.equal(memoryRecordFromPayload({ id: 'm2', content: 'legacy', type: 'unknown', scope: 'private', agent_id: 'lab-agent' })?.type, 'episodic');
});

const admin: AuthPrincipal = { agentId: 'queue-admin', scopes: ['admin:all'], rawClaims: { role: 'admin' } };

/** Runs every pending queue job once, as the worker would. */
async function drain(store: InMemoryHiveMemStore): Promise<void> {
  for (const job of store.snapshot().queueJobs) if (job.status === 'pending') await store.runQueueJob(admin, job.id);
  await store.flushPersistence();
}

test('a contradicting self-knowledge record is a relationship, not a conflict to resolve', async () => {
  const store = new InMemoryHiveMemStore();
  const fact = store.createMemory(owner, { content: 'Release notes list every migration.', type: 'semantic', scope: 'shared' });
  const factB = store.createMemory(owner, { content: 'Release notes skip some migrations.', type: 'semantic', scope: 'shared', relationships: [{ target_id: fact.id, type: 'contradicts', confidence: 0.9, metadata: {} }] });
  const belief = store.createMemory(owner, { content: 'I tend to trust release notes too much.', type: 'self_knowledge', scope: 'shared', confidence: 0.6, relationships: [{ target_id: fact.id, type: 'contradicts', confidence: 0.7, metadata: {} }] });
  await drain(store);
  const conflicts = store.dashboardConflicts(owner, new URLSearchParams()).results as Array<{ memory_ids: string[] }>;
  assert.deepEqual(conflicts.map((entry) => [...entry.memory_ids].sort()), [[fact.id, factB.id].sort()]);
  const stored = store.getMemory(owner, belief.id) as MemoryRecord;
  assert.deepEqual(stored.relationships.map((edge) => [edge.type, edge.target_id, edge.confidence]), [['contradicts', fact.id, 0.7]]);
  assert.equal(stored.confidence, 0.6);
  assert.equal(stored.type, 'self_knowledge');
});

test('consolidation and reasoning never read self-knowledge or developmental records', async () => {
  const store = new InMemoryHiveMemStore();
  const belief = store.createMemory(owner, { content: 'I always verify the migration plan because I distrust it.', type: 'self_knowledge', scope: 'private', confidence: 0.95, importance: 0.9 });
  const event = store.createMemory(owner, { content: 'Promotion of strategy A because it always helped.', type: 'developmental', scope: 'private', confidence: 1, importance: 0.9 });
  const fact = store.createMemory(owner, { content: 'The deploy always needs the migration plan.', type: 'semantic', scope: 'private', confidence: 0.95, importance: 0.9 });
  store.consolidateMemories(owner, { memory_ids: [belief.id, event.id, fact.id] });
  await drain(store);
  const job = store.snapshot().queueJobs.find((entry) => entry.task_type === 'consolidation');
  assert.ok(job, 'consolidation job queued');
  assert.equal(job.status, 'completed', JSON.stringify(job));
  assert.deepEqual(job.result?.reviewed_memory_ids, [fact.id]);
  const sources = store.snapshot().conclusions.flatMap((conclusion) => conclusion.source_memory_ids);
  assert.equal(sources.includes(belief.id), false);
  assert.equal(sources.includes(event.id), false);
  // Nothing was merged, promoted or rescored.
  for (const original of [belief, event]) {
    const now = store.getMemory(owner, original.id);
    assert.equal(now.type, original.type);
    assert.equal(now.confidence, original.confidence);
    assert.equal(now.scope, 'private');
    assert.equal(now.superseded_by, null);
  }
});
