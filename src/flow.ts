// Saved Flows: record a browser workflow once, parameterize it, and replay via the cheapest tier
// (1. Direct HTTP -> 2. In-page fetch -> 3. Recorded UI command replay). Never stores cookies/secrets.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cookieHeaderForUrl, getVaultEntry } from "./auth.js";
import { ActionError } from "./errors.js";
import { normalizeHost, type Browser, type NetRequest } from "./browser.js";
import { stateDir } from "./paths.js";
import { recoverLocator, type LocatorCandidate, type LocatorFingerprint } from "./locator-recovery.js";

export type CapturedRequest = {
  id: string;
  step: number;
  method: string;
  url: string;
  headers: Record<string, string>;
  postData?: string;
  status?: number;
  mime?: string;
  responseKeys?: string[];
  isArray?: boolean;
};

export type CapturedStep = {
  fingerprint?: LocatorFingerprint;
  sourceOrigin?: string;
  seq: number;
  argv: string[];
  url: string;
  ok: boolean;
  requests: CapturedRequest[];
};

export type FlowTier = "http" | "page" | "replay";

export type SavedFlow = {
  version: 1;
  name: string;
  description?: string;
  origin: string;
  host: string;
  params: string[];
  preferredTier: FlowTier;
  verified: boolean;
  outputRequest?: {
    method: string;
    urlTemplate: string;
    headers: Record<string, string>;
    bodyTemplate?: string;
    expectedKeys?: string[];
    expectedArray?: boolean;
  };
  steps: { argv: string[]; fingerprint?: LocatorFingerprint }[];
  createdAt: string;
  updatedAt: string;
};

const RECOVERABLE_LOCATOR_COMMANDS = new Set(["click", "fill", "hover", "check", "uncheck", "select", "focus"]);

/**
 * Only trust a typed ActionError produced by the resolver with explicit stage === "pre_dispatch".
 * Never infer dispatch state from free-form error prose or an untagged generic error code.
 */
function isPreDispatchLocatorError(err: unknown): boolean {
  return (
    err instanceof ActionError &&
    err.stage === "pre_dispatch" &&
    (err.code === "not_found" || err.code === "stale_ref")
  );
}

const SENSITIVE_HEADERS = new Set([
  "cookie", "authorization", "proxy-authorization", "x-api-key", "x-auth-token", "x-csrf-token", "x-xsrf-token",
]);

export const flowsDir = () => join(stateDir(), "flows");

export function assertFlowName(name: string): string {
  const clean = name.trim();
  if (!clean || !/^[A-Za-z0-9_.-]{1,64}$/.test(clean) || clean.includes("..")) {
    throw new Error(`invalid flow name: "${name}" (use letters, digits, _, -, .)`);
  }
  return clean;
}

const flowPath = (name: string) => join(flowsDir(), `${assertFlowName(name)}.json`);

function stripSensitiveHeaders(h?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h ?? {})) {
    const low = k.toLowerCase();
    if (SENSITIVE_HEADERS.has(low) || low.startsWith(":") || low === "content-length" || low === "host") continue;
    out[k] = String(v);
  }
  return out;
}

function summarizeJsonShape(body: string): { keys?: string[]; isArray?: boolean } | null {
  try {
    const doc = JSON.parse(body);
    if (Array.isArray(doc)) {
      const first = doc[0];
      return { isArray: true, keys: first && typeof first === "object" && !Array.isArray(first) ? Object.keys(first).slice(0, 20) : [] };
    }
    if (doc && typeof doc === "object") return { isArray: false, keys: Object.keys(doc).slice(0, 20) };
    return null;
  } catch { return null; }
}

const MAX_FLOW_STEPS = 500;
const MAX_STEP_REQUESTS = 100;

