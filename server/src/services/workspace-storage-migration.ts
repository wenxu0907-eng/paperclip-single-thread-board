/**
 * One-time move of agent workspaces from the instance root (and hand-made cold-storage links)
 * under the workspace storage root. Everything is planned first; `apply` only performs a plan.
 *
 * Per workspace: bytes first (an atomic rename on the same volume, else a copy beside the
 * destination that is renamed into place), then every stored absolute path that pointed at it
 * (git worktree metadata, absolute links, JSON manifests, database rows), and only then is the
 * old copy or link dropped. A manifest records every prior value, so `reverse` can put the
 * database and metadata back and leave links at the old paths (the pre-migration layout).
 */
import { execFile as execFileCallback } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { PAPERCLIP_WORKSPACE_STORAGE_NAMESPACES } from "../workspace-storage.js";

const execFile = promisify(execFileCallback);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRASH = /^\.(expired|restoring)-[0-9a-f]{8,}$/;
const MAX_METADATA_BYTES = 1024 * 1024;
export const WORKSPACE_STORAGE_MIGRATION_SCHEMA = "paperclip.workspace-storage-migration.v1";

/** Columns that hold live workspace state. History (run logs, comments, documents) is counted, never rewritten. */
export const WORKSPACE_PATH_COLUMNS: ReadonlyArray<{ table: string; key: string; column: string; json: boolean }> = [
  { table: "execution_workspaces", key: "id", column: "cwd", json: false },
  { table: "execution_workspaces", key: "id", column: "provider_ref", json: false },
  { table: "execution_workspaces", key: "id", column: "metadata", json: true },
  { table: "agent_task_sessions", key: "id", column: "session_params_json", json: true },
  { table: "environment_leases", key: "id", column: "metadata", json: true },
  { table: "workspace_operations", key: "id", column: "cwd", json: false },
  { table: "workspace_operations", key: "id", column: "metadata", json: true },
  { table: "workspace_runtime_services", key: "id", column: "cwd", json: false },
  { table: "project_workspaces", key: "id", column: "cwd", json: false },
  { table: "agent_instruction_working_copies", key: "run_id", column: "receipt", json: true },
];

export type MigrationKind = (typeof PAPERCLIP_WORKSPACE_STORAGE_NAMESPACES)[number] | "worktrees";
export type FileRewrite = {
  /** Path before the move; apply finds it at its moved location if it was inside a moved item. */
  file: string;
  kind: "git_file" | "git_worktree_gitdir" | "absolute_link" | "manifest";
  from: string;
  to: string;
};
export type RowRewrite = { table: string; key: string; column: string; id: string; json: boolean; from: string; to: string };
export type MigrationItem = {
  kind: MigrationKind;
  companyId: string | null;
  issueId: string | null;
  /** Where Paperclip and the database know it today. */
  source: string;
  /** Where its bytes really are: `source`, or the target of a hand-made relocation link. */
  physical: string;
  destination: string;
  relocated: boolean;
  /** Same volume as the destination, so the move is an atomic rename rather than a copy. */
  rename: boolean;
  bytes: number;
  files: FileRewrite[];
  rows: RowRewrite[];
};
export type MigrationSkip = { kind: MigrationKind; source: string; reason: string; detail?: string };
export type MigrationPlan = {
  schema: typeof WORKSPACE_STORAGE_MIGRATION_SCHEMA;
  createdAt: string;
  storageRoot: string;
  instanceRoot: string;
  legacyWorktreesDir: string;
  items: MigrationItem[];
  skipped: MigrationSkip[];
  /** Cold-storage task directories that no link points to; reported, never moved or removed. */
  unreferencedColdDirectories: string[];
  /** Rows in history tables that mention old paths; informational only. */
  historyReferences: Array<{ table: string; column: string; rows: number | null }>;
  totals: { items: number; bytes: number; copyBytes: number; renameBytes: number; files: number; rows: number; skipped: number };
};

