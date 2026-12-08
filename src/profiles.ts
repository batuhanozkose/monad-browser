// Chrome/Chromium profile discovery, safe read-only profile snapshots (excluding giant caches),
// and `--auto-connect` discovery of running Chrome instances via DevToolsActivePort.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, platform, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { readDevToolsActivePort, resolveCdpEndpoint } from "./chrome.js";

export type DiscoveredProfile = {
  browser: string;
  dirName: string;
  displayName: string;
  userDataDir: string;
  profilePath: string;
};

type BrowserDataRoot = { browser: string; dir: string };

export function chromeUserDataRoots(plat: NodeJS.Platform = platform(), env: NodeJS.ProcessEnv = process.env): BrowserDataRoot[] {
  const home = env.HOME || env.USERPROFILE || homedir();
  if (plat === "darwin") {
    const base = join(home, "Library", "Application Support");
    return [
      { browser: "Chrome", dir: join(base, "Google", "Chrome") },
      { browser: "Chrome Canary", dir: join(base, "Google", "Chrome Canary") },
      { browser: "Chromium", dir: join(base, "Chromium") },
      { browser: "Brave", dir: join(base, "BraveSoftware", "Brave-Browser") },
      { browser: "Edge", dir: join(base, "Microsoft Edge") },
      { browser: "Arc", dir: join(base, "Arc", "User Data") },
      { browser: "Vivaldi", dir: join(base, "Vivaldi") },
    ];
  }
  if (plat === "win32") {
    const local = env.LOCALAPPDATA || join(home, "AppData", "Local");
    return [
      { browser: "Chrome", dir: join(local, "Google", "Chrome", "User Data") },
      { browser: "Chrome Canary", dir: join(local, "Google", "Chrome SxS", "User Data") },
      { browser: "Chromium", dir: join(local, "Chromium", "User Data") },
      { browser: "Brave", dir: join(local, "BraveSoftware", "Brave-Browser", "User Data") },
      { browser: "Edge", dir: join(local, "Microsoft", "Edge", "User Data") },
      { browser: "Vivaldi", dir: join(local, "Vivaldi", "User Data") },
    ];
  }
  const cfg = env.XDG_CONFIG_HOME || join(home, ".config");
  return [
    { browser: "Chrome", dir: join(cfg, "google-chrome") },
    { browser: "Chromium", dir: join(cfg, "chromium") },
    { browser: "Brave", dir: join(cfg, "BraveSoftware", "Brave-Browser") },
    { browser: "Edge", dir: join(cfg, "microsoft-edge") },
    { browser: "Vivaldi", dir: join(cfg, "vivaldi") },
  ];
}

export function discoverChromeProfiles(plat: NodeJS.Platform = platform(), env: NodeJS.ProcessEnv = process.env): DiscoveredProfile[] {
  const out: DiscoveredProfile[] = [];
  for (const root of chromeUserDataRoots(plat, env)) {
    if (!existsSync(root.dir)) continue;
    let infoCache: Record<string, any> = {};
    try {
      const ls = JSON.parse(readFileSync(join(root.dir, "Local State"), "utf8"));
      if (ls?.profile?.info_cache && typeof ls.profile.info_cache === "object") infoCache = ls.profile.info_cache;
    } catch { /* ignore */ }
    let entries: string[] = [];
    try { entries = readdirSync(root.dir); } catch { continue; }
    for (const name of entries) {
      if (name !== "Default" && !/^Profile \d+$/.test(name)) continue;
      const profilePath = join(root.dir, name);
      try { if (!statSync(profilePath).isDirectory()) continue; } catch { continue; }
      const meta = infoCache[name];
      const displayName = typeof meta?.name === "string" && meta.name.trim() ? meta.name.trim() : name;
      out.push({ browser: root.browser, dirName: name, displayName, userDataDir: root.dir, profilePath });
    }
  }
  return out;
}

const PROFILE_AUTH_ITEMS = [
  "Cookies", "Cookies-journal", "Network", "Local Storage", "Session Storage",
  "IndexedDB", "Login Data", "Login Data-journal", "Web Data", "Web Data-journal",
  "Preferences", "Secure Preferences", "Extension Cookies", "Extension State",
];

/**
 * Create a lightweight, read-only snapshot of a Chrome profile in a temp directory: copies auth,
 * cookies, localStorage, sessionStorage and preferences while skipping GBs of Cache directories,
 * and marks Preferences cleanly closed so Chrome never pops up "Restore pages?".
 */
