// Tests for `mb audit` (A11y, Security, SEO, Performance audit engine & CLI CI gate).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import {
  auditPassesGate, evaluateAuditData, formatAuditMarkdown, formatAuditText, parseAuditCategories, runPageAudit,
} from "../dist/audit.js";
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

test("evaluateAuditData scores all 4 categories, redacts secrets, and evaluates CI gates", () => {
  const report = evaluateAuditData({
    url: "https://app.example.com/dashboard?token=supersecret123#frag",
    status: 200,
    headers: {},
    cookies: [{ name: "session_id", secure: false, httpOnly: false, sameSite: "None" }],
    requests: [
      { url: "https://app.example.com/dashboard", method: "GET", status: 200, size: 12000 },
      { url: "http://cdn.example.com/old.js?api_key=leak", method: "GET", status: 500, size: 500 },
    ],
    consoleErrors: ["error: boom Authorization: Bearer topsecret"],
    axMissingNameCount: 2,
    collectedMs: 42,
    dom: {
      url: "https://app.example.com/dashboard",
      title: "",
      htmlLang: "",
      metaDescription: "",
      canonical: "",
      viewport: "width=device-width, user-scalable=no",
      ogTitle: "",
      ogDescription: "",
      h1Texts: [],
      headingLevels: [1, 4],
      domNodeCount: 2000,
      missingImgAlt: ["https://app.example.com/a.png?token=xyz"],
      unlabeledControls: ["button#ok"],
      duplicateIds: ["dup"],
      ariaHiddenFocusables: ["a#hidden-link"],
      unsafeBlankLinks: ["https://external.example.com"],
      invalidJsonLdCount: 1,
      ttfbMs: 950,
      domContentLoadedMs: 1200,
      loadMs: 3500,
      cls: 0.31,
      lcpMs: 2100,
    },
  });

  assert.ok(!report.url.includes("supersecret123"), "URL query token must be redacted");
  assert.ok(!JSON.stringify(report).includes("topsecret"), "Bearer token in console error must be redacted");
  assert.ok(report.score < 60, `expected poor score, got ${report.score}`);
  assert.equal(report.grade, "F");

  const ids = new Set(report.findings.map((f) => f.id));
  for (const expected of [
    "a11y-html-lang", "a11y-img-alt", "a11y-control-name", "a11y-duplicate-id",
    "a11y-aria-hidden-focusable", "a11y-heading-order", "a11y-viewport-zoom",
    "sec-mixed-content", "sec-insecure-cookies", "sec-tabnabbing",
    "seo-title", "seo-meta-description", "seo-h1", "seo-jsonld-invalid",
    "perf-console-errors", "perf-failed-requests", "perf-dom-size", "perf-ttfb", "perf-load", "perf-cls",
  ]) {
    assert.ok(ids.has(expected), `missing expected finding ${expected}`);
  }

  assert.equal(auditPassesGate(report, { failUnder: 80 }).ok, false);
  assert.equal(auditPassesGate(report, { failOn: "error" }).ok, false);
  assert.match(formatAuditMarkdown(report), /## monad-browser audit:/);
  assert.match(formatAuditText(report), /Grade F/);
  assert.deepEqual(parseAuditCategories("a11y,security"), ["a11y", "security"]);
  assert.throws(() => parseAuditCategories("bogus"), /unknown audit category/);
});

test("runPageAudit and `mb audit` CLI inspect live Chrome pages and enforce --fail-under exit code", async () => {
  const srv = createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/favicon.ico") { res.writeHead(204); res.end(); return; }
    if (u.pathname === "/good") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'self'; frame-ancestors 'none'",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "referrer-policy": "strict-origin-when-cross-origin",
      });
      res.end(`<!doctype html><html lang="en"><head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <meta name="description" content="Clean well-structured page for monad-browser audit testing.">
        <meta property="og:title" content="Clean Audit Page">
        <link rel="canonical" href="http://127.0.0.1:${port}/good">
        <title>Clean Audit Page Example</title>
        <script type="application/ld+json">{"@context":"https://schema.org","@type":"WebPage"}</script>
      </head><body>
        <main><h1>Clean Audit Page</h1><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="spacer"><button>Submit</button></main>
      </body></html>`);
      return;
    }
    if (u.pathname === "/bad") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head>
        <script type="application/ld+json">{bad json</script>
      </head><body>
        <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">
        <button></button>
        <div id="dup">1</div><div id="dup">2</div>
        <div aria-hidden="true"><a href="/x">Hidden Link</a></div>
        <script>console.error("audit-boom"); fetch("/fail500");</script>
      </body></html>`);
      return;
    }
    if (u.pathname === "/fail500") {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("server error");
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const browser = new Browser({ headful: false });
    await browser.start();
    try {
      const good = await runPageAudit(browser, { url: `${base}/good` });
      assert.equal(good.score, 100);
      assert.equal(good.grade, "A");
      assert.equal(good.findings.length, 0);

      const bad = await runPageAudit(browser, { url: `${base}/bad` });
      assert.ok(bad.score < 70, `bad page should score < 70, got ${bad.score}`);
      const ids = new Set(bad.findings.map((f) => f.id));
      assert.ok(ids.has("a11y-img-alt"));
      assert.ok(ids.has("a11y-duplicate-id"));
      assert.ok(ids.has("a11y-aria-hidden-focusable"));
      assert.ok(ids.has("sec-csp"));
      assert.ok(ids.has("seo-jsonld-invalid"));
      assert.ok(ids.has("perf-console-errors"));

      // Active tab audit (no URL)
      await browser.goto(`${base}/good`);
      const active = await runPageAudit(browser);
      assert.equal(active.score, 100);
    } finally {
      await browser.close();
    }

    // CLI gate passes on /good
    const passRun = await runCli(["audit", `${base}/good`, "--fail-under", "95", "--json"]);
    assert.equal(passRun.status, 0, passRun.stderr);
    const passJson = JSON.parse(passRun.stdout);
    assert.equal(passJson.score, 100);
    assert.equal(passJson.gate.ok, true);

    // CLI gate fails on /bad with exit code 1 AND clean JSON on stdout
    const failRun = await runCli(["audit", `${base}/bad`, "--fail-under", "85", "--json"]);
    assert.equal(failRun.status, 1);
    const failJson = JSON.parse(failRun.stdout);
    assert.equal(failJson.gate.ok, false);
    assert.ok(failJson.findings.length >= 5);
  } finally {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
  }
});
