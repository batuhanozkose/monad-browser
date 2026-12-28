// Watch unit tests: conditions, extraction, feeds, JSON paths, diff, backoff and state.
// No Chrome and no network.
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  backoffMs, conditionHolds, deriveName, diffValues, extractJson, formatDuration, hashValue,
  inferKind, normalizeHttpUrl, normalizeRepo, parseCondition, parseDuration, parseJsonPath,
  publicOutcome, publicWatch, readWatchFile, releasesFeedUrl, shouldFire, splitCommand,
  truncateBytes, watchFile, writeWatchFile, mutateWatchFile,
  parseIdleMs, claimDueWatches, claimWatches, applyOutcome, applyOutcomes, createOutcomeBatcher, checkWatches, acquireSchedulerLease, releaseSchedulerLease, MAX_EVENT_SUMMARY_BYTES,
  addWatch, editWatch, pauseWatch, removeWatch, runExec, runWatchForeground, WATCH_LEASE_MS, ROOT_WATCH_WARNING,
  exportWatches, importWatches,
} from "../dist/watch.js";
import { parseBrowserIdleMs, runWatchCommand } from "../dist/watch-cli.js";
import {
  DEFAULT_SERVICE_HOME, DEFAULT_SERVICE_USER, LEGACY_ROOT_STATE_DIR,
  formatInstallServiceResult, formatUninstallServiceResult, installWatchService, renderSystemdUnit, uninstallWatchService, validateServiceOptions,
} from "../dist/watch-service.js";
import { doctor, doctorReport } from "../dist/doctor.js";
import { decryptJson, encryptJson, getVaultEntry, rotateVaultKey, saveAuthCredentials, vaultKeyPath } from "../dist/auth.js";
import { extractCss, extractText, parseHtml, querySelectorAll } from "../dist/watch-html.js";
import { feedValue, parseFeed } from "../dist/watch-feed.js";

test("condition parser accepts the documented syntax", () => {
  assert.deepEqual(parseCondition("changed"), { op: "changed" });
  assert.deepEqual(parseCondition(""), { op: "changed" });
  assert.deepEqual(parseCondition('contains "DOWN"'), { op: "contains", value: "DOWN" });
  assert.deepEqual(parseCondition("contains 'maintenance'"), { op: "contains", value: "maintenance" });
  assert.deepEqual(parseCondition("not-contains sold out"), { op: "not-contains", value: "sold out" });
  assert.deepEqual(parseCondition("not_contains sold out"), { op: "not-contains", value: "sold out" });
  assert.deepEqual(parseCondition("matches /out of stock/i"), { op: "matches", value: "out of stock", flags: "i" });
  assert.deepEqual(parseCondition("> 10"), { op: "gt", value: "10" });
  assert.deepEqual(parseCondition(">= 1,250.5"), { op: "gte", value: "1,250.5" });
  assert.deepEqual(parseCondition("< 5"), { op: "lt", value: "5" });
  assert.deepEqual(parseCondition("<= 5"), { op: "lte", value: "5" });
  assert.deepEqual(parseCondition("== 0"), { op: "eq", value: "0" });
  assert.deepEqual(parseCondition("!= 0"), { op: "neq", value: "0" });
  assert.deepEqual(parseCondition("== closed"), { op: "eq", value: "closed" });
  assert.throws(() => parseCondition("contains"), /needs a value/);
  assert.throws(() => parseCondition("matches /[/"), /invalid regex/);
  assert.throws(() => parseCondition("> abc"), /needs a number/);
  assert.throws(() => parseCondition("sometimes"), /invalid condition/);
});

test("conditionHolds compares text and the first number", () => {
  assert.equal(conditionHolds(parseCondition('contains "down"'), "API DOWN"), true);
  assert.equal(conditionHolds(parseCondition('not-contains "down"'), "all up"), true);
  assert.equal(conditionHolds(parseCondition("matches /^v\\d+/"), "v1.2.3"), true);
  assert.equal(conditionHolds(parseCondition("> 100"), "Price 1,250.00 USD"), true);
  assert.equal(conditionHolds(parseCondition("> 100"), "Price 99"), false);
  assert.equal(conditionHolds(parseCondition("< 50"), "45 USD"), true);
  assert.equal(conditionHolds(parseCondition("== 0"), "0 items"), true);
  assert.equal(conditionHolds(parseCondition("== closed"), "Closed"), true);
  assert.equal(conditionHolds(parseCondition("!= 0"), "1"), true);
  assert.equal(conditionHolds(parseCondition("> 10"), "no digits"), false);
});

test("shouldFire fires on the transition, not every interval", () => {
  const contains = parseCondition('contains "down"');
  assert.equal(shouldFire("page", parseCondition("changed"), true, "a", "b"), true);
  assert.equal(shouldFire("page", parseCondition("changed"), false, "a", "a"), false);
  assert.equal(shouldFire("page", contains, true, "all up", "api down"), true);
  assert.equal(shouldFire("page", contains, true, "api down", "api down now"), false);
  assert.equal(shouldFire("page", contains, true, "all up", "all up!"), false);
  assert.equal(shouldFire("page", parseCondition('not-contains "sold out"'), true, "Sold out", "In stock"), true);
  assert.equal(shouldFire("page", parseCondition("> 100"), true, "99", "1,250"), true);
  assert.equal(shouldFire("page", parseCondition("> 100"), true, "150", "160"), false);
  assert.equal(shouldFire("page", parseCondition("== 3"), true, "2", "3"), true);
  // Feeds only look at new entries, so an old matching entry does not keep firing.
  assert.equal(shouldFire("rss", parseCondition('contains "security"'), true, "Old security fix", "New security release\nOld security fix"), true);
  assert.equal(shouldFire("rss", parseCondition('contains "security"'), true, "Old security fix", "Docs update\nOld security fix"), false);
});

test("text extraction strips chrome, scripts and markdown formatting", () => {
  const html = `<html><head><title>x</title><style>.a{}</style></head><body>
    <nav><a href="/x">Nav</a></nav><main><h1>Status &amp; More</h1>
    <p>All systems <b>operational</b>.</p><ul><li>one</li><li>two</li></ul>
    <a href="/docs">Docs</a><pre><code>const x = 1;</code></pre></main>
    <footer>Footer</footer><script>var a = 1</script></body></html>`;
  const text = extractText(html, "text/html; charset=utf-8");
  assert.match(text, /^Status & More$/m);
  assert.match(text, /All systems operational\./);
  assert.match(text, /^one$/m);
  assert.match(text, /Docs/);
  assert.match(text, /const x = 1/);
  assert.doesNotMatch(text, /Nav|Footer|var a|\*\*/);
  assert.equal(extractText("  up \r\n\r\n  and   running ", "text/plain"), "up\nand running");
});

test("CSS extraction supports the selectors watchers need", () => {
  const html = `<html><body>
    <div id="status"> All systems <b>operational</b> </div>
    <ul><li class="r" data-kind="release">v1.2</li><li class="r">v1.3</li></ul>
    <div class="x"><p>One</p><p>Two</p></div>
    <a href="/docs">Docs</a><a href="/api">API</a>
  </body></html>`;
  assert.equal(extractCss(html, "#status"), "All systems operational");
  assert.equal(extractCss(html, "li.r"), "v1.2\nv1.3");
  assert.equal(extractCss(html, "ul li"), "v1.2\nv1.3");
  assert.equal(extractCss(html, "li:first-child"), "v1.2");
  assert.equal(extractCss(html, "li:last-child"), "v1.3");
  assert.equal(extractCss(html, "li:nth-child(2)"), "v1.3");
  assert.equal(extractCss(html, "div.x > p"), "One\nTwo");
  assert.equal(extractCss(html, "p + p"), "Two");
  assert.equal(extractCss(html, "li[data-kind=release]"), "v1.2");
  assert.equal(extractCss(html, 'a[href^="/api"]'), "API");
  assert.equal(extractCss(html, "h1, #status"), "All systems operational");
  assert.throws(() => extractCss(html, ".missing"), /matched nothing/);
  assert.throws(() => extractCss(html, "div[["), /invalid CSS/);
  assert.equal(querySelectorAll(parseHtml(html), "li").length, 2);
});

