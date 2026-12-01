// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AiFailoverListResponse, AiFailoverMember } from "@paperclipai/shared";
import { AiConnectionFailoverPanel } from "./AiConnectionFailoverPanel";
import { aiConnectionFailoverApi } from "@/api/aiConnectionFailover";

vi.mock("@/api/aiConnectionFailover", () => ({ aiConnectionFailoverApi: {
  list: vi.fn(), create: vi.fn(async () => ({})), reorder: vi.fn(async () => []), setAgent: vi.fn(async () => ({})),
  update: vi.fn(async () => ({})), remove: vi.fn(async () => undefined), test: vi.fn(async () => ({ ok: true, status: "active", httpStatus: 200, message: "Looks good" })),
} }));
vi.mock("@/api/ai-connections", () => ({ aiConnectionsApi: { list: vi.fn(async () => ({ canManageConnections: true, connections: [
  { id: "c1", grantId: "g1", provider: "anthropic", name: "Kimi", routing: { kind: "gateway", protocol: "messages", auth: "bearer", models: [{ id: "kimi-k2.5" }] } },
  { id: "c2", grantId: "g2", provider: "openai", name: "OpenAI" },
  { id: "c3", grantId: "g3", provider: "anthropic", name: "Already used" },
] })) } }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const member = (over: Partial<AiFailoverMember>): AiFailoverMember => ({
  id: "m", companyId: "company", position: 0, connectionId: null, grantId: null, provider: null, method: null, label: "Member",
  model: null, enabled: true, exhaustedUntil: null, needsAttention: false, lastErrorCode: null, lastError: null, lastUsedAt: null,
  status: "active", createdAt: "", updatedAt: "", ...over,
});
const data: AiFailoverListResponse = {
  members: [
    member({ id: "a", position: 0, connectionId: "c3", grantId: "g3", label: "Claude Max" }),
    member({ id: "b", position: 1, label: "Broken", status: "needs_attention", needsAttention: true, lastError: "Invalid key" }),
  ],
  agents: [
    { agentId: "x", name: "Coder", adapterType: "claude_local", eligible: true, failover: { mode: "custom", memberIds: ["b"] } },
    { agentId: "y", name: "Codex", adapterType: "codex_local", eligible: false, failover: { mode: "off" } },
  ],
};

let container: HTMLDivElement; let root: ReturnType<typeof createRoot>; let client: QueryClient;
beforeEach(async () => {
  vi.mocked(aiConnectionFailoverApi.list).mockResolvedValue(data);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  await act(async () => root.render(<QueryClientProvider client={client}><AiConnectionFailoverPanel companyId="company" /></QueryClientProvider>));
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); client.clear(); vi.clearAllMocks(); });

const button = (row: Element, text: string) => Array.from(row.querySelectorAll("button")).find((b) => b.textContent === text || b.getAttribute("aria-label") === text) as HTMLButtonElement;

it("lists members with status chips and reorders with the full id list", async () => {
  const rows = container.querySelectorAll('[data-testid="ai-failover-row"]');
  expect(rows).toHaveLength(2);
  expect([...container.querySelectorAll('[data-testid="ai-failover-status"]')].map((c) => c.textContent)).toEqual(["Active", "Needs attention"]);
  expect(rows[1]!.textContent).toContain("Invalid key");
  expect(button(rows[0]!, "Reset status")).toBeUndefined();
  await act(async () => button(rows[1]!, "Move Broken up").click());
  expect(aiConnectionFailoverApi.reorder).toHaveBeenCalledWith("company", ["b", "a"]);
  await act(async () => button(rows[1]!, "Reset status").click());
  expect(aiConnectionFailoverApi.update).toHaveBeenCalledWith("company", "b", { resetHealth: true });
  await act(async () => button(rows[0]!, "Test").click());
  expect(container.textContent).toContain("Looks good");
});

it("offers only unused anthropic connections and prefills the model", async () => {
  const form = container.querySelector('[data-testid="ai-failover-add-form"]')!;
  const select = form.querySelector("select")!;
  expect([...select.options].map((o) => o.textContent)).toEqual(["Choose an account…", "Kimi"]);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, "g1");
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect((form.querySelector("input") as HTMLInputElement).value).toBe("kimi-k2.5");
  await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  expect(aiConnectionFailoverApi.create).toHaveBeenCalledWith("company", { connectionId: "c1", grantId: "g1", label: "Kimi", model: "kimi-k2.5" });
});

it("lets eligible agents choose a custom order and mutes others", async () => {
  const rows = container.querySelectorAll('[data-testid="ai-failover-agent-row"]');
  expect(rows[1]!.textContent).toContain("Claude Code agents only");
  expect(rows[1]!.querySelector("select")).toBeNull();
  const boxes = rows[0]!.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
  expect([...boxes].map((b) => b.checked)).toEqual([false, true]);
  await act(async () => boxes[0]!.click());
  expect(aiConnectionFailoverApi.setAgent).toHaveBeenCalledWith("company", "x", { mode: "custom", memberIds: ["a", "b"] });
});