export type MigrationEnvironment = {
  db: Db | null;
  storageRoot: string;
  instanceRoot: string;
  legacyWorktreesDir: string;
  /** Roots holding hand-relocated task directories, e.g. /Volumes/Workspace/paperclip-isolated-cold. */
  relocatedRoots: string[];
  /** Paths with open files or process working directories; defaults to `lsof`. */
  openPaths?: () => Promise<string[]>;
  /** Issue ids and workspace paths of non-terminal runs; defaults to a heartbeat_runs query. */
  busy?: () => Promise<{ issueIds: Set<string>; paths: string[] }>;
};

const within = (parent: string, child: string) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function lstat(target: string) {
  return fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

async function listNames(dir: string) {
  const stat = await lstat(dir);
  return stat?.isDirectory() ? (await fs.readdir(dir)).sort() : [];
}

async function sizeOf(target: string) {
  const { stdout } = await execFile("du", ["-sk", target], { maxBuffer: 1024 * 1024 }).catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? "0" }));
  return Number(stdout.trim().split(/\s+/)[0] ?? 0) * 1024;
}

async function readSmall(file: string) {
  const stat = await lstat(file);
  if (!stat?.isFile() || stat.size > MAX_METADATA_BYTES) return null;
  return fs.readFile(file, "utf8");
}

/** Replace any moved prefix at a path boundary; the longest prefix wins so nested moves map exactly. */
export function rewritePaths(value: string, prefixes: ReadonlyArray<readonly [string, string]>): string {
  const ordered = [...prefixes].sort((a, b) => b[0].length - a[0].length);
  if (ordered.length === 0) return value;
  const pattern = new RegExp(`(${ordered.map(([from]) => escapeRegex(from)).join("|")})(?=$|[/"'\\s\\\\])`, "g");
  const map = new Map(ordered);
  return value.replace(pattern, match => map.get(match) ?? match);
}

export function migrationPrefixes(items: ReadonlyArray<Pick<MigrationItem, "source" | "physical" | "destination">>) {
  return items.flatMap(item => [...new Set([item.source, item.physical])].map(from => [from, item.destination] as const));
}

export async function openPathsFromLsof(): Promise<string[]> {
  // One "n<path>" line per open file, including every process's cwd.
  const { stdout } = await execFile("lsof", ["-n", "-P", "-w", "-F", "n"], { maxBuffer: 512 * 1024 * 1024 })
    .catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }));
  return [...new Set(stdout.split("\n").filter(line => line.startsWith("n/")).map(line => line.slice(1)))];
}

async function busyFromDb(db: Db) {
  const rows = await db.execute<{ issue_id: string | null; context_issue: string | null; cwd: string | null }>(sql`
    select issue_id::text as issue_id, context_snapshot->>'issueId' as context_issue,
      context_snapshot->'paperclipWorkspace'->>'cwd' as cwd
    from heartbeat_runs where status not in ('succeeded', 'failed', 'timed_out', 'cancelled', 'interrupted')`);
  const issueIds = new Set<string>(), paths: string[] = [];
  for (const row of rows) {
    if (row.issue_id) issueIds.add(row.issue_id);
    if (row.context_issue) issueIds.add(row.context_issue);
    if (row.cwd) paths.push(row.cwd);
  }
  return { issueIds, paths };
}

type Candidate = Pick<MigrationItem, "kind" | "companyId" | "issueId" | "source" | "destination">;

