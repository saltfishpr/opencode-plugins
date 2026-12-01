/** A promise fulfilled from outside, for bridging callbacks into awaited work. */
export interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** Waits without keeping the process alive. */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });
}

/** A wait that never rejects, so it can be raced against other outcomes. */
export function timeout(ms: number): { readonly promise: Promise<"timeout">; cancel(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms);
  });

  return {
    promise,
    cancel() {
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

/** Resolves when `signal` aborts, including when it already has. */
export function untilAbort(signal: AbortSignal): { readonly promise: Promise<void>; dispose(): void } {
  const aborted = deferred<void>();
  const onAbort = () => aborted.resolve();

  if (signal.aborted) aborted.resolve();
  else signal.addEventListener("abort", onAbort, { once: true });

  return {
    promise: aborted.promise,
    dispose: () => signal.removeEventListener("abort", onAbort),
  };
}
