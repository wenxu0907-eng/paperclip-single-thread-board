import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agents, applyPendingMigrations, companies, createDb, issueThreadInteractions, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "../__tests__/helpers/external-test-database.js";
import { agentBlockingQuestionState } from "./blocked-question-answer.js";

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_BLOCKED_QUESTION_TEST_DATABASE_URL");
const support = externalUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();

// COM-550 / PRI-7: a legacy agent posted a question card, then parked its task
// with a plain status update (no status decision). The founder's answer then
// woke a run that was cancelled as "issue_not_in_progress", so the agent never
// saw the answers.
(support.supported ? describe : describe.skip)("agentBlockingQuestionState for legacy blocks", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    if (externalUrl) {
      await applyPendingMigrations(externalUrl);
      database = { connectionString: externalUrl, cleanup: async () => {} };
    } else database = await startEmbeddedPostgresTestDatabase("blocked-question-answer-");
    db = createDb(database.connectionString);
  }, 90_000);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  async function seed(opts: { blockedBy?: "agent" | "user"; blockedBeforeQuestion?: boolean; policy?: string } = {}) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), interactionId = randomUUID();
    const askedAt = new Date("2026-11-30T22:02:57Z");
    const blockedAt = opts.blockedBeforeQuestion ? new Date("2026-11-30T22:00:00Z") : new Date("2026-11-30T22:03:09Z");
    await db.insert(companies).values({ id: companyId, name: "Legacy block", defaultResponsibleUserId: "board",
      issuePrefix: `B${companyId.replaceAll("-", "")}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "CEO", role: "ceo", adapterType: "claude_local", status: "idle" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Stripe live mode", status: "blocked",
      assigneeAgentId: agentId, statusVersion: 6, blockedTransitionAt: blockedAt });
    await db.insert(issueThreadInteractions).values({ id: interactionId, companyId, issueId, kind: "ask_user_questions",
      status: "answered", continuationPolicy: opts.policy ?? "wake_assignee", createdByAgentId: agentId,
      resolvedByUserId: "board", resolvedAt: new Date("2026-11-30T22:11:07Z"), createdAt: askedAt,
      payload: { version: 1, questions: [] } as never });
    const byUser = opts.blockedBy === "user";
    await db.insert(activityLog).values({ companyId, actorType: byUser ? "user" : "agent", actorId: byUser ? "board" : agentId,
      action: "issue.updated", entityType: "issue", entityId: issueId, createdAt: blockedAt,
      details: { changes: { status: { from: "in_progress", to: "blocked" } } } });
    const context = { mutation: "interaction", interactionId, interactionStatus: "answered", interactionKind: "ask_user_questions" };
    return { companyId, agentId, issueId, context };
  }

  it("treats the answer to the agent's own question as the awaited input", async () => {
    const f = await seed();
    expect(await agentBlockingQuestionState(db, f)).toEqual({ lastStatusDecisionId: null, statusVersion: 6 });
  });

  it("never overrides a later block by an operator", async () => {
    expect(await agentBlockingQuestionState(db, await seed({ blockedBy: "user" }))).toBeNull();
  });

  it("ignores a question asked after the task was already blocked", async () => {
    expect(await agentBlockingQuestionState(db, await seed({ blockedBeforeQuestion: true }))).toBeNull();
  });

  it("ignores a question that did not ask to wake the assignee", async () => {
    expect(await agentBlockingQuestionState(db, await seed({ policy: "none" }))).toBeNull();
  });

  it("stops matching once a status decision is recorded", async () => {
    const f = await seed();
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, f.issueId));
    expect(await agentBlockingQuestionState(db, f)).toBeNull();
  });
});
