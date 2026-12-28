<div align="center">

<img src="assets/banner.svg" alt="monad-browser — zero-dependency headless browser CLI for AI agents" width="100%"/>

### Zero-dependency headless browser CLI, Site Crawler, Web Auditor, Chaos/VCR Engine & Watch 2.0 daemon — built on raw Chrome DevTools Protocol.

No Playwright. No Puppeteer. One warm daemon, a **26–36 KB C11 native thin client** (~2 ms warm calls), compact accessibility snapshots with stable `@N` refs, and **zero runtime dependencies**.

[![version](https://img.shields.io/badge/release-v0.3.5-2563eb?style=flat-square)](#release-notes)
[![node](https://img.shields.io/badge/node-%E2%89%A5%2022-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![deps](https://img.shields.io/badge/runtime%20deps-0-10b981?style=flat-square)](#why-monad-browser)
[![protocol](https://img.shields.io/badge/protocol-raw%20CDP-6366f1?style=flat-square)](#architecture)
[![mcp](https://img.shields.io/badge/MCP-14%20lean%20tools-8b5cf6?style=flat-square)](#mcp-server--agent-skills)
[![license](https://img.shields.io/badge/license-MIT-64748b?style=flat-square)](LICENSE)

[Quick Start](#quick-start) · [What's New in v0.3.5](#whats-new-in-v035) · [Crawl & Map](#site-mapping--llm-corpus-crawling) · [Live Audit](#live-web-auditing-a11y--security--seo--perf) · [Mock & Chaos](#network-mocking-chaos--offline-vcr-replay) · [CI Assert](#zero-install-smoke-tests--ci-assertions) · [Watch 2.0 & systemd](#watch-20--hardened-non-root-systemd-daemon) · [Auth Vault](#encrypted-auth-vault--security) · [Benchmarks](#benchmarks) · [CLI Reference](#command-reference)

</div>

---

## What's New in v0.3.5

| Pillar | Capabilities |
| --- | --- |
| **Site Mapping & Crawling** | `mb map` + `mb crawl` — zero-dep local Firecrawl alternative via `robots.txt`, XML sitemaps, `llms.txt` & links, HTTP-first with automatic Chrome SPA fallback, `--out-dir` Markdown corpus, and `--jsonl` streaming. |
| **Live Web Auditing** | `mb audit` — single-pass A11y, Security Headers/Cookies, SEO & Performance audit (0–100 grade) with `--markdown` PR reports and `--fail-under` / `--fail-on` CI gates. |
| **Network Mock, Chaos & VCR** | `mb mock` & `mb chaos` — proxy-free CDP response mocking, seeded latency/failure chaos (`--seed 42`), and secret-redacted VCR record → offline `--strict` replay. |
| **Declarative CI Smoke Tests** | `mb assert` — zero-install inline checks or multi-step JSON specs with `--junit` XML, `--screenshot-on-fail`, and Auth Vault support. |
| **Non-Root Watch Isolation (#31)** | `sudo mb watch install-service` / `uninstall-service` + `scripts/install-watch-systemd.sh` — isolated `monad` user (`/var/lib/monad-browser`, `0700`), hardened `systemd` unit, root startup warning, and root-to-`monad` migration guide. |
| **Core Engine & Security** | `SnapshotIndex` partial AX patching (`~2.25×` faster edits), token-budgeted `snapshot --focus/--budget`, `mb query` (with self-selector), event-driven `mb observe --jsonl`, `mb watch export/import/explain`, `mb auth rotate-key`, `mb doctor --fix --json`, and redacted `FlightRecorder` traces. |

---

## Quick Start

```sh
npm i -g monad-browser
mb open news.ycombinator.com -s
```

Or build from source:

```sh
git clone https://github.com/batuhanozkose/monad-browser
cd monad-browser
npm install && npm run build && npm run build:native:host
npm link
```

> **Browser auto-discovery:** Automatically finds Chrome, Chromium, Brave, Edge, Arc, or Vivaldi (including Playwright/Puppeteer caches), or downloads Chrome for Testing on demand with `mb install`. Override with `MONAD_CHROME=/path/to/chrome`.

<p align="center"><img src="assets/terminal-quickstart.svg" alt="mb open, mb snapshot -i, mb click @17 -s" width="100%"/></p>

### 30-Second Tour

```sh
# 1. Drive a real browser with compact @refs and diff snapshots
mb open example.com
mb snapshot -i --focus checkout --budget 300
mb click @7 -s

# 2. Extract structured JSON in one round trip or stream live DOM changes
mb query article --field title=h2 --field url=a@href --limit 20
mb observe --selector '#status' --count 3 --jsonl

# 3. Map & crawl a docs site into clean Markdown (zero Chrome for static HTML, auto-Chrome for SPAs)
mb map https://docs.example.com --include '*/docs/*'
mb crawl https://docs.example.com --max-pages 30 --out-dir ./corpus

# 4. Audit A11y + Security + SEO + Perf or run a zero-install CI smoke test
mb audit https://example.com --fail-under 85 --markdown
mb assert https://example.com --status 200 --visible h1 --no-console-errors --junit report.xml

# 5. Simulate flaky APIs or replay recorded traffic offline
mb chaos '**/api/*' --fail-rate 0.2 --status 503 --latency 200ms..1500ms --seed 42
```

---

## Why monad-browser

| Feature | monad-browser | Typical Browser Wrappers |
| --- | --- | --- |
| **Runtime dependencies** | **0** (Node stdlib + optional 26–36 KB C11 client) | Hundreds of packages / 300+ MB |
| **Warm command latency** | **~2–5 ms** via local socket + C11 thin client | 80–300 ms per CLI invocation |
| **Snapshot token cost** | **47k** full / **17k** `-i` (95–100% retention) | 109k–202k tokens on same pages |
| **MCP schema overhead** | **~1.3k tokens** (14 lean tools) | 3.7k–12.7k tokens |
| **Beyond click/fill** | Built-in **Crawler**, **Auditor**, **Chaos/VCR**, **Smoke Runner**, **Watch 2.0**, **AES-256-GCM Vault** | Separate paid SaaS or 5+ extra tools |

---

## Architecture

```mermaid
flowchart LR
  subgraph Clients["Interfaces (Zero Runtime Deps)"]
    CLI["C11 / Go Thin Client (26-36 KB)\n~2 ms warm calls"]
    MCP["MCP Server (mb mcp)\n14 lean tools"]
    SDK["TypeScript / JS SDK\nimport from monad-browser"]
  end

  subgraph Engine["monad-browser Core"]
    HTTP["Zero-Chrome HTTP Engine\nread · map · crawl · Watch Tier 1/2"]
    DAEMON["Warm Session Daemon\nSnapshotIndex · Query · Observe\nMock/Chaos/VCR · Audit · Assert"]
    VAULT["AES-256-GCM Auth Vault\n0700 state · 0600 .vault-key"]
  end

  CHROME["Headless Chrome / Chromium\nRaw CDP + Isolated BrowserContexts"]

  CLI --> HTTP
  CLI --> DAEMON
  MCP --> DAEMON
  SDK --> DAEMON
  DAEMON --> VAULT
  HTTP --> VAULT
  DAEMON <-->|"Raw CDP WebSocket"| CHROME
  HTTP -.->|"Auto SPA Fallback"| CHROME
```

---

## Agent Automation & Core Engine

### Snapshots, Token Budgets & Structured Queries

- **`-i` (interactive)** keeps only actionable controls with stable `@N` refs that self-heal by role + accessible name across re-renders.
- **`-d` / `-s` (diff)** returns only changed lines under their parent via a bounded linear-space Myers diff.
- **`--focus <terms> --budget <tokens>`** ranks snapshot nodes by task relevance under an explicit token cap (`--priority interactive|content`).
- **`SnapshotIndex` partial AX patching** serves local `aria-label` updates via `Accessibility.getPartialAXTree` with zero full-tree rebuilds (~2.25× faster).
- **`mb query`** extracts structured JSON arrays in a single CDP round trip (`--field title=h2 --field href=a@href`, plus `.` / `self` / root self-matching).
- **`mb observe --jsonl`** streams event-driven `MutationObserver` + CDP binding updates with bounded backpressure and dropped-event counters.
- **`mb run`** executes multi-step JS plans in one turn; **`mb flow`** records and replays tiered HTTP → in-page `fetch()` → opt-in UI recovery (`--recover`).

```sh
mb open https://news.ycombinator.com
mb snapshot -i --focus "Show HN" --budget 400 --profile
mb query tr.athing --field title=.titleline>a --field url=.titleline>a@href --limit 10
mb observe --selector '#live-price' --count 5 --timeout 10000 --jsonl
mb run 'await goto("example.com"); return await title()'
```

---

## Site Mapping & LLM Corpus Crawling

A completely local, zero-cost alternative to cloud crawl APIs—powered by `robots.txt`, nested XML `<sitemapindex>` / `<urlset>`, `/llms.txt`, and HTML link extraction.

```sh
# 1. Fast URL discovery without launching Chrome
mb map https://docs.example.com --include '*/docs/*' --exclude '*/changelog/*' --json

# 2. Crawl into a clean Markdown corpus (HTTP-first; automatically renders JS/SPA shells in Chrome)
mb crawl https://docs.example.com \
  --max-pages 50 --depth 3 --concurrency 4 \
  --render-mode auto \
  --out-dir ./docs-corpus

# 3. Stream pages as JSONL directly into a RAG / indexing pipeline
mb crawl https://docs.example.com --max-pages 20 --jsonl | jq -r '.title'

# 4. Crawl login-protected internal docs using the encrypted Auth Vault
mb crawl https://internal.company.com/docs --auth corp-sso --out-dir ./internal-corpus
```

- **Canonical deduplication** strips `#fragments`, tracking parameters (`utm_*`, `fbclid`, `gclid`, `ref`), and collapses duplicate `<link rel="canonical">` pages.
- **2-tier extraction:** Static HTML and `text/markdown` stay on zero-Chrome HTTP; empty SPA roots (`<div id="root"></div>`, `__NEXT_DATA__`) automatically fall back to an isolated Chrome `BrowserContext` (`--render-mode auto|always|never`).
- **`--out-dir`** emits numbered `.md` files with YAML frontmatter (`url`, `title`, `fetchedAt`, `tier`, `depth`) plus a machine-readable `index.json` manifest.

---

## Live Web Auditing (A11y · Security · SEO · Perf)

Inspect any URL (in a clean isolated context) or your active browser tab in one CDP pass—returning a 0–100 score, letter grade (`A`–`F`), category breakdown, and actionable findings.

```sh
# Audit a URL and fail CI if score drops below 85
mb audit https://app.example.com --fail-under 85 --fail-on error

# Audit only Accessibility + Security and emit a PR-ready Markdown table
mb audit https://app.example.com --only a11y,security --markdown

# Audit behind login via Auth Vault, or audit the currently open tab
mb audit https://app.example.com/dashboard --auth my-dash --json
mb audit
```

| Category | Weight | Checks Performed |
| --- | ---: | --- |
| **`a11y`** | 30% | `<html lang>`, missing `<img alt>`, unnamed interactive controls (DOM + CDP AX tree), duplicate `id`, focusable elements inside `aria-hidden="true"`, skipped heading hierarchy, disabled pinch-to-zoom. |
| **`security`** | 30% | `Content-Security-Policy`, `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `X-Frame-Options` / `frame-ancestors`, `Referrer-Policy`, HTTPS mixed content, weak cookie flags (values never printed), `target="_blank"` tabnabbing. |
| **`seo`** | 20% | `<title>` presence/length, `<meta name="description">`, `<meta name="viewport">`, `<h1>`, `<link rel="canonical">`, OpenGraph metadata, invalid JSON-LD blocks. |
| **`perf`** | 20% | Runtime console errors & uncaught exceptions, failed / 4xx / 5xx requests, DOM node count, TTFB, load timing, total transfer size, CLS & LCP. |

---

## Network Mocking, Chaos & Offline VCR Replay

Simulate slow/failing backends, stub JSON fixtures, or record live traffic and replay it completely offline—**no mitmproxy, no self-signed TLS certificates**.

```sh
# 1. Stub an endpoint from a local fixture file with 300 ms latency
mb open https://app.example.com
mb mock add '**/api/items' --file ./fixtures/items.json --status 200 --delay 300ms

# 2. Seeded chaos engineering: fail 25% of API calls with HTTP 503 + random 200..1500 ms jitter
mb chaos '**/api/*' --fail-rate 0.25 --status 503 --latency 200ms..1500ms --seed 42

# 3. Record live API responses to a secret-scrubbed VCR fixture (strips Authorization, Cookie, Set-Cookie)
mb mock record start '**/api/*' --out ./fixtures/session.mock.json
mb reload
mb mock record stop

# 4. Replay completely offline (--strict returns 404 for unrecorded API calls)
mb mock replay ./fixtures/session.mock.json --strict
mb mock list --json
mb mock clear
```

---

## Zero-Install Smoke Tests & CI Assertions

Run real headless-Chrome smoke tests in CI without installing Playwright, Cypress, or Jest—with native **JUnit XML** reports and automatic **failure screenshots**.

### Inline CLI Check

```sh
mb assert https://shop.example.com \
  --status 200 \
  --title-contains "Monad Shop" \
  --visible "h1" --visible "#checkout" \
  --count ".product-card>=3" \
  --text-contains "In Stock" \
  --no-console-errors --no-failed-requests \
  --max-ms 3000 \
  --screenshot-on-fail ./artifacts/fail.png \
  --junit ./artifacts/smoke.xml
```

### Multi-Step Declarative Spec (`smoke.mb.json`)

```json
{
  "name": "checkout-smoke",
  "baseUrl": "https://shop.example.com",
  "auth": "staging-user",
  "timeoutMs": 15000,
  "steps": [
    { "open": "/products" },
    { "name": "catalog loaded", "assert": { "status": 200, "visible": ".product-card", "count": { ".product-card": ">= 1" }, "noConsoleErrors": true } },
    { "fill": { "target": "#buyer", "value": "ada@example.com" } },
    { "click": "#buy" },
    { "wait": { "text": "Order confirmed" } },
    { "name": "confirmation", "assert": { "textContains": "Order confirmed", "textNotContains": "Error", "noFailedRequests": true } }
  ]
}
```

```sh
mb assert --spec ./smoke.mb.json --junit ./reports/checkout.xml --screenshot-on-fail ./reports/fail.png
```

---

## Watch 2.0 & Hardened Non-Root `systemd` Daemon

Monitor pages, authenticated dashboards, JSON APIs, visual charts, RSS/Atom feeds, and GitHub releases with a **3-tier execution engine**:

1. **Tier 1 (Zero Chrome):** Conditional HTTP + `ETag`/`304` + built-in CSS/JSON/RSS/Release extractors.
2. **Tier 2 (Auto-Promoted Direct API):** `network:<glob>[:<path>]` verifies two independent GET parity matches against rendered values, stores captured headers encrypted in AES-256-GCM, revalidates hourly, and auto-demotes to rendering on drift.
3. **Tier 3 (Isolated Chrome Context):** Auto-blocks images/fonts/media (and fulfills `network:` stylesheets with empty `200 text/css` so SPA chunk loaders never break), with `--wait-for`, `--script`, `visual:#chart`, `--auth-check`, and `--auto-reauth`.

```sh
mb watch test https://dashboard.example.com/metrics --auth my-dash --render --extract 'css:#kpi'
mb watch add https://dashboard.example.com/metrics --name revenue \
  --auth my-dash --auto-reauth --extract 'network:**/api/metrics:data.revenue' \
  --condition 'delta > 10%' --confirm 2 --cooldown 30m --every 5m \
  --notify https://hooks.slack.com/services/... --exec './on-change.sh'

mb watch list
mb watch explain revenue --json          # inspect tier, fallbackReason, backoff, cooldown
mb watch export --output watches.json    # portable secret-free backup
mb watch import watches.json --overwrite
```

### Hardened Non-Root `systemd` Service (Linux)

> **Security:** Never run `mb watch run` as `root` (`HOME=/root`). All state lives inside `~/.monad-browser`, so `monad-browser` isolates cleanly under a dedicated unprivileged `monad` user. Starting `mb watch run` as `root` emits a startup warning to `stderr`.

```sh
# Preview the hardened systemd unit without modifying the host
mb watch install-service --print

# Create system user `monad` (/var/lib/monad-browser, mode 0700), install unit, enable & start
sudo mb watch install-service

# Manage watchers owned by the `monad` service user
sudo -u monad HOME=/var/lib/monad-browser mb watch list
sudo -u monad HOME=/var/lib/monad-browser mb watch logs

# Remove the systemd unit cleanly (preserves user & state directory)
sudo mb watch uninstall-service
```

An equivalent standalone shell installer ships at [`scripts/install-watch-systemd.sh`](scripts/install-watch-systemd.sh). Both refuse `--user root` / `/root` and install a hardened unit with `User=monad`, `Group=monad`, `NoNewPrivileges=true`, `PrivateTmp=true`, `ProtectSystem=strict`, `ProtectHome=true`, `ReadWritePaths=/var/lib/monad-browser`, `ProtectKernelTunables=true`, `ProtectKernelModules=true`, `ProtectControlGroups=true`, `LockPersonality=true`, `RestrictSUIDSGID=true`, `RestrictRealtime=true`, and `UMask=0077`.

<details>
<summary><strong>Migrating an existing <code>root</code> watch installation to <code>monad</code> (zero data loss)</strong></summary>

```sh
# 1. Stop any existing root watch service or background daemon
sudo systemctl stop monad-browser-watch.service 2>/dev/null || true
sudo mb stop --all 2>/dev/null || true

# 2. Create the isolated `monad` user and hardened unit (without starting yet)
sudo mb watch install-service --no-enable

# 3. Copy state preserving vault keys & watches, strip stale sockets/locks, tighten permissions
sudo cp -a /root/.monad-browser /var/lib/monad-browser/.monad-browser
sudo rm -f /var/lib/monad-browser/.monad-browser/*.sock \
           /var/lib/monad-browser/.monad-browser/*.pid \
           /var/lib/monad-browser/.monad-browser/*.lock
sudo chown -R monad:monad /var/lib/monad-browser
sudo chmod 700 /var/lib/monad-browser /var/lib/monad-browser/.monad-browser
sudo chmod 600 /var/lib/monad-browser/.monad-browser/.vault-key 2>/dev/null || true

# 4. Verify watchers & vault metadata (and optionally rotate the vault encryption key)
sudo -u monad HOME=/var/lib/monad-browser mb watch list
sudo -u monad HOME=/var/lib/monad-browser mb auth list
sudo -u monad HOME=/var/lib/monad-browser mb auth rotate-key
sudo -u monad HOME=/var/lib/monad-browser mb doctor --fix

# 5. Enable & start the hardened service
sudo systemctl enable --now monad-browser-watch.service
sudo journalctl -u monad-browser-watch.service -n 50 --no-pager

# 6. Once verified, remove the legacy root directory:
# sudo rm -rf /root/.monad-browser
```

</details>

---

## Encrypted Auth Vault & Security

Credentials, session cookies, and captured API tokens are encrypted at rest with **AES-256-GCM** (`~/.monad-browser/vault/`, key at `.vault-key` mode `0600`) and never enter LLM context or `watches.json`.

```sh
# Interactive SSO / 2FA / Passkey session capture (opens real window for human login)
mb auth capture my-dash https://dashboard.example.com --wait-url '**/dashboard*'

# Store credentials safely without shell history leaks
echo "$PASSWORD" | mb auth save my-dash --url https://dashboard.example.com/login --username me --password-stdin

# Rotate .vault-key and atomically re-encrypt all vault profiles & watch API auth caches
mb auth rotate-key

# Diagnose Chrome, state permissions (0700 / 0600), root usage, stale sockets, and config
mb doctor --fix --json

# Domain containment for untrusted agent runs
mb --allowed-domains "example.com,*.example.com" open https://example.com
```

---

## MCP Server & Agent Skills

`mb mcp` exposes **14 lean stdio tools** (~1.3k schema tokens) sharing the same warm browser session as the CLI—including `browser_command` forwarding for `query`, `observe`, `map`, `crawl`, `audit`, `mock`, `chaos`, `assert`, `watch`, `flow`, `doctor`, and `skills`.

```sh
# Claude Code
claude mcp add monad-browser -- mb mcp

# Install version-matched coding-agent skills
mb install-skill --project
mb skills list && mb skills get watch
```

---

## Programmatic TypeScript / JS SDK

```ts
import {
  Browser, mapSite, crawlSite, runPageAudit, runAssertSpec,
  addWatch, loginWithVault, rotateVaultKey,
} from "monad-browser";

const urls = await mapSite("https://docs.example.com", { include: ["*/docs/*"] });
const corpus = await crawlSite("https://docs.example.com", { maxPages: 20, render: "auto" });

const browser = new Browser();
await browser.start();
try {
  const audit = await runPageAudit(browser, { url: "https://example.com" });
  const smoke = await runAssertSpec(browser, {
    name: "homepage",
    steps: [
      { open: "https://example.com" },
      { assert: { status: 200, visible: "h1", noConsoleErrors: true } },
    ],
  });
  console.log({ urls: urls.total, pages: corpus.succeeded, audit: audit.score, smoke: smoke.passed });
} finally {
  await browser.close();
}
```

---

## Benchmarks

Full methodology, harnesses, and raw data live in **[BENCHMARK.md](BENCHMARK.md)** and [`bench/`](bench/).

<p align="center"><img src="assets/bench-snapshot.svg" alt="Full-page snapshot token cost" width="100%"/></p>

<table>
<tr>
<td width="50%"><img src="assets/bench-interactive.svg" alt="Interactive-only snapshot token cost" width="100%"/></td>
<td width="50%"><img src="assets/bench-mcp.svg" alt="MCP tool-definition schema tokens" width="100%"/></td>
</tr>
</table>

<p align="center"><img src="assets/bench-latency.svg" alt="Warm latency by operation" width="100%"/></p>

<p align="center"><img src="assets/bench-retention.svg" alt="Information retention" width="100%"/></p>

**Key local v0.3.5 engine improvements** (see [BENCHMARK.md](BENCHMARK.md)):
- Incremental `SnapshotIndex` partial AX update: **5.47 ms** vs **12.30 ms** full snapshot (**~2.25× faster**).
- `checkWatches("all")` across 100 unchanged HTTP watches: **113.99 ms** (down from 355.11 ms, 4× fewer atomic file replacements).
- Bounded linear-space Myers diff on 2k disjoint lines: **p50 0.61 ms**; ranked 2k-line snapshot under 500-token budget: **p50 2.26 ms**.

---

## Command Reference

Run `mb --help` for the 13-line quick map, `mb help --all` for every command, or `mb <command> --help` for detailed flags.

| Group | Commands |
| --- | --- |
| **Page** | `open` · `back` · `forward` · `reload` · `wait` · `snapshot` · `click` · `fill` · `type` · `press` · `select` · `check` · `uncheck` · `hover` · `scroll` · `scrollintoview` · `focus` · `highlight` · `drag` · `upload` · `choose-files` · `download` · `pdf` |
| **Inspect & Crawl** | `text` · `read` · `map` · `crawl` · `audit` · `assert` · `query` · `get` · `is` · `find` · `eval` · `run` · `flow` · `webmcp` · `console` · `network` · `cookies` · `storage` · `dialog` · `cdp` · `diff` · `tabs` · `tab` · `url` |
| **Emulate & Auth** | `set` · `block` · `screenshot` · `state` · `auth` (`capture`, `save`, `login`, `save-session`, `list`, `show`, `delete`, `rotate-key`) · `profiles` |
| **Watch 2.0** | `watch add` · `test` · `list` · `check` · `pause` · `resume` · `edit` · `remove` · `logs` · `explain` · `history` · `export` · `import` · `run` · `install-service` · `uninstall-service` |
| **Debug & Chaos** | `live` · `observe` · `mock` (`add`, `chaos`, `list`, `remove`, `clear`, `record`, `replay`) · `chaos` · `profiler` · `trace` · `keyboard` · `keydown` · `keyup` · `mouse` |
| **Daemon & Meta** | `start` · `stop` · `status` · `sessions` · `install` · `doctor` · `mcp` · `skills` · `install-skill` |

<details>
<summary><strong>Environment variables & configuration</strong></summary>

| Variable | Default | Purpose |
| --- | --- | --- |
| `MONAD_HOME` | `~/.monad-browser` | State directory (sockets, pids, vault, watches, flows, browsers) |
| `MONAD_SESSION` | `default` | Active session name |
| `MONAD_CHROME` | auto-detected | Path to Chrome / Chromium / Edge / Brave binary |
| `MONAD_ENCRYPTION_KEY` | `~/.monad-browser/.vault-key` | 32-byte hex/base64 AES-256-GCM key for Auth Vault |
| `MONAD_ALLOWED_DOMAINS` | unset | Comma-separated host containment allowlist |
| `MONAD_LOW_MEMORY` | `0` | Launch Chrome with low-RAM V8 & renderer caps |
| `MONAD_WATCH_BROWSER_IDLE_MS` | `60000` | Close idle Chrome in `watch run` / watch-only daemon (`60s`, `5m`, `0`, `off`) |
| `MONAD_WATCH_NOTIFY_URL` | unset | Default webhook URL for `watch add --notify` |
| `MONAD_WARM_CONTEXTS` | `0` | Opt-in prewarmed isolated `BrowserContext` pool size |
| `MONAD_NO_SANDBOX` | `0` | Force `--no-sandbox` when launching Chrome in containers |

Project defaults can also be placed in `monad-browser.json` or `~/.monad-browser/config.json`.

</details>

---

## Development & Release Notes

```sh
npm run typecheck         # tsc --noEmit
npm run build             # tsc -> dist/
npm run build:native:host # compile 26-36 KB C11 thin client
npm test                  # unit, UI, Watch, SDK, Crawl, Audit, Mock/VCR, Assert & Chrome E2E
npm run bench:gate        # correctness-gated kernel latency benchmarks
```

### Release Notes

- **v0.3.5** — Local `mb map` & `mb crawl` (HTTP-first + Chrome SPA fallback), `mb audit` (A11y/Security/SEO/Perf + CI gate), `mb mock` & `mb chaos` (seeded chaos + secret-scrubbed VCR record/offline replay), `mb assert` (declarative smoke tests + JUnit XML + screenshot-on-fail), hardened non-root `monad` `systemd` isolation (`mb watch install-service` / `uninstall-service`, `scripts/install-watch-systemd.sh`, root startup warning), `mb watch export/import/explain`, `mb auth rotate-key`, `mb doctor --fix --json`, `SnapshotIndex` partial AX patching, token-budgeted ranked snapshots, `mb query`, event-driven `mb observe --jsonl`, opt-in flow recovery, and redacted `FlightRecorder` traces.
- **v0.3.4** — SPA-safe empty `200 text/css` stylesheet fulfillment for `network:` watches and per-watcher `--no-block-resources` / `--block-resources`.
- **v0.3.3** — `--browser-idle 60s` idle Chrome sleep, foreground `watch run` scheduler lease takeover, idle tick write elimination, and baseline x86-64 Linux binaries.
- **v0.3.0** — C11 native thin client, Watch 2.0, AES-256-GCM Auth Vault, Saved Flows, WebMCP, Live View, Shadow DOM piercing, and programmatic TypeScript SDK.

---

## License

[MIT](LICENSE) © Batuhan Özköse. See [NOTICE](NOTICE) — `monad-browser` ships zero third-party runtime dependencies.
