// MCP server over stdio (newline-delimited JSON-RPC 2.0). Tools forward to the same warm session daemon
// the CLI uses, so an agent can mix MCP calls and shell `mb` calls on one browser.
// Local/browserless commands (watch, auth list/show/delete, profiles, doctor, skills, flow list/show/delete)
// execute directly in-process so MCP agents can use every v0.3 capability seamlessly.
import { createInterface } from "node:readline";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call, request, startDaemon } from "./client.js";
import { RUN_HELP } from "./run.js";
import { VERSION } from "./version.js";

type Tool = {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required: string[]; additionalProperties: false };
  argv: (a: any) => string[];
  image?: boolean;
};

const str = (description: string) => ({ type: "string", description });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object" as const, properties, required, additionalProperties: false as const,
});
const T = "Target: @N ref from a snapshot, text=Label, role=button:Name, or CSS (pierces open Shadow DOM).";

const GLOBAL_FORBIDDEN_FLAGS = new Set([
  "--session", "--config", "--cdp", "--headful", "--profile", "--chrome", "--proxy",
  "--allowed-domains", "--ignore-https-errors", "--init-script", "--extension", "--args",
  "--auto-connect", "--no-sandbox", "--low-memory",
]);

function assertSafeArgv(argv: string[]) {
  if (!Array.isArray(argv) || !argv.length || argv.some((x) => typeof x !== "string"))
    throw new Error("argv must be a non-empty string array");
  for (const a of argv) {
    if (a === "--") break;
    const flag = a.split("=", 1)[0];
    if (GLOBAL_FORBIDDEN_FLAGS.has(flag))
      throw new Error(`flag ${flag} cannot be passed via MCP tool arguments`);
  }
}

function validateArgs(tool: Tool, args: Record<string, unknown>) {
  const allowed = new Set(Object.keys(tool.inputSchema.properties));
  for (const k of Object.keys(args)) {
    if (k.startsWith("__")) continue;
    if (!allowed.has(k)) throw new Error(`unexpected argument "${k}" for ${tool.name}`);
  }
  for (const req of tool.inputSchema.required) {
    if (args[req] === undefined) throw new Error(`missing required argument "${req}" for ${tool.name}`);
  }
}

const isRef = (s: unknown) => typeof s === "string" && /^@?e?\d+$/.test(s.trim());