async function candidates(env: MigrationEnvironment, skipped: MigrationSkip[]): Promise<Candidate[]> {
  const found: Candidate[] = [];
  for (const kind of PAPERCLIP_WORKSPACE_STORAGE_NAMESPACES) {
    const root = path.join(env.instanceRoot, kind);
    for (const companyId of await listNames(root)) {
      for (const issueId of await listNames(path.join(root, companyId))) {
        const source = path.join(root, companyId, issueId);
        if (TRASH.test(issueId)) { skipped.push({ kind, source, reason: "retention_trash" }); continue; }
        if (!UUID.test(companyId) || !UUID.test(issueId)) { skipped.push({ kind, source, reason: "unrecognized_name" }); continue; }
        found.push({ kind, companyId, issueId, source, destination: path.join(env.storageRoot, kind, companyId, issueId) });
      }
    }
  }
  const worktrees = path.join(env.storageRoot, "worktrees");
  if (path.resolve(env.legacyWorktreesDir) !== worktrees && (await lstat(env.legacyWorktreesDir))?.isDirectory()) {
    for (const name of await listNames(env.legacyWorktreesDir)) {
      found.push({ kind: "worktrees", companyId: null, issueId: null, source: path.join(env.legacyWorktreesDir, name), destination: path.join(worktrees, name) });
    }
  }
  return found;
}

async function physicalOf(candidate: Candidate, relocatedRoots: string[]): Promise<{ physical: string; relocated: boolean } | { reason: string; detail?: string }> {
  const stat = await lstat(candidate.source);
  if (!stat) return { reason: "vanished" };
  if (!stat.isSymbolicLink()) return { physical: candidate.source, relocated: false };
  const physical = await fs.realpath(candidate.source).catch(() => null);
  if (!physical) return { reason: "dangling_link", detail: await fs.readlink(candidate.source).catch(() => undefined) };
  if (!(await lstat(physical))?.isDirectory()) return { reason: "link_to_non_directory", detail: physical };
  if (candidate.kind !== "worktrees") {
    // Only adopt a target that is provably this task's directory inside a known cold store.
    const named = path.basename(physical) === candidate.issueId && path.basename(path.dirname(physical)) === candidate.companyId;
    const roots = await Promise.all(relocatedRoots.map(root => fs.realpath(root).catch(() => path.resolve(root))));
    if (!named || !roots.some(root => within(root, physical) && root !== physical)) return { reason: "unrecognized_link", detail: physical };
  }
  return { physical, relocated: true };
}

async function deviceOf(target: string) {
  for (let current = path.resolve(target); ; current = path.dirname(current)) {
    const stat = await fs.stat(current).catch(() => null);
    if (stat) return stat.dev;
    if (path.dirname(current) === current) return null;
  }
}

async function find(root: string, args: string[]) {
  const { stdout } = await execFile("find", [root, ...args], { maxBuffer: 256 * 1024 * 1024 })
    .catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }));
  return stdout.split("\0").filter(Boolean);
}

