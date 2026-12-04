import { createHash } from "node:crypto";
import type { HiveMemSnapshot, PersistedAgentRecord } from "./persistence.js";
import type { JsonObject, JsonValue } from "./types.js";

/**
 * Moves everything one agent ID owns to another ID: the operator side of renaming a
 * token subject (for example `hive-router` to `emberpath`). HiveMem keys ownership on the
 * subject with no admin bypass, so a renamed principal must take its data with it.
 *
 * The functions here are pure: they read a loaded snapshot and return a new one. The CLI
 * (`hivemem-server rename-agent`) loads the snapshot, saves the result through the normal
 * journaled Qdrant save (which moves private memories to the new owner's collections and
 * keeps their vectors) and verifies the outcome by loading it again.
 *
 * What moves: memory ownership and endorsements, sessions, episodes and their messages,
 * conclusions, queue jobs (with their work-unit and scheduler keys), webhooks and their
 * deliveries, workspace ownership, membership and per-agent overrides, the agent record
 * with its credential state, and the operation receipts that bind replays to an owner
 * (queue operations, credential operations, consolidation runs, multimodal references).
 * Audit records keep the ID that acted at the time; a new `agent.rename` audit record joins them.
 *
 * The old ID keeps a disabled agent record (a tombstone, `metadata.renamed_to`), so a
 * stale credential for it is refused instead of silently starting a new, empty owner.
 *
 * A target that already has an agent record is a live identity of its own, and the rename is
 * then a merge: the target keeps its record (name, description, active flag and credential
 * state), because the credentials in use for it were issued against that state. The source's
 * data joins it, the source's own credential state ends with the tombstone, and the credential
 * operations recorded for the source stay with the tombstone (see applyAgentRename).
 *
 * Records that move can change workspace on the way (`moveWorkspaces`), for an identity whose
 * credentials are restricted to another workspace than the one its old data lives in.
 */

export const AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u;

export type AgentRenameArea =
  | "memories"
  | "endorsements"
  | "sessions"
  | "episodes"
  | "messages"
  | "conclusions"
  | "queueJobs"
  | "webhooks"
  | "webhookDeliveries"
  | "workspaces"
  | "agents"
  | "operations";

export type AgentRenameCounts = Record<AgentRenameArea, number>;

export interface AgentRenamePlan {
  from: string;
  to: string;
  /** Records that name the source and would change. */
  source: AgentRenameCounts;
  /** Records the target already owns. */
  target: AgentRenameCounts;
  /** The source's agent record is the tombstone of an earlier rename to this target. */
  tombstoned: boolean;
  /** The target's agent record exists (with or without owned data). */
  targetAgentExists: boolean;
  /** The target's agent record is disabled. */
  targetAgentDisabled: boolean;
  /** Nothing names the source any more, except its tombstone and audit history. */
  done: boolean;
  /** The target owns data or is disabled, so a merge needs explicit approval. */
  conflict: boolean;
  /** The target has an agent record, which the rename keeps: its name and credential state stay. */
  targetRecordKept: boolean;
  /** The target record's credential state, when it has a record. */
  targetCredential: AgentCredentialState | null;
  /** Credential operations recorded for the source that stay with its tombstone in a merge. */
  credentialOperationsKept: number;
  /** Per workspace, what the source and the target own now, and what the target owns afterwards. */
  workspaces: { source: WorkspaceCounts; target: WorkspaceCounts; after: WorkspaceCounts };
  /** The requested workspace moves, with what each moves and what stays behind. */
  workspaceMoves: WorkspaceMovePlan[];
  /** Why the requested workspace moves cannot be applied; nothing is written while this is not empty. */
  problems: string[];
  warnings: string[];
}

/** The credential state an agent record carries in its metadata. */
export interface AgentCredentialState {
  display_name: string;
  active: boolean;
  token_generation: number;
  /** The credential deadline (ISO 8601), when one was issued through the actor-credential route. */
  deadline: string | null;
  scopes: string[] | null;
}

