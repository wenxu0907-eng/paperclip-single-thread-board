import { and, asc, desc, eq, inArray, ne, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, aiConnectionFailoverMembers, connectionGrants, heartbeatRuns, toolConnections } from "@paperclipai/db";
import {
  AI_FAILOVER_CROSS_HARNESS_LABELS,
  aiConnectionMetadataSchema,
  aiFailoverLineage,
  deriveAiFailoverMemberStatus,
  isAiConnectionFailoverAdapterType,
  isAiFailoverCrossHarness,
  normalizeAiFailoverHarness,
  orderAiFailoverMembersForAgent,
  readSubscriptionFailoverSetting,
  selectAiFailoverMember,
  type AiAuthMethod,
  type AiConnectionBinding,
  type AiFailoverAgentOptIn,
  type AiFailoverHarness,
  type AiFailoverMember,
  type AiProvider,
  type CreateAiFailoverMember,
  type SubscriptionFailoverSetting,
  type UpdateAiFailoverMember,
} from "@paperclipai/shared";
import { notFound, unprocessable } from "../errors.js";
import { aiConnectionService } from "./ai-connections.js";
import { agentService } from "./agents.js";

export type AiFailoverMemberRow = typeof aiConnectionFailoverMembers.$inferSelect;

/** Exhaustion window when the provider reports no reset time. */
export const AI_FAILOVER_DEFAULT_EXHAUSTION_MS = 60 * 60 * 1000;

const DEFAULT_MEMBER_LABEL = "Agent's own setup (e.g. local Claude login)";

/**
 * Failures that mean a cross-harness member's local CLI login or engine is
 * broken. They don't fix themselves, so the member is parked, not retried.
 */
const CROSS_HARNESS_NEEDS_ATTENTION_CODES = new Set([
  "gemini_auth_required", "acpx_auth_required", "adapter_engine_unavailable",
  // Codex login refresh failures (codex-local parse.ts classifyCodexAuthRefreshFailure).
  "refresh_token_reused", "refresh_token_expired", "refresh_token_invalidated",
]);

function firstRoutingModel(models: ReadonlyArray<string | { id: string }> | undefined): string | null {
  const first = models?.[0];
  if (!first) return null;
  return typeof first === "string" ? first : first.id;
}

