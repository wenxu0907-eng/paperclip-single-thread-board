import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Eye, EyeOff, Loader2, Trash2 } from "lucide-react";
import {
  MODEL_SUBSCRIPTION_PRESETS,
  MODEL_SUBSCRIPTION_PROVIDERS,
  type CreateModelSubscription,
  type ModelSubscription,
  type ModelSubscriptionAgentOptIn,
  type ModelSubscriptionProvider,
  type ModelSubscriptionTestResult,
  type SubscriptionFailoverMode,
  type SubscriptionFailoverSetting,
  type UpdateModelSubscription,
} from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { modelSubscriptionsApi } from "@/api/modelSubscriptions";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";
import {
  formatModelSubscriptionStatus,
  moveSubscriptionId,
  toggleCustomSubscription,
  type ModelSubscriptionChipTone,
} from "@/lib/model-subscriptions";

const SELECT_CLASS = "rounded-md border border-border bg-transparent px-2.5 py-1.5 text-sm outline-none";

const CHIP_TONE_CLASS: Record<ModelSubscriptionChipTone, string> = {
  green: "border-green-500/30 bg-green-500/10 text-green-700 dark:text-green-400",
  amber: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400",
  red: "border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-400",
  grey: "border-border bg-muted text-muted-foreground",
};

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

