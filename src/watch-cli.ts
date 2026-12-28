// `mb watch …` CLI handler: add, test (dry-run), list, check, pause, resume, edit, remove, logs, history, run.
import { readFileSync, writeFileSync } from "node:fs";
import { loginWithVault } from "./auth.js";
import type { Browser, IsolatedRenderOptions, IsolatedRenderResult } from "./browser.js";
import { parseArgs } from "./commands.js";
import { resolveProfileOption } from "./profiles.js";
import { explainWatch } from "./profiler.js";
import { WATCH_HELP } from "./watch-usage.js";
import { paint, type Ui } from "./ui/color.js";
import { renderWatchAdd, renderWatchError, renderWatchFire, renderWatchList, renderWatchLogs, renderWatchRemove } from "./ui/watch.js";
import type { NotifyFormat } from "./watch-notify.js";
import {
  addWatch, checkWatches, editWatch, exportWatches, formatCheckError, formatDuration, formatFire, importWatches, iso,
  parseIdleMs, pauseWatch, publicEvent, publicOutcome, publicWatch, readLogs, readWatchFile, readWatchHistory,
  removeWatch, resumeWatch, runWatchForeground, testWatch, type AuthCheck, type CheckOutcome, type Watch,
} from "./watch.js";
import {
  formatInstallServiceResult, formatUninstallServiceResult, installWatchService, uninstallWatchService,
} from "./watch-service.js";

export type WatchCommandResult = { out?: string; startDaemon?: boolean; exitCode?: number };
type Opts = { cwd: string; ui?: Ui };

function str(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  if (v === undefined) return undefined;
  if (v === true) throw new Error(`--${key} needs a value`);
  return String(v);
}

function parseHeaders(flags: Record<string, string | boolean>, multi?: Record<string, string[]>): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  if (typeof flags.headers === "string") Object.assign(out, JSON.parse(flags.headers));
  const list = multi?.header?.length ? multi.header : (typeof flags.header === "string" ? [flags.header] : []);
  for (const raw of list) {
    const idx = raw.indexOf(":");
    if (idx <= 0) throw new Error('--header must be "Key: Value"');
    out[raw.slice(0, idx).trim()] = raw.slice(idx + 1).trim();
  }
  return Object.keys(out).length ? out : undefined;
}

const WATCH_KNOWN_FLAGS = new Set([
  "kind", "extract", "condition", "every", "name", "render", "block-resources", "no-block-resources", "wait-for", "script",
  "auth", "state", "profile", "header", "headers", "auth-check", "expect-url", "login-url",
  "auto-reauth", "confirm", "cooldown", "threshold", "exec", "notify", "notify-url",
  "notify-format", "json", "limit", "help", "browser-idle", "low-memory",
  "user", "group", "home", "service", "bin", "output", "print", "no-enable", "no-low-memory", "overwrite",
]);

function parseBlockResources(flags: Record<string, string | boolean>): boolean | undefined {
  if (flags["no-block-resources"]) return false;
  if (flags["block-resources"]) return true;
  return undefined;
}

// A bare --browser-idle number is seconds; a bare MONAD_WATCH_BROWSER_IDLE_MS number is milliseconds.
export function parseBrowserIdleMs(flags: Record<string, string | boolean>): number {
  const rawFlag = str(flags, "browser-idle");
  return rawFlag !== undefined ? parseIdleMs(rawFlag, 1000) : parseIdleMs(process.env.MONAD_WATCH_BROWSER_IDLE_MS, 1);
}

function parseAuthCheck(flags: Record<string, string | boolean>): AuthCheck | undefined {
  const raw = str(flags, "auth-check");
  const expectUrl = str(flags, "expect-url");
  const loginUrl = str(flags, "login-url");
  if (!raw && !expectUrl && !loginUrl) return undefined;
  const ac: AuthCheck = {};
  if (raw) {
    if (raw.startsWith("css:")) ac.selector = raw.slice(4).trim();
    else if (raw.startsWith("text:")) ac.text = raw.slice(5).trim();
    else ac.selector = raw;
  }
  if (expectUrl) ac.urlPattern = expectUrl;
  if (loginUrl) ac.loginUrlPattern = loginUrl;
  return ac;
}

