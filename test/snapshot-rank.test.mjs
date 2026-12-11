import test from "node:test";
import assert from "node:assert/strict";
import { rankSnapshotLines } from "../dist/snapshot-rank.js";
import { Browser } from "../dist/browser.js";

test("rankSnapshotLines: strictly enforces budget including markers and supports Unicode focus terms (#24)", () => {
  // Reproducer from review: 30 lines, budgetTokens=32, no mandatory lines -> must stay <= 32
  const text = Array.from({ length: 30 }, (_, i) => (i % 2 ? `button @${i}` : "lorem ipsum ".repeat(20))).join("\n");
  const r = rankSnapshotLines(text, { budgetTokens: 32 });
  assert.equal(r.mandatoryOverflow, false);
  assert.ok(r.estimatedTokens <= 32, `expected <= 32 tokens, got ${r.estimatedTokens}`);

  // Turkish Unicode focus terms ("ürün", "ödeme") must not be fragmented
  const trLines = [
    "# Mağaza — https://shop.example/",
    "alert: Ödeme hatası oluştu",
    ...Array.from({ length: 80 }, (_, i) => `  text "İlgisiz alt bilgi satırı ${i} dolgu metni"`),
    '  button @12 "Ürün Sepete Ekle — ₺499"',
    '  button @13 "Ödeme Yap"',
  ];
  const rTr = rankSnapshotLines(trLines.join("\n"), { focus: "ürün ödeme", budgetTokens: 90, priority: "interactive" });
  assert.ok(rTr.text.includes("Ödeme hatası oluştu"), "errors must never be hidden");
  assert.ok(rTr.text.includes("@12"), "Turkish focus matched @12");
  assert.ok(rTr.text.includes("@13"), "Turkish focus matched @13");
  assert.ok(rTr.estimatedTokens <= 90, `expected <= 90 tokens, got ${rTr.estimatedTokens}`);
});

test("Browser.snapshot with focus and budget ranks live Chrome snapshot (#24)", async () => {
  const { createServer } = await import("node:http");
  const filler = Array.from({ length: 60 }, (_, i) => `<p>Filler paragraph ${i} with lots of unrelated navigation text.</p>`).join("");
  const srv = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<title>Mağaza</title><h1>Mağaza</h1>${filler}<button>Ödeme Yap</button>`);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  const b = new Browser({ headless: true });
  await b.start();
  try {
    await b.goto(`http://127.0.0.1:${port}/`);
    const ranked = await b.snapshot({ focus: "ödeme", budget: 80, priority: "interactive" });
    assert.ok(ranked.includes("Ödeme Yap"), "focused button kept in ranked Chrome snapshot");
    assert.ok(ranked.includes("omitted"), "filler paragraphs omitted");

    // Reproducer from follow-up review: --budget 32 --json MUST apply ranking to JSON .tree too
    const rankedJson = JSON.parse(await b.snapshot({ budget: 32, json: true }));
    assert.equal(rankedJson.kind, "full");
    assert.ok(Math.ceil(rankedJson.tree.length / 4) <= 32, `JSON .tree exceeded 32-token budget: ${rankedJson.tree.length} chars`);
  } finally {
    await b.close();
    await new Promise((r) => srv.close(r));
  }
});
