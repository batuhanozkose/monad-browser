// Watchers 2.0: authenticated dashboard / page / API / visual / RSS / GitHub release monitoring,
// 3-tier execution (HTTP+ETag -> API HTTP -> isolated Chrome BrowserContext), auth-expiry guard &
// auto-reauth, anti-flapping confirm/cooldown, rich hooks & append-only JSONL history. Zero deps.
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import { cookieHeaderForUrl, decryptJson, encryptJson, getVaultEntry, hasVaultEntry, type EncryptedBlob } from "./auth.js";
import type { IsolatedRenderOptions, IsolatedRenderResult, SavedOriginStorage, SavedState } from "./browser.js";
import { diffLines, matchGlob, renderDiff } from "./diff.js";
import { stateDir } from "./paths.js";
import { extractCss, extractText, parseSelector } from "./watch-html.js";
import { feedValue, parseFeed } from "./watch-feed.js";
import { dispatchNotification, type NotifyFormat } from "./watch-notify.js";

export type WatchKind = "page" | "rss" | "release";
export type ExtractMode = "text" | "css" | "json" | "network" | "js" | "snapshot" | "visual";
export type Extract = {
  mode: ExtractMode;
  selector?: string;
  path?: string;
  networkPattern?: string;
  threshold?: number;
};
export type ConditionOp =
  | "changed" | "contains" | "not-contains" | "matches"
  | "gt" | "gte" | "lt" | "lte" | "eq" | "neq"
  | "increased" | "decreased" | "delta-gt" | "delta-gte" | "delta-lt" | "delta-lte"
  | "present" | "missing";
export type Condition = { op: ConditionOp; value?: string; flags?: string; percent?: boolean };
export type WatchEventKind = "fired" | "error" | "baseline" | "hook-error" | "auth-expired" | "reauth";
export type WatchEvent = { at: number; kind: WatchEventKind; summary: string; error?: string };
export type WatchTier = "http-304" | "http" | "api-http" | "render" | "visual";
export type AuthCheck = { selector?: string; text?: string; urlPattern?: string; loginUrlPattern?: string };

export type Watch = {
  name: string;
  kind: WatchKind;
  source: string;
  repo?: string;
  extract: Extract;
  condition: Condition;
  everySeconds: number;
  render: boolean;
  blockResources?: boolean;
  waitFor?: string;
  script?: string;
  auth?: string;
  stateFile?: string;
  profile?: string;
  headers?: Record<string, string>;
  authCheck?: AuthCheck;
  autoReauth?: boolean;
  confirmCount?: number;
  pendingStreak?: number;
  cooldownSeconds?: number;
  exec?: string;
  notify: boolean;
  notifyUrl?: string;
  notifyFormat?: NotifyFormat;
  cwd: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  lastCheckAt?: number;
  nextCheckAt: number;
  checkingUntil?: number;
  id?: string;
  attemptToken?: string;
  configVersion?: number;
  lastValue: string;
  lastHash: string;
  feedIds?: string[];
  etag?: string;
  lastModified?: string;
  discoveredApiUrl?: string;
  discoveredApiMethod?: string;
  apiPromotionMatches?: number;
  apiValidatedAt?: number;
  lastFallbackReason?: string;
  lastTier?: WatchTier;
  authExpired?: boolean;
  lastError?: string;
  lastErrorAt?: number;
  consecutiveErrors: number;
  lastFiredAt?: number;
  totalFires: number;
  events: WatchEvent[];
};

export type WatchFile = { version: 1; watches: Watch[] };
export type RenderFn = (url: string) => Promise<string>;
export type RenderContextFn = (opts: IsolatedRenderOptions) => Promise<IsolatedRenderResult>;
export type CompareImagesFn = (prevB64: string, nextB64: string) => Promise<number>;
export type ReauthFn = (authName: string) => Promise<void>;

export type WatchCheckOptions = {
  render?: RenderFn;
  renderContext?: RenderContextFn;
  compareImages?: CompareImagesFn;
  reauth?: ReauthFn;
  now?: number;
};

export type CheckOutcome = {
  feedIds?: string[];
  name: string;
  kind: WatchKind;
  source: string;
  condition: Condition;
  at: number;
  ok: boolean;
  fired: boolean;
  changed: boolean;
  previous: string;
  next: string;
  diff: string;
  error?: string;
  authExpired?: boolean;
  reauthenticated?: boolean;
  tier?: WatchTier;
  etag?: string;
  lastModified?: string;
  discoveredApiUrl?: string;
  discoveredApiMethod?: string;
  discoveredApiHeaders?: Record<string, string>;
  visualBase64?: string;
  visualDiffRatio?: number;
  suppressedBy?: "confirm" | "cooldown";
  fallbackReason?: string;
  apiPromotionMatches?: number;
  apiValidatedAt?: number;
  apiDemoted?: boolean;
  nextCheckAt: number;
  backoffMs: number;
  retryAfterMs?: number;
  hookErrors?: string[];
  watchId?: string;
  attemptToken?: string;
  configVersion?: number;
  stale?: boolean;
};

export const WATCH_TICK_MS = 5_000;
export const WATCH_LEASE_MS = 5 * 60_000;
const FOREGROUND_LEASE_MS = 60_000;
export const MAX_VALUE_BYTES = 8 * 1024;
export const MAX_BODY_BYTES = 2 * 1024 * 1024;
export const MAX_EVENTS = 200;
export const MAX_EVENT_SUMMARY_BYTES = 1024;
const MAX_TIMER_MS = 2_147_483_647;
export const MAX_BACKOFF_MS = 24 * 3600_000;
export const MIN_INTERVAL_SECONDS = 1;
export const MAX_INTERVAL_SECONDS = 30 * 24 * 3600;

const PAGE_ACCEPT = "text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.5";
const FEED_ACCEPT = "application/atom+xml,application/rss+xml,application/xml;q=0.9,text/xml;q=0.8,*/*;q=0.5";
const CONDITION_OPS = new Set<ConditionOp>([
  "changed", "contains", "not-contains", "matches",
  "gt", "gte", "lt", "lte", "eq", "neq",
  "increased", "decreased", "delta-gt", "delta-gte", "delta-lt", "delta-lte",
  "present", "missing",
]);
const EXTRACT_MODES = new Set<ExtractMode>(["text", "css", "json", "network", "js", "snapshot", "visual"]);
const NUM_RE = /-?\d[\d,]*(?:\.\d+)?/;

export const iso = (ms: number) => new Date(ms).toISOString();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export const watchFile = () => join(stateDir(), "watches.json");
export const watchLockFile = () => join(stateDir(), "watches.lock");
export const watchSchedulerLockFile = () => join(stateDir(), "watch-scheduler.lock");
export const watchLogsDir = () => join(stateDir(), "watch-logs");
export const watchCacheDir = () => join(stateDir(), "watch-cache");

const safeFileSlug = (name: string) => name.replace(/[^a-zA-Z0-9_.-]+/g, "_").slice(0, 80) || "watch";
const watchLogPath = (name: string) => join(watchLogsDir(), `${safeFileSlug(name)}.jsonl`);
const watchVisualPath = (name: string) => join(watchCacheDir(), `${safeFileSlug(name)}.png`);
const watchApiAuthPath = (name: string) => join(watchCacheDir(), `${safeFileSlug(name)}.auth.enc.json`);

function saveWatchApiHeaders(name: string, headers: Record<string, string>) {
  if (!Object.keys(headers).length) return;
  try {
    mkdirSync(watchCacheDir(), { recursive: true, mode: 0o700 });
    writeFileSync(watchApiAuthPath(name), JSON.stringify(encryptJson(headers)) + "\n", { mode: 0o600 });
  } catch { /* non-fatal */ }
}

