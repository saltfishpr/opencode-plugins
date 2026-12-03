import type { Plugin } from "@opencode/plugin";
import { z } from "zod";

const TurnSchema = z.enum(["running", "completed", "cancelled", "interrupted", "failed"]);

const BindingSchema = z
  .object({
    agent: z.string(),
    session: z.string(),
    cwd: z.string(),
    owner: z.string(),
    launch: z.string(),
    turn: TurnSchema,
    mode: z.string().optional(),
    sentThrough: z.string().optional(),
    dispatchedThrough: z.string().optional(),
    dispatchedUserCount: z.number().int().nonnegative().optional(),
    pendingMode: z.string().optional(),
  })
  .readonly();

export type AcpBinding = z.infer<typeof BindingSchema>;
type TurnState = z.infer<typeof TurnSchema>;

type Metadata = NonNullable<Awaited<ReturnType<Plugin.Context["session"]["get"]>>["metadata"]>;

const queues = new Map<string, Promise<unknown>>();

/** One writer per session: metadata is replaced as a whole, so merges must not interleave. */
function serial<T>(sessionID: string, operation: () => Promise<T>): Promise<T> {
  const previous = queues.get(sessionID) ?? Promise.resolve();
  const next = previous.then(operation, operation);
  queues.set(
    sessionID,
    next.catch(() => {}),
  );
  return next;
}

export async function readBinding(ctx: Plugin.Context, sessionID: string): Promise<AcpBinding | undefined> {
  const info = await ctx.session.get({ sessionID });
  const parsed = BindingSchema.safeParse(info.metadata?.["acp"]);
  return parsed.success ? parsed.data : undefined;
}

export async function readProviderPin(ctx: Plugin.Context, sessionID: string): Promise<string | undefined> {
  const info = await ctx.session.get({ sessionID });
  const value = info.metadata?.["acpProvider"];
  return typeof value === "string" ? value : undefined;
}

/**
 * Merges one binding patch into the session metadata. Passing `null` removes
 * the binding; the provider pin is left untouched.
 */
export function updateBinding(
  ctx: Plugin.Context,
  sessionID: string,
  patch: Partial<AcpBinding> | null,
): Promise<AcpBinding | undefined> {
  return serial(sessionID, async () => {
    const info = await ctx.session.get({ sessionID });
    const metadata: Metadata = { ...(info.metadata ?? {}) };
    if (patch === null) {
      delete metadata["acp"];
      await ctx.session.update({ sessionID, metadata });
      return undefined;
    }

    const current = BindingSchema.safeParse(metadata["acp"]);
    const next = { ...(current.success ? current.data : {}), ...patch };
    metadata["acp"] = next as Metadata[string];
    await ctx.session.update({ sessionID, metadata });
    const parsed = BindingSchema.safeParse(next);
    return parsed.success ? parsed.data : undefined;
  });
}

export function writeProviderPin(ctx: Plugin.Context, sessionID: string, providerID: string): Promise<void> {
  return serial(sessionID, async () => {
    const info = await ctx.session.get({ sessionID });
    if (info.metadata?.["acpProvider"] === providerID) return;
    const metadata: Metadata = { ...(info.metadata ?? {}) };
    metadata["acpProvider"] = providerID as Metadata[string];
    await ctx.session.update({ sessionID, metadata });
  });
}

/** Called when the OpenCode session is deleted so the queue does not outlive it. */
export function forgetBinding(sessionID: string): void {
  queues.delete(sessionID);
}
