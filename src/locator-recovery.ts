// Conservative UI locator recovery for Saved Flows using non-sensitive fingerprints (#26).
// Fails closed on origin/frame mismatch, destructive fingerprints OR candidates (multi-language),
// conflicting action labels, and ambiguous scores.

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

// Multi-language destructive / irreversible action keywords (EN, TR, DE, FR, ES).
const DESTRUCTIVE_RE = /(?:^|[\s_-])(delete|remove|destroy|erase|purge|wipe|pay|purchase|checkout|charge|transfer|wire|submit\s+order|confirm\s+payment|sil|kaldır|kaldir|öde|ode|satın\s*al|satin\s*al|iptal\s*et|hesabı\s*kapat|löschen|loeschen|bezahlen|supprimer|payer|eliminar|pagar)(?:$|[\s_-])/i;

export function isDestructiveFingerprint(fp: LocatorFingerprint): boolean {
  const text = `${fp.label ?? ""} ${fp.testId ?? ""} ${fp.id ?? ""} ${fp.name ?? ""}`;
  return DESTRUCTIVE_RE.test(text);
}

const normLabel = (s?: string) => (s ?? "").trim().toLocaleLowerCase().replace(/\s+/g, " ");

function hasConflictingLabel(fp: LocatorFingerprint, c: LocatorCandidate): boolean {
  const a = normLabel(fp.label);
  const b = normLabel(c.label);
  if (!a || !b) return false;
  if (a === b) return false;
  // Allow minor containment only if neither is empty and one starts with the other (e.g., "Export" vs "Export CSV")
  if (a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a))) return false;
  return true;
}

function scoreCandidate(fp: LocatorFingerprint, c: LocatorCandidate): number {
  if (hasConflictingLabel(fp, c)) return -1;
  if (fp.role && c.role && fp.role.toLowerCase() !== c.role.toLowerCase()) return -1;
  let score = 0;
  if (fp.testId && c.testId && fp.testId === c.testId) score += 100;
  if (fp.id && c.id && fp.id === c.id) score += 80;
  if (fp.name && c.name && fp.name === c.name) score += 50;
  if (fp.role && c.role && fp.role.toLowerCase() === c.role.toLowerCase()) score += 30;
  if (fp.label && c.label && normLabel(fp.label) === normLabel(c.label)) score += 45;
  if (fp.landmark && c.landmark && fp.landmark.toLowerCase() === c.landmark.toLowerCase()) score += 15;
  if (fp.tag && c.tag && fp.tag.toLowerCase() === c.tag.toLowerCase()) score += 10;
  return score;
}

/** Conservatively recover a saved UI locator from candidate elements on the current page. */
export function recoverLocator(
  fingerprint: LocatorFingerprint,
  candidates: LocatorCandidate[],
  opts: {
    expectedOrigin: string;
    currentOrigin: string;
    expectedFrame?: string;
    currentFrame?: string;
    allowDestructive?: boolean;
    minConfidence?: number;
  },
): RecoveryResult {
  if (!opts.expectedOrigin || !opts.currentOrigin || opts.expectedOrigin !== opts.currentOrigin) {
    return { recovered: false, confidence: 0, reason: "origin_mismatch" };
  }
  if (opts.expectedFrame !== undefined && opts.expectedFrame !== opts.currentFrame) {
    return { recovered: false, confidence: 0, reason: "frame_mismatch" };
  }
  if (!opts.allowDestructive && isDestructiveFingerprint(fingerprint)) {
    return { recovered: false, confidence: 0, reason: "destructive_blocked" };
  }
  const minConfidence = opts.minConfidence ?? 70;
  let sawDestructiveCandidate = false;
  let sawConflict = false;
  const ranked: { candidate: LocatorCandidate; score: number }[] = [];

  for (const candidate of candidates) {
    if (!opts.allowDestructive && isDestructiveFingerprint(candidate)) {
      sawDestructiveCandidate = true;
      continue;
    }
    const score = scoreCandidate(fingerprint, candidate);
    if (score < 0) {
      sawConflict = true;
      continue;
    }
    if (score >= minConfidence) ranked.push({ candidate, score });
  }

  ranked.sort((a, b) => b.score - a.score);

  if (!ranked.length) {
    if (sawDestructiveCandidate) return { recovered: false, confidence: 0, reason: "destructive_candidate_blocked" };
    if (sawConflict) return { recovered: false, confidence: 0, reason: "conflicting_semantics" };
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
