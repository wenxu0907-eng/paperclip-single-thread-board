import { describe, expect, it } from "vitest";
import { PAPERCLIP_RUNNER_DEFAULT_MODELS } from "@paperclipai/adapter-utils";
import { claudeLocalReasoningEffortsForModel, DEFAULT_CLAUDE_LOCAL_MODEL, models, resolveClaudeModel } from "./index.js";
import { minimumClaudeCliVersionForModel } from "./server/cli-capabilities.js";

describe("Claude model defaults", () => {
  it.each([
    "claude-opus-5-5",
    "us.anthropic.claude-opus-5-5",
    "global.anthropic.claude-opus-5-5[1m]",
    "jp.anthropic.claude-opus-5-5",
    "au.anthropic.claude-opus-5-5",
  ])("requires a current CLI and offers all efforts for %s", (model) => {
    expect(minimumClaudeCliVersionForModel(model)).toBe("2.1.280");
    expect(claudeLocalReasoningEffortsForModel(model)).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  it.each([
    "claude-sonnet-5-5",
    "claude-sonnet-5-5[1m]",
    "us.anthropic.claude-sonnet-5-5",
    "global.anthropic.claude-sonnet-5-5[1m]",
  ])("requires CLI 2.1.284 and offers all efforts for %s", (model) => {
    expect(minimumClaudeCliVersionForModel(model)).toBe("2.1.284");
    expect(claudeLocalReasoningEffortsForModel(model)).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  it.each([
    ["claude-fable-5-2", "2.1.321"],
    ["global.anthropic.claude-fable-5-2", "2.1.321"],
    ["claude-opus-5-6", "2.1.354"],
    ["global.anthropic.claude-opus-5-6", "2.1.354"],
    ["claude-sonnet-5-6", "2.1.354"],
    ["global.anthropic.claude-sonnet-5-6", "2.1.354"],
    ["claude-haiku-5-5", "2.1.293"],
    ["us.anthropic.claude-haiku-5-5", "2.1.293"],
  ])("requires its CLI floor and offers all efforts for %s", (model, floor) => {
    expect(minimumClaudeCliVersionForModel(model)).toBe(floor);
    expect(claudeLocalReasoningEffortsForModel(model)).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  it("keeps model-specific Claude reasoning limits", () => {
    expect(claudeLocalReasoningEffortsForModel("claude-fable-5-1")).toContain("xhigh");
    expect(claudeLocalReasoningEffortsForModel("claude-sonnet-5")).toContain("max");
    expect(claudeLocalReasoningEffortsForModel("claude-sonnet-4-6")).toEqual(["low", "medium", "high", "max"]);
    expect(claudeLocalReasoningEffortsForModel("claude-sonnet-4-5")).toEqual(["low", "medium", "high"]);
    expect(claudeLocalReasoningEffortsForModel("claude-haiku-4-5")).toEqual([]);
    expect(claudeLocalReasoningEffortsForModel("custom-model")).toEqual(["low", "medium", "high"]);
  });

  it.each([undefined, null, "", "  "])("uses the newest Opus for an unset model (%j)", (model) => {
    expect(DEFAULT_CLAUDE_LOCAL_MODEL).toBe("claude-opus-5-6");
    expect(resolveClaudeModel(model)).toBe("claude-opus-5-6");
  });

  it("derives the default from the first Opus in the catalog", () => {
    expect(DEFAULT_CLAUDE_LOCAL_MODEL).toBe(models.find((model) => model.id.startsWith("claude-opus-"))?.id);
  });

  it("keeps the paperclip_runner Claude default in step with claude_local", () => {
    // adapter-utils cannot import this package, so its copy is guarded here.
    expect(PAPERCLIP_RUNNER_DEFAULT_MODELS.acpx).toBe(DEFAULT_CLAUDE_LOCAL_MODEL);
  });

  it("has a CLI floor for the default model", () => {
    expect(minimumClaudeCliVersionForModel(DEFAULT_CLAUDE_LOCAL_MODEL)).toBeTruthy();
  });

  it("keeps explicit model IDs ahead of environment overrides", () => {
    expect(resolveClaudeModel(" claude-sonnet-4-5 ", { ANTHROPIC_MODEL: "opus" }))
      .toBe("claude-sonnet-4-5");
    expect(resolveClaudeModel("", { ANTHROPIC_MODEL: " custom-model " })).toBe("custom-model");
  });

  it.each([
    { CLAUDE_CODE_USE_BEDROCK: "1" },
    { CLAUDE_CODE_USE_BEDROCK: "true" },
    { ANTHROPIC_BEDROCK_BASE_URL: "https://bedrock.example" },
    { CLAUDE_CODE_USE_VERTEX: "1" },
  ])("keeps provider-specific defaults for %j", (env) => {
    expect(resolveClaudeModel(undefined, env)).toBe("");
    expect(resolveClaudeModel("provider-model", env)).toBe("provider-model");
  });
});