/** The record kinds that carry a workspace and move with their owner. */
export type WorkspaceArea = "memories" | "sessions" | "episodes" | "messages" | "conclusions";
export type WorkspaceCounts = Record<string, Record<WorkspaceArea, number>>;

export interface WorkspaceMovePlan {
  from: string;
  to: string;
  /** Records of the source in `from` that change to `to`. */
  moved: Record<WorkspaceArea, number>;
  /** Records of the source in `from` that keep their workspace: jobs and webhooks are bound to it. */
  staying: { queueJobs: number; webhooks: number; webhookDeliveries: number };
}

export interface AgentRenameOptions {
  /** Workspace changes (`from` workspace ID to `to` workspace ID) for the records that move in this rename. */
  moveWorkspaces?: ReadonlyMap<string, string>;
}

const WORKSPACE_AREAS: readonly WorkspaceArea[] = ["memories", "sessions", "episodes", "messages", "conclusions"];
const WORKSPACE_ID_PATTERN = /^[a-z0-9_-]{1,100}$/u;

/** Parses repeated `--move-workspace FROM:TO` values. Each source workspace is named once. */
export function parseWorkspaceMoves(values: readonly string[]): Map<string, string> {
  const moves = new Map<string, string>();
  for (const value of values) {
    const parts = value.split(":");
    const [from, to] = parts;
    if (parts.length !== 2 || !from || !to || !WORKSPACE_ID_PATTERN.test(from) || !WORKSPACE_ID_PATTERN.test(to)) throw new Error(`--move-workspace takes FROM:TO with two workspace IDs (lowercase letters, digits, '_' or '-'), not ${JSON.stringify(value)}`);
    if (from === to) throw new Error(`--move-workspace ${value} names the same workspace twice`);
    if (moves.has(from)) throw new Error(`--move-workspace names ${from} more than once`);
    moves.set(from, to);
  }
  // A workspace that receives records cannot give its own away in the same run: one hop only.
  for (const to of moves.values()) if (moves.has(to)) throw new Error(`--move-workspace both moves records into ${to} and out of it; use one move per run`);
  return moves;
}

const AREAS: readonly AgentRenameArea[] = ["memories", "endorsements", "sessions", "episodes", "messages", "conclusions", "queueJobs", "webhooks", "webhookDeliveries", "workspaces", "agents", "operations"];

function zeroCounts(): AgentRenameCounts {
  return Object.fromEntries(AREAS.map((area) => [area, 0])) as AgentRenameCounts;
}

/** Operation kinds whose owner field controls who may read or replay them. */
const OWNED_OPERATION_KINDS = new Set(["queue-operation", "consolidation-run", "multimodal-reference"]);

/** The receipt key HiveMem stores a queue operation under (InMemoryHiveMemStore.operationReceiptKey). */
export function queueOperationReceiptKey(owner: string, workspace: string, task: string, id: string): string {
  return "queue-operation:" + createHash("sha256").update(canonicalJson([owner, workspace, task, id])).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value !== null && typeof value === "object") return "{" + Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => JSON.stringify(key) + ":" + canonicalJson(entry)).join(",") + "}";
  return JSON.stringify(value) ?? "null";
}

function isObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTombstoneFor(agent: PersistedAgentRecord | undefined, to: string): boolean {
  return agent !== undefined && agent.active === false && isObject(agent.metadata) && agent.metadata.renamed_to === to;
}

/** Replaces `from` by `to` in the listed string fields of a record. Returns the record and whether it changed. */
function swap<T extends object>(record: T, fields: readonly string[], from: string, to: string): [T, boolean] {
  let changed = false;
  const next = { ...record } as Record<string, unknown>;
  for (const field of fields) {
    if (next[field] === from) { next[field] = to; changed = true; }
  }
  return [next as T, changed];
}

function swapList(values: readonly string[], from: string, to: string): [string[], boolean] {
  if (!values.includes(from)) return [[...values], false];
  const next: string[] = [];
  for (const value of values) {
    const mapped = value === from ? to : value;
    if (!next.includes(mapped)) next.push(mapped);
  }
  return [next, true];
}