export const TOOLS: Tool[] = [
  {
    name: "browser_run",
    description: `Run a multi-step browser plan in one call (async JS). Only log()/return output comes back.\n${RUN_HELP.split("\n").slice(1, 5).join("\n")}`,
    inputSchema: obj({ code: str("async JS, e.g. await goto('x.com'); await authLogin('gh'); return await snapshot({ viewportOnly: true })") }, ["code"]),
    argv: (a) => ["run", "--", a.code],
  },
  {
    name: "browser_open",
    description: "Navigate the current tab and return the page snapshot.",
    inputSchema: obj({ url: str("URL or host") }, ["url"]),
    argv: (a) => ["open", "-s", "--", a.url],
  },
  {
    name: "browser_snapshot",
    description: "Accessibility snapshot with @N refs. Apply JSON deltas only to matching baseRevision; use full=true for a fresh baseline. Diff and JSON can reuse verified trees. For ranking use browser_command with snapshot --focus TEXT --budget N --priority interactive|content.",
    inputSchema: obj({
      interactive: { type: "boolean", description: "only interactive elements" },
      diff: { type: "boolean" },
      full: { type: "boolean" },
      json: { type: "boolean" },
      viewport: { type: "boolean", description: "visible viewport only" },
      selector: str("CSS selector (or @ref) to scope snapshot"),
      root: str("optional @ref root to scope snapshot"),
    }),
    argv: (a) => {
      const rootRef = a.root || (isRef(a.selector) ? a.selector : undefined);
      const cssSel = a.selector && !isRef(a.selector) ? a.selector : undefined;
      return [
        "snapshot",
        ...(a.interactive ? ["-i"] : []),
        ...(a.diff ? ["-d"] : []),
        ...(a.full ? ["--full"] : []),
        ...(a.json ? ["--json"] : []),
        ...(a.viewport ? ["--viewport"] : []),
        ...(cssSel ? ["--selector", cssSel] : []),
        ...(rootRef ? ["--root", rootRef] : []),
      ];
    },
  },
  {
    name: "browser_read",
    description: "Read a URL as markdown/text without launching Chrome (supports --auth vault & llms.txt), or the active tab's readable text.",
    inputSchema: obj({
      url: str("optional URL; omit to read the active tab"),
      auth: str("optional encrypted auth vault profile name for URL reads"),
      llms: { type: "string", enum: ["index", "full"], description: "read nearest llms.txt or llms-full.txt" },
      outline: { type: "boolean", description: "headings only" },
      filter: str("keep sections containing this text"),
      raw: { type: "boolean", description: "return the response body unchanged" },
    }),
    argv: (a) => [
      "read",
      ...(a.auth ? ["--auth", a.auth] : []),
      ...(a.llms ? ["--llms", a.llms] : []),
      ...(a.outline ? ["--outline"] : []),
      ...(a.filter ? ["--filter", a.filter] : []),
      ...(a.raw ? ["--raw"] : []),
      ...(a.url ? ["--", a.url] : []),
    ],
  },
  {
    name: "browser_get",
    description: "Read one value from the page instead of a whole snapshot: text, html, value, attr, title, url, cdp-url, count, box, or styles.",
    inputSchema: obj({
      what: { type: "string", enum: ["text", "html", "value", "attr", "title", "url", "cdp-url", "count", "box", "styles"] },
      target: str("optional @N/selector for element queries"),
      name: str("attribute name for attr"),
    }, ["what"]),
    argv: (a) => ["get", "--", a.what, ...(a.target ? [a.target] : []), ...(a.name ? [a.name] : [])],
  },
  {
    name: "browser_find",
    description: "Semantic locator: find by role, text, label, placeholder, alt, title, testid, first, last, or nth and act (click/fill/check/uncheck/hover/text/focus).",
    inputSchema: obj({
      locator: { type: "string", enum: ["role", "text", "label", "placeholder", "alt", "title", "testid", "first", "last", "nth"] },
      value: str("locator value"),
      action: { type: "string", enum: ["click", "fill", "check", "uncheck", "hover", "text", "focus"] },
      text: str("value for fill"),
      name: str("accessible-name filter for role"),
    }, ["locator", "value", "action"]),
    argv: (a) => ["find", ...(a.name ? ["--name", a.name] : []), "--", a.locator, a.value, a.action, ...(a.text !== undefined ? [a.text] : [])],
  },
  {
    name: "browser_check",
    description: "Check or uncheck a checkbox/radio (checked=false unchecks).",
    inputSchema: obj({ target: str("element"), checked: { type: "boolean" } }, ["target"]),
    argv: (a) => [a.checked === false ? "uncheck" : "check", "--", a.target],
  },
  {
    name: "browser_click",
    description: `Click (auto-waits until actionable) and return what changed. ${T}`,
    inputSchema: obj({
      target: str("element"),
      double: { type: "boolean" },
      button: { type: "string", enum: ["left", "right", "middle"] },
      modifiers: { type: "array", items: { type: "string" }, description: "modifier keys e.g. ['Shift','Control']" },
    }, ["target"]),
    argv: (a) => [
      "click",
      ...(a.double ? ["--count", "2"] : []),
      ...(a.button ? ["--button", a.button] : []),
      ...(Array.isArray(a.modifiers) && a.modifiers.length ? ["--modifiers", a.modifiers.join(",")] : []),
      "-s", "--", a.target,
    ],
  },
  {
    name: "browser_fill",
    description: `Clear and fill a field (supports date/time/color/range & strict preconditions); submit=true presses Enter. ${T}`,
    inputSchema: obj({ target: str("field"), text: str("value"), submit: { type: "boolean" } }, ["target", "text"]),
    argv: (a) => ["fill", ...(a.submit ? ["--submit"] : []), "-s", "--", a.target, a.text],
  },
  {
    name: "browser_press",
    description: "Press a key or chord (Enter, Tab, Escape, Control+a, Shift+1) and return what changed.",
    inputSchema: obj({ key: str("key") }, ["key"]),
    argv: (a) => ["press", "-s", "--", a.key],
  },
  {
    name: "browser_select",
    description: `Choose option(s) in a <select>. ${T}`,
    inputSchema: obj({
      target: str("select"),
      values: { type: "array", items: { type: "string" } },
      by: { type: "string", enum: ["value", "label", "index"] },
    }, ["target", "values"]),
    argv: (a) => ["select", ...(a.by ? ["--by", a.by] : []), "--", a.target, ...a.values],
  },
  {
    name: "browser_text",
    description: "Visible text of the page or one element (for reading content).",
    inputSchema: obj({ target: str("optional element") }),
    argv: (a) => ["text", ...(a.target ? ["--", a.target] : [])],
  },
  {
    name: "browser_screenshot",
    description: "Screenshot of the viewport, full page, or element as an image; annotate=true draws @ref badges (works with full=true too).",
    inputSchema: obj({
      full: { type: "boolean" },
      target: str("optional @ref or CSS selector to capture"),
      annotate: { type: "boolean", description: "overlay @ref badges and return legend" },
      ifChanged: { type: "boolean", description: "skip capture if unchanged" },
      threshold: { type: "number", description: "pixel diff threshold 0..1 when ifChanged=true" },
    }),
    argv: (a) => [
      "screenshot", "--jpeg",
      ...(a.full ? ["--full"] : []),
      ...(a.target ? ["--on", a.target] : []),
      ...(a.annotate ? ["--annotate"] : []),
      ...(a.ifChanged ? ["--if-changed"] : []),
      ...(a.threshold !== undefined ? ["--threshold", String(a.threshold)] : []),
      "--", a.__path,
    ],
    image: true,
  },
  {
    name: "browser_command",
    description: "Pass CLI argv without launch flags. Supports query, observe, audit (A11y/Security/SEO/Perf), map/crawl (local site mapper & Markdown crawler), mock/chaos (network mocking, latency/failure injection & VCR record/replay), assert (declarative smoke tests + JUnit), watch (add/check/explain/export/import), flow, tabs, cookies, network, auth, webmcp, live, trace, skills and diff. Use the CLI for --profile.",
    inputSchema: obj({ argv: { type: "array", items: { type: "string" } } }, ["argv"]),
    argv: (a) => { assertSafeArgv(a.argv); return a.argv; },
  },
];

