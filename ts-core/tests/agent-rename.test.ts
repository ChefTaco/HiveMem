import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { once } from "node:events";
import { applyAgentRename, parseWorkspaceMoves, planAgentRename, queueOperationReceiptKey } from "../src/agent-rename.js";
import { toHiveAuditRecord } from "../src/audit-export.js";
import { HIVEMEM_JWT_ISSUER, signToken, verifyBearerToken } from "../src/auth.js";
import { createHiveMemHandler } from "../src/server.js";
import { InMemoryHiveMemStore } from "../src/store.js";
import type { AuthPrincipal } from "../src/types.js";

const OLD = "hive-router";
const NEW = "emberpath";
const NOW = "2026-11-17T12:00:00.000Z";

// The old static fallback token: an admin token for the subject.
const admin = (agentId: string): AuthPrincipal => ({ agentId, scopes: ["admin:all"], rawClaims: { sub: agentId, role: "admin", scope: "admin:all" } });
const agent = (agentId: string): AuthPrincipal => ({ agentId, scopes: ["*"], rawClaims: { sub: agentId } });

/** A store where OLD owns one of everything, and another agent endorses and works alongside. */
function populated() {
  const store = new InMemoryHiveMemStore();
  const router = admin(OLD), other = agent("hermes");
  store.createWorkspace(router, { workspace_id: "ops", title: "Ops", policy: { agent_overrides: { [OLD]: { reasoning_provider: "none" } } } });
  const privateMemory = store.createMemory(router, { content: "router private note", type: "semantic", scope: "private", workspace_id: "default" });
  const sharedMemory = store.createMemory(router, { content: "router shared note", type: "episodic", scope: "shared", workspace_id: "default" });
  const procedural = store.createMemory(router, { content: "router procedure", type: "procedural", scope: "private", workspace_id: "default" });
  const othersMemory = store.createMemory(other, { content: "hermes shared fact", type: "semantic", scope: "shared", workspace_id: "default" });
  store.endorseMemory(router, othersMemory.id, { endorse: true });
  const session = store.createSession(router, { title: "router session", scope: "private" });
  const episode = store.createEpisode(router, { title: "router episode", peer_id: OLD });
  store.appendEpisodeMessage(router, episode.episode_id, { role: "assistant", content: "hello", speaker_id: OLD });
  const conclusion = store.createConclusion(router, "user-1", { content: "user prefers short answers", workspace_id: "default" });
  const webhook = store.createWebhook(router, { url: "https://hooks.example.com/hivemem", event_types: ["memory.created"] });
  return { store, privateMemory, sharedMemory, procedural, othersMemory, session, episode, conclusion, webhook };
}

