// `mb install-skill` & `mb skills`: version-matched agent skills (core + focused references
// for watch, auth and flows so coding agents only pull the detail they need).
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const SKILL_MD = `---
name: monad-browser
description: Drive a real headless Chrome from the shell with \`mb\` (monad-browser) — open pages, read compact accessibility snapshots with @refs, click/fill/press, authenticate with an encrypted vault, monitor dashboards with Watch 2.0, replay Saved Flows, and run whole multi-step plans in one call.
---

# monad-browser (\`mb\`)

A warm daemon keeps Chrome open between calls; a 36 KB C11 native thin client makes warm calls ~2–5 ms.

## Output
- Captured/pipe output is plain text; a TTY adds semantic color (refs, URLs, numbers, ok/error/warn).
- \`NO_COLOR\`, \`FORCE_COLOR\`, \`TERM=dumb\` and CI are honored; \`--json\` is always the stable machine contract.
- \`mb --help\` is a compact command map; \`mb help --all\` lists every command; \`mb <command> --help\` shows flags and examples.
- An action with \`-s\` prints a one-line receipt and only the changed lines.
- Windows legacy consoles default to ASCII UI glyphs; \`MB_ASCII=1\` forces ASCII, \`MB_UNICODE=1\` forces Unicode.

## Core loop
1. \`mb open <url> -s\` — navigate and print the snapshot (add \`--viewport\` on huge pages for ~7 ms / 45× fewer tokens).
2. Read refs like \`[Sign in]@12\` or \`button "Submit" @6\`. Duplicate/unnamed controls carry \`(testid=...)\` / \`(#id)\` hints.
3. Act: \`mb click @12 -s\`, \`mb fill @3 "text" -s\`, \`mb press Enter -s\`.
   With \`-s\` an action prints only what changed on the page (a diff), not the whole page again.

## Read and query before snapshotting
- Diff and JSON snapshots can reuse verified unchanged trees. Use \`--full\` to force a fresh capture.
- \`mb read <url> [--auth NAME]\` fetches markdown / \`llms.txt\` without launching Chrome; \`mb read\` reads the active tab.
  For URLs, add \`--outline\`, \`--filter <text>\`, \`--llms index|full\`, or \`--require-md\`.
- \`mb get text|value|count|box|styles <target>\` reads one value instead of a whole snapshot;
  \`mb get attr <target> <name>\` reads one attribute.
- \`mb is visible|enabled|checked <target>\` answers a state question.
- \`mb find label "Email" fill "a@b.com"\`, \`mb find role button click --name Submit\`,
  \`mb find placeholder "Search" fill "x"\`, \`mb find first ".item" click\`.
- \`mb check @5\` / \`mb uncheck @5\` / \`mb select @4 "Pro" --by label\`.

## Prefer one call for multi-step work
\`\`\`bash
mb run '
  await authLogin("github");
  await goto("https://github.com/notifications");
  await waitForText("Inbox");
  return await snapshot({ viewportOnly: true });
'
\`\`\`
API inside \`run\`: goto click dblclick fill type paste press select hover scroll text js fetch snapshot receipt
exists get is find check uncheck focus scrollIntoView upload chooseFiles pdf read drag download cookies storage
networkRequests tabKeep authLogin webmcpList webmcpInvoke flowRun wait(ms|target) waitForText waitForUrl
waitForFn waitForIdle screenshot back reload cdp tabs url title log sleep.
Only log()/return output comes back.

## Targets & Scoped Snapshots
\`@N\` (from the latest snapshot; refs stay stable, self-heal safely within the same document, and show disambiguation hints when unnamed or duplicated), \`text=Label\`,
\`text~=Substring\`, \`role=button:Name\`, \`label=Email\`, \`placeholder=Search\`, \`alt=Logo\`,
\`title=Tooltip\`, \`testid=submit\`, \`nth=0:.item\`, or CSS (pierces open Shadow DOM). Actions auto-wait until the
element is visible, stable, enabled and not covered; form commands enforce strict preconditions (\`not_editable\`, \`read_only\`, \`disabled\`, \`not_checkable\`, \`ambiguous\`, \`not_multiple\`, \`malformed_value\`).

## Auth Vault, Profiles, Flows, WebMCP & Live View
- Encrypted Auth Vault (passwords never enter LLM context): \`mb auth capture <name> <url>\` (human-in-the-loop SSO/2FA/CAPTCHA),
  \`echo "$PASS" | mb auth save <name> --url <url> --username <user> --password-stdin\`,
  \`mb auth login <name>\`, \`mb auth save-session <name>\`, \`mb auth list|show|delete\`.
- Chrome profile reuse: \`mb profiles\` then \`mb --profile Default open <url>\` (safe read-only snapshot, skips caches).
- Attach to running Chrome: \`mb --auto-connect open <url>\` (user tabs are protected unless \`--force\`).
- Domain containment: \`mb --allowed-domains example.com,api.example.com open ...\`.
- Saved Flows (HTTP -> page fetch -> UI replay): \`mb flow record start\`, \`mb flow save <name> --param k=v\`, \`mb flow run <name> --param k=v --where ... --fields ... --limit N\`.
  Only for reversible clicks with non-sensitive labels, \`mb flow record start --recover\` saves button IDs and labels for same-origin recovery. See \`mb skills get flows\`.
- WebMCP tools: \`mb webmcp list\`, \`mb webmcp invoke <tool> '{...}'\` (auto-announced in snapshots).
- Live viewer / remote handoff: \`mb live start --port 4848\`, \`mb live stop\`.
- Scoped snapshots: \`mb snapshot --viewport\`, \`mb snapshot --selector <css>\`, \`mb snapshot --root @N\`.

## Other commands
- \`mb snapshot -i\` interactive only; \`-d\` only changes; \`--full\` resets baseline; \`--viewport\` visible screen only; \`--focus TEXT --budget N\` ranks lines under an estimated token budget; \`--profile\` records phase timings; \`-d --json\` returns unchanged, delta or full.
- \`mb query <root> --field name=sel[@attr] [--limit N]\` extracts structured JSON fields in one browser round trip.
- \`mb observe [--selector CSS] [--count N] [--timeout MS] [--jsonl]\` counts the initial value and distinct changes. If JSONL reports dropped events, read current state again. MCP collects events into one response.
- Apply snapshot deltas only to the matching baseRevision. On a gap use \`mb snapshot --full --json\`. Use \`--priority interactive|content\` with focus or budget; the estimate excludes headers and diagnostics.
- \`mb trace stop trace.json\` after \`mb trace start\` saves a sensitive Chrome trace plus a redacted trace.json.flight.jsonl snapshot summary. For revision guards use the SDK Browser.runBatch; inspect unknown effects before retrying.
- \`mb watch explain <name> [--json]\` explains watcher scheduling, tier, fallback reason, and backoff/cooldown without triggering a check.
- \`mb map <url> [--include GLOB] [--json]\` discovers site URLs via robots.txt, XML sitemaps, llms.txt & links without Chrome.
- \`mb crawl <url> [--max-pages 25] [--depth 2] [--render-mode auto|always|never] [--out-dir ./corpus] [--jsonl]\` crawls a site into clean Markdown (HTTP-first with automatic Chrome SPA fallback).
- \`mb audit [url] [--only a11y,security,seo,perf] [--fail-under 85] [--markdown] [--json]\` audits A11y, security headers/cookies, SEO and performance in one CDP pass.
- \`mb mock add <glob> [--status N] [--body STR|--file FILE] [--delay 300ms]\`, \`mb chaos <glob> --fail-rate 0.2 --latency 200ms..1500ms --seed 42\`, and \`mb mock record start/stop\` + \`mb mock replay <file> [--strict]\` simulate network conditions & offline VCR replay without a proxy.
- \`mb assert <url> [--status 200] [--visible CSS] [--no-console-errors] [--junit report.xml]\` or \`mb assert --spec smoke.mb.json [--screenshot-on-fail fail.png]\` runs zero-install declarative browser smoke tests.
- \`mb diff snapshot\` compares with the last snapshot; \`mb diff url <a> <b>\` compares two pages.
- \`mb screenshot out.png [--full] [--on @ref] [--annotate] [--if-changed] [--threshold 0.02]\` (\`--full --annotate\` works too); \`mb pdf out.pdf\`.
- \`mb text [target]\` readable text; \`mb eval '<js>'\`; \`mb wait --idle|--url|--fn|--text|--state hidden\`.
- \`mb upload @3 file.pdf\`, \`mb choose-files 'button.up' file.pdf\`, \`mb download @4 ./dl\`, \`mb drag @1 @2\`, \`mb keyboard paste 'txt'\`.
- \`mb tab keep live|throttled|frozen [index]\`; \`mb cookies\`, \`mb storage local\`, \`mb network requests\`, \`mb network route '**/api' --body '{}' --allow-origin '*'\`.
- \`mb set viewport 390 844\`, \`mb set device "iPhone 15"\`, \`mb set media dark\`, \`mb set offline on\`.
- \`mb dialog status|accept|dismiss\` after launching with \`--no-auto-dialog\`.
- \`mb install\` downloads Chrome for Testing if no local browser is found.

## Watch 2.0 & Modular Skills
- \`mb watch test <url> ...\` dry-runs without saving; \`mb watch add|list|check|pause|resume|edit|remove|logs|history|export|import|run|install-service|uninstall-service\`.
- Low-RAM VPS / systemd: \`sudo mb watch install-service\` creates a dedicated non-root \`monad\` user (\`/var/lib/monad-browser\`, mode \`0700\`) and installs a hardened systemd unit for \`mb watch run --browser-idle 60s --low-memory\` (use \`--print\` to preview; \`sudo mb watch uninstall-service\` removes the unit; \`mb watch run\` warns if started as root).
- Diagnostics & vault security: \`mb doctor [--fix] [--json]\` checks permissions (\`0700\`/\`0600\`) and root usage; \`mb auth rotate-key\` rotates \`.vault-key\` and re-encrypts all vault and watch API auth entries.
- Global low-memory browser flag: \`mb --low-memory open <url>\` (or \`MONAD_LOW_MEMORY=1\`).
- Pull focused guides on demand: \`mb skills get watch\`, \`mb skills get auth\`, \`mb skills get flows\`.

## Windows and PowerShell
Prebuilt C11 native thin clients ship for Linux, macOS and Windows (\`mb-windows-amd64.exe\`), with automatic Node fallback.
PowerShell parses arguments before \`mb\` sees them: a bare \`@12\` is splatting and is dropped, so write
\`mb click '@12' -s\` or \`mb click 12 -s\` — a plain number is the same ref. Quote CSS selectors and values
PowerShell would rewrite: \`mb click '#email'\`, \`mb get count '*'\`, \`mb click 'text=Sign in'\`, \`mb eval 'return location.href'\`.
\`cmd.exe\` passes \`@12\` through unchanged. Prefer \`mb run --file plan.js\` over inline scripts. Unknown \`--flags\` are rejected.
`;

