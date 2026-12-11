import test from "node:test";
import assert from "node:assert/strict";
import { runGuardedBatch } from "../dist/batch-run.js";
import { Browser } from "../dist/browser.js";

test("runGuardedBatch: preserves completed receipts on observation failure and rejects stale revision (#25)", async () => {
  // Reproducer: completed side effect must NOT lose its receipt when finalObservation throws
  let submissions = 0;
  const obsFail = await runGuardedBatch(
    [{ label: "send", run: async () => ++submissions }],
    { currentRevision: () => 1, finalObservation: async () => { throw new Error("read failed"); } },
  );
  assert.equal(obsFail.ok, false);
  assert.equal(obsFail.abortedReason, "observation_failed");
  assert.equal(obsFail.observationError, "read failed");
  assert.equal(obsFail.steps.length, 1);
  assert.equal(obsFail.steps[0].ok, true);
  assert.equal(obsFail.steps[0].value, 1);
  assert.equal(submissions, 1);

  // Stale revision fails before any action runs
  const stale = await runGuardedBatch(
    [{ label: "send", run: async () => ++submissions }],
    { expectedRevision: 99, currentRevision: () => 1 },
  );
  assert.equal(stale.ok, false);
  assert.equal(stale.abortedReason, "stale_revision");
  assert.equal(submissions, 1);

  // Reproducer from follow-up review: slow last step exceeding timeoutMs MUST abort with status="unknown"
  const slow = await runGuardedBatch(
    [{ label: "slow", run: () => new Promise((r) => setTimeout(r, 80)) }],
    { timeoutMs: 10, currentRevision: () => 1 },
  );
  assert.equal(slow.ok, false);
  assert.equal(slow.abortedReason, "timeout");
  assert.equal(slow.steps[0].status, "unknown");
  assert.ok(slow.totalMs < 60, `expected bounded timeout, got ${slow.totalMs}ms`);

  // Hung observation respects deadline and preserves completed step receipts
  const hungObs = await runGuardedBatch(
    [{ label: "submit", run: async () => "submitted" }],
    { timeoutMs: 15, currentRevision: () => 1, finalObservation: () => new Promise(() => {}) },
  );
  assert.equal(hungObs.ok, false);
  assert.equal(hungObs.abortedReason, "observation_failed");
  assert.equal(hungObs.steps[0].status, "completed");
});

test("Browser.runBatch enforces live tab revision and captures final snapshot in real Chrome (#25)", async () => {
  const b = new Browser({ headless: true });
  await b.start();
  try {
    await b.goto("data:text/html,<input id='name'><button onclick=\"document.title=document.getElementById('name').value\">Save</button>");
    await b.snapshot();
    const rev = b.currentRevision();

    // Wrong revision aborts before modifying DOM
    const bad = await b.runBatch(
      [{ label: "fill", run: () => b.fill("#name", "should-not-run") }],
      { expectedRevision: rev + 1 },
    );
    assert.equal(bad.abortedReason, "stale_revision");

    // Matching revision runs ordered fill + click and captures one final observation
    const ok = await b.runBatch(
      [
        { label: "fill", run: () => b.fill("#name", "Ada") },
        { label: "click", run: () => b.click("button") },
      ],
      { expectedRevision: rev, observe: true },
    );
    assert.equal(ok.ok, true);
    assert.equal(ok.steps.length, 2);
    assert.ok(ok.observation?.includes("# Ada"));
  } finally {
    await b.close();
  }
});


test("standalone Node child exits cleanly with structured timeout on never-settling Promise & hung observation (#25)", async () => {
  const { execFileSync } = await import("node:child_process");
  const script = `
    import { runGuardedBatch } from './dist/index.js';
    let afterCalls = 0;
    const r1 = await runGuardedBatch(
      [{ label: 'hung', run: () => new Promise(() => {}) }, { label: 'never', run: async () => { afterCalls++; } }],
      { currentRevision: () => 1, timeoutMs: 25 }
    );
    const r2 = await runGuardedBatch(
      [{ label: 'done', run: async () => 'ok' }],
      { currentRevision: () => 1, timeoutMs: 25, finalObservation: () => new Promise(() => {}) }
    );
    const r3 = await runGuardedBatch(
      [{ label: 'fast', run: async () => 42 }],
      { currentRevision: () => 1, timeoutMs: 60_000 }
    );
    console.log(JSON.stringify({ afterCalls, r1, r2, r3 }));
  `;
  const t0 = performance.now();
  const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: process.cwd(),
    encoding: "utf8",
    timeout: 5000,
  });
  const elapsed = performance.now() - t0;
  const parsed = JSON.parse(stdout.trim());
  assert.equal(parsed.afterCalls, 0, "subsequent step must not run after timeout");
  assert.equal(parsed.r1.ok, false);
  assert.equal(parsed.r1.abortedReason, "timeout");
  assert.equal(parsed.r1.steps[0].status, "unknown");
  assert.equal(parsed.r2.ok, false);
  assert.equal(parsed.r2.abortedReason, "observation_failed");
  assert.equal(parsed.r2.steps[0].status, "completed");
  assert.equal(parsed.r3.ok, true);
  assert.ok(elapsed < 3000, `fast call with 60s deadline must not leave lingering timer (elapsed ${elapsed.toFixed(0)}ms)`);
});