test("JSON paths select keys and array indexes", () => {
  const doc = JSON.stringify({ data: { items: [{ price: 12.5, name: "a" }, { price: 7 }] }, ok: true, list: [1, 2], nil: null });
  assert.equal(extractJson(doc, "data.items[0].price"), "12.5");
  assert.equal(extractJson(doc, "$.data.items[1].price"), "7");
  assert.equal(extractJson(doc, "data.items[0].name"), "a");
  assert.equal(extractJson(doc, "ok"), "true");
  assert.equal(extractJson(doc, "list"), "[1,2]");
  assert.equal(extractJson(doc, "nil"), "null");
  assert.throws(() => extractJson(doc, "data.items[5].price"), /out of range/);
  assert.throws(() => extractJson(doc, "data.missing"), /no such key/);
  assert.throws(() => extractJson(doc, "data..items"), /empty key/);
  assert.throws(() => extractJson(doc, "data.items[x]"), /non-negative integer/);
  assert.throws(() => extractJson(doc, ""), /empty/);
  assert.throws(() => extractJson("<html>", "a"), /not JSON/);
  assert.deepEqual(parseJsonPath("data.items[0].price"), [{ key: "data" }, { key: "items" }, { index: 0 }, { key: "price" }]);
});

test("RSS, Atom and RDF feeds parse into stable title — link lines", () => {
  const rss = `<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"><channel><title>Blog</title>
    <item><title>Second  post</title><link>https://b.example/2</link><guid>id-2</guid></item>
    <item><title>First post</title><link>https://b.example/1</link></item>
    </channel></rss>`;
  const entries = parseFeed(rss);
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[0], { id: "id-2", title: "Second post", link: "https://b.example/2" });
  assert.equal(entries[1].id, "https://b.example/1");
  assert.equal(feedValue(entries), "Second post — https://b.example/2\nFirst post — https://b.example/1");
  assert.equal(parseFeed(rss, 1).length, 1);

  const atom = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>R</title>
    <entry><id>tag:github.com,2008:Repository/1/v1.2.0</id><title>v1.2.0</title>
    <link rel="alternate" type="text/html" href="https://github.com/o/r/releases/tag/v1.2.0"/></entry></feed>`;
  const a = parseFeed(atom);
  assert.equal(a[0].title, "v1.2.0");
  assert.equal(a[0].link, "https://github.com/o/r/releases/tag/v1.2.0");

  const rdf = `<?xml version="1.0"?><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <item rdf:about="https://x/1"><title>One</title><link>https://x/1</link></item></rdf:RDF>`;
  assert.deepEqual(parseFeed(rdf)[0], { id: "https://x/1", title: "One", link: "https://x/1" });
  assert.throws(() => parseFeed("<html><body>x</body></html>"), /not an RSS or Atom feed/);
  assert.throws(() => parseFeed("not xml"), /not an RSS or Atom feed/);
});

test("diffValues shows single-line changes, page hunks and new feed entries", () => {
  assert.equal(diffValues("page", "up", "down"), "up → down");
  assert.equal(diffValues("page", "", "down"), "(empty) → down");
  const page = diffValues("page", "a\nb\nc", "a\nc\nd");
  assert.match(page, /^- b$/m);
  assert.match(page, /^\+ d$/m);
  assert.equal(diffValues("rss", "x — u1", "y — u2\nx — u1"), "+ y — u2");
  assert.equal(diffValues("rss", "x — u1\nz", "x — u1\nz"), "(no new entries)");
  const long = diffValues("page", "a", "a\n" + "ş".repeat(5000));
  assert.ok(Buffer.byteLength(long) <= 4096);
  assert.match(long, /truncated/);
  assert.doesNotMatch(long, /\uFFFD/);
  assert.equal(truncateBytes("ş".repeat(5000), 100).startsWith("ş"), true);
  assert.doesNotMatch(truncateBytes("ş".repeat(5000), 100), /\uFFFD/);
});

test("backoff doubles and caps at 24 hours", () => {
  assert.equal(backoffMs(60_000, 0), 60_000);
  assert.equal(backoffMs(60_000, 1), 120_000);
  assert.equal(backoffMs(60_000, 3), 480_000);
  assert.equal(backoffMs(60_000, 100), 24 * 3600_000);
  assert.equal(backoffMs(1_000, 100), 24 * 3600_000);
});

test("durations, names and repository sources normalize", () => {
  assert.equal(parseDuration("30s"), 30_000);
  assert.equal(parseDuration("5m"), 300_000);
  assert.equal(parseDuration("1h30m"), 5_400_000);
  assert.equal(parseDuration("90"), 90_000);
  assert.throws(() => parseDuration("0"), /at least 1s/);
  assert.throws(() => parseDuration("1w"), /invalid duration/);
  assert.equal(formatDuration(30_000), "30s");
  assert.equal(formatDuration(300_000), "5m");
  assert.equal(formatDuration(90_000), "1m30s");
  assert.equal(formatDuration(86_400_000), "1d");

  assert.equal(normalizeRepo("https://github.com/golang/go/releases"), "golang/go");
  assert.equal(normalizeRepo("github.com/golang/go.git"), "golang/go");
  assert.throws(() => normalizeRepo("not a repo"), /owner\/name/);
  assert.equal(releasesFeedUrl("golang/go"), "https://github.com/golang/go/releases.atom");
  assert.equal(inferKind("golang/go"), "release");
  assert.equal(inferKind("https://example.com/feed.xml"), "rss");
  assert.equal(inferKind("https://example.com/news"), "page");
  assert.equal(normalizeHttpUrl("example.com/x"), "https://example.com/x");
  assert.equal(normalizeHttpUrl("localhost:3000/x"), "http://localhost:3000/x");
  assert.throws(() => normalizeHttpUrl("ftp://example.com"), /http/);
  assert.equal(deriveName("release", "https://github.com/o/r/releases.atom", { mode: "text" }), "o-r-releases");
  assert.equal(deriveName("page", "https://example.com/status", { mode: "css", selector: "#state" }), "example-com-status-css-state");
});

test("splitCommand keeps quotes and Windows backslashes literal", () => {
  assert.deepEqual(splitCommand(`node "a b.mjs" --x`), ["node", "a b.mjs", "--x"]);
  assert.deepEqual(splitCommand(`C:\\tools\\mb.exe --flag`), ["C:\\tools\\mb.exe", "--flag"]);
  assert.deepEqual(splitCommand(`node -e "console.log(1)"`), ["node", "-e", "console.log(1)"]);
  assert.deepEqual(splitCommand(`node "a\\"b"`), ["node", 'a"b']);
  assert.throws(() => splitCommand(`node "unterminated`), /unterminated quote/);
});

