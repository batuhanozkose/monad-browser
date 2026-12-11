import test from "node:test";
import assert from "node:assert/strict";
import { SnapshotIndex } from "../dist/snapshot-index.js";
import { Browser } from "../dist/browser.js";

test("SnapshotIndex: ingests full tree, coalesces dirty roots, patches subtree, and clears obsolete backend mappings (#19)", () => {
  const idx = new SnapshotIndex({ maxNodes: 1000, maxDirtyRoots: 4 });
  const base = [
    { nodeId: "1", backendDOMNodeId: 100, role: "RootWebArea", childIds: ["2", "3"] },
    { nodeId: "2", backendDOMNodeId: 101, parentId: "1", role: "group", childIds: ["4"] },
    { nodeId: "3", backendDOMNodeId: 102, parentId: "1", role: "button", name: "Save" },
    { nodeId: "4", backendDOMNodeId: 103, parentId: "2", role: "checkbox", name: "Agree", value: "false" },
  ];
  assert.equal(idx.ingestFull(1, base), true);
  assert.equal(idx.needsFullRebuild(1), false);
  assert.equal(idx.needsFullRebuild(2), true);

  // Coalesce child + ancestor dirty marks into single ancestor root
  idx.markDirty(103); // checkbox
  idx.markDirty("2"); // parent group
  assert.deepEqual(idx.coalescedDirtyRoots(), ["2"]);

  // Patch subtree in place with a new backendDOMNodeId on root "2"
  assert.equal(idx.patchSubtree(1, "2", [
    { nodeId: "2", backendDOMNodeId: 201, parentId: "1", role: "group", childIds: ["4"] },
    { nodeId: "4", backendDOMNodeId: 103, parentId: "2", role: "checkbox", name: "Agree", value: "true" },
  ]), true);
  assert.equal(idx.getNode("4")?.value, "true");
  assert.equal(idx.stats().dirtyCount, 0);

  // Reproducer: obsolete backendDOMNodeId (101) must NOT resolve to the replacement root; must escalate to fullDirty
  idx.markDirty(101);
  assert.equal(idx.needsFullRebuild(1), true);
  assert.equal(idx.stats().fullDirty, true);
});

test("SnapshotIndex: validates missing root, net capacity, and cycle safety (#19)", () => {
  const idx = new SnapshotIndex({ maxNodes: 3 });
  assert.equal(idx.ingestFull(1, [
    { nodeId: "a", backendDOMNodeId: 1, childIds: ["b"] },
    { nodeId: "b", backendDOMNodeId: 2, parentId: "a", childIds: ["c"] },
    { nodeId: "c", backendDOMNodeId: 3, parentId: "b" },
  ]), true);

  // Net capacity: replacing 2 nodes (b, c) with 2 new nodes keeps total at 3 <= maxNodes (3)
  assert.equal(idx.patchSubtree(1, "b", [
    { nodeId: "b", backendDOMNodeId: 20, parentId: "a", childIds: ["d"] },
    { nodeId: "d", backendDOMNodeId: 30, parentId: "b" },
  ]), true);
  assert.equal(idx.stats().nodeCount, 3);
  assert.equal(idx.getNode("c"), undefined);

  // Missing replacement root escalates to fullDirty without leaving partial corruption
  assert.equal(idx.patchSubtree(1, "b", [{ nodeId: "other", backendDOMNodeId: 99 }]), false);
  assert.equal(idx.stats().fullDirty, true);

  // Cycle-safe coalescing
  const cyc = new SnapshotIndex({ maxNodes: 10 });
  cyc.ingestFull(1, [
    { nodeId: "x", parentId: "y", childIds: ["y"] },
    { nodeId: "y", parentId: "x", childIds: ["x"] },
  ]);
  cyc.markDirty("x");
  assert.deepEqual(cyc.coalescedDirtyRoots(), ["x"]);
});

test("Browser.snapshot populates and resets per-tab SnapshotIndex across navigation in real Chrome (#19)", async () => {
  const b = new Browser({ headless: true });
  await b.start();
  try {
    await b.goto("data:text/html,<h1>First</h1><button>Click Me</button>");
    const snap1 = await b.snapshot();
    assert.ok(snap1.includes("Click Me"));
    const st1 = b.snapshotIndexStats();
    assert.equal(st1.fullDirty, false);
    assert.ok(st1.nodeCount > 0, "real Chrome AX tree indexed");
    assert.equal(st1.fullCaptures, 1);

    // Mutate button text in real Chrome, mark dirty, and exercise Accessibility.getPartialAXTree -> patchSubtree
    const btnEl = await b.resolve("button");
    await b.evaluate(`document.querySelector('button').textContent = 'Clicked!'`);
    b.markAXNodeDirty(btnEl.bid);
    const patchedCount = await b.patchDirtyAXSubtrees();
    assert.ok(patchedCount >= 1, "dirty AX subtree patched incrementally via CDP getPartialAXTree");
    assert.ok(b.snapshotIndexStats().incrementalPatches >= 1);

    // Navigate resets epoch and re-indexes cleanly
    await b.goto("data:text/html,<h1>Second</h1><input aria-label='Name' value='ok'>");
    const afterNav = b.snapshotIndexStats();
    assert.equal(afterNav.fullDirty, true, "navigation resets index");
    assert.ok(afterNav.epoch > st1.epoch);

    const snap2 = await b.snapshot();
    assert.ok(snap2.includes("Second"));
    const st2 = b.snapshotIndexStats();
    assert.equal(st2.fullDirty, false);
    assert.equal(st2.epoch, afterNav.epoch);
  } finally {
    await b.close();
  }
});
