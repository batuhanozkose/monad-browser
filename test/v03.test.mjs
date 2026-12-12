// Comprehensive v0.3.0 verification suite: bug fixes, zero-leak proof, Shadow DOM, strict form
// preconditions, disambiguation hints, Encrypted Auth Vault, Watch 2.0 authenticated dashboards,
// Saved Flows, WebMCP, Live View, and native C11 thin client parity.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ActionError, Browser, VERSION, discoverWebMcp, findChrome, invokeWebMcp,
  listAuthProfiles, saveAuthCredentials, snapshotChromeProfile, startLiveView,
} from "../dist/index.js";
import { parseCondition as watchParseCond, shouldFire } from "../dist/watch.js";
import { lazyRenderer } from "../dist/watch-cli.js";
import { lowMemoryArgs } from "../dist/chrome.js";
import { detectNotifyFormat } from "../dist/watch-notify.js";
import { nativeBinaryPath } from "../scripts/native-name.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const cli = join(root, "dist", "cli.js");
const skip = !findChrome() && "no Chrome found";
const home = mkdtempSync(join(tmpdir(), "mb-v03-"));
const session = `v03-${process.pid}`;
const env = { ...process.env, MONAD_HOME: home, MONAD_SESSION: session, MONAD_NO_SANDBOX: "1", NO_COLOR: "1" };

const mb = (...args) => execFileSync(process.execPath, [cli, ...args], { env, encoding: "utf8", timeout: 60_000 }).trim();
const mbRaw = (...args) => spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8", timeout: 60_000 });

// Local mock server simulating an authenticated SPA dashboard, JSON API, ETag, WebMCP, Shadow DOM,
// forms, duplicate buttons, and file chooser.
let srv;
let base = "";

