// Tests for `mb assert` (zero-install declarative browser smoke-test & JUnit CI runner).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compareCount, formatJunitXml, parseCountFlag, runAssertSpec } from "../dist/assert.js";
import { Browser } from "../dist/browser.js";

const CLI = resolve("dist/cli.js");

function runCli(args) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (status) => resolvePromise({ status, stdout, stderr }));
  });
}

test("assert helpers parse counts, evaluate comparators, and emit valid escaped JUnit XML", () => {
  assert.deepEqual(parseCountFlag(".card=3"), { selector: ".card", expected: 3 });
  assert.deepEqual(parseCountFlag(".item >= 2"), { selector: ".item", expected: ">= 2" });
  assert.equal(compareCount(3, 3).ok, true);
  assert.equal(compareCount(3, ">= 2").ok, true);
  assert.equal(compareCount(1, ">= 2").ok, false);
  assert.throws(() => parseCountFlag("bad-count"), /invalid --count/);

  const xml = formatJunitXml({
    name: 'suite & "quotes"',
    passed: false,
    totalChecks: 2,
    passedChecks: 1,
    failedChecks: 1,
    durationMs: 250,
    url: "http://127.0.0.1/",
    steps: [
      {
        index: 0, action: "assert", name: "check", passed: false, ms: 20,
        checks: [
          { name: "status == 200", passed: true, expected: "200", actual: "200" },
          { name: 'text contains "<ok>"', passed: false, expected: "<ok>", actual: "not found", message: 'missing "<ok>"' },
        ],
      },
    ],
  });
  assert.match(xml, /<testsuites tests="2" failures="1"/);
  assert.match(xml, /suite &amp; &quot;quotes&quot;/);
  assert.match(xml, /<failure message="missing &quot;&lt;ok&gt;&quot;">/);
});

test("runAssertSpec and `mb assert` CLI execute multi-step flows, inline checks, JUnit XML & screenshot-on-fail", async () => {
  const srv = createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/favicon.ico") { res.writeHead(204); res.end(); return; }
    if (u.pathname === "/shop") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html><html><head><title>Monad Shop</title></head><body>
        <h1>Monad Shop</h1>
        <ul><li class="item">Widget A</li><li class="item">Widget B</li></ul>
        <div id="secret-banner" style="display:none">Hidden</div>
        <input id="buyer" placeholder="Email" />
        <button id="buy" onclick="document.getElementById('done').textContent = 'Ordered by ' + document.getElementById('buyer').value">Order</button>
        <p id="done"></p>
      </body></html>`);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  const base = `http://127.0.0.1:${port}`;
  const dir = mkdtempSync(join(tmpdir(), "mb-assert-"));

  try {
    // 1. Multi-step declarative spec via SDK
    const browser = new Browser({ headful: false });
    await browser.start();
    try {
      const res = await runAssertSpec(browser, {
        name: "shop-smoke",
        baseUrl: base,
        steps: [
          { open: "/shop" },
          {
            name: "initial page",
            assert: {
              status: 200,
              urlMatches: "**/shop",
              titleContains: "Monad Shop",
              visible: ["h1", "#buy"],
              hidden: "#secret-banner",
              count: { ".item": ">= 2" },
              noConsoleErrors: true,
              noFailedRequests: true,
              maxMs: 10_000,
            },
          },
          { fill: { target: "#buyer", value: "ada@example.com" } },
          { click: "#buy" },
          { wait: { text: "Ordered by ada@example.com" } },
          { name: "order confirmed", assert: { textContains: "Ordered by ada@example.com", textNotContains: "Error" } },
        ],
      });
      assert.equal(res.passed, true);
      assert.equal(res.failedChecks, 0);
      assert.ok(res.passedChecks >= 10);
    } finally {
      await browser.close();
    }

    // 2. Inline CLI passing check + JUnit XML output
    const passJunit = join(dir, "pass.xml");
    const passCli = await runCli([
      "assert", `${base}/shop`, "--status", "200", "--visible", "h1", "--count", ".item=2",
      "--text-contains", "Widget A", "--no-console-errors", "--junit", passJunit, "--json",
    ]);
    assert.equal(passCli.status, 0, passCli.stderr);
    assert.equal(JSON.parse(passCli.stdout).passed, true);
    assert.match(readFileSync(passJunit, "utf8"), /failures="0"/);

    // 3. Failing spec file triggers exit code 1 + PNG screenshot + JUnit failure
    const specFile = join(dir, "fail.mb.json");
    const failShot = join(dir, "fail.png");
    const failJunit = join(dir, "fail.xml");
    writeFileSync(specFile, JSON.stringify({
      name: "failing-smoke",
      baseUrl: base,
      steps: [
        { open: "/shop" },
        { name: "missing-text", assert: { textContains: "This Text Does Not Exist" } },
      ],
    }));
    const failCli = await runCli([
      "assert", "--spec", specFile, "--screenshot-on-fail", failShot, "--junit", failJunit, "--json",
    ]);
    assert.equal(failCli.status, 1);
    const failJson = JSON.parse(failCli.stdout);
    assert.equal(failJson.passed, false);
    assert.equal(failJson.failedChecks, 1);
    assert.ok(existsSync(failShot) && statSync(failShot).size > 100, "failure screenshot PNG must be created");
    assert.match(readFileSync(failJunit, "utf8"), /failures="1"/);
  } finally {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
  }
});
