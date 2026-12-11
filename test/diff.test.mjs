import test from "node:test";
import assert from "node:assert/strict";
import { diffLines, renderDiff, treeChange, applyTreeChange } from "../dist/diff.js";

function reconstruct(a, ops) {
  const out = [];
  for (const op of ops) {
    if (op.t === "=") {
      assert.equal(a[op.a], op.line, `equal op offset mismatch at ${op.a}`);
      out.push(op.line);
    } else if (op.t === "-") {
      assert.equal(a[op.a], op.line, `delete op offset mismatch at ${op.a}`);
    } else if (op.t === "+") {
      out.push(op.line);
    }
  }
  return out;
}

test("diffLines: empty arrays, duplicates, shared edges, one shared line", () => {
  const cases = [
    [[], []],
    [[], ["a", "b"]],
    [["a", "b"], []],
    [["a", "a", "b", "a"], ["a", "b", "a", "a"]],
    [["h1", "x", "y", "f1"], ["h1", "z", "w", "f1"]],
    [
      Array.from({ length: 40 }, (_, i) => `a${i}`),
      [...Array.from({ length: 20 }, (_, i) => `b${i}`), "a10", ...Array.from({ length: 20 }, (_, i) => `c${i}`)],
    ],
  ];
  for (const [a, b] of cases) {
    const ops = diffLines(a, b);
    assert.deepEqual(reconstruct(a, ops), b);
  }
});

test("diffLines: disjoint fast path matches exact offsets and respects maxD ±1", () => {
  const a = ["head", ...Array.from({ length: 50 }, (_, i) => `a${i}`), "tail"];
  const b = ["head", ...Array.from({ length: 50 }, (_, i) => `b${i}`), "tail"];
  const ops = diffLines(a, b);
  assert.deepEqual(reconstruct(a, ops), b);
  const deletes = ops.filter((o) => o.t === "-");
  const inserts = ops.filter((o) => o.t === "+");
  assert.equal(deletes.length, 50);
  assert.equal(inserts.length, 50);
  assert.equal(deletes[0].a, 1);
  assert.equal(inserts[0].a, 51);

  // Exact edit distance is 100
  assert.equal(diffLines(a, b, 99), null);
  assert.ok(diffLines(a, b, 100));
  assert.ok(diffLines(a, b, 101));
});

test("diffLines: large partially overlapping churn uses linear-space exact path within bounded memory", () => {
  // 700 lines each with 1 shared line in the middle => edit distance = 1398 > TRACE_D_LIMIT (1024)
  const a = [...Array.from({ length: 350 }, (_, i) => `a${i}`), "SHARED", ...Array.from({ length: 350 }, (_, i) => `a2_${i}`)];
  const b = [...Array.from({ length: 350 }, (_, i) => `b${i}`), "SHARED", ...Array.from({ length: 350 }, (_, i) => `b2_${i}`)];

  const ops = diffLines(a, b);
  assert.deepEqual(reconstruct(a, ops), b);
  const editDist = ops.filter((o) => o.t !== "=").length;
  assert.equal(editDist, 1400);

  // Cap ±1 around exact distance
  assert.equal(diffLines(a, b, 1399), null);
  assert.ok(diffLines(a, b, 1400));
});

test("renderDiff: aborted diff is never reported as unchanged", () => {
  const a = Array.from({ length: 100 }, (_, i) => `a${i}`);
  const b = Array.from({ length: 100 }, (_, i) => `b${i}`);
  const d = renderDiff(a, b, { maxD: 10 });
  assert.equal(d.aborted, true);
  assert.ok(d.added > 0 || d.removed > 0);
});

test("applyTreeChange: stack-safe on 200k inserts, preserves immutability, handles edge cases (#13)", () => {
  const big = Array.from({ length: 200_000 }, (_, i) => `row ${i}`);
  const prevEmpty = [];
  const resBig = applyTreeChange(prevEmpty, treeChange(prevEmpty, big));
  assert.equal(resBig.length, 200_000);
  assert.equal(prevEmpty.length, 0);

  const cases = [
    [["a", "b", "c", "d"], ["a", "d"]], // middle delete
    [["h", "1", "2", "3", "t"], ["h", "x", "2", "y", "t"]], // distant edits
    [["🚀 merhaba", "日本語", "line"], ["🚀 merhaba", "🌍 dünya", "line"]], // Unicode
    [["same", "lines"], ["same", "lines"]], // unchanged
    [["only"], []], // empty target
  ];
  for (const [prev, next] of cases) {
    const snap = prev.slice();
    const change = treeChange(prev, next);
    const patched = applyTreeChange(prev, change);
    assert.deepEqual(patched, next);
    assert.deepEqual(prev, snap, "prev array must remain immutable");
  }
});
