import type { Credential } from "@opencode/plugin";

import type { QuotaData } from "./rpc";

export interface UsageRequest {
  url: string;
  headers: Record<string, string>;
  // Missing or invalid usage is not a zero balance.
  parse(body: unknown): QuotaData | undefined;
}

export interface Provider {
  id: string;
  // Integration that stores this provider's credentials when it differs from the model provider ID.
  integrationID?: string;
  // Use only the resolved OpenCode credential; return undefined when unsupported.
  request(credential: Credential.Value): UsageRequest | undefined;
}