function loadWatchApiHeaders(name: string): Record<string, string> {
  const p = watchApiAuthPath(name);
  if (!existsSync(p)) return {};
  try {
    const parsed = decryptJson<Record<string, string>>(JSON.parse(readFileSync(p, "utf8")) as EncryptedBlob);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

// ---- values and conditions -----------------------------------------------------------------

/** First number in a value: "Price: 1,299.50 USD" -> 1299.5. */
export function firstNumber(s: string): number | undefined {
  const m = NUM_RE.exec(s);
  if (!m) return undefined;
  const n = Number(m[0].replace(/,/g, ""));
  return Number.isFinite(n) ? n : undefined;
}

function unquote(raw: string): string {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    const q = s[0];
    const inner = s.slice(1, -1);
    return q === '"' ? inner.replace(/\\"/g, '"').replace(/\\\\/g, "\\") : inner.replace(/\\'/g, "'").replace(/\\\\/g, "\\");
  }
  if (s.startsWith('"') || s.startsWith("'")) throw new Error(`unterminated quote in condition: ${raw}`);
  return s;
}

export function parseCondition(raw: string): Condition {
  const s = raw.trim();
  if (!s || /^changed$/i.test(s)) return { op: "changed" };
  if (/^increased$/i.test(s)) return { op: "increased" };
  if (/^decreased$/i.test(s)) return { op: "decreased" };
  if (/^present$/i.test(s)) return { op: "present" };
  if (/^missing$/i.test(s)) return { op: "missing" };
  const delta = /^delta\s*(>=|<=|>|<)\s*(-?\d+(?:\.\d+)?)\s*(%)?$/i.exec(s);
  if (delta) {
    const op: ConditionOp = delta[1] === ">" ? "delta-gt" : delta[1] === ">=" ? "delta-gte" : delta[1] === "<" ? "delta-lt" : "delta-lte";
    return { op, value: delta[2], percent: delta[3] === "%" };
  }
  if (/^(contains|not[-_]contains|matches)$/i.test(s)) throw new Error(`${s} needs a value`);
  const text = /^(not[-_]contains|contains|matches)\s+([\s\S]+)$/i.exec(s);
  if (text) {
    const op = text[1].toLowerCase().replace("_", "-") as "contains" | "not-contains" | "matches";
    const rest = text[2].trim();
    if (!rest) throw new Error(`${op} needs a value`);
    if (op === "matches") {
      const m = /^\/((?:\\.|[^/])+)\/([a-z]*)$/i.exec(rest);
      if (!m) throw new Error('matches needs /regex/ (for example: matches /out of stock/i)');
      const flags = m[2].toLowerCase();
      if (/[^imsu]/.test(flags)) throw new Error(`unsupported regex flags: ${flags} (use i, m, s or u)`);
      try { new RegExp(m[1], flags); } catch (e: any) { throw new Error(`invalid regex: ${e?.message ?? e}`); }
      return { op, value: m[1], flags };
    }
    const value = unquote(rest);
    if (!value) throw new Error(`${op} needs a value`);
    return { op, value };
  }
  const cmp = /^(>=|<=|==|!=|>|<)\s*(.+)$/.exec(s);
  if (cmp) {
    const op: ConditionOp = cmp[1] === ">" ? "gt" : cmp[1] === ">=" ? "gte" : cmp[1] === "<" ? "lt" : cmp[1] === "<=" ? "lte" : cmp[1] === "==" ? "eq" : "neq";
    const value = cmp[2].trim();
    if (!value) throw new Error(`${cmp[1]} needs a value`);
    if ((op === "gt" || op === "gte" || op === "lt" || op === "lte") && firstNumber(value) === undefined)
      throw new Error(`${cmp[1]} needs a number, got "${value}"`);
    return { op, value };
  }
  throw new Error(`invalid condition: ${raw}\nconditions: changed | contains "x" | not-contains "x" | matches /re/ | > 10 | < 5 | == 0 | increased | decreased | delta > 10% | present | missing`);
}

export function describeCondition(c: Condition): string {
  const pct = c.percent ? "%" : "";
  switch (c.op) {
    case "changed": return "content changed";
    case "contains": return `contains "${c.value ?? ""}"`;
    case "not-contains": return `no longer contains "${c.value ?? ""}"`;
    case "matches": return `matches /${c.value ?? ""}/${c.flags ?? ""}`;
    case "gt": return `> ${c.value}`;
    case "gte": return `>= ${c.value}`;
    case "lt": return `< ${c.value}`;
    case "lte": return `<= ${c.value}`;
    case "eq": return `== ${c.value}`;
    case "neq": return `!= ${c.value}`;
    case "increased": return "numeric value increased";
    case "decreased": return "numeric value decreased";
    case "delta-gt": return `delta > ${c.value}${pct}`;
    case "delta-gte": return `delta >= ${c.value}${pct}`;
    case "delta-lt": return `delta < ${c.value}${pct}`;
    case "delta-lte": return `delta <= ${c.value}${pct}`;
    case "present": return "became present";
    case "missing": return "became missing";
  }
}

/** Does the condition hold for a single value? Pairwise ops (`changed`, `increased`, `delta-*`) are handled by shouldFire. */
export function conditionHolds(c: Condition, value: string): boolean {
  switch (c.op) {
    case "changed":
    case "increased":
    case "decreased":
    case "delta-gt":
    case "delta-gte":
    case "delta-lt":
    case "delta-lte":
      return true;
    case "present": return value.trim().length > 0;
    case "missing": return value.trim().length === 0;
    case "contains": return value.toLowerCase().includes((c.value ?? "").toLowerCase());
    case "not-contains": return !value.toLowerCase().includes((c.value ?? "").toLowerCase());
    case "matches": return new RegExp(c.value ?? "", c.flags ?? "").test(value);
    case "gt": { const a = firstNumber(value), b = firstNumber(c.value ?? ""); return a !== undefined && b !== undefined && a > b; }
    case "gte": { const a = firstNumber(value), b = firstNumber(c.value ?? ""); return a !== undefined && b !== undefined && a >= b; }
    case "lt": { const a = firstNumber(value), b = firstNumber(c.value ?? ""); return a !== undefined && b !== undefined && a < b; }
    case "lte": { const a = firstNumber(value), b = firstNumber(c.value ?? ""); return a !== undefined && b !== undefined && a <= b; }
    case "eq": {
      const want = firstNumber(c.value ?? "");
      const got = firstNumber(value);
      if (want !== undefined && got !== undefined) return got === want;
      return value.trim().toLowerCase() === (c.value ?? "").trim().toLowerCase();
    }
    case "neq": return !conditionHolds({ op: "eq", value: c.value }, value);
  }
}

/** Lines present in newVal that were not in oldVal (O(N+M) set membership; reorder-safe for feeds/releases). */
export function addedLines(oldVal: string, newVal: string): string[] {
  const prev = new Set(oldVal ? oldVal.split("\n").filter(Boolean) : []);
  return (newVal ? newVal.split("\n").filter(Boolean) : []).filter((line) => !prev.has(line));
}

/** Fire on the transition into the condition, never on every interval. */
export function shouldFire(kind: WatchKind, c: Condition, changed: boolean, oldVal: string, newVal: string): boolean {
  if (!changed) return false;
  if (c.op === "changed") return true;
  if (c.op === "increased" || c.op === "decreased" || c.op.startsWith("delta-")) {
    const prevN = firstNumber(oldVal);
    const nextN = firstNumber(newVal);
    if (prevN === undefined || nextN === undefined) return false;
    const rawDelta = nextN - prevN;
    if (c.op === "increased") return rawDelta > 0;
    if (c.op === "decreased") return rawDelta < 0;
    const metric = c.percent ? (prevN === 0 ? (rawDelta === 0 ? 0 : Math.sign(rawDelta) * Infinity) : (rawDelta / Math.abs(prevN)) * 100) : rawDelta;
    const want = Number(c.value ?? 0);
    if (!Number.isFinite(want)) return false;
    if (c.op === "delta-gt") return metric > want;
    if (c.op === "delta-gte") return metric >= want;
    if (c.op === "delta-lt") return metric < want;
    if (c.op === "delta-lte") return metric <= want;
    return false;
  }
  if (kind !== "page" && (c.op === "contains" || c.op === "not-contains" || c.op === "matches")) {
    return addedLines(oldVal, newVal).some((line) => conditionHolds(c, line));
  }
  return conditionHolds(c, newVal) && !conditionHolds(c, oldVal);
}

// ---- diff and normalisation ----------------------------------------------------------------

/** Cut a string to at most n UTF-8 bytes without splitting a rune. */
export function truncateBytes(s: string, n: number): string {
  if (Buffer.byteLength(s) <= n) return s;
  const mark = "\n… (truncated)";
  const budget = Math.max(0, n - Buffer.byteLength(mark));
  let cut = Math.min(s.length, budget);
  while (cut > 0 && Buffer.byteLength(s.slice(0, cut)) > budget) cut--;
  if (cut > 0 && /[\uD800-\uDBFF]/.test(s[cut - 1])) cut--;
  return s.slice(0, cut) + mark;
}

/** Collapse layout whitespace and drop empty lines so only content changes count. */
export function normalizeValue(s: string): string {
  const lines = s.replace(/\r\n?/g, "\n").split("\n")
    .map((l) => l.replace(/[ \t\f\v]+/g, " ").trim())
    .filter(Boolean);
  return truncateBytes(lines.join("\n"), MAX_VALUE_BYTES);
}

/** A compact change description: old -> new for one-liners, +/- lines otherwise. */
export function diffValues(kind: WatchKind, oldVal: string, newVal: string, maxBytes = 4096): string {
  let out: string;
  if (!oldVal.includes("\n") && !newVal.includes("\n")) {
    out = `${oldVal || "(empty)"} → ${newVal || "(empty)"}`;
  } else if (kind !== "page") {
    const added = addedLines(oldVal, newVal);
    out = added.length ? added.map((l) => `+ ${l}`).join("\n") : "(no new entries)";
  } else {
    const d = renderDiff(oldVal.split("\n"), newVal.split("\n"));
    out = d.aborted ? `(large change: +${d.added} -${d.removed})` : (d.text || "(lines reordered)");
  }
  return truncateBytes(out, maxBytes);
}

/** interval × 2^errors, capped at 24h. */
export function backoffMs(intervalMs: number, errors: number, capMs = MAX_BACKOFF_MS): number {
  let d = Math.max(1000, intervalMs);
  for (let i = 0; i < Math.max(0, errors) && d < capMs; i++) d *= 2;
  return Math.min(d, capMs);
}

export const hashValue = (v: string) => createHash("sha256").update(v).digest("hex");

// ---- JSON paths ----------------------------------------------------------------------------

type JsonStep = { key: string } | { index: number };

export function parseJsonPath(raw: string): JsonStep[] {
  let p = raw.trim();
  if (!p) throw new Error("json path is empty");
  if (p.startsWith("$")) p = p.slice(1);
  if (p.startsWith(".")) p = p.slice(1);
  if (!p) throw new Error("json path is empty");
  const steps: JsonStep[] = [];
  let i = 0;
  while (i < p.length) {
    if (p[i] === ".") {
      if (i === 0 || i === p.length - 1 || p[i + 1] === ".") throw new Error(`json path ${raw}: empty key`);
      i++;
      continue;
    }
    if (p[i] === "[") {
      const end = p.indexOf("]", i);
      if (end < 0) throw new Error(`json path ${raw}: missing ]`);
      const n = Number(p.slice(i + 1, end));
      if (!Number.isInteger(n) || n < 0) throw new Error(`json path ${raw}: index must be a non-negative integer`);
      steps.push({ index: n });
      i = end + 1;
      continue;
    }
    if (p[i] === "]") throw new Error(`json path ${raw}: unexpected ]`);
    let j = i;
    while (j < p.length && p[j] !== "." && p[j] !== "[" && p[j] !== "]") j++;
    steps.push({ key: p.slice(i, j) });
    i = j;
    if (steps.length > 32) throw new Error(`json path ${raw}: more than 32 steps`);
  }
  return steps;
}

/** Render a JSON value as text: strings as-is, scalars as their JSON form, objects as compact JSON. */
export function extractJson(body: string, path: string): string {
  const steps = parseJsonPath(path);
  let doc: any;
  try { doc = JSON.parse(body); } catch (e: any) { throw new Error(`response is not JSON: ${e?.message ?? e}`); }
  let cur: any = doc;
  for (const step of steps) {
    if ("index" in step) {
      if (!Array.isArray(cur)) throw new Error(`json path ${path}: [${step.index}] is not an array`);
      if (step.index >= cur.length) throw new Error(`json path ${path}: index ${step.index} out of range (length ${cur.length})`);
      cur = cur[step.index];
    } else {
      if (!cur || typeof cur !== "object" || Array.isArray(cur)) throw new Error(`json path ${path}: "${step.key}" is not an object`);
      if (!(step.key in cur)) throw new Error(`json path ${path}: no such key "${step.key}"`);
      cur = cur[step.key];
    }
  }
  if (typeof cur === "string") return cur;
  if (cur === null) return "null";
  if (typeof cur === "number" || typeof cur === "boolean") return String(cur);
  return JSON.stringify(cur);
}

// ---- validation and naming -----------------------------------------------------------------

export function parseDuration(raw: string): number {
  const s = raw.trim().toLowerCase();
  if (!s) throw new Error("--every needs a duration such as 30s, 5m, 1h or 1d");
  let ms: number;
  if (/^\d+$/.test(s)) ms = Number(s) * 1000;
  else {
    const m = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(s);
    if (!m || !m.slice(1).some(Boolean)) throw new Error(`invalid duration: ${raw} (use 30s, 5m, 1h or 1d)`);
    ms = (Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3] ?? 0) * 60 + Number(m[4] ?? 0)) * 1000;
  }
  if (!Number.isFinite(ms) || ms < 1000) throw new Error("--every must be at least 1s");
  if (ms > MAX_INTERVAL_SECONDS * 1000) throw new Error("--every must be at most 30d");
  return ms;
}

/** Parse an idle timeout ("60s", "5m", "500ms", "off") into ms; bare numbers count `bareUnitMs` each, -1 disables. */
export function parseIdleMs(raw: string | undefined, bareUnitMs = 1, fallback = 60_000): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const s = raw.trim().toLowerCase();
  if (s === "off" || s === "never" || s === "-1") return -1;
  if (s === "0" || s === "0s" || s === "0ms") return 0;
  let ms: number;
  if (/^\d+$/.test(s)) ms = Number(s) * bareUnitMs;
  else if (/^\d+ms$/.test(s)) ms = Number(s.slice(0, -2));
  else ms = parseDuration(s);
  return Math.min(ms, MAX_TIMER_MS);
}

export function formatDuration(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec >= 86400 && sec % 86400 === 0) return `${sec / 86400}d`;
  if (sec >= 3600 && sec % 3600 === 0) return `${sec / 3600}h`;
  if (sec >= 60 && sec % 60 === 0) return `${sec / 60}m`;
  if (sec >= 60) return `${Math.floor(sec / 60)}m${sec % 60}s`;
  return `${sec}s`;
}

