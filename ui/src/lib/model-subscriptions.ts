import type { ModelSubscription } from "@paperclipai/shared";

export type ModelSubscriptionChipTone = "green" | "amber" | "red" | "grey";

export interface ModelSubscriptionStatusChip {
  label: string;
  tone: ModelSubscriptionChipTone;
  /** Extra context (e.g. the last quota error) for a tooltip / subtext. */
  detail: string | null;
}

function sameLocalDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** "HH:MM" in local time, prefixed with "Mon D, " when not today. */
export function formatExhaustedUntil(value: string, now: Date = new Date()): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (sameLocalDay(date, now)) return time;
  const day = date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return `${day}, ${time}`;
}

export function formatModelSubscriptionStatus(
  subscription: Pick<ModelSubscription, "status" | "exhaustedUntil" | "lastQuotaError">,
  now: Date = new Date(),
): ModelSubscriptionStatusChip {
  switch (subscription.status) {
    case "disabled":
      return { label: "Disabled", tone: "grey", detail: null };
    case "needs_attention":
      return { label: "Needs attention", tone: "red", detail: subscription.lastQuotaError ?? null };
    case "exhausted":
      return {
        label: subscription.exhaustedUntil
          ? `Exhausted until ${formatExhaustedUntil(subscription.exhaustedUntil, now)}`
          : "Exhausted",
        tone: "amber",
        detail: subscription.lastQuotaError ?? null,
      };
    case "active":
    default:
      return { label: "Active", tone: "green", detail: null };
  }
}

/** Returns a new id list with the item at `index` moved by `delta`, or null when out of bounds. */
export function moveSubscriptionId(ids: readonly string[], index: number, delta: -1 | 1): string[] | null {
  const target = index + delta;
  if (index < 0 || index >= ids.length || target < 0 || target >= ids.length) return null;
  const next = [...ids];
  const [moved] = next.splice(index, 1);
  next.splice(target, 0, moved!);
  return next;
}

/** Toggle `id` in a custom selection, keeping the result in company order. */
export function toggleCustomSubscription(
  companyOrder: readonly string[],
  selected: readonly string[],
  id: string,
  checked: boolean,
): string[] {
  const set = new Set(selected);
  if (checked) set.add(id);
  else set.delete(id);
  return companyOrder.filter((entry) => set.has(entry));
}
