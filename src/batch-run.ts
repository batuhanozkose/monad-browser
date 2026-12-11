// Revision-guarded action batches with step timings and one final observation (#25).
// Stops immediately on precondition mismatch, timeout, abort, or step failure;
// never retries side effects and always returns completed step receipts even if finalObservation fails.

export type GuardedStep = {
  label: string;
  run: () => Promise<unknown>;
};

export type GuardedStepResult = {
  index: number;
  label: string;
  ok: boolean;
  ms: number;
  value?: unknown;
  error?: string;
};

export type GuardedBatchResult = {
  ok: boolean;
  abortedReason?: "stale_revision" | "step_failed" | "observation_failed" | "aborted" | "timeout";
  expectedRevision?: number;
  actualRevision: number;
  steps: GuardedStepResult[];
  totalMs: number;
  observation?: string;
  observationError?: string;
};

export async function runGuardedBatch(
  steps: GuardedStep[],
  opts: {
    expectedRevision?: number;
    currentRevision: () => number;
    finalObservation?: () => Promise<string>;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<GuardedBatchResult> {
  const t0 = performance.now();
  const deadline = opts.timeoutMs !== undefined ? t0 + Math.max(1, opts.timeoutMs) : undefined;
  const actualRevision = opts.currentRevision();
  if (opts.expectedRevision !== undefined && actualRevision !== opts.expectedRevision) {
    return {
      ok: false,
      abortedReason: "stale_revision",
      expectedRevision: opts.expectedRevision,
      actualRevision,
      steps: [],
      totalMs: performance.now() - t0,
    };
  }

  const results: GuardedStepResult[] = [];
  for (let i = 0; i < steps.length; i++) {
    if (opts.signal?.aborted) {
      return {
        ok: false,
        abortedReason: "aborted",
        expectedRevision: opts.expectedRevision,
        actualRevision: opts.currentRevision(),
        steps: results,
        totalMs: performance.now() - t0,
      };
    }
    if (deadline !== undefined && performance.now() > deadline) {
      return {
        ok: false,
        abortedReason: "timeout",
        expectedRevision: opts.expectedRevision,
        actualRevision: opts.currentRevision(),
        steps: results,
        totalMs: performance.now() - t0,
      };
    }
    const step = steps[i];
    const st = performance.now();
    try {
      const value = await step.run();
      results.push({ index: i, label: step.label, ok: true, ms: performance.now() - st, value });
    } catch (e: any) {
      results.push({ index: i, label: step.label, ok: false, ms: performance.now() - st, error: e?.message ?? String(e) });
      return {
        ok: false,
        abortedReason: "step_failed",
        expectedRevision: opts.expectedRevision,
        actualRevision: opts.currentRevision(),
        steps: results,
        totalMs: performance.now() - t0,
      };
    }
  }

  if (opts.finalObservation) {
    try {
      const observation = await opts.finalObservation();
      return {
        ok: true,
        expectedRevision: opts.expectedRevision,
        actualRevision: opts.currentRevision(),
        steps: results,
        totalMs: performance.now() - t0,
        observation,
      };
    } catch (e: any) {
      // Preserve completed step receipts so callers never blindly retry an already-submitted side effect.
      return {
        ok: false,
        abortedReason: "observation_failed",
        expectedRevision: opts.expectedRevision,
        actualRevision: opts.currentRevision(),
        steps: results,
        totalMs: performance.now() - t0,
        observationError: e?.message ?? String(e),
      };
    }
  }

  return {
    ok: true,
    expectedRevision: opts.expectedRevision,
    actualRevision: opts.currentRevision(),
    steps: results,
    totalMs: performance.now() - t0,
  };
}
