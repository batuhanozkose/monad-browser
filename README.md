<div align="center">

<img src="assets/banner.svg" alt="monad-browser — headless, turnkey browser CLI for AI agents" width="100%"/>

**Headless, turnkey browser CLI for AI agents.**
Raw Chrome DevTools Protocol — no Playwright — a warm daemon, and compact accessibility
snapshots with stable `@N` refs.

[![status](https://img.shields.io/badge/status-alpha-orange?style=flat-square)](#status--roadmap)
[![node](https://img.shields.io/badge/node-%E2%89%A5%2022-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![license](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)
[![browser](https://img.shields.io/badge/browser-raw%20CDP-6366f1?style=flat-square)](#how-it-works)
[![mcp](https://img.shields.io/badge/MCP-14%20lean%20tools-8b5cf6?style=flat-square)](#mcp-server)

[Quick start](#quick-start) · [Why](#why-monad-browser) · [Benchmarks](#benchmarks) · [How it works](#how-it-works) ·
[Commands](#command-reference) · [Watch](#watch) · [MCP](#mcp-server) · [Agent skill](#agent-skill) · [Screenshots](#screenshots)

</div>

---

`mb` drives a real headless Chrome from the shell. One command opens a page and returns a compact
accessibility snapshot in which every interactive element has a short, stable reference. The agent
reads the refs, acts on them, and gets back only what changed.

```sh
mb open news.ycombinator.com
mb snapshot -i          # interactive elements only, each with an @ref
mb click @17 -s         # click, then print a fresh (diff) snapshot
mb fill @3 "hello"
mb press Enter
mb read https://example.com/article   # markdown/text without launching Chrome
mb find role button click --name Submit
mb get value @3
mb eval 'return [...document.links].length'
mb screenshot page.png --annotate
mb stop
```

The first command launches Chrome and a per-session daemon; every command after that is a single
local-socket round trip (a unix socket, or a named pipe on Windows) through a **36 KB C11 native
thin client**, so a warm `mb` call costs **~2–5 ms**.

## Quick start

```sh
npm i -g monad-browser
mb open example.com
```

Or work from source:

```sh
git clone https://github.com/batuhanozkose/monad-browser
cd monad-browser
npm install            # installs the two build-time dev dependencies
npm run build          # tsc -> dist/
npm link               # put `mb` on your PATH
```

> Chrome, Chromium, Brave, Edge, Arc or Vivaldi is found automatically (including `~/Applications`,
> Playwright and Puppeteer caches); point it elsewhere with `MONAD_CHROME=/path/to/chrome`, or run
> `mb install` to download Chrome for Testing automatically.
> `npm run build:native:host` compiles the **36 KB C11 thin client** (~2 ms warm calls) with `cc`/`clang`;
> `npm run build:native` cross-compiles all platforms when Go is installed.
>
> Installs with `--ignore-scripts` work cleanly on every OS because `bin/mb` resolves optional
> per-platform packages (`@monad-browser/<os>-<arch>`), packaged `bin/native/` binaries, or Node.
> Linux x64 binaries target baseline x86-64, and install keeps the Node launcher when the native
> binary cannot run on the CPU (older or virtualized hosts).

A real session — open Hacker News, list the interactive elements, follow one story:

<p align="center"><img src="assets/terminal-quickstart.svg" alt="mb open, mb snapshot -i, mb click @17 -s" width="100%"/></p>

Three concepts are doing the work here:

- **`-i`** keeps only interactive nodes, so a news front page is a handful of lines, not a wall.
- **`@N` refs** are assigned by the snapshot and stay stable for the lifetime of the element. After a
  re-render they self-heal by role + accessible name, so a stale `@17` still lands on the same story.
- **`-s`** on an action returns the page *diff* instead of the whole page — the exact lines that
  changed, under their parent, with the refs already updated. (On a navigation there is no baseline
  left to diff against, so you get a fresh full snapshot.)

## Why monad-browser

- **Fewer tokens, same content.** The snapshot merges the accessibility tree with `DOMSnapshot`
  layout and collapses rows, list items and paragraphs onto one line with inline refs. Across the
  benchmark's six pages that is **47k tokens vs 109k for agent-browser and 184k for Playwright /
  Chrome DevTools MCP** — at **95–100 % information retention** ([chart](#benchmarks)).
- **One turn, not twenty calls.** `mb run` executes a whole multi-step plan in a single call and
  returns only what you `log()` or `return`.
- **Read without a browser.** `mb read` fetches markdown, `llms.txt` docs indexes, or a compact
  readability pass over HTML — no Chrome, no snapshot. `mb get` and `mb is` answer one targeted
  question instead of returning the whole page.
- **Actions that wait.** Every action waits until the target is attached, visible, stable, enabled
  and not covered. If a cookie banner or modal is over it, the error names the cover instead of
  clicking the wrong thing.
- **A warm browser.** A daemon keeps Chrome alive between commands (default idle 30 min), and a
  native Go thin client skips Node start-up on the hot path.
- **No LLM in the loop.** `mb` is a deterministic tool; your agent decides, `mb` executes.
- **Both interfaces, one browser.** The CLI and the MCP server share the same warm session, so an
  agent can mix `browser_run` tool calls with shell `mb` commands on one tab.
- **Zero runtime dependencies.** Only the Node standard library, plus an optional native client
  compiled from the Go source in [`native/`](native/).

**Also included (v0.3.0)**

- **Scoped snapshots & disambiguation hints:** `--viewport` (ultra-fast in-page walker, ~7 ms &
  45× smaller on huge pages), `--selector <css>`, `--root @N`, plus automatic `testid`/`#id`/row
  context hints for unnamed or duplicate controls.
- **Shadow DOM piercing** across CSS selectors, `label=`, `placeholder=`, `testid=`, `nth=`, and
  `get count`, plus strict form preconditions with structured error codes (`not_editable`,
  `read_only`, `disabled`, `not_checkable`, `ambiguous`, `not_multiple`, `malformed_value`) and
  native `date`/`time`/`color`/`range` fill.
- **Encrypted Auth Vault (AES-256-GCM) & Human Handoff:** `mb auth capture <name> <url>` for
  SSO/2FA/Passkey logins, `mb auth save --password-stdin` (LLM never sees passwords), `mb auth login`,
  safe Chrome profile snapshots (`mb profiles`, `--profile Default`), and `--auto-connect`.
- **Watch 2.0:** 3-tier execution (Auth HTTP + `ETag/304` → Network API auto-promotion → isolated
  Chrome `BrowserContext` with `--wait-for`, `--script`, and `visual:` pixel diff), Auth-Expiry
  Guard + `--auto-reauth`, `increased`/`decreased`/`delta > 10%` conditions, `--confirm`/`--cooldown`,
  `MB_WATCH_*` exec env + JSON stdin, Slack/Discord/Telegram/ntfy/JSON/OS notifications, and
  `watch test|pause|resume|edit|history`.
- **Saved Flows (`mb flow`):** record once, replay via direct HTTP → in-page `fetch()` → UI fallback
  with `--param`, `--where`, `--fields`, `--limit`.
- **WebMCP & Live View:** auto-discovery and invocation of `navigator.modelContext` tools
  (`mb webmcp list|invoke`), and a zero-dep localhost screencast + interactive handoff UI (`mb live`).
- **Containment & safety:** `--allowed-domains` allowlist, MCP flag-injection guard, protected
  user tabs when attached via `--cdp`/`--auto-connect`, and zero CDP listener/objectId leaks.
- **Programmatic TypeScript/JS SDK:** `import { Browser, addWatch, loginWithVault } from "monad-browser"`.
- Diff snapshots (`snapshot -d`, or `-s` on any action) with bounded Myers line diff, revisions,
  `--full` baseline reset, and compact `--json` patch; same-process and out-of-process iframes;
  `choose-files`, `keyboard paste`, `tab keep live|throttled|frozen`, `screenshot --if-changed --threshold`,
  proxies with credentials, resource blocking, and `mb install`.

## Benchmarks

Measured 2026-10-09. Every tool drove the **same Chromium 154 binary** through the same proxy,
against the same pages, back to back. Tokens are counted with `o200k_base` on exactly the text an
agent would read; latencies are medians (n=3, clicks n=5). Full method, per-page numbers and the
harness live in **[BENCHMARK.md](BENCHMARK.md)** and [`bench/`](bench/).

<p align="center"><img src="assets/bench-snapshot.svg" alt="Full-page snapshot token cost" width="100%"/></p>

<table>
<tr>
<td width="50%"><img src="assets/bench-interactive.svg" alt="Interactive-only snapshot token cost" width="100%"/></td>
<td width="50%"><img src="assets/bench-mcp.svg" alt="MCP tool-definition schema tokens" width="100%"/></td>
</tr>
</table>

| Page | monad CLI | monad MCP | agent-browser | Playwright CLI | Playwright MCP | Chrome DevTools MCP |
| --- | --- | --- | --- | --- | --- | --- |
| form | 98 | 97 | 177 | 300 | 299 | 291 |
| example | 232 | 231 | 267 | 340 | 339 | 320 |
| Hacker News | 2.4k | 2.4k | 7.0k | 14k | 14k | 13k |
| books | 2.5k | 2.5k | 5.4k | 8.7k | 8.7k | 8.3k |
| MDN `<select>` | 12k | 12k | 25k | 43k | 43k | 36k |
| Wikipedia | 31k | 30k | 72k | 118k | 118k | 143k |
| **Total** | **47k** | **47k** | **109k** | **184k** | **184k** | **202k** |

<p align="center"><img src="assets/bench-latency.svg" alt="Warm latency by operation" width="100%"/></p>

<p align="center"><img src="assets/bench-retention.svg" alt="Information retention" width="100%"/></p>

monad keeps the same content as agent-browser by default (Wikipedia 47 % → 95 %) at less than half
the tokens. Interactive-only snapshots fall to **17k** tokens (agent-browser `-i`: 43k), and the
whole MCP surface loads in **~1.3k schema tokens** versus 3.7k / 5.5k (and 12.7k for
agent-browser's core profile).

### Whole-task cost

Four tasks, driven by an agent: fill a form · open HN comments · paginate books.toscrape ·
search Wikipedia. `tokens` is everything the agent read; `calls` is how many tool calls it took.

| Tool | tasks passed | total tokens | total calls |
| --- | --- | --- | --- |
| monad CLI | 3 / 4 | **45k** | **12** |
| monad MCP | 4 / 4 | 76k | 12 |
| agent-browser | 3 / 4 | 28k | 24 |
| Chrome DevTools MCP | 4 / 4 | 321k | 22 |
| Playwright CLI | 4 / 4 | 363k | 23 |
| Playwright MCP | 4 / 4 | 365k | 23 |

<p align="center"><img src="assets/bench-agent.svg" alt="Total tokens read per agent task" width="100%"/></p>

**Where monad still loses** — stated honestly: click latency is 31 ms vs agent-browser's 24 ms
(monad waits one tick to catch navigations and returns a diff; agent-browser returns `✓ Done`
immediately); multi-navigation `run` scripts are slower than `agent-browser batch` (613 vs 437 ms);
and because actions return the new page, navigation-heavy tasks read more tokens but need half the
calls.

## How it works

```mermaid
flowchart LR
    A["Agent<br/>shell · MCP client"] -->|"argv or JSON-RPC"| C["mb<br/>thin client"]
    C -->|"unix socket<br/>(pipe on Windows)"| D["session daemon<br/>keeps Chrome warm"]
    D --> B["browser core"]
    B -->|"raw CDP"| CH[("Chrome / Chromium")]
    B --> S["snapshot<br/>AX tree + DOMSnapshot"]
    S --> R["compact rows + stable @N refs"]
    R --> A
```

A click is a single round trip and the reply is only what changed:

```mermaid
sequenceDiagram
    participant Ag as Agent
    participant Mb as mb
    participant D as Daemon
    participant P as Page
    Ag->>Mb: mb click @17 -s
    Mb->>D: click @17
    D->>P: resolve ref → scroll → hit-test → click
    P-->>D: navigation or mutation
    D->>D: diff against last snapshot
    D-->>Mb: changed lines only
    Mb-->>Ag: only what changed, refs updated
```

- **Thin client.** On Linux/macOS a small Go binary ([`native/`](native/)) forwards the command over
  a unix socket (a named pipe on Windows) — one round trip, no Node start-up (~6 ms vs ~55 ms).
  Everything else (starting the daemon, `mcp`, `install-skill`, help, Windows) falls back to Node.
- **Daemon.** Starts Chrome on first use, keeps one browser per session, exits after
  `MONAD_IDLE_MINUTES` (default 30) of inactivity.
- **Snapshot.** Accessibility tree merged with `DOMSnapshot` layout; hidden nodes are dropped;
  `cursor:pointer` elements without an ARIA role appear as `clickable`. Long rows collapse to one
  line with inline refs. Refs are stable and self-heal by role + name.
- **Readiness.** `DOMContentLoaded` then `load` (or 50 ms of quiet), capped at 1 s — not full
  network idle — plus a short pre-action hydration grace (`MONAD_PRE_ACTION_QUIET_MS`, default 500).
- **Actionability.** One in-page call checks attached + visible + stable + enabled + hit-test; the
  click itself is hit-tested so a covering element produces an error that names it.

## One-turn plans with `mb run`

For anything beyond a couple of steps, `run` sends the whole plan in one call. The script executes
in the daemon against the current tab; **only what you `log()` or `return` comes back**.

<p align="center"><img src="assets/terminal-run.svg" alt="mb run executing a pagination loop in one call" width="100%"/></p>

```sh
mb run '
  await goto("books.toscrape.com");
  const titles = [];
  for (let i = 0; i < 3; i++) {
    titles.push(...await js("[...document.querySelectorAll(\"h3 a\")].map(a => a.title)"));
    await click("text=next");
  }
  return titles.length;
'
```

Also `mb run --file plan.js` or pipe a script with `mb run -`.

**API inside `run`:**
`goto` `open` `click` `dblclick` `fill` `type` `press` `select` `hover` `scroll` `text` `js`
`snapshot` `exists` `wait(ms|target)` `waitForText` `waitForIdle` `screenshot` `back` `reload`
`cdp` `tabs` `url` `title` `log` `sleep` `readFile`.

> `run` scripts are **trusted, not sandboxed** — they execute in the daemon process (Node `vm`).
> It is a convenience wrapper, not a security boundary.

## Diff snapshots

Stable refs make the diff exact. `-s` on any action prints only the changed lines, under their
parent; `mb snapshot -d` does the same on demand.

The baseline is per tab **and option set**: a snapshot taken with `--max-text 20` is never diffed
against one taken with the default. `--full` returns a full snapshot and resets the baseline;
`--json` alone returns the full tree. `-d --json` returns `unchanged`, a compact `delta` when smaller, or a replacement `full` tree:

```jsonc
{"kind":"delta","baseRevision":3,"revision":4,"treeChange":{"startLine":0,"deleteCount":1,"lines":["…"]}}
```

`diff snapshot [--baseline file]` compares against the last snapshot or a saved file;
`diff url <a> <b>` compares two pages.

Apply a JSON delta only to its `baseRevision`. If you miss a revision, request `mb snapshot --full --json` and replace your baseline. Text diffs bound Myers memory and skip disjoint replacements. JSON deltas use one contiguous replacement, which can include unchanged lines between edits.

On simple documents, a verified unchanged read can skip the accessibility tree. For up to 16 local `aria-label` edits on buttons or textboxes, the browser can refresh individual nodes. Text changes, silent form value changes and uncertain dependencies require a fresh tree. `--full` always recaptures.

### Choose the smallest observation

```sh
mb snapshot --focus 'shipping address' --budget 400 --priority interactive --json --profile
mb query '.product' --field 'title=h2' --field 'url=a@href' --limit 20
mb observe --selector '#status' --count 3 --timeout 5000 --jsonl
```

Ranking preserves document order and refs. `--priority` accepts `interactive` or `content` with `--focus` or `--budget`. The estimated budget covers the ranked tree, including omission markers, not headers, JSON or diagnostics. It uses four characters per token, a minimum of 16 tokens and a default of 800 when only focus is set. `snapshot --profile` adds phase timings and process memory; `mb --profile NAME open URL` selects a Chrome profile instead.

`query` returns one row per root (default limit 500, maximum 10,000). Repeat `--field` for text or an attribute; missing matches return `null`. `observe` counts the initial value and subsequent distinct changes. The CLI streams until the count or timeout (defaults: 2 events, 5 seconds). Node, C11 and Go use the same streaming path. When a slow reader falls behind, `dropped` counts skipped events before the next JSONL revision. Read the current state again if you need to reconcile a gap.

<p align="center"><img src="assets/terminal-diff.svg" alt="diff snapshots for a click and a fill" width="60%"/></p>

## Targets and auto-wait

A target can be any of:

| Form | Example | Notes |
| --- | --- | --- |
| Ref | `@12` or `12` | from the latest snapshot; stable, self-heals by role + name |
| Text | `text=Sign in` | exact accessible name |
| Substring | `text~=Sign` | accessible name contains the text |
| Role | `role=button:Submit` | ARIA role (+ accessible name) |
| Label | `label=Email` | `<label>` text, then its control |
| Placeholder | `placeholder=Search` | input placeholder |
| Alt / title / testid | `alt=Logo`, `title=Help`, `testid=submit` | attribute match |
| Position | `nth=0:.item`, `nth=-1:.item` | first / last match for a CSS selector |
| CSS | `#email` | standard CSS selector |

Selectors resolve in the **top document**. To act inside an iframe, take a snapshot and use the
`@N` refs it prints there — refs, clicks and fills reach into same-process and out-of-process
frames. Actions auto-wait until the element is actionable; a covering element is named in the error.

### PowerShell

PowerShell parses the command line before `mb` starts, and `@12` is splatting syntax: the ref is
dropped and the command runs without a target.

```powershell
mb click @12 -s      # error: usage: click … — @12 never reached mb
mb click '@12' -s    # quote it, or …
mb click 12 -s       # … use the plain number; it is the same ref
```

Every target works the same way (`click`, `fill`, `hover`, `get`, `--into`, `--on`). Quote anything
else PowerShell would interpret:

| Write | PowerShell does | Fix |
| --- | --- | --- |
| `@12` | splatting — drops it | `'@12'` or `12` |
| `#email` | starts a comment | `'#email'` |
| `*` | expands to file names | `'*'` |
| `text=Sign in` | splits at the space | `'text=Sign in'` |
| `$HOME`, `$(…)` | expands the variable | `'…'` (single quotes) |
| `a;b`, `(…)` | statement / expression | `'a;b'` |
| `C:\path\file.pdf` | unchanged | fine unquoted |

`--` still ends flag parsing (`mb click -- -weird-id`), and `mb run --file plan.js` avoids inline
quoting entirely. In `cmd.exe` nothing is rewritten, so `mb click @12 -s` works as written. cmd has
its own traps: quote values containing `&` or `|` (`mb open "https://example.com/?a=1&b=2"`), write
JSON as `--headers "{\"a\":\"b\"}"`, and prefer single quotes inside `run` scripts
(`mb run "return 'a;b'"`) or `mb run --file plan.js` when a script mixes both quote styles or has
newlines. Unknown `--flags` are rejected rather than silently ignored.

## Output and color

`mb` keeps two contracts. On a TTY it renders a semantic layer: refs are cyan, URLs blue, numbers
magenta, success green, errors red and warnings yellow. In a pipe, in CI, with `TERM=dumb`, or with
`--json`, the same command prints the plain text agents and scripts already parse. `NO_COLOR`
disables SGR without changing the layout; `FORCE_COLOR=1` opts a non-TTY stream into the human
renderer. The palette is 16-color SGR, so it follows the terminal theme instead of hard-coding
truecolor.

`mb --help` is a compact command map. `mb help --all` lists every command, and
`mb <command> --help` shows that command's flags, examples and platform notes. Snapshots keep the
same tree and never get a box; prose wraps to the terminal width (80/100 columns, narrower windows
fall back to a single column). Actions print a one-line receipt and, with `-s`, only the changed
lines. Errors are three lines: what failed, why, and the next command to run. `mb doctor` uses a
PASS/INFO table.

Windows legacy consoles can be on a non-UTF-8 code page, so UI glyphs default to ASCII there.
`MB_ASCII=1` forces ASCII everywhere; `MB_UNICODE=1` forces Unicode; `MB_WIDTH=N` pins the layout
width for tests or unusual multiplexers. The ASCII set never changes meaning: `ok`/`ERR`, `->`,
`PASS`/`INFO`/`FAIL`.

## Command reference

| Command | What it does |
| --- | --- |
| `open <url> [-s] [-i]` | navigate the current tab (aliases `goto`, `navigate`) |
| `snapshot [-i] [-d] [--full] [--json] [--viewport] [--selector CSS] [--root @ref] [--focus TEXT] [--budget N] [--priority interactive\|content] [--profile] [--max-lines N] [--max-text N] [--cache] [--cache-ms N]` | Accessibility tree with `@N` refs. Rank under an estimated token budget or collect phase timings. Diff and JSON can reuse a verified unchanged tree; `--full` always recaptures. |
| `query <root> --field name=sel[@attr] [--limit N]` | extract structured JSON records in a single browser round trip (rejects duplicate/special field names) |
| `observe [--selector CSS] [--count N] [--timeout MS] [--jsonl]` | Stream revisioned DOM changes. Slow CLI readers can see `dropped` counts in JSONL. MCP returns a single response. |
| `click <target> [--button right] [--count 2] [--new-tab] [-s]` | click, auto-waiting |
| `fill <target> <text> [--submit] [-s]` | clear and type; `--submit` presses Enter |
| `type <text> [--into @ref]` · `keyboard type\|inserttext <text>` | insert text / real keystrokes |
| `press <key> [-s]` · `keydown <key>` · `keyup <key>` | `Enter`, `Tab`, `Escape`, `Control+a`, … |
| `select <target> <value...>` · `check` · `uncheck` | choose options / toggle checkboxes |
| `hover` · `scroll [dir] [px] [--on @ref]` · `scrollintoview <target>` | pointer / viewport |
| `drag <src> <dst>` · `focus <target>` · `highlight <target>` | drag / focus / outline |
| `upload <target> <file...>` · `download <target> [dir] [--timeout ms]` · `pdf [path] [--landscape] [--no-print-background]` | files and print |
| `mouse move\|down\|up\|wheel …` | raw pointer events |
| `eval <js>` | evaluate in the page (top-level `await`/`return` allowed) |
| `get <text\|html\|value\|attr\|title\|url\|cdp-url\|count\|box\|styles> …` | one targeted value |
| `is <visible\|enabled\|checked> <target>` | state question |
| `find <role\|text\|label\|placeholder\|alt\|title\|testid\|first\|last\|nth> …` | semantic locator + action |
| `text [target] [--max N]` | visible text of the page or an element |
| `read [url] [--outline] [--filter T] [--raw] [--require-md] [--llms index\|full] [--timeout ms]` | markdown/text; URL reads do not launch Chrome |
| `watch add\|test\|list\|check\|explain\|pause\|resume\|edit\|remove\|logs\|history\|run` | condition-gated page / RSS / GitHub release watchers (no Chrome by default) |
| `screenshot [path] [--full] [--on @ref] [--jpeg] [--format png\|jpeg] [--quality N] [--annotate] [--if-changed] [--dir D]` | image of the viewport/page/element |
| `diff snapshot [--baseline file] [-i]` · `diff url <a> <b> [-i]` | compare states or pages |
| `back` · `forward` · `reload` | history & reload |
| `wait <ms\|selector\|--idle\|--text T\|--url GLOB\|--fn JS\|--state hidden>` | wait for a condition |
| `cookies [get\|set\|clear]` · `storage local\|session` | cookie and web-storage control |
| `network requests\|clear\|route\|unroute\|har` | inspect, mock, or export requests |
| `set viewport\|device\|media\|offline\|headers\|geo` | emulation and network conditions |
| `dialog status\|accept\|dismiss` | handle dialogs when `--no-auto-dialog` is set |
| `state save <file>` · `state load <file>` | cookies + storage (log in once, reuse everywhere) |
| `tabs` · `tab <n> \| tab new [url] \| tab close [n]` | tab management |
| `console` · `profiler start\|stop` · `trace start\|stop [path]` | page errors/warnings · CPU profile · DevTools trace plus `<path>.flight.jsonl` |
| `block <image,font,media,stylesheet\|none>` | block resource types for new tabs |
| `url` · `cdp <Domain.method> [json]` | current title/url · raw CDP on the current tab |
| `run '<js>' \| run --file f.js \| run -` | one-turn multi-step plan (includes `fetch()`, `chooseFiles()`, `paste()`, `receipt()`, `tabKeep()`, `authLogin()`, `flowRun()`, `webmcpInvoke()`) |
| `auth capture\|save\|login\|save-session\|list\|show\|delete` | AES-256-GCM encrypted auth vault & human-in-the-loop SSO/2FA session capture |
| `profiles [--json]` | list local Chrome/Brave/Edge/Arc profiles for safe `--profile <name>` reuse |
| `flow record\|steps\|save\|run\|list\|show\|delete` | `flow record start [--recover]` starts capture. Replay tries HTTP, in-page fetch or UI according to the saved tier. |
| `webmcp list\|invoke` | auto-discover and call page `navigator.modelContext` WebMCP tools |
| `live [start\|stop\|status] [--port 4848]` | zero-dep local screencast live view & interactive remote human handoff |
| `choose-files <trigger> <file...>` | click a dynamic file-chooser trigger and attach files |
| `install [--full\|--force\|--check]` | download Chrome for Testing automatically if no local browser is found |
| `help [--all\|<command>]` | compact command map · full list · flags and examples |
| `mcp` | run as an MCP server over stdio |
| `doctor [--fix]` · `skills list\|get\|path` | diagnostics · version-matched agent skills |
| `install-skill [--project \| --dir D \| --print]` | write `SKILL.md` for coding agents |
| `start` · `stop [--all]` · `status` · `sessions` | daemon lifecycle |

Aliases: `goto` / `navigate` → `open`, `snap` → `snapshot`, `js` → `eval`, `scrollinto` →
`scrollintoview`, `key` → `press`.

Global options come before the command:

```sh
mb --session work open x.com            # isolated browser per session
mb --headful open x.com                 # visible window
mb --cdp 9222 open x.com                # attach to an existing Chrome (user tabs protected)
mb --auto-connect open x.com            # auto-discover running Chrome via DevToolsActivePort
mb --profile Default open x.com         # safe read-only snapshot of your Chrome profile (skips caches)
mb --profile ./chrome-data open x.com   # persistent custom profile directory
mb --allowed-domains x.com,api.x.com open x.com   # strict domain containment
mb --low-memory open x.com              # cap Chrome V8 heap (256 MB) & caches for small VPS
mb --capture-flow open x.com            # record commands + JSON APIs for `mb flow save`
mb --block image,font open x.com        # block resources
mb --headers '{"Authorization":"Bearer …"}' open x.com
mb --viewport 390x844 open x.com        # mobile layout
mb --no-auto-dialog open x.com          # inspect dialogs before accepting
```

`monad-browser.json` (project) and `~/.monad-browser/config.json` (user) hold defaults such as
`chrome`, `headful`, `idleMinutes`, `block`, `proxy`, `headers`, `viewport`, `downloadPath`, and
`screenshotDir`; `--config <path>` selects another file. CLI flags and environment variables win.

## Watch 2.0

`mb watch` monitors authenticated dashboards, pages, internal JSON APIs, visual charts, RSS/Atom
feeds, and GitHub releases with a 3-tier execution engine:

1. **Tier 1 — Authenticated HTTP + `ETag` / `304 Not Modified`** (zero Chrome, ~30–50 ms).
2. **Tier 2 — Network API auto-promotion (`--extract network:**/api/stats:data.revenue`)**: captures
   the dashboard's internal JSON endpoint via Chrome. Direct polling requires two matching GET checks. Editing authentication, profile, headers, extraction or rendering settings clears that trust and cached API credentials.
3. **Tier 3 — Isolated Chrome `BrowserContext` (`--render`, `--wait-for`, `--script`, `visual:`)**:
   runs in a leak-free throwaway context with Shadow DOM + live DOM extraction and **Auth-Expiry Guard**
   (detects 401/403 or login redirects without false alarms; auto-reauthenticates with `--auto-reauth`).

```sh
# 1. Capture a logged-in dashboard session once (SSO / 2FA / Passkey -> AES-256-GCM vault)
mb auth capture my-dash https://dashboard.company.com

# 2. Dry-run extraction before saving
mb watch test https://dashboard.company.com/metrics --auth my-dash --render \
  --wait-for 'css:#kpi' --extract 'css:#kpi'

# 3. Watch dashboard API with percentage delta, anti-flapping confirm, and Slack/JSON/OS notify
mb watch add https://dashboard.company.com/metrics --name revenue \
  --auth my-dash --auto-reauth --extract 'network:**/api/metrics:data.revenue' \
  --condition 'delta > 10%' --confirm 2 --cooldown 30m --every 5m \
  --notify https://hooks.slack.com/services/... --exec './on-change.sh'

# Visual canvas/chart diff watch
mb watch add https://dashboard.company.com/charts --auth my-dash \
  --extract 'visual:#chart' --threshold 0.05 --every 15m

mb watch list
mb watch check all       # check now; prints only what fired
mb watch pause revenue   # pause / resume / edit / history
mb watch resume revenue
mb watch history revenue # value timeline from watch-logs/*.jsonl
mb watch logs            # fired/error/auth-expired/baseline events
mb watch explain <name>  # explain tier/fallback/backoff/cooldown without running a check
mb watch remove revenue
mb watch run --browser-idle 60s --low-memory  # foreground loop for VPS/CI/systemd (idle Chrome sleeps)
sudo mb watch install-service                 # install hardened non-root systemd service (user: monad)
```

A name is derived from the source and extraction when `--name` is omitted. Adding a watcher stores
its first value as a baseline, so a page that is already "down" does not fire immediately; the
condition fires on the **transition** into the condition. Feeds look at new entries only.

### Conditions

| Condition | Fires when |
| --- | --- |
| `changed` | the extracted value changes |
| `contains "x"` | the value changes and now contains `x` (case-insensitive) |
| `not-contains "x"` | the value changes and no longer contains `x` |
| `matches /re/` | the value changes and the regex matches (flags `i`, `m`, `s`, `u`) |
| `> 10` · `>= 10` · `< 5` · `<= 5` | the first number in the value crosses the threshold |
| `== 0` · `!= 0` | numeric equality when both sides are numbers, otherwise case-insensitive text |
| `increased` · `decreased` | numeric value moves strictly up or down |
| `delta > 10%` · `delta < -50` | percentage or absolute numeric change crosses the threshold |
| `present` · `missing` | value transitions from empty to non-empty (or vice versa) |

Numeric comparisons read the first number, so `Price: 1,250.00 USD` compares as `1250`. `--extract`
is `text` (default), `css:<selector>` (a small built-in selector engine: tag, `#id`, `.class`,
`[attr]`, descendant/child/adjacent/sibling combinators, `:first-child`, `:last-child`,
`:nth-child()`, `:not()`) or `json:<path>` (`data.items[0].price`, leading `$.` accepted).

### Scheduling and state

State lives in `~/.monad-browser/watches.json` (`MONAD_HOME` overrides it). Writes are atomic
(temp file + rename), a corrupt file is moved to `watches.json.corrupt-<timestamp>` instead of
crashing, and a per-watcher lease prevents the daemon and a foreground loop from checking the same
watcher twice.

The timer lives in the session daemon, so it survives between CLI calls. `mb watch add` starts a
**watch-only** daemon when no session is warm: it does not launch Chrome until a browser command
arrives. On Windows the same daemon is reached through its named pipe; there is no cron. Use
`mb watch run` when you want the loop in the foreground (systemd, a container, CI). It takes the
scheduler over from a background watch-only daemon, so its `--browser-idle` / `--low-memory`
settings apply to every check; a second `watch run` waits until the first one exits.

Network errors, timeouts, `429` and `5xx` are recorded and backed off as
`every × 2^consecutiveErrors` (capped at 24h, or `Retry-After` when longer). A watcher never dies
from a failed check; `mb watch list` and `mb watch logs` show the last error and the next attempt.

### Output and JSON

A fire prints the timestamp, source, a line diff (using the existing `diff.ts`), and the
previous/next value. Nothing is printed when a condition does not fire. On a TTY the list, check,
logs and fire lines use the same semantic palette as the rest of `mb`; pipes, CI and `--json` stay
plain, byte-for-byte stable.

`--json` is the stable machine contract:

```jsonc
// mb watch list --json
{ "watches": [ { "name": "…", "kind": "page", "source": "…", "extract": { "mode": "css", "selector": "#state" },
  "condition": { "op": "changed" }, "everySeconds": 300, "every": "5m", "render": false,
  "exec": false, "notify": false, "enabled": true, "createdAt": "…", "updatedAt": "…",
  "lastCheckAt": "…", "nextCheckAt": "…", "lastError": null, "lastErrorAt": null,
  "consecutiveErrors": 0, "lastFiredAt": "…", "totalFires": 1, "lastValue": "…" } ] }

// mb watch add --json      -> { "watch": { … }, "check": { "type": "unchanged" | "error", … } }
// mb watch check --json    -> { "checked": 2, "fired": [ … ], "errors": [ … ], "skipped": [] }
// mb watch logs --json     -> { "events": [ { "name": "…", "at": "…", "kind": "fired", "summary": "…", "error": null } ] }
// mb watch remove --json   -> { "removed": "…" }
// mb watch run --json      -> one JSON object per line: { "type": "fired" | "error", … }
```

`watch check all` claims up to four enabled watches at a time. Long checks renew their leases. Watch batches routine results for up to 25 ms; fires and failures flush immediately. Pausing or editing a watch invalidates outstanding results. Hooks run after the registry commit, so a crash between commit and dispatch can lose a notification.

RSS and release text filters compare new entries by GUID or Atom ID, falling back to link and then title. Reordering, removing or retitling an existing ID does not count as a new entry. `changed` still tracks display changes. Existing registries compare display lines once to establish the identity baseline.

### Hooks

Both hooks are off by default and run **only after a condition fires**:

- `--exec '<command>'` runs the command without a shell (`spawn` with argv, quotes group
  arguments; `;`, `|`, `$()` and backticks are literal). A timeout or non-zero exit is recorded in
  `mb watch logs`; child output is discarded to keep secrets out of logs. Timeouts escalate to a forced kill of the process group on POSIX and the direct child on Windows.
- `--notify` sends one HTTP POST to `MONAD_WATCH_NOTIFY_URL` (or `watchNotifyUrl` in
  `monad-browser.json` / `~/.monad-browser/config.json`). The body is the fired diff; the `Title`
  header is `watch: <name>`. This works with ntfy and similar services.

`--render`, network discovery and revalidation, scripts and visual checks use isolated Chrome contexts. Watch periodically revalidates promoted endpoints after an hour. Use `mb watch explain NAME --json` to read `lastTier`, `lastFallbackReason`, confirmation progress, cooldown or backoff without running a check. A mismatch restores rendering instead of firing on the unverified API value.

### Running as a hardened systemd service (Linux)

Do **not** run `mb watch run` as `root` (`HOME=/root`). All `monad-browser` state lives under `~/.monad-browser` (`.vault-key`, `browsers/`, `vault/`, `watch-cache/`, `watch-logs/`, `watches.json`), so it isolates cleanly under a dedicated unprivileged system user. Starting `mb watch run` as `root` emits a startup warning on `stderr`.

Install the isolated `monad` user and hardened `systemd` unit in one command:

```bash
# Preview the generated systemd unit without changing the system
mb watch install-service --print

# Create system user `monad` (/var/lib/monad-browser, mode 0700), install unit, and enable + start
sudo mb watch install-service
```

An equivalent standalone shell script is also included at [`scripts/install-watch-systemd.sh`](scripts/install-watch-systemd.sh). Both default to `monad:monad` with `/var/lib/monad-browser` (`chmod 700`), refuse `--user root` / `/root`, and write the following hardened unit to `/etc/systemd/system/monad-browser-watch.service`:

```ini
[Unit]
Description=Monad Browser Watch Scheduler
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=monad
Group=monad
WorkingDirectory=/var/lib/monad-browser
Environment="HOME=/var/lib/monad-browser"
ExecStart=/usr/local/bin/mb watch run --browser-idle 60s --low-memory
Restart=always
RestartSec=10
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/monad-browser
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
LockPersonality=true
RestrictSUIDSGID=true
RestrictRealtime=true
UMask=0077

[Install]
WantedBy=multi-user.target
```

To manage watchers owned by the `monad` service user, run `mb` as `monad` with its isolated `HOME`:

```bash
sudo -u monad HOME=/var/lib/monad-browser mb watch list
sudo -u monad HOME=/var/lib/monad-browser mb watch logs
```

#### Migrating an existing `root` installation

If you previously ran `mb watch run` as `root`, you can migrate `/root/.monad-browser` to `/var/lib/monad-browser/.monad-browser` without losing your encrypted Auth Vault (`.vault-key` + `vault/`), downloaded browsers, or watcher configs:

```bash
# 1. Stop any existing root watch service / daemon first
sudo systemctl stop monad-browser-watch.service 2>/dev/null || true
sudo mb stop --all 2>/dev/null || true

# 2. Install the isolated `monad` user and hardened unit (without starting yet)
sudo mb watch install-service --no-enable

# 3. Copy state preserving permissions and lock down ownership to `monad:monad`
sudo cp -a /root/.monad-browser /var/lib/monad-browser/.monad-browser
sudo rm -f /var/lib/monad-browser/.monad-browser/*.sock /var/lib/monad-browser/.monad-browser/*.pid /var/lib/monad-browser/.monad-browser/*.lock
sudo chown -R monad:monad /var/lib/monad-browser
sudo chmod 700 /var/lib/monad-browser /var/lib/monad-browser/.monad-browser
sudo chmod 600 /var/lib/monad-browser/.monad-browser/.vault-key 2>/dev/null || true

# 4. Verify watchers and auth vault metadata as `monad`
sudo -u monad HOME=/var/lib/monad-browser mb watch list
sudo -u monad HOME=/var/lib/monad-browser mb auth list

# 5. Enable and start the hardened service, then inspect logs
sudo systemctl enable --now monad-browser-watch.service
sudo journalctl -u monad-browser-watch.service -n 50 --no-pager

# 6. Once verified, optionally remove the old root state directory
# sudo rm -rf /root/.monad-browser
```

## MCP server

`mb mcp` speaks MCP over stdio and forwards to the **same warm browser** the CLI uses. Fourteen lean
tools: `browser_run`, `browser_open`, `browser_snapshot`, `browser_read`, `browser_get`,
`browser_find`, `browser_check`, `browser_click`, `browser_fill`, `browser_press`,
`browser_select`, `browser_text`, `browser_screenshot`, `browser_command`.

```sh
claude mcp add monad-browser -- mb mcp
```

```jsonc
// or any MCP client config
{ "mcpServers": { "monad-browser": { "command": "mb", "args": ["mcp"] } } }
```

Use `browser_snapshot` for `interactive`, `diff`, `full`, `json`, `viewport`, `selector` and `root`. For ranked snapshots, structured queries and Watch diagnostics, pass an argv array to `browser_command`:

```jsonl
{"argv":["snapshot","--focus","checkout","--budget","300","--priority","content"]}
{"argv":["query","article","--field","title=h2"]}
{"argv":["observe","--selector","#status","--count","2","--jsonl"]}
{"argv":["watch","explain","prices","--json"]}
```

MCP returns collected observations in one response. Use the CLI for live JSONL and snapshot `--profile` because MCP blocks the global profile flag. `browser_run` executes JavaScript plans; revision-guarded batches are an SDK API.

## Agent skill

`mb install-skill` writes a `SKILL.md` teaching a coding agent (Claude Code, Codex, OpenCode, …) to
use the CLI well. `mb skills list` shows the bundled skills; `mb skills get core` prints the same,
version-matched text without writing files; `mb skills path` prints the cross-agent install
directory (`~/.agents/skills/monad-browser`).

```sh
mb install-skill              # ~/.claude/skills + ~/.agents/skills
mb install-skill --project    # .claude/skills + .agents/skills in this repo
mb install-skill --dir ./x    # anywhere
mb install-skill --print      # stdout
```

## Auth Vault, Profiles, Flows, WebMCP & Live View

```sh
# Capture an SSO / 2FA / Passkey session once into the AES-256-GCM vault
mb auth capture prod https://app.company.com
mb auth login prod                         # restore cookies + multi-origin storage without overwriting token refreshes

# Or store credentials so the LLM never sees your password
echo "$PASS" | mb auth save admin --url https://app.company.com/login --username me --password-stdin

# Reuse your local Chrome profile safely (copies auth state, skips GBs of Cache, never locks Chrome)
mb profiles
mb --profile Default open https://app.company.com

# Auto-attach to a running Chrome with remote debugging (user tabs protected unless --force)
mb --auto-connect tabs

# Record a workflow once, replay over direct HTTP -> in-page fetch -> UI fallback
# Optional: use `mb flow record start --recover` to save non-sensitive button IDs and labels.
# UI replay can recover a missing click '#id' on the same origin for a unique matching
# top-level button outside forms. Leave it off for irreversible actions.
mb flow record start
mb open https://app.company.com/search && mb fill '#q' 'cats' && mb click '#go'
mb flow save search --param q=cats   # the recorder keeps the newest 500 steps
mb flow run search --param q=dogs --where status=open --fields id,title --limit 5

# Discover and call page WebMCP tools (auto-announced in snapshots)
mb webmcp list
mb webmcp invoke search '{"q":"monad"}'

# Watch or take over a headless browser from any local browser tab (solve 2FA/CAPTCHA live)
mb live start --port 4848
```

## Programmatic SDK

```ts
import { Browser, addWatch, loginWithVault } from "monad-browser";

const browser = new Browser({ allowedDomains: ["example.com"] });
await browser.start();
await browser.goto("https://example.com");
console.log(await browser.snapshot({ viewportOnly: true }));
await browser.close();
```

### Guard side effects and inspect revisions

With a started browser on an open page:

```ts
const { revision } = JSON.parse(await browser.snapshot({ json: true, full: true }));
const result = await browser.runBatch([
  { label: "expand details", run: () => browser.click("#details") },
], { expectedRevision: revision, observe: true, timeoutMs: 5000 });
console.log(result.steps, result.observation, result.abortedReason);
```

The guard checks the tab's snapshot revision, not every DOM mutation. Pass functions, not already-running promises. A timeout or abort during a step can leave its effect `unknown`. Inspect the page before retrying. Completed receipts survive a failed final observation.

`browser.query()` returns rows, and `browser.observe({ onEvent, streamOnly: true })` delivers events without retaining the whole stream. `browser.snapshot({ profile: true })` populates `browser.lastSnapshotProfile()`. `mb trace start` followed by `mb trace stop trace.json` writes a Chrome trace and a bounded `trace.json.flight.jsonl` summary of trace boundaries and captured snapshots. Inspect it with `browser.flightEvents()` or `browser.flightJsonl()` in the recording session. The summary is redacted, not a complete action log. Treat raw Chrome traces as sensitive.

`new Browser({ warmContexts: 2 })` opts isolated renders into a pool of pristine contexts. Used contexts are disposed, not shared between renders. Leave it disabled unless [your measurements](BENCHMARK.md) justify the memory cost.

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `MONAD_CHROME` | auto-detected | path to the browser executable (or run `mb install`) |
| `MONAD_NO_SANDBOX` | – | set to `1` to pass `--no-sandbox` (containers, root) |
| `MONAD_IDLE_MINUTES` | `30` | shut the daemon down after this long idle |
| `MONAD_HOME` | `~/.monad-browser` | state directory (sockets, pids, vault, watches, flows) |
| `MONAD_SESSION` | `default` | session name when `--session` is not given |
| `MONAD_ENCRYPTION_KEY` | `~/.monad-browser/.vault-key` | 32-byte hex/base64 AES-256-GCM key for Auth Vault |
| `MONAD_ALLOWED_DOMAINS` | – | comma-separated host containment allowlist (empty fails safely) |
| `MONAD_PROFILE` | – | default Chrome profile name (`Default`, `Work`) or directory |
| `MONAD_AUTO_CONNECT` | – | set to `1` to auto-attach to a running Chrome |
| `MONAD_WATCH_NOTIFY_URL` | – | default webhook URL (`ntfy`, Slack, Discord, Telegram, JSON) or `os` |
| `MONAD_WATCH_BROWSER_IDLE_MS` | `60000` | close idle Chrome in `watch run` / watch-only daemon after this many ms or a duration (`90000`, `60s`, `5m`; `0` = immediate, `off` = keep warm) |
| `MONAD_WARM_CONTEXTS` | `0` | opt-in count of prewarmed pristine isolated BrowserContexts for `renderInContext` (`0` = disabled) |
| `MONAD_WATCH_BLOCK_RESOURCES` | `1` | auto-block images/fonts/media (+ fulfill `network:` stylesheets with empty `200 text/css`) in non-visual watch renders (`0` or per-watcher `--no-block-resources` disables) |
| `MONAD_WATCH_HISTORY_MAX_BYTES` | `5242880` | max size per `watch-logs/*.jsonl` file before rotation (5 MB) |
| `MONAD_WATCH_HISTORY_MAX_LINES` | `5000` | max history lines kept per watcher |
| `MONAD_LOW_MEMORY` | – | set to `1` (or pass `--low-memory`) to cap Chrome V8 heap (`MONAD_CHROME_MAX_OLD_SPACE_MB`, default `256`) & caches |
| `MONAD_PRE_ACTION_QUIET_MS` | `500` | hydration grace before an action; set `0` on very chatty pages |
| `MONAD_SNAPSHOT_CACHE_MS` | `0` | reuse a snapshot for this long while the page is unchanged (off) |
| `MONAD_ACTION_TIMEOUT` | `5000` | default auto-wait budget per action (ms) |
| `MONAD_HEADFUL` | – | set to `1` for a visible window |
| `MONAD_PROXY` | – | proxy URL (credentials supported) |
| `MONAD_SCREENSHOT_DIR` | cwd | default output directory for screenshots |
| `MONAD_SCREENSHOT_FORMAT` | `png` | `png` or `jpeg` |
| `MONAD_SCREENSHOT_QUALITY` | `70` | JPEG quality |
| `MONAD_DOWNLOAD_PATH` | `downloads` | default directory for `mb download` |
| `NO_COLOR` | – | non-empty disables SGR; layout and text stay the same |
| `FORCE_COLOR` | – | `1` forces the human renderer on a non-TTY stream; `--json` still wins |
| `MB_ASCII` | – | `1` uses ASCII UI glyphs (`ok`, `ERR`, `->`, `PASS`) |
| `MB_UNICODE` | auto | `1`/`0` overrides Unicode glyph detection (Windows defaults to ASCII) |
| `MB_WIDTH` | terminal | pins the layout width (40–120); useful for tests and narrow panes |

## Screenshots

A page opened and captured with `mb open` + `mb screenshot`:

<table>
<tr>
<td width="50%"><img src="assets/screenshot-books.png" alt="books.toscrape.com driven by monad-browser" width="100%"/></td>
<td width="50%"><img src="assets/screenshot-hn.png" alt="news.ycombinator.com driven by monad-browser" width="100%"/></td>
</tr>
<tr>
<td align="center"><code>mb open books.toscrape.com</code> · <code>mb screenshot</code></td>
<td align="center"><code>mb open news.ycombinator.com</code> · <code>mb screenshot</code></td>
</tr>
</table>

## Limitations

- **Selectors search the top document (piercing open Shadow DOM), then frames.** Closed shadow roots
  are still opaque to standard DOM queries; `@N` refs remain the fastest and most precise target.
- **`run` scripts are trusted, not sandboxed.** See the note above.
- **Full-page snapshot cost scales with page size.** Use `--viewport` (~7 ms, 45× fewer tokens),
  `--selector`, `--root @N`, `-i`, or `-d` on giant pages.
- **`read` HTML fallback is heuristic.** Markdown and `llms.txt` are exact; HTML is stripped with a
  small readability pass. Use `--outline`/`--filter`, or a snapshot, when structure matters.
- **`set device` ships a small preset table** (Desktop, iPhone 15/SE, Pixel 7, iPad); use
  `set viewport` for anything else.
- **Watch HTTP CSS** uses a small built-in selector engine; `--render` runs selectors directly in
  Chrome's live DOM (full CSS4 + Shadow DOM). The daemon (or `mb watch run`) must stay alive for timers.

## Development

```sh
npm run typecheck         # tsc --noEmit
npm run build             # tsc -p tsconfig.json  -> dist/ (+ .d.ts declarations)
npm run build:native:host # compile the 36 KB C11 thin client with cc/clang
npm run build:native      # cross-compile all release binaries (C11 host or Go multi-arch)
npm run pack:platforms    # generate per-platform @monad-browser/<os>-<arch> packages
npm test                  # build + unit, UI, Watch, SDK and Chrome integration tests
npm run test:matrix       # every command through bash/pwsh/cmd against real Chrome
```

CI runs typecheck, build and the test suite on Ubuntu, macOS arm64, macOS x64 and
Windows; compiles both the C11 (`native/c/mb.c`) and Go (`native/main.go`) thin clients; and runs
the cross-shell command matrix ([.github/workflows/ci.yml](.github/workflows/ci.yml)), including `query` and `observe`.

## Status & roadmap

**On main since the 0.3.4 baseline:** bounded diffs, verified and incremental snapshots, ranked output, structured queries, streamed observations, guarded SDK batches, isolated context prewarming, Watch scheduling and API validation, opt-in button recovery, snapshot profiles and trace summaries. See [local measurements and their limits](BENCHMARK.md). These changes do not imply a new npm release.

**v0.3.0.** Done: 36 KB C11 native thin client (~2 ms warm calls, full TTY UI parity), event-driven
CDP pipelining (~5 ms warm click), zero-leak isolated `BrowserContext` engine, Shadow DOM piercing,
strict form preconditions, scoped snapshots & disambiguation hints, AES-256-GCM Auth Vault +
`auth capture`, Chrome profile snapshots & `--auto-connect`, Watch 2.0 (3-tier HTTP/ETag → API →
Chrome render, auth-expiry guard + `--auto-reauth`, visual diff, delta/debounce/cooldown, multi-channel
hooks), Saved Flows, WebMCP discovery/invoke, zero-dep Live View (`mb live`), `--allowed-domains`
containment, `mb install`, and programmatic TypeScript SDK. **v0.3.3:** `--browser-idle 60s` now
closes idle Chrome after 60 s, `watch run` owns the scheduler over a background daemon, idle ticks no
longer rewrite `watches.json`, bounded Live View / flow memory, and baseline x86-64 Linux binaries. **v0.3.4:** `network:` stylesheet blocking fulfills with empty `200 text/css` so webpack/Vite/Vue CSS chunk loaders never throw `CSS_CHUNK_LOAD_FAILED`, plus per-watcher `--no-block-resources` / `--block-resources`. Next: Docker / E2B image templates and
per-platform npm optional package publishing.

## License

[MIT](LICENSE) © Batuhan Özköse. See [NOTICE](NOTICE) — `monad-browser` ships no third-party runtime
dependencies and is not affiliated with Google, Microsoft, Vercel or any project named in the
benchmarks.
