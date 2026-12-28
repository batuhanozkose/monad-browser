// Declarative network mocking, seeded chaos injection, and VCR record/offline-replay (`mb mock` / `mb chaos`).
// Zero external proxy or certificate setup: intercepts directly via Chrome DevTools Protocol Fetch/Network.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { matchGlob } from "./diff.js";
import { redactFlightUrl } from "./flight-recorder.js";

const SENSITIVE_HEADER_RE = /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|apikey|x-auth-token|x-access-token|x-csrf-token|x-xsrf-token)$/i;

export type MockRuleInput = {
  id?: string;
  pattern: string;
  method?: string;
  resourceTypes?: string[];
  status?: number;
  body?: string;
  base64Encoded?: boolean;
  contentType?: string;
  headers?: Record<string, string>;
  allowOrigin?: string;
  abort?: boolean;
  delayMs?: number;
  latencyRangeMs?: [number, number];
  failRate?: number;
  failStatus?: number;
  failBody?: string;
  seed?: number;
  times?: number;
};

export type MockRule = MockRuleInput & {
  id: string;
  hits: number;
  chaosFailures: number;
  createdAt: string;
};

export type MockDecision =
  | { action: "continue"; delayMs: number }
  | { action: "abort"; delayMs: number; chaos?: boolean }
  | {
      action: "fulfill";
      delayMs: number;
      status: number;
      body: string;
      base64Encoded: boolean;
      headers: { name: string; value: string }[];
      chaos?: boolean;
    };

export type RecordedExchange = {
  method: string;
  url: string;
  key: string;
  status: number;
  mime: string;
  headers: Record<string, string>;
  body: string;
  base64Encoded: boolean;
  recordedAt: string;
};

export type MockFixtureFile = {
  version: 1;
  recordedAt: string;
  pattern: string;
  exchanges: RecordedExchange[];
};

export type MockReplayState = {
  file: string;
  strict: boolean;
  exchanges: RecordedExchange[];
  cursors: Map<string, number>;
  hits: number;
  misses: number;
};

