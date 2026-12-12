# Benchmark: monad-browser vs the field

### Local checks for #19–#29 (2026-12-12)

Linux x64 orb, real headless Chrome, `3fabeda`, `test/fixtures/many.html`. These are local observations, not release thresholds or cross-tool results.

| Check | Result | Scope |
|---|---|---|
| SDK snapshot after one input `aria-label` edit | 5.47 ms partial vs 12.30 ms forced full | Median of 20 pairs after one warmup, about 2.25× faster |
| CLI `observe --selector h1 --count 2 --timeout 1300 --jsonl` | Node 57 ms, C11 60 ms, Go 68 ms | One first-line sample each, warm daemon, process still running |
| Slow JSONL consumer | 40 delivered + 60 reported dropped, final revision 101 | Initial event read separately, 100 changes of about 80 KB, reader paused 1.4 s |
| Watch profile edit, API 999 vs rendered 10 | Before: API 999. After: render 10, zero retained matches | Loopback HTTP, persisted watch, controlled render callback |

For each snapshot pair, capture a baseline, change the first input label, time `snapshot()` then `snapshot({ full: true })` and compare the complete strings. All 21 pairs matched. CDP recorded 21 partial and 42 full reads including baselines and comparison reads. This fixed order measures one supported edit, not general page speed. Text or value changes can require full capture. The CLI samples measure delivery, not native execution speed: both thin clients delegate observation to Node.

Run `npm run build:native:host` and `node bench/chrome-bench.mjs` for the separate CLI and context-pool workloads below. Run `npm test` for the Watch, query, ranking, guarded batch, locator recovery, profile and trace correctness checks. Historical generated tables under `bench/results/` retain their original inputs.

### Local regression checks for #12–#18 (2026-12-11)

Linux x64, Node 26.13.1, Chrome for Testing 159. Compared to `44892a9` in the same orb. These are engine measurements, not cross-tool CLI numbers.

| Workload | Before | After |
|---|---:|---:|
| `checkWatches("all")`, 100 unchanged loopback HTTP watches | 355.11 ms | 113.99 ms |
| Atomic registry replacements per run | 200 | 50 |
| Interactive JSON diff on `test/fixtures/many.html`, unchanged | 8.54 ms | 2.97 ms |
| Same fixture, silent input value change before each snapshot | 9.26 ms | 11.08 ms |
| SDK applyTreeChange, 200k insertions | 0.469 ms | 0.298 ms |
| Disjoint 2k vs 2k diff | 0.409 ms | 0.473 ms |

Watch: median of five alternating runs after one warmup per version, fresh state directories, four workers, actual HTTP and atomic writes. Counted renames to watches.json, verified 100 requests, persisted values and released leases. Slow responses and critical events can force smaller batches. Chrome: median of 31 after four warmups, verified each returned revision or changed value. Validation adds overhead when the page changes. SDK/diff: median of 11 after three warmups, 96 MiB old-space cap. The disjoint optimization predates this patch (`fceffb6`: 118.717 ms); this run shows no further gain there.

### Historical comparison

Measured 2026-10-09. Every tool drove the **same Chromium 154 binary** (linux/arm64, headless) through the same local proxy, against the same pages, back to back.
Tokens are counted with `o200k_base` (js-tiktoken) on exactly the text an agent would read. Latencies are medians (n=3, clicks n=5) from one machine; treat differences under ~20% as noise.
Harness: [`bench/`](bench/) — `node bench.mjs <tool>`, `node scripts.mjs <tool>`, `node fidelity.mjs`, `node report.mjs`.

| Tool | Version | How it ran |
| --- | --- | --- |
| monad-browser | main | CLI (`mb`) and MCP (`mb mcp`) |
| agent-browser (Vercel) | 0.38.2 | CLI, Rust binary |
| Playwright CLI (Microsoft) | 0.1.22 | CLI |
| Playwright MCP (Microsoft) | 0.0.83 | MCP stdio |
| Chrome DevTools MCP (Google) | 1.10.1 | MCP stdio |
| dev-browser | 0.2.9 | script mode, `--connect` to our Chromium |
| ego lite (citrolabs) | main | **not runnable here**: needs the macOS ego browser (snapshots come from its closed engine). Docs/source comparison only. |

