// Opt-in pool of pristine, isolated ready browser contexts (#22).
// Disabled by default (maxSize = 0). Contexts are never recycled after checkout —
// every consumer gets a fresh, uncontaminated context and disposes it when done.

export type ContextPoolOptions<T> = {
  /** Number of prewarmed contexts to keep ready. 0 disables prewarming (default). */
  maxSize?: number;
  /** Idle TTL before an unused prewarmed context is evicted and disposed. */
  idleMs?: number;
  /** Factory that allocates a brand-new pristine isolated context. */
  create: () => Promise<T>;
  /** Disposer called when evicting idle contexts or draining the pool. */
  dispose: (ctx: T) => Promise<void>;
  now?: () => number;
};

export type ContextPoolStats = {
  maxSize: number;
  ready: number;
  hits: number;
  misses: number;
  evicted: number;
};

type ReadyEntry<T> = { ctx: T; createdAt: number };

export class ContextPool<T> {
  private readonly maxSize: number;
  private readonly idleMs: number;
  private readonly create: () => Promise<T>;
  private readonly dispose: (ctx: T) => Promise<void>;
  private readonly now: () => number;
  private ready: ReadyEntry<T>[] = [];
  private refilling = 0;
  private closed = false;
  private hits = 0;
  private misses = 0;
  private evicted = 0;

  constructor(opts: ContextPoolOptions<T>) {
    this.maxSize = Math.max(0, Math.floor(opts.maxSize ?? 0));
    this.idleMs = Math.max(1000, opts.idleMs ?? 60_000);
    this.create = opts.create;
    this.dispose = opts.dispose;
    this.now = opts.now ?? Date.now;
  }

  /** Prewarm up to maxSize pristine contexts. No-op when disabled (maxSize === 0). */
  async warm(): Promise<void> {
    if (this.closed || this.maxSize === 0) return;
    await this.evictExpired();
    const needed = this.maxSize - (this.ready.length + this.refilling);
    if (needed <= 0) return;
    const tasks: Promise<void>[] = [];
    for (let i = 0; i < needed; i++) {
      this.refilling++;
      tasks.push(
        this.create()
          .then(async (ctx) => {
            if (this.closed || this.ready.length >= this.maxSize) {
              await this.dispose(ctx).catch(() => {});
              return;
            }
            this.ready.push({ ctx, createdAt: this.now() });
          })
          .catch(() => {})
          .finally(() => { this.refilling--; }),
      );
    }
    await Promise.all(tasks);
  }

  /** Evict idle prewarmed contexts older than idleMs. */
  async evictExpired(): Promise<number> {
    const cutoff = this.now() - this.idleMs;
    const keep: ReadyEntry<T>[] = [];
    const drop: ReadyEntry<T>[] = [];
    for (const entry of this.ready) {
      if (entry.createdAt <= cutoff) drop.push(entry);
      else keep.push(entry);
    }
    this.ready = keep;
    for (const entry of drop) {
      this.evicted++;
      await this.dispose(entry.ctx).catch(() => {});
    }
    return drop.length;
  }

  /** Check out one pristine context (never recycled); triggers bounded background refill when enabled. */
  async checkout(): Promise<T> {
    await this.evictExpired();
    const entry = this.ready.shift();
    if (entry) {
      this.hits++;
      if (!this.closed && this.maxSize > 0) void this.warm();
      return entry.ctx;
    }
    this.misses++;
    const ctx = await this.create();
    if (!this.closed && this.maxSize > 0) void this.warm();
    return ctx;
  }

  /** Dispose all unused prewarmed contexts on shutdown or idle browser stop. */
  async drain(): Promise<void> {
    this.closed = true;
    const toDispose = this.ready.splice(0, this.ready.length);
    await Promise.all(toDispose.map((e) => this.dispose(e.ctx).catch(() => {})));
  }

  stats(): ContextPoolStats {
    return {
      maxSize: this.maxSize,
      ready: this.ready.length,
      hits: this.hits,
      misses: this.misses,
      evicted: this.evicted,
    };
  }
}
