import test from "node:test";
import assert from "node:assert/strict";
import { ObserveHub, formatObserveJsonl } from "../dist/observe.js";
import { Browser } from "../dist/browser.js";

test("ObserveHub: prevents initial-callback leak, bounds unused topics, coalesces slow consumers (#21)", async () => {
  // 1. Reproducer: throwing initial callback must not leak a subscriber
  const h = new ObserveHub({ maxTopics: 4, maxQueueSize: 2 });
  h.publish("x", "initial");
  assert.throws(() => {
    h.subscribe("x", () => { throw new Error("initial failed"); });
  }, /initial failed/);
  assert.equal(h.subscriberCount("x"), 0, "no leaked subscriber on initial throw");

  // 2. Unused topics are evicted once maxTopics is exceeded
  for (let i = 0; i < 10; i++) h.publish(`unused-${i}`, `v${i}`);
  assert.ok(h.topicCount() <= 4, "unused topics bounded by maxTopics");

  // 3. Slow consumer backpressure coalescing with maxQueueSize=2
  const seen = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const sub = h.subscribe("live", async (ev) => {
    seen.push(ev);
    if (seen.length === 1) await gate;
  });
  h.publish("live", "v1");
  h.publish("live", "v2");
  h.publish("live", "v3");
  h.publish("live", "v4");
  release();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(seen.some((e) => (e.dropped ?? 0) > 0), "slow consumer dropped intermediate updates under backpressure");
  assert.equal(seen[seen.length - 1].value, "v4");
  const frame = formatObserveJsonl(seen[seen.length - 1]);
  assert.ok(frame.endsWith("\n"));
  sub.unsubscribe();
  assert.equal(h.subscriberCount(), 0);
});

test("Browser.observe streams event-driven MutationObserver changes immediately including transient updates in real Chrome (#21)", async () => {
  const b = new Browser({ headless: true });
  await b.start();
  try {
    await b.goto("data:text/html,<div id='status'>loading</div><script>setTimeout(()=>{const el=document.getElementById('status'); el.textContent='step1'; setTimeout(()=>{el.textContent='ready';}, 15);}, 180);</script>");
    const t0 = performance.now();
    let firstEventMs = -1;
    const streamed = [];
    const events = await b.observe({
      selector: "#status",
      count: 3,
      timeoutMs: 2000,
      onEvent: (ev) => {
        if (firstEventMs < 0) firstEventMs = performance.now() - t0;
        streamed.push(ev);
      },
    });
    assert.equal(events.length, 3);
    assert.equal(streamed.length, 3);
    assert.ok(firstEventMs < 120, `initial event must stream immediately before delayed mutation, got ${firstEventMs.toFixed(1)}ms`);
    assert.equal(events[0].kind, "initial");
    assert.equal(events[0].value, "loading");
    assert.equal(events[1].value, "step1", "transient 15ms mutation captured without polling");
    assert.equal(events[2].value, "ready");
    assert.equal(events[2].revision, 3);
  } finally {
    await b.close();
  }
});


test("CLI mb observe --jsonl streams line 1 immediately over piped stdout before a delayed mutation (#21)", async () => {
  const { spawn, execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { createServer } = await import("node:http");
  const { dirname, join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const execFileAsync = promisify(execFile);
  const here = dirname(fileURLToPath(import.meta.url));
  const cli = join(here, "..", "dist", "cli.js");
  const session = `obs-stream-${process.pid}`;
  const env = { ...process.env, MONAD_SESSION: session, MONAD_NO_SANDBOX: "1" };

  // Fixture page that only mutates when triggered via a separate HTTP channel (/trigger)
  let resolveTrigger;
  const triggerPromise = new Promise((r) => { resolveTrigger = r; });
  const srv = createServer((req, res) => {
    if (req.url === "/wait-change") {
      triggerPromise.then(() => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("updated-from-channel");
      });
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<div id="box">initial-state</div><script>fetch('/wait-change').then(r=>r.text()).then(t=>{document.getElementById('box').textContent=t;});</script>`);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();

  try {
    await execFileAsync(process.execPath, [cli, "open", `http://127.0.0.1:${port}/`], { env });

    const t0 = performance.now();
    const child = spawn(process.execPath, [cli, "observe", "--selector", "#box", "--count", "2", "--timeout", "4000", "--jsonl"], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const lines = [];
    let firstLineMs = -1;
    let buf = "";
    const exited = new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => resolve(code));
    });

    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        lines.push(JSON.parse(line));
        if (lines.length === 1) {
          firstLineMs = performance.now() - t0;
          // Prove process is still alive when line 1 arrives, then trigger line 2!
          assert.equal(child.exitCode, null, "process must still be alive when line 1 streams");
          resolveTrigger();
        }
      }
    });

    const exitCode = await exited;
    assert.equal(exitCode, 0);
    assert.equal(lines.length, 2, "exactly 2 JSONL lines with no duplicates");
    assert.equal(lines[0].kind, "initial");
    assert.equal(lines[0].value, "initial-state");
    assert.equal(lines[1].kind, "change");
    assert.equal(lines[1].value, "updated-from-channel");
    assert.equal(lines[1].revision, 2);
    assert.ok(firstLineMs < 1500, `line 1 must stream immediately, not wait for 4000ms timeout (got ${firstLineMs.toFixed(1)}ms)`);
  } finally {
    try { await execFileAsync(process.execPath, [cli, "stop"], { env }); } catch { /* ignore */ }
    await new Promise((r) => srv.close(r));
  }
});
