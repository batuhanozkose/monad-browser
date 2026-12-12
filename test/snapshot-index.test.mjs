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

    // Mutate button aria-label in real Chrome and verify incremental CDP getPartialAXTree patch
    await b.evaluate(`document.querySelector('button').setAttribute('aria-label', 'Clicked!')`);
    await new Promise((r) => setTimeout(r, 30));
    const snapPatched = await b.snapshot();
    assert.ok(snapPatched.includes("Clicked!"));
    assert.ok(b.snapshotIndexStats().incrementalPatches >= 1, "dirty AX subtree patched incrementally via CDP getPartialAXTree");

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


test("Browser.snapshot serves supported local aria-label edit via Accessibility.getPartialAXTree with ZERO getFullAXTree calls (#19)", async () => {
  const { pathToFileURL } = await import("node:url");
  const { dirname, join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const here = dirname(fileURLToPath(import.meta.url));
  const manyUrl = pathToFileURL(join(here, "fixtures", "many.html")).href;

  const b = new Browser({ headless: true });
  await b.start();
  try {
    await b.goto(manyUrl);
    const baseline = await b.snapshot();
    assert.ok(baseline.includes("Many"));

    // Instrument CDP send() to count Accessibility.*AXTree calls during the local edit
    const axCalls = [];
    const origSend = b.cdp.send.bind(b.cdp);
    b.cdp.send = (method, params, sid) => {
      if (typeof method === "string" && method.includes("AXTree")) axCalls.push(method);
      return origSend(method, params, sid);
    };

    // Exact Chrome reproduction from review (NO manual markAXNodeDirty!)
    await b.evaluate(`document.querySelector('input').setAttribute('aria-label', 'Changed')`);
    // Allow CDP DOM.attributeModified event to arrive
    await new Promise((r) => setTimeout(r, 30));

    const diffOut = await b.snapshot({ diff: true });
    assert.ok(diffOut.includes("Changed"), `expected 'Changed' in incremental diff output, got:\n${diffOut}`);
    assert.equal(axCalls.filter((m) => m === "Accessibility.getFullAXTree").length, 0, `expected ZERO getFullAXTree calls, saw: ${JSON.stringify(axCalls)}`);
    assert.ok(axCalls.includes("Accessibility.getPartialAXTree"), `expected getPartialAXTree call, saw: ${JSON.stringify(axCalls)}`);

    // Compare incrementally patched full output against forced --full oracle
    const fullCalls = [];
    axCalls.length = 0;
    const forcedFull = await b.snapshot({ full: true });
    fullCalls.push(...axCalls);
    assert.ok(forcedFull.includes("Changed"));
    assert.ok(fullCalls.includes("Accessibility.getFullAXTree"), "--full always invokes full capture oracle");

    // Child removal safely falls back to full capture (no stale data)
    axCalls.length = 0;
    await b.evaluate(`document.querySelector('input').remove()`);
    await new Promise((r) => setTimeout(r, 30));
    const afterRemove = await b.snapshot();
    assert.ok(!afterRemove.includes("Changed"), "removed input must not linger as stale data");
    assert.ok(axCalls.includes("Accessibility.getFullAXTree"), "child removal falls back safely to full capture");

    await b.evaluate(`document.body.innerHTML='<button>Old</button><input aria-label="A" value="one">'`);
    await b.snapshot();
    await b.evaluate(`document.querySelector('button').firstChild.data='New'`);
    const renamed = await b.snapshot();
    assert.match(renamed, /button "New"/);
    assert.equal(renamed, await b.snapshot({ full: true }));
    await b.snapshot();
    await b.evaluate(`document.querySelector('input').value='two';document.querySelector('input').setAttribute('aria-label','B')`);
    const changed = await b.snapshot();
    assert.match(changed, /value="two"/);
    assert.equal(changed, await b.snapshot({ full: true }));
  } finally {
    await b.close();
  }
});
