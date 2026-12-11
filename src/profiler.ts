// Low-overhead engine phase profiler and Watch decision explainer (#27).
// Distinguishes overlapping span sums from wall time; never triggers live checks or leaks secrets.

import type { Watch } from "./watch.js";

export type PhaseSpan = {
  name: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  meta?: Record<string, number | string | boolean>;
};

export type ProfileSummary = {
  wallMs: number;
  spanSumMs: number;
  spans: PhaseSpan[];
  counters: Record<string, number>;
  heapUsedBytes: number;
  rssBytes: number;
};

export class PhaseProfiler {
  private readonly t0 = performance.now();
  private readonly spans: PhaseSpan[] = [];
  private readonly counters: Record<string, number> = {};

  async measure<T>(name: string, fn: () => Promise<T>, meta?: Record<string, number | string | boolean>): Promise<T> {
    const s = performance.now() - this.t0;
    try {
      return await fn();
    } finally {
      const e = performance.now() - this.t0;
      this.spans.push({ name, startMs: s, endMs: e, durationMs: e - s, meta });
    }
  }

  addCounter(name: string, delta = 1): void {
    this.counters[name] = (this.counters[name] ?? 0) + delta;
  }

  summary(): ProfileSummary {
    const wallMs = performance.now() - this.t0;
    const spanSumMs = this.spans.reduce((acc, s) => acc + s.durationMs, 0);
    const mem = process.memoryUsage();
    return {
      wallMs,
      spanSumMs,
      spans: this.spans.slice(),
      counters: { ...this.counters },
      heapUsedBytes: mem.heapUsed,
      rssBytes: mem.rss,
    };
  }
}

export type WatchExplanation = {
  name: string;
  enabled: boolean;
  kind: string;
  lastTier: string;
  lastFallbackReason: string | null;
  status: "paused" | "auth-expired" | "error-backoff" | "confirm-pending" | "cooldown-active" | "active";
  reason: string;
  nextCheckInMs: number;
  consecutiveErrors: number;
  pendingStreak: number;
  totalFires: number;
  lastValueBytes: number;
  lastHashPrefix: string;
  lastValuePreview?: string;
};

/**
 * Redact multi-value headers (Cookie, Set-Cookie, Authorization, X-Api-Key, etc.) to end-of-line,
 * plus structured key=value and JSON credential fields.
 */
export function redactDiagnosticText(s: string): string {
  return s
    // Full header line value (handles multi-cookie "Cookie: a=X; session=CANARY")
    .replace(/\b(cookie|set-cookie|authorization|proxy-authorization|x-api-key|x-auth-token)\s*:\s*[^\r\n]*/gi, "$1: [redacted]")
    // JSON-style quoted secret values
    .replace(/("(?:token|access_token|refresh_token|secret|password|passwd|api_?key|session|sid|cookie|jwt|auth)"\s*:\s*)"[^"]*"/gi, '$1"[redacted]"')
    // Key=value / key:value pairs
    .replace(/\b(token|access_token|refresh_token|secret|password|passwd|api_?key|session|sid|jwt|auth)\s*[:=]\s*(?:bearer\s+|basic\s+)?[^\s;,&"']+/gi, "$1=[redacted]");
}

/** Explain a watcher's current scheduling and notification state without triggering a check. */
export function explainWatch(w: Watch, now = Date.now(), opts: { includePreview?: boolean } = {}): WatchExplanation {
  const nextCheckInMs = Math.max(0, w.nextCheckAt - now);
  let status: WatchExplanation["status"] = "active";
  let reason = "Waiting for next scheduled check.";
  if (!w.enabled) {
    status = "paused";
    reason = "Watcher is paused; no checks or hooks will run until resumed.";
  } else if (w.authExpired) {
    status = "auth-expired";
    reason = "Session/auth expired; refresh vault credentials or re-capture session.";
  } else if (w.consecutiveErrors > 0) {
    status = "error-backoff";
    reason = `In exponential backoff after ${w.consecutiveErrors} consecutive error(s): ${redactDiagnosticText(w.lastError ?? "unknown")}`;
  } else if ((w.confirmCount ?? 1) > 1 && (w.pendingStreak ?? 0) > 0 && (w.pendingStreak ?? 0) < (w.confirmCount ?? 1)) {
    status = "confirm-pending";
    reason = `Condition matched ${w.pendingStreak}/${w.confirmCount} times; awaiting confirmation before firing.`;
  } else if (w.cooldownSeconds && w.lastFiredAt && now - w.lastFiredAt < w.cooldownSeconds * 1000) {
    status = "cooldown-active";
    reason = `In cooldown (${Math.ceil((w.cooldownSeconds * 1000 - (now - w.lastFiredAt)) / 1000)}s remaining); repeat fires suppressed.`;
  }

  const out: WatchExplanation = {
    name: w.name,
    enabled: w.enabled,
    kind: w.kind,
    lastTier: w.lastTier ?? "none",
    lastFallbackReason: w.lastFallbackReason ?? null,
    status,
    reason,
    nextCheckInMs,
    consecutiveErrors: w.consecutiveErrors,
    pendingStreak: w.pendingStreak ?? 0,
    totalFires: w.totalFires,
    lastValueBytes: Buffer.byteLength(w.lastValue ?? ""),
    lastHashPrefix: (w.lastHash ?? "").slice(0, 12),
  };
  if (opts.includePreview) {
    out.lastValuePreview = redactDiagnosticText((w.lastValue ?? "").slice(0, 120));
  }
  return out;
}
