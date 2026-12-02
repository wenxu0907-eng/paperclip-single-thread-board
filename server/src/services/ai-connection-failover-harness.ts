import fs from "node:fs/promises";
import path from "node:path";
import { AI_FAILOVER_CROSS_HARNESS_LABELS, type AiFailoverHarness } from "@paperclipai/shared";
import { resolveDefaultAgentWorkspaceDir } from "../home-paths.js";
import { harnessMemoryDirForCwd } from "./agent-memory-files.js";

/**
 * Cross-harness failover (COM-546): a Claude Code agent whose Claude-side
 * accounts are all exhausted runs on Codex CLI or Gemini CLI. Instructions,
 * skills and Paperclip tools carry over; Claude auto-memory does not, so the
 * memory bridge injects a read-only snapshot and queues new facts in
 * $AGENT_HOME/memory/pending-from-fallback.md for the next Claude run to merge.
 * Claude auto-memory stays the single source of truth.
 */

/** Adapter config keys every local harness reads the same way. Anything else is harness-specific. */
const HARNESS_NEUTRAL_CONFIG_KEYS = [
  "cwd",
  "instructionsFilePath",
  "instructionsRootPath",
  "instructionsEntryFile",
  "instructionsBundleMode",
  "paperclipSkillSync",
  "paperclipRuntimeSkills",
  "paperclipConnectorSkillDigest",
  "promptTemplate",
  "bootstrapPromptTemplate",
  "timeoutSec",
  "graceSec",
  "filesystemScope",
  "filesystemExtraPaths",
  "filesystemSandboxCommand",
  "networkScope",
  "networkAllowlist",
  "workspaceStrategy",
  "workspaceRuntime",
] as const;

/** Env that only configures Claude Code (endpoint, key, model aliases) and would confuse another CLI. */
const CLAUDE_ONLY_ENV_RE = /^(?:ANTHROPIC_|CLAUDE_CODE_|CLAUDE_CONFIG_DIR$)/;

/** Issue-level adapter overrides that pick a model or effort for the agent's own harness. */
export const CROSS_HARNESS_STRIPPED_OVERRIDE_KEYS = new Set([
  "model", "effort", "modelReasoningEffort", "reasoningEffort", "variant", "engine", "command", "extraArgs", "args",
]);

export function buildCrossHarnessAdapterConfig(
  config: Record<string, unknown>,
  harness: Exclude<AiFailoverHarness, "claude_local">,
  model: string | null,
): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  for (const key of HARNESS_NEUTRAL_CONFIG_KEYS) {
    if (config[key] !== undefined) next[key] = config[key];
  }
  const env = config.env;
  if (env && typeof env === "object" && !Array.isArray(env)) {
    next.env = Object.fromEntries(Object.entries(env as Record<string, unknown>).filter(([key]) => !CLAUDE_ONLY_ENV_RE.test(key)));
  }
  if (model) next.model = model;
  // Gemini's CLI engine gets no Paperclip MCP tools; the ACP engine does.
  if (harness === "gemini_local") next.engine = "acp";
  return next;
}

export function stripCrossHarnessOverrides(adapterConfig: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(adapterConfig).filter(([key]) => !CROSS_HARNESS_STRIPPED_OVERRIDE_KEYS.has(key)));
}

export const FALLBACK_MEMORY_QUEUE_RELATIVE_PATH = path.join("memory", "pending-from-fallback.md");

export function fallbackMemoryQueuePath(agentHome: string) {
  return path.join(agentHome, FALLBACK_MEMORY_QUEUE_RELATIVE_PATH);
}

/** The cwd Claude Code would run in for this workspace; mirrors the claude_local adapter. */
export function claudeRunCwd(
  agentConfig: Record<string, unknown>,
  workspace: { cwd?: unknown; source?: unknown },
): string | null {
  const configuredCwd = typeof agentConfig.cwd === "string" ? agentConfig.cwd.trim() : "";
  const workspaceCwd = typeof workspace.cwd === "string" ? workspace.cwd.trim() : "";
  const useConfigured = workspace.source === "agent_home" && configuredCwd.length > 0;
  const cwd = (useConfigured ? "" : workspaceCwd) || configuredCwd;
  return cwd && path.isAbsolute(cwd) ? path.resolve(cwd) : null;
}

