import { describe, expect, it } from "vitest";
import { resolveClaudeAutoMemoryDirectory } from "./claude-auto-memory.js";

const memoryDir = "/home/u/.claude/projects/-home-u--paperclip-workspaces-agent-1/memory";

describe("resolveClaudeAutoMemoryDirectory", () => {
  it("pins to the memory dir the server set", () => {
    expect(resolveClaudeAutoMemoryDirectory({ claudeAgentMemoryDir: memoryDir })).toBe(memoryDir);
  });

  it("leaves Claude's default when the server set none", () => {
    expect(resolveClaudeAutoMemoryDirectory({ claudeAgentMemoryDir: null })).toBeNull();
    expect(resolveClaudeAutoMemoryDirectory({})).toBeNull();
    expect(resolveClaudeAutoMemoryDirectory(undefined)).toBeNull();
  });

  it("ignores a relative memory dir", () => {
    expect(resolveClaudeAutoMemoryDirectory({ claudeAgentMemoryDir: "relative/memory" })).toBeNull();
  });
});
