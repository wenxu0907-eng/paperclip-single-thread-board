import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  activityLog,
  agents,
  companies,
  companyModelSubscriptions,
  createDb,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { secretService } from "../services/secrets.ts";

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
  getServerAdapter: () => ({
    type: "claude_local",
    execute: adapterExecute,
    supportsLocalAgentJwt: false,
  }),
  findActiveServerAdapter: () => ({
    type: "claude_local",
    execute: adapterExecute,
    supportsLocalAgentJwt: false,
  }),
  listAdapterModelProfiles: async () => [],
  runningProcesses: new Map(),
}));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres model subscription failover tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("heartbeat model subscription failover", () => {
  let stopDb: (() => Promise<void>) | null = null;
  let db!: ReturnType<typeof createDb>;

  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("heartbeat-model-subscription-failover");
    stopDb = started.cleanup;
    db = createDb(started.connectionString);
    adapterExecute.mockImplementation(async (input: ExecuteInput) => {
      adapterCalls.push(structuredClone({
        runId: input.runId,
        config: input.config,
        runtime: { sessionId: input.runtime.sessionId, sessionParams: input.runtime.sessionParams },
        context: input.context,
      }));
      // Like the real CLI, every run reports a session on whichever provider served it.
      const onKimi = Boolean((input.config.env as Record<string, unknown> | undefined)?.ANTHROPIC_BASE_URL);
      const sessionId = `${onKimi ? "kimi" : "claude"}-session-${adapterCalls.length}`;
      return adapterResponses.shift() ?? {
        exitCode: 0,
        signal: null,
        timedOut: false,
        sessionParams: { sessionId },
        sessionDisplayId: sessionId,
        provider: "test",
        model: "test-model",
      };
    });
  }, 30_000);

  afterEach(() => {
    adapterExecute.mockClear();
    adapterCalls.length = 0;
    adapterResponses.length = 0;
  });

  afterAll(async () => {
    await db.$client.end();
    await stopDb?.();
  });

  async function seed(opts: { failoverMode: "company_order" | "off" }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const issuePrefix = `M${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Failover Co",
      issuePrefix,
      status: "active",
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "ClaudeCoder",
      role: "engineer",
      status: "idle",
      adapterType: "claude_local",
      adapterConfig: { model: "claude-opus-4-1" },
      runtimeConfig: opts.failoverMode === "off" ? {} : { subscriptionFailover: { mode: opts.failoverMode } },
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Ship the feature",
      status: "in_progress",
      priority: "medium",
      responsibleUserId: "responsible-user",
      assigneeAgentId: agentId,
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
    });
    const secret = await secretService(db).create(companyId, {
      name: `kimi-key-${randomUUID()}`,
      provider: "local_encrypted",
      value: "sk-kimi-test",
    });
    const [claudeLogin] = await db.insert(companyModelSubscriptions).values({
      companyId,
      name: "Claude Max",
      provider: "anthropic_login",
      priority: 0,
    }).returning();
    const [kimi] = await db.insert(companyModelSubscriptions).values({
      companyId,
      name: "Kimi coding plan",
      provider: "kimi",
      baseUrl: "https://api.moonshot.ai/anthropic",
      credentialSecretId: secret.id,
      model: "kimi-k2.5",
      priority: 1,
    }).returning();
    return { companyId, agentId, issueId, claudeLogin: claudeLogin!, kimi: kimi! };
  }

  /** Wait until the agent has at least `count` finished runs and nothing queued or running. */
  async function waitForRuns(agentId: string, count: number) {
    await vi.waitFor(async () => {
      const rows = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
      const finished = rows.filter((row) => ["succeeded", "failed"].includes(row.status));
      expect(finished.length).toBeGreaterThanOrEqual(count);
      expect(rows.filter((row) => ["queued", "running", "scheduled_retry"].includes(row.status))).toHaveLength(0);
    }, { timeout: 15_000, interval: 100 });
    // Finalization (task-session upsert, follow-up wakes) continues briefly after the status flips.
    await new Promise((resolve) => setTimeout(resolve, 500));
    await vi.waitFor(async () => {
      const rows = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
      expect(rows.filter((row) => ["queued", "running", "scheduled_retry"].includes(row.status))).toHaveLength(0);
    }, { timeout: 15_000, interval: 100 });
    const rows = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    return rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  function callsFor(runs: Array<{ id: string }>) {
    const ids = new Set(runs.map((row) => row.id));
    return adapterCalls.filter((call) => ids.has(call.runId));
  }

  it("re-queues immediately on subscription #2 after a quota failure on #1, with a fresh session and handoff note", async () => {
    const { companyId, agentId, issueId, claudeLogin, kimi } = await seed({ failoverMode: "company_order" });
    adapterResponses.push({
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorMessage: "You've hit your session limit · resets 5pm (UTC)",
      errorCode: "provider_quota",
      errorFamily: "provider_quota",
      retryNotBefore: quotaResetAt.toISOString(),
      sessionParams: { sessionId: "claude-session-1" },
      sessionDisplayId: "claude-session-1",
      provider: "anthropic",
      model: "claude-opus-4-1",
    });
    adapterResponses.push({
      exitCode: 0,
      signal: null,
      timedOut: false,
      summary: "Finished on Kimi",
      sessionParams: { sessionId: "kimi-session-1" },
      sessionDisplayId: "kimi-session-1",
      provider: "moonshot",
      model: "kimi-k2.5",
    });

    const heartbeat = heartbeatService(db);
    const first = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      contextSnapshot: { issueId, taskKey: issueId },
    });
    expect(first).not.toBeNull();

    const runs = await waitForRuns(agentId, 2);
    const failedRun = runs.find((row) => row.id === first!.id)!;
    const failoverRun = runs.find((row) => row.retryOfRunId === failedRun.id)!;
    expect(failoverRun).toBeDefined();
    const calls = callsFor([failedRun, failoverRun]);
    expect(calls).toHaveLength(2);

    // Run 1: the local Claude login — no third-party endpoint or token.
    const firstEnv = (calls[0]!.config.env ?? {}) as Record<string, unknown>;
    expect(firstEnv.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(firstEnv.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(calls[0]!.config.model).toBe("claude-opus-4-1");

    // Run 2: Kimi, started without waiting for the Claude reset.
    const secondEnv = (calls[1]!.config.env ?? {}) as Record<string, unknown>;
    expect(secondEnv.ANTHROPIC_BASE_URL).toBe("https://api.moonshot.ai/anthropic");
    expect(secondEnv.ANTHROPIC_AUTH_TOKEN).toBe("sk-kimi-test");
    expect(secondEnv.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("kimi-k2.5");
    expect(calls[1]!.config.model).toBe("kimi-k2.5");
    expect(calls[1]!.runtime.sessionId).toBeNull();
    expect(String(calls[1]!.context.paperclipSessionHandoffMarkdown)).toContain(
      "the model subscription changed to Kimi coding plan",
    );
    expect(String(calls[1]!.context.paperclipSessionHandoffMarkdown)).toContain("Claude Max");

    expect(failedRun.status).toBe("failed");
    expect(failedRun.subscriptionId).toBe(claudeLogin.id);
    expect(failedRun.errorCode).toBe("provider_quota");
    expect(failoverRun.status).toBe("succeeded");
    expect(failoverRun.subscriptionId).toBe(kimi.id);
    expect(failoverRun.scheduledRetryReason).toBe("model_subscription_failover");
    // Queued with no delay, not at the provider's reset time.
    expect(failoverRun.scheduledRetryAt!.getTime()).toBeLessThan(quotaResetAt.getTime() - 60 * 60 * 1000);
    expect((failoverRun.resultJson as Record<string, unknown>)?.modelSubscription).toMatchObject({
      id: kimi.id,
      provider: "kimi",
    });

    const [claudeAfter] = await db
      .select()
      .from(companyModelSubscriptions)
      .where(eq(companyModelSubscriptions.id, claudeLogin.id));
    expect(claudeAfter!.exhaustedUntil?.toISOString()).toBe(quotaResetAt.toISOString());
    expect(claudeAfter!.lastErrorCode).toBe("provider_quota");

    // Claude resets: the next run switches back with a fresh session, and the
    // handoff note carries what Kimi did in between.
    await db
      .update(companyModelSubscriptions)
      .set({ exhaustedUntil: new Date(Date.now() - 1_000) })
      .where(eq(companyModelSubscriptions.id, claudeLogin.id));
    // New board input on the issue, so the re-wake throttle admits the wake.
    await db.insert(activityLog).values({
      companyId,
      actorType: "user",
      actorId: "board-user",
      action: "issue.comment_added",
      entityType: "issue",
      entityId: issueId,
    });
    const switchBackWake = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      contextSnapshot: { issueId, taskKey: issueId },
    });
    expect(switchBackWake).not.toBeNull();
    const afterSwitchBack = await waitForRuns(agentId, runs.length + 1);
    // Every run on the Claude login after the failover — the explicit wake and any
    // follow-up wake, in whatever order they land — must start fresh, never on Kimi's session.
    const claudeRunsAfterFailover = afterSwitchBack.filter(
      (row) => row.subscriptionId === claudeLogin.id && row.createdAt > failoverRun.createdAt,
    );
    expect(claudeRunsAfterFailover.map((row) => row.id)).toContain(switchBackWake!.id);
    const claudeCalls = callsFor(claudeRunsAfterFailover);
    expect(claudeCalls.length).toBe(claudeRunsAfterFailover.length);
    for (const call of claudeCalls) {
      expect(((call.config.env ?? {}) as Record<string, unknown>).ANTHROPIC_BASE_URL).toBeUndefined();
      expect(call.config.model).toBe("claude-opus-4-1");
      expect(String(call.runtime.sessionId ?? "")).not.toContain("kimi");
    }
    const switchBackNote = claudeCalls
      .map((call) => call.context.paperclipSessionHandoffMarkdown)
      .find((note): note is string => typeof note === "string" && note.includes("Claude Max"));
    expect(switchBackNote).toContain("the model subscription changed to Claude Max");
    expect(switchBackNote).toContain("on Kimi coding plan (succeeded): Finished on Kimi");
  }, 30_000);

  it("leaves agents that have not opted in on their own config", async () => {
    const { agentId, issueId } = await seed({ failoverMode: "off" });
    const heartbeat = heartbeatService(db);
    await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      contextSnapshot: { issueId, taskKey: issueId },
    });
    const runs = await waitForRuns(agentId, 1);
    const calls = callsFor(runs);
    expect(runs[0]!.subscriptionId).toBeNull();
    expect(calls[0]!.config).toEqual(expect.objectContaining({ model: "claude-opus-4-1" }));
    expect(calls[0]!.context.paperclipModelSubscription).toBeUndefined();
  }, 30_000);
});
