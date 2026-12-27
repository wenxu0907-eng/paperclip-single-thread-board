import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { companies, createDb, executionWorkspaces } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  applyWorkspaceStorageMigration,
  planWorkspaceStorageMigration,
  reverseWorkspaceStorageMigration,
  rewritePaths,
  workspaceStorageMigrationRecheck,
  type MigrationEnvironment,
  type MigrationJournalEntry,
} from "../services/workspace-storage-migration.js";

const exists = (target: string) => fs.lstat(target).then(() => true, () => false);
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8",
  env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();

describe("rewritePaths", () => {
  it("replaces only whole path prefixes, longest first", () => {
    const prefixes = [["/old/a", "/new/a"], ["/old/a/b", "/elsewhere/b"]] as const;
    expect(rewritePaths("/old/a/x", prefixes)).toBe("/new/a/x");
    expect(rewritePaths("/old/a/b/y", prefixes)).toBe("/elsewhere/b/y");
    expect(rewritePaths("/old/ab", prefixes)).toBe("/old/ab");
    expect(rewritePaths('{"cwd":"/old/a"}', prefixes)).toBe('{"cwd":"/new/a"}');
    expect(rewritePaths("gitdir: /old/a/.git\n", prefixes)).toBe("gitdir: /new/a/.git\n");
  });
});

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
describeEmbeddedPostgres("workspace storage migration", () => {
  let db: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let tmp: string, instanceRoot: string, storageRoot: string, cold: string, legacyWorktrees: string, repo: string;
  const companyId = randomUUID();
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("workspace-storage-migration-");
    db = createDb(database.connectionString);
  });
  afterAll(async () => {
    await db.$client.end({ timeout: 1 });
    await database.cleanup();
  });
  beforeEach(async () => {
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-storage-migration-")));
    instanceRoot = path.join(tmp, "home", "instances", "default");
    storageRoot = path.join(tmp, "volume", "paperclip-workspaces");
    cold = path.join(tmp, "volume", "paperclip-isolated-cold");
    legacyWorktrees = path.join(tmp, "home", "worktrees");
    repo = path.join(tmp, "Developer", "repo");
    for (const dir of [instanceRoot, storageRoot, cold, legacyWorktrees, repo]) await fs.mkdir(dir, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    await fs.writeFile(path.join(repo, "README.md"), "repo\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "init");
    await db.insert(companies).values({ id: companyId, name: "Migration", issuePrefix: `MG${companyId.slice(0, 6)}` });
  });
  afterEach(async () => {
    await db.execute(sql`TRUNCATE TABLE companies CASCADE`);
    await fs.rm(tmp, { recursive: true, force: true });
  });

  const env = (overrides: Partial<MigrationEnvironment> = {}): MigrationEnvironment => ({
    db, storageRoot, instanceRoot, legacyWorktreesDir: legacyWorktrees, relocatedRoots: [cold],
    openPaths: async () => [], busy: async () => ({ issueIds: new Set(), paths: [] }), ...overrides,
  });
  const taskDir = (issueId: string) => path.join(instanceRoot, "isolated-workspaces", companyId, issueId);
  async function workspaceRow(cwd: string) {
    const id = randomUUID();
    await db.insert(executionWorkspaces).values({ id, companyId, mode: "isolated_workspace", strategyType: "project_primary",
      name: "Fixture", status: "active", providerType: "local_fs", cwd, metadata: { note: `seeded from ${cwd}/seed.json` } });
    return () => db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, id)).then(rows => rows[0]!);
  }

  it("plans, moves, rewrites every stored path, and reverses to links", async () => {
    // A plain task directory holding its own repository and a manifest naming itself.
    const plainId = randomUUID();
    const plain = taskDir(plainId);
    await fs.mkdir(plain, { recursive: true });
    execFileSync("git", ["clone", "-q", repo, path.join(plain, "checkout")]);
    await fs.writeFile(path.join(plain, "seed.json"), JSON.stringify({ cwd: plain }));
    await fs.symlink(path.join(plain, "checkout", "README.md"), path.join(plain, "readme-link"));
    const plainRow = await workspaceRow(plain);

    // A sibling task directory with a linked worktree of the repository in the plain one.
    const linkedId = randomUUID();
    const linked = taskDir(linkedId);
    await fs.mkdir(path.dirname(linked), { recursive: true });
    git(path.join(plain, "checkout"), "worktree", "add", "-q", linked, "-b", "linked");

    // A directory the operator moved by hand and replaced with a link.
    const relocatedId = randomUUID();
    const target = path.join(cold, companyId, relocatedId);
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, "report.md"), "kept\n");
    await fs.symlink(target, taskDir(relocatedId));
    const relocatedRow = await workspaceRow(taskDir(relocatedId));

    // A hand-made agent worktree under ~/.paperclip/worktrees.
    git(repo, "worktree", "add", "-q", path.join(legacyWorktrees, "agent-wt"), "-b", "agent");

    // Things the migration must leave alone.
    const strayId = randomUUID();
    await fs.mkdir(path.join(tmp, "elsewhere"), { recursive: true });
    await fs.symlink(path.join(tmp, "elsewhere"), taskDir(strayId));
    const busyId = randomUUID();
    await fs.mkdir(taskDir(busyId));
    const openId = randomUUID();
    await fs.mkdir(taskDir(openId));
    await fs.mkdir(path.join(cold, companyId, randomUUID()), { recursive: true });

    const busyEnv = env({ busy: async () => ({ issueIds: new Set([busyId]), paths: [] }), openPaths: async () => [path.join(taskDir(openId), "log.txt")] });
    const plan = await planWorkspaceStorageMigration(busyEnv);
    expect(plan.items.map(item => item.source).sort()).toEqual([plain, linked, taskDir(relocatedId), path.join(legacyWorktrees, "agent-wt")].sort());
    expect(plan.skipped.map(skip => [path.basename(skip.source), skip.reason]).sort()).toEqual([
      [busyId, "running_run"], [openId, "open_files"], [strayId, "unrecognized_link"]].sort());
    expect(plan.unreferencedColdDirectories).toHaveLength(1);
    expect(plan.items.find(item => item.source === taskDir(relocatedId))).toMatchObject({ relocated: true, physical: target });
    const rewritten = plan.items.flatMap(item => item.files.map(file => [file.kind, file.file]));
    expect(rewritten).toEqual(expect.arrayContaining([
      ["git_file", path.join(linked, ".git")],
      ["git_worktree_gitdir", path.join(plain, "checkout", ".git", "worktrees", path.basename(linked), "gitdir")],
      ["git_worktree_gitdir", path.join(repo, ".git", "worktrees", "agent-wt", "gitdir")],
      ["absolute_link", path.join(plain, "readme-link")],
      ["manifest", path.join(plain, "seed.json")],
    ]));
    // agent-wt's own .git names the repository's admin dir, which does not move.
    expect(rewritten).not.toContainEqual(["git_file", path.join(legacyWorktrees, "agent-wt", ".git")]);
    expect(plan.totals.rows).toBe(4);

    // Exercise the cross-volume copy path for one item.
    plan.items.find(item => item.source === plain)!.rename = false;
    let journal: MigrationJournalEntry[] = [];
    const entries = await applyWorkspaceStorageMigration(db, plan, { recheck: workspaceStorageMigrationRecheck(busyEnv),
      journal: async next => { journal = structuredClone(next); } });
    expect(entries.map(entry => entry.status)).toEqual(entries.map(() => "done"));

    const moved = (issueId: string) => path.join(storageRoot, "isolated-workspaces", companyId, issueId);
    expect(await exists(plain)).toBe(false);
    expect(await exists(taskDir(relocatedId))).toBe(false);
    expect(await exists(target)).toBe(false);
    expect(await fs.readFile(path.join(moved(relocatedId), "report.md"), "utf8")).toBe("kept\n");
    expect(JSON.parse(await fs.readFile(path.join(moved(plainId), "seed.json"), "utf8"))).toEqual({ cwd: moved(plainId) });
    expect(await fs.readlink(path.join(moved(plainId), "readme-link"))).toBe(path.join(moved(plainId), "checkout", "README.md"));
    // Git still works from every moved worktree, and the main repositories know where they went.
    expect(git(moved(linkedId), "rev-parse", "--abbrev-ref", "HEAD")).toBe("linked");
    expect(git(path.join(storageRoot, "worktrees", "agent-wt"), "rev-parse", "--abbrev-ref", "HEAD")).toBe("agent");
    expect(git(repo, "worktree", "list")).toContain(path.join(storageRoot, "worktrees", "agent-wt"));
    expect(git(path.join(moved(plainId), "checkout"), "worktree", "list")).toContain(moved(linkedId));
    expect((await plainRow()).cwd).toBe(moved(plainId));
    expect((await plainRow()).metadata).toMatchObject({ note: `seeded from ${moved(plainId)}/seed.json` });
    expect((await relocatedRow()).cwd).toBe(moved(relocatedId));
    // Skipped workspaces are untouched.
    expect(await exists(taskDir(busyId))).toBe(true);
    expect(await fs.readlink(taskDir(strayId))).toBe(path.join(tmp, "elsewhere"));

    const reversed = await reverseWorkspaceStorageMigration(db, journal);
    expect(reversed.every(result => result.ok)).toBe(true);
    expect((await plainRow()).cwd).toBe(plain);
    expect((await relocatedRow()).cwd).toBe(taskDir(relocatedId));
    expect(await fs.readlink(plain)).toBe(moved(plainId));
    expect(await fs.readlink(target)).toBe(moved(relocatedId));
    expect(JSON.parse(await fs.readFile(path.join(plain, "seed.json"), "utf8"))).toEqual({ cwd: plain });
    expect(git(linked, "rev-parse", "--abbrev-ref", "HEAD")).toBe("linked");
    expect(git(path.join(legacyWorktrees, "agent-wt"), "rev-parse", "--abbrev-ref", "HEAD")).toBe("agent");
  });

  it("restores an item whose database rewrite fails, and moves on", async () => {
    const issueId = randomUUID();
    await fs.mkdir(taskDir(issueId), { recursive: true });
    await fs.writeFile(path.join(taskDir(issueId), "a.txt"), "a\n");
    const row = await workspaceRow(taskDir(issueId));
    const plan = await planWorkspaceStorageMigration(env());
    // The row changes between planning and applying.
    await db.update(executionWorkspaces).set({ metadata: { changed: true } }).where(eq(executionWorkspaces.id, (await row()).id));
    const entries = await applyWorkspaceStorageMigration(db, plan, { journal: async () => undefined });
    expect(entries).toMatchObject([{ status: "failed", error: expect.stringContaining("row changed since planning") }]);
    expect(await fs.readFile(path.join(taskDir(issueId), "a.txt"), "utf8")).toBe("a\n");
    expect(await exists(path.join(storageRoot, "isolated-workspaces", companyId, issueId))).toBe(false);
    expect((await row()).cwd).toBe(taskDir(issueId));
  });

  it("moves a relocated workspace whose worktree metadata names it through its old link", async () => {
    // Created at the legacy path, then moved to cold storage by hand with a link left behind:
    // the worktree's .git and the repository's worktrees/*/gitdir still spell the legacy path.
    const issueId = randomUUID();
    const legacy = taskDir(issueId);
    await fs.mkdir(legacy, { recursive: true });
    execFileSync("git", ["clone", "-q", repo, path.join(legacy, "printpop")]);
    git(path.join(legacy, "printpop"), "worktree", "add", "-q", path.join(legacy, "rel"), "-b", "rel");
    const target = path.join(cold, companyId, issueId);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.rename(legacy, target);
    await fs.symlink(target, legacy);

    const plan = await planWorkspaceStorageMigration(env());
    const item = plan.items.find(candidate => candidate.source === legacy)!;
    const files = item.files.map(file => file.file);
    expect(new Set(files).size).toBe(files.length);
    expect(files).toContain(path.join(target, "printpop", ".git", "worktrees", "rel", "gitdir"));

    const entries = await applyWorkspaceStorageMigration(db, plan, { journal: async () => undefined });
    expect(entries.map(entry => [entry.source, entry.status, entry.error ?? null])).toContainEqual([legacy, "done", null]);
    const moved = path.join(storageRoot, "isolated-workspaces", companyId, issueId);
    expect(await exists(legacy)).toBe(false);
    expect(await exists(target)).toBe(false);
    expect(git(path.join(moved, "rel"), "rev-parse", "--abbrev-ref", "HEAD")).toBe("rel");
    expect(git(path.join(moved, "printpop"), "worktree", "list")).toContain(path.join(moved, "rel"));
  });
});
