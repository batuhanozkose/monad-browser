// Conservative UI locator recovery for Saved Flows using non-sensitive fingerprints (#26).
// Enforces origin match, blocks silent healing of destructive actions, and requires an unambiguous match.

export type LocatorFingerprint = {
  role?: string;
  label?: string;
  testId?: string;
  id?: string;
  name?: string;
  landmark?: string;
  tag?: string;
};

export type LocatorCandidate = LocatorFingerprint & {
  selector: string;
};

export type RecoveryResult = {
  recovered: boolean;
  candidate?: LocatorCandidate;
  confidence: number;
  reason: string;
};

const DESTRUCTIVE_RE = /\b(delete|remove|destroy|pay|purchase|checkout|charge|transfer|wire|submit\s+order|confirm\s+payment)\b/i;

export function isDestructiveFingerprint(fp: LocatorFingerprint): boolean {
  const text = `${fp.label ?? ""} ${fp.testId ?? ""} ${fp.id ?? ""} ${fp.name ?? ""}`;
  return DESTRUCTIVE_RE.test(text);
}

function scoreCandidate(fp: LocatorFingerprint, c: LocatorCandidate): number {
  let score = 0;
  if (fp.testId && c.testId && fp.testId === c.testId) score += 100;
  if (fp.id && c.id && fp.id === c.id) score += 80;
  if (fp.name && c.name && fp.name === c.name) score += 50;
  if (fp.role && c.role && fp.role.toLowerCase() === c.role.toLowerCase()) score += 30;
  if (fp.label && c.label && fp.label.trim().toLowerCase() === c.label.trim().toLowerCase()) score += 45;
  if (fp.landmark && c.landmark && fp.landmark.toLowerCase() === c.landmark.toLowerCase()) score += 15;
  if (fp.tag && c.tag && fp.tag.toLowerCase() === c.tag.toLowerCase()) score += 10;
  return score;
}

/** Conservatively recover a saved UI locator from candidate elements on the current page. */
export function recoverLocator(
  fingerprint: LocatorFingerprint,
  candidates: LocatorCandidate[],
  opts: { expectedOrigin: string; currentOrigin: string; allowDestructive?: boolean; minConfidence?: number },
): RecoveryResult {
  if (opts.expectedOrigin !== opts.currentOrigin) {
    return { recovered: false, confidence: 0, reason: "origin_mismatch" };
  }
  if (!opts.allowDestructive && isDestructiveFingerprint(fingerprint)) {
    return { recovered: false, confidence: 0, reason: "destructive_blocked" };
  }
  const minConfidence = opts.minConfidence ?? 70;
  const ranked = candidates
    .map((candidate) => ({ candidate, score: scoreCandidate(fingerprint, candidate) }))
    .filter((x) => x.score >= minConfidence)
    .sort((a, b) => b.score - a.score);

  if (!ranked.length) {
    return { recovered: false, confidence: 0, reason: "no_confident_match" };
  }
  if (ranked.length > 1 && ranked[0].score - ranked[1].score < 15) {
    return { recovered: false, confidence: ranked[0].score, reason: "ambiguous" };
  }
  return {
    recovered: true,
    candidate: ranked[0].candidate,
    confidence: ranked[0].score,
    reason: `matched_unambiguous(score=${ranked[0].score})`,
  };
}