test("state writes atomically, tolerates corruption and keeps MONAD_HOME", () => {
  const dir = mkdtempSync(join(tmpdir(), "mb-watch-"));
  const old = process.env.MONAD_HOME;
  process.env.MONAD_HOME = dir;
  try {
    const now = Date.now();
    const watch = {
      name: "status", kind: "page", source: "https://example.com/", extract: { mode: "text" },
      condition: { op: "changed" }, everySeconds: 300, render: false, notify: false,
      cwd: dir, enabled: true, createdAt: now, updatedAt: now, nextCheckAt: now + 300_000,
      lastValue: "up", lastHash: hashValue("up"), consecutiveErrors: 0, totalFires: 0, events: [],
    };
    writeWatchFile({ version: 1, watches: [watch] });
    assert.equal(watchFile(), join(dir, "watches.json"));
    assert.equal(readWatchFile().file.watches.length, 1);
    assert.equal(readWatchFile().file.watches[0].lastValue, "up");
    assert.equal(readdirSync(dir).filter((f) => f.endsWith(".tmp")).length, 0);
    assert.equal(publicWatch(readWatchFile().file.watches[0]).every, "5m");
    assert.equal(publicOutcome({
      name: "status", kind: "page", source: "https://example.com/", condition: { op: "changed" },
      at: now, ok: true, fired: true, changed: true, previous: "up", next: "down", diff: "up → down",
      nextCheckAt: now + 300_000, backoffMs: 0,
    }).type, "fired");

    writeFileSync(watchFile(), "{not json");
    const corrupt = readWatchFile();
    assert.equal(corrupt.file.watches.length, 0);
    assert.match(corrupt.warning, /not valid JSON/);
    assert.ok(readdirSync(dir).some((f) => f.includes(".corrupt-")));

    // Invalid entries are ignored, valid ones survive.
    writeFileSync(watchFile(), JSON.stringify({ version: 1, watches: [watch, { name: "" }] }));
    const partial = readWatchFile();
    assert.equal(partial.file.watches.length, 1);
    assert.match(partial.warning, /ignored 1 invalid/);

    // A newer version is moved aside instead of being overwritten.
    writeFileSync(watchFile(), JSON.stringify({ version: 2, watches: [] }));
    const future = readWatchFile();
    assert.equal(future.file.watches.length, 0);
    assert.match(future.warning, /unsupported shape/);
    assert.ok(readdirSync(dir).some((f) => f.includes(".corrupt-")));
  } finally {
    if (old === undefined) delete process.env.MONAD_HOME;
    else process.env.MONAD_HOME = old;
  }
});

test("state file is valid JSON with a stable version", () => {
  const dir = mkdtempSync(join(tmpdir(), "mb-watch-json-"));
  const old = process.env.MONAD_HOME;
  process.env.MONAD_HOME = dir;
  try {
    writeWatchFile({ version: 1, watches: [] });
    const parsed = JSON.parse(readFileSync(watchFile(), "utf8"));
    assert.equal(parsed.version, 1);
    assert.deepEqual(parsed.watches, []);
  } finally {
    if (old === undefined) delete process.env.MONAD_HOME;
    else process.env.MONAD_HOME = old;
  }
});

test("mutateWatchFile serializes concurrent writers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mb-watch-lock-"));
  const old = process.env.MONAD_HOME;
  process.env.MONAD_HOME = dir;
  try {
    const add = (name) => mutateWatchFile((file) => {
      file.watches.push({ name, kind: "page", source: "https://example.com/", extract: { mode: "text" }, condition: { op: "changed" }, everySeconds: 300 });
    });
    await Promise.all([add("a"), add("b"), add("c")]);
    assert.deepEqual(readWatchFile().file.watches.map((w) => w.name).sort(), ["a", "b", "c"]);
    assert.equal(readdirSync(dir).filter((f) => f.endsWith(".lock")).length, 0);
  } finally {
    if (old === undefined) delete process.env.MONAD_HOME;
    else process.env.MONAD_HOME = old;
  }
});

test("idle timeouts parse durations once (60s is one minute, not 16 hours)", () => {
  assert.equal(parseIdleMs("60s"), 60_000);
  assert.equal(parseIdleMs("15s"), 15_000);
  assert.equal(parseIdleMs("5m"), 300_000);
  assert.equal(parseIdleMs("500ms"), 500);
  assert.equal(parseIdleMs("90"), 90);
  assert.equal(parseIdleMs("90", 1000), 90_000);
  assert.equal(parseIdleMs("off"), -1);
  assert.equal(parseIdleMs("0s"), 0);
  assert.equal(parseIdleMs(undefined), 60_000);
  assert.equal(parseIdleMs("30d"), 2_147_483_647);
  assert.equal(parseBrowserIdleMs({ "browser-idle": "60s" }), 60_000);
  assert.equal(parseBrowserIdleMs({ "browser-idle": "45" }), 45_000);
  const old = process.env.MONAD_WATCH_BROWSER_IDLE_MS;
  try {
    process.env.MONAD_WATCH_BROWSER_IDLE_MS = "2m";
    assert.equal(parseBrowserIdleMs({}), 120_000);
    process.env.MONAD_WATCH_BROWSER_IDLE_MS = "1500";
    assert.equal(parseBrowserIdleMs({}), 1500);
  } finally {
    if (old === undefined) delete process.env.MONAD_WATCH_BROWSER_IDLE_MS;
    else process.env.MONAD_WATCH_BROWSER_IDLE_MS = old;
  }
});

test("idle polling does not rewrite watches.json and event summaries stay bounded", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mb-watch-idle-"));
  const old = process.env.MONAD_HOME;
  process.env.MONAD_HOME = dir;
  try {
    const now = Date.now();
    const big = "x".repeat(10_000);
    writeWatchFile({ version: 1, watches: [{
      name: "later", kind: "page", source: "https://example.com/", extract: { mode: "text" },
      condition: { op: "changed" }, everySeconds: 300, render: false, notify: false,
      cwd: dir, enabled: true, createdAt: now, updatedAt: now, nextCheckAt: now + 300_000,
      lastValue: "up", lastHash: hashValue("up"), consecutiveErrors: 0, totalFires: 0,
      events: [{ at: now, kind: "fired", summary: big }],
    }] });
    const before = statSync(watchFile());
    assert.deepEqual(await claimDueWatches(now), []);
    const after = statSync(watchFile());
    assert.equal(after.ino, before.ino);
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.ok(Buffer.byteLength(readWatchFile().file.watches[0].events[0].summary) <= MAX_EVENT_SUMMARY_BYTES);

    const claimed = await claimDueWatches(now + 301_000);
    assert.deepEqual(claimed.map((w) => w.name), ["later"]);
    assert.notEqual(statSync(watchFile()).ino, before.ino);
  } finally {
    if (old === undefined) delete process.env.MONAD_HOME;
    else process.env.MONAD_HOME = old;
  }
});

test("a foreground watch run takes the scheduler lease from the daemon", () => {
  const dir = mkdtempSync(join(tmpdir(), "mb-watch-lease-"));
  const old = process.env.MONAD_HOME;
  process.env.MONAD_HOME = dir;
  try {
    assert.equal(acquireSchedulerLease("daemon"), true);
    assert.equal(acquireSchedulerLease("fg-1", 60_000, true), true);
    assert.equal(acquireSchedulerLease("daemon"), false);
    assert.equal(acquireSchedulerLease("fg-2", 60_000, true), false);
    releaseSchedulerLease("fg-1");
    assert.equal(acquireSchedulerLease("daemon"), true);
    releaseSchedulerLease("daemon");
  } finally {
    if (old === undefined) delete process.env.MONAD_HOME;
    else process.env.MONAD_HOME = old;
  }
});

