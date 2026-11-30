import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, companyModelSubscriptions } from "@paperclipai/db";
import {
  MODEL_SUBSCRIPTION_PRESETS,
  deriveModelSubscriptionStatus,
  orderSubscriptionsForAgent,
  readSubscriptionFailoverSetting,
  selectModelSubscription,
  type CreateModelSubscription,
  type ModelSubscription,
  type ModelSubscriptionAgentOptIn,
  type ModelSubscriptionProvider,
  type ModelSubscriptionTestResult,
  type SubscriptionFailoverSetting,
  type UpdateModelSubscription,
} from "@paperclipai/shared";
import { notFound, unprocessable } from "../errors.js";
import { getConfiguredSecretProvider } from "../secrets/configured-provider.js";
import { secretService } from "./secrets.js";

export type ModelSubscriptionRow = typeof companyModelSubscriptions.$inferSelect;

/** Default exhaustion window when the provider gives no reset time. */
export const MODEL_SUBSCRIPTION_DEFAULT_EXHAUSTION_MS = 60 * 60 * 1000;

/** Runtimes whose agents can take part in subscription failover (PR 1: Claude Code only). */
const FAILOVER_ADAPTER_TYPES = new Set(["claude_local"]);

/**
 * Env keys the subscription owns. Any agent-level value is replaced so the
 * run can't mix one provider's key with another provider's endpoint.
 */
const SUBSCRIPTION_OWNED_ENV_KEYS = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "CLAUDE_CODE_SUBAGENT_MODEL",
  "CLAUDE_CODE_USE_BEDROCK",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "CLAUDE_CODE_USE_VERTEX",
] as const;

const MODEL_ENV_KEYS = [
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "CLAUDE_CODE_SUBAGENT_MODEL",
] as const;

export function isSubscriptionFailoverAdapterType(adapterType: string) {
  return FAILOVER_ADAPTER_TYPES.has(adapterType);
}

function readEnvRecord(config: Record<string, unknown>): Record<string, unknown> {
  const env = config.env;
  return env && typeof env === "object" && !Array.isArray(env) ? { ...(env as Record<string, unknown>) } : {};
}

/**
 * Apply a subscription to an already-resolved adapter config (env values are
 * plain strings at this point). Pure so the env contract is unit-testable.
 */
export function applyModelSubscriptionToAdapterConfig(input: {
  config: Record<string, unknown>;
  subscription: Pick<ModelSubscriptionRow, "provider" | "baseUrl" | "model">;
  apiKey: string | null;
  hostEnv?: NodeJS.ProcessEnv;
}): Record<string, unknown> {
  const hostEnv = input.hostEnv ?? process.env;
  const env = readEnvRecord(input.config);
  for (const key of SUBSCRIPTION_OWNED_ENV_KEYS) delete env[key];
  const next: Record<string, unknown> = { ...input.config };
  const model = input.subscription.model?.trim() || null;

  if (input.subscription.provider === "anthropic_login") {
    // The machine's Claude Code login: no endpoint or key, keep the agent's own model unless pinned.
    if (model) next.model = model;
  } else {
    const baseUrl = input.subscription.baseUrl?.trim();
    if (!baseUrl) throw unprocessable("Model subscription has no base URL");
    if (!input.apiKey) throw unprocessable("Model subscription has no API key");
    env.ANTHROPIC_BASE_URL = baseUrl;
    env.ANTHROPIC_AUTH_TOKEN = input.apiKey;
    // A host-level API key would win over the bearer token; blank it for this run.
    if (hostEnv.ANTHROPIC_API_KEY) env.ANTHROPIC_API_KEY = "";
    if (model) {
      next.model = model;
      for (const key of MODEL_ENV_KEYS) env[key] = model;
    } else {
      delete next.model;
    }
  }
  next.env = env;
  return next;
}

/**
 * The session "lineage" of a subscription. Runs on the same lineage may resume
 * each other's Claude session; a different lineage needs a fresh session plus
 * a handoff note. No subscription and the local login share the "anthropic" lineage.
 */
export function modelSubscriptionSessionLineage(
  subscription: Pick<ModelSubscriptionRow, "id" | "provider"> | null | undefined,
): string {
  if (!subscription || subscription.provider === "anthropic_login") return "anthropic";
  return `subscription:${subscription.id}`;
}