describe("agent rename (snapshot)", () => {
  it("plans with counts and moves every owned record to the new ID", () => {
    const { store, privateMemory, sharedMemory, procedural, othersMemory, session, episode, conclusion, webhook } = populated();
    const snapshot = structuredClone(store.snapshot());
    const plan = planAgentRename(snapshot, OLD, NEW);
    assert.equal(plan.done, false);
    assert.equal(plan.conflict, false);
    assert.equal(plan.source.memories, 3);
    assert.equal(plan.source.endorsements, 1);
    assert.equal(plan.source.sessions, 1);
    assert.equal(plan.source.episodes, 1);
    assert.equal(plan.source.messages, 1);
    assert.equal(plan.source.webhooks, 1);
    assert.ok(plan.source.conclusions >= 1);
    assert.ok(plan.source.workspaces >= 1);
    assert.equal(plan.source.agents, 1);

    const { snapshot: renamed, changed } = applyAgentRename(snapshot, OLD, NEW, NOW);
    assert.equal(changed.memories, 3);
    const after = planAgentRename(renamed, OLD, NEW);
    assert.equal(after.done, true, JSON.stringify(after.source));
    assert.equal(after.tombstoned, true);
    assert.equal(after.target.memories, 3);
    // Nothing else names the old ID, except its tombstone and the audit history.
    const remaining = JSON.stringify({ ...renamed, agents: renamed.agents.filter((record) => record.agent_id !== OLD).map(({ metadata: { renamed_from: _from, ...metadata }, ...record }) => ({ ...record, metadata })), operations: (renamed.operations ?? []).filter((operation) => operation.kind === "queue-operation" || operation.kind === "scheduler-cursor") });
    assert.equal(remaining.includes(`"${OLD}"`), false, "no record outside audit history names the old ID");
    assert.equal(snapshot.memories.find((memory) => memory.id === privateMemory.id)?.agent_id, OLD, "the input snapshot is not mutated");

    // The renamed principal can do everything the old one could; the old one is refused.
    const reloaded = new InMemoryHiveMemStore({ snapshot: renamed });
    const ember = admin(NEW);
    reloaded.assertCredentialActive(ember);
    assert.throws(() => reloaded.assertCredentialActive(admin(OLD)), /disabled/);
    assert.equal(reloaded.updateMemory(ember, privateMemory.id, { content: "edited by emberpath" }).content, "edited by emberpath");
    assert.equal(reloaded.updateMemory(ember, sharedMemory.id, { importance: 0.9 }).importance, 0.9);
    reloaded.deleteMemory(ember, procedural.id);
    assert.deepEqual(reloaded.listSessions(agent(NEW), new URLSearchParams()).map((entry) => entry.session_id), [session.session_id]);
    assert.equal(reloaded.getEpisode(ember, episode.episode_id).messages.length, 1);
    assert.equal(reloaded.getConclusion(agent(NEW), conclusion.id).owner_agent_id, NEW);
    assert.equal(reloaded.listWebhooks(agent(NEW), new URLSearchParams()).some((entry) => entry.id === webhook.id), true);
    const endorsed = renamed.memories.find((memory) => memory.id === othersMemory.id)!;
    assert.deepEqual(endorsed.endorsed_by, [NEW]);
    const workspace = renamed.workspaces.find((entry) => entry.workspace_id === "ops")!;
    assert.equal(workspace.owner_agent_id, NEW);
    assert.equal(workspace.members.some((member) => member.agent_id === NEW), true);
    assert.deepEqual(Object.keys(workspace.policy.agent_overrides), [NEW]);

    const record = (renamed.operations ?? []).find((operation) => operation.kind === "agent.rename")!;
    const audit = toHiveAuditRecord(record);
    assert.equal(audit?.action, "agent.rename");
    assert.equal(audit?.target?.id, NEW);
    assert.equal(audit?.details.renamed_from, OLD);
  });

  it("is idempotent: a second plan finds nothing to do and a reapply changes nothing", () => {
    const { store } = populated();
    const first = applyAgentRename(structuredClone(store.snapshot()), OLD, NEW, NOW).snapshot;
    assert.equal(planAgentRename(first, OLD, NEW).done, true);
    const second = applyAgentRename(first, OLD, NEW, NOW);
    assert.equal(Object.values(second.changed).reduce((sum, value) => sum + value, 0), 0);
    assert.deepEqual(second.snapshot.agents, first.agents);
  });

  it("finds nothing to do on an installation that never had the old ID", () => {
    const store = new InMemoryHiveMemStore();
    store.createMemory(agent(NEW), { content: "fresh install memory", type: "semantic", scope: "private" });
    const plan = planAgentRename(store.snapshot(), OLD, NEW);
    assert.equal(plan.done, true);
    assert.equal(plan.tombstoned, false);
    assert.equal(plan.conflict, false);
  });

  it("refuses a target that owns data or is disabled, and accepts a bare agent record", () => {
    const { store } = populated();
    store.authPrincipal(agent(NEW));
    assert.equal(planAgentRename(store.snapshot(), OLD, NEW).conflict, false, "an agent record alone is not data");
    store.createMemory(agent(NEW), { content: "already here", type: "semantic", scope: "private" });
    const plan = planAgentRename(store.snapshot(), OLD, NEW);
    assert.equal(plan.conflict, true);
    assert.equal(plan.target.memories, 1);
    // With approval, both owners merge.
    const merged = applyAgentRename(structuredClone(store.snapshot()), OLD, NEW, NOW).snapshot;
    assert.equal(planAgentRename(merged, OLD, NEW).target.memories, 4);

    const disabled = populated().store;
    disabled.authPrincipal(agent(NEW));
    disabled.updateAgent(admin("root"), NEW, { active: false });
    assert.equal(planAgentRename(disabled.snapshot(), OLD, NEW).conflict, true);
  });

  it("carries the credential state and disables every earlier token of the old ID", () => {
    const { store } = populated();
    const generation = store.rotateAgentCredentials(admin("root"), OLD);
    const renamed = applyAgentRename(structuredClone(store.snapshot()), OLD, NEW, NOW).snapshot;
    const moved = renamed.agents.find((record) => record.agent_id === NEW)!;
    const tombstone = renamed.agents.find((record) => record.agent_id === OLD)!;
    assert.equal(moved.metadata.token_generation, generation);
    assert.equal(tombstone.active, false);
    assert.equal(tombstone.metadata.renamed_to, NEW);
    assert.equal(tombstone.metadata.token_generation, generation + 1);
  });

  it("rekeys queue receipts and scheduler cursors so replays and watermarks still match", () => {
    const { store } = populated();
    const snapshot = structuredClone(store.snapshot());
    const job = { id: "job-1", task_type: "consolidation" as const, status: "pending" as const, work_unit_key: `${OLD}:default`, payload: {}, owner_agent_id: OLD, workspace_id: "default", session_id: null, peer_id: null, observer_peer_id: null, observed_peer_id: null, idempotency_key: `scheduled:${OLD}:default:0:x`, priority: 0, retry_count: 0, created_at: NOW, not_before: null, started_at: null, finished_at: null, locked_at: null, error: null, result: null };
    snapshot.queueJobs.push(job);
    const key = queueOperationReceiptKey(OLD, "default", "consolidation", "op-1");
    snapshot.operations = [...(snapshot.operations ?? []),
      { id: key, kind: "queue-operation", operation_id: "op-1", actor: OLD, workspace_id: "default", task_type: "consolidation", payload_hash: "x", job_id: "job-1", created_at: NOW, job: job as never },
      { id: `scheduler:${OLD}:default`, kind: "scheduler-cursor", watermark: "w" },
      { id: "run:job-0", kind: "consolidation-run", run_id: "job-0", actor: OLD, workspace_id: "default", status: "completed", created_at: NOW, finished_at: NOW },
      { id: "api-1", kind: "api.mutation", actor: OLD, actor_type: "agent", method: "POST", path: "/v1/memories", created_at: NOW },
    ];
    const renamed = applyAgentRename(snapshot, OLD, NEW, NOW).snapshot;
    const jobAfter = renamed.queueJobs.find((entry) => entry.id === "job-1")!;
    assert.equal(jobAfter.owner_agent_id, NEW);
    assert.equal(jobAfter.work_unit_key, `${NEW}:default`);
    assert.equal(jobAfter.idempotency_key, `scheduled:${NEW}:default:0:x`);
    const operations = new Map((renamed.operations ?? []).map((operation) => [String(operation.id), operation]));
    assert.equal(operations.has(key), false);
    assert.equal(operations.get(queueOperationReceiptKey(NEW, "default", "consolidation", "op-1"))?.actor, NEW);
    assert.equal(operations.get(`scheduler:${NEW}:default`)?.watermark, "w");
    assert.equal(operations.get("run:job-0")?.actor, NEW);
    assert.equal(operations.get("api-1")?.actor, OLD, "audit history keeps the ID that acted");
  });

  it("rejects unusable IDs", () => {
    const { store } = populated();
    assert.throws(() => planAgentRename(store.snapshot(), OLD, OLD), /must differ/);
    assert.throws(() => planAgentRename(store.snapshot(), OLD, "shared"), /reserved/);
    assert.throws(() => planAgentRename(store.snapshot(), "", NEW), /--from must be an agent ID/);
  });

  it("moves an assigned operator of record with the renamed operator", () => {
    const store = new InMemoryHiveMemStore();
    const root = admin("fixture-admin"), secret = "b".repeat(64);
    const policy = { action: "enroll", agent_id: "fixture-agent", display_name: "Fixture Agent", scopes: ["memories:read"], workspace_id: "default", expires_at: new Date(Date.now() + 3600_000).toISOString() };
    store.actorCredentials(root, "a".repeat(64), policy, secret);
    store.actorCredentials(root, "b".repeat(64), { action: "assign", agent_id: "fixture-agent", operator: "native:" + OLD, workspace_id: "default" }, secret);
    const snapshot = structuredClone(store.snapshot());
    assert.equal(planAgentRename(snapshot, OLD, NEW).source.operations, 1);
    const { snapshot: renamed } = applyAgentRename(snapshot, OLD, NEW, NOW);
    const assignment = (renamed.operations ?? []).find((operation) => operation.kind === "actor-credential" && operation.action === "assign");
    assert.equal(assignment?.operator, "native:" + NEW);
    assert.equal(assignment?.owner, "native:fixture-admin", "the administrator who assigned is unchanged");
    assert.equal(planAgentRename(renamed, OLD, NEW).source.operations, 0);
    // The renamed operator renews the agent it was assigned; the old ID no longer does.
    const restored = new InMemoryHiveMemStore({ snapshot: renamed });
    const operator = (agentId: string): AuthPrincipal => ({ agentId, scopes: ["admin:agents", "memories:read"], rawClaims: { sub: agentId, role: "agent" } });
    assert.throws(() => restored.actorCredentials(operator(OLD), "c".repeat(64), { ...policy, action: "renew" }, secret), /default workspace requires the admin role/);
    assert.equal(typeof restored.actorCredentials(operator(NEW), "c".repeat(64), { ...policy, action: "renew" }, secret).token, "string");
  });
});

