import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyFailoverMemoryBridge,
  buildCrossHarnessAdapterConfig,
  claudeRunCwd,
  readClaudeMemorySnapshot,
  renderPendingFallbackMemoryMerge,
  stripCrossHarnessOverrides,
} from "./ai-connection-failover-harness.js";
import { harnessMemoryDirForCwd } from "./agent-memory-files.js";
import { resolveDefaultAgentWorkspaceDir } from "../home-paths.js";

describe("buildCrossHarnessAdapterConfig", () => {
  const claudeConfig = {
    cwd: "/work/repo", instructionsFilePath: "/i/AGENTS.md", instructionsBundleMode: "managed",
    paperclipSkillSync: { desiredSkills: ["a"] }, timeoutSec: 0, graceSec: 15,
    model: "claude-opus-4-1", effort: "high", dangerouslySkipPermissions: true, command: "claude", extraArgs: ["--chrome"], engine: "acp",
    env: { ANTHROPIC_BASE_URL: "https://x", ANTHROPIC_AUTH_TOKEN: "t", CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CONFIG_DIR: "/c", TEAM_TOKEN: "keep" },
  };

  it("keeps harness-neutral settings and drops Claude-only ones", () => {
    const codex = buildCrossHarnessAdapterConfig(claudeConfig, "codex_local", "gpt-5.3-codex");
    expect(codex).toEqual({
      cwd: "/work/repo", instructionsFilePath: "/i/AGENTS.md", instructionsBundleMode: "managed",
      paperclipSkillSync: { desiredSkills: ["a"] }, timeoutSec: 0, graceSec: 15,
      model: "gpt-5.3-codex", env: { TEAM_TOKEN: "keep" },
    });
  });

  it("forces Gemini onto the ACP engine and leaves the model to the CLI default when unset", () => {
    const gemini = buildCrossHarnessAdapterConfig({ ...claudeConfig, engine: "cli" }, "gemini_local", null);
    expect(gemini.engine).toBe("acp");
    expect(gemini.model).toBeUndefined();
    expect(gemini.command).toBeUndefined();
  });

  it("strips harness-specific issue overrides", () => {
    expect(stripCrossHarnessOverrides({ model: "claude-sonnet-4-5", effort: "low", timeoutSec: 60 })).toEqual({ timeoutSec: 60 });
  });
});

describe("claudeRunCwd", () => {
  it("mirrors the claude_local adapter's working-dir choice", () => {
    expect(claudeRunCwd({}, { cwd: "/ws/project", source: "project_primary" })).toBe("/ws/project");
    expect(claudeRunCwd({ cwd: "/custom" }, { cwd: "/agent/home", source: "agent_home" })).toBe("/custom");
    expect(claudeRunCwd({ cwd: "/custom" }, { cwd: "/ws/project", source: "project_primary" })).toBe("/ws/project");
    expect(claudeRunCwd({}, {})).toBeNull();
    expect(claudeRunCwd({ cwd: "relative/path" }, {})).toBeNull();
  });
});

describe("memory bridge", () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "memory-bridge-"));
    vi.stubEnv("PAPERCLIP_HOME", path.join(root, "paperclip"));
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "bridge-test");
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(root, "claude"));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  async function writeMemory(dir: string, files: Record<string, string>) {
    await fs.mkdir(dir, { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      await fs.writeFile(path.join(dir, name), content);
      // Distinct mtimes so "newest first" is deterministic.
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  }

  it("snapshots MEMORY.md, then the files it links, then the rest newest first, within the cap", async () => {
    const dir = path.join(root, "mem");
    await writeMemory(dir, {
      "linked.md": "linked fact",
      "old.md": "old fact",
      "new.md": "new fact",
      "MEMORY.md": "- [Linked](linked.md) — hook\n",
      "notes.txt": "not memory",
    });
    const snapshot = await readClaudeMemorySnapshot([dir]);
    expect(snapshot.files.map((file) => file.name)).toEqual(["MEMORY.md", "linked.md", "new.md", "old.md"]);
    expect(snapshot.truncated).toBe(false);

    const capped = await readClaudeMemorySnapshot([dir], { maxChars: 40, maxFileChars: 20 });
    expect(capped.truncated).toBe(true);
    expect(capped.files.reduce((sum, file) => sum + file.content.length, 0)).toBeLessThanOrEqual(40);
  });

  it("returns no merge prompt while the queue is missing or blank", async () => {
    const queue = path.join(root, "queue.md");
    expect(await renderPendingFallbackMemoryMerge(queue)).toBeNull();
    await fs.writeFile(queue, "  \n");
    expect(await renderPendingFallbackMemoryMerge(queue)).toBeNull();
    await fs.writeFile(queue, "- [2026-12-01] fact\n");
    expect(await renderPendingFallbackMemoryMerge(queue)).toContain("- [2026-12-01] fact");
  });

  it("adds the override to resumed fallback sessions without repeating the snapshot", async () => {
    const agentId = "11111111-1111-4111-8111-111111111111";
    const agentHome = resolveDefaultAgentWorkspaceDir(agentId);
    await writeMemory(harnessMemoryDirForCwd(agentHome), { "MEMORY.md": "- remembered fact\n" });
    const fresh: Record<string, unknown> = { paperclipSessionHandoffMarkdown: "Prior handoff." };
    await applyFailoverMemoryBridge({
      context: fresh, agentId, ownAdapterType: "claude_local", resumedSession: false,
      crossHarnessFailover: { harness: "codex_local", ownAdapterConfig: {} },
    });
    const freshNote = String(fresh.paperclipSessionHandoffMarkdown);
    expect(freshNote.startsWith("Prior handoff.\n\n## Memory bridge (fallback run)")).toBe(true);
    expect(freshNote).toContain("- remembered fact");
    // The queue's folder exists so the fallback CLI can append to it.
    expect((await fs.stat(path.join(agentHome, "memory"))).isDirectory()).toBe(true);

    const resumed: Record<string, unknown> = {};
    await applyFailoverMemoryBridge({
      context: resumed, agentId, ownAdapterType: "claude_local", resumedSession: true,
      crossHarnessFailover: { harness: "gemini_local", ownAdapterConfig: {} },
    });
    expect(String(resumed.paperclipSessionHandoffMarkdown)).toContain("overrides any instruction to use harness auto-memory");
    expect(String(resumed.paperclipSessionHandoffMarkdown)).not.toContain("remembered fact");
  });

  it("does nothing for agents whose memory is not Claude auto-memory", async () => {
    const context: Record<string, unknown> = { paperclipMemoryBridge: { stale: true } };
    await applyFailoverMemoryBridge({
      context, agentId: "22222222-2222-4222-8222-222222222222", ownAdapterType: "codex_local", resumedSession: false,
      crossHarnessFailover: null,
    });
    expect(context).toEqual({});
  });
});
