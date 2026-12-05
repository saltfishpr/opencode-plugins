import type { OpenCodeEvent } from "@opencode/client";
import type { SelectedEvent } from "@opencode/client/promise/api";
import type { Plugin } from "@opencode/plugin";
import { delay } from "./async.js";
import { logWarn } from "./log.js";

type EventType = Exclude<OpenCodeEvent["type"], "server.connected">;
type EventListener = (event: SelectedEvent<OpenCodeEvent, EventType>) => void | Promise<void>;

export class LocationEvents {
  private readonly listeners = new Map<EventType, EventListener[]>();
  private readonly abort = new AbortController();
  private started = false;
  private loop?: Promise<void>;

  constructor(
    private readonly ctx: Plugin.Context,
    private readonly label = "location",
  ) {}

  on<Type extends EventType>(
    type: Type,
    listener: (event: SelectedEvent<OpenCodeEvent, Type>) => void | Promise<void>,
  ): this {
    if (this.started || this.abort.signal.aborted)
      throw new Error(`Cannot add ${this.label} event listeners after start or disposal`);

    let listeners = this.listeners.get(type);
    if (listeners === undefined) {
      listeners = [];
      this.listeners.set(type, listeners);
    }
    // Dispatch looks up listeners by event type, preserving the type match made here.
    listeners.push(listener as EventListener);
    return this;
  }

  start(): void {
    if (this.started || this.abort.signal.aborted) return;
    this.started = true;
    if (this.listeners.size === 0) return;
    this.loop = this.consume([...this.listeners.keys()]);
  }

  async dispose(): Promise<void> {
    this.abort.abort();
    await this.loop;
  }

  private async consume(types: readonly EventType[]): Promise<void> {
    const { signal } = this.abort;
    while (!signal.aborted) {
      try {
        for await (const event of this.ctx.event.subscribe({ types, signal })) {
          if (signal.aborted) return;
          for (const listener of this.listeners.get(event.type) ?? []) {
            try {
              await listener(event);
            } catch (error) {
              logWarn("acp", `could not handle ${this.label} event ${event.type} (${event.id}): ${error}`);
            }
          }
        }
        if (!signal.aborted) logWarn("acp", `${this.label} event subscription ended; reconnecting`);
      } catch (error) {
        if (!signal.aborted) logWarn("acp", `${this.label} event subscription failed; reconnecting: ${error}`);
      }
      await delay(1_000, signal);
    }
  }
}
