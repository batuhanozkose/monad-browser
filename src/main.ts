// Thin client: forwards argv to the session daemon, starting it on first use.
// Only paths + client load on the hot path; the browser, commands and MCP code load lazily.
import { existsSync, readdirSync } from "node:fs";
import { assertSession, socketPath, stateDir } from "./paths.js";
import { request, startDaemon, notListening } from "./client.js";
import { loadConfig, type Config } from "./config.js";
import { paint, uiFor } from "./ui/color.js";
import { renderAction, renderDoctor, renderError, renderOutput, renderSessions } from "./ui/render.js";

const LAUNCH_FLAGS = new Set([
  "cdp", "headful", "profile", "block", "chrome", "idle", "proxy", "headers", "user-agent",
  "ignore-https-errors", "init-script", "download-path", "color-scheme", "viewport", "extension",
  "args", "no-auto-dialog", "allowed-domains", "auto-connect", "capture-flow", "low-memory",
]);
const BOOL_LAUNCH = new Set(["headful", "ignore-https-errors", "no-auto-dialog", "auto-connect", "capture-flow", "low-memory"]);
const STDOUT_UI = uiFor(process.stdout);
const STDERR_UI = uiFor(process.stderr);

/** --json is a contract: never let the TTY renderer touch it. */
function wantsJson(argv: string[]): boolean {
  for (const a of argv) {
    if (a === "--") break;
    if (a === "--json" || a.startsWith("--json=")) return true;
  }
  return false;
}

const splitList = (v: unknown) => typeof v === "string" ? v.split(/[,\n]/).map((s) => s.trim()).filter(Boolean) : [];

function parseViewport(v: unknown): { width: number; height: number; scale?: number } | undefined {
  if (typeof v !== "string") return undefined;
  const [w, h, s] = v.split("x").map(Number);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) throw new Error(`--viewport expects WxH or WxHxSCALE, got ${v}`);
  return { width: w, height: h, scale: Number.isFinite(s) ? s : undefined };
}

function configLaunch(cfg: Config): string[] {
  const out: string[] = [];
  if (cfg.chrome) out.push("--chrome", cfg.chrome);
  if (cfg.headful) out.push("--headful");
  if (cfg.idleMinutes !== undefined) out.push("--idle", String(cfg.idleMinutes));
  if (cfg.block?.length) out.push("--block", cfg.block.join(","));
  if (cfg.proxy) out.push("--proxy", cfg.proxy);
  if (cfg.headers && Object.keys(cfg.headers).length) out.push("--headers", JSON.stringify(cfg.headers));
  if (cfg.userAgent) out.push("--user-agent", cfg.userAgent);
  if (cfg.ignoreHttpsErrors) out.push("--ignore-https-errors");
  if (cfg.initScripts?.length) out.push("--init-script", cfg.initScripts.join(","));
  if (cfg.downloadPath) out.push("--download-path", cfg.downloadPath);
  if (cfg.colorScheme) out.push("--color-scheme", cfg.colorScheme);
  if (cfg.viewport) out.push("--viewport", `${cfg.viewport.width}x${cfg.viewport.height}${cfg.viewport.scale ? `x${cfg.viewport.scale}` : ""}`);
  if (cfg.autoDialog === false) out.push("--no-auto-dialog");
  if (cfg.extraArgs?.length) out.push("--args", JSON.stringify(cfg.extraArgs));
  if (cfg.profile) out.push("--profile", cfg.profile);
  if (cfg.autoConnect) out.push("--auto-connect");
  if (cfg.lowMemory) out.push("--low-memory");
  if (cfg.allowedDomains !== undefined) out.push("--allowed-domains", cfg.allowedDomains.join(","));
  return out;
}

async function liveSessions() {
  if (!existsSync(stateDir())) return [];
  const names = readdirSync(stateDir()).filter((f) => f.endsWith(".pid")).map((f) => f.slice(0, -4));
  const live: string[] = [];
  for (const n of names) { try { await request(n, ["status"], 2000); live.push(n); } catch { /* stale */ } }
  return live;
}
async function listSessions() {
  const live = await liveSessions();
  if (!live.length) return "no sessions running";
  const out: string[] = [];
  for (const n of live) {
    const r = await request(n, ["status"], 2000).catch(() => null);
    const first = r?.out?.split("\n").find((l) => l.includes("*")) ?? "";
    out.push(`${n}\t${first.replace(/^\s*\*?\s*/, "")}`);
  }
  return out.join("\n");
}

