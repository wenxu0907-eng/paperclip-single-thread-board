/**
 * Move existing agent workspaces under PAPERCLIP_WORKSPACE_STORAGE_ROOT (COM-580).
 *
 * Dry run (default; reads only, writes the report to --out):
 *   DATABASE_URL=postgres://paperclip:paperclip@127.0.0.1:54329/paperclip \
 *   PAPERCLIP_WORKSPACE_STORAGE_ROOT=/Volumes/Workspace/paperclip-workspaces \
 *   PAPERCLIP_WORKSPACE_RELOCATED_ROOTS=/Volumes/Workspace/paperclip-isolated-cold \
 *     pnpm exec tsx scripts/migrate-workspace-storage.ts --out /tmp/workspace-storage-plan.json
 *
 * Apply (re-plans, then moves; run against a server already started with the same env so both
 * old and new paths are recognized throughout):
 *     ... scripts/migrate-workspace-storage.ts --apply
 *
 * Reverse (restores every rewritten file and row, leaving links at the old paths):
 *     ... scripts/migrate-workspace-storage.ts --reverse <journal.json> [--apply]
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { createDb } from "@paperclipai/db";
import {
  applyWorkspaceStorageMigration,
  openPathsFromLsof,
  planWorkspaceStorageMigration,
  reverseWorkspaceStorageMigration,
  workspaceStorageMigrationRecheck,
  type MigrationJournalEntry,
  type MigrationPlan,
} from "../src/services/workspace-storage-migration.js";
import {
  checkWorkspaceStorage,
  isPaperclipWorkspaceStorageRootConfigured,
  relocatedTaskDirectoryRoots,
  resolvePaperclipWorkspaceStorageRoot,
  resolveWorkspaceStorageMinFreeBytes,
  resolveWorkspaceStorageMount,
} from "../src/workspace-storage.js";
import { resolvePaperclipHomeDir, resolvePaperclipInstanceRoot } from "../src/home-paths.js";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const option = (name: string) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(2)} GiB`;

async function reverse(journalFile: string, apply: boolean) {
  const journal = JSON.parse(await fs.readFile(journalFile, "utf8")) as { entries: MigrationJournalEntry[] };
  const entries = journal.entries.filter(entry => entry.status === "done" || entry.status === "rewritten");
  console.log(`Reverse ${entries.length} moved workspaces from ${journalFile}`);
  for (const entry of entries) {
    console.log(`  ${entry.destination}\n    link back at ${entry.source}; ${entry.files.length} files, ${entry.rows.length} rows restored`);
  }
  if (!apply) { console.log("\nDry run: nothing changed. Add --apply to reverse."); return; }
  const db = createDb(process.env.DATABASE_URL!);
  try {
    const results = await reverseWorkspaceStorageMigration(db, journal.entries);
    const failed = results.filter(result => !result.ok);
    console.log(`Reversed ${results.length - failed.length}/${results.length}.`);
    for (const result of failed) console.log(`  FAILED ${result.source}: ${result.error}`);
    if (failed.length) process.exitCode = 1;
  } finally {
    await db.$client.end({ timeout: 5 });
  }
}

function printPlan(plan: MigrationPlan) {
  const byKind = new Map<string, { count: number; bytes: number }>();
  for (const item of plan.items) {
    const key = `${item.kind}${item.relocated ? " (adopt relocated target)" : ""}`;
    const total = byKind.get(key) ?? { count: 0, bytes: 0 };
    byKind.set(key, { count: total.count + 1, bytes: total.bytes + item.bytes });
  }
  console.log(`Storage root: ${plan.storageRoot}`);
  console.log(`Instance root: ${plan.instanceRoot}`);
  console.log(`\nWould move ${plan.totals.items} workspaces, ${gib(plan.totals.bytes)} ` +
    `(${gib(plan.totals.copyBytes)} copied off the internal disk, ${gib(plan.totals.renameBytes)} renamed in place on the volume):`);
  for (const [kind, total] of byKind) console.log(`  ${kind}: ${total.count}, ${gib(total.bytes)}`);
  console.log(`Would rewrite ${plan.totals.files} metadata files/links and ${plan.totals.rows} database values.`);
  const reasons = new Map<string, number>();
  for (const skip of plan.skipped) reasons.set(skip.reason, (reasons.get(skip.reason) ?? 0) + 1);
  console.log(`\nWould skip ${plan.totals.skipped}:`);
  for (const [reason, count] of reasons) console.log(`  ${reason}: ${count}`);
  for (const skip of plan.skipped) console.log(`    ${skip.reason}  ${skip.source}${skip.detail ? `  (${skip.detail})` : ""}`);
  if (plan.unreferencedColdDirectories.length) {
    console.log(`\n${plan.unreferencedColdDirectories.length} cold-storage task directories have no link pointing at them (left alone):`);
    for (const dir of plan.unreferencedColdDirectories) console.log(`    ${dir}`);
  }
  console.log("\nHistory rows still naming old paths (never rewritten):");
  for (const ref of plan.historyReferences) console.log(`  ${ref.table}.${ref.column}: ${ref.rows ?? "not scanned"}`);
}

/** After every legacy worktree has moved, leave one link so `git worktree add ~/.paperclip/worktrees/x` lands on the volume. */
async function linkLegacyWorktrees(plan: MigrationPlan) {
  const legacy = plan.legacyWorktreesDir;
  const target = path.join(plan.storageRoot, "worktrees");
  const stat = await fs.lstat(legacy).catch(() => null);
  if (!stat?.isDirectory() || stat.isSymbolicLink()) return;
  if ((await fs.readdir(legacy)).length > 0) {
    console.log(`Left ${legacy} in place: it still holds skipped entries.`);
    return;
  }
  await fs.mkdir(target, { recursive: true });
  await fs.rmdir(legacy);
  await fs.symlink(target, legacy);
  console.log(`Linked ${legacy} -> ${target}`);
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
  const reverseJournal = option("--reverse");
  if (reverseJournal) return reverse(reverseJournal, flag("--apply"));
  const storageRoot = option("--storage-root") ?? (isPaperclipWorkspaceStorageRootConfigured() ? resolvePaperclipWorkspaceStorageRoot() : null);
  if (!storageRoot) throw new Error("Set PAPERCLIP_WORKSPACE_STORAGE_ROOT or pass --storage-root");
  process.env.PAPERCLIP_WORKSPACE_STORAGE_ROOT = storageRoot;
  const apply = flag("--apply");

  const guard = await checkWorkspaceStorage({ root: storageRoot, mount: resolveWorkspaceStorageMount(storageRoot),
    minFreeBytes: resolveWorkspaceStorageMinFreeBytes() });
  console.log(guard.ok ? `Mount guard: ok, ${gib(guard.availableBytes)} free on ${storageRoot}` : `Mount guard: FAILED: ${guard.error.message}`);
  if (!guard.ok && apply) throw guard.error;

  const instanceRoot = resolvePaperclipInstanceRoot();
  const legacyWorktreesDir = option("--legacy-worktrees") ?? path.join(resolvePaperclipHomeDir(), "worktrees");
  const db = createDb(process.env.DATABASE_URL);
  try {
    const plan = await planWorkspaceStorageMigration({ db, storageRoot, instanceRoot, legacyWorktreesDir, relocatedRoots: relocatedTaskDirectoryRoots() });
    if (guard.ok && plan.totals.copyBytes + resolveWorkspaceStorageMinFreeBytes() > guard.availableBytes) {
      console.log(`Not enough room: ${gib(plan.totals.copyBytes)} to copy leaves less than the free-space threshold.`);
      if (apply) throw new Error("insufficient space for migration");
    }
    printPlan(plan);
    const out = option("--out");
    if (out) {
      await fs.writeFile(out, JSON.stringify(plan, null, 2));
      console.log(`\nFull plan (every path and value it would rewrite): ${out}`);
    }
    if (!apply) { console.log("\nDry run: nothing changed. Add --apply to migrate."); return; }

    const journalDir = path.join(instanceRoot, "data", "workspace-storage-migration");
    await fs.mkdir(journalDir, { recursive: true });
    const journalFile = path.join(journalDir, `${new Date().toISOString().replace(/[:.]/g, "-")}.journal.json`);
    console.log(`\nApplying. Journal: ${journalFile}`);
    // lsof over the whole machine takes seconds, so its answer is reused for up to a minute.
    let openPaths: { at: number; paths: string[] } = { at: 0, paths: [] };
    const recheck = workspaceStorageMigrationRecheck({ db, relocatedRoots: relocatedTaskDirectoryRoots(), openPaths: async () => {
      if (Date.now() - openPaths.at > 60_000) openPaths = { at: Date.now(), paths: await openPathsFromLsof() };
      return openPaths.paths;
    } });
    const entries = await applyWorkspaceStorageMigration(db, plan, {
      recheck,
      journal: async entries => fs.writeFile(journalFile, JSON.stringify({ plan: { ...plan, items: [] }, entries }, null, 2)),
    });
    const done = entries.filter(entry => entry.status === "done").length;
    console.log(`\nMoved ${done}/${entries.length}.`);
    for (const entry of entries.filter(entry => entry.status !== "done")) console.log(`  ${entry.status} ${entry.source}: ${entry.error ?? ""}`);
    await linkLegacyWorktrees(plan);
    if (entries.some(entry => entry.status === "failed" && !entry.error?.startsWith("skipped:"))) process.exitCode = 1;
  } finally {
    await db.$client.end({ timeout: 5 });
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