export function validateName(raw: string): string {
  const name = raw.trim();
  if (!name) throw new Error("watch name is empty");
  if (name.length > 80) throw new Error("watch name is longer than 80 characters");
  if (/[\n\r"]/.test(name)) throw new Error("watch name must be one line without quotes");
  return name;
}

export function normalizeHttpUrl(raw: string): string {
  let s = raw.trim();
  if (!s) throw new Error("source is required");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = (/^(localhost|127\.|\[::1\])/.test(s) ? "http://" : "https://") + s;
  let u: URL;
  try { u = new URL(s); } catch { throw new Error(`invalid URL: ${raw}`); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("watch URL must be http(s)");
  if (u.username || u.password) throw new Error("watch URL must not contain credentials");
  u.hash = "";
  return u.href;
}

export function normalizeRepo(raw: string): string {
  let s = raw.trim();
  for (const p of ["https://github.com/", "http://github.com/", "https://www.github.com/", "github.com/"]) {
    if (s.toLowerCase().startsWith(p)) { s = s.slice(p.length); break; }
  }
  s = s.replace(/\/+$/, "").replace(/\.git$/i, "");
  const parts = s.split("/");
  if (parts.length > 2) s = `${parts[0]}/${parts[1]}`;
  if (!/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(s) || s.includes(".."))
    throw new Error("repo must be owner/name (for example golang/go)");
  return s;
}

export const releasesFeedUrl = (repo: string) => `https://github.com/${repo}/releases.atom`;

export function inferKind(source: string): WatchKind {
  const s = source.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s) && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s)) return "release";
  if (/\.(xml|atom|rss)(?:[?#]|$)/i.test(s) || /\/(feed|rss|atom)(?:[?#/]|$)/i.test(s)) return "rss";
  return "page";
}

export function parseExtract(raw: string | undefined, kind: WatchKind, threshold?: number): Extract {
  const s = (raw ?? "text").trim();
  if (kind !== "page") {
    if (s && s !== "text") throw new Error("--extract applies to --kind page; feeds are watched as title — link lines");
    return { mode: "text" };
  }
  if (!s || s === "text") return { mode: "text" };
  if (s === "snapshot") return { mode: "snapshot" };
  if (s === "visual") return { mode: "visual", threshold: threshold ?? 0.02 };
  if (s.startsWith("visual:")) {
    const selector = s.slice(7).trim();
    if (!selector) throw new Error("--extract visual: needs a CSS selector or omit the colon for full viewport");
    return { mode: "visual", selector, threshold: threshold ?? 0.02 };
  }
  if (s.startsWith("css:")) {
    const selector = s.slice(4).trim();
    if (!selector) throw new Error("--extract css: needs a selector");
    parseSelector(selector);
    return { mode: "css", selector };
  }
  if (s.startsWith("json:")) {
    const path = s.slice(5).trim();
    if (!path) throw new Error("--extract json: needs a path");
    parseJsonPath(path);
    return { mode: "json", path };
  }
  if (s.startsWith("js:")) {
    const expr = s.slice(3).trim();
    if (!expr) throw new Error("--extract js: needs an expression");
    return { mode: "js", selector: expr };
  }
  if (s.startsWith("network:")) {
    const rest = s.slice(8).trim();
    if (!rest) throw new Error("--extract network: needs a URL glob (e.g. network:**/api/stats:data.count)");
    // Allow pattern without path (`network:**/api/stats`) or with JSON path after a trailing `:path`
    // Careful with `https://`: only split on `:` that isn't followed by `//` and isn't a port number.
    const idx = rest.search(/:(?!\/\/|\d+(?:\/|$))/);
    const networkPattern = idx >= 0 ? rest.slice(0, idx).trim() : rest;
    const path = idx >= 0 ? rest.slice(idx + 1).trim() : undefined;
    if (!networkPattern) throw new Error("--extract network: needs a URL glob");
    if (path) parseJsonPath(path);
    return { mode: "network", networkPattern, ...(path ? { path } : {}) };
  }
  throw new Error("--extract must be text, css:<selector>, json:<path>, network:<glob>[:<path>], js:<expr>, snapshot, or visual[:<selector>]");
}

export function deriveName(kind: WatchKind, source: string, extract: Extract): string {
  let base: string;
  if (kind === "release") {
    base = source.replace(/^https?:\/\/github\.com\//i, "").replace(/\/releases\.atom$/i, "").replace(/\//g, "-") + "-releases";
  } else {
    const u = new URL(source);
    base = `${u.hostname}${u.pathname}`;
    if (u.search) base += `-${u.search}`;
  }
  if (extract.mode === "css") base += `-css-${extract.selector}`;
  if (extract.mode === "json") base += `-json-${extract.path}`;
  if (extract.mode === "network") base += `-net-${extract.path ?? extract.networkPattern}`;
  if (extract.mode === "visual") base += `-visual${extract.selector ? `-${extract.selector}` : ""}`;
  if (extract.mode === "js") base += `-js`;
  if (extract.mode === "snapshot") base += `-snap`;
  base = base.toLowerCase().replace(/^www\./, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return (base || "watch").slice(0, 60);
}

/** Expand `$ENV_VAR` / `${ENV_VAR}` references inside header values at runtime so secrets stay out of watches.json. */
export function expandHeaderTemplates(headers?: Record<string, string>): Record<string, string> {
  if (!headers) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = String(v).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, a, b) => process.env[a || b] ?? "");
  }
  return out;
}

// ---- state & append-only JSONL history -----------------------------------------------------

const emptyFile = (): WatchFile => ({ version: 1, watches: [] });

function backupCorrupt(path: string): string | undefined {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  let dest = `${path}.corrupt-${stamp}`;
  for (let i = 1; existsSync(dest); i++) dest = `${path}.corrupt-${stamp}-${i}`;
  try { renameSync(path, dest); return dest; } catch { return undefined; }
}

function capEvent(e: WatchEvent): WatchEvent {
  const summary = truncateBytes(e.summary, MAX_EVENT_SUMMARY_BYTES);
  const error = e.error === undefined ? undefined : truncateBytes(e.error, MAX_EVENT_SUMMARY_BYTES);
  return summary === e.summary && error === e.error ? e : { ...e, summary, error };
}

function isEvent(raw: any): raw is WatchEvent {
  return !!raw && typeof raw === "object" && typeof raw.at === "number" && typeof raw.kind === "string"
    && ["fired", "error", "baseline", "hook-error", "auth-expired", "reauth"].includes(raw.kind) && typeof raw.summary === "string"
    && (raw.error === undefined || typeof raw.error === "string");
}

function normalizeWatch(raw: any): Watch | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name) return undefined;
  const kind: WatchKind | undefined = raw.kind === "page" || raw.kind === "rss" || raw.kind === "release" ? raw.kind : undefined;
  if (!kind) return undefined;
  const source = typeof raw.source === "string" ? raw.source : "";
  if (!source) return undefined;
  const e = raw.extract;
  if (!e || typeof e !== "object" || !EXTRACT_MODES.has(e.mode)) return undefined;
  const extract: Extract = { mode: e.mode };
  if (e.mode === "css") {
    if (typeof e.selector !== "string" || !e.selector) return undefined;
    try { parseSelector(e.selector); } catch { return undefined; }
    extract.selector = e.selector;
  } else if (e.mode === "json") {
    if (typeof e.path !== "string" || !e.path) return undefined;
    try { parseJsonPath(e.path); } catch { return undefined; }
    extract.path = e.path;
  } else if (e.mode === "network") {
    if (typeof e.networkPattern !== "string" || !e.networkPattern) return undefined;
    extract.networkPattern = e.networkPattern;
    if (typeof e.path === "string" && e.path) extract.path = e.path;
  } else if (e.mode === "js" || e.mode === "visual") {
    if (typeof e.selector === "string" && e.selector) extract.selector = e.selector;
    if (typeof e.threshold === "number" && Number.isFinite(e.threshold)) extract.threshold = e.threshold;
  }
  const c = raw.condition;
  if (!c || typeof c !== "object" || !CONDITION_OPS.has(c.op)) return undefined;
  const condition: Condition = { op: c.op };
  if (typeof c.value === "string") condition.value = c.value;
  if (typeof c.flags === "string") condition.flags = c.flags;
  if (c.percent === true) condition.percent = true;
  if ((condition.op === "contains" || condition.op === "not-contains") && !condition.value) return undefined;
  if (condition.op === "matches") {
    try { new RegExp(condition.value ?? "", condition.flags ?? ""); } catch { return undefined; }
  }
  const everySeconds = Number(raw.everySeconds);
  if (!Number.isFinite(everySeconds) || everySeconds < MIN_INTERVAL_SECONDS || everySeconds > MAX_INTERVAL_SECONDS) return undefined;
  const events = Array.isArray(raw.events) ? raw.events.filter(isEvent).slice(0, MAX_EVENTS).map(capEvent) : [];
  return {
    name, kind, source,
    repo: typeof raw.repo === "string" ? raw.repo : undefined,
    extract, condition, everySeconds,
    render: !!raw.render,
    blockResources: raw.blockResources === false ? false : undefined,
    waitFor: typeof raw.waitFor === "string" && raw.waitFor ? raw.waitFor : undefined,
    script: typeof raw.script === "string" && raw.script ? raw.script : undefined,
    auth: typeof raw.auth === "string" && raw.auth ? raw.auth : undefined,
    stateFile: typeof raw.stateFile === "string" && raw.stateFile ? raw.stateFile : undefined,
    profile: typeof raw.profile === "string" && raw.profile ? raw.profile : undefined,
    headers: raw.headers && typeof raw.headers === "object" && !Array.isArray(raw.headers) ? raw.headers : undefined,
    authCheck: raw.authCheck && typeof raw.authCheck === "object" ? raw.authCheck : undefined,
    autoReauth: !!raw.autoReauth || undefined,
    confirmCount: Number.isFinite(raw.confirmCount) && Number(raw.confirmCount) > 1 ? Math.round(Number(raw.confirmCount)) : undefined,
    pendingStreak: Number.isFinite(raw.pendingStreak) && Number(raw.pendingStreak) > 0 ? Math.round(Number(raw.pendingStreak)) : undefined,
    cooldownSeconds: Number.isFinite(raw.cooldownSeconds) && Number(raw.cooldownSeconds) > 0 ? Math.round(Number(raw.cooldownSeconds)) : undefined,
    exec: typeof raw.exec === "string" && raw.exec.trim() ? raw.exec : undefined,
    notify: !!raw.notify,
    notifyUrl: typeof raw.notifyUrl === "string" && raw.notifyUrl ? raw.notifyUrl : undefined,
    notifyFormat: typeof raw.notifyFormat === "string" ? raw.notifyFormat as NotifyFormat : undefined,
    cwd: typeof raw.cwd === "string" && raw.cwd ? raw.cwd : process.cwd(),
    enabled: raw.enabled !== false,
    createdAt: Number.isFinite(raw.createdAt) ? Number(raw.createdAt) : Date.now(),
    updatedAt: Number.isFinite(raw.updatedAt) ? Number(raw.updatedAt) : Date.now(),
    lastCheckAt: Number.isFinite(raw.lastCheckAt) ? Number(raw.lastCheckAt) : undefined,
    nextCheckAt: Number.isFinite(raw.nextCheckAt) ? Number(raw.nextCheckAt) : Date.now(),
    checkingUntil: Number.isFinite(raw.checkingUntil) ? Number(raw.checkingUntil) : undefined,
    id: typeof raw.id === "string" && raw.id ? raw.id : undefined,
    attemptToken: typeof raw.attemptToken === "string" && raw.attemptToken ? raw.attemptToken : undefined,
    configVersion: Number.isFinite(raw.configVersion) ? Number(raw.configVersion) : undefined,
    lastValue: typeof raw.lastValue === "string" ? raw.lastValue : "",
    lastHash: typeof raw.lastHash === "string" ? raw.lastHash : "",
    feedIds: Array.isArray(raw.feedIds) && raw.feedIds.every((id: unknown) => typeof id === "string") ? raw.feedIds : undefined,
    etag: typeof raw.etag === "string" ? raw.etag : undefined,
    lastModified: typeof raw.lastModified === "string" ? raw.lastModified : undefined,
    discoveredApiUrl: typeof raw.discoveredApiUrl === "string" ? raw.discoveredApiUrl : undefined,
    discoveredApiMethod: typeof raw.discoveredApiMethod === "string" ? raw.discoveredApiMethod : undefined,
    apiPromotionMatches: Number.isFinite(raw.apiPromotionMatches) ? Math.max(0, Math.round(Number(raw.apiPromotionMatches))) : undefined,
    apiValidatedAt: Number.isFinite(raw.apiValidatedAt) ? Number(raw.apiValidatedAt) : undefined,
    lastFallbackReason: typeof raw.lastFallbackReason === "string" ? raw.lastFallbackReason : undefined,
    lastTier: typeof raw.lastTier === "string" ? raw.lastTier as WatchTier : undefined,
    authExpired: !!raw.authExpired || undefined,
    lastError: typeof raw.lastError === "string" ? raw.lastError : undefined,
    lastErrorAt: Number.isFinite(raw.lastErrorAt) ? Number(raw.lastErrorAt) : undefined,
    consecutiveErrors: Number.isFinite(raw.consecutiveErrors) ? Math.max(0, Number(raw.consecutiveErrors)) : 0,
    lastFiredAt: Number.isFinite(raw.lastFiredAt) ? Number(raw.lastFiredAt) : undefined,
    totalFires: Number.isFinite(raw.totalFires) ? Math.max(0, Number(raw.totalFires)) : 0,
    events,
  };
}

/** Read watches.json. A corrupt file is moved aside, never thrown at the caller. */
export function readWatchFile(): { file: WatchFile; warning?: string } {
  const path = watchFile();
  if (!existsSync(path)) return { file: emptyFile() };
  let raw: string;
  try { raw = readFileSync(path, "utf8"); }
  catch (e: any) { return { file: emptyFile(), warning: `could not read ${path}: ${e?.message ?? e}` }; }
  if (!raw.trim()) return { file: emptyFile() };
  let parsed: any;
  try { parsed = JSON.parse(raw); }
  catch {
    const dest = backupCorrupt(path);
    return { file: emptyFile(), warning: `watch state was not valid JSON${dest ? `; moved it to ${dest}` : ""}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.watches)
    || (parsed.version !== undefined && parsed.version !== 1)) {
    const dest = backupCorrupt(path);
    return { file: emptyFile(), warning: `watch state has an unsupported shape${dest ? `; moved it to ${dest}` : ""}` };
  }
  const watches: Watch[] = [];
  let bad = 0;
  for (const item of parsed.watches) {
    const w = normalizeWatch(item);
    if (w) watches.push(w);
    else bad++;
  }
  return {
    file: { version: 1, watches },
    warning: bad ? `ignored ${bad} invalid watcher(s) in ${path}` : undefined,
  };
}

export function writeWatchFile(file: WatchFile) {
  const path = watchFile();
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.watches.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`);
  const data = JSON.stringify({ version: 1, watches: file.watches }, null, 2) + "\n";
  let fd: number | undefined;
  try {
    fd = openSync(tmp, "w", 0o600);
    writeFileSync(fd, data);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    try { renameSync(tmp, path); }
    catch (e: any) {
      if (process.platform === "win32" && (e?.code === "EEXIST" || e?.code === "EPERM")) {
        rmSync(path, { force: true });
        renameSync(tmp, path);
      } else throw e;
    }
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
    try { if (existsSync(tmp)) rmSync(tmp, { force: true }); } catch { /* ignore */ }
  }
}

export type WatchHistoryRow = {
  at: number;
  kind: WatchEventKind | "sample";
  value?: string;
  tier?: WatchTier;
  diff?: string;
  error?: string;
};

const historyWrites = new Map<string, number>();

function appendWatchHistory(name: string, row: WatchHistoryRow) {
  try {
    mkdirSync(watchLogsDir(), { recursive: true });
    const p = watchLogPath(name);
    appendFileSync(p, JSON.stringify(row) + "\n", { mode: 0o600 });
    const maxBytes = Number(process.env.MONAD_WATCH_HISTORY_MAX_BYTES ?? 5 * 1024 * 1024);
    const maxLines = Number(process.env.MONAD_WATCH_HISTORY_MAX_LINES ?? 5000);
    const count = (historyWrites.get(p) ?? 0) + 1;
    historyWrites.set(p, count);
    const size = statSync(p).size;
    // Fast-path O(1) stat trigger: trims on byte cap, estimated line cap (works across one-shot CLI calls too), or periodic check.
    if (size > maxBytes || size > maxLines * 70 || count >= 100) {
      historyWrites.set(p, 0);
      const lines = readFileSync(p, "utf8").split("\n").filter(Boolean);
      if (lines.length > maxLines || size > maxBytes) {
        let kept = lines.length > maxLines ? lines.slice(lines.length - maxLines) : lines;
        const targetBytes = Math.max(1024, Math.floor(maxBytes * 0.8));
        let total = kept.reduce((acc, l) => acc + Buffer.byteLength(l, "utf8") + 1, 0);
        let start = 0;
        while (start < kept.length - 1 && total > targetBytes) {
          total -= Buffer.byteLength(kept[start], "utf8") + 1;
          start++;
        }
        if (start > 0) kept = kept.slice(start);
        const tmp = `${p}.tmp.${process.pid}.${Date.now()}`;
        writeFileSync(tmp, kept.join("\n") + "\n", { mode: 0o600 });
        try { renameSync(tmp, p); }
        catch { rmSync(p, { force: true }); renameSync(tmp, p); }
      }
    }
  } catch { /* non-fatal */ }
}

export function readWatchHistory(name: string, limit = 50): WatchHistoryRow[] {
  const p = watchLogPath(name);
  if (!existsSync(p)) return [];
  const lines = readFileSync(p, "utf8").trim().split("\n").filter(Boolean);
  const out: WatchHistoryRow[] = [];
  for (let i = Math.max(0, lines.length - limit); i < lines.length; i++) {
    try { out.push(JSON.parse(lines[i])); } catch { /* skip corrupt line */ }
  }
  return out.reverse();
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e: any) { return e?.code === "EPERM"; }
}

function lockIsStale(path: string, maxAgeMs = 60_000): boolean {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    if (typeof raw?.pid === "number" && pidAlive(raw.pid)) {
      if (typeof raw?.until === "number" && Date.now() > raw.until) return true;
      return false;
    }
    return true;
  } catch {
    try { return Date.now() - statSync(path).mtimeMs > maxAgeMs; }
    catch { return true; }
  }
}

async function withStateLock<T>(fn: () => Promise<T>): Promise<T> {
  const lock = watchLockFile();
  mkdirSync(dirname(lock), { recursive: true });
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  let acquired = false;
  for (let i = 0; i < 200; i++) {
    try {
      const fd = openSync(lock, "wx", 0o600);
      writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: Date.now() }));
      closeSync(fd);
      acquired = true;
      break;
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw e;
      if (lockIsStale(lock)) { rmSync(lock, { force: true }); continue; }
      await sleep(25);
    }
  }
  if (!acquired) throw new Error(`watch state is locked (${lock}); remove it if no mb process is running`);
  try {
    return await fn();
  } finally {
    try {
      const raw = JSON.parse(readFileSync(lock, "utf8"));
      if (raw?.token === token) rmSync(lock, { force: true });
    } catch { /* the lock may already be gone */ }
  }
}

/** Serialize a read-modify-write of watches.json across processes. `skipWrite` avoids rewriting an unchanged file. */
export async function mutateWatchFile<T>(fn: (file: WatchFile) => T | Promise<T>, opts: { skipWrite?: (result: T) => boolean } = {}): Promise<T> {
  return withStateLock(async () => {
    const { file } = readWatchFile();
    const result = await fn(file);
    if (!opts.skipWrite?.(result)) writeWatchFile(file);
    return result;
  });
}

let watchFileCache: { path: string; key: string; file: WatchFile } | undefined;

/** Read-only view of watches.json that is re-parsed only when the file changes. Never mutate the result. */
function peekWatchFile(): WatchFile {
  const path = watchFile();
  let key: string;
  try { const st = statSync(path); key = `${st.ino}:${st.size}:${st.mtimeMs}`; }
  catch { return emptyFile(); }
  if (watchFileCache?.path === path && watchFileCache.key === key) return watchFileCache.file;
  const { file } = readWatchFile();
  watchFileCache = { path, key, file };
  return file;
}

