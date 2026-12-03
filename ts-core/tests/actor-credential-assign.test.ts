// `assign`: an administrator names an operator of record for an existing agent, so that this
// operator may renew it, also in the default workspace while that workspace has no record.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { InMemoryHiveMemStore } from '../src/store.js';
import { createHiveMemHandler } from '../src/server.js';
import { HIVEMEM_JWT_ISSUER, signToken, verifyBearerToken } from '../src/auth.js';
import { actorCredentialDigest, actorCredentialSchema } from '../src/actor-credentials.js';
import type { AuthPrincipal } from '../src/types.js';

const secret = 'b'.repeat(64);
const admin: AuthPrincipal = { agentId: 'fixture-admin', scopes: ['*'], rawClaims: { role: 'admin' } };
/** A fleet manager's linked service identity: `admin:agents` and the scopes its agents hold, no admin role. */
const fleet: AuthPrincipal = { agentId: 'fixture-fleet', scopes: ['admin:agents', 'memories:read', 'memories:write'], rawClaims: { role: 'service', iss: 'https://identity.example.com' } };
const fleetOperator = 'https://identity.example.com:fixture-fleet';
const id = (letter: string) => letter.repeat(64);
const soon = (hours = 1) => new Date(Date.now() + hours * 3600_000).toISOString();
const policy = (action = 'enroll', extra: Record<string, unknown> = {}) => ({ action, agent_id: 'fixture-agent', display_name: 'Fixture Agent', scopes: ['memories:read'], workspace_id: 'default', expires_at: soon(), ...extra });
const assignment = (extra: Record<string, unknown> = {}) => ({ action: 'assign', agent_id: 'fixture-agent', operator: fleetOperator, workspace_id: 'default', ...extra });
const credentialRecords = (store: InMemoryHiveMemStore) => (store.snapshot().operations ?? []).filter(operation => operation.kind === 'actor-credential');

/** A store without any workspace record, in which an administrator enrolled `fixture-agent` in the default workspace. */
function enrolledStore() {
  const store = new InMemoryHiveMemStore();
  const enrolled = store.actorCredentials(admin, id('a'), policy(), secret);
  return { store, enrolled };
}

test('only an administrator assigns, and only for an existing, active agent that has a recorded credential', () => {
  const { store } = enrolledStore();
  store.registerAgent(admin, { agent_id: 'registered-agent', display_name: 'Registered Agent' }, '');
  store.actorCredentials(admin, id('b'), policy('enroll', { agent_id: 'disabled-agent', display_name: 'Disabled Agent' }), secret);
  store.actorCredentials(admin, id('c'), policy('disable', { agent_id: 'disabled-agent', display_name: 'Disabled Agent' }), secret);
  store.provisionHiveAdministrator({ version: 1, issuer: 'https://identity.example.com', subject: 'synthetic-person-id', local_id: 'synthetic-admin-person', username: 'synthetic-admin', display_name: 'Synthetic Administrator', operation_id: '00000000-0000-4000-8000-000000000001' });
  const before = structuredClone(store.snapshot());
  // A non-administrator, with or without admin:agents, and also when it names itself.
  assert.throws(() => store.actorCredentials(fleet, id('d'), assignment(), secret), /Only a HiveMem administrator/);
  assert.throws(() => store.actorCredentials({ ...fleet, scopes: ['memories:read'] }, id('d'), assignment(), secret), /admin:agents is required/);
  // The agent: missing, disabled, the installation's administrator, or without a credential issued here.
  assert.throws(() => store.actorCredentials(admin, id('d'), assignment({ agent_id: 'missing-agent' }), secret), /Agent does not exist/);
  assert.throws(() => store.actorCredentials(admin, id('d'), assignment({ agent_id: 'disabled-agent' }), secret), /Disabled agents cannot be assigned/);
  assert.throws(() => store.actorCredentials(admin, id('d'), assignment({ agent_id: 'synthetic-admin-person' }), secret), /administrator identity/);
  assert.throws(() => store.actorCredentials(admin, id('d'), assignment({ agent_id: 'registered-agent' }), secret), /no recorded Memory permissions/);
  // The workspace: the default workspace or one with a record.
  assert.throws(() => store.actorCredentials(admin, id('d'), assignment({ workspace_id: 'missing-team' }), secret), /Workspace not found/);
  assert.throws(() => store.actorCredentials({ ...admin, rawClaims: { role: 'admin', workspace_ids: ['other-team'] } }, id('d'), assignment(), secret), /does not permit this workspace/);
  // The operator string and the request shape.
  for (const operator of ['fixture-fleet', ':fixture-fleet', 'native:', 'native: fixture-fleet', 'native:fixture\nfleet', 'native:' + 'x'.repeat(256), '', 7, null, undefined])
    assert.throws(() => store.actorCredentials(admin, id('d'), assignment({ operator }), secret), /Invalid actor credential assignment/, String(operator));
  for (const extra of [{ scopes: ['memories:read'] }, { expires_at: soon() }, { display_name: 'Renamed' }, { grace_seconds: 0 }, { agent_id: 'Fixture Agent' }, { workspace_id: '*' }])
    assert.throws(() => store.actorCredentials(admin, id('d'), assignment(extra), secret), /Invalid actor credential assignment/, JSON.stringify(extra));
  assert.throws(() => store.actorCredentials(admin, 'not-an-operation-id', assignment(), secret), /SHA-256 identifier/);
  assert.deepEqual(store.snapshot(), before);
});