const MOCK_SERVER = String.raw`
const http = require("http");
let st = {
  validToken: "tok-v1",
  revenue: 1000,
  etag: '"rev-1"',
  chartColor: "#22c55e",
  bearerToken: "spa-secret-tok-1",
  bearerValue: 42,
  assetHits: { img: 0, css: 0 },
  items: [
    { id: 1, title: "Alpha", status: "open", q: "cats" },
    { id: 2, title: "Beta", status: "closed", q: "cats" },
    { id: 3, title: "Gamma", status: "open", q: "dogs" },
    { id: 4, title: "Delta", status: "open", q: "dogs" },
  ],
  webhooks: [],
};

const isAuthed = (req) => {
  const c = req.headers.cookie || "";
  return c.includes("sid=" + st.validToken);
};

const server = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  if (u.pathname === "/__ctrl") {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      if (req.method === "POST") {
        const patch = JSON.parse(body || "{}");
        if (patch.__clearWebhooks) st.webhooks = [];
        if (patch.__resetAssets) st.assetHits = { img: 0, css: 0 };
        delete patch.__clearWebhooks;
        delete patch.__resetAssets;
        Object.assign(st, patch);
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(st));
    });
    return;
  }
  if (u.pathname === "/webhook") {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      st.webhooks.push({ headers: req.headers, body });
      res.end("ok");
    });
    return;
  }
  if (u.pathname === "/login") {
    if (req.method === "POST") {
      let body = "";
      req.on("data", (d) => { body += d; });
      req.on("end", () => {
        const params = new URLSearchParams(body);
        if (params.get("username") === "admin" && params.get("password") === "s3cret!") {
          res.writeHead(302, {
            "Set-Cookie": "sid=" + st.validToken + "; Path=/; HttpOnly",
            "Location": "/dashboard",
          });
          res.end();
        } else {
          res.writeHead(401, { "content-type": "text/html" });
          res.end("<h1>Invalid credentials</h1>");
        }
      });
      return;
    }
    res.setHeader("content-type", "text/html");
    res.end('<!doctype html><title>Sign in</title><h1>Sign in</h1><form method="POST" action="/login"><input name="username" type="text"><input name="password" type="password"><button type="submit">Log in</button></form>');
    return;
  }
  if (u.pathname === "/dashboard") {
    if (!isAuthed(req)) {
      res.writeHead(302, { Location: "/login" });
      res.end();
      return;
    }
    res.setHeader("content-type", "text/html");
    res.end('<!doctype html><title>Dashboard</title><div class="user-badge">admin</div><div id="kpi"></div><canvas id="chart" width="120" height="60"></canvas><script>localStorage.setItem("dashToken","live-v1"); setTimeout(() => { fetch("/api/metrics").then(r=>r.json()).then(d=>{ document.getElementById("kpi").textContent = "Revenue: $" + d.data.revenue; const ctx = document.getElementById("chart").getContext("2d"); ctx.fillStyle = d.data.chartColor; ctx.fillRect(0,0,120,60); }); }, 50);</script>');
    return;
  }
  if (u.pathname === "/api/metrics") {
    if (!isAuthed(req)) { res.writeHead(401); res.end('{"error":"unauthorized"}'); return; }
    if (req.headers["if-none-match"] === st.etag) { res.writeHead(304, { ETag: st.etag }); res.end(); return; }
    res.writeHead(200, { "content-type": "application/json", ETag: st.etag });
    res.end(JSON.stringify({ ok: true, data: { revenue: st.revenue, chartColor: st.chartColor } }));
    return;
  }
  if (u.pathname === "/etag-page") {
    if (req.headers["if-none-match"] === st.etag) { res.writeHead(304, { ETag: st.etag }); res.end(); return; }
    res.writeHead(200, { "content-type": "text/html", ETag: st.etag });
    res.end("<html><body><main><span id='v'>" + st.revenue + "</span></main></body></html>");
    return;
  }
  if (u.pathname === "/shadow-forms") {
    res.setHeader("content-type", "text/html");
    res.end('<!doctype html><title>Shadow & Forms</title>' +
      '<div id="not-editable">Static</div>' +
      '<input id="ro" readonly value="locked">' +
      '<input id="dt" type="date">' +
      '<input id="clr" type="color">' +
      '<input id="rng" type="range" min="0" max="100" value="10">' +
      '<select id="sel"><option value="a">Alpha Option</option><option value="b">Beta Option</option></select>' +
      '<div id="rows">' +
      '  <div class="row" id="r1"><span>Staging API</span> <button data-testid="del-1">Delete</button></div>' +
      '  <div class="row" id="r2"><span>Prod API</span> <button data-testid="del-2">Delete</button></div>' +
      '</div>' +
      '<div id="host"></div>' +
      '<button id="chooser-btn">Pick</button><div id="chosen"></div>' +
      '<script>' +
      'const sr = document.getElementById("host").attachShadow({ mode: "open" });' +
      'sr.innerHTML = "<label for=sinput>Shadow Email</label><input id=sinput data-testid=shadow-mail><button id=sbtn>Shadow Go</button><span id=sout></span>";' +
      'sr.getElementById("sbtn").onclick = () => { sr.getElementById("sout").textContent = "shadow:" + sr.getElementById("sinput").value; };' +
      'document.getElementById("chooser-btn").onclick = () => { const f = document.createElement("input"); f.type="file"; f.style.display="none"; document.body.appendChild(f); f.onchange = () => { document.getElementById("chosen").textContent = f.files[0].name; }; f.click(); };' +
      '</script>');
    return;
  }
  if (u.pathname === "/webmcp") {
    res.setHeader("content-type", "text/html");
    res.end('<!doctype html><title>WebMCP Page</title><h1>WebMCP</h1><script>' +
      'navigator.modelContext = { tools: [{ name: "sum", description: "Add two numbers", inputSchema: { type: "object" } }], ' +
      'callTool: async (name, args) => { if (name === "sum") return { total: (args.a || 0) + (args.b || 0) }; throw new Error("unknown"); } };' +
      '</script>');
    return;
  }
  if (u.pathname === "/flow-app") {
    res.setHeader("content-type", "text/html");
    res.end('<!doctype html><title>Flow App</title><input id="q"><button id="go">Search</button><pre id="out"></pre><script>' +
      'document.getElementById("go").onclick = async () => { const q = document.getElementById("q").value; const r = await fetch("/api/items?q=" + encodeURIComponent(q)); document.getElementById("out").textContent = await r.text(); };' +
      '</script>');
    return;
  }
  if (u.pathname === "/api/items") {
    const q = u.searchParams.get("q") || "";
    const hits = q ? st.items.filter((x) => x.q === q) : st.items;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ items: hits }));
    return;
  }
  if (u.pathname === "/asset.png") {
    st.assetHits.img++;
    res.writeHead(200, { "content-type": "image/png" });
    res.end(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
    return;
  }
  if (u.pathname === "/asset.css") {
    st.assetHits.css++;
    res.writeHead(200, { "content-type": "text/css" });
    res.end("body { background: #fff; }");
    return;
  }
  if (u.pathname === "/spa-bearer") {
    res.setHeader("content-type", "text/html");
    res.end('<!doctype html><title>Bearer SPA</title><link rel="stylesheet" href="/asset.css"><img src="/asset.png" width="4" height="4"><div id="out"></div><script>fetch("/api/bearer-metrics", { headers: { "Authorization": "Bearer ' + st.bearerToken + '", "X-Tenant-Id": "acme" } }).then(r=>r.json()).then(d=>{ document.getElementById("out").textContent = String(d.value); });</script>');
    return;
  }
  if (u.pathname === "/spa-css-chunk") {
    res.setHeader("content-type", "text/html");
    res.end('<!doctype html><title>CSS Chunk SPA</title><div id="out"></div><script>' +
      'const l = document.createElement("link"); l.rel = "stylesheet"; l.href = "/asset.css";' +
      'l.onerror = () => { location.href = "/login"; };' +
      'l.onload = () => { fetch("/api/bearer-metrics", { headers: { "Authorization": "Bearer ' + st.bearerToken + '", "X-Tenant-Id": "acme" } }).then(r=>r.json()).then(d=>{ document.getElementById("out").textContent = String(d.value); }); };' +
      'document.head.appendChild(l);' +
      '</script>');
    return;
  }
  if (u.pathname === "/api/bearer-metrics") {
    if (req.headers.authorization !== "Bearer " + st.bearerToken || req.headers["x-tenant-id"] !== "acme") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end('{"error":"unauthorized"}');
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ value: st.bearerValue }));
    return;
  }
  res.writeHead(404);
  res.end("not found");
});
server.keepAliveTimeout = 60_000;
server.headersTimeout = 65_000;
server.listen(0, "127.0.0.1", () => console.log("PORT " + server.address().port));
`;