function swapPrefix(value: string, prefixes: readonly string[], from: string, to: string): string {
  for (const prefix of prefixes) if (value.startsWith(prefix + from + ":")) return prefix + to + ":" + value.slice(prefix.length + from.length + 1);
  return value;
}

function owns(snapshot: HiveMemSnapshot, id: string, asCredentialSubject = true): AgentRenameCounts {
  const counts = zeroCounts();
  counts.memories = snapshot.memories.filter((memory) => memory.agent_id === id).length;
  counts.endorsements = snapshot.memories.filter((memory) => (memory.endorsed_by ?? []).includes(id) || (memory.opposed_by ?? []).includes(id)).length;
  counts.sessions = snapshot.sessions.filter((session) => session.owner_agent_id === id).length;
  counts.episodes = snapshot.episodes.filter((episode) => episode.owner_agent_id === id || episode.peer_id === id).length;
  counts.messages = snapshot.messages.filter((message) => message.owner_agent_id === id || message.speaker_id === id).length;
  counts.conclusions = snapshot.conclusions.filter((conclusion) => conclusion.owner_agent_id === id || conclusion.observer_peer_id === id || conclusion.observed_peer_id === id).length;
  counts.queueJobs = snapshot.queueJobs.filter((job) => job.owner_agent_id === id || job.peer_id === id || job.observer_peer_id === id || job.observed_peer_id === id).length;
  counts.webhooks = snapshot.webhooks.filter((endpoint) => endpoint.owner_agent_id === id).length;
  counts.webhookDeliveries = snapshot.webhookDeliveries.filter((delivery) => delivery.owner_agent_id === id).length;
  counts.workspaces = snapshot.workspaces.filter((workspace) => workspace.owner_agent_id === id || (workspace.members ?? []).some((member) => member.agent_id === id || member.added_by === id) || Object.hasOwn(workspace.policy?.agent_overrides ?? {}, id)).length;
  counts.agents = snapshot.agents.filter((agent) => agent.agent_id === id).length;
  counts.operations = (snapshot.operations ?? []).filter((operation) => ownedOperation(operation, id, asCredentialSubject) || schedulerCursorOf(operation, id)).length;
  return counts;
}

function zeroWorkspaceAreas(): Record<WorkspaceArea, number> {
  return { memories: 0, sessions: 0, episodes: 0, messages: 0, conclusions: 0 };
}

/** What `id` owns per workspace, of the record kinds that carry a workspace. */
function workspaceCounts(snapshot: HiveMemSnapshot, id: string): WorkspaceCounts {
  const counts: WorkspaceCounts = {};
  const add = (workspace: string, area: WorkspaceArea) => { (counts[workspace] ??= zeroWorkspaceAreas())[area] += 1; };
  for (const memory of snapshot.memories) if (memory.agent_id === id) add(memory.workspace_id, "memories");
  for (const session of snapshot.sessions) if (session.owner_agent_id === id) add(session.workspace_id, "sessions");
  for (const episode of snapshot.episodes) if (episode.owner_agent_id === id) add(episode.workspace_id, "episodes");
  for (const message of snapshot.messages) if (message.owner_agent_id === id) add(message.workspace_id, "messages");
  for (const conclusion of snapshot.conclusions) if (conclusion.owner_agent_id === id) add(conclusion.workspace_id, "conclusions");
  return counts;
}

function credentialState(agent: PersistedAgentRecord): AgentCredentialState {
  const metadata = isObject(agent.metadata) ? agent.metadata : {};
  const deadline = metadata.actor_credential_deadline;
  const scopes = metadata.actor_credential_scopes;
  return {
    display_name: agent.display_name,
    active: agent.active !== false,
    token_generation: typeof metadata.token_generation === "number" ? metadata.token_generation : 0,
    deadline: typeof deadline === "number" && Number.isFinite(deadline) ? new Date(deadline).toISOString() : null,
    scopes: Array.isArray(scopes) ? scopes.map(String) : null,
  };
}

