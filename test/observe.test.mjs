import test from "node:test";
import assert from "node:assert/strict";
import { ObserveHub, formatObserveJsonl } from "../dist/observe.js";
import { Browser } from "../dist/browser.js";

test("ObserveHub: prevents initial-callback leak, bounds unused topics, coalesces slow consumers (#21)", async () => {
  // 1. Reproducer: throwing initial callback must not leak a subscriber
  const h = new ObserveHub({ maxTopics: 4, maxQueueSize: 2 });
  h.publish("x", "initial");
  assert.throws(() => {
    h.subscribe("x", () => { throw new Error("initial failed"); });
  }, /initial failed/);
  assert.equal(h.subscriberCount("x"), 0, "no leaked subscriber on initial throw");

  // 2. Unused topics are evicted once maxTopics is exceeded
  for (let i = 0; i < 10; i++) h.publish(`unused-${i}`, `v${i}`);
  assert.ok(h.topicCount() <= 4, "unused topics bounded by maxTopics");

  // 3. Slow consumer backpressure coalescing with maxQueueSize=2
  const seen = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const sub = h.subscribe("live", async (ev) => {
    seen.push(ev);
    if (seen.length === 1) await gate;
  });
  h.publish("live", "v1");
  h.publish("live", "v2");
  h.publish("live", "v3");
  h.publish("live", "v4");
  release();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(seen.some((e) => (e.dropped ?? 0) > 0), "slow consumer dropped intermediate updates under backpressure");
  assert.equal(seen[seen.length - 1].value, "v4");
  const frame = formatObserveJsonl(seen[seen.length - 1]);
  assert.ok(frame.endsWith("\n"));
  sub.unsubscribe();
  assert.equal(h.subscriberCount(), 0);
});

test("Browser.observe streams event-driven MutationObserver changes immediately including transient updates in real Chrome (#21)", async () => {
  const b = new Browser({ headless: true });
  await b.start();
  try {
    await b.goto("data:text/html,<div id='status'>loading</div><script>setTimeout(()=>{const el=document.getElementById('status'); el.textContent='step1'; setTimeout(()=>{el.textContent='ready';}, 15);}, 180);</script>");
    const t0 = performance.now();
    let firstEventMs = -1;
    const streamed = [];
    const events = await b.observe({
      selector: "#status",
      count: 3,
      timeoutMs: 2000,
      onEvent: (ev) => {
        if (firstEventMs < 0) firstEventMs = performance.now() - t0;
        streamed.push(ev);
      },
    });
    assert.equal(events.length, 3);
    assert.equal(streamed.length, 3);
    assert.ok(firstEventMs < 120, `initial event must stream immediately before delayed mutation, got ${firstEventMs.toFixed(1)}ms`);
    assert.equal(events[0].kind, "initial");
    assert.equal(events[0].value, "loading");
    assert.equal(events[1].value, "step1", "transient 15ms mutation captured without polling");
    assert.equal(events[2].value, "ready");
    assert.equal(events[2].revision, 3);
  } finally {
    await b.close();
  }
});
