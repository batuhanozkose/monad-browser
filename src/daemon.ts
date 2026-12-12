// Warm daemon: owns one Browser per session, serves newline-delimited JSON over a local socket
// (unix socket on Linux/macOS, named pipe on Windows). Supports optional TTY UI rendering in-daemon
// so ultra-fast native thin clients (~1.5 ms) keep full semantic color & formatting.
import { createServer, connect, type Server, type Socket } from "node:net";
import { once } from "node:events";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loginWithVault } from "./auth.js";
import { Browser, type BrowserOptions } from "./browser.js";
import { dispatch } from "./commands.js";
import { FlowRecorder, flowButtons } from "./flow.js";
import type { LiveServerHandle } from "./live.js";
import { hasEnabledWatches, parseIdleMs, startWatchScheduler } from "./watch.js";
import { assertSession, stateDir, socketPath, type Request, type Response } from "./paths.js";
import { glyphsFor } from "./ui/glyphs.js";
import type { Ui } from "./ui/color.js";
import { renderError, renderOutput } from "./ui/render.js";

export { stateDir, socketPath };
export type { Request, Response } from "./paths.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** Is another daemon already serving this session? A pid file alone is not enough: PIDs are reused. */
function sessionAlive(sock: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect(sock);
    let done = false;
    const finish = (alive: boolean) => {
      if (done) return;
      done = true;
      s.destroy();
      resolve(alive);
    };
    s.once("connect", () => finish(true));
    s.once("error", () => finish(false));
    setTimeout(() => finish(false), 500).unref();
  });
}

async function acquireSession(sock: string, pidFile: string): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(pidFile, "wx", 0o600);
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return true;
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw e;
      if (await sessionAlive(sock)) return false;
      let pid = 0;
      try { pid = Number(readFileSync(pidFile, "utf8").trim()); } catch { /* gone */ }
      if (pidAlive(pid)) {
        for (let i = 0; i < 550 && pidAlive(pid) && !(await sessionAlive(sock)); i++) await sleep(100);
        if (await sessionAlive(sock)) return false;
      }
      rmSync(pidFile, { force: true });
    }
  }
  return false;
}

function wantsJsonArgv(argv: string[]): boolean {
  for (const a of argv) {
    if (a === "--") break;
    if (a === "--json" || a.startsWith("--json=")) return true;
  }
  return false;
}

function buildRequestUi(req: Request): Ui | undefined {
  if (!req.tty) return undefined;
  const unicode = !!req.tty.unicode;
  const width = Math.max(40, Math.min(Number(req.tty.width) || 80, 120));
  return { color: !!req.tty.color, unicode, width, glyphs: glyphsFor(unicode) };
}

