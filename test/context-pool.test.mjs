import test from "node:test";
import assert from "node:assert/strict";
import { ContextPool } from "../dist/context-pool.js";

test("ContextPool: opt-in prewarming, pristine checkout, idle eviction, and drain (#22)", async () => {
  let seq = 0;
  let now = 1000;
  const disposed = [];
  const pool = new ContextPool({
    maxSize: 2,
    idleMs: 5000,
    now: () => now,
    create: async () => ({ id: ++seq }),
    dispose: async (ctx) => { disposed.push(ctx.id); },
  });

  await pool.warm();
  assert.equal(pool.stats().ready, 2);

  const c1 = await pool.checkout();
  assert.equal(c1.id, 1);
  assert.equal(pool.stats().hits, 1);

  // Advance clock past idleMs -> remaining ready contexts evicted
  now += 6000;
  const ev = await pool.evictExpired();
  assert.ok(ev >= 1);
  assert.ok(disposed.length >= 1);

  await pool.drain();
  assert.equal(pool.stats().ready, 0);
});
