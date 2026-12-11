import test from "node:test";
import assert from "node:assert/strict";
import { SnapshotIndex } from "../dist/snapshot-index.js";

test("SnapshotIndex: ingests full tree, coalesces dirty roots, patches subtree, and falls back on broad churn (#19)", () => {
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

  // Patch subtree in place
  assert.equal(idx.patchSubtree(1, "2", [
    { nodeId: "2", backendDOMNodeId: 101, parentId: "1", role: "group", childIds: ["4"] },
    { nodeId: "4", backendDOMNodeId: 103, parentId: "2", role: "checkbox", name: "Agree", value: "true" },
  ]), true);
  assert.equal(idx.getNode("4")?.value, "true");
  assert.equal(idx.stats().dirtyCount, 0);

  // Unknown backend node escalates to fullDirty
  idx.markDirty(9999);
  assert.equal(idx.needsFullRebuild(1), true);
});
