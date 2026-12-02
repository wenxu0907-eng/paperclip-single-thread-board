import { describe, expect, it } from "vitest";
import {
  aiFailoverLineage,
  createAiFailoverMemberSchema,
  deriveAiFailoverMemberStatus,
  isAiFailoverCrossHarness,
  normalizeAiFailoverHarness,
  orderAiFailoverMembersForAgent,
  readSubscriptionFailoverSetting,
  selectAiFailoverMember,
  type SelectableAiFailoverMember,
} from "./ai-connection-failover.js";

const now = new Date("2026-11-30T12:00:00.000Z");
const own = "00000000-0000-4000-8000-000000000001";
const kimi = "00000000-0000-4000-8000-000000000002";
const deepseek = "00000000-0000-4000-8000-000000000003";

function member(id: string, position: number, overrides: Partial<SelectableAiFailoverMember> = {}): SelectableAiFailoverMember {
  return { id, position, enabled: true, needsAttention: false, exhaustedUntil: null, ...overrides };
}

describe("readSubscriptionFailoverSetting", () => {
  it("defaults to off for missing or malformed settings", () => {
    expect(readSubscriptionFailoverSetting(undefined)).toEqual({ mode: "off" });
    expect(readSubscriptionFailoverSetting({ subscriptionFailover: { mode: "sometimes" } })).toEqual({ mode: "off" });
  });

  it("accepts the shorthand string and the object form", () => {
    expect(readSubscriptionFailoverSetting({ subscriptionFailover: "company_order" })).toEqual({ mode: "company_order" });
    expect(readSubscriptionFailoverSetting({ subscriptionFailover: { mode: "custom", memberIds: [kimi] } }))
      .toEqual({ mode: "custom", memberIds: [kimi] });
  });
});

describe("deriveAiFailoverMemberStatus", () => {
  it("ranks disabled over needs-attention over exhausted, and a passed reset is active", () => {
    expect(deriveAiFailoverMemberStatus(member(own, 0, { enabled: false, needsAttention: true }), now)).toBe("disabled");
    expect(deriveAiFailoverMemberStatus(member(own, 0, { needsAttention: true }), now)).toBe("needs_attention");
    expect(deriveAiFailoverMemberStatus(member(own, 0, { exhaustedUntil: "2026-11-30T13:00:00.000Z" }), now)).toBe("exhausted");
    expect(deriveAiFailoverMemberStatus(member(own, 0, { exhaustedUntil: "2026-11-30T11:00:00.000Z" }), now)).toBe("active");
  });
});

describe("ordering and selection", () => {
  const all = [member(deepseek, 2), member(own, 0), member(kimi, 1)];

  it("returns nothing when failover is off and follows company or custom order otherwise", () => {
    expect(orderAiFailoverMembersForAgent(all, { mode: "off" })).toEqual([]);
    expect(orderAiFailoverMembersForAgent(all, { mode: "company_order" }).map((m) => m.id)).toEqual([own, kimi, deepseek]);
    expect(orderAiFailoverMembersForAgent(all, { mode: "custom", memberIds: [deepseek, "missing", own] }).map((m) => m.id))
      .toEqual([deepseek, own]);
  });

  it("picks the first usable member, skipping exhausted and excluded ones, else null", () => {
    const ordered = [member(own, 0, { exhaustedUntil: "2026-11-30T17:00:00.000Z" }), member(kimi, 1), member(deepseek, 2)];
    expect(selectAiFailoverMember(ordered, now)?.id).toBe(kimi);
    expect(selectAiFailoverMember(ordered, now, { excludeIds: new Set([kimi]) })?.id).toBe(deepseek);
    expect(selectAiFailoverMember([member(own, 0, { needsAttention: true })], now)).toBeNull();
  });
});

describe("aiFailoverLineage", () => {
  it("groups the agent's own setup and separates each connection grant", () => {
    expect(aiFailoverLineage(null)).toBe("default");
    expect(aiFailoverLineage({ connectionId: null, grantId: null })).toBe("default");
    expect(aiFailoverLineage({ connectionId: "c", grantId: "g" })).toBe("connection:c:g");
  });
});

describe("cross-harness members (COM-546)", () => {
  it("gives each CLI harness its own session lineage, separate from the agent's own setup", () => {
    expect(aiFailoverLineage({ connectionId: null, grantId: null, harness: "codex_local" })).toBe("harness:codex_local");
    expect(aiFailoverLineage({ connectionId: null, grantId: null, harness: "gemini_local" })).toBe("harness:gemini_local");
    expect(aiFailoverLineage({ connectionId: null, grantId: null, harness: "claude_local" })).toBe("default");
    expect(aiFailoverLineage({ connectionId: null, grantId: null })).toBe("default");
  });

  it("treats unknown harness values as Claude Code", () => {
    expect(normalizeAiFailoverHarness("codex_local")).toBe("codex_local");
    expect(normalizeAiFailoverHarness("cursor_local")).toBe("claude_local");
    expect(normalizeAiFailoverHarness(undefined)).toBe("claude_local");
    expect(isAiFailoverCrossHarness("gemini_local")).toBe(true);
    expect(isAiFailoverCrossHarness(null)).toBe(false);
  });

  it("only accepts local-login members for Codex and Gemini", () => {
    expect(createAiFailoverMemberSchema.safeParse({ harness: "codex_local" }).success).toBe(true);
    expect(createAiFailoverMemberSchema.safeParse({ harness: "gemini_local", connectionId: kimi, grantId: deepseek }).success).toBe(false);
    expect(createAiFailoverMemberSchema.safeParse({ harness: "claude_local", connectionId: kimi, grantId: deepseek }).success).toBe(true);
  });
});
