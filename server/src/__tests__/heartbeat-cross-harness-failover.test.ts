import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  activityLog,
  agentRuntimeState,
  agents,
  aiConnectionFailoverMembers,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { createIsolatedTestHome } from "./helpers/isolated-test-home.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { resolveDefaultAgentWorkspaceDir } from "../home-paths.ts";
import { harnessMemoryDirForCwd } from "../services/agent-memory-files.ts";

type ExecuteInput = {
  runId: string;
  adapterType: string;
  config: Record<string, unknown>;
  runtime: { sessionId: string | null; sessionParams: Record<string, unknown> | null };
  context: Record<string, unknown>;
};

const quotaResetAt = new Date(Date.now() + 3 * 60 * 60 * 1000);
const adapterCalls: ExecuteInput[] = [];
const adapterResponses: Array<Record<string, unknown>> = [];
const adapterExecute = vi.hoisted(() => vi.fn());

vi.mock("../adapters/index.js", () => {
  const adapterFor = (type: string) => ({
    type,
    execute: (input: Record<string, unknown>) => adapterExecute({ ...input, adapterType: type }),
    supportsLocalAgentJwt: false,
  });
  return { getServerAdapter: adapterFor, findActiveServerAdapter: adapterFor, runningProcesses: new Map() };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("heartbeat cross-harness failover with the memory bridge", () => {
  let stopDb: (() => Promise<void>) | null = null;
  let db!: ReturnType<typeof createDb>;
  let isolatedHome: ReturnType<typeof createIsolatedTestHome>;
  const heartbeats: ReturnType<typeof heartbeatService>[] = [];

  beforeAll(async () => {
    isolatedHome = createIsolatedTestHome();
    vi.stubEnv("PAPERCLIP_HOME", isolatedHome.home);
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "cross-harness-fixture");
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(isolatedHome.home, "claude-config"));
    const started = await startEmbeddedPostgresTestDatabase("heartbeat-cross-harness-failover");
    stopDb = started.cleanup;
    db = createDb(started.connectionString);
    adapterExecute.mockImplementation(async (input: ExecuteInput) => {
      adapterCalls.push(structuredClone({
        runId: input.runId,
        adapterType: input.adapterType,
        config: input.config,
        runtime: { sessionId: input.runtime.sessionId, sessionParams: input.runtime.sessionParams },
        context: input.context,
      }));
      const sessionId = `${input.adapterType}-session-${adapterCalls.length}`;
      return adapterResponses.shift() ?? {
        exitCode: 0, signal: null, timedOut: false,
        sessionParams: { sessionId }, sessionDisplayId: sessionId,
        provider: "test", model: "test-model",
      };
    });
  }, 60_000);

  afterEach(async () => {
    for (const heartbeat of heartbeats.splice(0)) await heartbeat.drainActiveRunExecutions();
    adapterExecute.mockClear();
    adapterCalls.length = 0;
    adapterResponses.length = 0;
  });

  afterAll(async () => {
    await db.$client.end();
    await stopDb?.();
    vi.unstubAllEnvs();
    isolatedHome?.cleanup();
  });

  async function seed(fallbackHarness: "codex_local" | "gemini_local") {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    const userId = `xh-user-${randomUUID().slice(0, 8)}`;
    const issuePrefix = `X${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Cross Harness Co", issuePrefix, defaultResponsibleUserId: userId });
    await db.insert(authUsers).values({ id: userId, name: "Owner", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "owner" });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Claude Coder", role: "engineer", status: "idle",
      adapterType: "claude_local",
      adapterConfig: {
        model: "claude-opus-4-1", effort: "high", dangerouslySkipPermissions: true, graceSec: 15,
        env: { ANTHROPIC_BASE_URL: "https://should-not-leak.example", TEAM_TOKEN: "keep-me" },
      },
      runtimeConfig: { subscriptionFailover: { mode: "company_order" } },
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId, companyId, title: "Ship the feature", status: "in_progress", priority: "medium",
      responsibleUserId: userId, assigneeAgentId: agentId, issueNumber: 1, identifier: `${issuePrefix}-1`,
    });
    const [ownSetup] = await db.insert(aiConnectionFailoverMembers).values({
      companyId, position: 0, label: "Claude Max (local login)",
    }).returning();
    const [fallback] = await db.insert(aiConnectionFailoverMembers).values({
      companyId, position: 1, harness: fallbackHarness, label: `${fallbackHarness} login`,
      model: fallbackHarness === "codex_local" ? "gpt-5.3-codex" : "gemini-2.5-pro",
    }).returning();
    // Claude auto-memory for the agent's default working dir (its home).
    const agentHome = resolveDefaultAgentWorkspaceDir(agentId);
    const memoryDir = harnessMemoryDirForCwd(agentHome);
    await fs.mkdir(memoryDir, { recursive: true });
    await fs.writeFile(path.join(memoryDir, "MEMORY.md"), "- [Deploy rule](deploy-rule.md) — never deploy on Fridays\n");
    await fs.writeFile(path.join(memoryDir, "deploy-rule.md"), "---\nname: deploy-rule\n---\nNever deploy on Fridays. Why: on-call is thin.\n");
    return { companyId, agentId, issueId, ownSetup: ownSetup!, fallback: fallback!, agentHome };
  }

  let tick: () => Promise<void> = async () => undefined;

  async function waitForRuns(agentId: string, count: number) {
    const settled = async () => {
      await tick();
      const rows = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
      expect(rows.filter((row) => ["succeeded", "failed"].includes(row.status)).length).toBeGreaterThanOrEqual(count);
      expect(rows.filter((row) => ["queued", "running"].includes(row.status)
        || (row.status === "scheduled_retry" && row.scheduledRetryReason === "model_subscription_failover"
        && (row.scheduledRetryAt?.getTime() ?? 0) <= Date.now()))).toHaveLength(0);
    };
    await vi.waitFor(settled, { timeout: 90_000, interval: 250 });
    await new Promise((resolve) => setTimeout(resolve, 500));
    await vi.waitFor(settled, { timeout: 90_000, interval: 250 });
    const rows = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    return rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  function startHeartbeat(agentId: string) {
    const heartbeat = heartbeatService(db);
    heartbeats.push(heartbeat);
    tick = async () => {
      const rows = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
      if (rows.some((row) => row.status === "running")) return;
      const lastFinished = Math.max(0, ...rows.map((row) => row.finishedAt?.getTime() ?? 0));
      if (Date.now() - lastFinished < 1_500) return;
      await heartbeat.promoteDueScheduledRetries(new Date());
      await heartbeat.resumeQueuedRuns();
    };
    return heartbeat;
  }

  function claudeQuotaFailure() {
    return {
      exitCode: 1, signal: null, timedOut: false,
      errorMessage: "You've hit your session limit · resets 5pm (UTC)",
      errorCode: "provider_quota", errorFamily: "provider_quota",
      retryNotBefore: quotaResetAt.toISOString(),
      sessionParams: { sessionId: "claude-session-0" }, sessionDisplayId: "claude-session-0",
      provider: "anthropic", model: "claude-opus-4-1",
    };
  }

  it("runs the task on Codex with the memory snapshot after a Claude quota failure, then merges on the way back", async () => {
    const { companyId, agentId, issueId, ownSetup, fallback, agentHome } = await seed("codex_local");
    adapterResponses.push(claudeQuotaFailure());
    const heartbeat = startHeartbeat(agentId);
    const first = await heartbeat.wakeup(agentId, { source: "on_demand", triggerDetail: "manual", contextSnapshot: { issueId, taskKey: issueId } });
    expect(first).not.toBeNull();

    const runs = await waitForRuns(agentId, 2);
    const failedRun = runs.find((row) => row.id === first!.id)!;
    const codexRun = runs.find((row) => row.retryOfRunId === failedRun.id)!;
    expect(failedRun.aiFailoverMemberId).toBe(ownSetup.id);
    expect(failedRun.effectiveAdapterType).toBeNull();
    expect(codexRun.status).toBe("succeeded");
    expect(codexRun.aiFailoverMemberId).toBe(fallback.id);
    expect(codexRun.effectiveAdapterType).toBe("codex_local");

    const claudeCall = adapterCalls.find((call) => call.runId === failedRun.id)!;
    const codexCall = adapterCalls.find((call) => call.runId === codexRun.id)!;
    expect(claudeCall.adapterType).toBe("claude_local");
    expect(codexCall.adapterType).toBe("codex_local");
    // Harness-neutral config carries over; Claude-only settings and env do not.
    expect(codexCall.config.model).toBe("gpt-5.3-codex");
    expect(codexCall.config.graceSec).toBe(15);
    expect(codexCall.config.effort).toBeUndefined();
    expect(codexCall.config.dangerouslySkipPermissions).toBeUndefined();
    const codexEnv = (codexCall.config.env ?? {}) as Record<string, unknown>;
    expect(codexEnv.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(codexEnv.TEAM_TOKEN).toBe("keep-me");
    expect(codexCall.runtime.sessionId).toBeNull();

    // The fallback prompt carries the memory snapshot and the memory-instruction override.
    const queuePath = path.join(agentHome, "memory", "pending-from-fallback.md");
    const handoff = String(codexCall.context.paperclipSessionHandoffMarkdown ?? "");
    expect(handoff).toContain("## Memory bridge (fallback run)");
    expect(handoff).toContain("overrides any instruction to use harness auto-memory");
    expect(handoff).toContain("Never deploy on Fridays. Why: on-call is thin.");
    expect(handoff).toContain("#### MEMORY.md");
    expect(handoff).toContain(queuePath);
    expect(handoff.indexOf("#### deploy-rule.md")).toBeGreaterThan(handoff.indexOf("#### MEMORY.md"));
    expect(codexCall.context.paperclipMemoryBridge).toMatchObject({ mode: "fallback", harness: "codex_local", queuePath });
    // The Claude run itself got no bridge.
    expect(String(claudeCall.context.paperclipSessionHandoffMarkdown ?? "")).not.toContain("Memory bridge");

    // The Codex run queued a fact; Claude resets and the next Claude run is told to merge it.
    await fs.writeFile(queuePath, "- [2026-12-01] Staging DB moved to port 5544. Why: port clash.\n");
    await db.update(aiConnectionFailoverMembers).set({ exhaustedUntil: new Date(Date.now() - 1_000) }).where(eq(aiConnectionFailoverMembers.id, ownSetup.id));
    // The agent-level session now belongs to Codex; a task-less Claude run must not resume it.
    const [runtimeAfterCodex] = await db.select().from(agentRuntimeState).where(eq(agentRuntimeState.agentId, agentId));
    expect(runtimeAfterCodex!.adapterType).toBe("codex_local");
    expect(runtimeAfterCodex!.sessionId).toContain("codex_local");
    const taskless = await heartbeat.wakeup(agentId, { source: "on_demand", triggerDetail: "manual", contextSnapshot: {} });
    expect(taskless).not.toBeNull();
    const afterTaskless = await waitForRuns(agentId, runs.filter((row) => ["succeeded", "failed"].includes(row.status)).length + 1);
    const tasklessCall = adapterCalls.find((call) => call.runId === taskless!.id)!;
    expect(tasklessCall.adapterType).toBe("claude_local");
    expect(String(tasklessCall.runtime.sessionId ?? "")).not.toContain("codex");
    await db.insert(activityLog).values({ companyId, actorType: "user", actorId: "board-user", action: "issue.comment_added", entityType: "issue", entityId: issueId });
    const switchBack = await heartbeat.wakeup(agentId, { source: "on_demand", triggerDetail: "manual", contextSnapshot: { issueId, taskKey: issueId } });
    expect(switchBack).not.toBeNull();
    const afterSwitchBack = await waitForRuns(agentId, afterTaskless.filter((row) => ["succeeded", "failed"].includes(row.status)).length + 1);
    const backRun = afterSwitchBack.find((row) => row.id === switchBack!.id)!;
    expect(backRun.aiFailoverMemberId).toBe(ownSetup.id);
    expect(backRun.effectiveAdapterType).toBeNull();
    const backCall = adapterCalls.find((call) => call.runId === backRun.id)!;
    expect(backCall.adapterType).toBe("claude_local");
    // A Codex session can't be resumed by Claude.
    expect(String(backCall.runtime.sessionId ?? "")).not.toContain("codex");
    expect(backCall.context.aiFailoverSwitchedFrom).toBe("harness:codex_local");
    const backHandoff = String(backCall.context.paperclipSessionHandoffMarkdown ?? "");
    expect(backHandoff).toContain("## Memory written during fallback runs");
    expect(backHandoff).toContain("Staging DB moved to port 5544");
    expect(backHandoff).not.toContain("Memory bridge (fallback run)");
    expect(backCall.config.model).toBe("claude-opus-4-1");
  }, 300_000);

  it("forces Gemini fallback runs onto the ACP engine", async () => {
    const { agentId, issueId, fallback } = await seed("gemini_local");
    adapterResponses.push(claudeQuotaFailure());
    const heartbeat = startHeartbeat(agentId);
    const first = await heartbeat.wakeup(agentId, { source: "on_demand", triggerDetail: "manual", contextSnapshot: { issueId, taskKey: issueId } });
    const runs = await waitForRuns(agentId, 2);
    const geminiRun = runs.find((row) => row.retryOfRunId === first!.id)!;
    expect(geminiRun.aiFailoverMemberId).toBe(fallback.id);
    expect(geminiRun.effectiveAdapterType).toBe("gemini_local");
    const geminiCall = adapterCalls.find((call) => call.runId === geminiRun.id)!;
    expect(geminiCall.adapterType).toBe("gemini_local");
    expect(geminiCall.config.engine).toBe("acp");
    expect(geminiCall.config.model).toBe("gemini-2.5-pro");
    expect(String(geminiCall.context.paperclipSessionHandoffMarkdown ?? "")).toContain("Never deploy on Fridays");
  }, 300_000);

  it("parks a fallback CLI whose login is missing instead of looping on it", async () => {
    const { agentId, issueId, fallback } = await seed("gemini_local");
    adapterResponses.push(claudeQuotaFailure());
    adapterResponses.push({
      exitCode: 1, signal: null, timedOut: false,
      errorMessage: "Gemini CLI is not authenticated", errorCode: "gemini_auth_required",
      provider: "google", model: "gemini-2.5-pro",
    });
    const heartbeat = startHeartbeat(agentId);
    await heartbeat.wakeup(agentId, { source: "on_demand", triggerDetail: "manual", contextSnapshot: { issueId, taskKey: issueId } });
    await waitForRuns(agentId, 2);
    const [parked] = await db.select().from(aiConnectionFailoverMembers).where(eq(aiConnectionFailoverMembers.id, fallback.id));
    expect(parked!.needsAttention).toBe(true);
    expect(parked!.lastErrorCode).toBe("gemini_auth_required");
  }, 300_000);
});
