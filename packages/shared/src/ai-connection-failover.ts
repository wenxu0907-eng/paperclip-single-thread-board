import { z } from "zod";
import type { AiAuthMethod, AiProvider } from "./ai-connections.js";

/**
 * Ordered failover across AI connections for Claude Code (claude_local) agents.
 * When a run fails because its account is out of quota, the account is marked
 * exhausted until it resets and the task is re-queued immediately on the next
 * usable member. A member is either an existing AI connection (connection +
 * grant, e.g. a Kimi / DeepSeek / GLM Messages-API gateway), the agent's own
 * default setup (e.g. the machine's Claude Code login), or another harness's
 * local login (Codex CLI / Gemini CLI, COM-546).
 */

export const AI_CONNECTION_FAILOVER_ADAPTER_TYPES = ["claude_local"] as const;

/**
 * Harness a member runs on. claude_local members keep the agent's harness;
 * codex_local / gemini_local members switch the run to that CLI's local login,
 * with the memory bridge carrying Claude auto-memory across.
 */
export const AI_FAILOVER_HARNESSES = ["claude_local", "codex_local", "gemini_local"] as const;
export type AiFailoverHarness = (typeof AI_FAILOVER_HARNESSES)[number];
export const AI_FAILOVER_CROSS_HARNESS_LABELS: Record<Exclude<AiFailoverHarness, "claude_local">, string> = {
  codex_local: "Codex CLI (local login)",
  gemini_local: "Gemini CLI (local login)",
};

export function normalizeAiFailoverHarness(value: unknown): AiFailoverHarness {
  return (AI_FAILOVER_HARNESSES as readonly unknown[]).includes(value) ? value as AiFailoverHarness : "claude_local";
}

export function isAiFailoverCrossHarness(harness: AiFailoverHarness | string | null | undefined) {
  return normalizeAiFailoverHarness(harness) !== "claude_local";
}

/**
 * Anthropic-compatible coding-plan endpoints Claude Code can call. Saved as
 * Messages-API gateway connections. Verified against each provider's Claude
 * Code guide on 2026-11-30.
 */
export const ANTHROPIC_COMPATIBLE_GATEWAY_PRESETS = [
  {
    id: "kimi",
    label: "Kimi (Moonshot)",
    baseUrl: "https://api.moonshot.ai/anthropic",
    auth: "bearer" as const,
    models: ["kimi-k2.5"],
    docsUrl: "https://platform.kimi.com/docs/guide/claude-code-kimi",
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com/anthropic",
    auth: "bearer" as const,
    models: ["deepseek-chat"],
    docsUrl: "https://api-docs.deepseek.com/guides/anthropic_api",
  },
  {
    id: "glm",
    label: "GLM (Z.ai coding plan)",
    baseUrl: "https://api.z.ai/api/anthropic",
    auth: "bearer" as const,
    models: ["glm-4.6"],
    docsUrl: "https://docs.z.ai/devpack/tool/claude",
  },
] as const;
export type AnthropicCompatibleGatewayPreset = (typeof ANTHROPIC_COMPATIBLE_GATEWAY_PRESETS)[number];

export type AiFailoverMemberStatus = "active" | "exhausted" | "needs_attention" | "disabled";

export interface AiFailoverMember {
  id: string;
  companyId: string;
  position: number;
  harness: AiFailoverHarness;
  /** null = the agent's own default setup, or a cross-harness local login. */
  connectionId: string | null;
  grantId: string | null;
  provider: AiProvider | null;
  method: AiAuthMethod | null;
  label: string;
  model: string | null;
  enabled: boolean;
  exhaustedUntil: string | null;
  needsAttention: boolean;
  lastErrorCode: string | null;
  lastError: string | null;
  lastUsedAt: string | null;
  status: AiFailoverMemberStatus;
  createdAt: string;
  updatedAt: string;
}

export interface AiFailoverAgentOptIn {
  agentId: string;
  name: string;
  adapterType: string;
  eligible: boolean;
  failover: SubscriptionFailoverSetting;
}

export interface AiFailoverListResponse {
  members: AiFailoverMember[];
  agents: AiFailoverAgentOptIn[];
}

// ---- per-agent opt-in: agent.runtimeConfig.subscriptionFailover ----

export const SUBSCRIPTION_FAILOVER_MODES = ["off", "company_order", "custom"] as const;
export type SubscriptionFailoverMode = (typeof SUBSCRIPTION_FAILOVER_MODES)[number];

export interface SubscriptionFailoverSetting {
  mode: SubscriptionFailoverMode;
  /** Ordered subset of member ids for mode "custom". */
  memberIds?: string[];
}

export const subscriptionFailoverSettingSchema = z.object({
  mode: z.enum(SUBSCRIPTION_FAILOVER_MODES),
  memberIds: z.array(z.string().uuid()).max(50).optional(),
}).strict();

