import { describe, expect, it } from "vitest";
import { legacyExecutionNeedsReconciliation, legacyRepairSuppressedResult } from "./legacy-execution-recovery.js";
import { readRunCancellation } from "./run-cancellation.js";

// COM-550 / PRI-9: the dispatch gate cancelled an empty disposition-repair run
// before its adapter started. Recorded without a receipt, it was held for
// reconciliation, and the founder's next message waited on an open card.
describe("legacy disposition-repair suppression", () => {
  const base = { runtimeMode: "legacy" as const, status: "cancelled" as const,
    errorCode: "legacy_disposition_repair_suppressed" };

  it("records a run that never needs reconciliation", () => {
    const resultJson = legacyRepairSuppressedResult("recorded_disposition", new Date("2026-12-01T16:35:48Z"));
    expect(legacyExecutionNeedsReconciliation({ ...base, resultJson })).toBe(false);
    expect(readRunCancellation(resultJson)).toMatchObject({ expected: true, source: "control_plane" });
  });

  it("still holds the same run without the receipt", () => {
    expect(legacyExecutionNeedsReconciliation({ ...base, resultJson: null })).toBe(true);
  });
});
