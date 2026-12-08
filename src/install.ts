// Zero-dependency `mb install`: downloads official Chrome for Testing (or headless shell)
// into `~/.monad-browser/browsers/` when no system Chrome/Chromium is available.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findChrome } from "./chrome.js";
import { stateDir } from "./paths.js";

const CFT_MANIFEST = "https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json";

export const browsersDir = () => join(stateDir(), "browsers");

function cftPlatformKey(): string {
  if (process.platform === "darwin") return process.arch === "arm64" ? "mac-arm64" : "mac-x64";
  if (process.platform === "win32") return process.arch === "ia32" ? "win32" : "win64";
  if (process.platform === "linux" && process.arch === "x64") return "linux64";
  throw new Error(`Chrome for Testing prebuilt downloads are not available for ${process.platform}/${process.arch}; install system Chromium and set MONAD_CHROME`);
}

function findExecutableInDir(root: string): string | undefined {
  if (!existsSync(root)) return undefined;
  const targets = process.platform === "darwin"
    ? ["Google Chrome for Testing", "chrome-headless-shell", "Chromium"]
    : process.platform === "win32"
      ? ["chrome.exe", "chrome-headless-shell.exe"]
      : ["chrome", "chrome-headless-shell"];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: string[];
    try { entries = readdirSync(dir); } catch { continue; }
    for (const name of entries) {
      const p = join(dir, name);
      try {
        const st = statSync(p);
        if (st.isDirectory()) { stack.push(p); continue; }
        if (st.isFile() && targets.includes(name)) return p;
      } catch { /* ignore */ }
    }
  }
  return undefined;
}

export function findInstalledBrowser(): string | undefined {
  return findExecutableInDir(browsersDir());
}

export async function installBrowser(opts: { force?: boolean; checkOnly?: boolean; full?: boolean } = {}): Promise<{ path: string; version?: string; installed: boolean }> {
  const existing = findChrome();
  if (opts.checkOnly) {
    if (existing) return { path: existing, installed: false };
    throw new Error("no Chrome/Chromium found — run `mb install` to download Chrome for Testing");
  }
  if (existing && !opts.force) {
    return { path: existing, installed: false };
  }
  const plat = cftPlatformKey();
  const res = await fetch(CFT_MANIFEST, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`failed to fetch Chrome for Testing manifest: HTTP ${res.status}`);
  const manifest: any = await res.json();
  const stable = manifest?.channels?.Stable;
  const version: string = stable?.version ?? "unknown";
  const bucket = opts.full ? stable?.downloads?.chrome : (stable?.downloads?.["chrome-headless-shell"] ?? stable?.downloads?.chrome);
  const match = (bucket ?? []).find((d: any) => d.platform === plat);
  if (!match?.url) throw new Error(`no download found for platform ${plat}`);

  const destRoot = join(browsersDir(), `cft-${version}-${plat}`);
  mkdirSync(destRoot, { recursive: true });
  const zipPath = join(destRoot, "browser.zip");

  process.stderr.write(`downloading Chrome for Testing ${version} (${plat})...\n`);
  const dl = await fetch(match.url, { signal: AbortSignal.timeout(300_000) });
  if (!dl.ok) throw new Error(`download failed: HTTP ${dl.status}`);
  const buf = Buffer.from(await dl.arrayBuffer());
  writeFileSync(zipPath, buf);

  try {
    if (process.platform === "win32") {
      execFileSync("powershell", ["-NoProfile", "-Command", `Expand-Archive -Force -Path ${JSON.stringify(zipPath)} -DestinationPath ${JSON.stringify(destRoot)}`], { stdio: "ignore" });
    } else {
      execFileSync("unzip", ["-oq", zipPath, "-d", destRoot], { stdio: "ignore" });
    }
  } finally {
    rmSync(zipPath, { force: true });
  }

  const exe = findExecutableInDir(destRoot);
  if (!exe) throw new Error(`extracted archive in ${destRoot} did not contain a Chrome binary`);
  if (process.platform !== "win32") try { chmodSync(exe, 0o755); } catch { /* ignore */ }
  return { path: exe, version, installed: true };
}