test('an assignment issues nothing, changes nothing about the agent, replays, and is audited', () => {
  const { store, enrolled } = enrolledStore();
  const agentBefore = structuredClone(store.snapshot().agents);
  const result = store.actorCredentials(admin, id('b'), assignment(), secret);
  assert.deepEqual(result, { ok: true, agent_id: 'fixture-agent', operation_id: id('b'), operator: fleetOperator, workspace_id: 'default' });
  // No token, generation, scope, deadline or name moved, and the earlier receipt still replays.
  assert.deepEqual(store.snapshot().agents, agentBefore);
  store.assertCredentialActive(verifyBearerToken('Bearer ' + enrolled.token, secret));
  assert.deepEqual(store.actorCredentials(admin, id('a'), policy('enroll', { expires_at: enrolled.expires_at }), secret), enrolled);
  const record = credentialRecords(store).find(operation => operation.action === 'assign');
  assert.deepEqual({ ...record, created_at: null }, { id: 'actor-credential:' + id('b'), kind: 'actor-credential', owner: 'native:fixture-admin', request_digest: actorCredentialDigest(assignment()),
    action: 'assign', agent_id: 'fixture-agent', operator: fleetOperator, workspace_id: 'default', encrypted_receipt: null, receipt_expires_at: null, created_at: null });
  // An identical retry answers the same and records nothing more, also after a restart.
  const recorded = structuredClone(store.snapshot());
  assert.deepEqual(store.actorCredentials(admin, id('b'), assignment(), secret), result);
  assert.deepEqual(store.snapshot(), recorded);
  const restored = new InMemoryHiveMemStore({ snapshot: structuredClone(recorded) });
  assert.deepEqual(restored.actorCredentials(admin, id('b'), assignment(), secret), result);
  // The operation ID stays bound to its administrator and its exact request.
  assert.throws(() => restored.actorCredentials({ ...admin, agentId: 'other-admin' }, id('b'), assignment(), secret), /another operator or policy/);
  assert.throws(() => restored.actorCredentials(admin, id('b'), assignment({ operator: 'native:someone-else' }), secret), /another operator or policy/);
  assert.throws(() => restored.actorCredentials(admin, id('b'), policy('rotate'), secret), /another operator or policy/);
  assert.throws(() => restored.actorCredentials(admin, id('a'), assignment(), secret), /another operator or policy/);
  // Acknowledging it, as for any receipt, leaves the assignment in force.
  restored.acknowledgeActorCredentials(admin, id('b'));
  assert.equal(typeof restored.actorCredentials(fleet, id('c'), policy('renew'), secret).token, 'string');
  // Audit: the admin audit view and the audit export both carry it, without any credential.
  const event = (store.adminAudit(admin, new URLSearchParams()).events as Array<Record<string, unknown>>).find(entry => entry.kind === 'actor-credential.assign');
  assert.deepEqual({ agent_id: event?.agent_id, workspace_id: event?.workspace_id, operation_id: event?.operation_id, operator: event?.operator, actor: event?.actor },
    { agent_id: 'fixture-agent', workspace_id: 'default', operation_id: id('b'), operator: fleetOperator, actor: 'fixture-admin' });
  const exported = store.auditExport(admin, new URLSearchParams({ limit: '200' })).data.find(entry => entry.action === 'actor_credential.assign');
  assert.deepEqual(exported?.target, { type: 'agent', id: 'fixture-agent' });
  assert.deepEqual(exported?.subject, { actorId: 'fixture-agent' });
  assert.deepEqual(exported?.details, { native_kind: 'actor-credential.assign', workspace_id: 'default', operation_id: id('b'), operator: fleetOperator });
  assert(!JSON.stringify(store.snapshot().operations).includes(String(enrolled.token)));
});

