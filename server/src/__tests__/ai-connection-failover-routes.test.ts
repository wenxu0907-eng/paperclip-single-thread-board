import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companies, companyMemberships, connectionGrants, createDb } from "@paperclipai/db";
import { errorHandler } from "../middleware/error-handler.js";
import { aiConnectionFailoverRoutes } from "../routes/ai-connection-failover.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { aiFailoverMemberBinding } from "../services/ai-connection-failover.js";
import { classifyAdapterFailureForRecovery } from "../services/recovery/service.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createIsolatedTestHome } from "./helpers/isolated-test-home.js";

describe("aiFailoverMemberBinding", () => {
  it("binds a gateway member as its connection grant and leaves the own-setup member unbound", () => {
    expect(aiFailoverMemberBinding({ connectionId: null, grantId: null, provider: null, method: null, bindingMode: null })).toBeNull();
    expect(aiFailoverMemberBinding({ connectionId: "c", grantId: "g", provider: "anthropic", method: "api_key", bindingMode: "delegated" }))
      .toEqual({ mode: "delegated", provider: "anthropic", method: "api_key", connectionId: "c", grantId: "g" });
    expect(aiFailoverMemberBinding({ connectionId: "c", grantId: "g", provider: "anthropic", method: "api_key", bindingMode: "shared" })?.mode)
      .toBe("shared");
  });
});

