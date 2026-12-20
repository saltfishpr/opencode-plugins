import type { Credential } from "@opencode/plugin";

import type { BalanceQuota, QuotaData, SubscriptionQuota } from "./rpc";

export interface UsageRequest<T extends QuotaData = QuotaData> {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  // Missing or invalid usage is not a zero balance.
  parse(body: unknown): T | undefined;
}

interface ProviderBase {
  readonly id: string;
  // Integration that stores this provider's credentials when it differs from the model provider ID.
  readonly integrationID?: string;
}

export interface SubscriptionProvider extends ProviderBase {
  readonly mode: "subscription";
  // Use only the resolved OpenCode credential; return undefined when unsupported.
  request(credential: Credential.Value): UsageRequest<SubscriptionQuota> | undefined;
}

export interface BalanceProvider extends ProviderBase {
  readonly mode: "balance";
  // Use only the resolved OpenCode API key credential; return undefined when unsupported.
  request(credential: Credential.Key): UsageRequest<BalanceQuota> | undefined;
}

export type Provider = SubscriptionProvider | BalanceProvider;
