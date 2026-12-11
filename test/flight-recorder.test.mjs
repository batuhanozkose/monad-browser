import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FlightRecorder } from "../dist/flight-recorder.js";
import { Browser } from "../dist/browser.js";

test("FlightRecorder: strips fragments/multi-cookie canaries, bounds bytes, and prevents external mutation (#28)", () => {
  const rec = new FlightRecorder({ maxEntries: 10, maxBytes: 2048 });
  const canary1 = "CANARY_COOKIE_VAL";
  const canary2 = "CANARY_FRAG_TOKEN";

  // Exact reproducer from review
  const returned = rec.record({
    commandId: "id",
    kind: "action",
    summary: `Cookie: a=X; session=${canary1}`,
    url: `https://example.org/cb?page=2&token=${canary1}#access_token=${canary2}`,
  });

  // Mutating returned object must NOT affect retained buffer
  returned.summary = "TAMPERED";
  const entries = rec.entries();
  entries[0].summary = "TAMPERED_2";

  const out = rec.exportJsonl();
  assert.ok(!out.includes(canary1), "multi-cookie & query canary must be redacted");
  assert.ok(!out.includes(canary2), "URL fragment canary must be stripped");
  assert.ok(!out.includes("TAMPERED"), "buffer must be immune to external mutation");
  assert.ok(out.includes("page=2"), "non-sensitive query param preserved");

  // Byte cap enforced
  for (let i = 0; i < 30; i++) {
    rec.record({ commandId: `cmd-${i}`, kind: "snapshot", summary: "x".repeat(200), revision: i });
  }
  assert.ok(rec.byteSize() <= 2048, `expected <= 2048 bytes, got ${rec.byteSize()}`);
});

test("Browser traceStart/snapshot/traceStop records correlated flight events in real Chrome (#28)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mb-flight-"));
  const tracePath = join(dir, "trace.json");
  const b = new Browser({ headless: true });
  await b.start();
  try {
    await b.goto("data:text/html,<h1>Flight</h1><button>Ok</button>");
    await b.traceStart();
    await b.snapshot();
    await b.traceStop(tracePath);
    assert.ok(existsSync(tracePath));
    const events = b.flightEvents();
    assert.ok(events.some((e) => e.commandId === "trace-start"));
    assert.ok(events.some((e) => e.kind === "snapshot" && e.revision === 1));
    assert.ok(events.some((e) => e.commandId === "trace-stop"));
  } finally {
    await b.close();
  }
});