test('the assigned operator renews in the default workspace without a record, within the recorded bounds', () => {
  const { store, enrolled } = enrolledStore();
  const renewal = policy('renew', { expires_at: soon(600) });
  // Before the assignment the default workspace is the administrators' alone.
  assert.throws(() => store.actorCredentials(fleet, id('b'), renewal, secret), /default workspace requires the admin role/);
  store.actorCredentials(admin, id('c'), assignment(), secret);
  const before = structuredClone(store.snapshot());
  // A renewal never adds a permission: not one the agent lacks, and not one the operator lacks.
  assert.throws(() => store.actorCredentials(fleet, id('b'), { ...renewal, scopes: ['memories:read', 'memories:write'] }, secret), /Renewal cannot add Memory permissions/);
  assert.throws(() => store.actorCredentials({ ...fleet, scopes: ['admin:agents'] }, id('b'), renewal, secret), /does not hold/);
  assert.throws(() => store.actorCredentials(fleet, id('b'), { ...renewal, expires_at: soon(721) }, secret), /within the next 720 hours/);
  // A token restricted to other workspaces does not reach the default workspace this way.
  assert.throws(() => store.actorCredentials({ ...fleet, rawClaims: { ...fleet.rawClaims, workspace_ids: ['other-team'] } }, id('b'), renewal, secret), /does not permit this workspace/);
  assert.deepEqual(store.snapshot(), before);
  const renewed = store.actorCredentials(fleet, id('b'), renewal, secret);
  assert.equal(renewed.expires_at, renewal.expires_at);
  const claims = verifyBearerToken('Bearer ' + renewed.token, secret).rawClaims;
  assert.deepEqual({ sub: claims.sub, scope: claims.scope, workspace_ids: claims.workspace_ids, token_generation: claims.token_generation },
    { sub: 'fixture-agent', scope: 'memories:read', workspace_ids: ['default'], token_generation: 1 });
  store.assertCredentialActive(verifyBearerToken('Bearer ' + renewed.token, secret));
  // The previous credential keeps working for the grace period, as for any renewal.
  store.assertCredentialActive(verifyBearerToken('Bearer ' + enrolled.token, secret));
  assert.deepEqual(store.actorCredentials(fleet, id('b'), renewal, secret), renewed);
  // It can renew again later: its own renewal is on record now as well.
  assert.equal(typeof store.actorCredentials(fleet, id('d'), policy('renew', { expires_at: soon(700) }), secret).token, 'string');
  const audit = (store.adminAudit(admin, new URLSearchParams()).events as Array<Record<string, unknown>>).filter(entry => entry.kind === 'actor-credential.renew');
  assert.equal(audit.length, 2);
  assert(audit.every(entry => entry.actor === 'fixture-fleet' && entry.workspace_id === 'default'));
});