const ctrl = async (patch) => {
  const res = await fetch(`${base}/__ctrl`, {
    method: patch ? "POST" : "GET",
    headers: { "content-type": "application/json", connection: "close" },
    body: patch ? JSON.stringify(patch) : undefined,
  });
  return res.json();
};

before(async () => {
  srv = spawn(process.execPath, ["-e", MOCK_SERVER], { stdio: ["ignore", "pipe", "inherit"] });
  const line = await new Promise((resolve) => srv.stdout.once("data", (d) => resolve(String(d))));
  const port = Number(/PORT (\d+)/.exec(line)[1]);
  base = `http://127.0.0.1:${port}`;
});

after(() => {
  try { mb("stop"); } catch { /* ignore */ }
  srv?.kill();
  try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
});

test("SDK exports & version 0.3.4", () => {
  assert.equal(VERSION, "0.3.4");
  assert.equal(typeof Browser, "function");
  assert.equal(typeof ActionError, "function");
  assert.equal(detectNotifyFormat("https://hooks.slack.com/services/a/b/c"), "slack");
  assert.equal(detectNotifyFormat("https://discord.com/api/webhooks/1/2"), "discord");
  assert.equal(detectNotifyFormat("https://api.telegram.org/bot123/sendMessage"), "telegram");
  assert.equal(detectNotifyFormat("os"), "os");
  assert.equal(detectNotifyFormat("https://ntfy.sh/topic"), "ntfy");
});

test("Watch 2.0 delta, increased, decreased, present, missing conditions", () => {
  assert.equal(shouldFire("page", watchParseCond("increased"), true, "$100", "$120"), true);
  assert.equal(shouldFire("page", watchParseCond("increased"), true, "$100", "$90"), false);
  assert.equal(shouldFire("page", watchParseCond("decreased"), true, "$100", "$80"), true);
  assert.equal(shouldFire("page", watchParseCond("delta > 10%"), true, "100", "115"), true);
  assert.equal(shouldFire("page", watchParseCond("delta > 10%"), true, "100", "105"), false);
  assert.equal(shouldFire("page", watchParseCond("delta < -20"), true, "100", "75"), true);
  assert.equal(shouldFire("page", watchParseCond("present"), true, "", "in stock"), true);
  assert.equal(shouldFire("page", watchParseCond("missing"), true, "alert", ""), true);
});

test("Zero CDP listener leak across 25 isolated renderHtml calls + CDP detach fast-fail", { skip }, async () => {
  const b = new Browser({});
  await b.start();
  try {
    const beforeCount = b.cdp.listenerCount();
    for (let i = 0; i < 25; i++) {
      await b.renderHtml(`${base}/etag-page`);
    }
    const afterCount = b.cdp.listenerCount();
    assert.equal(afterCount, beforeCount, `leaked ${afterCount - beforeCount} CDP listeners`);

    // Fast-fail on closed tab instead of 30s hang
    await b.newTab(`${base}/etag-page`);
    const t0 = Date.now();
    const pending = b.evaluate("new Promise(() => {})").then(() => null, (e) => e);
    await new Promise((r) => setTimeout(r, 30));
    await b.closeTab();
    const err = await pending;
    assert.ok(err instanceof Error);
    assert.match(err.message, /Target closed|detached|closed/i);
    assert.ok(Date.now() - t0 < 2000, "detach should reject immediately, not hang 30s");
  } finally {
    await b.close();
  }
});