test("per-watcher blockResources: false persists and forwards to renderContext (#11)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mb-watch-block-"));
  const old = process.env.MONAD_HOME;
  process.env.MONAD_HOME = dir;
  try {
    const seen = [];
    const renderContext = async (opts) => {
      seen.push(opts.blockResources);
      return { ok: true, finalUrl: opts.url, status: 200, html: "ok", value: "ok" };
    };
    const { watch } = await addWatch({
      source: "https://example.com/app",
      name: "no-block",
      every: "5m",
      render: true,
      blockResources: false,
    }, { renderContext });
    assert.equal(watch.blockResources, false);
    assert.deepEqual(seen, [false]);
    assert.equal(readWatchFile().file.watches[0].blockResources, false);
    const updated = await editWatch("no-block", { blockResources: true });
    assert.equal(updated.blockResources, undefined);
    assert.equal(publicWatch(updated).blockResources, true);
    await mutateWatchFile(({ watches }) => Object.assign(watches[0], {
      discoveredApiUrl: "https://example.com/api", discoveredApiMethod: "GET",
      apiPromotionMatches: 2, apiValidatedAt: Date.now(), etag: "old", lastModified: "old",
    }));
    await editWatch("no-block", { every: "10m" });
    assert.equal(readWatchFile().file.watches[0].apiPromotionMatches, 2);
    await editWatch("no-block", { profile: "new" });
    const reset = readWatchFile().file.watches[0];
    assert.equal(reset.apiPromotionMatches, 0);
    for (const key of ["discoveredApiUrl", "discoveredApiMethod", "apiValidatedAt", "etag", "lastModified"]) {
      assert.equal(reset[key], undefined, key);
    }
  } finally {
    if (old === undefined) delete process.env.MONAD_HOME;
    else process.env.MONAD_HOME = old;
  }
});


test("stale outcomes are fenced across lease reclaim, delete/recreate, pause and edit (#14)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mb-watch-fence-"));
  const old = process.env.MONAD_HOME;
  process.env.MONAD_HOME = dir;
  try {
    const t0 = 1_700_000_000_000;
    const renderContext = async (opts) => ({ ok: true, finalUrl: opts.url, status: 200, html: "v1", value: "v1" });
    await addWatch({ source: "https://example.com/a", name: "w1", every: "5m", render: true }, { renderContext, now: t0 });

    // Worker A claims w1 at t1
    const t1 = t0 + 400_000;
    const [wA] = (await claimWatches(["w1"], t1)).claimed;
    assert.ok(wA.id && wA.attemptToken);

    // Lease expires; Worker B reclaims w1 at t2
    const t2 = t1 + 400_000;
    const [wB] = (await claimWatches(["w1"], t2)).claimed;
    assert.notEqual(wB.attemptToken, wA.attemptToken);

    // Worker A finishes late with stale token -> must be rejected without touching B's lease or value
    const staleA = {
      name: "w1", kind: "page", source: wA.source, condition: wA.condition, at: t2 + 100,
      ok: true, fired: true, changed: true, previous: "v1", next: "stale-A", diff: "v1 -> stale-A",
      nextCheckAt: t2 + 300_000, backoffMs: 0,
      watchId: wA.id, attemptToken: wA.attemptToken, configVersion: wA.configVersion,
    };
    assert.equal(await applyOutcome(staleA), undefined);
    const afterStale = readWatchFile().file.watches[0];
    assert.equal(afterStale.attemptToken, wB.attemptToken, "B's lease must survive stale A");
    assert.equal(afterStale.lastValue, "v1");

    // Worker B finishes -> accepted
    const okB = {
      ...staleA, next: "fresh-B", diff: "v1 -> fresh-B",
      watchId: wB.id, attemptToken: wB.attemptToken, configVersion: wB.configVersion,
    };
    assert.ok(await applyOutcome(okB));
    assert.equal(readWatchFile().file.watches[0].lastValue, "fresh-B");

    // Edit invalidates in-flight claim
    const [wC] = (await claimWatches(["w1"], t2 + 500_000)).claimed;
    await editWatch("w1", { every: "10m" });
    assert.equal(await applyOutcome({ ...okB, next: "stale-edit", watchId: wC.id, attemptToken: wC.attemptToken, configVersion: wC.configVersion }), undefined);
    assert.equal(readWatchFile().file.watches[0].lastValue, "fresh-B");

    // Pause invalidates in-flight claim
    const [wD] = (await claimWatches(["w1"], t2 + 900_000)).claimed;
    await pauseWatch("w1");
    assert.equal(await applyOutcome({ ...okB, next: "stale-pause", watchId: wD.id, attemptToken: wD.attemptToken, configVersion: wD.configVersion }), undefined);

    // Delete + recreate changes immutable watch id
    await removeWatch("w1");
    const { watch: recreated } = await addWatch({ source: "https://example.com/a", name: "w1", every: "5m", render: true }, { renderContext, now: t2 + 1_000_000 });
    assert.notEqual(recreated.id, wA.id);
    assert.equal(await applyOutcome({ ...okB, next: "stale-recreate", watchId: wA.id, attemptToken: undefined }), undefined);
    assert.equal(readWatchFile().file.watches[0].lastValue, "v1");
  } finally {
    if (old === undefined) delete process.env.MONAD_HOME;
    else process.env.MONAD_HOME = old;
  }
});


test("applyOutcomes & createOutcomeBatcher commit batches atomically without losing concurrent edits (#15)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mb-watch-batch-"));
  const old = process.env.MONAD_HOME;
  process.env.MONAD_HOME = dir;
  try {
    const now = Date.now();
    const watches = Array.from({ length: 10 }, (_, i) => ({
      id: `id-${i}`, name: `w${i}`, kind: "page", source: `https://example.com/${i}`,
      extract: { mode: "text" }, condition: { op: "changed" }, everySeconds: 300,
      render: false, notify: false, cwd: dir, enabled: true, createdAt: now, updatedAt: now,
      nextCheckAt: now, lastValue: "v0", lastHash: hashValue("v0"),
      consecutiveErrors: 0, totalFires: 0, events: [],
    }));
    writeWatchFile({ version: 1, watches });

    const batcher = createOutcomeBatcher({ maxSize: 32, flushMs: 30 });
    const pending = [];
    for (let i = 0; i < 8; i++) {
      pending.push(batcher.submit({
        name: `w${i}`, kind: "page", source: `https://example.com/${i}`, condition: { op: "changed" },
        at: now + 1000, ok: true, fired: false, changed: false, previous: "v0", next: "v0", diff: "",
        nextCheckAt: now + 301_000, backoffMs: 0, watchId: `id-${i}`,
      }));
    }
    // Concurrent edit to w9 while batch is buffered
    await editWatch("w9", { every: "15m" });
    await batcher.flush();
    const results = await Promise.all(pending);
    assert.equal(results.filter(Boolean).length, 8);
    const file = readWatchFile().file;
    assert.equal(file.watches.find((w) => w.name === "w9").everySeconds, 900, "concurrent edit preserved");
    assert.equal(file.watches.find((w) => w.name === "w0").lastCheckAt, now + 1000);
  } finally {
    if (old === undefined) delete process.env.MONAD_HOME;
    else process.env.MONAD_HOME = old;
  }
});


