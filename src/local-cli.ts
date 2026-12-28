// Shared CLI runners for local/isolated commands (`map`, `crawl`, `audit`, `assert`).
// Used by both `src/main.ts` (direct CLI) and `src/mcp.ts` (in-process MCP forwarding).
import { resolve as resolvePath } from "node:path";
import { parseArgs } from "./commands.js";
import { parseDelayMs } from "./mock.js";

export type LocalCliResult = {
  out?: string;
  exitCode?: number;
};

function multiList(flags: Record<string, string | boolean>, multi: Record<string, string[]>, key: string): string[] {
  if (multi[key]?.length) return multi[key];
  if (typeof flags[key] === "string") return [flags[key] as string];
  return [];
}

async function resolveVaultHttpHeaders(authName: string | undefined, url: string): Promise<{
  headers?: Record<string, string>;
  cookies?: any[];
  origins?: any[];
}> {
  if (!authName) return {};
  const { getVaultEntry, cookieHeaderForUrl } = await import("./auth.js");
  const entry = getVaultEntry(authName);
  const headers: Record<string, string> = { ...(entry.headers ?? {}) };
  const cookie = cookieHeaderForUrl(entry.state, url);
  if (cookie) headers.Cookie = cookie;
  return {
    headers: Object.keys(headers).length ? headers : undefined,
    cookies: entry.state?.cookies,
    origins: entry.state?.origins,
  };
}

const MAP_FLAGS = new Set([
  "max-urls", "depth", "include", "exclude", "same-origin", "all-origins",
  "ignore-robots", "auth", "timeout", "json", "help",
]);

export async function runMapCli(argv: string[]): Promise<LocalCliResult> {
  const { args, flags, multi } = parseArgs(argv);
  for (const k of Object.keys(flags)) if (!MAP_FLAGS.has(k)) throw new Error(`unknown flag: --${k}`);
  const url = args[0];
  if (!url) throw new Error("usage: mb map <url> [--max-urls N] [--depth N] [--include GLOB] [--exclude GLOB] [--all-origins] [--ignore-robots] [--auth NAME] [--json]");
  const auth = await resolveVaultHttpHeaders(typeof flags.auth === "string" ? flags.auth : undefined, url);
  const { mapSite } = await import("./crawl.js");
  const res = await mapSite(url, {
    maxUrls: flags["max-urls"] !== undefined ? Number(flags["max-urls"]) : undefined,
    depth: flags.depth !== undefined ? Number(flags.depth) : undefined,
    include: multiList(flags, multi, "include"),
    exclude: multiList(flags, multi, "exclude"),
    sameOrigin: !flags["all-origins"],
    respectRobots: !flags["ignore-robots"],
    timeoutMs: flags.timeout !== undefined ? Number(flags.timeout) : undefined,
    headers: auth.headers,
  });
  if (flags.json) return { out: JSON.stringify(res, null, 2) };
  return { out: res.urls.join("\n") };
}

const CRAWL_FLAGS = new Set([
  "max-pages", "depth", "concurrency", "include", "exclude", "same-origin", "all-origins",
  "ignore-robots", "render-mode", "render", "no-render", "delay", "out-dir", "auth",
  "jsonl", "json", "timeout", "low-memory", "help",
]);

