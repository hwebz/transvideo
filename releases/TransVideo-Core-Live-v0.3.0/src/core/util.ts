export function abortError(): Error {
  const error = new Error("Operation aborted");
  error.name = "AbortError";
  return error;
}

export function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) throw abortError();
}

export function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class ProviderError extends Error {
  constructor(message: string, readonly retryable = true, readonly retryAfterMs = 0) {
    super(message);
    this.name = "ProviderError";
  }
}

export function retryable(error: unknown): boolean {
  return !isAbort(error) && (!(error instanceof ProviderError) || error.retryable);
}

export function delay(ms: number, signal: AbortSignal): Promise<void> {
  checkAbort(signal);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function linkedAbort(parent?: AbortSignal): { controller: AbortController; dispose: () => void } {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (parent?.aborted) controller.abort();
  else parent?.addEventListener("abort", onAbort, { once: true });
  return { controller, dispose: () => parent?.removeEventListener("abort", onAbort) };
}

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export class LruCache<K, V> {
  private readonly values = new Map<K, V>();
  constructor(private readonly maxEntries: number) {
    if (maxEntries < 1) throw new Error("Cache capacity must be positive");
  }
  get(key: K): V | undefined {
    const value = this.values.get(key);
    if (value !== undefined) {
      this.values.delete(key);
      this.values.set(key, value);
    }
    return value;
  }
  set(key: K, value: V): void {
    this.values.delete(key);
    this.values.set(key, value);
    while (this.values.size > this.maxEntries) this.values.delete(this.values.keys().next().value!);
  }
}

interface PoolJob {
  priority: number;
  run: () => void;
}

/** Bounded priority semaphore. Smaller numerical priorities run first. */
export class PriorityPool {
  private active = 0;
  private readonly pending: PoolJob[] = [];
  constructor(private readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("Invalid concurrency");
  }
  run<T>(priority: number, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    checkAbort(signal);
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const index = this.pending.indexOf(job);
        if (index !== -1) {
          this.pending.splice(index, 1);
          reject(abortError());
        }
      };
      const job: PoolJob = {
        priority,
        run: () => {
          signal.removeEventListener("abort", onAbort);
          this.active++;
          Promise.resolve().then(() => {
            checkAbort(signal);
            return work();
          }).then(resolve, reject).finally(() => {
            this.active--;
            this.pump();
          });
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.pending.push(job);
      this.pending.sort((a, b) => a.priority - b.priority);
      this.pump();
    });
  }
  private pump(): void {
    while (this.active < this.limit && this.pending.length) this.pending.shift()!.run();
  }
}