test("reordered feed entries do not trigger contains filters and duplicate titles with distinct GUIDs are preserved (#16)", () => {
  const prev = "Alpha — https://e.co/1\nBeta — https://e.co/2";
  const reordered = "Beta — https://e.co/2\nAlpha — https://e.co/1";
  assert.equal(shouldFire("rss", { op: "contains", value: "Alpha" }, true, prev, reordered), false);
  assert.equal(diffValues("rss", prev, reordered), "(no new entries)");

  const withNew = "Gamma — https://e.co/3\nBeta — https://e.co/2\nAlpha — https://e.co/1";
  assert.equal(shouldFire("rss", { op: "contains", value: "Gamma" }, true, prev, withNew), true);
  assert.equal(diffValues("rss", prev, withNew), "+ Gamma — https://e.co/3");

  const dupFeed = feedValue([
    { id: "guid-1", title: "Release", link: "https://e.co/r" },
    { id: "guid-2", title: "Release", link: "https://e.co/r" },
  ]);
  assert.match(dupFeed, /\[guid-1\]/);
  assert.match(dupFeed, /\[guid-2\]/);
});


test("runExec bounds shutdown, escalates SIGTERM->SIGKILL, and redacts sensitive stderr (#17)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mb-watch-exec-"));
  await assert.rejects(
    runExec(`"${process.execPath}" -e "console.error('Cookie: a=ONE; session=CANARY');process.exitCode=1"`, dir),
    err => /exec exited 1/.test(err.message) && !/CANARY|ONE/.test(err.message),
  );
  await runExec(`"${process.execPath}" -e "process.exit(0)"`, dir, 5000);
  await assert.rejects(
    runExec(`"${process.execPath}" -e "console.error('Authorization: Bearer supersecret'); process.exit(1)"`, dir, 5000),
    (err) => /\[redacted\]/.test(err.message) && !/supersecret/.test(err.message),
  );
  // Ignores SIGTERM -> must be escalated to SIGKILL within bounded time
  const t0 = Date.now();
  await assert.rejects(
    runExec(`"${process.execPath}" -e "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"`, dir, 250),
    /timed out/,
  );
  assert.ok(Date.now() - t0 < 2000, "escalation must complete within bounded grace period");
});

test("hook timeout kills a TERM-resistant descendant after its leader exits", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "mb-hook-group-"));
  writeFileSync(join(dir, "parent.cjs"), `require('node:child_process').spawn(process.execPath,['child.cjs']);`);
  writeFileSync(join(dir, "child.cjs"), `
    process.on('SIGTERM', () => {});
    require('node:fs').writeFileSync('started','yes');
    setTimeout(() => require('node:fs').writeFileSync('survived','yes'), 1000);
  `);
  await assert.rejects(runExec(`"${process.execPath}" parent.cjs`, dir, 600), /timed out/);
  assert.equal(readFileSync(join(dir, "started"), "utf8"), "yes");
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.ok(!readdirSync(dir).includes("survived"));
});

test("a pending batch keeps a standalone Node process alive until commit", () => {
  const home = mkdtempSync(join(tmpdir(), "mb-drain-"));
  const script = `import {createOutcomeBatcher} from '${new URL("../dist/watch.js", import.meta.url)}';
    await createOutcomeBatcher().submit({name:'deleted',ok:true}); console.log('drained')`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, MONAD_HOME: home }, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "drained");
});

test("manual waves migrate legacy IDs and skip a watch paused while queued", async t => {
  const old = process.env.MONAD_HOME;
  process.env.MONAD_HOME = mkdtempSync(join(tmpdir(), "mb-wave-"));
  t.after(() => { if (old === undefined) delete process.env.MONAD_HOME; else process.env.MONAD_HOME = old; });
  const renderContext = async () => ({ html: "baseline" });
  for (let i = 0; i < 5; i++) {
    await addWatch({ source: `https://example.com/${i}`, name: `w${i}`, every: "5m", render: true }, { renderContext });
  }
  await mutateWatchFile(file => { for (const w of file.watches) delete w.id; });
  let calls = 0;
  const result = await checkWatches("all", { renderContext: async () => {
    if (++calls === 1) await pauseWatch("w4");
    return renderContext();
  } });
  assert.equal(calls, 4);
  assert.deepEqual(result, { checked: 4, skipped: ["w4"], fired: [], errors: [] });
  const checked = readWatchFile().file.watches.slice(0, 4);
  assert.ok(checked.every(w => w.id && !w.attemptToken));
  assert.equal(new Set(checked.map(w => w.id)).size, 4);
});

test("foreground renews the active attempt and suppresses a result invalidated by pause", async t => {
  const old = process.env.MONAD_HOME;
  process.env.MONAD_HOME = mkdtempSync(join(tmpdir(), "mb-renew-"));
  t.after(() => { if (old === undefined) delete process.env.MONAD_HOME; else process.env.MONAD_HOME = old; });
  await addWatch({ source: "https://example.com/", name: "slow", every: "5m", render: true },
    { renderContext: async () => ({ html: "baseline" }), now: Date.now() - 600_000 });
  const ac = new AbortController();
  let before, after, shown = 0;
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  await runWatchForeground({ signal: ac.signal, format: () => { shown++; return "stale"; }, renderContext: async () => {
    before = readWatchFile().file.watches[0].checkingUntil;
    t.mock.timers.tick(WATCH_LEASE_MS / 3);
    await new Promise(resolve => setImmediate(resolve));
    after = readWatchFile().file.watches[0].checkingUntil;
    await pauseWatch("slow");
    ac.abort();
    return { html: "changed" };
  } });
  assert.ok(after > before);
  assert.equal(shown, 0);
  assert.equal(readWatchFile().file.watches[0].lastValue, "baseline");
});


test("validateApiPromotion enforces read-only GET and normalized value parity (#20)", async () => {
  const { validateApiPromotion } = await import("../dist/watch.js");
  assert.deepEqual(validateApiPromotion("In Stock  $19.99", "In Stock $19.99", "GET"), { promoted: true });
  assert.deepEqual(validateApiPromotion("In Stock", "In Stock", "POST"), { promoted: false, reason: "non-get" });
  assert.deepEqual(validateApiPromotion("In Stock", "Out of Stock", "GET"), { promoted: false, reason: "value-drift" });
});