/**
 * The workspace moves as planned, and why they cannot be applied. A destination must be the
 * default workspace or a workspace with a live record, and when it has a record the target must
 * belong to it after the rename: as its owner or as a member in any role, counting a membership
 * the source brings along. (Whether a credential of the target is restricted to other
 * workspaces is a property of that credential and cannot be seen here.)
 */
function planWorkspaceMoves(snapshot: HiveMemSnapshot, from: string, to: string, moves: ReadonlyMap<string, string>, sourceCounts: WorkspaceCounts): { plans: WorkspaceMovePlan[]; problems: string[]; warnings: string[] } {
  const plans: WorkspaceMovePlan[] = [], problems: string[] = [], warnings: string[] = [];
  for (const [source, destination] of moves) {
    const moved = { ...(sourceCounts[source] ?? zeroWorkspaceAreas()) };
    const staying = {
      queueJobs: snapshot.queueJobs.filter((job) => job.owner_agent_id === from && job.workspace_id === source).length,
      webhooks: snapshot.webhooks.filter((endpoint) => endpoint.owner_agent_id === from && endpoint.workspace_id === source).length,
      webhookDeliveries: snapshot.webhookDeliveries.filter((delivery) => delivery.owner_agent_id === from && delivery.workspace_id === source).length,
    };
    plans.push({ from: source, to: destination, moved, staying });
    if (WORKSPACE_AREAS.every((area) => moved[area] === 0)) warnings.push(`${from} owns nothing in workspace ${source}; --move-workspace ${source}:${destination} moves nothing`);
    if (staying.queueJobs + staying.webhooks + staying.webhookDeliveries > 0) warnings.push(`${staying.queueJobs} queue job(s), ${staying.webhooks} webhook(s) and ${staying.webhookDeliveries} delivery record(s) of ${from} stay in workspace ${source}: they are bound to it`);
    const workspace = snapshot.workspaces.find((entry) => entry.workspace_id === destination);
    if (!workspace || workspace.deleted_at) {
      if (destination !== "default") problems.push(workspace ? `workspace ${destination} is archived` : `workspace ${destination} does not exist; create it first`);
      continue;
    }
    const belongs = (id: string) => workspace.owner_agent_id === id || (workspace.members ?? []).some((member) => member.agent_id === id);
    if (!belongs(to) && !belongs(from)) { problems.push(`${to} is not a member of workspace ${destination}; add it as a member first, or its moved records would be out of its reach`); continue; }
    const roles = (workspace.members ?? []).filter((member) => member.agent_id === to || member.agent_id === from).map((member) => member.role);
    if (workspace.owner_agent_id !== to && workspace.owner_agent_id !== from && roles.length > 0 && roles.every((role) => role === "viewer")) warnings.push(`${to} is only a viewer in workspace ${destination}: it can read the moved records there but not change them`);
  }
  // A moved record that points at a session staying behind keeps the reference across workspaces.
  if (moves.size) {
    const sessionWorkspace = new Map(snapshot.sessions.map((session) => [session.session_id, { owner: session.owner_agent_id, workspace: session.workspace_id }] as const));
    let dangling = 0;
    const check = (owner: string, workspace: string, sessionId: string | null | undefined) => {
      if (owner !== from || !moves.has(workspace) || !sessionId) return;
      const session = sessionWorkspace.get(sessionId);
      if (session && session.owner !== from && session.workspace === workspace) dangling += 1;
    };
    for (const memory of snapshot.memories) check(memory.agent_id, memory.workspace_id, memory.session_id);
    for (const episode of snapshot.episodes) check(episode.owner_agent_id, episode.workspace_id, episode.session_id);
    for (const conclusion of snapshot.conclusions) check(conclusion.owner_agent_id, conclusion.workspace_id, conclusion.session_id);
    if (dangling > 0) warnings.push(`${dangling} moved record(s) belong to a session of another agent that stays in its workspace; they keep the session reference`);
  }
  return { plans, problems, warnings };
}

