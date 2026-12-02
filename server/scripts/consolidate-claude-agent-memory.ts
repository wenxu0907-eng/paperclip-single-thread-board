// One-time merge of Claude auto-memory that per-task workspaces split into one
// folder per task, back into each agent's one memory dir. Dry run by default.
//
//   DATABASE_URL=postgres://… tsx scripts/consolidate-claude-agent-memory.ts [--apply]
//
// Which agent ran in which per-task folder comes from heartbeat_runs, so a
// folder is only ever merged into the agent that actually wrote it. A folder
// used by more than one Claude agent is reported and skipped. Nothing is moved
// or deleted; see services/claude-memory-consolidation.ts.
import fs from "node:fs/promises";
import path from "node:path";
import { createDb } from "@paperclipai/db";
import { sql } from "drizzle-orm";
import { claudeAgentMemoryDir, harnessMemoryDirForCwd } from "../src/services/agent-memory-files.js";
import {
  applyConsolidation,
  planFragmentConsolidation,
  type ConsolidationAction,
} from "../src/services/claude-memory-consolidation.js";
import { isIsolatedTaskDirectoryPath } from "../src/services/isolated-task-directory.js";

const apply = process.argv.includes("--apply");
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("Set DATABASE_URL.");

type Row = { agent_id: string; company_id: string; adapter_type: string; adapter_config: unknown; cwd: string };

const db = createDb(databaseUrl, { maxConnections: 1 });
const rows = (await db.execute(sql`
  SELECT DISTINCT r.agent_id, a.company_id, a.adapter_type, a.adapter_config,
         r.context_snapshot->'paperclipWorkspace'->>'cwd' AS cwd
  FROM heartbeat_runs r
  JOIN agents a ON a.id = r.agent_id
  WHERE r.context_snapshot->'paperclipWorkspace'->>'source' = 'task_session'
    AND r.context_snapshot->'paperclipWorkspace'->>'cwd' IS NOT NULL
`)) as unknown as Row[];

const agentsByCwd = new Map<string, Row[]>();
for (const row of rows) {
  // Only per-task directories split memory; shared project cwds are shared by design.
  if (!row.adapter_type.startsWith("claude") || !isIsolatedTaskDirectoryPath(row.cwd)) continue;
  agentsByCwd.set(row.cwd, [...(agentsByCwd.get(row.cwd) ?? []), row]);
}

const counts: Record<string, number> = {};
const tally = (key: string) => (counts[key] = (counts[key] ?? 0) + 1);

for (const [cwd, owners] of [...agentsByCwd].sort(([a], [b]) => a.localeCompare(b))) {
  const fragmentDir = harnessMemoryDirForCwd(cwd);
  const stat = await fs.lstat(fragmentDir).catch(() => null);
  if (!stat?.isDirectory() || (await fs.readdir(fragmentDir)).length === 0) continue;
  const agentIds = [...new Set(owners.map((owner) => owner.agent_id))];
  if (agentIds.length > 1) {
    console.log(`SKIP ambiguous (${agentIds.length} agents ran here): ${fragmentDir}`);
    tally("ambiguous-folder");
    continue;
  }
  const owner = owners[0]!;
  const canonicalDir = claudeAgentMemoryDir({
    id: owner.agent_id,
    companyId: owner.company_id,
    adapterType: owner.adapter_type,
    adapterConfig: owner.adapter_config,
  });
  if (!canonicalDir || path.resolve(canonicalDir) === path.resolve(fragmentDir)) continue;
  const tag = path.basename(cwd).slice(0, 8);
  const actions: ConsolidationAction[] = await planFragmentConsolidation({ fragmentDir, canonicalDir, tag });
  console.log(`\n${fragmentDir}\n  -> agent ${owner.agent_id}: ${canonicalDir}`);
  for (const action of actions) {
    tally(action.kind);
    if (action.kind === "index-lines") console.log(`  index +${action.lines.length} line(s)`);
    else if (action.kind === "skip-non-markdown") console.log(`  skip ${path.basename(action.from)} (not a markdown file)`);
    else console.log(`  ${action.kind} ${path.basename(action.from)} -> ${path.basename(action.to)}`);
  }
  // Plan and apply one folder at a time, so a later folder sees what an
  // earlier one copied and suffixes a clash instead of colliding.
  if (apply) await applyConsolidation(actions);
}

console.log(`\n${apply ? "APPLIED" : "DRY RUN (pass --apply to write)"}: ${JSON.stringify(counts)}`);
await (db as unknown as { $client?: { end(): Promise<void> } }).$client?.end();
