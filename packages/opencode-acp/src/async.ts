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

/**
 * Waits `ms` without keeping the process alive, returning early when `signal`
 * aborts. Resolves either way; it never rejects.
 */
export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();

  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal?.addEventListener("abort", done, { once: true });
  });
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