test("Shadow DOM piercing, strict form preconditions, special inputs, disambiguation hints & safe healing", { skip }, async () => {
  const b = new Browser({});
  await b.start();
  try {
    await b.goto(`${base}/shadow-forms`);

    // Shadow DOM targeting via CSS, label=, testid=
    await b.fill("testid=shadow-mail", "ada@shadow.dev");
    await b.click("#sbtn");
    assert.equal(await b.text("#sout"), "shadow:ada@shadow.dev");
    assert.equal(await b.getCount("#sinput"), 1);

    // Strict form preconditions
    await assert.rejects(() => b.fill("#not-editable", "x"), (e) => e instanceof ActionError && e.code === "not_editable");
    await assert.rejects(() => b.fill("#ro", "x"), (e) => e instanceof ActionError && e.code === "read_only");
    await assert.rejects(() => b.setChecked("#not-editable", true), (e) => e instanceof ActionError && e.code === "not_checkable");
    await assert.rejects(() => b.select("#sel", ["a", "b"]), (e) => e instanceof ActionError && e.code === "not_multiple");

    // Special input types (date, color, range)
    await b.fill("#dt", "2026-12-08");
    assert.equal(await b.getValue("#dt"), "2026-12-08");
    await b.fill("#clr", "#ff00aa");
    assert.equal(await b.getValue("#clr"), "#ff00aa");
    await b.fill("#rng", "75");
    assert.equal(await b.getValue("#rng"), "75");

    // Select --by label / index
    const picked = await b.select("#sel", ["1"], { by: "index" });
    assert.deepEqual(picked, ["Beta Option"]);

    // Disambiguation hints for duplicate "Delete" buttons
    const snap = await b.snapshot();
    assert.match(snap, /testid=del-1/);
    assert.match(snap, /testid=del-2/);

    // Scoped snapshot (--selector)
    const scoped = await b.snapshot({ selector: "#r2" });
    assert.match(scoped, /Prod API/);
    assert.doesNotMatch(scoped, /Staging API/);

    // Choose dynamically created file chooser
    const tmpFile = join(home, "chosen.txt");
    writeFileSync(tmpFile, "hi");
    await b.chooseFiles("#chooser-btn", [tmpFile]);
    for (let i = 0; i < 20 && (await b.text("#chosen")) !== "chosen.txt"; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(await b.text("#chosen"), "chosen.txt");

    // Keyboard Shift mapping & paste
    await b.focus("testid=shadow-mail");
    await b.fill("testid=shadow-mail", "");
    await b.press("Shift+1");
    await b.keyboardPaste("ok");
    assert.equal(await b.getValue("testid=shadow-mail"), "!ok");
  } finally {
    await b.close();
  }
});

test("Multi-origin non-overwriting loadState + domain containment (--allowed-domains)", { skip }, async () => {
  const b = new Browser({ allowedDomains: ["127.0.0.1"] });
  await b.start();
  try {
    await b.goto(`${base}/shadow-forms`);
    await b.setStorage("local", "jwt", "old-token");
    const saved = await b.saveState();
    assert.equal(saved.origins.length, 1);

    // Clear and load state -> applied once
    await b.clearStorage("local");
    await b.loadState(saved);
    assert.equal((await b.storage("local")).jwt, "old-token");

    // Rotate token and reload: loadState must NOT overwrite the rotated token!
    await b.setStorage("local", "jwt", "rotated-token-v2");
    await b.reload();
    assert.equal((await b.storage("local")).jwt, "rotated-token-v2");

    // Domain containment blocks disallowed host
    await assert.rejects(() => b.goto("https://example.com/"), (e) => e instanceof ActionError && e.code === "domain_blocked");
  } finally {
    await b.close();
  }
});

test("Encrypted Auth Vault + Watch 2.0 authenticated dashboard (ETag/304, API Tier 2, Render Tier 3, auth-expiry guard & auto-reauth, exec env, visual diff)", { skip }, async () => {
  // 1. Save encrypted credentials via --password-stdin (password never echoed!)
  const saveRes = spawnSync(process.execPath, [
    cli, "auth", "save", "dash", "--url", `${base}/login`, "--username", "admin", "--password-stdin",
  ], { env, input: "s3cret!\n", encoding: "utf8" });
  assert.equal(saveRes.status, 0, saveRes.stderr);
  assert.doesNotMatch(saveRes.stdout, /s3cret!/);
  assert.match(mb("auth", "show", "dash"), /password: \(encrypted\)/);
  assert.doesNotMatch(mb("auth", "show", "dash"), /s3cret!/);

  // 2. Log into dashboard via vault -> captures encrypted session cookies automatically
  const loginOut = mb("auth", "login", "dash");
  assert.match(loginOut, /ok logged in \(credentials\)/);
  assert.match(mb("auth", "show", "dash"), /cookies: [1-9]|session: [1-9]/);

  // 3. `mb watch test` dry-run against authenticated dashboard with --wait-for css:#kpi (doesn't save!)
  const dry = JSON.parse(mb("watch", "test", `${base}/dashboard`, "--auth", "dash", "--render", "--wait-for", "css:#kpi", "--extract", "css:#kpi", "--json"));
  assert.equal(dry.ok, true);
  assert.equal(dry.value, "Revenue: $1000");
  assert.equal(JSON.parse(mb("watch", "list", "--json")).watches.length, 0);

  // 4. Tier 1 ETag/304 HTTP watch
  mb("watch", "add", `${base}/etag-page`, "--name", "etag-w", "--extract", "css:#v", "--every", "5m");
  const etagCheck = JSON.parse(mb("watch", "check", "etag-w", "--json"));
  assert.equal(etagCheck.checked, 1);
  assert.equal(etagCheck.fired.length, 0);
  const etagList = JSON.parse(mb("watch", "list", "--json")).watches.find((w) => w.name === "etag-w");
  assert.equal(etagList.lastTier, "http-304");

  // 5. Tier 2 Network API auto-promotion watch (1st run renders & discovers /api/metrics; 2nd run uses direct HTTP api-http!)
  const execDump = join(home, "exec-dump.json");
  const execScript = join(home, "on-fire.mjs");
  writeFileSync(execScript, `
    import { writeFileSync } from "node:fs";
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    const stdin = Buffer.concat(chunks).toString("utf8").trim();
    writeFileSync(${JSON.stringify(execDump)}, JSON.stringify({
      name: process.env.MB_WATCH_NAME,
      prev: process.env.MB_WATCH_PREV,
      next: process.env.MB_WATCH_NEXT,
      stdin: stdin ? JSON.parse(stdin) : null,
    }));
  `);
  mb(
    "watch", "add", `${base}/dashboard`,
    "--name", "rev-api",
    "--auth", "dash",
    "--extract", "network:**/api/metrics:data.revenue",
    "--condition", "delta > 10%",
    "--every", "5m",
    "--exec", `"${process.execPath}" "${execScript}"`,
    "--notify", `${base}/webhook`,
    "--notify-format", "json",
  );
  const wAfterAdd = JSON.parse(mb("watch", "list", "--json")).watches.find((w) => w.name === "rev-api");
  assert.equal(wAfterAdd.lastValue, "1000");
  assert.match(wAfterAdd.discoveredApiUrl, /\/api\/metrics$/);
  // Second independent parity check confirms API promotion (2/2 matches before direct-only Tier 2 replay, #20)
  mb("watch", "check", "rev-api", "--json");

  // Bump revenue by 25% -> Tier 2 direct HTTP detects it, fires delta > 10%, passes MB_WATCH_* env & stdin JSON + JSON webhook!
  await ctrl({ revenue: 1250, etag: '"rev-2"', __clearWebhooks: true });
  const firedRes = JSON.parse(mb("watch", "check", "rev-api", "--json"));
  assert.equal(firedRes.fired.length, 1);
  assert.equal(firedRes.fired[0].tier, "api-http");
  assert.equal(firedRes.fired[0].next, "1250");
  const dump = JSON.parse(readFileSync(execDump, "utf8"));
  assert.equal(dump.name, "rev-api");
  assert.equal(dump.prev, "1000");
  assert.equal(dump.next, "1250");
  assert.equal(dump.stdin.fired, true);
  const stateNow = await ctrl();
  assert.equal(stateNow.webhooks.length, 1);
  assert.equal(JSON.parse(stateNow.webhooks[0].body).event, "fired");

  // 6. Auth-Expiry Guard (NO false fire!) + Auto-Reauth!
  mb("watch", "add", `${base}/dashboard`, "--name", "dash-guard", "--auth", "dash", "--render", "--wait-for", "css:#kpi", "--extract", "css:#kpi", "--every", "5m");
  mb("watch", "add", `${base}/dashboard`, "--name", "dash-auto", "--auth", "dash", "--auto-reauth", "--render", "--wait-for", "css:#kpi", "--extract", "css:#kpi", "--every", "5m");

  // Rotate server token to expire existing session!
  await ctrl({ validToken: "tok-v2", revenue: 1500, etag: '"rev-3"' });

  // Without --auto-reauth: detects auth-expired, DOES NOT false-fire!
  const expCheck = mbRaw("watch", "check", "dash-guard", "--json");
  const expParsed = JSON.parse(expCheck.stdout);
  assert.equal(expParsed.fired.length, 0);
  assert.equal(expParsed.errors.length, 1);
  assert.equal(expParsed.errors[0].authExpired, true);

  // With --auto-reauth: automatically re-logs in via encrypted vault and reads the fresh $1500 value!
  const autoCheck = JSON.parse(mb("watch", "check", "dash-auto", "--json"));
  assert.equal(autoCheck.errors.length, 0);
  assert.equal(autoCheck.fired.length, 1);
  assert.equal(autoCheck.fired[0].next, "Revenue: $1500");

  // 7. Visual diff watch on canvas chart
  mb("watch", "add", `${base}/dashboard`, "--name", "chart-vis", "--auth", "dash", "--render", "--wait-for", "css:#kpi", "--extract", "visual:#chart", "--threshold", "0.05", "--every", "5m");
  await ctrl({ chartColor: "#ef4444" });
  const visFired = JSON.parse(mb("watch", "check", "chart-vis", "--json"));
  assert.equal(visFired.fired.length, 1);

  // 8. Watch pause / resume / edit / history
  assert.match(mb("watch", "pause", "rev-api"), /ok paused/);
  assert.equal(JSON.parse(mb("watch", "list", "--json")).watches.find((w) => w.name === "rev-api").enabled, false);
  assert.match(mb("watch", "resume", "rev-api"), /ok resumed/);
  assert.match(mb("watch", "edit", "rev-api", "--every", "10m"), /ok updated/);
  const hist = JSON.parse(mb("watch", "history", "rev-api", "--json"));
  assert.ok(hist.history.length >= 2);
});

test("Saved Flows (record -> save -> tiered HTTP replay with --where/--fields/--limit), WebMCP & Live View", { skip }, async () => {
  // 1. WebMCP auto-discovery & invoke
  mb("open", `${base}/webmcp`);
  const wmSnap = mb("snapshot");
  assert.match(wmSnap, /webmcp: tools available/);
  const wmList = JSON.parse(mb("webmcp", "list", "--json"));
  assert.equal(wmList.tools[0].name, "sum");
  assert.equal(mb("webmcp", "invoke", "sum", '{"a":19,"b":23}'), '{"total":42}');

  // 2. Saved Flows: record -> save with --param -> run with different param + --where + --fields + --limit
  mb("flow", "record", "start");
  mb("open", `${base}/flow-app`);
  mb("fill", "#q", "cats");
  mb("click", "#go");
  mb("wait", "--text", "Alpha");
  mb("wait", "--idle");
  const saved = JSON.parse(mb("flow", "save", "item-search", "--param", "q=cats", "--json"));
  assert.equal(saved.preferredTier, "http");
  mb("flow", "record", "stop");

  const replayed = JSON.parse(mb("flow", "run", "item-search", "--param", "q=dogs", "--where", "status=open", "--fields", "id,title", "--limit", "1", "--json"));
  assert.equal(replayed.tier, "http");
  assert.equal(replayed.data.items.length, 1);
  assert.deepEqual(replayed.data.items[0], { id: 3, title: "Gamma" });
  assert.match(mb("flow", "list"), /item-search/);
  assert.match(mb("flow", "delete", "item-search"), /ok deleted/);

  mb("flow", "record", "clear");
  mb("eval", `document.body.innerHTML='<button id="old">Export CSV</button>';window.calls=0;document.querySelector('button').onclick=()=>++window.calls;true`);
  mb("flow", "record", "start", "--recover");
  mb("click", "#old");
  mb("flow", "record", "stop");
  const recorded = JSON.parse(mb("flow", "save", "rename", "--json"));
  assert.equal(recorded.steps[0].fingerprint.label, "Export CSV");
  mb("eval", `document.querySelector('button').id='new'`);
  mb("flow", "run", "rename");
  assert.equal(mb("eval", "window.calls"), "2");
  mb("flow", "delete", "rename");

  // 3. Live View HTTP + WebSocket security check
  const liveStart = mb("live", "start", "--port", "0");
  const m = /http:\/\/127\.0\.0\.1:(\d+)/.exec(liveStart);
  assert.ok(m, `unexpected live output: ${liveStart}`);
  const liveUrl = m[0];
  const okStatus = await fetch(`${liveUrl}/api/status`);
  assert.equal(okStatus.status, 200);
  // Cross-origin request must be rejected with 403!
  const evil = await fetch(`${liveUrl}/api/status`, { headers: { Origin: "http://evil.example" } });
  assert.equal(evil.status, 403);
  assert.match(mb("live", "stop"), /ok stopped/);

  // 4. `run` new helpers: fetch() + receipt() + tabKeep()
  const runOut = mb("run", `
    await goto(${JSON.stringify(`${base}/flow-app`)});
    const r = await fetch("/api/items?q=dogs");
    await tabKeep("frozen");
    return { status: r.status, count: JSON.parse(r.body).items.length, nav: receipt().navigated };
  `);
  const parsedRun = JSON.parse(runOut);
  assert.equal(parsedRun.status, 200);
  assert.equal(parsedRun.count, 2);
});

test("MCP flag injection protection, strict arg validation, local commands & full annotated screenshot", { skip }, () => {
  const input = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "browser_command", arguments: { argv: ["--allowed-domains", "*", "open", "https://example.com"] } } },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "browser_snapshot", arguments: { bogusKey: true } } },
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "browser_command", arguments: { argv: ["skills", "list"] } } },
    { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "browser_command", arguments: { argv: ["watch", "list", "--json"] } } },
    { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "browser_command", arguments: { argv: ["auth", "list", "--json"] } } },
    { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "browser_open", arguments: { url: `${base}/shadow-forms` } } },
    { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "browser_screenshot", arguments: { full: true, annotate: true } } },
  ].map((m) => JSON.stringify(m)).join("\n") + "\n";
  const out = execFileSync(process.execPath, [cli, "mcp"], { env, input, encoding: "utf8" }).trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(out[1].result.isError, true);
  assert.match(out[1].result.content[0].text, /cannot be passed via MCP/);
  assert.equal(out[2].result.isError, true);
  assert.match(out[2].result.content[0].text, /unexpected argument "bogusKey"/);
  assert.equal(out[3].result.isError, undefined);
  assert.match(out[3].result.content[0].text, /^watch\t/m);
  assert.equal(out[4].result.isError, undefined);
  assert.ok(Array.isArray(JSON.parse(out[4].result.content[0].text).watches));
  assert.equal(out[5].result.isError, undefined);
  assert.ok(Array.isArray(JSON.parse(out[5].result.content[0].text).profiles));
  assert.equal(out[7].result.isError, undefined);
  assert.equal(out[7].result.content[0].type, "image");
  assert.ok(out[7].result.content[1]?.text.includes("@"));
});