export function hasEnabledWatches(): boolean {
  try { return peekWatchFile().watches.some((w) => w.enabled); }
  catch { return false; }
}

// ---- auth resolution + fetching ------------------------------------------------------------

export class WatchFetchError extends Error {
  status?: number;
  retryAfterMs?: number;
  authExpired?: boolean;
  constructor(message: string, opts: { status?: number; retryAfterMs?: number; authExpired?: boolean } = {}) {
    super(message);
    this.name = "WatchFetchError";
    this.status = opts.status;
    this.retryAfterMs = opts.retryAfterMs;
    this.authExpired = opts.authExpired;
  }
}

export function resolveWatchAuth(w: Watch): { state?: SavedState; headers: Record<string, string>; hasAuth: boolean } {
  const headers: Record<string, string> = {};
  let state: SavedState | undefined;
  let hasAuth = false;
  if (w.auth) {
    const entry = getVaultEntry(w.auth);
    if (entry.headers) Object.assign(headers, entry.headers);
    if (entry.state) state = entry.state;
    hasAuth = true;
  }
  if (w.stateFile) {
    const abs = resolvePath(w.cwd, w.stateFile);
    const parsed = JSON.parse(readFileSync(abs, "utf8"));
    state = {
      version: parsed.version ?? 1,
      savedAt: parsed.savedAt ?? "",
      cookies: [...(state?.cookies ?? []), ...(parsed.cookies ?? [])],
      origins: [...(state?.origins ?? []), ...(parsed.origins ?? [])],
    };
    hasAuth = true;
  }
  const expanded = expandHeaderTemplates(w.headers);
  if (Object.keys(expanded).length) {
    Object.assign(headers, expanded);
    if (Object.keys(expanded).some((k) => /^(authorization|cookie|x-api-key)$/i.test(k))) hasAuth = true;
  }
  return { state, headers, hasAuth };
}

function retryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const sec = Number(value);
  if (Number.isFinite(sec)) return Math.max(0, sec * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

type FetchBodyResult = {
  notModified?: boolean;
  body: string;
  contentType: string;
  finalUrl: string;
  status: number;
  etag?: string;
  lastModified?: string;
};

async function fetchBody(
  url: string,
  accept: string,
  opts: { headers?: Record<string, string>; etag?: string; lastModified?: string; timeoutMs?: number } = {},
): Promise<FetchBodyResult> {
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const reqHeaders: Record<string, string> = {
    Accept: accept,
    "User-Agent": "Mozilla/5.0 (compatible; monad-browser-watch/0.3)",
    ...(opts.headers ?? {}),
  };
  if (opts.etag) reqHeaders["If-None-Match"] = opts.etag;
  if (opts.lastModified) reqHeaders["If-Modified-Since"] = opts.lastModified;

  try {
    const res = await fetch(url, { headers: reqHeaders, redirect: "follow", signal: ac.signal });
    if (res.status === 304) {
      if (res.body) await res.body.cancel().catch(() => {});
      return {
        notModified: true, body: "", contentType: "", finalUrl: res.url || url, status: 304,
        etag: res.headers.get("etag") ?? opts.etag,
        lastModified: res.headers.get("last-modified") ?? opts.lastModified,
      };
    }
    if (res.status === 401 || res.status === 403) {
      if (res.body) await res.body.cancel().catch(() => {});
      throw new WatchFetchError(`HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""} (authentication expired or forbidden)`, {
        status: res.status, authExpired: true,
      });
    }
    if (!res.ok) {
      if (res.body) await res.body.cancel().catch(() => {});
      throw new WatchFetchError(`HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`, {
        status: res.status,
        retryAfterMs: retryAfter(res.headers.get("retry-after")),
      });
    }
    const reader = res.body?.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > MAX_BODY_BYTES) {
          await reader.cancel().catch(() => {});
          throw new WatchFetchError(`response is larger than ${MAX_BODY_BYTES} bytes`);
        }
        chunks.push(value);
      }
    } else {
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength > MAX_BODY_BYTES) throw new WatchFetchError(`response is larger than ${MAX_BODY_BYTES} bytes`);
      chunks.push(buf);
    }
    return {
      body: Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8"),
      contentType: (res.headers.get("content-type") ?? "").toLowerCase(),
      finalUrl: res.url || url,
      status: res.status,
      etag: res.headers.get("etag") ?? undefined,
      lastModified: res.headers.get("last-modified") ?? undefined,
    };
  } catch (e: any) {
    if (e instanceof WatchFetchError) throw e;
    if (e?.name === "AbortError") throw new WatchFetchError(`timed out after ${timeoutMs} ms`);
    throw new WatchFetchError(e?.cause?.message ?? e?.message ?? String(e));
  } finally {
    clearTimeout(timer);
  }
}

function checkHttpAuthGuard(w: Watch, finalUrl: string, body: string, hasAuth: boolean) {
  const ac = w.authCheck;
  if (ac) {
    if (ac.urlPattern && !matchGlob(finalUrl, ac.urlPattern)) {
      throw new WatchFetchError(`redirected to ${finalUrl} (expected ${ac.urlPattern})`, { authExpired: true });
    }
    if (ac.loginUrlPattern && matchGlob(finalUrl, ac.loginUrlPattern)) {
      throw new WatchFetchError(`redirected to login page: ${finalUrl}`, { authExpired: true });
    }
    if (ac.text && !body.includes(ac.text)) {
      throw new WatchFetchError(`auth check text missing: "${ac.text}"`, { authExpired: true });
    }
    if (ac.selector) {
      try { extractCss(body, ac.selector); }
      catch { throw new WatchFetchError(`auth check selector missing: ${ac.selector}`, { authExpired: true }); }
    }
    return;
  }
  if (hasAuth) {
    try {
      const origPath = new URL(w.source).pathname.toLowerCase();
      const curPath = new URL(finalUrl).pathname.toLowerCase();
      if (origPath !== curPath && /\/(login|signin|sign-in|auth\/login|sso|oauth\/authorize)(\/|$)/i.test(curPath)) {
        throw new WatchFetchError(`redirected to login page (${finalUrl})`, { authExpired: true });
      }
    } catch (e) {
      if (e instanceof WatchFetchError) throw e;
    }
  }
}

type FetchResult = {
  feedIds?: string[];
  additions?: string[];
  value: string;
  tier: WatchTier;
  unchanged304?: boolean;
  etag?: string;
  lastModified?: string;
  discoveredApiUrl?: string;
  discoveredApiMethod?: string;
  discoveredApiHeaders?: Record<string, string>;
  visualBase64?: string;
  visualDiffRatio?: number;
  fallbackReason?: string;
  apiPromotionMatches?: number;
  apiValidatedAt?: number;
  apiDemoted?: boolean;
};

/** Validate whether a discovered API response matches the rendered reference value for safe Tier 2 replay (#20). */
export function validateApiPromotion(
  renderedValue: string,
  apiValue: string,
  method = "GET",
): { promoted: boolean; reason?: string } {
  if (method.toUpperCase() !== "GET") return { promoted: false, reason: "non-get" };
  if (normalizeValue(renderedValue) !== normalizeValue(apiValue)) return { promoted: false, reason: "value-drift" };
  return { promoted: true };
}

function needsBrowserRender(w: Watch): boolean {
  return w.render || w.extract.mode === "js" || w.extract.mode === "snapshot" || w.extract.mode === "visual" || !!w.waitFor || !!w.script;
}

async function fetchWatchDetailed(w: Watch, opts: WatchCheckOptions = {}): Promise<FetchResult> {
  const { state, headers, hasAuth } = resolveWatchAuth(w);
  const attachCookie = (targetUrl: string) => {
    const h = { ...headers };
    if (!h.Cookie && !h.cookie && state) {
      const cookie = cookieHeaderForUrl(state, targetUrl);
      if (cookie) h.Cookie = cookie;
    }
    return h;
  };

  // Tier 2: Network API watch — try previously discovered JSON API over direct authenticated HTTP first (~50ms, 0 MB Chrome)!
  // Works even when --render is set (unless a custom --script must run in-browser), using encrypted captured SPA auth headers + cookies.
  const API_PROMOTION_REQUIRED = 2;
  const API_REVALIDATE_MS = 60 * 60 * 1000;
  const now = opts.now ?? Date.now();
  let fallbackReason: string | undefined;
  let candidateApiValue: string | undefined;
  let candidateApiFailed = false;
  const methodOk = !w.discoveredApiMethod || w.discoveredApiMethod.toUpperCase() === "GET";
  const isPromoted = (w.apiPromotionMatches ?? 0) >= API_PROMOTION_REQUIRED;
  const revalidationDue = !w.apiValidatedAt || (now - w.apiValidatedAt) >= API_REVALIDATE_MS;

  if (w.kind === "page" && w.extract.mode === "network" && w.discoveredApiUrl) {
    if (w.script) fallbackReason = "scripted";
    else if (!methodOk) fallbackReason = "non-get";
  }

  if (w.kind === "page" && w.extract.mode === "network" && w.discoveredApiUrl && methodOk && !w.script) {
    try {
      const capturedHeaders = loadWatchApiHeaders(w.name);
      const mergedHeaders = { ...capturedHeaders, ...attachCookie(w.discoveredApiUrl) };
      const res = await fetchBody(w.discoveredApiUrl, "application/json, text/plain;q=0.8, */*;q=0.5", {
        headers: mergedHeaders,
        etag: isPromoted && !revalidationDue ? w.etag : undefined,
        lastModified: isPromoted && !revalidationDue ? w.lastModified : undefined,
      });
      if (res.notModified && isPromoted && !revalidationDue) {
        return { value: w.lastValue, tier: "http-304", unchanged304: true, etag: res.etag, lastModified: res.lastModified };
      }
      const val = w.extract.path ? truncateBytes(extractJson(res.body, w.extract.path), MAX_VALUE_BYTES) : normalizeValue(res.body);
      if (isPromoted && !revalidationDue) {
        return { value: val, tier: "api-http", etag: res.etag, lastModified: res.lastModified };
      }
      // Unvalidated or revalidation-due endpoint: compare against rendered reference below before trusting.
      candidateApiValue = val;
    } catch (e: any) {
      candidateApiFailed = true;
      fallbackReason = e?.status === 401 || e?.status === 403 ? `http-${e.status}` : (e?.message?.includes("not found") ? "schema-drift" : "api-http-error");
      // Fall through to Tier 3 isolated Chrome render to refresh Bearer tokens / rediscover via full page!
    }
  }

  // Tier 3: Isolated BrowserContext Chrome render (full live DOM, Shadow DOM, wait-for, script, network capture, visual diff)
  if (w.kind === "page" && (needsBrowserRender(w) || w.extract.mode === "network")) {
    const scriptSrc = w.script ? readFileSync(resolvePath(w.cwd, w.script), "utf8") : undefined;
    if (opts.renderContext) {
      const r = await opts.renderContext({
        url: w.source,
        cookies: state?.cookies,
        origins: state?.origins,
        headers,
        waitFor: w.waitFor,
        extractMode: w.extract.mode === "json" ? "html" : w.extract.mode,
        selector: w.extract.selector,
        jsonPath: w.extract.path,
        networkPattern: w.extract.networkPattern,
        script: scriptSrc,
        authCheck: w.authCheck,
        blockResources: w.blockResources,
      });
      if (r.authExpired) {
        throw new WatchFetchError(r.authReason ?? "authentication expired", { status: r.status, authExpired: true });
      }
      if (w.extract.mode === "visual") {
        const nextB64 = r.screenshotBase64 ?? "";
        if (!nextB64) throw new WatchFetchError("visual watch captured an empty screenshot");
        const digest = hashValue(nextB64).slice(0, 12);
        const cachePath = watchVisualPath(w.name);
        let diffRatio = 1;
        if (existsSync(cachePath)) {
          const prevB64 = readFileSync(cachePath).toString("base64");
          if (prevB64 === nextB64) {
            diffRatio = 0;
          } else if (opts.compareImages) {
            diffRatio = await opts.compareImages(prevB64, nextB64);
          }
        }
        const threshold = w.extract.threshold ?? 0.02;
        const val = diffRatio < threshold && w.lastValue ? w.lastValue : `visual:${digest} (diff ${(diffRatio * 100).toFixed(1)}%)`;
        return { value: val, tier: "visual", visualBase64: nextB64, visualDiffRatio: diffRatio };
      }
      if (w.extract.mode === "network") {
        const body = r.networkBody ?? "";
        const val = w.extract.path ? truncateBytes(extractJson(body, w.extract.path), MAX_VALUE_BYTES) : normalizeValue(body);
        let apiPromotionMatches = w.apiPromotionMatches ?? 0;
        let apiValidatedAt = w.apiValidatedAt;
        let apiDemoted = false;
        if (candidateApiValue !== undefined) {
          // If the endpoint URL changed during render, discard prior evidence and start from 0.
          const sameEndpoint = !r.networkUrl || r.networkUrl === w.discoveredApiUrl;
          const check = validateApiPromotion(val, candidateApiValue, w.discoveredApiMethod ?? "GET");
          if (check.promoted && sameEndpoint) {
            apiPromotionMatches = Math.min(API_PROMOTION_REQUIRED, (w.apiPromotionMatches ?? 0) + 1);
            apiValidatedAt = now;
            if (!fallbackReason) fallbackReason = isPromoted ? "revalidated" : (apiPromotionMatches >= API_PROMOTION_REQUIRED ? "promoted" : "promotion-pending");
          } else {
            apiDemoted = true;
            apiPromotionMatches = 0;
            apiValidatedAt = undefined;
            fallbackReason = !sameEndpoint ? "endpoint-changed" : (check.reason ?? "value-drift");
          }
        } else if ((candidateApiFailed || !w.discoveredApiUrl) && r.networkUrl && (!r.networkMethod || r.networkMethod.toUpperCase() === "GET") && !w.script) {
          // Newly discovered or refreshed GET endpoint: count AT MOST 1 match on this check (never skip straight to 2).
          try {
            const probeHeaders = { ...(r.networkHeaders ?? loadWatchApiHeaders(w.name)), ...attachCookie(r.networkUrl) };
            const probe = await fetchBody(r.networkUrl, "application/json, text/plain;q=0.8, */*;q=0.5", { headers: probeHeaders });
            const probeVal = w.extract.path ? truncateBytes(extractJson(probe.body, w.extract.path), MAX_VALUE_BYTES) : normalizeValue(probe.body);
            const check = validateApiPromotion(val, probeVal, r.networkMethod ?? "GET");
            if (check.promoted) {
              apiPromotionMatches = 1;
              apiValidatedAt = now;
              if (!fallbackReason) fallbackReason = "promotion-pending";
            } else {
              apiDemoted = true;
              apiPromotionMatches = 0;
              apiValidatedAt = undefined;
              fallbackReason = check.reason ?? "value-drift";
            }
          } catch (e: any) {
            apiDemoted = true;
            apiPromotionMatches = 0;
            apiValidatedAt = undefined;
            if (!fallbackReason) fallbackReason = e?.status === 401 || e?.status === 403 ? `http-${e.status}` : "api-http-error";
          }
        } else if (candidateApiFailed && isPromoted) {
          apiDemoted = true;
          apiPromotionMatches = 0;
          apiValidatedAt = undefined;
        }
        return {
          value: val, tier: "render",
          discoveredApiUrl: apiDemoted ? undefined : (r.networkUrl ?? w.discoveredApiUrl),
          discoveredApiMethod: apiDemoted ? undefined : (r.networkMethod ?? w.discoveredApiMethod),
          discoveredApiHeaders: r.networkHeaders,
          fallbackReason,
          apiPromotionMatches,
          apiValidatedAt,
          apiDemoted,
        };
      }
      if (w.extract.mode === "css" || w.extract.mode === "js" || w.extract.mode === "snapshot") {
        return { value: normalizeValue(r.value ?? ""), tier: "render" };
      }
      if (w.extract.mode === "json") {
        const raw = r.html ?? "";
        const cleaned = raw.replace(/^[\s\S]*?<pre[^>]*>([\s\S]*?)<\/pre>[\s\S]*$/i, "$1");
        return { value: truncateBytes(extractJson(cleaned, w.extract.path!), MAX_VALUE_BYTES), tier: "render" };
      }
      const html = r.html ?? "";
      if (!html.trim() && !(r.value ?? "").trim()) throw new WatchFetchError("rendered page is empty");
      return { value: normalizeValue(html ? extractText(html, "text/html") : (r.value ?? "")), tier: "render" };
    }
    // Legacy render(url) callback fallback (preserves unit test / custom caller compatibility)
    if (!opts.render) throw new WatchFetchError("this watcher needs --render, but no browser is available");
    const html = await opts.render(w.source);
    if (!html.trim()) throw new WatchFetchError("rendered page is empty");
    let renderedVal: string;
    if (w.extract.mode === "css") renderedVal = normalizeValue(extractCss(html, w.extract.selector!));
    else if (w.extract.mode === "json") renderedVal = truncateBytes(extractJson(html, w.extract.path!), MAX_VALUE_BYTES);
    else renderedVal = normalizeValue(extractText(html, "text/html"));
    let apiPromotionMatches = w.apiPromotionMatches ?? 0;
    let apiValidatedAt = w.apiValidatedAt;
    let apiDemoted = false;
    if (w.extract.mode === "network") {
      if (candidateApiValue !== undefined) {
        const check = validateApiPromotion(renderedVal, candidateApiValue, w.discoveredApiMethod ?? "GET");
        if (check.promoted) {
          apiPromotionMatches += 1;
          apiValidatedAt = now;
          if (!fallbackReason) fallbackReason = isPromoted ? "revalidated" : "promotion-pending";
        } else {
          apiDemoted = true;
          apiPromotionMatches = 0;
          apiValidatedAt = undefined;
          fallbackReason = check.reason ?? "value-drift";
        }
      } else if (candidateApiFailed && isPromoted) {
        apiDemoted = true;
        apiPromotionMatches = 0;
        apiValidatedAt = undefined;
      }
      return { value: renderedVal, tier: "render", fallbackReason, apiPromotionMatches, apiValidatedAt, apiDemoted };
    }
    return { value: renderedVal, tier: "render", fallbackReason };
  }

  // Tier 1: Direct authenticated HTTP + ETag / Last-Modified conditional request (zero Chrome!)
  const res = await fetchBody(w.source, w.kind === "page" ? PAGE_ACCEPT : FEED_ACCEPT, {
    headers: attachCookie(w.source),
    etag: w.lastHash ? w.etag : undefined,
    lastModified: w.lastHash ? w.lastModified : undefined,
  });
  if (res.notModified) {
    return { value: w.lastValue, tier: "http-304", unchanged304: true, etag: res.etag, lastModified: res.lastModified };
  }
  checkHttpAuthGuard(w, res.finalUrl, res.body, hasAuth);
  if (w.kind === "rss" || w.kind === "release") {
    const entries = parseFeed(res.body);
    const seen = new Set(w.feedIds);
    const legacy = w.feedIds ? undefined : new Set(w.lastValue.split("\n"));
    const additions: string[] = [];
    const feedIds = entries.map((entry) => {
      const line = feedValue([entry]);
      const key = hashValue(entry.id || entry.link || line);
      if (!seen.has(key) && !legacy?.has(line) && !legacy?.has(`${line} [${entry.id}]`)) additions.push(line);
      seen.add(key);
      return key;
    });
    const value = normalizeValue(feedValue(entries));
    return { value, feedIds, additions,
      tier: "http", etag: res.etag, lastModified: res.lastModified };
  }
  if (w.extract.mode === "css") {
    return { value: normalizeValue(extractCss(res.body, w.extract.selector!)), tier: "http", etag: res.etag, lastModified: res.lastModified };
  }
  if (w.extract.mode === "json") {
    return { value: truncateBytes(extractJson(res.body, w.extract.path!), MAX_VALUE_BYTES), tier: "http", etag: res.etag, lastModified: res.lastModified };
  }
  return { value: normalizeValue(extractText(res.body, res.contentType)), tier: "http", etag: res.etag, lastModified: res.lastModified };
}

