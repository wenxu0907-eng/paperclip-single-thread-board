import { describe, expect, it } from "vitest";
import {
  applyModelSubscriptionToAdapterConfig,
  modelSubscriptionSessionLineage,
} from "../services/model-subscriptions.ts";
import { classifyAdapterFailureForRecovery } from "../services/recovery/service.ts";

describe("applyModelSubscriptionToAdapterConfig", () => {
  const agentConfig = {
    model: "claude-opus-4-1",
    effort: "high",
    env: {
      ANTHROPIC_API_KEY: "sk-ant-agent",
      ANTHROPIC_BASE_URL: "https://proxy.example.com",
      GH_TOKEN: "gh-token",
    },
  };

  it("points Claude Code at the provider endpoint with the bearer token and model", () => {
    const next = applyModelSubscriptionToAdapterConfig({
      config: agentConfig,
      subscription: { provider: "kimi", baseUrl: "https://api.moonshot.ai/anthropic", model: "kimi-k2.5" },
      apiKey: "sk-kimi",
      hostEnv: {},
    });
    expect(next.model).toBe("kimi-k2.5");
    expect(next.effort).toBe("high");
    expect(next.env).toEqual({
      GH_TOKEN: "gh-token",
      ANTHROPIC_BASE_URL: "https://api.moonshot.ai/anthropic",
      ANTHROPIC_AUTH_TOKEN: "sk-kimi",
      ANTHROPIC_MODEL: "kimi-k2.5",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "kimi-k2.5",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "kimi-k2.5",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "kimi-k2.5",
      ANTHROPIC_SMALL_FAST_MODEL: "kimi-k2.5",
      CLAUDE_CODE_SUBAGENT_MODEL: "kimi-k2.5",
    });
    // Input is not mutated.
    expect(agentConfig.env.ANTHROPIC_API_KEY).toBe("sk-ant-agent");
  });

  it("blanks a host-level Anthropic API key so it can't override the provider token", () => {
    const next = applyModelSubscriptionToAdapterConfig({
      config: {},
      subscription: { provider: "deepseek", baseUrl: "https://api.deepseek.com/anthropic", model: "deepseek-chat" },
      apiKey: "sk-ds",
      hostEnv: { ANTHROPIC_API_KEY: "sk-ant-host" },
    });
    expect((next.env as Record<string, string>).ANTHROPIC_API_KEY).toBe("");
  });

  it("uses the machine's Claude login: strips endpoint and keys, keeps the agent's model", () => {
    const next = applyModelSubscriptionToAdapterConfig({
      config: agentConfig,
      subscription: { provider: "anthropic_login", baseUrl: null, model: null },
      apiKey: null,
      hostEnv: {},
    });
    expect(next.model).toBe("claude-opus-4-1");
    expect(next.env).toEqual({ GH_TOKEN: "gh-token" });
  });

  it("refuses a keyed provider with no key", () => {
    expect(() => applyModelSubscriptionToAdapterConfig({
      config: {},
      subscription: { provider: "glm", baseUrl: "https://api.z.ai/api/anthropic", model: "glm-4.6" },
      apiKey: null,
      hostEnv: {},
    })).toThrow(/API key/);
  });
});

describe("modelSubscriptionSessionLineage", () => {
  it("groups no subscription with the local Claude login and separates keyed ones", () => {
    expect(modelSubscriptionSessionLineage(null)).toBe("anthropic");
    expect(modelSubscriptionSessionLineage({ id: "a", provider: "anthropic_login" })).toBe("anthropic");
    expect(modelSubscriptionSessionLineage({ id: "k", provider: "kimi" })).toBe("subscription:k");
  });
});

describe("recovery classifier", () => {
  it("treats third-party out-of-balance failures as provider quota", () => {
    const classification = classifyAdapterFailureForRecovery(
      {
        errorCode: "adapter_failed",
        error: 'API Error: 402 {"error":{"message":"Insufficient Balance"}}',
        resultJson: null,
      },
      new Date("2026-11-30T12:00:00.000Z"),
    );
    expect(classification).toMatchObject({ kind: "provider_quota" });
  });
});
