import { describe, expect, it } from "vitest";
import {
  aiFailoverLineage,
  deriveAiFailoverMemberStatus,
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
