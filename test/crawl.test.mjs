// Tests for `mb map` and `mb crawl` (local zero-dep site mapper & LLM corpus crawler).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  crawlSite, extractHtmlMetadata, extractLlmsLinks, isAllowedByRobots, looksLikeSpaShell,
  mapSite, normalizeCrawlUrl, parseRobotsTxt, parseSitemapXml,
} from "../dist/crawl.js";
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

test("crawl helpers normalize URLs, parse robots.txt, XML sitemaps, llms.txt & SPA shells", () => {
  assert.equal(
    normalizeCrawlUrl("https://example.com/docs/intro/?utm_source=x&b=2&a=1#sec"),
    "https://example.com/docs/intro?a=1&b=2",
  );
  assert.equal(normalizeCrawlUrl("mailto:hi@example.com"), null);
  assert.equal(normalizeCrawlUrl("javascript:void(0)"), null);

  const robots = parseRobotsTxt(`
    User-agent: *
    Disallow: /private/
    Allow: /private/public-doc
    Sitemap: https://example.com/sitemap.xml
  `);
  assert.deepEqual(robots.sitemaps, ["https://example.com/sitemap.xml"]);
  assert.equal(isAllowedByRobots("https://example.com/docs", robots), true);
  assert.equal(isAllowedByRobots("https://example.com/private/secret", robots), false);
  assert.equal(isAllowedByRobots("https://example.com/private/public-doc", robots), true);

  const sm = parseSitemapXml(`<?xml version="1.0"?><urlset><url><loc>https://example.com/a</loc></url><url><loc>https://example.com/b?x=1&amp;y=2</loc></url></urlset>`);
  assert.deepEqual(sm.urls, ["https://example.com/a", "https://example.com/b?x=1&y=2"]);
  const smi = parseSitemapXml(`<sitemapindex><sitemap><loc>https://example.com/sm-docs.xml</loc></sitemap></sitemapindex>`);
  assert.deepEqual(smi.childSitemaps, ["https://example.com/sm-docs.xml"]);

  const llms = extractLlmsLinks("# Docs\n- [API](/docs/api)\n- [Guide](https://example.com/guide)\n", "https://example.com/llms.txt");
  assert.ok(llms.includes("https://example.com/docs/api"));
  assert.ok(llms.includes("https://example.com/guide"));

  const meta = extractHtmlMetadata(
    `<html><head><title>Hello &amp; Docs</title><link rel="canonical" href="/canonical"></head><body><a href="/next">Next</a></body></html>`,
    "https://example.com/start",
  );
  assert.equal(meta.title, "Hello & Docs");
  assert.equal(meta.canonicalUrl, "https://example.com/canonical");
  assert.deepEqual(meta.links, ["https://example.com/next"]);

  assert.equal(looksLikeSpaShell(`<html><body><div id="root"></div><script src="/app.js"></script></body></html>`, ""), true);
  assert.equal(looksLikeSpaShell(`<html><body><main><h1>Static Page</h1><p>${"word ".repeat(50)}</p></main></body></html>`, "word ".repeat(50)), false);
});

