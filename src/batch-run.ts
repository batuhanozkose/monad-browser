// Revision-guarded action batches with step timings, in-flight deadline/abort enforcement,
// and one final observation (#25). Never retries side effects; distinguishes completed vs unknown outcomes.

export type GuardedStep = {
  label: string;
  run: () => Promise<unknown>;
};

export type GuardedStepResult = {
  index: number;
  label: string;
  ok: boolean;
  /** "completed" | "failed" | "unknown" (timed out / aborted while in-flight; side effect state uncertain). */
  status: "completed" | "failed" | "unknown";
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

class DeadlineError extends Error {
  constructor(public readonly reason: "timeout" | "aborted") {
    super(reason === "timeout" ? "batch deadline exceeded" : "batch aborted");
  }
}

async function raceWithGuard<T>(
  work: Promise<T>,
  deadline: number | undefined,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (signal?.aborted) throw new DeadlineError("aborted");
  const remaining = deadline !== undefined ? deadline - performance.now() : undefined;
  if (remaining !== undefined && remaining <= 0) throw new DeadlineError("timeout");
  if (remaining === undefined && !signal) return work;

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(new DeadlineError("aborted"));
    };
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    if (remaining !== undefined) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new DeadlineError("timeout"));
      }, Math.max(0, remaining));
      if (typeof timer.unref === "function") timer.unref();
    }
    work.then(
      (v) => { if (!settled) { settled = true; cleanup(); resolve(v); } },
      (e) => { if (!settled) { settled = true; cleanup(); reject(e); } },
    );
  });
}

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
    if (deadline !== undefined && performance.now() >= deadline) {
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
      const value = await raceWithGuard(step.run(), deadline, opts.signal);
      results.push({ index: i, label: step.label, ok: true, status: "completed", ms: performance.now() - st, value });
    } catch (e: any) {
      if (e instanceof DeadlineError) {
        // Step was in-flight when deadline/abort fired: mark outcome unknown so callers do not blindly retry.
        results.push({ index: i, label: step.label, ok: false, status: "unknown", ms: performance.now() - st, error: e.message });
        return {
          ok: false,
          abortedReason: e.reason,
          expectedRevision: opts.expectedRevision,
          actualRevision: opts.currentRevision(),
          steps: results,
          totalMs: performance.now() - t0,
        };
      }
      results.push({ index: i, label: step.label, ok: false, status: "failed", ms: performance.now() - st, error: e?.message ?? String(e) });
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
      const observation = await raceWithGuard(opts.finalObservation(), deadline, opts.signal);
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