export async function fetchWatchValue(w: Watch, opts: WatchCheckOptions = {}): Promise<string> {
  return (await fetchWatchDetailed(w, opts)).value;
}

// ---- checking and state updates ------------------------------------------------------------

function errorOutcome(w: Watch, at: number, message: string, authExpired = false): CheckOutcome {
  const delay = backoffMs(w.everySeconds * 1000, w.consecutiveErrors + 1);
  return {
    name: w.name, kind: w.kind, source: w.source, condition: w.condition, at,
    ok: false, fired: false, changed: false, previous: w.lastValue, next: "", diff: "",
    error: message, authExpired, nextCheckAt: at + delay, backoffMs: delay,
    watchId: w.id, attemptToken: w.attemptToken, configVersion: w.configVersion,
  };
}

export async function checkWatch(w: Watch, opts: WatchCheckOptions = {}): Promise<CheckOutcome> {
  const at = opts.now ?? Date.now();
  let reauthenticated = false;
  const runFetch = async (): Promise<FetchResult> => {
    try {
      return await fetchWatchDetailed(w, opts);
    } catch (e: any) {
      // Automatic re-authentication when session expired and vault credentials + autoReauth are enabled!
      if (e?.authExpired && w.autoReauth && w.auth && opts.reauth && !reauthenticated) {
        reauthenticated = true;
        await opts.reauth(w.auth);
        return await fetchWatchDetailed(w, opts);
      }
      throw e;
    }
  };
  try {
    const res = await runFetch();
    const next = res.value;
    const nextHash = hashValue(next);
    const first = !w.lastHash;
    const changed = !first && !res.unchanged304 && (nextHash !== w.lastHash || !!res.additions?.length);
    const filter = ["contains", "not-contains", "matches"].includes(w.condition.op);
    let fired = changed && (res.additions && filter
      ? res.additions.some((line) => conditionHolds(w.condition, line))
      : shouldFire(w.kind, w.condition, changed, w.lastValue, next));
    let suppressedBy: "confirm" | "cooldown" | undefined;

    // Anti-flapping: --confirm N requires N consecutive ticks meeting the condition.
    if (!first && (w.confirmCount ?? 1) > 1) {
      const condActive = w.condition.op === "changed" ? changed : (changed ? fired : conditionHolds(w.condition, next));
      const streak = condActive ? (w.pendingStreak ?? 0) + 1 : 0;
      if (condActive && streak < (w.confirmCount ?? 1)) {
        fired = false;
        suppressedBy = "confirm";
      } else if (condActive && streak >= (w.confirmCount ?? 1) && (w.pendingStreak ?? 0) < (w.confirmCount ?? 1)) {
        fired = true;
      }
    }

    // Anti-flapping: --cooldown suppresses repeat fires within cooldownSeconds.
    if (fired && w.cooldownSeconds && w.lastFiredAt && (at - w.lastFiredAt) < w.cooldownSeconds * 1000) {
      fired = false;
      suppressedBy = "cooldown";
    }

    return {
      name: w.name, kind: w.kind, source: w.source, condition: w.condition, at,
      ok: true, fired, changed, previous: w.lastValue, next,
      feedIds: res.feedIds,
      diff: !fired ? "" : res.additions ? truncateBytes(res.additions.map(line => `+ ${line}`).join("\n") || "(no new entries)", 4096) : diffValues(w.kind, w.lastValue, next),
      tier: res.tier,
      etag: res.etag,
      lastModified: res.lastModified,
      discoveredApiUrl: res.discoveredApiUrl,
      discoveredApiMethod: res.discoveredApiMethod,
      discoveredApiHeaders: res.discoveredApiHeaders,
      visualBase64: res.visualBase64,
      visualDiffRatio: res.visualDiffRatio,
      reauthenticated,
      suppressedBy,
      fallbackReason: res.fallbackReason,
      apiPromotionMatches: res.apiPromotionMatches,
      apiValidatedAt: res.apiValidatedAt,
      apiDemoted: res.apiDemoted,
      nextCheckAt: at + w.everySeconds * 1000, backoffMs: 0,
      watchId: w.id, attemptToken: w.attemptToken, configVersion: w.configVersion,
    };
  } catch (e: any) {
    const errs = w.consecutiveErrors + 1;
    const delay = Math.min(MAX_BACKOFF_MS, Math.max(backoffMs(w.everySeconds * 1000, errs), e?.retryAfterMs ?? 0));
    return {
      name: w.name, kind: w.kind, source: w.source, condition: w.condition, at,
      ok: false, fired: false, changed: false, previous: w.lastValue, next: "", diff: "",
      error: e?.message ?? String(e),
      authExpired: !!e?.authExpired,
      nextCheckAt: at + delay, backoffMs: delay, retryAfterMs: e?.retryAfterMs,
      watchId: w.id, attemptToken: w.attemptToken, configVersion: w.configVersion,
    };
  }
}

function addEvent(w: Watch, event: WatchEvent) {
  w.events.unshift(capEvent(event));
  if (w.events.length > MAX_EVENTS) w.events.length = MAX_EVENTS;
}

function applyOutcomeInLock(w: Watch, outcome: CheckOutcome): Watch | undefined {
  // Fence stale results: reject if watch was deleted/recreated, reclaimed by another worker, or edited/paused.
  if (outcome.watchId && w.id && w.id !== outcome.watchId) return undefined;
  if (outcome.attemptToken && w.attemptToken !== outcome.attemptToken) return undefined;
  if (outcome.configVersion !== undefined && (w.configVersion ?? 0) !== outcome.configVersion) return undefined;

  if (outcome.ok && outcome.discoveredApiHeaders && Object.keys(outcome.discoveredApiHeaders).length) {
    saveWatchApiHeaders(outcome.name, outcome.discoveredApiHeaders);
  }
  if (outcome.ok && outcome.visualBase64) {
    try {
      mkdirSync(watchCacheDir(), { recursive: true });
      writeFileSync(watchVisualPath(outcome.name), Buffer.from(outcome.visualBase64, "base64"), { mode: 0o600 });
    } catch { /* non-fatal */ }
  }
  w.checkingUntil = undefined;
  w.attemptToken = undefined;
  w.updatedAt = outcome.at;
  w.lastCheckAt = outcome.at;
  if (!outcome.ok) {
    w.consecutiveErrors += 1;
    w.lastError = truncateBytes(outcome.error ?? "check failed", 512);
    w.lastErrorAt = outcome.at;
    w.nextCheckAt = outcome.nextCheckAt;
    w.authExpired = outcome.authExpired || undefined;
    const kind: WatchEventKind = outcome.authExpired ? "auth-expired" : "error";
    addEvent(w, { at: outcome.at, kind, summary: "", error: w.lastError });
    appendWatchHistory(w.name, { at: outcome.at, kind, error: w.lastError });
    return w;
  }
  const first = !w.lastHash;
  w.consecutiveErrors = 0;
  w.lastError = undefined;
  w.lastErrorAt = undefined;
  w.authExpired = undefined;
  w.lastTier = outcome.tier;
  if (outcome.etag !== undefined) w.etag = outcome.etag;
  if (outcome.lastModified !== undefined) w.lastModified = outcome.lastModified;
  if (outcome.apiDemoted) {
    w.discoveredApiUrl = undefined;
    w.discoveredApiMethod = undefined;
    w.apiPromotionMatches = 0;
    w.apiValidatedAt = undefined;
  } else {
    if (outcome.discoveredApiUrl) w.discoveredApiUrl = outcome.discoveredApiUrl;
    if (outcome.discoveredApiMethod) w.discoveredApiMethod = outcome.discoveredApiMethod;
    if (outcome.apiPromotionMatches !== undefined) w.apiPromotionMatches = outcome.apiPromotionMatches;
    if (outcome.apiValidatedAt !== undefined) w.apiValidatedAt = outcome.apiValidatedAt;
  }
  w.lastFallbackReason = outcome.fallbackReason;
  if (outcome.suppressedBy === "confirm") {
    w.pendingStreak = (w.pendingStreak ?? 0) + 1;
  } else if (outcome.fired || !outcome.changed) {
    w.pendingStreak = undefined;
  }
  w.lastValue = truncateBytes(outcome.next, MAX_VALUE_BYTES);
  w.lastHash = hashValue(w.lastValue);
  if (outcome.feedIds) w.feedIds = outcome.feedIds;
  w.nextCheckAt = outcome.nextCheckAt;
  if (outcome.reauthenticated) {
    addEvent(w, { at: outcome.at, kind: "reauth", summary: `auto re-authenticated via vault "${w.auth}"` });
  }
  if (first) {
    addEvent(w, { at: outcome.at, kind: "baseline", summary: "baseline set" });
    appendWatchHistory(w.name, { at: outcome.at, kind: "baseline", value: w.lastValue, tier: outcome.tier });
  } else if (outcome.fired) {
    w.lastFiredAt = outcome.at;
    w.totalFires += 1;
    const summary = truncateBytes(outcome.diff, 4096);
    addEvent(w, { at: outcome.at, kind: "fired", summary });
    appendWatchHistory(w.name, { at: outcome.at, kind: "fired", value: w.lastValue, diff: summary, tier: outcome.tier });
  } else if (outcome.changed) {
    appendWatchHistory(w.name, { at: outcome.at, kind: "sample", value: w.lastValue, tier: outcome.tier });
  }
  for (const err of outcome.hookErrors ?? []) {
    w.lastError = truncateBytes(`hook: ${err}`, 512);
    w.lastErrorAt = outcome.at;
    addEvent(w, { at: outcome.at, kind: "hook-error", summary: "", error: w.lastError });
  }
  return w;
}