/** Claude auto-memory dirs for a run: the run's own cwd first, then the agent's default dir. */
export function claudeMemoryDirsForRun(input: { runCwd: string | null; agentDefaultCwd: string | null }) {
  const dirs = [input.runCwd, input.agentDefaultCwd]
    .filter((dir): dir is string => Boolean(dir))
    .map((dir) => harnessMemoryDirForCwd(dir));
  return [...new Set(dirs)];
}

export interface MemorySnapshot {
  files: Array<{ dir: string; name: string; content: string; truncated: boolean }>;
  truncated: boolean;
}

const SNAPSHOT_MAX_CHARS = 24_000;
const SNAPSHOT_MAX_FILE_CHARS = 6_000;
const LINKED_MEMORY_FILE_RE = /\]\(([^)\s/]+\.md)\)/g;

async function readRegularFile(filePath: string) {
  const stat = await fs.lstat(filePath).catch(() => null);
  if (!stat?.isFile()) return null;
  return fs.readFile(filePath, "utf8").catch(() => null);
}

/**
 * Read-only snapshot of Claude auto-memory: MEMORY.md, then the files it links,
 * then the remaining memory files newest first, within a size cap.
 */
export async function readClaudeMemorySnapshot(
  dirs: readonly string[],
  opts: { maxChars?: number; maxFileChars?: number } = {},
): Promise<MemorySnapshot> {
  const maxChars = opts.maxChars ?? SNAPSHOT_MAX_CHARS;
  const maxFileChars = opts.maxFileChars ?? SNAPSHOT_MAX_FILE_CHARS;
  const snapshot: MemorySnapshot = { files: [], truncated: false };
  let used = 0;
  for (const dir of dirs) {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    const names = entries.filter((entry) => entry.isFile() && entry.name.endsWith(".md")).map((entry) => entry.name);
    if (names.length === 0) continue;
    const index = names.includes("MEMORY.md") ? await readRegularFile(path.join(dir, "MEMORY.md")) : null;
    const linked = index ? [...index.matchAll(LINKED_MEMORY_FILE_RE)].map((match) => match[1]!) : [];
    const mtimes = new Map(await Promise.all(names.map(async (name) =>
      [name, (await fs.stat(path.join(dir, name)).catch(() => null))?.mtimeMs ?? 0] as const)));
    const rest = names
      .filter((name) => name !== "MEMORY.md" && !linked.includes(name))
      .sort((a, b) => (mtimes.get(b) ?? 0) - (mtimes.get(a) ?? 0));
    const ordered = [...(index !== null ? ["MEMORY.md"] : []), ...linked.filter((name) => names.includes(name)), ...rest];
    for (const name of [...new Set(ordered)]) {
      if (used >= maxChars) { snapshot.truncated = true; return snapshot; }
      const raw = name === "MEMORY.md" ? index : await readRegularFile(path.join(dir, name));
      if (raw === null || raw.trim().length === 0) continue;
      const budget = Math.min(maxFileChars, maxChars - used);
      const truncated = raw.length > budget;
      const content = truncated ? raw.slice(0, budget) : raw;
      snapshot.files.push({ dir, name, content, truncated });
      snapshot.truncated ||= truncated;
      used += content.length;
    }
  }
  return snapshot;
}

/** Prompt section for a fallback run: the memory-instruction override plus the snapshot. */
export function renderFallbackMemoryBridge(input: {
  harness: Exclude<AiFailoverHarness, "claude_local">;
  queuePath: string;
  snapshot: MemorySnapshot | null;
}) {
  const lines = [
    "## Memory bridge (fallback run)",
    "",
    `This run is on ${AI_FAILOVER_CROSS_HARNESS_LABELS[input.harness]} because this agent's Claude accounts are out of quota. ` +
      "Claude auto-memory is not available here. **This section overrides any instruction to use harness auto-memory.**",
    "",
    "- Treat the snapshot below as your memory. It is read-only: do not edit files under `~/.claude`.",
    `- To save a durable fact, append it to \`${input.queuePath}\` (create it if missing) as one bullet: ` +
      "`- [YYYY-MM-DD] <fact>. Why: <reason>`. The next Claude run merges it into auto-memory.",
  ];
  if (input.snapshot) {
    lines.push("", "### Your memory (read-only snapshot)");
    if (input.snapshot.files.length === 0) lines.push("", "_No saved memories yet._");
    for (const file of input.snapshot.files) {
      lines.push("", `#### ${file.name}`, "", file.content.trimEnd());
      if (file.truncated) lines.push("", `_(truncated; full file: ${path.join(file.dir, file.name)})_`);
    }
    if (input.snapshot.truncated) lines.push("", "_Snapshot capped for size; read the files above for more._");
  }
  return lines.join("\n");
}

