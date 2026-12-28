// Browser session: one CDP connection, a current tab, refs, and the action primitives.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CDP } from "./cdp.js";
import { launchChrome, resolveCdpEndpoint, cleanupProfile, killChrome, type LaunchedChrome } from "./chrome.js";
import { renderDiff, treeChange, matchGlob, type TreeChange } from "./diff.js";
import { ActionError } from "./errors.js";
import { takeSnapshot, renderSnapshotDoc, patchCapturedDocNode, newRefTable, elKey, DEFAULT_MAX_LINES, type El, type RefTable, type SnapshotOptions, type CapturedSnapshotDoc } from "./snapshot.js";
import { SnapshotIndex, type SnapshotIndexStats } from "./snapshot-index.js";
import { ObserveHub, type ObserveEvent } from "./observe.js";
import { ContextPool, type ContextPoolStats } from "./context-pool.js";
import { buildQueryExpression, parseFieldSpec, type QueryFieldSpec, type QueryOptions } from "./query.js";
import { rankSnapshotLines } from "./snapshot-rank.js";
import { runGuardedBatch, type GuardedStep, type GuardedBatchResult } from "./batch-run.js";
import { PhaseProfiler, type ProfileSummary } from "./profiler.js";
import { FlightRecorder, redactFlightUrl, type FlightEvent } from "./flight-recorder.js";
import {
  createSeededRng, evaluateMockRule, loadMockFixture, matchReplayExchange, normalizeExchangeKey,
  ruleMatchesRequest, sanitizeRecordedHeaders, saveMockFixture,
  type MockReplayState, type MockRule, type MockRuleInput, type RecordedExchange,
} from "./mock.js";
import { modifierBit, modifierKeyName, resolveKey } from "./keys.js";
import { VERSION } from "./version.js";

/**
 * Does `code` parse when wrapped this way? `new Function` only compiles — it is never
 * called — and it runs here in the daemon rather than in the page, so page CSP does not
 * apply. The parser is the same one the page will use.
 */
function parsesAs(code: string, wrap: (s: string) => string): boolean {
  if (!code) return false;
  try {
    // eslint-disable-next-line no-new-func
    new Function(`return ${wrap(code)}`);
    return true;
  } catch {
    return false;
  }
}

/** A single expression, e.g. `[1,2].map(function(n){return n*2})`. */
const isExpression = (code: string) => parsesAs(code, (s) => `(${s}\n)`);

/** An expression using top-level `await`, which only parses inside an async function. */
const isAsyncExpression = (code: string) => parsesAs(code, (s) => `(async () => (${s}\n))`);

export type SavedOriginStorage = { origin: string; local?: Record<string, string>; session?: Record<string, string> };
export type SavedState = { version: number; savedAt: string; cookies: any[]; origins: SavedOriginStorage[] };

export type BrowserOptions = {
  cdpEndpoint?: string; executable?: string; userDataDir?: string; headful?: boolean;
  block?: string[]; // resource types to block: image, font, media, stylesheet
  proxy?: string;
  headers?: Record<string, string>; // extra HTTP headers for every request
  userAgent?: string;
  ignoreHttpsErrors?: boolean;
  initScripts?: string[]; // page JS run before the first navigation, on every document
  downloadPath?: string; // default directory for `download`
  colorScheme?: "dark" | "light" | "no-preference";
  viewport?: { width: number; height: number; scale?: number };
  autoDialog?: boolean; // accept alert/confirm/prompt automatically (default true)
  extraArgs?: string[];
  allowedDomains?: string[]; // domain containment allowlist
  ephemeralProfileDir?: string; // temp snapshot of a Chrome profile to delete on close
  captureFlow?: boolean;
  lowMemory?: boolean;
  /** Opt-in count of prewarmed isolated BrowserContexts for renderInContext (default 0 = disabled, #22). */
  warmContexts?: number;
};

/** A searchable document: a session, plus a frameId for same-process child frames, plus its <iframe> owner chain. */
type DocRef = { sid: string; frameId?: string; owner?: El };

/** One request seen by Network.*; kept compact because `network requests` is a debugging surface. */
export type NetRequest = {
  id: string; url: string; method: string; type: string; ts: number;
  status?: number; mime?: string; size?: number; failed?: string;
  postData?: string;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
};

/** A Fetch-domain route: abort or fulfill matching requests. */
export type Route = {
  pattern: string; abort?: boolean; body?: string; status?: number;
  contentType?: string; resourceTypes?: string[]; allowOrigin?: string;
};

export type ActionReceipt = {
  popups: { index: number; url: string; title: string }[];
  dialogs: string[];
  navigated: boolean;
  warning?: string;
};

type Tab = {
  targetId: string; sessionId: string; refs: RefTable; inflight: Map<string, number>; lastNet: number; url: string; title: string;
  mainFrame?: string; navAt: number; loadAt: number; fullLoadAt: number; docEpoch: number;
  oopifs: Map<string, string>; // out-of-process iframe frameId → its CDP session
  last?: { key: string; lines: string[]; rev: number };
  rev: number; // snapshot revision for this tab
  lastShotHash?: string;
  lastShotDataUrl?: string;
  requests: Map<string, NetRequest>;
  routes: Route[];
  mocks: { rule: MockRule; rng: () => number }[];
  replay?: MockReplayState & { pattern: string };
  recording?: { pattern: string; outPath: string; exchanges: RecordedExchange[]; inflight: Set<Promise<void>> };
  fetchEnabled: boolean; // Fetch domain is enabled only while block types, routes, mocks, replay, or domain allowlist exist
  cache?: { at: number; version: string; sig: string; text: string };
  axIndex: SnapshotIndex;
  lastDoc?: CapturedSnapshotDoc;
  domNodeToBackend: Map<number, number>;
  dirtyBackendIds: Set<number>;
  dirtyFullRebuild: boolean;
  unsubs: (() => void)[];
  waiters: Set<() => void>;
  userOwned?: boolean;
  lifecycleState: "live" | "throttled" | "frozen";
  viewport: { width: number; height: number };
};

const RESOURCE_TYPES: Record<string, string> = { image: "Image", font: "Font", media: "Media", stylesheet: "Stylesheet", css: "Stylesheet" };

const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const PIXEL_UA = "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Mobile Safari/537.36";

/** A small, dependency-free device table for screenshots and responsive checks. */
const DEVICES: Record<string, { width: number; height: number; scale: number; mobile: boolean; userAgent?: string }> = {
  desktop: { width: 1280, height: 800, scale: 1, mobile: false },
  "iphone 15": { width: 393, height: 852, scale: 3, mobile: true, userAgent: IPHONE_UA },
  "iphone se": { width: 375, height: 667, scale: 2, mobile: true, userAgent: IPHONE_UA },
  "pixel 7": { width: 412, height: 915, scale: 2.625, mobile: true, userAgent: PIXEL_UA },
  ipad: { width: 820, height: 1180, scale: 2, mobile: true, userAgent: IPHONE_UA },
};

const STALE_MS = 2000;
const DOM_TYPES = new Set(["Document", "Script", "XHR", "Fetch", "Stylesheet"]);

const normText = (s: unknown) => String(s ?? "").replace(/\s+/g, " ").trim();

/** 0 = disabled. Set MONAD_SNAPSHOT_CACHE_MS or pass `snapshot --cache-ms N` to reuse a recent snapshot. */
const snapshotCacheMs = () => { const n = Number(process.env.MONAD_SNAPSHOT_CACHE_MS ?? 0); return Number.isFinite(n) && n > 0 ? n : 0; };

/** Blank out string literals and comments so keyword probes don't fire inside them. */
const stripLiterals = (s: string) => s
  .replace(/`(?:\\.|[^`\\])*`/g, "``")
  .replace(/'(?:\\.|[^'\\])*'/g, "''")
  .replace(/"(?:\\.|[^"\\])*"/g, '""')
  .replace(/\/\*[\s\S]*?\*\//g, " ")
  .replace(/\/\/[^\n]*/g, " ");

/** Helper JS snippet injected inside evaluate calls to pierce open Shadow DOM when standard query misses. */
const DEEP_SHADOW_HELPER = `
  function __mbDeepAll(root, sel) {
    const out = [];
    const seen = new Set();
    const visit = (r) => {
      try {
        for (const el of r.querySelectorAll(sel)) {
          if (!seen.has(el)) { seen.add(el); out.push(el); }
        }
      } catch {}
      const all = r.querySelectorAll ? r.querySelectorAll('*') : [];
      for (const el of all) {
        if (el.shadowRoot) visit(el.shadowRoot);
      }
    };
    visit(root);
    return out;
  }
  function __mbDeepOne(root, sel) {
    try { const direct = root.querySelector(sel); if (direct) return direct; } catch {}
    const stack = [root];
    while (stack.length) {
      const r = stack.pop();
      const all = r.querySelectorAll ? r.querySelectorAll('*') : [];
      for (const el of all) {
        if (el.shadowRoot) {
          try { const hit = el.shadowRoot.querySelector(sel); if (hit) return hit; } catch {}
          stack.push(el.shadowRoot);
        }
      }
    }
    return null;
  }