/** Persist a batch of check results under one lock using O(1) Map lookup and one atomic write. */
export async function applyOutcomes(outcomes: CheckOutcome[]): Promise<(Watch | undefined)[]> {
  if (!outcomes.length) return [];
  let anyApplied = false;
  return mutateWatchFile((file) => {
    const byName = new Map<string, Watch>();
    for (const w of file.watches) byName.set(w.name, w);
    return outcomes.map((outcome) => {
      const w = byName.get(outcome.name);
      if (!w) return undefined;
      const updated = applyOutcomeInLock(w, outcome);
      if (updated) anyApplied = true;
      return updated ? structuredClone(updated) : undefined;
    });
  }, { skipWrite: () => !anyApplied });
}

/** Persist one check result: validate lease/identity under lock before mutating state, vault, visual cache or history. */
export async function applyOutcome(outcome: CheckOutcome): Promise<Watch | undefined> {
  return (await applyOutcomes([outcome]))[0];
}

export type OutcomeBatcher = {
  submit: (outcome: CheckOutcome) => Promise<Watch | undefined>;
  flush: () => Promise<void>;
};

/** Buffer check outcomes and commit them in batches (maxSize or flushMs); critical events flush immediately. */
export function createOutcomeBatcher(opts: { maxSize?: number; flushMs?: number } = {}): OutcomeBatcher {
  const maxSize = Math.max(1, opts.maxSize ?? 32);
  const flushMs = Math.max(5, opts.flushMs ?? 100);
  type Entry = { outcome: CheckOutcome; resolve: (w: Watch | undefined) => void; reject: (e: unknown) => void };
  let pending: Entry[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inflight: Promise<void> = Promise.resolve();

  const flushNow = (): Promise<void> => {
    if (timer) { clearTimeout(timer); timer = undefined; }
    if (!pending.length) return inflight;
    const batch = pending;
    pending = [];
    inflight = inflight.then(async () => {
      try {
        const res = await applyOutcomes(batch.map((e) => e.outcome));
        batch.forEach((e, i) => e.resolve(res[i]));
      } catch (err) {
        batch.forEach((e) => e.reject(err));
      }
    });
    return inflight;
  };

  return {
    submit(outcome: CheckOutcome): Promise<Watch | undefined> {
      return new Promise((resolve, reject) => {
        pending.push({ outcome, resolve, reject });
        const critical = outcome.fired || outcome.authExpired || !outcome.ok;
        if (critical || pending.length >= maxSize) {
          void flushNow();
        } else if (!timer) {
          timer = setTimeout(() => { void flushNow(); }, flushMs);
        }
      });
    },
    async flush(): Promise<void> {
      while (pending.length) await flushNow();
      await inflight;
    },
  };
}

export async function checkAndApply(w: Watch, opts: WatchCheckOptions = {}, batch?: OutcomeBatcher): Promise<CheckOutcome> {
  const heartbeat = w.attemptToken && setInterval(() => {
    void mutateWatchFile(file => {
      const current = file.watches.find(x => x.id === w.id && x.attemptToken === w.attemptToken);
      if (!current) return false;
      current.checkingUntil = current.nextCheckAt = Date.now() + WATCH_LEASE_MS;
      return true;
    }, { skipWrite: renewed => !renewed }).catch(() => { /* final commit still checks ownership */ });
  }, WATCH_LEASE_MS / 3);
  const outcome = await checkWatch(w, opts).finally(() => { if (heartbeat) clearInterval(heartbeat); });
  const applied = await (batch ? batch.submit(outcome) : applyOutcome(outcome));
  if (!applied) {
    outcome.stale = true;
    return outcome;
  }
  let hookErrors: string[] | undefined;
  if (outcome.fired) {
    hookErrors = await runHooks(w, outcome);
  } else if (outcome.authExpired && !w.authExpired && w.notify) {
    // Notify once on transition into auth-expired so user knows to refresh 2FA/SSO session!
    try { await runNotify(w, outcome, w.notifyUrl ?? notifyUrl(), "auth-expired"); }
    catch (e: any) { hookErrors = [`notify: ${e?.message ?? e}`]; }
  }
  if (hookErrors?.length) {
    outcome.hookErrors = hookErrors;
    await mutateWatchFile((file) => {
      const cur = file.watches.find(x => x.name === w.name && x.id === w.id && x.configVersion === w.configVersion && x.lastCheckAt === outcome.at);
      if (!cur) return undefined;
      for (const err of hookErrors!) {
        cur.lastError = truncateBytes(`hook: ${err}`, 512);
        cur.lastErrorAt = outcome.at;
        addEvent(cur, { at: outcome.at, kind: "hook-error", summary: "", error: cur.lastError });
      }
      return cur;
    }).catch(() => {});
  }
  return outcome;
}

const isDue = (w: Watch, now: number) => w.enabled && !(w.checkingUntil && w.checkingUntil > now) && w.nextCheckAt <= now;

export async function claimDueWatches(now = Date.now(), limit = 4): Promise<Watch[]> {
  if (!peekWatchFile().watches.some((w) => isDue(w, now))) return [];
  return mutateWatchFile((file) => {
    const claimed: Watch[] = [];
    for (const w of file.watches) {
      if (!isDue(w, now)) continue;
      w.id ??= randomUUID();
      w.checkingUntil = now + WATCH_LEASE_MS;
      w.nextCheckAt = now + WATCH_LEASE_MS;
      w.attemptToken = randomUUID();
      w.updatedAt = now;
      claimed.push(structuredClone(w));
      if (claimed.length >= limit) break;
    }
    return claimed;
  }, { skipWrite: (claimed) => !claimed.length });
}

export async function claimWatches(names: string[], now = Date.now(), enabledOnly = false): Promise<{ claimed: Watch[]; skipped: string[]; missing: string[] }> {
  return mutateWatchFile((file) => {
    const wanted = new Set(names);
    const claimed: Watch[] = [];
    const skipped: string[] = [];
    const found = new Set<string>();
    for (const w of file.watches) {
      if (!wanted.has(w.name)) continue;
      found.add(w.name);
      if ((enabledOnly && !w.enabled) || (w.checkingUntil && w.checkingUntil > now)) { skipped.push(w.name); continue; }
      w.id ??= randomUUID();
      w.checkingUntil = now + WATCH_LEASE_MS;
      w.nextCheckAt = now + WATCH_LEASE_MS;
      w.attemptToken = randomUUID();
      w.updatedAt = now;
      claimed.push(structuredClone(w));
    }
    return { claimed, skipped, missing: names.filter((n) => !found.has(n)) };
  }, { skipWrite: result => !result.claimed.length });
}

// Claims are bounded to one worker wave. Wait for every write, even if a sibling fails.
async function checkClaimed(watches: Watch[], opts: WatchCheckOptions): Promise<CheckOutcome[]> {
  const batch = createOutcomeBatcher({ maxSize: watches.length, flushMs: 25 });
  const results = await Promise.allSettled(watches.map(w => checkAndApply(w, opts, batch)));
  await batch.flush();
  return results.map(result => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

export type CheckManyResult = { checked: number; fired: CheckOutcome[]; errors: CheckOutcome[]; skipped: string[] };

/** Manually check one watcher or all enabled watchers, claiming just-in-time per worker. */
export async function checkWatches(target: string, opts: WatchCheckOptions = {}): Promise<CheckManyResult> {
  const { file } = readWatchFile();
  const selected = target === "all" ? file.watches.filter((w) => w.enabled) : file.watches.filter((w) => w.name === target);
  if (!selected.length) throw new Error(target === "all" ? "no watchers" : `no watcher named ${target}`);

  const skipped: string[] = [];
  const outcomes: CheckOutcome[] = [];
  for (let i = 0; i < selected.length; i += 4) {
    const names = selected.slice(i, i + 4).map(w => w.name);
    const claim = await claimWatches(names, opts.now ?? Date.now(), target === "all");
    if (target !== "all" && claim.skipped.length)
      throw new Error(`watch ${target} is already being checked; try again in a moment`);
    skipped.push(...claim.skipped, ...claim.missing);
    outcomes.push(...await checkClaimed(claim.claimed, opts));
  }
  return {
    checked: outcomes.length,
    fired: outcomes.filter((o) => o.fired && !o.stale),
    errors: outcomes.filter((o) => !o.ok && !o.stale),
    skipped,
  };
}

// ---- adding, testing, editing, pausing, resuming and removing ------------------------------

export type AddWatchOptions = {
  source: string;
  kind?: WatchKind;
  extract?: string;
  condition?: string;
  every: string;
  name?: string;
  render?: boolean;
  blockResources?: boolean;
  waitFor?: string;
  script?: string;
  auth?: string;
  stateFile?: string;
  profile?: string;
  headers?: Record<string, string>;
  authCheck?: AuthCheck;
  autoReauth?: boolean;
  confirmCount?: number;
  cooldown?: string;
  threshold?: number;
  exec?: string;
  notify?: boolean;
  notifyUrl?: string;
  notifyFormat?: NotifyFormat;
  cwd?: string;
};

function buildWatchDraft(opts: AddWatchOptions): Watch {
  const everySeconds = Math.round(parseDuration(opts.every) / 1000);
  const kind = opts.kind ?? inferKind(opts.source);
  const repo = kind === "release" ? normalizeRepo(opts.source) : undefined;
  const source = repo ? releasesFeedUrl(repo) : normalizeHttpUrl(opts.source);
  const extract = parseExtract(opts.extract, kind, opts.threshold);
  const condition = parseCondition(opts.condition ?? "changed");
  if (kind !== "page" && opts.render) throw new Error("--render only applies to --kind page");
  if (opts.auth && !hasVaultEntry(opts.auth)) throw new Error(`no auth profile named "${opts.auth}" — create one with \`mb auth capture ${opts.auth} <url>\` or \`mb auth save\``);
  if (opts.stateFile && !existsSync(resolvePath(opts.cwd || process.cwd(), opts.stateFile))) {
    throw new Error(`state file not found: ${opts.stateFile}`);
  }
  if (opts.script && !existsSync(resolvePath(opts.cwd || process.cwd(), opts.script))) {
    throw new Error(`script file not found: ${opts.script}`);
  }
  if (opts.exec !== undefined) {
    const argv = splitCommand(opts.exec);
    if (!argv.length) throw new Error("--exec command is empty");
  }
  const hasNotifyTarget = !!opts.notifyUrl || !!notifyUrl();
  if (opts.notify && !hasNotifyTarget) throw new Error("--notify needs MONAD_WATCH_NOTIFY_URL, watchNotifyUrl in config, or --notify <url|os>");
  const requested = opts.name?.trim();
  if (requested) validateName(requested);
  const cooldownSeconds = opts.cooldown ? Math.round(parseDuration(opts.cooldown) / 1000) : undefined;
  const confirmCount = opts.confirmCount && opts.confirmCount > 1 ? Math.round(opts.confirmCount) : undefined;
  const now = Date.now();
  const baseName = requested || deriveName(kind, source, extract);
  return {
    name: baseName, kind, source, repo, extract, condition, everySeconds,
    render: !!opts.render,
    blockResources: opts.blockResources === false ? false : undefined,
    waitFor: opts.waitFor?.trim() || undefined,
    script: opts.script?.trim() || undefined,
    auth: opts.auth?.trim() || undefined,
    stateFile: opts.stateFile?.trim() || undefined,
    profile: opts.profile?.trim() || undefined,
    headers: opts.headers && Object.keys(opts.headers).length ? opts.headers : undefined,
    authCheck: opts.authCheck,
    autoReauth: !!opts.autoReauth || undefined,
    confirmCount,
    cooldownSeconds,
    exec: opts.exec?.trim() || undefined,
    notify: !!opts.notify || !!opts.notifyUrl,
    notifyUrl: opts.notifyUrl?.trim() || undefined,
    notifyFormat: opts.notifyFormat,
    cwd: opts.cwd || process.cwd(), enabled: true, createdAt: now, updatedAt: now,
    nextCheckAt: now + WATCH_LEASE_MS, checkingUntil: now + WATCH_LEASE_MS,
    id: randomUUID(), attemptToken: randomUUID(), configVersion: 1,
    lastValue: "", lastHash: "", consecutiveErrors: 0, totalFires: 0, events: [],
  };
}

/** Dry-run a watch configuration without modifying watches.json. */
export async function testWatch(opts: Omit<AddWatchOptions, "every"> & { every?: string }, checkOpts: WatchCheckOptions = {}): Promise<{ watch: Watch; outcome: CheckOutcome; ms: number }> {
  const w = buildWatchDraft({ ...opts, every: opts.every ?? "5m" });
  const t0 = Date.now();
  const outcome = await checkWatch(w, checkOpts);
  return { watch: w, outcome, ms: Date.now() - t0 };
}

export async function addWatch(opts: AddWatchOptions, checkOpts: WatchCheckOptions = {}): Promise<{ watch: Watch; outcome: CheckOutcome }> {
  const requested = opts.name?.trim();
  const w = buildWatchDraft(opts);
  const baseName = w.name;
  const stored = await mutateWatchFile((file) => {
    let name = baseName;
    if (file.watches.some((x) => x.name === name)) {
      if (requested) throw new Error(`a watcher named "${name}" already exists`);
      let n = 2;
      while (file.watches.some((x) => x.name === `${baseName}-${n}`)) n++;
      name = `${baseName}-${n}`;
    }
    w.name = name;
    file.watches.push(w);
    return structuredClone(w);
  });
  let outcome: CheckOutcome;
  try {
    outcome = await checkAndApply(stored, checkOpts);
  } catch (e: any) {
    outcome = errorOutcome(stored, Date.now(), e?.message ?? String(e), !!e?.authExpired);
    await applyOutcome(outcome).catch(() => {});
  }
  const updated = readWatchFile().file.watches.find((x) => x.name === stored.name) ?? stored;
  return { watch: updated, outcome };
}

export async function pauseWatch(name: string): Promise<Watch> {
  return mutateWatchFile((file) => {
    const w = file.watches.find((x) => x.name === name);
    if (!w) throw new Error(`no watcher named ${name}`);
    w.enabled = false;
    w.configVersion = (w.configVersion ?? 0) + 1;
    w.attemptToken = undefined;
    w.checkingUntil = undefined;
    w.updatedAt = Date.now();
    return structuredClone(w);
  });
}

export async function resumeWatch(name: string): Promise<Watch> {
  return mutateWatchFile((file) => {
    const w = file.watches.find((x) => x.name === name);
    if (!w) throw new Error(`no watcher named ${name}`);
    w.enabled = true;
    w.nextCheckAt = Date.now();
    w.updatedAt = Date.now();
    return structuredClone(w);
  });
}

export type EditWatchPatch = Partial<Pick<AddWatchOptions,
  "every" | "condition" | "extract" | "render" | "blockResources" | "waitFor" | "script" | "auth" | "stateFile" |
  "profile" | "headers" | "authCheck" | "autoReauth" | "confirmCount" | "cooldown" | "threshold" |
  "exec" | "notify" | "notifyUrl" | "notifyFormat"
>>;

export async function editWatch(name: string, patch: EditWatchPatch): Promise<Watch> {
  return mutateWatchFile((file) => {
    const w = file.watches.find((x) => x.name === name);
    if (!w) throw new Error(`no watcher named ${name}`);
    if (patch.every !== undefined) w.everySeconds = Math.round(parseDuration(patch.every) / 1000);
    if (patch.condition !== undefined) w.condition = parseCondition(patch.condition);
    if (patch.extract !== undefined) w.extract = parseExtract(patch.extract, w.kind, patch.threshold);
    else if (patch.threshold !== undefined && w.extract.mode === "visual") w.extract.threshold = patch.threshold;
    if (patch.render !== undefined) w.render = patch.render;
    if (patch.blockResources !== undefined) w.blockResources = patch.blockResources === false ? false : undefined;
    if (patch.waitFor !== undefined) w.waitFor = patch.waitFor || undefined;
    if (patch.script !== undefined) w.script = patch.script || undefined;
    if (patch.auth !== undefined) {
      if (patch.auth && !hasVaultEntry(patch.auth)) throw new Error(`no auth profile named "${patch.auth}"`);
      w.auth = patch.auth || undefined;
    }
    if (patch.stateFile !== undefined) w.stateFile = patch.stateFile || undefined;
    if (patch.profile !== undefined) w.profile = patch.profile || undefined;
    if (patch.headers !== undefined) w.headers = Object.keys(patch.headers).length ? patch.headers : undefined;
    if (patch.authCheck !== undefined) w.authCheck = patch.authCheck;
    if (patch.autoReauth !== undefined) w.autoReauth = patch.autoReauth || undefined;
    if (patch.confirmCount !== undefined) w.confirmCount = patch.confirmCount > 1 ? Math.round(patch.confirmCount) : undefined;
    if (patch.cooldown !== undefined) w.cooldownSeconds = patch.cooldown ? Math.round(parseDuration(patch.cooldown) / 1000) : undefined;
    if (patch.exec !== undefined) {
      if (patch.exec) { const a = splitCommand(patch.exec); if (!a.length) throw new Error("--exec command is empty"); }
      w.exec = patch.exec || undefined;
    }
    if (patch.notify !== undefined) w.notify = patch.notify;
    if (patch.notifyUrl !== undefined) { w.notifyUrl = patch.notifyUrl || undefined; if (w.notifyUrl) w.notify = true; }
    if (patch.notifyFormat !== undefined) w.notifyFormat = patch.notifyFormat;
    if ((["extract", "auth", "profile", "stateFile", "headers", "script", "render", "waitFor",
          "blockResources", "authCheck", "autoReauth"] as const).some(key => patch[key] !== undefined)) {
      rmSync(watchApiAuthPath(name), { force: true });
      w.discoveredApiUrl = undefined;
      w.discoveredApiMethod = undefined;
      w.apiPromotionMatches = 0;
      w.apiValidatedAt = undefined;
      w.etag = undefined;
      w.lastModified = undefined;
    }
    w.configVersion = (w.configVersion ?? 0) + 1;
    w.attemptToken = undefined;
    w.checkingUntil = undefined;
    w.updatedAt = Date.now();
    w.nextCheckAt = Date.now();
    return structuredClone(w);
  });
}

export async function removeWatch(name: string): Promise<Watch> {
  const removed = await mutateWatchFile((file) => {
    const at = file.watches.findIndex((w) => w.name === name);
    if (at < 0) throw new Error(`no watcher named ${name}`);
    return file.watches.splice(at, 1)[0];
  });
  try { rmSync(watchLogPath(name), { force: true }); } catch { /* ignore */ }
  try { rmSync(watchVisualPath(name), { force: true }); } catch { /* ignore */ }
  try { rmSync(watchApiAuthPath(name), { force: true }); } catch { /* ignore */ }
  return removed;
}

export type LogsResult = { events: { name: string; event: WatchEvent }[]; warning?: string };

export function readLogs(name?: string): LogsResult {
  const { file, warning } = readWatchFile();
  const watches = name ? file.watches.filter((w) => w.name === name) : file.watches;
  if (name && !watches.length) throw new Error(`no watcher named ${name}`);
  const events = watches.flatMap((w) => w.events.map((event) => ({ name: w.name, event })))
    .sort((a, b) => b.event.at - a.event.at);
  return { events, warning };
}

// ---- hooks ---------------------------------------------------------------------------------

export function notifyUrl(): string | undefined {
  return process.env.MONAD_WATCH_NOTIFY_URL?.trim() || undefined;
}

/** Split a command line into argv without a shell. Quotes group; backslashes stay literal. */
export function splitCommand(command: string): string[] {
  const out: string[] = [];
  let cur = "", quote = "";
  const s = command.trim();
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && (s[i + 1] === '"' || s[i + 1] === "\\")) { cur += s[++i]; continue; }
      if (ch === quote) { quote = ""; continue; }
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ""; }
      continue;
    }
    cur += ch;
  }
  if (quote) throw new Error("unterminated quote in --exec command");
  if (cur) out.push(cur);
  return out;
}

