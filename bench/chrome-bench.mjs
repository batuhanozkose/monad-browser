// Real Chrome + C11 native CLI + opt-in ContextPool benchmark (#22 & #29).
// Runs against local loopback HTML fixtures, reports p50/p95, peak RSS, and output bytes.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Browser } from "../dist/browser.js";
import { nativeBinaryPath } from "../scripts/native-name.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const cli = join(root, "dist", "cli.js");

function pct(sorted, p) {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

function summarize(name, samples, extra = {}) {
  const s = [...samples].sort((a, b) => a - b);
  return {
    name,
    n: s.length,
    p50Ms: Number(pct(s, 50).toFixed(2)),
    p95Ms: Number(pct(s, 95).toFixed(2)),
    minMs: Number(s[0].toFixed(2)),
    maxMs: Number(s[s.length - 1].toFixed(2)),
    ...extra,
  };
}

const rows = Array.from({ length: 100 }, (_, i) =>
  `<div class="product"><h2>Product ${i}</h2><span class="price">$${(10 + i).toFixed(2)}</span><a href="/p/${i}">Buy</a></div>`
).join("");
const srv = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(`<title>Bench Shop</title><h1>Bench Shop</h1><button id="btn" onclick="this.dataset.n=(+(this.dataset.n||0)+1)">Click</button>${rows}`);
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const { port } = srv.address();
const url = `http://127.0.0.1:${port}/`;

try {
  // 1. Compare MONAD_WARM_CONTEXTS=0 vs MONAD_WARM_CONTEXTS=2 on real Chrome renderInContext (#22)
  const poolResults = [];
  for (const warmContexts of [0, 2]) {
    const b = new Browser({ headless: true, warmContexts });
    await b.start();
    try {
      // Prime pool if enabled
      if (warmContexts > 0) {
        await b.renderInContext({ url, extractMode: "text" });
        await new Promise((r) => setTimeout(r, 150));
      }
      const times = [];
      for (let i = 0; i < 8; i++) {
        const t0 = performance.now();
        const r = await b.renderInContext({ url, extractMode: "css", selector: "h1" });
        times.push(performance.now() - t0);
        assert.equal(r.value, "Bench Shop");
      }
      const mem = process.memoryUsage();
      poolResults.push(summarize(`renderInContext_warm_${warmContexts}`, times, {
        rssMB: Number((mem.rss / 1048576).toFixed(1)),
        poolStats: b.contextPoolStats() ?? null,
      }));
    } finally {
      await b.close();
    }
  }

  // 2. Real Chrome SDK + C11 CLI measurements (snapshot full/cached/ranked, query, click) (#29)
  const nativeBin = nativeBinaryPath(root, process.platform, process.arch);
  const client = nativeBin && existsSync(nativeBin) ? nativeBin : process.execPath;
  const isNative = client === nativeBin;
  const session = `bench-${process.pid}`;
  const env = { ...process.env, MONAD_SESSION: session, MONAD_NO_SANDBOX: "1", MONAD_NODE_CLI: cli };
  const runCli = async (...args) => (await execFileAsync(client, isNative ? args : [cli, ...args], { env, encoding: "utf8" })).stdout;

  const cliResults = [];
  try {
    const tOpen0 = performance.now();
    await runCli("open", url);
    cliResults.push({ name: "cli_cold_open", ms: Number((performance.now() - tOpen0).toFixed(2)), client: isNative ? "c11-native" : "node" });

    const snapFullTimes = [];
    let fullBytes = 0;
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      const out = await runCli("snapshot", "--full");
      snapFullTimes.push(performance.now() - t0);
      fullBytes = Buffer.byteLength(out);
    }
    cliResults.push(summarize("cli_snapshot_full", snapFullTimes, { bytes: fullBytes }));

    const snapCacheTimes = [];
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      await runCli("snapshot", "--cache-ms", "60000");
      snapCacheTimes.push(performance.now() - t0);
    }
    cliResults.push(summarize("cli_snapshot_cached", snapCacheTimes));

    const snapRankTimes = [];
    let rankBytes = 0;
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      const out = await runCli("snapshot", "--focus", "Product 50", "--budget", "120");
      snapRankTimes.push(performance.now() - t0);
      rankBytes = Buffer.byteLength(out);
    }
    cliResults.push(summarize("cli_snapshot_ranked_120tok", snapRankTimes, { bytes: rankBytes }));

    const queryTimes = [];
    let queryBytes = 0;
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      const out = await runCli("query", ".product", "--field", "title=h2", "--field", "price=.price", "--limit", "100");
      queryTimes.push(performance.now() - t0);
      queryBytes = Buffer.byteLength(out);
      assert.equal(JSON.parse(out).length, 100);
    }
    cliResults.push(summarize("cli_query_100_products", queryTimes, { bytes: queryBytes }));

    const clickTimes = [];
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      await runCli("click", "#btn");
      clickTimes.push(performance.now() - t0);
    }
    cliResults.push(summarize("cli_warm_click", clickTimes));
  } finally {
    try { await runCli("stop"); } catch { /* ignore */ }
  }

  console.log(JSON.stringify({ platform: `${process.platform}/${process.arch}`, node: process.version, isNative, poolResults, cliResults }, null, 2));
} finally {
  await new Promise((r) => srv.close(r));
}
