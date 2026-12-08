// `mb install-skill`: drop a SKILL.md so coding agents (Claude Code, Codex, OpenCode, Memoh…) know how to drive the CLI.
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const SKILL_MD = `---
name: monad-browser
description: Drive a real headless Chrome from the shell with \`mb\` (monad-browser) — open pages, read compact accessibility snapshots with @refs, click/fill/press, and run whole multi-step plans in one call. Use for any web browsing, form filling, scraping, testing a web app, or logging into a site.
---

# monad-browser (\`mb\`)

A warm daemon keeps Chrome open between calls, so each command is ~40 ms.

## Output
- Captured/pipe output is plain text; a TTY adds semantic color (refs, URLs, numbers, ok/error/warn).
- \`NO_COLOR\`, \`FORCE_COLOR\`, \`TERM=dumb\` and CI are honored; \`--json\` is always the stable machine contract.
- \`mb --help\` is a compact command map; \`mb help --all\` lists every command; \`mb <command> --help\` shows flags and examples.
- An action with \`-s\` prints a one-line receipt and only the changed lines.
- Windows legacy consoles default to ASCII UI glyphs; \`MB_ASCII=1\` forces ASCII, \`MB_UNICODE=1\` forces Unicode.

## Core loop
1. \`mb open <url> -s\` — navigate and print the snapshot.
2. Read refs like \`[Sign in]@12\` or \`button "Submit" @6\`.
3. Act: \`mb click @12 -s\`, \`mb fill @3 "text" -s\`, \`mb press Enter -s\`.
   With \`-s\` an action prints only what changed on the page (a diff), not the whole page again.

## Read and query before snapshotting
- \`mb read <url>\` fetches markdown / \`llms.txt\` without launching Chrome; \`mb read\` reads the active tab.
  For URLs, add \`--outline\`, \`--filter <text>\`, or \`--require-md\`.
- \`mb get text|value|count|box|styles <target>\` reads one value instead of a whole snapshot;
  \`mb get attr <target> <name>\` reads one attribute.
- \`mb is visible|enabled|checked <target>\` answers a state question.
- \`mb find label "Email" fill "a@b.com"\`, \`mb find role button click --name Submit\`,
  \`mb find placeholder "Search" fill "x"\`, \`mb find first ".item" click\`.
- \`mb check @5\` / \`mb uncheck @5\`.

## Prefer one call for multi-step work
\`\`\`bash
mb run '
  await goto("github.com/login");
  await fill("role=textbox:Username or email address", "me");
  await fill("role=textbox:Password", "secret");
  await click("role=button:Sign in");
  await waitForText("Dashboard");
  return await snapshot({ diff: true });
'
\`\`\`
API inside \`run\`: goto click fill type paste press select hover scroll text js fetch snapshot receipt exists get is find
check uncheck focus scrollIntoView upload chooseFiles pdf read drag download cookies storage networkRequests
tabKeep authLogin webmcpList webmcpInvoke flowRun wait(ms|target) waitForText waitForUrl waitForFn waitForIdle
screenshot back reload cdp tabs url title log sleep.
Only log()/return output comes back.

## Targets & Scoped Snapshots
\`@N\` (from the latest snapshot; refs stay stable, self-heal safely within the same document, and show disambiguation hints when unnamed or duplicated), \`text=Label\`,
\`text~=Substring\`, \`role=button:Name\`, \`label=Email\`, \`placeholder=Search\`, \`alt=Logo\`,
\`title=Tooltip\`, \`testid=submit\`, \`nth=0:.item\`, or CSS (pierces open Shadow DOM). Actions auto-wait until the
element is visible, stable, enabled and not covered; form commands check preconditions with structured error codes.

## Auth Vault, Profiles, Flows, WebMCP & Live View
- Encrypted Auth Vault: \`mb auth capture <name> <url>\` (human-in-the-loop SSO/2FA/CAPTCHA capture),
  \`echo "$PASS" | mb auth save <name> --url <url> --username <user> --password-stdin\`,
  \`mb auth login <name>\`, \`mb auth save-session <name>\`, \`mb auth list|show|delete\`.
- Chrome profile reuse: \`mb profiles\` then \`mb --profile Default open <url>\` (safe temp snapshot, skips caches).
- Attach to running Chrome: \`mb --auto-connect open <url>\` (user tabs are protected unless \`--force\`).
- Domain containment: \`mb --allowed-domains example.com,api.example.com open ...\`.
- Saved Flows (tiered HTTP -> page fetch -> UI replay): \`mb flow record start\`, \`mb flow save <name> --param k=v\`, \`mb flow run <name> --param k=v --where ... --fields ... --limit N\`.
- WebMCP tools: \`mb webmcp list\`, \`mb webmcp invoke <tool> '{...}'\`.
- Live viewer / remote handoff: \`mb live start --port 4848\`, \`mb live stop\`.
- Scoped snapshots: \`mb snapshot --viewport\`, \`mb snapshot --selector <css>\`, \`mb snapshot --root @N\`.

## Other commands
- \`mb snapshot -i\` interactive only; \`-d\` only changes; \`--full\` resets baseline; \`--viewport\` visible screen only; \`--json\` compact patch.
- \`mb diff snapshot\` compares with the last snapshot; \`mb diff url <a> <b>\` compares two pages.
- \`mb screenshot out.png [--full] [--annotate] [--if-changed] [--threshold 0.02]\`; \`mb pdf out.pdf\`.
- \`mb text [target]\` readable text; \`mb read <url> [--auth NAME]\`; \`mb eval '<js>'\`; \`mb wait --url|--fn|--text|--state hidden\`.
- \`mb upload @3 file.pdf\`, \`mb choose-files 'button.up' file.pdf\`, \`mb download @4 ./dl\`, \`mb drag @1 @2\`, \`mb keyboard paste 'txt'\`.
- \`mb tab keep live|throttled|frozen [index]\`; \`mb cookies\`, \`mb storage local\`, \`mb network requests\`, \`mb network route '**/api' --body '{}' --allow-origin '*'\`.
- \`mb set viewport 390 844\`, \`mb set device "iPhone 15"\`, \`mb set media dark\`, \`mb set offline on\`.
- \`mb dialog status|accept|dismiss\` after launching with \`--no-auto-dialog\`.
- \`mb install\` downloads Chrome for Testing if no local browser is found.

## Watch 2.0 (Authenticated Dashboards, APIs, Visual Diff, Feeds & Releases)
- \`mb watch add <url|owner/repo> --extract text|css:<sel>|json:<path>|network:<glob>[:<path>]|js:<expr>|snapshot|visual[:<sel>] --condition <expr> --every 5m [--auth <vault>] [--render] [--wait-for css:S|text:T|fn:JS] [--auth-check css:S] [--auto-reauth] [--confirm N] [--cooldown 30m]\`
- \`mb watch test <url> ...\` dry-runs without saving; \`mb watch pause|resume|edit|remove <name>\`; \`mb watch history <name>\`.
- Conditions: \`changed\`, \`contains "x"\`, \`not-contains "x"\`, \`matches /re/\`, \`> 10\`, \`< 5\`, \`== 0\`, \`increased\`, \`decreased\`, \`delta > 10%\`, \`present\`, \`missing\`.
- Tiered execution: HTTP + ETag/304 -> authenticated API HTTP -> isolated Chrome BrowserContext render (zero tab/cookie leaks).
- Auth-expiry guard detects 401/403 or login redirects without false alarms; auto-reauthenticates with \`--auto-reauth\`.
- \`--exec '<cmd>'\` gets \`MB_WATCH_NAME/SOURCE/PREV/NEXT/DIFF/AT\` env vars + JSON on stdin; \`--notify [url|os]\` supports ntfy, Slack, Discord, Telegram, JSON & native OS notifications.

## Windows and PowerShell
\`mb\` runs on Node there (the Go thin client is Linux/macOS only). PowerShell parses arguments
before \`mb\` sees them: a bare \`@12\` is splatting and is dropped, so write
\`mb click '@12' -s\` or, easier, \`mb click 12 -s\` — a plain number is the same ref. Quote CSS
selectors and values PowerShell would rewrite: \`mb click '#email'\`, \`mb get count '*'\`,
\`mb click 'text=Sign in'\`, \`mb eval 'return location.href'\`. \`cmd.exe\` passes \`@12\`
through unchanged. Prefer \`mb run --file plan.js\` over inline scripts. In \`cmd.exe\` quote
values containing \`&\` or \`|\`, write JSON with escaped quotes (see the README), and use single
quotes inside \`run\` scripts or \`run --file\`. Unknown \`--flags\` are rejected.
`;

/** Skills shipped with the CLI, so an agent's instructions always match the installed version. */
export const SKILLS: Record<string, { description: string; body: string }> = {
  core: {
    description: "Drive monad-browser: snapshots, refs, actions, diff, run, read, state.",
    body: SKILL_MD,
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