test('in the default workspace the assigned operator can only renew: rotate, disable and enroll stay with administrators', () => {
  const { store, enrolled } = enrolledStore();
  store.actorCredentials(admin, id('b'), assignment(), secret);
  const before = structuredClone(store.snapshot());
  for (const action of ['rotate', 'disable'])
    assert.throws(() => store.actorCredentials(fleet, id('c'), policy(action), secret), /default workspace requires the admin role/, action);
  assert.throws(() => store.actorCredentials(fleet, id('c'), policy('enroll', { agent_id: 'another-agent', display_name: 'Another Agent' }), secret), /default workspace requires the admin role/);
  // It cannot pass the assignment on, either.
  assert.throws(() => store.actorCredentials(fleet, id('c'), assignment({ operator: 'native:someone-else' }), secret), /Only a HiveMem administrator/);
  assert.deepEqual(store.snapshot(), before);
  store.assertCredentialActive(verifyBearerToken('Bearer ' + enrolled.token, secret));
  // After its own renewal the answer is the same: a renewal record is no licence to rotate there.
  store.actorCredentials(fleet, id('d'), policy('renew'), secret);
  for (const action of ['rotate', 'disable'])
    assert.throws(() => store.actorCredentials(fleet, id('e'), policy(action), secret), /default workspace requires the admin role/, action);
  // An administrator still does all of it.
  assert.equal(typeof store.actorCredentials(admin, id('e'), policy('rotate'), secret).token, 'string');
  assert.equal(store.actorCredentials(admin, id('f'), policy('disable'), secret).ok, true);
  // A disabled agent is not renewed by anyone, assigned or not.
  assert.throws(() => store.actorCredentials(fleet, id('0'), policy('renew'), secret), /Disabled agents cannot renew/);
});

test('an assignment reaches exactly the operator, agent and workspace it names', () => {
  const { store } = enrolledStore();
  store.actorCredentials(admin, id('b'), policy('enroll', { agent_id: 'second-agent', display_name: 'Second Agent' }), secret);
  store.actorCredentials(admin, id('c'), assignment(), secret);
  const before = structuredClone(store.snapshot());
  // Another operator, also one that differs only in its issuer or its local ID.
  const strangers: AuthPrincipal[] = [
    { ...fleet, agentId: 'other-fleet' },
    { ...fleet, rawClaims: { ...fleet.rawClaims, iss: 'https://other.example.com' } },
    { ...fleet, rawClaims: { role: 'agent' } },
  ];
  for (const stranger of strangers)
    assert.throws(() => store.actorCredentials(stranger, id('d'), policy('renew'), secret), /default workspace requires the admin role/, JSON.stringify(stranger.rawClaims));
  // The assigned operator and an agent it was not assigned.
  assert.throws(() => store.actorCredentials(fleet, id('d'), policy('renew', { agent_id: 'second-agent', display_name: 'Second Agent' }), secret), /default workspace requires the admin role/);
  assert.deepEqual(store.snapshot(), before);
  // An assignment that names another workspace opens nothing in the default workspace.
  store.createWorkspace(admin, { workspace_id: 'fixture-team', title: 'Fixture team' });
  store.actorCredentials(admin, id('e'), assignment({ agent_id: 'second-agent' , workspace_id: 'fixture-team' }), secret);
  assert.throws(() => store.actorCredentials(fleet, id('d'), policy('renew', { agent_id: 'second-agent', display_name: 'Second Agent' }), secret), /default workspace requires the admin role/);
  // Nor does it make the operator an administrator of that workspace.
  assert.throws(() => store.actorCredentials(fleet, id('d'), policy('renew', { agent_id: 'second-agent', display_name: 'Second Agent', workspace_id: 'fixture-team' }), secret), /Workspace admin permission required/);
  // The administrator who assigned is not thereby an operator of record itself.
  store.createWorkspace(admin, { workspace_id: 'default', title: 'Default' });
  store.upsertWorkspaceMember(admin, 'default', 'fixture-agent', { role: 'member', scopes: ['memories:read'] });
  const assigner: AuthPrincipal = { agentId: 'second-admin', scopes: ['*'], rawClaims: { role: 'admin' } };
  store.actorCredentials(assigner, id('f'), assignment({ operator: 'native:someone-else' }), secret);
  store.upsertWorkspaceMember(admin, 'default', 'second-admin', { role: 'admin' });
  const demoted: AuthPrincipal = { agentId: 'second-admin', scopes: ['admin:agents', 'memories:read'], rawClaims: { role: 'agent' } };
  for (const action of ['rotate', 'renew', 'disable'])
    assert.throws(() => store.actorCredentials(demoted, id('0'), policy(action), secret), /no credential operation on record/, action);
});