async function main() {
  let argv = process.argv.slice(2);
  if (argv[0] === "__daemon") {
    const [, session, ...rest] = argv;
    const [{ parseArgs }, { runDaemon }] = await Promise.all([import("./commands.js"), import("./daemon.js")]);
    const { flags } = parseArgs(rest);
    const initScripts = splitList(flags["init-script"]);
    let extraArgs = splitList(flags.args);
    if (typeof flags.args === "string" && flags.args.trim().startsWith("[")) {
      try { extraArgs = JSON.parse(flags.args); } catch { /* fall back to the comma list */ }
    }
    for (const ext of splitList(flags.extension)) extraArgs.push(`--load-extension=${ext}`);
    const headers = typeof flags.headers === "string" ? JSON.parse(flags.headers) : undefined;
    let cdpEndpoint = flags.cdp as string | undefined;
    if (!cdpEndpoint && flags["auto-connect"]) {
      const { discoverAutoConnectCdp } = await import("./profiles.js");
      cdpEndpoint = await discoverAutoConnectCdp();
    }
    let userDataDir: string | undefined;
    let ephemeralProfileDir: string | undefined;
    if (typeof flags.profile === "string" && flags.profile) {
      const { resolveProfileOption } = await import("./profiles.js");
      const resolved = resolveProfileOption(flags.profile);
      userDataDir = resolved.userDataDir;
      ephemeralProfileDir = resolved.ephemeralDir;
      if (resolved.extraArgs.length) extraArgs = [...extraArgs, ...resolved.extraArgs];
    }
    let allowedDomains: string[] | undefined;
    if (flags["allowed-domains"] !== undefined) {
      if (flags["allowed-domains"] === true || String(flags["allowed-domains"]).trim() === "") {
        throw new Error("--allowed-domains cannot be empty; omit it to run without domain containment");
      }
      allowedDomains = String(flags["allowed-domains"]).split(",").map((s) => s.trim()).filter(Boolean);
    }
    await runDaemon(session, {
      cdpEndpoint,
      headful: !!flags.headful,
      userDataDir,
      ephemeralProfileDir,
      executable: flags.chrome as string | undefined,
      block: typeof flags.block === "string" ? flags.block.split(",") : [],
      proxy: flags.proxy as string | undefined,
      headers,
      userAgent: flags["user-agent"] as string | undefined,
      ignoreHttpsErrors: !!flags["ignore-https-errors"],
      initScripts: initScripts.length ? initScripts : undefined,
      downloadPath: flags["download-path"] as string | undefined,
      colorScheme: (flags["color-scheme"] as any) || undefined,
      viewport: parseViewport(flags.viewport),
      autoDialog: flags["no-auto-dialog"] ? false : undefined,
      extraArgs: extraArgs.length ? extraArgs : undefined,
      allowedDomains,
      captureFlow: !!flags["capture-flow"],
      lowMemory: !!flags["low-memory"],
      idleMinutes: flags.idle !== undefined ? Number(flags.idle) : undefined,
      watchOnly: !!flags["watch-only"],
    });
    return;
  }

  // Config may be selected before the command; CLI flags still win over its values. Stop at the
  // first non-option so a command's own `--config` argument is not mistaken for the global one.
  let configPath: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--" || !a.startsWith("--")) break;
    const [k, v] = a.slice(2).split("=", 2);
    if (k === "config") { configPath = v ?? argv[i + 1]; break; }
    if (v === undefined && (k === "session" || (LAUNCH_FLAGS.has(k) && !BOOL_LAUNCH.has(k)))) i++;
  }
  const cfg = loadConfig(process.cwd(), configPath);
  if (cfg.noSandbox) process.env.MONAD_NO_SANDBOX = "1";
  if (cfg.snapshotCacheMs !== undefined) process.env.MONAD_SNAPSHOT_CACHE_MS = String(cfg.snapshotCacheMs);
  if (cfg.actionTimeout !== undefined) process.env.MONAD_ACTION_TIMEOUT = String(cfg.actionTimeout);
  if (cfg.screenshotDir) process.env.MONAD_SCREENSHOT_DIR = cfg.screenshotDir;
  if (cfg.screenshotFormat) process.env.MONAD_SCREENSHOT_FORMAT = cfg.screenshotFormat;
  if (cfg.screenshotQuality !== undefined) process.env.MONAD_SCREENSHOT_QUALITY = String(cfg.screenshotQuality);
  if (cfg.watchNotifyUrl) process.env.MONAD_WATCH_NOTIFY_URL = cfg.watchNotifyUrl;

  // Global options come before the command.
  let session = process.env.MONAD_SESSION || "default";
  const launch: string[] = configLaunch(cfg);
  while (argv[0]?.startsWith("--")) {
    const [k, v] = argv[0].slice(2).split("=", 2);
    if (k === "session") { session = v ?? argv[1]; argv = argv.slice(v ? 1 : 2); continue; }
    if (k === "config") { argv = argv.slice(v ? 1 : 2); continue; }
    if (k === "help") break;
    if (LAUNCH_FLAGS.has(k)) {
      if (BOOL_LAUNCH.has(k)) { launch.push(`--${k}`); argv = argv.slice(1); continue; }
      const val = v ?? argv[1];
      if (val === undefined) throw new Error(`--${k} needs a value`);
      launch.push(`--${k}`, val);
      argv = argv.slice(v ? 1 : 2);
      continue;
    }
    break;
  }
  assertSession(session);
  const cmd = argv[0];
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    const { allHelp, commandHelp, topHelp } = await import("./help.js");
    if ((cmd === "help" || cmd === "--help") && (argv[1] === "--all" || argv.includes("--all"))) {
      console.log(allHelp(STDOUT_UI));
      return;
    }
    if (cmd === "help" && argv[1]) {
      const help = commandHelp(argv[1], STDOUT_UI);
      if (help) { console.log(help); return; }
      throw new Error(`unknown command: ${argv[1]}\n\nRun mb help --all for every command.`);
    }
    console.log(topHelp(STDOUT_UI));
    return;
  }
  const helpArgs = argv.slice(1);
  const dash = helpArgs.indexOf("--");
  const wantsHelp = (dash < 0 ? helpArgs : helpArgs.slice(0, dash)).some((a) => a === "--help" || a === "-h");
  if (wantsHelp) {
    const { commandHelp } = await import("./help.js");
    const help = commandHelp(cmd, STDOUT_UI);
    if (help) { console.log(help); return; }
  }
  if (cmd === "--version" || cmd === "version") { const { VERSION } = await import("./version.js"); console.log(`monad-browser ${VERSION}`); return; }

  if (cmd === "install") {
    const { installBrowser } = await import("./install.js");
    const r = await installBrowser({ force: argv.includes("--force"), checkOnly: argv.includes("--check"), full: argv.includes("--full") });
    console.log(r.installed ? `ok installed Chrome for Testing ${r.version ?? ""} -> ${r.path}` : `ok browser already available: ${r.path}`);
    return;
  }
  if (cmd === "doctor") {
    const { doctor, doctorReport } = await import("./doctor.js");
    const fix = argv.includes("--fix");
    if (argv.includes("--json")) {
      console.log(JSON.stringify(doctorReport(fix), null, 2));
      return;
    }
    console.log(STDOUT_UI ? renderDoctor(doctorReport(fix), STDOUT_UI) : doctor(fix));
    return;
  }
  if (cmd === "skills") {
    const { listSkills, getSkill, skillPath } = await import("./skill.js");
    const sub = argv[1] ?? "list";
    if (sub === "list") { console.log(listSkills()); return; }
    if (sub === "get") { console.log(getSkill(argv[2] ?? "core")); return; }
    if (sub === "path") { console.log(skillPath(argv[2] ?? "core")); return; }
    throw new Error("usage: mb skills list | mb skills get <name> | mb skills path [name]");
  }
  if (cmd === "flow") {
    const sub = argv[1];
    if (sub === "list" || sub === "show" || sub === "delete" || sub === "remove") {
      const { parseArgs } = await import("./commands.js");
      const { args, flags } = parseArgs(argv.slice(2));
      const { deleteFlow, listFlows, loadFlow } = await import("./flow.js");
      if (sub === "list") {
        const list = listFlows(typeof flags.origin === "string" ? flags.origin : undefined);
        if (flags.json) { console.log(JSON.stringify({ flows: list })); return; }
        console.log(list.length ? list.map((f) => `${f.name}\ttier=${f.preferredTier}\t${f.verified ? "verified" : "unverified"}\t${f.origin}${f.params.length ? `\tparams=${f.params.join(",")}` : ""}`).join("\n") : "no saved flows");
        return;
      }
      if (sub === "show") {
        if (!args[0]) throw new Error("usage: mb flow show <name>");
        console.log(JSON.stringify(loadFlow(args[0]), null, 2));
        return;
      }
      if (!args[0]) throw new Error("usage: mb flow delete <name>");
      console.log(`ok deleted flow ${deleteFlow(args[0])}`);
      return;
    }
  }
  if (cmd === "profiles") {
    const { discoverChromeProfiles } = await import("./profiles.js");
    const list = discoverChromeProfiles();
    if (wantsJson(argv)) { console.log(JSON.stringify({ profiles: list }, null, 2)); return; }
    if (!list.length) { console.log("no Chrome/Chromium profiles found"); return; }
    console.log(list.map((p) => `${p.browser}\t${p.displayName}\t(${p.dirName})\t${p.profilePath}`).join("\n"));
    return;
  }
  if (cmd === "auth") {
    const sub = argv[1];
    // `auth login` and `auth save-session` run inside the warm browser daemon; everything else runs locally without a daemon.
    if (sub !== "login" && sub !== "save-session") {
      const { parseArgs } = await import("./commands.js");
      const { args, flags } = parseArgs(argv.slice(2));
      const AUTH_KNOWN = new Set([
        "json", "url", "username", "password", "password-stdin", "headers",
        "username-selector", "password-selector", "submit-selector", "success-selector",
        "wait-url", "wait-selector", "timeout", "help",
      ]);
      for (const k of Object.keys(flags)) if (!AUTH_KNOWN.has(k)) throw new Error(`unknown flag: --${k}`);
      const { captureAuthSession, deleteAuthProfile, getVaultEntry, listAuthProfiles, rotateVaultKey, saveAuthCredentials, toMetadata } = await import("./auth.js");
      const json = !!flags.json;
      if (sub === "list") {
        const list = listAuthProfiles();
        if (json) { console.log(JSON.stringify({ profiles: list })); return; }
        if (!list.length) { console.log("no auth profiles"); return; }
        console.log(list.map((m) => `${m.name}\t${m.kind}\t${m.url}${m.username ? `\tuser=${m.username}` : ""}${m.hasState ? `\tcookies=${m.cookieCount}` : ""}`).join("\n"));
        return;
      }
      if (sub === "show") {
        if (!args[0]) throw new Error("usage: mb auth show <name> [--json]");
        const meta = toMetadata(getVaultEntry(args[0]));
        console.log(json ? JSON.stringify(meta) : `${meta.name} (${meta.kind})\n  url: ${meta.url}\n  origin: ${meta.origin}${meta.username ? `\n  username: ${meta.username}` : ""}\n  password: ${meta.hasPassword ? "(encrypted)" : "none"}\n  session: ${meta.hasState ? `${meta.cookieCount} cookies, ${meta.originCount} origin(s)` : "none"}\n  updated: ${meta.updatedAt}`);
        return;
      }
      if (sub === "delete" || sub === "remove") {
        if (!args[0]) throw new Error("usage: mb auth delete <name>");
        const removed = deleteAuthProfile(args[0]);
        console.log(json ? JSON.stringify({ deleted: removed }) : `ok deleted auth profile ${removed}`);
        return;
      }
      if (sub === "rotate-key") {
        if (args.length) throw new Error("usage: mb auth rotate-key [--json]");
        const r = rotateVaultKey();
        console.log(json ? JSON.stringify(r, null, 2) : `ok rotated vault key -> ${r.keyPath} (re-encrypted ${r.vaultEntries} vault profile(s), ${r.watchApiAuthEntries} watch API auth cache(s))`);
        return;
      }
      if (sub === "save") {
        const name = args[0];
        const url = typeof flags.url === "string" ? flags.url : undefined;
        const username = typeof flags.username === "string" ? flags.username : undefined;
        if (!name || !url || !username) throw new Error("usage: mb auth save <name> --url <url> --username <user> [--password-stdin | --password <pass>]");
        let password = typeof flags.password === "string" ? flags.password : undefined;
        if (flags["password-stdin"] || (!password && !process.stdin.isTTY)) {
          const chunks: Buffer[] = [];
          for await (const c of process.stdin) chunks.push(c as Buffer);
          password = Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
        }
        if (!password) throw new Error("password required: pipe via stdin with --password-stdin or pass --password");
        if (typeof flags.password === "string" && !flags["password-stdin"]) {
          process.stderr.write("warning: passing --password on the command line may expose it in shell history; prefer --password-stdin\n");
        }
        const headers = typeof flags.headers === "string" ? JSON.parse(flags.headers) : undefined;
        const meta = saveAuthCredentials({
          name, url, username, password,
          usernameSelector: typeof flags["username-selector"] === "string" ? flags["username-selector"] : undefined,
          passwordSelector: typeof flags["password-selector"] === "string" ? flags["password-selector"] : undefined,
          submitSelector: typeof flags["submit-selector"] === "string" ? flags["submit-selector"] : undefined,
          successSelector: typeof flags["success-selector"] === "string" ? flags["success-selector"] : undefined,
          headers,
        });
        console.log(json ? JSON.stringify(meta) : `ok saved encrypted credentials "${meta.name}" for ${meta.origin}`);
        return;
      }
      if (sub === "capture") {
        const [name, url] = args;
        if (!name || !url) throw new Error("usage: mb auth capture <name> <url> [--wait-url GLOB] [--wait-selector CSS] [--timeout ms]");
        const headers = typeof flags.headers === "string" ? JSON.parse(flags.headers) : undefined;
        const meta = await captureAuthSession({
          name, url,
          waitUrl: typeof flags["wait-url"] === "string" ? flags["wait-url"] : undefined,
          waitSelector: typeof flags["wait-selector"] === "string" ? flags["wait-selector"] : undefined,
          timeoutMs: flags.timeout !== undefined ? Number(flags.timeout) : undefined,
          headers,
        });
        console.log(json ? JSON.stringify(meta) : `ok captured encrypted session "${meta.name}" (${meta.cookieCount} cookies, ${meta.originCount} origin(s))`);
        return;
      }
      throw new Error("usage: mb auth <capture|save|login|save-session|list|show|delete> ...");
    }
  }
  if (cmd === "read") {
    const { parseArgs } = await import("./commands.js");
    const { args, flags } = parseArgs(argv.slice(1));
    if (args[0]) {
      let headers: Record<string, string> | undefined;
      if (typeof flags.auth === "string") {
        const { getVaultEntry, cookieHeaderForUrl } = await import("./auth.js");
        const entry = getVaultEntry(flags.auth);
        headers = { ...(entry.headers ?? {}) };
        const cookie = cookieHeaderForUrl(entry.state, args[0]);
        if (cookie) headers.Cookie = cookie;
      }
      const { readUrl } = await import("./read.js");
      const out = await readUrl(args[0], {
        raw: !!flags.raw, requireMd: !!flags["require-md"], outline: !!flags.outline,
        filter: typeof flags.filter === "string" ? flags.filter : undefined,
        llms: flags.llms === "index" || flags.llms === "full" ? flags.llms : undefined,
        timeoutMs: flags.timeout !== undefined ? Number(flags.timeout) : undefined,
        headers,
      });
      process.stdout.write(out.endsWith("\n") ? out : out + "\n");
      return;
    }
  }

  if (cmd === "watch") {
    const { runWatchCommand } = await import("./watch-cli.js");
    const result = await runWatchCommand(argv.slice(1), { cwd: process.cwd(), ui: wantsJson(argv) ? undefined : STDOUT_UI });
    if (result.out) process.stdout.write(result.out.endsWith("\n") ? result.out : result.out + "\n");
    if (result.exitCode !== undefined) process.exitCode = result.exitCode;
    if (result.startDaemon) {
      try {
        // Reuse a warm session; otherwise start a watch-only daemon (no Chrome until a browser
        // command arrives). The scheduler must outlive this CLI process.
        try { await request(session, ["status"], 2000); }
        catch { await startDaemon(session, [...launch, "--watch-only"]); }
      } catch (e: any) {
        process.stderr.write(`warning: watcher saved but the scheduler did not start: ${e?.message ?? e}\n`);
        process.exitCode = 1;
      }
    }
    return;
  }

  if (cmd === "map") {
    const { runMapCli } = await import("./local-cli.js");
    const r = await runMapCli(argv.slice(1));
    if (r.out) process.stdout.write(r.out.endsWith("\n") ? r.out : r.out + "\n");
    return;
  }

  if (cmd === "crawl") {
    const { runCrawlCli } = await import("./local-cli.js");
    const r = await runCrawlCli(argv.slice(1), {
      cwd: process.cwd(),
      streamJsonl: (line) => process.stdout.write(line + "\n"),
    });
    if (r.out) process.stdout.write(r.out.endsWith("\n") ? r.out : r.out + "\n");
    return;
  }

  if (cmd === "audit") {
    const { runAuditCli } = await import("./local-cli.js");
    const r = await runAuditCli(argv.slice(1), {
      fetchActiveTabReport: async (onlyArg, timeoutMs) => {
        const daemonArgv = ["audit", "--json"];
        if (onlyArg) daemonArgv.push("--only", onlyArg);
        if (timeoutMs !== undefined) daemonArgv.push("--timeout", String(timeoutMs));
        let res;
        try { res = await request(session, daemonArgv, 120_000); }
        catch (e) {
          if (!notListening(e)) throw e;
          throw new Error("no active browser session to audit — pass a URL (`mb audit https://example.com`) or open a page first");
        }
        if (!res.ok || !res.out) throw new Error(res.error ?? "audit failed");
        return JSON.parse(res.out);
      },
    });
    if (r.out) process.stdout.write(r.out.endsWith("\n") ? r.out : r.out + "\n");
    if (r.exitCode !== undefined) process.exitCode = r.exitCode;
    return;
  }

  if (cmd === "assert") {
    const { runAssertCli } = await import("./local-cli.js");
    const r = await runAssertCli(argv.slice(1), { cwd: process.cwd() });
    if (r.out) process.stdout.write(r.out.endsWith("\n") ? r.out : r.out + "\n");
    if (r.exitCode !== undefined) process.exitCode = r.exitCode;
    return;
  }

  if (cmd === "mcp") { const { runMcp } = await import("./mcp.js"); await runMcp(session, launch); return; }
  if (cmd === "install-skill") { const { installSkill } = await import("./skill.js"); console.log(installSkill(argv.slice(1))); return; }
  if (cmd === "sessions") {
    const text = await listSessions();
    console.log(STDOUT_UI ? renderSessions(text, STDOUT_UI) : text);
    return;
  }
  if (cmd === "stop" && argv[1] === "--all") {
    for (const s of await liveSessions()) {
      await request(s, ["stop"], 5000).catch(() => {});
      const out = `ok stopped ${s}`;
      console.log(STDOUT_UI ? renderAction(out, STDOUT_UI) : out);
    }
    return;
  }
  const alive = async () => { try { await request(session, ["status"], 3000); return true; } catch { return false; } };
  if (cmd === "start") {
    const rest = argv.slice(1);
    if (await alive()) { console.log(STDOUT_UI ? paint(STDOUT_UI, `already running (session ${session})`, "dim") : `already running (session ${session})`); return; }
    await startDaemon(session, [...launch, ...rest]);
    const out = `ok started session ${session}`;
    console.log(STDOUT_UI ? renderAction(out, STDOUT_UI) : out);
    return;
  }
  if (cmd === "run" && (argv[1] === "-" || (argv.length === 1 && !process.stdin.isTTY))) {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    argv = ["run", "--", Buffer.concat(chunks).toString("utf8")];
  }
  // Optimistic: a warm daemon costs exactly one round trip; start it only when nobody is listening.
  const timeout = cmd === "run" ? 600_000 : 120_000;
  let res;
  try { res = await request(session, argv, timeout, cmd === "observe"); }
  catch (e) {
    // status/stop are lifecycle questions: a daemon that vanished between connect and write
    // (EPIPE on an idle shutdown) is simply not running.
    if (cmd === "stop" || cmd === "status") {
      const out = cmd === "stop" ? "not running" : "stopped";
      console.log(STDOUT_UI ? paint(STDOUT_UI, out, "dim") : out);
      return;
    }
    if (!notListening(e)) throw e;
    await startDaemon(session, launch);
    res = await request(session, argv, timeout, cmd === "observe");
  }
  if (res.ok) {
    if (res.out) {
      const out = STDOUT_UI && !wantsJson(argv) ? renderOutput(cmd, argv, res.out, STDOUT_UI, res.ms) : res.out;
      process.stdout.write(out.endsWith("\n") ? out : out + "\n");
    }
  } else {
    const out = STDERR_UI ? renderError(cmd, res.error ?? "unknown error", STDERR_UI) : `error: ${res.error}`;
    process.stderr.write(out.endsWith("\n") ? out : out + "\n");
    process.exitCode = 1;
  }
}

main().catch((e) => {
  const message = e?.message ?? String(e);
  const out = STDERR_UI ? renderError(undefined, message, STDERR_UI) : `error: ${message}`;
  process.stderr.write(out.endsWith("\n") ? out : out + "\n");
  process.exit(1);
});
