import test from "node:test";
import assert from "node:assert/strict";
import { PhaseProfiler, explainWatch, redactDiagnosticText } from "../dist/profiler.js";
import { Browser } from "../dist/browser.js";

test("PhaseProfiler & explainWatch: redacts multi-cookie headers, omits sensitive value by default, and tracks spans (#27)", async () => {
  const prof = new PhaseProfiler();
  await Promise.all([
    prof.measure("cdp.ax", async () => new Promise((r) => setTimeout(r, 15))),
    prof.measure("cdp.info", async () => new Promise((r) => setTimeout(r, 15))),
  ]);
  prof.addCounter("cdpCalls", 2);
  const s = prof.summary();
  assert.equal(s.spans.length, 2);
  assert.equal(s.counters.cdpCalls, 2);
  assert.ok(s.spanSumMs >= s.wallMs * 0.9);

  // Reproducer from review: multi-cookie header "Cookie: a=X; session=CANARY" must NOT leak CANARY
  const canary = "CANARY_COOKIE_SECRET";
  assert.ok(!redactDiagnosticText(`Cookie: a=X; session=${canary}`).includes(canary));
  assert.ok(!redactDiagnosticText(`{"token":"${canary}","ok":true}`).includes(canary));

  const base = {
    name: "w1", kind: "page", source: "https://example.com", extract: { mode: "text" },
    condition: { op: "changed" }, everySeconds: 60, render: false, notify: false,
    cwd: ".", enabled: true, createdAt: 0, updatedAt: 0, nextCheckAt: 2000,
    lastValue: `Cookie: a=X; session=${canary}`, lastHash: "abcdef1234567890",
    consecutiveErrors: 0, totalFires: 1, events: [],
  };

  // Default explain omits raw value payload completely
  const expDefault = explainWatch(base, 1000);
  assert.equal(expDefault.status, "active");
  assert.equal(expDefault.lastValuePreview, undefined);
  assert.ok(!JSON.stringify(expDefault).includes(canary));

  // Even opt-in preview redacts multi-cookie headers completely
  const expPreview = explainWatch(base, 1000, { includePreview: true });
  assert.ok(!expPreview.lastValuePreview.includes(canary));

  // Error backoff redacts multi-cookie error strings
  const err = explainWatch({ ...base, consecutiveErrors: 3, lastError: `Cookie: a=X; session=${canary}` }, 1000);
  assert.equal(err.status, "error-backoff");
  assert.ok(!err.reason.includes(canary));
});

test("Browser.snapshot({ profile: true }) collects real Chrome phase timings (#27)", async () => {
  const b = new Browser({ headless: true });
  await b.start();
  try {
    await b.goto("data:text/html,<h1>Profiled</h1><button>Go</button>");
    await b.snapshot({ profile: true });
    const prof = b.lastSnapshotProfile();
    assert.ok(prof, "profile recorded");
    assert.ok(prof.spans.some((s) => s.name === "takeSnapshot"), "takeSnapshot span recorded");
    assert.ok(prof.spans.some((s) => s.name === "info"), "info span recorded");
    assert.ok(prof.wallMs > 0);
  } finally {
    await b.close();
  }
});