// Use the same top-document, non-submit buttons for capture and replay. Never read input values.
export async function flowButtons(browser: Browser, target?: string): Promise<{ origin: string; candidates: LocatorCandidate[] }> {
  return browser.evaluate(`(() => {
    const target = ${JSON.stringify(target ?? "")};
    const candidates = [];
    if (window === top && /^https?:$/.test(location.protocol)) {
      for (const el of document.querySelectorAll('button[id]')) {
        if (!el.id || el.disabled || el.form || el.hasAttribute('aria-labelledby') || el.hasAttribute('role')) continue;
        const selector = 'button#' + CSS.escape(el.id);
        if ((target && !el.matches(target)) || document.querySelectorAll(selector).length !== 1) continue;
        const label = (el.getAttribute('aria-label') || el.innerText || '').trim();
        if (label && label.length <= 120) candidates.push({selector, label, role:'button', tag:'button', id:el.id});
      }
    }
    return {origin: location.origin, candidates};
  })()`);
}

/** Per-session flow capture buffer attached to a Browser instance; keeps the newest MAX_FLOW_STEPS steps. */
export class FlowRecorder {
  recover = false;
  active = false;
  steps: CapturedStep[] = [];
  /** Highest step seq evicted by the MAX_FLOW_STEPS cap (0 = nothing dropped). */
  droppedThroughSeq = 0;
  private seq = 0;
  private reqSeq = 0;
  private currentStep?: CapturedStep;

  start(browser: Browser, recover = false) {
    this.recover = recover;
    this.active = true;
    browser.flowCaptureListener = ({ sessionId, request }) => {
      if (!this.active || !this.currentStep) return;
      if (request.status && request.status >= 400) return;
      const mime = (request.mime ?? "").toLowerCase();
      if (!mime.includes("json") && !mime.includes("graphql")) return;
      const item: CapturedRequest = {
        id: `s${this.currentStep.seq}r${++this.reqSeq}`,
        step: this.currentStep.seq,
        method: request.method,
        url: request.url,
        headers: stripSensitiveHeaders(request.requestHeaders),
        postData: request.postData,
        status: request.status,
        mime: request.mime,
      };
      this.currentStep.requests.push(item);
      // Keep the newest responses: the default output is the last first-party JSON request.
      if (this.currentStep.requests.length > MAX_STEP_REQUESTS) this.currentStep.requests.shift();
      // Best-effort grab JSON keys for response shape verification
      void browser.cdp.send<any>("Network.getResponseBody", { requestId: request.id }, sessionId)
        .then(({ body, base64Encoded }) => {
          const text = base64Encoded ? Buffer.from(body, "base64").toString("utf8") : String(body ?? "");
          const shape = summarizeJsonShape(text);
          if (shape) { item.responseKeys = shape.keys; item.isArray = shape.isArray; }
        }).catch(() => {});
    };
  }

  stop(browser: Browser) {
    this.active = false;
    browser.flowCaptureListener = undefined;
  }

  beginStep(argv: string[], url: string): CapturedStep {
    const step: CapturedStep = { seq: ++this.seq, argv: [...argv], url, ok: true, requests: [] };
    this.reqSeq = 0;
    this.steps.push(step);
    if (this.steps.length > MAX_FLOW_STEPS) {
      this.steps.splice(0, this.steps.length - MAX_FLOW_STEPS);
      this.droppedThroughSeq = this.steps[0].seq - 1;
    }
    this.currentStep = step;
    return step;
  }

  endStep(step: CapturedStep, ok: boolean, finalUrl: string) {
    step.ok = ok;
    if (finalUrl) step.url = finalUrl;
  }

  clear() {
    this.droppedThroughSeq = 0;
    this.steps = [];
    this.seq = 0;
    this.currentStep = undefined;
  }
}

function applyParams(template: string, params: Record<string, string>, encodeForUrl = false): string {
  return template.replace(/\{\{([A-Za-z0-9_.-]+)\}\}/g, (_, key) => {
    if (!(key in params)) throw new Error(`missing required flow param: --param ${key}=<value>`);
    return encodeForUrl ? encodeURIComponent(params[key]) : params[key];
  });
}

function parameterize(text: string, paramMap: Record<string, string>): string {
  let out = text;
  for (const [key, val] of Object.entries(paramMap)) {
    if (!val) continue;
    out = out.split(encodeURIComponent(val)).join(`{{${key}}}`);
    out = out.split(val).join(`{{${key}}}`);
  }
  return out;
}