export function lazyRenderer(profile?: string, opts: { browserIdleMs?: number; lowMemory?: boolean } = {}) {
  let browser: Browser | undefined;
  let starting: Promise<void> | undefined;
  let active = 0;
  let idleTimer: NodeJS.Timeout | undefined;
  const idleMs = opts.browserIdleMs ?? 60_000;

  const cancelSleep = () => {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined; }
  };

  const close = async () => {
    cancelSleep();
    const b = browser;
    browser = undefined;
    starting = undefined;
    await b?.close().catch(() => {});
  };

  const scheduleSleep = () => {
    cancelSleep();
    if (idleMs < 0 || !browser || active > 0) return;
    if (idleMs === 0) { void close(); return; }
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (active === 0 && browser) void close();
    }, idleMs);
    idleTimer.unref?.();
  };

  const ensure = async () => {
    cancelSleep();
    if (!browser) {
      const { Browser } = await import("./browser.js");
      // Another check in this wave may have launched Chrome during the import.
      if (browser) { await starting; return browser; }
      let userDataDir: string | undefined;
      let ephemeralProfileDir: string | undefined;
      let extraArgs: string[] | undefined;
      if (profile) {
        const res = resolveProfileOption(profile);
        userDataDir = res.userDataDir;
        ephemeralProfileDir = res.ephemeralDir;
        if (res.extraArgs.length) extraArgs = res.extraArgs;
      }
      browser = new Browser({ userDataDir, ephemeralProfileDir, extraArgs, lowMemory: opts.lowMemory });
      starting = browser.start();
    }
    await starting;
    return browser!;
  };

  const withBrowser = async <T>(fn: (b: Browser) => Promise<T>): Promise<T> => {
    active++;
    cancelSleep();
    try {
      const b = await ensure();
      return await fn(b);
    } finally {
      active--;
      scheduleSleep();
    }
  };

  return {
    isRunning: () => !!browser,
    render: (url: string): Promise<string> => withBrowser((b) => b.renderHtml(url)),
    renderContext: (rOpts: IsolatedRenderOptions): Promise<IsolatedRenderResult> => withBrowser((b) => b.renderInContext(rOpts)),
    compareImages: (prevB64: string, nextB64: string): Promise<number> => withBrowser(async (b) => {
      const ratio = await b.evaluate(`(async () => {
        const load = (src) => new Promise((res, rej) => { const img = new Image(); img.onload = () => res(img); img.onerror = rej; img.src = src; });
        const [a, cImg] = await Promise.all([load("data:image/png;base64," + ${JSON.stringify(prevB64)}), load("data:image/png;base64," + ${JSON.stringify(nextB64)})]);
        const W = 64, H = 64;
        const c = document.createElement('canvas'); c.width = W; c.height = H;
        const ctx = c.getContext('2d');
        ctx.drawImage(a, 0, 0, W, H);
        const d1 = ctx.getImageData(0, 0, W, H).data;
        ctx.clearRect(0, 0, W, H);
        ctx.drawImage(cImg, 0, 0, W, H);
        const d2 = ctx.getImageData(0, 0, W, H).data;
        let diff = 0;
        for (let i = 0; i < d1.length; i += 4) {
          const delta = (Math.abs(d1[i] - d2[i]) + Math.abs(d1[i + 1] - d2[i + 1]) + Math.abs(d1[i + 2] - d2[i + 2])) / (3 * 255);
          if (delta > 0.03) diff++;
        }
        return diff / (W * H);
      })()`).catch(() => 1);
      return typeof ratio === "number" ? ratio : 1;
    }),
    reauth: (authName: string): Promise<void> => withBrowser((b) => loginWithVault(b, authName, { forceCredentials: true }).then(() => {})),
    close,
  };
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function listText(watches: Watch[]): string {
  if (!watches.length) return "no watchers";
  return watches.map((w) => {
    const bits = [w.name, w.kind, `every ${formatDuration(w.everySeconds * 1000)}`, w.enabled ? `next ${iso(w.nextCheckAt)}` : "paused"];
    if (w.auth) bits.push(`auth:${w.auth}`);
    if (w.render) bits.push("render");
    if (w.lastTier) bits.push(`[${w.lastTier}]`);
    if (w.exec) bits.push("exec");
    if (w.notify) bits.push("notify");
    bits.push(w.authExpired ? "auth-expired" : w.lastError ? `error ${oneLine(w.lastError)}` : "ok");
    let line = bits.join("  ");
    line += `\n  source: ${w.source}`;
    if (w.lastError) line += `\n  last error: ${oneLine(w.lastError)}${w.lastErrorAt ? ` (${iso(w.lastErrorAt)})` : ""}`;
    if (w.lastFiredAt) line += `\n  last fired: ${iso(w.lastFiredAt)} (${w.totalFires} total)`;
    return line;
  }).join("\n");
}

