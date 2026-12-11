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