/** Every file inside or linked to `item` whose stored absolute path changes when it moves. */
async function fileRewrites(item: Pick<MigrationItem, "physical">, prefixes: ReadonlyArray<readonly [string, string]>): Promise<FileRewrite[]> {
  const rewrites: FileRewrite[] = [];
  const add = async (rewrite: Omit<FileRewrite, "to">) => {
    const to = rewritePaths(rewrite.from, prefixes);
    if (to === rewrite.from) return;
    // One spelling per file: a worktree's admin `gitdir` is reached both through a relocation
    // link (from the worktree's `.git`) and physically (from the main repository); listing it
    // twice made the second rewrite see the first one's result and abort the item.
    const dir = await fs.realpath(path.dirname(rewrite.file)).catch(() => path.dirname(rewrite.file));
    const file = path.join(dir, path.basename(rewrite.file));
    if (!rewrites.some(existing => existing.file === file)) rewrites.push({ ...rewrite, file, to });
  };
  // `.git` files and directories, never walking into node_modules or a repository's own .git.
  const gitEntries = await find(item.physical, ["-name", "node_modules", "-prune", "-o", "-name", ".git", "-print0", "-prune"]);
  for (const entry of gitEntries) {
    const stat = await lstat(entry);
    if (stat?.isFile()) {
      // A linked worktree: `.git` names its admin dir, whose `gitdir` names this file back.
      const text = await readSmall(entry);
      const match = text?.match(/^gitdir:\s*(.+?)\s*$/m);
      if (!text || !match) continue;
      await add({ file: entry, kind: "git_file", from: text });
      const back = path.join(path.resolve(path.dirname(entry), match[1]!), "gitdir");
      const backText = await readSmall(back);
      if (backText) await add({ file: back, kind: "git_worktree_gitdir", from: backText });
    } else if (stat?.isDirectory()) {
      // A main repository: each registered worktree's `gitdir` points at that worktree's `.git` file.
      for (const name of await listNames(path.join(entry, "worktrees"))) {
        const file = path.join(entry, "worktrees", name, "gitdir");
        const text = await readSmall(file);
        if (text) await add({ file, kind: "git_worktree_gitdir", from: text });
      }
    }
  }
  for (const link of await find(item.physical, ["-name", "node_modules", "-prune", "-o", "-name", ".git", "-prune", "-o", "-type", "l", "-print0"])) {
    const target = await fs.readlink(link).catch(() => null);
    if (target && path.isAbsolute(target)) await add({ file: link, kind: "absolute_link", from: target });
  }
  // Shallow JSON manifests such as a fresh attempt's seed.json.
  for (const file of await find(item.physical, ["-maxdepth", "3", "-name", "node_modules", "-prune", "-o", "-type", "f", "-name", "*.json", "-print0"])) {
    const text = await readSmall(file);
    if (text) await add({ file, kind: "manifest", from: text });
  }
  return rewrites;
}

/** Live-state rows that mention any moved prefix, with their rewritten values. */
async function rowRewrites(db: Db, prefixes: ReadonlyArray<readonly [string, string]>): Promise<RowRewrite[]> {
  if (prefixes.length === 0) return [];
  // A cheap LIKE prefilter on the common parents, then exact rewriting in code.
  const parents = [...new Set(prefixes.map(([from]) => path.dirname(path.dirname(from))))];
  const rows: RowRewrite[] = [];
  for (const column of WORKSPACE_PATH_COLUMNS) {
    const where = parents.map(parent => `${column.column}::text like '%${parent.replace(/'/g, "''").replace(/[%_\\]/g, "\\$&")}%'`).join(" or ");
    const found = await db.execute<{ id: string; value: string }>(sql.raw(
      `select ${column.key}::text as id, ${column.column}::text as value from ${column.table} where ${where}`));
    for (const row of found) {
      const to = rewritePaths(row.value, prefixes);
      if (to !== row.value) rows.push({ table: column.table, key: column.key, column: column.column, id: row.id, json: column.json, from: row.value, to });
    }
  }
  return rows;
}

async function unreferencedCold(relocatedRoots: string[], adopted: string[], skipped: MigrationSkip[]) {
  const referenced = new Set([...adopted, ...skipped.map(skip => skip.detail).filter((value): value is string => Boolean(value))]);
  const found: string[] = [];
  for (const root of relocatedRoots) {
    for (const companyId of await listNames(root)) {
      for (const name of await listNames(path.join(root, companyId))) {
        const dir = path.join(root, companyId, name);
        if (!referenced.has(await fs.realpath(dir).catch(() => dir))) found.push(dir);
      }
    }
  }
  return found;
}

async function historyCounts(db: Db, instanceRoot: string) {
  const like = `%${instanceRoot.replace(/'/g, "''").replace(/[%_\\]/g, "\\$&")}/isolated-%`;
  const out: MigrationPlan["historyReferences"] = [];
  for (const [table, column] of [["issues", "description"], ["documents", "latest_body"], ["issue_work_products", "url"],
    ["issue_work_products", "metadata"], ["native_run_results", "result_json"]] as const) {
    const rows = await db.execute<{ n: number }>(sql.raw(`select count(*)::int as n from ${table} where ${column}::text like '${like}'`))
      .then(result => Number(result[0]?.n ?? 0), () => null);
    out.push({ table, column, rows });
  }
  // Too large to scan on a live instance; run history keeps the paths it ran with.
  out.push({ table: "heartbeat_runs", column: "context_snapshot, result_json, stdout_excerpt", rows: null });
  return out;
}

