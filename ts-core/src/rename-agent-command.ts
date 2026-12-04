import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { applyAgentRename, assertRenameIds, planAgentRename, type AgentRenameCounts, type AgentRenameOptions, type AgentRenamePlan, type WorkspaceCounts } from "./agent-rename.js";
import { privateCollectionNames } from "./collection-names.js";
import { probeQdrant, redactUrl, resolveConfig } from "./config.js";
import { QdrantHiveMemPersistence, type HiveMemSnapshot } from "./persistence.js";
import { acquireWriterLock } from "./writer-lock.js";

/**
 * `hivemem-server rename-agent --from OLD --to NEW`: re-owns everything an agent ID owns.
 *
 *   (default)   apply: needs the writer lock (HiveMem stopped), finishes any interrupted
 *               write first, saves through the journaled Qdrant save, drops the old ID's
 *               emptied private collections, updates semantic shadow collections, verifies
 *   --dry-run   read-only plan with counts; safe while HiveMem runs
 *   --verify    read-only check: exit 0 when nothing names OLD any more, 2 while a rename
 *               is pending; safe while HiveMem runs
 *
 * A target that already has an agent record keeps it (a merge): its name, active flag and
 * credential state stay, so the credentials in use for it keep working. `--move-workspace
 * FROM:TO` changes the workspace of the records that move, in the same journaled write.
 *
 * Exit codes: 0 done, 1 error or a workspace move that cannot be applied (nothing was
 * written), 2 pending (--verify), 3 the target already owns data and
 * --allow-existing-target was not given (nothing was written).
 */

export type RenameAgentMode = "apply" | "dry-run" | "verify";

export interface RenameAgentOptions {
  from: string;
  to: string;
  mode: RenameAgentMode;
  allowExistingTarget: boolean;
  json: boolean;
  /** `--move-workspace FROM:TO`: workspace changes for the records that move. */
  moveWorkspaces?: ReadonlyMap<string, string>;
}

export class RenameAgentError extends Error {
  constructor(message: string, readonly exitCode = 1) { super(message); }
}

const SHADOW_PREFIX = "hivemem_shadow_";

interface CollectionState { name: string; points: number }

interface Report {
  command: "rename-agent";
  mode: RenameAgentMode;
  from: string;
  to: string;
  status: "nothing-to-do" | "already-renamed" | "pending" | "conflict" | "refused" | "renamed" | "would-rename";
  plan: Omit<AgentRenamePlan, "from" | "to">;
  sourceCollections: CollectionState[];
  targetCollections: CollectionState[];
  shadowPayloadsUpdated?: Record<string, number>;
  shadowWorkspacesUpdated?: Record<string, number>;
  verified?: boolean;
  warnings: string[];
}

async function collectionStates(persistence: QdrantHiveMemPersistence, names: readonly string[], existing: ReadonlySet<string>): Promise<CollectionState[]> {
  const states: CollectionState[] = [];
  for (const name of names) if (existing.has(name)) states.push({ name, points: await persistence.pointCount(name) });
  return states;
}

function summary(counts: AgentRenameCounts): string {
  const parts = Object.entries(counts).filter(([, value]) => value > 0).map(([area, value]) => `${area} ${value}`);
  return parts.length ? parts.join(", ") : "none";
}

function privateMemoryCount(snapshot: HiveMemSnapshot, agentId: string): number {
  return snapshot.memories.filter((memory) => memory.agent_id === agentId && memory.scope === "private").length;
}

function workspaceSummary(counts: WorkspaceCounts): string {
  const parts = Object.entries(counts).sort(([left], [right]) => left.localeCompare(right))
    .map(([workspace, areas]) => [workspace, Object.entries(areas).filter(([, value]) => value > 0).map(([area, value]) => `${area} ${value}`).join(", ")] as const)
    .filter(([, areas]) => areas.length > 0).map(([workspace, areas]) => `${workspace} (${areas})`);
  return parts.length ? parts.join("; ") : "none";
}

