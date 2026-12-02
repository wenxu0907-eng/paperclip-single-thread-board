import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp } from "lucide-react";
import type { AiFailoverAgentOptIn, AiFailoverMember, SubscriptionFailoverSetting } from "@paperclipai/shared";
import { aiConnectionFailoverApi } from "@/api/aiConnectionFailover";
import { aiConnectionsApi } from "@/api/ai-connections";
import { describeError } from "@/api/errors";
import { QueryErrorState, QueryPlaceholder, useQueryView } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";
import {
  aiFailoverMemberDetail,
  aiFailoverSettingFromMode,
  availableAiFailoverCliHarnesses,
  aiFailoverStatusChip,
  eligibleAiFailoverConnections,
  hasAiFailoverOwnSetupMember,
  moveAiFailoverMemberId,
  toggleAiFailoverCustomMember,
  type AiFailoverChipTone,
} from "@/lib/ai-connection-failover";

const OWN_SETUP = "__own_setup__";
const CLI_HARNESS_PREFIX = "__harness__:";

const chipTone: Record<AiFailoverChipTone, string> = {
  green: "bg-green-500/15 text-green-700 dark:text-green-400",
  amber: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
  red: "bg-red-500/15 text-red-700 dark:text-red-400",
  grey: "bg-muted text-muted-foreground",
};

const selectClass = "h-9 rounded-md border border-border bg-background px-2 text-sm focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-50";