/** Why `candidate` cannot move right now, or null. Shared by planning and the per-item recheck. */
async function blocker(candidate: Candidate, physical: string, busy: { issueIds: Set<string>; paths: string[] }, open: string[]) {
  const roots = [candidate.source, physical];
  if (candidate.issueId && busy.issueIds.has(candidate.issueId)) return { reason: "running_run" };
  const runPath = busy.paths.find(used => roots.some(root => within(root, used)));
  if (runPath) return { reason: "running_run", detail: runPath };
  const openPath = open.find(used => roots.some(root => within(root, used)));
  if (openPath) return { reason: "open_files", detail: openPath };
  if (await lstat(candidate.destination)) return { reason: "destination_exists", detail: candidate.destination };
  return null;
}

/** Re-check one planned item just before it moves: a run may have started on it since planning. */
export function workspaceStorageMigrationRecheck(env: Pick<MigrationEnvironment, "db" | "relocatedRoots" | "openPaths" | "busy">) {
  return async (item: MigrationItem): Promise<string | null> => {
    const resolved = await physicalOf(item, env.relocatedRoots);
    if ("reason" in resolved) return resolved.reason;
    if (resolved.physical !== item.physical) return "relocated_since_planning";
    const busy = env.busy ? await env.busy() : env.db ? await busyFromDb(env.db) : { issueIds: new Set<string>(), paths: [] as string[] };
    const open = await (env.openPaths ?? openPathsFromLsof)();
    return (await blocker(item, item.physical, busy, open))?.reason ?? null;
  };
}

export async function planWorkspaceStorageMigration(env: MigrationEnvironment): Promise<MigrationPlan> {
  const storageRoot = path.resolve(env.storageRoot);
  const instanceRoot = path.resolve(env.instanceRoot);
  if (within(instanceRoot, storageRoot)) throw new Error("The storage root must be outside the instance root");
  const skipped: MigrationSkip[] = [];
  const open = await (env.openPaths ?? openPathsFromLsof)();
  const busy = env.busy ? await env.busy() : env.db ? await busyFromDb(env.db) : { issueIds: new Set<string>(), paths: [] as string[] };
  const storageDevice = await deviceOf(storageRoot);
  const items: MigrationItem[] = [];
  for (const candidate of await candidates({ ...env, storageRoot, instanceRoot }, skipped)) {
    const skip = (reason: string, detail?: string) => skipped.push({ kind: candidate.kind, source: candidate.source, reason, ...(detail ? { detail } : {}) });
    const resolved = await physicalOf(candidate, env.relocatedRoots);
    if ("reason" in resolved) { skip(resolved.reason, resolved.detail); continue; }
    const blocked = await blocker(candidate, resolved.physical, busy, open);
    if (blocked) { skip(blocked.reason, blocked.detail); continue; }
    const rename = storageDevice !== null && (await fs.stat(resolved.physical)).dev === storageDevice;
    items.push({ ...candidate, ...resolved, rename, bytes: await sizeOf(resolved.physical), files: [], rows: [] });
  }
  const prefixes = migrationPrefixes(items);
  for (const item of items) item.files = await fileRewrites(item, prefixes);
  // A metadata file outside every item (e.g. a main repository's worktrees/*/gitdir) is listed once.
  const seen = new Set<string>();
  for (const item of items) item.files = item.files.filter(rewrite => !seen.has(rewrite.file) && seen.add(rewrite.file));
  if (env.db) {
    for (const row of await rowRewrites(env.db, prefixes)) {
      // Each row goes with the first item it mentions, so it is rewritten once that item has moved.
      const owner = items.find(item => rewritePaths(row.from, migrationPrefixes([item])) !== row.from);
      owner?.rows.push(row);
    }
  }
  const sum = (pick: (item: MigrationItem) => number) => items.reduce((total, item) => total + pick(item), 0);
  return {
    schema: WORKSPACE_STORAGE_MIGRATION_SCHEMA,
    createdAt: new Date().toISOString(),
    storageRoot,
    instanceRoot,
    legacyWorktreesDir: path.resolve(env.legacyWorktreesDir),
    items,
    skipped,
    unreferencedColdDirectories: await unreferencedCold(env.relocatedRoots, items.map(item => item.physical), skipped),
    historyReferences: env.db ? await historyCounts(env.db, instanceRoot) : [],
    totals: {
      items: items.length,
      bytes: sum(item => item.bytes),
      copyBytes: sum(item => item.rename ? 0 : item.bytes),
      renameBytes: sum(item => item.rename ? item.bytes : 0),
      files: sum(item => item.files.length),
      rows: sum(item => item.rows.length),
      skipped: skipped.length,
    },
  };
}