/** The plan plus what Qdrant holds for both IDs. Leftover emptied collections keep a rename pending. */
async function inspect(persistence: QdrantHiveMemPersistence, snapshot: HiveMemSnapshot, from: string, to: string, options: AgentRenameOptions = {}) {
  const plan = planAgentRename(snapshot, from, to, options);
  const existing = new Set(await persistence.collectionNames());
  const sourceCollections = await collectionStates(persistence, privateCollectionNames(from), existing);
  const targetCollections = await collectionStates(persistence, privateCollectionNames(to), existing);
  const warnings: string[] = [...plan.warnings];
  // Points HiveMem cannot read (no content) never load, so they never move. They are kept.
  const unreadable = sourceCollections.reduce((sum, state) => sum + state.points, 0) - privateMemoryCount(snapshot, from);
  if (plan.done && unreadable > 0) warnings.push(`${unreadable} unreadable point(s) remain in ${sourceCollections.filter((state) => state.points > 0).map((state) => state.name).join(", ")}; they were kept`);
  const cleanupPending = sourceCollections.some((state) => state.points === 0);
  return { plan, existing, sourceCollections, targetCollections, warnings, cleanupPending };
}

function render(report: Report, json: boolean): void {
  if (json) { console.log(JSON.stringify(report, null, 2)); return; }
  const { plan } = report;
  console.log(`rename-agent ${report.from} -> ${report.to} (${report.mode}): ${report.status}`);
  console.log(`  records naming ${report.from}: ${summary(plan.source)}`);
  console.log(`  records ${report.to} already owns: ${summary(plan.target)}${plan.targetAgentExists ? " (agent record exists" + (plan.targetAgentDisabled ? ", disabled)" : ")") : ""}`);
  if (!plan.done) {
    const credential = plan.targetCredential;
    if (plan.targetRecordKept && credential) {
      console.log(`  target record kept: ${report.to} "${credential.display_name}" (generation ${credential.token_generation}, deadline ${credential.deadline ?? "none"}, scopes ${credential.scopes?.join(" ") ?? "none recorded"}, ${credential.active ? "active" : "disabled"}); its credentials keep working, and the credential state of ${report.from} ends with its disabled record`);
      if (plan.credentialOperationsKept > 0) console.log(`  credential operations recorded for ${report.from}: ${plan.credentialOperationsKept} stay with its disabled record, so its operators gain nothing over ${report.to}`);
    } else {
      console.log(`  agent record: moves to ${report.to} with its credential state`);
    }
    console.log(`  workspaces of ${report.from} now: ${workspaceSummary(plan.workspaces.source)}`);
    console.log(`  workspaces of ${report.to} now: ${workspaceSummary(plan.workspaces.target)}`);
    for (const move of plan.workspaceMoves) console.log(`  workspace move ${move.from} -> ${move.to}: ${Object.entries(move.moved).filter(([, value]) => value > 0).map(([area, value]) => `${area} ${value}`).join(", ") || "nothing"}`);
    console.log(`  workspaces of ${report.to} afterwards: ${workspaceSummary(plan.workspaces.after)}`);
  }
  for (const problem of plan.problems) console.log(`  problem: ${problem}`);
  if (report.sourceCollections.length) console.log(`  ${report.from} private collections: ${report.sourceCollections.map((state) => `${state.name} (${state.points})`).join(", ")}`);
  if (report.targetCollections.length) console.log(`  ${report.to} private collections: ${report.targetCollections.map((state) => `${state.name} (${state.points})`).join(", ")}`);
  if (report.shadowPayloadsUpdated && Object.keys(report.shadowPayloadsUpdated).length) console.log(`  semantic shadow points re-owned: ${Object.entries(report.shadowPayloadsUpdated).map(([name, count]) => `${name} ${count}`).join(", ")}`);
  if (report.shadowWorkspacesUpdated && Object.keys(report.shadowWorkspacesUpdated).length) console.log(`  semantic shadow points moved to their new workspace: ${Object.entries(report.shadowWorkspacesUpdated).map(([name, count]) => `${name} ${count}`).join(", ")}`);
  if (report.verified !== undefined) console.log(`  verified: ${report.verified ? "yes" : "no"}`);
  for (const warning of report.warnings) console.log(`  warning: ${warning}`);
}

