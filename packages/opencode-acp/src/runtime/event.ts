import type { OpenCodeEvent } from "@opencode/client";
import type { Plugin } from "@opencode/plugin";
import { delay } from "../async.js";
import { logWarn } from "../log.js";

const RECONNECT_DELAY_MS = 1_000;

type EventType = Exclude<OpenCodeEvent["type"], "server.connected">;
type EventHandler = (event: OpenCodeEvent) => void | Promise<void>;

/**
 * Owns a location's event stream. Stopped streams are retried until `dispose`
 * aborts the stream and waits for the subscription loop to finish.
 */
export class EventSubscription {
  private readonly abort = new AbortController();
  private readonly handlers = new Map<EventType, EventHandler[]>();
  private loop: Promise<void> | undefined;

  constructor(private readonly ctx: Plugin.Context) {}

  /** Register before `start`; handlers run independently without blocking the stream. */
  on<Type extends EventType>(
    type: Type,
    handler: (event: Extract<OpenCodeEvent, { type: Type }>) => void | Promise<void>,
  ): void {
    const handlers = this.handlers.get(type) ?? [];
    handlers.push(handler as EventHandler);
    this.handlers.set(type, handlers);
  }

  start(): void {
    this.loop = this.consumeEvents();
  }

  private async consumeEvents(): Promise<void> {
    while (!this.abort.signal.aborted) {
      try {
        for await (const event of this.ctx.event.subscribe({
          types: [...this.handlers.keys()],
          signal: this.abort.signal,
        })) {
          this.dispatch(event);
        }
      } catch (error) {
        if (this.abort.signal.aborted) return;
        logWarn("acp", `event stream stopped: ${message(error)}`);
      }
      // `delay` resolves as soon as the signal aborts, ending the loop.
      await delay(RECONNECT_DELAY_MS, this.abort.signal);
    }
  }

  private dispatch(event: Extract<OpenCodeEvent, { type: EventType }>): void {
    for (const handler of this.handlers.get(event.type) ?? []) {
      void (async () => handler(event))().catch((error: unknown) => {
        logWarn("acp", `could not handle ${event.type}: ${message(error)}`);
      });
    }
  }

  async dispose(): Promise<void> {
    this.abort.abort();
    await this.loop;
    this.handlers.clear();
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