const WATCH_SKILL = `# monad-browser — Watch 2.0 guide

Monitor authenticated dashboards, JSON APIs, visual charts, pages, RSS feeds and GitHub releases:

1. Capture auth once (if behind login/SSO/2FA):
   \`mb auth capture my-dash https://dashboard.example.com\`
   Or save credentials for automatic re-login:
   \`echo "$PASS" | mb auth save my-dash --url https://dashboard.example.com/login --username me --password-stdin\`

2. Dry-run before saving:
   \`mb watch test https://dashboard.example.com/metrics --auth my-dash --render --wait-for 'css:#kpi' --extract 'css:#kpi'\`

3. Pick the cheapest extraction tier:
   - Tier 1 (HTTP + ETag/304, zero Chrome): \`--extract text|css:<sel>|json:<path>\`
   - Tier 2: \`--extract 'network:**/api/metrics:data.revenue'\` requires two independent GET matches against rendered values. Headers are encrypted. Watch revalidates after an hour and falls back to rendering on drift. Auth, profile, header, extraction or render edits reset trust.
   - Tier 3 (Isolated Chrome BrowserContext — auto-blocks images/fonts/media and fulfills \`network:\` stylesheets with empty \`200 text/css\`; pass \`--no-block-resources\` to disable per watcher): \`--render --wait-for css:S|text:T|fn:JS [--no-block-resources] [--script plan.js] [--extract js:EXPR|snapshot|visual:#chart --threshold 0.05]\`
   - Low-RAM VPS / systemd: \`sudo mb watch install-service\` installs a hardened systemd unit running \`mb watch run --browser-idle 60s --low-memory\` under a dedicated non-root \`monad\` user (\`/var/lib/monad-browser\`, mode \`0700\`); pass \`--print\` to preview, \`sudo mb watch uninstall-service\` to remove. Running \`mb watch run\` directly as \`root\` emits a startup warning.

4. Guard against expired sessions (no false alarms):
   Add \`--auth-check 'css:.user-badge'\` or \`--expect-url '**/dashboard*'\` and \`--auto-reauth\`.

5. Conditions & anti-flapping:
   RSS and release text filters match new identities (ID, then link or title). Use \`changed\` to include display edits.
   \`changed\`, \`contains "x"\`, \`not-contains "x"\`, \`matches /re/\`, \`> 10\`, \`< 5\`, \`== 0\`,
   \`increased\`, \`decreased\`, \`delta > 10%\`, \`delta < -50\`, \`present\`, \`missing\`.
   Add \`--confirm 2\` (consecutive checks) and \`--cooldown 30m\`.

6. Hooks & management:
   - \`--exec './alert.sh'\` receives \`MB_WATCH_NAME/SOURCE/PREV/NEXT/DIFF/AT\` env vars + JSON on stdin. Child output is discarded.
   - \`--notify <url|os> --notify-format auto|ntfy|slack|discord|telegram|json|os\`.
   - Diagnose without checking: \`mb watch explain NAME --json\` shows the tier, fallback reason, confirmation, backoff and cooldown.
   - \`mb watch check all\` claims up to four enabled watches at once. Pausing or editing invalidates pending results. Hooks run after persistence; timed-out commands are terminated. Keep MONAD_WARM_CONTEXTS at 0 unless measurements justify extra memory.
   - Backup/migrate definitions without secrets: \`mb watch export --output watches.json\` and \`mb watch import watches.json [--overwrite]\`.
   - Manage: \`mb watch list|check|pause|resume|edit|history|logs|remove|export|import|run|install-service|uninstall-service\`.
`;

