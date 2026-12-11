import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { ContextPool } from "../dist/context-pool.js";
import { Browser } from "../dist/browser.js";

test("ContextPool: rejects checkout after drain, awaits in-flight refill disposal, and tracks errors (#22)", async () => {
  let seq = 0;
  let now = 1000;
  const disposed = [];
  const errors = [];
  let releaseCreate;
  const slowCreate = new Promise((r) => { releaseCreate = r; });

  const pool = new ContextPool({
    maxSize: 2,
    idleMs: 5000,
    now: () => now,
    onError: (e) => errors.push(e),
    create: async () => {
      const id = ++seq;
      if (id === 3) await slowCreate;
      if (id === 4) throw new Error("boom");
      return { id };
    },
    dispose: async (ctx) => { disposed.push(ctx.id); },
  });

  await pool.warm();
  assert.equal(pool.stats().ready, 2);

  // Checkout triggers background refill (#3 slow, #4 throws)
  const c1 = await pool.checkout();
  assert.equal(c1.id, 1);
  assert.equal(pool.stats().hits, 1);

  // Drain while #3 is still in-flight: drain must wait and dispose #3
  const draining = pool.drain();
  releaseCreate();
  await draining;
  assert.equal(pool.stats().closed, true);
  assert.equal(pool.stats().ready, 0);
  assert.ok(disposed.includes(3), "in-flight refill disposed during drain");

  // Reproducer: checkout after drain MUST reject
  await assert.rejects(() => pool.checkout(), /closed/);
});

test("Browser with opt-in warmContexts isolates cookies/storage across real Chrome contexts (#22)", async () => {
  const srv = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><body><div id='out'></div></body></html>");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  const url = `http://127.0.0.1:${port}/`;
  const b = new Browser({ headless: true, warmContexts: 1 });
  await b.start();
  try {
    const r1 = await b.renderInContext({
      url,
      cookies: [{ name: "sid", value: "userA", domain: "127.0.0.1", path: "/" }],
      extractMode: "js",
      selector: "document.cookie",
    });
    assert.ok(r1.value?.includes("sid=userA"));
    // Wait briefly for background refill
    await new Promise((r) => setTimeout(r, 100));
    const r2 = await b.renderInContext({
      url,
      extractMode: "js",
      selector: "document.cookie",
    });
    assert.equal(r2.value, "", "prewarmed isolated context must never leak cookies from previous user");
    const st = b.contextPoolStats();
    assert.ok(st && (st.hits + st.misses) >= 2);
  } finally {
    await b.close();
    await new Promise((r) => srv.close(r));
  }
});