/** Handle CLI-local / browserless commands in-process so MCP agents can manage watch, map, crawl, audit, assert, auth, profiles, skills, flows & doctor. */
async function tryRunLocalMcp(argv: string[], session: string, launch: string[]): Promise<{ ok: boolean; out?: string; error?: string } | null> {
  const cmd = argv[0];
  try {
    if (cmd === "map") {
      const { runMapCli } = await import("./local-cli.js");
      const r = await runMapCli(argv.slice(1));
      return { ok: true, out: r.out ?? "" };
    }
    if (cmd === "crawl") {
      const { runCrawlCli } = await import("./local-cli.js");
      const r = await runCrawlCli(argv.slice(1), { cwd: process.cwd() });
      return { ok: true, out: r.out ?? "" };
    }
    if (cmd === "audit") {
      // No-URL audit runs against the warm daemon tab; URL audit runs isolated locally.
      const hasUrl = argv.slice(1).some((a, idx, arr) => !a.startsWith("-") && (idx === 0 || !["--only", "--fail-under", "--fail-on", "--auth", "--timeout"].includes(arr[idx - 1])));
      if (!hasUrl) return null;
      const { runAuditCli } = await import("./local-cli.js");
      const r = await runAuditCli(argv.slice(1));
      return { ok: (r.exitCode ?? 0) === 0, out: r.out ?? "", ...(r.exitCode ? { error: r.out || "audit gate failed" } : {}) };
    }
    if (cmd === "assert") {
      const { runAssertCli } = await import("./local-cli.js");
      const r = await runAssertCli(argv.slice(1), { cwd: process.cwd() });
      return { ok: (r.exitCode ?? 0) === 0, out: r.out ?? "", ...(r.exitCode ? { error: r.out || "assertions failed" } : {}) };
    }
    if (cmd === "watch") {
      if (argv[1] === "run") return { ok: false, error: "watch run is a foreground loop; use watch add/check/list/logs/history in MCP" };
      if (argv[1] === "install-service" && !argv.includes("--print")) {
        return { ok: false, error: "watch install-service modifies system users and systemd units; run `sudo mb watch install-service` in your terminal (or pass --print to preview)" };
      }
      if (argv[1] === "uninstall-service") {
        return { ok: false, error: "watch uninstall-service modifies systemd units; run `sudo mb watch uninstall-service` in your terminal" };
      }
      const { runWatchCommand } = await import("./watch-cli.js");
      const r = await runWatchCommand(argv.slice(1), { cwd: process.cwd() });
      if (r.startDaemon) {
        try { await request(session, ["status"], 2000); }
        catch { await startDaemon(session, [...launch, "--watch-only"]).catch(() => {}); }
      }
      return { ok: (r.exitCode ?? 0) === 0, out: r.out ?? "ok", ...(r.exitCode ? { error: r.out || "watch command failed" } : {}) };
    }
    if (cmd === "profiles") {
      const { discoverChromeProfiles } = await import("./profiles.js");
      const list = discoverChromeProfiles();
      const out = argv.includes("--json")
        ? JSON.stringify({ profiles: list })
        : (list.length ? list.map((p) => `${p.browser}\t${p.displayName}\t(${p.dirName})\t${p.profilePath}`).join("\n") : "no Chrome/Chromium profiles found");
      return { ok: true, out };
    }
    if (cmd === "doctor") {
      const { doctor, doctorReport } = await import("./doctor.js");
      const fix = argv.includes("--fix");
      return { ok: true, out: argv.includes("--json") ? JSON.stringify(doctorReport(fix), null, 2) : doctor(fix) };
    }
    if (cmd === "skills") {
      const { listSkills, getSkill, skillPath } = await import("./skill.js");
      const sub = argv[1] ?? "list";
      if (sub === "list") return { ok: true, out: listSkills() };
      if (sub === "get") return { ok: true, out: getSkill(argv[2] ?? "core") };
      if (sub === "path") return { ok: true, out: skillPath(argv[2] ?? "core") };
      return { ok: false, error: "usage: skills list | skills get <name> | skills path [name]" };
    }
    if (cmd === "auth") {
      const sub = argv[1];
      if (sub === "login" || sub === "save-session") return null; // daemon handles these
      if (sub === "capture") return { ok: false, error: "auth capture is interactive (human login); run `mb auth capture <name> <url>` in the user's terminal" };
      if (sub === "save") return { ok: false, error: "do not pass passwords through MCP; ask the user to run `mb auth save` or `mb auth capture` in their terminal" };
      if (sub === "rotate-key") return { ok: false, error: "auth rotate-key re-encrypts the local vault key; run `mb auth rotate-key` in your terminal" };
      const { deleteAuthProfile, getVaultEntry, listAuthProfiles, toMetadata } = await import("./auth.js");
      const json = argv.includes("--json");
      if (sub === "list") {
        const list = listAuthProfiles();
        const out = json
          ? JSON.stringify({ profiles: list })
          : (list.length ? list.map((m) => `${m.name}\t${m.kind}\t${m.url}${m.username ? `\tuser=${m.username}` : ""}${m.hasState ? `\tcookies=${m.cookieCount}` : ""}`).join("\n") : "no auth profiles");
        return { ok: true, out };
      }
      if (sub === "show" && argv[2]) {
        const meta = toMetadata(getVaultEntry(argv[2]));
        return { ok: true, out: json ? JSON.stringify(meta) : `${meta.name} (${meta.kind})\n  url: ${meta.url}\n  origin: ${meta.origin}${meta.username ? `\n  username: ${meta.username}` : ""}\n  password: ${meta.hasPassword ? "(encrypted)" : "none"}\n  session: ${meta.hasState ? `${meta.cookieCount} cookies, ${meta.originCount} origin(s)` : "none"}\n  updated: ${meta.updatedAt}` };
      }
      if ((sub === "delete" || sub === "remove") && argv[2]) {
        return { ok: true, out: `ok deleted auth profile ${deleteAuthProfile(argv[2])}` };
      }
      return { ok: false, error: "usage: auth login|save-session|list|show|delete ..." };
    }
    if (cmd === "flow" && ["list", "show", "delete", "remove"].includes(argv[1] ?? "")) {
      const { deleteFlow, listFlows, loadFlow } = await import("./flow.js");
      const sub = argv[1];
      const json = argv.includes("--json");
      if (sub === "list") {
        const list = listFlows();
        return { ok: true, out: json ? JSON.stringify({ flows: list }) : (list.length ? list.map((f) => `${f.name}\ttier=${f.preferredTier}\t${f.verified ? "verified" : "unverified"}\t${f.origin}`).join("\n") : "no saved flows") };
      }
      if (sub === "show" && argv[2]) return { ok: true, out: JSON.stringify(loadFlow(argv[2]), null, 2) };
      if ((sub === "delete" || sub === "remove") && argv[2]) return { ok: true, out: `ok deleted flow ${deleteFlow(argv[2])}` };
    }
    if (cmd === "install") {
      const { installBrowser } = await import("./install.js");
      const r = await installBrowser({ checkOnly: argv.includes("--check"), force: argv.includes("--force"), full: argv.includes("--full") });
      return { ok: true, out: r.installed ? `ok installed Chrome for Testing ${r.version ?? ""} -> ${r.path}` : `ok browser already available: ${r.path}` };
    }
    return null;
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

export async function runMcp(session: string, launch: string[]) {
  const send = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + "\n");
  const rl = createInterface({ input: process.stdin });
  let chain: Promise<void> = Promise.resolve();
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let msg: any;
    try { msg = JSON.parse(line); } catch { return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); }
    chain = chain.then(async () => { await handle(msg); }).catch(() => {});
  });
  rl.on("close", () => chain.then(() => process.exit(0)));

  async function handle(msg: any) {
    const { id, method, params } = msg;
    const reply = (result: unknown) => id !== undefined && send({ jsonrpc: "2.0", id, result });
    const fail = (code: number, message: string) => id !== undefined && send({ jsonrpc: "2.0", id, error: { code, message } });
    switch (method) {
      case "initialize":
        return reply({
          protocolVersion: params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "monad-browser", version: VERSION },
          instructions: "Headless Chrome via raw CDP. Prefer browser_run for multi-step plans, browser_read for URLs/docs, and viewport=true on browser_snapshot for large pages. Actions return only diffs. Use browser_command for auth login/list, watch 2.0, saved flows, webmcp, profiles and live view.",
        });
      case "notifications/initialized":
      case "notifications/cancelled":
        return;
      case "ping":
        return reply({});
      case "tools/list":
        return reply({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
      case "tools/call": {
        const tool = TOOLS.find((t) => t.name === params?.name);
        if (!tool) return fail(-32602, `unknown tool: ${params?.name}`);
        const args = { ...(params.arguments ?? {}) };
        try {
          validateArgs(tool, args);
          if (tool.image) args.__path = join(tmpdir(), `monad-shot-${process.pid}-${Date.now()}.jpg`);
          const argv = tool.argv(args);
          const localRes = tool.name === "browser_command" ? await tryRunLocalMcp(argv, session, launch) : null;
          const res = localRes ?? await call(session, argv, launch, tool.name === "browser_run" ? 600_000 : 120_000);
          if (!res.ok) return reply({ content: [{ type: "text", text: res.error ?? "error" }], isError: true });
          if (tool.image) {
            if (!existsSync(args.__path)) return reply({ content: [{ type: "text", text: res.out || "unchanged" }] });
            const data = readFileSync(args.__path).toString("base64");
            rmSync(args.__path, { force: true });
            const content: any[] = [{ type: "image", data, mimeType: "image/jpeg" }];
            const legendLines = (res.out ?? "").split("\n").slice(1).join("\n").trim();
            if (legendLines) content.push({ type: "text", text: legendLines });
            return reply({ content });
          }
          return reply({ content: [{ type: "text", text: res.out ?? "ok" }] });
        } catch (e: any) {
          return reply({ content: [{ type: "text", text: e?.message ?? String(e) }], isError: true });
        }
      }
      default:
        if (id !== undefined) return fail(-32601, `method not found: ${method}`);
    }
  }
}
