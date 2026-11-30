import { describe, expect, it } from "vitest";
import {
  deriveModelSubscriptionStatus,
  orderSubscriptionsForAgent,
  readSubscriptionFailoverSetting,
  selectModelSubscription,
  type SelectableModelSubscription,
} from "./model-subscriptions.js";

const now = new Date("2026-11-30T12:00:00.000Z");

function sub(id: string, priority: number, overrides: Partial<SelectableModelSubscription> = {}): SelectableModelSubscription {
  return {
    id,
    priority,
    runtime: "claude_local",
    enabled: true,
    needsAttention: false,
    exhaustedUntil: null,
    ...overrides,
  };
}

const claude = "00000000-0000-4000-8000-000000000001";
const kimi = "00000000-0000-4000-8000-000000000002";
const deepseek = "00000000-0000-4000-8000-000000000003";

describe("readSubscriptionFailoverSetting", () => {
  it("defaults to off for missing or malformed settings", () => {
    expect(readSubscriptionFailoverSetting(undefined)).toEqual({ mode: "off" });
    expect(readSubscriptionFailoverSetting({})).toEqual({ mode: "off" });
    expect(readSubscriptionFailoverSetting({ subscriptionFailover: { mode: "sometimes" } })).toEqual({ mode: "off" });
  });

  it("accepts the shorthand string and the object form", () => {
    expect(readSubscriptionFailoverSetting({ subscriptionFailover: "company_order" })).toEqual({ mode: "company_order" });
    expect(readSubscriptionFailoverSetting({ subscriptionFailover: { mode: "custom", subscriptionIds: [kimi] } }))
      .toEqual({ mode: "custom", subscriptionIds: [kimi] });
  });
});

describe("deriveModelSubscriptionStatus", () => {
  it("ranks disabled over needs-attention over exhausted", () => {
    expect(deriveModelSubscriptionStatus(sub(claude, 0, { enabled: false, needsAttention: true }), now)).toBe("disabled");
    expect(deriveModelSubscriptionStatus(sub(claude, 0, { needsAttention: true }), now)).toBe("needs_attention");
    expect(deriveModelSubscriptionStatus(sub(claude, 0, { exhaustedUntil: "2026-11-30T13:00:00.000Z" }), now)).toBe("exhausted");
  });

  it("treats a passed reset time as active again", () => {
    expect(deriveModelSubscriptionStatus(sub(claude, 0, { exhaustedUntil: "2026-11-30T11:59:59.000Z" }), now)).toBe("active");
  });
});

describe("subscription ordering and selection", () => {
  const all = [sub(deepseek, 2), sub(claude, 0), sub(kimi, 1), sub("other", 3, { runtime: "codex_local" })];

  it("returns nothing when failover is off", () => {
    expect(orderSubscriptionsForAgent(all, { mode: "off" }, "claude_local")).toEqual([]);
  });

  it("follows company priority and drops other runtimes", () => {
    expect(orderSubscriptionsForAgent(all, { mode: "company_order" }, "claude_local").map((s) => s.id))
      .toEqual([claude, kimi, deepseek]);
  });

  it("follows a custom subset order and ignores unknown ids", () => {
    expect(
      orderSubscriptionsForAgent(all, { mode: "custom", subscriptionIds: [deepseek, "missing", claude] }, "claude_local")
        .map((s) => s.id),
    ).toEqual([deepseek, claude]);
  });

  it("picks the first usable subscription, skipping exhausted and excluded ones", () => {
    const ordered = [
      sub(claude, 0, { exhaustedUntil: "2026-11-30T17:00:00.000Z" }),
      sub(kimi, 1),
      sub(deepseek, 2),
    ];
    expect(selectModelSubscription(ordered, now)?.id).toBe(kimi);
    expect(selectModelSubscription(ordered, now, { excludeIds: new Set([kimi]) })?.id).toBe(deepseek);
  });

  it("returns null when every subscription is unusable", () => {
    const ordered = [
      sub(claude, 0, { exhaustedUntil: "2026-11-30T17:00:00.000Z" }),
      sub(kimi, 1, { needsAttention: true }),
      sub(deepseek, 2, { enabled: false }),
    ];
    expect(selectModelSubscription(ordered, now)).toBeNull();
  });
});