test('a default workspace with a record, and every other workspace, keep their rules for an assigned operator', () => {
  const { store } = enrolledStore();
  store.actorCredentials(admin, id('b'), assignment(), secret);
  // Once the default workspace has a record, the record decides: the assignment alone is not enough.
  store.createWorkspace(admin, { workspace_id: 'default', title: 'Default' });
  assert.throws(() => store.actorCredentials(fleet, id('c'), policy('renew'), secret), /Workspace admin permission required/);
  store.upsertWorkspaceMember(admin, 'default', fleet.agentId, { role: 'admin' });
  assert.throws(() => store.actorCredentials(fleet, id('c'), policy('renew'), secret), /Only a member of the workspace can be renewed there/);
  store.upsertWorkspaceMember(admin, 'default', 'fixture-agent', { role: 'member', scopes: ['memories:read'] });
  // As an administrator of the workspace and operator of record it now renews, rotates and disables there.
  assert.equal(typeof store.actorCredentials(fleet, id('c'), policy('renew'), secret).token, 'string');
  assert.equal(typeof store.actorCredentials(fleet, id('d'), policy('rotate'), secret).token, 'string');
  // Without the assignment, administering the workspace gives no authority over the agent.
  const other: AuthPrincipal = { ...fleet, agentId: 'other-fleet' };
  store.upsertWorkspaceMember(admin, 'default', other.agentId, { role: 'admin' });
  for (const action of ['rotate', 'renew', 'disable'])
    assert.throws(() => store.actorCredentials(other, id('e'), policy(action), secret), /no credential operation on record/, action);
});

test('the existing actions keep their request digests, so receipts recorded before still replay', () => {
  // The digest of an issuing request is the SHA-256 of its parsed policy in schema order.
  const request = { expires_at: '2030-01-01T00:00:00.000Z', workspace_id: 'default', scopes: ['memories:read'], display_name: 'Fixture Agent', agent_id: 'fixture-agent', action: 'renew', grace_seconds: 60 };
  assert.equal(JSON.stringify(actorCredentialSchema.parse(request)),
    '{"action":"renew","agent_id":"fixture-agent","display_name":"Fixture Agent","description":"","scopes":["memories:read"],"workspace_id":"default","expires_at":"2030-01-01T00:00:00.000Z","grace_seconds":60}');
  assert.equal(actorCredentialDigest(actorCredentialSchema.parse(request)), 'e87b89e322c8b8b696ca8f727d69b840f807f3acd4dd8e92fb6e81108b313983');
  // `assign` is not one of them: it has a schema, and so a digest, of its own.
  assert.equal(actorCredentialSchema.safeParse({ action: 'assign', agent_id: 'fixture-agent', operator: fleetOperator, workspace_id: 'default' }).success, false);
});

test('capabilities advertise assignment, and the caller can read its own operator string', () => {
  const { store } = enrolledStore();
  assert.equal(store.capabilities().actor_credential_assignment, 'assign-v1');
  assert.equal(store.capabilities().actor_credentials, 'idempotent-receipt-v1');
  assert.equal(store.capabilities().actor_credential_renewal, 'renew-grace-v1');
  assert.equal(store.authPrincipal(fleet).credential_operator, fleetOperator);
  assert.equal(store.authPrincipal(admin).credential_operator, 'native:fixture-admin');
});

