import test from "node:test";
import assert from "node:assert/strict";
import { ObserveHub, formatObserveJsonl } from "../dist/observe.js";

test("ObserveHub: emits revisioned initial/change events, deduplicates, isolates topics, and cleans up (#21)", () => {
  const hub = new ObserveHub();
  const seenA = [];
  const seenB = [];

  const subA = hub.subscribe("tab1:.price", (e) => seenA.push(e));
  const subB = hub.subscribe("tab2:.price", (e) => seenB.push(e));

  assert.equal(hub.publish("tab1:.price", "$10", { at: 100 }), true);
  assert.equal(hub.publish("tab1:.price", "$10", { at: 101 }), false, "duplicate suppressed");
  hub.recordDropped("tab1:.price", 3);
  assert.equal(hub.publish("tab1:.price", "$12", { at: 102 }), true);

  assert.equal(seenA.length, 2);
  assert.equal(seenA[0].kind, "initial");
  assert.equal(seenA[0].revision, 1);
  assert.equal(seenA[1].kind, "change");
  assert.equal(seenA[1].revision, 2);
  assert.equal(seenA[1].dropped, 3);
  assert.equal(seenB.length, 0, "no cross-session delivery");

  const frame = formatObserveJsonl(seenA[1]);
  assert.ok(frame.endsWith("\n"));
  assert.equal(JSON.parse(frame).value, "$12");

  // Late subscriber receives current revisioned initial state immediately
  const late = [];
  const subLate = hub.subscribe("tab1:.price", (e) => late.push(e));
  assert.equal(late.length, 1);
  assert.equal(late[0].revision, 2);

  subA.unsubscribe();
  subLate.unsubscribe();
  subB.unsubscribe();
  assert.equal(hub.subscriberCount(), 0);
});
