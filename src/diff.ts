// Line diff for snapshots. Refs are stable across snapshots, so unchanged elements produce identical lines
// and only what actually changed comes back.

type Op = { t: "=" | "+" | "-"; line: string; a: number };

const DISJOINT_CHECK_MIN = 32;
const TRACE_D_LIMIT = 1024; // <= 1024 caps Myers trace payload at ~4 MB

/** Check whether two slices share zero lines. */
function isDisjoint(a: string[], aOff: number, n: number, b: string[], bOff: number, m: number): boolean {
  if (n <= m) {
    const set = new Set<string>();
    for (let i = 0; i < n; i++) set.add(a[aOff + i]);
    for (let j = 0; j < m; j++) if (set.has(b[bOff + j])) return false;
    return true;
  }
  const set = new Set<string>();
  for (let j = 0; j < m; j++) set.add(b[bOff + j]);
  for (let i = 0; i < n; i++) if (set.has(a[aOff + i])) return false;
  return true;
}

/**
 * Linear-space Myers (1986, Section 4b) divide-and-conquer exact shortest edit script.
 * Uses O(N + M) memory instead of O(D^2) trace arrays.
 */
function diffLinear(
  a: string[], aOff: number, n: number,
  b: string[], bOff: number, m: number,
  out: Op[],
  maxD?: number,
): boolean {
  // Trim common prefix and suffix on this subproblem.
  let prefix = 0;
  const minLen = Math.min(n, m);
  while (prefix < minLen && a[aOff + prefix] === b[bOff + prefix]) {
    out.push({ t: "=", line: a[aOff + prefix], a: aOff + prefix });
    prefix++;
  }
  let suffix = 0;
  while (suffix < minLen - prefix && a[aOff + n - 1 - suffix] === b[bOff + m - 1 - suffix]) {
    suffix++;
  }

  const na = aOff + prefix;
  const nb = bOff + prefix;
  const nn = n - prefix - suffix;
  const nm = m - prefix - suffix;

  if (nn === 0 && nm === 0) {
    for (let i = n - suffix; i < n; i++) out.push({ t: "=", line: a[aOff + i], a: aOff + i });
    return true;
  }
  if (nn === 0) {
    if (maxD !== undefined && nm > maxD) return false;
    for (let j = 0; j < nm; j++) out.push({ t: "+", line: b[nb + j], a: na });
    for (let i = n - suffix; i < n; i++) out.push({ t: "=", line: a[aOff + i], a: aOff + i });
    return true;
  }
  if (nm === 0) {
    if (maxD !== undefined && nn > maxD) return false;
    for (let i = 0; i < nn; i++) out.push({ t: "-", line: a[na + i], a: na + i });
    for (let i = n - suffix; i < n; i++) out.push({ t: "=", line: a[aOff + i], a: aOff + i });
    return true;
  }

  if (nn + nm >= DISJOINT_CHECK_MIN && isDisjoint(a, na, nn, b, nb, nm)) {
    if (maxD !== undefined && nn + nm > maxD) return false;
    for (let i = 0; i < nn; i++) out.push({ t: "-", line: a[na + i], a: na + i });
    for (let j = 0; j < nm; j++) out.push({ t: "+", line: b[nb + j], a: na + nn });
    for (let i = n - suffix; i < n; i++) out.push({ t: "=", line: a[aOff + i], a: aOff + i });
    return true;
  }

  // Find middle snake in O(N + M) space.
  const delta = nn - nm;
  const odd = (delta & 1) !== 0;
  const maxHalf = Math.ceil((nn + nm) / 2);
  const halfLimit = maxD !== undefined ? Math.min(maxHalf, Math.ceil(maxD / 2)) : maxHalf;
  const vSize = 2 * halfLimit + 3;
  const vOff = halfLimit + 1;
  const vf = new Int32Array(vSize);
  const vb = new Int32Array(vSize);

  let sx = 0, sy = 0, su = 0, sv = 0, dFound = -1;
  search: for (let d = 0; d <= halfLimit; d++) {
    // Forward step
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && vf[vOff + k - 1] < vf[vOff + k + 1])
        ? vf[vOff + k + 1]
        : vf[vOff + k - 1] + 1;
      let y = x - k;
      const x0 = x, y0 = y;
      while (x < nn && y < nm && a[na + x] === b[nb + y]) { x++; y++; }
      vf[vOff + k] = x;
      if (odd) {
        const bk = delta - k;
        if (bk >= -(d - 1) && bk <= d - 1 && x + vb[vOff + bk] >= nn) {
          dFound = 2 * d - 1;
          sx = x0; sy = y0; su = x; sv = y;
          break search;
        }
      }
    }
    // Reverse step
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && vb[vOff + k - 1] < vb[vOff + k + 1])
        ? vb[vOff + k + 1]
        : vb[vOff + k - 1] + 1;
      let y = x - k;
      const x0 = x, y0 = y;
      while (x < nn && y < nm && a[na + nn - 1 - x] === b[nb + nm - 1 - y]) { x++; y++; }
      vb[vOff + k] = x;
      if (!odd) {
        const fk = delta - k;
        if (fk >= -d && fk <= d && vf[vOff + fk] + x >= nn) {
          dFound = 2 * d;
          sx = nn - x; sy = nm - y; su = nn - x0; sv = nm - y0;
          break search;
        }
      }
    }
  }

  if (dFound < 0 || (maxD !== undefined && dFound > maxD)) return false;

  if (dFound > 1) {
    if (!diffLinear(a, na, sx, b, nb, sy, out)) return false;
    for (let i = sx; i < su; i++) out.push({ t: "=", line: a[na + i], a: na + i });
    if (!diffLinear(a, na + su, nn - su, b, nb + sv, nm - sv, out)) return false;
  } else {
    // dFound <= 1: at most 1 edit
    if (sx > 0) for (let i = 0; i < sx; i++) out.push({ t: "-", line: a[na + i], a: na + i });
    if (sy > 0) for (let j = 0; j < sy; j++) out.push({ t: "+", line: b[nb + j], a: na + sx });
    for (let i = sx; i < su; i++) out.push({ t: "=", line: a[na + i], a: na + i });
    if (nn > su) for (let i = su; i < nn; i++) out.push({ t: "-", line: a[na + i], a: na + i });
    if (nm > sv) for (let j = sv; j < nm; j++) out.push({ t: "+", line: b[nb + j], a: na + nn });
  }

  for (let i = n - suffix; i < n; i++) out.push({ t: "=", line: a[aOff + i], a: aOff + i });
  return true;
}

