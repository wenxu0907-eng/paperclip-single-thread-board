/**
 * Read-only dry-run report for isolated task directory retention.
 *
 * Runs the retention checks in dry-run mode against a live instance, both the
 * row path (active workspaces whose issue tree finished) and the folder sweep,
 * and prints what would be reclaimed. It writes nothing: dry runs only take
 * try-advisory locks and read files.
 *
 *   DATABASE_URL=postgres://... PAPERCLIP_HOME=~/.paperclip PAPERCLIP_INSTANCE_ID=default \
 *     pnpm exec tsx scripts/task-directory-retention-report.ts [--json]
 *
 * Restore points are assumed enabled with a durable key (what the live sweep
 * needs before it removes anything); the report also says whether the current
 * environment enables them.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { and, eq, notInArray, sql } from "drizzle-orm";
import { createDb, executionWorkspaces } from "@paperclipai/db";
import type { StorageService } from "../src/storage/types.js";
import {
  expireIsolatedTaskDirectory,
  isIsolatedTaskDirectoryWorkspace,
  isolatedTaskDirectoriesRoots,
  sweepIsolatedTaskDirectories,
} from "../src/services/isolated-task-directory-retention.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const dayEnv = (name: string, fallback: number) => {
  const value = Number(process.env[name]?.trim());
  return process.env[name]?.trim() && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
};
const terminalDelayMs = dayEnv("PAPERCLIP_GIT_RESTORE_POINT_TERMINAL_DELAY_DAYS", 3) * DAY_MS;
const orphanGraceMs = Math.max(1, dayEnv("PAPERCLIP_TASK_DIRECTORY_ORPHAN_GRACE_DAYS", 7)) * DAY_MS;

type Row = { path: "row" | "folder"; companyId: string; issueId: string; workspaceId?: string; outcome: string; reason: string | null;
  bytes: number; link?: string };

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
  const db = createDb(process.env.DATABASE_URL);
  // The storage root first, then the instance root it replaced (PAPERCLIP_WORKSPACE_STORAGE_ROOT).
  const roots = await isolatedTaskDirectoriesRoots();
  if (roots.length === 0) throw new Error("instance root not found");
  const root = roots.join(", ");
  const now = new Date();
  const restorePoint = { storage: {} as StorageService, keyDurable: true };
  const rows: Row[] = [];
  try {
    // Row path: active task-directory workspaces whose whole issue tree is closed.
    const active = await db.select().from(executionWorkspaces).where(and(
      notInArray(executionWorkspaces.status, ["archived", "cleanup_failed"]),
      eq(executionWorkspaces.strategyType, "project_primary"), eq(executionWorkspaces.providerType, "local_fs")));
    for (const workspace of active) {
      if (!await isIsolatedTaskDirectoryWorkspace(workspace)) continue;
      const [tree] = await db.execute<{ open: number; closed_at: string | null }>(sql`
        WITH RECURSIVE tree AS (
          SELECT id, status, completed_at, cancelled_at, updated_at FROM issues
          WHERE company_id = ${workspace.companyId} AND id = ${workspace.sourceIssueId}
          UNION
          SELECT c.id, c.status, c.completed_at, c.cancelled_at, c.updated_at FROM issues c
          JOIN tree p ON c.parent_id = p.id WHERE c.company_id = ${workspace.companyId}
        )
        SELECT count(*) FILTER (WHERE status NOT IN ('done', 'cancelled'))::int AS open,
          max(CASE WHEN status = 'done' THEN coalesce(completed_at, updated_at)
            WHEN status = 'cancelled' THEN coalesce(cancelled_at, updated_at) END) AS closed_at
        FROM tree`);
      const base = { path: "row" as const, companyId: workspace.companyId, issueId: workspace.sourceIssueId!, workspaceId: workspace.id };
      if (!tree || tree.open > 0 || !tree.closed_at) { rows.push({ ...base, outcome: "skipped", reason: "issue_open", bytes: 0 }); continue; }
      const dueAt = new Date(tree.closed_at).getTime() + terminalDelayMs;
      if (dueAt > now.getTime()) { rows.push({ ...base, outcome: "skipped", reason: "not_due", bytes: 0 }); continue; }
      const result = await expireIsolatedTaskDirectory(db, workspace, { dryRun: true, now, notBefore: new Date(dueAt), restorePoint });
      rows.push({ ...base, outcome: result.candidate && !result.skipReason ? "dry_run" : "skipped", reason: result.skipReason,
        bytes: result.candidateBytes });
    }
    // Folder path: every folder on disk whose rows are all closed, plus orphans.
    const swept = await sweepIsolatedTaskDirectories(db, { dryRun: true, now, orphanGraceMs, terminalDelayMs, restorePoint, limit: 100_000 });
    for (const result of swept.results) {
      rows.push({ path: "folder", companyId: result.companyId, issueId: result.issueId, workspaceId: result.executionWorkspaceId,
        outcome: result.outcome, reason: result.reason, bytes: result.candidateBytes });
    }
  } finally {
    await db.$client.end({ timeout: 1 });
  }
  for (const row of rows) {
    if (row.reason !== "relocated_task_directory") continue;
    for (const base of roots) {
      row.link ??= await fs.readlink(path.join(base, row.companyId, row.issueId)).catch(() => undefined);
    }
  }

  const restorePointsEnabled = process.env.PAPERCLIP_GIT_RESTORE_POINTS_ENABLED === "true";
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ at: now.toISOString(), root, restorePointsEnabled, terminalDelayMs, orphanGraceMs, rows }, null, 2));
    return;
  }
  const gb = (bytes: number) => `${(bytes / 1e9).toFixed(2)} GB`;
  const groups = new Map<string, { count: number; bytes: number }>();
  for (const row of rows) {
    const key = `${row.path.padEnd(6)} ${row.outcome.padEnd(22)} ${row.reason ?? "-"}`;
    const group = groups.get(key) ?? { count: 0, bytes: 0 };
    group.count += 1;
    group.bytes += row.bytes;
    groups.set(key, group);
  }
  console.log(`Isolated task directory retention dry run at ${now.toISOString()}`);
  console.log(`root ${root}; terminal delay ${terminalDelayMs / DAY_MS}d; orphan grace ${orphanGraceMs / DAY_MS}d`);
  console.log(`PAPERCLIP_GIT_RESTORE_POINTS_ENABLED in this shell: ${restorePointsEnabled} (the live sweep removes nothing without it)\n`);
  for (const [key, group] of [...groups].sort()) console.log(`${String(group.count).padStart(5)}  ${gb(group.bytes).padStart(10)}  ${key}`);
  const reclaim = rows.filter(row => row.outcome === "dry_run");
  console.log(`\nWould reclaim: ${reclaim.length} task directories, ${gb(reclaim.reduce((sum, row) => sum + row.bytes, 0))}`);
  for (const row of reclaim) console.log(`  ${row.path.padEnd(6)} ${gb(row.bytes).padStart(9)}  ${row.companyId}/${row.issueId}`);
  const relocated = rows.filter(row => row.reason === "relocated_task_directory");
  if (relocated.length > 0) {
    console.log(`\nRelocated outside PAPERCLIP_WORKSPACE_RELOCATED_ROOTS (link kept, never followed), otherwise due: ${relocated.length}`);
    for (const row of relocated) console.log(`  ${row.companyId}/${row.issueId} -> ${row.link ?? "?"}`);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