function stripIds(plan: AgentRenamePlan): Report["plan"] {
  const { from: _from, to: _to, ...rest } = plan;
  return rest;
}

export async function runRenameAgent(options: RenameAgentOptions, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  assertRenameIds(options.from, options.to);
  const { from, to, mode } = options;
  const renameOptions: AgentRenameOptions = options.moveWorkspaces?.size ? { moveWorkspaces: options.moveWorkspaces } : {};
  const { config } = resolveConfig(env);
  if (config.persistence !== "qdrant") throw new RenameAgentError("rename-agent works on Qdrant persistence; HIVEMEM_TS_PERSISTENCE=memory keeps no data to rename");
  const probe = await probeQdrant(config.qdrantUrl, config.qdrantApiKey);
  if (!probe.ok) throw new RenameAgentError(probe.detail);
  const connection = { url: config.qdrantUrl, ...(config.qdrantApiKey ? { apiKey: config.qdrantApiKey } : {}) };
  const journalPath = join(config.storagePath, "pending-write.json");

  if (mode !== "apply") {
    // Read-only: no lock, and an interrupted write's journal is left for its owner to finish.
    const persistence = new QdrantHiveMemPersistence(connection);
    const snapshot = await loadSnapshot(persistence, config.qdrantUrl);
    const state = await inspect(persistence, snapshot, from, to, renameOptions);
    if (existsSync(journalPath)) state.warnings.push("an interrupted HiveMem write is journaled; it completes when HiveMem or rename-agent next starts");
    const pending = !state.plan.done || state.cleanupPending;
    const refused = mode === "dry-run" && state.plan.problems.length > 0;
    const status: Report["status"] = !pending ? (state.plan.tombstoned ? "already-renamed" : "nothing-to-do") : state.plan.conflict && !options.allowExistingTarget ? "conflict" : refused ? "refused" : mode === "dry-run" ? "would-rename" : "pending";
    render({ command: "rename-agent", mode, from, to, status, plan: stripIds(state.plan), sourceCollections: state.sourceCollections, targetCollections: state.targetCollections, warnings: state.warnings }, options.json);
    if (mode === "verify") return pending ? 2 : 0;
    return status === "conflict" ? 3 : status === "refused" ? 1 : 0;
  }

  try {
    mkdirSync(config.storagePath, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new RenameAgentError(`cannot create storage directory ${config.storagePath} (${(error as NodeJS.ErrnoException).code ?? "error"})`);
  }
  let release: () => void;
  try {
    release = await acquireWriterLock(join(config.storagePath, "writer.lock"));
  } catch (error) {
    throw new RenameAgentError(`${(error as Error).message}: stop HiveMem before renaming an agent (--dry-run and --verify are read-only and work while it runs)`);
  }
  try {
    // With the journal: an interrupted write (HiveMem's or an earlier rename's) completes first.
    const persistence = new QdrantHiveMemPersistence({ ...connection, journalPath });
    const snapshot = await loadSnapshot(persistence, config.qdrantUrl);
    const before = await inspect(persistence, snapshot, from, to, renameOptions);
    if (before.plan.conflict && !options.allowExistingTarget) {
      render({ command: "rename-agent", mode, from, to, status: "conflict", plan: stripIds(before.plan), sourceCollections: before.sourceCollections, targetCollections: before.targetCollections, warnings: [...before.warnings, `${to} already owns data${before.plan.targetAgentDisabled ? " or is disabled" : ""}; nothing was written. Merge both owners with --allow-existing-target`] }, options.json);
      return 3;
    }
    if (before.plan.problems.length) {
      render({ command: "rename-agent", mode, from, to, status: "refused", plan: stripIds(before.plan), sourceCollections: before.sourceCollections, targetCollections: before.targetCollections, warnings: [...before.warnings, "the workspace move cannot be applied; nothing was written"] }, options.json);
      return 1;
    }
    const warnings = [...before.warnings];
    if (!before.plan.done) {
      const { snapshot: renamed } = applyAgentRename(snapshot, from, to, new Date().toISOString(), renameOptions);
      await persistence.save(renamed);
    }
    // The save moved every readable private memory; the emptied collections go.
    for (const name of privateCollectionNames(from)) {
      if (!(await persistence.collectionNames()).includes(name)) continue;
      if (await persistence.pointCount(name) === 0) await persistence.deleteCollection(name);
    }
    const shadowPayloadsUpdated: Record<string, number> = {};
    const shadowWorkspacesUpdated: Record<string, number> = {};
    for (const name of (await persistence.collectionNames()).filter((collection) => collection.startsWith(SHADOW_PREFIX))) {
      // The workspace first, while the points still name the old owner: a rerun after an
      // interruption then finds exactly the points that are still to do.
      for (const [source, destination] of renameOptions.moveWorkspaces ?? []) {
        const moved = await persistence.replacePayloadValue(name, "workspace_id", source, destination, { agent_id: from });
        if (moved > 0) shadowWorkspacesUpdated[name] = (shadowWorkspacesUpdated[name] ?? 0) + moved;
      }
      const updated = await persistence.replacePayloadValue(name, "agent_id", from, to);
      if (updated > 0) shadowPayloadsUpdated[name] = updated;
    }

    // Verify from a fresh read of Qdrant, not from what was written.
    const reader = new QdrantHiveMemPersistence(connection);
    const afterSnapshot = await loadSnapshot(reader, config.qdrantUrl);
    const after = await inspect(reader, afterSnapshot, from, to);
    const problems: string[] = [];
    if (!after.plan.done) problems.push(`records still name ${from}: ${summary(after.plan.source)}`);
    if (after.cleanupPending) problems.push(`emptied collections of ${from} remain`);
    for (const area of ["memories", "sessions", "webhooks", "webhookDeliveries"] as const) {
      const expected = before.plan.target[area] + before.plan.source[area];
      if (after.plan.target[area] !== expected) problems.push(`${to} owns ${after.plan.target[area]} ${area}, expected ${expected}`);
    }
    if (!before.plan.done) {
      // A kept target record is byte-for-byte the identity its credentials were issued for.
      if (before.plan.targetRecordKept && JSON.stringify(after.plan.targetCredential) !== JSON.stringify(before.plan.targetCredential)) problems.push(`the credential state of ${to} changed`);
      const expected = before.plan.workspaces.after, actual = after.plan.workspaces.target;
      for (const workspace of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
        for (const area of ["memories", "sessions", "episodes", "messages", "conclusions"] as const) {
          const want = expected[workspace]?.[area] ?? 0, have = actual[workspace]?.[area] ?? 0;
          if (want !== have) problems.push(`${to} owns ${have} ${area} in workspace ${workspace}, expected ${want}`);
        }
      }
    }
    const stored = after.targetCollections.reduce((sum, state) => sum + state.points, 0);
    const loadedPrivate = privateMemoryCount(afterSnapshot, to);
    if (stored < loadedPrivate) problems.push(`${to} private collections hold ${stored} points for ${loadedPrivate} private memories`);
    for (const name of Object.keys(shadowPayloadsUpdated)) {
      const left = await reader.pointCount(name, { must: [{ key: "agent_id", match: { value: from } }] });
      if (left > 0) problems.push(`${left} shadow point(s) in ${name} still name ${from}`);
    }
    const report: Report = { command: "rename-agent", mode, from, to, status: before.plan.done ? (before.plan.tombstoned ? "already-renamed" : "nothing-to-do") : "renamed", plan: stripIds(before.plan), sourceCollections: after.sourceCollections, targetCollections: after.targetCollections, shadowPayloadsUpdated, shadowWorkspacesUpdated, verified: problems.length === 0, warnings: [...warnings, ...after.warnings.filter((warning) => !warnings.includes(warning)), ...problems] };
    render(report, options.json);
    if (problems.length) throw new RenameAgentError(`verification failed: ${problems.join("; ")}. The journaled write is complete; rerun rename-agent to retry the remaining steps`);
    return 0;
  } finally {
    release();
  }
}

async function loadSnapshot(persistence: QdrantHiveMemPersistence, url: string): Promise<HiveMemSnapshot> {
  try {
    return await persistence.load();
  } catch (error) {
    throw new RenameAgentError(`cannot load data from Qdrant at ${redactUrl(url)}: ${(error as Error).message}`);
  }
}
