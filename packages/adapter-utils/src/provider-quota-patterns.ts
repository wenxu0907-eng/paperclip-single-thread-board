/**
 * Quota / out-of-credit wording from Anthropic-compatible third-party
 * providers (Kimi/Moonshot, DeepSeek, GLM/Z.ai). Shared by the Claude adapter
 * classifier and the server recovery classifier so both recognise the same
 * failures as `provider_quota` rather than a generic adapter error.
 *
 * - Moonshot: `exceeded_current_quota_error`, "insufficient balance", account suspended/arrears
 * - DeepSeek: HTTP 402 "Insufficient Balance"
 * - Z.ai: 1113 "Insufficient balance or no resource package", 1308 "Usage limit reached for 5 hour",
 *   1310 "Weekly/Monthly Limit Exhausted"
 */
export const THIRD_PARTY_PROVIDER_QUOTA_RE =
  /(?:insufficient[\s_-]+balance|exceeded[_\s]+(?:your\s+)?current[_\s]+quota|no\s+resource\s+package|(?:weekly|monthly|daily)\s+limit\s+exhausted|limit\s+exhausted|reached\s+your\s+usage\s+limit|account\s+(?:has\s+been\s+|is\s+)?suspended|in\s+arrears|\b402\b[\s\S]{0,60}(?:payment|balance|quota|credit)|payment\s+required|"code"\s*:\s*"?(?:1113|1308|1310)\b)/i;

export function isThirdPartyProviderQuotaText(text: string | null | undefined): boolean {
  return typeof text === "string" && text.length > 0 && THIRD_PARTY_PROVIDER_QUOTA_RE.test(text);
}

/** Biller label for an Anthropic-compatible base URL, or null for Anthropic itself / unknown. */
export function detectAnthropicCompatibleBiller(baseUrl: string | null | undefined): string | null {
  if (!baseUrl) return null;
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (host.endsWith("anthropic.com")) return null;
  if (host.endsWith("moonshot.ai") || host.endsWith("moonshot.cn") || host.endsWith("kimi.com")) return "moonshot";
  if (host.endsWith("deepseek.com")) return "deepseek";
  if (host.endsWith("z.ai") || host.endsWith("bigmodel.cn")) return "zai";
  return "anthropic_compatible";
}
