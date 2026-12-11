// Bounded agent-level flight recorder correlating command IDs, snapshot revisions,
// console/locator errors, and network timings with strict pre-persistence redaction (#28).
// Strips URL fragments/credentials, redacts full multi-cookie/auth headers, bounds total bytes,
// and returns immutable copies so callers cannot mutate retained entries.

import { redactDiagnosticText } from "./profiler.js";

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

const SENSITIVE_PARAM_RE = /^(token|access[-_]?token|refresh[-_]?token|id[-_]?token|auth([-_]?token)?|x[-_]?api[-_]?key|api[-_]?key|key|secret|password|passwd|session([-_]?id)?|sid|sig|signature|code|cookie|jwt)$/i;

/** Strip URL fragments, credentials, and sensitive query parameter values before persistence. */
export function redactFlightUrl(rawUrl: string, maxLen = 512): string {
  try {
    const u = new URL(rawUrl);
    // Always strip URL fragment (#access_token=..., #id_token=..., etc.)
    u.hash = "";
    if (u.username) u.username = "[redacted]";
    if (u.password) u.password = "[redacted]";
    for (const key of Array.from(u.searchParams.keys())) {
      if (SENSITIVE_PARAM_RE.test(key)) u.searchParams.set(key, "[redacted]");
    }
    return u.toString().slice(0, maxLen);
  } catch {
    const noHash = rawUrl.split("#")[0];
    return redactFlightText(noHash).slice(0, maxLen);
  }
}

/** Redact full Cookie/Set-Cookie/Authorization header lines and key=value/JSON credentials. */
export function redactFlightText(text: string): string {
  return redactDiagnosticText(text);
}

export class FlightRecorder {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly buf: { ev: FlightEvent; bytes: number }[] = [];
  private totalBytes = 0;
  private seq = 0;

  constructor(opts: { maxEntries?: number; maxBytes?: number } = {}) {
    this.maxEntries = Math.max(10, Math.floor(opts.maxEntries ?? 200));
    this.maxBytes = Math.max(1024, Math.floor(opts.maxBytes ?? 256 * 1024));
  }

  record(input: Omit<FlightEvent, "seq" | "at"> & { at?: number }): FlightEvent {
    const ev: FlightEvent = {
      seq: ++this.seq,
      at: input.at ?? Date.now(),
      commandId: redactFlightText(String(input.commandId ?? "")).slice(0, 128),
      revision: input.revision,
      kind: input.kind,
      summary: redactFlightText(String(input.summary ?? "")).slice(0, 512),
      ...(input.url ? { url: redactFlightUrl(input.url, 512) } : {}),
      ...(input.ms !== undefined ? { ms: input.ms } : {}),
      ...(input.ok !== undefined ? { ok: input.ok } : {}),
    };
    const bytes = Buffer.byteLength(JSON.stringify(ev));
    this.buf.push({ ev, bytes });
    this.totalBytes += bytes;
    while (this.buf.length > this.maxEntries || (this.buf.length > 1 && this.totalBytes > this.maxBytes)) {
      const removed = this.buf.shift()!;
      this.totalBytes -= removed.bytes;
    }
    return { ...ev };
  }

  entries(): FlightEvent[] {
    return this.buf.map((x) => ({ ...x.ev }));
  }

  byCommand(commandId: string): FlightEvent[] {
    return this.buf.filter((x) => x.ev.commandId === commandId).map((x) => ({ ...x.ev }));
  }

  byteSize(): number {
    return this.totalBytes;
  }

  exportJsonl(): string {
    return this.buf.map((x) => JSON.stringify(x.ev)).join("\n") + (this.buf.length ? "\n" : "");
  }

  clear(): void {
    this.buf.length = 0;
    this.totalBytes = 0;
  }
}
