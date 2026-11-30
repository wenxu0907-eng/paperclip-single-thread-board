import type {
  CreateModelSubscription,
  ModelSubscription,
  ModelSubscriptionListResponse,
  ModelSubscriptionTestResult,
  SubscriptionFailoverSetting,
  UpdateModelSubscription,
} from "@paperclipai/shared";
import { api } from "./client";

function base(companyId: string) {
  return `/companies/${encodeURIComponent(companyId)}/model-subscriptions`;
}

export const modelSubscriptionsApi = {
  list: (companyId: string) => api.get<ModelSubscriptionListResponse>(base(companyId)),
  create: (companyId: string, input: CreateModelSubscription) =>
    api.post<ModelSubscription>(base(companyId), input),
  reorder: (companyId: string, subscriptionIds: string[]) =>
    api.post<ModelSubscription[]>(`${base(companyId)}/reorder`, { subscriptionIds }),
  update: (companyId: string, subscriptionId: string, input: UpdateModelSubscription) =>
    api.patch<ModelSubscription>(`${base(companyId)}/${encodeURIComponent(subscriptionId)}`, input),
  remove: (companyId: string, subscriptionId: string) =>
    api.delete<void>(`${base(companyId)}/${encodeURIComponent(subscriptionId)}`),
  test: (companyId: string, subscriptionId: string) =>
    api.post<ModelSubscriptionTestResult>(`${base(companyId)}/${encodeURIComponent(subscriptionId)}/test`, {}),
  setAgentFailover: (companyId: string, agentId: string, setting: SubscriptionFailoverSetting) =>
    api.put<{ agentId: string; failover: SubscriptionFailoverSetting }>(
      `${base(companyId)}/agents/${encodeURIComponent(agentId)}`,
      setting,
    ),
};