export async function runCrawlCli(
  argv: string[],
  opts: { cwd: string; streamJsonl?: (line: string) => void } = { cwd: process.cwd() },
): Promise<LocalCliResult> {
  const { args, flags, multi } = parseArgs(argv);
  for (const k of Object.keys(flags)) if (!CRAWL_FLAGS.has(k)) throw new Error(`unknown flag: --${k}`);
  const url = args[0];
  if (!url) throw new Error("usage: mb crawl <url> [--max-pages N] [--depth N] [--concurrency N] [--render-mode auto|always|never] [--out-dir DIR] [--jsonl] [--json]");

  let renderMode: "auto" | "always" | "never" = "auto";
  if (typeof flags["render-mode"] === "string") {
    const m = flags["render-mode"].toLowerCase();
    if (m !== "auto" && m !== "always" && m !== "never") throw new Error(`invalid --render-mode "${m}" (expected auto, always, or never)`);
    renderMode = m;
  } else if (typeof flags.render === "string") {
    const m = flags.render.toLowerCase();
    if (m !== "auto" && m !== "always" && m !== "never") throw new Error(`invalid --render "${m}" (expected auto, always, or never)`);
    renderMode = m;
  } else if (flags["no-render"]) {
    renderMode = "never";
  } else if (flags.render === true) {
    renderMode = "always";
  }

  const auth = await resolveVaultHttpHeaders(typeof flags.auth === "string" ? flags.auth : undefined, url);
  const { crawlSite, formatCrawlSummary } = await import("./crawl.js");

  // Lazy headless Chrome fallback: never starts Chrome unless --render-mode always or auto hits an SPA shell.
  let lazyBrowser: import("./browser.js").Browser | undefined;
  let starting: Promise<void> | undefined;
  const renderHtml = renderMode === "never" ? undefined : async (pageUrl: string) => {
    if (!lazyBrowser) {
      const { Browser } = await import("./browser.js");
      if (!lazyBrowser) {
        lazyBrowser = new Browser({ headful: false, lowMemory: !!flags["low-memory"] || process.env.MONAD_LOW_MEMORY === "1" });
        starting = lazyBrowser.start();
      }
    }
    await starting;
    const r = await lazyBrowser!.renderInContext({
      url: pageUrl,
      extractMode: "html",
      blockResources: true,
      headers: auth.headers,
      cookies: auth.cookies,
      origins: auth.origins,
      timeoutMs: flags.timeout !== undefined ? Number(flags.timeout) : 15_000,
    });
    return { html: r.html ?? "", finalUrl: r.finalUrl, status: r.status };
  };

  const jsonlLines: string[] = [];
  try {
    const res = await crawlSite(url, {
      maxPages: flags["max-pages"] !== undefined ? Number(flags["max-pages"]) : undefined,
      depth: flags.depth !== undefined ? Number(flags.depth) : undefined,
      concurrency: flags.concurrency !== undefined ? Number(flags.concurrency) : undefined,
      include: multiList(flags, multi, "include"),
      exclude: multiList(flags, multi, "exclude"),
      sameOrigin: !flags["all-origins"],
      respectRobots: !flags["ignore-robots"],
      render: renderMode,
      delayMs: typeof flags.delay === "string" ? parseDelayMs(flags.delay) : undefined,
      timeoutMs: flags.timeout !== undefined ? Number(flags.timeout) : undefined,
      outDir: typeof flags["out-dir"] === "string" ? resolvePath(opts.cwd, flags["out-dir"]) : undefined,
      headers: auth.headers,
      renderHtml,
      onPage: flags.jsonl
        ? (page) => {
            const line = JSON.stringify(page);
            if (opts.streamJsonl) opts.streamJsonl(line);
            else jsonlLines.push(line);
          }
        : undefined,
    });

    if (flags.jsonl) return { out: opts.streamJsonl ? "" : jsonlLines.join("\n") };
    if (flags.json) return { out: JSON.stringify(res, null, 2) };
    return { out: formatCrawlSummary(res) };
  } finally {
    await lazyBrowser?.close().catch(() => {});
  }
}

const AUDIT_FLAGS = new Set([
  "only", "fail-under", "fail-on", "auth", "markdown", "json", "timeout", "low-memory", "help",
]);

export async function runAuditCli(
  argv: string[],
  opts: { fetchActiveTabReport?: (onlyArg?: string, timeoutMs?: number) => Promise<import("./audit.js").AuditReport> } = {},
): Promise<LocalCliResult> {
  const { args, flags } = parseArgs(argv);
  for (const k of Object.keys(flags)) if (!AUDIT_FLAGS.has(k)) throw new Error(`unknown flag: --${k}`);
  const { auditPassesGate, formatAuditMarkdown, formatAuditText, parseAuditCategories, runPageAudit } = await import("./audit.js");

  const only = typeof flags.only === "string" ? parseAuditCategories(flags.only) : undefined;
  const failUnder = flags["fail-under"] !== undefined ? Number(flags["fail-under"]) : undefined;
  if (failUnder !== undefined && (!Number.isFinite(failUnder) || failUnder < 0 || failUnder > 100)) {
    throw new Error("--fail-under must be a number between 0 and 100");
  }
  const failOn = typeof flags["fail-on"] === "string" ? flags["fail-on"].toLowerCase() : undefined;
  if (failOn && failOn !== "error" && failOn !== "warn") {
    throw new Error('--fail-on must be "error" or "warn"');
  }
  const timeoutMs = flags.timeout !== undefined ? Number(flags.timeout) : undefined;
  const url = args[0];

  let report: import("./audit.js").AuditReport;
  if (!url) {
    if (!opts.fetchActiveTabReport) throw new Error("usage: mb audit <url> [options] (or run with an active browser session)");
    report = await opts.fetchActiveTabReport(typeof flags.only === "string" ? flags.only : undefined, timeoutMs);
  } else {
    const auth = await resolveVaultHttpHeaders(typeof flags.auth === "string" ? flags.auth : undefined, url);
    const { Browser } = await import("./browser.js");
    const browser = new Browser({ headful: false, lowMemory: !!flags["low-memory"] || process.env.MONAD_LOW_MEMORY === "1" });
    await browser.start();
    try {
      report = await runPageAudit(browser, {
        url,
        only,
        timeoutMs,
        headers: auth.headers,
        cookies: auth.cookies,
        origins: auth.origins,
      });
    } finally {
      await browser.close().catch(() => {});
    }
  }

  const gate = auditPassesGate(report, { failUnder, failOn: failOn as "error" | "warn" | undefined });
  let out: string;
  if (flags.json) {
    out = JSON.stringify({ ...report, gate }, null, 2);
  } else if (flags.markdown) {
    out = formatAuditMarkdown(report);
  } else {
    out = formatAuditText(report);
    if (!gate.ok) out += `\n\ngate failed: ${gate.reasons.join("; ")}`;
  }
  return { out, exitCode: gate.ok ? 0 : 1 };
}

