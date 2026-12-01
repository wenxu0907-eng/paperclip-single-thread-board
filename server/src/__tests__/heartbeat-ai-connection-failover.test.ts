import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  activityLog,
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
import { aiConnectionService } from "../services/ai-connections.ts";

type ExecuteInput = {
  runId: string;
  config: Record<string, unknown>;
  runtime: { sessionId: string | null; sessionParams: Record<string, unknown> | null };
  context: Record<string, unknown>;
};

const quotaResetAt = new Date(Date.now() + 3 * 60 * 60 * 1000);
const adapterCalls: ExecuteInput[] = [];
const adapterResponses: Array<Record<string, unknown>> = [];
const adapterExecute = vi.hoisted(() => vi.fn());

vi.mock("../adapters/index.js", () => ({
  getServerAdapter: () => ({ type: "claude_local", execute: adapterExecute, supportsLocalAgentJwt: false }),
  findActiveServerAdapter: () => ({ type: "claude_local", execute: adapterExecute, supportsLocalAgentJwt: false }),
  runningProcesses: new Map(),
}));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("heartbeat model failover across AI connections", () => {
  let stopDb: (() => Promise<void>) | null = null;
  let db!: ReturnType<typeof createDb>;
  let isolatedHome: ReturnType<typeof createIsolatedTestHome>;
  const heartbeats: ReturnType<typeof heartbeatService>[] = [];

  beforeAll(async () => {
    isolatedHome = createIsolatedTestHome();
    vi.stubEnv("PAPERCLIP_HOME", isolatedHome.home);
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "failover-fixture");
    const started = await startEmbeddedPostgresTestDatabase("heartbeat-ai-connection-failover");
    stopDb = started.cleanup;
    db = createDb(started.connectionString);
    adapterExecute.mockImplementation(async (input: ExecuteInput) => {
      adapterCalls.push(structuredClone({
        runId: input.runId,
        config: input.config,
        runtime: { sessionId: input.runtime.sessionId, sessionParams: input.runtime.sessionParams },
        context: input.context,
      }));
      // Like the real CLI, every run reports a session on whichever account served it.
      const onKimi = Boolean((input.config.env as Record<string, unknown> | undefined)?.ANTHROPIC_BASE_URL);
      const sessionId = `${onKimi ? "kimi" : "claude"}-session-${adapterCalls.length}`;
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

  async function seed(opts: { failover: boolean }) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    const userId = `failover-user-${randomUUID().slice(0, 8)}`;
    const issuePrefix = `F${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Failover Co", issuePrefix, defaultResponsibleUserId: userId });
    await db.insert(authUsers).values({ id: userId, name: "Owner", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "owner" });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Claude Coder", role: "engineer", status: "idle",
      adapterType: "claude_local", adapterConfig: { model: "claude-opus-4-1" },
      runtimeConfig: opts.failover ? { subscriptionFailover: { mode: "company_order" } } : {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId, companyId, title: "Ship the feature", status: "in_progress", priority: "medium",
      responsibleUserId: userId, assigneeAgentId: agentId, issueNumber: 1, identifier: `${issuePrefix}-1`,
    });
    const kimiAccount = await aiConnectionService(db).save(companyId, userId, {
      provider: "anthropic", method: "api_key", ownership: "personal", name: "Kimi coding plan",
      apiKey: "sk-kimi-test", agentIds: [], allAgents: true,
      routing: { kind: "gateway", protocol: "messages", baseUrl: "https://api.moonshot.ai/anthropic", auth: "bearer", models: [{ id: "kimi-k2.5" }] },
    } as never, "sk-kimi-test");
    const [ownSetup] = await db.insert(aiConnectionFailoverMembers).values({
      companyId, position: 0, label: "Claude Max (local login)",
    }).returning();
    const [kimi] = await db.insert(aiConnectionFailoverMembers).values({
      companyId, position: 1, label: "Kimi coding plan", model: "kimi-k2.5",
      connectionId: kimiAccount.connectionId, grantId: kimiAccount.grantId,
      provider: "anthropic", method: "api_key", bindingMode: "delegated",
    }).returning();
    return { companyId, agentId, issueId, ownSetup: ownSetup!, kimi: kimi! };
  }

  /** At least `count` finished runs and nothing queued or running, held briefly for finalization. */
  async function waitForRuns(agentId: string, count: number) {
    const settled = async () => {
      // Stand in for the server scheduler tick (no time travel: only work due now).
      await tick();
      const rows = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
      expect(rows.filter((row) => ["succeeded", "failed"].includes(row.status)).length).toBeGreaterThanOrEqual(count);
      // Future-dated scheduled retries (e.g. disposition repair) are not pending work here.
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

  let tick: () => Promise<void> = async () => undefined;

  function callsFor(runs: Array<{ id: string }>) {
    const ids = new Set(runs.map((row) => row.id));
    return adapterCalls.filter((call) => ids.has(call.runId));
  }

  it("re-queues immediately on account #2 after a quota failure on #1, then switches back after the reset", async () => {
    const { companyId, agentId, issueId, ownSetup, kimi } = await seed({ failover: true });
    adapterResponses.push({
      exitCode: 1, signal: null, timedOut: false,
      errorMessage: "You've hit your session limit · resets 5pm (UTC)",
      errorCode: "provider_quota", errorFamily: "provider_quota",
      retryNotBefore: quotaResetAt.toISOString(),
      sessionParams: { sessionId: "claude-session-0" }, sessionDisplayId: "claude-session-0",
      provider: "anthropic", model: "claude-opus-4-1",
    });
    adapterResponses.push({
      exitCode: 0, signal: null, timedOut: false, summary: "Finished on Kimi",
      sessionParams: { sessionId: "kimi-session-0" }, sessionDisplayId: "kimi-session-0",
      provider: "moonshot", model: "kimi-k2.5",
    });

    const heartbeat = heartbeatService(db);
    heartbeats.push(heartbeat);
    tick = async () => {
      // Like the server scheduler, pass only once the last run's cleanup has had a moment
      // to release the issue; promoting mid-cleanup defers the retry by 30s.
      const rows = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
      if (rows.some((row) => row.status === "running")) return;
      const lastFinished = Math.max(0, ...rows.map((row) => row.finishedAt?.getTime() ?? 0));
      if (Date.now() - lastFinished < 1_500) return;
      await heartbeat.promoteDueScheduledRetries(new Date());
      await heartbeat.resumeQueuedRuns();
    };
    const first = await heartbeat.wakeup(agentId, { source: "on_demand", triggerDetail: "manual", contextSnapshot: { issueId, taskKey: issueId } });
    expect(first).not.toBeNull();

    const runs = await waitForRuns(agentId, 2);
    const failedRun = runs.find((row) => row.id === first!.id)!;
    const failoverRun = runs.find((row) => row.retryOfRunId === failedRun.id)!;
    expect(failedRun.status).toBe("failed");
    expect(failedRun.aiFailoverMemberId).toBe(ownSetup.id);
    expect(failoverRun).toBeDefined();
    expect(failoverRun.status).toBe("succeeded");
    expect(failoverRun.aiFailoverMemberId).toBe(kimi.id);
    expect(failoverRun.scheduledRetryReason).toBe("model_subscription_failover");
    // Queued without waiting for the provider's reset.
    expect(failoverRun.scheduledRetryAt!.getTime()).toBeLessThanOrEqual(failedRun.finishedAt!.getTime() + 5_000);

    const [firstCall, secondCall] = callsFor([failedRun, failoverRun]);
    const firstEnv = (firstCall!.config.env ?? {}) as Record<string, unknown>;
    expect(firstEnv.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(firstCall!.config.model).toBe("claude-opus-4-1");
    const secondEnv = (secondCall!.config.env ?? {}) as Record<string, unknown>;
    expect(secondEnv.ANTHROPIC_BASE_URL).toBe("https://api.moonshot.ai/anthropic");
    expect(secondEnv.ANTHROPIC_AUTH_TOKEN).toBe("sk-kimi-test");
    expect(secondEnv.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("kimi-k2.5");
    expect(secondCall!.config.model).toBe("kimi-k2.5");
    expect(secondCall!.runtime.sessionId).toBeNull();
    expect(secondCall!.context.aiFailoverSwitchedFrom).toBe("default");

    const [ownAfter] = await db.select().from(aiConnectionFailoverMembers).where(eq(aiConnectionFailoverMembers.id, ownSetup.id));
    expect(ownAfter!.exhaustedUntil?.toISOString()).toBe(quotaResetAt.toISOString());
    expect(ownAfter!.lastErrorCode).toBe("provider_quota");

    // Claude resets; new board input lifts the re-wake throttle.
    await db.update(aiConnectionFailoverMembers).set({ exhaustedUntil: new Date(Date.now() - 1_000) }).where(eq(aiConnectionFailoverMembers.id, ownSetup.id));
    await db.insert(activityLog).values({ companyId, actorType: "user", actorId: "board-user", action: "issue.comment_added", entityType: "issue", entityId: issueId });
    const switchBackWake = await heartbeat.wakeup(agentId, { source: "on_demand", triggerDetail: "manual", contextSnapshot: { issueId, taskKey: issueId } });
    expect(switchBackWake).not.toBeNull();
    const finishedBefore = runs.filter((row) => ["succeeded", "failed"].includes(row.status)).length;
    const afterSwitchBack = await waitForRuns(agentId, finishedBefore + 1);

    // Every run back on the own setup after the failover, in whatever order
    // follow-up wakes land, starts fresh and never on Kimi's session.
    const ownRunsAfterFailover = afterSwitchBack.filter((row) => row.aiFailoverMemberId === ownSetup.id && row.createdAt > failoverRun.createdAt);
    expect(ownRunsAfterFailover.map((row) => row.id)).toContain(switchBackWake!.id);
    const ownCalls = callsFor(ownRunsAfterFailover);
    expect(ownCalls.length).toBe(ownRunsAfterFailover.length);
    for (const call of ownCalls) {
      expect(((call.config.env ?? {}) as Record<string, unknown>).ANTHROPIC_BASE_URL).toBeUndefined();
      expect(String(call.runtime.sessionId ?? "")).not.toContain("kimi");
    }
    expect(ownCalls.some((call) => String(call.context.aiFailoverSwitchedFrom ?? "").startsWith("connection:"))).toBe(true);
  }, 300_000);

  it("leaves agents that have not opted in on their own setup", async () => {
    const { agentId, issueId } = await seed({ failover: false });
    const heartbeat = heartbeatService(db);
    heartbeats.push(heartbeat);
    await heartbeat.wakeup(agentId, { source: "on_demand", triggerDetail: "manual", contextSnapshot: { issueId, taskKey: issueId } });
    const runs = await waitForRuns(agentId, 1);
    const [call] = callsFor(runs);
    expect(runs[0]!.aiFailoverMemberId).toBeNull();
    expect(call!.config.model).toBe("claude-opus-4-1");
    expect(call!.context.aiFailoverSelection).toBeUndefined();
  }, 300_000);
});