export async function runExec(command: string, cwd: string, timeoutMs = 30_000, outcome?: CheckOutcome): Promise<void> {
  const argv = splitCommand(command);
  if (!argv.length) throw new Error("exec command is empty");
  const env: NodeJS.ProcessEnv = { ...process.env };
  let stdinJson = "";
  if (outcome) {
    env.MB_WATCH_NAME = outcome.name;
    env.MB_WATCH_SOURCE = outcome.source;
    env.MB_WATCH_KIND = outcome.kind;
    env.MB_WATCH_CONDITION = describeCondition(outcome.condition);
    env.MB_WATCH_PREV = truncateBytes(outcome.previous, 4096);
    env.MB_WATCH_NEXT = truncateBytes(outcome.next, 4096);
    env.MB_WATCH_DIFF = truncateBytes(outcome.diff, 4096);
    env.MB_WATCH_AT = iso(outcome.at);
    env.MB_WATCH_EVENT = outcome.authExpired ? "auth-expired" : "fired";
    stdinJson = JSON.stringify(publicOutcome(outcome)) + "\n";
  }
  const useGroup = process.platform !== "win32";
  const graceMs = Math.min(1500, Math.max(150, Math.floor(timeoutMs / 4)));

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const child = spawn(argv[0], argv.slice(1), {
      cwd, env, shell: false, windowsHide: true, detached: useGroup,
      stdio: ["pipe", "ignore", "ignore"],
    });

    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) { clearTimeout(killTimer); killTimer = undefined; }
      try { child.stdin?.destroy(); } catch { /* ignore */ }
    };
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve();
    };
    const signalOwned = (sig: NodeJS.Signals) => {
      if (!child.pid) return;
      if (useGroup) {
        try { process.kill(-child.pid, sig); return; } catch { /* fall through */ }
      }
      try { child.kill(sig); } catch { /* ignore */ }
    };

    if (child.stdin) {
      child.stdin.on("error", () => {});
      if (stdinJson) child.stdin.write(stdinJson);
      child.stdin.end();
    }

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      signalOwned("SIGTERM");
      killTimer = setTimeout(() => {
        signalOwned("SIGKILL");
        finish(new Error(`exec timed out after ${timeoutMs} ms`));
      }, graceMs);
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    child.once("error", (e) => finish(e instanceof Error ? e : new Error(String(e))));
    child.once("exit", (code, signal) => {
      // The leader may exit on TERM while descendants still need the group KILL.
      if (timedOut) return;
      if (code === 0) finish();
      else finish(new Error(`exec exited ${code ?? signal}: [redacted]`));
    });
  });
}

export async function runNotify(
  w: Watch,
  outcome: CheckOutcome,
  url = w.notifyUrl ?? notifyUrl(),
  event: "fired" | "auth-expired" = "fired",
): Promise<void> {
  if (!url) throw new Error("notify URL is not configured (MONAD_WATCH_NOTIFY_URL)");
  await dispatchNotification(url, {
    event,
    name: w.name,
    source: w.source,
    condition: describeCondition(w.condition),
    at: iso(outcome.at),
    diff: outcome.diff,
    previous: outcome.previous,
    next: outcome.next,
    error: outcome.error,
  }, w.notifyFormat ?? "auto");
}

export async function runHooks(w: Watch, outcome: CheckOutcome): Promise<string[]> {
  const errors: string[] = [];
  if (w.exec) {
    try { await runExec(w.exec, w.cwd, 30_000, outcome); }
    catch (e: any) { errors.push(`exec: ${e?.message ?? e}`); }
  }
  if (w.notify) {
    try { await runNotify(w, outcome); }
    catch (e: any) { errors.push(`notify: ${e?.message ?? e}`); }
  }
  return errors;
}

// ---- centralized scheduler and foreground loop ---------------------------------------------

/**
 * Take or renew the scheduler lease. A foreground `mb watch run` takes it over from a background
 * daemon so its --browser-idle/--low-memory settings apply; daemons never take it from a live one.
 */
export function acquireSchedulerLease(token: string, ttlMs = 15_000, foreground = false): boolean {
  const lock = watchSchedulerLockFile();
  mkdirSync(dirname(lock), { recursive: true });
  const now = Date.now();
  const body = JSON.stringify({ pid: process.pid, token, until: now + ttlMs, ...(foreground ? { foreground: true } : {}) });
  try {
    const fd = openSync(lock, "wx", 0o600);
    writeFileSync(fd, body);
    closeSync(fd);
    return true;
  } catch (e: any) {
    if (e?.code !== "EEXIST") return false;
    try {
      const cur = JSON.parse(readFileSync(lock, "utf8"));
      if (cur?.token === token || (foreground && !cur?.foreground)) {
        writeFileSync(lock, body, { mode: 0o600 });
        return true;
      }
      if (typeof cur?.pid === "number" && pidAlive(cur.pid) && typeof cur?.until === "number" && now < cur.until) {
        return false; // another live process owns the scheduler right now
      }
    } catch { /* corrupt lock */ }
    try { rmSync(lock, { force: true }); } catch { /* ignore */ }
    try {
      const fd = openSync(lock, "wx", 0o600);
      writeFileSync(fd, body);
      closeSync(fd);
      return true;
    } catch { return false; }
  }
}

function schedulerLeaseHolder(): number | undefined {
  try {
    const pid = JSON.parse(readFileSync(watchSchedulerLockFile(), "utf8"))?.pid;
    return typeof pid === "number" ? pid : undefined;
  } catch { return undefined; }
}

export function releaseSchedulerLease(token: string) {
  const lock = watchSchedulerLockFile();
  try {
    const cur = JSON.parse(readFileSync(lock, "utf8"));
    if (cur?.token === token) rmSync(lock, { force: true });
  } catch { /* ignore */ }
}

export type SchedulerOptions = {
  render?: RenderFn;
  renderContext?: RenderContextFn;
  compareImages?: CompareImagesFn;
  reauth?: ReauthFn;
  onTick?: (active: boolean) => void;
  onIdleRenderDone?: () => void;
  log?: (message: string) => void;
};

