import test from "node:test";
import assert from "node:assert/strict";
import { recoverLocator } from "../dist/locator-recovery.js";

test("recoverLocator: blocks benign->destructive match, conflicting labels, localized destructive, wrong origin/frame (#26)", () => {
  // Reproducer from review: benign saved control ("View") must NEVER match destructive candidate ("Delete") even with same id
  const repro = recoverLocator(
    { id: "a", label: "View" },
    [{ id: "a", label: "Delete", selector: "#a" }],
    { expectedOrigin: "https://app.example", currentOrigin: "https://app.example" },
  );
  assert.equal(repro.recovered, false);
  assert.equal(repro.reason, "destructive_candidate_blocked");

  // Conflicting non-destructive label also fails closed even when id matches
  const conflict = recoverLocator(
    { id: "a", label: "View Details" },
    [{ id: "a", label: "Cancel", selector: "#a" }],
    { expectedOrigin: "https://app.example", currentOrigin: "https://app.example" },
  );
  assert.equal(conflict.recovered, false);
  assert.equal(conflict.reason, "conflicting_semantics");

  // Turkish localized destructive action ("Sil", "Öde") blocked
  const trDestructive = recoverLocator(
    { id: "btn1", label: "Devam" },
    [{ id: "btn1", label: "Öde", selector: "#btn1" }],
    { expectedOrigin: "https://app.example", currentOrigin: "https://app.example" },
  );
  assert.equal(trDestructive.recovered, false);

  // Frame mismatch blocked
  const badFrame = recoverLocator(
    { role: "button", label: "Export CSV", testId: "export-btn" },
    [{ selector: "button.new", role: "button", label: "Export CSV", testId: "export-btn" }],
    { expectedOrigin: "https://app.example", currentOrigin: "https://app.example", expectedFrame: "main", currentFrame: "child" },
  );
  assert.equal(badFrame.recovered, false);
  assert.equal(badFrame.reason, "frame_mismatch");

  // Valid unambiguous benign recovery succeeds
  const ok = recoverLocator(
    { role: "button", label: "Export CSV", testId: "export-btn", landmark: "main" },
    [
      { selector: "button.new-class-1", role: "button", label: "Export CSV", testId: "export-btn", landmark: "main" },
      { selector: "button.other", role: "button", label: "Cancel", landmark: "main" },
    ],
    { expectedOrigin: "https://app.example", currentOrigin: "https://app.example" },
  );
  assert.equal(ok.recovered, true);
  assert.equal(ok.candidate?.selector, "button.new-class-1");
});


test("runSavedFlow replay never retries post-dispatch timeout, but recovers pre-dispatch not_found (#26)", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { runSavedFlow } = await import("../dist/flow.js");

  const dir = mkdtempSync(join(tmpdir(), "mb-flow-rec-"));
  const oldHome = process.env.MONAD_HOME;
  process.env.MONAD_HOME = dir;
  try {
    mkdirSync(join(dir, "flows"), { recursive: true });
    const flowDoc = {
      version: 1,
      name: "export-flow",
      origin: "https://app.example",
      host: "app.example",
      params: [],
      preferredTier: "replay",
      verified: true,
      steps: [{
        argv: ["click", ".old-btn"],
        fingerprint: { role: "button", label: "Export CSV", testId: "export-btn" },
      }],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    writeFileSync(join(dir, "flows", "export-flow.json"), JSON.stringify(flowDoc));

    // 1. Post-dispatch timeout after side effect MUST NOT trigger recovery/second invocation
    let timeoutCalls = 0;
    await assert.rejects(
      () => runSavedFlow({
        name: "export-flow",
        replayCommand: async () => {
          timeoutCalls++;
          throw new Error("navigation timeout after click");
        },
        collectCandidates: async () => ({
          origin: "https://app.example",
          candidates: [{ selector: ".new-btn", role: "button", label: "Export CSV", testId: "export-btn" }],
        }),
      }),
      /failed across all tiers/,
    );
    assert.equal(timeoutCalls, 1, "post-dispatch timeout must NOT be retried");

    // 2. Pre-dispatch not_found lookup failure recovers cleanly via healed selector
    const seenArgvs = [];
    const ok = await runSavedFlow({
      name: "export-flow",
      replayCommand: async (argv) => {
        seenArgvs.push(argv);
        if (argv[1] === ".old-btn") {
          const err = new Error("matched nothing: .old-btn");
          err.code = "not_found";
          throw err;
        }
        return "ok clicked .new-btn";
      },
      collectCandidates: async () => ({
        origin: "https://app.example",
        candidates: [{ selector: ".new-btn", role: "button", label: "Export CSV", testId: "export-btn" }],
      }),
    });
    assert.equal(ok.tier, "replay");
    assert.equal(seenArgvs.length, 2);
    assert.deepEqual(seenArgvs[1], ["click", ".new-btn"]);
  } finally {
    if (oldHome === undefined) delete process.env.MONAD_HOME;
    else process.env.MONAD_HOME = oldHome;
  }
});
