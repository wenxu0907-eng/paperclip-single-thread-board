import { describe, expect, it } from "vitest";
import {
  formatExhaustedUntil,
  formatModelSubscriptionStatus,
  moveSubscriptionId,
  toggleCustomSubscription,
} from "./model-subscriptions";

describe("formatModelSubscriptionStatus", () => {
  const now = new Date(2026, 10, 30, 9, 0);

  it("maps active and disabled", () => {
    expect(formatModelSubscriptionStatus({ status: "active", exhaustedUntil: null, lastQuotaError: null }, now))
      .toEqual({ label: "Active", tone: "green", detail: null });
    expect(formatModelSubscriptionStatus({ status: "disabled", exhaustedUntil: null, lastQuotaError: "x" }, now))
      .toEqual({ label: "Disabled", tone: "grey", detail: null });
  });

  it("shows exhausted time today without a date", () => {
    const until = new Date(2026, 10, 30, 14, 5).toISOString();
    const chip = formatModelSubscriptionStatus({ status: "exhausted", exhaustedUntil: until, lastQuotaError: null }, now);
    expect(chip.label).toBe("Exhausted until 14:05");
    expect(chip.tone).toBe("amber");
  });

  it("includes the date when exhausted past today", () => {
    const until = new Date(2026, 11, 1, 3, 30).toISOString();
    expect(formatExhaustedUntil(until, now)).toMatch(/03:30$/);
    expect(formatExhaustedUntil(until, now)).not.toBe("03:30");
  });

  it("surfaces the last quota error for needs attention", () => {
    expect(
      formatModelSubscriptionStatus({ status: "needs_attention", exhaustedUntil: null, lastQuotaError: "401 invalid key" }, now),
    ).toEqual({ label: "Needs attention", tone: "red", detail: "401 invalid key" });
  });
});

describe("moveSubscriptionId", () => {
  it("moves within bounds and rejects out of bounds", () => {
    expect(moveSubscriptionId(["a", "b", "c"], 1, -1)).toEqual(["b", "a", "c"]);
    expect(moveSubscriptionId(["a", "b", "c"], 1, 1)).toEqual(["a", "c", "b"]);
    expect(moveSubscriptionId(["a", "b"], 0, -1)).toBeNull();
    expect(moveSubscriptionId(["a", "b"], 1, 1)).toBeNull();
  });
});

describe("toggleCustomSubscription", () => {
  it("keeps the selection in company order", () => {
    expect(toggleCustomSubscription(["a", "b", "c"], ["c"], "a", true)).toEqual(["a", "c"]);
    expect(toggleCustomSubscription(["a", "b", "c"], ["a", "c"], "a", false)).toEqual(["c"]);
  });
});