export function ModelSubscriptions() {
  const { selectedCompany, selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const queryClient = useQueryClient();
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    setBreadcrumbs([
      { label: selectedCompany?.name ?? "Company", href: "/dashboard" },
      { label: "Settings", href: "/company/settings" },
      { label: "Model subscriptions" },
    ]);
  }, [selectedCompany?.name, setBreadcrumbs]);

  const listQuery = useQuery({
    queryKey: selectedCompanyId
      ? queryKeys.modelSubscriptions(selectedCompanyId)
      : ["model-subscriptions", "__disabled__"],
    queryFn: () => modelSubscriptionsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });

  const subscriptions = listQuery.data?.subscriptions ?? [];
  const agents = listQuery.data?.agents ?? [];
  const subscriptionIds = useMemo(() => subscriptions.map((entry) => entry.id), [subscriptions]);

  async function invalidate() {
    if (!selectedCompanyId) return;
    await queryClient.invalidateQueries({ queryKey: queryKeys.modelSubscriptions(selectedCompanyId) });
  }

  const reorderMutation = useMutation({
    mutationFn: (ids: string[]) => modelSubscriptionsApi.reorder(selectedCompanyId!, ids),
    onSuccess: async () => {
      setActionError(null);
      await invalidate();
    },
    onError: (error) => setActionError(errorMessage(error, "Failed to reorder subscriptions.")),
  });

  function move(index: number, delta: -1 | 1) {
    const next = moveSubscriptionId(subscriptionIds, index, delta);
    if (next) reorderMutation.mutate(next);
  }

  if (!selectedCompanyId) {
    return <div className="text-sm text-muted-foreground">Select a company to manage model subscriptions.</div>;
  }

  return (
    <div className="max-w-4xl space-y-8">
      <div className="space-y-2">
        <h1 className="text-lg font-semibold">Model subscriptions</h1>
        <p className="text-sm text-muted-foreground">
          When an agent&apos;s subscription runs out of quota, Paperclip retries the task right away on the next one
          in this list. Only Claude Code agents that opt in below use it.
        </p>
      </div>

      {actionError ? (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive">
          {actionError}
        </div>
      ) : null}

      <section className="space-y-3">
        <h2 className="text-sm font-semibold">Failover order</h2>
        {listQuery.isLoading ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading subscriptions...
          </div>
        ) : listQuery.error ? (
          <div className="text-sm text-destructive">
            {errorMessage(listQuery.error, "Failed to load model subscriptions.")}
          </div>
        ) : subscriptions.length === 0 ? (
          <div className="rounded-md border border-dashed border-border px-4 py-6 text-sm text-muted-foreground">
            No subscriptions yet. Add one below.
          </div>
        ) : (
          <ol className="divide-y divide-border rounded-md border border-border">
            {subscriptions.map((subscription, index) => (
              <SubscriptionRow
                key={subscription.id}
                companyId={selectedCompanyId}
                subscription={subscription}
                position={index + 1}
                canMoveUp={index > 0}
                canMoveDown={index < subscriptions.length - 1}
                reordering={reorderMutation.isPending}
                onMove={(delta) => move(index, delta)}
                onChanged={invalidate}
                onError={setActionError}
              />
            ))}
          </ol>
        )}
      </section>

      <AddSubscriptionForm companyId={selectedCompanyId} onCreated={invalidate} />

      <section className="space-y-3">
        <h2 className="text-sm font-semibold">Agents</h2>
        {agents.length === 0 ? (
          <div className="text-sm text-muted-foreground">No agents in this company yet.</div>
        ) : (
          <ul className="divide-y divide-border rounded-md border border-border">
            {agents.map((agent) => (
              <AgentOptInRow
                key={agent.agentId}
                companyId={selectedCompanyId}
                agent={agent}
                subscriptions={subscriptions}
                onChanged={invalidate}
                onError={setActionError}
              />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function SubscriptionRow({
  companyId,
  subscription,
  position,
  canMoveUp,
  canMoveDown,
  reordering,
  onMove,
  onChanged,
  onError,
}: {
  companyId: string;
  subscription: ModelSubscription;
  position: number;
  canMoveUp: boolean;
  canMoveDown: boolean;
  reordering: boolean;
  onMove: (delta: -1 | 1) => void;
  onChanged: () => Promise<void>;
  onError: (message: string | null) => void;
}) {
  const preset = MODEL_SUBSCRIPTION_PRESETS[subscription.provider];
  const chip = formatModelSubscriptionStatus(subscription);
  const [testResult, setTestResult] = useState<ModelSubscriptionTestResult | null>(null);
  const [replacingKey, setReplacingKey] = useState(false);
  const [newKey, setNewKey] = useState("");

  const updateMutation = useMutation({
    mutationFn: (input: UpdateModelSubscription) => modelSubscriptionsApi.update(companyId, subscription.id, input),
    onSuccess: async () => {
      onError(null);
      await onChanged();
    },
    onError: (error) => onError(errorMessage(error, "Failed to update subscription.")),
  });

  const testMutation = useMutation({
    mutationFn: () => modelSubscriptionsApi.test(companyId, subscription.id),
    onSuccess: async (result) => {
      setTestResult(result);
      await onChanged();
    },
    onError: (error) => {
      setTestResult(null);
      onError(errorMessage(error, "Failed to test subscription."));
    },
  });

  const deleteMutation = useMutation({
    mutationFn: () => modelSubscriptionsApi.remove(companyId, subscription.id),
    onSuccess: async () => {
      onError(null);
      await onChanged();
    },
    onError: (error) => onError(errorMessage(error, "Failed to delete subscription.")),
  });

  const showReset = subscription.status === "exhausted" || subscription.status === "needs_attention";

  function submitKey() {
    const apiKey = newKey.trim();
    if (!apiKey) return;
    updateMutation.mutate(
      { apiKey },
      {
        onSettled: () => {
          setNewKey("");
          setReplacingKey(false);
        },
      },
    );
  }

  return (
    <li className="space-y-2 px-4 py-3" data-testid="model-subscription-row">
      <div className="flex flex-wrap items-start gap-3">
        <div className="w-6 pt-0.5 text-sm font-semibold tabular-nums text-muted-foreground">{position}</div>
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">{subscription.name}</span>
            <span
              data-testid="model-subscription-status"
              title={chip.detail ?? undefined}
              className={cn(
                "inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium",
                CHIP_TONE_CLASS[chip.tone],
              )}
            >
              {chip.label}
            </span>
          </div>
          <div className="text-xs text-muted-foreground">
            {preset?.label ?? subscription.provider}
            {subscription.model ? ` · ${subscription.model}` : ""}
          </div>
          {subscription.baseUrl ? (
            <div className="truncate text-xs text-muted-foreground/80">{subscription.baseUrl}</div>
          ) : null}
          {chip.tone === "red" && chip.detail ? (
            <div className="text-xs text-red-700 dark:text-red-400">{chip.detail}</div>
          ) : null}
        </div>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Move up"
            title="Move up"
            disabled={!canMoveUp || reordering}
            onClick={() => onMove(-1)}
          >
            <ArrowUp />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Move down"
            title="Move down"
            disabled={!canMoveDown || reordering}
            onClick={() => onMove(1)}
          >
            <ArrowDown />
          </Button>
          <ToggleSwitch
            aria-label="Enabled"
            className="ml-2"
            checked={subscription.enabled}
            disabled={updateMutation.isPending}
            onCheckedChange={(enabled) => updateMutation.mutate({ enabled })}
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 pl-9">
        <Button
          variant="outline"
          size="xs"
          disabled={testMutation.isPending}
          onClick={() => {
            setTestResult(null);
            testMutation.mutate();
          }}
        >
          {testMutation.isPending ? <Loader2 className="animate-spin" /> : null}
          Test
        </Button>
        {showReset ? (
          <Button
            variant="outline"
            size="xs"
            disabled={updateMutation.isPending}
            onClick={() => updateMutation.mutate({ resetHealth: true })}
          >
            Reset status
          </Button>
        ) : null}
        {preset?.requiresApiKey ? (
          <Button variant="outline" size="xs" onClick={() => setReplacingKey((value) => !value)}>
            Replace key
          </Button>
        ) : null}
        <Button
          variant="ghost"
          size="xs"
          className="text-destructive"
          disabled={deleteMutation.isPending}
          onClick={() => {
            if (window.confirm(`Delete subscription "${subscription.name}"?`)) deleteMutation.mutate();
          }}
        >
          <Trash2 />
          Delete
        </Button>
        {testResult ? (
          <span
            className={cn(
              "text-xs",
              testResult.ok === true
                ? "text-green-700 dark:text-green-400"
                : testResult.ok === false
                  ? "text-red-700 dark:text-red-400"
                  : "text-muted-foreground",
            )}
          >
            {testResult.message}
          </span>
        ) : null}
      </div>

      {replacingKey ? (
        <form
          className="flex flex-wrap items-center gap-2 pl-9"
          onSubmit={(event) => {
            event.preventDefault();
            submitKey();
          }}
        >
          <Input
            type="password"
            autoComplete="off"
            placeholder="New API key"
            className="h-8 max-w-xs"
            value={newKey}
            onChange={(event) => setNewKey(event.target.value)}
          />
          <Button type="submit" size="xs" disabled={!newKey.trim() || updateMutation.isPending}>
            Save key
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => {
              setNewKey("");
              setReplacingKey(false);
            }}
          >
            Cancel
          </Button>
        </form>
      ) : null}
    </li>
  );
}

function AddSubscriptionForm({ companyId, onCreated }: { companyId: string; onCreated: () => Promise<void> }) {
  const [provider, setProvider] = useState<ModelSubscriptionProvider>(MODEL_SUBSCRIPTION_PROVIDERS[0]);
  const preset = MODEL_SUBSCRIPTION_PRESETS[provider];
  const [name, setName] = useState(preset.label);
  const [model, setModel] = useState(preset.defaultModel ?? "");
  const [baseUrl, setBaseUrl] = useState(preset.baseUrl ?? "");
  const [apiKey, setApiKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function choosePreset(next: ModelSubscriptionProvider) {
    const nextPreset = MODEL_SUBSCRIPTION_PRESETS[next];
    setProvider(next);
    setName(nextPreset.label);
    setModel(nextPreset.defaultModel ?? "");
    setBaseUrl(nextPreset.baseUrl ?? "");
  }

  const createMutation = useMutation({
    mutationFn: (input: CreateModelSubscription) => modelSubscriptionsApi.create(companyId, input),
    onSuccess: async () => {
      setError(null);
      choosePreset(provider);
      await onCreated();
    },
    onError: (err) => setError(errorMessage(err, "Failed to add subscription.")),
  });

  const canSubmit =
    name.trim().length > 0 &&
    (!preset.requiresApiKey || apiKey.trim().length > 0) &&
    (!preset.baseUrlEditable || baseUrl.trim().length > 0) &&
    !createMutation.isPending;

  return (
    <section className="space-y-3">
      <h2 className="text-sm font-semibold">Add subscription</h2>
      <form
        data-testid="model-subscription-add-form"
        className="grid gap-3 rounded-md border border-border p-4 sm:grid-cols-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (!canSubmit) return;
          createMutation.mutate({
            name: name.trim(),
            provider,
            ...(preset.baseUrlEditable ? { baseUrl: baseUrl.trim() || null } : {}),
            ...(model.trim() ? { model: model.trim() } : {}),
            ...(preset.requiresApiKey ? { apiKey: apiKey.trim() } : {}),
          });
          // Never keep the secret in component state longer than needed.
          setApiKey("");
          setShowKey(false);
        }}
      >
        <label className="space-y-1 text-sm">
          <span className="text-xs font-medium text-muted-foreground">Provider</span>
          <select
            className={cn(SELECT_CLASS, "w-full")}
            value={provider}
            onChange={(event) => choosePreset(event.target.value as ModelSubscriptionProvider)}
          >
            {MODEL_SUBSCRIPTION_PROVIDERS.map((entry) => (
              <option key={entry} value={entry}>
                {MODEL_SUBSCRIPTION_PRESETS[entry].label}
              </option>
            ))}
          </select>
        </label>
        <label className="space-y-1 text-sm">
          <span className="text-xs font-medium text-muted-foreground">Name</span>
          <Input value={name} onChange={(event) => setName(event.target.value)} />
        </label>
        <label className="space-y-1 text-sm">
          <span className="text-xs font-medium text-muted-foreground">Model</span>
          <Input
            value={model}
            placeholder={preset.defaultModel ?? "Default"}
            onChange={(event) => setModel(event.target.value)}
          />
        </label>
        <label className="space-y-1 text-sm">
          <span className="text-xs font-medium text-muted-foreground">Base URL</span>
          {preset.baseUrlEditable ? (
            <Input
              value={baseUrl}
              placeholder="https://example.com/anthropic"
              onChange={(event) => setBaseUrl(event.target.value)}
            />
          ) : (
            <Input value={preset.baseUrl ?? "Uses the local Claude login"} readOnly disabled />
          )}
        </label>
        {preset.requiresApiKey ? (
          <label className="space-y-1 text-sm sm:col-span-2">
            <span className="text-xs font-medium text-muted-foreground">API key</span>
            <div className="flex items-center gap-2">
              <Input
                type={showKey ? "text" : "password"}
                autoComplete="off"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={showKey ? "Hide key" : "Show key"}
                onClick={() => setShowKey((value) => !value)}
              >
                {showKey ? <EyeOff /> : <Eye />}
              </Button>
            </div>
            <span className="block text-xs text-muted-foreground">
              Stored as an encrypted company secret. It is never shown again.
            </span>
          </label>
        ) : null}
        <div className="flex items-center gap-3 sm:col-span-2">
          <Button type="submit" size="sm" disabled={!canSubmit}>
            {createMutation.isPending ? <Loader2 className="animate-spin" /> : null}
            Add subscription
          </Button>
          {preset.docsUrl ? (
            <a className="text-xs text-muted-foreground underline" href={preset.docsUrl} target="_blank" rel="noreferrer">
              Provider setup guide
            </a>
          ) : null}
          {error ? <span className="text-xs text-destructive">{error}</span> : null}
        </div>
      </form>
    </section>
  );
}

function AgentOptInRow({
  companyId,
  agent,
  subscriptions,
  onChanged,
  onError,
}: {
  companyId: string;
  agent: ModelSubscriptionAgentOptIn;
  subscriptions: ModelSubscription[];
  onChanged: () => Promise<void>;
  onError: (message: string | null) => void;
}) {
  const companyOrder = subscriptions.map((entry) => entry.id);
  const mode = agent.failover.mode;
  const selected = agent.failover.subscriptionIds ?? [];

  const setMutation = useMutation({
    mutationFn: (setting: SubscriptionFailoverSetting) =>
      modelSubscriptionsApi.setAgentFailover(companyId, agent.agentId, setting),
    onSuccess: async () => {
      onError(null);
      await onChanged();
    },
    onError: (error) => onError(errorMessage(error, "Failed to update agent failover.")),
  });

  function changeMode(next: SubscriptionFailoverMode) {
    if (next === "custom") {
      setMutation.mutate({ mode: "custom", subscriptionIds: selected.length > 0 ? selected : companyOrder });
    } else {
      setMutation.mutate({ mode: next });
    }
  }

  return (
    <li
      data-testid="model-subscription-agent-row"
      className={cn("space-y-2 px-4 py-3", !agent.eligible && "opacity-60")}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-sm font-medium">{agent.name}</div>
          <div className="text-xs text-muted-foreground">{agent.adapterType}</div>
        </div>
        {agent.eligible ? (
          <select
            aria-label={`Failover for ${agent.name}`}
            className={SELECT_CLASS}
            value={mode}
            disabled={setMutation.isPending}
            onChange={(event) => changeMode(event.target.value as SubscriptionFailoverMode)}
          >
            <option value="off">Off</option>
            <option value="company_order">Company order</option>
            <option value="custom">Custom order</option>
          </select>
        ) : (
          <span className="text-xs text-muted-foreground">Claude Code agents only</span>
        )}
      </div>
      {agent.eligible && mode === "custom" ? (
        subscriptions.length === 0 ? (
          <div className="text-xs text-muted-foreground">Add a subscription above to choose a custom order.</div>
        ) : (
          <div className="flex flex-col gap-1.5 pl-1">
            {subscriptions.map((subscription) => {
              const checked = selected.includes(subscription.id);
              return (
                <label key={subscription.id} className="flex items-center gap-2 text-sm">
                  <Checkbox
                    checked={checked}
                    disabled={setMutation.isPending}
                    onCheckedChange={(value) =>
                      setMutation.mutate({
                        mode: "custom",
                        subscriptionIds: toggleCustomSubscription(companyOrder, selected, subscription.id, value === true),
                      })
                    }
                  />
                  <span>{subscription.name}</span>
                </label>
              );
            })}
          </div>
        )
      ) : null}
    </li>
  );
}
