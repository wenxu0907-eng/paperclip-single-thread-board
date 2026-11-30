import type {
  AiFailoverListResponse,
  AiFailoverMember,
  CreateAiFailoverMember,
  SubscriptionFailoverSetting,
  UpdateAiFailoverMember,
} from "@paperclipai/shared";
import { api } from "./client";

export interface AiFailoverTestResult {
  ok: boolean | null;
  status: string;
  httpStatus: number | null;
  message: string;
}

const base = (companyId: string) => `/companies/${companyId}/ai-connection-failover`;

export const aiConnectionFailoverApi = {
  list: (companyId: string) => api.get<AiFailoverListResponse>(base(companyId)),
  create: (companyId: string, input: CreateAiFailoverMember) => api.post<AiFailoverMember>(base(companyId), input),
  reorder: (companyId: string, memberIds: string[]) => api.post<AiFailoverMember[]>(`${base(companyId)}/reorder`, { memberIds }),
  setAgent: (companyId: string, agentId: string, setting: SubscriptionFailoverSetting) =>
    api.put<{ agentId: string; failover: SubscriptionFailoverSetting }>(`${base(companyId)}/agents/${agentId}`, setting),
  update: (companyId: string, memberId: string, input: UpdateAiFailoverMember) => api.patch<AiFailoverMember>(`${base(companyId)}/${memberId}`, input),
  remove: (companyId: string, memberId: string) => api.delete<void>(`${base(companyId)}/${memberId}`),
  test: (companyId: string, memberId: string) => api.post<AiFailoverTestResult>(`${base(companyId)}/${memberId}/test`, {}),
};