/**
 * Whether an operation receipt belongs to `id`. `asCredentialSubject` says whether a credential
 * operation that was run FOR the agent (`agent_id`) counts, or only those it ran or was assigned
 * as an operator; see applyAgentRename for when the former stay where they are.
 */
function ownedOperation(operation: JsonObject, id: string, asCredentialSubject = true): boolean {
  if (typeof operation.kind !== "string") return false;
  if (OWNED_OPERATION_KINDS.has(operation.kind)) return operation.actor === id;
  // An assignment also names its operator (`<issuer>:<local id>`), which follows a renamed operator.
  if (operation.kind === "actor-credential") return (asCredentialSubject && operation.agent_id === id) || (typeof operation.owner === "string" && operation.owner.endsWith(":" + id)) || (typeof operation.operator === "string" && operation.operator.endsWith(":" + id));
  return false;
}

function isCredentialOperationFor(operation: JsonObject, id: string): boolean {
  return operation.kind === "actor-credential" && operation.agent_id === id;
}

function schedulerCursorOf(operation: JsonObject, id: string): boolean {
  return operation.kind === "scheduler-cursor" && typeof operation.id === "string" && operation.id.startsWith("scheduler:" + id + ":");
}

function total(counts: AgentRenameCounts, exclude: readonly AgentRenameArea[] = []): number {
  return AREAS.filter((area) => !exclude.includes(area)).reduce((sum, area) => sum + counts[area], 0);
}

export function assertRenameIds(from: string, to: string): void {
  for (const [name, id] of [["--from", from], ["--to", to]] as const) {
    if (!AGENT_ID_PATTERN.test(id)) throw new Error(`${name} must be an agent ID: 1-128 letters, digits, '.', '_', ':', '@' or '-', starting with a letter or digit`);
  }
  if (from === to) throw new Error("--from and --to must differ");
  if (from === "shared" || to === "shared") throw new Error("'shared' is reserved for shared memory collections");
}

export function planAgentRename(snapshot: HiveMemSnapshot, from: string, to: string, options: AgentRenameOptions = {}): AgentRenamePlan {
  assertRenameIds(from, to);
  const sourceAgent = snapshot.agents.find((agent) => agent.agent_id === from);
  const targetAgent = snapshot.agents.find((agent) => agent.agent_id === to);
  const tombstoned = isTombstoneFor(sourceAgent, to);
  // Credential operations recorded for the source move only with the whole identity, to a target
  // that has no record yet. Next to an existing target they stay with the tombstone and are not
  // pending work (see applyAgentRename).
  const credentialOperationsMove = targetAgent === undefined && !tombstoned;
  const source = owns(snapshot, from, credentialOperationsMove);
  if (tombstoned) source.agents = 0;
  const target = owns(snapshot, to);
  const targetAgentDisabled = targetAgent !== undefined && targetAgent.active === false;
  const done = total(source) === 0;
  // An agent record alone is not data: a token for the target may have created it.
  const conflict = !done && (total(target, ["agents"]) > 0 || targetAgentDisabled);
  const moves = options.moveWorkspaces ?? new Map<string, string>();
  const sourceWorkspaces = workspaceCounts(snapshot, from);
  const targetWorkspaces = workspaceCounts(snapshot, to);
  const after: WorkspaceCounts = structuredClone(targetWorkspaces);
  for (const [workspace, counts] of Object.entries(sourceWorkspaces)) {
    const into = (after[moves.get(workspace) ?? workspace] ??= zeroWorkspaceAreas());
    for (const area of WORKSPACE_AREAS) into[area] += counts[area];
  }
  const { plans, problems, warnings } = planWorkspaceMoves(snapshot, from, to, moves, sourceWorkspaces);
  if (done && moves.size) warnings.push(`no record of ${from} is left to move, so --move-workspace changes nothing; records already owned by ${to} are never moved between workspaces`);
  const targetRecordKept = targetAgent !== undefined && !done;
  if (targetRecordKept && targetAgentDisabled) warnings.push(`${to} is disabled and stays disabled: the merged records cannot be used until an administrator enables it`);
  return {
    from, to, source, target, tombstoned, targetAgentExists: targetAgent !== undefined, targetAgentDisabled, done, conflict,
    targetRecordKept,
    targetCredential: targetAgent ? credentialState(targetAgent) : null,
    credentialOperationsKept: credentialOperationsMove ? 0 : (snapshot.operations ?? []).filter((operation) => isCredentialOperationFor(operation, from)).length,
    workspaces: { source: sourceWorkspaces, target: targetWorkspaces, after },
    workspaceMoves: plans,
    problems: done ? [] : problems,
    warnings,
  };
}