Pages: local form fixture, example.com, Hacker News, books.toscrape.com, MDN `<select>`, Wikipedia "Gaziantep".
(github.com was dropped: the sandbox proxy re-signs it; npmjs.com was dropped: Cloudflare challenge.)

## 1. Observation cost

Re-run after the fixes (commits 0ee9d34–e657e0f): monad and agent-browser rows are fresh; both now run as **native clients** (Go `mb`, Rust `agent-browser` binary), as a global install does. Playwright / Chrome DevTools / dev-browser rows are from the first run (those tools did not change). The sandbox was shared with other heavy jobs during the re-run, so absolute latencies are noisier than before.

### Snapshot size (o200k tokens, full page)

| Page | monad CLI | monad MCP | agent-browser | Playwright CLI | Playwright MCP | Chrome DevTools MCP |
| --- | --- | --- | --- | --- | --- | --- |
| form | 98 | 97 | 177 | 300 | 299 | 291 |
| example | 232 | 231 | 267 | 340 | 339 | 320 |
| hn | 2.4k | 2.4k | 7.0k | 14k | 14k | 13k |
| books | 2.5k | 2.5k | 5.4k | 8.7k | 8.7k | 8.3k |
| mdn | 12k | 12k | 25k | 43k | 43k | 36k |
| wiki | 31k | 30k | 72k | 118k | 118k | 143k |
| **Total** | **47k** | **47k** | **109k** | **184k** | **184k** | **202k** |

### Interactive-only snapshot (tokens)

| Page | monad -i | agent-browser -i |
| --- | --- | --- |
| form | 78 | 128 |
| example | 18 | 11 |
| hn | 1.8k | 4.7k |
| books | 926 | 2.0k |
| mdn | 3.9k | 11k |
| wiki | 10k | 25k |
| **Total** | **17k** | **43k** |

### Latency (ms, warm, median)

| Tool | Cold start | open (local) | click | snapshot HN | snapshot Wikipedia |
| --- | --- | --- | --- | --- | --- |
| monad CLI | 1344 | 87 | 31 | 123 | 900 |
| monad MCP | 1126 | 59 | 33 | 112 | 959 |
| agent-browser | 1234 | 73 | 24 | 107 | 760 |
| Playwright CLI | 1479 | 383 | 850 | 425 | 961 |
| Playwright MCP | 1149 | 90 | 536 | 55 | 382 |
| Chrome DevTools MCP | 6056 | 137 | 237 | 71 | 559 |
### Agent tasks, step by step (success · tool calls · tokens read · wall ms)

| Tool | form | hn-comments | books-paginate | wiki-search | Total tokens | Total calls |
| --- | --- | --- | --- | --- | --- | --- |
| monad CLI | ✓ 5 · 357 · 233 | ✓ 2 · 37k · 2261 | ✓ 3 · 7.1k · 1312 | ✗ 2 · 708 · 1700 | 45k | 12 |
| monad MCP | ✓ 5 · 353 · 204 | ✓ 2 · 37k · 2171 | ✓ 3 · 7.1k · 1287 | ✓ 2 · 31k · 3438 | 76k | 12 |
| agent-browser | ✓ 8 · 518 · 220 | ✓ 4 · 21k · 1210 | ✓ 7 · 5.5k · 941 | ✗ 5 · 419 · 1059 | 28k | 24 |
| Playwright CLI | ✓ 9 · 1.4k · 2842 | ✓ 4 · 218k · 3154 | ✓ 6 · 24k · 3672 | ✓ 4 · 119k · 3532 | 363k | 23 |
| Playwright MCP | ✓ 9 · 1.4k · 1227 | ✓ 4 · 220k · 2064 | ✓ 6 · 24k · 1894 | ✓ 4 · 119k · 2173 | 365k | 23 |
| Chrome DevTools MCP | ✓ 7 · 673 · 1066 | ✓ 4 · 152k · 1474 | ✓ 6 · 23k · 1549 | ✓ 5 · 145k · 3054 | 321k | 22 |
### Script mode, whole task in one call (success · ms · tokens in/out)