const AUTH_SKILL = `# monad-browser — Auth Vault & Chrome Profiles guide

Never put passwords in agent prompts or shell history.

1. Human-in-the-loop SSO / 2FA / Passkey / CAPTCHA capture:
   \`mb auth capture <name> <url> [--wait-url '**/dashboard*'] [--wait-selector '.avatar']\`
   Saves all origins' cookies + localStorage + sessionStorage encrypted (AES-256-GCM) in \`~/.monad-browser/vault/\`.

2. Encrypted credentials (for unattended login & Watch \`--auto-reauth\`):
   \`echo "$PASS" | mb auth save <name> --url <login-url> --username <user> --password-stdin\`

3. Reuse in sessions, \`run\`, \`read\` and \`watch\`:
   - CLI: \`mb auth login <name> [--no-navigate] [--force]\`, \`mb auth save-session <name>\`
   - \`run\`: \`await authLogin("<name>")\`
   - \`read\`: \`mb read <url> --auth <name>\`
   - \`watch\`: \`mb watch add <url> --auth <name> --auto-reauth ...\`
     Changing a watch's auth, state file or profile clears its discovered endpoint and cached API headers. Check \`mb watch explain NAME --json\` before assuming direct polling resumed.
   - Inspect metadata safely (no secrets): \`mb auth list\`, \`mb auth show <name>\`, \`mb auth delete <name>\`.
   - Rotate encryption key safely: \`mb auth rotate-key\` generates a fresh 32-byte \`.vault-key\` and atomically re-encrypts all vault profiles and cached watch API auth headers.

4. Reuse your existing desktop Chrome logins without locking Chrome:
   - \`mb profiles\` lists Chrome, Canary, Brave, Edge, Arc and Vivaldi profiles.
   - \`mb --profile Default open <url>\` creates a fast temp auth-only snapshot (skips Cache).
   - \`mb --auto-connect open <url>\` attaches to a running Chrome via DevToolsActivePort (user tabs protected).
`;

