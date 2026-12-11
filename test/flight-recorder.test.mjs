import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FlightRecorder, redactFlightUrl } from "../dist/flight-recorder.js";
import { Browser } from "../dist/browser.js";

test("FlightRecorder: strips fragments, api-key/hyphenated query canaries, multi-cookie canaries, bounds bytes, immutable (#28)", () => {
  const rec = new FlightRecorder({ maxEntries: 10, maxBytes: 2048 });
  const canary1 = "CANARY_COOKIE_VAL";
  const canary2 = "CANARY_FRAG_TOKEN";
  const canary3 = "CANARY_HYPHEN_KEY";

  // Exact reproducer from follow-up review: ?api-key=CANARY
  assert.ok(!redactFlightUrl(`https://example.org/?api-key=${canary3}`).includes(canary3), "api-key query param must be redacted");
  assert.ok(!redactFlightUrl(`https://example.org/?access-token=${canary3}`).includes(canary3), "access-token query param must be redacted");

  const returned = rec.record({
    commandId: "id",
    kind: "action",
    summary: `Cookie: a=X; session=${canary1}`,
    url: `https://example.org/cb?page=2&api-key=${canary3}&token=${canary1}#access_token=${canary2}`,
  });

  // Mutating returned object must NOT affect retained buffer
  returned.summary = "TAMPERED";
  const entries = rec.entries();
  entries[0].summary = "TAMPERED_2";

  const out = rec.exportJsonl();
  assert.ok(!out.includes(canary1));
  assert.ok(!out.includes(canary2));
  assert.ok(!out.includes(canary3));
  assert.ok(!out.includes("TAMPERED"));
  assert.ok(out.includes("page=2"));

  for (let i = 0; i < 30; i++) {
    rec.record({ commandId: `cmd-${i}`, kind: "snapshot", summary: "x".repeat(200), revision: i });
  }
  assert.ok(rec.byteSize() <= 2048);
});

test("Browser traceStart/traceStop freezes flight timeline at stop, writes agent JSONL, and isolates restarts (#28)", async () => {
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
    assert.ok(existsSync(`${tracePath}.flight.jsonl`), "agent JSONL timeline written alongside trace");

    const countAfterStop = b.flightEvents().length;
    // Reproducer: calling snapshot again after traceStop MUST NOT append to stopped timeline
    await b.snapshot();
    assert.equal(b.flightEvents().length, countAfterStop, "stopped timeline must stay frozen");

    // Restart isolates timeline cleanly
    await b.traceStart();
    assert.equal(b.flightEvents().length, 1, "restarted trace begins with fresh timeline");
    await b.traceStop(join(dir, "trace2.json"));
    const jsonl = readFileSync(`${tracePath}.flight.jsonl`, "utf8");
    assert.ok(jsonl.includes('"commandId":"trace-start"'));
    assert.ok(jsonl.includes('"commandId":"trace-stop"'));
  } finally {
    await b.close();
  }
});
