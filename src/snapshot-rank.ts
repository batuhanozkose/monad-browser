// Task-relevant snapshot ranking under an explicit token budget without LLM calls (#24).
// Prioritizes dialogs/errors, focus query matches, interactive controls (@refs), headings,
// and landmarks while preserving original document order and omitting markers.

export type RankSnapshotOptions = {
  focus?: string;
  budgetTokens?: number;
  priority?: "interactive" | "content";
};

export type RankedSnapshotResult = {
  text: string;
  keptLines: number;
  omittedLines: number;
  estimatedTokens: number;
};

const estimateTokens = (s: string) => Math.max(1, Math.ceil(s.length / 4));

function scoreLine(line: string, terms: string[], priority: "interactive" | "content"): { score: number; mandatory: boolean } {
  const lower = line.toLowerCase();
  // Always keep page header, dialogs, alerts, and error messages.
  if (line.startsWith("# ") || /^(dialogs?:|alert|error\b)/i.test(line.trim()) || /\b(role="alert"|alertdialog|error|failed|invalid)\b/i.test(lower)) {
    return { score: 1000, mandatory: true };
  }
  let score = 0;
  const hasRef = /@\d+\b/.test(line);
  if (hasRef) score += priority === "interactive" ? 40 : 20;
  if (/\b(heading|h[1-6]|banner|main|form|dialog|navigation)\b/i.test(lower)) score += 15;
  if (/\b(button|textbox|searchbox|combobox|checkbox|radio|link|tab|menuitem)\b/i.test(lower)) {
    score += priority === "interactive" ? 25 : 10;
  }
  for (const t of terms) {
    if (lower.includes(t)) score += 60;
  }
  return { score, mandatory: false };
}

/** Rank snapshot lines under an explicit token budget while preserving document order and refs. */
export function rankSnapshotLines(text: string, opts: RankSnapshotOptions = {}): RankedSnapshotResult {
  const lines = text.split("\n");
  const budget = Math.max(32, Math.floor(opts.budgetTokens ?? 800));
  const priority = opts.priority ?? "interactive";
  const terms = (opts.focus ?? "")
    .toLowerCase()
    .split(/[^a-z0-9_$-]+/)
    .filter((t) => t.length >= 2);

  const scored = lines.map((line, idx) => {
    const { score, mandatory } = scoreLine(line, terms, priority);
    return { idx, line, score, mandatory, tokens: estimateTokens(line) };
  });

  const keep = new Set<number>();
  let used = 0;

  // 1. Mandatory lines (headers, dialogs, errors) always included first.
  for (const item of scored) {
    if (item.mandatory) {
      keep.add(item.idx);
      used += item.tokens;
    }
  }

  // 2. Greedy selection by descending score, then original order.
  const candidates = scored
    .filter((x) => !x.mandatory)
    .sort((a, b) => (b.score - a.score) || (a.idx - b.idx));

  for (const item of candidates) {
    if (used + item.tokens > budget) continue;
    keep.add(item.idx);
    used += item.tokens;
  }

  // 3. Reconstruct in original document order with omission markers.
  const out: string[] = [];
  let omittedRun = 0;
  let totalOmitted = 0;
  for (let i = 0; i < lines.length; i++) {
    if (keep.has(i)) {
      if (omittedRun > 0) {
        out.push(`  … (${omittedRun} lines omitted)`);
        omittedRun = 0;
      }
      out.push(lines[i]);
    } else {
      omittedRun++;
      totalOmitted++;
    }
  }
  if (omittedRun > 0) out.push(`  … (${omittedRun} lines omitted)`);

  const finalText = out.join("\n");
  return {
    text: finalText,
    keptLines: keep.size,
    omittedLines: totalOmitted,
    estimatedTokens: estimateTokens(finalText),
  };
}