const FLOWS_SKILL = `# monad-browser — Saved Flows & WebMCP guide

## Saved Flows (record once, replay 10x–100x faster)
1. Start recording: \`mb flow record start\` (or launch with \`mb --capture-flow open <url>\`).
   For non-sensitive buttons outside forms, \`mb flow record start --recover\` stores IDs and labels so UI replay can recover a missing \`click '#id'\` on the same origin. Skip this option for irreversible actions.
   Only top-document HTTP(S) buttons with unique IDs qualify. Recovery requires a typed pre-dispatch lookup failure and a clear candidate. Never infer that a click failed from a later timeout.
2. Perform the task normally (\`open\`, \`fill\`, \`click\`, \`wait --idle\`).
3. Inspect captured JSON API calls: \`mb flow steps\` (the recorder keeps the newest 500 steps and 100 JSON responses per step).
4. Parameterize and save (no cookies/secrets stored):
   \`mb flow save search --param q=cats --param page=1 [--output s3r1]\`
5. Replay with result shaping (tries Direct HTTP -> in-page \`fetch()\` -> UI replay):
   \`mb flow run search --param q=dogs --where status=open --fields id,title --limit 5 [--auth vaultName]\`
6. Manage: \`mb flow list [--origin host]\`, \`mb flow show <name>\`, \`mb flow delete <name>\`.

## WebMCP
- Snapshots automatically announce \`webmcp: tools available\` when a page exposes \`navigator.modelContext\`.
- Inspect & invoke directly without UI clicks: \`mb webmcp list\`, \`mb webmcp invoke <tool> '{"key":"val"}'\`.
`;

