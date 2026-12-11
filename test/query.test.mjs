import test from "node:test";
import assert from "node:assert/strict";
import { parseFieldSpec, buildQueryExpression } from "../dist/query.js";

test("parseFieldSpec & buildQueryExpression: validates specs and generates data-driven single-trip script (#23)", () => {
  assert.deepEqual(parseFieldSpec("title=h2"), { name: "title", selector: "h2" });
  assert.deepEqual(parseFieldSpec("url=a.link@href"), { name: "url", selector: "a.link", attr: "href" });
  assert.throws(() => parseFieldSpec("badspec"), /expected name=selector/);
  assert.throws(() => parseFieldSpec("=h2"), /expected name=selector/);

  const expr = buildQueryExpression(".product", [
    parseFieldSpec("title=h2"),
    parseFieldSpec("price=.price"),
    parseFieldSpec("url=a@href"),
  ], { limit: 100 });
  assert.ok(expr.includes('".product"'));
  assert.ok(expr.includes('"limit":100'));
});
