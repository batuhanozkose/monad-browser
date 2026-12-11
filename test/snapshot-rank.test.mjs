import test from "node:test";
import assert from "node:assert/strict";
import { rankSnapshotLines } from "../dist/snapshot-rank.js";

test("rankSnapshotLines: keeps errors/dialogs, prioritizes focus matches under token budget (#24)", () => {
  const lines = [
    "# Shop — https://shop.example/",
    "alert: Payment error occurred",
    ...Array.from({ length: 120 }, (_, i) => `  text "Unrelated footer item ${i} with filler words"`),
    '  button @12 "Buy Now — $49.99"',
    '  text "In Stock: 5 left"',
  ];
  const res = rankSnapshotLines(lines.join("\n"), { focus: "price stock buy", budgetTokens: 120, priority: "interactive" });
  assert.ok(res.text.includes("Payment error occurred"), "errors must never be hidden");
  assert.ok(res.text.includes("@12"), "focused interactive ref preserved");
  assert.ok(res.text.includes("In Stock: 5 left"), "focused text preserved");
  assert.ok(res.omittedLines > 80, "unrelated filler lines omitted");
  assert.ok(res.text.includes("lines omitted"));
});
