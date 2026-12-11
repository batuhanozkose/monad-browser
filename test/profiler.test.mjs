import test from "node:test";
import assert from "node:assert/strict";
import { PhaseProfiler, explainWatch } from "../dist/profiler.js";

test("PhaseProfiler & explainWatch: tracks overlapping spans and explains Watch states without leaking secrets (#27)", async () => {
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

  const base = {
    name: "w1", kind: "page", source: "https://example.com", extract: { mode: "text" },
    condition: { op: "changed" }, everySeconds: 60, render: false, notify: false,
    cwd: ".", enabled: true, createdAt: 0, updatedAt: 0, nextCheckAt: 2000,
    lastValue: "token=secret123 ok", lastHash: "h", consecutiveErrors: 0, totalFires: 1, events: [],
  };
  const exp = explainWatch(base, 1000);
  assert.equal(exp.status, "active");
  assert.equal(exp.nextCheckInMs, 1000);
  assert.ok(!exp.lastValuePreview.includes("secret123"), "secrets must be redacted");

  const paused = explainWatch({ ...base, enabled: false }, 1000);
  assert.equal(paused.status, "paused");

  const err = explainWatch({ ...base, consecutiveErrors: 3, lastError: "Authorization: Bearer tok999" }, 1000);
  assert.equal(err.status, "error-backoff");
  assert.ok(!err.reason.includes("tok999"));
});