/** Start the centralized daemon-side watch timer. Only one daemon holds the scheduler lease at a time. */
export function startWatchScheduler(opts: SchedulerOptions = {}) {
  let stopped = false, running = false;
  const token = `sched-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const log = opts.log ?? (() => {});
  const tick = async () => {
    if (stopped || running) return;
    running = true;
    try {
      const active = hasEnabledWatches();
      opts.onTick?.(active);
      if (!active) return;
      if (!acquireSchedulerLease(token)) return;
      const due = await claimDueWatches();
      if (!due.length) return;
      try { await checkClaimed(due, opts); }
      finally {
        if (due.some(w => needsBrowserRender(w) || w.extract.mode === "network")) opts.onIdleRenderDone?.();
      }
    } catch (e: any) {
      log(`scheduler: ${e?.message ?? e}`);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => { void tick(); }, WATCH_TICK_MS);
  timer.unref?.();
  void tick();
  return {
    stop() { stopped = true; clearInterval(timer); releaseSchedulerLease(token); },
    tick,
  };
}

export type ForegroundOptions = {
  json?: boolean;
  render?: RenderFn;
  renderContext?: RenderContextFn;
  compareImages?: CompareImagesFn;
  reauth?: ReauthFn;
  signal?: AbortSignal;
  pollMs?: number;
  format?: (o: CheckOutcome) => string;
  formatError?: (o: CheckOutcome) => string;
  formatStatus?: (s: string) => string;
  isRoot?: () => boolean;
};

export const ROOT_WATCH_WARNING =
  "warning: running `mb watch run` as root is discouraged; use a dedicated non-root user (e.g. `monad` via `sudo mb watch install-service`)";

export function isRunningAsRoot(): boolean {
  return process.getuid?.() === 0;
}

/** Foreground loop for CI/systemd. Prints only fired events (JSONL with --json). */
export async function runWatchForeground(opts: ForegroundOptions = {}): Promise<number> {
  const ac = new AbortController();
  const onSignal = () => ac.abort();
  opts.signal?.addEventListener("abort", onSignal, { once: true });
  if (opts.signal?.aborted) ac.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  if (process.platform === "win32") process.once("SIGBREAK", onSignal);
  const wait = (ms: number) => new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    const onAbort = () => done();
    ac.signal.addEventListener("abort", onAbort, { once: true });
    function done() {
      clearTimeout(timer);
      ac.signal.removeEventListener("abort", onAbort);
      resolve();
    }
  });
  const stderr = (s: string) => process.stderr.write(s.endsWith("\n") ? s : s + "\n");
  const stdout = (s: string) => process.stdout.write(s.endsWith("\n") ? s : s + "\n");
  const say = (s: string) => stderr(opts.formatStatus ? opts.formatStatus(s) : s);
  const leaseToken = `fg-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  let ownsLease = false;
  // Keep the lease alive while a slow check (render, reauth) is still running.
  const leaseRenewal = setInterval(() => { if (ownsLease) acquireSchedulerLease(leaseToken, FOREGROUND_LEASE_MS, true); }, FOREGROUND_LEASE_MS / 4);
  leaseRenewal.unref();
  const show = (o: CheckOutcome) => {
    if (o.stale) return;
    if (o.fired) {
      if (opts.json) stdout(JSON.stringify(publicOutcome(o)));
      else stdout(opts.format ? opts.format(o) : formatFire(o));
    } else if (!o.ok) {
      if (opts.json) stdout(JSON.stringify(publicOutcome(o)));
      else stderr(opts.formatError ? opts.formatError(o) : formatCheckError(o));
    }
  };
  try {
    if (opts.isRoot ? opts.isRoot() : isRunningAsRoot()) say(ROOT_WATCH_WARNING);
    const { file, warning } = readWatchFile();
    if (warning) say(`warning: ${warning}`);
    const active = file.watches.filter((w) => w.enabled).length;
    if (!active) { say("no watchers"); return 0; }
    say(`watching ${active} watcher(s) — Ctrl-C to stop`);
    let waitingOn: number | undefined;
    while (!ac.signal.aborted) {
      if (!hasEnabledWatches()) { say("no watchers left; stopping"); break; }
      ownsLease = acquireSchedulerLease(leaseToken, FOREGROUND_LEASE_MS, true);
      if (!ownsLease) {
        const holder = schedulerLeaseHolder();
        if (holder !== waitingOn) { say(`another \`mb watch run\` (pid ${holder ?? "?"}) owns the watch scheduler; waiting`); waitingOn = holder; }
        await wait(opts.pollMs ?? 1000);
        continue;
      }
      waitingOn = undefined;
      let due: Watch[] = [];
      try { due = await claimDueWatches(); }
      catch (e: any) { say(`watch: ${e?.message ?? e}`); }
      try { for (const outcome of await checkClaimed(due, opts)) show(outcome); }
      catch (e: any) { say(`watch: ${e?.message ?? e}`); }
      if (!ac.signal.aborted) await wait(opts.pollMs ?? 1000);
    }
    return 0;
  } finally {
    clearInterval(leaseRenewal);
    releaseSchedulerLease(leaseToken);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    if (process.platform === "win32") process.off("SIGBREAK", onSignal);
    opts.signal?.removeEventListener("abort", onSignal);
  }
}

// ---- output --------------------------------------------------------------------------------

function valueBlock(label: string, value: string): string {
  const v = truncateBytes(value, 2000);
  if (!v) return `${label}: (empty)`;
  if (!v.includes("\n")) return `${label}: ${v}`;
  return `${label}:\n${v.split("\n").map((l) => `  ${l}`).join("\n")}`;
}

export function formatFire(o: CheckOutcome): string {
  const lines = [`[${iso(o.at)}] ${o.name} fired (${describeCondition(o.condition)})`, `source: ${o.source}`];
  if (o.diff) lines.push(o.diff);
  lines.push(valueBlock("previous", o.previous), valueBlock("next", o.next));
  return lines.join("\n");
}

export function formatCheckError(o: CheckOutcome): string {
  const tag = o.authExpired ? "auth-expired" : "error";
  return `[${iso(o.at)}] ${o.name} ${tag}: ${o.error ?? "check failed"} (next check ${iso(o.nextCheckAt)})`;
}

export function publicOutcome(o: CheckOutcome) {
  return {
    type: o.ok ? (o.fired ? "fired" : "unchanged") : (o.authExpired ? "auth-expired" : "error"),
    name: o.name, kind: o.kind, source: o.source, condition: describeCondition(o.condition),
    at: iso(o.at), fired: o.fired, changed: o.changed, diff: o.diff,
    previous: o.previous, next: o.next, error: o.error ?? null,
    authExpired: !!o.authExpired, tier: o.tier ?? null,
    fallbackReason: o.fallbackReason ?? null,
    nextCheckAt: iso(o.nextCheckAt),
  };
}

export function publicWatch(w: Watch) {
  return {
    name: w.name, kind: w.kind, source: w.source, repo: w.repo ?? null,
    extract: w.extract, condition: w.condition, everySeconds: w.everySeconds,
    every: formatDuration(w.everySeconds * 1000), render: w.render,
    blockResources: w.blockResources !== false,
    waitFor: w.waitFor ?? null, auth: w.auth ?? null, stateFile: w.stateFile ?? null,
    profile: w.profile ?? null, autoReauth: !!w.autoReauth,
    confirmCount: w.confirmCount ?? 1, cooldownSeconds: w.cooldownSeconds ?? 0,
    exec: !!w.exec, notify: w.notify, notifyFormat: w.notifyFormat ?? "auto", enabled: w.enabled,
    lastTier: w.lastTier ?? null, authExpired: !!w.authExpired,
    discoveredApiUrl: w.discoveredApiUrl ?? null,
    apiPromotionMatches: w.apiPromotionMatches ?? 0,
    lastFallbackReason: w.lastFallbackReason ?? null,
    createdAt: iso(w.createdAt), updatedAt: iso(w.updatedAt),
    lastCheckAt: w.lastCheckAt ? iso(w.lastCheckAt) : null,
    nextCheckAt: iso(w.nextCheckAt),
    lastError: w.lastError ?? null, lastErrorAt: w.lastErrorAt ? iso(w.lastErrorAt) : null,
    consecutiveErrors: w.consecutiveErrors,
    lastFiredAt: w.lastFiredAt ? iso(w.lastFiredAt) : null,
    totalFires: w.totalFires, lastValue: w.lastValue,
  };
}

export function publicEvent(name: string, event: WatchEvent) {
  return { name, at: iso(event.at), kind: event.kind, summary: event.summary, error: event.error ?? null };
}

// ---- portable export / import (secret-free) ------------------------------------------------

export type ExportedWatch = {
  name: string;
  kind: WatchKind;
  source: string;
  repo?: string;
  extract: Extract;
  condition: Condition;
  everySeconds: number;
  render: boolean;
  blockResources?: boolean;
  waitFor?: string;
  script?: string;
  auth?: string;
  stateFile?: string;
  profile?: string;
  authCheck?: AuthCheck;
  autoReauth?: boolean;
  confirmCount?: number;
  cooldownSeconds?: number;
  exec?: string;
  notify: boolean;
  notifyUrl?: string;
  notifyFormat?: NotifyFormat;
  enabled: boolean;
};

export type WatchExportBundle = {
  version: 1;
  exportedAt: string;
  omittedSecrets: string[];
  watches: ExportedWatch[];
};

export type ImportWatchesResult = {
  imported: string[];
  overwritten: string[];
  skipped: string[];
};

/**
 * Export watcher definitions as portable JSON without plaintext headers, vault keys,
 * cached API auth tokens, or ephemeral runtime state.
 */
export function exportWatches(names?: string[]): WatchExportBundle {
  const { file } = readWatchFile();
  const filter = names?.length ? new Set(names) : undefined;
  const selected = filter ? file.watches.filter((w) => filter.has(w.name)) : file.watches;
  if (filter) {
    for (const name of filter) {
      if (!selected.some((w) => w.name === name)) throw new Error(`no watcher named ${name}`);
    }
  }
  const omitted = new Set<string>();
  const watches: ExportedWatch[] = selected.map((w) => {
    if (w.headers && Object.keys(w.headers).length) omitted.add(`${w.name}:headers`);
    const item: ExportedWatch = {
      name: w.name,
      kind: w.kind,
      source: w.source,
      extract: w.extract,
      condition: w.condition,
      everySeconds: w.everySeconds,
      render: w.render,
      notify: w.notify,
      enabled: w.enabled,
    };
    if (w.repo !== undefined) item.repo = w.repo;
    if (w.blockResources !== undefined) item.blockResources = w.blockResources;
    if (w.waitFor !== undefined) item.waitFor = w.waitFor;
    if (w.script !== undefined) item.script = w.script;
    if (w.auth !== undefined) item.auth = w.auth;
    if (w.stateFile !== undefined) item.stateFile = w.stateFile;
    if (w.profile !== undefined) item.profile = w.profile;
    if (w.authCheck !== undefined) item.authCheck = w.authCheck;
    if (w.autoReauth !== undefined) item.autoReauth = w.autoReauth;
    if (w.confirmCount !== undefined) item.confirmCount = w.confirmCount;
    if (w.cooldownSeconds !== undefined) item.cooldownSeconds = w.cooldownSeconds;
    if (w.exec !== undefined) item.exec = w.exec;
    if (w.notifyUrl !== undefined) item.notifyUrl = w.notifyUrl;
    if (w.notifyFormat !== undefined) item.notifyFormat = w.notifyFormat;
    return item;
  });
  return {
    version: 1,
    exportedAt: iso(Date.now()),
    omittedSecrets: [...omitted],
    watches,
  };
}

function validateImportedWatch(raw: unknown, idx: number): ExportedWatch {
  if (!raw || typeof raw !== "object") throw new Error(`invalid watch entry at index ${idx}`);
  const w = raw as Record<string, unknown>;
  if (typeof w.name !== "string" || !w.name.trim()) throw new Error(`watch at index ${idx} is missing a valid name`);
  if (w.kind !== "page" && w.kind !== "rss" && w.kind !== "release") {
    throw new Error(`watch "${w.name}" has invalid kind: ${String(w.kind)}`);
  }
  if (typeof w.source !== "string" || !w.source.trim()) throw new Error(`watch "${w.name}" is missing source`);
  if (!w.extract || typeof w.extract !== "object" || typeof (w.extract as Record<string, unknown>).mode !== "string") {
    throw new Error(`watch "${w.name}" is missing valid extract spec`);
  }
  if (!w.condition || typeof w.condition !== "object" || typeof (w.condition as Record<string, unknown>).op !== "string") {
    throw new Error(`watch "${w.name}" is missing valid condition`);
  }
  if (typeof w.everySeconds !== "number" || !Number.isFinite(w.everySeconds) || w.everySeconds <= 0) {
    throw new Error(`watch "${w.name}" has invalid everySeconds`);
  }
  return w as unknown as ExportedWatch;
}

/** Import watcher definitions from an exported bundle into `watches.json`. */
export async function importWatches(
  bundle: unknown,
  opts: { overwrite?: boolean; cwd?: string } = {},
): Promise<ImportWatchesResult> {
  if (!bundle || typeof bundle !== "object") throw new Error("invalid watch export bundle (expected JSON object)");
  const b = bundle as Record<string, unknown>;
  if (b.version !== 1 || !Array.isArray(b.watches)) {
    throw new Error("unsupported watch export bundle (expected { version: 1, watches: [...] })");
  }
  const parsed = b.watches.map((entry, idx) => validateImportedWatch(entry, idx));
  const now = Date.now();
  const cwd = opts.cwd ?? process.cwd();
  const imported: string[] = [];
  const overwritten: string[] = [];
  const skipped: string[] = [];

  await mutateWatchFile((file) => {
    for (const item of parsed) {
      const existingIdx = file.watches.findIndex((x) => x.name === item.name);
      if (existingIdx >= 0 && !opts.overwrite) {
        skipped.push(item.name);
        continue;
      }
      const nextWatch: Watch = {
        id: randomUUID(),
        name: item.name,
        kind: item.kind,
        source: item.source,
        ...(item.repo !== undefined ? { repo: item.repo } : {}),
        extract: item.extract,
        condition: item.condition,
        everySeconds: item.everySeconds,
        render: !!item.render,
        ...(item.blockResources !== undefined ? { blockResources: item.blockResources } : {}),
        ...(item.waitFor !== undefined ? { waitFor: item.waitFor } : {}),
        ...(item.script !== undefined ? { script: item.script } : {}),
        ...(item.auth !== undefined ? { auth: item.auth } : {}),
        ...(item.stateFile !== undefined ? { stateFile: item.stateFile } : {}),
        ...(item.profile !== undefined ? { profile: item.profile } : {}),
        ...(item.authCheck !== undefined ? { authCheck: item.authCheck } : {}),
        ...(item.autoReauth !== undefined ? { autoReauth: item.autoReauth } : {}),
        ...(item.confirmCount !== undefined ? { confirmCount: item.confirmCount } : {}),
        ...(item.cooldownSeconds !== undefined ? { cooldownSeconds: item.cooldownSeconds } : {}),
        ...(item.exec !== undefined ? { exec: item.exec } : {}),
        notify: !!item.notify,
        ...(item.notifyUrl !== undefined ? { notifyUrl: item.notifyUrl } : {}),
        ...(item.notifyFormat !== undefined ? { notifyFormat: item.notifyFormat } : {}),
        cwd,
        enabled: item.enabled !== false,
        createdAt: now,
        updatedAt: now,
        nextCheckAt: now,
        configVersion: 1,
        lastValue: "",
        lastHash: "",
        consecutiveErrors: 0,
        totalFires: 0,
        events: [],
      };
      if (existingIdx >= 0) {
        file.watches[existingIdx] = nextWatch;
        overwritten.push(item.name);
      } else {
        file.watches.push(nextWatch);
        imported.push(item.name);
      }
    }
  });

  return { imported, overwritten, skipped };
}
