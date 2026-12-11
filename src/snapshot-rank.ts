// Task-relevant snapshot ranking under an explicit token budget without LLM calls (#24).
// Prioritizes dialogs/errors, Unicode focus query matches, interactive controls (@refs), headings,
// and landmarks while strictly honoring the token budget (including omission markers and separators).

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
  mandatoryOverflow: boolean;
};

const estimateTokens = (s: string) => (s.length === 0 ? 0 : Math.ceil(s.length / 4));

function scoreLine(line: string, terms: string[], priority: "interactive" | "content"): { score: number; mandatory: boolean } {
  const lower = line.toLocaleLowerCase();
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

function buildOutput(lines: string[], keep: Set<number>): { text: string; omitted: number } {
  const out: string[] = [];
  let omittedRun = 0;
  let totalOmitted = 0;
  for (let i = 0; i < lines.length; i++) {
    if (keep.has(i)) {
      if (omittedRun > 0) {
        out.push(`  … (${omittedRun} omitted)`);
        omittedRun = 0;
      }
      out.push(lines[i]);
    } else {
      omittedRun++;
      totalOmitted++;
    }
  }
  if (omittedRun > 0) out.push(`  … (${omittedRun} omitted)`);
  return { text: out.join("\n"), omitted: totalOmitted };
}

/** Rank snapshot lines under an explicit token budget while preserving document order and refs. */
export function rankSnapshotLines(text: string, opts: RankSnapshotOptions = {}): RankedSnapshotResult {
  const lines = text.split("\n");
  const budget = Math.max(16, Math.floor(opts.budgetTokens ?? 800));
  const priority = opts.priority ?? "interactive";
  // Unicode-aware tokenization so non-ASCII terms (e.g. Turkish "ürün", "ödeme") stay intact.
  const terms = (opts.focus ?? "")
    .toLocaleLowerCase()
    .split(/[^\p{L}\p{N}_$-]+/u)
    .filter((t) => t.length >= 2);

  const scored = lines.map((line, idx) => {
    const { score, mandatory } = scoreLine(line, terms, priority);
    return { idx, line, score, mandatory, tokens: estimateTokens(line + "\n") };
  });

  const keep = new Set<number>();
  const pickedOptional: number[] = [];

  // 1. Mandatory lines (headers, dialogs, errors) always included first.
  for (const item of scored) {
    if (item.mandatory) keep.add(item.idx);
  }
  const mandatoryBuilt = buildOutput(lines, keep);
  const mandatoryOverflow = estimateTokens(mandatoryBuilt.text) > budget;

  // 2. Greedy O(N) selection using running character budget, then exact marker-aware trim.
  const budgetChars = budget * 4;
  if (!mandatoryOverflow) {
    const candidates = scored
      .filter((x) => !x.mandatory)
      .sort((a, b) => (b.score - a.score) || (a.idx - b.idx));

    let usedChars = mandatoryBuilt.text.length;
    for (const item of candidates) {
      const addChars = item.line.length + 1;
      if (usedChars + addChars > budgetChars) continue;
      keep.add(item.idx);
      pickedOptional.push(item.idx);
      usedChars += addChars;
    }
  }

  // 3. Final output guaranteed <= budget (accounting for exact omission markers) whenever !mandatoryOverflow.
  let built = buildOutput(lines, keep);
  while (!mandatoryOverflow && estimateTokens(built.text) > budget && pickedOptional.length > 0) {
    keep.delete(pickedOptional.pop()!);
    built = buildOutput(lines, keep);
  }

  return {
    text: built.text,
    keptLines: keep.size,
    omittedLines: built.omitted,
    estimatedTokens: estimateTokens(built.text),
    mandatoryOverflow,
  };
}