/** The stored `memory_counts` of an agent record, as the store counts them: live memories per scope and type. */
function memoryCounts(memories: HiveMemSnapshot["memories"], id: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const memory of memories) {
    if (memory.agent_id !== id || memory.deleted_at) continue;
    const key = memory.scope + "_" + memory.type;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

function renameJob<T extends { owner_agent_id: string; peer_id: string | null; observer_peer_id: string | null; observed_peer_id: string | null; work_unit_key: string; idempotency_key: string }>(job: T, from: string, to: string): [T, boolean] {
  let [next, changed] = swap(job, ["owner_agent_id", "peer_id", "observer_peer_id", "observed_peer_id"], from, to);
  if (changed) {
    const work = swapPrefix(next.work_unit_key, [""], from, to);
    const idempotency = swapPrefix(next.idempotency_key, ["scheduled:", "consolidation:"], from, to);
    next = { ...next, work_unit_key: work, idempotency_key: idempotency };
  }
  return [next, changed];
}

/**
 * The snapshot with every record of `from` owned by `to`. `now` stamps the tombstone and
 * the rename record. Call only after planAgentRename reports no unapproved conflict and no
 * problem with the requested workspace moves.
 */
export function applyAgentRename(snapshot: HiveMemSnapshot, from: string, to: string, now: string, options: AgentRenameOptions = {}): { snapshot: HiveMemSnapshot; changed: AgentRenameCounts; workspaceMoved: Record<WorkspaceArea, number> } {
  assertRenameIds(from, to);
  const changed = zeroCounts();
  const count = (area: AgentRenameArea, did: boolean) => { if (did) changed[area] += 1; };
  const moves = options.moveWorkspaces ?? new Map<string, string>();
  const workspaceMoved = zeroWorkspaceAreas();
  // Only a record the source owns changes workspace, and only as it moves to the target: what
  // the target already owned, and what merely mentions the source, keeps its workspace.
  const rehome = <T extends { workspace_id: string }>(record: T, owner: string, area: WorkspaceArea): T => {
    const destination = owner === from ? moves.get(record.workspace_id) : undefined;
    if (destination === undefined) return record;
    workspaceMoved[area] += 1;
    return { ...record, workspace_id: destination };
  };

  const memories = snapshot.memories.map((memory) => {
    let [next, did] = swap(rehome(memory, memory.agent_id, "memories"), ["agent_id"], from, to);
    count("memories", did);
    const [endorsed, endorsedChanged] = swapList(next.endorsed_by ?? [], from, to);
    const [opposed, opposedChanged] = swapList(next.opposed_by ?? [], from, to);
    if (endorsedChanged || opposedChanged) {
      next = { ...next, endorsed_by: endorsed, opposed_by: opposed };
      count("endorsements", true);
    }
    // Confidence history names who set each value; it follows the rename like the owner does.
    if ((next.confidence_provenance ?? []).some((entry) => entry.actor_agent_id === from)) {
      next = { ...next, confidence_provenance: next.confidence_provenance.map((entry) => entry.actor_agent_id === from ? { ...entry, actor_agent_id: to } : entry) };
    }
    return next;
  });
  const sessions = snapshot.sessions.map((session) => { const [next, did] = swap(rehome(session, session.owner_agent_id, "sessions"), ["owner_agent_id"], from, to); count("sessions", did); return next; });
  const episodes = snapshot.episodes.map((episode) => { const [next, did] = swap(rehome(episode, episode.owner_agent_id, "episodes"), ["owner_agent_id", "peer_id"], from, to); count("episodes", did); return next; });
  const messages = snapshot.messages.map((message) => { const [next, did] = swap(rehome(message, message.owner_agent_id, "messages"), ["owner_agent_id", "speaker_id"], from, to); count("messages", did); return next; });
  const conclusions = snapshot.conclusions.map((conclusion) => { const [next, did] = swap(rehome(conclusion, conclusion.owner_agent_id, "conclusions"), ["owner_agent_id", "observer_peer_id", "observed_peer_id"], from, to); count("conclusions", did); return next; });
  const queueJobs = snapshot.queueJobs.map((job) => { const [next, did] = renameJob(job, from, to); count("queueJobs", did); return next; });
  const webhooks = snapshot.webhooks.map((endpoint) => { const [next, did] = swap(endpoint, ["owner_agent_id"], from, to); count("webhooks", did); return next; });
  const webhookDeliveries = snapshot.webhookDeliveries.map((delivery) => { const [next, did] = swap(delivery, ["owner_agent_id"], from, to); count("webhookDeliveries", did); return next; });
  const workspaces = snapshot.workspaces.map((workspace) => {
    let [next, did] = swap(workspace, ["owner_agent_id"], from, to);
    const members = (next.members ?? []).map((member) => {
      const [renamed, memberChanged] = swap(member, ["agent_id", "added_by"], from, to);
      if (memberChanged) did = true;
      return renamed;
    });
    // One membership per agent: when both IDs were members, the higher role and every scope survive.
    const rank = { viewer: 0, member: 1, admin: 2, owner: 3 } as const;
    const merged: typeof members = [];
    for (const member of members) {
      const existing = merged.find((entry) => entry.agent_id === member.agent_id);
      if (!existing) { merged.push(member); continue; }
      did = true;
      const best = rank[member.role] > rank[existing.role] ? member : existing;
      merged[merged.indexOf(existing)] = { ...best, scopes: [...new Set([...existing.scopes, ...member.scopes])] };
    }
    const overrides = next.policy?.agent_overrides ?? {};
    let policy = next.policy;
    if (Object.hasOwn(overrides, from)) {
      const { [from]: moved, ...rest } = overrides;
      policy = { ...next.policy, agent_overrides: { ...rest, [to]: { ...(moved ?? {}), ...(rest[to] ?? {}) } } };
      did = true;
    }
    next = { ...next, members: merged, ...(policy ? { policy } : {}) };
    count("workspaces", did);
    return next;
  });

  // The agent record carries the identity's credential state (generation, renewal grace,
  // credential deadline and scopes, disabled flag). To a target without a record it moves as a
  // whole. A target that has a record is a live identity: the credentials in use for it carry
  // ITS generation and were issued within ITS deadline and scopes, and its operator renews it
  // against them, so its record stays as it is and only notes the merge. The source's own
  // credential state ends with the tombstone.
  const source = snapshot.agents.find((agent) => agent.agent_id === from);
  const target = snapshot.agents.find((agent) => agent.agent_id === to);
  const sourceIsTombstone = isTombstoneFor(source, to);
  let agents = snapshot.agents;
  if (source && !sourceIsTombstone) {
    changed.agents = 1;
    const mergedFrom = target && isObject(target.metadata) && Array.isArray(target.metadata.merged_from) ? target.metadata.merged_from.map(String).filter((id) => id !== from) : [];
    const moved: PersistedAgentRecord = target
      ? { ...target, updated_at: now, memory_counts: memoryCounts(memories, to), metadata: { ...target.metadata, merged_from: [...mergedFrom, from], merged_at: now } }
      : {
        ...source,
        agent_id: to,
        display_name: source.display_name === from ? to : source.display_name,
        updated_at: now,
        metadata: { ...source.metadata, renamed_from: from, renamed_at: now },
      };
    const generation = typeof source.metadata?.token_generation === "number" ? source.metadata.token_generation : 0;
    // Disabling bumps the generation, as HiveMem's own disable does, so no token of the old ID outlives it.
    const tombstone: PersistedAgentRecord = {
      agent_id: from,
      display_name: from,
      description: target ? `Merged into ${to}` : `Renamed to ${to}`,
      created_at: source.created_at,
      updated_at: now,
      active: false,
      memory_counts: {},
      metadata: { token_generation: generation + 1, renamed_to: to, renamed_at: now },
    };
    agents = [...snapshot.agents.filter((agent) => agent.agent_id !== from && agent.agent_id !== to), moved, tombstone];
  }

  // Credential operations (enroll, rotate, renew, disable, assign) recorded FOR the source are
  // what makes their operators "of record" for it: an operator may rotate, renew and disable an
  // agent it has such a record for. Re-pointing them at a target that already exists would hand
  // the source's operators that authority over the target, which nobody granted. So they follow
  // only when the identity moves as a whole (no target record yet); otherwise they stay with the
  // tombstone, where they grant nothing that matters: the tombstone is disabled, cannot be
  // rotated or renewed, and its replayed receipts carry tokens of a generation that is over.
  // The operations the source RAN or was ASSIGNED as an operator (`owner`, `operator`) follow
  // it in both cases: the target is the same principal under its new ID.
  const credentialOperationsMove = target === undefined && !sourceIsTombstone;
  const operations: JsonObject[] = [];
  for (const operation of snapshot.operations ?? []) {
    let next = operation;
    let did = false;
    if (ownedOperation(operation, from, credentialOperationsMove)) {
      did = true;
      if (operation.kind === "actor-credential") {
        next = { ...next, ...(credentialOperationsMove && operation.agent_id === from ? { agent_id: to } : {}), ...(typeof operation.owner === "string" && operation.owner.endsWith(":" + from) ? { owner: operation.owner.slice(0, -from.length) + to } : {}),
          ...(typeof operation.operator === "string" && operation.operator.endsWith(":" + from) ? { operator: operation.operator.slice(0, -from.length) + to } : {}) };
      } else {
        next = { ...next, actor: to };
      }
      if (operation.kind === "queue-operation" && typeof operation.workspace_id === "string" && typeof operation.task_type === "string" && typeof operation.operation_id === "string") {
        const id = queueOperationReceiptKey(to, operation.workspace_id, operation.task_type, operation.operation_id);
        next = { ...next, id };
        if (isObject(operation.job)) next = { ...next, job: renameJob(operation.job as never, from, to)[0] as unknown as JsonObject };
      }
    } else if (schedulerCursorOf(operation, from)) {
      did = true;
      next = { ...next, id: "scheduler:" + to + ":" + String(operation.id).slice(("scheduler:" + from + ":").length) };
    }
    count("operations", did);
    operations.push(next);
  }
  // Rekeyed receipts replace any record already stored under their new ID.
  const byId = new Map<string, JsonObject>();
  for (const operation of operations) byId.set(String(operation.id), operation);
  const counts = { ...changed };
  // An audit record (kind agent.rename, exported as a system action on the new ID).
  const record: JsonObject = { id: `agent-rename:${from}:${to}`, kind: "agent.rename", agent_id: to, renamed_from: from, created_at: now, counts: counts as unknown as JsonObject,
    ...(target && changed.agents ? { merged: true } : {}),
    ...(moves.size ? { workspace_moves: Object.fromEntries(moves), workspace_moved: workspaceMoved as unknown as JsonObject } : {}) };
  // A rerun that changes nothing keeps the record of the run that did the work.
  if (total(changed) > 0 || !byId.has(String(record.id))) byId.set(String(record.id), record);

  return {
    snapshot: { ...snapshot, memories, sessions, episodes, messages, conclusions, queueJobs, webhooks, webhookDeliveries, workspaces, agents, operations: [...byId.values()] },
    changed,
    workspaceMoved,
  };
}