test("Full-page annotated screenshot works even without prior snapshot + CLI help & watch/auth flag hygiene", { skip }, async () => {
  // Full-page annotated screenshot directly after open (no prior snapshot!)
  mb("open", `${base}/shadow-forms`);
  const fullShot = join(home, "full-annot.png");
  const shotOut = mb("screenshot", fullShot, "--full", "--annotate");
  assert.match(shotOut, /^ok /);
  assert.match(shotOut, /\[\d+\] @\d+/);
  assert.ok(existsSync(fullShot));

  // Unknown flags rejected by watch and local auth commands
  const badWatch = mbRaw("watch", "list", "--bogus-flag");
  assert.equal(badWatch.status, 1);
  assert.match(badWatch.stderr, /unknown flag: --bogus-flag/);
  const badAuth = mbRaw("auth", "list", "--bogus-flag");
  assert.equal(badAuth.status, 1);
  assert.match(badAuth.stderr, /unknown flag: --bogus-flag/);

  // Repeatable flags (--param, --header) preserved by parseArgs
  const { parseArgs } = await import("../dist/commands.js");
  const p = parseArgs(["--param", "a=1", "--param", "b=2", "--header", "X-A: 1", "--header", "X-B: 2"]);
  assert.deepEqual(p.multi.param, ["a=1", "b=2"]);
  assert.deepEqual(p.multi.header, ["X-A: 1", "X-B: 2"]);

  // Modular skills catalog
  assert.match(mb("skills", "list"), /^core\t/m);
  assert.match(mb("skills", "list"), /^watch\t/m);
  assert.match(mb("skills", "list"), /^auth\t/m);
  assert.match(mb("skills", "list"), /^flows\t/m);
  assert.match(mb("skills", "get", "watch"), /Watch 2\.0/);

  // Zero broken flags or fallback descriptions across ALL canonical commands in help.ts
  const { commandHelp, commandNames } = await import("../dist/help.js");
  for (const name of commandNames()) {
    const h = commandHelp(name) || "";
    assert.doesNotMatch(h, /see the usage line above/, `help for ${name} has undocumented flag`);
    assert.doesNotMatch(h, /^\s+---[a-z]/m, `help for ${name} has bogus hyphen flag`);
  }
});

