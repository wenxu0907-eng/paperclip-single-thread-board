import { describe, expect, it } from "vitest";
import type { AiManagedConnectionSummary } from "@paperclipai/shared";
import {
  aiFailoverSettingFromMode,
  aiFailoverStatusChip,
  eligibleAiFailoverConnections,
  formatAiFailoverResetTime,
  hasAiFailoverOwnSetupMember,
  moveAiFailoverMemberId,
  toggleAiFailoverCustomMember,
} from "./ai-connection-failover";

const now = new Date(2026, 10, 30, 9, 0);

describe("aiFailoverStatusChip", () => {
  it("formats each status", () => {
    expect(aiFailoverStatusChip({ status: "active", exhaustedUntil: null, lastError: null }, now)).toEqual({ label: "Active", tone: "green", detail: null });
    expect(aiFailoverStatusChip({ status: "disabled", exhaustedUntil: null, lastError: "x" }, now)).toEqual({ label: "Disabled", tone: "grey", detail: null });
    expect(aiFailoverStatusChip({ status: "needs_attention", exhaustedUntil: null, lastError: "Invalid key" }, now)).toEqual({ label: "Needs attention", tone: "red", detail: "Invalid key" });
    const until = new Date(2026, 10, 30, 14, 5).toISOString();
    expect(aiFailoverStatusChip({ status: "exhausted", exhaustedUntil: until, lastError: null }, now)).toMatchObject({ label: "Exhausted until 14:05", tone: "amber" });
  });

  it("adds a short date when the reset is not today", () => {
    const tomorrow = new Date(2026, 11, 1, 3, 7).toISOString();
    const label = formatAiFailoverResetTime(tomorrow, now);
    expect(label.endsWith(" 03:07")).toBe(true);
    expect(label).not.toBe("03:07");
    expect(formatAiFailoverResetTime(new Date(2026, 10, 30, 23, 59).toISOString(), now)).toBe("23:59");
  });
});

describe("moveAiFailoverMemberId", () => {
  it("swaps neighbours and refuses out-of-range moves", () => {
    expect(moveAiFailoverMemberId(["a", "b", "c"], "b", -1)).toEqual(["b", "a", "c"]);
    expect(moveAiFailoverMemberId(["a", "b", "c"], "b", 1)).toEqual(["a", "c", "b"]);
    expect(moveAiFailoverMemberId(["a", "b", "c"], "a", -1)).toBeNull();
    expect(moveAiFailoverMemberId(["a", "b", "c"], "c", 1)).toBeNull();
    expect(moveAiFailoverMemberId(["a"], "z", 1)).toBeNull();
  });
});

describe("custom order", () => {
  it("keeps company order when toggling", () => {
    expect(toggleAiFailoverCustomMember(["a", "b", "c"], ["c"], "a", true)).toEqual(["a", "c"]);
    expect(toggleAiFailoverCustomMember(["a", "b", "c"], ["a", "c"], "a", false)).toEqual(["c"]);
  });

  it("builds settings from a mode", () => {
    expect(aiFailoverSettingFromMode("off", { mode: "custom", memberIds: ["a"] }, ["a", "b"])).toEqual({ mode: "off" });
    expect(aiFailoverSettingFromMode("custom", { mode: "off" }, ["a", "b"])).toEqual({ mode: "custom", memberIds: ["a", "b"] });
    expect(aiFailoverSettingFromMode("custom", { mode: "custom", memberIds: ["b"] }, ["a", "b"])).toEqual({ mode: "custom", memberIds: ["b"] });
  });
});

describe("eligibility", () => {
  const connection = (id: string, provider: string) => ({ id, grantId: `g-${id}`, provider }) as unknown as AiManagedConnectionSummary;
  it("offers unused anthropic connections only", () => {
    const result = eligibleAiFailoverConnections(
      [connection("1", "anthropic"), connection("2", "openai"), connection("3", "anthropic")],
      [{ connectionId: "3", grantId: "g-3" }, { connectionId: null, grantId: null }],
    );
    expect(result.map((c) => c.id)).toEqual(["1"]);
    expect(hasAiFailoverOwnSetupMember([{ connectionId: null }])).toBe(true);
    expect(hasAiFailoverOwnSetupMember([{ connectionId: "1" }])).toBe(false);
  });
});