const MERGE_PROMPT_MAX_CHARS = 8_000;

/** Prompt section for the next Claude run when fallback runs queued facts; null when the queue is empty. */
export async function renderPendingFallbackMemoryMerge(queuePath: string): Promise<string | null> {
  const raw = await readRegularFile(queuePath);
  if (!raw || raw.trim().length === 0) return null;
  const body = raw.length > MERGE_PROMPT_MAX_CHARS
    ? `${raw.slice(0, MERGE_PROMPT_MAX_CHARS).trimEnd()}\n\n_(truncated; read the file for the rest)_`
    : raw.trimEnd();
  return [
    "## Memory written during fallback runs",
    "",
    `While Claude was unavailable, fallback runs on another harness queued these facts in \`${queuePath}\`. ` +
      "Before other work, merge each one into your auto-memory: update existing memories instead of duplicating, " +
      `and drop anything wrong or already recorded. Then delete \`${queuePath}\`.`,
    "",
    body,
  ].join("\n");
}

function appendHandoffSection(context: Record<string, unknown>, section: string) {
  const existing = typeof context.paperclipSessionHandoffMarkdown === "string" ? context.paperclipSessionHandoffMarkdown.trim() : "";
  context.paperclipSessionHandoffMarkdown = existing ? `${existing}\n\n${section}` : section;
}

/**
 * Add the memory bridge to a run's prompt (via the session handoff note every
 * local adapter renders). Fallback runs get the memory-instruction override and,
 * on a fresh session, the snapshot; Claude runs get the merge prompt while the
 * write-back queue has content. Only agents whose memory is Claude auto-memory.
 */
export async function applyFailoverMemoryBridge(input: {
  context: Record<string, unknown>;
  agentId: string;
  ownAdapterType: string;
  crossHarnessFailover: { harness: Exclude<AiFailoverHarness, "claude_local">; ownAdapterConfig: Record<string, unknown> } | null;
  /** A resumed session already received the snapshot in its first prompt. */
  resumedSession: boolean;
}) {
  delete input.context.paperclipMemoryBridge;
  if (!input.ownAdapterType.startsWith("claude")) return;
  const agentHome = resolveDefaultAgentWorkspaceDir(input.agentId);
  const queuePath = fallbackMemoryQueuePath(agentHome);
  if (input.crossHarnessFailover) {
    const { harness, ownAdapterConfig } = input.crossHarnessFailover;
    const workspace = (input.context.paperclipWorkspace ?? {}) as { cwd?: unknown; source?: unknown };
    const dirs = claudeMemoryDirsForRun({
      runCwd: claudeRunCwd(ownAdapterConfig, workspace),
      agentDefaultCwd: claudeRunCwd(ownAdapterConfig, {}) ?? agentHome,
    });
    const snapshot = input.resumedSession ? null : await readClaudeMemorySnapshot(dirs);
    // The queue's directory must exist for the fallback CLI to append to it.
    await fs.mkdir(path.dirname(queuePath), { recursive: true }).catch(() => undefined);
    appendHandoffSection(input.context, renderFallbackMemoryBridge({ harness, queuePath, snapshot }));
    input.context.paperclipMemoryBridge = {
      mode: "fallback", harness, queuePath, memoryDirs: dirs,
      snapshotFiles: snapshot?.files.map((file) => file.name) ?? null,
    };
    return;
  }
  const merge = await renderPendingFallbackMemoryMerge(queuePath);
  if (!merge) return;
  appendHandoffSection(input.context, merge);
  input.context.paperclipMemoryBridge = { mode: "merge", queuePath };
}