export async function runDaemon(session: string, opts: BrowserOptions & { idleMinutes?: number; watchOnly?: boolean }) {
  assertSession(session);
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const sock = socketPath(session);
  const pidFile = join(stateDir(), `${session}.pid`);
  if (!(await acquireSession(sock, pidFile))) {
    process.send?.("ready");
    process.exit(0);
  }

  const cleanup = () => {
    if (process.platform !== "win32") { try { rmSync(sock, { force: true }); } catch { /* ignore */ } }
    try { rmSync(pidFile, { force: true }); } catch { /* ignore */ }
  };
  process.once("exit", cleanup);

  let browser = new Browser(opts);
  const flowRecorder = new FlowRecorder();
  let liveHandle: LiveServerHandle | undefined;
  let server: Server | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  let chromeIdleTimer: NodeJS.Timeout | undefined;
  let scheduler: { stop(): void } | undefined;
  let browserStarted = false;
  let userUsedBrowser = !opts.watchOnly;
  let closed = false;

  const shutdown = async (code = 0) => {
    if (closed) return;
    closed = true;
    if (chromeIdleTimer) clearTimeout(chromeIdleTimer);
    scheduler?.stop();
    await liveHandle?.stop().catch(() => {});
    liveHandle = undefined;
    server?.close();
    await browser.close().catch(() => {});
    cleanup();
    process.exit(code);
  };

  try {
    if (process.platform !== "win32") { try { rmSync(sock, { force: true }); } catch { /* ignore */ } }
    let queue: Promise<unknown> = Promise.resolve();
    const idleMs = (opts.idleMinutes ?? Number(process.env.MONAD_IDLE_MINUTES ?? 30)) * 60_000;
    const clearIdle = () => { if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined; } };
    const scheduleIdle = () => {
      if (closed || idleTimer || idleMs <= 0) return;
      idleTimer = setTimeout(() => shutdown(0), idleMs);
    };
    const bump = () => {
      if (hasEnabledWatches()) { clearIdle(); return; }
      clearIdle();
      scheduleIdle();
    };
    const startBrowser = async () => {
      if (chromeIdleTimer) { clearTimeout(chromeIdleTimer); chromeIdleTimer = undefined; }
      if (browserStarted) return;
      await browser.start();
      browserStarted = true;
      if (opts.captureFlow) flowRecorder.start(browser);
      browser.cdp.on("__close", () => {
        if (!closed && !userUsedBrowser && hasEnabledWatches()) {
          // Watch-only ephemeral Chrome closed intentionally or crashed: daemon stays alive!
          browserStarted = false;
          browser = new Browser(opts);
          return;
        }
        void shutdown(1);
      });
      bump();
    };
    const chromeIdleMs = (() => {
      try { return parseIdleMs(process.env.MONAD_WATCH_BROWSER_IDLE_MS); }
      catch { return 60_000; }
    })();
    // In watch-only mode, close Chrome after inactivity so resident RAM drops to ~20-65 MB!
    const scheduleChromeSleep = () => {
      if (userUsedBrowser || !browserStarted || chromeIdleMs < 0) return;
      if (chromeIdleTimer) clearTimeout(chromeIdleTimer);
      chromeIdleTimer = setTimeout(() => {
        if (userUsedBrowser || !browserStarted || closed) return;
        queue = queue.then(async () => {
          if (userUsedBrowser || !browserStarted || closed) return;
          const old = browser;
          browserStarted = false;
          browser = new Browser(opts);
          await old.close().catch(() => {});
        });
      }, chromeIdleMs);
      chromeIdleTimer.unref?.();
    };

    if (!opts.watchOnly) await startBrowser();

    const handle = (socket: Socket, line: string) => {
      let req: Request;
      try { req = JSON.parse(line); } catch { socket.end(JSON.stringify({ ok: false, error: "bad request" }) + "\n"); return; }
      bump();
      const ac = new AbortController();
      socket.on("close", () => ac.abort());
      // Streaming observe requests run out-of-band so they never block concurrent commands on the same session.
      if (req.stream && req.argv[0] === "observe") {
        void (async () => {
          const t0 = Date.now();
          let res: Response;
          try {
            userUsedBrowser = true;
            await startBrowser();
            const out = await dispatch({
              browser, cwd: req.cwd, signal: ac.signal, flow: flowRecorder,
              streamLine: async (event) => {
                if (socket.writable && !socket.write(JSON.stringify({ event }) + "\n")) {
                  await once(socket, "drain", { signal: ac.signal });
                }
              },
              live: { get: () => liveHandle, set: (h) => { liveHandle = h; } },
            }, req.argv);
            res = { ok: true, out };
          } catch (e: any) {
            res = { ok: false, error: e?.message ?? String(e) };
          }
          res.ms = Date.now() - t0;
          if (!socket.destroyed) socket.end(JSON.stringify(res) + "\n");
          bump();
        })();
        return;
      }
      queue = queue.then(async () => {
        if (ac.signal.aborted) return;
        const t0 = Date.now();
        let res: Response;
        if (req.argv[0] === "stop") {
          socket.end(JSON.stringify({ ok: true, out: "ok stopped" }) + "\n");
          return shutdown(0);
        }
        if (req.argv[0] === "status") {
          const out = browserStarted
            ? `running session=${session} pid=${process.pid}\n${browser.listTabs()}`
            : `running session=${session} pid=${process.pid} (watch-only; Chrome starts on the first browser command)`;
          res = { ok: true, out };
        } else {
          try {
            userUsedBrowser = true;
            await startBrowser();
            const isFlowCmd = req.argv[0] === "flow" || req.argv[0] === "live" || req.argv[0] === "status";
            const recStep = flowRecorder.active && !isFlowCmd ? flowRecorder.beginStep(req.argv, browser.fastInfo().url) : undefined;
            try {
              if (recStep && flowRecorder.recover && req.argv[0] === "click" && /^#[a-zA-Z_][\w-]*$/.test(req.argv[1])) {
                const page = await flowButtons(browser, req.argv[1]);
                if (page.candidates.length === 1) {
                  const { role, label, tag, id } = page.candidates[0];
                  recStep.fingerprint = { role, label, tag, id };
                  recStep.sourceOrigin = page.origin;
                }
              }
              const out = await dispatch({
                browser, cwd: req.cwd, signal: ac.signal, flow: flowRecorder,
                live: { get: () => liveHandle, set: (h) => { liveHandle = h; } },
              }, req.argv);
              if (recStep) flowRecorder.endStep(recStep, true, browser.fastInfo().url);
              res = { ok: true, out };
            } catch (err: any) {
              if (recStep) flowRecorder.endStep(recStep, false, browser.fastInfo().url);
              throw err;
            }
          } catch (e: any) { res = { ok: false, error: e?.message ?? String(e) }; }
        }
        res.ms = Date.now() - t0;
        // Native thin clients pass `tty` metadata so they get semantic colored UI in the same single round-trip!
        const reqUi = buildRequestUi(req);
        if (reqUi) {
          if (res.ok && res.out && !wantsJsonArgv(req.argv)) {
            res.out = renderOutput(req.argv[0] ?? "", req.argv, res.out, reqUi, res.ms);
            res.rendered = true;
          } else if (!res.ok && res.error) {
            res.error = renderError(req.argv[0], res.error, reqUi);
            res.rendered = true;
          }
        }
        if (socket.destroyed) return;
        socket.end(JSON.stringify(res) + "\n");
        bump();
      });
    };

    server = createServer((socket) => {
      let buf = "";
      socket.on("data", (d) => {
        buf += d.toString();
        const i = buf.indexOf("\n");
        if (i >= 0) { handle(socket, buf.slice(0, i)); buf = ""; }
      });
      socket.on("error", () => {});
    });
    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(sock, () => { server!.off("error", reject); resolve(); });
    });

    const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
      const p = queue.then(fn);
      queue = p.then(() => undefined, () => undefined);
      return p;
    };
    scheduler = startWatchScheduler({
      render: (url) => exclusive(async () => { await startBrowser(); return browser.renderHtml(url); }),
      renderContext: (ropts) => exclusive(async () => { await startBrowser(); return browser.renderInContext(ropts); }),
      reauth: (authName) => exclusive(async () => { await startBrowser(); await loginWithVault(browser, authName, { forceCredentials: true }); }),
      onTick: (active) => { if (active) clearIdle(); else scheduleIdle(); },
      onIdleRenderDone: () => scheduleChromeSleep(),
      log: (message) => process.stderr.write(`watch: ${message}\n`),
    });

    process.on("SIGTERM", () => shutdown(0));
    process.on("SIGINT", () => shutdown(0));
    if (process.platform === "win32") process.on("SIGBREAK", () => shutdown(0));
    bump();
    process.send?.("ready");
  } catch (e) {
    scheduler?.stop();
    await browser.close().catch(() => {});
    cleanup();
    throw e;
  }
}