describe("agent merge into a live target (snapshot)", () => {
  const A = "old-agent", B = "live-agent", TEAM = "fixture-team";
  const secret = "b".repeat(64);
  const root = admin("fixture-admin");
  /** A fleet manager with a native token: it enrolled B and renews it. */
  const fleet: AuthPrincipal = { agentId: "fixture-fleet", scopes: ["admin:agents", "workspaces:write", "memories:read", "memories:write"], rawClaims: { sub: "fixture-fleet", role: "agent", iss: HIVEMEM_JWT_ISSUER } };
  /** Another operator, which once enrolled A. */
  const former: AuthPrincipal = { agentId: "former-fleet", scopes: ["admin:agents", "workspaces:write", "memories:read", "memories:write"], rawClaims: { sub: "former-fleet", role: "agent" } };
  const soon = (hours: number) => new Date(Date.now() + hours * 3600_000).toISOString();
  const credential = (action: string, agentId: string, workspace: string, extra: Record<string, unknown> = {}) => ({ action, agent_id: agentId, display_name: agentId === B ? "Live Agent" : "Old Agent", description: agentId === B ? "the identity in use" : "", scopes: ["memories:read", "memories:write"], workspace_id: workspace, expires_at: soon(24), ...extra });
  const principalOf = (token: unknown) => verifyBearerToken("Bearer " + String(token), secret);
  const moves = parseWorkspaceMoves(["default:" + TEAM]);

  /**
   * A (enrolled long ago by another operator, generation 0) owns records in the default
   * workspace. B is the identity in use: enrolled and renewed by the fleet manager in its own
   * workspace (generation 1 with a grace period), with two memories there.
   */
  function fixture() {
    const store = new InMemoryHiveMemStore();
    store.createWorkspace(former, { workspace_id: "former-team", title: "Former team" });
    const enrolledA = store.actorCredentials(former, "a".repeat(64), credential("enroll", A, "former-team"), secret);
    const a: AuthPrincipal = { agentId: A, scopes: ["memories:read", "memories:write", "sessions:read", "sessions:write"], rawClaims: { sub: A, role: "agent" } };
    const privateMemories = ["first", "second", "third"].map((word) => store.createMemory(a, { content: `old private note ${word}`, type: "semantic", scope: "private", workspace_id: "default" }));
    const sharedMemory = store.createMemory(a, { content: "old shared note", type: "episodic", scope: "shared", workspace_id: "default" });
    const elsewhere = store.createMemory(a, { content: "old note in the former team", type: "semantic", scope: "private", workspace_id: "former-team" });
    const session = store.createSession(a, { title: "old session", scope: "private" });
    const episode = store.createEpisode(a, { title: "old episode", peer_id: A });
    store.appendEpisodeMessage(a, episode.episode_id, { role: "assistant", content: "old message", speaker_id: A });
    const conclusion = store.createConclusion(a, "user-1", { content: "old conclusion", workspace_id: "default" });
    const bystander = store.createMemory(agent("bystander"), { content: "someone else's shared note", type: "semantic", scope: "shared", workspace_id: "default" });
    store.endorseMemory(a, bystander.id, { endorse: true });

    store.createWorkspace(fleet, { workspace_id: TEAM, title: "Fixture team" });
    const enrolledB = store.actorCredentials(fleet, "b".repeat(64), credential("enroll", B, TEAM), secret);
    const renewedB = store.actorCredentials(fleet, "c".repeat(64), credential("renew", B, TEAM, { expires_at: soon(48) }), secret);
    const b = principalOf(renewedB.token);
    const own = [store.createMemory(b, { content: "live note one", type: "semantic", scope: "private", workspace_id: TEAM }), store.createMemory(b, { content: "live note two", type: "semantic", scope: "shared", workspace_id: TEAM })];
    // A record B already owns in the workspace A's records leave: it must stay where it is.
    const stays = store.createMemory({ agentId: B, scopes: ["*"], rawClaims: { sub: B } }, { content: "live note in default", type: "semantic", scope: "private", workspace_id: "default" });
    return { store, a, b, enrolledA, enrolledB, renewedB, privateMemories, sharedMemory, elsewhere, session, episode, conclusion, bystander, own, stays };
  }
  const agentRecord = (snapshot: ReturnType<InMemoryHiveMemStore["snapshot"]>, id: string) => snapshot.agents.find((record) => record.agent_id === id)!;

  it("plans a merge: the target record is kept, with its credential state and the counts per workspace", () => {
    const { store } = fixture();
    const snapshot = store.snapshot();
    const plan = planAgentRename(snapshot, A, B, { moveWorkspaces: moves });
    assert.equal(plan.conflict, true, "the target owns data, so the merge needs approval");
    assert.equal(plan.targetRecordKept, true);
    const deadline = agentRecord(snapshot, B).metadata.actor_credential_deadline as number;
    assert.deepEqual(plan.targetCredential, { display_name: "Live Agent", active: true, token_generation: 1, deadline: new Date(deadline).toISOString(), scopes: ["memories:read", "memories:write"] });
    assert.equal(plan.credentialOperationsKept, 1, "A's enrollment stays with A");
    assert.equal(plan.source.operations, 0, "and is not pending work");
    assert.deepEqual(plan.workspaces.source, { default: { memories: 4, sessions: 1, episodes: 1, messages: 1, conclusions: 1 }, "former-team": { memories: 1, sessions: 0, episodes: 0, messages: 0, conclusions: 0 } });
    assert.deepEqual(plan.workspaces.target, { [TEAM]: { memories: 2, sessions: 0, episodes: 0, messages: 0, conclusions: 0 }, default: { memories: 1, sessions: 0, episodes: 0, messages: 0, conclusions: 0 } });
    assert.deepEqual(plan.workspaces.after, { [TEAM]: { memories: 6, sessions: 1, episodes: 1, messages: 1, conclusions: 1 }, default: { memories: 1, sessions: 0, episodes: 0, messages: 0, conclusions: 0 }, "former-team": { memories: 1, sessions: 0, episodes: 0, messages: 0, conclusions: 0 } });
    // Queue jobs are bound to the workspace they were queued in and keep it.
    const queued = snapshot.queueJobs.filter((job) => job.owner_agent_id === A && job.workspace_id === "default").length;
    assert.equal(queued > 0, true);
    assert.deepEqual(plan.workspaceMoves, [{ from: "default", to: TEAM, moved: { memories: 4, sessions: 1, episodes: 1, messages: 1, conclusions: 1 }, staying: { queueJobs: queued, webhooks: 0, webhookDeliveries: 0 } }]);
    assert.match(plan.warnings.join("\n"), new RegExp(`${queued} queue job\\(s\\), 0 webhook\\(s\\) and 0 delivery record\\(s\\) of ${A} stay in workspace default`));
    assert.deepEqual(plan.problems, []);
    // Without a move every record keeps its workspace.
    assert.deepEqual(planAgentRename(snapshot, A, B).workspaces.after.default, { memories: 5, sessions: 1, episodes: 1, messages: 1, conclusions: 1 });
  });

  it("keeps the target's record and credentials, ends the source's, and gives the source's operators nothing", () => {
    const { store, a, b, enrolledA, enrolledB, renewedB, privateMemories } = fixture();
    const snapshot = structuredClone(store.snapshot());
    const targetBefore = structuredClone(agentRecord(snapshot, B));
    const { snapshot: merged, changed } = applyAgentRename(snapshot, A, B, NOW, { moveWorkspaces: moves });
    assert.equal(changed.agents, 1);
    assert.equal(changed.operations, 0, "no operation receipt changed hands");

    // The target record is the one its credentials were issued against, plus a note of the merge.
    const target = agentRecord(merged, B);
    const { merged_from: mergedFrom, merged_at: mergedAt, ...metadata } = target.metadata;
    assert.deepEqual(metadata, targetBefore.metadata);
    assert.deepEqual([mergedFrom, mergedAt], [[A], NOW]);
    assert.equal(metadata.token_generation, 1);
    assert.equal(typeof metadata.token_generation_grace, "object");
    assert.deepEqual(metadata.actor_credential_scopes, ["memories:read", "memories:write"]);
    assert.equal(metadata.actor_credential_deadline, targetBefore.metadata.actor_credential_deadline);
    assert.equal("renamed_from" in target.metadata, false);
    assert.deepEqual([target.display_name, target.description, target.active, target.created_at], [targetBefore.display_name, targetBefore.description, targetBefore.active, targetBefore.created_at]);
    assert.deepEqual(target.memory_counts, { private_semantic: 6, shared_episodic: 1, shared_semantic: 1 });
    const tombstone = agentRecord(merged, A);
    assert.deepEqual([tombstone.active, tombstone.description, tombstone.metadata], [false, `Merged into ${B}`, { token_generation: 1, renamed_to: B, renamed_at: NOW }]);

    // Every credential of the target still works; every credential of the source is refused.
    const reloaded = new InMemoryHiveMemStore({ snapshot: merged });
    reloaded.assertCredentialActive(b);
    reloaded.assertCredentialActive(principalOf(enrolledB.token)); // still inside the renewal's grace period
    assert.throws(() => reloaded.assertCredentialActive(principalOf(enrolledA.token)), /disabled/);
    assert.throws(() => reloaded.assertCredentialActive(a), /disabled/);
    assert.equal(b.rawClaims.token_generation, 1);
    assert.deepEqual(b.rawClaims.workspace_ids, [TEAM]);
    assert.equal(reloaded.getMemory(b, privateMemories[0]!.id).agent_id, B, "the target reads the moved private memory with its workspace-bound credential");
    assert.equal(renewedB.token !== undefined, true);

    // Operators of record: the target's are unchanged, the source's did not come along.
    const operations = (merged.operations ?? []).filter((operation) => operation.kind === "actor-credential");
    assert.deepEqual(operations.map((operation) => [operation.action, operation.agent_id, operation.owner]).sort(), [["enroll", B, `${HIVEMEM_JWT_ISSUER}:fixture-fleet`], ["enroll", A, "native:former-fleet"], ["renew", B, `${HIVEMEM_JWT_ISSUER}:fixture-fleet`]]);
    assert.deepEqual(reloaded.getAgent(root, B).credential_operators?.map((entry) => entry.operator), [`${HIVEMEM_JWT_ISSUER}:fixture-fleet`]);
    reloaded.upsertWorkspaceMember(root, TEAM, former.agentId, { role: "admin" });
    for (const action of ["rotate", "renew", "disable"])
      assert.throws(() => reloaded.actorCredentials(former, "d".repeat(64), credential(action, B, TEAM), secret), /no credential operation on record/, action);
    // The target's own operator renews it as before, within the recorded scopes.
    assert.throws(() => reloaded.actorCredentials({ ...fleet, scopes: [...fleet.scopes, "sessions:read"] }, "e".repeat(64), credential("renew", B, TEAM, { scopes: ["memories:read", "memories:write", "sessions:read"] }), secret), /Renewal cannot add Memory permissions/);
    const renewedAgain = reloaded.actorCredentials(fleet, "e".repeat(64), credential("renew", B, TEAM, { expires_at: soon(72) }), secret);
    assert.equal(principalOf(renewedAgain.token).rawClaims.token_generation, 2);
    // The source's old receipt replays a credential that is over; nobody rotates or renews the tombstone.
    assert.throws(() => reloaded.actorCredentials(former, "f".repeat(64), credential("rotate", A, "former-team"), secret), /Disabled agents cannot rotate/);
  });

  it("moves only the source's records to the new workspace", () => {
    const { store, b, privateMemories, sharedMemory, elsewhere, session, episode, conclusion, bystander, own, stays } = fixture();
    const { snapshot: merged, workspaceMoved } = applyAgentRename(structuredClone(store.snapshot()), A, B, NOW, { moveWorkspaces: moves });
    assert.deepEqual(workspaceMoved, { memories: 4, sessions: 1, episodes: 1, messages: 1, conclusions: 1 });
    const memory = (id: string) => merged.memories.find((record) => record.id === id)!;
    for (const moved of [...privateMemories, sharedMemory]) assert.deepEqual([memory(moved.id).agent_id, memory(moved.id).workspace_id], [B, TEAM]);
    assert.deepEqual([memory(elsewhere.id).agent_id, memory(elsewhere.id).workspace_id], [B, "former-team"], "a workspace that was not named keeps its records");
    assert.deepEqual([memory(stays.id).agent_id, memory(stays.id).workspace_id], [B, "default"], "what the target already owned stays in its workspace");
    for (const mine of own) assert.equal(memory(mine.id).workspace_id, TEAM);
    assert.deepEqual([memory(bystander.id).agent_id, memory(bystander.id).workspace_id, memory(bystander.id).endorsed_by], ["bystander", "default", [B]], "a record that only mentions the source keeps its workspace");
    assert.deepEqual(merged.sessions.filter((record) => record.session_id === session.session_id).map((record) => [record.owner_agent_id, record.workspace_id]), [[B, TEAM]]);
    assert.deepEqual(merged.episodes.filter((record) => record.episode_id === episode.episode_id).map((record) => [record.owner_agent_id, record.peer_id, record.workspace_id]), [[B, B, TEAM]]);
    assert.deepEqual(merged.messages.filter((record) => record.episode_id === episode.episode_id).map((record) => [record.owner_agent_id, record.workspace_id]), [[B, TEAM]]);
    assert.deepEqual(merged.conclusions.filter((record) => record.id === conclusion.id).map((record) => [record.owner_agent_id, record.workspace_id]), [[B, TEAM]]);
    const record = (merged.operations ?? []).find((operation) => operation.kind === "agent.rename")!;
    assert.deepEqual([record.merged, record.workspace_moves, record.workspace_moved], [true, { default: TEAM }, { memories: 4, sessions: 1, episodes: 1, messages: 1, conclusions: 1 }]);
    // The target, whose credential is bound to its workspace, now reaches all of them there.
    const reloaded = new InMemoryHiveMemStore({ snapshot: merged });
    for (const moved of [...privateMemories, sharedMemory]) assert.equal(reloaded.getMemory(b, moved.id).workspace_id, TEAM);
    assert.equal(reloaded.getEpisode(b, episode.episode_id).messages.length, 1);
    assert.throws(() => reloaded.getMemory(b, stays.id), /Memory not found/, "its credential does not reach the default workspace");
  });

  it("is idempotent: the plan is done and a second apply changes nothing", () => {
    const { store } = fixture();
    const first = applyAgentRename(structuredClone(store.snapshot()), A, B, NOW, { moveWorkspaces: moves }).snapshot;
    const plan = planAgentRename(first, A, B, { moveWorkspaces: moves });
    assert.deepEqual([plan.done, plan.tombstoned, plan.conflict, plan.targetRecordKept, plan.problems], [true, true, false, false, []]);
    assert.equal(plan.source.operations, 0, "the credential operations left with the tombstone are not pending work");
    assert.match(plan.warnings.join("\n"), /--move-workspace changes nothing/);
    const second = applyAgentRename(structuredClone(first), A, B, "2026-12-31T00:00:00.000Z", { moveWorkspaces: moves });
    assert.equal(Object.values(second.changed).reduce((sum, value) => sum + value, 0), 0);
    assert.deepEqual(second.workspaceMoved, { memories: 0, sessions: 0, episodes: 0, messages: 0, conclusions: 0 });
    assert.deepEqual(second.snapshot, first);
  });

  it("refuses a workspace move to a missing or archived workspace, or one the target does not belong to", () => {
    const { store } = fixture();
    const problems = (move: string) => planAgentRename(store.snapshot(), A, B, { moveWorkspaces: parseWorkspaceMoves([move]) }).problems;
    assert.match(problems("default:missing-team").join(), /workspace missing-team does not exist/);
    store.createWorkspace(agent("bystander"), { workspace_id: "other-team", title: "Other team" });
    assert.match(problems("default:other-team").join(), new RegExp(`${B} is not a member of workspace other-team`));
    // A membership the source brings along counts (its enrollment made it a member of the
    // former team): after the merge it is the target's.
    assert.deepEqual(problems("default:former-team"), []);
    store.upsertWorkspaceMember(root, "former-team", A, { role: "viewer" });
    assert.match(planAgentRename(store.snapshot(), A, B, { moveWorkspaces: parseWorkspaceMoves(["default:former-team"]) }).warnings.join(), /only a viewer in workspace former-team/);
    store.deleteWorkspace(root, "former-team");
    assert.match(problems("default:former-team").join(), /workspace former-team is archived/);
    // Into the default workspace without a record there is nothing to belong to.
    assert.deepEqual(problems(`former-team:default`), []);
    assert.match(planAgentRename(store.snapshot(), A, B, { moveWorkspaces: parseWorkspaceMoves(["nowhere:default"]) }).warnings.join(), /owns nothing in workspace nowhere/);
    for (const [value, message] of [["default", /FROM:TO/], ["default:", /FROM:TO/], ["a:b:c", /FROM:TO/], ["Default:team", /FROM:TO/], ["team:team", /same workspace twice/]] as const)
      assert.throws(() => parseWorkspaceMoves([value]), message, value);
    assert.throws(() => parseWorkspaceMoves(["a:b", "a:c"]), /more than once/);
    assert.throws(() => parseWorkspaceMoves(["a:b", "b:c"]), /one move per run/);
    assert.deepEqual([...parseWorkspaceMoves(["a:c", "b:c"])], [["a", "c"], ["b", "c"]]);
  });

  it("keeps a target record that has no credential state yet, and a disabled target stays disabled", () => {
    // A target record alone (a credential for it was used once) is already a live identity:
    // the source's generation does not replace it, and the source's operations do not follow.
    const store = new InMemoryHiveMemStore();
    store.createWorkspace(former, { workspace_id: "former-team", title: "Former team" });
    store.actorCredentials(former, "a".repeat(64), credential("enroll", A, "former-team"), secret);
    store.actorCredentials(former, "b".repeat(64), credential("rotate", A, "former-team"), secret);
    store.createMemory({ agentId: A, scopes: ["*"], rawClaims: { sub: A } }, { content: "old note", type: "semantic", scope: "private" });
    store.authPrincipal(agent(B));
    const plan = planAgentRename(store.snapshot(), A, B);
    assert.deepEqual([plan.conflict, plan.targetRecordKept, plan.targetCredential?.token_generation, plan.credentialOperationsKept], [false, true, 0, 2]);
    const merged = applyAgentRename(structuredClone(store.snapshot()), A, B, NOW).snapshot;
    assert.deepEqual(agentRecord(merged, B).metadata, { merged_from: [A], merged_at: NOW });
    assert.equal(agentRecord(merged, A).metadata.token_generation, 2);
    assert.equal((merged.operations ?? []).filter((operation) => operation.kind === "actor-credential").every((operation) => operation.agent_id === A), true);
    new InMemoryHiveMemStore({ snapshot: merged }).assertCredentialActive(agent(B));
    assert.equal(planAgentRename(merged, A, B).done, true);

    const disabled = fixture().store;
    disabled.updateAgent(root, B, { active: false });
    const refusedPlan = planAgentRename(disabled.snapshot(), A, B);
    assert.equal(refusedPlan.conflict, true);
    assert.match(refusedPlan.warnings.join(), /is disabled and stays disabled/);
    const kept = applyAgentRename(structuredClone(disabled.snapshot()), A, B, NOW).snapshot;
    assert.equal(agentRecord(kept, B).active, false);
    assert.equal(agentRecord(kept, B).metadata.token_generation, agentRecord(disabled.snapshot(), B).metadata.token_generation);
  });

  it("HTTP: the target's tokens and its operator's renewal work after the merge, the source's tokens do not", async () => {
    const { store, enrolledA, enrolledB, renewedB, privateMemories } = fixture();
    const merged = applyAgentRename(structuredClone(store.snapshot()), A, B, NOW, { moveWorkspaces: moves }).snapshot;
    const server = createServer(createHiveMemHandler({ store: new InMemoryHiveMemStore({ snapshot: merged }), jwtSecret: secret })).listen(0, "127.0.0.1");
    await once(server, "listening"); const address = server.address(); assert(address && typeof address === "object");
    const call = async (method: string, path: string, bearer: unknown, body?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${address.port}${path}`, { method, headers: { Authorization: "Bearer " + String(bearer), "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json().catch(() => null) as Record<string, any> | null };
    };
    try {
      for (const token of [renewedB.token, enrolledB.token]) {
        assert.equal((await call("GET", "/v1/auth/me", token)).body?.agent_id, B);
        const read = await call("GET", "/v1/memories/" + privateMemories[0]!.id, token);
        assert.deepEqual([read.status, read.body?.agent_id, read.body?.workspace_id], [200, B, TEAM]);
      }
      const written = await call("PUT", "/v1/memories/" + privateMemories[1]!.id, renewedB.token, { content: "edited by the live identity" });
      assert.deepEqual([written.status, written.body?.content], [200, "edited by the live identity"]);
      const refused = await call("GET", "/v1/memories/" + privateMemories[0]!.id, enrolledA.token);
      assert.equal(refused.status, 403);
      assert.match(JSON.stringify(refused.body), /disabled/);
      // The fleet manager renews the target with its own token, as before the merge.
      const fleetToken = signToken(secret, { sub: fleet.agentId, role: "agent", scope: fleet.scopes.join(" "), exp: Math.floor(Date.now() / 1000) + 300 });
      const renewal = await call("POST", "/v1/actor-credentials/" + "e".repeat(64), fleetToken, credential("renew", B, TEAM, { expires_at: soon(72) }));
      assert.equal(renewal.status, 200, JSON.stringify(renewal.body));
      assert.equal((await call("GET", "/v1/memories/" + privateMemories[2]!.id, renewal.body?.token)).status, 200);
      const formerToken = signToken(secret, { sub: former.agentId, role: "agent", scope: former.scopes.join(" "), exp: Math.floor(Date.now() / 1000) + 300 });
      assert.equal((await call("POST", "/v1/actor-credentials/" + "f".repeat(64), formerToken, credential("disable", B, TEAM))).status, 403);
    } finally { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  });
});

describe("rename-agent command line", () => {
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const run = (args: string[], env: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, [cli, ...args], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8", timeout: 20_000 });

  it("is documented in --help", () => {
    const result = run(["rename-agent", "--help"]);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /rename-agent --env-file hivemem.env --from old-subject --to new-subject --dry-run/);
  });

  it("needs both IDs, one mode and Qdrant persistence", () => {
    assert.match(run(["rename-agent", "--from", OLD]).stderr, /needs --from <id> and --to <id>/);
    assert.match(run(["rename-agent", "--from", OLD, "--to", NEW, "--dry-run", "--verify"]).stderr, /choose one of --dry-run and --verify/);
    assert.match(run(["rename-agent", "--from", OLD, "--to", NEW, "--bogus"]).stderr, /unknown rename-agent argument --bogus/);
    const memory = run(["rename-agent", "--from", OLD, "--to", NEW], { HIVEMEM_TS_PERSISTENCE: "memory" });
    assert.equal(memory.status, 1);
    assert.match(memory.stderr, /works on Qdrant persistence/);
  });
});