function logsText(events: { name: string; event: { at: number; kind: string; summary: string; error?: string } }[]): string {
  if (!events.length) return "(no events)";
  return events.map(({ name, event }) => {
    const head = `[${iso(event.at)}] ${name} ${event.kind}`;
    const body = event.error ?? event.summary;
    return body ? `${head}\n${body.split("\n").map((l) => `  ${l}`).join("\n")}` : head;
  }).join("\n");
}

function addText(w: Watch, outcome: CheckOutcome): string {
  const status = outcome.ok ? `baseline set${outcome.tier ? ` (${outcome.tier})` : ""}` : `first check failed: ${oneLine(outcome.error ?? "unknown error")}`;
  return `ok watching ${w.name} every ${formatDuration(w.everySeconds * 1000)} (${status})\n  source: ${w.source}`;
}

function checkText(result: { fired: CheckOutcome[] }): string {
  return result.fired.map(formatFire).join("\n\n");
}

export async function runWatchCommand(argv: string[], opts: Opts): Promise<WatchCommandResult> {
  const sub = argv[0];
  const rest = argv.slice(1);
  if (!sub) throw new Error(WATCH_HELP);
  const { args, flags, multi } = parseArgs(rest);
  for (const k of Object.keys(flags)) if (!WATCH_KNOWN_FLAGS.has(k)) throw new Error(`unknown flag: --${k}`);
  const json = !!flags.json;
  const profile = str(flags, "profile");
  const browserIdleMs = parseBrowserIdleMs(flags);
  const lowMemory = !!flags["low-memory"] || process.env.MONAD_LOW_MEMORY === "1";

  if (sub === "add" || sub === "test") {
    const source = args[0];
    if (!source) throw new Error(`usage: mb watch ${sub} <url|owner/repo> ${sub === "add" ? "--every <duration>" : "[options]"}\n\n${WATCH_HELP}`);
    const every = str(flags, "every");
    if (sub === "add" && !every) throw new Error("--every is required (for example --every 5m)");
    const kind = str(flags, "kind");
    if (kind && kind !== "page" && kind !== "rss" && kind !== "release")
      throw new Error("--kind must be page, rss or release");
    const notifyFlag = flags.notify;
    const notifyUrl = str(flags, "notify-url") ?? (typeof notifyFlag === "string" ? notifyFlag : undefined);
    const notify = !!notifyFlag || !!notifyUrl;
    const notifyFormat = str(flags, "notify-format") as NotifyFormat | undefined;
    const commonOpts = {
      source,
      kind: kind as "page" | "rss" | "release" | undefined,
      extract: str(flags, "extract"),
      condition: str(flags, "condition"),
      every: every ?? "5m",
      name: str(flags, "name"),
      render: !!flags.render,
      blockResources: parseBlockResources(flags),
      waitFor: str(flags, "wait-for"),
      script: str(flags, "script"),
      auth: str(flags, "auth"),
      stateFile: str(flags, "state"),
      profile,
      headers: parseHeaders(flags, multi),
      authCheck: parseAuthCheck(flags),
      autoReauth: !!flags["auto-reauth"],
      confirmCount: flags.confirm !== undefined ? Number(flags.confirm) : undefined,
      cooldown: str(flags, "cooldown"),
      threshold: flags.threshold !== undefined ? Number(flags.threshold) : undefined,
      exec: str(flags, "exec"),
      notify,
      notifyUrl,
      notifyFormat,
      cwd: opts.cwd,
    };
    const renderer = lazyRenderer(profile, { browserIdleMs, lowMemory });
    try {
      if (sub === "test") {
        const r = await testWatch(commonOpts, renderer);
        if (json) return { out: JSON.stringify({ ok: r.outcome.ok, tier: r.outcome.tier, ms: r.ms, authExpired: !!r.outcome.authExpired, value: r.outcome.next, error: r.outcome.error ?? null }), exitCode: r.outcome.ok ? 0 : 1 };
        if (!r.outcome.ok) return { out: `FAIL (${r.ms}ms): ${r.outcome.error}${r.outcome.authExpired ? " [auth-expired]" : ""}`, exitCode: 1 };
        return { out: `ok test ${r.watch.name} (${r.outcome.tier ?? "http"}, ${r.ms}ms)\nvalue:\n${r.outcome.next || "(empty)"}` };
      }
      const result = await addWatch(commonOpts, renderer);
      const out = json
        ? JSON.stringify({ watch: publicWatch(result.watch), check: publicOutcome(result.outcome) })
        : opts.ui ? renderWatchAdd(result.watch, result.outcome, opts.ui) : addText(result.watch, result.outcome);
      return { out, startDaemon: true };
    } finally {
      await renderer.close();
    }
  }

  if (sub === "list") {
    if (args.length) throw new Error("usage: mb watch list [--json]");
    const { file, warning } = readWatchFile();
    if (warning) process.stderr.write(`warning: ${warning}\n`);
    const out = json ? JSON.stringify({ watches: file.watches.map(publicWatch) }) : opts.ui ? renderWatchList(file.watches, opts.ui) : listText(file.watches);
    return { out };
  }

  if (sub === "check") {
    if (args.length > 1) throw new Error("usage: mb watch check [name|all] [--json]");
    const target = args[0] ?? "all";
    const renderer = lazyRenderer(profile, { browserIdleMs, lowMemory });
    try {
      const result = await checkWatches(target, renderer);
      if (json) {
        const out = JSON.stringify({
          checked: result.checked,
          fired: result.fired.map(publicOutcome),
          errors: result.errors.map(publicOutcome),
          skipped: result.skipped,
        });
        return { out, exitCode: result.errors.length ? 1 : 0 };
      }
      for (const e of result.errors) process.stderr.write((opts.ui ? renderWatchError(e, opts.ui) : formatCheckError(e)) + "\n");
      if (result.skipped.length) process.stderr.write(`already checking: ${result.skipped.join(", ")}\n`);
      return { out: opts.ui ? result.fired.map((o) => renderWatchFire(o, opts.ui!)).join("\n\n") : checkText(result), exitCode: result.errors.length ? 1 : 0 };
    } finally {
      await renderer.close();
    }
  }

  if (sub === "pause") {
    if (args.length !== 1) throw new Error("usage: mb watch pause <name>");
    const w = await pauseWatch(args[0]);
    return { out: json ? JSON.stringify({ watch: publicWatch(w) }) : `ok paused ${w.name}` };
  }

  if (sub === "resume") {
    if (args.length !== 1) throw new Error("usage: mb watch resume <name>");
    const w = await resumeWatch(args[0]);
    return { out: json ? JSON.stringify({ watch: publicWatch(w) }) : `ok resumed ${w.name}`, startDaemon: true };
  }

  if (sub === "edit") {
    if (args.length !== 1) throw new Error("usage: mb watch edit <name> [--every ...] [--condition ...] [--extract ...] [--auth ...] [--wait-for ...]");
    const w = await editWatch(args[0], {
      every: str(flags, "every"),
      condition: str(flags, "condition"),
      extract: str(flags, "extract"),
      render: flags.render !== undefined ? !!flags.render : undefined,
      blockResources: parseBlockResources(flags),
      waitFor: str(flags, "wait-for"),
      script: str(flags, "script"),
      auth: str(flags, "auth"),
      stateFile: str(flags, "state"),
      profile,
      headers: parseHeaders(flags, multi),
      authCheck: parseAuthCheck(flags),
      autoReauth: flags["auto-reauth"] !== undefined ? !!flags["auto-reauth"] : undefined,
      confirmCount: flags.confirm !== undefined ? Number(flags.confirm) : undefined,
      cooldown: str(flags, "cooldown"),
      threshold: flags.threshold !== undefined ? Number(flags.threshold) : undefined,
      exec: str(flags, "exec"),
      notify: flags.notify !== undefined ? !!flags.notify : undefined,
      notifyUrl: typeof flags.notify === "string" ? flags.notify : undefined,
      notifyFormat: str(flags, "notify-format") as NotifyFormat | undefined,
    });
    return { out: json ? JSON.stringify({ watch: publicWatch(w) }) : `ok updated ${w.name}` };
  }

  if (sub === "remove") {
    if (args.length !== 1) throw new Error("usage: mb watch remove <name>");
    const removed = await removeWatch(args[0]);
    return { out: json ? JSON.stringify({ removed: removed.name }) : opts.ui ? renderWatchRemove(removed.name, opts.ui) : `ok removed ${removed.name}` };
  }

  if (sub === "explain") {
    if (args.length !== 1) throw new Error("usage: mb watch explain <name> [--json]");
    const { file } = readWatchFile();
    const w = file.watches.find((x) => x.name === args[0]);
    if (!w) throw new Error(`no watcher named ${args[0]}`);
    const exp = explainWatch(w);
    if (json) return { out: JSON.stringify(exp, null, 2) };
    return {
      out: [
        `${exp.name} (${exp.kind}) · status: ${exp.status} · tier: ${exp.lastTier}${exp.lastFallbackReason ? ` (fallback: ${exp.lastFallbackReason})` : ""}`,
        `reason: ${exp.reason}`,
        `next check in: ${formatDuration(exp.nextCheckInMs)} · fires: ${exp.totalFires} · errors: ${exp.consecutiveErrors} · lastValue: ${exp.lastValueBytes} B`,
      ].join("\n"),
    };
  }

  if (sub === "logs") {
    if (args.length > 1) throw new Error("usage: mb watch logs [name] [--json]");
    const { events, warning } = readLogs(args[0]);
    if (warning) process.stderr.write(`warning: ${warning}\n`);
    const out = json
      ? JSON.stringify({ events: events.map((e) => publicEvent(e.name, e.event)) })
      : opts.ui ? renderWatchLogs(events, opts.ui) : logsText(events);
    return { out };
  }

  if (sub === "history") {
    if (args.length !== 1) throw new Error("usage: mb watch history <name> [--limit N] [--json]");
    const rows = readWatchHistory(args[0], flags.limit !== undefined ? Number(flags.limit) : 50);
    if (json) return { out: JSON.stringify({ name: args[0], history: rows.map((r) => ({ ...r, at: iso(r.at) })) }) };
    if (!rows.length) return { out: "(no history)" };
    return {
      out: rows.map((r) => `[${iso(r.at)}] ${r.kind}${r.tier ? ` (${r.tier})` : ""}: ${oneLine(r.error ?? r.value ?? r.diff ?? "")}`).join("\n"),
    };
  }

  if (sub === "run") {
    if (args.length) throw new Error("usage: mb watch run [--json]");
    const renderer = lazyRenderer(profile, { browserIdleMs, lowMemory });
    try {
      const ui = opts.ui;
      const code = await runWatchForeground({
        json,
        ...renderer,
        format: ui && !json ? (o) => renderWatchFire(o, ui) : undefined,
        formatError: ui && !json ? (o) => renderWatchError(o, ui) : undefined,
        formatStatus: ui && !json ? (s) => paint(ui, s, "dim") : undefined,
      });
      return { exitCode: code };
    } finally {
      await renderer.close();
    }
  }

  if (sub === "export") {
    const bundle = exportWatches(args.length ? args : undefined);
    const body = JSON.stringify(bundle, null, 2);
    const outPath = str(flags, "output");
    if (outPath) {
      writeFileSync(outPath, body + "\n", "utf8");
      return {
        out: json
          ? JSON.stringify({ exported: bundle.watches.length, output: outPath, omittedSecrets: bundle.omittedSecrets })
          : `ok exported ${bundle.watches.length} watcher(s) -> ${outPath}${bundle.omittedSecrets.length ? ` (omitted secrets: ${bundle.omittedSecrets.join(", ")})` : ""}`,
      };
    }
    return { out: body };
  }

  if (sub === "import") {
    if (args.length !== 1) throw new Error("usage: mb watch import <FILE|-> [--overwrite] [--json]");
    const src = args[0];
    let raw = "";
    if (src === "-") {
      const chunks: Buffer[] = [];
      for await (const c of process.stdin) chunks.push(c as Buffer);
      raw = Buffer.concat(chunks).toString("utf8");
    } else {
      raw = readFileSync(src, "utf8");
    }
    const parsed = JSON.parse(raw);
    const res = await importWatches(parsed, { overwrite: !!flags.overwrite, cwd: opts.cwd });
    const summary = `ok imported ${res.imported.length}, overwritten ${res.overwritten.length}, skipped ${res.skipped.length}`;
    return {
      out: json ? JSON.stringify(res, null, 2) : summary,
      startDaemon: res.imported.length + res.overwritten.length > 0,
    };
  }

  if (sub === "install-service") {
    if (args.length) {
      throw new Error(
        "usage: mb watch install-service [--print] [--user monad] [--group monad] [--home /var/lib/monad-browser] [--service monad-browser-watch] [--bin /usr/local/bin/mb] [--browser-idle 60s] [--no-low-memory] [--no-enable] [--output FILE] [--json]",
      );
    }
    const res = installWatchService({
      user: str(flags, "user"),
      group: str(flags, "group"),
      homeDir: str(flags, "home"),
      serviceName: str(flags, "service"),
      binPath: str(flags, "bin"),
      browserIdle: str(flags, "browser-idle"),
      lowMemory: flags["no-low-memory"] ? false : true,
      outputPath: str(flags, "output"),
      print: !!flags.print,
      enable: !flags["no-enable"],
    });
    return { out: json ? JSON.stringify(res, null, 2) : formatInstallServiceResult(res) };
  }

  if (sub === "uninstall-service") {
    if (args.length) throw new Error("usage: mb watch uninstall-service [--service monad-browser-watch] [--json]");
    const res = uninstallWatchService({ serviceName: str(flags, "service") });
    return { out: json ? JSON.stringify(res, null, 2) : formatUninstallServiceResult(res) };
  }

  throw new Error(WATCH_HELP);
}
