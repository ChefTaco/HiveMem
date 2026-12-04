#!/usr/bin/env node
import { configureStartupWorker } from './worker-startup.js';
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { envSchema, packageVersion, PACKAGE_NAME, probeQdrant, redactUrl, resolveConfig, storageStatus, type ServerConfig } from "./config.js";
import { qdrantPersistenceFromEnv } from "./persistence.js";
import { issueToken, ISSUE_TOKEN_MAX_TTL_SECONDS, resolveIssueTokenRequest, signingSecretProblem } from "./issue-token.js";
import { initializeAccount } from "./initial-account.js";
import { createHiveMemHandler } from "./server.js";
import { InMemoryHiveMemStore } from "./store.js";
import { acquireWriterLock } from "./writer-lock.js";
import { memoryMigration } from './upgrade.js';
import { RenameAgentError, runRenameAgent, type RenameAgentOptions } from "./rename-agent-command.js";
import { parseWorkspaceMoves } from "./agent-rename.js";
import { captureCheck, delegate, extraArguments } from './release/runtime.js';

const BIN = "hivemem-server";

/** A failure the operator can fix; printed as a single line without a stack trace. */
class CliError extends Error {}

const USAGE = `Usage: ${BIN} [command] [options]

HiveMem shared memory server for agents (${PACKAGE_NAME}).

Commands:
  start        Start the server (default)
  check        Validate configuration and check that Qdrant is reachable; exits 0 or 1
  env-schema   Print the supported environment variables as JSON
  migrate      --plan [--json] inspects; otherwise back up and migrate (--backup-dir DIR)
  upgrade      Delegate a complete managed bundle upgrade to the Hive launcher
  rollback     Delegate managed code rollback or explicitly confirmed data restore
  issue-token  Sign an access token with HIVEMEM_JWT_SECRET and print only the token
  rename-agent Move everything an agent ID owns to another ID (see below)

Options:
  --env-file <path>  Load environment variables from a dotenv file before reading
                     configuration (repeatable; variables already set win)
  -h, --help         Show this help
  -v, --version      Print the version

issue-token options:
  --subject <id>     Agent or service identity (sub claim); required
  --role <role>      agent (default) or admin
  --scope <scopes>   Scopes, repeatable or space/comma separated. Defaults: admin:all
                     for admin, the standard agent scopes for agent. Agent tokens
                     cannot carry admin:* or * scopes.
  --ttl <duration>   Lifetime such as 3600, 90m, 12h or 30d (default and maximum 30d)

  Example (Emberpath's static memory proxy token, HIVE_ROUTER_MEMORY_PROXY_TOKEN):
    ${BIN} issue-token --env-file hivemem.env --subject emberpath --role admin

rename-agent options (when a service's token subject changes):
  --from <id>        The agent ID that owns the data now; required
  --to <id>          The agent ID that will own it; required
  --dry-run          Print what would move, with counts; read-only, safe while HiveMem runs
  --verify           Exit 0 when nothing names --from any more, 2 while a rename is
                     pending; read-only, safe while HiveMem runs
  --allow-existing-target
                     Merge into a --to that already owns data (refused otherwise, exit 3)
  --move-workspace <from>:<to>
                     Put the records of --from that are in workspace <from> into workspace
                     <to> as they move (memories, sessions, episodes, messages, conclusions);
                     repeat for more workspaces. <to> must be \`default\` or an existing
                     workspace that --to belongs to (exit 1 otherwise, nothing written)
  --json             Print the report as JSON

  Without --dry-run or --verify the rename runs: stop HiveMem first (it needs the writer
  lock). Memories, sessions, episodes, conclusions, queue jobs, webhooks, workspace
  membership and operation receipts move to --to; private memories move to --to's
  collections with their vectors. --from keeps a disabled record, so its old tokens are
  refused. The write is journaled: an interrupted run completes when rename-agent or
  HiveMem next starts. Rerunning is safe.

  The agent record with its credential state moves too when --to has no agent record yet.
  A --to that already has one is merged into: it keeps its record (name, active flag,
  token generation, credential deadline and scopes), so its credentials keep working, and
  the credential operations recorded for --from stay with the disabled --from record
  instead of giving its operators authority over --to. --dry-run prints which of the two
  applies, and what each ID owns per workspace before and after.

    ${BIN} rename-agent --env-file hivemem.env --from old-subject --to new-subject --dry-run
    ${BIN} rename-agent --env-file hivemem.env --from old-agent --to live-agent \\
      --allow-existing-target --move-workspace default:team-workspace --dry-run

Required: HIVEMEM_JWT_SECRET (generate one with \`openssl rand -hex 32\`).
Data is stored in Qdrant (HIVEMEM_QDRANT_URL, default http://127.0.0.1:6333); set
HIVEMEM_TS_PERSISTENCE=memory for a throwaway server whose data is lost on exit.
Run \`${BIN} env-schema\` for every supported variable.`;