test("Native C11 thin client (36 KB) handles all v0.3 commands, TTY color UI & --json parity", { skip }, () => {
  const nativeBin = nativeBinaryPath(root, process.platform, process.arch);
  if (!nativeBin || !existsSync(nativeBin)) return;
  const runNative = (args, extraEnv = {}) =>
    execFileSync(nativeBin, args, { env: { ...env, MONAD_NODE_CLI: cli, ...extraEnv }, encoding: "utf8" });

  // Local / nodeOnly commands MUST work even while a warm daemon is running!
  assert.match(runNative(["doctor"]), /monad-browser doctor/);
  assert.match(runNative(["watch", "list"]), /etag-w|no watchers/);
  assert.match(runNative(["skills", "list"]), /^core\t/m);
  assert.match(runNative(["auth", "list"]), /dash|no auth profiles/);

  // Warm daemon command with FORCE_COLOR=1 returns daemon-rendered semantic ANSI UI!
  const colored = runNative(["url"], { FORCE_COLOR: "1", NO_COLOR: "", TERM: "xterm-256color" });
  assert.ok(colored.length > 0);
  const coloredClick = runNative(["open", `${base}/etag-page`], { FORCE_COLOR: "1", NO_COLOR: "", TERM: "xterm-256color" });
  assert.match(coloredClick, /\x1b\[/);

  // --json stays byte-clean even under FORCE_COLOR=1!
  const cleanJson = runNative(["snapshot", "--json"], { FORCE_COLOR: "1", NO_COLOR: "", TERM: "xterm-256color" });
  assert.doesNotMatch(cleanJson, /\x1b\[/);
  assert.equal(JSON.parse(cleanJson).kind, "full");
});

test("Issue #8: idle Chrome sleep, encrypted Tier 2 Bearer SPA fast-path, resource blocking, JSONL rotation & low-memory flags", { skip }, async () => {
  // 1. Low-memory flags helper
  const lm = lowMemoryArgs(192);
  assert.ok(lm.includes("--js-flags=--max-old-space-size=192"));
  assert.ok(lm.includes("--renderer-process-limit=2"));

  // 2. Idle Chrome sleep in lazyRenderer (powers `mb watch run`)
  const renderer = lazyRenderer(undefined, { browserIdleMs: 250, lowMemory: true });
  try {
    const html = await renderer.render(`${base}/etag-page`);
    assert.match(html, /<span id="v">/);
    assert.equal(renderer.isRunning(), true);
    await new Promise((r) => setTimeout(r, 450));
    assert.equal(renderer.isRunning(), false, "idle Chrome should close automatically after browserIdleMs");
    // Wakes transparently on next render
    const html2 = await renderer.render(`${base}/etag-page`);
    assert.match(html2, /<span id="v">/);
    assert.equal(renderer.isRunning(), true);
  } finally {
    await renderer.close();
  }

  // 3. Auto resource blocking in non-visual renderInContext (Image/Font/Media + Stylesheet for network:)
  const b = new Browser({ lowMemory: true });
  await b.start();
  try {
    await ctrl({ __resetAssets: true });
    const netRes = await b.renderInContext({
      url: `${base}/spa-bearer`,
      extractMode: "network",
      networkPattern: "**/api/bearer-metrics",
    });
    assert.equal(netRes.ok, true);
    assert.equal(netRes.networkHeaders?.authorization ?? netRes.networkHeaders?.Authorization, "Bearer spa-secret-tok-1");
    assert.ok((netRes.blockedResources ?? 0) >= 2, `expected blocked resources >= 2, got ${netRes.blockedResources}`);
    const hitsAfterNet = (await ctrl()).assetHits;
    assert.equal(hitsAfterNet.img, 0, "images must be blocked in non-visual network watch");
    assert.equal(hitsAfterNet.css, 0, "stylesheets must be blocked in network watch");

    // Stylesheet blocking fulfills with empty 200 text/css so webpack/Vite/Vue CSS chunk loaders never fire onerror (#11)
    await ctrl({ __resetAssets: true });
    const chunkRes = await b.renderInContext({
      url: `${base}/spa-css-chunk`, extractMode: "network", networkPattern: "**/api/bearer-metrics", waitFor: "css:#out",
    });
    assert.equal(chunkRes.ok, true);
    assert.equal(chunkRes.authExpired, undefined);
    assert.match(chunkRes.networkBody ?? "", /"value":42/);
    assert.equal((await ctrl()).assetHits.css, 0, "CSS chunk must be fulfilled without hitting origin server");

    // Visual mode keeps resources unblocked
    await ctrl({ __resetAssets: true });
    const visRes = await b.renderInContext({ url: `${base}/spa-bearer`, extractMode: "visual" });
    assert.equal(visRes.ok, true);
    assert.equal(visRes.blockedResources, 0);
    const hitsAfterVis = (await ctrl()).assetHits;
    assert.ok(hitsAfterVis.img >= 1 && hitsAfterVis.css >= 1, "visual watch must load images & stylesheets");
  } finally {
    await b.close();
  }

  // 4. Encrypted Tier 2 Bearer SPA fast-path (works EVEN with --render!) + automatic 401 refresh fallback
  mb("watch", "add", `${base}/spa-bearer`, "--name", "spa-bearer", "--render", "--extract", "network:**/api/bearer-metrics:value", "--every", "5m");
  // Token MUST NOT appear in plaintext in watches.json or in the encrypted cache file
  assert.doesNotMatch(readFileSync(join(home, "watches.json"), "utf8"), /spa-secret-tok-1/);
  const encAuthFile = join(home, "watch-cache", "spa-bearer.auth.enc.json");
  assert.equal(existsSync(encAuthFile), true);
  assert.doesNotMatch(readFileSync(encAuthFile, "utf8"), /spa-secret-tok-1/);
  // Second independent parity check completes promotion to Tier 2 direct HTTP (#20)
  mb("watch", "check", "spa-bearer", "--json");

  // Bump API value -> Tier 2 direct HTTP succeeds WITHOUT Chrome even though --render was set!
  await ctrl({ bearerValue: 99 });
  const t2 = JSON.parse(mb("watch", "check", "spa-bearer", "--json"));
  assert.equal(t2.fired.length, 1);
  assert.equal(t2.fired[0].tier, "api-http");
  assert.equal(t2.fired[0].next, "99");

  // Rotate Bearer token -> Tier 2 gets 401, automatically falls back to Tier 3 Chrome to capture new token!
  await ctrl({ bearerToken: "spa-secret-tok-2", bearerValue: 150 });
  const refreshed = JSON.parse(mb("watch", "check", "spa-bearer", "--json"));
  assert.equal(refreshed.errors.length, 0);
  assert.equal(refreshed.fired.length, 1);
  assert.equal(refreshed.fired[0].tier, "render");
  assert.equal(refreshed.fired[0].next, "150");
  // Confirm refreshed token parity on a second independent check before direct Tier 2 replay (#20)
  mb("watch", "check", "spa-bearer", "--json");

  // Next check uses the freshly captured encrypted Bearer token over Tier 2 api-http again!
  await ctrl({ bearerValue: 200 });
  const t2Again = JSON.parse(mb("watch", "check", "spa-bearer", "--json"));
  assert.equal(t2Again.fired.length, 1);
  assert.equal(t2Again.fired[0].tier, "api-http");
  assert.equal(t2Again.fired[0].next, "200");

  // 5. Bounded / rotated watch-logs/*.jsonl
  const rotEnv = { ...env, MONAD_WATCH_HISTORY_MAX_LINES: "5", MONAD_WATCH_HISTORY_MAX_BYTES: "4096" };
  for (let i = 0; i < 8; i++) {
    await ctrl({ bearerValue: 300 + i });
    execFileSync(process.execPath, [cli, "watch", "check", "spa-bearer", "--json"], { env: rotEnv, encoding: "utf8" });
  }
  const logLines = readFileSync(join(home, "watch-logs", "spa-bearer.jsonl"), "utf8").trim().split("\n").filter(Boolean);
  assert.ok(logLines.length <= 5, `expected rotated jsonl <= 5 lines, got ${logLines.length}`);
  assert.match(logLines[logLines.length - 1], /307/);

  // Removing watcher cleans up encrypted api auth file too
  mb("watch", "remove", "spa-bearer");
  assert.equal(existsSync(encAuthFile), false);
});

test("Profile snapshot safely copies auth files, skips Cache, and patches Preferences", () => {
  const fakeRoot = mkdtempSync(join(tmpdir(), "mb-prof-src-"));
  try {
    const def = join(fakeRoot, "Default");
    mkdirSync(join(def, "Cache"), { recursive: true });
    writeFileSync(join(fakeRoot, "Local State"), JSON.stringify({ profile: { info_cache: { Default: { name: "Work" } } } }));
    writeFileSync(join(def, "Cookies"), "sqlite-cookies");
    writeFileSync(join(def, "Cache", "huge.bin"), "skip-me");
    writeFileSync(join(def, "Preferences"), JSON.stringify({ profile: { exit_type: "Crashed", exited_cleanly: false } }));

    const snap = snapshotChromeProfile({
      browser: "Chrome", dirName: "Default", displayName: "Work", userDataDir: fakeRoot, profilePath: def,
    });
    try {
      assert.equal(readFileSync(join(snap.userDataDir, "Default", "Cookies"), "utf8"), "sqlite-cookies");
      assert.equal(existsSync(join(snap.userDataDir, "Default", "Cache")), false);
      const prefs = JSON.parse(readFileSync(join(snap.userDataDir, "Default", "Preferences"), "utf8"));
      assert.equal(prefs.profile.exit_type, "Normal");
      assert.equal(prefs.profile.exited_cleanly, true);
    } finally {
      rmSync(snap.userDataDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(fakeRoot, { recursive: true, force: true });
  }
});