test("checkWatch validates API promotion via loopback HTTP, demotes on drift, and exposes fallbackReason (#20)", async () => {
  const { createServer } = await import("node:http");
  const { checkWatch } = await import("../dist/watch.js");
  let mode = "drift";
  const srv = createServer((req, res) => {
    if (mode === "403") {
      res.writeHead(403, { "content-type": "application/json" });
      res.end('{"error":"forbidden"}');
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(mode === "drift" ? '{"price":999}' : '{"price":10}');
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  const apiUrl = `http://127.0.0.1:${port}/api/price`;
  try {
    const baseWatch = {
      name: "net-w", kind: "page", source: `http://127.0.0.1:${port}/page`,
      extract: { mode: "network", path: "price", networkPattern: "/api/price" },
      condition: { op: "changed" }, everySeconds: 60, render: false, notify: false,
      cwd: ".", enabled: true, createdAt: 0, updatedAt: 0, nextCheckAt: 0,
      lastValue: "10", lastHash: hashValue("10"), consecutiveErrors: 0, totalFires: 0, events: [],
      discoveredApiUrl: apiUrl, discoveredApiMethod: "GET",
    };
    let renders = 0;
    const render = async () => { renders++; return "10"; };

    // 1. Unvalidated API returning 999 while rendered value is 10 -> must NOT fire, must demote with value-drift
    mode = "drift";
    const oDrift = await checkWatch(baseWatch, { render, now: 1000 });
    assert.equal(oDrift.tier, "render");
    assert.equal(oDrift.next, "10");
    assert.equal(oDrift.fired, false);
    assert.equal(oDrift.apiDemoted, true);
    assert.equal(oDrift.fallbackReason, "value-drift");
    assert.equal(publicOutcome(oDrift).fallbackReason, "value-drift");
    assert.equal(renders, 1);

    // 2. Two consecutive parity matches promote to Tier 2 api-http on 3rd check
    mode = "match";
    const o1 = await checkWatch(baseWatch, { render, now: 2000 });
    assert.equal(o1.tier, "render");
    assert.equal(o1.apiPromotionMatches, 1);
    const o2 = await checkWatch({ ...baseWatch, apiPromotionMatches: o1.apiPromotionMatches, apiValidatedAt: o1.apiValidatedAt }, { render, now: 3000 });
    assert.equal(o2.tier, "render");
    assert.equal(o2.apiPromotionMatches, 2);

    const beforeApiRenders = renders;
    const o3 = await checkWatch({ ...baseWatch, apiPromotionMatches: 2, apiValidatedAt: 3000 }, { render, now: 4000 });
    assert.equal(o3.tier, "api-http");
    assert.equal(renders, beforeApiRenders, "promoted Tier 2 skips Chrome render");

    // 3. Promoted endpoint returning 403 falls back to render and surfaces http-403
    mode = "403";
    const o403 = await checkWatch({ ...baseWatch, apiPromotionMatches: 2, apiValidatedAt: 3000 }, { render, now: 5000 });
    assert.equal(o403.tier, "render");
    assert.equal(o403.fallbackReason, "http-403");
    assert.equal(publicOutcome(o403).fallbackReason, "http-403");
    assert.equal(o403.apiDemoted, true);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});


test("checkWatch first discovery performs real HTTP parity probe and blocks false notification on mismatch (#20)", async () => {
  const { createServer } = await import("node:http");
  const { checkWatch } = await import("../dist/watch.js");
  const srv = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"price":999}');
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  const apiUrl = `http://127.0.0.1:${port}/api/price`;
  try {
    // Exact follow-up review reproducer: no initial discoveredApiUrl, render returns {"price":10}, HTTP returns {"price":999}
    const w0 = {
      name: "fresh-disc", kind: "page", source: `http://127.0.0.1:${port}/page`,
      extract: { mode: "network", path: "price", networkPattern: "/api/price" },
      condition: { op: "changed" }, everySeconds: 60, render: false, notify: false,
      cwd: ".", enabled: true, createdAt: 0, updatedAt: 0, nextCheckAt: 0,
      lastValue: "10", lastHash: hashValue("10"), consecutiveErrors: 0, totalFires: 0, events: [],
    };
    let renders = 0;
    const renderContext = async () => {
      renders++;
      return { ok: true, finalUrl: w0.source, status: 200, networkUrl: apiUrl, networkMethod: "GET", networkBody: '{"price":10}' };
    };

    const o1 = await checkWatch(w0, { renderContext, now: 1000 });
    assert.equal(o1.tier, "render");
    assert.equal(o1.next, "10");
    assert.equal(o1.fired, false);
    assert.equal(o1.apiDemoted, true);
    assert.equal(o1.fallbackReason, "value-drift");
    assert.equal(o1.discoveredApiUrl, undefined, "mismatched endpoint must not be promoted");

    // Carry check 1 result into check 2 -> must stay on render and NOT fire on 999
    const w1 = {
      ...w0,
      discoveredApiUrl: o1.discoveredApiUrl,
      discoveredApiMethod: o1.discoveredApiMethod,
      apiPromotionMatches: o1.apiPromotionMatches,
      apiValidatedAt: o1.apiValidatedAt,
    };
    const o2 = await checkWatch(w1, { renderContext, now: 2000 });
    assert.equal(o2.tier, "render");
    assert.equal(o2.next, "10");
    assert.equal(o2.fired, false);
    assert.equal(renders, 2);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});


test("checkWatch counts strictly 1 parity match per independent check: match then mismatch never false-fires (#20)", async () => {
  const { createServer } = await import("node:http");
  const { checkWatch } = await import("../dist/watch.js");
  let httpCalls = 0;
  const srv = createServer((_req, res) => {
    httpCalls++;
    res.writeHead(200, { "content-type": "application/json" });
    // Exact review reproducer: 1st HTTP request matches (10), 2nd+ returns 999
    res.end(httpCalls === 1 ? '{"price":10}' : '{"price":999}');
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  const apiUrl = `http://127.0.0.1:${port}/api/price`;
  try {
    const w0 = {
      name: "strict-parity", kind: "page", source: `http://127.0.0.1:${port}/page`,
      extract: { mode: "network", path: "price", networkPattern: "/api/price" },
      condition: { op: "changed" }, everySeconds: 60, render: false, notify: false,
      cwd: ".", enabled: true, createdAt: 0, updatedAt: 0, nextCheckAt: 0,
      lastValue: "10", lastHash: hashValue("10"), consecutiveErrors: 0, totalFires: 0, events: [],
    };
    let renders = 0;
    const renderContext = async () => {
      renders++;
      return { ok: true, finalUrl: w0.source, status: 200, networkUrl: apiUrl, networkMethod: "GET", networkBody: '{"price":10}' };
    };

    // Check 1: discovery + 1st probe matches -> MUST record exactly 1 match (pending), NOT 2
    const o1 = await checkWatch(w0, { renderContext, now: 1000 });
    assert.equal(o1.tier, "render");
    assert.equal(o1.apiPromotionMatches, 1, "single probe must grant at most 1 match");
    assert.equal(o1.fired, false);
    assert.equal(renders, 1);

    // Check 2: still pending -> runs render + 2nd HTTP probe (999 vs 10) -> demotes with value-drift, NEVER fires
    const w1 = {
      ...w0,
      discoveredApiUrl: o1.discoveredApiUrl,
      discoveredApiMethod: o1.discoveredApiMethod,
      apiPromotionMatches: o1.apiPromotionMatches,
      apiValidatedAt: o1.apiValidatedAt,
    };
    const o2 = await checkWatch(w1, { renderContext, now: 2000 });
    assert.equal(o2.tier, "render");
    assert.equal(o2.next, "10");
    assert.equal(o2.fired, false, "mismatched 2nd check must never fire");
    assert.equal(o2.apiDemoted, true);
    assert.equal(o2.apiPromotionMatches, 0);
    assert.equal(o2.fallbackReason, "value-drift");
    assert.equal(renders, 2);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test("renderSystemdUnit generates hardened non-root monad unit and refuses root (#31)", () => {
  const unit = renderSystemdUnit();
  for (const expected of [
    "User=monad",
    "Group=monad",
    `WorkingDirectory=${DEFAULT_SERVICE_HOME}`,
    `Environment="HOME=${DEFAULT_SERVICE_HOME}"`,
    "ExecStart=/usr/local/bin/mb watch run --browser-idle 60s --low-memory",
    "Restart=always",
    "RestartSec=10",
    "NoNewPrivileges=true",
    "PrivateTmp=true",
    "ProtectSystem=strict",
    "ProtectHome=true",
    `ReadWritePaths=${DEFAULT_SERVICE_HOME}`,
    "ProtectKernelTunables=true",
    "ProtectKernelModules=true",
    "ProtectControlGroups=true",
    "LockPersonality=true",
    "RestrictSUIDSGID=true",
    "RestrictRealtime=true",
    "UMask=0077",
    "WantedBy=multi-user.target",
  ]) {
    assert.ok(unit.includes(expected), `unit must contain ${expected}`);
  }

  const noLowMem = renderSystemdUnit({ lowMemory: false, browserIdle: "5m", user: "watcher" });
  assert.ok(noLowMem.includes("User=watcher"));
  assert.ok(noLowMem.includes("Group=watcher"));
  assert.ok(noLowMem.includes("ExecStart=/usr/local/bin/mb watch run --browser-idle 5m\n"));

  assert.throws(() => validateServiceOptions({ user: "root" }), /refusing.*root/i);
  assert.throws(() => validateServiceOptions({ user: "0" }), /refusing.*root/i);
  assert.throws(() => validateServiceOptions({ group: "root" }), /refusing.*root/i);
  assert.throws(() => validateServiceOptions({ homeDir: "/root" }), /refusing.*isolated/i);
  assert.throws(() => validateServiceOptions({ homeDir: "/root/.monad-browser" }), /refusing.*isolated/i);
  assert.throws(() => validateServiceOptions({ homeDir: "/" }), /refusing.*isolated/i);
  assert.throws(() => validateServiceOptions({ homeDir: "relative/path" }), /absolute path/i);
  assert.throws(() => validateServiceOptions({ homeDir: "/var/lib/foo\nExecStart=/bin/sh" }), /unsafe characters/i);
  assert.throws(() => validateServiceOptions({ serviceName: "../evil" }), /invalid systemd service name/i);
  assert.throws(() => validateServiceOptions({ browserIdle: "not-a-duration" }), /invalid --browser-idle/i);
});

test("installWatchService creates isolated monad user, chmod 0700 home, hardened unit, and enables systemd (#31)", () => {
  const calls = [];
  const written = [];
  const chmods = [];
  const res = installWatchService({}, {
    platform: "linux",
    getuid: () => 0,
    exists: (p) => p === "/usr/local/bin/mb" || p === LEGACY_ROOT_STATE_DIR,
    mkdir: (p, mode) => calls.push(["mkdir", p, mode]),
    chmod: (p, mode) => chmods.push([p, mode]),
    writeFile: (p, content, mode) => written.push([p, content, mode]),
    exec: (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === "id") return { status: 1, stdout: "", stderr: "no such user" };
      return { status: 0, stdout: "", stderr: "" };
    },
  });

  assert.equal(res.user, DEFAULT_SERVICE_USER);
  assert.equal(res.userCreated, true);
  assert.equal(res.enabled, true);
  assert.equal(res.legacyRootStateDetected, true);
  assert.equal(res.unitPath, "/etc/systemd/system/monad-browser-watch.service");

  assert.deepEqual(calls[0], ["id", "-u", "monad"]);
  assert.deepEqual(calls[1], [
    "useradd", "--system", "--create-home",
    "--home-dir", "/var/lib/monad-browser",
    "--shell", "/usr/sbin/nologin", "monad",
  ]);
  assert.deepEqual(calls[2], ["mkdir", "/var/lib/monad-browser", 0o700]);
  assert.deepEqual(calls[3], ["chown", "monad:monad", "/var/lib/monad-browser"]);
  assert.deepEqual(chmods, [["/var/lib/monad-browser", 0o700]]);
  assert.equal(written.length, 1);
  assert.equal(written[0][0], "/etc/systemd/system/monad-browser-watch.service");
  assert.equal(written[0][2], 0o644);
  assert.ok(calls.some((c) => c[0] === "systemctl" && c[1] === "daemon-reload"));
  assert.ok(calls.some((c) => c[0] === "systemctl" && c[1] === "enable" && c[2] === "--now" && c[3] === "monad-browser-watch.service"));

  const summary = formatInstallServiceResult(res);
  assert.ok(summary.includes("mode 0700"));
  assert.ok(summary.includes(LEGACY_ROOT_STATE_DIR));

  // Existing user + --no-enable skips useradd and systemctl enable
  const calls2 = [];
  const res2 = installWatchService({ enable: false }, {
    platform: "linux",
    getuid: () => 0,
    exists: () => false,
    mkdir: () => {},
    chmod: () => {},
    writeFile: () => {},
    exec: (cmd, args) => {
      calls2.push([cmd, ...args]);
      return { status: 0, stdout: "999\n", stderr: "" };
    },
  });
  assert.equal(res2.userCreated, false);
  assert.equal(res2.enabled, false);
  assert.ok(!calls2.some((c) => c[0] === "useradd"));
  assert.ok(!calls2.some((c) => c[0] === "systemctl" && c[1] === "enable"));

  // Non-root and non-Linux fail clearly unless --print or --output is used
  assert.throws(
    () => installWatchService({}, { platform: "linux", getuid: () => 1000 }),
    /requires root privileges/i,
  );
  assert.throws(
    () => installWatchService({}, { platform: "darwin", getuid: () => 0 }),
    /only supported on Linux/i,
  );
  const preview = installWatchService({ print: true }, { platform: "darwin", getuid: () => 1000 });
  assert.equal(preview.dryRun, true);
  assert.ok(preview.unit.includes("User=monad"));
});

test("mb watch install-service CLI and scripts/install-watch-systemd.sh produce identical hardened units (#31)", async () => {
  const cliPreview = await runWatchCommand(["install-service", "--print"], { cwd: process.cwd() });
  assert.equal(cliPreview.out + "\n", renderSystemdUnit());

  const cliJson = await runWatchCommand(["install-service", "--print", "--json"], { cwd: process.cwd() });
  const parsed = JSON.parse(cliJson.out);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.user, "monad");
  assert.equal(parsed.homeDir, "/var/lib/monad-browser");

  const dir = mkdtempSync(join(tmpdir(), "mb-systemd-out-"));
  const outFile = join(dir, "monad-browser-watch.service");
  await runWatchCommand(["install-service", "--output", outFile], { cwd: process.cwd() });
  assert.equal(readFileSync(outFile, "utf8"), renderSystemdUnit());

  if (process.platform !== "win32") {
    const sh = spawnSync("bash", ["scripts/install-watch-systemd.sh", "--print"], { encoding: "utf8" });
    assert.equal(sh.status, 0, sh.stderr);
    assert.equal(sh.stdout, renderSystemdUnit());

    const shRoot = spawnSync("bash", ["scripts/install-watch-systemd.sh", "--print", "--user", "root"], { encoding: "utf8" });
    assert.notEqual(shRoot.status, 0);
    assert.match(shRoot.stderr, /refusing.*root/i);
  }
});

test("runWatchForeground emits startup warning when running as root without polluting stdout (#31)", async () => {
  const prevHome = process.env.MONAD_HOME;
  const dir = mkdtempSync(join(tmpdir(), "mb-root-warn-"));
  process.env.MONAD_HOME = dir;
  const stderrChunks = [];
  const stdoutChunks = [];
  const origErr = process.stderr.write.bind(process.stderr);
  const origOut = process.stdout.write.bind(process.stdout);
  process.stderr.write = (chunk) => { stderrChunks.push(String(chunk)); return true; };
  process.stdout.write = (chunk) => { stdoutChunks.push(String(chunk)); return true; };
  try {
    await runWatchForeground({ json: true, isRoot: () => true });
    assert.ok(stderrChunks.join("").includes(ROOT_WATCH_WARNING), "root warning must be emitted to stderr");
    assert.equal(stdoutChunks.join(""), "", "stdout must remain clean JSONL");

    stderrChunks.length = 0;
    await runWatchForeground({ json: true, isRoot: () => false });
    assert.ok(!stderrChunks.join("").includes(ROOT_WATCH_WARNING), "non-root run must not emit root warning");
  } finally {
    process.stderr.write = origErr;
    process.stdout.write = origOut;
    if (prevHome === undefined) delete process.env.MONAD_HOME;
    else process.env.MONAD_HOME = prevHome;
  }
});

test("doctor checks state dir & vault-key permissions, flags root, and --fix tightens modes", () => {
  if (process.platform === "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "mb-doctor-sec-"));
  const keyPath = join(dir, ".vault-key");
  writeFileSync(keyPath, "a".repeat(64) + "\n", { mode: 0o644 });
  chmodSync(dir, 0o755);
  chmodSync(keyPath, 0o644);

  const reportBefore = doctorReport(false, { platform: "linux", getuid: () => 0, stateDir: dir });
  assert.ok(reportBefore.checks.some((c) => c.label === "user" && c.value.includes("root")));
  assert.ok(reportBefore.checks.some((c) => c.label === "permissions" && c.status === "fail"));
  assert.ok(reportBefore.checks.some((c) => c.label === "vault key permissions" && c.status === "fail"));

  const textAfter = doctor(true, { platform: "linux", getuid: () => 1000, stateDir: dir });
  assert.match(textAfter, /state directory permissions 700 \(tightened from 755\)/);
  assert.match(textAfter, /vault key permissions 600 \(tightened from 644\)/);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(keyPath).mode & 0o777, 0o600);
});

test("rotateVaultKey rotates .vault-key and re-encrypts both vault profiles and watch API auth caches", () => {
  const prevHome = process.env.MONAD_HOME;
  const prevEnvKey = process.env.MONAD_ENCRYPTION_KEY;
  const dir = mkdtempSync(join(tmpdir(), "mb-rotate-key-"));
  process.env.MONAD_HOME = dir;
  delete process.env.MONAD_ENCRYPTION_KEY;
  try {
    saveAuthCredentials({
      name: "dash",
      url: "https://example.com/login",
      username: "ada",
      password: "super-secret-password",
    });
    const cacheDir = join(dir, "watch-cache");
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const apiAuthFile = join(cacheDir, "metrics.api-auth.enc.json");
    writeFileSync(apiAuthFile, JSON.stringify(encryptJson({ Authorization: "Bearer tok-123" })) + "\n", { mode: 0o600 });

    const oldKeyHex = readFileSync(vaultKeyPath(), "utf8").trim();
    const res = rotateVaultKey();
    assert.equal(res.rotated, true);
    assert.equal(res.vaultEntries, 1);
    assert.equal(res.watchApiAuthEntries, 1);

    const newKeyHex = readFileSync(vaultKeyPath(), "utf8").trim();
    assert.notEqual(newKeyHex, oldKeyHex);
    assert.equal(newKeyHex.length, 64);

    // Decryption succeeds with new key for both vault profile and watch API auth cache
    const profile = getVaultEntry("dash");
    assert.equal(profile.password, "super-secret-password");
    const headers = decryptJson(JSON.parse(readFileSync(apiAuthFile, "utf8")));
    assert.deepEqual(headers, { Authorization: "Bearer tok-123" });

    // Refuses rotation when MONAD_ENCRYPTION_KEY env var is set
    process.env.MONAD_ENCRYPTION_KEY = "b".repeat(64);
    assert.throws(() => rotateVaultKey(), /MONAD_ENCRYPTION_KEY/);
  } finally {
    if (prevHome === undefined) delete process.env.MONAD_HOME;
    else process.env.MONAD_HOME = prevHome;
    if (prevEnvKey === undefined) delete process.env.MONAD_ENCRYPTION_KEY;
    else process.env.MONAD_ENCRYPTION_KEY = prevEnvKey;
  }
});

test("watch export and import transfer portable secret-free definitions cleanly", async () => {
  const prevHome = process.env.MONAD_HOME;
  const srcDir = mkdtempSync(join(tmpdir(), "mb-export-src-"));
  const dstDir = mkdtempSync(join(tmpdir(), "mb-export-dst-"));
  const outFile = join(srcDir, "watches-export.json");
  process.env.MONAD_HOME = srcDir;
  try {
    writeWatchFile({
      version: 1,
      watches: [
        {
          id: "w-1",
          name: "status",
          kind: "page",
          source: "https://example.com/status",
          extract: { mode: "css", selector: "#status" },
          condition: { op: "changed" },
          everySeconds: 300,
          render: false,
          headers: { Authorization: "Bearer secret-should-not-export" },
          notify: true,
          notifyFormat: "ntfy",
          cwd: srcDir,
          enabled: true,
          createdAt: 1000,
          updatedAt: 1000,
          nextCheckAt: 2000,
          lastValue: "ok",
          lastHash: "h1",
          consecutiveErrors: 0,
          totalFires: 3,
          events: [{ at: 1000, kind: "baseline", summary: "ok" }],
        },
      ],
    });

    const bundle = exportWatches();
    assert.equal(bundle.version, 1);
    assert.equal(bundle.watches.length, 1);
    assert.deepEqual(bundle.omittedSecrets, ["status:headers"]);
    assert.equal("headers" in bundle.watches[0], false, "raw headers must never be exported");
    assert.equal("lastValue" in bundle.watches[0], false, "ephemeral runtime state must be excluded");

    await runWatchCommand(["export", "--output", outFile], { cwd: srcDir });
    const exportedJson = JSON.parse(readFileSync(outFile, "utf8"));
    assert.equal(exportedJson.watches[0].name, "status");

    // Import into fresh MONAD_HOME
    process.env.MONAD_HOME = dstDir;
    const r1 = await importWatches(exportedJson, { cwd: dstDir });
    assert.deepEqual(r1, { imported: ["status"], overwritten: [], skipped: [] });
    assert.equal(readWatchFile().file.watches.length, 1);
    assert.equal(readWatchFile().file.watches[0].source, "https://example.com/status");

    // Second import without --overwrite skips existing
    const r2 = await importWatches(exportedJson, { cwd: dstDir });
    assert.deepEqual(r2, { imported: [], overwritten: [], skipped: ["status"] });

    // CLI import with --overwrite replaces existing
    const cliRes = await runWatchCommand(["import", outFile, "--overwrite", "--json"], { cwd: dstDir });
    assert.deepEqual(JSON.parse(cliRes.out), { imported: [], overwritten: ["status"], skipped: [] });
  } finally {
    if (prevHome === undefined) delete process.env.MONAD_HOME;
    else process.env.MONAD_HOME = prevHome;
  }
});

test("uninstallWatchService stops service, removes unit file, reloads daemon, and preserves user/state", () => {
  const calls = [];
  const unlinked = [];
  const res = uninstallWatchService({}, {
    platform: "linux",
    getuid: () => 0,
    exists: (p) => p === "/etc/systemd/system/monad-browser-watch.service",
    unlink: (p) => unlinked.push(p),
    exec: (cmd, args) => {
      calls.push([cmd, ...args]);
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(res.serviceName, "monad-browser-watch");
  assert.equal(res.stopped, true);
  assert.equal(res.removed, true);
  assert.deepEqual(unlinked, ["/etc/systemd/system/monad-browser-watch.service"]);
  assert.deepEqual(calls[0], ["systemctl", "disable", "--now", "monad-browser-watch.service"]);
  assert.deepEqual(calls[1], ["systemctl", "daemon-reload"]);
  assert.match(formatUninstallServiceResult(res), /preserved/);

  assert.throws(() => uninstallWatchService({}, { platform: "linux", getuid: () => 1000 }), /requires root privileges/i);
  assert.throws(() => uninstallWatchService({}, { platform: "darwin", getuid: () => 0 }), /only supported on Linux/i);
});


