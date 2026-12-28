import test from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseFieldSpec, buildQueryExpression } from "../dist/query.js";
import { Browser } from "../dist/browser.js";

const here = dirname(fileURLToPath(import.meta.url));

test("parseFieldSpec & buildQueryExpression: rejects special/duplicate field names (#23)", () => {
  assert.deepEqual(parseFieldSpec("title=h2"), { name: "title", selector: "h2" });
  assert.deepEqual(parseFieldSpec("url=a.link@href"), { name: "url", selector: "a.link", attr: "href" });
  assert.throws(() => parseFieldSpec("badspec"), /expected name=selector/);
  assert.throws(() => parseFieldSpec("__proto__=.@name"), /forbidden field name/);
  assert.throws(() => parseFieldSpec("constructor=.@name"), /forbidden field name/);
  assert.throws(
    () => buildQueryExpression(".item", [parseFieldSpec("a=h2"), parseFieldSpec("a=h3")]),
    /duplicate field name/,
  );
});

test("Browser.query extracts structured fields in one round trip on real Chrome fixtures (#23)", async () => {
  const b = new Browser({ headless: true });
  await b.start();
  try {
    // 1. Test against test/fixtures/many.html
    const manyUrl = pathToFileURL(join(here, "fixtures", "many.html")).href;
    await b.goto(manyUrl);
    const inputs = await b.query("input", ["name=.@name"], { limit: 2 });
    assert.equal(inputs.length, 2);
    assert.equal(inputs[0].name, "f1");

    // 2. Test Unicode, missing fields, attributes, and ordering
    await b.goto("data:text/html;charset=utf-8," + encodeURIComponent(`
      <div class="product"><h2>Ürün 1</h2><span class="price">₺199</span><a href="/p/1">Go</a></div>
      <div class="product"><h2>Ürün 2</h2><a href="/p/2">Go</a></div>
    `));
    const products = await b.query(".product", ["title=h2", "price=.price", "href=a@href"], { limit: 10 });
    assert.deepEqual(products, [
      { title: "Ürün 1", price: "₺199", href: "/p/1" },
      { title: "Ürün 2", price: null, href: "/p/2" },
    ]);

    // 3. Test self alias and matching rootSelector directly (e.g. `mb query h1 --field title=h1`)
    await b.goto("data:text/html;charset=utf-8," + encodeURIComponent(`<h1>Example Domain</h1>`));
    const headings = await b.query("h1", ["title=h1", "selfText=self", "dotText=."], { limit: 5 });
    assert.deepEqual(headings, [
      { title: "Example Domain", selfText: "Example Domain", dotText: "Example Domain" },
    ]);
  } finally {
    await b.close();
  }
});
