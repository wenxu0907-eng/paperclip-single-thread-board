import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, companyModelSubscriptions, companySecretVersions, createDb } from "@paperclipai/db";
import { errorHandler } from "../middleware/error-handler.js";
import { modelSubscriptionRoutes } from "../routes/model-subscriptions.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("model subscription routes", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const fetchImpl = vi.fn<typeof fetch>();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-model-subscription-routes-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterAll(async () => {
    await db.$client.end();
    await tempDb?.cleanup();
  });

  async function setup() {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const claudeAgentId = randomUUID();
    const codexAgentId = randomUUID();
    for (const id of [companyId, otherCompanyId]) {
      await db.insert(companies).values({
        id,
        name: "Subscriptions Co",
        issuePrefix: `S${id.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      });
    }
    await db.insert(agents).values([
      { id: claudeAgentId, companyId, name: "Claude Coder", role: "engineer", adapterType: "claude_local", adapterConfig: {}, runtimeConfig: { heartbeat: { enabled: true } }, status: "idle" },
      { id: codexAgentId, companyId, name: "Codex Coder", role: "engineer", adapterType: "codex_local", adapterConfig: {}, status: "idle" },
    ]);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = req.header("x-test-actor") === "agent"
        ? { type: "agent", source: "agent_key", agentId: claudeAgentId, companyId, runId: null }
        : { type: "board", source: "local_implicit", userId: "board", companyIds: [], isInstanceAdmin: true };
      next();
    });
    app.use(modelSubscriptionRoutes(db, { fetchImpl }));
    app.use(errorHandler);
    return { app, companyId, otherCompanyId, claudeAgentId, codexAgentId };
  }

  it("creates subscriptions from presets, stores keys as encrypted secrets and never returns them", async () => {
    const { app, companyId } = await setup();
    const login = await request(app)
      .post(`/companies/${companyId}/model-subscriptions`)
      .send({ name: "Claude Max", provider: "anthropic_login" })
      .expect(201);
    expect(login.body).toMatchObject({ provider: "anthropic_login", baseUrl: null, priority: 0, status: "active", hasCredential: false });

    const kimi = await request(app)
      .post(`/companies/${companyId}/model-subscriptions`)
      .send({ name: "Kimi", provider: "kimi", apiKey: "sk-kimi-secret-value" })
      .expect(201);
    expect(kimi.body).toMatchObject({
      provider: "kimi",
      baseUrl: "https://api.moonshot.ai/anthropic",
      model: "kimi-k2.5",
      priority: 1,
      hasCredential: true,
    });
    expect(JSON.stringify(kimi.body)).not.toContain("sk-kimi-secret-value");

    const [row] = await db.select().from(companyModelSubscriptions).where(eq(companyModelSubscriptions.id, kimi.body.id));
    const versions = await db.select().from(companySecretVersions).where(eq(companySecretVersions.secretId, row!.credentialSecretId!));
    expect(versions).toHaveLength(1);
    expect(JSON.stringify(versions[0]!.material)).not.toContain("sk-kimi-secret-value");

    const listed = await request(app).get(`/companies/${companyId}/model-subscriptions`).expect(200);
    expect(listed.body.subscriptions.map((s: { name: string }) => s.name)).toEqual(["Claude Max", "Kimi"]);
    expect(JSON.stringify(listed.body)).not.toContain("sk-kimi-secret-value");
  });

  it("rejects keyed presets without a key, custom endpoints without a URL, and agent callers", async () => {
    const { app, companyId } = await setup();
    await request(app).post(`/companies/${companyId}/model-subscriptions`).send({ name: "DS", provider: "deepseek" }).expect(422);
    await request(app)
      .post(`/companies/${companyId}/model-subscriptions`)
      .send({ name: "Custom", provider: "custom_anthropic_compatible", apiKey: "k" })
      .expect(422);
    await request(app)
      .get(`/companies/${companyId}/model-subscriptions`)
      .set("x-test-actor", "agent")
      .expect(403);
  });

  it("reorders, toggles, and resets health", async () => {
    const { app, companyId } = await setup();
    const a = (await request(app).post(`/companies/${companyId}/model-subscriptions`).send({ name: "A", provider: "anthropic_login" })).body;
    const b = (await request(app).post(`/companies/${companyId}/model-subscriptions`).send({ name: "B", provider: "glm", apiKey: "k" })).body;
    await request(app)
      .post(`/companies/${companyId}/model-subscriptions/reorder`)
      .send({ subscriptionIds: [a.id] })
      .expect(422);
    const reordered = await request(app)
      .post(`/companies/${companyId}/model-subscriptions/reorder`)
      .send({ subscriptionIds: [b.id, a.id] })
      .expect(200);
    expect(reordered.body.map((s: { name: string; priority: number }) => [s.name, s.priority])).toEqual([["B", 0], ["A", 1]]);

    await db.update(companyModelSubscriptions)
      .set({ exhaustedUntil: new Date(Date.now() + 60_000), needsAttention: true })
      .where(eq(companyModelSubscriptions.id, b.id));
    const disabled = await request(app)
      .patch(`/companies/${companyId}/model-subscriptions/${a.id}`)
      .send({ enabled: false })
      .expect(200);
    expect(disabled.body.status).toBe("disabled");
    const reset = await request(app)
      .patch(`/companies/${companyId}/model-subscriptions/${b.id}`)
      .send({ resetHealth: true })
      .expect(200);
    expect(reset.body).toMatchObject({ status: "active", exhaustedUntil: null, needsAttention: false });
  });

  it("tests an endpoint with a 1-token request and records the outcome", async () => {
    const { app, companyId } = await setup();
    const ds = (await request(app)
      .post(`/companies/${companyId}/model-subscriptions`)
      .send({ name: "DeepSeek", provider: "deepseek", apiKey: "sk-ds" })).body;

    fetchImpl.mockResolvedValueOnce(new Response('{"error":{"message":"Insufficient Balance"}}', { status: 402 }));
    const exhausted = await request(app).post(`/companies/${companyId}/model-subscriptions/${ds.id}/test`).expect(200);
    expect(exhausted.body).toMatchObject({ ok: false, status: "exhausted", httpStatus: 402 });
    const [call] = fetchImpl.mock.calls;
    expect(call![0]).toBe("https://api.deepseek.com/anthropic/v1/messages");
    expect((call![1]!.headers as Record<string, string>).authorization).toBe("Bearer sk-ds");
    expect(JSON.parse(String(call![1]!.body))).toMatchObject({ model: "deepseek-chat", max_tokens: 1 });

    fetchImpl.mockResolvedValueOnce(new Response("unauthorized", { status: 401 }));
    const rejected = await request(app).post(`/companies/${companyId}/model-subscriptions/${ds.id}/test`).expect(200);
    expect(rejected.body).toMatchObject({ ok: false, status: "needs_attention", httpStatus: 401 });

    fetchImpl.mockResolvedValueOnce(new Response('{"type":"message"}', { status: 200 }));
    const healthy = await request(app).post(`/companies/${companyId}/model-subscriptions/${ds.id}/test`).expect(200);
    expect(healthy.body).toMatchObject({ ok: true, status: "active", httpStatus: 200 });
  });

  it("sets the per-agent opt-in for Claude Code agents only and keeps other runtime config", async () => {
    const { app, companyId, otherCompanyId, claudeAgentId, codexAgentId } = await setup();
    const kimi = (await request(app)
      .post(`/companies/${companyId}/model-subscriptions`)
      .send({ name: "Kimi", provider: "kimi", apiKey: "k" })).body;

    await request(app)
      .put(`/companies/${companyId}/model-subscriptions/agents/${claudeAgentId}`)
      .send({ mode: "custom", subscriptionIds: [kimi.id] })
      .expect(200);
    const [agent] = await db.select().from(agents).where(eq(agents.id, claudeAgentId));
    expect(agent!.runtimeConfig).toEqual({
      heartbeat: { enabled: true },
      subscriptionFailover: { mode: "custom", subscriptionIds: [kimi.id] },
    });

    await request(app)
      .put(`/companies/${companyId}/model-subscriptions/agents/${codexAgentId}`)
      .send({ mode: "company_order" })
      .expect(422);
    await request(app)
      .put(`/companies/${otherCompanyId}/model-subscriptions/agents/${claudeAgentId}`)
      .send({ mode: "company_order" })
      .expect(404);

    const listed = await request(app).get(`/companies/${companyId}/model-subscriptions`).expect(200);
    expect(listed.body.agents).toEqual(expect.arrayContaining([
      expect.objectContaining({ agentId: claudeAgentId, eligible: true, failover: { mode: "custom", subscriptionIds: [kimi.id] } }),
      expect.objectContaining({ agentId: codexAgentId, eligible: false, failover: { mode: "off" } }),
    ]));

    // Deleting a subscription removes it from custom orders.
    await request(app).delete(`/companies/${companyId}/model-subscriptions/${kimi.id}`).expect(204);
    const [after] = await db.select().from(agents).where(eq(agents.id, claudeAgentId));
    expect(after!.runtimeConfig).toMatchObject({ subscriptionFailover: { mode: "custom", subscriptionIds: [] } });
  });
});
