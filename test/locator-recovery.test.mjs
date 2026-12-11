import test from "node:test";
import assert from "node:assert/strict";
import { recoverLocator } from "../dist/locator-recovery.js";
import { ActionError } from "../dist/errors.js";

test("recoverLocator: blocks benign->destructive match, conflicting labels, localized destructive, wrong origin/frame (#26)", () => {
  const repro = recoverLocator(
    { id: "a", label: "View" },
    [{ id: "a", label: "Delete", selector: "#a" }],
    { expectedOrigin: "https://app.example", currentOrigin: "https://app.example" },
  );
  assert.equal(repro.recovered, false);
  assert.equal(repro.reason, "destructive_candidate_blocked");

  const conflict = recoverLocator(
    { id: "a", label: "View Details" },
    [{ id: "a", label: "Cancel", selector: "#a" }],
    { expectedOrigin: "https://app.example", currentOrigin: "https://app.example" },
  );
  assert.equal(conflict.recovered, false);
  assert.equal(conflict.reason, "conflicting_semantics");

  const trDestructive = recoverLocator(
    { id: "btn1", label: "Devam" },
    [{ id: "btn1", label: "Öde", selector: "#btn1" }],
    { expectedOrigin: "https://app.example", currentOrigin: "https://app.example" },
  );
  assert.equal(trDestructive.recovered, false);

  const badFrame = recoverLocator(
    { role: "button", label: "Export CSV", testId: "export-btn" },
    [{ selector: "button.new", role: "button", label: "Export CSV", testId: "export-btn" }],
    { expectedOrigin: "https://app.example", currentOrigin: "https://app.example", expectedFrame: "main", currentFrame: "child" },
  );
  assert.equal(badFrame.recovered, false);
  assert.equal(badFrame.reason, "frame_mismatch");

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

test("runSavedFlow replay requires typed stage='pre_dispatch' ActionError and never retries prose or post-dispatch errors (#26)", async () => {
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

    const provider = async () => ({
      origin: "https://app.example",
      candidates: [{ selector: ".new-btn", role: "button", label: "Export CSV", testId: "export-btn" }],
    });

    // 1. Exact review reproducer: error prose containing "no element found" after dispatch -> MUST run exactly once
    let proseCalls = 0;
    await assert.rejects(
      () => runSavedFlow({
        name: "export-flow",
        replayCommand: async () => {
          proseCalls++;
          throw new Error("after click: no element found for confirmation");
        },
        collectCandidates: provider,
      }),
      /failed across all tiers/,
    );
    assert.equal(proseCalls, 1, "error prose must never trigger a second invocation");

    // 2. Post-dispatch error carrying code='not_found' (or untagged ActionError) -> MUST run exactly once
    let postDispatchCalls = 0;
    await assert.rejects(
      () => runSavedFlow({
        name: "export-flow",
        replayCommand: async () => {
          postDispatchCalls++;
          throw new ActionError("not_found", "confirmation banner not found", { stage: "post_dispatch" });
        },
        collectCandidates: provider,
      }),
      /failed across all tiers/,
    );
    assert.equal(postDispatchCalls, 1, "post_dispatch not_found must never retry");

    let untaggedCalls = 0;
    await assert.rejects(
      () => runSavedFlow({
        name: "export-flow",
        replayCommand: async () => {
          untaggedCalls++;
          throw new ActionError("not_found", "generic not_found without stage");
        },
        collectCandidates: provider,
      }),
      /failed across all tiers/,
    );
    assert.equal(untaggedCalls, 1, "unknown-stage ActionError must fail closed");

    // 3. Positive control: typed ActionError(stage='pre_dispatch') recovers and dispatches exactly once
    let dispatchedEffects = 0;
    const seenArgvs = [];
    const ok = await runSavedFlow({
      name: "export-flow",
      replayCommand: async (argv) => {
        seenArgvs.push(argv);
        if (argv[1] === ".old-btn") {
          throw new ActionError("not_found", "no element matches selector: .old-btn", { stage: "pre_dispatch" });
        }
        dispatchedEffects++;
        return "ok clicked .new-btn";
      },
      collectCandidates: provider,
    });
    assert.equal(ok.tier, "replay");
    assert.equal(dispatchedEffects, 1, "exactly one side effect dispatched");
    assert.deepEqual(seenArgvs, [["click", ".old-btn"], ["click", ".new-btn"]]);
  } finally {
    if (oldHome === undefined) delete process.env.MONAD_HOME;
    else process.env.MONAD_HOME = oldHome;
  }
});
