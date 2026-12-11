// Correctness-gated kernel benchmark suite (#29): >=30 measured samples after warmup,
// tracks peak heap/RSS across samples, validates fidelity & token budgets before scoring,
// and reports p50/p95/p99 latency.
import assert from "node:assert/strict";
import { diffLines, treeChange, applyTreeChange } from "../dist/diff.js";
import { rankSnapshotLines } from "../dist/snapshot-rank.js";

const SAMPLES = 30;
const WARMUP = 5;

function percentile(sorted, p) {
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function measure(name, fn, gateP50Ms) {
  for (let i = 0; i < WARMUP; i++) fn();
  const times = [];
  let peakHeap = 0;
  let peakRss = 0;
  for (let i = 0; i < SAMPLES; i++) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
    const mem = process.memoryUsage();
    if (mem.heapUsed > peakHeap) peakHeap = mem.heapUsed;
    if (mem.rss > peakRss) peakRss = mem.rss;
  }
  times.sort((a, b) => a - b);
  const p50 = percentile(times, 50);
  const p95 = percentile(times, 95);
  const p99 = percentile(times, 99);
  console.log(JSON.stringify({
    name, samples: SAMPLES,
    p50Ms: Number(p50.toFixed(3)),
    p95Ms: Number(p95.toFixed(3)),
    p99Ms: Number(p99.toFixed(3)),
    peakHeapMB: Number((peakHeap / 1048576).toFixed(1)),
    peakRssMB: Number((peakRss / 1048576).toFixed(1)),
  }));
  if (gateP50Ms !== undefined) {
    assert.ok(p50 <= gateP50Ms, `${name} p50 ${p50.toFixed(3)} ms exceeded gate ${gateP50Ms} ms`);
  }
}

const a2k = Array.from({ length: 2000 }, (_, i) => `a${i}`);
const b2k = a2k.map((x) => `b${x}`);
measure("diff_2k_disjoint", () => {
  const ops = diffLines(a2k, b2k);
  assert.equal(ops.length, 4000);
}, 5);

const snapA = Array.from({ length: 2000 }, (_, i) => `  text "Row ${i}"`);
const snapB = snapA.slice();
snapB[1000] = '  button @42 "Buy Now"';
measure("json_treeChange_2k_single_edit", () => {
  const c = treeChange(snapA, snapB);
  const patched = applyTreeChange(snapA, c);
  assert.equal(patched[1000], snapB[1000]);
  assert.equal(patched.length, snapB.length);
}, 2);

const bigText = ["# Page — https://example.com", ...snapB].join("\n");
measure("rank_snapshot_2k_budget_500", () => {
  const r = rankSnapshotLines(bigText, { focus: "buy now", budgetTokens: 500 });
  assert.ok(r.text.includes("@42"), "focused ref preserved");
  assert.equal(r.mandatoryOverflow, false);
  assert.ok(r.estimatedTokens <= 500, `budget overrun: ${r.estimatedTokens} > 500`);
}, 25);
