import type { AiFailoverMember, AiManagedConnectionSummary, SubscriptionFailoverSetting } from "@paperclipai/shared";

export type AiFailoverChipTone = "green" | "amber" | "red" | "grey";

export interface AiFailoverStatusChip {
  label: string;
  tone: AiFailoverChipTone;
  detail: string | null;
}

const pad = (value: number) => String(value).padStart(2, "0");

/** "14:05" for today, "Dec 1 14:05" for any other local day. */
export function formatAiFailoverResetTime(value: string, now: Date = new Date()): string {
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return value;
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  const sameDay = at.getFullYear() === now.getFullYear() && at.getMonth() === now.getMonth() && at.getDate() === now.getDate();
  if (sameDay) return time;
  return `${at.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${time}`;
}

export function aiFailoverStatusChip(
  member: Pick<AiFailoverMember, "status" | "exhaustedUntil" | "lastError">,
  now: Date = new Date(),
): AiFailoverStatusChip {
  switch (member.status) {
    case "disabled":
      return { label: "Disabled", tone: "grey", detail: null };
    case "needs_attention":
      return { label: "Needs attention", tone: "red", detail: member.lastError };
    case "exhausted":
      return {
        label: member.exhaustedUntil ? `Exhausted until ${formatAiFailoverResetTime(member.exhaustedUntil, now)}` : "Exhausted",
        tone: "amber",
        detail: member.lastError,
      };
    default:
      return { label: "Active", tone: "green", detail: null };
  }
}

/** Full id list with `id` moved one step up (-1) or down (+1); null when it cannot move. */
export function moveAiFailoverMemberId(ids: readonly string[], id: string, direction: -1 | 1): string[] | null {
  const from = ids.indexOf(id);
  const to = from + direction;
  if (from < 0 || to < 0 || to >= ids.length) return null;
  const next = [...ids];
  [next[from], next[to]] = [next[to]!, next[from]!];
  return next;
}

/** Toggle a member in a custom order, keeping the company order of `orderedIds`. */
export function toggleAiFailoverCustomMember(
  orderedIds: readonly string[],
  selected: readonly string[],
  id: string,
  checked: boolean,
): string[] {
  const set = new Set(selected);
  if (checked) set.add(id);
  else set.delete(id);
  return orderedIds.filter((memberId) => set.has(memberId));
}

export function aiFailoverSettingFromMode(
  mode: SubscriptionFailoverSetting["mode"],
  current: SubscriptionFailoverSetting,
  orderedIds: readonly string[],
): SubscriptionFailoverSetting {
  if (mode !== "custom") return { mode };
  const memberIds = current.mode === "custom" && current.memberIds ? current.memberIds : [...orderedIds];
  return { mode: "custom", memberIds: orderedIds.filter((id) => memberIds.includes(id)) };
}

/** Anthropic connections (including Messages-API gateways) not already in the list. */
export function eligibleAiFailoverConnections(
  connections: readonly AiManagedConnectionSummary[],
  members: readonly Pick<AiFailoverMember, "connectionId" | "grantId">[],
): AiManagedConnectionSummary[] {
  const used = new Set(members.filter((m) => m.grantId).map((m) => m.grantId));
  return connections.filter((connection) => connection.provider === "anthropic" && !used.has(connection.grantId));
}

export function hasAiFailoverOwnSetupMember(members: readonly Pick<AiFailoverMember, "connectionId">[]): boolean {
  return members.some((member) => member.connectionId === null);
}