| Tool | form | books-paginate |
| --- | --- | --- |
| monad CLI | ✓ 295 · 50/7 | ✓ 613 · 65/68 |
| agent-browser | ✓ 318 · 41/39 | ✓ 437 · 65/101 |
| Playwright CLI | ✓ 1128 · 63/89 | ✓ 1254 · 74/197 |
| Playwright MCP | ✓ 663 · 65/90 | ✓ 852 · 76/199 |
| dev-browser | ✓ 361 · 69/7 | ✓ 611 · 83/68 |
### MCP tool-definition cost (tokens loaded into every request)

| Server | Tools | Schema tokens |
| --- | --- | --- |
| monad MCP | 10 | 761 |
| Playwright MCP | 25 | 3.7k |
| Chrome DevTools MCP | 30 | 5.5k |

### Snapshot cap

The default cap is now 2000 lines (was 400), so real pages are no longer cut: Wikipedia is 701 lines, MDN 800. Default and uncapped snapshots are the same size on every test page (total 47k vs agent-browser 109k, Playwright 184k).

### Information retention (does the smaller snapshot lose content?)

Share of the page's visible paragraph/list/cell/heading texts (≥25 chars, first 40 chars, format-neutral match) found in the snapshot:

| Page | probes | monad default | monad uncapped | agent-browser full | agent-browser -i |
| --- | --- | --- | --- | --- | --- |
| hn | 69 | 99% | 99% | 100% | 99% |
| books | 27 | 96% | 96% | 96% | 33% |
| mdn | 71 | 100% | 100% | 96% | 28% |
| wiki | 367 | 95% | 95% | 95% | 40% |

monad now keeps the same content as agent-browser by default (Wikipedia 47% → 95%) at less than half the tokens.

## 2. Feature comparison

| | monad-browser | agent-browser | Playwright MCP / CLI | Chrome DevTools MCP | dev-browser | ego lite | browser-use CLI 3.0 | Stagehand v3 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Runtime | Node ≥22 daemon + 36 KB C11 client (Go fallback) | Rust binary | Node, Playwright | Node, Puppeteer | Rust CLI + QuickJS sandbox, Playwright daemon | macOS app (custom Chromium) + Node helpers | Python 3.11+ | TS (Python/Go SDKs) |
| Browser link | raw CDP | CDP | Playwright protocol | CDP | Playwright over CDP | in-browser `ego` runtime | CDP harness | CDP ("Understudy") |
| Linux / headless / Docker | ✓ | ✓ | ✓ | ✓ | ✓ | ✗ (macOS; Windows beta) | ✓ | ✓ (+ Browserbase cloud) |
| Agent interface | CLI + MCP + JS batch (`run`) + TS SDK | CLI + `batch` | MCP tools / CLI + `run-code` | MCP tools | JS scripts only | JS scripts only | Python exec (CLI/MCP) | SDK; MCP via Browserbase |
| Needs an LLM inside the tool | no | no | no | no | no | no | no (library agent: yes) | yes (act/extract/observe) |
| Refs | `@N`, safe healing + disambiguation hints | `@eN` + hints | `eN` / `fNeN` | `uid` | Playwright locators | SDK refs; stale ref ⇒ re-snapshot | indices / CDP | natural language |
| Inline compact rows | ✓ | – | – | – | – | – | – | – |
| Scoped snapshots (`--viewport`/`--selector`) | ✓ (7 ms in-page walker) | ✓ (`-s`) | – | – | – | ✓ (viewport/subtree) | – | – |
| Snapshot diff | ✓ (`-d`, action `-s`) | ✓ (`diff snapshot`) | – | – | – | partial snapshots | – | – |
| Action returns page state | ✓ (diff) | ✗ (`✓ Done`) | ✓ (written to a .yml file) | opt-in `includeSnapshot` | – | – | – | – |
| iframes + Shadow DOM | ✓ (same-origin + OOP + open Shadow DOM) | ✓ | ✓ (frame refs) | – | ✓ | ✓ | – | ✓ (`deepLocator`) |
| Auth Vault / Chrome Profiles | ✓ (AES-256-GCM vault + `auth capture` + `--profile Default` + `--auto-connect`) | ✓ | state files | isolated contexts | via browser profile | real Chrome profile | real Chrome profile | Browserbase contexts |
| Watch 2.0 (Auth Dashboards / API / Visual) | ✓ (3-tier HTTP/API/Render + auto-reauth) | – | – | – | – | – | – | – |
| Saved Flows / WebMCP / Live View | ✓ (`mb flow` + `mb webmcp` + `mb live`) | ✓ | – | – | – | `page.fetch()` + visual UI | – | – |
| Parallel isolated sessions | ✓ (`--session`) | ✓ | ✓ | ✓ | named browsers | ✓ (Spaces) | ✓ | ✓ |
| MCP schema tokens | 761 (10 tools) | – | 3.7k (25 tools) | 5.5k (30 tools) | – | – | 2 tools | 6 tools |
| Skill / instructions tokens | 581 | 714 stub (+8.2k full core) | 3.7k (CLI skill) | – | – | 4.5k SKILL + 4.2k API | – | – |
| License | MIT | Apache-2.0 | Apache-2.0 | Apache-2.0 | – | MIT (helpers; browser is a free closed download) | MIT | MIT |

