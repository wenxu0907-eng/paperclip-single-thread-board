import { z } from "zod";

/**
 * Company model subscriptions: an ordered list of accounts an opted-in agent
 * fails over across when one hits its provider quota. PR 1 covers the Claude
 * Code harness only, so every provider here is either the machine's Claude
 * login or an Anthropic-compatible endpoint Claude Code can talk to.
 */

export const MODEL_SUBSCRIPTION_PROVIDERS = [
  "anthropic_login",
  "kimi",
  "deepseek",
  "glm",
  "custom_anthropic_compatible",
] as const;
export type ModelSubscriptionProvider = (typeof MODEL_SUBSCRIPTION_PROVIDERS)[number];

export const MODEL_SUBSCRIPTION_RUNTIMES = ["claude_local"] as const;
export type ModelSubscriptionRuntime = (typeof MODEL_SUBSCRIPTION_RUNTIMES)[number];

export interface ModelSubscriptionPreset {
  provider: ModelSubscriptionProvider;
  label: string;
  runtime: ModelSubscriptionRuntime;
  /** null for the local Claude login; required for every keyed provider. */
  baseUrl: string | null;
  baseUrlEditable: boolean;
  requiresApiKey: boolean;
  defaultModel: string | null;
  docsUrl: string | null;
}

// Endpoints verified against each provider's Claude Code guide on 2026-11-30.
export const MODEL_SUBSCRIPTION_PRESETS: Record<ModelSubscriptionProvider, ModelSubscriptionPreset> = {
  anthropic_login: {
    provider: "anthropic_login",
    label: "Claude (local login)",
    runtime: "claude_local",
    baseUrl: null,
    baseUrlEditable: false,
    requiresApiKey: false,
    defaultModel: null,
    docsUrl: null,
  },
  kimi: {
    provider: "kimi",
    label: "Kimi (Moonshot)",
    runtime: "claude_local",
    baseUrl: "https://api.moonshot.ai/anthropic",
    baseUrlEditable: false,
    requiresApiKey: true,
    defaultModel: "kimi-k2.5",
    docsUrl: "https://platform.kimi.com/docs/guide/claude-code-kimi",
  },
  deepseek: {
    provider: "deepseek",
    label: "DeepSeek",
    runtime: "claude_local",
    baseUrl: "https://api.deepseek.com/anthropic",
    baseUrlEditable: false,
    requiresApiKey: true,
    defaultModel: "deepseek-chat",
    docsUrl: "https://api-docs.deepseek.com/guides/anthropic_api",
  },
  glm: {
    provider: "glm",
    label: "GLM (Z.ai coding plan)",
    runtime: "claude_local",
    baseUrl: "https://api.z.ai/api/anthropic",
    baseUrlEditable: false,
    requiresApiKey: true,
    defaultModel: "glm-4.6",
    docsUrl: "https://docs.z.ai/devpack/tool/claude",
  },
  custom_anthropic_compatible: {
    provider: "custom_anthropic_compatible",
    label: "Custom Anthropic-compatible endpoint",
    runtime: "claude_local",
    baseUrl: null,
    baseUrlEditable: true,
    requiresApiKey: true,
    defaultModel: null,
    docsUrl: null,
  },
};

export type ModelSubscriptionStatus = "active" | "exhausted" | "needs_attention" | "disabled";

export interface ModelSubscription {
  id: string;
  companyId: string;
  name: string;
  provider: ModelSubscriptionProvider;
  runtime: ModelSubscriptionRuntime;
  baseUrl: string | null;
  model: string | null;
  priority: number;
  enabled: boolean;
  hasCredential: boolean;
  exhaustedUntil: string | null;
  needsAttention: boolean;
  lastQuotaError: string | null;
  lastErrorCode: string | null;
  lastUsedAt: string | null;
  status: ModelSubscriptionStatus;
  createdAt: string;
  updatedAt: string;
}

export interface ModelSubscriptionTestResult {
  ok: boolean | null;
  status: ModelSubscriptionStatus;
  httpStatus: number | null;
  message: string;
}

export interface ModelSubscriptionAgentOptIn {
  agentId: string;
  name: string;
  adapterType: string;
  eligible: boolean;
  failover: SubscriptionFailoverSetting;
}

export interface ModelSubscriptionListResponse {
  subscriptions: ModelSubscription[];
  agents: ModelSubscriptionAgentOptIn[];
}

// ---- per-agent opt-in: agent.runtimeConfig.subscriptionFailover ----

export const SUBSCRIPTION_FAILOVER_MODES = ["off", "company_order", "custom"] as const;
export type SubscriptionFailoverMode = (typeof SUBSCRIPTION_FAILOVER_MODES)[number];

