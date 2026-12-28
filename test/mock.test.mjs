// Tests for `mb mock` and `mb chaos` (declarative mocking, seeded chaos, VCR record & offline replay).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createSeededRng, evaluateMockRule, parseDelayMs, parseLatencyRange, sanitizeRecordedHeaders,
} from "../dist/mock.js";
import { Browser } from "../dist/browser.js";

const CLI = resolve("dist/cli.js");

function runCli(args, env = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (status) => resolvePromise({ status, stdout, stderr }));
  });
}

test("mock helpers parse delays/ranges, strip sensitive headers, and keep seeded chaos deterministic", () => {
  assert.equal(parseDelayMs("250"), 250);
  assert.equal(parseDelayMs("250ms"), 250);
  assert.equal(parseDelayMs("1.5s"), 1500);
  assert.deepEqual(parseLatencyRange("200ms..1500ms"), [200, 1500]);
  assert.throws(() => parseLatencyRange("500ms..100ms"), /max must be >= min/);

  const cleaned = sanitizeRecordedHeaders({
    Authorization: "Bearer secret",
    Cookie: "sid=123",
    "Set-Cookie": "sid=123; HttpOnly",
    "X-API-Key": "k",
    "Content-Type": "application/json",
    "Content-Encoding": "gzip",
    "X-Custom": "safe",
  });
  assert.deepEqual(cleaned, { "Content-Type": "application/json", "X-Custom": "safe" });

  // Reproducible seeded PRNG sequence
  const r1 = createSeededRng(42);
  const r2 = createSeededRng(42);
  const seq1 = Array.from({ length: 10 }, () => r1());
  const seq2 = Array.from({ length: 10 }, () => r2());
  assert.deepEqual(seq1, seq2);

  // Chaos evaluation with deterministic seed
  const rule = {
    id: "c1", pattern: "**/api/*", failRate: 0.5, failStatus: 503,
    latencyRangeMs: [100, 300], hits: 0, chaosFailures: 0, createdAt: "",
  };
  const d = evaluateMockRule(rule, createSeededRng(42), { method: "GET" });
  assert.ok(d.delayMs >= 100 && d.delayMs <= 300);
  assert.equal(rule.hits, 1);
});

test("Browser mock, chaos latency/errors, and VCR record -> offline replay work end-to-end in Chrome", async () => {
  let serverHits = 0;
  const srv = createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><html><body><h1>Mock App</h1></body></html>");
      return;
    }
    if (u.pathname === "/api/items") {
      serverHits++;
      res.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": "session=secret-cookie; HttpOnly",
        "x-real-server": "yes",
      });
      res.end(JSON.stringify({ source: "live", count: 3, hit: serverHits }));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  const base = `http://127.0.0.1:${port}`;
  const dir = mkdtempSync(join(tmpdir(), "mb-vcr-"));
  const fixturePath = join(dir, "api.mock.json");

  const browser = new Browser({ headful: false });
  await browser.start();
  try {
    await browser.goto(base);

    // 1. Record real traffic into a VCR fixture (verifying Set-Cookie is stripped!)
    browser.mockRecordStart("**/api/*", fixturePath);
    const liveData = await browser.evaluate(`fetch("/api/items").then(r => r.json())`);
    assert.equal(liveData.source, "live");
    const recSummary = await browser.mockRecordStop();
    assert.equal(recSummary.count, 1);
    const savedFixture = JSON.parse(readFileSync(fixturePath, "utf8"));
    assert.equal(savedFixture.exchanges.length, 1);
    assert.ok(!JSON.stringify(savedFixture).includes("secret-cookie"), "Set-Cookie must be stripped from VCR fixtures");

    // 2. Declarative mock with delay + one-shot --times 1
    const mockRule = await browser.addMock({
      pattern: "**/api/items",
      status: 201,
      body: JSON.stringify({ source: "mocked", ok: true }),
      delayMs: 80,
      times: 1,
    });
    const t0 = Date.now();
    const mocked = await browser.evaluate(`fetch("/api/items").then(async r => ({ status: r.status, body: await r.json() }))`);
    assert.ok(Date.now() - t0 >= 60, "mock delay should hold the response");
    assert.equal(mocked.status, 201);
    assert.equal(mocked.body.source, "mocked");
    await browser.removeMock(mockRule.id);

    // 3. Chaos rule: 100% failure -> HTTP 503 + latency
    await browser.addMock({
      pattern: "**/api/items",
      failRate: 1,
      failStatus: 503,
      latencyRangeMs: [50, 70],
      seed: 7,
    });
    const chaosRes = await browser.evaluate(`fetch("/api/items").then(async r => ({ status: r.status, body: await r.json() }))`);
    assert.equal(chaosRes.status, 503);
    assert.match(chaosRes.body.error, /chaos injected/);
    await browser.clearMocks();

    // 4. Shut down live HTTP server completely, then replay offline with --strict!
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));

    await browser.mockReplayStart(fixturePath, { strict: true });
    const replayed = await browser.evaluate(`fetch("/api/items").then(async r => ({ status: r.status, body: await r.json() }))`);
    assert.equal(replayed.status, 200);
    assert.equal(replayed.body.source, "live");
    assert.equal(replayed.body.count, 3);

    const unmatched = await browser.evaluate(`fetch("/api/unrecorded").then(r => r.status)`);
    assert.equal(unmatched, 404, "--strict replay must fail unmatched API requests with 404");

    const listed = browser.listMocks();
    assert.equal(listed.replay?.hits, 1);
    assert.equal(listed.replay?.misses, 1);
  } finally {
    await browser.close();
    srv.closeAllConnections?.();
    try { srv.close(); } catch { /* already closed */ }
  }
});