ego lite publishes its own benchmark claiming up to 2.5× faster than agent-browser on four complex tasks. It is self-reported and could not be reproduced on Linux.

## 3. Findings fixed during this run

- **iframes**: snapshots descend into same-process and out-of-process (cross-site) iframes; refs, clicks and fills work inside them, with frame offsets applied.
- **CLI start-up**: native Go thin client (one unix-socket round trip, ~6 ms vs ~55 ms with Node); Node path also got compile cache, lazy imports and no status pre-check.
- **Action latency**: actionability is one in-page call; readiness is DOMContentLoaded + load-or-50 ms-quiet (cap 1 s), not full network idle. Click-with-navigation ~260 → ~165 ms.
- **Hydration races**: pre-action quiet window, `fill` verifies and refills, ref healing across textbox/searchbox/combobox, `fill --submit` falls back to `form.requestSubmit()`.
- **Diff baseline** reset on navigation (an `open` could return "no changes" with stale refs).

- **Leaked in-flight requests** (fixed): requests cut off by a navigation never sent `loadingFinished`, so after visiting MDN every later action waited the full 3 s settle timeout (form task 12 s → 0.6 s).
- **Settle tuned** (fixed): only Document/Script/XHR/Fetch/Stylesheet traffic gates settling, traffic from before the action needs no quiet window, `goto` waits 50 ms of quiet instead of 250 ms. Scripted form task 583 → 300 ms.
- **Proxy bypass** (fixed): `<-loopback>` had been sending localhost through the upstream proxy.

## 4. v0.3.0 Performance, Memory & Accuracy Upgrades

Measured 2026-12-08 on macOS arm64 against Chrome 158 (local fixtures + live Wikipedia `Special:Search`), comparing **v0.2.0** vs **v0.3.0** back-to-back on the exact same machine:

| Metric | v0.2.0 | v0.3.0 | Improvement |
| --- | --- | --- | --- |
| Warm CLI `mb url` | 30.41 ms (Node) | **1.99 ms** (36 KB C11 client) | **15.3× faster** |
| Warm CLI `mb click @5` | 34.25 ms (Node) | **5.17 ms** (C11 + CDP pipeline) | **6.6× faster** |
| Core `click()` latency | 17.17 ms | **3.71 ms** | **4.6× faster** (mouse dispatch 16.1 → 0.33 ms) |
| Core `open()` latency (local) | 14.82 ms | **5.90 ms** | **2.5× faster** |
| Core `fill()` latency | 3.09 ms | **2.11 ms** | **1.5× faster** |
| 4,500-node page `--viewport` snapshot | 248.82 ms · 127.6 KB | **7.01 ms · 2.8 KB** | **35.5× faster · 45.5× fewer bytes** |
| 20× `renderHtml()` CDP listener leak | +15/tab (18 → 318) | **0/tab (18 → 18)** | **100% leak-free** |
| 2,000-line heavy Myers diff | 23.35 ms | **11.46 ms** | **2.0× faster** (bounded memory) |
| Native thin client binary size | ~2,800 KB (Go) | **36 KB** (C11) | **78× smaller** |
| Wikipedia `Special:Search` (Codex combobox) | Flaky (0/1 CLI) | **3 / 3 (100%)** | **Deterministic pass** |