export function AiConnectionFailoverPanel({ companyId }: { companyId: string }) {
  const client = useQueryClient();
  const listKey = queryKeys.aiConnectionFailover.list(companyId);
  const failover = useQuery({ queryKey: listKey, queryFn: () => aiConnectionFailoverApi.list(companyId) });
  const failoverView = useQueryView(failover);
  const connections = useQuery({ queryKey: ["ai-connections", companyId, undefined], queryFn: () => aiConnectionsApi.list(companyId) });
  const [error, setError] = useState<string | null>(null);
  const [testMessages, setTestMessages] = useState<Record<string, { ok: boolean | null; message: string }>>({});
  const [selection, setSelection] = useState("");
  const [model, setModel] = useState("");

  const refresh = () => client.invalidateQueries({ queryKey: listKey });
  const run = useMutation({
    mutationFn: (action: () => Promise<unknown>) => action(),
    onMutate: () => setError(null),
    onError: (err) => setError(describeError(err).body),
    onSettled: () => refresh(),
  });

  const members = failover.data?.members ?? [];
  const agents = failover.data?.agents ?? [];
  const orderedIds = useMemo(() => [...members].sort((a, b) => a.position - b.position).map((m) => m.id), [members]);
  const ordered = useMemo(() => orderedIds.map((id) => members.find((m) => m.id === id)!), [orderedIds, members]);
  const eligibleConnections = eligibleAiFailoverConnections(connections.data?.connections ?? [], members);
  const ownSetupAvailable = !hasAiFailoverOwnSetupMember(members);
  const cliHarnesses = availableAiFailoverCliHarnesses(members);
  const readOnly = connections.data ? connections.data.canManageConnections === false : false;
  const busy = run.isPending;

  const pick = (value: string) => {
    setSelection(value);
    const connection = eligibleConnections.find((c) => c.grantId === value);
    setModel(connection?.routing?.models[0]?.id ?? "");
  };

  const add = () => {
    const connection = eligibleConnections.find((c) => c.grantId === selection);
    const cliHarness = cliHarnesses.find((entry) => `${CLI_HARNESS_PREFIX}${entry.harness}` === selection);
    const trimmed = model.trim();
    run.mutate(() => aiConnectionFailoverApi.create(companyId, {
      ...(connection ? { connectionId: connection.id, grantId: connection.grantId, label: connection.name } : {}),
      ...(cliHarness ? { harness: cliHarness.harness } : {}),
      ...(trimmed ? { model: trimmed } : {}),
    }), { onSuccess: () => { setSelection(""); setModel(""); } });
  };

  const test = (member: AiFailoverMember) => run.mutate(async () => {
    const result = await aiConnectionFailoverApi.test(companyId, member.id);
    setTestMessages((current) => ({ ...current, [member.id]: { ok: result.ok, message: result.message } }));
  });

  const setAgent = (agent: AiFailoverAgentOptIn, setting: SubscriptionFailoverSetting) =>
    run.mutate(() => aiConnectionFailoverApi.setAgent(companyId, agent.agentId, setting));

  return (
    <section aria-labelledby="ai-failover-heading" className="max-w-2xl space-y-4">
      <h2 id="ai-failover-heading" className="text-lg font-semibold">Model failover</h2>
      <p className="text-sm text-muted-foreground">
        When a Claude Code agent's account runs out of quota, Paperclip retries the task right away on the next account in this list. Agents opt in below.
        Codex and Gemini run as a last resort on this machine's CLI login: they get a read-only snapshot of the agent's memory, and new facts are merged back on the next Claude run. Claude Code hooks don't run there.
      </p>
      {failover.isPending ? <QueryPlaceholder size="inline" label="Loading failover accounts" />
        : failoverView.kind === "error" ? <QueryErrorState size="inline" error={failover.error} action="load model failover" onRetry={failoverView.retry} retrying={failoverView.isFetching} />
        : <>
          {ordered.length === 0
            ? <p className="text-sm text-muted-foreground">No failover accounts yet. Add one below.</p>
            : <ol className="divide-y divide-border rounded-lg border border-border">
              {ordered.map((member, index) => {
                const chip = aiFailoverStatusChip(member);
                const tested = testMessages[member.id];
                return (
                  <li key={member.id} data-testid="ai-failover-row" className="space-y-2 p-3">
                    <div className="flex flex-wrap items-center gap-3">
                      <span className="w-5 text-sm tabular-nums text-muted-foreground">{index + 1}</span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-medium">{member.label}</div>
                        <div className="truncate text-xs text-muted-foreground">{aiFailoverMemberDetail(member)}</div>
                      </div>
                      <span data-testid="ai-failover-status" className={cn("rounded-full px-2 py-0.5 text-xs font-medium", chipTone[chip.tone])}>{chip.label}</span>
                    </div>
                    {chip.tone === "red" && chip.detail && <p className="pl-8 text-xs text-destructive">{chip.detail}</p>}
                    <div className="flex flex-wrap items-center gap-2 pl-8">
                      <Button type="button" variant="outline" size="icon-xs" aria-label={`Move ${member.label} up`} disabled={busy || readOnly || index === 0}
                        onClick={() => { const ids = moveAiFailoverMemberId(orderedIds, member.id, -1); if (ids) run.mutate(() => aiConnectionFailoverApi.reorder(companyId, ids)); }}>
                        <ArrowUp />
                      </Button>
                      <Button type="button" variant="outline" size="icon-xs" aria-label={`Move ${member.label} down`} disabled={busy || readOnly || index === ordered.length - 1}
                        onClick={() => { const ids = moveAiFailoverMemberId(orderedIds, member.id, 1); if (ids) run.mutate(() => aiConnectionFailoverApi.reorder(companyId, ids)); }}>
                        <ArrowDown />
                      </Button>
                      <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                        <ToggleSwitch aria-label={`Enable ${member.label}`} checked={member.enabled} disabled={busy || readOnly}
                          onCheckedChange={(enabled) => run.mutate(() => aiConnectionFailoverApi.update(companyId, member.id, { enabled }))} />
                        Enabled
                      </label>
                      <Button type="button" variant="outline" size="xs" disabled={busy || readOnly} onClick={() => test(member)}>Test</Button>
                      {(member.status === "exhausted" || member.status === "needs_attention") && (
                        <Button type="button" variant="outline" size="xs" disabled={busy || readOnly}
                          onClick={() => run.mutate(() => aiConnectionFailoverApi.update(companyId, member.id, { resetHealth: true }))}>
                          Reset status
                        </Button>
                      )}
                      <Button type="button" variant="ghost" size="xs" className="text-destructive" disabled={busy || readOnly}
                        onClick={() => { if (window.confirm(`Remove ${member.label} from model failover?`)) run.mutate(() => aiConnectionFailoverApi.remove(companyId, member.id)); }}>
                        Delete
                      </Button>
                    </div>
                    {tested && <p role="status" className={cn("pl-8 text-xs", tested.ok === false ? "text-destructive" : "text-muted-foreground")}>{tested.message}</p>}
                  </li>
                );
              })}
            </ol>}

          {!readOnly && (eligibleConnections.length > 0 || ownSetupAvailable || cliHarnesses.length > 0) && (
            <form data-testid="ai-failover-add-form" className="flex flex-wrap items-end gap-2"
              onSubmit={(event) => { event.preventDefault(); event.stopPropagation(); if (selection) add(); }}>
              <label className="flex min-w-48 flex-1 flex-col gap-1 text-xs text-muted-foreground">
                Account
                <select aria-label="Failover account" className={selectClass} value={selection} disabled={busy} onChange={(e) => pick(e.target.value)}>
                  <option value="">Choose an account…</option>
                  {ownSetupAvailable && <option value={OWN_SETUP}>Agent's own setup (e.g. local Claude login)</option>}
                  {eligibleConnections.map((connection) => (
                    <option key={connection.grantId} value={connection.grantId}>{connection.name}</option>
                  ))}
                  {cliHarnesses.map((entry) => (
                    <option key={entry.harness} value={`${CLI_HARNESS_PREFIX}${entry.harness}`}>{entry.label}</option>
                  ))}
                </select>
              </label>
              <label className="flex min-w-40 flex-1 flex-col gap-1 text-xs text-muted-foreground">
                Model (optional)
                <Input aria-label="Failover model" className="h-9" value={model} disabled={busy} onChange={(e) => setModel(e.target.value)} placeholder="Agent's model" />
              </label>
              <Button type="submit" size="sm" disabled={busy || !selection}>Add</Button>
            </form>
          )}
          {!readOnly && eligibleConnections.length === 0 && !connections.isPending && (
            <p className="text-xs text-muted-foreground">Add an Anthropic account or a Messages API gateway (for example Kimi, DeepSeek or GLM) in Connectors to use it here.</p>
          )}

          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}

          <div className="space-y-2 pt-2">
            <h3 className="text-sm font-semibold">Agents</h3>
            {agents.length === 0 ? <p className="text-sm text-muted-foreground">No agents yet.</p> : (
              <ul className="divide-y divide-border rounded-lg border border-border">
                {agents.map((agent) => (
                  <li key={agent.agentId} data-testid="ai-failover-agent-row" className={cn("space-y-2 p-3", !agent.eligible && "opacity-60")}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-sm font-medium">{agent.name}</span>
                      {agent.eligible ? (
                        <select aria-label={`Failover for ${agent.name}`} className={selectClass} value={agent.failover.mode} disabled={busy || readOnly}
                          onChange={(e) => setAgent(agent, aiFailoverSettingFromMode(e.target.value as SubscriptionFailoverSetting["mode"], agent.failover, orderedIds))}>
                          <option value="off">Off</option>
                          <option value="company_order">Company order</option>
                          <option value="custom">Custom order</option>
                        </select>
                      ) : <span className="text-xs text-muted-foreground">Claude Code agents only</span>}
                    </div>
                    {agent.eligible && agent.failover.mode === "custom" && (
                      <div className="flex flex-wrap gap-x-4 gap-y-1">
                        {ordered.length === 0 && <span className="text-xs text-muted-foreground">Add failover accounts above first.</span>}
                        {ordered.map((member) => (
                          <label key={member.id} className="flex items-center gap-1.5 text-xs">
                            <input type="checkbox" disabled={busy || readOnly}
                              checked={(agent.failover.memberIds ?? []).includes(member.id)}
                              onChange={(e) => setAgent(agent, { mode: "custom", memberIds: toggleAiFailoverCustomMember(orderedIds, agent.failover.memberIds ?? [], member.id, e.target.checked) })} />
                            {member.label}
                          </label>
                        ))}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>}
    </section>
  );
}