type Command = "start" | "check" | "env-schema" | "issue-token";
const COMMANDS: readonly Command[] = ["start", "check", "env-schema", "issue-token"];
const TOKEN_OPTIONS = ["--subject", "--role", "--scope", "--ttl"] as const;
type TokenOption = (typeof TOKEN_OPTIONS)[number];

interface ParsedArgs {
  command: Command | "help" | "version";
  envFiles: string[];
  token: { subject?: string; role?: string; scopes: string[]; ttl?: string };
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const envFiles: string[] = [];
  const token: ParsedArgs["token"] = { scopes: [] };
  const tokenOptionsSeen: string[] = [];
  let command: Command | undefined;
  let flag: "help" | "version" | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    const equals = arg.indexOf("=");
    const optionName = arg.startsWith("--") && equals > 0 ? arg.slice(0, equals) : arg;
    if ((TOKEN_OPTIONS as readonly string[]).includes(optionName)) {
      const inline = equals > 0 && arg.startsWith("--") ? arg.slice(equals + 1) : undefined;
      const value = inline ?? argv[index + 1];
      if (value === undefined || value === "" || (inline === undefined && value.startsWith("--"))) throw new CliError(`${optionName} requires a value`);
      if (inline === undefined) index += 1;
      const option = optionName as TokenOption;
      tokenOptionsSeen.push(option);
      if (option === "--scope") token.scopes.push(value);
      else if (option === "--subject") token.subject = value;
      else if (option === "--role") token.role = value;
      else token.ttl = value;
    } else if (arg === "--env-file") {
      const path = argv[index + 1];
      if (!path || path.startsWith("-")) throw new CliError("--env-file requires a path");
      envFiles.push(path);
      index += 1;
    } else if (arg.startsWith("--env-file=")) {
      const path = arg.slice("--env-file=".length);
      if (!path) throw new CliError("--env-file requires a path");
      envFiles.push(path);
    } else if (arg === "-h" || arg === "--help" || arg === "help") {
      flag ??= "help";
    } else if (arg === "-v" || arg === "--version") {
      flag ??= "version";
    } else if (arg.startsWith("-")) {
      throw new CliError(`unknown option ${arg}; run \`${BIN} --help\``);
    } else if (command === undefined && (COMMANDS as readonly string[]).includes(arg)) {
      command = arg as Command;
    } else {
      throw new CliError(`unknown command ${arg}; run \`${BIN} --help\``);
    }
  }
  if (tokenOptionsSeen.length > 0 && command !== "issue-token" && flag === undefined) {
    throw new CliError(`${tokenOptionsSeen[0]} is only valid with issue-token; run \`${BIN} --help\``);
  }
  return { command: flag ?? command ?? "start", envFiles, token };
}

function runIssueToken(options: ParsedArgs["token"]): void {
  const { request, problems } = resolveIssueTokenRequest(options);
  const secretProblem = signingSecretProblem(process.env.HIVEMEM_JWT_SECRET);
  if (secretProblem) problems.unshift(secretProblem);
  if (!request || problems.length > 0) throw new CliError(problems.join(`\n${BIN}: `));
  const issued = issueToken(process.env.HIVEMEM_JWT_SECRET ?? "", request);
  // Only the token goes to stdout so it can be captured; nothing is written to disk.
  process.stdout.write(`${issued.token}\n`);
  if (process.stderr.isTTY) console.error(`${BIN}: ${request.role} token for ${request.subject} (${request.scopes.join(" ")}), expires ${issued.expiresAt.toISOString()} (maximum lifetime ${ISSUE_TOKEN_MAX_TTL_SECONDS / 86_400} days)`);
}