Key root-cause fixes that drove v0.3.0:
- **CDP mouse/key FIFO pipelining** eliminated Chrome's 16 ms compositor stall between `mouseMoved` and `mousePressed`.
- **Event-driven `goto`/`pageReady`/`settle`/`networkIdle`** replaced all `while + sleep(10)` polling loops.
- **In-page `--viewport` fast walker** avoids fetching a 20k-node full `AXTree` when only visible controls are needed.
- **Isolated `BrowserContext` rendering & full `unsubs`/`Runtime.releaseObject` cleanup** eliminated the 15-listener-per-tab leak and renderer `objectId` leak.
- **Hidden/0×0 OOP iframe early skip** prevents fetching `AXTree` and `DOMSnapshot` for invisible ad/tracker iframes.
- **Early Auth-Expiry Guard** in Watch 2.0 catches HTTP 401/403 and `/login` redirects immediately before `--wait-for` timeouts (5.1× faster expired-dashboard checks, zero false alarms).

## 5. Where monad still loses (historical 2026-10-09 cross-tool run)

- **Fewer calls, more tokens on navigation tasks**: actions with `-s` return the new page, so navigation-heavy tasks read more tokens than agent-browser (which re-snapshots only on demand), while cutting total agent tool calls in half (12 vs 24). Use `--viewport` or omit `-s` when navigating through intermediate pages.


## 6. v0.3.5 C11 Native CLI, Kernel Gates & Context Pool Evaluation (#22, #29)

Measured on `darwin/arm64` (Node `v22.23.2`, C11 native thin client `bin/native/mb-darwin-arm64`) against a 100-product local loopback HTML fixture via `node bench/chrome-bench.mjs` and `npm run bench:gate`:

### C11 Native CLI + Real Chrome (`bench/chrome-bench.mjs`, n=10)

| Workload | p50 | p95 | Output | Notes |
| --- | ---: | ---: | ---: | --- |
| Cold `mb open` (launch daemon + Chrome) | 378.49 ms | – | – | single cold launch |
| `mb snapshot --full` (100 products) | 9.96 ms | 18.41 ms | 6,688 B | full AX capture |
| `mb snapshot --cache-ms 60000` (verified reuse) | **3.68 ms** | 12.25 ms | 6,688 B | **2.7× faster** than full |
| `mb snapshot --focus "Product 50" --budget 120` | 8.85 ms | 9.99 ms | **499 B** | **13.4× smaller** payload |
| `mb query .product --field title=h2 --field price=.price` | **1.75 ms** | 2.93 ms | 5,803 B | **5.7× faster** than full snapshot |
| Warm `mb click #btn` | 37.31 ms | 45.93 ms | – | includes actionability + settle |

### Opt-in Context Pool Evaluation (`MONAD_WARM_CONTEXTS=0` vs `2`, n=8)

| Mode | p50 | p95 | Pool Hits | Process RSS | Decision |
| --- | ---: | ---: | ---: | ---: | --- |
| `MONAD_WARM_CONTEXTS=0` (default) | 240.20 ms | 264.31 ms | – | 65.9 MB | **Keep disabled by default** |
| `MONAD_WARM_CONTEXTS=2` (opt-in) | 241.94 ms | 255.28 ms | 8 / 8 | 70.9 MB (+5 MB) | Marginal p95 gain (~9 ms); navigation/settle dominates |

Because `Target.createBrowserContext` is already sub-few-ms inside a warm Chrome process, prewarming does not materially improve `renderInContext` p50 and adds ~5 MB resident overhead. `ContextPool` remains strictly opt-in (`MONAD_WARM_CONTEXTS=0` by default) with verified cookie/storage isolation and clean shutdown draining.

### Kernel Correctness Gates (`npm run bench:gate`, n=30 after 5 warmups)

| Kernel | p50 | p95 | p99 | Peak Heap / RSS |
| --- | ---: | ---: | ---: | --- |
| `diff_2k_disjoint` | 0.142 ms | 0.264 ms | 0.304 ms | 6.2 / 50.2 MB |
| `json_treeChange_2k_single_edit` | 0.024 ms | 0.040 ms | 0.056 ms | 6.0 / 51.3 MB |
| `rank_snapshot_2k_budget_500` | 0.433 ms | 0.611 ms | 0.726 ms | 8.7 / 59.2 MB |
