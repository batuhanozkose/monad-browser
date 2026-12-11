import test from "node:test";
import assert from "node:assert/strict";
import { runGuardedBatch } from "../dist/batch-run.js";

test("runGuardedBatch: rejects stale revision before executing, stops on failure without retry, captures final observation (#25)", async () => {
  let ran = 0;
  const stale = await runGuardedBatch(
    [{ label: "submit", run: async () => { ran++; } }],
    { expectedRevision: 3, currentRevision: () => 4 },
  );
  assert.equal(stale.ok, false);
  assert.equal(stale.abortedReason, "stale_revision");
  assert.equal(ran, 0, "no action executed on stale precondition");

  const fail = await runGuardedBatch(
    [
      { label: "fill", run: async () => { ran++; return "ok"; } },
      { label: "click", run: async () => { throw new Error("not found"); } },
      { label: "never", run: async () => { ran++; } },
    ],
    { expectedRevision: 4, currentRevision: () => 4 },
  );
  assert.equal(fail.ok, false);
  assert.equal(fail.abortedReason, "step_failed");
  assert.equal(ran, 1);
  assert.equal(fail.steps.length, 2);

  const ok = await runGuardedBatch(
    [{ label: "fill", run: async () => "filled" }],
    { expectedRevision: 4, currentRevision: () => 5, finalObservation: async () => "# Done" },
  );
  assert.equal(ok.ok, false, "mismatch caught");

  const ok2 = await runGuardedBatch(
    [{ label: "fill", run: async () => "filled" }],
    { expectedRevision: 5, currentRevision: () => 5, finalObservation: async () => "# Done" },
  );
  assert.equal(ok2.ok, true);
  assert.equal(ok2.observation, "# Done");
});
