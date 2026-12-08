// Line diff for snapshots. Refs are stable across snapshots, so unchanged elements produce identical lines
// and only what actually changed comes back.

type Op = { t: "=" | "+" | "-"; line: string; a: number };

/** Myers O(ND) diff over lines, with prefix/suffix trimming and optional edit-distance cap. */
export function diffLines(a: string[], b: string[]): Op[];
export function diffLines(a: string[], b: string[], maxD: number): Op[] | null;
export function diffLines(a: string[], b: string[], maxD?: number): Op[] | null {
  const minLen = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;

  const n = a.length - prefix - suffix;
  const m = b.length - prefix - suffix;
  const ops: Op[] = [];
  for (let i = 0; i < prefix; i++) ops.push({ t: "=", line: a[i], a: i });

  if (n === 0 && m === 0) {
    for (let i = a.length - suffix; i < a.length; i++) ops.push({ t: "=", line: a[i], a: i });
    return ops;
  }
  if (n === 0) {
    if (maxD !== undefined && m > maxD) return null;
    for (let j = 0; j < m; j++) ops.push({ t: "+", line: b[prefix + j], a: prefix });
    for (let i = a.length - suffix; i < a.length; i++) ops.push({ t: "=", line: a[i], a: i });
    return ops;
  }
  if (m === 0) {
    if (maxD !== undefined && n > maxD) return null;
    for (let i = 0; i < n; i++) ops.push({ t: "-", line: a[prefix + i], a: prefix + i });
    for (let i = a.length - suffix; i < a.length; i++) ops.push({ t: "=", line: a[i], a: i });
    return ops;
  }

  const max = n + m;
  const limit = maxD !== undefined ? Math.min(max, maxD) : max;
  const offset = limit + 1;
  const v = new Int32Array(2 * offset + 2);
  const trace: Int32Array[] = [];
  let found = false;
  outer: for (let d = 0; d <= limit; d++) {
    trace.push(v.slice(offset - d, offset + d + 1));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[prefix + x] === b[prefix + y]) { x++; y++; }
      v[offset + k] = x;
      if (x >= n && y >= m) { found = true; break outer; }
    }
  }
  if (!found) return null;

  const mid: Op[] = [];
  let x = n, y = m;
  for (let d = trace.length - 1; d >= 0 && (x > 0 || y > 0); d--) {
    const vv = trace[d], k = x - y;
    const prevK = k === -d || (k !== d && vv[d + k - 1] < vv[d + k + 1]) ? k + 1 : k - 1;
    const px = vv[d + prevK], py = px - prevK;
    while (x > px && y > py) { x--; y--; mid.push({ t: "=", line: a[prefix + x], a: prefix + x }); }
    if (d === 0) break;
    if (x === px) { y--; mid.push({ t: "+", line: b[prefix + y], a: prefix + x }); }
    else { x--; mid.push({ t: "-", line: a[prefix + x], a: prefix + x }); }
  }
  while (x > 0 && y > 0) { x--; y--; mid.push({ t: "=", line: a[prefix + x], a: prefix + x }); }
  for (let i = mid.length - 1; i >= 0; i--) ops.push(mid[i]);
  for (let i = a.length - suffix; i < a.length; i++) ops.push({ t: "=", line: a[i], a: i });
  return ops;
}

const indent = (s: string) => s.length - s.trimStart().length;

/** A single contiguous replacement that turns one snapshot tree into another. */
export type TreeChange = { startLine: number; deleteCount: number; lines: string[] };

/**
 * Compute the smallest contiguous splice between two snapshots (common prefix + suffix).
 * This is the machine-applicable counterpart of `renderDiff`: cheap and exact, but it
 * covers everything between two distant changes. Callers fall back to a full snapshot
 * when the splice is not worth sending.
 */
export function treeChange(prev: string[], next: string[]): TreeChange {
  const max = Math.min(prev.length, next.length);
  let prefix = 0;
  while (prefix < max && prev[prefix] === next[prefix]) prefix++;
  let suffix = 0;
  while (suffix < max - prefix && prev[prev.length - 1 - suffix] === next[next.length - 1 - suffix]) suffix++;
  return {
    startLine: prefix,
    deleteCount: prev.length - prefix - suffix,
    lines: next.slice(prefix, next.length - suffix),
  };
}

/** Apply a `treeChange` to a previous snapshot. Returns a new array; `prev` is not mutated. */
export function applyTreeChange(prev: string[], change: TreeChange): string[] {
  const out = prev.slice();
  out.splice(change.startLine, change.deleteCount, ...change.lines);
  return out;
}

/** Glob for URLs and selectors: `*` stays inside a path segment, `**` crosses segments. */
export function globToRegExp(pattern: string): RegExp {
  let out = "^";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") { out += ".*"; i++; }
      else out += "[^/]*";
    } else if (c === "?") out += ".";
    else out += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(out + "$");
}

/** Match a URL against a glob; a pattern without wildcards also matches as a substring. */
export function matchGlob(value: string, pattern: string): boolean {
  if (!/[*?]/.test(pattern)) return value.includes(pattern);
  return globToRegExp(pattern).test(value);
}

/** Render a compact diff: changed lines with +/-, each hunk preceded by its nearest unchanged ancestor line. */
export function renderDiff(prev: string[], next: string[], opts: { maxD?: number } = {}): { text: string; added: number; removed: number; same: number; aborted?: boolean } {
  const ops = opts.maxD !== undefined ? diffLines(prev, next, opts.maxD) : diffLines(prev, next);
  if (!ops) return { text: "", added: next.length, removed: prev.length, same: 0, aborted: true };
  let added = 0, removed = 0, same = 0;
  const out: string[] = [];
  let lastShownCtx = -1;
  let inHunk = false;
  const ctxStack: { line: string; ind: number; idx: number }[] = [];
  ops.forEach((op, i) => {
    if (op.t === "=") {
      same++;
      const ind = indent(op.line);
      while (ctxStack.length && ctxStack[ctxStack.length - 1].ind >= ind) ctxStack.pop();
      ctxStack.push({ line: op.line, ind, idx: i });
      inHunk = false;
      return;
    }
    op.t === "+" ? added++ : removed++;
    if (!inHunk) {
      const ind = indent(op.line);
      const parent = [...ctxStack].reverse().find((c) => c.ind < ind);
      if (out.length) out.push("  …");
      if (parent && parent.idx !== lastShownCtx) { out.push(`  ${parent.line}`); lastShownCtx = parent.idx; }
      inHunk = true;
    }
    out.push(`${op.t} ${op.line}`);
  });
  return { text: out.join("\n"), added, removed, same };
}