export function snapshotChromeProfile(profile: DiscoveredProfile): { userDataDir: string; profileDirArg: string } {
  const tempRoot = mkdtempSync(join(tmpdir(), "monad-profile-"));
  const destProfile = join(tempRoot, profile.dirName);
  mkdirSync(destProfile, { recursive: true });

  const localStateSrc = join(profile.userDataDir, "Local State");
  if (existsSync(localStateSrc)) {
    try { cpSync(localStateSrc, join(tempRoot, "Local State"), { force: true }); } catch { /* ignore */ }
  }

  for (const item of PROFILE_AUTH_ITEMS) {
    const src = join(profile.profilePath, item);
    if (!existsSync(src)) continue;
    try {
      cpSync(src, join(destProfile, item), {
        recursive: true,
        force: true,
        filter: (p) => {
          const b = basename(p);
          return b !== "Cache" && b !== "Code Cache" && b !== "GPUCache" && b !== "CacheStorage" && b !== "LOCK" && !b.endsWith(".lock");
        },
      });
    } catch { /* file locked or unreadable — keep best-effort copy */ }
  }

  // Mark profile cleanly closed to suppress Chrome's crash-restore prompt.
  const prefsPath = join(destProfile, "Preferences");
  if (existsSync(prefsPath)) {
    try {
      const prefs = JSON.parse(readFileSync(prefsPath, "utf8"));
      if (prefs && typeof prefs === "object") {
        prefs.profile = { ...(prefs.profile ?? {}), exit_type: "Normal", exited_cleanly: true };
        writeFileSync(prefsPath, JSON.stringify(prefs));
      }
    } catch { /* ignore malformed prefs */ }
  }

  return { userDataDir: tempRoot, profileDirArg: `--profile-directory=${profile.dirName}` };
}

/**
 * Interpret `--profile <value>`:
 * - A filesystem path (existing dir or contains path separator) -> persistent userDataDir as before.
 * - A Chrome profile name (`Default`, `Work`, `Chrome:Default`, `Brave:Work`) -> safe temp snapshot!
 */
export function resolveProfileOption(raw: string): { userDataDir: string; ephemeralDir?: string; extraArgs: string[] } {
  if (/[\\/]/.test(raw) || raw.startsWith(".") || existsSync(raw)) {
    return { userDataDir: raw, extraArgs: [] };
  }
  const profiles = discoverChromeProfiles();
  let browserFilter: string | undefined;
  let wanted = raw;
  const colon = raw.indexOf(":");
  if (colon > 0) {
    browserFilter = raw.slice(0, colon).trim().toLowerCase();
    wanted = raw.slice(colon + 1).trim();
  }
  const wantLower = wanted.toLowerCase();
  const match = profiles.find((p) => {
    if (browserFilter && p.browser.toLowerCase() !== browserFilter) return false;
    return p.dirName.toLowerCase() === wantLower || p.displayName.toLowerCase() === wantLower;
  });
  if (!match) {
    const names = profiles.map((p) => `${p.browser}:${p.displayName} (${p.dirName})`).join(", ");
    throw new Error(`no Chrome profile named "${raw}"${names ? ` (found: ${names})` : " — pass a directory path or run `mb profiles`"}`);
  }
  const snap = snapshotChromeProfile(match);
  return { userDataDir: snap.userDataDir, ephemeralDir: snap.userDataDir, extraArgs: [snap.profileDirArg] };
}

/**
 * Auto-discover a running Chrome instance with remote debugging enabled via DevToolsActivePort
 * across standard user-data directories, or localhost:9222.
 */
export async function discoverAutoConnectCdp(timeoutMs = 2500): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    for (const root of chromeUserDataRoots()) {
      const ws = readDevToolsActivePort(root.dir);
      if (!ws) continue;
      try {
        const u = new URL(ws);
        const res = await fetch(`http://127.0.0.1:${u.port}/json/version`, { signal: AbortSignal.timeout(800) });
        if (res.ok) {
          const j: any = await res.json();
          return j.webSocketDebuggerUrl || ws;
        }
      } catch { /* port stale */ }
    }
    try {
      return await resolveCdpEndpoint("9222");
    } catch { /* not listening on 9222 */ }
    if (Date.now() + 250 > deadline) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("no running Chrome with remote debugging found (start Chrome with --remote-debugging-port=9222 or enable chrome://inspect/#remote-debugging)");
}