describe("recovery classifier", () => {
  it("treats third-party out-of-balance failures as provider quota", () => {
    expect(classifyAdapterFailureForRecovery(
      { errorCode: "adapter_failed", error: 'API Error: 402 {"error":{"message":"Insufficient Balance"}}', resultJson: null },
      new Date("2026-11-30T12:00:00.000Z"),
    )).toMatchObject({ kind: "provider_quota" });
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("ai connection failover routes", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let isolatedHome: ReturnType<typeof createIsolatedTestHome>;
  const fetchImpl = vi.fn<typeof fetch>();

  beforeAll(async () => {
    isolatedHome = createIsolatedTestHome();
    vi.stubEnv("PAPERCLIP_HOME", isolatedHome.home);
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "failover-routes");
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-ai-failover-routes-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await db.$client.end();
    await tempDb?.cleanup();
    vi.unstubAllEnvs();
    isolatedHome?.cleanup();
  });

  async function setup() {
    const companyId = randomUUID(), otherCompanyId = randomUUID(), claudeAgentId = randomUUID(), codexAgentId = randomUUID();
    const userId = `owner-${randomUUID().slice(0, 8)}`;
    for (const id of [companyId, otherCompanyId]) {
      await db.insert(companies).values({ id, name: "Failover Co", issuePrefix: `R${id.replace(/-/g, "").slice(0, 5).toUpperCase()}` });
    }
    await db.insert(authUsers).values({ id: userId, name: "Owner", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "owner" });
    await db.insert(agents).values([
      { id: claudeAgentId, companyId, name: "Claude Coder", adapterType: "claude_local", adapterConfig: {}, runtimeConfig: { heartbeat: { enabled: true } } },
      { id: codexAgentId, companyId, name: "Codex Coder", adapterType: "codex_local", adapterConfig: {} },
    ]);
    const kimi = await aiConnectionService(db).save(companyId, userId, {
      provider: "anthropic", method: "api_key", ownership: "personal", name: "Kimi coding plan",
      agentIds: [], allAgents: true,
      routing: { kind: "gateway", protocol: "messages", baseUrl: "https://api.moonshot.ai/anthropic", auth: "bearer", models: [{ id: "kimi-k2.5" }] },
    } as never, "sk-kimi-secret");
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "board", source: "local_implicit", userId, companyIds: [companyId], isInstanceAdmin: true,
        memberships: [{ companyId, status: "active", membershipRole: "owner" }] } as never;
      next();
    });
    app.use(aiConnectionFailoverRoutes(db, { fetchImpl }));
    app.use(errorHandler);
    return { app, companyId, otherCompanyId, claudeAgentId, codexAgentId, kimi };
  }

  it("adds the own setup and a gateway connection, reorders, and never exposes the key", async () => {
    const { app, companyId, kimi } = await setup();
    const own = await request(app).post(`/companies/${companyId}/ai-connection-failover`).send({ label: "Claude Max" }).expect(201);
    expect(own.body).toMatchObject({ connectionId: null, position: 0, status: "active", label: "Claude Max" });
    await request(app).post(`/companies/${companyId}/ai-connection-failover`).send({}).expect(422);

    const gateway = await request(app)
      .post(`/companies/${companyId}/ai-connection-failover`)
      .send({ connectionId: kimi.connectionId, grantId: kimi.grantId })
      .expect(201);
    expect(gateway.body).toMatchObject({ provider: "anthropic", method: "api_key", model: "kimi-k2.5", label: "Kimi coding plan", position: 1 });
    await request(app).post(`/companies/${companyId}/ai-connection-failover`)
      .send({ connectionId: kimi.connectionId, grantId: kimi.grantId }).expect(422);

    const reordered = await request(app).post(`/companies/${companyId}/ai-connection-failover/reorder`)
      .send({ memberIds: [gateway.body.id, own.body.id] }).expect(200);
    expect(reordered.body.map((m: { label: string }) => m.label)).toEqual(["Kimi coding plan", "Claude Max"]);

    const listed = await request(app).get(`/companies/${companyId}/ai-connection-failover`).expect(200);
    expect(JSON.stringify(listed.body)).not.toContain("sk-kimi-secret");
  });

  it("adds Codex and Gemini local-login members, one per harness", async () => {
    const { app, companyId, kimi } = await setup();
    const codex = await request(app).post(`/companies/${companyId}/ai-connection-failover`)
      .send({ harness: "codex_local", model: "gpt-5.3-codex" }).expect(201);
    expect(codex.body).toMatchObject({ harness: "codex_local", connectionId: null, label: "Codex CLI (local login)", model: "gpt-5.3-codex", status: "active" });
    await request(app).post(`/companies/${companyId}/ai-connection-failover`).send({ harness: "codex_local" }).expect(422);
    await request(app).post(`/companies/${companyId}/ai-connection-failover`)
      .send({ harness: "gemini_local", connectionId: kimi.connectionId, grantId: kimi.grantId }).expect(400);
    const gemini = await request(app).post(`/companies/${companyId}/ai-connection-failover`).send({ harness: "gemini_local" }).expect(201);
    expect(gemini.body).toMatchObject({ harness: "gemini_local", label: "Gemini CLI (local login)", position: 1 });
    // A CLI login is not the agent's own setup, so that can still be added.
    const own = await request(app).post(`/companies/${companyId}/ai-connection-failover`).send({}).expect(201);
    expect(own.body).toMatchObject({ harness: "claude_local", connectionId: null });
    const tested = await request(app).post(`/companies/${companyId}/ai-connection-failover/${codex.body.id}/test`).expect(200);
    expect(tested.body).toMatchObject({ ok: null, status: "active" });
  });

  it("drops members whose connection grant was deleted", async () => {
    const { app, companyId, kimi } = await setup();
    await request(app).post(`/companies/${companyId}/ai-connection-failover`).send({ label: "Own setup" }).expect(201);
    await request(app).post(`/companies/${companyId}/ai-connection-failover`)
      .send({ connectionId: kimi.connectionId, grantId: kimi.grantId }).expect(201);
    await db.delete(connectionGrants).where(eq(connectionGrants.id, kimi.grantId));
    const listed = await request(app).get(`/companies/${companyId}/ai-connection-failover`).expect(200);
    expect(listed.body.members.map((m: { label: string }) => m.label)).toEqual(["Own setup"]);
  });

  it("tests a gateway with a 1-token Messages request and records the outcome", async () => {
    const { app, companyId, kimi } = await setup();
    const member = (await request(app).post(`/companies/${companyId}/ai-connection-failover`)
      .send({ connectionId: kimi.connectionId, grantId: kimi.grantId })).body;

    fetchImpl.mockResolvedValueOnce(new Response('{"error":{"message":"Insufficient balance"}}', { status: 402 }));
    const exhausted = await request(app).post(`/companies/${companyId}/ai-connection-failover/${member.id}/test`).expect(200);
    expect(exhausted.body).toMatchObject({ ok: false, status: "exhausted", httpStatus: 402 });
    const [url, init] = fetchImpl.mock.calls.at(-1)!;
    expect(url).toBe("https://api.moonshot.ai/anthropic/v1/messages");
    expect((init!.headers as Record<string, string>).authorization).toBe("Bearer sk-kimi-secret");
    expect(JSON.parse(String(init!.body))).toMatchObject({ model: "kimi-k2.5", max_tokens: 1 });

    fetchImpl.mockResolvedValueOnce(new Response("unauthorized", { status: 401 }));
    expect((await request(app).post(`/companies/${companyId}/ai-connection-failover/${member.id}/test`)).body)
      .toMatchObject({ ok: false, status: "needs_attention", httpStatus: 401 });

    fetchImpl.mockResolvedValueOnce(new Response('{"type":"message"}', { status: 200 }));
    expect((await request(app).post(`/companies/${companyId}/ai-connection-failover/${member.id}/test`)).body)
      .toMatchObject({ ok: true, status: "active", httpStatus: 200 });
  });

  it("sets the opt-in for Claude Code agents only, keeps other runtime config, and cleans custom orders on delete", async () => {
    const { app, companyId, otherCompanyId, claudeAgentId, codexAgentId, kimi } = await setup();
    const member = (await request(app).post(`/companies/${companyId}/ai-connection-failover`)
      .send({ connectionId: kimi.connectionId, grantId: kimi.grantId })).body;
    await request(app).put(`/companies/${companyId}/ai-connection-failover/agents/${claudeAgentId}`)
      .send({ mode: "custom", memberIds: [member.id] }).expect(200);
    const [agent] = await db.select().from(agents).where(eq(agents.id, claudeAgentId));
    expect(agent!.runtimeConfig).toEqual({ heartbeat: { enabled: true }, subscriptionFailover: { mode: "custom", memberIds: [member.id] } });
    await request(app).put(`/companies/${companyId}/ai-connection-failover/agents/${codexAgentId}`).send({ mode: "company_order" }).expect(422);
    await request(app).put(`/companies/${otherCompanyId}/ai-connection-failover/agents/${claudeAgentId}`).send({ mode: "company_order" }).expect(404);

    await request(app).delete(`/companies/${companyId}/ai-connection-failover/${member.id}`).expect(204);
    const [after] = await db.select().from(agents).where(eq(agents.id, claudeAgentId));
    expect(after!.runtimeConfig).toMatchObject({ subscriptionFailover: { mode: "custom", memberIds: [] } });
  });
});
