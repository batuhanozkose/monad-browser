// Shared scoped change-subscription hub for live Watch, JSONL streams, and MCP notifications (#21).
// Emits revisioned initial state, deduplicates identical payloads, enforces per-subscriber
// bounded queues with backpressure coalescing, and cleans up on unsubscribe or callback error.

export type ObserveEvent<T = string> = {
  topic: string;
  revision: number;
  at: number;
  kind: "initial" | "change" | "resync";
  value: T;
  dropped?: number;
};

export type ObserveListener<T = string> = (event: ObserveEvent<T>) => void | Promise<void>;

export type ObserveSubscription = {
  id: string;
  topic: string;
  unsubscribe: () => void;
};

type SubscriberEntry<T> = {
  listener: ObserveListener<T>;
  queue: ObserveEvent<T>[];
  draining: boolean;
  dropped: number;
  closed: boolean;
};

type TopicState<T> = {
  revision: number;
  lastKey: string;
  hasValue: boolean;
  lastValue?: T;
  listeners: Map<string, SubscriberEntry<T>>;
  dropped: number;
};

export class ObserveHub<T = string> {
  private topics = new Map<string, TopicState<T>>();
  private nextId = 1;
  private readonly serializeKey: (value: T) => string;
  private readonly maxTopics: number;
  private readonly maxQueueSize: number;

  constructor(opts: { serializeKey?: (value: T) => string; maxTopics?: number; maxQueueSize?: number } = {}) {
    this.serializeKey = opts.serializeKey ?? ((v) => (typeof v === "string" ? v : JSON.stringify(v)));
    this.maxTopics = Math.max(1, Math.floor(opts.maxTopics ?? 256));
    this.maxQueueSize = Math.max(1, Math.floor(opts.maxQueueSize ?? 32));
  }

  private evictUnusedTopics(): void {
    if (this.topics.size <= this.maxTopics) return;
    for (const [k, st] of this.topics) {
      if (this.topics.size <= this.maxTopics) break;
      if (st.listeners.size === 0) this.topics.delete(k);
    }
  }

  private enqueue(entry: SubscriberEntry<T>, ev: ObserveEvent<T>): void {
    if (entry.closed) return;
    if (entry.queue.length >= this.maxQueueSize) {
      // Backpressure coalescing: drop oldest queued item and track drop count on the incoming event.
      entry.queue.shift();
      entry.dropped += 1;
    }
    const mergedDrop = (ev.dropped ?? 0) + entry.dropped;
    entry.dropped = 0;
    entry.queue.push(mergedDrop > 0 ? { ...ev, dropped: mergedDrop } : ev);
    if (!entry.draining) void this.drain(entry);
  }

  private async drain(entry: SubscriberEntry<T>): Promise<void> {
    entry.draining = true;
    try {
      while (!entry.closed && entry.queue.length > 0) {
        const next = entry.queue.shift()!;
        try {
          await entry.listener(next);
        } catch {
          // Isolate listener errors on subsequent async deliveries.
        }
      }
    } finally {
      entry.draining = false;
    }
  }

  /** Subscribe to a topic; immediately emits revisioned initial state if a value already exists. */
  subscribe(topic: string, listener: ObserveListener<T>): ObserveSubscription {
    let st = this.topics.get(topic);
    if (!st) {
      st = { revision: 0, lastKey: "", hasValue: false, listeners: new Map(), dropped: 0 };
      this.topics.set(topic, st);
    }
    const id = `sub-${this.nextId++}`;
    const entry: SubscriberEntry<T> = { listener, queue: [], draining: false, dropped: 0, closed: false };
    st.listeners.set(id, entry);

    const unsubscribe = () => {
      entry.closed = true;
      entry.queue.length = 0;
      const cur = this.topics.get(topic);
      if (!cur) return;
      cur.listeners.delete(id);
      if (cur.listeners.size === 0) this.topics.delete(topic);
    };

    if (st.hasValue) {
      const initial: ObserveEvent<T> = {
        topic, revision: st.revision, at: Date.now(), kind: "initial", value: st.lastValue as T,
      };
      try {
        const res = listener(initial);
        if (res && typeof (res as Promise<void>).catch === "function") {
          (res as Promise<void>).catch(() => { unsubscribe(); });
        }
      } catch (err) {
        // Clean up listener so a throwing initial callback never leaks a subscription.
        unsubscribe();
        throw err;
      }
    }
    return { id, topic, unsubscribe };
  }

  /** Publish a new value; deduplicates identical consecutive values and returns whether an event was emitted. */
  publish(topic: string, value: T, opts: { resync?: boolean; at?: number } = {}): boolean {
    let st = this.topics.get(topic);
    if (!st) {
      st = { revision: 0, lastKey: "", hasValue: false, listeners: new Map(), dropped: 0 };
      this.topics.set(topic, st);
      this.evictUnusedTopics();
    }
    const key = this.serializeKey(value);
    if (st.hasValue && !opts.resync && key === st.lastKey) return false;
    const isInitial = !st.hasValue;
    st.hasValue = true;
    st.lastKey = key;
    st.lastValue = value;
    st.revision += 1;
    const ev: ObserveEvent<T> = {
      topic,
      revision: st.revision,
      at: opts.at ?? Date.now(),
      kind: opts.resync ? "resync" : isInitial ? "initial" : "change",
      value,
      ...(st.dropped ? { dropped: st.dropped } : {}),
    };
    st.dropped = 0;
    for (const entry of Array.from(st.listeners.values())) {
      this.enqueue(entry, ev);
    }
    return true;
  }

  /** Record externally coalesced/dropped intermediate updates under backpressure. */
  recordDropped(topic: string, count = 1): void {
    const st = this.topics.get(topic);
    if (st) st.dropped += Math.max(0, count);
  }

  /** Active subscriber count for a topic (or total across all topics). */
  subscriberCount(topic?: string): number {
    if (topic !== undefined) return this.topics.get(topic)?.listeners.size ?? 0;
    let total = 0;
    for (const st of this.topics.values()) total += st.listeners.size;
    return total;
  }

  /** Number of tracked topics currently retained. */
  topicCount(): number {
    return this.topics.size;
  }

  /** Clear all topics and listeners on shutdown. */
  clear(): void {
    for (const st of this.topics.values()) {
      for (const entry of st.listeners.values()) {
        entry.closed = true;
        entry.queue.length = 0;
      }
    }
    this.topics.clear();
  }
}

/** Format an ObserveEvent as a single newline-delimited JSONL frame. */
export function formatObserveJsonl<T>(event: ObserveEvent<T>): string {
  return JSON.stringify(event) + "\n";
}