function loadEnvFiles(paths: readonly string[]): void {
  for (const path of paths) {
    try {
      // Node's loader never overrides variables that are already set.
      process.loadEnvFile(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw new CliError(`cannot load --env-file ${path}: ${code === "ENOENT" ? "file not found" : (error as Error).message}`);
    }
  }
}

function hasFlock(): boolean {
  const result = spawnSync("flock", ["--version"], { stdio: "ignore" });
  return !result.error;
}

function describeListener(config: ServerConfig): string {
  return `${config.tls ? "https" : "http"}://${config.host}:${config.port}`;
}

async function runCheck(): Promise<number> {
  const { config, problems } = resolveConfig();
  const lines: Array<[ok: boolean | null, text: string]> = [];
  for (const problem of problems) lines.push([false, problem]);
  if (!problems.some((problem) => problem.startsWith("HIVEMEM_JWT_SECRET"))) lines.push([true, "HIVEMEM_JWT_SECRET is set"]);
  lines.push([null, `listen ${describeListener(config)}${config.tls ? ` (certificate ${config.tls.certFile})` : " (plain HTTP)"}`]);
  const storage = storageStatus(config.storagePath);
  lines.push([storage.ok, `storage ${storage.detail}`]);
  lines.push(hasFlock() ? [true, "flock is available for single-writer protection"] : [false, "the flock command is missing; install util-linux (Linux) or a flock package (macOS)"]);
  if (config.persistence === "qdrant") {
    const probe = await probeQdrant(config.qdrantUrl, config.qdrantApiKey);
    lines.push([probe.ok, probe.detail]);
  } else {
    lines.push([null, "persistence: memory (volatile, all data is lost when the server stops); Qdrant not required"]);
  }
  lines.push([null, config.semantic ? "semantic embeddings: configured (endpoint not probed)" : "semantic embeddings: not configured (deterministic lexical retrieval)"]);

  const failures = lines.filter(([ok]) => ok === false).length;
  console.log(`${PACKAGE_NAME} ${packageVersion()} configuration check`);
  for (const [ok, text] of lines) console.log(`  ${ok === true ? "ok  " : ok === false ? "FAIL" : "info"}  ${text}`);
  console.log(failures === 0 ? "Result: ready to start" : `Result: ${failures} problem${failures === 1 ? "" : "s"} found`);
  await (await import('./release/runtime.js')).printUpdateNotice(packageVersion());
  return failures === 0 ? 0 : 1;
}

async function runStart(): Promise<void> {
  (await import('./release/runtime.js')).startUpdateChecks(packageVersion());
  const { config, problems } = resolveConfig();
  if (problems.length > 0) throw new CliError(problems.join(`\n${BIN}: `));

  // Downstream modules (recovery journal, revocation list) read the storage root from the environment.
  process.env.HIVEMEM_STORAGE_PATH = config.storagePath;
  try {
    mkdirSync(config.storagePath, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new CliError(`cannot create storage directory ${config.storagePath} (${(error as NodeJS.ErrnoException).code ?? "error"}); set HIVEMEM_STORAGE_PATH to a writable directory`);
  }
  let releaseWriter: () => void;
  try {
    releaseWriter = await acquireWriterLock(`${config.storagePath}/writer.lock`);
  } catch (error) {
    throw new CliError(`${(error as Error).message} (lock ${config.storagePath}/writer.lock)`);
  }
  process.once("exit", releaseWriter);

  let persistence = null;
  if (config.persistence === "qdrant") {
    const probe = await probeQdrant(config.qdrantUrl, config.qdrantApiKey);
    if (!probe.ok) throw new CliError(probe.detail);
    persistence = qdrantPersistenceFromEnv({ ...process.env, HIVEMEM_TS_PERSISTENCE: "qdrant" });
  } else {
    console.warn(`${BIN}: HIVEMEM_TS_PERSISTENCE=memory: data is kept in memory only and is lost when the server stops`);
  }
  await memoryMigration([], true);
  let snapshot = null;
  try {
    snapshot = persistence ? await persistence.load() : null;
  } catch (error) {
    throw new CliError(`cannot load data from Qdrant at ${redactUrl(config.qdrantUrl)}: ${(error as Error).message}`);
  }
  const store = new InMemoryHiveMemStore({ ...(snapshot ? { snapshot } : {}), ...(persistence ? { persistence } : {}) });
  await initializeAccount(store, config.storagePath, process.env);
  const workerEnabled = configureStartupWorker(store, process.env);
  await store.flushPersistence();
  const handler = createHiveMemHandler({
    store,
    revocationFilePath: process.env.HIVEMEM_REVOCATION_FILE ?? `${config.storagePath}/revoked-tokens.json`,
  });
  const server: Server = config.tls
    ? createHttpsServer({ cert: readFileSync(config.tls.certFile), key: readFileSync(config.tls.keyFile) }, handler)
    : createHttpServer(handler);

  const worker = workerEnabled ? setInterval(() => { void store.workerTick().catch(() => {}); }, 1000) : null;
  worker?.unref();
  const recovery = setInterval(() => store.retryPersistence(), 5000);
  recovery.unref();
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;

  server.once("error", (error: NodeJS.ErrnoException) => {
    const reason = error.code === "EADDRINUSE" ? "the port is already in use" : error.code === "EACCES" ? "permission denied" : error.message;
    console.error(`${BIN}: cannot listen on ${config.host}:${config.port}: ${reason}; set HIVEMEM_WEB_PORT or HIVEMEM_TS_CORE_HOST`);
    process.exit(1);
  });
  server.listen(config.port, config.host, () => {
    console.log(`HiveMem TS core listening on ${describeListener(config)} (persistence: ${persistence ? "qdrant" : "memory"})`);
  });

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      clearInterval(recovery);
      if (worker) clearInterval(worker);
      server.close(() => {
        store.flushPersistence().then(() => process.exit(0), () => process.exit(1));
      });
    });
  }
}