test("mapSite & crawlSite discover robots/sitemaps/llms/links, write corpus, and auto-fallback to Chrome for SPAs", async () => {
  const srv = createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/robots.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`User-agent: *\nDisallow: /secret\nSitemap: http://127.0.0.1:${port}/sitemap-index.xml\n`);
      return;
    }
    if (u.pathname === "/sitemap-index.xml") {
      res.writeHead(200, { "content-type": "application/xml" });
      res.end(`<sitemapindex><sitemap><loc>http://127.0.0.1:${port}/sitemap-docs.xml</loc></sitemap></sitemapindex>`);
      return;
    }
    if (u.pathname === "/sitemap-docs.xml") {
      res.writeHead(200, { "content-type": "application/xml" });
      res.end(`<urlset><url><loc>http://127.0.0.1:${port}/docs/guide</loc></url><url><loc>http://127.0.0.1:${port}/secret</loc></url></urlset>`);
      return;
    }
    if (u.pathname === "/llms.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`# Site\n- [Ref](/docs/ref)\n`);
      return;
    }
    if (u.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<html><head><title>Home</title></head><body><main><h1>Welcome Home</h1><p>${"Documentation overview content. ".repeat(8)}</p><a href="/docs/guide">Guide</a><a href="/docs/spa">SPA</a><a href="/secret">Secret</a><a href="/dup">Dup</a></main></body></html>`);
      return;
    }
    if (u.pathname === "/docs/guide" || u.pathname === "/dup") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<html><head><title>Guide</title><link rel="canonical" href="http://127.0.0.1:${port}/docs/guide"></head><body><main><h1>Guide</h1><p>${"Detailed guide steps for monad-browser. ".repeat(8)}</p></main></body></html>`);
      return;
    }
    if (u.pathname === "/docs/ref") {
      res.writeHead(200, { "content-type": "text/markdown" });
      res.end("# API Reference\n\nDirect markdown endpoint.\n");
      return;
    }
    if (u.pathname === "/docs/spa") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<html><head><title>SPA Page</title></head><body><div id="root"></div><script>document.getElementById("root").innerHTML = "<main><h1>Rendered By Chrome SPA</h1><p>Hydrated client content verified.</p></main>";</script></body></html>`);
      return;
    }
    if (u.pathname === "/secret") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><body><h1>Secret</h1></body></html>");
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  const base = `http://127.0.0.1:${port}`;
  const outDir = mkdtempSync(join(tmpdir(), "mb-crawl-corpus-"));

  try {
    // 1. mapSite combines robots sitemap index + llms.txt + links and honors Disallow
    const mapped = await mapSite(base, { depth: 2 });
    assert.ok(mapped.urls.includes(`${base}/docs/guide`));
    assert.ok(mapped.urls.includes(`${base}/docs/ref`));
    assert.ok(mapped.urls.includes(`${base}/docs/spa`));
    assert.ok(!mapped.urls.includes(`${base}/secret`), "robots.txt Disallow must exclude /secret");

    // 2. crawlSite with real Chrome fallback on /docs/spa + canonical dedup on /dup + outDir corpus
    const browser = new Browser({ headful: false });
    await browser.start();
    try {
      const crawled = await crawlSite(base, {
        maxPages: 10,
        depth: 2,
        concurrency: 2,
        render: "auto",
        outDir,
        renderHtml: async (u) => {
          const r = await browser.renderInContext({ url: u, extractMode: "html", blockResources: true });
          return { html: r.html ?? "", finalUrl: r.finalUrl, status: r.status };
        },
      });
      assert.equal(crawled.failed, 0);
      assert.ok(crawled.httpCount >= 2, "static pages must stay on zero-Chrome HTTP tier");
      assert.equal(crawled.renderCount, 1, "only /docs/spa should trigger Chrome fallback");
      const spaPage = crawled.pages.find((p) => p.url.endsWith("/docs/spa"));
      assert.ok(spaPage);
      assert.equal(spaPage.tier, "render");
      assert.match(spaPage.markdown, /Rendered By Chrome SPA/);

      // Canonical dedup: /dup shares canonical /docs/guide so only one copy is kept
      const guideCopies = crawled.pages.filter((p) => (p.canonicalUrl ?? p.finalUrl) === `${base}/docs/guide`);
      assert.equal(guideCopies.length, 1);

      // Corpus directory written cleanly with index.json + markdown files
      const index = JSON.parse(readFileSync(join(outDir, "index.json"), "utf8"));
      assert.equal(index.totalPages, crawled.totalPages);
      for (const item of index.pages) {
        assert.ok(item.file && existsSync(join(outDir, item.file)));
      }
    } finally {
      await browser.close();
    }

    // 3. CLI smoke test for `mb map --json` and `mb crawl --jsonl --render-mode never`
    const cliMapRes = await runCli(["map", base, "--include", "*/docs/*", "--json"]);
    assert.equal(cliMapRes.status, 0, cliMapRes.stderr);
    const cliMap = JSON.parse(cliMapRes.stdout);
    assert.ok(cliMap.urls.every((u) => u.includes("/docs/")));

    const cliCrawlRes = await runCli(["crawl", `${base}/docs/ref`, "--render-mode", "never", "--max-pages", "2", "--jsonl"]);
    assert.equal(cliCrawlRes.status, 0, cliCrawlRes.stderr);
    const firstPage = JSON.parse(cliCrawlRes.stdout.trim().split("\n")[0]);
    assert.equal(firstPage.tier, "http");
    assert.match(firstPage.markdown, /Direct markdown endpoint/);
  } finally {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
  }
});