export type MigrationJournalEntry = {
  source: string;
  physical: string;
  destination: string;
  relocated: boolean;
  files: FileRewrite[];
  rows: RowRewrite[];
  status: "moved" | "rewritten" | "done" | "failed";
  error?: string;
};

/** Find a metadata file that may have moved with an item. The moved copy wins: a copied item's
 * old tree still exists until it is dropped, and must not be the one rewritten. */
async function locate(file: string, prefixes: ReadonlyArray<readonly [string, string]>) {
  const moved = rewritePaths(file, prefixes);
  if (moved !== file && await lstat(moved)) return moved;
  return (await lstat(file)) ? file : null;
}

async function writeFileRewrite(rewrite: FileRewrite, prefixes: ReadonlyArray<readonly [string, string]>, direction: "to" | "from") {
  const file = await locate(rewrite.file, prefixes);
  if (!file) throw new Error(`metadata file vanished: ${rewrite.file}`);
  const [expected, next] = direction === "to" ? [rewrite.from, rewrite.to] : [rewrite.to, rewrite.from];
  if (rewrite.kind === "absolute_link") {
    if (await fs.readlink(file) !== expected) throw new Error(`link changed since planning: ${file}`);
    const temp = `${file}.migrating-${randomBytes(4).toString("hex")}`;
    await fs.symlink(next, temp);
    await fs.rename(temp, file);
    return;
  }
  if (await fs.readFile(file, "utf8") !== expected) throw new Error(`file changed since planning: ${file}`);
  const temp = `${file}.migrating-${randomBytes(4).toString("hex")}`;
  await fs.writeFile(temp, next, { mode: (await fs.stat(file)).mode });
  await fs.rename(temp, file);
}

async function writeRows(db: Db, rows: RowRewrite[], direction: "to" | "from") {
  if (rows.length === 0) return;
  await db.transaction(async tx => {
    for (const row of rows) {
      const [expected, next] = direction === "to" ? [row.from, row.to] : [row.to, row.from];
      const value = row.json ? sql`${next}::jsonb` : sql`${next}`;
      const updated = await tx.execute(sql`update ${sql.identifier(row.table)} set ${sql.identifier(row.column)} = ${value}
        where ${sql.identifier(row.key)}::text = ${row.id} and ${sql.identifier(row.column)}::text = ${expected} returning 1`);
      if (updated.length !== 1) throw new Error(`row changed since planning: ${row.table}.${row.column} ${row.id}`);
    }
  });
}