export function saveRecordedFlow(recorder: FlowRecorder, opts: {
  name: string;
  description?: string;
  params?: Record<string, string>;
  outputId?: string;
  from?: number;
  to?: number;
}): SavedFlow {
  const name = assertFlowName(opts.name);
  const firstWanted = opts.from ?? 1;
  if (recorder.droppedThroughSeq && firstWanted <= recorder.droppedThroughSeq) {
    throw new Error(`steps ${firstWanted}-${recorder.droppedThroughSeq} are no longer recorded (only the last ${MAX_FLOW_STEPS} steps are kept); save from step ${recorder.droppedThroughSeq + 1} or later`);
  }
  const selected = recorder.steps.filter((s) =>
    (opts.from === undefined || s.seq >= opts.from) && (opts.to === undefined || s.seq <= opts.to),
  );
  if (!selected.length) throw new Error("no recorded steps in range — start with `--capture-flow` or `mb flow record start`");

  const firstUrl = selected.find((s) => /^https?:\/\//i.test(s.url))?.url ?? selected[0].url;
  let origin = "";
  let host = "";
  try { const u = new URL(firstUrl); origin = u.origin; host = normalizeHost(u.hostname); } catch { /* ignore */ }

  const allReqs = selected.flatMap((s) => s.requests);
  let chosen: CapturedRequest | undefined;
  if (opts.outputId) {
    const matches = allReqs.filter((r) => r.id === opts.outputId);
    if (!matches.length) throw new Error(`no captured request with id ${opts.outputId}`);
    if (matches.length > 1) throw new Error(`ambiguous request id ${opts.outputId}`);
    chosen = matches[0];
  } else {
    // Default to the last first-party JSON request in the range.
    chosen = [...allReqs].reverse().find((r) => {
      try { return normalizeHost(new URL(r.url).hostname) === host; } catch { return false; }
    }) ?? allReqs.at(-1);
  }

  const paramMap = opts.params ?? {};
  const paramNames = Object.keys(paramMap);
  const steps = selected.map((s) => ({
    argv: s.argv.map((a) => parameterize(a, paramMap)),
    ...(s.fingerprint && s.sourceOrigin === origin ? { fingerprint: s.fingerprint } : {}),
  }));

  const now = new Date().toISOString();
  const flow: SavedFlow = {
    version: 1,
    name,
    description: opts.description,
    origin,
    host,
    params: paramNames,
    preferredTier: chosen ? "http" : "replay",
    verified: true,
    ...(chosen ? {
      outputRequest: {
        method: chosen.method,
        urlTemplate: parameterize(chosen.url, paramMap),
        headers: chosen.headers,
        bodyTemplate: chosen.postData !== undefined ? parameterize(chosen.postData, paramMap) : undefined,
        expectedKeys: chosen.responseKeys,
        expectedArray: chosen.isArray,
      },
    } : {}),
    steps,
    createdAt: now,
    updatedAt: now,
  };

  mkdirSync(flowsDir(), { recursive: true, mode: 0o700 });
  writeFileSync(flowPath(name), JSON.stringify(flow, null, 2) + "\n", { mode: 0o600 });
  return flow;
}

export function loadFlow(name: string): SavedFlow {
  const p = flowPath(name);
  if (!existsSync(p)) throw new Error(`no saved flow named "${name}"`);
  return JSON.parse(readFileSync(p, "utf8")) as SavedFlow;
}

export function saveFlowFile(flow: SavedFlow) {
  mkdirSync(flowsDir(), { recursive: true, mode: 0o700 });
  flow.updatedAt = new Date().toISOString();
  writeFileSync(flowPath(flow.name), JSON.stringify(flow, null, 2) + "\n", { mode: 0o600 });
}

export function listFlows(originFilter?: string): SavedFlow[] {
  const dir = flowsDir();
  if (!existsSync(dir)) return [];
  const wantHost = originFilter ? normalizeHost(originFilter.replace(/^https?:\/\//i, "").split("/")[0]) : undefined;
  const out: SavedFlow[] = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    try {
      const flow = JSON.parse(readFileSync(join(dir, f), "utf8")) as SavedFlow;
      if (wantHost && normalizeHost(flow.host) !== wantHost) continue;
      out.push(flow);
    } catch { /* ignore */ }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function deleteFlow(name: string): string {
  const clean = assertFlowName(name);
  const p = flowPath(clean);
  if (!existsSync(p)) throw new Error(`no saved flow named "${clean}"`);
  rmSync(p, { force: true });
  return clean;
}

function getNested(obj: any, dotPath: string): unknown {
  let cur = obj;
  for (const part of dotPath.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = cur[part];
  }
  return cur;
}

/** Shape JSON output with --where k=v, --fields a,b.c, and --limit N (handles empty arrays cleanly). */
export function shapeFlowResult(data: unknown, opts: { where?: string; fields?: string[]; limit?: number }): unknown {
  const shapeOne = (item: any) => {
    if (!opts.fields?.length || !item || typeof item !== "object") return item;
    const out: Record<string, unknown> = {};
    for (const f of opts.fields) out[f] = getNested(item, f);
    return out;
  };
  let arr: any[] | null = null;
  let wrapperKey: string | undefined;
  if (Array.isArray(data)) {
    arr = data;
  } else if (data && typeof data === "object") {
    for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
      if (Array.isArray(v)) { arr = v; wrapperKey = k; break; }
    }
  }
  if (!arr) return shapeOne(data);

  let filtered = arr;
  if (opts.where) {
    const eq = opts.where.indexOf("=");
    if (eq > 0) {
      const field = opts.where.slice(0, eq).trim();
      const want = opts.where.slice(eq + 1).trim().toLowerCase();
      filtered = filtered.filter((item) => String(getNested(item, field) ?? "").toLowerCase() === want);
    }
  }
  if (opts.limit !== undefined && Number.isFinite(opts.limit) && opts.limit >= 0) {
    filtered = filtered.slice(0, opts.limit);
  }
  const shaped = filtered.map(shapeOne);
  return wrapperKey ? { ...(data as object), [wrapperKey]: shaped } : shaped;
}

function matchesExpectedShape(data: unknown, expectedKeys?: string[], expectedArray?: boolean): boolean {
  if (expectedArray !== undefined) {
    if (expectedArray && !Array.isArray(data)) return false;
    if (!expectedArray && Array.isArray(data)) return false;
  }
  if (!expectedKeys?.length) return true;
  const sample = Array.isArray(data) ? data[0] : data;
  if (Array.isArray(data) && data.length === 0) return true;
  if (!sample || typeof sample !== "object") return false;
  return expectedKeys.slice(0, 5).some((k) => k in (sample as object));
}

export async function runSavedFlow(opts: {
  name: string;
  params?: Record<string, string>;
  where?: string;
  fields?: string[];
  limit?: number;
  auth?: string;
  timeoutMs?: number;
  browser?: Browser;
  replayCommand?: (argv: string[]) => Promise<string>;
  /** Opt-in conservative UI locator recovery provider for replay steps with recorded fingerprints (#26). */
  collectCandidates?: () => Promise<{ origin: string; frame?: string; candidates: LocatorCandidate[] }>;
}): Promise<{ tier: FlowTier; verified: boolean; data: unknown; ms: number }> {
  const t0 = Date.now();
  const flow = loadFlow(opts.name);
  const params = opts.params ?? {};
  const deadline = Date.now() + (opts.timeoutMs ?? 30_000);

  const reqSpec = flow.outputRequest;
  const tiers: FlowTier[] = reqSpec
    ? (flow.preferredTier === "page" ? ["page", "http", "replay"] : flow.preferredTier === "replay" ? ["replay", "page", "http"] : ["http", "page", "replay"])
    : ["replay"];

  for (const tier of tiers) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`flow "${flow.name}" timed out`);

    if (tier === "http" && reqSpec) {
      try {
        const url = applyParams(reqSpec.urlTemplate, params, true);
        const body = reqSpec.bodyTemplate !== undefined ? applyParams(reqSpec.bodyTemplate, params, false) : undefined;
        const headers: Record<string, string> = { ...reqSpec.headers };
        if (opts.auth) {
          const entry = getVaultEntry(opts.auth);
          Object.assign(headers, entry.headers ?? {});
          const cookie = cookieHeaderForUrl(entry.state, url);
          if (cookie) headers.Cookie = cookie;
        } else if (opts.browser) {
          const cookies = await opts.browser.cookies(url).catch(() => []);
          const cookie = cookieHeaderForUrl({ version: 2, savedAt: "", cookies, origins: [] }, url);
          if (cookie) headers.Cookie = cookie;
        }
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), remaining);
        try {
          const res = await fetch(url, { method: reqSpec.method, headers, body, signal: ac.signal });
          if (res.ok) {
            const text = await res.text();
            const parsed = JSON.parse(text);
            if (matchesExpectedShape(parsed, reqSpec.expectedKeys, reqSpec.expectedArray)) {
              flow.preferredTier = "http";
              flow.verified = true;
              saveFlowFile(flow);
              return { tier: "http", verified: true, data: shapeFlowResult(parsed, opts), ms: Date.now() - t0 };
            }
          }
        } finally { clearTimeout(timer); }
      } catch { /* fall through to next tier */ }
    }

    if (tier === "page" && reqSpec && opts.browser) {
      try {
        const url = applyParams(reqSpec.urlTemplate, params, true);
        const body = reqSpec.bodyTemplate !== undefined ? applyParams(reqSpec.bodyTemplate, params, false) : undefined;
        const info = await opts.browser.info().catch(() => ({ url: "", title: "" }));
        if (!info.url || !info.url.startsWith(flow.origin)) {
          await opts.browser.goto(flow.origin);
        }
        const r = await opts.browser.pageFetch(url, { method: reqSpec.method, headers: reqSpec.headers, body, timeoutMs: remaining });
        if (r?.ok && r.body) {
          const parsed = JSON.parse(r.body);
          if (matchesExpectedShape(parsed, reqSpec.expectedKeys, reqSpec.expectedArray)) {
            flow.preferredTier = "page";
            flow.verified = true;
            saveFlowFile(flow);
            return { tier: "page", verified: true, data: shapeFlowResult(parsed, opts), ms: Date.now() - t0 };
          }
        }
      } catch { /* fall through to replay */ }
    }

    if (tier === "replay" && opts.replayCommand) {
      try {
        let lastOut = "";
        for (const s of flow.steps) {
          if (Date.now() > deadline) throw new Error(`flow "${flow.name}" timed out during replay`);
          const argv = s.argv.map((a) => applyParams(a, params, false));
          try {
            lastOut = await opts.replayCommand(argv);
          } catch (stepErr) {
            // Opt-in conservative recovery ONLY for known locator commands AND proven pre-dispatch lookup failures
            // (never replay after post-dispatch timeouts or navigation errors).
            if (
              s.fingerprint &&
              opts.collectCandidates &&
              argv.length >= 2 &&
              RECOVERABLE_LOCATOR_COMMANDS.has(argv[0]) &&
              isPreDispatchLocatorError(stepErr)
            ) {
              const ctx = await opts.collectCandidates();
              const rec = recoverLocator(s.fingerprint, ctx.candidates, {
                expectedOrigin: flow.origin,
                currentOrigin: ctx.origin,
                currentFrame: ctx.frame,
              });
              if (rec.recovered && rec.candidate) {
                const healedArgv = [argv[0], rec.candidate.selector, ...argv.slice(2)];
                lastOut = await opts.replayCommand(healedArgv);
                continue;
              }
            }
            throw stepErr;
          }
        }
        flow.preferredTier = "replay";
        flow.verified = true;
        saveFlowFile(flow);
        return { tier: "replay", verified: true, data: lastOut, ms: Date.now() - t0 };
      } catch { /* all tiers failed */ }
    }
  }

  flow.verified = false;
  saveFlowFile(flow);
  throw new Error(`flow "${flow.name}" failed across all tiers and was marked unverified — continue with the UI`);
}