test('HTTP: an administrator reads the operators of record, assigns one, and that operator renews in the default workspace', async () => {
  const { store } = enrolledStore();
  const server = createServer(createHiveMemHandler({ store, jwtSecret: secret })).listen(0, '127.0.0.1');
  await once(server, 'listening'); const address = server.address(); assert(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}`;
  const token = (sub: string, role: string, scopes: string[]) => signToken(secret, { sub, role, scope: scopes.join(' '), exp: Math.floor(Date.now() / 1000) + 300 });
  const adminToken = token('fixture-admin', 'admin', ['*']), fleetToken = token('fixture-fleet', 'agent', ['admin:agents', 'memories:read']);
  const call = async (method: string, path: string, bearer: string, body?: unknown) => {
    const response = await fetch(origin + path, { method, headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, cacheControl: response.headers.get('cache-control'), body: await response.json() as Record<string, any> };
  };
  try {
    assert.equal((await call('GET', '/v1/capabilities', fleetToken)).body.actor_credential_assignment, 'assign-v1');
    // The operator reads its own operator string; the administrator reads who is on record for the agent.
    const operator = (await call('GET', '/v1/auth/me', fleetToken)).body.credential_operator;
    assert.equal(operator, HIVEMEM_JWT_ISSUER + ':fixture-fleet');
    const before = await call('GET', '/v1/agents/fixture-agent', adminToken);
    assert.equal(before.status, 200);
    assert.equal(before.body.credential_operators.length, 1);
    assert.deepEqual({ ...before.body.credential_operators[0], last_recorded_at: null }, { operator: 'native:fixture-admin', operations: ['enroll'], assigned_workspace_ids: [], last_recorded_at: null });
    // The administrator's list carries the same; nobody else sees them, on the agent or in the list.
    const listed = (await call('GET', '/v1/agents', adminToken)).body as unknown as Array<Record<string, any>>;
    assert.deepEqual(listed.find(agent => agent.agent_id === 'fixture-agent')?.credential_operators, before.body.credential_operators);
    assert.deepEqual(listed.find(agent => agent.agent_id === 'fixture-admin')?.credential_operators, []);
    assert.equal('credential_operators' in (await call('GET', '/v1/agents/fixture-agent', fleetToken)).body, false);
    assert.equal(JSON.stringify((await call('GET', '/v1/agents', fleetToken)).body).includes('credential_operators'), false);

    const renewal = policy('renew', { expires_at: soon(600) });
    assert.equal((await call('POST', '/v1/actor-credentials/' + id('b'), fleetToken, renewal)).status, 403);
    const request = { action: 'assign', agent_id: 'fixture-agent', operator, workspace_id: 'default' };
    const refused = await call('POST', '/v1/actor-credentials/' + id('c'), fleetToken, request);
    assert.equal(refused.status, 403);
    assert.match(JSON.stringify(refused.body), /Only a HiveMem administrator/);
    assert.equal((await call('POST', '/v1/actor-credentials/' + id('c'), adminToken, { ...request, operator: 'fixture-fleet' })).status, 422);
    const assigned = await call('POST', '/v1/actor-credentials/' + id('c'), adminToken, request);
    assert.equal(assigned.status, 200);
    assert.equal(assigned.cacheControl, 'no-store');
    assert.deepEqual(assigned.body, { ok: true, agent_id: 'fixture-agent', operation_id: id('c'), operator, workspace_id: 'default' });
    assert.deepEqual((await call('POST', '/v1/actor-credentials/' + id('c'), adminToken, request)).body, assigned.body);

    const renewed = await call('POST', '/v1/actor-credentials/' + id('b'), fleetToken, renewal);
    assert.equal(renewed.status, 200, JSON.stringify(renewed.body));
    assert.equal(typeof renewed.body.token, 'string');
    assert.equal((await call('GET', '/v1/auth/me', renewed.body.token)).body.agent_id, 'fixture-agent');
    for (const action of ['rotate', 'disable']) assert.equal((await call('POST', '/v1/actor-credentials/' + id('d'), fleetToken, policy(action))).status, 403, action);
    assert.equal((await call('POST', '/v1/actor-credentials/' + id('d'), fleetToken, { ...renewal, scopes: ['memories:read', 'memories:write'] })).status, 403);

    const after = (await call('GET', '/v1/agents/fixture-agent', adminToken)).body.credential_operators as Array<Record<string, unknown>>;
    assert.deepEqual(after.map(entry => ({ ...entry, last_recorded_at: null })), [
      { operator, operations: ['assign', 'renew'], assigned_workspace_ids: ['default'], last_recorded_at: null },
      { operator: 'native:fixture-admin', operations: ['enroll'], assigned_workspace_ids: [], last_recorded_at: null },
    ]);
    assert(after.every(entry => typeof entry.last_recorded_at === 'string'));
    const events = (await call('GET', '/v1/admin/audit', adminToken)).body.events as Array<Record<string, unknown>>;
    assert.equal(events.filter(entry => entry.kind === 'actor-credential.assign' && entry.operator === operator && entry.agent_id === 'fixture-agent').length, 1);
  } finally { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});
