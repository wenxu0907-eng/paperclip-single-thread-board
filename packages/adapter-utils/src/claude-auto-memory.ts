import path from "node:path";

/**
 * The auto-memory dir a Claude run should use, or null to leave Claude's
 * default (`~/.claude/projects/<encoded cwd>/memory`) alone.
 *
 * Claude keys auto-memory by the cwd a run starts in, so a per-task directory
 * would give the agent a fresh memory on every task: nothing learned on one
 * task is recalled on the next, and the Memories tab sees none of it. The
 * server sets `paperclipWorkspace.claudeAgentMemoryDir` only for those runs,
 * to the agent's one memory dir (the same dir the Memories tab reads). Shared
 * project and agent-home runs get no value and keep the default, which is
 * already shared.
 */
export function resolveClaudeAutoMemoryDirectory(paperclipWorkspace: unknown): string | null {
  if (!paperclipWorkspace || typeof paperclipWorkspace !== "object" || Array.isArray(paperclipWorkspace)) {
    return null;
  }
  const dir = (paperclipWorkspace as Record<string, unknown>).claudeAgentMemoryDir;
  if (typeof dir !== "string" || !dir.trim() || !path.isAbsolute(dir.trim())) return null;
  return path.resolve(dir.trim());
}