test("CLI daemon handles `mb mock`, `mb chaos`, and active-tab `mb audit` end-to-end", async () => {
  const srv = createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/favicon.ico") { res.writeHead(204); res.end(); return; }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><html lang="en"><head><title>Daemon Mock Page</title></head><body><h1>Daemon Mock Page</h1></body></html>`);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  const base = `http://127.0.0.1:${port}`;
  const stateHome = mkdtempSync(join(tmpdir(), "mb-mock-cli-"));
  const env = { MONAD_HOME: stateHome, MONAD_SESSION: "mockcli" };

  try {
    const open = await runCli(["open", base], env);
    assert.equal(open.status, 0, open.stderr);

    const add = await runCli(["mock", "add", "**/api/hello", "--status", "200", "--body", '{"ok":true}', "--json"], env);
    assert.equal(add.status, 0, add.stderr);
    const added = JSON.parse(add.stdout);
    assert.equal(added.pattern, "**/api/hello");

    const chaos = await runCli(["chaos", "**/api/flaky", "--fail-rate", "1", "--status", "503", "--seed", "42"], env);
    assert.equal(chaos.status, 0, chaos.stderr);
    assert.match(chaos.stdout, /ok chaos/);

    const evalMock = await runCli(["eval", 'return await fetch("/api/hello").then(r => r.text())'], env);
    assert.equal(evalMock.status, 0, evalMock.stderr);
    assert.match(evalMock.stdout, /"ok":true/);

    const evalChaos = await runCli(["eval", 'return await fetch("/api/flaky").then(r => r.status)'], env);
    assert.equal(evalChaos.status, 0, evalChaos.stderr);
    assert.equal(evalChaos.stdout.trim(), "503");

    const list = await runCli(["mock", "list", "--json"], env);
    assert.equal(list.status, 0, list.stderr);
    assert.equal(JSON.parse(list.stdout).rules.length, 2);

    // Active-tab audit through the warm daemon (no URL arg)
    const audit = await runCli(["audit", "--only", "seo", "--json"], env);
    assert.equal(audit.status, 0, audit.stderr);
    const auditJson = JSON.parse(audit.stdout);
    assert.equal(typeof auditJson.score, "number");
    assert.ok(auditJson.categories.seo);

    const clr = await runCli(["mock", "clear"], env);
    assert.equal(clr.status, 0, clr.stderr);
  } finally {
    await runCli(["stop"], env).catch(() => {});
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
  }
});