const ASSERT_FLAGS = new Set([
  "spec", "base-url", "auth", "status", "url-matches", "title-contains", "title-equals",
  "visible", "hidden", "text-contains", "text-not-contains", "count",
  "no-console-errors", "no-failed-requests", "max-ms", "timeout",
  "screenshot-on-fail", "junit", "json", "low-memory", "help",
]);

export async function runAssertCli(argv: string[], opts: { cwd: string } = { cwd: process.cwd() }): Promise<LocalCliResult> {
  const { args, flags, multi } = parseArgs(argv);
  for (const k of Object.keys(flags)) if (!ASSERT_FLAGS.has(k)) throw new Error(`unknown flag: --${k}`);
  const {
    formatAssertText, loadAssertSpec, parseCountFlag, runAssertSpec, writeJunitXml,
  } = await import("./assert.js");

  let spec: import("./assert.js").AssertSpec;
  if (typeof flags.spec === "string") {
    spec = loadAssertSpec(resolvePath(opts.cwd, flags.spec));
  } else {
    const url = args[0];
    if (!url) {
      throw new Error("usage: mb assert <url> [--status N] [--visible CSS] [--text-contains STR] [--no-console-errors] [--junit FILE] | mb assert --spec FILE");
    }
    const checks: import("./assert.js").AssertChecks = {};
    if (flags.status !== undefined) checks.status = Number(flags.status);
    if (typeof flags["url-matches"] === "string") checks.urlMatches = flags["url-matches"];
    if (typeof flags["title-contains"] === "string") checks.titleContains = flags["title-contains"];
    if (typeof flags["title-equals"] === "string") checks.titleEquals = flags["title-equals"];
    const vis = multiList(flags, multi, "visible");
    if (vis.length) checks.visible = vis;
    const hid = multiList(flags, multi, "hidden");
    if (hid.length) checks.hidden = hid;
    const tc = multiList(flags, multi, "text-contains");
    if (tc.length) checks.textContains = tc;
    const tnc = multiList(flags, multi, "text-not-contains");
    if (tnc.length) checks.textNotContains = tnc;
    const counts = multiList(flags, multi, "count");
    if (counts.length) {
      checks.count = {};
      for (const raw of counts) {
        const parsed = parseCountFlag(raw);
        checks.count[parsed.selector] = parsed.expected;
      }
    }
    if (flags["no-console-errors"]) checks.noConsoleErrors = true;
    if (flags["no-failed-requests"]) checks.noFailedRequests = true;
    if (flags["max-ms"] !== undefined) checks.maxMs = Number(flags["max-ms"]);
    if (!Object.keys(checks).length) {
      checks.status = 200;
      checks.noConsoleErrors = true;
    }
    spec = {
      name: url,
      timeoutMs: flags.timeout !== undefined ? Number(flags.timeout) : undefined,
      steps: [{ open: url }, { assert: checks, name: "assertions" }],
    };
  }

  const { Browser } = await import("./browser.js");
  const browser = new Browser({ headful: false, lowMemory: !!flags["low-memory"] || process.env.MONAD_LOW_MEMORY === "1" });
  await browser.start();
  let result: import("./assert.js").AssertRunResult;
  try {
    result = await runAssertSpec(browser, spec, {
      baseUrl: typeof flags["base-url"] === "string" ? flags["base-url"] : undefined,
      auth: typeof flags.auth === "string" ? flags.auth : undefined,
      screenshotOnFail: typeof flags["screenshot-on-fail"] === "string" ? flags["screenshot-on-fail"] : undefined,
      cwd: opts.cwd,
    });
  } finally {
    await browser.close().catch(() => {});
  }

  if (typeof flags.junit === "string") {
    writeJunitXml(resolvePath(opts.cwd, flags.junit), result);
  }
  const out = flags.json ? JSON.stringify(result, null, 2) : formatAssertText(result);
  return { out, exitCode: result.passed ? 0 : 1 };
}