async function copyInto(physical: string, destination: string) {
  // Copy beside the destination, verify the file count, then rename into place atomically.
  const staging = `${destination}.migrating-${randomBytes(4).toString("hex")}`;
  // -P keeps links as links (never follows them), -p keeps modes and times.
  await execFile("cp", ["-pPR", physical, staging], { maxBuffer: 16 * 1024 * 1024 });
  const count = async (dir: string) => (await find(dir, ["-print0"])).length;
  if (await count(staging) !== await count(physical)) {
    await fs.rm(staging, { recursive: true, force: true });
    throw new Error(`copy verification failed for ${physical}`);
  }
  await fs.rename(staging, destination);
}

/**
 * Perform a plan. Items are independent: one that fails is restored and reported, the rest go on.
 * `journal` is called after every step so a crash leaves an exact record for `reverse`.
 */
export async function applyWorkspaceStorageMigration(db: Db | null, plan: MigrationPlan, options: {
  journal: (entries: MigrationJournalEntry[]) => Promise<void>;
  /** Re-check just before each move; return a reason to skip. */
  recheck?: (item: MigrationItem) => Promise<string | null>;
}) {
  const prefixes = migrationPrefixes(plan.items);
  const entries: MigrationJournalEntry[] = [];
  for (const item of plan.items) {
    const entry: MigrationJournalEntry = { source: item.source, physical: item.physical, destination: item.destination,
      relocated: item.relocated, files: item.files, rows: item.rows, status: "failed" };
    entries.push(entry);
    const reason = await options.recheck?.(item);
    if (reason) { entry.error = `skipped: ${reason}`; await options.journal(entries); continue; }
    try {
      await fs.mkdir(path.dirname(item.destination), { recursive: true, mode: 0o700 });
      if (item.rename) await fs.rename(item.physical, item.destination);
      else await copyInto(item.physical, item.destination);
      entry.status = "moved";
      await options.journal(entries);
      const written: FileRewrite[] = [];
      try {
        for (const rewrite of item.files) { await writeFileRewrite(rewrite, prefixes, "to"); written.push(rewrite); }
        if (db) await writeRows(db, item.rows, "to");
      } catch (error) {
        for (const rewrite of written.reverse()) await writeFileRewrite(rewrite, prefixes, "from").catch(() => undefined);
        if (item.rename) await fs.rename(item.destination, item.physical);
        else await fs.rm(item.destination, { recursive: true, force: true });
        throw error;
      }
      entry.status = "rewritten";
      await options.journal(entries);
      // Only now drop the old copy, or the link that pointed at the adopted target.
      if (item.relocated) await fs.unlink(item.source);
      else if (!item.rename) await fs.rm(item.physical, { recursive: true, force: true });
      entry.status = "done";
    } catch (error) {
      entry.status = entry.status === "rewritten" ? "rewritten" : "failed";
      entry.error = error instanceof Error ? error.message : String(error);
    }
    await options.journal(entries);
  }
  return entries;
}

/**
 * Undo a journal without copying bytes back onto the internal disk: restore every rewritten file
 * and row, and leave a link at each old path pointing at the moved directory (the layout the
 * operator used before this migration, which the old code already tolerates).
 */
export async function reverseWorkspaceStorageMigration(db: Db | null, entries: MigrationJournalEntry[]) {
  const done = entries.filter(entry => entry.status === "done" || entry.status === "rewritten");
  const prefixes = migrationPrefixes(done);
  const results: Array<{ source: string; ok: boolean; error?: string }> = [];
  for (const entry of [...done].reverse()) {
    try {
      if (db) await writeRows(db, entry.rows, "from");
      for (const rewrite of [...entry.files].reverse()) await writeFileRewrite(rewrite, prefixes, "from");
      // Links at the old path, and at the old cold path of an adopted relocation, so every
      // restored value still resolves to the bytes that now live at the destination.
      for (const old of new Set([entry.source, entry.physical])) {
        if (await lstat(old)) continue;
        await fs.mkdir(path.dirname(old), { recursive: true });
        await fs.symlink(entry.destination, old);
      }
      results.push({ source: entry.source, ok: true });
    } catch (error) {
      results.push({ source: entry.source, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return results;
}
