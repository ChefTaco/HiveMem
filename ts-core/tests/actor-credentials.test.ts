import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { InMemoryHiveMemStore } from '../src/store.js';
import { createHiveMemHandler } from '../src/server.js';
import { signToken, verifyBearerToken } from '../src/auth.js';
import type { AuthPrincipal } from '../src/types.js';
const secret = 'b'.repeat(64);
const owner: AuthPrincipal = { agentId: 'fixture-owner', scopes: ['admin:agents', 'memories:read'], rawClaims: { role: 'agent' } };
/** A store whose default workspace has a record in which the owner fixture is an admin member. */
function fixtureStore(): InMemoryHiveMemStore {
  const store = new InMemoryHiveMemStore();
  const operator: AuthPrincipal = { agentId: 'fixture-operator', scopes: ['*'], rawClaims: { role: 'admin' } };
  store.createWorkspace(operator, { workspace_id: 'default', title: 'Default' });
  store.upsertWorkspaceMember(operator, 'default', owner.agentId, { role: 'admin' });
  return store;
}
const body = () => ({ action: 'enroll', agent_id: 'fixture-agent', display_name: 'Fixture Agent', scopes: ['memories:read'], workspace_id: 'default', expires_at: new Date(Date.now() + 3600_000).toISOString() });
test('native enrollment replays exact issuance after snapshot restore, with encrypted bounded owner-bound receipts', () => {
  const store = fixtureStore(), policy = body(), first = store.actorCredentials(owner, 'a'.repeat(64), policy, secret);
  assert.equal(typeof first.token, 'string');
  const snapshot = structuredClone(store.snapshot());
  assert(!JSON.stringify(snapshot).includes(String(first.token)));
  const restored = new InMemoryHiveMemStore({ snapshot });
  assert.deepEqual(restored.actorCredentials(owner, 'a'.repeat(64), policy, secret), first);
  assert.throws(() => restored.actorCredentials({ ...owner, agentId: 'other-owner' }, 'a'.repeat(64), policy, secret), /another/);
  assert.throws(() => restored.actorCredentials(owner, 'a'.repeat(64), { ...policy, display_name: 'Other name' }, secret), /another/);
  assert.throws(() => restored.actorCredentials(owner, 'b'.repeat(64), policy, secret), /already exists/);
  assert.equal(restored.snapshot().agents.length, 1);
  restored.acknowledgeActorCredentials(owner, 'a'.repeat(64));
  assert.throws(() => restored.actorCredentials(owner, 'a'.repeat(64), policy, secret), /expired or acknowledged/);
});
test('scope and workspace authority are enforced before mutation; rotations and containment revoke older credentials without extending deadlines', () => {
  const store = fixtureStore(), policy = body(), before = structuredClone(store.snapshot());
  assert.throws(() => store.actorCredentials({ ...owner, scopes: ['admin:agents'] }, 'a'.repeat(64), policy, secret), /does not hold/);
  assert.deepEqual(store.snapshot(), before);
  assert.throws(() => store.actorCredentials(owner, 'a'.repeat(64), { ...policy, workspace_id: 'missing' }, secret), /Workspace not found/);
  assert.deepEqual(store.snapshot(), before);
  const first = store.actorCredentials(owner, 'a'.repeat(64), policy, secret);
  const rotation = { ...policy, action: 'rotate', expires_at: new Date(Date.parse(policy.expires_at) + 3600_000).toISOString() };
  const second = store.actorCredentials(owner, 'b'.repeat(64), rotation, secret);
  assert.notEqual(second.token, first.token);
  assert.deepEqual(store.actorCredentials(owner, 'b'.repeat(64), rotation, secret), second);
  assert.throws(() => store.assertCredentialActive(verifyBearerToken('Bearer ' + first.token, secret)), /rotated/);
  assert.equal(verifyBearerToken('Bearer ' + second.token, secret).rawClaims.exp, Math.floor(Date.parse(policy.expires_at) / 1000));
  store.actorCredentials({ ...owner, scopes: ['admin:agents'] }, 'c'.repeat(64), { ...rotation, action: 'disable' }, secret);
  assert.throws(() => store.assertCredentialActive(verifyBearerToken('Bearer ' + second.token, secret)), /disabled/);
  assert.throws(() => store.actorCredentials(owner, 'b'.repeat(64), rotation, secret), /expired or acknowledged/);
  assert.throws(() => store.actorCredentials(owner, 'd'.repeat(64), rotation, secret), /Disabled/);
});
test('HTTP credential operation authorizes direct scope and replays without a second enrollment', async () => {
  const store = fixtureStore();
  const server = createServer(createHiveMemHandler({ store, jwtSecret: secret })).listen(0, '127.0.0.1');
  await once(server, 'listening'); const address = server.address(); assert(address && typeof address === 'object');
  const target = `http://127.0.0.1:${address.port}/v1/actor-credentials/` + 'a'.repeat(64), policy = body();
  const token = (scopes: string[]) => signToken(secret, { sub: owner.agentId, role: 'agent', scope: scopes.join(' '), exp: Math.floor(Date.now() / 1000) + 300 });
  try {
    assert.equal((await fetch(target, { method: 'POST', headers: { Authorization: 'Bearer ' + token(['agents:write']), 'Content-Type': 'application/json' }, body: JSON.stringify(policy) })).status, 403);
    const headers = { Authorization: 'Bearer ' + token([...owner.scopes]), 'Content-Type': 'application/json' };
    const response = await fetch(target, { method: 'POST', headers, body: JSON.stringify(policy) }); assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store'); const first = await response.json();
    assert.deepEqual(await (await fetch(target, { method: 'POST', headers, body: JSON.stringify(policy) })).json(), first);
    assert.equal(store.snapshot().agents.filter(agent => agent.agent_id === policy.agent_id).length, 1);
    assert.equal((await fetch(target + '/receipt', { method: 'DELETE', headers })).status, 200);
    assert.equal((await fetch(target, { method: 'POST', headers, body: JSON.stringify(policy) })).status, 410);
  } finally { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});
test('renewal sets a new deadline for an active member, keeps the previous credential only for its grace period, and is audited', () => {
  const store = fixtureStore(), policy = body(), first = store.actorCredentials(owner, 'a'.repeat(64), policy, secret);
  const later = new Date(Date.now() + 600 * 3600_000).toISOString();
  const renewal = { ...policy, action: 'renew', expires_at: later, grace_seconds: 120 };
  const renewed = store.actorCredentials(owner, 'b'.repeat(64), renewal, secret);
  assert.equal(renewed.expires_at, later);
  assert.equal(verifyBearerToken('Bearer ' + renewed.token, secret).rawClaims.exp, Math.floor(Date.parse(later) / 1000));
  assert.deepEqual(store.actorCredentials(owner, 'b'.repeat(64), renewal, secret), renewed);
  // Both work during the grace period; the renewed one is the current generation.
  store.assertCredentialActive(verifyBearerToken('Bearer ' + renewed.token, secret));
  store.assertCredentialActive(verifyBearerToken('Bearer ' + first.token, secret));
  const until = Date.parse(String(renewed.previous_credential_valid_until));
  assert(until > Date.now() + 100_000 && until <= Date.now() + 120_000);
  const audit = store.adminAudit({ agentId: 'admin', scopes: ['admin:all'], rawClaims: { role: 'admin' } }, new URLSearchParams()).events as Array<Record<string, unknown>>;
  const entry = audit.find(event => event.kind === 'actor-credential.renew');
  assert.equal(entry?.agent_id, policy.agent_id);
  assert.equal(entry?.expires_at, later);
  assert.equal(entry?.actor, owner.agentId);
  assert(!JSON.stringify(audit).includes(String(renewed.token)));
  // After the grace period only the renewed credential works.
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 121_000;
    assert.throws(() => store.assertCredentialActive(verifyBearerToken('Bearer ' + first.token, secret)), /rotated/);
    store.assertCredentialActive(verifyBearerToken('Bearer ' + renewed.token, secret));
  } finally { Date.now = realNow; }
  // A rotation still keeps the renewed deadline and ends any grace at once.
  const again = store.actorCredentials(owner, 'c'.repeat(64), { ...renewal, grace_seconds: 3600 }, secret);
  store.assertCredentialActive(verifyBearerToken('Bearer ' + renewed.token, secret));
  const rotated = store.actorCredentials(owner, 'd'.repeat(64), { ...policy, action: 'rotate', expires_at: new Date(Date.now() + 700 * 3600_000).toISOString() }, secret);
  assert.equal(rotated.expires_at, again.expires_at);
  assert.throws(() => store.assertCredentialActive(verifyBearerToken('Bearer ' + again.token, secret)), /rotated/);
  assert.throws(() => store.assertCredentialActive(verifyBearerToken('Bearer ' + renewed.token, secret)), /rotated/);
});
test('renewal cannot widen scopes, reach non-members or disabled agents, exceed 720 hours or carry grace on other actions', () => {
  const store = fixtureStore(), policy = body();
  const wide: AuthPrincipal = { ...owner, scopes: ['admin:agents', 'memories:read', 'memories:write'] };
  store.actorCredentials(wide, 'a'.repeat(64), policy, secret);
  const renewal = { ...policy, action: 'renew', expires_at: new Date(Date.now() + 24 * 3600_000).toISOString() };
  const before = structuredClone(store.snapshot());
  assert.throws(() => store.actorCredentials(wide, 'b'.repeat(64), { ...renewal, scopes: ['memories:read', 'memories:write'] }, secret), /cannot add/);
  assert.throws(() => store.actorCredentials(wide, 'b'.repeat(64), { ...renewal, scopes: ['memories:write'] }, secret), /cannot add/);
  assert.throws(() => store.actorCredentials(wide, 'b'.repeat(64), { ...renewal, expires_at: new Date(Date.now() + 721 * 3600_000).toISOString() }, secret), /720 hours/);
  assert.throws(() => store.actorCredentials(wide, 'b'.repeat(64), { ...renewal, grace_seconds: 86_401 }, secret), /Invalid/);
  assert.throws(() => store.actorCredentials(wide, 'b'.repeat(64), { ...policy, action: 'rotate', grace_seconds: 60 }, secret), /Invalid/);
  assert.throws(() => store.actorCredentials(wide, 'b'.repeat(64), { ...renewal, agent_id: 'missing-agent' }, secret), /does not exist/);
  assert.throws(() => store.actorCredentials({ ...wide, scopes: ['admin:agents'] }, 'b'.repeat(64), renewal, secret), /does not hold/);
  assert.deepEqual(store.snapshot(), before);
  store.actorCredentials(wide, 'c'.repeat(64), { ...policy, action: 'disable' }, secret);
  assert.throws(() => store.actorCredentials(wide, 'd'.repeat(64), renewal, secret), /Disabled agents cannot renew/);
});
test('a credential in its grace period refreshes only into the same, expiring generation', async () => {
  const store = fixtureStore(), policy = body();
  const first = store.actorCredentials(owner, 'a'.repeat(64), policy, secret);
  store.actorCredentials(owner, 'b'.repeat(64), { ...policy, action: 'renew', grace_seconds: 60, expires_at: new Date(Date.now() + 48 * 3600_000).toISOString() }, secret);
  const server = createServer(createHiveMemHandler({ store, jwtSecret: secret })).listen(0, '127.0.0.1');
  await once(server, 'listening'); const address = server.address(); assert(address && typeof address === 'object');
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/v1/auth/refresh`, { method: 'POST', headers: { Authorization: 'Bearer ' + first.token } });
    assert.equal(response.status, 200);
    const refreshed = verifyBearerToken('Bearer ' + (await response.json() as { token: string }).token, secret);
    assert.equal(refreshed.rawClaims.token_generation, verifyBearerToken('Bearer ' + first.token, secret).rawClaims.token_generation);
    const realNow = Date.now;
    try { Date.now = () => realNow() + 61_000; assert.throws(() => store.assertCredentialActive(refreshed), /rotated/); } finally { Date.now = realNow; }
  } finally { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});
test('capabilities advertise credential renewal', () => {
  assert.equal(new InMemoryHiveMemStore().capabilities().actor_credential_renewal, 'renew-grace-v1');
});
test('in a recorded workspace, renewal follows current membership and stops for a removed member', () => {
  const store = new InMemoryHiveMemStore();
  const service: AuthPrincipal = { agentId: 'fixture-fleet', scopes: ['admin:agents', 'workspaces:write', 'memories:read', 'memories:write'], rawClaims: { role: 'agent' } };
  store.createWorkspace(service, { workspace_id: 'fixture-agents', title: 'Fixture agents' });
  const policy = { ...body(), workspace_id: 'fixture-agents', scopes: ['memories:read', 'memories:write'] };
  store.actorCredentials(service, 'a'.repeat(64), policy, secret);
  const renewal = { ...policy, action: 'renew', expires_at: new Date(Date.now() + 700 * 3600_000).toISOString() };
  assert.equal(typeof store.actorCredentials(service, 'b'.repeat(64), renewal, secret).token, 'string');
  store.removeWorkspaceMember(service, 'fixture-agents', policy.agent_id);
  assert.throws(() => store.actorCredentials(service, 'c'.repeat(64), renewal, secret), /Only a member/);
});
test('admin:agents reaches only agents the operator has run a credential operation for', () => {
  const store = fixtureStore(), policy = body();
  const operator: AuthPrincipal = { agentId: 'fixture-operator', scopes: ['*'], rawClaims: { role: 'admin' } };
  // A second operator administers its own workspace and holds the same scopes.
  const other: AuthPrincipal = { agentId: 'other-operator', scopes: ['admin:agents', 'workspaces:write', 'memories:read'], rawClaims: { role: 'agent' } };
  store.createWorkspace(other, { workspace_id: 'other-team', title: 'Other team' });
  const first = store.actorCredentials(owner, 'a'.repeat(64), policy, secret);
  store.registerAgent(operator, { agent_id: 'unrelated-agent', display_name: 'Unrelated Agent' }, '');
  store.listAgents(operator); // gives the workspace owner its own agent record
  const before = structuredClone(store.snapshot());
  for (const action of ['rotate', 'renew', 'disable']) {
    // Naming a workspace the caller administers does not make another operator's agent its own.
    assert.throws(() => store.actorCredentials(other, 'b'.repeat(64), { ...policy, action, workspace_id: 'other-team' }, secret), /no credential operation on record/);
    assert.throws(() => store.actorCredentials(other, 'b'.repeat(64), { ...policy, action, agent_id: 'unrelated-agent', workspace_id: 'other-team' }, secret), /no credential operation on record/);
    assert.throws(() => store.actorCredentials(owner, 'b'.repeat(64), { ...policy, action, agent_id: operator.agentId }, secret), /no credential operation on record/);
  }
  assert.deepEqual(store.snapshot(), before);
  store.assertCredentialActive(verifyBearerToken('Bearer ' + first.token, secret));
  // An administrator keeps its reach.
  assert.equal(store.actorCredentials(operator, 'c'.repeat(64), { ...policy, action: 'disable', agent_id: 'unrelated-agent' }, secret).ok, true);
});
test('adding an agent to a workspace the caller administers gives no authority over its credentials', () => {
  const store = fixtureStore(), policy = body();
  const operator: AuthPrincipal = { agentId: 'fixture-operator', scopes: ['*'], rawClaims: { role: 'admin' } };
  const first = store.actorCredentials(owner, 'a'.repeat(64), policy, secret);
  store.registerAgent(operator, { agent_id: 'registered-agent', display_name: 'Registered Agent' }, '');
  // The caller creates its own workspace and makes both agents members of it.
  const other: AuthPrincipal = { agentId: 'other-operator', scopes: ['admin:agents', 'workspaces:write', 'memories:read'], rawClaims: { role: 'agent' } };
  store.createWorkspace(other, { workspace_id: 'other-team', title: 'Other team' });
  for (const victim of [policy.agent_id, 'registered-agent']) store.upsertWorkspaceMember(other, 'other-team', victim, { role: 'member', scopes: ['memories:read'] });
  const before = structuredClone(store.snapshot());
  for (const victim of [policy.agent_id, 'registered-agent']) for (const action of ['rotate', 'renew', 'disable'])
    assert.throws(() => store.actorCredentials(other, 'b'.repeat(64), { ...policy, action, agent_id: victim, workspace_id: 'other-team' }, secret), /no credential operation on record/, `${action} ${victim}`);
  assert.deepEqual(store.snapshot(), before);
  store.assertCredentialActive(verifyBearerToken('Bearer ' + first.token, secret));
  // The same holds for a member of the workspace the enrolling operator itself administers:
  // membership alone was never an operation by that operator.
  store.upsertWorkspaceMember(operator, 'default', 'registered-agent', { role: 'member', scopes: ['memories:read'] });
  assert.throws(() => store.actorCredentials(owner, 'b'.repeat(64), { ...policy, action: 'rotate', agent_id: 'registered-agent', display_name: 'Registered Agent' }, secret), /no credential operation on record/);
});
test('agents an operator enrolled or rotated before an upgrade stay manageable by that operator', () => {
  const store = fixtureStore(), policy = body();
  const operator: AuthPrincipal = { agentId: 'fixture-operator', scopes: ['*'], rawClaims: { role: 'admin' } };
  store.actorCredentials(owner, 'a'.repeat(64), policy, secret);
  // An enrolled agent that later left the workspace is still its enroller's to rotate and contain.
  store.removeWorkspaceMember(operator, 'default', policy.agent_id);
  const restored = new InMemoryHiveMemStore({ snapshot: structuredClone(store.snapshot()) });
  assert.equal(typeof restored.actorCredentials(owner, 'b'.repeat(64), { ...policy, action: 'rotate' }, secret).token, 'string');
  // A store that holds only the operator's earlier rotation (no enrollment record) is enough too.
  const snapshot = structuredClone(restored.snapshot());
  const kept = snapshot.operations!.filter(operation => !(operation.kind === 'actor-credential' && operation.action === 'enroll'));
  assert.equal(kept.length, snapshot.operations!.length - 1);
  const rotatedOnly = new InMemoryHiveMemStore({ snapshot: { ...snapshot, operations: kept } });
  assert.equal(typeof rotatedOnly.actorCredentials(owner, 'c'.repeat(64), { ...policy, action: 'rotate' }, secret).token, 'string');
  assert.equal(rotatedOnly.actorCredentials(owner, 'd'.repeat(64), { ...policy, action: 'disable' }, secret).ok, true);
  // An operation an administrator ran for another agent is the administrator's record, not this operator's.
  store.registerAgent(operator, { agent_id: 'admin-managed', display_name: 'Admin Managed' }, '');
  store.actorCredentials(operator, 'e'.repeat(64), { ...policy, action: 'rotate', agent_id: 'admin-managed', display_name: 'Admin Managed' }, secret);
  assert.throws(() => store.actorCredentials(owner, 'f'.repeat(64), { ...policy, action: 'rotate', agent_id: 'admin-managed', display_name: 'Admin Managed' }, secret), /no credential operation on record/);
});
test('the provisioned administrator is never rotated or disabled through credential operations, and disable keeps the agent name', () => {
  const store = fixtureStore(), policy = body();
  const operator: AuthPrincipal = { agentId: 'fixture-operator', scopes: ['*'], rawClaims: { role: 'admin' } };
  const operationId = '00000000-0000-4000-8000-000000000001';
  store.provisionHiveAdministrator({ version: 1, issuer: 'https://identity.example.com', subject: 'synthetic-person-id', local_id: 'synthetic-admin-person', username: 'synthetic-admin', display_name: 'Synthetic Administrator', operation_id: operationId });
  store.upsertWorkspaceMember(operator, 'default', 'synthetic-admin-person', { role: 'member' });
  const before = structuredClone(store.snapshot());
  for (const caller of [owner, operator]) for (const action of ['rotate', 'renew', 'disable'])
    assert.throws(() => store.actorCredentials(caller, 'a'.repeat(64), { ...policy, action, agent_id: 'synthetic-admin-person', display_name: 'Renamed' }, secret), /administrator identity/);
  assert.deepEqual(store.snapshot(), before);
  assert.equal(store.hiveAdministratorReceipt(operationId).local_id, 'synthetic-admin-person');
  store.actorCredentials(owner, 'b'.repeat(64), policy, secret);
  store.actorCredentials(owner, 'c'.repeat(64), { ...policy, action: 'disable', display_name: 'Renamed By Disable', description: 'changed' }, secret);
  const disabled = store.snapshot().agents.find(agent => agent.agent_id === policy.agent_id);
  assert.equal(disabled?.display_name, policy.display_name);
  assert.equal(disabled?.description, '');
  assert.equal((disabled as { active?: boolean } | undefined)?.active, false);
});
test('an ID already in use as an identity is never enrolled as an agent', async () => {
  const store = fixtureStore(), policy = body();
  const operator: AuthPrincipal = { agentId: 'fixture-operator', scopes: ['*'], rawClaims: { role: 'admin' } };
  // None of these has an agent record: the workspace owner, a member with the owner role, the
  // caller itself, and the local IDs of a linked service and a linked account.
  store.upsertWorkspaceMember(operator, 'default', 'fixture-co-owner', { role: 'owner' });
  const server = createServer(createHiveMemHandler({ store, jwtSecret: secret,
    oathweaveServiceLinks: [{ issuer: 'https://identity.example.com', clientId: 'fixture-audit', localId: 'fixture-audit-service', scopes: ['audit:read'] }],
    oathweaveAccountLinks: [{ issuer: 'https://identity.example.com', subject: 'synthetic-person-id', localId: 'fixture-linked-person' }],
    verifyOathweave: async () => { throw new Error('not used'); }, verifyOathweaveService: async () => { throw new Error('not used'); } })).listen(0, '127.0.0.1');
  await once(server, 'listening'); const address = server.address(); assert(address && typeof address === 'object');
  const token = signToken(secret, { sub: owner.agentId, role: 'agent', scope: owner.scopes.join(' '), exp: Math.floor(Date.now() / 1000) + 300 });
  const taken = ['fixture-operator', 'fixture-co-owner', owner.agentId, 'fixture-audit-service', 'fixture-linked-person'];
  try {
    assert.equal(store.snapshot().agents.filter(agent => taken.includes(agent.agent_id)).length, 0);
    for (const [index, agentId] of taken.entries()) {
      const response: Response = await fetch(`http://127.0.0.1:${address.port}/v1/actor-credentials/` + String(index).repeat(64), { method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...policy, agent_id: agentId }) });
      assert.equal(response.status, 403, agentId);
      assert.match(JSON.stringify(await response.json()), /already belongs to an identity/);
      // An administrator cannot take the ID that way either (the HTTP caller's own ID is the caller's case).
      if (agentId !== owner.agentId) assert.throws(() => store.actorCredentials(operator, 'f'.repeat(64), { ...policy, agent_id: agentId }, secret), /already belongs to an identity/);
    }
  } finally { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
  // No record, and so no later authority to rotate or disable it, was created.
  assert.equal(store.snapshot().agents.filter(agent => taken.includes(agent.agent_id) && agent.agent_id !== owner.agentId).length, 0);
  assert.equal((store.snapshot().operations ?? []).filter(operation => operation.kind === 'actor-credential').length, 0);
  for (const agentId of ['fixture-operator', 'fixture-co-owner']) assert.throws(() => store.actorCredentials(owner, 'e'.repeat(64), { ...policy, action: 'disable', agent_id: agentId }, secret), /does not exist/);
});
test('a fleet manager still enrolls its own agent IDs, and a retried enrollment replays', () => {
  const store = new InMemoryHiveMemStore();
  const fleet: AuthPrincipal = { agentId: 'fixture-fleet', scopes: ['admin:agents', 'workspaces:write', 'memories:read', 'memories:write', 'sessions:read', 'sessions:write'], rawClaims: { role: 'service', iss: 'https://identity.example.com' } };
  // As the server does for a linked service: its local ID is reserved, and it owns the agents' workspace.
  store.reserveIdentityIds([fleet.agentId]);
  store.createWorkspace(fleet, { workspace_id: 'ardent-agents', title: 'Ardent agents' });
  const policy = { ...body(), agent_id: 'ardent-research-1a2b3c4d', display_name: 'Ardent research on fixture-node', workspace_id: 'ardent-agents', scopes: ['memories:read', 'memories:write', 'sessions:read', 'sessions:write'] };
  const first = store.actorCredentials(fleet, 'a'.repeat(64), policy, secret);
  assert.equal(typeof first.token, 'string');
  assert.deepEqual(store.actorCredentials(fleet, 'a'.repeat(64), policy, secret), first);
  // The replay is answered from the record even if the ID has since become an identity in use.
  store.reserveIdentityIds([policy.agent_id]);
  assert.deepEqual(store.actorCredentials(fleet, 'a'.repeat(64), policy, secret), first);
  assert.equal(typeof store.actorCredentials(fleet, 'b'.repeat(64), { ...policy, action: 'renew', expires_at: new Date(Date.now() + 600 * 3600_000).toISOString() }, secret).token, 'string');
  assert.equal(typeof store.actorCredentials(fleet, 'c'.repeat(64), { ...policy, action: 'rotate' }, secret).token, 'string');
  assert.throws(() => store.actorCredentials(fleet, 'd'.repeat(64), { ...policy, agent_id: fleet.agentId }, secret), /already belongs to an identity/);
});