/** Deterministic Mulberry32 PRNG for reproducible chaos simulations (`--seed`). */
export function createSeededRng(seed: number): () => number {
  let state = (seed >>> 0) || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Parse a duration such as `250`, `250ms`, `1.5s`, `2m` into milliseconds. */
export function parseDelayMs(raw: string): number {
  const s = raw.trim().toLowerCase();
  const m = /^(\d+(?:\.\d+)?)(ms|s|m)?$/.exec(s);
  if (!m) throw new Error(`invalid duration "${raw}" (expected e.g. 200ms, 1.5s, or 500)`);
  const val = Number(m[1]);
  const unit = m[2] ?? "ms";
  if (unit === "m") return Math.round(val * 60_000);
  if (unit === "s") return Math.round(val * 1000);
  return Math.round(val);
}

/** Parse a fixed duration (`500ms`) or range (`200ms..1500ms`) into `[minMs, maxMs]`. */
export function parseLatencyRange(raw: string): [number, number] {
  const parts = raw.split("..").map((s) => s.trim());
  if (parts.length === 1) {
    const ms = parseDelayMs(parts[0]);
    return [ms, ms];
  }
  if (parts.length === 2) {
    const min = parseDelayMs(parts[0]);
    const max = parseDelayMs(parts[1]);
    if (max < min) throw new Error(`invalid latency range "${raw}": max must be >= min`);
    return [min, max];
  }
  throw new Error(`invalid latency range "${raw}" (expected e.g. 200ms..1500ms)`);
}

/** Strip sensitive credentials/cookies from recorded headers before persisting fixtures. */
export function sanitizeRecordedHeaders(headers?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  for (const [k, v] of Object.entries(headers)) {
    if (SENSITIVE_HEADER_RE.test(k)) continue;
    if (k.startsWith(":")) continue;
    // Skip hop-by-hop transfer/encoding headers that break Fetch.fulfillRequest with decoded bodies.
    if (/^(?:content-encoding|transfer-encoding|content-length|connection|keep-alive)$/i.test(k)) continue;
    out[k] = String(v);
  }
  return out;
}

/** Stable replay lookup key combining HTTP method and redacted normalized URL. */
export function normalizeExchangeKey(method: string, rawUrl: string): string {
  const safe = redactFlightUrl(rawUrl, 1024);
  try {
    const u = new URL(safe);
    u.hash = "";
    return `${method.toUpperCase()} ${u.href}`;
  } catch {
    return `${method.toUpperCase()} ${safe}`;
  }
}

export function ruleMatchesRequest(
  rule: MockRule,
  req: { url: string; method: string; resourceType?: string },
): boolean {
  if (rule.times !== undefined && rule.hits >= rule.times) return false;
  if (rule.method && rule.method.toUpperCase() !== req.method.toUpperCase()) return false;
  if (rule.resourceTypes?.length && req.resourceType && !rule.resourceTypes.includes(req.resourceType)) return false;
  return matchGlob(req.url, rule.pattern);
}

function buildHeadersList(
  headers?: Record<string, string>,
  contentType?: string,
  allowOrigin?: string,
): { name: string; value: string }[] {
  const map = new Map<string, { name: string; value: string }>();
  if (contentType) map.set("content-type", { name: "Content-Type", value: contentType });
  for (const [k, v] of Object.entries(headers ?? {})) {
    map.set(k.toLowerCase(), { name: k, value: String(v) });
  }
  if (!map.has("content-type")) {
    map.set("content-type", { name: "Content-Type", value: "application/json; charset=utf-8" });
  }
  if (allowOrigin) {
    map.set("access-control-allow-origin", { name: "Access-Control-Allow-Origin", value: allowOrigin });
    map.set("access-control-allow-methods", { name: "Access-Control-Allow-Methods", value: "GET, POST, PUT, PATCH, DELETE, OPTIONS" });
    map.set("access-control-allow-headers", { name: "Access-Control-Allow-Headers", value: "*" });
  }
  return [...map.values()];
}

/** Evaluate a matching MockRule against a request and return the exact Fetch action + delay. */
export function evaluateMockRule(
  rule: MockRule,
  rng: () => number,
  req: { method: string },
): MockDecision {
  rule.hits++;

  let delayMs = rule.delayMs ?? 0;
  if (rule.latencyRangeMs) {
    const [min, max] = rule.latencyRangeMs;
    delayMs = max > min ? min + Math.floor(rng() * (max - min + 1)) : min;
  }

  // Chaos failure roll
  if (typeof rule.failRate === "number" && rule.failRate > 0) {
    if (rng() < rule.failRate) {
      rule.chaosFailures++;
      const status = rule.failStatus ?? 503;
      if (status === 0) return { action: "abort", delayMs, chaos: true };
      const body = rule.failBody ?? JSON.stringify({ error: "chaos injected failure", status, rule: rule.id });
      return {
        action: "fulfill",
        delayMs,
        status,
        body: Buffer.from(body, "utf8").toString("base64"),
        base64Encoded: true,
        headers: buildHeadersList(rule.headers, rule.contentType ?? "application/json; charset=utf-8", rule.allowOrigin),
        chaos: true,
      };
    }
  }

  if (rule.abort) return { action: "abort", delayMs };

  if (rule.body !== undefined || rule.status !== undefined) {
    if (req.method.toUpperCase() === "OPTIONS" && rule.allowOrigin) {
      return {
        action: "fulfill",
        delayMs,
        status: 204,
        body: "",
        base64Encoded: true,
        headers: buildHeadersList(rule.headers, rule.contentType, rule.allowOrigin),
      };
    }
    const rawBody = rule.body ?? "";
    const b64 = rule.base64Encoded ? rawBody : Buffer.from(rawBody, "utf8").toString("base64");
    return {
      action: "fulfill",
      delayMs,
      status: rule.status ?? 200,
      body: b64,
      base64Encoded: true,
      headers: buildHeadersList(rule.headers, rule.contentType, rule.allowOrigin),
    };
  }

  return { action: "continue", delayMs };
}

/** Find the next recorded exchange for offline VCR replay. */
export function matchReplayExchange(
  replay: MockReplayState,
  method: string,
  rawUrl: string,
): RecordedExchange | null {
  const key = normalizeExchangeKey(method, rawUrl);
  const matches = replay.exchanges.filter((e) => e.key === key);
  if (!matches.length) {
    replay.misses++;
    return null;
  }
  const idx = replay.cursors.get(key) ?? 0;
  const chosen = matches[Math.min(idx, matches.length - 1)];
  replay.cursors.set(key, idx + 1);
  replay.hits++;
  return chosen;
}

export function saveMockFixture(filePath: string, pattern: string, exchanges: RecordedExchange[]): MockFixtureFile {
  const fixture: MockFixtureFile = {
    version: 1,
    recordedAt: new Date().toISOString(),
    pattern,
    exchanges,
  };
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(fixture, null, 2) + "\n", "utf8");
  return fixture;
}

export function loadMockFixture(filePath: string): MockFixtureFile {
  const raw = JSON.parse(readFileSync(filePath, "utf8")) as Partial<MockFixtureFile>;
  if (!raw || raw.version !== 1 || !Array.isArray(raw.exchanges)) {
    throw new Error(`invalid mock fixture file: ${filePath} (expected { version: 1, exchanges: [...] })`);
  }
  return {
    version: 1,
    recordedAt: String(raw.recordedAt ?? ""),
    pattern: String(raw.pattern ?? "*"),
    exchanges: raw.exchanges.map((e) => ({
      method: String(e.method ?? "GET").toUpperCase(),
      url: String(e.url ?? ""),
      key: String(e.key ?? normalizeExchangeKey(String(e.method ?? "GET"), String(e.url ?? ""))),
      status: Number(e.status ?? 200),
      mime: String(e.mime ?? "application/json"),
      headers: e.headers && typeof e.headers === "object" ? e.headers : {},
      body: String(e.body ?? ""),
      base64Encoded: !!e.base64Encoded,
      recordedAt: String(e.recordedAt ?? ""),
    })),
  };
}
