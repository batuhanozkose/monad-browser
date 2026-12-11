// Shared scoped change-subscription hub for live Watch, JSONL streams, and MCP notifications (#21).
// Emits revisioned initial state, deduplicates identical payloads, coalesces under backpressure,
// and cleans up on unsubscribe or idle shutdown. Zero runtime dependencies.

export type ObserveEvent<T = string> = {
  topic: string;
  revision: number;
  at: number;
  kind: "initial" | "change" | "resync";
  value: T;
  dropped?: number;
};

export type ObserveListener<T = string> = (event: ObserveEvent<T>) => void;

export type ObserveSubscription = {
  id: string;
  topic: string;
  unsubscribe: () => void;
};

type TopicState<T> = {
  revision: number;
  lastKey: string;
  hasValue: boolean;
  lastValue?: T;
  listeners: Map<string, ObserveListener<T>>;
  dropped: number;
};

export class ObserveHub<T = string> {
  private topics = new Map<string, TopicState<T>>();
  private nextId = 1;
  private readonly serializeKey: (value: T) => string;

  constructor(opts: { serializeKey?: (value: T) => string } = {}) {
    this.serializeKey = opts.serializeKey ?? ((v) => (typeof v === "string" ? v : JSON.stringify(v)));
  }

  /** Subscribe to a topic; immediately emits revisioned initial state if a value already exists. */
  subscribe(topic: string, listener: ObserveListener<T>): ObserveSubscription {
    let st = this.topics.get(topic);
    if (!st) {
      st = { revision: 0, lastKey: "", hasValue: false, listeners: new Map(), dropped: 0 };
      this.topics.set(topic, st);
    }
    const id = `sub-${this.nextId++}`;
    st.listeners.set(id, listener);
    if (st.hasValue) {
      listener({ topic, revision: st.revision, at: Date.now(), kind: "initial", value: st.lastValue as T });
    }
    return {
      id,
      topic,
      unsubscribe: () => {
        const cur = this.topics.get(topic);
        if (!cur) return;
        cur.listeners.delete(id);
        if (cur.listeners.size === 0) this.topics.delete(topic);
      },
    };
  }

  /** Publish a new value; deduplicates identical consecutive values and returns whether an event was emitted. */
  publish(topic: string, value: T, opts: { resync?: boolean; at?: number } = {}): boolean {
    let st = this.topics.get(topic);
    if (!st) {
      st = { revision: 0, lastKey: "", hasValue: false, listeners: new Map(), dropped: 0 };
      this.topics.set(topic, st);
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
    for (const fn of Array.from(st.listeners.values())) {
      try { fn(ev); } catch { /* isolate listener errors */ }
    }
    return true;
  }

  /** Record dropped/coalesced intermediate updates under backpressure. */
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

  /** Clear all topics and listeners on shutdown. */
  clear(): void {
    this.topics.clear();
  }
}

/** Format an ObserveEvent as a single newline-delimited JSONL frame. */
export function formatObserveJsonl<T>(event: ObserveEvent<T>): string {
  return JSON.stringify(event) + "\n";
}