/** Skills shipped with the CLI, so an agent's instructions always match the installed version. */
export const SKILLS: Record<string, { description: string; body: string }> = {
  core: {
    description: "Drive monad-browser: snapshots, refs, actions, diff, run, read, auth vault, watch 2.0, flows, webmcp, live.",
    body: SKILL_MD,
  },
  watch: {
    description: "Watch 2.0: authenticated dashboards, 3-tier HTTP/API/render, visual diff, auto-reauth and webhooks.",
    body: WATCH_SKILL,
  },
  auth: {
    description: "Encrypted Auth Vault (AES-256-GCM), human-in-the-loop capture, Chrome profile snapshots and --auto-connect.",
    body: AUTH_SKILL,
  },
  flows: {
    description: "Saved Flows (record once, replay over HTTP/page/UI) and WebMCP tool discovery/invocation.",
    body: FLOWS_SKILL,
  },
};

export function listSkills(): string {
  return Object.entries(SKILLS).map(([name, s]) => `${name}\t${s.description}`).join("\n");
}

export function getSkill(name = "core"): string {
  const skill = SKILLS[name];
  if (!skill) throw new Error(`unknown skill: ${name} (known: ${Object.keys(SKILLS).join(", ")})`);
  return skill.body;
}

export function skillPath(name = "core"): string {
  if (!SKILLS[name]) throw new Error(`unknown skill: ${name}`);
  return join(homedir(), ".agents", "skills", "monad-browser");
}

export function installSkill(argv: string[]) {
  if (argv.includes("--print")) return SKILL_MD;
  const di = argv.indexOf("--dir");
  const targets: string[] = [];
  if (di >= 0 && argv[di + 1]) targets.push(resolve(argv[di + 1]));
  else if (argv.includes("--project")) targets.push(resolve(".claude/skills/monad-browser"), resolve(".agents/skills/monad-browser"));
  else targets.push(join(homedir(), ".claude/skills/monad-browser"), join(homedir(), ".agents/skills/monad-browser"));
  for (const t of targets) { mkdirSync(t, { recursive: true }); writeFileSync(join(t, "SKILL.md"), SKILL_MD); }
  return targets.map((t) => `ok wrote ${join(t, "SKILL.md")}`).join("\n");
}
