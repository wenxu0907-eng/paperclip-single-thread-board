import { describe, expect, it } from "vitest";
import { detectAnthropicCompatibleBiller, isThirdPartyProviderQuotaText } from "./provider-quota-patterns.js";

describe("isThirdPartyProviderQuotaText", () => {
  it.each([
    ["DeepSeek 402", 'API Error: 402 {"error":{"message":"Insufficient Balance","type":"unknown_error"}}'],
    ["Moonshot quota", '{"error":{"type":"exceeded_current_quota_error","message":"Your account is suspended"}}'],
    ["Moonshot balance", "Your account org-123 is suspended due to insufficient balance, please recharge"],
    ["Z.ai 1113", '{"error":{"code":"1113","message":"Insufficient balance or no resource package. Please recharge."}}'],
    ["Z.ai 1308", '{"error":{"code":"1308","message":"Usage limit reached for 5 hour. Your limit will reset at 2026-11-30 18:00:00"}}'],
    ["Z.ai 1310", '{"error":{"code":"1310","message":"Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-12-07"}}'],
    ["Kimi coding plan", "You've reached your usage limit for this billing cycle."],
  ])("recognises %s", (_label, text) => {
    expect(isThirdPartyProviderQuotaText(text)).toBe(true);
  });

  it.each([
    ["a plain rate limit", "429 Too Many Requests: rate_limit_reached_error"],
    ["an unrelated line number", "TypeError at src/index.ts:402:17"],
    ["an auth failure", "401 Invalid Authentication"],
    ["empty", ""],
  ])("does not treat %s as quota", (_label, text) => {
    expect(isThirdPartyProviderQuotaText(text)).toBe(false);
  });
});

describe("detectAnthropicCompatibleBiller", () => {
  it("labels known providers by host", () => {
    expect(detectAnthropicCompatibleBiller("https://api.moonshot.ai/anthropic")).toBe("moonshot");
    expect(detectAnthropicCompatibleBiller("https://api.deepseek.com/anthropic")).toBe("deepseek");
    expect(detectAnthropicCompatibleBiller("https://api.z.ai/api/anthropic")).toBe("zai");
    expect(detectAnthropicCompatibleBiller("https://open.bigmodel.cn/api/anthropic")).toBe("zai");
  });

  it("keeps Anthropic itself and empty values unlabelled, and flags other endpoints", () => {
    expect(detectAnthropicCompatibleBiller(undefined)).toBeNull();
    expect(detectAnthropicCompatibleBiller("https://api.anthropic.com")).toBeNull();
    expect(detectAnthropicCompatibleBiller("not a url")).toBeNull();
    expect(detectAnthropicCompatibleBiller("https://llm.example.com/anthropic")).toBe("anthropic_compatible");
  });
});