export interface SubscriptionFailoverSetting {
  mode: SubscriptionFailoverMode;
  /** Ordered subset for mode "custom"; ignored otherwise. */
  subscriptionIds?: string[];
}

export const subscriptionFailoverSettingSchema = z.object({
  mode: z.enum(SUBSCRIPTION_FAILOVER_MODES),
  subscriptionIds: z.array(z.string().uuid()).max(50).optional(),
}).strict();

export function readSubscriptionFailoverSetting(runtimeConfig: unknown): SubscriptionFailoverSetting {
  const raw = runtimeConfig && typeof runtimeConfig === "object"
    ? (runtimeConfig as Record<string, unknown>).subscriptionFailover
    : undefined;
  if (raw === "company_order") return { mode: "company_order" };
  const parsed = subscriptionFailoverSettingSchema.safeParse(raw);
  if (!parsed.success) return { mode: "off" };
  if (parsed.data.mode === "custom") {
    return { mode: "custom", subscriptionIds: parsed.data.subscriptionIds ?? [] };
  }
  return { mode: parsed.data.mode };
}

// ---- status + selection (pure, shared by server and UI) ----

export interface ModelSubscriptionHealth {
  enabled: boolean;
  needsAttention: boolean;
  exhaustedUntil: Date | string | null;
}

function toTime(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

export function deriveModelSubscriptionStatus(
  subscription: ModelSubscriptionHealth,
  now: Date = new Date(),
): ModelSubscriptionStatus {
  if (!subscription.enabled) return "disabled";
  if (subscription.needsAttention) return "needs_attention";
  const exhaustedUntil = toTime(subscription.exhaustedUntil);
  if (exhaustedUntil !== null && exhaustedUntil > now.getTime()) return "exhausted";
  return "active";
}

export interface SelectableModelSubscription extends ModelSubscriptionHealth {
  id: string;
  priority: number;
  runtime: string;
}

/**
 * Order the subscriptions an agent may use: company priority order, or the
 * agent's custom subset order. Returns [] when failover is off.
 */
export function orderSubscriptionsForAgent<T extends SelectableModelSubscription>(
  subscriptions: readonly T[],
  setting: SubscriptionFailoverSetting,
  runtime: string,
): T[] {
  if (setting.mode === "off") return [];
  const sameRuntime = subscriptions.filter((entry) => entry.runtime === runtime);
  if (setting.mode === "custom") {
    const byId = new Map(sameRuntime.map((entry) => [entry.id, entry]));
    return (setting.subscriptionIds ?? [])
      .map((id) => byId.get(id))
      .filter((entry): entry is T => Boolean(entry));
  }
  return [...sameRuntime].sort((a, b) => a.priority - b.priority);
}

/** The highest-priority usable subscription, or null when none is usable right now. */
export function selectModelSubscription<T extends SelectableModelSubscription>(
  ordered: readonly T[],
  now: Date = new Date(),
  opts?: { excludeIds?: ReadonlySet<string> },
): T | null {
  for (const entry of ordered) {
    if (opts?.excludeIds?.has(entry.id)) continue;
    if (deriveModelSubscriptionStatus(entry, now) === "active") return entry;
  }
  return null;
}

// ---- API validators ----

const optionalTrimmed = (max: number) => z.string().trim().min(1).max(max).nullable().optional();

export const createModelSubscriptionSchema = z.object({
  name: z.string().trim().min(1).max(120),
  provider: z.enum(MODEL_SUBSCRIPTION_PROVIDERS),
  baseUrl: z.string().trim().url().max(500).nullable().optional(),
  model: optionalTrimmed(200),
  apiKey: z.string().trim().min(1).max(4000).optional(),
  enabled: z.boolean().optional(),
}).strict();
export type CreateModelSubscription = z.infer<typeof createModelSubscriptionSchema>;

export const updateModelSubscriptionSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  baseUrl: z.string().trim().url().max(500).nullable().optional(),
  model: optionalTrimmed(200),
  apiKey: z.string().trim().min(1).max(4000).optional(),
  enabled: z.boolean().optional(),
  /** Clear exhausted / needs-attention state by hand. */
  resetHealth: z.boolean().optional(),
}).strict();
export type UpdateModelSubscription = z.infer<typeof updateModelSubscriptionSchema>;

export const reorderModelSubscriptionsSchema = z.object({
  subscriptionIds: z.array(z.string().uuid()).min(1).max(50),
}).strict();
export type ReorderModelSubscriptions = z.infer<typeof reorderModelSubscriptionsSchema>;

export const setAgentSubscriptionFailoverSchema = subscriptionFailoverSettingSchema;
export type SetAgentSubscriptionFailover = z.infer<typeof setAgentSubscriptionFailoverSchema>;