/** Myers O(ND) diff over lines, with prefix/suffix trimming, disjoint fast path, and bounded memory. */
export function diffLines(a: string[], b: string[]): Op[];
export function diffLines(a: string[], b: string[], maxD: number): Op[] | null;
export function diffLines(a: string[], b: string[], maxD?: number): Op[] | null {
  // Edit counts and the typed-array offsets derived from them must be integers.
  if (maxD !== undefined) {
    if (!(maxD >= 0)) return null;
    maxD = Math.floor(maxD);
  }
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

  if (n + m >= DISJOINT_CHECK_MIN && isDisjoint(a, prefix, n, b, prefix, m)) {
    if (maxD !== undefined && n + m > maxD) return null;
    for (let i = 0; i < n; i++) ops.push({ t: "-", line: a[prefix + i], a: prefix + i });
    for (let j = 0; j < m; j++) ops.push({ t: "+", line: b[prefix + j], a: prefix + n });
    for (let i = a.length - suffix; i < a.length; i++) ops.push({ t: "=", line: a[i], a: i });
    return ops;
  }

  const max = n + m;
  const limit = maxD !== undefined ? Math.min(max, maxD) : max;
  const traceLimit = Math.min(limit, TRACE_D_LIMIT);
  const offset = traceLimit + 1;
  const v = new Int32Array(2 * offset + 2);
  const trace: Int32Array[] = [];
  let found = false;
  outer: for (let d = 0; d <= traceLimit; d++) {
    trace.push(v.slice(offset - d, offset + d + 1));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[prefix + x] === b[prefix + y]) { x++; y++; }
      v[offset + k] = x;
      if (x >= n && y >= m) { found = true; break outer; }
    }
  }
  if (!found) {
    if (limit <= TRACE_D_LIMIT) return null;
    // Fall back to O(N + M) linear-space exact Myers so trace memory stays bounded.
    if (!diffLinear(a, prefix, n, b, prefix, m, ops, maxD)) return null;
    for (let i = a.length - suffix; i < a.length; i++) ops.push({ t: "=", line: a[i], a: i });
    return ops;
  }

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
  const start = Math.max(0, Math.min(change.startLine, prev.length));
  const end = Math.max(start, Math.min(start + change.deleteCount, prev.length));
  if (start === 0 && end === prev.length) return change.lines.slice();
  if (start === end && !change.lines.length) return prev.slice();
  return prev.slice(0, start).concat(change.lines, prev.slice(end));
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