export function toModelSubscriptionApi(row: ModelSubscriptionRow, now: Date = new Date()): ModelSubscription {
  return {
    id: row.id,
    companyId: row.companyId,
    name: row.name,
    provider: row.provider as ModelSubscriptionProvider,
    runtime: "claude_local",
    baseUrl: row.baseUrl,
    model: row.model,
    priority: row.priority,
    enabled: row.enabled,
    hasCredential: row.credentialSecretId != null,
    exhaustedUntil: row.exhaustedUntil ? row.exhaustedUntil.toISOString() : null,
    needsAttention: row.needsAttention,
    lastQuotaError: row.lastQuotaError,
    lastErrorCode: row.lastErrorCode,
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    status: deriveModelSubscriptionStatus(row, now),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function truncate(value: string | null | undefined, max = 500) {
  if (!value) return null;
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

export interface ModelSubscriptionRunSelection {
  subscription: ModelSubscriptionRow;
  config: Record<string, unknown>;
  secretEnvKeys: string[];
  lineage: string;
}

export function modelSubscriptionService(
  db: Db,
  deps: { fetchImpl?: typeof fetch } = {},
) {
  const secrets = secretService(db);
  const fetchImpl = deps.fetchImpl ?? fetch;

  async function list(companyId: string) {
    return db
      .select()
      .from(companyModelSubscriptions)
      .where(eq(companyModelSubscriptions.companyId, companyId))
      .orderBy(asc(companyModelSubscriptions.priority), asc(companyModelSubscriptions.createdAt));
  }

  async function getById(id: string) {
    return db
      .select()
      .from(companyModelSubscriptions)
      .where(eq(companyModelSubscriptions.id, id))
      .then((rows) => rows[0] ?? null);
  }

  async function storeApiKey(
    companyId: string,
    provider: ModelSubscriptionProvider,
    apiKey: string,
    actor: { userId: string | null },
  ) {
    const created = await secrets.create(
      companyId,
      {
        name: `Model subscription ${MODEL_SUBSCRIPTION_PRESETS[provider].label} ${randomUUID().slice(0, 8)}`,
        provider: getConfiguredSecretProvider(),
        value: apiKey,
        description: "API key for a company model subscription (Company Settings → Model subscriptions).",
      },
      { userId: actor.userId ?? "board", agentId: null },
    );
    return created.id;
  }

  function resolveBaseUrl(provider: ModelSubscriptionProvider, requested: string | null | undefined) {
    const preset = MODEL_SUBSCRIPTION_PRESETS[provider];
    if (!preset.baseUrlEditable) return preset.baseUrl;
    const baseUrl = requested?.trim() || null;
    if (!baseUrl) throw unprocessable("A custom endpoint needs a base URL");
    return baseUrl;
  }

  async function create(
    companyId: string,
    input: CreateModelSubscription,
    actor: { userId: string | null },
  ) {
    const preset = MODEL_SUBSCRIPTION_PRESETS[input.provider];
    if (preset.requiresApiKey && !input.apiKey) {
      throw unprocessable(`${preset.label} needs an API key`);
    }
    const baseUrl = resolveBaseUrl(input.provider, input.baseUrl);
    const existing = await list(companyId);
    const priority = existing.length > 0 ? Math.max(...existing.map((row) => row.priority)) + 1 : 0;
    const credentialSecretId = preset.requiresApiKey && input.apiKey
      ? await storeApiKey(companyId, input.provider, input.apiKey, actor)
      : null;
    const [row] = await db
      .insert(companyModelSubscriptions)
      .values({
        companyId,
        name: input.name,
        provider: input.provider,
        runtime: preset.runtime,
        baseUrl,
        credentialSecretId,
        model: input.model ?? preset.defaultModel,
        priority,
        enabled: input.enabled ?? true,
        createdByUserId: actor.userId,
      })
      .returning();
    return row!;
  }

  async function update(
    existing: ModelSubscriptionRow,
    input: UpdateModelSubscription,
    actor: { userId: string | null },
  ) {
    const provider = existing.provider as ModelSubscriptionProvider;
    const preset = MODEL_SUBSCRIPTION_PRESETS[provider];
    const patch: Partial<typeof companyModelSubscriptions.$inferInsert> = { updatedAt: new Date() };
    if (input.name !== undefined) patch.name = input.name;
    if (input.model !== undefined) patch.model = input.model;
    if (input.enabled !== undefined) patch.enabled = input.enabled;
    if (input.baseUrl !== undefined && preset.baseUrlEditable) patch.baseUrl = resolveBaseUrl(provider, input.baseUrl);
    if (input.apiKey && preset.requiresApiKey) {
      if (existing.credentialSecretId) {
        await secrets.rotate(existing.credentialSecretId, { value: input.apiKey }, {
          userId: actor.userId ?? "board",
          agentId: null,
        });
      } else {
        patch.credentialSecretId = await storeApiKey(existing.companyId, provider, input.apiKey, actor);
      }
      // A new key is the usual fix for "needs attention".
      patch.needsAttention = false;
    }
    if (input.resetHealth) {
      patch.exhaustedUntil = null;
      patch.needsAttention = false;
      patch.lastQuotaError = null;
      patch.lastErrorCode = null;
    }
    const [row] = await db
      .update(companyModelSubscriptions)
      .set(patch)
      .where(eq(companyModelSubscriptions.id, existing.id))
      .returning();
    return row!;
  }

  async function remove(existing: ModelSubscriptionRow) {
    await db.delete(companyModelSubscriptions).where(eq(companyModelSubscriptions.id, existing.id));
    if (existing.credentialSecretId) {
      await secrets.remove(existing.credentialSecretId).catch(() => null);
    }
    // Drop the id from any agent's custom order so stale ids don't linger.
    const companyAgents = await db
      .select({ id: agents.id, runtimeConfig: agents.runtimeConfig })
      .from(agents)
      .where(eq(agents.companyId, existing.companyId));
    for (const agent of companyAgents) {
      const setting = readSubscriptionFailoverSetting(agent.runtimeConfig);
      if (setting.mode !== "custom" || !setting.subscriptionIds?.includes(existing.id)) continue;
      await writeAgentFailover(agent.id, agent.runtimeConfig, {
        mode: "custom",
        subscriptionIds: setting.subscriptionIds.filter((id) => id !== existing.id),
      });
    }
  }

  async function reorder(companyId: string, subscriptionIds: string[]) {
    const rows = await list(companyId);
    const known = new Set(rows.map((row) => row.id));
    if (subscriptionIds.length !== rows.length || subscriptionIds.some((id) => !known.has(id))) {
      throw unprocessable("Reorder must list every subscription of this company exactly once");
    }
    if (new Set(subscriptionIds).size !== subscriptionIds.length) {
      throw unprocessable("Reorder list contains duplicates");
    }
    const now = new Date();
    await db.transaction(async (tx) => {
      for (const [index, id] of subscriptionIds.entries()) {
        await tx
          .update(companyModelSubscriptions)
          .set({ priority: index, updatedAt: now })
          .where(and(eq(companyModelSubscriptions.id, id), eq(companyModelSubscriptions.companyId, companyId)));
      }
    });
    return list(companyId);
  }

  async function writeAgentFailover(agentId: string, runtimeConfig: unknown, setting: SubscriptionFailoverSetting) {
    const base = runtimeConfig && typeof runtimeConfig === "object" && !Array.isArray(runtimeConfig)
      ? { ...(runtimeConfig as Record<string, unknown>) }
      : {};
    if (setting.mode === "off") delete base.subscriptionFailover;
    else base.subscriptionFailover = setting;
    await db.update(agents).set({ runtimeConfig: base, updatedAt: new Date() }).where(eq(agents.id, agentId));
  }

  async function listAgentOptIns(companyId: string): Promise<ModelSubscriptionAgentOptIn[]> {
    const rows = await db
      .select({
        id: agents.id,
        name: agents.name,
        adapterType: agents.adapterType,
        status: agents.status,
        runtimeConfig: agents.runtimeConfig,
      })
      .from(agents)
      .where(eq(agents.companyId, companyId))
      .orderBy(asc(agents.name));
    return rows
      .filter((row) => row.status !== "terminated")
      .map((row) => ({
        agentId: row.id,
        name: row.name,
        adapterType: row.adapterType,
        eligible: isSubscriptionFailoverAdapterType(row.adapterType),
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
    if (setting.mode !== "off" && !isSubscriptionFailoverAdapterType(agent.adapterType)) {
      throw unprocessable("Subscription failover currently supports Claude Code (claude_local) agents only");
    }
    if (setting.mode === "custom") {
      const ids = setting.subscriptionIds ?? [];
      if (ids.length === 0) throw unprocessable("A custom order needs at least one subscription");
      const owned = ids.length > 0
        ? await db
          .select({ id: companyModelSubscriptions.id })
          .from(companyModelSubscriptions)
          .where(and(eq(companyModelSubscriptions.companyId, companyId), inArray(companyModelSubscriptions.id, ids)))
        : [];
      if (owned.length !== new Set(ids).size) throw unprocessable("Custom order lists an unknown subscription");
    }
    await writeAgentFailover(agent.id, agent.runtimeConfig, setting);
    return readSubscriptionFailoverSetting(
      setting.mode === "off" ? {} : { subscriptionFailover: setting },
    );
  }

  async function orderedForAgent(agent: { companyId: string; adapterType: string; runtimeConfig: unknown }) {
    if (!isSubscriptionFailoverAdapterType(agent.adapterType)) return [];
    const setting = readSubscriptionFailoverSetting(agent.runtimeConfig);
    if (setting.mode === "off") return [];
    return orderSubscriptionsForAgent(await list(agent.companyId), setting, "claude_local");
  }

  /**
   * Pick and apply the subscription for a run. Returns null when the agent has
   * not opted in or no subscription is usable right now (the run then uses the
   * agent's own config, i.e. today's behavior).
   */
  async function resolveForRun(input: {
    agent: { id: string; companyId: string; adapterType: string; runtimeConfig: unknown };
    config: Record<string, unknown>;
    now?: Date;
  }): Promise<ModelSubscriptionRunSelection | null> {
    const ordered = await orderedForAgent(input.agent);
    if (ordered.length === 0) return null;
    const now = input.now ?? new Date();
    const unusable = new Set<string>();
    for (;;) {
      const subscription = selectModelSubscription(ordered, now, { excludeIds: unusable });
      if (!subscription) return null;
      let apiKey: string | null = null;
      if (subscription.provider !== "anthropic_login") {
        if (!subscription.credentialSecretId) {
          await markNeedsAttention(subscription.id, { errorCode: "credential_missing", message: "No API key stored" });
          unusable.add(subscription.id);
          continue;
        }
        try {
          apiKey = await secrets.resolveSecretValue(input.agent.companyId, subscription.credentialSecretId, "latest");
        } catch (error) {
          await markNeedsAttention(subscription.id, {
            errorCode: "credential_unavailable",
            message: error instanceof Error ? error.message : String(error),
          });
          unusable.add(subscription.id);
          continue;
        }
      }
      return {
        subscription,
        config: applyModelSubscriptionToAdapterConfig({ config: input.config, subscription, apiKey }),
        secretEnvKeys: apiKey ? ["ANTHROPIC_AUTH_TOKEN"] : [],
        lineage: modelSubscriptionSessionLineage(subscription),
      };
    }
  }

  async function markUsed(id: string, now = new Date()) {
    await db
      .update(companyModelSubscriptions)
      .set({ lastUsedAt: now, updatedAt: now })
      .where(eq(companyModelSubscriptions.id, id));
  }

  async function markExhausted(
    id: string,
    input: { until: Date; errorCode: string | null; message: string | null },
  ) {
    await db
      .update(companyModelSubscriptions)
      .set({
        exhaustedUntil: input.until,
        lastErrorCode: input.errorCode,
        lastQuotaError: truncate(input.message),
        updatedAt: new Date(),
      })
      .where(eq(companyModelSubscriptions.id, id));
  }

  async function markNeedsAttention(id: string, input: { errorCode: string | null; message: string | null }) {
    await db
      .update(companyModelSubscriptions)
      .set({
        needsAttention: true,
        lastErrorCode: input.errorCode,
        lastQuotaError: truncate(input.message),
        updatedAt: new Date(),
      })
      .where(eq(companyModelSubscriptions.id, id));
  }

  /**
   * Record a finished run's outcome against its subscription. Returns whether
   * another subscription is usable now, i.e. whether to re-queue immediately.
   */
  async function recordRunOutcome(input: {
    agent: { id: string; companyId: string; adapterType: string; runtimeConfig: unknown };
    subscriptionId: string;
    outcome: string;
    errorCode: string | null;
    errorMessage: string | null;
    retryNotBefore: Date | null;
    now?: Date;
  }): Promise<{ action: "none" | "exhausted" | "needs_attention"; failoverAvailable: boolean }> {
    const now = input.now ?? new Date();
    const subscription = await getById(input.subscriptionId);
    if (!subscription) return { action: "none", failoverAvailable: false };
    let action: "none" | "exhausted" | "needs_attention" = "none";
    if (input.outcome === "failed" && input.errorCode === "provider_quota") {
      const until = input.retryNotBefore && input.retryNotBefore.getTime() > now.getTime()
        ? input.retryNotBefore
        : new Date(now.getTime() + MODEL_SUBSCRIPTION_DEFAULT_EXHAUSTION_MS);
      await markExhausted(subscription.id, { until, errorCode: input.errorCode, message: input.errorMessage });
      action = "exhausted";
    } else if (
      input.outcome === "failed" &&
      input.errorCode === "claude_auth_required" &&
      subscription.provider !== "anthropic_login"
    ) {
      // An invalid key does not fix itself; park it instead of looping on it.
      await markNeedsAttention(subscription.id, { errorCode: input.errorCode, message: input.errorMessage });
      action = "needs_attention";
    }
    if (action === "none") return { action, failoverAvailable: false };
    const ordered = await orderedForAgent(input.agent);
    const next = selectModelSubscription(ordered, now, { excludeIds: new Set([subscription.id]) });
    return { action, failoverAvailable: next != null };
  }

  async function test(existing: ModelSubscriptionRow): Promise<ModelSubscriptionTestResult> {
    const now = new Date();
    if (existing.provider === "anthropic_login") {
      return {
        ok: null,
        status: deriveModelSubscriptionStatus(existing, now),
        httpStatus: null,
        message: "Uses this machine's Claude Code login. Paperclip checks it on every run.",
      };
    }
    if (!existing.credentialSecretId || !existing.baseUrl) {
      await markNeedsAttention(existing.id, { errorCode: "credential_missing", message: "No API key or base URL" });
      return { ok: false, status: "needs_attention", httpStatus: null, message: "No API key or base URL is stored." };
    }
    const apiKey = await secrets.resolveSecretValue(existing.companyId, existing.credentialSecretId, "latest");
    const url = `${existing.baseUrl.replace(/\/+$/, "")}/v1/messages`;
    let httpStatus: number | null = null;
    let bodyText = "";
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
          authorization: `Bearer ${apiKey}`,
          "x-api-key": apiKey,
        },
        body: JSON.stringify({
          model: existing.model ?? MODEL_SUBSCRIPTION_PRESETS[existing.provider as ModelSubscriptionProvider]?.defaultModel,
          max_tokens: 1,
          messages: [{ role: "user", content: "ping" }],
        }),
        signal: AbortSignal.timeout(20_000),
      });
      httpStatus = response.status;
      bodyText = (await response.text().catch(() => "")).slice(0, 500);
    } catch (error) {
      return {
        ok: false,
        status: deriveModelSubscriptionStatus(existing, now),
        httpStatus: null,
        message: `Could not reach ${url}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (httpStatus >= 200 && httpStatus < 300) {
      const [row] = await db
        .update(companyModelSubscriptions)
        .set({ needsAttention: false, exhaustedUntil: null, lastErrorCode: null, lastQuotaError: null, updatedAt: now })
        .where(eq(companyModelSubscriptions.id, existing.id))
        .returning();
      return { ok: true, status: deriveModelSubscriptionStatus(row!, now), httpStatus, message: "The endpoint accepted the key." };
    }
    if (httpStatus === 401 || httpStatus === 403) {
      await markNeedsAttention(existing.id, { errorCode: `http_${httpStatus}`, message: bodyText });
      return { ok: false, status: "needs_attention", httpStatus, message: `Key rejected (${httpStatus}). ${bodyText}`.trim() };
    }
    if (httpStatus === 402 || httpStatus === 429) {
      const until = new Date(now.getTime() + MODEL_SUBSCRIPTION_DEFAULT_EXHAUSTION_MS);
      await markExhausted(existing.id, { until, errorCode: `http_${httpStatus}`, message: bodyText });
      return { ok: false, status: "exhausted", httpStatus, message: `Quota or balance exhausted (${httpStatus}). ${bodyText}`.trim() };
    }
    return {
      ok: false,
      status: deriveModelSubscriptionStatus(existing, now),
      httpStatus,
      message: `Unexpected response (${httpStatus}). ${bodyText}`.trim(),
    };
  }

  return {
    list,
    getById,
    create,
    update,
    remove,
    reorder,
    listAgentOptIns,
    setAgentFailover,
    resolveForRun,
    recordRunOutcome,
    markUsed,
    markExhausted,
    markNeedsAttention,
    test,
  };
}