function parseRenameAgent(argv: readonly string[]): { options: RenameAgentOptions; envFiles: string[] } {
  const envFiles: string[] = [];
  let from: string | undefined, to: string | undefined, dryRun = false, verify = false, allowExistingTarget = false, json = false;
  const workspaceMoves: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = equals > 0 ? arg.slice(0, equals) : arg;
    const value = (): string => {
      const inline = equals > 0 ? arg.slice(equals + 1) : undefined;
      const next = inline ?? argv[index + 1];
      if (next === undefined || next === "" || (inline === undefined && next.startsWith("--"))) throw new CliError(`${name} requires a value`);
      if (inline === undefined) index += 1;
      return next;
    };
    if (name === "rename-agent" && index === argv.indexOf("rename-agent")) continue;
    if (name === "--from") from = value();
    else if (name === "--to") to = value();
    else if (name === "--env-file") envFiles.push(value());
    else if (name === "--move-workspace") workspaceMoves.push(value());
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--verify") verify = true;
    else if (arg === "--allow-existing-target") allowExistingTarget = true;
    else if (arg === "--json") json = true;
    else throw new CliError(`unknown rename-agent argument ${arg}; run \`${BIN} --help\``);
  }
  if (!from || !to) throw new CliError("rename-agent needs --from <id> and --to <id>");
  if (dryRun && verify) throw new CliError("choose one of --dry-run and --verify");
  let moveWorkspaces: Map<string, string>;
  try { moveWorkspaces = parseWorkspaceMoves(workspaceMoves); } catch (error) { throw new CliError((error as Error).message); }
  return { options: { from, to, mode: verify ? "verify" : dryRun ? "dry-run" : "apply", allowExistingTarget, json, moveWorkspaces }, envFiles };
}

async function main(argv: readonly string[]): Promise<void> {
  if (argv.includes("rename-agent")) {
    if (argv.some((arg) => arg === "-h" || arg === "--help")) { console.log(USAGE); return; }
    const { options, envFiles } = parseRenameAgent(argv);
    loadEnvFiles(envFiles);
    try {
      process.exitCode = await runRenameAgent(options);
    } catch (error) {
      if (error instanceof RenameAgentError) { console.error(`${BIN}: ${error.message}`); process.exitCode = error.exitCode; return; }
      throw new CliError((error as Error).message);
    }
    return;
  }
  const extra = extraArguments(argv);
  if (extra) { loadEnvFiles(extra.envFiles); if (extra.command === 'migrate') await memoryMigration(extra.rest); else process.exitCode = await delegate([extra.command, ...extra.rest]); return; }
  const jsonCheck = argv.includes('check') && argv.includes('--json');
  if (jsonCheck) argv = argv.filter(arg => arg !== '--json');
  const args = parseArgs(argv);
  if (args.command === "help") {
    console.log(USAGE);
    return;
  }
  if (args.command === "version") {
    console.log(packageVersion());
    return;
  }
  if (args.command === "env-schema") {
    console.log(JSON.stringify(envSchema(), null, 2));
    return;
  }
  loadEnvFiles(args.envFiles);
  if (args.command === "issue-token") {
    runIssueToken(args.token);
    return;
  }
  if (args.command === "check") {
    process.exitCode = jsonCheck ? await captureCheck(runCheck) : await runCheck();
    return;
  }
  await runStart();
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`${BIN}: ${message}`);
  if (!(error instanceof CliError) && process.env.HIVEMEM_DEBUG === "true" && error instanceof Error) console.error(error.stack);
  process.exit(1);
}
