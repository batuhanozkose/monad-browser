// Bounded agent-level flight recorder correlating command IDs, snapshot revisions,
// console/locator errors, and network timings with pre-persistence redaction (#28).

export type FlightEventKind = "action" | "snapshot" | "locator-error" | "console-error" | "network";

export type FlightEvent = {
  seq: number;
  at: number;
  commandId: string;
  revision?: number;
  kind: FlightEventKind;
  summary: string;
  url?: string;
  ms?: number;
  ok?: boolean;
};

const SENSITIVE_PARAM_RE = /^(token|access_token|auth|api_?key|key|secret|password|passwd|session|sid|sig|signature|code|cookie|jwt)$/i;
const SENSITIVE_TEXT_RE = /(authorization|cookie|set-cookie|x-api-key|token|password|secret|api[_-]?key)\s*[:=]\s*(?:bearer\s+|basic\s+)?\S+/gi;

/** Strip sensitive query parameter values before persistence. */
export function redactFlightUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    for (const key of Array.from(u.searchParams.keys())) {
      if (SENSITIVE_PARAM_RE.test(key)) u.searchParams.set(key, "[redacted]");
    }
    if (u.password) u.password = "[redacted]";
    return u.toString();
  } catch {
    return redactFlightText(rawUrl);
  }
}

/** Redact credential-like patterns from free-form summaries and error strings. */
export function redactFlightText(text: string): string {
  return text.replace(SENSITIVE_TEXT_RE, "$1: [redacted]");
}

export class FlightRecorder {
  private readonly maxEntries: number;
  private readonly buf: FlightEvent[] = [];
  private seq = 0;

  constructor(opts: { maxEntries?: number } = {}) {
    this.maxEntries = Math.max(10, Math.floor(opts.maxEntries ?? 200));
  }

  record(input: Omit<FlightEvent, "seq" | "at"> & { at?: number }): FlightEvent {
    const ev: FlightEvent = {
      seq: ++this.seq,
      at: input.at ?? Date.now(),
      commandId: input.commandId,
      revision: input.revision,
      kind: input.kind,
      summary: redactFlightText(input.summary).slice(0, 512),
      ...(input.url ? { url: redactFlightUrl(input.url) } : {}),
      ...(input.ms !== undefined ? { ms: input.ms } : {}),
      ...(input.ok !== undefined ? { ok: input.ok } : {}),
    };
    this.buf.push(ev);
    if (this.buf.length > this.maxEntries) this.buf.shift();
    return ev;
  }

  entries(): FlightEvent[] {
    return this.buf.slice();
  }

  byCommand(commandId: string): FlightEvent[] {
    return this.buf.filter((e) => e.commandId === commandId);
  }

  exportJsonl(): string {
    return this.buf.map((e) => JSON.stringify(e)).join("\n") + (this.buf.length ? "\n" : "");
  }

  clear(): void {
    this.buf.length = 0;
  }
}
