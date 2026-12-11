import test from "node:test";
import assert from "node:assert/strict";
import { FlightRecorder } from "../dist/flight-recorder.js";

test("FlightRecorder: correlates commandId/revisions, bounds ring buffer, and redacts secret canaries (#28)", () => {
  const rec = new FlightRecorder({ maxEntries: 10 });
  const canary1 = "CANARY_SECRET_TOKEN_XYZ";
  const canary2 = "CANARY_BEARER_999";

  rec.record({
    commandId: "cmd-1",
    revision: 7,
    kind: "action",
    summary: `click @12 failed: Authorization: Bearer ${canary2}`,
    url: `https://app.example/cb?token=${canary1}&page=2`,
    ms: 14,
    ok: false,
  });

  const out = rec.exportJsonl();
  assert.ok(!out.includes(canary1), "URL query secret canary must be redacted");
  assert.ok(!out.includes(canary2), "header secret canary must be redacted");
  assert.ok(out.includes("page=2"), "non-sensitive query param preserved");
  assert.equal(rec.byCommand("cmd-1").length, 1);

  for (let i = 0; i < 20; i++) {
    rec.record({ commandId: `cmd-${i}`, kind: "snapshot", summary: `rev ${i}`, revision: i });
  }
  assert.equal(rec.entries().length, 10, "ring buffer bounded to maxEntries");
});
