import { MailboxErrorCodeSchema, type MailboxErrorCode } from "./rpc.js";

export class MailboxDomainError extends Error {
  readonly code: MailboxErrorCode;

  constructor(code: MailboxErrorCode, message?: string) {
    super(message ?? code);
    this.name = "MailboxDomainError";
    this.code = code;
  }
}

export function toMailboxErrorCode(error: unknown): MailboxErrorCode {
  if (error instanceof MailboxDomainError) return error.code;
  const parsed = MailboxErrorCodeSchema.safeParse(error instanceof Error ? error.message : undefined);
  if (parsed.success) return parsed.data;
  return "internal_error";
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}