`;

export function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, "");
}

export function isHostAllowed(url: string, allowedDomains?: string[]): boolean {
  if (!allowedDomains) return true;
  if (/^(about:|data:|blob:|javascript:)/i.test(url)) return true;
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol === "file:") return allowedDomains.includes("file") || allowedDomains.includes("*");
  const host = normalizeHost(u.hostname);
  for (const raw of allowedDomains) {
    const rule = normalizeHost(raw);
    if (!rule) continue;
    if (rule === "*") return true;
    if (rule.startsWith("*.")) {
      const base = rule.slice(2);
      if (host === base || host.endsWith("." + base)) return true;
    } else if (host === rule || host.endsWith("." + rule)) {
      return true;
    }
  }
  return false;
}

export type IsolatedRenderOptions = {
  url: string;
  cookies?: any[];
  origins?: SavedOriginStorage[];
  headers?: Record<string, string>;
  waitFor?: string; // css:..., text:..., fn:..., or numeric ms
  timeoutMs?: number;
  extractMode?: "html" | "text" | "css" | "json" | "js" | "snapshot" | "network" | "visual";
  selector?: string;
  jsonPath?: string;
  networkPattern?: string;
  script?: string;
  authCheck?: { selector?: string; text?: string; urlPattern?: string; loginUrlPattern?: string };
  /** Auto-block Image/Font/Media (and Stylesheet for network:) when extractMode !== "visual". Default true. */
  blockResources?: boolean;
};

export type IsolatedRenderResult = {
  ok: boolean;
  authExpired?: boolean;
  authReason?: string;
  finalUrl: string;
  status?: number;
  html?: string;
  value?: string;
  networkUrl?: string;
  networkMethod?: string;
  networkBody?: string;
  networkHeaders?: Record<string, string>;
  blockedResources?: number;
  screenshotBase64?: string;
  freshCookies?: any[];
  freshOrigins?: SavedOriginStorage[];
};

export class Browser {
  cdp!: CDP;
  private chrome?: LaunchedChrome;
  private tabs = new Map<string, Tab>();
  current?: Tab;
  private blockTypes: string[] = [];
  private allowedDomains?: string[];
  private dialogs: string[] = [];
  pendingDialog?: { type: string; message: string; defaultPrompt?: string; sessionId: string };
  private mouseAt = { x: 0, y: 0 };
  private heldModifiers = 0;
  private traceActive = false;
  private externalCdp = false;
  /** Origin storage waiting to be applied once when each origin is visited (never overwrites on reload). */
  private pendingOriginStorage = new Map<string, { local: Record<string, string>; session: Record<string, string> }>();
  /** Path given to `network har start`, reused by `network har stop` when it has none. */
  harPath?: string;
  console: string[] = [];
  actionTimeout = Number(process.env.MONAD_ACTION_TIMEOUT ?? 5000);
  lastReceipt: ActionReceipt = { popups: [], dialogs: [], navigated: false };
  private activePopups: Tab[] = [];
  /** Optional flow capture listener attached by `src/flow.ts`. */
  flowCaptureListener?: (ev: { tabId: string; sessionId: string; request: NetRequest }) => void;
  private contextPool?: ContextPool<string>;
  private lastProfile?: ProfileSummary;
  private flightRecorder?: FlightRecorder;
  private observeHub = new ObserveHub<string>();

  constructor(private opts: BrowserOptions = {}) {
    if (opts.allowedDomains !== undefined) {
      const cleaned = opts.allowedDomains.map((s) => s.trim()).filter(Boolean);
      if (!cleaned.length) throw new Error("--allowed-domains cannot be empty; omit it to run without domain containment");
      this.allowedDomains = cleaned;
    } else if (process.env.MONAD_ALLOWED_DOMAINS !== undefined) {
      const cleaned = process.env.MONAD_ALLOWED_DOMAINS.split(",").map((s) => s.trim()).filter(Boolean);
      if (!cleaned.length) throw new Error("MONAD_ALLOWED_DOMAINS is set but empty; unset it to run without domain containment");
      this.allowedDomains = cleaned;
    }
  }

  get defaultDownloadPath() { return this.opts.downloadPath; }
  get allowedDomainsList() { return this.allowedDomains; }
  cdpUrl() { return this.chrome?.wsUrl ?? this.opts.cdpEndpoint ?? ""; }
  contextPoolStats(): ContextPoolStats | undefined { return this.contextPool?.stats(); }
  lastSnapshotProfile(): ProfileSummary | undefined { return this.lastProfile; }
  flightEvents(): FlightEvent[] { return this.flightRecorder?.entries() ?? []; }
  flightJsonl(): string { return this.flightRecorder?.exportJsonl() ?? ""; }
  lastSnapshotMeta() { const last = this.tab().last; return last ? { lines: last.lines, key: last.key, rev: last.rev } : undefined; }
  currentRevision() { return this.tab().rev; }
  currentTabSessionId() { return this.tab().sessionId; }
  currentTabId() { return this.tab().targetId; }

  private assertUrlAllowed(url: string) {
    if (!isHostAllowed(url, this.allowedDomains)) {
      throw new ActionError("domain_blocked", `navigation blocked by --allowed-domains: ${url}`);
    }
  }

  private notifyTab(tab: Tab) {
    if (!tab.waiters.size) return;
    for (const fn of [...tab.waiters]) fn();
  }

  private waitTab(tab: Tab, predicate: () => boolean, timeoutMs: number): Promise<boolean> {
    if (predicate()) return Promise.resolve(true);
    if (timeoutMs <= 0) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        tab.waiters.delete(check);
        resolve(ok);
      };
      const check = () => { if (predicate()) finish(true); };
      tab.waiters.add(check);
      const timer = setTimeout(() => finish(predicate()), timeoutMs);
    });
  }

  private cleanupTab(tab: Tab) {
    for (const off of tab.unsubs) { try { off(); } catch { /* ignore */ } }
    tab.unsubs.length = 0;
    this.notifyTab(tab);
    tab.waiters.clear();
    this.cdp?.rejectSession(tab.sessionId);
    for (const oopSid of tab.oopifs.values()) this.cdp?.rejectSession(oopSid);
    tab.oopifs.clear();
    tab.requests.clear();
    tab.refs = newRefTable();
    tab.last = undefined;
    tab.cache = undefined;
  }

  async start() {
    let ws: string;
    if (this.opts.cdpEndpoint) {
      this.externalCdp = true;
      ws = await resolveCdpEndpoint(this.opts.cdpEndpoint);
    } else {
      this.chrome = await launchChrome({
        executable: this.opts.executable, userDataDir: this.opts.userDataDir, headful: this.opts.headful,
        proxy: this.opts.proxy, extraArgs: this.opts.extraArgs, lowMemory: this.opts.lowMemory,
      });
      ws = this.chrome.wsUrl;
    }
    this.cdp = await CDP.connect(ws);
    this.setBlock(this.opts.block ?? []);
    if (this.opts.downloadPath)
      await this.cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: this.opts.downloadPath, eventsEnabled: true }).catch(() => {});
    await this.cdp.send("Target.setDiscoverTargets", { discover: true });
    this.cdp.on("Target.targetDestroyed", ({ targetId }) => {
      const dead = this.tabs.get(targetId);
      if (dead) {
        this.cleanupTab(dead);
        this.tabs.delete(targetId);
      }
      if (this.current?.targetId === targetId) this.current = [...this.tabs.values()].at(-1);
    });
    this.cdp.on("Target.targetInfoChanged", ({ targetInfo }) => {
      const t = this.tabs.get(targetInfo.targetId);
      if (t) { t.url = targetInfo.url; t.title = targetInfo.title; }
    });
    // Popups / new tabs opened by the page become current automatically.
    this.cdp.on("Target.targetCreated", async ({ targetInfo }) => {
      if (targetInfo.type === "page" && targetInfo.openerId && !this.tabs.has(targetInfo.targetId)) {
        try {
          const popup = await this.attach(targetInfo.targetId);
          this.activePopups.push(popup);
          this.current = popup;
        } catch { /* raced with close */ }
      }
    });
    const { targetInfos } = await this.cdp.send("Target.getTargets");
    const pages = targetInfos.filter((t: any) => t.type === "page" && !t.url.startsWith("devtools://"));
    if (this.externalCdp && pages.length) {
      const tab = await this.attach(pages[0].targetId, true);
      this.current = tab;
    } else {
      const page = pages[0];
      this.current = page ? await this.attach(page.targetId) : await this.newTab();
    }
  }

  setBlock(types: string[]) {
    this.blockTypes = types.map((t) => RESOURCE_TYPES[t.toLowerCase()] ?? t).filter(Boolean);
    for (const tab of this.tabs.values()) void this.refreshFetch(tab);
  }

  /** Fetch domain only when needed: resource blocking, network routes, mocks, replay, or domain containment. */
  private fetchPatterns(tab: Tab) {
    if (this.allowedDomains?.length) {
      return [{ urlPattern: "*", requestStage: "Request" }];
    }
    const patterns: any[] = this.blockTypes.map((resourceType) => ({ resourceType, requestStage: "Request" }));
    for (const r of tab.routes) patterns.push({ urlPattern: r.pattern || "*", requestStage: "Request" });
    for (const m of tab.mocks) patterns.push({ urlPattern: m.rule.pattern || "*", requestStage: "Request" });
    if (tab.replay) patterns.push({ urlPattern: tab.replay.pattern || "*", requestStage: "Request" });
    return patterns;
  }

  private async refreshFetch(tab: Tab) {
    const patterns = this.fetchPatterns(tab);
    if (patterns.length) {
      await this.cdp.send("Fetch.enable", { patterns }, tab.sessionId).catch(() => {});
      tab.fetchEnabled = true;
    } else if (tab.fetchEnabled) {
      await this.cdp.send("Fetch.disable", {}, tab.sessionId).catch(() => {});
      tab.fetchEnabled = false;
    }
  }

  private async applyPendingOriginStorage(tab: Tab, url: string) {
    if (!this.pendingOriginStorage.size) return;
    let origin = "";
    try { origin = new URL(url).origin; } catch { return; }
    const entry = this.pendingOriginStorage.get(origin);
    if (!entry) return;
    const js = `(() => {
      if (location.origin !== ${JSON.stringify(origin)}) return false;
      for (const [k, v] of Object.entries(${JSON.stringify(entry.local)})) localStorage.setItem(k, v);
      for (const [k, v] of Object.entries(${JSON.stringify(entry.session)})) sessionStorage.setItem(k, v);
      return true;
    })()`;
    const r: any = await this.cdp.send("Runtime.evaluate", { expression: js, returnByValue: true }, tab.sessionId).catch(() => null);
    if (r?.result?.value === true) this.pendingOriginStorage.delete(origin);
  }

  private async attach(targetId: string, userOwned = false): Promise<Tab> {
    const existing = this.tabs.get(targetId);
    if (existing) return existing;
    const { sessionId } = await this.cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const vp = this.opts.viewport ? { width: this.opts.viewport.width, height: this.opts.viewport.height } : { width: 1280, height: 800 };
    const tab: Tab = {
      targetId, sessionId, refs: newRefTable(), inflight: new Map(), lastNet: Date.now(), url: "", title: "",
      navAt: 0, loadAt: 0, fullLoadAt: 0, docEpoch: 1, oopifs: new Map(), rev: 0, requests: new Map(), routes: [], mocks: [],
      fetchEnabled: false, axIndex: new SnapshotIndex(), domNodeToBackend: new Map(), dirtyBackendIds: new Set(), dirtyFullRebuild: true, unsubs: [], waiters: new Set(), userOwned, lifecycleState: "live", viewport: vp,
    };
    this.tabs.set(targetId, tab);
    const s = sessionId;
    const on = (ev: string, fn: (p: any) => void) => {
      tab.unsubs.push(this.cdp.on(ev, (p, sid) => { if (sid === s) fn(p); }));
    };
    on("Network.requestWillBeSent", (p) => {
      const now = Date.now();
      // A new top-level document cancels the old page's loads; their loadingFinished/Failed may never arrive.
      if (p.type === "Document" && p.requestId === p.loaderId && !p.redirectResponse && (!tab.mainFrame || p.frameId === tab.mainFrame)) tab.inflight.clear();
      // Only loads that can still change the DOM gate settling; images, fonts, media and beacons do not.
      if (DOM_TYPES.has(p.type)) { tab.inflight.set(p.requestId, now); tab.lastNet = now; }
      const req: NetRequest = {
        id: p.requestId, url: p.request.url, method: p.request.method, type: p.type, ts: now,
        postData: p.request.postData,
        requestHeaders: p.request.headers,
      };
      tab.requests.set(p.requestId, req);
      if (tab.requests.size > 500) { const oldest = tab.requests.keys().next().value; if (oldest) tab.requests.delete(oldest); }
      this.notifyTab(tab);
    });
    on("Network.responseReceived", (p) => {
      const r = tab.requests.get(p.requestId);
      if (r) { r.status = p.response.status; r.mime = p.response.mimeType; r.responseHeaders = p.response.headers; }
    });
    const done = (p: any) => {
      if (tab.inflight.delete(p.requestId)) { tab.lastNet = Date.now(); this.notifyTab(tab); }
      const r = tab.requests.get(p.requestId);
      if (r) {
        if (typeof p.encodedDataLength === "number") r.size = p.encodedDataLength;
        if (this.flowCaptureListener && (r.type === "XHR" || r.type === "Fetch")) {
          this.flowCaptureListener({ tabId: tab.targetId, sessionId: s, request: r });
        }
        if (tab.recording && r.status !== undefined && matchGlob(r.url, tab.recording.pattern)) {
          const rec = tab.recording;
          const snap = { method: r.method, url: r.url, status: r.status, mime: r.mime ?? "application/octet-stream", headers: r.responseHeaders };
          const task = this.cdp.send<any>("Network.getResponseBody", { requestId: p.requestId }, s)
            .then((bodyRes) => {
              const safeUrl = redactFlightUrl(snap.url, 1024);
              rec.exchanges.push({
                method: snap.method.toUpperCase(),
                url: safeUrl,
                key: normalizeExchangeKey(snap.method, snap.url),
                status: snap.status,
                mime: snap.mime,
                headers: sanitizeRecordedHeaders(snap.headers),
                body: String(bodyRes?.body ?? ""),
                base64Encoded: !!bodyRes?.base64Encoded,
                recordedAt: new Date().toISOString(),
              });
            })
            .catch(() => {})
            .finally(() => { rec.inflight.delete(task); });
          rec.inflight.add(task);
        }
      }
    };
    on("Network.loadingFinished", done);
    on("Network.loadingFailed", (p) => {
      done(p);
      const r = tab.requests.get(p.requestId);
      if (r) r.failed = p.errorText ?? "failed";
    });
    on("Page.frameNavigated", (p) => {
      if (!p.frame.parentId) {
        tab.url = p.frame.url;
        tab.mainFrame = p.frame.id;
        tab.docEpoch++;
        tab.refs = newRefTable();
        tab.last = undefined;
        tab.cache = undefined;
        tab.axIndex.reset(tab.docEpoch);
        tab.lastDoc = undefined;
        tab.domNodeToBackend.clear();
        tab.dirtyBackendIds.clear();
        tab.dirtyFullRebuild = true;
        void this.applyPendingOriginStorage(tab, p.frame.url);
        this.notifyTab(tab);
      }
    });
    // CDP DOM invalidation hooks: map frontend DOM nodeId -> backendDOMNodeId -> AX index (#19).
    const invalidateFull = () => {
      tab.dirtyFullRebuild = true;
      tab.dirtyBackendIds.clear();
      tab.axIndex.reset(tab.docEpoch);
    };
    const LOCAL_AX_ATTRS = new Set(["aria-label"]);
    on("DOM.documentUpdated", invalidateFull);
    on("DOM.childNodeInserted", invalidateFull);
    on("DOM.childNodeRemoved", invalidateFull);
    on("DOM.childNodeCountUpdated", invalidateFull);
    on("DOM.shadowRootPushed", invalidateFull);
    on("DOM.shadowRootPopped", invalidateFull);
    on("DOM.attributeModified", (p) => {
      const attr = String(p?.name ?? "").toLowerCase();
      const bid = typeof p?.nodeId === "number" ? tab.domNodeToBackend.get(p.nodeId) : undefined;
      if (bid !== undefined && LOCAL_AX_ATTRS.has(attr)) {
        tab.dirtyBackendIds.add(bid);
        tab.axIndex.markDirty(bid);
      } else {
        invalidateFull();
      }
    });
    on("DOM.attributeRemoved", (p) => {
      const attr = String(p?.name ?? "").toLowerCase();
      const bid = typeof p?.nodeId === "number" ? tab.domNodeToBackend.get(p.nodeId) : undefined;
      if (bid !== undefined && LOCAL_AX_ATTRS.has(attr)) {
        tab.dirtyBackendIds.add(bid);
        tab.axIndex.markDirty(bid);
      } else {
        invalidateFull();
      }
    });
    // Text also names ancestors and controls referenced by aria-labelledby.
    on("DOM.characterDataModified", invalidateFull);
    on("Page.frameRequestedNavigation", (p) => { if (!tab.mainFrame || p.frameId === tab.mainFrame) { tab.navAt = Date.now(); this.notifyTab(tab); } });
    on("Page.frameStartedLoading", (p) => { if (!tab.mainFrame || p.frameId === tab.mainFrame) { tab.navAt = Date.now(); this.notifyTab(tab); } });
    // Ready = DOM parsed (DOMContentLoaded) plus a quiet window for scripts/XHR; images and fonts are not waited for.
    on("Page.lifecycleEvent", (p) => {
      if (tab.mainFrame && p.frameId !== tab.mainFrame) return;
      if (p.name === "DOMContentLoaded") {
        tab.loadAt = Date.now();
        void this.applyPendingOriginStorage(tab, tab.url);
        this.notifyTab(tab);
      } else if (p.name === "load") {
        tab.fullLoadAt = Date.now();
        this.notifyTab(tab);
      }
    });
    on("Page.navigatedWithinDocument", (p) => { if (!tab.mainFrame || p.frameId === tab.mainFrame) { tab.url = p.url; this.notifyTab(tab); } });
    on("Page.javascriptDialogOpening", async (p) => {
      tab.cache = undefined;
      // Never let a dialog wedge the agent: accept by default (prompt gets its default text).
      // `--no-auto-dialog` leaves it open so the agent can inspect and answer it.
      if (this.opts.autoDialog === false) {
        this.pendingDialog = { type: p.type, message: p.message, defaultPrompt: p.defaultPrompt, sessionId: s };
        return;
      }
      this.dialogs.push(`${p.type}: ${p.message}`);
      try { await this.cdp.send("Page.handleJavaScriptDialog", { accept: true, promptText: p.defaultPrompt ?? "" }, s); } catch { /* gone */ }
    });
    on("Runtime.consoleAPICalled", (p) => {
      if (p.type === "error" || p.type === "warning") {
        const msg = (p.args ?? []).map((a: any) => a.value ?? a.description ?? "").join(" ");
        this.console.push(`${p.type}: ${msg}`.slice(0, 300));
        if (this.console.length > 50) this.console.shift();
      }
    });
    on("Runtime.exceptionThrown", (p) => {
      this.console.push(`exception: ${p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text}`.slice(0, 300));
      if (this.console.length > 50) this.console.shift();
    });
    on("Fetch.requestPaused", (p) => {
      if (this.allowedDomains?.length && !isHostAllowed(p.request.url, this.allowedDomains)) {
        this.cdp.send("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" }, s).catch(() => {});
        return;
      }
      // 1. Offline VCR replay takes highest precedence for matching recorded exchanges.
      if (tab.replay && matchGlob(p.request.url, tab.replay.pattern)) {
        const ex = matchReplayExchange(tab.replay, p.request.method, p.request.url);
        if (ex) {
          const responseHeaders = Object.entries(ex.headers).map(([name, value]) => ({ name, value }));
          if (!responseHeaders.some((h) => h.name.toLowerCase() === "content-type")) {
            responseHeaders.push({ name: "Content-Type", value: ex.mime || "application/json; charset=utf-8" });
          }
          this.cdp.send("Fetch.fulfillRequest", {
            requestId: p.requestId,
            responseCode: ex.status,
            responseHeaders,
            body: ex.base64Encoded ? ex.body : Buffer.from(ex.body, "utf8").toString("base64"),
          }, s).catch(() => {});
          return;
        }
        if (tab.replay.strict) {
          const errBody = JSON.stringify({ error: "unmatched mock replay request", method: p.request.method, url: redactFlightUrl(p.request.url) });
          this.cdp.send("Fetch.fulfillRequest", {
            requestId: p.requestId,
            responseCode: 404,
            responseHeaders: [{ name: "Content-Type", value: "application/json; charset=utf-8" }],
            body: Buffer.from(errBody, "utf8").toString("base64"),
          }, s).catch(() => {});
          return;
        }
      }
      // 2. Declarative mocks & seeded chaos rules (last matching rule wins).
      const mockEntry = [...tab.mocks].reverse().find((m) =>
        ruleMatchesRequest(m.rule, { url: p.request.url, method: p.request.method, resourceType: p.resourceType }));
      if (mockEntry) {
        const decision = evaluateMockRule(mockEntry.rule, mockEntry.rng, { method: p.request.method });
        const runDecision = () => {
          if (decision.action === "abort") {
            this.cdp.send("Fetch.failRequest", { requestId: p.requestId, errorReason: "Aborted" }, s).catch(() => {});
          } else if (decision.action === "fulfill") {
            this.cdp.send("Fetch.fulfillRequest", {
              requestId: p.requestId,
              responseCode: decision.status,
              responseHeaders: decision.headers,
              body: decision.body,
            }, s).catch(() => {});
          } else {
            this.cdp.send("Fetch.continueRequest", { requestId: p.requestId }, s).catch(() => {});
          }
        };
        if (decision.delayMs > 0) {
          const timer = setTimeout(runDecision, decision.delayMs);
          timer.unref?.();
        } else {
          runDecision();
        }
        return;
      }
      // 3. Existing `network route` rules.
      const route = [...tab.routes].reverse().find((r) =>
        matchGlob(p.request.url, r.pattern) && (!r.resourceTypes?.length || r.resourceTypes.includes(p.resourceType)));
      if (route?.abort) {
        this.cdp.send("Fetch.failRequest", { requestId: p.requestId, errorReason: "Aborted" }, s).catch(() => {});
        return;
      }
      if (route && route.body !== undefined) {
        const responseHeaders = [{ name: "Content-Type", value: route.contentType ?? "application/json" }];
        if (route.allowOrigin) {
          responseHeaders.push(
            { name: "Access-Control-Allow-Origin", value: route.allowOrigin },
            { name: "Access-Control-Allow-Methods", value: "GET, POST, PUT, PATCH, DELETE, OPTIONS" },
            { name: "Access-Control-Allow-Headers", value: "*" },
          );
        }
        this.cdp.send("Fetch.fulfillRequest", {
          requestId: p.requestId,
          responseCode: p.request.method === "OPTIONS" && route.allowOrigin ? 204 : (route.status ?? 200),
          responseHeaders,
          body: p.request.method === "OPTIONS" && route.allowOrigin ? "" : Buffer.from(route.body, "utf8").toString("base64"),
        }, s).catch(() => {});
        return;
      }
      const block = this.blockTypes.includes(p.resourceType);
      const cmd = block ? this.cdp.send("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" }, s)
                        : this.cdp.send("Fetch.continueRequest", { requestId: p.requestId }, s);
      cmd.catch(() => {});
    });
    this.watchFrames(tab, s);
    await Promise.all([
      this.cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, s).catch(() => {}),
      this.cdp.send("Page.enable", {}, s),
      this.cdp.send("Runtime.enable", {}, s),
      this.cdp.send("Network.enable", {}, s),
      this.cdp.send("DOM.enable", {}, s),
      this.cdp.send("Accessibility.enable", {}, s),
      this.cdp.send("Page.setLifecycleEventsEnabled", { enabled: true }, s),
      this.refreshFetch(tab),
    ]);
    await this.cdp.send("Runtime.runIfWaitingForDebugger", {}, s).catch(() => {});
    const { targetInfo } = await this.cdp.send("Target.getTargetInfo", { targetId });
    tab.url = targetInfo.url; tab.title = targetInfo.title;
    await this.applyTabOptions(tab);
    return tab;
  }

  /** Apply session-wide options that CDP scopes to one page session. */
  private async applyTabOptions(tab: Tab) {
    const s = tab.sessionId;
    const tasks: Promise<unknown>[] = [];
    if (this.opts.headers && Object.keys(this.opts.headers).length)
      tasks.push(this.cdp.send("Network.setExtraHTTPHeaders", { headers: this.opts.headers }, s).catch(() => {}));
    if (this.opts.userAgent)
      tasks.push(this.cdp.send("Network.setUserAgentOverride", { userAgent: this.opts.userAgent }, s).catch(() => {}));
    if (this.opts.ignoreHttpsErrors)
      tasks.push(this.cdp.send("Security.setIgnoreCertificateErrors", { ignore: true }, s).catch(() => {}));
    if (this.opts.colorScheme && this.opts.colorScheme !== "no-preference")
      tasks.push(this.cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: this.opts.colorScheme }] }, s).catch(() => {}));
    if (this.opts.viewport) {
      tasks.push(this.cdp.send("Emulation.setDeviceMetricsOverride", {
        width: this.opts.viewport.width, height: this.opts.viewport.height,
        deviceScaleFactor: this.opts.viewport.scale ?? 1, mobile: false,
      }, s).catch(() => {}));
    }
    for (const file of this.opts.initScripts ?? []) {
      try {
        tasks.push(this.cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: readFileSync(file, "utf8") }, s).catch(() => {}));
      } catch { /* missing init script is reported by the launcher, not fatal here */ }
    }
    if (tasks.length) await Promise.all(tasks);
  }

  /** Cross-origin iframes live in their own renderer: attach to each (recursively) so snapshots and refs reach inside. */
  private watchFrames(tab: Tab, parentSid: string) {
    tab.unsubs.push(this.cdp.on("Target.attachedToTarget", async (p, sid) => {
      if (sid !== parentSid || p.targetInfo?.type !== "iframe") return;
      const child = p.sessionId as string;
      tab.oopifs.set(p.targetInfo.targetId, child);
      this.watchFrames(tab, child);
      await Promise.all([
        this.cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, child),
        this.cdp.send("DOM.enable", {}, child),
        this.cdp.send("Accessibility.enable", {}, child),
        this.cdp.send("Page.enable", {}, child),
      ]).catch(() => {});
      this.cdp.send("Runtime.runIfWaitingForDebugger", {}, child).catch(() => {});
    }));
    tab.unsubs.push(this.cdp.on("Target.detachedFromTarget", (p, sid) => {
      if (sid !== parentSid) return;
      for (const [f, c] of tab.oopifs) if (c === p.sessionId) tab.oopifs.delete(f);
    }));
  }

  private async ensureLive(tab: Tab) {
    if (tab.lifecycleState === "frozen") {
      await this.cdp.send("Page.setWebLifecycleState", { state: "active" }, tab.sessionId).catch(() => {});
      tab.lifecycleState = "live";
    }
  }

  async newTab(url = "about:blank"): Promise<Tab> {
    if (url !== "about:blank") this.assertUrlAllowed(url);
    const { targetId } = await this.cdp.send("Target.createTarget", { url: "about:blank" });
    this.current = await this.attach(targetId);
    if (url !== "about:blank") await this.goto(url);
    return this.current;
  }

  private tab(): Tab {
    if (!this.current) throw new Error("No open tab");
    return this.current;
  }
  send<T = any>(method: string, params: object = {}) { return this.cdp.send<T>(method, params, this.tab().sessionId); }

  private activeInflightCount(tab: Tab, since = 0): number {
    const now = Date.now();
    let active = 0;
    for (const [id, t] of tab.inflight) {
      if (now - t > 30_000) tab.inflight.delete(id);
      else if (t >= since && now - t < STALE_MS) active++;
    }
    return active;
  }

  /** After DOMContentLoaded: done at the load event or at 50 ms of script/XHR quiet, whichever comes first (cap 1 s). */
  private async pageReady(navStart: number) {
    const tab = this.tab();
    const end = Date.now() + 1000;
    while (true) {
      if (tab.fullLoadAt >= navStart) return;
      const now = Date.now();
      if (now >= end) return;
      const active = this.activeInflightCount(tab);
      if (active === 0) {
        const quietLeft = Math.max(0, 50 - (now - tab.lastNet));
        if (quietLeft === 0) return;
        const woke = await this.waitTab(tab, () => tab.fullLoadAt >= navStart || this.activeInflightCount(tab) > 0, Math.min(quietLeft, end - now));
        if (!woke && this.activeInflightCount(tab) === 0) return;
      } else {
        await this.waitTab(tab, () => tab.fullLoadAt >= navStart || this.activeInflightCount(tab) === 0, end - now);
      }
    }
  }

  async networkIdle(idleMs = 400, timeoutMs = 5000, since = 0) {
    const tab = this.tab();
    const end = Date.now() + timeoutMs;
    while (true) {
      const now = Date.now();
      const active = this.activeInflightCount(tab, 0);
      // Traffic that predates the action (since) needs no quiet window of its own.
      if (active === 0) {
        if (tab.lastNet < since) return true;
        const quietLeft = idleMs - (now - tab.lastNet);
        if (quietLeft <= 0) return true;
        if (now >= end) return false;
        const waitMs = Math.min(quietLeft, end - now);
        const woke = await this.waitTab(tab, () => this.activeInflightCount(tab, 0) > 0 || tab.lastNet > now, waitMs);
        if (!woke && this.activeInflightCount(tab, 0) === 0 && Date.now() - tab.lastNet >= idleMs) return true;
      } else {
        if (now >= end) return false;
        await this.waitTab(tab, () => this.activeInflightCount(tab, 0) === 0, Math.min(STALE_MS, end - now));
      }
    }
  }

  async goto(url: string, opts: { timeoutMs?: number } = {}) {
    if (!/^([a-z][a-z0-9+.-]*:\/\/|about:|data:|file:|javascript:|blob:)/i.test(url)) url = (/^(localhost|127\.|\[::1\])/.test(url) ? "http://" : "https://") + url;
    this.assertUrlAllowed(url);
    const tab = this.tab();
    await this.ensureLive(tab);
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const since = Date.now();
    const res = await this.send("Page.navigate", { url });
    if (res.errorText) throw new Error(`navigation failed: ${res.errorText} (${url})`);
    if (res.loaderId) {
      await this.waitTab(tab, () => tab.loadAt >= since, timeoutMs);
    }
    await this.pageReady(since);
    tab.refs = newRefTable(); tab.last = undefined; tab.cache = undefined;
    const info = await this.info();
    this.assertUrlAllowed(info.url);
    return info;
  }

  async info() {
    const tab = this.tab();
    // A renderer paused on alert/confirm/prompt cannot evaluate JS; the event-maintained
    // tab fields are still current, so callers (click, wait, snapshots) do not block.
    if (this.pendingDialog) return { url: tab.url, title: tab.title, webmcp: 0 };
    const r = await this.evaluate(`(() => {
      let wm = 0;
      const mc = navigator.modelContext || window.modelContext;
      if (mc) wm = Array.isArray(mc.tools) ? mc.tools.length : 1;
      else if (document.querySelector('script[type="application/webmcp+json"]')) wm = 1;
      return { url: location.href, title: document.title, webmcp: wm };
    })()`);
    if (r?.url) { tab.url = r.url; tab.title = r.title ?? tab.title; }
    return r as { url: string; title: string; webmcp?: number };
  }

  /** Fast event-tracked url/title for action receipts without an extra JS round-trip. */
  fastInfo() {
    const tab = this.tab();
    return { url: tab.url, title: tab.title };
  }

  async evaluate(expression: string, awaitPromise = true) {
    const tab = this.tab();
    await this.ensureLive(tab);
    const code = expression.trim();
    const bare = stripLiterals(code);
    const src = isExpression(code)
      ? code
      : isAsyncExpression(code) ? `(async () => (${code.replace(/;\s*$/, "")}))()`
      : /\bawait\b/.test(bare) || /\breturn\b/.test(bare) ? `(async () => { ${code} })()`
      : code;
    const r: any = await this.send("Runtime.evaluate", { expression: src, awaitPromise, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result?.value;
  }

  /** Cookies (all origins) + localStorage/sessionStorage across ALL open tabs/origins, as JSON. */
  async saveState(): Promise<SavedState> {
    const { cookies } = await this.send("Network.getAllCookies", {});
    const seen = new Set<string>();
    const origins: SavedOriginStorage[] = [];
    for (const tab of this.tabs.values()) {
      if (tab.lifecycleState === "frozen") continue;
      const r: any = await this.cdp.send("Runtime.evaluate", {
        expression: `(() => {
          try {
            if (!location.origin || location.origin === 'null') return null;
            return {
              origin: location.origin,
              local: Object.fromEntries(Object.entries(localStorage)),
              session: Object.fromEntries(Object.entries(sessionStorage)),
            };
          } catch { return null; }
        })()`,
        returnByValue: true,
      }, tab.sessionId).catch(() => null);
      const st = r?.result?.value;
      if (st && st.origin && !seen.has(st.origin)) {
        seen.add(st.origin);
        origins.push(st);
      }
    }
    return { version: 2, savedAt: new Date().toISOString(), cookies: cookies ?? [], origins };
  }

  /**
   * Restore saved state: cookies immediately; storage for each origin is written ONCE when that
   * origin is open (now or upon first navigation to that origin) — never overwriting refreshed
   * tokens on subsequent reloads.
   */
  async loadState(state: { cookies?: any[]; origins?: SavedOriginStorage[] }) {
    if (state.cookies?.length) {
      const cookies = state.cookies.map(({ size, session, ...c }: any) => (session || c.expires < 0 ? { ...c, expires: undefined } : c));
      await this.send("Network.setCookies", { cookies });
    }
    this.pendingOriginStorage.clear();
    let applied = 0;
    for (const o of state.origins ?? []) {
      if (!o.origin || o.origin === "null") continue;
      this.pendingOriginStorage.set(o.origin, { local: o.local ?? {}, session: o.session ?? {} });
      for (const tab of this.tabs.values()) {
        if (tab.url && tab.url.startsWith(o.origin)) {
          await this.applyPendingOriginStorage(tab, tab.url);
          if (!this.pendingOriginStorage.has(o.origin)) { applied++; break; }
        }
      }
    }
    return { cookies: state.cookies?.length ?? 0, origins: state.origins?.length ?? 0, applied };
  }

  /**
   * Snapshot; with `diff`, only lines that changed since this tab's previous snapshot of the same
   * page and option set. `full` forces a full snapshot and resets the baseline; `json` returns the
   * compact machine-applicable form (`full` | `unchanged` | `delta` + revision).
   */
  async snapshot(opts: SnapshotOptions & { diff?: boolean; full?: boolean; json?: boolean; cacheMs?: number; selector?: string; rootRef?: string; focus?: string; budget?: number; priority?: "interactive" | "content"; profile?: boolean } = {}) {
    const tab = this.tab();
    const prof = opts.profile ? new PhaseProfiler() : undefined;
    await this.ensureLive(tab);
    if (this.pendingDialog) return `dialog pending: ${this.pendingDialog.type}: ${this.pendingDialog.message} — use mb dialog accept|dismiss`;
    const ttl = opts.cacheMs ?? snapshotCacheMs();
    const verify = !opts.full && !opts.selector && !opts.rootRef && !opts.viewportOnly && !opts.focus && !opts.budget;
    const sig = JSON.stringify([!!opts.interactive, opts.maxText ?? 80, opts.maxLines ?? DEFAULT_MAX_LINES, opts.compact ?? null, opts.maxInline ?? null, opts.maxProse ?? null, !!opts.viewportOnly, opts.selector ?? null, opts.rootRef ?? null]);
    let preVersion: string | undefined;
    if (verify && !this.dialogs.length) {
      const cached = tab.cache;
      const candidate = ttl > 0 || opts.diff || opts.json ? cached?.version : undefined;
      preVersion = prof
        ? await prof.measure("docVersion", () => this.docVersion(candidate))
        : await this.docVersion(candidate);
      if (preVersion !== undefined && cached?.sig === sig && cached === tab.cache && tab.last && !this.dialogs.length && preVersion === cached.version
          && (opts.diff || opts.json || Date.now() - cached.at < ttl)) {
        const revision = tab.last.rev = ++tab.rev;
        if (prof) { prof.addCounter("cacheHit", 1); this.lastProfile = prof.summary(); }
        if (opts.diff) return opts.json ? JSON.stringify({ kind: "unchanged", revision }) : `unchanged rev ${revision}`;
        if (opts.json) return JSON.stringify({ kind: "full", revision, tree: tab.last.lines.join("\n") });
        return cached.text;
      }
    }
    const previousVersion = tab.cache?.version;
    tab.cache = undefined;

    let roots: Set<number> | undefined;
    if (opts.rootRef) {
      const el = await this.resolve(opts.rootRef);
      roots = new Set([el.bid]);
    } else if (opts.selector) {
      const bids = await this.queryAllCss(opts.selector, { sid: tab.sessionId });
      if (!bids.length) throw new ActionError("not_found", `snapshot --selector matched nothing: ${opts.selector}`);
      roots = new Set(bids);
    }

    const snapOpts: SnapshotOptions = {
      ...opts,
      roots,
      viewportSize: tab.viewport,
      docEpoch: tab.docEpoch,
      axIndex: tab.axIndex,
    };

    const captureOrPatch = async (): Promise<{ text: string; refCount: number; lines: number }> => {
      const canTryIncremental =
        !!preVersion && !!previousVersion && preVersion.split(":")[0] === previousVersion.split(":")[0] &&
        !opts.full &&
        !opts.selector &&
        !opts.rootRef &&
        !opts.viewportOnly &&
        !tab.oopifs.size &&
        !tab.dirtyFullRebuild &&
        !!tab.lastDoc &&
        tab.lastDoc.epoch === tab.docEpoch &&
        tab.dirtyBackendIds.size > 0 &&
        tab.dirtyBackendIds.size <= 16;

      if (canTryIncremental && tab.lastDoc) {
        const dirtyBids = Array.from(tab.dirtyBackendIds);
        let allPatched = true;
        for (const bid of dirtyBids) {
          try {
            const partial = await this.cdp.send<{ nodes?: any[] }>(
              "Accessibility.getPartialAXTree",
              { backendNodeId: bid, fetchRelatives: false },
              tab.sessionId,
            );
            const nodes = partial.nodes ?? [];
            if (!nodes.length || !patchCapturedDocNode(tab.lastDoc, bid, nodes)) {
              allPatched = false;
              break;
            }
            const rootNode = nodes.find((n: any) => n.backendDOMNodeId === bid);
            if (rootNode) {
              const mapped = nodes.map((n: any) => ({
                nodeId: String(n.nodeId),
                backendDOMNodeId: n.backendDOMNodeId,
                parentId: n.parentId ? String(n.parentId) : undefined,
                childIds: Array.isArray(n.childIds) ? n.childIds.map(String) : undefined,
                role: n.role?.value,
                name: n.name?.value === undefined ? undefined : String(n.name.value),
                value: n.value?.value === undefined ? undefined : String(n.value.value),
                ignored: n.ignored,
              }));
              tab.axIndex.patchSubtree(tab.docEpoch, String(rootNode.nodeId), mapped);
            }
          } catch {
            allPatched = false;
            break;
          }
        }
        if (allPatched) {
          tab.dirtyBackendIds.clear();
          return renderSnapshotDoc(tab.lastDoc, tab.refs, snapOpts);
        }
        // Safe fallback to full rebuild if any partial patch failed
        tab.dirtyFullRebuild = true;
        tab.dirtyBackendIds.clear();
      }

      const full = await takeSnapshot(this.cdp, tab.sessionId, tab.refs, snapOpts, tab.oopifs);
      if (full.doc && !opts.selector && !opts.rootRef && !opts.viewportOnly) {
        tab.lastDoc = full.doc;
        tab.dirtyFullRebuild = false;
        tab.dirtyBackendIds.clear();
        if (preVersion) await this.syncDomNodeMap(tab);
      }
      return full;
    };

    const [res, { url, title, webmcp }] = await Promise.all([
      prof ? prof.measure("takeSnapshot", captureOrPatch) : captureOrPatch(),
      prof ? prof.measure("info", () => this.info()) : this.info(),
    ]);
    const extra: string[] = [];
    if (this.dialogs.length) extra.push(`dialogs: ${this.dialogs.splice(0).join(" | ")}`);
    if (webmcp) extra.push(`webmcp: tools available (run \`mb webmcp list\`)`);
    const head = `# ${title} — ${url}\n${extra.length ? extra.join("\n") + "\n" : ""}`;
    const treeText = (opts.focus || opts.budget)
      ? (prof
        ? await prof.measure("rank", async () => rankSnapshotLines(res.text, { focus: opts.focus, budgetTokens: opts.budget, priority: opts.priority }).text)
        : rankSnapshotLines(res.text, { focus: opts.focus, budgetTokens: opts.budget, priority: opts.priority }).text)
      : res.text;
    const key = JSON.stringify([
      url, !!opts.interactive, opts.maxText ?? 80, opts.maxLines ?? DEFAULT_MAX_LINES,
      opts.compact ?? null, opts.maxInline ?? null, opts.maxProse ?? null,
      !!opts.viewportOnly, opts.selector ?? null, opts.rootRef ?? null,
      opts.focus ?? null, opts.budget ?? null, opts.priority ?? null,
    ]);
    const lines = treeText.split("\n");
    const prev = !opts.full && tab.last?.key === key ? tab.last : undefined;
    const rev = ++tab.rev;
    tab.last = { key, lines, rev };
    if (this.traceActive && this.flightRecorder) {
      this.flightRecorder.record({
        commandId: `snap-${rev}`,
        revision: rev,
        kind: "snapshot",
        summary: `${lines.length} lines, ${res.refCount} refs`,
        url,
        ok: true,
      });
    }
    if (preVersion !== undefined && !extra.length && !opts.focus && !opts.budget && await this.docVersion() === preVersion && tab.last?.rev === rev) {
      tab.cache = { at: Date.now(), version: preVersion, sig, text: head + treeText };
    }
    const finalize = (result: string) => {
      if (prof) {
        prof.addCounter("refs", res.refCount);
        prof.addCounter("lines", lines.length);
        prof.addCounter("outputBytes", Buffer.byteLength(result));
        this.lastProfile = prof.summary();
      }
      return result;
    };
    if (opts.diff && prev) {
      if (opts.json) {
        const computeJsonDiff = () => {
          const change: TreeChange = treeChange(prev.lines, lines);
          if (change.deleteCount === 0 && change.lines.length === 0) {
            return JSON.stringify({ kind: "unchanged", revision: rev });
          }
          if (change.lines.length < lines.length) {
            const delta = JSON.stringify({ kind: "delta", baseRevision: prev.rev, revision: rev, treeChange: change });
            const full = JSON.stringify({ kind: "full", revision: rev, tree: treeText });
            return Buffer.byteLength(delta) < Buffer.byteLength(full) * 0.7 ? delta : full;
          }
          return undefined;
        };
        const out = prof ? await prof.measure("diff", async () => computeJsonDiff()) : computeJsonDiff();
        if (out !== undefined) return finalize(out);
      } else {
        const computeTextDiff = () => {
          // Bound Myers edit distance so full-page churn bails in <1 ms instead of allocating tens of MB.
          const maxD = Math.max(64, Math.ceil(Math.max(prev.lines.length, lines.length) * 0.7));
          const d = renderDiff(prev.lines, lines, { maxD });
          if (!d.aborted) {
            if (!d.added && !d.removed) {
              return `unchanged rev ${rev}${extra.length ? `\n${extra.join("\n")}` : ""}`;
            }
            if (d.text.length < treeText.length * 0.7) {
              return `${head}(diff rev ${prev.rev}→${rev}: +${d.added} -${d.removed}, ${d.same} unchanged)\n${d.text}`;
            }
          }
          return undefined;
        };
        const out = prof ? await prof.measure("diff", async () => computeTextDiff()) : computeTextDiff();
        if (out !== undefined) return finalize(out);
      }
    }
    if (opts.json) return finalize(JSON.stringify({ kind: "full", revision: rev, tree: treeText }));
    return finalize(head + treeText);
  }

  /** Populate frontend DOM nodeId -> backendDOMNodeId map so CDP DOM.* events resolve accurately (#19). */
  private async syncDomNodeMap(tab: Tab): Promise<void> {
    if (!tab.lastDoc || tab.lastDoc.main.nodes.length > 15_000) {
      tab.dirtyFullRebuild = true;
      return;
    }
    try {
      await this.cdp.send("DOM.enable", {}, tab.sessionId);
      const { root } = await this.cdp.send<{ root?: any }>("DOM.getDocument", { depth: -1, pierce: false }, tab.sessionId);
      tab.domNodeToBackend.clear();
      if (!root) return;
      const stack = [root];
      while (stack.length) {
        const n = stack.pop();
        if (!n) continue;
        if (typeof n.nodeId === "number" && typeof n.backendNodeId === "number") {
          tab.domNodeToBackend.set(n.nodeId, n.backendNodeId);
        }
        if (Array.isArray(n.children)) {
          for (const c of n.children) stack.push(c);
        }
      }
    } catch {
      tab.dirtyFullRebuild = true;
    }
  }

  /** Fetch partial AX subtrees via CDP Accessibility.getPartialAXTree and patch dirty roots in SnapshotIndex (#19). */
  async patchDirtyAXSubtrees(tab = this.tab()): Promise<number> {
    if (tab.axIndex.needsFullRebuild(tab.docEpoch)) return 0;
    const roots = tab.axIndex.coalescedDirtyRoots();
    if (!roots.length) return 0;
    let patched = 0;
    for (const rootId of roots) {
      const node = tab.axIndex.getNode(rootId);
      if (!node?.backendDOMNodeId) {
        tab.axIndex.reset(tab.docEpoch);
        return patched;
      }
      try {
        const res = await this.cdp.send<{ nodes?: any[] }>(
          "Accessibility.getPartialAXTree",
          { backendNodeId: node.backendDOMNodeId, fetchRelatives: false },
          tab.sessionId,
        );
        const mapped = (res.nodes ?? []).map((n: any) => ({
          nodeId: String(n.nodeId),
          backendDOMNodeId: n.backendDOMNodeId,
          parentId: n.parentId ? String(n.parentId) : undefined,
          childIds: Array.isArray(n.childIds) ? n.childIds.map(String) : undefined,
          role: n.role?.value,
          name: n.name?.value === undefined ? undefined : String(n.name.value),
          value: n.value?.value === undefined ? undefined : String(n.value.value),
          ignored: n.ignored,
        }));
        if (mapped.length && tab.axIndex.patchSubtree(tab.docEpoch, rootId, mapped)) {
          patched++;
        } else {
          tab.axIndex.reset(tab.docEpoch);
          return patched;
        }
      } catch {
        tab.axIndex.reset(tab.docEpoch);
        return patched;
      }
    }
    return patched;
  }

  /** Mark a backendDOMNodeId dirty on the active tab's SnapshotIndex (#19). */
  markAXNodeDirty(backendNodeId: number): void {
    this.tab().axIndex.markDirty(backendNodeId);
  }

  /** Current tab's bounded AX SnapshotIndex stats (#19). */
  snapshotIndexStats(): SnapshotIndexStats {
    return this.tab().axIndex.stats();
  }

  /** Execute a revision-guarded batch of steps with optional single final snapshot (#25). */
  async runBatch(
    steps: GuardedStep[],
    opts: { expectedRevision?: number; observe?: boolean; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<GuardedBatchResult> {
    return runGuardedBatch(steps, {
      expectedRevision: opts.expectedRevision,
      currentRevision: () => this.tab().rev,
      finalObservation: opts.observe ? () => this.snapshot() : undefined,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
    });
  }

  /** Extract structured fields in a single browser round trip (#23). */
  async query(rootSelector: string, fields: (string | QueryFieldSpec)[], opts: QueryOptions = {}): Promise<Record<string, string | null>[]> {
    const tab = this.tab();
    await this.ensureLive(tab);
    const specs = fields.map((f) => (typeof f === "string" ? parseFieldSpec(f) : f));
    const expr = buildQueryExpression(rootSelector, specs, opts);
    const res = await this.evaluate(expr);
    return Array.isArray(res) ? res : [];
  }

  /** Observe scoped selector/page text changes via event-driven MutationObserver + CDP Runtime.addBinding (#21). */
  async observe(opts: {
    selector?: string;
    count?: number;
    intervalMs?: number;
    timeoutMs?: number;
    onEvent?: (ev: ObserveEvent<string>) => void | Promise<void>;
    streamOnly?: boolean;
    signal?: AbortSignal;
  } = {}): Promise<ObserveEvent<string>[]> {
    const tab = this.tab();
    await this.ensureLive(tab);
    const selector = opts.selector?.trim() || "";
    const targetCount = Math.max(1, Math.floor(opts.count ?? 2));
    const timeoutMs = Math.max(100, Math.floor(opts.timeoutMs ?? 5000));
    const obsId = `obs_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const topic = `${tab.targetId}:${selector || "body"}:${obsId}`;
    const collected: ObserveEvent<string>[] = [];

    await this.cdp.send("Runtime.addBinding", { name: "__monadObserveEmit" }, tab.sessionId);

    return new Promise<ObserveEvent<string>[]>((resolve) => {
      let finished = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unsubBinding: (() => void) | undefined;

      const finish = () => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        opts.signal?.removeEventListener("abort", finish);
        unsubBinding?.();
        sub.unsubscribe();
        void this.evaluate(`(() => { const m = window.__monadObservers; if (m && m[${JSON.stringify(obsId)}]) { m[${JSON.stringify(obsId)}].disconnect(); delete m[${JSON.stringify(obsId)}]; } })()`).catch(() => {});
        resolve(collected);
      };

      let delivered = 0;
      const sub = this.observeHub.subscribe(topic, async (ev) => {
        if (!opts.streamOnly) collected.push(ev);
        try { await opts.onEvent?.(ev); } finally {
          if (++delivered >= targetCount) finish();
        }
      });

      unsubBinding = this.cdp.on("Runtime.bindingCalled", (p: any, sid?: string) => {
        if (sid !== tab.sessionId || p?.name !== "__monadObserveEmit") return;
        try {
          const msg = JSON.parse(String(p.payload ?? "{}"));
          if (msg.id !== obsId) return;
          this.observeHub.publish(topic, String(msg.value ?? ""));
        } catch { /* ignore malformed */ }
      });

      if (opts.signal?.aborted) { finish(); return; }
      opts.signal?.addEventListener("abort", finish, { once: true });
      timer = setTimeout(finish, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();

      const setupExpr = `(() => {
        const obsId = ${JSON.stringify(obsId)};
        const sel = ${JSON.stringify(selector)};
        const read = () => {
          const el = sel ? document.querySelector(sel) : document.body;
          return el ? (el.innerText ?? el.textContent ?? "").trim() : "";
        };
        const emit = () => {
          try { window.__monadObserveEmit(JSON.stringify({ id: obsId, value: read() })); } catch {}
        };
        const mo = new MutationObserver(() => emit());
        mo.observe(document.documentElement || document, { subtree: true, childList: true, characterData: true, attributes: true });
        window.__monadObservers = window.__monadObservers || {};
        window.__monadObservers[obsId] = mo;
        emit();
      })()`;
      void this.evaluate(setupExpr).catch(() => finish());
    });
  }

  /** Raw snapshot text with no header or diff bookkeeping (used by `diff url` and baseline diffs). */
  async snapshotText(opts: SnapshotOptions = {}): Promise<string> {
    const tab = this.tab();
    tab.cache = undefined;
    return (await takeSnapshot(this.cdp, tab.sessionId, tab.refs, { ...opts, viewportSize: tab.viewport, docEpoch: tab.docEpoch }, tab.oopifs)).text;
  }

  /** CSSOM, nested documents and shadow trees can change without a document mutation. */
  private async docVersion(candidate?: string): Promise<string | undefined> {
    const tab = this.tab();
    if (tab.oopifs.size) return undefined;
    const epoch = tab.docEpoch;
    try {
      const v = await this.evaluate(`
        if (document.readyState !== 'complete' || document.styleSheets.length || document.adoptedStyleSheets.length
            || document.querySelector('iframe,frame,object,embed,video,audio,svg') || document.getAnimations().length
            || navigator.modelContext || window.modelContext) return null;
        if (!window.__monadObs) {
          const o = { n: 0, labels: 0, id: Math.random().toString(36).slice(2), mo: new MutationObserver(records => {
            if (records.every(r => r.attributeName === 'aria-label') && !document.querySelector('[aria-labelledby],[aria-describedby]')) o.labels++;
            else o.n++;
          }) };
          o.mo.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
          const bump = () => { o.n++; };
          for (const ev of ["input", "change", "focus", "blur", "scroll", "resize", "visibilitychange"]) {
            window.addEventListener(ev, bump, { capture: true, passive: true });
          }
          window.__monadObs = o;
        }
        const controls = Array.from(document.querySelectorAll('input,textarea,select,option'), e =>
          [e.value, e.checked, e.indeterminate, e.selected, e.selectedIndex, e.validationMessage]);
        return { labels: window.__monadObs.labels, state: JSON.stringify([
          location.href, document.title, window.__monadObs.id, window.__monadObs.n,
          document.visibilityState, scrollX, scrollY, innerWidth, innerHeight, devicePixelRatio, controls]) };
      `);
      if (typeof v?.state !== "string") return undefined;
      // Silent control changes must invalidate partial reads, even alongside a label edit.
      const version = `${epoch}|${createHash("sha256").update(v.state).digest("hex")}:${v.labels}`;
      // Check for shadow roots on every possible hit, not on misses. Removing a host
      // changes the document mutation counter, so a detached tree cannot be reused.
      if (candidate !== version) return version;
      // JS shadowRoot misses closed roots. Ignore Chrome's own form-control internals.
      const { root } = await this.cdp.send("DOM.getDocument", { depth: -1, pierce: true }, tab.sessionId);
      if (epoch !== tab.docEpoch || tab.oopifs.size) return undefined;
      const pending = [root];
      while (pending.length) {
        const node = pending.pop();
        if (node.shadowRoots?.some((r: any) => r.shadowRootType !== "user-agent")) return undefined;
        for (const child of node.children ?? []) pending.push(child);
      }
      return version;
    } catch { return undefined; }
  }

  /**
   * Resolve a target to a backendNodeId. Accepts `@N` refs, `text=Label`, `role=button[:name]`, or CSS.
   * Refs self-heal within the same document only when unambiguous; refs from a replaced document fail fast.
   */
  async resolve(target: string, verify = true): Promise<El> {
    const tab = this.tab();
    const top = (bid: number): El => ({ sid: tab.sessionId, bid });
    const t = target.trim();
    const m = /^@?e?(\d+)$/.exec(t);
    if (m) {
      const n = Number(m[1]);
      const ref = tab.refs.byRef.get(n);
      if (!ref) throw new ActionError("stale_ref", `unknown ref @${n} — take a fresh snapshot`, { stage: "pre_dispatch" });
      if (ref.epoch !== undefined && ref.epoch !== tab.docEpoch) {
        throw new ActionError("stale_ref", `@${n} (${ref.role} "${ref.name}") is from a previous document — take a fresh snapshot`, { stage: "pre_dispatch" });
      }
      if (!verify || await this.isAttached(ref.el)) return ref.el;
      // Self-heal by role + name (top document only).
      let healed = ref.name && !ref.el.owner ? await this.queryAX(ref.name, ref.role === "clickable" ? undefined : ref.role) : [];
      // Hydration often upgrades a text field's role (searchbox → combobox): try its siblings in the family.
      const TEXT_ROLES = ["textbox", "searchbox", "combobox"];
      if (!healed.length && ref.name && !ref.el.owner && TEXT_ROLES.includes(ref.role))
        for (const r of TEXT_ROLES) if (r !== ref.role && (healed = await this.queryAX(ref.name, r)).length) break;
      let pick: number | undefined;
      if (healed.length === 1) {
        pick = healed[0];
      } else if (healed.length > 1) {
        // Safe disambiguation: match by hint first (testid / #id / name), else only accept ordinal when total count didn't change.
        if (ref.hint) {
          const matched = await this.matchByHint(healed, ref.hint, tab.sessionId);
          if (matched.length === 1) pick = matched[0];
        }
        if (pick === undefined && ref.count !== undefined && healed.length === ref.count && ref.ord !== undefined && ref.ord < healed.length) {
          pick = healed[ref.ord];
        }
        if (pick === undefined) {
          throw new ActionError("ambiguous", `@${n} (${ref.role} "${ref.name}") re-rendered ambiguously (${healed.length} matches) — take a fresh snapshot`);
        }
      }
      if (pick !== undefined) {
        tab.cache = undefined;
        tab.refs.byBackend.delete(elKey(ref.el));
        ref.el = top(pick);
        tab.refs.byBackend.set(elKey(ref.el), n);
        return ref.el;
      }
      throw new ActionError("stale_ref", `@${n} (${ref.role} "${ref.name}") is gone from the page — take a fresh snapshot`, { stage: "pre_dispatch" });
    }
    const topDoc: DocRef = { sid: tab.sessionId };
    const loc = /^(label|placeholder|alt|title|testid|nth)=([\s\S]+)$/.exec(t);
    if (loc) {
      const hit = await this.findByLocator(loc[1], loc[2], topDoc);
      if (!hit) throw new ActionError("not_found", `no element matches ${loc[1]}=${loc[2]}`, { stage: "pre_dispatch" });
      return hit;
    }
    if (t.startsWith("text~=")) {
      const name = t.slice(6);
      const hit = await this.findInFrames(name, undefined, topDoc, true);
      if (!hit) throw new ActionError("not_found", `no element containing "${name}"`, { stage: "pre_dispatch" });
      return hit;
    }
    if (t.startsWith("text=")) {
      const name = t.slice(5);
      const hit = await this.findInFrames(name, undefined, topDoc);
      if (!hit) throw new ActionError("not_found", `no element named "${name}"`, { stage: "pre_dispatch" });
      return hit;
    }
    const rm = /^role=([\w-]+)(?::(.+))?$/.exec(t);
    if (rm) {
      const hit = await this.findInFrames(rm[2], rm[1], topDoc);
      if (!hit) throw new ActionError("not_found", `no ${rm[1]}${rm[2] ? ` named "${rm[2]}"` : ""}`, { stage: "pre_dispatch" });
      return hit;
    }
    const topBid = await this.queryCss(t, topDoc);
    if (topBid !== undefined) return top(topBid);
    for (const d of await this.frameDocs()) {
      if (d.sid === tab.sessionId && d.frameId === undefined) continue;
      const bid = await this.queryCss(t, d);
      if (bid !== undefined) return this.elFor(bid, d);
    }
    throw new ActionError("not_found", `no element matches selector: ${t}`, { stage: "pre_dispatch" });
  }

  private async matchByHint(bids: number[], hint: string, sid: string): Promise<number[]> {
    const out: number[] = [];
    for (const bid of bids) {
      const ok = await this.callOn({ sid, bid }, `function(h) {
        if (h.startsWith('testid=')) return this.getAttribute('data-testid') === h.slice(7) || this.getAttribute('data-test-id') === h.slice(7);
        if (h.startsWith('#')) return this.id === h.slice(1);
        if (h.startsWith('name=')) return this.getAttribute('name') === h.slice(5);
        return false;
      }`, [hint]).catch(() => false);
      if (ok) out.push(bid);
    }
    return out;
  }

  private elFor(bid: number, d: DocRef): El { return { sid: d.sid, bid, owner: d.owner }; }

  /** Query the top document, then fall back to every frame document. */
  private async findInFrames(name: string | undefined, role: string | undefined, topDoc: DocRef, fuzzy = false): Promise<El | undefined> {
    const topIds = await this.queryAX(name, role, topDoc, fuzzy);
    if (topIds.length) return this.elFor(topIds[0], topDoc);
    for (const d of await this.frameDocs()) {
      if (d.sid === topDoc.sid && d.frameId === undefined) continue;
      const ids = await this.queryAX(name, role, d, fuzzy);
      if (ids.length) return this.elFor(ids[0], d);
    }
    return undefined;
  }

  /** `label=`, `placeholder=`, `alt=`, `title=`, `testid=` and `nth=N:selector` targets, piercing open Shadow DOM and frames. */
  private async findByLocator(kind: string, value: string, topDoc: DocRef): Promise<El | undefined> {
    let expr: string;
    if (kind === "nth") {
      const m = /^(-?\d+):([\s\S]+)$/.exec(value);
      if (!m) throw new Error(`usage: nth=<index>:<css selector>`);
      const n = Number(m[1]);
      const index = n < 0 ? `a.length + (${n})` : String(n);
      expr = `(() => { ${DEEP_SHADOW_HELPER} const a = __mbDeepAll(document, ${JSON.stringify(m[2])}); return a[${index}] ?? null; })()`;
    } else if (kind === "label") {
      expr = `(() => {
        ${DEEP_SHADOW_HELPER}
        const v = ${JSON.stringify(value)};
        const norm = (e) => (e.textContent || '').replace(/\\s+/g, ' ').trim();
        const all = __mbDeepAll(document, 'label');
        const hit = all.find(e => norm(e) === v) || all.find(e => norm(e).includes(v));
        if (!hit) return null;
        if (hit.control) return hit.control;
        if (hit.htmlFor) {
          const root = hit.getRootNode?.() || document;
          return root.getElementById?.(hit.htmlFor) || document.getElementById(hit.htmlFor) || hit;
        }
        return hit.querySelector('input,select,textarea,button') || hit;
      })()`;
    } else {
      const attr = kind === "testid" ? "data-testid" : kind;
      expr = `(() => {
        ${DEEP_SHADOW_HELPER}
        const v = ${JSON.stringify(value)};
        const all = __mbDeepAll(document, ${JSON.stringify("[" + attr + "]")});
        const hit = all.find(e => e.getAttribute(${JSON.stringify(attr)}) === v) || all.find(e => (e.getAttribute(${JSON.stringify(attr)}) || '').includes(v));
        return hit ?? null;
      })()`;
    }
    const topBid = await this.queryExpr(expr, topDoc);
    if (topBid !== undefined) return this.elFor(topBid, topDoc);
    for (const d of await this.frameDocs()) {
      if (d.sid === topDoc.sid && d.frameId === undefined) continue;
      const bid = await this.queryExpr(expr, d);
      if (bid !== undefined) return this.elFor(bid, d);
    }
    return undefined;
  }

  private async frameDocs(): Promise<DocRef[]> {
    const tab = this.tab();
    const mainSid = tab.sessionId;
    const docs: DocRef[] = [{ sid: mainSid }];
    const sessionOwner = new Map<string, El | undefined>([[mainSid, undefined]]);
    const seenFrames = new Set<string>();
    const visit = async (sid: string, tree: any, owner: El | undefined, depth: number) => {
      if (depth > 4) return;
      for (const child of tree?.childFrames ?? []) {
        const fid = child.frame.id as string;
        if (seenFrames.has(fid)) continue;
        seenFrames.add(fid);
        let bid = 0;
        try { ({ backendNodeId: bid } = await this.cdp.send<any>("DOM.getFrameOwner", { frameId: fid }, sid)); } catch { /* detached mid-resolve */ }
        const childOwner: El = { sid, bid, owner };
        const oopSid = tab.oopifs.get(fid);
        if (oopSid) {
          sessionOwner.set(oopSid, childOwner);
          docs.push({ sid: oopSid, owner: childOwner });
          const t = await this.cdp.send<any>("Page.getFrameTree", {}, oopSid).catch(() => null);
          await visit(oopSid, t?.frameTree, childOwner, depth + 1);
        } else {
          docs.push({ sid, frameId: fid, owner: childOwner });
          await visit(sid, child, childOwner, depth + 1);
        }
      }
    };
    const mainTree = await this.cdp.send<any>("Page.getFrameTree", {}, mainSid).catch(() => null);
    await visit(mainSid, mainTree?.frameTree, undefined, 0);
    for (const [fid, oopSid] of tab.oopifs) {
      if (seenFrames.has(fid)) continue;
      seenFrames.add(fid);
      let hostSid: string | undefined;
      let bid = 0;
      for (const cand of [mainSid, ...sessionOwner.keys()]) {
        try { const r = await this.cdp.send<any>("DOM.getFrameOwner", { frameId: fid }, cand); if (r?.backendNodeId) { hostSid = cand; bid = r.backendNodeId; break; } } catch { /* not in this session */ }
      }
      const owner: El | undefined = hostSid ? { sid: hostSid, bid, owner: sessionOwner.get(hostSid) } : undefined;
      sessionOwner.set(oopSid, owner);
      docs.push({ sid: oopSid, owner });
      const t = await this.cdp.send<any>("Page.getFrameTree", {}, oopSid).catch(() => null);
      await visit(oopSid, t?.frameTree, owner, 1);
    }
    return docs;
  }

  private async isAttached(el: El) {
    try {
      const { object } = await this.cdp.send("DOM.resolveNode", { backendNodeId: el.bid }, el.sid);
      if (!object?.objectId) return false;
      try {
        const r: any = await this.cdp.send("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: "function(){return this.isConnected}", returnByValue: true }, el.sid);
        return r.result?.value === true;
      } finally {
        this.cdp.send("Runtime.releaseObject", { objectId: object.objectId }, el.sid).catch(() => {});
      }
    } catch { return false; }
  }

  /** Accessible-name (+ role) lookup in one document, visible nodes first. `fuzzy` matches substrings. */
  private async queryAX(name?: string, role?: string, doc: DocRef = { sid: this.tab().sessionId }, fuzzy = false): Promise<number[]> {
    let nodes: any[];
    if (doc.frameId || fuzzy) {
      const r = await this.cdp.send<any>("Accessibility.getFullAXTree", doc.frameId ? { frameId: doc.frameId } : {}, doc.sid);
      const want = name === undefined ? undefined : normText(name);
      nodes = (r.nodes ?? []).filter((n: any) => {
        const got = normText(n.name?.value);
        return (role === undefined || (n.role?.value ?? "").toLowerCase() === role.toLowerCase()) &&
          (want === undefined || (fuzzy ? got.toLowerCase().includes(want.toLowerCase()) : got === want));
      });
    } else {
      const params: any = {};
      const { root } = await this.cdp.send<any>("DOM.getDocument", { depth: 0 }, doc.sid);
      params.backendNodeId = root.backendNodeId;
      if (name) params.accessibleName = name;
      if (role) params.role = role;
      nodes = (await this.cdp.send<any>("Accessibility.queryAXTree", params, doc.sid)).nodes ?? [];
    }
    const NON_ELEMENT = new Set(["StaticText", "InlineTextBox", "LineBreak", "none", "presentation"]);
    const ids: number[] = nodes
      .filter((n: any) => !n.ignored && n.backendDOMNodeId && !NON_ELEMENT.has(n.role?.value ?? ""))
      .map((n: any) => n.backendDOMNodeId);
    const visible: number[] = [];
    for (const id of ids) { try { const { quads } = await this.cdp.send<any>("DOM.getContentQuads", { backendNodeId: id }, doc.sid); if (quads?.length) visible.push(id); } catch { /* hidden */ } }
    return visible.length ? visible : ids;
  }

  /** Evaluate an expression that returns an element, and return its backendNodeId (isolated world for frames). */
  private async queryExpr(expr: string, doc: DocRef): Promise<number | undefined> {
    let contextId: number | undefined;
    if (doc.frameId) {
      const w = await this.cdp.send<any>("Page.createIsolatedWorld", { frameId: doc.frameId, worldName: "monad-resolve" }, doc.sid).catch(() => null);
      contextId = w?.executionContextId;
      if (!contextId) return undefined;
    }
    const r: any = await this.cdp.send<any>("Runtime.evaluate", { expression: expr, contextId, returnByValue: false }, doc.sid).catch(() => null);
    const objectId = r?.result?.objectId;
    if (!objectId) return undefined;
    try {
      const { node } = await this.cdp.send<any>("DOM.describeNode", { objectId }, doc.sid);
      return node?.backendNodeId;
    } catch { return undefined; }
    finally { this.cdp.send("Runtime.releaseObject", { objectId }, doc.sid).catch(() => {}); }
  }

  /** `document.querySelector` piercing open Shadow DOM when needed, returned as a backendNodeId. */
  private queryCss(selector: string, doc: DocRef): Promise<number | undefined> {
    return this.queryExpr(`(() => { ${DEEP_SHADOW_HELPER} return __mbDeepOne(document, ${JSON.stringify(selector)}); })()`, doc);
  }

  /** All matching elements for a CSS selector (piercing open Shadow DOM), as backendNodeIds. */
  private async queryAllCss(selector: string, doc: DocRef): Promise<number[]> {
    const r: any = await this.cdp.send<any>("Runtime.evaluate", {
      expression: `(() => { ${DEEP_SHADOW_HELPER} return __mbDeepAll(document, ${JSON.stringify(selector)}); })()`,
      returnByValue: false,
    }, doc.sid).catch(() => null);
    const arrId = r?.result?.objectId;
    if (!arrId) return [];
    const out: number[] = [];
    try {
      const props = await this.cdp.send<any>("Runtime.getProperties", { objectId: arrId, ownProperties: true }, doc.sid);
      for (const p of props.result ?? []) {
        if (!/^\d+$/.test(p.name) || !p.value?.objectId) continue;
        try {
          const { node } = await this.cdp.send<any>("DOM.describeNode", { objectId: p.value.objectId }, doc.sid);
          if (node?.backendNodeId) out.push(node.backendNodeId);
        } catch { /* ignore */ }
      }
    } finally {
      this.cdp.send("Runtime.releaseObject", { objectId: arrId }, doc.sid).catch(() => {});
    }
    return out;
  }

  private async sendInput(method: string, params: any, timeoutMs = 2000) {
    try { await this.cdp.send(method, params, this.tab().sessionId, timeoutMs); }
    catch (e) {
      if (this.pendingDialog) return;
      throw e;
    }
  }

  private async objectId(el: El) {
    const { object } = await this.cdp.send("DOM.resolveNode", { backendNodeId: el.bid }, el.sid);
    if (!object?.objectId) throw new ActionError("stale_ref", "element is no longer attached — take a fresh snapshot");
    return object.objectId as string;
  }

  async callOn(el: El, fn: string, args: unknown[] = []) {
    const objectId = await this.objectId(el);
    try {
      const r: any = await this.cdp.send("Runtime.callFunctionOn", {
        objectId, functionDeclaration: fn, arguments: args.map((value) => ({ value })), returnByValue: true, awaitPromise: true,
      }, el.sid);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result?.value;
    } finally {
      this.cdp.send("Runtime.releaseObject", { objectId }, el.sid).catch(() => {});
    }
  }

  private async rootOffset(el: El): Promise<{ x: number; y: number }> {
    let o = el.owner;
    while (o && o.sid === el.sid) o = o.owner;
    return o ? this.contentOrigin(o) : { x: 0, y: 0 };
  }
  private async contentOrigin(frameEl: El): Promise<{ x: number; y: number }> {
    const { model } = await this.cdp.send<any>("DOM.getBoxModel", { backendNodeId: frameEl.bid }, frameEl.sid);
    const off = await this.rootOffset(frameEl);
    return { x: model.content[0] + off.x, y: model.content[1] + off.y };
  }
  private async scrollIntoView(el: El) {
    const chain: El[] = [];
    for (let o = el.owner; o; o = o.owner) chain.unshift(o);
    for (const e of [...chain, el]) await this.cdp.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: e.bid }, e.sid).catch(() => {});
  }

  private async quadCenter(el: El): Promise<{ x: number; y: number } | null> {
    try {
      const box = await this.quadBox(el);
      return box ? { x: box.x + box.w / 2, y: box.y + box.h / 2 } : null;
    } catch { return null; }
  }

  private async quadBox(el: El): Promise<{ x: number; y: number; w: number; h: number } | null> {
    try {
      const { quads } = await this.cdp.send<any>("DOM.getContentQuads", { backendNodeId: el.bid }, el.sid);
      if (!quads?.length) return null;
      let best = quads[0], area = 0;
      for (const q of quads) { const a = Math.abs((q[2] - q[0]) * (q[5] - q[1])); if (a > area) { area = a; best = q; } }
      if (area < 1) return null;
      const xs = [best[0], best[2], best[4], best[6]], ys = [best[1], best[3], best[5], best[7]];
      const off = el.sid === this.tab().sessionId ? { x: 0, y: 0 } : await this.rootOffset(el);
      return {
        x: Math.min(...xs) + off.x, y: Math.min(...ys) + off.y,
        w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys),
      };
    } catch { return null; }
  }

  private async center(el: El): Promise<{ x: number; y: number }> {
    await this.scrollIntoView(el);
    for (let i = 0; i < 20; i++) {
      const c = await this.quadCenter(el);
      if (c) return c;
      await sleep(100);
    }
    throw new Error("element is not visible (no layout box)");
  }

  /**
   * Auto-wait until the element can receive input: attached, visible, in-viewport, stable,
   * enabled, and not covered by another element at its center. Returns the point to act on.
   */
  async actionable(target: string, opts: { timeoutMs?: number; enabled?: boolean; hitTest?: boolean } = {}): Promise<{ id: El; x: number; y: number; mayNavigate?: boolean }> {
    const tab = this.tab();
    await this.ensureLive(tab);
    const end = Date.now() + (opts.timeoutMs ?? this.actionTimeout);
    let reason = "not found";
    let scrolled = false;
    // Only wait for hydration quiet when DOM-changing traffic is actually in flight.
    const quietCap = Number(process.env.MONAD_PRE_ACTION_QUIET_MS ?? 500);
    if (quietCap > 0 && this.activeInflightCount(tab) > 0) {
      await this.networkIdle(50, quietCap);
    }
    let goneSince: number | undefined;
    let verify = false; // refs are trusted first (saves round trips); a detached node takes the self-healing path
    while (true) {
      try {
        const id = await this.resolve(target, verify);
        // Check viewport + visibility + stability + enabled + hit-test in ONE round-trip; only scroll if offscreen.
        const r = await this.callOn(id, `async function(hit, needEnabled, allowOffscreen){
          const el = this;
          if (!el.isConnected) return { s: 'detached' };
          const run = (el.ownerDocument.getAnimations?.() ?? []).filter(a => a.playState === 'running' && a.effect?.target && (a.effect.target === el || a.effect.target.contains?.(el)));
          if (run.length) await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          let best = null, area = 0;
          for (const q of el.getClientRects()) { const a = q.width * q.height; if (a > area) { area = a; best = q; } }
          if (!best || area < 1) return { s: 'not visible' };
          const x = best.left + best.width / 2, y = best.top + best.height / 2;
          const win = el.ownerDocument.defaultView || window;
          if (!allowOffscreen && (x < 0 || y < 0 || x > win.innerWidth || y > win.innerHeight)) return { s: 'offscreen' };
          if (needEnabled && (el.disabled || el.closest('[aria-disabled="true"],fieldset[disabled]'))) return { s: 'disabled', code: 'disabled' };
          const st = getComputedStyle(el);
          if (st.visibility === 'hidden' || st.pointerEvents === 'none') return { s: 'not interactable (' + (st.visibility === 'hidden' ? 'hidden' : 'pointer-events:none') + ')' };
          if (run.length) return { s: 'still moving', x, y };
          const tag = el.tagName;
          const role = (el.getAttribute('role') || '').toLowerCase();
          const mayNav = !!(el.closest?.('a[href],button,input[type="submit"],input[type="image"],[role="link"],[role="button"]') || (tag === 'INPUT' && (el.type === 'submit' || el.type === 'image')) || role === 'link' || role === 'button');
          if (!hit) return { s: 'ok', x, y, mayNav };
          let e = el.ownerDocument.elementFromPoint(x, y);
          while (e && e.shadowRoot) { const inner = e.shadowRoot.elementFromPoint(x, y); if (!inner || inner === e) break; e = inner; }
          if (!e || el === e || el.contains(e) || e.contains(el)) return { s: 'ok', x, y, mayNav };
          if (el.labels && [...el.labels].some(l => l === e || l.contains(e))) return { s: 'ok', x, y, mayNav };
          const d = e.closest('[role],button,a,input,dialog') || e;
          return { s: 'covered by ' + d.tagName.toLowerCase() + (d.id ? '#' + d.id : '') + (d.className && typeof d.className === 'string' ? '.' + d.className.trim().split(/\\s+/)[0] : '') + ' "' + (d.innerText || '').trim().slice(0, 40) + '"', code: 'covered' };
        }`, [opts.hitTest !== false, opts.enabled !== false, scrolled]);
        if (r?.s === "offscreen" && !scrolled) {
          await this.scrollIntoView(id);
          scrolled = true;
          continue;
        }
        if (r?.s === "ok") {
          const org = id.owner ? await this.contentOrigin(id.owner) : { x: 0, y: 0 };
          return { id, x: r.x + org.x, y: r.y + org.y, mayNavigate: !!r.mayNav };
        }
        reason = r?.s ?? "not found";
        if (reason === "detached" && !verify) { verify = true; scrolled = false; continue; }
        if (reason === "not visible" || reason === "detached") scrolled = false;
      } catch (e: any) {
        if (e instanceof ActionError && (e.code === "ambiguous" || e.code === "domain_blocked")) throw e;
        if (e instanceof ActionError && e.stage === "pre_dispatch" && Date.now() > end) throw e;
        reason = e?.message ?? String(e);
        if (/unknown ref|previous document/.test(reason)) throw e;
        if (/is gone from the page/.test(reason) && Date.now() > Math.min(end, goneSince ??= Date.now() + 2000)) throw e;
        if (!verify) { verify = true; continue; }
      }
      if (Date.now() > end) {
        const code = reason.startsWith("covered by") ? "covered" : reason === "disabled" ? "disabled" : "not_found";
        throw new ActionError(code, `${target}: ${reason} (waited ${opts.timeoutMs ?? this.actionTimeout} ms)`);
      }
      await sleep(reason === "still moving" ? 0 : 40);
    }
  }

  async click(target: string, opts: { button?: "left" | "right" | "middle"; count?: number; timeoutMs?: number; newTab?: boolean; modifiers?: string[] } = {}) {
    const { id, x, y, mayNavigate } = await this.actionable(target, { timeoutMs: opts.timeoutMs });
    const button = opts.button ?? "left";
    const clickCount = opts.count ?? 1;
    const before = Date.now();
    const dialogsBefore = this.dialogs.length;
    this.activePopups = [];
    const tabsBefore = this.tabs.size;
    if (opts.newTab) {
      const href = await this.callOn(id, "function(){ const a = this.closest && this.closest('a'); return a ? a.href : ''; }").catch(() => "");
      if (typeof href === "string" && href && !href.startsWith("javascript:")) {
        this.assertUrlAllowed(href);
        const { targetId } = await this.cdp.send("Target.createTarget", { url: href });
        this.current = await this.attach(targetId);
        await this.pageReady(Date.now());
        this.recordReceipt(before, dialogsBefore);
        return;
      }
    }
    let modifiers = this.heldModifiers | (opts.newTab ? (process.platform === "darwin" ? 4 : 2) : 0);
    for (const m of opts.modifiers ?? []) modifiers |= modifierBit(m);
    const buttons = button === "left" ? 1 : button === "right" ? 2 : 4;
    // Pipeline mouse events in strict FIFO order on the same CDP session so mouseMoved does not stall a full 16ms compositor frame.
    const events: Promise<unknown>[] = [
      this.sendInput("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers }),
    ];
    for (let i = 1; i <= clickCount; i++) {
      events.push(
        this.sendInput("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, buttons, clickCount: i, modifiers }),
        this.sendInput("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, buttons: 0, clickCount: i, modifiers }),
      );
    }
    await Promise.all(events);
    await this.settle(before, !!mayNavigate);
    if (opts.newTab) {
      for (let i = 0; i < 40 && this.tabs.size <= tabsBefore; i++) await sleep(50);
    }
    this.recordReceipt(before, dialogsBefore);
  }

  private recordReceipt(since: number, dialogsBefore: number) {
    const tab = this.tab();
    const list = [...this.tabs.values()];
    this.lastReceipt = {
      popups: this.activePopups.map((p) => ({ index: list.indexOf(p), url: p.url, title: p.title })),
      dialogs: this.dialogs.slice(dialogsBefore),
      navigated: tab.navAt >= since,
    };
    this.activePopups = [];
  }

  /**
   * Event-driven post-action settle: catches navigation immediately when started, waits for
   * DOMContentLoaded + pageReady; otherwise settles any DOM traffic started since the action
   * without burning a fixed 10ms polling sleep on inert clicks.
   */
  async settle(since: number, mayNavigate = true) {
    const tab = this.tab();
    const end = Date.now() + 3000;
    // Event-driven grace: wakes instantly (<1 ms) when navigation/XHR starts; links/buttons get
    // 30 ms for busy CI VMs while non-navigating controls (checkboxes/inputs) keep 2 ms speed.
    const graceMs = mayNavigate ? 30 : 2;
    if (tab.navAt < since && this.activeInflightCount(tab, since) === 0 && tab.lastNet < since) {
      await this.waitTab(tab, () => tab.navAt >= since || this.activeInflightCount(tab, since) > 0 || tab.lastNet >= since, graceMs);
    }
    while (Date.now() < end) {
      if (tab.navAt >= since) {
        const navAt = tab.navAt;
        await this.waitTab(tab, () => tab.loadAt >= navAt, 15_000);
        tab.refs = newRefTable(); tab.last = undefined; tab.cache = undefined;
        await this.pageReady(navAt);
        return;
      }
      const now = Date.now();
      const active = this.activeInflightCount(tab, since);
      const last = Math.max(since, tab.lastNet);
      const quietTarget = tab.lastNet >= since ? 120 : 0;
      if (active === 0 && now - last >= quietTarget) return;
      const waitMs = active === 0 ? Math.max(1, quietTarget - (now - last)) : Math.min(STALE_MS, end - now);
      await this.waitTab(tab, () => tab.navAt >= since || (active > 0 && this.activeInflightCount(tab, since) === 0), waitMs);
    }
  }

  async fill(target: string, text: string, attempt = 0): Promise<unknown> {
    const before = Date.now();
    const { id } = await this.actionable(target, { hitTest: false });
    const SPECIAL_TYPES = new Set(["date", "time", "datetime-local", "month", "week", "color", "range"]);
    const prep = await this.callOn(id, `function(val, specialTypes){
      const el = this;
      if (el.disabled || el.closest('[aria-disabled="true"],fieldset[disabled]')) return { err: 'disabled', msg: 'element is disabled' };
      if (el.tagName === 'SELECT') return { kind: 'select' };
      const role = (el.getAttribute('role') || '').toLowerCase();
      const isTextControl = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA';
      const isEditable = isTextControl || el.isContentEditable || role === 'textbox' || role === 'searchbox' || role === 'combobox';
      if (!isEditable) return { err: 'not_editable', msg: 'element <' + el.tagName.toLowerCase() + '> is not editable' };
      if (isTextControl && el.readOnly) return { err: 'read_only', msg: 'element is read-only' };
      if (el.tagName === 'INPUT' && ['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'hidden'].includes((el.type || '').toLowerCase())) {
        return { err: 'not_editable', msg: 'input type="' + el.type + '" cannot be filled' };
      }
      el.focus();
      if (el.tagName === 'INPUT' && specialTypes.includes((el.type || '').toLowerCase())) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        if (val && el.value === '' && el.type !== 'range') return { err: 'malformed_value', msg: 'invalid value ' + JSON.stringify(val) + ' for input type="' + el.type + '"' };
        return { kind: 'special', actual: el.value };
      }
      if (isTextControl) {
        el.select?.();
        const proto = el.tagName === 'INPUT' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, '');
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return { kind: 'input' };
      }
      if (el.isContentEditable) { document.execCommand('selectAll'); document.execCommand('delete'); return { kind: 'editable' }; }
      return { kind: 'aria' };
    }`, [text, [...SPECIAL_TYPES]]);

    if (prep?.err) throw new ActionError(prep.err, `${target}: ${prep.msg}`);
    if (prep?.kind === "select") return this.select(target, [text]);
    if (prep?.kind === "special") return;

    // Some frameworks (e.g. Wikipedia Codex search) replace the input element synchronously or on microtask upon focus().
    if (prep?.kind === "input") {
      const stillAlive = await this.callOn(id, "function(){ return this.isConnected && document.activeElement === this; }").catch(() => false);
      if (!stillAlive && attempt < 2) {
        await sleep(30);
        return this.fill(target, text, attempt + 1);
      }
    }

    if (text) await this.send("Input.insertText", { text });
    await this.callOn(id, `function(){ this.dispatchEvent(new Event('change', { bubbles: true })); }`).catch(() => {});
    if (this.activeInflightCount(this.tab(), before) > 0) {
      await this.networkIdle(120, 1200, before);
    }
    // Hydrating pages may swap the input for a new one right after we typed: verify, and refill the (healed) ref once.
    if (prep?.kind === "input" && attempt < 2) {
      const check = await this.callOn(id, "function(v){ return { connected: this.isConnected, value: this.value, activeVal: document.activeElement && 'value' in document.activeElement ? document.activeElement.value : null }; }", [text]).catch(() => null);
      if (!check || !check.connected || check.value !== text) {
        // If focus moved to the hydrated replacement and it already holds the exact text, done!
        if (check?.activeVal === text) return;
        await sleep(50);
        const healed = await this.resolve(target).catch(() => null);
        if (healed && await this.callOn(healed, "function(v){ return this.value === v; }", [text]).catch(() => false)) return;
        return this.fill(target, text, attempt + 1);
      }
    }
  }

  /**
   * Press Enter in a field, as a user submitting it. Widgets sometimes swallow Enter (autocomplete menus,
   * e.g. Wikipedia Codex combobox): if nothing navigated within 350 ms, submit the enclosing form via
   * requestSubmit() or click its submit button.
   */
  async submit(target: string) {
    const tab = this.tab();
    const before = Date.now();
    await this.press("Enter");
    if (tab.navAt >= before) return;
    await this.waitTab(tab, () => tab.navAt >= before, 350);
    if (tab.navAt >= before) { await this.settle(before); return; }
    // Fallback: locate either the target or the currently focused input (for hydration-swapped inputs).
    const el = await this.resolve(target).catch(() => null);
    let submitted = false;
    if (el) {
      submitted = !!(await this.callOn(el, `function(){
        const f = this.form || this.closest?.('form');
        if (!f) return false;
        if (typeof f.requestSubmit === 'function') { f.requestSubmit(); return true; }
        f.submit();
        return true;
      }`).catch(() => false));
    }
    if (!submitted) {
      submitted = !!(await this.evaluate(`(() => {
        const ae = document.activeElement;
        const f = ae && (ae.form || ae.closest?.('form'));
        if (!f) return false;
        const btn = f.querySelector('button[type="submit"], input[type="submit"], button:not([type])');
        if (btn) { btn.click(); return true; }
        if (typeof f.requestSubmit === 'function') { f.requestSubmit(); return true; }
        f.submit();
        return true;
      })()`).catch(() => false));
    }
    if (submitted) {
      await this.waitTab(tab, () => tab.navAt >= before, 1500);
      await this.settle(before);
    }
  }

  async type(text: string, target?: string) {
    if (target) {
      const id = await this.resolve(target);
      const err = await this.callOn(id, `function(){
        if (this.disabled) return 'disabled';
        if (this.readOnly) return 'read_only';
        this.focus();
        return null;
      }`);
      if (err) throw new ActionError(err, `${target}: element is ${err.replace("_", " ")}`);
    }
    await this.send("Input.insertText", { text });
  }

  async keyboardPaste(text: string) {
    const handled = await this.evaluate(`((txt) => {
      const el = document.activeElement;
      if (!el) return false;
      try {
        const dt = new DataTransfer();
        dt.setData('text/plain', txt);
        const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
        const notCanceled = el.dispatchEvent(ev);
        if (!notCanceled) return true;
      } catch {}
      return false;
    })(${JSON.stringify(text)})`).catch(() => false);
    if (!handled) await this.send("Input.insertText", { text });
  }

  async select(target: string, values: string[], opts: { by?: "value" | "label" | "index" } = {}) {
    const id = await this.resolve(target);
    const res: any = await this.callOn(id, `function(vals, by){
      if (this.tagName !== 'SELECT') return { err: 'not_editable', msg: 'element is not a <select>' };
      if (this.disabled || this.closest('[aria-disabled="true"],fieldset[disabled]')) return { err: 'disabled', msg: 'select is disabled' };
      if (vals.length > 1 && !this.multiple) return { err: 'not_multiple', msg: '<select> does not allow multiple selection' };
      const norm = (s) => String(s ?? '').replace(/[\\u00a0\\s]+/g, ' ').trim();
      const opts = [...this.options];
      const matched = new Set();
      for (const raw of vals) {
        const want = norm(raw);
        let hits = [];
        if (by === 'index') {
          const idx = Number(raw);
          if (Number.isInteger(idx) && idx >= 0 && idx < opts.length) hits = [opts[idx]];
        } else if (by === 'value') {
          hits = opts.filter(o => o.value === raw);
        } else if (by === 'label') {
          hits = opts.filter(o => norm(o.label) === want || norm(o.text) === want);
        } else {
          hits = opts.filter(o => o.value === raw || norm(o.label) === want || norm(o.text) === want);
        }
        if (!hits.length) return { err: 'option_not_found', msg: 'no option matches ' + JSON.stringify(raw) };
        if (by && hits.length > 1) return { err: 'ambiguous', msg: 'multiple options match ' + JSON.stringify(raw) };
        matched.add(hits[0]);
      }
      const out = [];
      for (const o of opts) { const hit = matched.has(o); o.selected = hit; if (hit) out.push(o.label || o.text.trim()); }
      this.dispatchEvent(new Event('input', { bubbles: true }));
      this.dispatchEvent(new Event('change', { bubbles: true }));
      return { picked: out };
    }`, [values, opts.by ?? null]);
    if (res?.err) throw new ActionError(res.err, res.msg);
    if (!res?.picked?.length) throw new ActionError("option_not_found", `no option matches ${JSON.stringify(values)}`);
    return res.picked as string[];
  }

  private keyBase(combo: string, extraModifiers = 0) {
    const parts = combo.split("+");
    const keyName = parts.pop()!;
    const comboMods = parts.reduce((m, p) => m | modifierBit(p), 0);
    const modifiers = comboMods | this.heldModifiers | extraModifiers;
    const def = resolveKey(keyName);
    if (!def) throw new Error(`unknown key: ${keyName}`);
    const hasNonShift = !!(modifiers & ~8);
    let key = def.key;
    let text = hasNonShift ? undefined : def.text;
    if (!hasNonShift && (modifiers & 8) && def.shiftKey) {
      key = def.shiftKey;
      text = def.shiftKey;
    }
    const base: Record<string, unknown> = {
      key, code: def.code, windowsVirtualKeyCode: def.keyCode, modifiers,
    };
    return { base, text, comboMods, keyName };
  }

  async press(combo: string) {
    const { base, text, comboMods } = this.keyBase(combo);
    const before = Date.now();
    // Press any chord modifiers that are not already held.
    const toHold = [1, 2, 4, 8].filter((b) => (comboMods & b) && !(this.heldModifiers & b));
    const events: Promise<unknown>[] = [];
    for (const bit of toHold) {
      const mName = modifierKeyName(bit);
      if (mName) {
        const md = resolveKey(mName)!;
        events.push(this.sendInput("Input.dispatchKeyEvent", {
          type: "rawKeyDown", key: md.key, code: md.code, windowsVirtualKeyCode: md.keyCode,
          modifiers: this.heldModifiers | bit,
        }));
      }
    }
    events.push(
      this.sendInput("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...base, text, unmodifiedText: text }),
      this.sendInput("Input.dispatchKeyEvent", { type: "keyUp", ...base }),
    );
    for (const bit of toHold.reverse()) {
      const mName = modifierKeyName(bit);
      if (mName) {
        const md = resolveKey(mName)!;
        events.push(this.sendInput("Input.dispatchKeyEvent", {
          type: "keyUp", key: md.key, code: md.code, windowsVirtualKeyCode: md.keyCode,
          modifiers: this.heldModifiers,
        }));
      }
    }
    await Promise.all(events);
    await this.settle(before);
  }

  async hover(target: string) {
    const { x, y } = await this.actionable(target, { enabled: false });
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers: this.heldModifiers });
  }

  async scroll(dir: string, amount = 600, target?: string) {
    let x = 640, y = 400;
    if (target) ({ x, y } = await this.center(await this.resolve(target)));
    const dy = dir === "up" ? -amount : dir === "down" ? amount : 0;
    const dx = dir === "left" ? -amount : dir === "right" ? amount : 0;
    await this.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: dx, deltaY: dy });
    await sleep(120);
  }

  /** Compare two base64 images via an offscreen 64x64 canvas inside Chrome (zero external deps). Returns diff ratio 0..1. */
  private async imageDiffRatio(prevDataUrl: string, nextDataUrl: string): Promise<number> {
    const ratio = await this.evaluate(`(async () => {
      const load = (src) => new Promise((res, rej) => { const img = new Image(); img.onload = () => res(img); img.onerror = rej; img.src = src; });
      const [a, b] = await Promise.all([load(${JSON.stringify(prevDataUrl)}), load(${JSON.stringify(nextDataUrl)})]);
      const W = 64, H = 64;
      const c = document.createElement('canvas'); c.width = W; c.height = H;
      const ctx = c.getContext('2d');
      ctx.drawImage(a, 0, 0, W, H);
      const d1 = ctx.getImageData(0, 0, W, H).data;
      ctx.clearRect(0, 0, W, H);
      ctx.drawImage(b, 0, 0, W, H);
      const d2 = ctx.getImageData(0, 0, W, H).data;
      let diff = 0;
      for (let i = 0; i < d1.length; i += 4) {
        const delta = (Math.abs(d1[i] - d2[i]) + Math.abs(d1[i + 1] - d2[i + 1]) + Math.abs(d1[i + 2] - d2[i + 2])) / (3 * 255);
        if (delta > 0.03) diff++;
      }
      return diff / (W * H);
    })()`).catch(() => 1);
    return typeof ratio === "number" && Number.isFinite(ratio) ? ratio : 1;
  }

  async screenshot(opts: { fullPage?: boolean; target?: string; format?: "png" | "jpeg"; quality?: number; ifChanged?: boolean; threshold?: number } = {}): Promise<Buffer | null> {
    const tab = this.tab();
    await this.ensureLive(tab);
    const fmt = opts.format ?? "png";
    const params: any = { format: fmt, captureBeyondViewport: !!opts.fullPage };
    if (fmt === "jpeg") params.quality = opts.quality ?? 70;
    if (opts.target) {
      const id = await this.resolve(opts.target);
      await this.scrollIntoView(id);
      const { model } = await this.cdp.send<any>("DOM.getBoxModel", { backendNodeId: id.bid }, id.sid);
      const off = id.sid === tab.sessionId ? { x: 0, y: 0 } : await this.rootOffset(id);
      const xs = model.border.filter((_: number, i: number) => i % 2 === 0).map((v: number) => v + off.x), ys = model.border.filter((_: number, i: number) => i % 2 === 1).map((v: number) => v + off.y);
      params.clip = { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys), scale: 1 };
    } else if (opts.fullPage) {
      const m = await this.send("Page.getLayoutMetrics");
      const size = m.cssContentSize ?? m.contentSize;
      params.clip = { x: 0, y: 0, width: size.width, height: Math.min(size.height, 16384), scale: 1 };
    }
    const { data } = await this.send("Page.captureScreenshot", params);
    const buf = Buffer.from(data, "base64");
    if (opts.ifChanged) {
      const hash = createHash("sha256").update(buf).digest("hex");
      if (hash === tab.lastShotHash) return null;
      const dataUrl = `data:image/${fmt};base64,${data}`;
      if (opts.threshold && opts.threshold > 0 && tab.lastShotDataUrl) {
        const diffRatio = await this.imageDiffRatio(tab.lastShotDataUrl, dataUrl);
        if (diffRatio < opts.threshold) return null;
      }
      tab.lastShotHash = hash;
      tab.lastShotDataUrl = dataUrl;
    }
    return buf;
  }

  async text(target?: string, max = 4000) {
    const expr = target ? null : `document.body ? document.body.innerText : ''`;
    const t = target
      ? await this.callOn(await this.resolve(target), "function(){ return this.innerText ?? this.textContent ?? ''; }")
      : await this.evaluate(expr!);
    const s = String(t ?? "").replace(/\n{3,}/g, "\n\n").trim();
    return s.length > max ? s.slice(0, max) + `\n… (${s.length - max} more chars)` : s;
  }

  // ---- in-page fetch (inherits live cookies, auth, service worker) --------

  async pageFetch(url: string, opts: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number; saveAs?: string } = {}) {
    const timeout = opts.timeoutMs ?? 15_000;
    const binary = !!opts.saveAs;
    const r = await this.evaluate(`(async () => {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), ${timeout});
      try {
        const res = await fetch(${JSON.stringify(url)}, {
          method: ${JSON.stringify(opts.method ?? "GET")},
          headers: ${JSON.stringify(opts.headers ?? {})},
          ${opts.body !== undefined ? `body: ${JSON.stringify(opts.body)},` : ""}
          credentials: 'include',
          signal: ac.signal,
        });
        const headers = Object.fromEntries(res.headers.entries());
        if (${binary}) {
          const buf = new Uint8Array(await res.arrayBuffer());
          let bin = '';
          for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
          return { ok: res.ok, status: res.status, statusText: res.statusText, url: res.url, headers, base64: btoa(bin) };
        }
        const body = await res.text();
        return { ok: res.ok, status: res.status, statusText: res.statusText, url: res.url, headers, body };
      } finally { clearTimeout(timer); }
    })()`);
    if (opts.saveAs && r?.base64 !== undefined) {
      writeFileSync(opts.saveAs, Buffer.from(r.base64, "base64"));
      return { ok: r.ok, status: r.status, statusText: r.statusText, url: r.url, headers: r.headers, savedAs: opts.saveAs };
    }
    return r;
  }

  // ---- isolated render for watch 2.0 (zero tab/cookie pollution & leak-free) ---

  /**
   * Render a URL inside an isolated BrowserContext with optional cookies/storage/headers,
   * wait conditions, auth-expiry detection, live DOM extraction, network API capture, or visual screenshot.
   */
  async renderInContext(opts: IsolatedRenderOptions): Promise<IsolatedRenderResult> {
    this.assertUrlAllowed(opts.url);
    const timeoutMs = opts.timeoutMs ?? 25_000;
    const warmCount = Math.max(0, Math.floor(this.opts.warmContexts ?? Number(process.env.MONAD_WARM_CONTEXTS ?? 0)));
    if (warmCount > 0 && !this.contextPool) {
      this.contextPool = new ContextPool<string>({
        maxSize: warmCount,
        create: async () => (await this.cdp.send<{ browserContextId: string }>("Target.createBrowserContext", { disposeOnDetach: true })).browserContextId,
        dispose: async (id) => { await this.cdp.send("Target.disposeBrowserContext", { browserContextId: id }).catch(() => {}); },
      });
    }
    const browserContextId = this.contextPool
      ? await this.contextPool.checkout()
      : (await this.cdp.send<{ browserContextId: string }>("Target.createBrowserContext", { disposeOnDetach: true })).browserContextId;
    let targetId = "";
    let sessionId = "";
    const unsubs: (() => void)[] = [];
    try {
      const created = await this.cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", browserContextId });
      targetId = created.targetId;
      const attached = await this.cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
      sessionId = attached.sessionId;
      const send = <T = any>(m: string, p: object = {}) => this.cdp.send<T>(m, p, sessionId);

      await Promise.all([
        send("Page.enable"),
        send("Runtime.enable"),
        send("Network.enable"),
        send("DOM.enable"),
        send("Page.setLifecycleEventsEnabled", { enabled: true }),
      ]);
      if (opts.headers && Object.keys(opts.headers).length) {
        await send("Network.setExtraHTTPHeaders", { headers: opts.headers });
      }
      if (opts.cookies?.length) {
        const cookies = opts.cookies.map(({ size, session, ...c }: any) => (session || c.expires < 0 ? { ...c, expires: undefined } : c));
        await send("Network.setCookies", { cookies }).catch(() => {});
      }
      // Inject saved origin storage once per matching origin on document creation inside this throwaway context.
      const pendingOrigins = new Map<string, SavedOriginStorage>();
      for (const o of opts.origins ?? []) if (o.origin && o.origin !== "null") pendingOrigins.set(o.origin, o);
      if (pendingOrigins.size) {
        const mapJson = JSON.stringify(Object.fromEntries([...pendingOrigins.entries()].map(([k, v]) => [k, { local: v.local ?? {}, session: v.session ?? {} }])));
        await send("Page.addScriptToEvaluateOnNewDocument", {
          source: `(() => {
            if (window.__mbWatchStorageApplied) return;
            const m = ${mapJson};
            const entry = m[location.origin];
            if (!entry) return;
            window.__mbWatchStorageApplied = true;
            for (const [k, v] of Object.entries(entry.local)) try { localStorage.setItem(k, v); } catch {}
            for (const [k, v] of Object.entries(entry.session)) try { sessionStorage.setItem(k, v); } catch {}
          })()`,
        }).catch(() => {});
      }

      let mainStatus: number | undefined;
      let loadAt = 0;
      let fullLoadAt = 0;
      const inflight = new Map<string, number>();
      let lastNet = Date.now();
      let blockedResources = 0;
      let matchedNetReq: { id: string; url: string; method: string; status?: number; headers: Record<string, string> } | undefined;
      const SKIP_CAPTURED_HEADER = /^(host|content-length|cookie|connection|user-agent|origin|referer|accept-encoding|accept-language|cache-control|pragma|upgrade-insecure-requests|dnt|priority|sec-|:.+)$/i;
      const collectApiHeaders = (src: Record<string, unknown> | undefined, dst: Record<string, string>) => {
        if (!src || typeof src !== "object") return;
        for (const [k, v] of Object.entries(src)) {
          if (typeof v !== "string" || !v) continue;
          if (SKIP_CAPTURED_HEADER.test(k)) continue;
          if (/^(authorization|x-|api-key|apikey|token|accept$)/i.test(k)) dst[k] = v;
        }
      };

      const waiters = new Set<() => void>();
      const wake = () => { for (const fn of [...waiters]) fn(); };
      const waitPred = (pred: () => boolean, ms: number) => {
        if (pred()) return Promise.resolve(true);
        return new Promise<boolean>((resolve) => {
          let done = false;
          const finish = (ok: boolean) => { if (done) return; done = true; clearTimeout(t); waiters.delete(chk); resolve(ok); };
          const chk = () => { if (pred()) finish(true); };
          waiters.add(chk);
          const t = setTimeout(() => finish(pred()), Math.max(0, ms));
        });
      };

      const on = (ev: string, fn: (p: any) => void) => unsubs.push(this.cdp.on(ev, (p, sid) => { if (sid === sessionId) fn(p); }));
      const mode = opts.extractMode ?? "html";
      const shouldBlock = opts.blockResources !== false && process.env.MONAD_WATCH_BLOCK_RESOURCES !== "0" && mode !== "visual";
      if (shouldBlock) {
        const patterns: { resourceType: string; requestStage: string }[] = [
          { resourceType: "Image", requestStage: "Request" },
          { resourceType: "Font", requestStage: "Request" },
          { resourceType: "Media", requestStage: "Request" },
        ];
        if (mode === "network") patterns.push({ resourceType: "Stylesheet", requestStage: "Request" });
        on("Fetch.requestPaused", (p) => {
          blockedResources++;
          if (p.resourceType === "Stylesheet") {
            // Fulfill with empty 200 text/css so webpack/Vite/Vue CSS chunk loaders never throw CSS_CHUNK_LOAD_FAILED (#11).
            void send("Fetch.fulfillRequest", {
              requestId: p.requestId,
              responseCode: 200,
              responseHeaders: [
                { name: "content-type", value: "text/css; charset=utf-8" },
                { name: "access-control-allow-origin", value: "*" },
              ],
              body: "",
            }).catch(() => {});
          } else {
            void send("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" }).catch(() => {});
          }
        });
        await send("Fetch.enable", { patterns }).catch(() => {});
      }

      on("Network.requestWillBeSent", (p) => {
        if (DOM_TYPES.has(p.type)) { inflight.set(p.requestId, Date.now()); lastNet = Date.now(); }
        if (opts.networkPattern && matchGlob(p.request.url, opts.networkPattern)) {
          const captured: Record<string, string> = {};
          collectApiHeaders(p.request.headers, captured);
          matchedNetReq = { id: p.requestId, url: p.request.url, method: p.request.method, headers: captured };
        }
      });
      on("Network.requestWillBeSentExtraInfo", (p) => {
        if (matchedNetReq && p.requestId === matchedNetReq.id) {
          collectApiHeaders(p.headers, matchedNetReq.headers);
        }
      });
      on("Network.responseReceived", (p) => {
        if (p.type === "Document" && mainStatus === undefined) mainStatus = p.response.status;
        if (matchedNetReq && p.requestId === matchedNetReq.id) matchedNetReq.status = p.response.status;
        if (opts.networkPattern && !matchedNetReq && matchGlob(p.response.url, opts.networkPattern)) {
          matchedNetReq = { id: p.requestId, url: p.response.url, method: "GET", status: p.response.status, headers: {} };
        }
      });
      const finishNet = (p: any) => {
        if (inflight.delete(p.requestId)) { lastNet = Date.now(); wake(); }
        if (matchedNetReq && p.requestId === matchedNetReq.id) wake();
      };
      on("Network.loadingFinished", finishNet);
      on("Network.loadingFailed", finishNet);
      on("Page.lifecycleEvent", (p) => {
        if (p.name === "DOMContentLoaded") { loadAt = Date.now(); wake(); }
        else if (p.name === "load") { fullLoadAt = Date.now(); wake(); }
      });

      const waitQuiet = async (quietMs: number, maxMs: number) => {
        const deadline = Date.now() + maxMs;
        while (true) {
          const now = Date.now();
          if (now >= deadline) return;
          if (inflight.size === 0) {
            const left = quietMs - (now - lastNet);
            if (left <= 0) return;
            const woke = await waitPred(() => inflight.size > 0, Math.min(left, deadline - now));
            if (!woke && inflight.size === 0) return;
          } else {
            await waitPred(() => inflight.size === 0, deadline - now);
          }
        }
      };

      const since = Date.now();
      const nav = await send<any>("Page.navigate", { url: opts.url });
      if (nav.errorText) throw new Error(`navigation failed: ${nav.errorText}`);
      if (nav.loaderId) await waitPred(() => loadAt >= since, timeoutMs);
      await waitPred(() => fullLoadAt >= since, Math.min(1000, timeoutMs));
      await waitQuiet(150, Math.min(2000, timeoutMs));

      const evalIn = async (expr: string) => {
        const r: any = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
        return r.result?.value;
      };

      // Early Auth-Expiry Guard (HTTP 401/403 or login redirect): fail fast BEFORE burning --wait-for timeout on a login page!
      const earlyUrl = String(await evalIn("location.href").catch(() => opts.url));
      if (mainStatus === 401 || mainStatus === 403) {
        return { ok: false, authExpired: true, authReason: `HTTP ${mainStatus} unauthorized`, finalUrl: earlyUrl, status: mainStatus };
      }
      const ac = opts.authCheck;
      if (ac?.urlPattern && !matchGlob(earlyUrl, ac.urlPattern)) {
        return { ok: false, authExpired: true, authReason: `redirected to ${earlyUrl} (expected ${ac.urlPattern})`, finalUrl: earlyUrl, status: mainStatus };
      }
      if (ac?.loginUrlPattern && matchGlob(earlyUrl, ac.loginUrlPattern)) {
        return { ok: false, authExpired: true, authReason: `redirected to login page: ${earlyUrl}`, finalUrl: earlyUrl, status: mainStatus };
      }
      if (!ac && (opts.cookies?.length || opts.origins?.length)) {
        try {
          const origPath = new URL(opts.url).pathname.toLowerCase();
          const curPath = new URL(earlyUrl).pathname.toLowerCase();
          if (origPath !== curPath && /\/(login|signin|sign-in|auth\/login|sso|oauth\/authorize)(\/|$)/i.test(curPath)) {
            return { ok: false, authExpired: true, authReason: `redirected to login page (${earlyUrl})`, finalUrl: earlyUrl, status: mainStatus };
          }
        } catch { /* ignore */ }
      }

      // Optional --wait-for: css:<sel>, text:<str>, fn:<js>, or numeric ms
      if (opts.waitFor) {
        const wf = opts.waitFor.trim();
        const deadline = Date.now() + Math.min(timeoutMs, 15_000);
        if (/^\d+$/.test(wf)) {
          await sleep(Number(wf));
        } else if (wf.startsWith("css:")) {
          const sel = wf.slice(4).trim();
          while (Date.now() < deadline) {
            const found = await evalIn(`(() => { ${DEEP_SHADOW_HELPER} const e = __mbDeepOne(document, ${JSON.stringify(sel)}); return !!e && (e.innerText || e.textContent || '').trim().length > 0; })()`).catch(() => false);
            if (found) break;
            await sleep(80);
          }
        } else if (wf.startsWith("text:")) {
          const txt = wf.slice(5).trim();
          while (Date.now() < deadline) {
            const found = await evalIn(`!!(document.body && document.body.innerText.includes(${JSON.stringify(txt)}))`).catch(() => false);
            if (found) break;
            await sleep(80);
          }
        } else if (wf.startsWith("fn:")) {
          const fnSrc = wf.slice(3).trim();
          while (Date.now() < deadline) {
            const found = await evalIn(`Boolean((() => (${fnSrc}))())`).catch(() => false);
            if (found) break;
            await sleep(80);
          }
        }
      } else {
        await waitQuiet(150, 1500);
      }

      const finalUrl = String(await evalIn("location.href").catch(() => earlyUrl));

      // Post-render Auth Guard (for SPA client-side redirects or missing authenticated DOM markers)
      if (ac) {
        if (ac.urlPattern && !matchGlob(finalUrl, ac.urlPattern)) {
          return { ok: false, authExpired: true, authReason: `redirected to ${finalUrl} (expected ${ac.urlPattern})`, finalUrl, status: mainStatus };
        }
        if (ac.loginUrlPattern && matchGlob(finalUrl, ac.loginUrlPattern)) {
          return { ok: false, authExpired: true, authReason: `redirected to login page: ${finalUrl}`, finalUrl, status: mainStatus };
        }
        if (ac.selector) {
          const present = await evalIn(`(() => { ${DEEP_SHADOW_HELPER} return !!__mbDeepOne(document, ${JSON.stringify(ac.selector)}); })()`).catch(() => false);
          if (!present) return { ok: false, authExpired: true, authReason: `auth check selector missing: ${ac.selector}`, finalUrl, status: mainStatus };
        }
        if (ac.text) {
          const present = await evalIn(`!!(document.body && document.body.innerText.includes(${JSON.stringify(ac.text)}))`).catch(() => false);
          if (!present) return { ok: false, authExpired: true, authReason: `auth check text missing: "${ac.text}"`, finalUrl, status: mainStatus };
        }
      } else if (opts.cookies?.length || opts.origins?.length) {
        try {
          const origPath = new URL(opts.url).pathname.toLowerCase();
          const curPath = new URL(finalUrl).pathname.toLowerCase();
          if (origPath !== curPath && /\/(login|signin|sign-in|auth\/login|sso|oauth\/authorize)(\/|$)/i.test(curPath)) {
            return { ok: false, authExpired: true, authReason: `redirected to login page (${finalUrl})`, finalUrl, status: mainStatus };
          }
        } catch { /* ignore */ }
      }

      // Optional user script inside rendered page before extraction
      if (opts.script) {
        const scriptOut = await evalIn(`(async () => { ${opts.script} })()`);
        if (scriptOut !== undefined && opts.extractMode === "js") {
          return { ok: true, finalUrl, status: mainStatus, value: typeof scriptOut === "string" ? scriptOut : JSON.stringify(scriptOut) };
        }
      }

      if (mode === "network") {
        if (!matchedNetReq) {
          await waitPred(() => !!matchedNetReq && !inflight.has(matchedNetReq.id), 4000);
        } else if (inflight.has(matchedNetReq.id)) {
          await waitPred(() => !inflight.has(matchedNetReq!.id), 4000);
        }
        if (!matchedNetReq) throw new Error(`no network request matched ${opts.networkPattern}`);
        const { body, base64Encoded } = await send<any>("Network.getResponseBody", { requestId: matchedNetReq.id });
        const textBody = base64Encoded ? Buffer.from(body, "base64").toString("utf8") : String(body ?? "");
        return {
          ok: true, finalUrl, status: matchedNetReq.status ?? mainStatus,
          networkUrl: matchedNetReq.url, networkMethod: matchedNetReq.method, networkBody: textBody,
          networkHeaders: Object.keys(matchedNetReq.headers).length ? matchedNetReq.headers : undefined,
          blockedResources,
        };
      }
      if (mode === "css" && opts.selector) {
        const text = await evalIn(`(() => {
          ${DEEP_SHADOW_HELPER}
          const els = __mbDeepAll(document, ${JSON.stringify(opts.selector)});
          if (!els.length) return null;
          return els.slice(0, 200).map(e => ('value' in e && (e.tagName === 'INPUT' || e.tagName === 'TEXTAREA' || e.tagName === 'SELECT') ? e.value : (e.innerText || e.textContent || '')).replace(/\\s+/g, ' ').trim()).filter(Boolean).join('\\n');
        })()`);
        if (text === null) throw new Error("the CSS selector matched nothing on the page");
        return { ok: true, finalUrl, status: mainStatus, value: String(text), blockedResources };
      }
      if (mode === "js" && opts.selector) {
        const v = await evalIn(`(async () => (${opts.selector}))()`);
        return { ok: true, finalUrl, status: mainStatus, value: v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v), blockedResources };
      }
      if (mode === "snapshot") {
        const snap = await takeSnapshot(this.cdp, sessionId, newRefTable(), { interactive: false }, new Map());
        return { ok: true, finalUrl, status: mainStatus, value: snap.text, blockedResources };
      }
      if (mode === "visual") {
        // Flush 2 animation frames so software-rendered <canvas> / SPA paints commit before capture.
        await evalIn("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))").catch(() => {});
        const shotParams: any = { format: "png" };
        if (opts.selector) {
          const box = await evalIn(`(() => {
            ${DEEP_SHADOW_HELPER}
            const el = __mbDeepOne(document, ${JSON.stringify(opts.selector)});
            if (!el) return null;
            el.scrollIntoView({ block: 'center', inline: 'center' });
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 ? { x: Math.max(0, r.left), y: Math.max(0, r.top), width: r.width, height: r.height, scale: 1 } : null;
          })()`);
          if (!box) throw new Error(`visual selector matched nothing visible: ${opts.selector}`);
          shotParams.clip = box;
        }
        const { data } = await send<any>("Page.captureScreenshot", shotParams);
        return { ok: true, finalUrl, status: mainStatus, screenshotBase64: data, blockedResources };
      }
      if (mode === "text") {
        const html = String(await evalIn("document.documentElement ? document.documentElement.outerHTML : ''") ?? "");
        const visible = String(await evalIn("document.body ? document.body.innerText : ''") ?? "");
        return { ok: true, finalUrl, status: mainStatus, html, value: visible, blockedResources };
      }
      const html = String(await evalIn("document.documentElement ? document.documentElement.outerHTML : ''") ?? "");
      return { ok: true, finalUrl, status: mainStatus, html, blockedResources };
    } finally {
      for (const off of unsubs) { try { off(); } catch { /* ignore */ } }
      if (sessionId) this.cdp.rejectSession(sessionId);
      if (targetId) await this.cdp.send("Target.closeTarget", { targetId }).catch(() => {});
      await this.cdp.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
    }
  }

  /**
   * Render a URL in an isolated BrowserContext and return its outer HTML.
   * Zero tab leaks, zero cookie bleed into the active browsing session.
   */
  async renderHtml(url: string): Promise<string> {
    const r = await this.renderInContext({ url, extractMode: "html" });
    return r.html ?? "";
  }

  // ---- targeted queries -------------------------------------------------

  async getHtml(target: string) {
    return String(await this.callOn(await this.resolve(target), "function(){ return this.innerHTML ?? ''; }") ?? "");
  }

  async getValue(target: string) {
    return String(await this.callOn(await this.resolve(target), "function(){ return this.value ?? this.getAttribute('value') ?? ''; }") ?? "");
  }

  async getAttr(target: string, name: string) {
    const v = await this.callOn(await this.resolve(target), "function(n){ return this.getAttribute(n); }", [name]);
    return v === undefined ? null : String(v);
  }

  async getCount(selector: string) {
    return Number(await this.evaluate(`(() => { ${DEEP_SHADOW_HELPER} return __mbDeepAll(document, ${JSON.stringify(selector)}).length; })()`)) || 0;
  }

  async getBox(target: string) {
    const id = await this.resolve(target);
    const { model } = await this.cdp.send<any>("DOM.getBoxModel", { backendNodeId: id.bid }, id.sid);
    const off = id.sid === this.tab().sessionId ? { x: 0, y: 0 } : await this.rootOffset(id);
    return { x: model.border[0] + off.x, y: model.border[1] + off.y, width: model.width, height: model.height };
  }

  async getStyles(target: string, props = ["display", "visibility", "opacity", "color", "backgroundColor", "fontSize", "fontWeight", "position", "cursor"]) {
    const id = await this.resolve(target);
    return await this.callOn(id, `function(props){ const s = getComputedStyle(this); return Object.fromEntries(props.map(p => [p, s.getPropertyValue(p)])); }`, [props]) as Record<string, string>;
  }

  async isVisible(target: string) {
    try {
      return !!(await this.callOn(await this.resolve(target), `function(){
        const s = getComputedStyle(this), r = this.getBoundingClientRect();
        return this.isConnected && s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
      }`));
    } catch { return false; }
  }

  async isEnabled(target: string) {
    return !(await this.callOn(await this.resolve(target), `function(){
      return !!(this.disabled || this.closest('[aria-disabled="true"],fieldset[disabled]'));
    }`));
  }

  async isChecked(target: string) {
    return !!(await this.callOn(await this.resolve(target), "function(){ return !!(this.checked || this.getAttribute('aria-checked') === 'true'); }"));
  }

  async setChecked(target: string, checked: boolean) {
    const { id } = await this.actionable(target, { hitTest: false });
    const state = await this.callOn(id, `function(){
      const tag = this.tagName;
      const type = (this.type || '').toLowerCase();
      const role = (this.getAttribute('role') || '').toLowerCase();
      const checkable = (tag === 'INPUT' && (type === 'checkbox' || type === 'radio')) || role === 'checkbox' || role === 'radio' || role === 'switch';
      return { checkable, on: !!(this.checked || this.getAttribute('aria-checked') === 'true'), type, tag, role };
    }`) as any;
    if (!state.checkable) throw new ActionError("not_checkable", `${target}: element <${state.tag.toLowerCase()}> is not a checkbox, radio, or switch`);
    if (!checked && state.tag === "INPUT" && state.type === "radio" && state.on)
      throw new ActionError("not_checkable", "a radio button cannot be unchecked");
    if (state.on !== checked) await this.click(target);
    else if (this.activeInflightCount(this.tab()) > 0) await this.networkIdle(50, 200);
  }

  async focus(target: string) {
    const { id } = await this.actionable(target, { enabled: false, hitTest: false });
    await this.callOn(id, "function(){ this.focus(); }");
  }

  async scrollIntoViewTarget(target: string) {
    await this.scrollIntoView(await this.resolve(target));
  }

  async highlight(target: string) {
    const id = await this.resolve(target);
    await this.callOn(id, "function(){ this.style.outline = '2px solid #ff00ff'; this.style.outlineOffset = '1px'; }");
  }

  async upload(target: string, files: string[]) {
    const id = await this.resolve(target);
    const isFileInput = await this.callOn(id, "function(){ return this.tagName === 'INPUT' && (this.type || '').toLowerCase() === 'file'; }").catch(() => false);
    if (!isFileInput) throw new ActionError("not_editable", `${target}: target is not an <input type="file">`);
    await this.cdp.send("DOM.setFileInputFiles", { files, backendNodeId: id.bid }, id.sid);
    return files;
  }

  /** Intercept a dynamically created file chooser triggered by clicking a button. */
  async chooseFiles(triggerTarget: string, files: string[], timeoutMs = 10_000) {
    const sid = this.tab().sessionId;
    await this.cdp.send("Page.setInterceptFileChooserDialog", { enabled: true }, sid);
    try {
      const waitChooser = this.cdp.waitFor("Page.fileChooserOpened", { sessionId: sid, timeoutMs });
      await this.click(triggerTarget);
      const ev = await waitChooser;
      if (ev.backendNodeId) {
        await this.cdp.send("DOM.setFileInputFiles", { files, backendNodeId: ev.backendNodeId }, sid);
      }
      return files;
    } finally {
      await this.cdp.send("Page.setInterceptFileChooserDialog", { enabled: false }, sid).catch(() => {});
    }
  }

  async download(target: string, dir: string, timeoutMs = 30_000) {
    mkdirSync(dir, { recursive: true });
    await this.cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: dir, eventsEnabled: true });
    let filename = "";
    let guid = "";
    let cleanup = () => {};
    const done = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => { cleanup(); reject(new Error(`download did not finish in ${timeoutMs} ms`)); }, timeoutMs);
      const offBegin = this.cdp.on("Browser.downloadWillBegin", (p: any) => {
        if (guid && p.guid !== guid) return;
        guid = p.guid;
        filename = p.suggestedFilename || filename;
      });
      const offProgress = this.cdp.on("Browser.downloadProgress", (p: any) => {
        if (guid && p.guid !== guid) return;
        if (p.state === "completed") { cleanup(); resolve(join(dir, filename || p.guid)); }
        else if (p.state === "canceled") { cleanup(); reject(new Error("download canceled")); }
      });
      cleanup = () => { clearTimeout(timer); offBegin(); offProgress(); };
    });
    try {
      await this.click(target);
      return await done;
    } catch (e) {
      cleanup();
      throw e;
    }
  }

  async pdf(opts: { landscape?: boolean; printBackground?: boolean; scale?: number } = {}) {
    const { data } = await this.send("Page.printToPDF", {
      printBackground: opts.printBackground ?? true, landscape: !!opts.landscape,
      scale: opts.scale ?? 1, preferCSSPageSize: true,
    });
    return Buffer.from(data, "base64");
  }

  async drag(source: string, target: string) {
    const a = await this.actionable(source);
    const b = await this.center(await this.resolve(target));
    const before = Date.now();
    await this.sendInput("Input.dispatchMouseEvent", { type: "mouseMoved", x: a.x, y: a.y, modifiers: this.heldModifiers });
    await this.sendInput("Input.dispatchMouseEvent", { type: "mousePressed", x: a.x, y: a.y, button: "left", buttons: 1, clickCount: 1, modifiers: this.heldModifiers });
    const steps = 8;
    for (let i = 1; i <= steps; i++)
      await this.sendInput("Input.dispatchMouseEvent", { type: "mouseMoved", x: a.x + (b.x - a.x) * i / steps, y: a.y + (b.y - a.y) * i / steps, button: "left", buttons: 1, modifiers: this.heldModifiers });
    await this.sendInput("Input.dispatchMouseEvent", { type: "mouseReleased", x: b.x, y: b.y, button: "left", buttons: 0, clickCount: 1, modifiers: this.heldModifiers });
    await this.settle(before);
  }

  /** Real per-character keystrokes (as opposed to `type`, which inserts text in one event). */
  async typeKeys(text: string) {
    for (const ch of text) {
      if (ch === "\n") { await this.keyDown("Enter"); await this.keyUp("Enter"); continue; }
      const def = resolveKey(ch);
      const code = def?.code ?? "";
      const vk = def?.keyCode ?? ch.toUpperCase().charCodeAt(0);
      await this.sendInput("Input.dispatchKeyEvent", { type: "keyDown", key: ch, text: ch, unmodifiedText: ch, code, windowsVirtualKeyCode: vk, modifiers: this.heldModifiers });
      await this.sendInput("Input.dispatchKeyEvent", { type: "keyUp", key: ch, code, windowsVirtualKeyCode: vk, modifiers: this.heldModifiers });
    }
  }

  private modifierBitIfModifier(keyName: string): number {
    try { return modifierBit(keyName.replace(/(Left|Right)$/i, "")); } catch { return 0; }
  }

  async keyDown(combo: string) {
    const { base, text, keyName } = this.keyBase(combo);
    const bit = this.modifierBitIfModifier(keyName);
    if (bit) this.heldModifiers |= bit;
    await this.sendInput("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...base, modifiers: (base.modifiers as number) | this.heldModifiers, text, unmodifiedText: text });
  }

  async keyUp(combo: string) {
    const { base, keyName } = this.keyBase(combo);
    const bit = this.modifierBitIfModifier(keyName);
    if (bit) this.heldModifiers &= ~bit;
    await this.sendInput("Input.dispatchKeyEvent", { type: "keyUp", ...base, modifiers: this.heldModifiers });
  }

  async mouseMove(x: number, y: number) {
    this.mouseAt = { x, y };
    await this.sendInput("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers: this.heldModifiers });
  }
  async mouseDown(button: "left" | "right" | "middle" = "left") {
    const buttons = button === "left" ? 1 : button === "right" ? 2 : 4;
    await this.sendInput("Input.dispatchMouseEvent", { type: "mousePressed", ...this.mouseAt, button, buttons, clickCount: 1, modifiers: this.heldModifiers });
  }
  async mouseUp(button: "left" | "right" | "middle" = "left") {
    await this.sendInput("Input.dispatchMouseEvent", { type: "mouseReleased", ...this.mouseAt, button, buttons: 0, clickCount: 1, modifiers: this.heldModifiers });
  }
  async mouseWheel(deltaX: number, deltaY: number) {
    await this.sendInput("Input.dispatchMouseEvent", { type: "mouseWheel", ...this.mouseAt, deltaX, deltaY, modifiers: this.heldModifiers });
  }

  // ---- emulation, cookies, storage, network ------------------------------

  async setViewport(width: number, height: number, scale = 1, mobile = false) {
    this.tab().viewport = { width, height };
    await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile });
  }

  async setDevice(name: string) {
    const key = Object.keys(DEVICES).find((k) => k.toLowerCase() === name.toLowerCase());
    const d = key ? DEVICES[key] : undefined;
    if (!d) throw new Error(`unknown device: ${name} (known: ${Object.keys(DEVICES).join(", ")})`);
    await this.setViewport(d.width, d.height, d.scale, d.mobile);
    await this.send("Emulation.setTouchEmulationEnabled", { enabled: d.mobile, maxTouchPoints: d.mobile ? 5 : 1 }).catch(() => {});
    if (d.userAgent) await this.send("Network.setUserAgentOverride", { userAgent: d.userAgent }).catch(() => {});
  }

  async setMedia(opts: { colorScheme?: "dark" | "light" | "no-preference"; reducedMotion?: boolean }) {
    const features: any[] = [];
    if (opts.colorScheme) features.push({ name: "prefers-color-scheme", value: opts.colorScheme });
    if (opts.reducedMotion !== undefined) features.push({ name: "prefers-reduced-motion", value: opts.reducedMotion ? "reduce" : "no-preference" });
    await this.send("Emulation.setEmulatedMedia", { features });
  }

  async setOffline(offline: boolean) {
    await this.send("Network.emulateNetworkConditions", { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  }

  async setHeaders(headers: Record<string, string>) {
    await this.send("Network.setExtraHTTPHeaders", { headers });
  }

  async setGeo(latitude: number, longitude: number, accuracy = 1) {
    await this.send("Emulation.setGeolocationOverride", { latitude, longitude, accuracy });
    try {
      const { url } = await this.info();
      const origin = new URL(url).origin;
      if (origin !== "null") await this.cdp.send("Browser.grantPermissions", { permissions: ["geolocation"], origin });
    } catch { /* file:// and opaque origins cannot be granted */ }
  }

  async cookies(url?: string): Promise<any[]> {
    const r: any = url ? await this.send("Network.getCookies", { urls: [url] }) : await this.send("Network.getAllCookies");
    return r.cookies ?? [];
  }

  async setCookie(cookie: Record<string, unknown>) {
    const r: any = await this.send("Network.setCookie", cookie);
    if (r.success === false) throw new Error("cookie rejected by the browser");
  }

  async clearCookies(url?: string) {
    if (!url) return void await this.send("Network.clearBrowserCookies");
    for (const c of await this.cookies(url)) await this.send("Network.deleteCookies", { name: c.name, domain: c.domain, path: c.path });
  }

  async storage(kind: "local" | "session") {
    const obj = kind === "local" ? "localStorage" : "sessionStorage";
    return await this.evaluate(`(() => { const o = Object.create(null); for (const [k, v] of Object.entries(${obj})) o[k] = v; return o; })()`) as Record<string, string>;
  }

  async setStorage(kind: "local" | "session", key: string, value: string) {
    const obj = kind === "local" ? "localStorage" : "sessionStorage";
    await this.evaluate(`${obj}.setItem(${JSON.stringify(key)}, ${JSON.stringify(value)})`);
  }

  async clearStorage(kind: "local" | "session") {
    const obj = kind === "local" ? "localStorage" : "sessionStorage";
    await this.evaluate(`${obj}.clear()`);
  }

  networkRequests(filter?: string): NetRequest[] {
    const list = [...this.tab().requests.values()];
    return filter ? list.filter((r) => r.url.includes(filter)) : list;
  }

  clearNetwork() { this.tab().requests.clear(); }

  networkHar() {
    const headers = (h?: Record<string, string>) => Object.entries(h ?? {}).map(([name, value]) => ({ name, value: String(value) }));
    const entries = [...this.tab().requests.values()].map((r) => ({
      startedDateTime: new Date(r.ts).toISOString(),
      time: 0,
      request: {
        method: r.method, url: r.url, httpVersion: "HTTP/1.1",
        headers: headers(r.requestHeaders), queryString: [], cookies: [], headersSize: -1, bodySize: -1,
      },
      response: {
        status: r.status ?? 0, statusText: "", httpVersion: "HTTP/1.1",
        headers: headers(r.responseHeaders), cookies: [],
        content: { size: r.size ?? 0, mimeType: r.mime ?? "" },
        redirectURL: "", headersSize: -1, bodySize: r.size ?? -1,
      },
      cache: {},
      timings: { send: 0, wait: 0, receive: 0 },
    }));
    return {
      log: {
        version: "1.2",
        creator: { name: "monad-browser", version: VERSION },
        entries,
      },
    };
  }

  async route(route: Route) {
    const tab = this.tab();
    tab.routes.push(route);
    await this.refreshFetch(tab);
  }

  async unroute(pattern?: string) {
    const tab = this.tab();
    tab.routes = pattern ? tab.routes.filter((r) => r.pattern !== pattern) : [];
    await this.refreshFetch(tab);
  }

  // ---- declarative mock, chaos & VCR replay -----------------------------

  private mockSeq = 0;

  async addMock(input: MockRuleInput): Promise<MockRule> {
    const tab = this.tab();
    const id = input.id?.trim() || `mock-${++this.mockSeq}`;
    const rule: MockRule = {
      ...input,
      id,
      method: input.method ? input.method.toUpperCase() : undefined,
      hits: 0,
      chaosFailures: 0,
      createdAt: new Date().toISOString(),
    };
    const rng = input.seed !== undefined ? createSeededRng(input.seed) : Math.random;
    const idx = tab.mocks.findIndex((m) => m.rule.id === id);
    if (idx >= 0) tab.mocks[idx] = { rule, rng };
    else tab.mocks.push({ rule, rng });
    await this.refreshFetch(tab);
    return rule;
  }

  listMocks() {
    const tab = this.tab();
    return {
      rules: tab.mocks.map((m) => ({ ...m.rule })),
      replay: tab.replay
        ? {
            file: tab.replay.file,
            pattern: tab.replay.pattern,
            strict: tab.replay.strict,
            exchanges: tab.replay.exchanges.length,
            hits: tab.replay.hits,
            misses: tab.replay.misses,
          }
        : null,
      recording: tab.recording
        ? {
            pattern: tab.recording.pattern,
            outPath: tab.recording.outPath,
            captured: tab.recording.exchanges.length,
          }
        : null,
    };
  }

  async removeMock(id: string): Promise<boolean> {
    const tab = this.tab();
    const before = tab.mocks.length;
    tab.mocks = tab.mocks.filter((m) => m.rule.id !== id);
    await this.refreshFetch(tab);
    return tab.mocks.length < before;
  }

  async clearMocks(): Promise<void> {
    const tab = this.tab();
    tab.mocks = [];
    tab.replay = undefined;
    await this.refreshFetch(tab);
  }

  mockRecordStart(pattern: string, outPath: string) {
    const tab = this.tab();
    if (tab.recording) throw new Error(`already recording mocks to ${tab.recording.outPath}; run \`mb mock record stop\` first`);
    tab.recording = { pattern: pattern || "*", outPath, exchanges: [], inflight: new Set() };
    return { pattern: tab.recording.pattern, outPath };
  }

  async mockRecordStop() {
    const tab = this.tab();
    const rec = tab.recording;
    if (!rec) throw new Error("no mock recording is active");
    tab.recording = undefined;
    if (rec.inflight.size) await Promise.allSettled([...rec.inflight]);
    saveMockFixture(rec.outPath, rec.pattern, rec.exchanges);
    return { outPath: rec.outPath, pattern: rec.pattern, count: rec.exchanges.length };
  }

  async mockReplayStart(filePath: string, opts: { strict?: boolean } = {}) {
    const tab = this.tab();
    const fixture = loadMockFixture(filePath);
    tab.replay = {
      file: filePath,
      pattern: fixture.pattern || "*",
      strict: !!opts.strict,
      exchanges: fixture.exchanges,
      cursors: new Map(),
      hits: 0,
      misses: 0,
    };
    await this.refreshFetch(tab);
    return { file: filePath, pattern: tab.replay.pattern, strict: tab.replay.strict, exchanges: fixture.exchanges.length };
  }

  async mockReplayStop(): Promise<boolean> {
    const tab = this.tab();
    const had = !!tab.replay;
    tab.replay = undefined;
    await this.refreshFetch(tab);
    return had;
  }

  async traceStart() {
    if (this.traceActive) throw new Error("a trace is already running");
    await this.send("Tracing.start", {
      categories: "devtools.timeline,disabled-by-default-devtools.timeline",
      transferMode: "ReturnAsStream",
    });
    this.traceActive = true;
    this.flightRecorder = new FlightRecorder();
    this.flightRecorder.record({ commandId: "trace-start", revision: this.tab().rev, kind: "action", summary: "trace started", url: this.tab().url, ok: true });
  }

  async traceStop(path: string) {
    if (!this.traceActive) throw new Error("no trace is running");
    this.traceActive = false;
    try {
      const done = this.cdp.waitFor("Tracing.tracingComplete", { timeoutMs: 30_000 });
      await this.send("Tracing.end");
      const { stream } = await done;
      if (!stream) throw new Error("Chrome did not return a trace stream");
      const chunks: Buffer[] = [];
      while (true) {
        const r: any = await this.send("IO.read", { handle: stream, size: 1 << 20 });
        chunks.push(Buffer.from(r.data, r.base64Encoded ? "base64" : "utf8"));
        if (r.eof) break;
      }
      await this.send("IO.close", { handle: stream }).catch(() => {});
      writeFileSync(path, Buffer.concat(chunks));
      this.flightRecorder?.record({ commandId: "trace-stop", revision: this.tab().rev, kind: "action", summary: "trace saved", url: this.tab().url, ok: true });
      if (this.flightRecorder) {
        writeFileSync(`${path}.flight.jsonl`, this.flightRecorder.exportJsonl(), { mode: 0o600 });
      }
      return path;
    } catch (e: any) {
      this.flightRecorder?.record({ commandId: "trace-stop", revision: this.tab().rev, kind: "action", summary: `trace stop error: ${e?.message ?? e}`, url: this.tab().url, ok: false });
      throw e;
    }
  }

  // ---- dialogs ----------------------------------------------------------

  dialogStatus() { return this.pendingDialog; }

  async dialogAccept(promptText?: string) {
    const d = this.pendingDialog;
    if (!d) throw new Error("no JavaScript dialog is open");
    await this.cdp.send("Page.handleJavaScriptDialog", { accept: true, promptText: promptText ?? d.defaultPrompt ?? "" }, d.sessionId);
    this.pendingDialog = undefined;
  }

  async dialogDismiss() {
    const d = this.pendingDialog;
    if (!d) throw new Error("no JavaScript dialog is open");
    await this.cdp.send("Page.handleJavaScriptDialog", { accept: false }, d.sessionId);
    this.pendingDialog = undefined;
  }

  // ---- screenshots ------------------------------------------------------

  async annotatedScreenshot(opts: { fullPage?: boolean; target?: string; format?: "png" | "jpeg"; quality?: number } = {}) {
    const tab = this.tab();
    await this.ensureLive(tab);
    // If no snapshot has been taken on this page yet, collect refs automatically so --annotate always draws badges.
    if (tab.refs.byRef.size === 0) {
      await takeSnapshot(this.cdp, tab.sessionId, tab.refs, { interactive: true, viewportSize: tab.viewport, docEpoch: tab.docEpoch }, tab.oopifs);
    }
    const scroll = opts.fullPage
      ? await this.evaluate("({ x: window.scrollX || 0, y: window.scrollY || 0 })").catch(() => ({ x: 0, y: 0 }))
      : { x: 0, y: 0 };
    const sx = Number(scroll?.x) || 0;
    const sy = Number(scroll?.y) || 0;
    const items: { ref: number; role: string; name: string; x: number; y: number }[] = [];
    for (const [ref, entry] of tab.refs.byRef) {
      const b = await this.quadBox(entry.el);
      if (b) {
        const px = Math.max(2, b.x + (opts.fullPage ? sx : 0));
        const py = Math.max(14, b.y + (opts.fullPage ? sy : 0));
        items.push({ ref, role: entry.role, name: entry.name, x: px, y: py });
      }
    }
    const cap = opts.fullPage ? 200 : 100;
    const capped = items.slice(0, cap);
    const pos = opts.fullPage ? "absolute" : "fixed";
    const html = capped.map((i) =>
      `<span style="position:${pos};left:${i.x}px;top:${i.y}px;transform:translate(0,-100%);` +
      `background:#ff0;color:#000;border:1px solid #000;border-radius:2px;font:11px/1.2 monospace;padding:1px 3px;z-index:2147483647">${i.ref}</span>`).join("");
    const wrapCss = opts.fullPage
      ? "position:absolute;left:0;top:0;width:0;height:0;overflow:visible;pointer-events:none;z-index:2147483647"
      : "position:fixed;inset:0;pointer-events:none;z-index:2147483647";
    await this.evaluate(`(() => {
      document.getElementById('__monad_annot')?.remove();
      const d = document.createElement('div');
      d.id = '__monad_annot';
      d.style.cssText = ${JSON.stringify(wrapCss)};
      d.innerHTML = ${JSON.stringify(html)};
      document.documentElement.appendChild(d);
      return true;
    })()`);
    try {
      const buf = await this.screenshot({ ...opts, ifChanged: false });
      if (!buf) throw new Error("screenshot failed");
      const legend = capped.map((i) => `[${i.ref}] @${i.ref} ${i.role}${i.name ? ` "${i.name}"` : ""}`);
      if (items.length > capped.length) legend.push(`… ${items.length - capped.length} more`);
      return { buffer: buf, legend };
    } finally {
      await this.evaluate("document.getElementById('__monad_annot')?.remove()").catch(() => {});
    }
  }

  async back() { const b = Date.now(); await this.evaluate("history.back()"); await this.settle(b); }
  async forward() { const b = Date.now(); await this.evaluate("history.forward()"); await this.settle(b); }
  async reload() { const b = Date.now(); await this.send("Page.reload", {}); await this.settle(b); }

  listTabs() {
    return [...this.tabs.values()].map((t, i) => {
      const tags = [t.userOwned ? "(user)" : "", t.lifecycleState !== "live" ? `[${t.lifecycleState}]` : ""].filter(Boolean).join(" ");
      return `${t === this.current ? "*" : " "} [${i}] ${t.title || "(untitled)"} — ${t.url}${tags ? ` ${tags}` : ""}`;
    }).join("\n");
  }

  async switchTab(index: number) {
    const t = [...this.tabs.values()][index];
    if (!t) throw new Error(`no tab ${index}`);
    this.current = t;
    await this.ensureLive(t);
    await this.cdp.send("Target.activateTarget", { targetId: t.targetId }).catch(() => {});
  }

  async tabKeep(mode: "live" | "throttled" | "frozen", index?: number) {
    const t = index === undefined ? this.current : [...this.tabs.values()][index];
    if (!t) throw new Error("no such tab");
    if (mode === "frozen") {
      await this.cdp.send("Page.setWebLifecycleState", { state: "frozen" }, t.sessionId).catch(() => {});
    } else {
      await this.cdp.send("Page.setWebLifecycleState", { state: "active" }, t.sessionId).catch(() => {});
    }
    t.lifecycleState = mode;
    return `ok tab [${[...this.tabs.values()].indexOf(t)}] keep=${mode}`;
  }

  async closeTab(index?: number, force = false) {
    const t = index === undefined ? this.current : [...this.tabs.values()][index];
    if (!t) throw new Error("no such tab");
    if (t.userOwned && !force) {
      throw new ActionError("user_tab_protected", "refusing to close a user-owned tab from an attached browser (pass --force to override)");
    }
    this.cleanupTab(t);
    this.tabs.delete(t.targetId);
    await this.cdp.send("Target.closeTarget", { targetId: t.targetId });
    if (this.current === t) this.current = [...this.tabs.values()].at(-1);
    if (!this.current) await this.newTab();
  }

  async close() {
    if (this.contextPool) {
      await this.contextPool.drain().catch(() => {});
      this.contextPool = undefined;
    }
    for (const tab of this.tabs.values()) {
      if (tab.lifecycleState === "frozen") {
        await this.cdp.send("Page.setWebLifecycleState", { state: "active" }, tab.sessionId).catch(() => {});
      }
      this.cleanupTab(tab);
    }
    this.tabs.clear();
    try { if (this.chrome?.proc && !this.externalCdp) await this.cdp.send("Browser.close").catch(() => {}); } catch { /* ignore */ }
    this.cdp?.close();
    if (this.chrome?.proc && this.chrome.proc.exitCode === null) {
      await new Promise((r) => { const t = setTimeout(() => { killChrome(this.chrome!.proc!); r(null); }, 2000); this.chrome!.proc!.once("exit", () => { clearTimeout(t); r(null); }); });
    }
    this.chrome?.relay?.close();
    if (this.chrome?.ephemeral) cleanupProfile(this.chrome.userDataDir);
    if (this.opts.ephemeralProfileDir) cleanupProfile(this.opts.ephemeralProfileDir);
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