function truncate(value: string | null | undefined, max = 500) {
  if (!value) return null;
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

export function toAiFailoverMemberApi(row: AiFailoverMemberRow, now: Date = new Date()): AiFailoverMember {
  return {
    id: row.id,
    companyId: row.companyId,
    position: row.position,
    harness: normalizeAiFailoverHarness(row.harness),
    connectionId: row.connectionId,
    grantId: row.grantId,
    provider: (row.provider as AiProvider | null) ?? null,
    method: (row.method as AiAuthMethod | null) ?? null,
    label: row.label,
    model: row.model,
    enabled: row.enabled,
    exhaustedUntil: row.exhaustedUntil ? row.exhaustedUntil.toISOString() : null,
    needsAttention: row.needsAttention,
    lastErrorCode: row.lastErrorCode,
    lastError: row.lastError,
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    status: deriveAiFailoverMemberStatus(row, now),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** The binding a member selects; null = keep the agent's own binding/setup. */
export function aiFailoverMemberBinding(
  member: Pick<AiFailoverMemberRow, "connectionId" | "grantId" | "provider" | "method" | "bindingMode">,
): AiConnectionBinding | null {
  if (!member.connectionId || !member.grantId || !member.provider || !member.method) return null;
  return {
    mode: member.bindingMode === "delegated" ? "delegated" : "shared",
    provider: member.provider as AiProvider,
    method: member.method as AiAuthMethod,
    connectionId: member.connectionId,
    grantId: member.grantId,
  };
}

/**
 * Failover lineage of the most recent finished run on this task, or null when
 * there is none. Runs without a failover selection count as "default".
 */
export async function previousAiFailoverLineage(
  db: Db,
  input: { agentId: string; runId: string; taskKey: string | null },
): Promise<string | null> {
  if (!input.taskKey) return null;
  const row = await db
    .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.agentId, input.agentId),
      ne(heartbeatRuns.id, input.runId),
      inArray(heartbeatRuns.status, ["succeeded", "failed", "timed_out"]),
      or(
        sql`${heartbeatRuns.contextSnapshot} ->> 'taskKey' = ${input.taskKey}`,
        sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${input.taskKey}`,
      ),
    ))
    .orderBy(desc(heartbeatRuns.createdAt))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  if (!row) return null;
  const selection = row.contextSnapshot?.aiFailoverSelection as { lineage?: unknown } | undefined;
  return typeof selection?.lineage === "string" ? selection.lineage : "default";
}

export interface AiFailoverRunSelection {
  member: AiFailoverMemberRow;
  /** Harness this run executes on; differs from the agent's adapter type for Codex/Gemini members. */
  harness: AiFailoverHarness;
  /** null = run on the agent's own binding (the "default" member). */
  binding: AiConnectionBinding | null;
  model: string | null;
  lineage: string;
}

export function aiConnectionFailoverService(db: Db, deps: { fetchImpl?: typeof fetch } = {}) {
  const connections = aiConnectionService(db);
  const fetchImpl = deps.fetchImpl ?? fetch;

  async function list(companyId: string) {
    const rows = await db
      .select()
      .from(aiConnectionFailoverMembers)
      .where(eq(aiConnectionFailoverMembers.companyId, companyId))
      .orderBy(asc(aiConnectionFailoverMembers.position), asc(aiConnectionFailoverMembers.createdAt));
    // Members reference connections without FKs; drop any whose connection or grant is gone.
    const grantIds = rows.map((row) => row.grantId).filter((id): id is string => Boolean(id));
    if (grantIds.length === 0) return rows;
    const live = new Set((await db
      .select({ grantId: connectionGrants.id, connectionId: connectionGrants.connectionId })
      .from(connectionGrants)
      .innerJoin(toolConnections, eq(toolConnections.id, connectionGrants.connectionId))
      .where(inArray(connectionGrants.id, grantIds)))
      .map((row) => `${row.connectionId}:${row.grantId}`));
    const orphaned = rows.filter((row) => row.grantId && !live.has(`${row.connectionId}:${row.grantId}`));
    if (orphaned.length === 0) return rows;
    await db.delete(aiConnectionFailoverMembers).where(inArray(aiConnectionFailoverMembers.id, orphaned.map((row) => row.id)));
    const orphanIds = new Set(orphaned.map((row) => row.id));
    return rows.filter((row) => !orphanIds.has(row.id));
  }

  async function getById(id: string) {
    return db
      .select()
      .from(aiConnectionFailoverMembers)
      .where(eq(aiConnectionFailoverMembers.id, id))
      .then((rows) => rows[0] ?? null);
  }

  async function create(companyId: string, input: CreateAiFailoverMember, actor: { userId: string }) {
    const existing = await list(companyId);
    const position = existing.length > 0 ? Math.max(...existing.map((row) => row.position)) + 1 : 0;
    let values: typeof aiConnectionFailoverMembers.$inferInsert;
    const harness = normalizeAiFailoverHarness(input.harness);
    if (isAiFailoverCrossHarness(harness)) {
      // v1 supports one local CLI login per harness.
      if (existing.some((row) => row.harness === harness)) {
        throw unprocessable(`The list already contains ${AI_FAILOVER_CROSS_HARNESS_LABELS[harness as Exclude<AiFailoverHarness, "claude_local">]}`);
      }
      values = {
        companyId,
        position,
        harness,
        label: input.label ?? AI_FAILOVER_CROSS_HARNESS_LABELS[harness as Exclude<AiFailoverHarness, "claude_local">],
        model: input.model ?? null,
        enabled: input.enabled ?? true,
      };
    } else if (!input.connectionId || !input.grantId) {
      if (existing.some((row) => !row.connectionId && !isAiFailoverCrossHarness(row.harness))) {
        throw unprocessable("The list already contains the agent's own setup");
      }
      values = {
        companyId,
        position,
        label: input.label ?? DEFAULT_MEMBER_LABEL,
        model: input.model ?? null,
        enabled: input.enabled ?? true,
      };
    } else {
      // Only accounts the acting board user can see are selectable.
      const account = (await connections.list(companyId, actor.userId))
        .find((entry) => entry.id === input.connectionId && entry.grantId === input.grantId);
      if (!account) throw unprocessable("AI connection not found or not accessible");
      if (account.provider !== "anthropic") {
        throw unprocessable("Failover for Claude Code agents needs an Anthropic or Anthropic-compatible (Messages API) connection");
      }
      if (existing.some((row) => row.grantId === input.grantId)) {
        throw unprocessable("This account is already in the list");
      }
      values = {
        companyId,
        position,
        connectionId: account.id,
        grantId: account.grantId,
        provider: account.provider,
        method: account.method,
        bindingMode: account.ownership === "personal" ? "delegated" : "shared",
        label: input.label ?? account.name,
        model: input.model ?? firstRoutingModel(account.routing?.models),
        enabled: input.enabled ?? true,
      };
    }
    const [row] = await db.insert(aiConnectionFailoverMembers).values(values).returning();
    return row!;
  }

  async function update(existing: AiFailoverMemberRow, input: UpdateAiFailoverMember) {
    const patch: Partial<typeof aiConnectionFailoverMembers.$inferInsert> = { updatedAt: new Date() };
    if (input.label !== undefined) patch.label = input.label;
    if (input.model !== undefined) patch.model = input.model;
    if (input.enabled !== undefined) patch.enabled = input.enabled;
    if (input.resetHealth) {
      patch.exhaustedUntil = null;
      patch.needsAttention = false;
      patch.lastErrorCode = null;
      patch.lastError = null;
    }
    const [row] = await db
      .update(aiConnectionFailoverMembers)
      .set(patch)
      .where(eq(aiConnectionFailoverMembers.id, existing.id))
      .returning();
    return row!;
  }

  async function writeAgentFailover(agentId: string, runtimeConfig: unknown, setting: SubscriptionFailoverSetting) {
    const base = runtimeConfig && typeof runtimeConfig === "object" && !Array.isArray(runtimeConfig)
      ? { ...(runtimeConfig as Record<string, unknown>) }
      : {};
    if (setting.mode === "off") delete base.subscriptionFailover;
    else base.subscriptionFailover = setting;
    // Agent configuration writes go through the lifecycle module (revisions, interaction locks).
    await agentService(db).update(agentId, { runtimeConfig: base }, {
      recordRevision: { source: "model-failover" },
    });
  }

  async function remove(existing: AiFailoverMemberRow) {
    await db.delete(aiConnectionFailoverMembers).where(eq(aiConnectionFailoverMembers.id, existing.id));
    // Drop the member from custom orders so stale ids don't linger.
    const companyAgents = await db
      .select({ id: agents.id, runtimeConfig: agents.runtimeConfig })
      .from(agents)
      .where(eq(agents.companyId, existing.companyId));
    for (const agent of companyAgents) {
      const setting = readSubscriptionFailoverSetting(agent.runtimeConfig);
      if (setting.mode !== "custom" || !setting.memberIds?.includes(existing.id)) continue;
      await writeAgentFailover(agent.id, agent.runtimeConfig, {
        mode: "custom",
        memberIds: setting.memberIds.filter((id) => id !== existing.id),
      });
    }
  }

  async function reorder(companyId: string, memberIds: string[]) {
    const rows = await list(companyId);
    const known = new Set(rows.map((row) => row.id));
    if (memberIds.length !== rows.length || memberIds.some((id) => !known.has(id)) || new Set(memberIds).size !== memberIds.length) {
      throw unprocessable("Reorder must list every member of this company exactly once");
    }
    const now = new Date();
    await db.transaction(async (tx) => {
      for (const [index, id] of memberIds.entries()) {
        await tx
          .update(aiConnectionFailoverMembers)
          .set({ position: index, updatedAt: now })
          .where(and(eq(aiConnectionFailoverMembers.id, id), eq(aiConnectionFailoverMembers.companyId, companyId)));
      }
    });
    return list(companyId);
  }

  async function listAgentOptIns(companyId: string): Promise<AiFailoverAgentOptIn[]> {
    const rows = await db
      .select({ id: agents.id, name: agents.name, adapterType: agents.adapterType, status: agents.status, runtimeConfig: agents.runtimeConfig })
      .from(agents)
      .where(eq(agents.companyId, companyId))
      .orderBy(asc(agents.name));
    return rows
      .filter((row) => row.status !== "terminated")
      .map((row) => ({
        agentId: row.id,
        name: row.name,
        adapterType: row.adapterType,
        eligible: isAiConnectionFailoverAdapterType(row.adapterType),
        failover: readSubscriptionFailoverSetting(row.runtimeConfig),
      }));
  }

  async function setAgentFailover(companyId: string, agentId: string, setting: SubscriptionFailoverSetting) {
    const agent = await db
      .select({ id: agents.id, companyId: agents.companyId, adapterType: agents.adapterType, runtimeConfig: agents.runtimeConfig })
      .from(agents)
      .where(eq(agents.id, agentId))
      .then((rows) => rows[0] ?? null);
    if (!agent || agent.companyId !== companyId) throw notFound("Agent not found");
    if (setting.mode !== "off" && !isAiConnectionFailoverAdapterType(agent.adapterType)) {
      throw unprocessable("Model failover currently supports Claude Code (claude_local) agents only");
    }
    if (setting.mode === "custom") {
      const ids = setting.memberIds ?? [];
      if (ids.length === 0) throw unprocessable("A custom order needs at least one account");
      const owned = await db
        .select({ id: aiConnectionFailoverMembers.id })
        .from(aiConnectionFailoverMembers)
        .where(and(eq(aiConnectionFailoverMembers.companyId, companyId), inArray(aiConnectionFailoverMembers.id, ids)));
      if (owned.length !== new Set(ids).size) throw unprocessable("Custom order lists an unknown account");
    }
    await writeAgentFailover(agent.id, agent.runtimeConfig, setting);
    return readSubscriptionFailoverSetting(setting.mode === "off" ? {} : { subscriptionFailover: setting });
  }

  async function orderedForAgent(agent: { companyId: string; adapterType: string; runtimeConfig: unknown }) {
    if (!isAiConnectionFailoverAdapterType(agent.adapterType)) return [];
    const setting = readSubscriptionFailoverSetting(agent.runtimeConfig);
    if (setting.mode === "off") return [];
    return orderAiFailoverMembersForAgent(await list(agent.companyId), setting);
  }

  /**
   * Pick the account for a run. null = the agent has not opted in, or no
   * account is usable right now (the run then uses the agent's own setup,
   * which is today's behavior).
   */
  async function resolveForRun(input: {
    agent: { companyId: string; adapterType: string; runtimeConfig: unknown };
    now?: Date;
  }): Promise<AiFailoverRunSelection | null> {
    const member = selectAiFailoverMember(await orderedForAgent(input.agent), input.now ?? new Date());
    if (!member) return null;
    return {
      member,
      harness: normalizeAiFailoverHarness(member.harness),
      binding: aiFailoverMemberBinding(member),
      model: member.model,
      lineage: aiFailoverLineage(member),
    };
  }

  async function markUsed(id: string, now = new Date()) {
    await db.update(aiConnectionFailoverMembers).set({ lastUsedAt: now, updatedAt: now }).where(eq(aiConnectionFailoverMembers.id, id));
  }

  async function markExhausted(id: string, input: { until: Date; errorCode: string | null; message: string | null }) {
    await db
      .update(aiConnectionFailoverMembers)
      .set({ exhaustedUntil: input.until, lastErrorCode: input.errorCode, lastError: truncate(input.message), updatedAt: new Date() })
      .where(eq(aiConnectionFailoverMembers.id, id));
  }

  async function markNeedsAttention(id: string, input: { errorCode: string | null; message: string | null }) {
    await db
      .update(aiConnectionFailoverMembers)
      .set({ needsAttention: true, lastErrorCode: input.errorCode, lastError: truncate(input.message), updatedAt: new Date() })
      .where(eq(aiConnectionFailoverMembers.id, id));
  }

  /**
   * Record a failed run against its member. Returns whether another member is
   * usable now, i.e. whether to re-queue immediately.
   */
  async function recordRunOutcome(input: {
    agent: { companyId: string; adapterType: string; runtimeConfig: unknown };
    memberId: string;
    errorCode: string | null;
    errorMessage: string | null;
    retryNotBefore: Date | null;
    now?: Date;
  }): Promise<{ action: "none" | "exhausted" | "needs_attention"; failoverAvailable: boolean }> {
    const now = input.now ?? new Date();
    const member = await getById(input.memberId);
    if (!member) return { action: "none", failoverAvailable: false };
    let action: "none" | "exhausted" | "needs_attention" = "none";
    if (input.errorCode === "provider_quota") {
      const until = input.retryNotBefore && input.retryNotBefore.getTime() > now.getTime()
        ? input.retryNotBefore
        : new Date(now.getTime() + AI_FAILOVER_DEFAULT_EXHAUSTION_MS);
      await markExhausted(member.id, { until, errorCode: input.errorCode, message: input.errorMessage });
      action = "exhausted";
    } else if (
      (input.errorCode === "claude_auth_required" && member.connectionId)
      || (input.errorCode && isAiFailoverCrossHarness(member.harness) && CROSS_HARNESS_NEEDS_ATTENTION_CODES.has(input.errorCode))
    ) {
      // A rejected key or a missing CLI login does not fix itself; park it instead of looping on it.
      await markNeedsAttention(member.id, { errorCode: input.errorCode, message: input.errorMessage });
      action = "needs_attention";
    }
    if (action === "none") return { action, failoverAvailable: false };
    const next = selectAiFailoverMember(await orderedForAgent(input.agent), now, { excludeIds: new Set([member.id]) });
    return { action, failoverAvailable: next != null };
  }

  /** Whether an opted-in agent has a usable account now (used to skip the provider-limit hold). */
  async function hasUsableMember(agent: { companyId: string; adapterType: string; runtimeConfig: unknown }, now = new Date()) {
    return selectAiFailoverMember(await orderedForAgent(agent), now) != null;
  }

  /** 1-token Messages API request against a gateway member's endpoint. */
  async function test(existing: AiFailoverMemberRow, actor: { userId: string }) {
    const now = new Date();
    if (isAiFailoverCrossHarness(existing.harness)) {
      return { ok: null, status: deriveAiFailoverMemberStatus(existing, now), httpStatus: null,
        message: "Uses this machine's CLI login. Paperclip checks it on every run and parks it if the login is missing." };
    }
    const binding = aiFailoverMemberBinding(existing);
    if (!binding) {
      return { ok: null, status: deriveAiFailoverMemberStatus(existing, now), httpStatus: null,
        message: "Uses each agent's own setup. Paperclip checks it on every run." };
    }
    const probeAgent = await db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.companyId, existing.companyId), eq(agents.adapterType, "claude_local")))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (!probeAgent) {
      return { ok: null, status: deriveAiFailoverMemberStatus(existing, now), httpStatus: null,
        message: "Add a Claude Code agent to test this account." };
    }
    let selection: Awaited<ReturnType<typeof connections.select>>;
    let credential: string;
    try {
      selection = await connections.select({
        companyId: existing.companyId, userId: actor.userId, agentId: probeAgent.id,
        adapterType: "claude_local", model: existing.model ?? undefined, binding,
      });
      credential = await connections.runtimeCredential(selection);
    } catch (error) {
      await markNeedsAttention(existing.id, { errorCode: "connection_unavailable", message: error instanceof Error ? error.message : String(error) });
      return { ok: false, status: "needs_attention" as const, httpStatus: null,
        message: error instanceof Error ? error.message : "The account is unavailable" };
    }
    const routing = aiConnectionMetadataSchema.parse(selection.connection.config.ai).routing;
    if (!routing?.baseUrl) {
      return { ok: null, status: deriveAiFailoverMemberStatus(existing, now), httpStatus: null,
        message: "This is a direct Anthropic account; Paperclip checks it on every run." };
    }
    const url = `${routing.baseUrl.replace(/\/+$/, "")}/v1/messages`;
    let httpStatus: number;
    let body = "";
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
          ...(routing.auth === "api_key" ? { "x-api-key": credential } : { authorization: `Bearer ${credential}` }),
        },
        body: JSON.stringify({ model: existing.model ?? firstRoutingModel(routing.models), max_tokens: 1, messages: [{ role: "user", content: "ping" }] }),
        signal: AbortSignal.timeout(20_000),
      });
      httpStatus = response.status;
      body = (await response.text().catch(() => "")).slice(0, 500);
    } catch (error) {
      return { ok: false, status: deriveAiFailoverMemberStatus(existing, now), httpStatus: null,
        message: `Could not reach ${url}: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (httpStatus >= 200 && httpStatus < 300) {
      await db.update(aiConnectionFailoverMembers)
        .set({ needsAttention: false, exhaustedUntil: null, lastErrorCode: null, lastError: null, updatedAt: now })
        .where(eq(aiConnectionFailoverMembers.id, existing.id));
      return { ok: true, status: "active" as const, httpStatus, message: "The endpoint accepted the key." };
    }
    if (httpStatus === 401 || httpStatus === 403) {
      await markNeedsAttention(existing.id, { errorCode: `http_${httpStatus}`, message: body });
      return { ok: false, status: "needs_attention" as const, httpStatus, message: `Key rejected (${httpStatus}). ${body}`.trim() };
    }
    if (httpStatus === 402 || httpStatus === 429) {
      await markExhausted(existing.id, { until: new Date(now.getTime() + AI_FAILOVER_DEFAULT_EXHAUSTION_MS), errorCode: `http_${httpStatus}`, message: body });
      return { ok: false, status: "exhausted" as const, httpStatus, message: `Quota or balance exhausted (${httpStatus}). ${body}`.trim() };
    }
    return { ok: false, status: deriveAiFailoverMemberStatus(existing, now), httpStatus, message: `Unexpected response (${httpStatus}). ${body}`.trim() };
  }

  return {
    list, getById, create, update, remove, reorder, listAgentOptIns, setAgentFailover,
    resolveForRun, recordRunOutcome, hasUsableMember, markUsed, markExhausted, markNeedsAttention, test,
  };
}