export function readSubscriptionFailoverSetting(runtimeConfig: unknown): SubscriptionFailoverSetting {
  const raw = runtimeConfig && typeof runtimeConfig === "object"
    ? (runtimeConfig as Record<string, unknown>).subscriptionFailover
    : undefined;
  if (raw === "company_order") return { mode: "company_order" };
  const parsed = subscriptionFailoverSettingSchema.safeParse(raw);
  if (!parsed.success) return { mode: "off" };
  if (parsed.data.mode === "custom") return { mode: "custom", memberIds: parsed.data.memberIds ?? [] };
  return { mode: parsed.data.mode };
}

export function isAiConnectionFailoverAdapterType(adapterType: string) {
  return (AI_CONNECTION_FAILOVER_ADAPTER_TYPES as readonly string[]).includes(adapterType);
}

// ---- status + selection (pure; shared by server and UI) ----

export interface AiFailoverHealth {
  enabled: boolean;
  needsAttention: boolean;
  exhaustedUntil: Date | string | null;
}

function toTime(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

export function deriveAiFailoverMemberStatus(member: AiFailoverHealth, now: Date = new Date()): AiFailoverMemberStatus {
  if (!member.enabled) return "disabled";
  if (member.needsAttention) return "needs_attention";
  const exhaustedUntil = toTime(member.exhaustedUntil);
  if (exhaustedUntil !== null && exhaustedUntil > now.getTime()) return "exhausted";
  return "active";
}

export interface SelectableAiFailoverMember extends AiFailoverHealth {
  id: string;
  position: number;
}

/** Members an agent may use, in order; [] when failover is off. */
export function orderAiFailoverMembersForAgent<T extends SelectableAiFailoverMember>(
  members: readonly T[],
  setting: SubscriptionFailoverSetting,
): T[] {
  if (setting.mode === "off") return [];
  if (setting.mode === "custom") {
    const byId = new Map(members.map((member) => [member.id, member]));
    return (setting.memberIds ?? []).map((id) => byId.get(id)).filter((member): member is T => Boolean(member));
  }
  return [...members].sort((a, b) => a.position - b.position);
}

export function selectAiFailoverMember<T extends SelectableAiFailoverMember>(
  ordered: readonly T[],
  now: Date = new Date(),
  opts?: { excludeIds?: ReadonlySet<string> },
): T | null {
  for (const member of ordered) {
    if (opts?.excludeIds?.has(member.id)) continue;
    if (deriveAiFailoverMemberStatus(member, now) === "active") return member;
  }
  return null;
}

/**
 * Session lineage of a member: runs on the same lineage may resume each
 * other's Claude session; a different lineage needs a fresh session.
 */
export function aiFailoverLineage(
  member: { connectionId: string | null; grantId: string | null; harness?: string | null } | null | undefined,
) {
  if (member && isAiFailoverCrossHarness(member.harness)) return `harness:${normalizeAiFailoverHarness(member.harness)}`;
  if (!member?.connectionId || !member.grantId) return "default";
  return `connection:${member.connectionId}:${member.grantId}`;
}

// ---- API validators ----

export const createAiFailoverMemberSchema = z.object({
  /** Omit (or claude_local) for Claude Code; codex_local / gemini_local use that CLI's local login. */
  harness: z.enum(AI_FAILOVER_HARNESSES).optional(),
  /** Omit both for the agent's own default setup. */
  connectionId: z.string().uuid().nullable().optional(),
  grantId: z.string().uuid().nullable().optional(),
  label: z.string().trim().min(1).max(160).optional(),
  model: z.string().trim().min(1).max(200).nullable().optional(),
  enabled: z.boolean().optional(),
}).strict().refine(
  (value) => Boolean(value.connectionId) === Boolean(value.grantId),
  "connectionId and grantId go together",
).refine(
  (value) => !isAiFailoverCrossHarness(value.harness) || !value.connectionId,
  "Codex and Gemini members use the CLI's local login, not an AI connection",
);
export type CreateAiFailoverMember = z.infer<typeof createAiFailoverMemberSchema>;

export const updateAiFailoverMemberSchema = z.object({
  label: z.string().trim().min(1).max(160).optional(),
  model: z.string().trim().min(1).max(200).nullable().optional(),
  enabled: z.boolean().optional(),
  /** Clear exhausted / needs-attention state by hand. */
  resetHealth: z.boolean().optional(),
}).strict();
export type UpdateAiFailoverMember = z.infer<typeof updateAiFailoverMemberSchema>;

export const reorderAiFailoverMembersSchema = z.object({
  memberIds: z.array(z.string().uuid()).min(1).max(50),
}).strict();
export type ReorderAiFailoverMembers = z.infer<typeof reorderAiFailoverMembersSchema>;

export const setAgentSubscriptionFailoverSchema = subscriptionFailoverSettingSchema;
export type SetAgentSubscriptionFailover = z.infer<typeof setAgentSubscriptionFailoverSchema>;
